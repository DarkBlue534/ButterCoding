// Public DLsite product JSON. Fixed routes only; never authenticate or retry around an access wall.
import { normalizeProviderDescription, readBounded } from './game-search-network.mjs';

const BASE = 'https://www.dlsite.com';
const LOCALE = 'zh_CN';
export const DLSITE_PRODUCT_ID = /^(?:RJ|VJ)\d{6,8}$/i;
const SECTIONS = new Set(['maniax', 'pro', 'home', 'soft', 'girls', 'girls-pro', 'bl', 'comipo', 'books']);
export const dlsiteSection = value => typeof value === 'string' && SECTIONS.has(value.toLowerCase()) ? value.toLowerCase() : null;
export const dlsiteDefaultSection = id => /^VJ/i.test(id) ? 'pro' : 'maniax';

class DlsiteJsonError extends Error {
  constructor(code, message, { status } = {}) {
    super(message);
    this.name = 'DlsiteJsonError';
    this.code = code;
    this.status = status;
  }
}

const absImage = (value) => {
  if (typeof value !== 'string' || !value) return undefined;
  return value.startsWith('//') ? `https:${value}` : value;
};

function workRecord(raw, locale, requestedSection, interactive) {
  if (!raw || !DLSITE_PRODUCT_ID.test(raw.product_id ?? '')) return null;
  const id = raw.product_id.toUpperCase();
  const section = dlsiteSection(raw.site_id) ?? (requestedSection === 'maniax' ? dlsiteDefaultSection(id) : requestedSection);
  const cover = raw.image_main?.url ?? raw.image_thumb ?? raw.image_thumb_touch;
  const description = [raw.intro_s, raw.intro].find(value => normalizeProviderDescription(value));
  const editionLanguage = interactive && ({ CHI_HANS: 'zh-Hans', CHI_HANT: 'zh-Hant' })[raw.translation_info?.lang];
  const chineseEdition = typeof editionLanguage === 'string' && /\p{Script=Han}/u.test(raw.work_name ?? '')
    && !/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(raw.work_name ?? '');
  return {
    rj: id,
    url: `https://www.dlsite.com/${section}/work/=/product_id/${id}.html/?locale=${locale}`,
    title: raw.work_name,
    titleJp: !interactive || (!chineseEdition && (raw.translation_info?.lang === 'JPN'
      || /[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(raw.work_name ?? ''))) ? raw.work_name : undefined,
    ...(chineseEdition && { titleZh: raw.work_name, descriptionLanguage: editionLanguage }),
    kana: raw.work_name_kana || undefined,
    altName: raw.alt_name || undefined,
    circle: raw.maker_name || undefined,
    releaseDate: typeof raw.regist_date === 'string' ? raw.regist_date.slice(0, 10) : undefined,
    tags: Array.isArray(raw.genres) ? raw.genres.map((genre) => genre?.name).filter(Boolean) : [],
    tagDetails: Array.isArray(raw.genres) ? raw.genres.map((genre) => ({ code: String(genre?.id ?? ''), label: genre?.name })) : [],
    coverUrl: absImage(cover),
    description,
    price: raw.price ?? null,
    currency: 'JPY',
  };
}

export function createDlsiteJsonSource({ timeoutMs = 20_000, fetchImpl = fetch, locale = LOCALE, signal, includeVj = false, interactive = false } = {}) {
  // Older batch/automatic title discovery expects RJ only. Direct detail can verify an explicit VJ.
  const cache = new Map();
  const language = /^[a-z]{2}_[A-Z]{2}$/u.test(locale) ? locale : LOCALE;
  const headers = { 'user-agent': 'ButterCoding/0.1 (local game library)', accept: 'application/json', 'accept-language': language.replace('_', '-'), connection: 'close', 'cache-control': 'no-cache' };
  const request = async (section, params, operation) => {
    const url = new URL(`/${section}/api/=/product.json`, BASE);
    url.search = new URLSearchParams({ ...params, locale: language });
    const deadline = AbortSignal.timeout(timeoutMs);
    const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
    let response;
    try {
      response = await fetchImpl(url.href, { headers, signal: requestSignal, redirect: 'error', credentials: 'omit' });
    } catch (error) {
      if (requestSignal.aborted) throw new DlsiteJsonError('TIMEOUT', 'DLsite JSON 请求超时');
      if (error?.cause?.message === 'unexpected redirect') throw new DlsiteJsonError('REDIRECT_BLOCKED', 'DLsite JSON 重定向已拒绝');
      throw new DlsiteJsonError('DLSITE_NETWORK', `DLsite JSON 请求失败（${operation}）`);
    }
    if (response.redirected || (response.status >= 300 && response.status < 400)
      || (response.url && response.url !== url.href)) {
      void response.body?.cancel?.().catch?.(() => {});
      throw new DlsiteJsonError('REDIRECT_BLOCKED', 'DLsite JSON 重定向已拒绝', { status: response.status });
    }
    if (!response.ok) {
      void response.body?.cancel?.().catch?.(() => {});
      if (response.status === 404) return [];
      throw new DlsiteJsonError('DLSITE_HTTP', `DLsite JSON 请求失败 HTTP ${response.status}（${operation}）`, { status: response.status });
    }
    let text;
    try { text = response.body ? await readBounded(response, requestSignal, 4 * 1024 * 1024) : await response.text(); }
    catch (error) {
      if (requestSignal.aborted) throw new DlsiteJsonError('TIMEOUT', 'DLsite JSON 请求超时');
      if (error?.code === 'RESPONSE_TOO_LARGE') throw error;
      throw new DlsiteJsonError('DLSITE_PARSE', `DLsite JSON 读取失败（${operation}）`);
    }
    try {
      const data = JSON.parse(text);
      if (Array.isArray(data)) return data;
    } catch { /* classify non-JSON interstitials below */ }
    if (/您所在的国家|所在国家.{0,20}区域|无法购买此作品|地域.{0,12}(?:購入|購入でき)|not available in your (?:country|region)|region.{0,30}restricted/i.test(text)) {
      throw new DlsiteJsonError('DLSITE_REGION_BLOCKED',
        'DLsite 提示当前节点所在的国家/地区无法购买此作品；请切换到日本节点后重试。', { status: response.status });
    }
    if (/<title\b[^>]*>[^<]*(?:login|log in|sign in|ログイン|登[录錄入]|Access Denied|Just a moment)/iu.test(text)
      || /\bid\s*=\s*["'](?:captchaForm|challenge-form)["']/iu.test(text)) {
      throw new DlsiteJsonError('DLSITE_HTTP', 'DLsite 返回了访问限制页面', { status: 403 });
    }
    throw new DlsiteJsonError('DLSITE_PARSE', `DLsite JSON 解析失败（${operation}）`);
  };
  const cached = async (key, run) => {
    if (cache.has(key)) return cache.get(key);
    const value = await run();
    cache.set(key, value);
    if (cache.size > 128) cache.delete(cache.keys().next().value);
    return value;
  };
  return {
    async search(keyword, { section = 'maniax' } = {}) {
      const query = String(keyword ?? '').trim();
      if (!query) return [];
      const route = dlsiteSection(section) ?? 'maniax';
      return cached(`search:${route}:${query}`, async () => {
        const data = await request(route, { keyword: query }, 'search');
        return data.filter(row => includeVj || /^RJ/i.test(row?.product_id ?? ''))
          .map(row => workRecord(row, language, route, interactive)).filter(Boolean);
      });
    },
    async detail(rj, { section, allowSectionFallback = true } = {}) {
      const code = String(rj ?? '').toUpperCase();
      if (!DLSITE_PRODUCT_ID.test(code)) throw new DlsiteJsonError('DLSITE_INVALID_RJ', '作品编号无效');
      const primary = dlsiteSection(section) ?? dlsiteDefaultSection(code);
      return cached(`detail:${code}:${primary}:${allowSectionFallback}`, async () => {
        // A different public route is only tried after a clean miss, never after a block/error.
        const fallback = primary === 'maniax' ? dlsiteDefaultSection(code) : 'maniax';
        for (const route of new Set(allowSectionFallback ? [primary, fallback] : [primary])) {
          const data = await request(route, { workno: code }, 'detail');
          if (!data.length) continue;
          const matches = data.filter(row => typeof row?.product_id === 'string' && row.product_id.toUpperCase() === code);
          if (matches.length !== 1) throw new DlsiteJsonError('DLSITE_PARSE', 'DLsite JSON 返回编号与请求不符');
          return workRecord(matches[0], language, route, interactive);
        }
        throw new DlsiteJsonError('DLSITE_NOT_FOUND', 'DLsite 没有这个作品或已下架');
      });
    },
    close() { cache.clear(); },
  };
}
