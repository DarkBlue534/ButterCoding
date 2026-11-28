// metadata-routing.mjs —— 人工游戏类型 → 信息源优先级
export const CONTENT_TYPES = ['RPG', 'ADV', 'ACT', 'SLG', 'OTHER'];

const SOURCE_INFO = {
  dlsite: { key: 'dlsite', name: 'DLsite', search: (q) => `https://www.dlsite.com/maniax/fsr/=/keyword/${encodeURIComponent(q)}` },
  vndb: { key: 'vndb', name: 'VNDB', search: (q) => `https://vndb.org/v/all?q=${encodeURIComponent(q)}` },
  bangumi: { key: 'bangumi', name: 'Bangumi', search: (q) => `https://bgm.tv/subject_search/${encodeURIComponent(q)}?cat=4` },
  erogamescape: { key: 'erogamescape', name: 'ErogameScape', search: (q) => `https://erogamescape.dyndns.org/~ap2/ero/toukei_kaiseki/search.php?word=${encodeURIComponent(q)}` },
  twofan: { key: 'twofan', name: '2dfan', search: (q) => `https://2dfan.com/search?q=${encodeURIComponent(q)}` },
  moegirl: { key: 'moegirl', name: '萌娘百科', search: (q) => `https://zh.moegirl.org.cn/index.php?search=${encodeURIComponent(q)}` },
};

// 只做“检索顺序”建议；具体适配器未接入时，UI 以站内搜索链接兜底。
const ROUTES = {
  RPG: ['dlsite', 'bangumi', 'vndb', 'erogamescape', 'twofan', 'moegirl'],
  ADV: ['vndb', 'twofan', 'dlsite', 'bangumi', 'moegirl'],
  ACT: ['dlsite', 'bangumi', 'vndb', 'twofan', 'moegirl'],
  SLG: ['dlsite', 'bangumi', 'vndb', 'twofan', 'moegirl'],
  OTHER: ['dlsite', 'bangumi', 'vndb', 'twofan', 'moegirl'],
};

export function metadataPlan(type, query = '') {
  const normalized = CONTENT_TYPES.includes(String(type).toUpperCase()) ? String(type).toUpperCase() : 'OTHER';
  const q = typeof query === 'string' ? query.trim() : '';
  return {
    type: normalized,
    sources: ROUTES[normalized].map((key, index) => ({
      ...SOURCE_INFO[key],
      priority: index + 1,
      url: q ? SOURCE_INFO[key].search(q) : SOURCE_INFO[key].search(''),
    })),
  };
}

export function contentTypeLabel(type) {
  return { RPG: 'RPG', ADV: 'ADV / 文字冒险', ACT: 'ACT', SLG: 'SLG', OTHER: '其他/未分类' }[type] ?? type;
}
