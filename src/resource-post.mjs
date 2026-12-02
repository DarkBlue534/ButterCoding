// Read-only helpers for one supported resource site: URL validation (SSRF guard), bounded fetch,
// and extraction of PUBLIC post text. Never reads download links, passwords, contacts or cookies.
import { automaticSearchTitle, automaticTitleParts, searchTitle } from './program-title-search-terms.mjs';

export const RESOURCE_POST_HOSTS = Object.freeze([]);
const POST_PATH = /^\/([1-9]\d{3,11})\/?$/u;
const MAX_URL = 1200;
const MAX_BYTES = 512 * 1024;
const MAX_REDIRECTS = 2;
const MAX_IMAGES = 6;
const MAX_TITLE = 300;
const MAX_DESCRIPTION = 2000;
const HTML_TYPE = /^text\/html\b/iu;
const SAFE_TEXT = /[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu;

export class ResourcePostError extends Error {
  constructor(code, status = 502, message = code) {
    super(message);
    this.name = 'ResourcePostError';
    this.code = code;
    this.status = status;
  }
}

const fail = (code, status, message) => { throw new ResourcePostError(code, status, message); };

function hostOf(value) {
  const host = String(value ?? '').toLowerCase().replace(/\.$/u, '');
  return RESOURCE_POST_HOSTS.some((allowed) => host === allowed || host.endsWith(`.${allowed}`)) ? host : null;
}

function urlObject(value) {
  if (typeof value !== 'string' || !value || value.length > MAX_URL) return null;
  let url;
  try { url = new URL(value); } catch { return null; }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
  url.hash = '';
  return url;
}

// Only the supported post hosts and a single numeric post path are accepted.
export function parseResourcePostUrl(value) {
  const url = urlObject(value);
  if (!url) return null;
  const host = hostOf(url.hostname);
  if (!host) return null;
  const hit = POST_PATH.exec(url.pathname);
  if (!hit || url.search) return null;
  return { url: `https://${host}/${hit[1]}`, host, postId: hit[1] };
}

// Image hosts are the post sites (and their subdomains), the site's image CDN, plus an opt-in extra list.
const RESOURCE_IMAGE_HOSTS = ['mikupan.vip'];
function imageHostAllowed(hostname) {
  const host = String(hostname ?? '').toLowerCase();
  if (hostOf(host)) return true;
  if (RESOURCE_IMAGE_HOSTS.some((allowed) => host === allowed || host.endsWith(`.${allowed}`))) return true;
  const extra = String(process.env.BUTTERCODING_RESOURCE_IMAGE_HOSTS ?? '').split(',').map((item) => item.trim().toLowerCase()).filter(Boolean);
  return extra.includes(host);
}

export function resourcePostImageUrl(value) {
  const url = urlObject(value);
  if (!url) return null;
  const host = imageHostAllowed(url.hostname) ? url.hostname.toLowerCase() : null;
  if (!host) return null;
  if (!/\.(?:jpe?g|png|webp)$/iu.test(url.pathname)) return null;
  url.search = '';
  return url.href;
}

const line = (value, limit) => String(value ?? '').replace(SAFE_TEXT, ' ').replace(/\s+/gu, ' ').trim().slice(0, limit);
const clip = (value, limit) => value.slice(0, limit).replace(/[\uD800-\uDBFF]$/u, '').trimEnd();

function decodeEntities(text) {
  return String(text ?? '')
    .replace(/&#x([0-9a-f]+);/giu, (_, hex) => String.fromCodePoint(Math.min(0x10ffff, Number.parseInt(hex, 16) || 32)))
    .replace(/&#(\d+);/gu, (_, dec) => String.fromCodePoint(Math.min(0x10ffff, Number.parseInt(dec, 10) || 32)))
    .replace(/&nbsp;/giu, ' ').replace(/&amp;/giu, '&').replace(/&lt;/giu, '<').replace(/&gt;/giu, '>')
    .replace(/&quot;/giu, '"').replace(/&#39;|&apos;/giu, '\'');
}

function metaContent(html, patterns) {
  for (const pattern of patterns) {
    const tag = new RegExp(`<meta\\b[^>]*${pattern}[^>]*>`, 'iu').exec(html);
    if (!tag) continue;
    const content = /\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/iu.exec(tag[0]);
    if (content) return decodeEntities(content[1] ?? content[2] ?? content[3] ?? '');
  }
  return '';
}

function stripSiteSuffix(title) {
  return line(title, MAX_TITLE)
    .replace(/\s*(?:\||-|–|—|·|_)\s*(?:终音社|終音社|魔法\s*\|?\s*终音社|ACG|资源站)[^\n]*$/iu, '')
    .replace(/^(?:\[|【)[^】\]]{1,20}(?:\]|】)\s*/u, '')
    .trim();
}

function sanitizePublicText(value, limit) {
  const text = line(value, Math.max(limit * 3, 200))
    .replace(/https?:\/\/\S+/giu, ' ')
    .replace(/\bwww\.\S+/giu, ' ')
    .replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/giu, ' ')
    .replace(/[（(【\[]?\s*(?:提取码|提取碼|访问码|訪問碼|解压码|解壓碼|密码|密碼|访问密码|訪問密碼)\s*[:：=]\s*\S+[)）】\]]?/giu, ' ')
    .replace(/(?:百度云|百度網盤|度盘|夸克|迅雷|阿里云盘|UC网盘|网盘|下载地址|下载链接|链接)[^，。；\n]{0,40}/giu, ' ')
    .replace(/(?:QQ|微信|公众号|加群|入群|联系方式|联系我|Telegram|Discord)\s*[:：]?\s*\S*/giu, ' ')
    .replace(/&[a-zA-Z][a-zA-Z0-9]{1,8};/gu, ' ')
    .replace(/\s+/gu, ' ').trim();
  return clip(text, limit).trim();
}

function looksChinese(text) {
  if (!text || /[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(text)) return false;
  const han = (text.match(/\p{Script=Han}/gu) ?? []).length;
  if (han < 8) return false;
  return /[这们说时会为发从对还个样过试现实与后门东车页体让给没]/u.test(text);
}

function datesIn(value) {
  const hit = /(20\d{2})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})/u.exec(value);
  if (!hit) return null;
  const date = `${hit[1]}-${hit[2].padStart(2, '0')}-${hit[3].padStart(2, '0')}`;
  const parsed = new Date(`${date}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date ? date : null;
}

function textLines(html) {
  const withoutCode = String(html ?? '')
    .replace(/<(?:script|style|noscript|svg|template)\b[\s\S]*?<\/(?:script|style|noscript|svg|template)>/giu, ' ')
    .replace(/<!--[\s\S]*?-->/gu, ' ');
  const blocks = withoutCode
    .replace(/<(?:br|\/p|\/div|\/li|\/h[1-6]|\/tr|\/section|\/article|\/dd|\/dt)\b[^>]*>/giu, '\n')
    .replace(/<[^>]+>/gu, ' ');
  return decodeEntities(blocks).split(/\r?\n/u).map((value) => line(value, 400)).filter(Boolean).slice(0, 4000);
}

const LABELS = {
  titleJp: /^(?:日文原名|日文名|日文标题|日文標題|原名|原題|原题|作品原名)\s*[：:]\s*(.+)$/u,
  titleZh: /^(?:中文名|中文译名|中文譯名|简体中文名|簡體中文名|译名|譯名|中文标题|中文標題)\s*[：:]\s*(.+)$/u,
  circle: /^(?:社团|社團|制作方|製作方|制作组|製作組|制作|开发商|開發商|品牌|ブランド|サークル)\s*[：:]\s*(.+)$/u,
  releaseDate: /^(?:发售日期|發售日期|发售日|發售日|发行日期|發行日期|发售时间|發售時間|リリース日)\s*[：:]\s*(.+)$/u,
  description: /^(?:游戏简介|遊戲簡介|作品简介|作品簡介|内容简介|內容簡介|简介|簡介|介绍|介紹)\s*[：:]?\s*(.*)$/u,
};

function parsePublicFields(lines) {
  const fields = { titleJp: null, titleZh: null, circle: null, releaseDate: null, description: null };
  for (let index = 0; index < lines.length; index += 1) {
    const value = lines[index];
    for (const [key, pattern] of Object.entries(LABELS)) {
      const hit = pattern.exec(value);
      if (!hit) continue;
      if (key === 'description') {
        const collected = [hit[1] ?? ''];
        for (let next = index + 1; next < lines.length && collected.join(' ').length < 600; next += 1) {
          if (Object.values(LABELS).some((label) => label.test(lines[next]))) break;
          if (/^(?:预览|下载|相关推荐|相关推薦|评论|評論|解压教程|解壓教程|标签|標籤|分享|声明|聲明)/u.test(lines[next])) break;
          collected.push(lines[next]);
        }
        if (!fields.description) fields.description = sanitizePublicText(collected.join('\n'), MAX_DESCRIPTION);
        continue;
      }
      if (fields[key]) continue;
      const cleaned = key === 'releaseDate'
        ? datesIn(hit[1])
        : sanitizePublicText(hit[1], key === 'titleJp' || key === 'titleZh' ? 200 : 120) || null;
      if (cleaned) fields[key] = cleaned;
    }
  }
  return fields;
}

function postTitle(html) {
  const og = stripSiteSuffix(metaContent(html, ['property\\s*=\\s*["\']og:title["\']', 'name\\s*=\\s*["\']og:title["\']']));
  if (og) return og;
  const tag = /<title[^>]*>([\s\S]*?)<\/title>/iu.exec(html);
  return tag ? stripSiteSuffix(decodeEntities(tag[1])) : '';
}

function previewImages(html, pageUrl) {
  const found = [];
  const add = (value) => {
    const url = resourcePostImageUrl(value);
    if (url && !found.includes(url)) found.push(url);
  };
  add(metaContent(html, ['property\\s*=\\s*["\']og:image["\']', 'name\\s*=\\s*["\']og:image["\']']));
  for (const tag of String(html).matchAll(/<img\b[^>]*>/giu)) {
    for (const attr of ['src', 'data-src', 'data-original', 'data-lazy-src']) {
      const hit = new RegExp(`\\b${attr}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'iu').exec(tag[0]);
      if (!hit) continue;
      add(decodeEntities(hit[1] ?? hit[2] ?? hit[3] ?? ''));
    }
    if (found.length >= MAX_IMAGES) break;
  }
  return found.slice(0, MAX_IMAGES);
}

const LOGIN_MARKERS = /(?:请先登录|請先登錄|登录后(?:查看|可见|才能)|登錄後(?:查看|可見)|仅限登录用户|僅限登錄用戶|输入访问密码|輸入訪問密碼|访问密码|cf-browser-verification|Just a moment|Attention Required|Checking your browser)/iu;

export function parseResourcePostHtml(html, { url }) {
  const pageUrl = parseResourcePostUrl(url);
  if (!pageUrl) fail('RESOURCE_POST_URL', 400, '只支持受支持的资源帖链接。');
  const source = String(html ?? '');
  if (!source.trim()) fail('RESOURCE_POST_EMPTY', 422, '资源帖没有公开内容。');
  const lines = textLines(source);
  const fields = parsePublicFields(lines);
  const title = postTitle(source);
  if (!title) {
    if (LOGIN_MARKERS.test(source)) fail('RESOURCE_POST_LOGIN_REQUIRED', 422, '资源帖需要登录或验证后才能查看。');
    fail('RESOURCE_POST_EMPTY', 422, '资源帖没有可用的公开标题。');
  }
  const description = fields.description
    ?? (sanitizePublicText(metaContent(source, ['property\\s*=\\s*["\']og:description["\']', 'name\\s*=\\s*["\']description["\']']), MAX_DESCRIPTION)
      || null);
  const publicTitles = [fields.titleJp, title, fields.titleZh].filter(Boolean);
  const info = {
    source: 'resource-post',
    url: pageUrl.url,
    postId: pageUrl.postId,
    title: line(title, MAX_TITLE),
    titleJp: fields.titleJp ? line(fields.titleJp, MAX_TITLE) : null,
    titleZh: fields.titleZh ? line(fields.titleZh, MAX_TITLE) : null,
    circle: fields.circle ? line(fields.circle, 120) : null,
    releaseDate: fields.releaseDate ?? null,
    description: description ? clip(description, MAX_DESCRIPTION) : null,
    descriptionLanguage: description && looksChinese(description) ? 'zh-Hans' : 'und',
    images: previewImages(source, pageUrl.url),
    publicTitles,
    fetchedAt: new Date().toISOString(),
  };
  return info;
}

const REST_FIELDS = 'id,date,title,content,excerpt,featured_media';
const REST_TYPE = /^application\/json\b/iu;
const stripTags = (html) => String(html ?? '')
  .replace(/<(?:script|style)\b[\s\S]*?<\/(?:script|style)>/giu, ' ')
  .replace(/<[^>]+>/gu, ' ');

async function readBounded(response, maxBytes, signal) {
  if (!response.body) fail('RESOURCE_POST_EMPTY', 422, '资源帖没有公开内容。');
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value: chunk } = await reader.read();
      if (done) break;
      size += chunk.byteLength;
      if (size > maxBytes) fail('RESOURCE_POST_TOO_LARGE', 413, '资源帖页面超过允许的大小。');
      chunks.push(Buffer.from(chunk));
    }
  } finally {
    try { reader.releaseLock(); } catch { /* already released */ }
  }
  if (!size) fail('RESOURCE_POST_EMPTY', 422, '资源帖没有公开内容。');
  return Buffer.concat(chunks);
}

// Public WordPress REST endpoint: readable without any cookie; failures just fall back to HTML.
async function readRestJson(target, path, fetchImpl, signal, maxBytes) {
  const response = await fetchImpl(`https://${target.host}${path}`, {
    method: 'GET', redirect: 'manual', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer',
    signal, headers: { accept: 'application/json', 'user-agent': 'ButterCoding/0.1 (local game library)' },
  });
  const type = String(response.headers.get('content-type') ?? '');
  if (response.status !== 200 || !REST_TYPE.test(type)) {
    try { await response.body?.cancel(); } catch { /* ignore */ }
    return null;
  }
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) fail('RESOURCE_POST_TOO_LARGE', 413, '资源帖页面超过允许的大小。');
  const buffer = await readBounded(response, maxBytes, signal);
  try { return JSON.parse(buffer.toString('utf8')); } catch { return null; }
}

async function readRestPost(target, { fetchImpl, signal, maxBytes }) {
  const json = await readRestJson(target, `/wp-json/wp/v2/posts/${target.postId}?_fields=${REST_FIELDS}`, fetchImpl, signal, maxBytes);
  if (!json || String(json.id) !== target.postId) return null;
  const title = stripSiteSuffix(decodeEntities(stripTags(json.title?.rendered)));
  if (!title) return null;
  const content = String(json.content?.rendered ?? '');
  const excerpt = String(json.excerpt?.rendered ?? '');
  const fields = parsePublicFields(textLines(`${content}\n${excerpt}`));
  let media = null;
  const mediaId = Number(json.featured_media);
  if (Number.isSafeInteger(mediaId) && mediaId > 0) {
    const mediaJson = await readRestJson(target, `/wp-json/wp/v2/media/${mediaId}?_fields=source_url`, fetchImpl, signal, maxBytes)
      .catch(() => null);
    if (typeof mediaJson?.source_url === 'string') media = resourcePostImageUrl(mediaJson.source_url);
  }
  const description = fields.description
    ?? (sanitizePublicText(decodeEntities(decodeEntities(stripTags(excerpt))), MAX_DESCRIPTION)
      || sanitizePublicText(decodeEntities(decodeEntities(stripTags(content))), MAX_DESCRIPTION)
      || null);
  const images = [...new Set([media, ...previewImages(content, target.url)].filter(Boolean))].slice(0, MAX_IMAGES);
  const publicTitles = [fields.titleJp, title, fields.titleZh].filter(Boolean);
  return {
    source: 'resource-post',
    url: target.url,
    postId: target.postId,
    title: line(title, MAX_TITLE),
    titleJp: fields.titleJp ? line(fields.titleJp, MAX_TITLE) : null,
    titleZh: fields.titleZh ? line(fields.titleZh, MAX_TITLE) : null,
    circle: fields.circle ? line(fields.circle, 120) : null,
    releaseDate: fields.releaseDate ?? null,
    description: description ? clip(description, MAX_DESCRIPTION) : null,
    descriptionLanguage: description && looksChinese(description) ? 'zh-Hans' : 'und',
    images,
    publicTitles,
    via: 'rest',
    fetchedAt: new Date().toISOString(),
  };
}

function responseErrorCode(status) {
  if (status === 404 || status === 410) return ['RESOURCE_POST_NOT_FOUND', 404,
    '无法匿名读取这个资源帖：可能已删除、仅成员可见或需要登录。平台不会使用登录状态；可以改用标题、短标题或番号搜索。'];
  if (status === 401 || status === 403) return ['RESOURCE_POST_LOGIN_REQUIRED', 422,
    '这个资源帖需要登录或验证才能查看。平台不会使用登录状态；可以改用标题、短标题或番号搜索。'];
  if (status === 429) return ['RESOURCE_POST_RATE_LIMITED', 429, '资源站暂时限制了访问频率。'];
  if (status >= 500) return ['RESOURCE_POST_UNAVAILABLE', 502, '资源站暂时不可用。'];
  return ['RESOURCE_POST_HTTP', 502, `资源站返回了 HTTP ${status}。`];
}

// Public REST first (works without login); fall back to the HTML page for older layouts.
export async function readResourcePost(value, options = {}) {
  const target = parseResourcePostUrl(value);
  if (!target) fail('RESOURCE_POST_URL', 400, '只支持受支持的作品链接。');
  const { fetchImpl = fetch, timeoutMs = 8000, maxBytes = MAX_BYTES, maxRedirects = MAX_REDIRECTS } = options;
  const signal = AbortSignal.timeout(timeoutMs);
  const rest = await readRestPost(target, { fetchImpl, signal, maxBytes }).catch(() => null);
  if (rest) return rest;
  return readHtmlPost(target, { fetchImpl, signal, maxBytes, maxRedirects });
}

async function readHtmlPost(initial, { fetchImpl, signal, maxBytes, maxRedirects }) {
  let target = initial;
  let response = null;
  let reader = null;
  try {
    for (let hop = 0; hop <= maxRedirects; hop += 1) {
      response = await fetchImpl(target.url, {
        method: 'GET', redirect: 'manual', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer',
        signal, headers: { accept: 'text/html,application/xhtml+xml', 'user-agent': 'ButterCoding/0.1 (local game library)' },
      });
      if (![301, 302, 303, 307, 308].includes(response.status)) break;
      const location = response.headers.get('location');
      const next = location ? parseResourcePostUrl(new URL(location, target.url).href) : null;
      try { await response.body?.cancel(); } catch { /* ignore */ }
      if (!next || hop === maxRedirects) fail('RESOURCE_POST_REDIRECT', 502, '资源帖发生了不受支持的重定向。');
      if (next.host !== target.host || next.postId !== target.postId) fail('RESOURCE_POST_REDIRECT', 502, '资源帖重定向到了不受支持的地址。');
      target = next;
    }
    if (!response) fail('RESOURCE_POST_UNAVAILABLE', 502, '资源帖读取失败。');
    if (response.status !== 200) {
      const [code, status, message] = responseErrorCode(response.status);
      fail(code, status, message);
    }
    const type = String(response.headers.get('content-type') ?? '');
    if (!HTML_TYPE.test(type)) fail('RESOURCE_POST_TYPE', 415, '资源帖返回的不是网页内容。');
    const declared = Number(response.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > maxBytes) fail('RESOURCE_POST_TOO_LARGE', 413, '资源帖页面超过允许的大小。');
    const buffer = await readBounded(response, maxBytes, signal);
    let html;
    const charset = /charset\s*=\s*["']?([\w-]+)/iu.exec(type)?.[1]?.toLowerCase() ?? '';
    const metaCharset = /<meta\b[^>]*charset\s*=\s*["']?([\w-]+)/iu.exec(buffer.subarray(0, 2048).toString('latin1'))?.[1]?.toLowerCase() ?? '';
    const encoding = /^(?:gbk|gb2312|gb18030)$/u.test(charset || metaCharset) ? 'gbk' : 'utf-8';
    try { html = new TextDecoder(encoding).decode(buffer); } catch { html = new TextDecoder('utf-8').decode(buffer); }
    if (LOGIN_MARKERS.test(html) && !/<title[^>]*>[^<]*\S/u.test(html)) {
      fail('RESOURCE_POST_LOGIN_REQUIRED', 422, '资源帖需要登录或验证后才能查看。平台不会使用登录状态。');
    }
    return parseResourcePostHtml(html, { url: target.url });
  } catch (error) {
    if (error instanceof ResourcePostError) throw error;
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') fail('RESOURCE_POST_TIMEOUT', 504, '读取资源帖超时。');
    fail('RESOURCE_POST_UNAVAILABLE', 502, '无法连接资源站。');
  } finally {
    try { void (reader ?? response?.body)?.cancel().catch(() => {}); } catch { /* best effort */ }
  }
}

// Full title without version suffixes, the split main/sub titles, then a punctuation-free variant.
export function resourcePostSearchTerms(post) {
  const titles = [post?.titleJp, post?.title, post?.titleZh]
    .filter((value) => typeof value === 'string' && value.trim()).slice(0, 3);
  const base = titles.map((value) => automaticSearchTitle(value, { tyrano: true }) ?? searchTitle(value)).find(Boolean);
  if (!base) return [];
  const terms = [];
  const push = (value) => {
    const term = value ? automaticSearchTitle(value, { tyrano: true }) ?? searchTitle(value) : null;
    if (term && term.length >= 2 && !terms.includes(term) && terms.length < 3) terms.push(term);
  };
  push(base);
  for (const part of automaticTitleParts(base).slice(1)) push(part);
  const stripped = base.replace(/[【】[\]「」『』()（）~～:：—–\-!?！？·・,，。.、\s]+/gu, ' ').trim();
  if (stripped && stripped !== base) push(stripped);
  return terms;
}
