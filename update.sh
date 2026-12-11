#!/bin/bash
# discord-level-bot 本番ディレクトリで実行すると、最新 main を取得して反映・再起動する。
# 本番ディレクトリは git クローンではない前提（一時 clone して rsync でコードだけ同期）。
# 保持対象: .env / data/ / backup/ / config/logic.json / rewards.json /
#           ranking_config.json / ranking_rewards.json / docker-compose.override.yml
set -uo pipefail

if [ "${UPDATE_SH_REEXEC:-}" != "1" ]; then
  APP_DIR="$(cd "$(dirname "$0")" && pwd)"
  TMP_SELF="$(mktemp /tmp/level-update-XXXXXX.sh)"
  cp "$0" "$TMP_SELF"
  UPDATE_SH_REEXEC=1 UPDATE_APP_DIR="$APP_DIR" exec bash "$TMP_SELF" "$@"
fi
APP_DIR="${UPDATE_APP_DIR:?}"
cd "$APP_DIR" || { echo "ERROR: $APP_DIR に移動できない"; exit 1; }

LOG_DIR="$HOME/logs/$(date +%Y-%m)"
mkdir -p "$LOG_DIR"
LOG="$LOG_DIR/level-bot-update-$(date +%Y%m%d-%H%M%S).log"
exec > >(tee -a "$LOG") 2>&1
echo "=== discord-level-bot update $(date '+%Y-%m-%d %H:%M:%S') dir=$APP_DIR ==="

CLONE_DIR="$(mktemp -d /tmp/level-bot-clone-XXXXXX)"
trap 'rm -rf "$CLONE_DIR"' EXIT

echo "--- 最新 main を取得 ---"
git clone --depth 1 https://github.com/wamom-question/discord-level-bot.git "$CLONE_DIR/repo" \
  || { echo "ERROR: clone 失敗"; exit 1; }

echo "--- コード同期（保持対象は除外） ---"
rsync -a --delete \
  --exclude '/.git/' \
  --exclude '/.env' \
  --exclude '/data/' \
  --exclude '/backup/' \
  --exclude '/config/logic.json' \
  --exclude '/rewards.json' \
  --exclude '/ranking_config.json' \
  --exclude '/ranking_rewards.json' \
  --exclude '/docker-compose.override.yml' \
  --exclude 'node_modules/' \
  "$CLONE_DIR/repo/" "$APP_DIR/" \
  || { echo "ERROR: rsync 失敗"; exit 1; }

echo "--- 再ビルド・起動 ---"
docker compose up -d --build || { echo "ERROR: docker compose up 失敗"; exit 1; }
sleep 20
docker compose ps
echo "--- ログ末尾 ---"
docker compose logs --tail 40
if docker compose logs --tail 100 2>/dev/null | grep -q 'SQLITE_READONLY'; then
  echo "ERROR: SQLITE_READONLY が出ています。rootless Docker では data/ の所有権の都合で"
  echo "  docker-compose.override.yml に user: \"0:0\" が必要な場合があります（README参照）"
  exit 1
fi
echo "=== 完了 ==="
