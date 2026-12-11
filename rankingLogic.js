/**
 * ==============================================================================
 * 🏆 ランキング集計・Embed生成モジュール (rankingLogic.js)
 * ==============================================================================
 * 【概要】
 * 定期ランキングタスクおよびユーザーコマンドにおいて、データの「差分抽出」と
 * Discord投稿用の「視覚的アウトプット（Embed）」の構築を一手に引き受けるUI/UXプレゼンテーション層。
 * 重い処理（DBクエリや非同期のメンバーFetch）をこのロジックから排除し、
 * 純粋関数（入力に対して常に同じ結果を返す構造）に特化させることで、高いテスト性と超高速な処理速度を実現している。
 * * 【主要ロジック＆機能】
 * 1. 期間内増加量の高速マージ演算 (`aggregateRanking`)
 * - メメインDBの「現在値スナップショット」とランキングDBの「過去のキャッシュ」を比較。
 * - 前回データを $O(1)$ で高速ルックアップするために `Map` 構造へ展開し、引き算によって期間内の純増XPを算出。
 * - 獲得XPが `0` のアクティブでないユーザーを自動でフィルタリング除外。
 * - テキスト部門、ボイス部門、総合増加量部門の3軸でそれぞれ降順ソートし、上位5名をスライス抽出。
 * 2. 視覚的ランキングEmbedの動的構築 (`buildRankingEmbed`)
 * - Discordのメンション表記（`<@user_id>`）を動的に生成し、クライアント側でのキャッシュ解決に委ねることで、
 * ランキング生成時におけるAPI制限（ユーザーFetchの乱発）を構造的に回避。
 * - 部門ごとに整理された美しい装飾付きのリストを生成し、マルチカラム形式のEmbedとして出力。
 * ==============================================================================
 */
function aggregateRanking(currentSnap, lastCache) {
  // 1. 前回値を高速に検索するためのMap化
  const lastMap = new Map();
  lastCache.forEach(u => lastMap.set(u.user_id, u));

  // 2. 増加量の算出
  const results = currentSnap.map(curr => {
    const last = lastMap.get(curr.user_id) || { last_t_xp: 0, last_v_xp: 0 };

    const diffT = Math.max(0, curr.t_xp - last.last_t_xp);
    const diffV = Math.max(0, curr.v_xp - last.last_v_xp);
    const diffTotal = diffT + diffV;

    return {
      user_id: curr.user_id,
      diffT,
      diffV,
      diffTotal,
      currentTXp: curr.t_xp,
      currentVXp: curr.v_xp
    };
  });

  // 3. 各カテゴリーでソートして上位5名を抽出
  // ※増加量が 0 のユーザーはランキングから除外するフィルターを適用
  const topText = [...results].filter(r => r.diffT > 0).sort((a, b) => b.diffT - a.diffT).slice(0, 5);
  const topVoice = [...results].filter(r => r.diffV > 0).sort((a, b) => b.diffV - a.diffV).slice(0, 5);
  const topTotal = [...results].filter(r => r.diffTotal > 0).sort((a, b) => b.diffTotal - a.diffTotal).slice(0, 5);

  return { topText, topVoice, topTotal };
}

/**
 * Discord投稿用の埋め込み（Embed）を生成する
 */
function buildRankingEmbed(title, data, client, guild) {
  const { topText, topVoice, topTotal } = data;

  const formatList = (list, type) => {
    if (list.length === 0) return "［該当者なし］";
    return list.map((item, i) => {
      const field = type === 'text' ? 'diffT' : (type === 'voice' ? 'diffV' : 'diffTotal');
      // サーバー内での表示名取得を試みる（非同期処理は呼び出し側で行うため、ここではIDを表示）
      return `**${i + 1}.** <@${item.user_id}> : **+${item[field].toLocaleString()} XP**`;
    }).join("\n");
  };

  return {
    title: `🏆 ${title} 増加量ランキング`,
    color: 0x00AE86,
    fields: [
      { name: "💬 テキスト部門", value: formatList(topText, 'text'), inline: false },
      { name: "🎙️ ボイス部門", value: formatList(topVoice, 'voice'), inline: false },
      { name: "✨ 総合増加量部門", value: formatList(topTotal, 'total'), inline: false },
    ],
    timestamp: new Date()
  };
}

module.exports = {
  aggregateRanking,
  buildRankingEmbed
};