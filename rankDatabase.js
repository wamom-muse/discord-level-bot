const sqlite3 = require("sqlite3");
const { open } = require("sqlite");
const path = require("path");
const logger = require("./logger.js");

const RANK_DB_NAME = "./data/ranking.db";
let rankDb;

/**
 * ==============================================================================
 * 📊 期間ランキング・キャッシュデータベース (rankDatabase.js)
 * ==============================================================================
 * 【概要】
 * 日間(Daily)・週間(Weekly)・月間(Monthly)・年間(Yearly)などの「基準時点」における
 * 全ユーザーのXPスナップショットを管理する、ランキング集計専用のサブ・データベースレイヤー。
 * メインDBの肥大化を防ぎつつ、「特定の期間内だけで誰がどれだけXPを稼いだか」という
 * 差分集計ロジックを極めて軽量に実現するためのデータストアとして機能する。
 * * 【主要機能】
 * 1. 独立したキャッシュテーブル構造
 * - `daily_cache` などの期間ごとに完全に分離されたテーブルを自動生成。
 * 各ユーザーの「その期間が始まった瞬間の累積XP」を静的に保持する。
 * 2. アトミックな一括リセット更新 (`updateCache`)
 * - 期間の切り替わり（例: 日付変更や週初め）の際、既存のスナップショットを全削除（`DELETE`）し、
 * メインDBから引っ張ってきた全ユーザーの最新XP状態をトランザクション内で一括挿入（`INSERT`）。
 * 一連の更新処理をアトミック（不可分）に行うことで、ランキングリセット中のデータ不整合を防止。
 * ==============================================================================
 */

/**
 * データベースの初期化
 * 4つの期間（日・週・月・年）それぞれのスナップショット用テーブルを作成
 */
async function initRankDb() {
  rankDb = await open({ filename: RANK_DB_NAME, driver: sqlite3.Database });

  const tables = [
    "daily_cache",
    "weekly_cache",
    "monthly_cache",
    "yearly_cache",
  ];

  for (const table of tables) {
    await rankDb.exec(`
      CREATE TABLE IF NOT EXISTS ${table} (
        user_id TEXT PRIMARY KEY,
        last_t_xp INTEGER DEFAULT 0,
        last_v_xp INTEGER DEFAULT 0
      )
    `);
  }
  logger.debug("ranking.db の初期化とテーブル作成が完了しました");
}

/**
 * 特定の期間テーブルから全データを取得
 */
async function getCache(tableName) {
  return await rankDb.all(`SELECT * FROM ${tableName}`);
}

/**
 * 特定の期間テーブルを最新のXP状態で一括更新（リセット）
 * @param {string} tableName
 * @param {Array} users [{user_id, t_xp, v_xp}, ...]
 */
async function updateCache(tableName, users) {
  // トランザクションで一括更新
  await rankDb.run("BEGIN TRANSACTION");
  try {
    // 既存のデータを全削除して最新のスナップショットにする
    await rankDb.run(`DELETE FROM ${tableName}`);

    const stmt = await rankDb.prepare(`
      INSERT INTO ${tableName} (user_id, last_t_xp, last_v_xp) VALUES (?, ?, ?)
    `);

    for (const user of users) {
      await stmt.run(user.user_id, user.t_xp, user.v_xp);
    }
    await stmt.finalize();
    await rankDb.run("COMMIT");
  } catch (err) {
    await rankDb.run("ROLLBACK");
    throw err;
  }
}

module.exports = {
  initRankDb,
  getCache,
  updateCache,
};
