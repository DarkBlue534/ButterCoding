// DLsite simplified-Chinese storefront. All requests are public and stay on this locale.
const ORIGIN = 'https://www.dlsite.com';
const LOCALE = 'zh_CN';
const RJ = /^RJ\d{6,8}$/;
const WORK_PATH = /^\/[a-z][a-z0-9-]*\/work\/=\/product_id\/(RJ\d{6,8})\.html\/?$/i;
const MAX_HTML_LENGTH = 8 * 1024 * 1024;
const BLOCK_STATUSES = new Set([401, 403, 407, 429, 451]);
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

export class DlsiteSourceError extends Error {
  constructor(code, message, { operation, status, retryAfter, cause } = {}) {
    super(`DLsite ${message}`, { cause });
    this.name = 'DlsiteSourceError';
    Object.assign(this, { code, operation, status, retryAfter });
  }
}

function decode(value) {
  if (typeof value !== 'string') return '';
  const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…', middot: '·' };
  return value.replace(/&(#(?:x[\da-f]+|\d+)|[a-z][\da-z]+);/gi, (whole, entity) => {
    if (!entity.startsWith('#')) return named[entity.toLowerCase()] ?? whole;
    const number = /^#x/i.test(entity) ? parseInt(entity.slice(2), 16) : Number(entity.slice(1));
    return number > 0 && number <= 0x10ffff && !(number >= 0xd800 && number <= 0xdfff)
      ? String.fromCodePoint(number) : whole;
  });
}

const ATTR_BODY = `(?=[\\s/>])(?:"[^"]*"|'[^']*'|[^'">])*`;
const text = (html = '') => decode(html.replace(/<!--[\s\S]*?-->/g, '').replace(/<br\b[^>]*>/gi, ' ').replace(/<[^>]+>/g, ''))
  .replace(/\s+/gu, ' ').trim();
const normalized = (value) => decode(value).replace(/\s+/gu, ' ').trim();
const visibleMarkup = (html) => html.replace(new RegExp(`<!--[\\s\\S]*?-->|<(script|style|template)\\b${ATTR_BODY}>[\\s\\S]*?<\\/\\1\\s*>`, 'gi'), '');

function attrs(markup) {
  const result = Object.create(null);
  const pairs = /([^\s"'=<>`/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  for (const [, name, double, single, bare] of markup.matchAll(pairs)) {
    result[name.toLowerCase()] ??= decode(double ?? single ?? bare ?? '');
  }
  return result;
}

function* openTags(html, name) {
  for (const match of html.matchAll(new RegExp(`<${name}\\b(${ATTR_BODY})>`, 'gi'))) {
    yield { index: match.index, end: match.index + match[0].length, attrs: attrs(match[1]), name };
  }
}

function firstTag(html, name, predicate) {
  for (const tag of openTags(html, name)) if (predicate(tag.attrs)) return tag;
}

const hasClass = (a, cls) => (a.class || '').split(/\s+/u).includes(cls);

function inner(html, tag) {
  if (!tag) return undefined;
  const pattern = new RegExp(`<\\/${tag.name}\\s*>|<${tag.name}\\b${ATTR_BODY}>`, 'gi');
  pattern.lastIndex = tag.end;
  let depth = 1;
  for (let match; (match = pattern.exec(html));) {
    if (match[0].startsWith('</')) {
      if (--depth === 0) return html.slice(tag.end, match.index);
    } else if (!match[0].endsWith('/>')) depth++;
  }
}

function asUrl(value, base = ORIGIN) {
  if (typeof value !== 'string' || !value || !value.trim()) return undefined;
  try {
    const url = new URL(value, base);
    if (!url.username && !url.password && url.protocol === 'https:') return url;
  } catch { /* Invalid markup is not a usable URL. */ }
}

function productUrl(value, rj) {
  const url = asUrl(value);
  if (url?.origin === ORIGIN && WORK_PATH.exec(url.pathname)?.[1].toUpperCase() === rj) return url;
}

function localizedProductUrl(url) {
  return `${ORIGIN}${url.pathname.replace(/\/$/, '')}/?locale=${LOCALE}`;
}

function htmlLanguage(markup) {
  return firstTag(markup, 'html', () => true)?.attrs.lang?.trim();
}

const isSimplifiedPage = (lang) => /^zh[-_](?:CN|Hans(?:[-_]CN)?)$/i.test(lang || '');
const isChinese = (lang) => /^(?:zh(?:[-_][\da-z]+)*|CHI(?:_HANS|_HANT)?)$/i.test(lang || '');
const isJapanese = (lang) => /^(?:ja(?:[-_][\da-z]+)*|JPN)$/i.test(lang || '');

function blockMarker(html) {
  const head = html.slice(0, 32_768);
  const title = text(inner(head, firstTag(head, 'title', () => true)));
  return /^(?:just a moment|attention required|access denied|request blocked|too many requests|access restricted|captcha\b|captcha challenge|age verification|禁止访问|拒绝访问|访问受限|访问被拒绝|访问被拒|年龄验证|访问验证)(?:[.!…：:\s|–-]|$)/i.test(title)
    || /<script\b[^>]*\bsrc=["'][^"']*\/cdn-cgi\/challenge-platform\//i.test(head);
}

function verifyLocale(markup, error) {
  const actual = htmlLanguage(markup);
  if (!isSimplifiedPage(actual)) throw error('DLSITE_PARSE', `页面不是已请求的简中网站（lang: ${actual || '缺失'}）`);
}

function parseSearch(markup, error) {
  verifyLocale(markup, error);
  const active = inner(markup, firstTag(markup, 'div', (a) => a.id === 'search_result_list' && hasClass(a, 'loading_display_open')));
  if (active === undefined) throw error('DLSITE_PARSE', '搜索结果区域未识别');
  const list = inner(active, firstTag(active, 'ul', (a) => a.id === 'search_result_img_box'));
  const empty = inner(active, firstTag(active, 'div', (a) => hasClass(a, 'work_not_found')));
  if (empty !== undefined && /^未找到与.+一致的作品/.test(text(inner(empty, firstTag(empty, 'p', (a) => hasClass(a, 'lead')))))) {
    if (list !== undefined) throw error('DLSITE_PARSE', '搜索页面同时声明有结果和无结果');
    return [];
  }
  if (list === undefined) throw error('DLSITE_PARSE', '搜索列表结构异常，且没有确认无结果');

  const result = new Map();
  let recognizedCards = 0;
  for (const card of openTags(list, 'li')) {
    const code = card.attrs['data-list_item_product_id']?.trim().toUpperCase();
    if (code === undefined) {
      if (hasClass(card.attrs, 'search_result_img_box_inner')) throw error('DLSITE_PARSE', '搜索结果卡片缺少作品编号');
      continue;
    }
    if (!/^[A-Z]{2}\d{6,8}$/.test(code)) throw error('DLSITE_PARSE', '搜索结果卡片作品编号无效');
    recognizedCards++;
    if (!RJ.test(code)) continue;
    const body = inner(list, card);
    if (body === undefined) throw error('DLSITE_PARSE', `搜索结果卡片未闭合（${code}）`);
    const titleBlock = inner(body, firstTag(body, 'dd', (a) => hasClass(a, 'work_name')));
    const anchor = firstTag(titleBlock || '', 'a', (a) => Boolean(productUrl(a.href, code)));
    const title = text(inner(titleBlock || '', anchor));
    if (!title) throw error('DLSITE_PARSE', `搜索结果作品链接或标题校验失败（${code}）`);
    const circleBlock = inner(body, firstTag(body, 'dd', (a) => hasClass(a, 'maker_name')));
    const circle = text(inner(circleBlock || '', firstTag(circleBlock || '', 'a', () => true)));
    if (!result.has(code)) result.set(code, { rj: code, title, url: localizedProductUrl(productUrl(anchor.attrs.href, code)), ...(circle && { circle }) });
  }
  if (!recognizedCards) throw error('DLSITE_PARSE', '搜索列表未找到可识别的作品卡片');
  return [...result.values()];
}

function* jsonScripts(html, predicate) {
  const scripts = new RegExp(`<!--[\\s\\S]*?-->|<script\\b(${ATTR_BODY})>([\\s\\S]*?)<\\/script\\s*>`, 'gi');
  for (const [, rawAttrs, body] of html.matchAll(scripts)) {
    if (rawAttrs !== undefined && predicate(attrs(rawAttrs))) {
      try { yield JSON.parse(body); } catch { /* Other scripts can be malformed; mandatory data is validated below. */ }
    }
  }
}

function* products(node) {
  if (Array.isArray(node)) {
    for (const member of node) yield* products(member);
  } else if (node && typeof node === 'object') {
    if ([node['@type']].flat().includes('Product')) yield node;
    if (Array.isArray(node['@graph'])) for (const member of node['@graph']) yield* products(member);
  }
}

function* anchors(markup = '') {
  for (const link of openTags(markup, 'a')) yield { href: asUrl(link.attrs.href), label: text(inner(markup, link)) };
}

function fieldMap(markup) {
  const fields = new Map();
  const fieldsRe = new RegExp(`<dt\\b${ATTR_BODY}>([\\s\\S]*?)<\\/dt>\\s*<dd\\b${ATTR_BODY}>([\\s\\S]*?)<\\/dd>`, 'gi');
  for (const [, label, body] of markup.matchAll(fieldsRe)) {
    const key = text(label).replace(/[:：]$/, '').trim();
    if (!fields.has(key)) fields.set(key, body);
  }
  return fields;
}

function releaseDateOf(markup) {
  const value = text(markup);
  const date = /^(\d{4})年\s*(\d{1,2})月\s*(\d{1,2})日/.exec(value)
    ?? /^(\d{4})-(\d{2})-(\d{2})(?=$|[T\s])/.exec(value);
  if (!date) return undefined;
  const [, year, month, day] = date;
  const iso = `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
  const instant = new Date(`${iso}T00:00:00Z`);
  return Number.isFinite(+instant) && instant.toISOString().startsWith(iso) ? iso : undefined;
}

function localizations(value) {
  return [value].flat().filter((item) => item && typeof item === 'object' && typeof item['@language'] === 'string')
    .map((item) => [item['@language'], decode(item['@value']).trim()]).filter(([, label]) => label);
}

function coverOf(product, markup) {
  const og = firstTag(markup, 'meta', (a) => a.property === 'og:image')?.attrs.content;
  const images = [product.image].flat().map((entry) => entry?.contentUrl ?? entry?.url ?? entry).map((value) => asUrl(value));
  const allowed = (url) => url && /(?:^|\.)dlsite\.(?:jp|com)$/i.test(url.hostname) && !url.port;
  const main = images.find((url) => allowed(url) && /_img_main\.[a-z]+$/i.test(url.pathname));
  const ogImage = asUrl(og);
  return (main || (allowed(ogImage) ? ogImage : undefined))?.href;
}

// Work languages come from the product's own rendered metadata, not the storefront locale.
function titlesOf(product, heading, title, languages) {
  const explicit = localizations(product.name);
  if (heading?.attrs.lang) explicit.unshift([heading.attrs.lang, title]);
  const kana = /[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(title);
  const chineseEdition = /^\s*[【\[（(](?:简体中文版|简体中文|繁體中文版|繁體中文|中文版)[】\]）)]/u.test(title);
  const titleCnRaw = explicit.find(([lang]) => isChinese(lang))?.[1]
    || (chineseEdition && !kana && /\p{Script=Han}/u.test(title) && languages.some(isChinese) ? title : undefined);
  const titleJp = explicit.find(([lang]) => isJapanese(lang))?.[1]
    || (kana && !chineseEdition && languages.length > 0 && languages.every(isJapanese) ? title : undefined);
  return { ...(titleCnRaw && { titleCnRaw }), ...(titleJp && { titleJp }) };
}

function parseDetail(html, markup, rj, error) {
  verifyLocale(markup, error);
  const canonical = firstTag(markup, 'link', (a) => (a.rel || '').toLowerCase().split(/\s+/u).includes('canonical'));
  const verifiedUrl = productUrl(canonical?.attrs.href, rj);
  const structured = [...jsonScripts(html, (a) => a.type?.toLowerCase() === 'application/ld+json')].flatMap((node) => [...products(node)]);
  const matching = structured.filter(({ sku }) => typeof sku === 'string' && sku.trim().toUpperCase() === rj);
  if (!verifiedUrl || matching.length !== 1) throw error('DLSITE_PARSE', `作品页 canonical 或 Product SKU 校验失败（${rj}）`);
  const [product] = matching;
  const heading = firstTag(markup, 'h1', (a) => a.id === 'work_name');
  const nameZh = localizations(product.name).find(([lang]) => isChinese(lang))?.[1];
  const title = normalized(product.name) || nameZh || text(inner(markup, heading));
  if (!title) throw error('DLSITE_PARSE', `作品页缺少标题（${rj}）`);

  const fields = fieldMap(markup);
  const languages = [...anchors(fields.get('支持的语言'))].flatMap(({ href }) => {
    const code = href?.origin === ORIGIN && /\/options\/([A-Z][A-Z_]+)(?:\/|$)/.exec(href.pathname)?.[1];
    return code ? [code] : [];
  });
  const tagDetails = new Map();
  for (const { href, label } of anchors(fields.get('分类'))) {
    const code = href?.origin === ORIGIN && /^\/[a-z][a-z0-9-]*\/fsr\/=\/genre\/(\d+)(?:\/|$)/i.exec(href.pathname)?.[1];
    if (code && label && !tagDetails.has(code)) tagDetails.set(code, { code, label });
  }
  const releaseDate = releaseDateOf(fields.get('发售日'));
  const circle = normalized(product.brand?.name) || text(inner(fields.get('社团名') || '', firstTag(fields.get('社团名') || '', 'a', () => true)));
  const coverUrl = coverOf(product, markup);
  const descriptionCnRaw = localizations(product.description).find(([lang]) => isChinese(lang))?.[1];
  const description = decode(product.description).trim() || descriptionCnRaw;
  const offer = [product.offers].flat().find((item) => item && ['number', 'string'].includes(typeof item.price));
  const rawPrice = offer && String(offer.price).trim();
  const price = /^\d+(?:\.\d+)?$/.test(rawPrice || '') && Number.isFinite(Number(rawPrice)) ? Number(rawPrice) : undefined;
  const currency = typeof offer?.priceCurrency === 'string' && /^[A-Z]{3}$/.test(offer.priceCurrency) ? offer.priceCurrency : undefined;
  return {
    rj, url: localizedProductUrl(verifiedUrl), title, ...titlesOf(product, heading, title, languages),
    ...(circle && { circle }), ...(releaseDate && { releaseDate }),
    ...(tagDetails.size && { tags: [...tagDetails.values()].map(({ label }) => label), tagDetails: [...tagDetails.values()] }),
    ...(coverUrl && { coverUrl }), ...(description && { description }), ...(descriptionCnRaw && { descriptionCnRaw }),
    ...(price !== undefined && { price }), ...(currency && { currency }),
  };
}

function isMissingProduct(body, response, rj) {
  if (![404, 410].includes(response.status)) return false;
  const type = response.headers.get('content-type') || '';
  if (/^text\/html\b/i.test(type)) {
    // The same error also has a branded HTML representation (the error shell is not localized).
    const markup = visibleMarkup(body);
    const heading = text(inner(markup, firstTag(markup, 'p', (a) => hasClass(a, 'p-errorPc__title'))));
    const title = text(inner(markup, firstTag(markup, 'title', () => true)));
    return heading === '該当作品がありません' && title === `エラー: ${heading}`;
  }
  if (!/^application\/json\b/i.test(type)) return false;
  try {
    const data = JSON.parse(body);
    // The verified site response is a Nuxt product error; a generic CDN 404 is not a missing product.
    const url = new URL(data.url);
    return data.error === true && data.statusCode === response.status && data.data?.code === response.status
      && data.data?.errorType === 'Product Not Found'
      && url.host === new URL(ORIGIN).host && WORK_PATH.exec(url.pathname)?.[1].toUpperCase() === rj;
  } catch { return false; }
}

export function createDlsiteSource({ timeoutMs = 12000, fetchImpl = globalThis.fetch } = {}) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2 ** 31 - 1) throw new RangeError('timeoutMs must be a positive millisecond integer');
  if (typeof fetchImpl !== 'function') throw new TypeError('fetchImpl must be a function');

  async function requestPage(initial, operation, rj) {
    let url = initial;
    const signal = AbortSignal.timeout(timeoutMs);
    const error = (code, message, info = {}) => new DlsiteSourceError(code, message, { operation, ...info });
    const network = (cause) => signal.aborted || cause?.name === 'TimeoutError'
      ? error('DLSITE_TIMEOUT', `请求超时（${timeoutMs}ms）`, { cause })
      : error('DLSITE_NETWORK', '请求连接或读取失败', { cause });
    for (let redirects = 0; ; redirects++) {
      let response;
      try { response = await fetchImpl(url, { redirect: 'manual', signal }); }
      catch (cause) { throw network(cause); }
      const { status } = response;
      const info = { status, retryAfter: response.headers.get('retry-after') || undefined };
      const stopped = (message) => error('DLSITE_BLOCKED', message, info);
      if (BLOCK_STATUSES.has(status)) {
        void response.body?.cancel().catch(() => {});
        throw stopped(`请求受限（HTTP ${status}）`);
      }
      if (REDIRECTS.has(status)) {
        void response.body?.cancel().catch(() => {});
        const target = asUrl(response.headers.get('location'), url);
        // DLsite's normal section move (e.g. maniax -> aix) may drop the locale. Keep it on the same work.
        const validRedirect = target?.origin === ORIGIN && !target.hash
          && [...target.searchParams.keys()].every((key) => key === 'locale')
          && (!target.searchParams.has('locale') || target.searchParams.getAll('locale').join(',') === LOCALE)
          && (rj ? Boolean(productUrl(target.href, rj)) : target.pathname.replace(/\/$/, '') === new URL(initial).pathname.replace(/\/$/, ''));
        if (!validRedirect || redirects >= 3) throw stopped(`拒绝非简中搜索或同一作品的重定向（HTTP ${status}）`);
        const next = rj ? localizedProductUrl(target) : `${ORIGIN}${target.pathname}?locale=${LOCALE}`;
        if (next === url) throw stopped(`重定向未指向新的简中地址（HTTP ${status}）`);
        url = next;
        continue;
      }
      if (response.url) {
        const actual = asUrl(response.url);
        if (actual?.origin !== ORIGIN || actual.searchParams.getAll('locale').join(',') !== LOCALE
          || (rj ? !productUrl(actual.href, rj) : actual.pathname.replace(/\/$/, '') !== new URL(initial).pathname.replace(/\/$/, ''))) {
          throw stopped('响应地址脱离简中网站或请求对象');
        }
      }
      let body;
      try { body = await response.text(); } catch (cause) { throw network(cause); }
      if (blockMarker(body)) throw stopped(`页面要求访问验证或拒绝访问（HTTP ${status}）`);
      if (!response.ok) {
        if (rj && isMissingProduct(body, response, rj)) throw error('DLSITE_NOT_FOUND', `作品不存在（${rj}，HTTP ${status}）`, info);
        throw error('DLSITE_HTTP', `请求失败（HTTP ${status}）`, info);
      }
      const type = response.headers.get('content-type') || '';
      if (!/^(?:text\/html|application\/xhtml\+xml)(?:[;\s]|$)/i.test(type) || body.length > MAX_HTML_LENGTH) {
        throw error('DLSITE_PARSE', '页面响应不是可解析的 HTML', info);
      }
      const markup = visibleMarkup(body);
      const pageError = (code, message) => error(code, message, info);
      return rj ? parseDetail(body, markup, rj, pageError) : parseSearch(markup, pageError);
    }
  }

  return {
    async search(query) {
      const value = typeof query === 'string' ? query.trim() : '';
      if (!value || value === '.' || value === '..') throw new DlsiteSourceError('DLSITE_INPUT', '需要有效搜索关键词', { operation: 'search' });
      let keyword;
      try { keyword = encodeURIComponent(value); }
      catch (cause) { throw new DlsiteSourceError('DLSITE_INPUT', '搜索关键词编码无效', { operation: 'search', cause }); }
      return requestPage(`${ORIGIN}/maniax/fsr/=/keyword/${keyword}/?locale=${LOCALE}`, 'search');
    },
    async detail(rj) {
      const id = typeof rj === 'string' ? rj.trim().toUpperCase() : '';
      if (!RJ.test(id)) throw new DlsiteSourceError('DLSITE_INPUT', '无效 RJ 编号', { operation: 'detail' });
      return requestPage(`${ORIGIN}/maniax/work/=/product_id/${id}.html/?locale=${LOCALE}`, 'detail', id);
    },
  };
}
