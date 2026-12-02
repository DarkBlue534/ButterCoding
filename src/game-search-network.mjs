import { setTimeout as delay } from 'node:timers/promises';

const BRAVE_SEARCH = 'https://api.search.brave.com/res/v1/web/search';
const STEAM_STORE = 'https://store.steampowered.com';
const MAX_BRAVE_HITS = 8;
const MAX_STEAM_HITS = 12;
const STEAM_IMAGE_HOSTS = new Set([
  'shared.fastly.steamstatic.com', 'shared.akamai.steamstatic.com', 'shared.cloudflare.steamstatic.com',
  'cdn.fastly.steamstatic.com', 'cdn.akamai.steamstatic.com', 'cdn.cloudflare.steamstatic.com',
  'cdn.steamstatic.com', 'steamcdn-a.akamaihd.net', 'cdn.edgecast.steamstatic.com',
]);

const SAFE_ERRORS = new WeakSet();

function failure(code, status = null) {
  // Never include a query, header, response body, URL, or fetch exception here.
  const error = Object.assign(new Error(code), { code, status });
  SAFE_ERRORS.add(error);
  return error;
}

function retryAt(raw, now = Date.now()) {
  if (!raw) return null;
  // RFC 9110 allows either a delta in seconds or a date. Never expose the raw header.
  const value = /^\d+$/u.test(raw) ? now + Number(raw) * 1000
    : /^[A-Za-z]{3,9},? /u.test(raw) ? Date.parse(raw) : NaN;
  return Number.isSafeInteger(value) && value > now ? value : null;
}

function httpFailure(status, retryAfter) {
  if (status >= 300 && status < 400) return failure('REDIRECT_BLOCKED', status);
  const error = failure(status === 429 ? 'RATE_LIMITED'
    : [401, 403, 451].includes(status) ? 'ACCESS_DENIED' : 'HTTP_ERROR', status);
  if (status === 429 || status === 503) {
    const until = retryAt(retryAfter);
    if (until !== null) error.retryAt = until;
  }
  return error;
}

function cancelBody(body) {
  try { void body?.cancel().catch(() => {}); } catch { /* best effort */ }
}

export async function readBounded(response, signal, maxBytes) {
  const status = response.status;
  const length = response.headers.get('content-length');
  if (length !== null && Number(length) > maxBytes) {
    cancelBody(response.body);
    throw failure('RESPONSE_TOO_LARGE', status);
  }
  if (!response.body) throw failure('INVALID_RESPONSE', status);
  const reader = response.body.getReader();
  const stop = () => cancelBody(reader);
  signal.addEventListener('abort', stop, { once: true });
  try {
    let buffer = Buffer.allocUnsafe(Math.min(maxBytes, 16 * 1024));
    let size = 0;
    while (true) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      const nextSize = size + value.byteLength;
      if (nextSize > maxBytes) {
        stop();
        throw failure('RESPONSE_TOO_LARGE', status);
      }
      if (nextSize > buffer.length) {
        const nextBuffer = Buffer.allocUnsafe(Math.min(maxBytes, Math.max(nextSize, buffer.length * 2)));
        buffer.copy(nextBuffer, 0, 0, size);
        buffer = nextBuffer;
      }
      buffer.set(value, size);
      size = nextSize;
    }
    return buffer.toString('utf8', 0, size);
  } finally {
    signal.removeEventListener('abort', stop);
    reader.releaseLock();
  }
}

function readJson(text, status) {
  try { return JSON.parse(text); } catch { throw failure('INVALID_RESPONSE', status); }
}

function createRequester(fetchImpl, timeoutMs, maxBytes) {
  if (typeof fetchImpl !== 'function' || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000
      || !Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 16 * 1024 * 1024) {
    throw failure('INVALID_CONFIGURATION');
  }
  return async (url, { headers, signal, notFound = false }) => {
    if (signal?.aborted) throw failure('ABORTED');
    const controller = new AbortController();
    let rejectAbort;
    let status = null;
    const interrupted = new Promise((_, reject) => { rejectAbort = reject; });
    const interrupt = code => {
      const error = failure(code, status);
      rejectAbort(error);
      controller.abort(error);
    };
    const onAbort = () => interrupt('ABORTED');
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => interrupt('TIMEOUT'), timeoutMs);
    try {
      return await Promise.race([interrupted, (async () => {
        const response = await fetchImpl(url, {
          method: 'GET', headers, signal: controller.signal, redirect: 'error', credentials: 'omit',
        });
        if (controller.signal.aborted) {
          cancelBody(response?.body);
          controller.signal.throwIfAborted();
        }
        status = response.status;
        if (response.redirected || (response.url && (new URL(response.url).origin !== url.origin
            || new URL(response.url).pathname !== url.pathname))) {
          cancelBody(response.body);
          throw failure('REDIRECT_BLOCKED', status);
        }
        if (!response.ok) {
          cancelBody(response.body);
          if (notFound && status === 404) return null;
          throw httpFailure(status, response.headers.get('retry-after'));
        }
        return { text: await readBounded(response, controller.signal, maxBytes), status };
      })().catch(error => {
        if (controller.signal.aborted) controller.signal.throwIfAborted();
        // A native Fetch redirect error is a TypeError; preserve only its category.
        if (error?.cause?.message === 'unexpected redirect') throw failure('REDIRECT_BLOCKED', status);
        if (error instanceof Error && SAFE_ERRORS.has(error)) throw error;
        throw failure('NETWORK_ERROR', status);
      })]);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  };
}

export function createPublicJsonRequester(fetchImpl, timeoutMs = 3500, maxBytes = 1024 * 1024) {
  const request = createRequester(fetchImpl, timeoutMs, maxBytes);
  return async (url, options) => {
    const result = await request(url, options);
    return result ? readJson(result.text, result.status) : null;
  };
}

function queryTerm(term) {
  const clean = typeof term === 'string' ? term.trim() : '';
  if (!clean || clean.length > 600 || clean.split(/\s+/u).length > 75 || /[\x00-\x1F\x7F]/u.test(clean)) {
    throw failure('INVALID_QUERY');
  }
  return clean;
}

function httpUrl(value) {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? url : null;
  } catch { return null; }
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const entities = new Map([
  ['amp', '&'], ['apos', "'"], ['quot', '"'], ['lt', '<'], ['gt', '>'], ['nbsp', ' '],
  ['reg', '®'], ['trade', '™'], ['copy', '©'], ['ndash', '–'], ['mdash', '—'],
]);

function decodeEntities(value) {
  return value.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/giu, (whole, entity) => {
    if (!entity.startsWith('#')) return entities.get(entity.toLowerCase()) ?? whole;
    const hex = entity[1].toLowerCase() === 'x';
    const codePoint = Number.parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10);
    return codePoint > 0 && codePoint <= 0x10ffff && !(codePoint >= 0xd800 && codePoint <= 0xdfff)
      ? String.fromCodePoint(codePoint) : whole;
  });
}

function htmlText(value) {
  return typeof value === 'string' ? decodeEntities(value.replace(/<[^>]*>/gu, '')).trim() : '';
}

// Provider text, never search snippets. Do not render the returned value as HTML.
export function normalizeProviderDescription(value, { bbcode = false } = {}) {
  if (typeof value !== 'string') return '';
  let text = value.slice(0, 64_000)
    .replace(/<!--[\s\S]*?(?:-->|$)/gu, '')
    .replace(/<(script|style|template)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/giu, '')
    .replace(/<\/?(?:br|p|div|li|ul|ol|h[1-6]|tr|section|blockquote)\b[^>]*>/giu, '\n')
    .replace(/<\/?[a-z][a-z0-9:-]*(?:\s+(?:[^>"']|"[^"]*"|'[^']*')*)?\s*\/?>/giu, '');
  if (bbcode) text = text.replace(/\[\/?(?:b|i|u|s|quote|spoiler|url|code|list|\*)(?:=[^\]\n]*)?\]/giu, '');
  text = decodeEntities(text).replace(/\r\n?/g, '\n').replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069\ufeff]/gu, c => c === '\n' ? c : ' ')
    .replace(/[^\S\n]+/gu, ' ').replace(/ *\n */gu, '\n').replace(/\n{3,}/gu, '\n\n').trim();
  return text.slice(0, 4000).replace(/[\uD800-\uDBFF]$/u, '').trimEnd();
}

// https://api-dashboard.search.brave.com/api-reference/web/search/get
export function createBraveSearchSource({
  apiKey = process.env.BRAVE_SEARCH_API_KEY, fetchImpl = fetch, timeoutMs = 8_000, maxBytes = 512 * 1024,
} = {}) {
  const key = typeof apiKey === 'string' ? apiKey.trim() : '';
  const configured = Boolean(key);
  const request = createRequester(fetchImpl, timeoutMs, maxBytes);
  return {
    configured,
    async search(term, { signal, language } = {}) {
      if (!configured) throw failure('NOT_CONFIGURED');
      const q = queryTerm(term);
      const ja = language === 'ja' || (language !== 'en' && /[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(q));
      const url = new URL(BRAVE_SEARCH);
      url.search = new URLSearchParams({
        q, count: String(MAX_BRAVE_HITS), country: ja ? 'JP' : 'US', search_lang: ja ? 'ja' : 'en',
        ui_lang: ja ? 'ja-JP' : 'en-US', spellcheck: 'false', safesearch: 'moderate',
        result_filter: 'web', text_decorations: 'false', operators: 'false',
      });
      const { text, status } = await request(url, { headers: { accept: 'application/json', 'X-Subscription-Token': key }, signal });
      const payload = readJson(text, status);
      if (!isRecord(payload) || payload.error || (payload.web !== undefined && !Array.isArray(payload.web?.results))) {
        throw failure('INVALID_RESPONSE', status);
      }
      if (payload.web === undefined) {
        if (payload.type === 'search' && isRecord(payload.query)) return [];
        throw failure('INVALID_RESPONSE', status);
      }
      const hits = [];
      for (const item of payload.web.results.slice(0, MAX_BRAVE_HITS)) {
        const url = httpUrl(item?.url);
        const title = typeof item?.title === 'string' ? item.title.trim() : '';
        if (url && title) hits.push({ url: url.href, title, description: typeof item.description === 'string' ? item.description : '' });
      }
      return hits;
    },
  };
}

function steamId(value) {
  const id = typeof value === 'number' || typeof value === 'string' ? String(value) : '';
  return /^[1-9]\d{0,9}$/u.test(id) && Number(id) <= 0xffffffff ? id : null;
}

function steamSearchRows(text, status) {
  if (/<title>\s*(?:Access Denied|Just a moment|Attention Required)/iu.test(text)
      || /\bid\s*=\s*["'](?:captchaForm|challenge-form)["']/iu.test(text)) {
    throw failure('ACCESS_DENIED', 403);
  }
  // Steam omits the search_resultsRows container entirely when there are zero
  // matches. That is a valid empty result, not a malformed upstream response.
  if (/class\s*=\s*["'][^"']*search_results_count[^"']*["'][^>]*>[\s\S]{0,80}?\b0\s+results?\b/iu.test(text)) return [];
  if (!/\bid\s*=\s*["']search_resultsRows["']/iu.test(text)) throw failure('INVALID_RESPONSE', status);
  const hits = [];
  const seen = new Set();
  for (const [, attrs, content] of text.matchAll(/<a\b([^>]*\bsearch_result_row\b[^>]*)>([\s\S]*?)<\/a>/giu)) {
    const id = steamId(/\sdata-ds-appid\s*=\s*(["'])([^"']+)\1/iu.exec(attrs)?.[2]);
    const title = htmlText(/<span\b[^>]*\bclass\s*=\s*["']title["'][^>]*>([\s\S]*?)<\/span>/iu.exec(content)?.[1]);
    if (!id || !title || seen.has(id)) continue;
    seen.add(id);
    hits.push({ id, title });
    if (hits.length === MAX_STEAM_HITS) break;
  }
  return hits;
}

function steamCover(value) {
  const url = httpUrl(value);
  return url?.protocol === 'https:' && !url.port && STEAM_IMAGE_HOSTS.has(url.hostname) ? url.href : null;
}

function companies(value) {
  return Array.isArray(value) ? value.filter(name => typeof name === 'string').map(name => name.trim()).filter(Boolean).join(', ') : '';
}

function steamDetail(text, status, id) {
  const payload = readJson(text, status);
  const entry = isRecord(payload) && Object.hasOwn(payload, id) ? payload[id] : undefined;
  if (!isRecord(entry)) throw failure('INVALID_RESPONSE', status);
  // Steam does not distinguish a missing app from an app not visible in this region.
  if (entry.success === false) throw failure('STEAM_NOT_AVAILABLE', status);
  const data = entry.data;
  if (entry.success !== true || !isRecord(data) || steamId(data.steam_appid) !== id || typeof data.type !== 'string' || !data.type) {
    throw failure('INVALID_RESPONSE', status);
  }
  if (data.type !== 'game') throw failure('NOT_GAME', status);
  const title = typeof data.name === 'string' ? data.name.trim() : '';
  if (!title) throw failure('INVALID_RESPONSE', status);
  const description = [data.about_the_game, data.short_description, data.detailed_description]
    .find(value => normalizeProviderDescription(value));
  // AppDetails has genres, not Steam's user-voted Store tags. Do not scrape them from HTML.
  const tags = Array.isArray(data.genres) ? data.genres.slice(0, 12).map(genre => genre?.description).filter(name => typeof name === 'string' && name.trim()) : [];
  return {
    id, title, maker: companies(data.developers) || companies(data.publishers) || null,
    ...(description && { description }),
    ...(tags.length && { tags }),
    releaseDate: typeof data.release_date?.date === 'string' ? data.release_date.date.trim() || null : null,
    coverUrl: steamCover(data.header_image), url: `${STEAM_STORE}/app/${id}/`,
  };
}

export const STEAM_RATE_LIMIT_COOLDOWN_MS = 15 * 60_000;

export function createSteamMetadataSource({
  fetchImpl = fetch, timeoutMs = 8_000, maxBytes = 2 * 1024 * 1024, minIntervalMs = 2_000,
} = {}) {
  if (!Number.isSafeInteger(minIntervalMs) || minIntervalMs < 1 || minIntervalMs > 120_000) {
    throw failure('INVALID_CONFIGURATION');
  }
  const request = createRequester(fetchImpl, timeoutMs, maxBytes);
  const cache = new Map();
  let tail = Promise.resolve();
  let nextStart = -Infinity;
  let cooldownUntil = 0;

  function fresh(key) {
    const hit = cache.get(key);
    cache.delete(key);
    if (hit && hit.until > Date.now()) {
      cache.set(key, hit);
      return hit;
    }
  }

  async function cached(url, ttl, signal, load) {
    if (signal?.aborted) throw failure('ABORTED');
    const key = url.href;
    const hit = fresh(key);
    if (hit) return structuredClone(hit.value);

    // Share one conservative request lane across Store search and AppID detail.
    const queued = tail.then(async () => {
      if (signal?.aborted) throw failure('ABORTED');
      const shared = fresh(key); // A preceding request may have filled this cache entry.
      if (shared) return structuredClone(shared.value);
      if (cooldownUntil > Date.now()) {
        throw Object.assign(failure('RATE_LIMITED', 429), { retryAt: cooldownUntil });
      }
      for (let wait; (wait = nextStart - performance.now()) > 0;) {
        await delay(Math.ceil(wait), undefined, { signal }).catch(() => { throw failure('ABORTED'); });
      }
      if (signal?.aborted) throw failure('ABORTED');
      nextStart = performance.now() + minIntervalMs;
      try {
        const value = await load();
        // Store only clean, parsed results. Never cache transport errors or unavailable app details.
        if (value !== null) {
          cache.set(key, { value: structuredClone(value), until: Date.now() + ttl });
          if (cache.size > 128) cache.delete(cache.keys().next().value);
        }
        return value;
      } catch (error) {
        if (error.code === 'RATE_LIMITED') {
          cooldownUntil = Math.max(Date.now() + STEAM_RATE_LIMIT_COOLDOWN_MS, error.retryAt ?? 0);
        }
        throw error;
      }
    });
    tail = queued.then(() => {}, () => {});
    if (!signal) return queued;
    // Let a cancelled caller leave immediately, even while another request holds the lane.
    let onAbort;
    const aborted = new Promise((_, reject) => {
      onAbort = () => reject(failure('ABORTED'));
      signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
      return await Promise.race([queued, aborted]);
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }
  return {
    async search(term, { signal } = {}) {
      const url = new URL('/search/', STEAM_STORE);
      url.search = new URLSearchParams({ term: queryTerm(term), category1: '998', l: 'english' });
      return cached(url, 5 * 60_000, signal, async () => {
        const { text, status } = await request(url, { headers: { accept: 'text/html' }, signal });
        return steamSearchRows(text, status);
      });
    },
    async detail(value, { signal, locale = 'english', includeGenres = false } = {}) {
      const id = steamId(value);
      if (!id) throw failure('INVALID_APP_ID');
      if (!['english', 'schinese'].includes(locale)) throw failure('INVALID_CONFIGURATION');
      const url = new URL('/api/appdetails', STEAM_STORE);
      url.search = new URLSearchParams({ appids: id, l: locale });
      const result = await cached(url, 30 * 60_000, signal, async () => {
        const response = await request(url, { headers: { accept: 'application/json' }, signal, notFound: true });
        return response ? steamDetail(response.text, response.status, id) : null;
      });
      if (!result || includeGenres || !result.tags) return result;
      const { tags, ...legacyResult } = result;
      return legacyResult;
    },
  };
}
