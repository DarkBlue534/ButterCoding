// vndb-source.mjs —— VNDB Kana API 低频适配器
// 规则：每 5 分钟最多 200 请求、请求间至少 1 秒、单请求超时 3 秒；结果缓存。
import { setTimeout as delay } from 'node:timers/promises';
import { readBounded } from './game-search-network.mjs';

const ENDPOINT = 'https://api.vndb.org/kana/vn';
const FIELDS = 'id,title,titles.title,titles.lang,titles.official,aliases,description,image.url,released,developers.name,tags.name,tags.rating,rating,votecount';
const VN_ID = /^v[1-9]\d{0,9}$/u;
const sleepDefault = (ms, signal) => delay(ms, undefined, { signal });

function normalize(entry, includeExternalLinks) {
  const titles = Array.isArray(entry?.titles) ? entry.titles : [];
  const jp = titles.find((title) => title?.lang === 'ja')?.title ?? (includeExternalLinks ? '' : entry?.title ?? '');
  const zh = titles.find((title) => title?.lang === 'zh-Hans')?.title
    ?? titles.find((title) => title?.lang === 'zh-Hant')?.title ?? null;
  const developers = (Array.isArray(entry?.developers) ? entry.developers : [])
    .map((developer) => developer?.name).filter(Boolean);
  const tags = (Array.isArray(entry?.tags) ? entry.tags : [])
    .filter((tag) => Number(tag?.rating) >= 1)
    .sort((a, b) => Number(b.rating ?? 0) - Number(a.rating ?? 0))
    .slice(0, 12).map((tag) => tag.name).filter(Boolean);
  return {
    source: 'vndb',
    id: entry?.id ?? null,
    title: entry?.title ?? jp,
    titleJp: jp,
    titleZh: zh,
    aliases: [...new Set([...(Array.isArray(entry?.aliases) ? entry.aliases : []), ...titles.map(item => item?.title)])]
      .filter(alias => typeof alias === 'string' && alias !== entry?.title).slice(0, 20),
    ...(typeof entry?.description === 'string' && { description: entry.description }),
    ...(includeExternalLinks && { externalLinks: Array.isArray(entry?.extlinks) ? entry.extlinks.slice(0, 32).map(link => link?.url).filter(url => typeof url === 'string') : [] }),
    developers,
    releaseDate: /^\d{4}-\d{2}-\d{2}$/.test(entry?.released ?? '') ? entry.released : null,
    coverUrl: entry?.image?.url ?? null,
    tags,
    rating: Number.isFinite(Number(entry?.rating)) ? Number(entry.rating) : null,
    url: entry?.id ? `https://vndb.org/${entry.id}` : null,
  };
}

export function createVndbSource({ fetchImpl = fetch, now = Date.now, sleep = sleepDefault,
  maxPer5Min = 200, minIntervalMs = 1000, cacheTtlMs = 60 * 60 * 1000, timeoutMs = 5000 } = {}) {
  const cache = new Map();
  const calls = [];
  let lastCallAt = 0;
  let chain = Promise.resolve();

  async function waitForSlot(signal) {
    signal?.throwIfAborted();
    const current = now();
    while (calls.length && current - calls[0] > 5 * 60 * 1000) calls.shift();
    if (calls.length >= maxPer5Min) {
      throw Object.assign(new Error('VNDB 请求过于频繁（5 分钟上限 200 次），请稍后再试'), { code: 'VNDB_RATE_LIMITED', status: 429 });
    }
    const wait = Math.max(0, minIntervalMs - (now() - lastCallAt));
    if (wait) await sleep(wait, signal);
    signal?.throwIfAborted();
    calls.push(now());
    lastCallAt = now();
  }

  async function request(body, signal) {
    signal?.throwIfAborted();
    const key = JSON.stringify(body);
    const fresh = () => {
      const hit = cache.get(key);
      if (hit && now() - hit.at < cacheTtlMs) return hit.value;
    };
    const hit = fresh();
    if (hit) return hit;
    const run = async () => {
      signal?.throwIfAborted();
      const shared = fresh();
      if (shared) return shared;
      await waitForSlot(signal);
      const deadline = AbortSignal.timeout(timeoutMs);
      const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
      let response;
      try {
        response = await fetchImpl(ENDPOINT, {
          method: 'POST', headers: {
            'content-type': 'application/json', accept: 'application/json',
            'user-agent': 'GameLibrary/0.1 (local archive manager)',
          }, body: key, signal: requestSignal, redirect: 'error', credentials: 'omit',
        });
      } catch (error) {
        if (error?.cause?.message === 'unexpected redirect') throw Object.assign(new Error('VNDB 重定向已拒绝'), { code: 'REDIRECT_BLOCKED' });
        throw error;
      }
      const discard = () => { void response.body?.cancel?.().catch?.(() => {}); };
      if (response.redirected || (response.url && response.url !== ENDPOINT) || (response.status >= 300 && response.status < 400)) {
        discard();
        throw Object.assign(new Error('VNDB 重定向已拒绝'), { code: 'REDIRECT_BLOCKED' });
      }
      if (!response.ok) {
        discard();
        if (response.status === 429) throw Object.assign(new Error('VNDB 限流，请稍后重试'), { code: 'VNDB_RATE_LIMITED', status: 429 });
        throw Object.assign(new Error(`VNDB 请求失败 HTTP ${response.status}`), { code: 'VNDB_HTTP', status: response.status });
      }
      let data;
      try { data = response.body ? JSON.parse(await readBounded(response, requestSignal, 1024 * 1024)) : await response.json(); }
      catch (error) { if (error instanceof SyntaxError) throw Object.assign(new Error('VNDB 返回格式无效'), { code: 'INVALID_RESPONSE' }); throw error; }
      if (!Array.isArray(data?.results)) throw Object.assign(new Error('VNDB 返回格式无效'), { code: 'INVALID_RESPONSE' });
      cache.set(key, { at: now(), value: data });
      if (cache.size > 128) cache.delete(cache.keys().next().value);
      return data;
    };
    const result = chain.then(run, run);
    chain = result.catch(() => {});
    return result;
  }

  return {
    async search(query, { signal, includeExternalLinks = false } = {}) {
      const text = typeof query === 'string' ? query.trim() : '';
      if (!text) return { query: '', results: [] };
      const data = await request({
        filters: ['search', '=', text], fields: includeExternalLinks ? `${FIELDS},extlinks.url` : FIELDS, sort: 'searchrank', results: 8,
      }, signal);
      return { query: text, results: data.results.slice(0, 8).filter(row => VN_ID.test(row?.id ?? '')).map(row => normalize(row, includeExternalLinks)) };
    },
    async detail(id, { signal, includeExternalLinks = false } = {}) {
      if (typeof id !== 'string' || !VN_ID.test(id)) return null;
      const data = await request({ filters: ['id', '=', id], fields: includeExternalLinks ? `${FIELDS},extlinks.url` : FIELDS, results: 1 }, signal);
      if (!data.results.length) return null;
      if (data.results.length !== 1 || data.results[0]?.id !== id) {
        throw Object.assign(new Error('VNDB 返回编号与请求不符'), { code: 'INVALID_RESPONSE' });
      }
      return normalize(data.results[0], includeExternalLinks);
    },
    clearCache() { cache.clear(); },
  };
}
