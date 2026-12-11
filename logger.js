// logger.js
const LOG_LEVELS = {
  DEBUG: 0,
  INFO: 1,
  WARN: 2,
  ERROR: 3,
};

// デフォルトは INFO にしておくよ
let currentLevel = LOG_LEVELS.INFO;

const logger = {
  // bot.js からレベルを設定するための関数
  setLevel: (levelName) => {
    if (LOG_LEVELS[levelName] !== undefined) {
      currentLevel = LOG_LEVELS[levelName];
    }
  },

  debug: (msg, ...args) => {
    if (currentLevel <= LOG_LEVELS.DEBUG)
      console.debug(`[DEBUG] ${msg}`, ...args);
  },
  info: (msg, ...args) => {
    if (currentLevel <= LOG_LEVELS.INFO) console.info(`[INFO] ${msg}`, ...args);
  },
  warn: (msg, ...args) => {
    if (currentLevel <= LOG_LEVELS.WARN) console.warn(`[WARN] ${msg}`, ...args);
  },
  error: (msg, ...args) => {
    if (currentLevel <= LOG_LEVELS.ERROR)
      console.error(`[ERROR] ${msg}`, ...args);
  },
};

module.exports = logger;
