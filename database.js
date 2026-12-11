const sqlite3 = require("sqlite3");
const { open } = require("sqlite");
const fs = require("fs");
const path = require("path");
const logger = require("./logger.js");
const DB_NAME = "./data/level_system.db";

let db;

/**
 * ==============================================================================
 * 📂 データベースアクセスレイヤー (database.js)
 * ==============================================================================
 * 【概要】
 * ユーザーのXP、レベル、最終活動時刻等の永続化を担当するSQLiteラッパーモジュール。
 * Discord Botの特性（同時多発的な書き込み）による競合を回避し、高いリアルタイム性と
 * 堅牢性を両立させるための最適化プラグマおよびリトライメカニズムを実装している。
 * * 【最適化＆データ保護戦略】
 * 1. WAL (Write-Ahead Logging) モードの採用
 * - 読込と書込が互いをブロックしないため、VC定期精算中もコマンド照会が超高速。
 * 2. 徹底したロック（SQLITE_BUSY）対策
 * - `runWithRetry` による自動リトライ（最大5回〜10回）と、
 * `BEGIN IMMEDIATE` によるトランザクションの最初期ロック確保でデッドロックを防止。
 * 3. 高速な一括更新（UPSERT & Bulk）
 * - `bulkUpdateXp` 内でプリペアドステートメントとトランザクションを併用。
 * 10秒分のメモリキューを1トリガーで安全かつ高速にマージ（ON CONFLICT）。
 * 4. オンラインバックアップ機構
 * - `PRAGMA wal_checkpoint(PASSIVE)` でログを本戦データにフラッシュしたのち、
 * SQLiteネイティブのBackup APIを使用して、動作を止めずに完全なスナップショットを作成。
 * （指定した世代数 `keepDays` を超えた古いバックアップの自動クリーンアップ付き）
 * ==============================================================================
 */

async function runWithRetry(fn, maxRetries = 5, interval = 500) {
  for (let i = 0; i < maxRetries; i++) {
    try {
      return await fn();
    } catch (err) {
      // SQLITE_BUSY エラーの場合のみ再試行
      if (err.code === "SQLITE_BUSY" && i < maxRetries - 1) {
        await new Promise((resolve) => setTimeout(resolve, interval));
        continue;
      }
      throw err;
    }
  }
}

async function bulkUpdateXp(updates) {
  if (updates.length === 0) return;

  return await transaction(async (tx) => {
    const stmt = await tx.prepare(`
      INSERT INTO users (user_id, t_xp, v_xp, t_lvl, v_lvl, last_message_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(user_id) DO UPDATE SET
        t_xp = excluded.t_xp,
        v_xp = excluded.v_xp,
        t_lvl = excluded.t_lvl,
        v_lvl = excluded.v_lvl,
        last_message_at = CASE WHEN excluded.last_message_at IS NOT NULL THEN excluded.last_message_at ELSE users.last_message_at END
    `);

    for (const u of updates) {
      // 渡されるオブジェクトのキー名に注意してね
      await stmt.run(
        u.user_id,
        u.t_xp,
        u.v_xp,
        u.t_lvl,
        u.v_lvl,
        u.last_message_at || null,
      );
    }
    await stmt.finalize();
  });
}

async function initDb() {
  if (db) return db;

  db = await runWithRetry(
    async () => {
      const instance = await open({
        filename: DB_NAME,
        driver: sqlite3.Database,
      });

      // WALモードへの移行などは、他からの干渉がない状態でやる必要があるんだ
      await instance.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA busy_timeout = 10000; -- タイムアウトを10秒に伸ばしてあげるよ
        PRAGMA synchronous = NORMAL;
     `);
      return instance;
    },
    10,
    1000,
  ); // 10回リトライ、1秒間隔

  // テーブル作成
  await runWithRetry(() =>
    db.exec(`
      CREATE TABLE IF NOT EXISTS users (
        user_id TEXT PRIMARY KEY,
        t_xp INTEGER DEFAULT 0,
        t_lvl INTEGER DEFAULT 1,
        v_xp INTEGER DEFAULT 0,
        v_lvl INTEGER DEFAULT 1,
        last_message_at TEXT
      )
   `),
  );

  logger.debug("データベースが正常に初期化されました");
  return db;
}

async function transaction(callback) {
  return await runWithRetry(async () => {
    await db.run("BEGIN IMMEDIATE");
    try {
      const result = await callback(db);
      await db.run("COMMIT");
      return result;
    } catch (err) {
      await db.run("ROLLBACK").catch(() => {});
      throw err; // ここで投げたエラーを runWithRetry が拾ってリトライする
    }
  });
}

// ユーザーデータを取得する（存在しない場合は自動的に作成する）
async function getUser(userId) {
  return await runWithRetry(async () => {
    // 1. まず取得を試みる
    let res = await db.get(
      `SELECT t_xp, t_lvl, v_xp, v_lvl, last_message_at FROM users WHERE user_id = ?`,
      userId,
    );

    // 2. 存在しない場合は新規作成（登録）する
    if (!res) {
      try {
        await db.run(`INSERT INTO users (user_id) VALUES (?)`, userId);
        // 作成直後の初期値をセット
        res = { t_xp: 0, t_lvl: 1, v_xp: 0, v_lvl: 1 };
      } catch (err) {
        // 同時に作成が走った場合などの一意制約エラー対策
        if (err.code !== "SQLITE_CONSTRAINT") throw err;
        // 制約エラーなら他方で作成済みなので再度取得
        res = await db.get(
          `SELECT t_xp, t_lvl, v_xp, v_lvl, last_message_at FROM users WHERE user_id = ?`,
          userId,
        );
      }
    }

    // 3. 確定したデータを返す
    return {
      t_xp: res.t_xp,
      t_lvl: res.t_lvl,
      v_xp: res.v_xp,
      v_lvl: res.v_lvl,
      last_message_at: res.last_message_at || null,
      user_id: userId,
    };
  });
}

// ユーザーが存在しない場合に初期化する
async function createUser(userId) {
  await runWithRetry(() =>
    db.run(`INSERT INTO users (user_id) VALUES (?)`, userId),
  );
}

// トランザクション制御用の関数
async function begin() {
  await runWithRetry(() => db.run("BEGIN IMMEDIATE"));
}
async function commit() {
  await runWithRetry(() => db.run("COMMIT"));
}
async function rollback() {
  await db.run("ROLLBACK").catch(() => {});
}

// SQL実行の本体（modeによってSQLを切り替える）
async function execUpdate(sql, params) {
  await runWithRetry(() => db.run(sql, params));
}

async function getUserRank(userId, column) {
  // まず、対象ユーザー自身のXPを確認する
  const user = await db.get(
    `SELECT ${column === "total_xp" ? "(t_xp + v_xp)" : column} as xp FROM users WHERE user_id = ?`,
    userId,
  );

  // ユーザーが存在しない、またはXPが0の場合は「圏外」とする
  if (!user || user.xp === 0) {
    return "---";
  }

  let sql;
  if (column === "total_xp") {
    sql = `SELECT COUNT(*) + 1 as rank FROM users WHERE (t_xp + v_xp) > (SELECT (t_xp + v_xp) FROM users WHERE user_id = ?)`;
  } else {
    sql = `SELECT COUNT(*) + 1 as rank FROM users WHERE ${column} > (SELECT ${column} FROM users WHERE user_id = ?)`;
  }

  const res = await runWithRetry(() => db.get(sql, userId));
  return res ? res.rank : "---";
}

async function getTopUsers(column, limit = 5) {
  let sql;
  // Totalの場合は計算カラムを作成してソート
  if (column === "total_xp") {
    sql = `SELECT user_id, t_xp, v_xp, (t_xp + v_xp) as total_xp FROM users ORDER BY total_xp DESC LIMIT ?`;
  } else {
    // それ以外（t_xp または v_xp）は直接ソート
    sql = `SELECT user_id, t_xp, v_xp FROM users ORDER BY ${column} DESC LIMIT ?`;
  }

  // SELECT文も runWithRetry で囲んで安全性を高める
  return await runWithRetry(() => db.all(sql, limit));
}

/**
 * データベースを指定の場所にバックアップし、世代管理を行う
 * @param {string} backupDir バックアップ先のディレクトリ
 * @param {number} keepDays 保存する日数
 */
async function backup(backupDir, keepDays = 4) {
  if (!fs.existsSync(backupDir)) {
    fs.mkdirSync(backupDir, { recursive: true });
  }

  try {
    await db.exec("PRAGMA wal_checkpoint(PASSIVE);");
  } catch (err) {
    logger.warn(
      "チェックポイントの実行に失敗したけど、バックアップは続行するね:",
      err.message,
    );
  }

  // 1. ファイル名の生成
  const timestamp = new Date()
    .toISOString()
    .replace(/T/, "_")
    .replace(/:/g, "")
    .replace(/\..+/, "")
    .replace(/-/g, "");
  const targetPath = path.join(backupDir, `${timestamp}_level_system.db`);

  // 2. SQLiteのバックアップAPIを使用してコピー
  await new Promise((resolve, reject) => {
    const rawDb = db.db;
    if (!rawDb || typeof rawDb.backup !== "function") {
      return reject(new Error("SQLite backup method not found."));
    }
    const backupObj = rawDb.backup(targetPath);
    backupObj.step(-1, (err) => {
      if (err) reject(err);
      else resolve();
    });
  });

  // 3. 世代管理（keepDays以上前のファイルを削除）
  const now = Date.now();
  const files = fs.readdirSync(backupDir);
  for (const file of files) {
    if (!file.endsWith(".db")) continue;
    const filePath = path.join(backupDir, file);
    const stats = fs.statSync(filePath);
    // 指定日数を超えた古いファイルを削除
    if (now - stats.mtime.getTime() > keepDays * 24 * 60 * 60 * 1000) {
      fs.unlinkSync(filePath);
    }
  }

  return targetPath;
}

async function closeDb() {
  if (db) {
    await db.close();
    logger.info("🔒 データベース接続が閉じられました。");
  }
}

/**
 * ランキング集計用に全ユーザーの最新XPデータを取得する
 */
async function getAllUsersXp() {
  return await runWithRetry(() =>
    db.all(`SELECT user_id, t_xp, v_xp, last_message_at FROM users`),
  );
}

async function getAllUsers() {
  return await db.all("SELECT * FROM users");
}

async function deleteUser(userId) {
  return await transaction(async (tx) => {
    await tx.run("DELETE FROM users WHERE user_id = ?", [userId]);
    logger.info(`🗑️ データベースからユーザー ${userId} のデータを完全に削除したよ。`);
  });
}

module.exports = {
  initDb,
  transaction,
  getUser,
  createUser,
  begin,
  commit,
  rollback,
  execUpdate,
  getTopUsers,
  getUserRank,
  getAllUsersXp,
  getAllUsers,
  bulkUpdateXp,
  deleteUser,
  backup,
  closeDb,
};
