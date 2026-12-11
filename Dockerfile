# 軽量なNode.jsイメージを使用
FROM node:20-slim

# アプリケーションディレクトリを作成
WORKDIR /usr/src/app

# パッケージ定義ファイルをコピー
COPY package*.json ./

# 依存関係のインストール
RUN npm install --omit=dev

# アプリケーションのソースをコピー
# （.env・データ・本番設定ファイルは .dockerignore で除外され、実行時にマウントする）
COPY . .

# データ保存用ディレクトリを作成し、非rootユーザーで実行する
RUN mkdir -p data backup config && chown -R node:node /usr/src/app
USER node

# ボットを起動
CMD [ "node", "bot.js" ]
