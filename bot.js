require("dotenv").config();
const logger = require("./logger.js");
logger.setLevel(process.env.LOG_LEVEL || "INFO");

/**
 * ==============================================================================
 * 🚀 Discord Bot メインスクリプト (bot.js)
 * ==============================================================================
 * 【概要】
 * ユーザーのテキスト活動(Message)およびボイス活動(VC)を監視し、
 * 独自のXP(経験値)・レベルシステム、定期ランキング集計、自動ロール報酬、
 * および安全なデータベース同期を提供するコアシステム。
 * * 【主な機能・アーキテクチャ】
 * 1. アクティビティ監視 & XP計算
 * - テキスト: メッセージ長に応じたXP付与（クールダウン制御あり）
 * - ボイス: 秒単位のVC滞在レート計算（ミュート状態考慮、定期＆退出時精算）
 * 2. パフォーマンス最適化 (Queue & Cache 構造)
 * - 10秒ごとのバッチ一括書き込みにより、DB（SQLite等）へのI/O負荷を極小化
 * - 10分有効なユーザーデータキャッシュによる、頻繁なクエリの抑制
 * 3. 定期タスク・スケジューラー
 * - 擬似Cronパースによる柔軟なタイミングでのランキング集計とEmbed自動投稿
 * - 上位ランカーへの専用ロール自動付与およびランク外ユーザーからの自動剥奪
 * - 1時間ごとのローテーション式自動データベースバックアップ
 * 4. 堅牢なフォールトトレランス (生存戦略)
 * - 起動時の自動データ復元（クールダウン状態の復帰）およびVC先客スキャン
 * - 例外発生時の管理者へのDM自動通知
 * - SIGINT/SIGTERM を捕捉し、メモリ内XPの最終精算とDBコミットを保証する
 * 「セーフ・シャットダウン機構」および異常停止検知フラグ
 * * 【スラッシュコマンド】
 * - /rank   : 指定ユーザー（または自分）の現在のレベル、XP、順位、VC追跡状態を表示
 * - /top    : 指定カテゴリ（総合/テキスト/ボイス）の上位5名のランキングを表示
 * - /reload : 管理者限定。設定ファイルの再読み込みとタスクタイマーの再起動
 * ==============================================================================
 */

const TOKEN = process.env.DISCORD_TOKEN;
const CLIENT_ID = process.env.CLIENT_ID;
const GUILD_ID = process.env.GUILD_ID;
const RANKING_CHANNEL_ID = process.env.RANKING_CHANNEL_ID || null;
const MENTION_USER_ID = process.env.MENTION_USER_USUALLY_YOU || null;
const {
  Client,
  GatewayIntentBits,
  EmbedBuilder,
  SlashCommandBuilder,
  Routes,
  DiscordAPIError,
  PermissionFlagsBits,
  MessageFlags,
} = require("discord.js");
const { REST } = require("@discordjs/rest");
const SHUTDOWN_FLAG = "./data/normal_shutdown.flag";
const Database = require("./database.js");
const RankDatabase = require("./rankDatabase.js");
const RankingLogic = require("./rankingLogic.js");
const Logic = require("./logic.js");
const BACKUP_DIR = "./backup";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const KEEP_DAYS = 4;

const activeVoiceUsers = new Map();
const userCache = new Map();
const lastMessageTimes = new Map();

let lastSettlementTimestamp = Date.now();

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildVoiceStates,
    GatewayIntentBits.GuildMembers,
  ],
});

let dbUpdateQueue = new Set();
let backupTimer, rankingTimer, voiceTimer;

const fs = require("fs");
let rewardsConfig = {};
let rankingConfig = [];
let rankingRewards = {}; // キャッシュ用の変数

if (!process.env.DISCORD_TOKEN || !process.env.CLIENT_ID) {
  logger.error(
    "エラー: DISCORD_TOKEN または CLIENT_ID が .env に設定されていません。",
  );
  process.exit(1);
}
if (!GUILD_ID) {
  logger.error(
    "エラー: GUILD_ID が .env に設定されていません。ロール操作には必須だよ。",
  );
  process.exit(1); // ギルドIDがないなら動かす価値もないからね
}

function parseCron(cronString) {
  const parts = cronString.split(" ");
  return {
    minute: parts[0] === "*" ? "*" : parseInt(parts[0]),
    hour: parts[1] === "*" ? "*" : parseInt(parts[1]),
    day: parts[2] === "*" ? "*" : parseInt(parts[2]),
    month: parts[3] === "*" ? "*" : parseInt(parts[3]),
    dayOfWeek: parts[4] === "*" ? "*" : parseInt(parts[4]),
  };
}

function reloadRankingRewards() {
  try {
    rankingRewards = JSON.parse(
      fs.readFileSync("./ranking_rewards.json", "utf8"),
    );
    logger.debug("ranking_rewards.json をキャッシュしました");
  } catch (err) {
    logger.error("ranking_rewards.json の読み込みに失敗しました:", err.message);
  }
  try {
    const data = fs.readFileSync("./rewards.json", "utf8");
    rewardsConfig = JSON.parse(data);
  } catch (err) {
    // 設定が無い場合は報酬なしで動作する（rewards.example.json をコピーして作成）
    logger.warn(
      "rewards.json の読み込みに失敗しました。報酬なしで動作します:",
      err.message,
    );
    rewardsConfig = {};
  }
  try {
    // 1. 設定ファイルを読み直す
    const configData = fs.readFileSync("./ranking_config.json", "utf8");
    rankingConfig = JSON.parse(configData);

    // cronのパース処理（省略せずにしっかりやるんだよ）
    rankingConfig.forEach((cfg) => {
      cfg.parsedCron = parseCron(cfg.cron);
    });

    logger.debug("ranking_config.json を再読み込みしたよ。");

    // 2. タイマーを再起動して、新しい設定を反映させる！
    if (rankingTimer) {
      clearInterval(rankingTimer);
      logger.debug("古いランキングタイマーを停止したよ。");
    }
    return true;
  } catch (err) {
    // 設定が無い場合は定期ランキングなしで動作する
    // （ranking_config.example.json をコピーして作成）
    logger.warn(
      "ranking_config.json の読み込み・パースに失敗しました。定期ランキングなしで動作します:",
      err.message,
    );
    rankingConfig = [];
    return false;
  }
}

function setCache(userId, data) {
  userCache.set(userId, {
    ...data,
    expiresAt: Date.now() + 10 * 60 * 1000, // 10分後に失効
  });
}

function getCache(userId) {
  const cached = userCache.get(userId);
  if (!cached) return null;

  if (Date.now() > cached.expiresAt) {
    userCache.delete(userId);
    return null;
  }
  return cached;
}

async function getChannelSafely(channelId) {
  if (!channelId) return null;

  // 1. まずはキャッシュを探す
  let channel = client.channels.cache.get(channelId);
  if (channel) return channel;

  // 2. キャッシュになければFetchを試みる
  try {
    logger.debug(
      `[System] チャンネル ${channelId} がキャッシュにないから、直接Fetchするよ。`,
    );
    channel = await client.channels.fetch(channelId);
    return channel;
  } catch (err) {
    logger.error(
      `[Error] チャンネル ${channelId} の取得に失敗したよ: ${err.message}`,
    );
    return null;
  }
}

async function getMemberSafely(guild, userId) {
  try {
    return await guild.members.fetch(userId);
  } catch (err) {
    if (err instanceof DiscordAPIError && err.code === 10007) {
      // 10007 は Unknown Member (本当にサーバーにいない)
      return null;
    }
    // それ以外のエラー（タイムアウトや権限不足）はしっかりログに出す
    logger.error(`[MemberFetchError] User: ${userId}, Reason: ${err.message}`);
    throw err; // 上位の処理で適切にハンドルさせる
  }
}

// 秒数からXPを計算して「メモリ上」に蓄積する補助関数。
// レートは区間開始時点（入室・状態変化・前回精算の直後）に確定した
// data.rate を使う。精算時点の状態で過去の区間を遡って計算すると、
// 状態変化のタイミングで獲得量を操作できてしまうため。
function settleVoiceXp(data, elapsedMs) {
  if (!data || elapsedMs <= 0) return;

  const gain = (elapsedMs / 1000) * (data.rate || 0);

  if (gain > 0) {
    data.pendingXp += gain;
  }
}

// 追跡中ユーザーの区間を現在時刻で区切り、保存済みレートで精算してから
// 次の区間のレートを現在の状態で再計算する。
function settleAndRefreshRate(userId, member, now) {
  const data = activeVoiceUsers.get(userId);
  if (!data) return;
  settleVoiceXp(data, now - data.joinTime);
  data.joinTime = now;
  if (member) {
    data.member = member;
    data.channelId = member.voice.channelId;
    data.rate = Logic.calculateVoiceXpRate(member);
  }
}

async function updateXp(
  member,
  addedXp,
  mode = "text",
  originChannel = null,
  timestamp = null,
) {
  if (addedXp < 1) return;
  const userId = member.id;

  try {
    // キャッシュまたはDBから最新状態を取得
    let userData = getCache(userId) || (await Database.getUser(userId));

    const oldLvl = mode === "text" ? userData.t_lvl : userData.v_lvl;
    const oldTotalLvl = userData.t_lvl + userData.v_lvl;

    // メモリ上の値を更新
    if (mode === "text") {
      userData.t_xp += addedXp;
      userData.last_message_at = timestamp || Date.now();
      userData.t_lvl = Logic.calcLevelInfo(userData.t_xp).lvl;
    } else {
      userData.v_xp += addedXp;
      userData.v_lvl = Logic.calcLevelInfo(userData.v_xp).lvl;
    }

    setCache(userId, userData); // キャッシュ更新
    dbUpdateQueue.add(userId);

    logger.debug(
      `[DB:Queue] ${member.user.tag} のXPを更新。保存待ちリストに入れたよ（現在のXP: ${mode === "text" ? userData.t_xp : userData.v_xp}）`,
    ); // 追加 // 保存待ちリストに追加

    // 報酬判定（メモリ上の新旧レベルを比較）
    const currentLvl = mode === "text" ? userData.t_lvl : userData.v_lvl;
    const currentTotalLvl = userData.t_lvl + userData.v_lvl;

    if (currentLvl > oldLvl) {
      const cfg =
        rewardsConfig[mode === "text" ? "TEXT_REWARDS" : "VOICE_REWARDS"]?.[
          currentLvl.toString()
        ];
      if (cfg) {
        executeRewardActions(member, cfg, originChannel).catch((err) =>
          logger.error(err),
        );
      }
    }
    if (currentTotalLvl > oldTotalLvl) {
      for (let l = oldTotalLvl + 1; l <= currentTotalLvl; l++) {
        const cfg = rewardsConfig["TOTAL_REWARDS"]?.[l.toString()];
        if (cfg) {
          logger.info(`[Reward] 合計レベル ${l} の報酬を適用するよ。`);
          // 非同期のロール付与を安全に実行
          executeRewardActions(member, cfg, originChannel).catch((err) =>
            logger.error(err),
          );
        }
      }
    }
  } catch (err) {
    logger.error(`XP更新エラー: ${err.message}`);
  }
}

// 10秒ごとの一括書き込み
const flushDbQueue = async () => {
  if (dbUpdateQueue.size === 0) return;
  const ids = Array.from(dbUpdateQueue);
  const count = ids.length;
  dbUpdateQueue.clear();
  const updates = ids.map((id) => getCache(id)).filter(Boolean);
  try {
    await Database.bulkUpdateXp(updates);
    logger.debug(
      `[DB:Commit] ${count}件のデータをまとめてDBに刻み込んだよ。完璧だね。`,
    ); // 既存のログをより詳細に
  } catch (err) {
    logger.error("バッチ保存失敗:", err);
    ids.forEach((id) => dbUpdateQueue.add(id)); // 失敗時は次へ持ち越し
  }
};
setInterval(flushDbQueue, 10000);

async function notifyAdmin(client, errorMessage, logContext = "System") {
  if (!MENTION_USER_ID) return;
  try {
    const admin = await client.users.fetch(MENTION_USER_ID);
    await admin.send(
      `## ⚠️ システム通知\n**Context:** ${logContext}\n\`\`\`\n${errorMessage}\n\`\`\``,
    );
  } catch (dmErr) {
    logger.error("管理者へのDM通知に失敗したよ:", dmErr);
  }
}

// 報酬処理を独立した関数として定義（可読性の向上）
async function executeRewardActions(member, cfg, originChannel) {
  if (!cfg) return;

  const logContext = `[User: ${member.user.tag} (${member.id})]`;

  // 1. ロールの剥奪
  if (cfg.remove_roles?.length) {
    for (const rId of cfg.remove_roles) {
      try {
        if (member.roles.cache.has(rId)) {
          await member.roles.remove(rId);
          await new Promise((res) => setTimeout(res, 300)); // API保護のための短い待機
        }
      } catch (err) {
        const msg = `ロール剥奪失敗: ${err.message}`;
        logger.error(`${logContext} ${msg}`);
        notifyAdmin(client, msg, logContext);
      }
    }
  }
  // 2. ロールの付与
  if (cfg.add_roles?.length) {
    for (const rId of cfg.add_roles) {
      try {
        if (!member.roles.cache.has(rId)) {
          await member.roles.add(rId);
          await new Promise((res) => setTimeout(res, 300)); // API保護のための短い待機
        }
      } catch (err) {
        const msg = `ロール付与失敗: ${err.message}`;
        logger.error(`${logContext} ${msg}`);
        notifyAdmin(client, msg, logContext);
      }
    }
  }

  // 2. 通知処理
  if (cfg.message) {
    let dmSuccessful = false;

    // DM通知
    if (cfg.dm_notice) {
      await member
        .send(cfg.message)
        .then(() => {
          dmSuccessful = true;
        })
        .catch((err) => {
          const msg = `ユーザーへのDM通知失敗: ${err.message}`;
          logger.warn(`${logContext} ⚠️ ${msg}`);
          notifyAdmin(client, msg, logContext);
        });
    }

    // チャンネル通知（DMが未設定、またはDM送信に失敗した場合のバックアップとして機能させる設計例）
    // もし「常に両方送る」のが仕様なら、dmSuccessful の判定を外してください
    let targetChannel = null;
    if (cfg.notify_channel === "AUTO" && originChannel) {
      targetChannel = originChannel;
    } else if (cfg.notify_channel && cfg.notify_channel !== "AUTO") {
      targetChannel = await getChannelSafely(cfg.notify_channel);
    }

    if (targetChannel && (!dmSuccessful || cfg.force_channel_notice)) {
      await targetChannel.send(`${member} ${cfg.message}`).catch((err) => {
        const msg = `チャンネル通知失敗: ${err.message}`;
        logger.error(`${logContext} ${msg}`);
        notifyAdmin(client, msg, logContext);
      });
    }
  }
}

// --- 精算用の補助ロジック ---
async function processVoiceSettle(userId, data, now) {
  const guild = client.guilds.cache.get(GUILD_ID);
  if (!guild) return;

  // 今回の計算対象時間をここで確定させる
  const startTime = Math.max(data.joinTime, lastSettlementTimestamp || 0);
  const elapsedMs = now - startTime;

  // 計算を試みた以上、次に備えて joinTime はエラーの有無に関わらず更新しておく
  // これを try の外に出すか、finally で確実に実行しないと、二重加算（ドリフト）が起きるよ
  data.joinTime = now;

  if (elapsedMs <= 0) return;

  try {
    const member = await getMemberSafely(guild, userId);

    if (!member) {
      logger.warn(`[Voice] ${userId} が見つからないため削除したよ。`);
      activeVoiceUsers.delete(userId);
      return;
    }

    // 区間開始時点のレートで pendingXp に加算
    settleVoiceXp(data, elapsedMs);

    // 1以上溜まっていたらDBへ
    if (data.pendingXp >= 1) {
      const xpToSave = Math.floor(data.pendingXp);
      await updateXp(member, xpToSave, "voice", null);
      data.pendingXp -= xpToSave;
    }

    if (!member.voice.channelId) {
      // 退室イベントを取りこぼしていた場合は追跡を終了する
      activeVoiceUsers.delete(userId);
    } else {
      // 次の区間のレートを現在の状態で確定する
      data.channelId = member.voice.channelId;
      data.member = member;
      data.rate = Logic.calculateVoiceXpRate(member);
    }
  } catch (err) {
    // APIエラーなどの場合は、pendingXp に計算分が保持されたまま次回に持ち越されるよ
    logger.error(
      `[Voice] ${userId} の精算中にエラーが発生したけど、XPは溜めたままにしておくね:`,
      err,
    );
  }
}

async function updateRankingRoles(rankingId, topList) {
  logger.debug(
    `ランキング更新開始: ID=${rankingId}, データ件数=${topList.length}`,
  );

  const rewards = rankingRewards[rankingId];

  if (!rewards) {
    logger.error(`ランキング報酬設定が見つかりません: ${rankingId}`);
    return;
  }

  const guild = client.guilds.cache.get(GUILD_ID);
  if (!guild) {
    logger.error(`ギルドが見つかりません: ${GUILD_ID}`);
    return;
  }

  for (const reward of rewards) {
    const role = guild.roles.cache.get(reward.role_id);
    if (!role) {
      logger.warn(
        `ロールが見つかりません: ${reward.role_id} (Rank: ${reward.min}-${reward.max})`,
      );
      continue;
    }

    logger.debug(
      `処理中ロール: ${role.name} (${reward.min}位〜${reward.max}位)`,
    );

    const currentHolders = role.members;

    const targetUserIds = new Set(
      topList.slice(reward.min - 1, reward.max).map((item) => item.user_id),
    );

    logger.info(
      `対象ユーザー数: ${targetUserIds.size}名 / 現在の保持者数: ${currentHolders.size}名`,
    );

    // A. ランク外になった人から剥奪
    for (const [memberId, member] of currentHolders) {
      if (!targetUserIds.has(memberId)) {
        logger.debug(`ランク外のため剥奪: ${member.user.tag} (${memberId})`);

        // API制限を考慮しつつ処理
        await new Promise((res) => setTimeout(res, 1000));
        await member.roles
          .remove(role)
          .catch((err) => logger.error(`剥奪失敗: ${memberId}`, err));
      }
    }

    // B. 新たにランクインした人に付与
    for (const userId of targetUserIds) {
      try {
        const member = await getMemberSafely(guild, userId);
        if (!member) {
          logger.warn(
            `[Ranking] ユーザー ${userId} はもうギルドにいないみたいだね。ロール操作をスキップするよ。`,
          );
          continue;
        }

        if (!member.roles.cache.has(role.id)) {
          logger.debug(`ランクインのため付与: ${member.user.tag} (${userId})`);
          await new Promise((res) => setTimeout(res, 1000));
          await member.roles.add(role);
        }
      } catch (err) {
        // APIのレートリミットや一時的な切断などの場合
        logger.error(
          `[Ranking] ユーザー ${userId} のロール更新に失敗。スキップして次にいくよ。`,
        );
        continue;
      }
    }
  }
  logger.info(`ランキング更新完了: ID=${rankingId}`);
}

/**
 * ユーザーが現在のレベルに基づいて本来持っているべきロールの配列を算出する
 */
function getExpectedRoles(userData) {
  const expectedRoles = new Set();
  if (!rewardsConfig) return [];

  // 1. テキストレベルの報酬チェック
  for (let l = 1; l <= userData.t_lvl; l++) {
    const cfg = rewardsConfig["TEXT_REWARDS"]?.[l.toString()];
    if (cfg && cfg.add_roles) {
      cfg.add_roles.forEach((id) => expectedRoles.add(id));
    }
  }

  // 2. ボイスレベルの報酬チェック
  for (let l = 1; l <= userData.v_lvl; l++) {
    const cfg = rewardsConfig["VOICE_REWARDS"]?.[l.toString()];
    if (cfg && cfg.add_roles) {
      cfg.add_roles.forEach((id) => expectedRoles.add(id));
    }
  }

  // 3. 合計レベルの報酬チェック
  const totalLvl = userData.t_lvl + userData.v_lvl;
  for (let l = 1; l <= totalLvl; l++) {
    const cfg = rewardsConfig["TOTAL_REWARDS"]?.[l.toString()];
    if (cfg && cfg.add_roles) {
      cfg.add_roles.forEach((id) => expectedRoles.add(id));
    }
  }

  return Array.from(expectedRoles);
}

/**
 * 1分に1人ずつ、ズレているロールを安全に修正していくキュー処理（レート制限対策）
 */
async function processPatrolQueue(usersToFix, guild) {
  if (usersToFix.length === 0) {
    logger.info(
      "🏁 【パトロール】修正が必要なアクティブユーザーは誰もいませんでした。完璧です！",
    );
    return;
  }

  logger.info(
    `🚀 【パトロール】${usersToFix.length} 人の低速ロール同期を開始します（間隔: 60秒）`,
  );
  let index = 0;

  const intervalId = setInterval(async () => {
    if (index >= usersToFix.length) {
      clearInterval(intervalId);
      logger.info(
        "🏁 【パトロール】すべてのユーザーのロール同期が安全に完了したよ！",
      );
      return;
    }

    const task = usersToFix[index];
    index++;

    try {
      const member = await guild.members.fetch(task.userId).catch(() => null);
      if (!member) {
        logger.warn(
          `【パトロール】ユーザー ${task.userId} がサーバーにいないためスキップします。`,
        );
        return;
      }

      logger.info(
        `🔄 【パトロール】(${index}/${usersToFix.length}) ${member.user.tag} のロールを同期中...`,
      );

      // 本来持っているべきなのに、現在持っていないロールを付与
      for (const roleId of task.rolesToAdd) {
        if (!member.roles.cache.has(roleId)) {
          await member.roles.add(roleId);
          logger.info(`  ➕ ロール付与: ${roleId}`);
          await sleep(1000); // 連続付与による負荷を避けるための安全弁
        }
      }
    } catch (err) {
      logger.error(
        `❌ 【パトロール】ユーザー ${task.userId} の処理中にエラーが発生したよ:`,
        err,
      );
    }
  }, 60000); // 💡 1分に1人の超安全インターバル
}

/**
 * パトロールおよび退会ユーザー清掃のメイン実行関数
 */
async function runWeeklyRolePatrol() {
  logger.info(
    "🔍 【パトロール】週次ロール監査および退会ユーザーの清掃を開始するよ...",
  );

  try {
    const guild = await client.guilds.fetch(GUILD_ID);
    if (!guild) return logger.error("❌ 指定されたギルドが見つからないよ。");

    // database.js に新設したgetAllUsersで全件取得
    const allUsers = await Database.getAllUsers();
    const usersToFix = [];
    let deleteCount = 0;

    for (const rawUser of allUsers) {
      const userId = rawUser.user_id;

      try {
        // 1. サーバーにユーザーが実在するかフェッチして生存確認
        const member = await guild.members.fetch(userId);

        // 存在するなら、合計レベル10以上のロール監査へ回す
        const userData = {
          userId: userId,
          t_xp: rawUser.t_xp,
          v_xp: rawUser.v_xp,
          t_lvl: rawUser.t_lvl,
          v_lvl: rawUser.v_lvl,
        };

        if (userData.t_lvl + userData.v_lvl < 10) continue;

        const expectedRoles = getExpectedRoles(userData);
        if (expectedRoles.length > 0) {
          usersToFix.push({
            userId: userData.userId,
            rolesToAdd: expectedRoles,
          });
        }
      } catch (err) {
        // 2. Discord API が「Unknown Member」を返したら退会済みなので抹消
        if (err.code === 10007 || err.status === 404) {
          logger.warn(
            `👤 ユーザー ${userId} は退会済みのため、データベースから削除します。`,
          );

          // database.js の deleteUser を実行
          await Database.deleteUser(userId);

          // メモリ上のキャッシュも同期して消去
          userCache.delete(userId);
          deleteCount++;
        } else {
          logger.error(
            `❌ ユーザー ${userId} の生存確認中に予期せぬエラーが発生したよ:`,
            err,
          );
        }
      }

      // 生存確認APIの連打を抑えるためのわずかなウェイト
      await sleep(200);
    }

    logger.info(
      `扫 【清掃完了】今回は合計 ${deleteCount} 件の退会済みデータを削除したよ。`,
    );

    // 3. 生き残っているユーザーへの低速ロール付与を開始
    await processPatrolQueue(usersToFix, guild);
  } catch (err) {
    logger.error("❌ 【パトロール】監査中にエラーが発生したよ:", err);
  }
}

function setupPatrolTimer() {
  // 1分ごとに時計をチェック
  setInterval(() => {
    const now = new Date();
    // 毎週日曜日(0) の 朝4時0分 に自動実行（一番サーバーが空いている時間帯）
    if (now.getDay() === 0 && now.getHours() === 4 && now.getMinutes() === 0) {
      runWeeklyRolePatrol();
    }
  }, 60000);
  logger.info(
    "🛡️ 週次自動ロールパトロールタイマーをセットしたよ（毎週日曜日 AM 4:00 稼働）",
  );
}

const initializeDatabases = async () => {
  await Database.initDb();
  await RankDatabase.initRankDb();
  logger.info("DB接続・初期化完了");
};

const registerSlashCommands = async () => {
  const commands = [
    new SlashCommandBuilder()
      .setName("rank")
      .setDescription("ステータスを確認します")
      .addUserOption((option) =>
        option
          .setName("user")
          .setDescription("確認したいユーザーを選択（未指定なら自分自身）")
          .setRequired(false),
      ),
    new SlashCommandBuilder()
      .setName("top")
      .setDescription("ランキングを表示します")
      .setDMPermission(false)
      .addStringOption((opt) =>
        opt
          .setName("category")
          .setDescription("TextかVoiceか")
          .setRequired(true)
          .addChoices(
            { name: "Total", value: "total_xp" },
            { name: "Text", value: "t_xp" },
            { name: "Voice", value: "v_xp" },
          ),
      ),
    new SlashCommandBuilder()
      .setName("reload")
      .setDescription("報酬設定ファイルを再読み込みします")
      .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),
  ].map((cmd) => cmd.toJSON());
  const rest = new REST({ version: "10" }).setToken(TOKEN);
  try {
    if (GUILD_ID) {
      await rest.put(Routes.applicationGuildCommands(CLIENT_ID, GUILD_ID), {
        body: commands,
      });
      logger.info("ギルドコマンドを登録しました（即時反映）");

      await rest.put(Routes.applicationCommands(CLIENT_ID), {
        body: [],
      });
      logger.debug("グローバルコマンドを削除（同期）しました");
    } else {
      await rest.put(Routes.applicationCommands(CLIENT_ID), {
        body: commands,
      });
      logger.warn("グローバルコマンドを登録しました（反映まで最大1時間）");
    }
  } catch (error) {
    logger.error("コマンド登録エラー:", error);
  }
};

const setupVoiceXPTimers = () => {
  let lastSettlementMin = -1;
  let isVoiceSettling = false;

  voiceTimer = setInterval(async () => {
    if (isVoiceSettling) return;

    const now = Date.now();
    const intervalMs = 10 * 60 * 1000; // 10分

    // 前回の精算予定時刻から10分以上経過しているかチェック
    if (now - lastSettlementTimestamp >= intervalMs) {
      isVoiceSettling = true;

      const currentSettlementTime = now;

      try {
        logger.debug(
          `[Voice] 定期精算を開始。前回から ${Math.floor((now - lastSettlementTimestamp) / 1000)}秒 経過。`,
        );

        // 全ユーザーを精算
        await Promise.all(
          Array.from(activeVoiceUsers.entries()).map(([userId, data]) =>
            processVoiceSettle(userId, data, currentSettlementTime),
          ),
        );

        // すべての処理が終わったら、今回の基準時刻を保存
        lastSettlementTimestamp = currentSettlementTime;

        // もしDB保存を実装するならここだね
        // await Database.setSystemConfig('last_voice_settlement', lastSettlementTimestamp);
      } catch (err) {
        logger.error("ボイス精算中にエラーが発生したよ:", err);
      } finally {
        isVoiceSettling = false;
      }
    }
  }, 30000); // チェック頻度は30秒のままでOK
};

const setupRankingTimer = () => {
  logger.debug(`[RankingCheck] スケジューラー設定を開始するよ`);
  let lastProcessedMin = -1;
  let isRankingProcessing = false;
  if (rankingTimer) clearInterval(rankingTimer);

  rankingTimer = setInterval(async () => {
    if (isRankingProcessing) return;
    const now = new Date();
    const currentMin = now.getMinutes();
    const currentHour = now.getHours();
    const currentDate = now.getDate();
    const currentMonth = now.getMonth() + 1; // 1-12
    const currentDay = now.getDay(); // 0(日)-6(土)

    rankingConfig.forEach((cfg) => {
      if (!cfg.parsedCron) return;
      const p = cfg.parsedCron;

      // 現在時刻とターゲット時刻を比較するために、今日のターゲット時刻を作成
      const targetTime = new Date(now);
      if (p.hour !== "*") targetTime.setHours(p.hour);
      if (p.minute !== "*") targetTime.setMinutes(p.minute);
      targetTime.setSeconds(0);

      // もし既に今日の時間が過ぎていたら、明日の同時刻にする
      if (targetTime < now) {
        targetTime.setDate(targetTime.getDate() + 1);
      }

      // 差分を分単位で計算
      const diffMs = targetTime - now;
      const totalDiffMin = Math.floor(diffMs / (1000 * 60));
      const hours = Math.floor(totalDiffMin / 60);
      const mins = totalDiffMin % 60;

      // 条件なしでログを出す（これでいつでも「あと何時間何分」か分かるよ）
      logger.debug(
        `[RankingCheck] 次のタスク: ${cfg.title} (予定: ${p.hour}:${p.minute}) - あと ${hours}時間 ${mins}分`,
      );
    });

    // 1分間に1度だけ実行
    if (currentMin === lastProcessedMin) return;
    lastProcessedMin = currentMin;

    // 実行すべきランキングを特定（設定ファイルの順序を維持）
    const tasksToRun = rankingConfig.filter((cfg) => {
      const p = cfg.parsedCron;

      const matchMin = p.minute === "*" || p.minute === currentMin;
      if (matchMin) logger.debug(`[Ranking] 分が一致したよ: ${currentMin}分`);
      const matchHour = p.hour === "*" || p.hour === currentHour;
      const matchDate = p.day === "*" || p.day === currentDate;
      const matchMonth = p.month === "*" || p.month === currentMonth;
      const matchDay = p.dayOfWeek === "*" || p.dayOfWeek === currentDay;

      return matchMin && matchHour && matchDate && matchMonth && matchDay;
    });

    if (tasksToRun.length === 0) return;

    isRankingProcessing = true;

    logger.info(`[Ranking] ${tasksToRun.length} 件の集計タスクを開始します...`);

    try {
      // 1. メインDBから「現在のスナップショット」を1回だけ取得
      const currentSnap = await Database.getAllUsersXp();
      const rankingChannel = await getChannelSafely(RANKING_CHANNEL_ID);

      if (!rankingChannel) {
        throw new Error(
          "ランキング投稿先チャンネルにアクセスできないよ。権限かIDを確認しなよ。",
        );
      }

      // 2. 設定の優先順位（上の行）に従ってループ実行
      for (const cfg of tasksToRun) {
        // 前回値を読み込み
        const lastCache = await RankDatabase.getCache(cfg.table);

        // 集計
        const results = RankingLogic.aggregateRanking(currentSnap, lastCache);

        // Embed構築
        const embed = RankingLogic.buildRankingEmbed(cfg.title, results);

        // 投稿
        await rankingChannel.send({ embeds: [embed] });
        logger.info(`ランキング投稿完了: ${cfg.title}`);

        // 3. 更新が有効な場合のみ、ランキングDBを上書き
        if (cfg.update_db) {
          await RankDatabase.updateCache(cfg.table, currentSnap);
          logger.info(`データベース更新完了: ${cfg.table}`);
        }

        await updateRankingRoles(cfg.id, results.topTotal); // 総合ランキングの結果を渡す

        // API制限対策の微小待機
        await new Promise((resolve) => setTimeout(resolve, 2000));
      }
    } catch (err) {
      logger.error("ランキングバッチ処理エラー:", err);
    } finally {
      isRankingProcessing = false;
    }
  }, 10000);
};

const restoreUserCooldowns = async () => {
  let allUsers = [];
  try {
    // DB操作は時間がかかるから、awaitで待つ必要があるんだ
    allUsers = await Database.getAllUsersXp();

    for (const user of allUsers) {
      if (user.last_message_at) {
        lastMessageTimes.set(user.user_id, parseInt(user.last_message_at));
      }
    }
    if (lastMessageTimes.size >= 1) {
      logger.info(`${lastMessageTimes.size}件のクールダウン情報を復元したよ。`);
    }
  } catch (err) {
    logger.error("データの読み込みに失敗:", err);
    // ここでエラーを投げ直すか、呼び出し元でどう扱うか決めておくとより親切だね
  }
};

const handleStartupBackup = async () => {
  try {
    logger.debug("起動時バックアップを開始します...");
    const firstPath = await Database.backup(BACKUP_DIR, KEEP_DAYS);
    logger.info(`［起動時バックアップ完了］: ${firstPath}`);
    await sleep(100);
  } catch (err) {
    logger.error("［起動時バックアップ失敗］:", err);
  }
};

const scheduleNextBackup = () => {
  const now = new Date();
  const nextHour = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate(),
    now.getHours() + (now.getMinutes() >= 1 ? 1 : 0),
    1,
    0,
    0,
  );
  const delay = nextHour.getTime() - now.getTime();

  backupTimer = setTimeout(async () => {
    try {
      await Database.backup(BACKUP_DIR, KEEP_DAYS);
      logger.debug("定期バックアップ完了");
    } catch (err) {
      logger.error("定期バックアップ失敗:", err);
      if (MENTION_USER_ID) {
        const user = await client.users.fetch(MENTION_USER_ID);
        await user.send(`⚠️ バックアップ失敗\n\`\`\`\n${err.message}\n\`\`\``);
      }
    }
    scheduleNextBackup(); // 再帰的に次を予約
  }, delay);
};

const checkLastShutdownStatus = async () => {
  if (!MENTION_USER_ID) return;
  try {
    await fs.promises.access(SHUTDOWN_FLAG);
    await fs.promises.unlink(SHUTDOWN_FLAG);
    logger.debug("正常終了フラグを回収したよ。");
  } catch (err) {
    if (err.code === "ENOENT") {
      const admin = await client.users.fetch(MENTION_USER_ID);
      await admin.send("## ⚠️ システム通知\nBotが異常停止から復旧しました。");
    }
  }
};

const CheckParticipatingVC = () => {
  logger.debug("現在VCに参加しているユーザーのスキャンを開始するよ。");
  const guild = client.guilds.cache.get(GUILD_ID);
  if (guild) {
    let scanCount = 0;
    // ギルド内のすべてのボイスチャンネルの状態をチェックする
    guild.voiceStates.cache.forEach((voiceState) => {
      const member = voiceState.member;
      const channelId = voiceState.channelId;

      // ボット自身を除外し、チャンネルに入っているユーザーを追跡対象にする
      if (member && !member.user.bot && channelId) {
        const userId = member.id;
        if (!activeVoiceUsers.has(userId)) {
          activeVoiceUsers.set(userId, {
            joinTime: Date.now(),
            pendingXp: 0.0,
            member: member,
            channelId: channelId,
            rate: Logic.calculateVoiceXpRate(member),
          });
          scanCount++;
        }
      }
    });
    if (scanCount >= 1) {
      logger.info(`${scanCount} 名の「先客」を追跡対象に追加したよ。`);
    }
  } else {
    logger.warn(
      "⚠️ ギルドが見つからないから、事前スキャンをスキップしたよ。GUILD_IDは正しいかな？",
    );
  }
};

// --- イベントハンドラ ---
client.once("clientReady", async () => {
  try {
    logger.info(`${client.user.tag} でログインしたよ。準備を始めるね。`);

    // 1. まずはDB接続。これが全ての基盤だ。
    await initializeDatabases();
    await sleep(2000); // 接続直後の安定化

    // 2. データ復元（バックアップより先にやる。軽いからね）
    logger.debug("クールダウン情報の復元を開始...");
    await restoreUserCooldowns();
    await sleep(1000);

    // 3. バックアップ（これが一番重いしロックしやすい）
    // 起動直後のバックアップでコケるなら、少し遅らせるのが正解だよ
    setTimeout(async () => {
      try {
        logger.debug("バックアップ処理をバックグラウンドで開始するよ...");
        await handleStartupBackup();
      } catch (err) {
        logger.error(
          "起動時バックアップでエラーが出たけど、Botの動作は継続するよ:",
          err.message,
        );
      }
    }, 5000); // 5秒後に実行

    // 4. Discord側の設定
    await registerSlashCommands();
    reloadRankingRewards();
    CheckParticipatingVC();
    setupVoiceXPTimers();
    setupRankingTimer();
    setupPatrolTimer();
    scheduleNextBackup();
    await checkLastShutdownStatus();

    logger.info("🚀 全てのシステムが正常にオンラインになったよ。");
  } catch (err) {
    logger.error("致命的な起動エラーだよ:", err);
    // ここで即 exit すると再起動ループが早すぎるから、少し待ってから死ぬのがマナーかな
    setTimeout(() => process.exit(1), 5000);
  }
});
client.on("voiceStateUpdate", async (oldState, newState) => {
  try {
    // 対象ギルド以外のイベントは無視する
    if (newState.guild.id !== GUILD_ID) return;

    const member = newState.member;
    if (!member || member.user.bot) return;

    const userId = member.id;
    const now = Date.now();
    const guild = newState.guild;

    const isJoined = !oldState.channelId && newState.channelId;
    const isLeft = oldState.channelId && !newState.channelId;
    const isMoved =
      oldState.channelId &&
      newState.channelId &&
      oldState.channelId !== newState.channelId;
    const isMuteChanged =
      oldState.selfMute !== newState.selfMute ||
      oldState.selfDeaf !== newState.selfDeaf ||
      oldState.mute !== newState.mute ||
      oldState.deaf !== newState.deaf;

    if (!isJoined && !isLeft && !isMoved && !isMuteChanged) return;

    // 自分の入退室・移動・ミュート変化は、同室メンバーのレートにも影響する。
    // 影響を受けるチャンネルの追跡中ユーザー全員について、まず区間開始時点の
    // レートで精算して区間を切り、その後に現在の状態でレートを再計算する。
    const affectedChannelIds = new Set(
      [oldState.channelId, newState.channelId].filter(Boolean),
    );
    for (const [trackedId, data] of activeVoiceUsers) {
      if (trackedId === userId) continue;
      if (!affectedChannelIds.has(data.channelId)) continue;
      const trackedMember =
        guild.members.cache.get(trackedId) || data.member;
      settleAndRefreshRate(trackedId, trackedMember, now);
    }

    if (isJoined) {
      activeVoiceUsers.set(userId, {
        joinTime: now,
        pendingXp: 0.0,
        member: member,
        channelId: newState.channelId,
        rate: Logic.calculateVoiceXpRate(member),
      });
      logger.debug(
        `[Voice:Join] ${member.user.tag} が参加したよ。追跡を開始するね。`,
      );
      return;
    }

    const data = activeVoiceUsers.get(userId);
    if (!data) return;

    // 退室・移動・ミュート変更：区間開始時点のレートで精算する
    settleVoiceXp(data, now - data.joinTime);
    data.joinTime = now;

    if (isLeft) {
      logger.debug(
        `[Voice:Leave] ${data.member.user.tag} が退出したよ。最終精算に入るね。`,
      );
      // 退室時：溜まった pendingXp を即座に DB へ書き込んで削除
      if (data.pendingXp >= 1) {
        await updateXp(data.member, data.pendingXp, "voice", null);
      }
      activeVoiceUsers.delete(userId);
    } else {
      // 移動・ミュート変更：次の区間のレートを現在の状態で確定する
      data.member = member;
      data.channelId = newState.channelId;
      data.rate = Logic.calculateVoiceXpRate(member);
    }
  } catch (err) {
    logger.error(`[VoiceStateUpdate Error] ${err.message}`);
  }
});

client.on("messageCreate", async (message) => {
  if (message.author.bot || !message.guild) return;
  // 対象ギルド以外の活動ではXPを付与しない
  if (message.guild.id !== GUILD_ID) return;

  try {
    const now = Date.now();
    const lastTime = lastMessageTimes.get(message.author.id) || 0;
    const addedXp = Logic.calculateTextXp(message.content.length, lastTime);
    if (addedXp < 1) return;

    lastMessageTimes.set(message.author.id, now);
    await updateXp(message.member, addedXp, "text", message.channel, now);
  } catch (err) {
    logger.error(`[MessageCreate Error] ${err.message}`);
  }
});

client.on("interactionCreate", async (interaction) => {
  if (!interaction.isChatInputCommand()) return;

  if (interaction.commandName === "rank") {
    // 1. 対象となるユーザーを特定
    const targetUser = interaction.options.getUser("user") || interaction.user;
    const isSelf = targetUser.id === interaction.user.id;

    await interaction.reply({
      embeds: [
        {
          title: `📊 ${targetUser.username}'s Rank`,
          description: "データを照会中...",
          color: 0xcccccc,
        },
      ],
    });

    try {
      const userId = targetUser.id;

      // 2. データの取得（キャッシュまたはDB）
      let data = getCache(userId);
      if (!data) {
        data = await Database.getUser(userId);
        setCache(userId, data);
      }

      // 3. 各カテゴリーの順位を並列で取得
      const [tRank, vRank, totalRank] = await Promise.all([
        Database.getUserRank(userId, "t_xp"),
        Database.getUserRank(userId, "v_xp"),
        Database.getUserRank(userId, "total_xp"),
      ]);

      const makeBar = (xp, rankLabel) => {
        const { lvl, base, nextReq } = Logic.calcLevelInfo(xp);
        const progress = xp - base;
        let filled = Math.floor((progress / nextReq) * 10);
        filled = Math.max(0, Math.min(10, filled));
        return `順位: **${rankLabel}位** Lv.${lvl} (${progress}/${nextReq} XP)\n${"🟦".repeat(filled)}${"⬜".repeat(10 - filled)}`;
      };

      const totalXp = (data.t_xp || 0) + (data.v_xp || 0);

      const isTracking = activeVoiceUsers.has(userId);

      const embed = new EmbedBuilder()
        .setTitle(`📊 ${targetUser.username}'s Rank`)
        .setThumbnail(targetUser.displayAvatarURL())
        .addFields(
          { name: "💬 テキストレベル", value: makeBar(data.t_xp, tRank) },
          { name: "🎙️ ボイスレベル", value: makeBar(data.v_xp, vRank) },
          {
            name: "✨ 合計XP順位",
            value: `**総合第 ${totalRank} 位** (${totalXp.toLocaleString()} XP)`,
          },
          {
            name: "📡 VC追跡状況",
            value: isTracking ? "✅ 追跡中だよ" : "❌ 追跡されてないね",
          },
        )
        .setColor(isSelf ? 0x2ecc71 : 0x3498db) // 自分なら緑、他人なら青にする演出
        .setTimestamp();

      // 4. 結果を反映
      await interaction.editReply({ embeds: [embed] });
    } catch (err) {
      logger.error("エラー rankコマンドで失敗:", err);
      await interaction.editReply({
        content: "ランク情報の取得に失敗しました",
        embeds: [],
      });
    }
  } else if (interaction.commandName === "top") {
    await interaction.deferReply();
    if (!interaction.guild) return;

    const category = interaction.options.getString("category");
    const labels = { t_xp: "Text XP", v_xp: "Voice XP", total_xp: "Total XP" };

    try {
      const topUsers = await Database.getTopUsers(category);

      if (!topUsers || topUsers.length === 0) {
        return interaction.editReply({
          content: "［データが見つかりませんでした］",
        });
      }

      const fields = await Promise.all(
        topUsers.map(async (data, index) => {
          let displayName = "Unknown User";
          try {
            // getMemberSafely を使い、失敗しても全体を止めない
            const member = await getMemberSafely(
              interaction.guild,
              data.user_id,
            );
            if (member) {
              displayName = member.displayName;
            } else {
              displayName = `退去済みユーザー(${data.user_id})`;
            }
          } catch (err) {
            logger.warn(
              `[TopCommand] ユーザー ${data.user_id} の取得に失敗したよ。`,
            );
          }

          // XPの値をカテゴリに合わせて選択
          const xpValue = data[category] || 0;

          return {
            name: `${index + 1}. ${displayName}`,
            value: `⠀⠀**${xpValue.toLocaleString()} XP** (💬: ${data.t_xp} / 🎙️: ${data.v_xp})`,
            inline: false,
          };
        }),
      );

      await interaction.editReply({
        embeds: [
          {
            title: `🏆 レベルランキング (${labels[category]})`,
            color: 0xffd700,
            fields: fields,
            footer: { text: "上位5名を表示中" },
            timestamp: new Date(),
          },
        ],
      });
    } catch (err) {
      logger.error("Top command error:", err);
      await interaction.editReply("ランキングの取得中にエラーが発生したよ。");
    }
  }

  if (interaction.commandName === "reload") {
    // 1. 実行者が君（管理者）かどうかを判定
    if (interaction.user.id !== MENTION_USER_ID) {
      return interaction.reply({
        content:
          "君にはこのコマンドを動かす権限はないよ。僕のマスターに頼んでみてかな？",
        flags: [MessageFlags.Ephemeral],
      });
    }

    // 2. 再読み込み実行
    try {
      Logic.reloadConfig(); // XP係数設定の再読み込み
      reloadRankingRewards(); // データの更新だけを行う
      setupRankingTimer(); // タイマーの再起動（内部で clearInterval してから setInterval）

      await interaction.reply({
        content: "✅ 設定ファイルを再読み込みして、タイマーを再起動したよ。",
        flags: [MessageFlags.Ephemeral],
      });
    } catch (err) {
      logger.error("リロード失敗:", err);
      await interaction.reply({
        content: `リロード中にエラーが発生したよ: \`${err.message}\``,
        flags: [MessageFlags.Ephemeral],
      });
    }
  }
});

// --- クリーンアップと安全な終了処理 ---
async function shutdown(signal) {
  logger.info(`\n${signal} を受信しました。クリーンアップを開始します...`);
  const now = Date.now();

  try {
    // 1. 各種タイマーの停止（イベントループを空にするために必須）
    if (typeof backupTimer !== "undefined") clearInterval(backupTimer);
    if (typeof rankingTimer !== "undefined") clearInterval(rankingTimer);
    if (typeof voiceTimer !== "undefined") clearInterval(voiceTimer);

    // 2. メモリ上のボイスXPを強制精算
    const now = Date.now();
    await Promise.all(
      Array.from(activeVoiceUsers.entries()).map(([userId, data]) =>
        processVoiceSettle(userId, data, now),
      ),
    );

    // 2. 最後にキューに残っている全データを一括書き込み（これが「自然な終了」への最短ルート）
    logger.info("最終データをDBに書き込み中...");
    await flushDbQueue();

    // 3. 正常終了フラグの作成
    fs.writeFileSync(SHUTDOWN_FLAG, "OK");
    logger.info("🏁 正常終了フラグを作成しました。");

    // 4. Discord Clientの切断（ネットワーク接続の解放）
    await client.destroy();
    logger.info("📡 Discordから切断しました。");

    // 5. データベース接続を閉じる
    logger.info("📂 データベース接続を閉じています...");
    await Database.closeDb();

    logger.info("👋 すべてのリソースを解放したよ。");

    process.exit(0);
  } catch (err) {
    logger.error("シャットダウン中にエラーが発生したよ:", err);
    // 異常時は仕方ないから強制終了させる
    process.exit(1);
  }
}

// OSからの停止信号をキャッチ
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

client.login(TOKEN);
