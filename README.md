# discord-level-bot

Discordサーバー向けのレベル／XPシステムBotです。テキスト活動とボイスチャンネル滞在の両方にXPを付与し、レベルに応じたロール報酬と、期間ランキングの自動投稿を行います。単一ギルド専用です。

## 機能

- **テキストXP**: メッセージ長に応じたXP付与。前回発言からの経過時間による係数で、連投による稼ぎを抑制します
- **ボイスXP**: VC滞在時間に応じたXP付与。自身のミュート／デフ状態と同室メンバーの状態でレートが変わります。状態変化のたびに区間を区切って精算します
- **レベル報酬**: テキスト／ボイス／合計レベル到達時にロール付与・剥奪と通知（DMまたはチャンネル）
- **期間ランキング**: 擬似cronスケジュールで期間内のXP増加量を集計し、Embedで投稿。上位者へのロール付与・剥奪も自動で行います
- **ロールパトロール**: 週次で報酬ロールの付与漏れを監査・修正し、退会ユーザーのデータを清掃します
- **堅牢性**: SQLite（WAL）＋バッチ書き込み、定期バックアップ、シャットダウン時の最終精算、異常停止の検知通知

## スラッシュコマンド

| コマンド | 説明 |
| --- | --- |
| `/rank [user]` | レベル・XP・順位・VC追跡状況を表示 |
| `/top <category>` | 総合／テキスト／ボイスの上位5名を表示 |
| `/reload` | 設定ファイルの再読み込み（管理者指定ユーザーのみ） |

## セットアップ

### 1. Discordアプリケーションの準備

[Discord Developer Portal](https://discord.com/developers/applications) でアプリケーションを作成し、Botを作成します。以下の Privileged Gateway Intents を有効化してください。

- Server Members Intent
- Message Content Intent

Botにはロール管理権限（Manage Roles）が必要です。報酬ロールはBotのロールより下位に配置してください。

### 2. 設定ファイルの作成

example ファイルをコピーして実ファイルを作成し、自分のサーバーに合わせて編集します。実ファイルは `.gitignore` 対象なので、リポジトリにコミットされません。

```bash
cp .env.example .env
cp config/logic.example.json config/logic.json
cp rewards.example.json rewards.json
cp ranking_config.example.json ranking_config.json
cp ranking_rewards.example.json ranking_rewards.json
```

`.env` の項目:

| 変数 | 説明 |
| --- | --- |
| `DISCORD_TOKEN` | Botトークン |
| `CLIENT_ID` | アプリケーションID |
| `GUILD_ID` | 対象サーバーのID（必須。このギルド以外ではXPを付与しません） |
| `RANKING_CHANNEL_ID` | ランキング投稿先チャンネルのID |
| `MENTION_USER_USUALLY_YOU` | 管理者通知の宛先ユーザーID（任意。`/reload` の実行権限もこのユーザー） |
| `LOG_LEVEL` | `DEBUG` / `INFO` / `WARN` / `ERROR`（任意） |

設定ファイルが無い場合もBotは起動します（XP係数はデフォルト値、報酬・定期ランキングは無効）。Docker Compose で起動する場合は、設定ファイルの実体が無いとマウント先にディレクトリが作られてしまうため、先にコピーを済ませてください。

### 3. 起動

Docker Compose の場合:

```bash
mkdir -p data backup
docker compose up -d --build
```

コンテナは非rootユーザー（`node`, uid 1000）で動作します。`data/` と `backup/` はそのユーザーが書き込める権限にしておいてください。

直接実行する場合（Node.js 20以降）:

```bash
npm install --omit=dev
node bot.js
```

## 設定ファイル

### config/logic.json — XP計算の係数

XP計算の係数はすべてここで調整できます。example の値は動作確認用の例です。サーバーの規模や方針に合わせて調整してください。変更は `/reload` で反映できます。

- `levelCurve`: レベル曲線の二次式 `S(n) = quadratic*n^2 + linear*n + constant`（レベル n に必要な累計XP）
- `textXp`: 文字数ポイントの係数、時間係数が最大になるまでの秒数、連投判定の閾値と最小係数
- `voiceXp`: `intervalSeconds` あたりの獲得XPを状態別（デフ／ミュート／単独／聞き手あり／発言者あり）に指定

### rewards.json — レベル報酬

`TEXT_REWARDS` / `VOICE_REWARDS` / `TOTAL_REWARDS` ごとに、到達レベルをキーとして報酬を定義します。

- `add_roles` / `remove_roles`: 付与／剥奪するロールIDの配列
- `message`: 通知文（省略可）
- `dm_notice`: DMで通知するか
- `notify_channel`: `"AUTO"`（活動チャンネル）またはチャンネルID。DM通知に失敗した場合の代替先にもなります
- `comment`: 自由記述（動作には影響しません）

### ranking_config.json — 定期ランキング

ランキングタスクの配列です。`cron` は `分 時 日 月 曜日` 形式（`*` 可、範囲・ステップ記法は未対応）。`table` はスナップショット保存先テーブル名（`daily_cache` / `weekly_cache` / `monthly_cache` / `yearly_cache`）、`update_db` が `true` のタスクでスナップショットが更新されます。

### ranking_rewards.json — ランキング報酬

ランキングID（`ranking_config.json` の `id`）ごとに、順位範囲（`min`〜`max`）と付与ロールIDを定義します。範囲外になった保持者からは自動で剥奪されます。

## 更新手順

本番ディレクトリで `./update.sh` を実行すると、最新 main を取得してコードだけ同期し（`.env`、`data/`、`backup/`、`config/logic.json`、報酬・ランキング設定、`docker-compose.override.yml` は保持）、再ビルド・再起動してログ末尾を表示します。

### rootless Docker で SQLITE_READONLY になる場合

Dockerfile は非 root（`USER node`）で実行しますが、rootless Docker では UID マッピングの都合で、ホスト側ユーザー所有の `data/` にコンテナ内ユーザーが書けず `SQLITE_READONLY` になることがあります。その場合は本番ディレクトリに `docker-compose.override.yml` を置いてください（`update.sh` の同期対象外なので消えません）。

```yaml
services:
  discord-bot:
    user: "0:0"
```

rootless Docker ではコンテナ内の root はホスト側の実行ユーザーにマッピングされるため、ホスト側で root 権限になるわけではありません。

## 既知の課題

- XPのメモリキャッシュとDB書き込みの競合対策は簡易的なもので、同時多発的な更新でXPが消失する可能性があります
- トランザクションは単一コネクション前提のため、並行実行時の競合を完全には防げていません
- 乱獲対策は係数チューニングと状態判定が中心で、投稿内容の質や実際の発話有無までは判定していません
- マルチギルドには対応していません（単一ギルド専用）

## ライセンス

未定（リポジトリ管理者に確認してください）。
