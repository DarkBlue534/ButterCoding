// twofan-source.mjs —— 2dfan 低频备选源（仅在 DLsite/VNDB 都无结果时使用）
// 没有公开 API，这里只解析公开搜索页的 subject-card；低频 + 缓存，不做批量抓取。
const sleepDefault = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const ENTITY = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", nbsp: ' ' };

function decodeHtml(value) {
  return String(value ?? '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&(#\d+|#x[0-9a-f]+|[a-z]+);/gi, (match, entity) => {
      if (entity.startsWith('#x')) return String.fromCodePoint(parseInt(entity.slice(2), 16));
      if (entity.startsWith('#')) return String.fromCodePoint(Number(entity.slice(1)));
      return ENTITY[entity.toLowerCase()] ?? match;
    })
    .replace(/\s+/g, ' ')
    .trim();
}

function parseCards(html) {
  const starts = [...html.matchAll(/id="subject_card_(\d+)"/g)].map((match) => ({ id: match[1], index: match.index }));
  const results = [];
  for (let i = 0; i < starts.length; i++) {
    const block = html.slice(starts[i].index, starts[i + 1]?.index ?? starts[i].index + 8000);
    const titleMatch = /<h3[^>]*class="[^"]*subject-card-title[^"]*"[^>]*>[\s\S]*?<a[^>]*>([\s\S]*?)<\/a>/i.exec(block);
    if (!titleMatch) continue;
    const coverMatch = /<div[^>]*class="[^"]*subject-card-cover[^"]*"[\s\S]*?<img[^>]*src="([^"]+)"/i.exec(block);
    const brandMatch = /品牌:<\/span>[\s\S]*?<span[^>]*class="[^"]*subject-card-meta-value[^"]*"[^>]*>([\s\S]*?)<\/span>/i.exec(block);
    const dateMatch = /发售日期:<\/span>[\s\S]*?<span[^>]*class="[^"]*subject-card-meta-value[^"]*"[^>]*>([\s\S]*?)<\/span>/i.exec(block);
    const title = decodeHtml(titleMatch[1]);
    if (!title) continue;
    const dateText = dateMatch ? decodeHtml(dateMatch[1]) : '';
    results.push({
      source: '2dfan', id: starts[i].id, title, titleJp: title,
      circle: brandMatch ? decodeHtml(brandMatch[1]) : null,
      releaseDate: /^\d{4}-\d{2}-\d{2}$/.test(dateText) ? dateText : null,
      coverUrl: coverMatch ? coverMatch[1] : null,
      url: `https://2dfan.com/subjects/${starts[i].id}`,
    });
  }
  return results;
}

export function createTwofanSource({ fetchImpl = fetch, now = Date.now, sleep = sleepDefault,
  minIntervalMs = 5000, cacheTtlMs = 60 * 60 * 1000, timeoutMs = 20_000 } = {}) {
  const cache = new Map();
  let lastCallAt = 0;
  let chain = Promise.resolve();
  async function search(query) {
    const text = typeof query === 'string' ? query.trim() : '';
    if (!text) return { query: '', results: [] };
    const cached = cache.get(text);
    if (cached && now() - cached.at < cacheTtlMs) return { query: text, results: cached.results };
    const run = async () => {
      const wait = Math.max(0, minIntervalMs - (now() - lastCallAt));
      if (wait) await sleep(wait);
      lastCallAt = now();
      const url = `https://2dfan.com/search?keyword=${encodeURIComponent(text)}`;
      const response = await fetchImpl(url, {
        headers: { accept: 'text/html', 'user-agent': 'GameLibrary/0.1 (local archive manager)' },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) throw Object.assign(new Error(`2dfan 请求失败 HTTP ${response.status}`), { status: 502, code: 'TWOFAN_HTTP' });
      const html = await response.text();
      const results = parseCards(html);
      cache.set(text, { at: now(), results });
      return { query: text, results };
    };
    const result = chain.then(run, run);
    chain = result.catch(() => {});
    return result;
  }
  return { search, clearCache() { cache.clear(); } };
}

export { parseCards };
