// savedata-search.mjs —— 全CG存档：多来源检索（只读调工具）+ staging + 安装到版本目录 + 受控重扫
//
// 设计约束（交给 review-server 的契约）：
// - 四个站的解析逻辑不复制，只通过子进程调用同目录 tools/savedata-sources.mjs
//   （数组参数、不经 shell、cwd 为程序目录）。
// - search 只读；stage 只写 out/savedata-staging/<uuid>；install 只写版本目录下的
//   「全CG存档」子目录，overwrite 时把旧目录整体移到 staging 下备份（保留，不删除）。
// - 失败一律抛 ReviewError（{ error, code, status }），由 review-server 统一转 JSON。
// - 所有外部输入（关键词、RJ、URL、stagedId）先做长度/白名单/控制字符校验。
//
// 可注入点（测试用，不访问外网、不碰真实游戏目录）：
//   createSavedataSearch({ db, runTool, stagingRoot, resolveGameDir, refresh, ... })
//     runTool({ args, cwd, timeoutMs }) -> { code, stdout, stderr, timedOut, overflow, error }
//     resolveGameDir({ workId, releaseId }) -> { workId, releaseId, gameDir, relPath }
//     refresh({ db, workId, releaseId, gameDir, stagedDir }) -> { refreshed, hasFullSave }
//
// 方案 A（存档放入后刷新平台）：平台没有可复用的「单版本重扫」入口，因此这里实现最小受控重扫：
//   scan.mjs 的 scanSingleCandidate(gameDir) 只读重读该版本目录（与 direct-import / launch-check
//   同一入口），然后只更新该 release 的 has_fullsave 一列（带 work_id 条件），其它版本/表不动。
//   见 defaultRefresh 上的注释。
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanSingleCandidate } from './scan.mjs';
import { ReviewError } from './review-store.mjs';

const base = fileURLToPath(new URL('../', import.meta.url));

export const PLATFORM_ROOT = base;
export const DEFAULT_ARCHIVE_ROOT = process.env.GAME_LIBRARY_SAVEDATA_ROOT || base;
export const DEFAULT_TOOL_PATH = join(DEFAULT_ARCHIVE_ROOT, 'tools', 'savedata-sources.mjs');
export const DEFAULT_STAGING_ROOT = join(base, 'out', 'savedata-staging');
export const SAVE_FOLDER = '全CG存档';

// 候选来源与对应站点；来源 id 与工具输出里的 [site] 一致。
export const SAVEDATA_SOURCES = Object.freeze({
  doujin: 'doujin-savedata（同人）',
  sakuriahe: 'sakuriahe',
  sagaoz: 'Sagaoz',
  seiya: 'Seiya Saiga',
});
// 只允许这些站点的 https 存档/候选链接（与 SAVEDATA_SOURCES 一一对应）。
export const SAVEDATA_HOSTS = Object.freeze(['doujin-savedata.blog.jp', 'sakuriahe.com', 'sagaoz.net', 'seiya-saiga.com']);

const SOURCE_IDS = Object.keys(SAVEDATA_SOURCES);
const HOSTS = new Set(SAVEDATA_HOSTS);
const RJ_PATTERN = /^RJ\d{6,8}$/i;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STAGE_FILE = '.savedata-stage.json';
const MAX_QUERY = 200;
const MAX_URL = 1200;
const MAX_CANDIDATES = 50;
const MAX_SAVES_PER_CANDIDATE = 20;
const MAX_ERRORS = 50;
const CONTROL = /[\u0000-\u001F\u007F]/u;
const CONTROL_ALL = /[\u0000-\u001F\u007F]/gu;
const DEFAULT_LIMITS = Object.freeze({ maxFiles: 200, maxBytes: 200 * 1024 * 1024 });

const fail = (code, status, message) => new ReviewError(message, status, code);

// 单行文本：去控制字符、压缩空白、截断。用于标题/来源/错误等外部文本。
function scrub(value, limit = 300) {
  return String(value ?? '')
    .replace(CONTROL_ALL, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, limit);
}

function tail(value, limit = 200) {
  const text = scrub(value, 2000);
  return text.length > limit ? text.slice(-limit) : text;
}

// 工具失败时优先展示人类可读的错误行，而不是只截 Node 栈尾。
function toolErrorHint(value, limit = 320) {
  const raw = String(value ?? '').slice(0, 4000);
  const lines = raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const marked = lines.filter((line) => /^(?:[A-Za-z]*Error|ERROR):/u.test(line)).at(-1);
  if (marked) return scrub(marked, limit);
  const first = lines.find((line) => !/^(?:at\s|file:\/\/|[A-Za-z]:\\)/u.test(line));
  return tail(first || raw, limit);
}

function optionalId(value, code, label) {
  if (value === undefined || value === null || value === '') return null;
  return positiveId(value, code, label);
}

function positiveId(value, code, label) {
  const id = typeof value === 'number' ? value
    : typeof value === 'string' && /^\d+$/u.test(value.trim()) ? Number(value.trim()) : NaN;
  if (!Number.isSafeInteger(id) || id <= 0) throw fail(code, 400, `${label}无效。`);
  return id;
}

function normalizeQuery(value) {
  if (typeof value !== 'string') throw fail('INVALID_QUERY', 400, '搜索关键词无效。');
  const text = value.trim();
  if (!text) throw fail('INVALID_QUERY', 400, '请输入日文名、中文名或 RJ 号等关键词。');
  if (Array.from(text).length > MAX_QUERY) throw fail('INVALID_QUERY', 400, `搜索关键词最多 ${MAX_QUERY} 个字符。`);
  if (CONTROL.test(text)) throw fail('INVALID_QUERY', 400, '搜索关键词不能包含控制字符。');
  return text;
}

function normalizeRj(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') throw fail('INVALID_RJ', 400, 'RJ 号格式无效（例：RJ01234567）。');
  const text = value.trim();
  if (!RJ_PATTERN.test(text)) throw fail('INVALID_RJ', 400, 'RJ 号格式无效（例：RJ01234567）。');
  return text.toUpperCase();
}

// https + 精确 host 白名单 + 禁止凭据/非默认端口；返回规范化 href。
function allowedSavedataUrl(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text || text.length > MAX_URL || CONTROL.test(text)) return null;
  let url;
  try { url = new URL(text); } catch { return null; }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
  if (!HOSTS.has(url.hostname.toLowerCase())) return null;
  url.hash = '';
  return url.href;
}

function requireSavedataUrl(value, code = 'INVALID_URL') {
  if (typeof value !== 'string' || !value.trim()) throw fail(code, 400, '需要存档站点的 https 链接。');
  const url = allowedSavedataUrl(value);
  if (!url) throw fail(code, 400, '只接受允许站点（doujin-savedata / sakuriahe / Sagaoz / Seiya Saiga）的 https 链接。');
  return url;
}

// ---------- 来源页解析：预览图 + 存档直链 ----------
// 搜索工具只列出“哪些站有候选”；真正可下载的存档链接常在文章页里（例如 doujin 的
// `セーブデータはこちら`）。这里只解析候选页本身，不复制四个站的检索逻辑。
const ENV_HOSTS = (name) => String(process.env[name] ?? '').split(',').map((item) => item.trim().toLowerCase())
  .filter((item) => item && /^[a-z0-9.-]+$/u.test(item));
const DOWNLOAD_HOST_SUFFIXES = ['wpx.jp', ...ENV_HOSTS('BUTTERCODING_SAVEDATA_DOWNLOAD_HOSTS')];
// 网盘页面只作为「在浏览器中打开」的外部链接，绝不由服务端下载。
// 这里限制到常见公开网盘域名，避免把来源页里的任意链接都渲染成下载按钮。
const EXTERNAL_DOWNLOAD_HOST_SUFFIXES = ['mega.nz', 'mega.co.nz', 'drive.google.com', 'docs.google.com',
  'dropbox.com', 'mediafire.com', '1drv.ms', 'onedrive.live.com', 'pixeldrain.com', 'gofile.io',
  'workupload.com', 'catbox.moe', ...ENV_HOSTS('BUTTERCODING_SAVEDATA_EXTERNAL_HOSTS')];
const EXTERNAL_DOWNLOAD_LABELS = new Map([
  ['mega.nz', 'Mega'], ['mega.co.nz', 'Mega'], ['drive.google.com', 'Google Drive'], ['docs.google.com', 'Google Drive'],
  ['dropbox.com', 'Dropbox'], ['mediafire.com', 'MediaFire'], ['1drv.ms', 'OneDrive'], ['onedrive.live.com', 'OneDrive'],
  ['pixeldrain.com', 'Pixeldrain'], ['gofile.io', 'Gofile'], ['workupload.com', 'Workupload'], ['catbox.moe', 'Catbox'],
]);
const PREVIEW_HOST_SUFFIXES = ['blogimg.jp', 'wpx.jp', ...ENV_HOSTS('BUTTERCODING_SAVEDATA_PREVIEW_HOSTS')];
const ARCHIVE_PATH = /\.(?:zip|rar|7z|lzh|lha)$/iu;
const IMAGE_PATH = /\.(?:jpe?g|png|webp|gif)$/iu;
const MAX_PAGE_BYTES = 1_500_000;
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const MAX_PAGE_SAVES = 8;
const MAX_PAGE_DOWNLOADS = 8;
const PAGE_TIMEOUT_MS = 8000;
const ENRICH_LIMIT = 4;

function isPrivateHost(hostname) {
  const host = String(hostname ?? '').toLowerCase().replace(/^\[|\]$/gu, '');
  if (!host || !host.includes('.')) return true;
  if (host === 'localhost' || host.endsWith('.local')) return true;
  if (/^\d+\.\d+\.\d+\.\d+$/u.test(host)) {
    const [a, b] = host.split('.').map(Number);
    if (a === 10 || a === 127 || a === 0 || (a === 192 && b === 168) || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31)) return true;
  }
  if (host === '::1' || host === '0.0.0.0') return true;
  return false;
}

function hostMatches(host, suffixes) {
  const allowed = new Set([...HOSTS, ...suffixes]);
  return [...allowed].some((suffix) => host === suffix || (suffix.includes('.') && host.endsWith(`.${suffix}`)));
}

// Save archives may live on the sites' file hosters (e.g. *.wpx.jp); still https-only,
// no credentials/ports, and only archive paths so we never fetch arbitrary pages.
export function allowedDownloadUrl(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text || text.length > MAX_URL || CONTROL.test(text)) return null;
  let url;
  try { url = new URL(text); } catch { return null; }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
  if (isPrivateHost(url.hostname)) return null;
  if (!ARCHIVE_PATH.test(url.pathname)) return null;
  const host = url.hostname.toLowerCase();
  if (!hostMatches(host, DOWNLOAD_HOST_SUFFIXES)) return null;
  url.hash = '';
  return url.href;
}

function requireDownloadUrl(value) {
  if (typeof value !== 'string' || !value.trim()) throw fail('INVALID_URL', 400, '需要存档下载链接。');
  const url = allowedDownloadUrl(value);
  if (!url) throw fail('INVALID_URL', 400, '只接受存档站点或其文件空间中的 https 存档链接（zip/rar/7z/lzh/lha）。');
  return url;
}

function externalHostMatches(hostname) {
  const host = String(hostname ?? '').toLowerCase();
  return EXTERNAL_DOWNLOAD_HOST_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
}

function externalHostLabel(hostname) {
  const host = String(hostname ?? '').toLowerCase();
  for (const [suffix, label] of EXTERNAL_DOWNLOAD_LABELS) {
    if (host === suffix || host.endsWith(`.${suffix}`)) return label;
  }
  return host;
}

// 网盘页面链接：只返回给前端在新标签打开，服务端不抓取。保留 hash（Mega 的解密 key 在 hash 里）。
export function allowedExternalDownloadUrl(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text || text.length > MAX_URL || CONTROL.test(text)) return null;
  let url;
  try { url = new URL(text); } catch { return null; }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
  if (isPrivateHost(url.hostname) || !externalHostMatches(url.hostname)) return null;
  return url.href;
}

function allowedPreviewUrl(value, pageUrl) {
  if (typeof value !== 'string') return null;
  let url;
  try { url = new URL(value, pageUrl); } catch { return null; }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
  if (isPrivateHost(url.hostname)) return null;
  const host = url.hostname.toLowerCase();
  let pageHost = '';
  try { pageHost = new URL(pageUrl).hostname.toLowerCase(); } catch { /* ignore */ }
  if (host !== pageHost && !hostMatches(host, PREVIEW_HOST_SUFFIXES)) return null;
  if (!IMAGE_PATH.test(url.pathname)) return null;
  url.hash = '';
  return url.href;
}

function decodeHtml(value) {
  return String(value ?? '')
    .replace(/&amp;/gu, '&').replace(/&lt;/gu, '<').replace(/&gt;/gu, '>')
    .replace(/&quot;/gu, '"').replace(/&#39;|&apos;/gu, "'").replace(/&nbsp;/gu, ' ')
    .replace(/&#(\d{1,7});/gu, (_, code) => {
      const point = Number(code);
      return point > 0 && point <= 0x10FFFF ? String.fromCodePoint(point) : ' ';
    });
}

const stripTagsText = (html) => decodeHtml(String(html ?? '').replace(/<[^>]*>/gu, ' ')).replace(/\s+/gu, ' ').trim();

// Only the candidate page itself (four whitelisted hosts), bounded and cookieless.
export function parseSavedataPage(html, pageUrl) {
  const source = String(html ?? '');
  let previewImage = null;
  for (const match of source.matchAll(/<meta\b[^>]*>/giu)) {
    const tag = match[0];
    if (!/(?:property|name)\s*=\s*["'](?:og:image|twitter:image)["']/iu.test(tag)) continue;
    const content = /content\s*=\s*["']([^"']+)["']/iu.exec(tag)?.[1];
    const url = content ? allowedPreviewUrl(decodeHtml(content), pageUrl) : null;
    if (url) { previewImage = url; break; }
  }
  const saves = [];
  const seen = new Set();
  const downloads = [];
  const seenDownloads = new Set();
  for (const match of source.matchAll(/<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/giu)) {
    const rawHref = decodeHtml(match[1]).trim();
    const url = allowedDownloadUrl(rawHref);
    if (url && !seen.has(url)) {
      seen.add(url);
      const label = stripTagsText(match[2]).slice(0, 80) || decodeURIComponent(new URL(url).pathname.split('/').at(-1) ?? '');
      saves.push({ label, url });
      if (saves.length >= MAX_PAGE_SAVES) continue;
      continue;
    }
    const external = allowedExternalDownloadUrl(rawHref);
    if (external && !seenDownloads.has(external)) {
      seenDownloads.add(external);
      const host = new URL(external).hostname.toLowerCase();
      const label = stripTagsText(match[2]).slice(0, 80) || externalHostLabel(host);
      downloads.push({ label, url: external, host, site: externalHostLabel(host) });
      if (downloads.length >= MAX_PAGE_DOWNLOADS) break;
    }
  }
  return { previewImage, saves, downloads };
}

async function readBoundedBody(response, maxBytes, signal) {
  if (!response.body) throw new Error('empty body');
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw new Error('too large');
      chunks.push(Buffer.from(value));
    }
  } finally {
    try { reader.releaseLock(); } catch { /* ignore */ }
  }
  return Buffer.concat(chunks);
}

function createDefaultPageFetch() {
  return async function pageFetch(url) {
    const signal = AbortSignal.timeout(PAGE_TIMEOUT_MS);
    let current = url;
    let response = null;
    for (let hop = 0; hop <= 2; hop += 1) {
      response = await fetch(current, {
        redirect: 'manual', credentials: 'omit', referrerPolicy: 'no-referrer', signal,
        headers: { accept: 'text/html,application/xhtml+xml', 'user-agent': 'ButterCoding/0.1 (local game library)' },
      });
      if (![301, 302, 303, 307, 308].includes(response.status)) break;
      const location = response.headers.get('location');
      const next = location ? allowedSavedataUrl(new URL(location, current).href) : null;
      try { await response.body?.cancel(); } catch { /* ignore */ }
      if (!next || hop === 2) throw new Error('redirect');
      current = next;
    }
    if (!response || response.status !== 200) throw new Error(`HTTP ${response?.status ?? '??'}`);
    const type = String(response.headers.get('content-type') ?? '');
    if (!/text\/html/iu.test(type)) throw new Error('not html');
    return (await readBoundedBody(response, MAX_PAGE_BYTES, signal)).toString('utf8');
  };
}


function killTree(child) {
  if (!child?.pid) return;
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
        .on('error', () => {});
    }
    child.kill();
  } catch { /* 进程可能已退出 */ }
}

function createDefaultRunTool({ toolPath = DEFAULT_TOOL_PATH, toolCwd = DEFAULT_ARCHIVE_ROOT, outputLimit = 1024 * 1024 } = {}) {
  return function runTool({ args, timeoutMs = 90_000 } = {}) {
    return new Promise((done) => {
      if (!existsSync(toolPath)) {
        done({ code: null, stdout: '', stderr: `找不到存档检索工具：${toolPath}`, missingTool: true });
        return;
      }
      let stdout = '';
      let stderr = '';
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let timedOut = false;
      let overflow = false;
      let settled = false;
      let child;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        done(result);
      };
      const timer = setTimeout(() => {
        timedOut = true;
        killTree(child);
      }, timeoutMs);
      try {
        child = spawn(process.execPath, [toolPath, ...args], {
          cwd: toolCwd, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (error) {
        finish({ code: null, stdout: '', stderr: error?.message || '无法启动工具' });
        return;
      }
      const collect = (chunk, which) => {
        const size = chunk.length;
        if (which === 'stdout') {
          stdoutBytes += size;
          if (stdoutBytes <= outputLimit) stdout += chunk.toString('utf8');
          else overflow = true;
        } else {
          stderrBytes += size;
          if (stderrBytes <= outputLimit) stderr += chunk.toString('utf8');
          else overflow = true;
        }
        if (overflow) killTree(child);
      };
      child.stdout?.on('data', (chunk) => collect(chunk, 'stdout'));
      child.stderr?.on('data', (chunk) => collect(chunk, 'stderr'));
      child.on('error', (error) => finish({ code: null, stdout, stderr: `${stderr}${error?.message || ''}`, timedOut, overflow }));
      child.on('close', (code, signal) => finish({ code, signal, stdout, stderr, timedOut, overflow }));
    });
  };
}

// ---------- 工具输出解析 ----------
//
// 输出格式（savedata-sources.mjs）：
//   [site] 标题
//     permalink
//     SAVE label url
//   [site] ERROR message
//   没有候选；...
function normalizeKey(value) {
  return String(value ?? '').replace(/\s+/gu, '').toLowerCase();
}

function matchedBy(title, rj) {
  if (rj && normalizeKey(title).includes(normalizeKey(rj))) return 'rj';
  return 'title';
}

export function parseSavedataOutput(stdout, { rj = null } = {}) {
  const candidates = [];
  const errors = [];
  const erroredSources = new Set();
  const pushError = (source, message) => {
    if (errors.length >= MAX_ERRORS) return;
    errors.push({ source: scrub(source, 32) || 'unknown', message: scrub(message, 300) || '来源返回错误' });
  };
  let current = null;
  for (const rawLine of String(stdout ?? '').split(/\r?\n/u)) {
    if (!rawLine.trim()) continue;
    const indented = /^\s/u.test(rawLine);
    const line = rawLine.trim();
    if (!indented) {
      const header = /^\[([^\]\s]{1,32})\]\s*(.*)$/u.exec(line);
      if (!header) { current = null; continue; }
      const source = header[1].trim();
      const rest = header[2].trim();
      const toolError = /^ERROR\b\s*(.*)$/iu.exec(rest);
      if (toolError) {
        current = null;
        if (SOURCE_IDS.includes(source)) erroredSources.add(source);
        pushError(source, toolError[1] || '来源返回错误');
        continue;
      }
      if (!SOURCE_IDS.includes(source)) {
        current = null;
        pushError(source, '不支持的存档来源，已忽略该行。');
        continue;
      }
      const title = scrub(rest, 300);
      if (!title) {
        current = null;
        pushError(source, '候选缺少标题，已忽略。');
        continue;
      }
      if (candidates.length >= MAX_CANDIDATES) { current = null; continue; }
      current = { source, sourceLabel: SAVEDATA_SOURCES[source], title, permalink: '', saves: [], downloads: [],
        matched: matchedBy(title, rj) };
      candidates.push(current);
      continue;
    }
    if (!current) continue;
    if (/^SAVE\b/iu.test(line)) {
      const rest = line.replace(/^SAVE\b/iu, '').trim();
      const tokens = rest.split(/\s+/u).filter(Boolean);
      const rawUrl = tokens.pop() ?? '';
      const label = scrub(tokens.join(' '), 60);
      const url = allowedSavedataUrl(rawUrl);
      if (!url) {
        pushError(current.source, `丢弃不受支持的存档链接（只接受允许站点的 https 链接）：${scrub(rawUrl, 120)}`);
        continue;
      }
      if (current.saves.some((entry) => entry.url === url)) continue;
      if (current.saves.length >= MAX_SAVES_PER_CANDIDATE) {
        pushError(current.source, '单个候选的存档链接过多，已忽略后面的链接。');
        continue;
      }
      current.saves.push({ label, url });
      continue;
    }
    if (/^https?:\/\//iu.test(line) && !current.permalink) {
      const url = allowedSavedataUrl(line);
      if (!url) pushError(current.source, `丢弃不受支持的候选页面链接：${scrub(line, 120)}`);
      else current.permalink = url;
    }
  }
  // 没有可展示页面地址的候选不能安全地交给前端，丢弃并说明原因；同一页面只保留一条。
  const seen = new Set();
  const valid = candidates.filter((candidate) => {
    if (!candidate.permalink) {
      pushError(candidate.source, '候选缺少受支持的页面链接，已丢弃。');
      return false;
    }
    const key = `${candidate.source}\u0000${candidate.permalink}\u0000${candidate.title}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return { candidates: valid, errors, erroredSources };
}

// ---------- 文件清单 ----------

function collectFiles(dir, { maxFiles = DEFAULT_LIMITS.maxFiles, maxBytes = DEFAULT_LIMITS.maxBytes, tolerateLimit = false, maxDepth = 12 } = {}) {
  const files = [];
  let totalBytes = 0;
  let truncated = false;
  const walk = (current, prefix, depth) => {
    let entries;
    try { entries = readdirSync(current, { withFileTypes: true }); }
    catch (error) { throw fail('SAVEDATA_FILES_UNREADABLE', 422, `无法读取存档目录：${scrub(error?.message, 120)}`); }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = join(current, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) throw fail('PATH_UNSAFE', 422, '存档目录包含快捷方式/符号链接，已停止。');
      if (entry.isDirectory()) {
        if (depth + 1 > maxDepth) throw fail('SAVEDATA_FILES_UNREADABLE', 422, '存档目录层级过深，已停止。');
        if (!walk(full, rel, depth + 1)) return false;
        continue;
      }
      if (!entry.isFile()) continue;
      let stat;
      try { stat = statSync(full); }
      catch (error) { throw fail('SAVEDATA_FILES_UNREADABLE', 422, `无法读取存档文件：${scrub(error?.message, 120)}`); }
      files.push({ name: rel.slice(0, 400), size: stat.size });
      totalBytes += stat.size;
      if (files.length > maxFiles || totalBytes > maxBytes) {
        if (!tolerateLimit) {
          throw fail('SAVEDATA_LIMIT', 413,
            `存档超过限制（最多 ${maxFiles} 个文件、${Math.round(maxBytes / 1024 / 1024)}MB），已停止。`);
        }
        files.length = Math.min(files.length, maxFiles);
        truncated = true;
        return false;
      }
    }
    return true;
  };
  walk(dir, '', 0);
  return { files, totalBytes, truncated };
}

function describeExisting(destination, limits) {
  if (!existsSync(destination)) return { exists: false, isDirectory: false, files: [], totalBytes: 0, truncated: false };
  const stat = lstatSync(destination);
  if (stat.isSymbolicLink()) throw fail('PATH_UNSAFE', 422, '目标「全CG存档」是快捷方式/符号链接，已停止。');
  if (!stat.isDirectory()) return { exists: true, isDirectory: false, files: [{ name: SAVE_FOLDER, size: stat.size }], totalBytes: stat.size, truncated: false };
  const listed = collectFiles(destination, { ...limits, tolerateLimit: true });
  return { exists: true, isDirectory: true, ...listed };
}

function movePath(src, dst) {
  mkdirSync(dirname(dst), { recursive: true });
  if (existsSync(dst)) throw fail('SAVEDATA_INSTALL_FAILED', 500, '备份目标已存在，已停止。');
  try {
    renameSync(src, dst);
  } catch {
    // 跨盘或其它原因 rename 失败：复制后删除源，语义仍是“整体移动”。
    cpSync(src, dst, { recursive: true });
    rmSync(src, { recursive: true, force: true });
  }
}

// ---------- 受控重扫（方案 A） ----------

// 平台现有的“重扫”入口只有整库 scanLibrary / 报告 importScan；两者都不能只刷新一个版本。
// review-store 也没有暴露 release.has_fullsave 的更新函数，而本轮改动范围不允许改 review-store。
// 因此这里做最小受控重扫：
//   1) scan.mjs 的 scanSingleCandidate(gameDir) 只读重读该版本目录（与 direct-import 同一入口）；
//   2) 只把该 release 的 has_fullsave 更新为由“目录实际存在全CG存档或扫描结果”得出的值，
//      UPDATE 带 work_id 条件，只影响这一个版本；不写游戏目录、不写其它表。
function createDefaultRefresh({ db, scan = scanSingleCandidate } = {}) {
  return function refresh({ workId, releaseId, gameDir }) {
    if (!Number.isSafeInteger(releaseId) || releaseId <= 0) return { refreshed: false, reason: 'missing-release' };
    let item;
    try { item = scan(gameDir); }
    catch (error) { return { refreshed: false, reason: 'rescan-failed', message: scrub(error?.message, 200) }; }
    const folder = join(gameDir, SAVE_FOLDER);
    const hasFolder = existsSync(folder) && lstatSync(folder).isDirectory();
    const hasFullSave = hasFolder || Boolean(item?.hasFullSave)
      || Boolean((item?.saveLocations ?? []).some((entry) => /全CG|CG存档/iu.test(String(entry?.path ?? ''))));
    let changes = 0;
    try {
      changes = Number(db.prepare(`UPDATE release SET has_fullsave=?, updated_at=datetime('now','localtime')
        WHERE id=? AND work_id=?`).run(hasFullSave ? 1 : 0, releaseId, workId).changes);
    } catch (error) {
      return { refreshed: false, reason: 'write-failed', message: scrub(error?.message, 200) };
    }
    return { refreshed: changes > 0, hasFullSave, mode: 'single-release-rescan' };
  };
}

// ---------- 工厂 ----------

export function createSavedataSearch({
  db,
  runTool,
  stagingRoot = DEFAULT_STAGING_ROOT,
  resolveGameDir,
  refresh,
  toolPath = DEFAULT_TOOL_PATH,
  toolCwd = DEFAULT_ARCHIVE_ROOT,
  pageFetch,
  imageFetch,
  enrichLimit,
  timeoutMs = 90_000,
  fetchTimeoutMs = 180_000,
  limits = DEFAULT_LIMITS,
  platformRoot = PLATFORM_ROOT,
} = {}) {
  if (!db) throw new Error('createSavedataSearch 需要数据库连接（db）。');
  const stagingRootAbs = resolve(stagingRoot);
  const fileLimits = Object.freeze({
    maxFiles: Number.isSafeInteger(limits?.maxFiles) && limits.maxFiles > 0 ? limits.maxFiles : DEFAULT_LIMITS.maxFiles,
    maxBytes: Number.isSafeInteger(limits?.maxBytes) && limits.maxBytes > 0 ? limits.maxBytes : DEFAULT_LIMITS.maxBytes,
  });
  const executor = typeof runTool === 'function' ? runTool : createDefaultRunTool({ toolPath, toolCwd });
  const scanRefresh = typeof refresh === 'function' ? refresh : createDefaultRefresh({ db });
  const fetchPage = typeof pageFetch === 'function' ? pageFetch : createDefaultPageFetch();
  const fetchImage = typeof imageFetch === 'function' ? imageFetch : fetch;
  const enrichmentLimit = Number.isSafeInteger(enrichLimit) && enrichLimit > 0 ? Math.min(enrichLimit, 10) : ENRICH_LIMIT;

  // Resolve preview image + real save archives from the candidate page; failures stay non-fatal.
  // 只对文章型来源补全页面：sagaoz / seiya 的候选链接本身就是分类索引页，
  // 抓取整页会把别人的存档当作本作候选，因此只用工具给出的行内直链。
  const PAGE_ENRICH_SOURCES = new Set(['doujin', 'sakuriahe']);
  async function enrichCandidates(candidates, errors) {
    const limit = Math.min(candidates.length, enrichmentLimit);
    for (let index = 0; index < limit; index += 1) {
      const candidate = candidates[index];
      if (!candidate?.permalink || !PAGE_ENRICH_SOURCES.has(candidate.source)) continue;
      if (candidate.saves?.length && candidate.previewImage && candidate.downloads?.length) continue;
      const pageUrl = allowedSavedataUrl(candidate.permalink);
      if (!pageUrl) continue;
      try {
        const html = await fetchPage(pageUrl);
        const parsed = parseSavedataPage(html, pageUrl);
        if (parsed.previewImage) candidate.previewImage = parsed.previewImage;
        if (parsed.saves.length) {
          const merged = new Map((candidate.saves ?? []).map((save) => [save.url, save]));
          for (const save of parsed.saves) if (!merged.has(save.url)) merged.set(save.url, save);
          candidate.saves = [...merged.values()].slice(0, MAX_SAVES_PER_CANDIDATE);
          candidate.savesResolved = true;
        }
        if (parsed.downloads.length) {
          const merged = new Map((candidate.downloads ?? []).map((link) => [link.url, link]));
          for (const link of parsed.downloads) if (!merged.has(link.url)) merged.set(link.url, link);
          candidate.downloads = [...merged.values()].slice(0, MAX_PAGE_DOWNLOADS);
          candidate.downloadsResolved = true;
        }
      } catch {
        if (!candidate.saves?.length && !candidate.downloads?.length) {
          errors.push({ source: candidate.source, message: '来源页暂时无法读取，可打开来源页手动查看存档链接。' });
        }
      }
    }
    return candidates;
  }

  const displayPath = (path) => {
    const rel = relative(platformRoot, path);
    return rel && !rel.startsWith('..') && !isAbsolute(rel) ? rel.split(sep).join('/') : path;
  };

  function assertWork(workId) {
    let row;
    try { row = db.prepare('SELECT id FROM work WHERE id=?').get(workId); }
    catch (error) { throw fail('SAVEDATA_FAILED', 500, `读取作品信息失败：${scrub(error?.message, 120)}`); }
    if (!row) throw fail('WORK_NOT_FOUND', 404, '这个作品不存在（可能已被移入回收站或删除）。');
    return workId;
  }

  function assertRelease(workId, releaseId) {
    let row;
    try {
      row = db.prepare(`SELECT r.id FROM release r WHERE r.id=? AND r.work_id=?
        AND NOT EXISTS (SELECT 1 FROM release_trash t WHERE t.release_id=r.id AND t.restored_at IS NULL)`).get(releaseId, workId);
    } catch (error) { throw fail('SAVEDATA_FAILED', 500, `读取版本信息失败：${scrub(error?.message, 120)}`); }
    if (!row) throw fail('RELEASE_NOT_FOUND', 404, '这个作品没有指定的版本（可能已被移入回收站或删除）。');
    return releaseId;
  }

  function defaultResolveGameDir({ workId, releaseId }) {
    assertWork(workId);
    let row;
    try {
      if (releaseId != null) {
        assertRelease(workId, releaseId);
        row = db.prepare(`SELECT r.id AS releaseId,r.work_id AS workId,r.rel_path AS relPath,l.path AS root
          FROM release r JOIN library_root l ON l.id=r.library_root_id WHERE r.id=?`).get(releaseId);
      } else {
        const rows = db.prepare(`SELECT r.id AS releaseId,r.work_id AS workId,r.rel_path AS relPath,l.path AS root
          FROM release r JOIN library_root l ON l.id=r.library_root_id
          WHERE r.work_id=? AND NOT EXISTS (SELECT 1 FROM release_trash t WHERE t.release_id=r.id AND t.restored_at IS NULL)
          ORDER BY r.id`).all(workId);
        if (!rows.length) throw fail('RELEASE_NOT_FOUND', 404, '这个作品还没有已入库版本。');
        if (rows.length > 1) throw fail('RELEASE_REQUIRED', 400, '这个作品有多个版本，请指定要安装存档的版本。');
        row = rows[0];
      }
    } catch (error) {
      if (error instanceof ReviewError) throw error;
      throw fail('SAVEDATA_FAILED', 500, `读取版本目录失败：${scrub(error?.message, 120)}`);
    }
    if (!row) throw fail('RELEASE_NOT_FOUND', 404, '找不到该版本。');
    const relPath = typeof row.relPath === 'string' ? row.relPath : '';
    const parts = relPath.split(/[\\/]+/u);
    if (!relPath || isAbsolute(relPath) || parts.some((part) => !part || part === '.' || part === '..')
      || /^[A-Za-z]:/u.test(relPath)) {
      throw fail('PATH_ESCAPE', 400, '版本目录不是库根内的相对路径，已拒绝。');
    }
    let rootReal;
    let gameDir;
    try {
      rootReal = realpathSync(row.root);
      gameDir = realpathSync(resolve(row.root, relPath));
    } catch (error) {
      throw fail('INVALID_WORK_DIR', 422, `版本目录不存在或不可读：${scrub(error?.message, 120)}`);
    }
    let stat;
    try { stat = statSync(gameDir); } catch (error) { throw fail('INVALID_WORK_DIR', 422, `版本目录不可读：${scrub(error?.message, 120)}`); }
    if (!stat.isDirectory()) throw fail('INVALID_WORK_DIR', 422, '版本目录不是文件夹。');
    const rel = relative(rootReal, gameDir);
    if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      throw fail('PATH_ESCAPE', 400, '版本目录不在库根内，已拒绝。');
    }
    return { workId, releaseId: row.releaseId, gameDir, relPath };
  }

  const resolver = typeof resolveGameDir === 'function' ? resolveGameDir : defaultResolveGameDir;

  function resolveTarget({ workId, releaseId }) {
    assertWork(workId);
    if (releaseId != null) assertRelease(workId, releaseId);
    let target;
    try { target = resolver({ workId, releaseId }); }
    catch (error) {
      if (error instanceof ReviewError) throw error;
      throw fail('SAVEDATA_FAILED', 500, `读取版本目录失败：${scrub(error?.message, 120)}`);
    }
    if (!target || typeof target !== 'object' || typeof target.gameDir !== 'string' || !target.gameDir) {
      throw fail('RELEASE_NOT_FOUND', 404, '找不到该版本的游戏目录。');
    }
    if (target.workId != null && target.workId !== workId) {
      throw fail('PATH_ESCAPE', 400, '版本目录与作品不匹配，已拒绝。');
    }
    let gameDir;
    try { gameDir = realpathSync(resolve(target.gameDir)); }
    catch (error) { throw fail('INVALID_WORK_DIR', 422, `版本目录不存在或不可读：${scrub(error?.message, 120)}`); }
    let stat;
    try { stat = statSync(gameDir); } catch (error) { throw fail('INVALID_WORK_DIR', 422, `版本目录不可读：${scrub(error?.message, 120)}`); }
    if (!stat.isDirectory()) throw fail('INVALID_WORK_DIR', 422, '版本目录不是文件夹。');
    const resolvedReleaseId = target.releaseId ?? releaseId;
    if (resolvedReleaseId != null && (!Number.isSafeInteger(resolvedReleaseId) || resolvedReleaseId <= 0)) {
      throw fail('RELEASE_NOT_FOUND', 404, '找不到该版本。');
    }
    return { workId, releaseId: resolvedReleaseId ?? null, gameDir, relPath: typeof target.relPath === 'string' ? target.relPath : null };
  }

  async function runExecutor(args, timeout) {
    let result;
    try { result = await executor({ args, cwd: toolCwd, timeoutMs: timeout }); }
    catch (error) { throw fail('SAVEDATA_SOURCE_UNAVAILABLE', 502, `无法运行存档检索工具：${scrub(error?.message, 120)}`); }
    if (!result || typeof result !== 'object') throw fail('SAVEDATA_SOURCE_UNAVAILABLE', 502, '存档检索工具没有返回结果。');
    if (result.timedOut) {
      // 工具按来源即时输出；超时被杀时尽量保留已完成来源的部分结果。
      if (String(result.stdout ?? '').trim()) return { ...result, partial: true };
      throw fail('SAVEDATA_TIMEOUT', 504, `存档检索工具超时（${Math.round(timeout / 1000)} 秒），请稍后重试。`);
    }
    if (result.overflow) throw fail('SAVEDATA_SOURCE_UNAVAILABLE', 502, '存档检索工具输出超过 1MB，已停止。');
    return result;
  }

  // ---------- search ----------
  async function search(input = {}) {
    const workId = positiveId(input.workId, 'INVALID_WORK_ID', '作品编号');
    const releaseId = optionalId(input.releaseId, 'INVALID_RELEASE', '版本编号');
    const query = normalizeQuery(input.query);
    const rj = normalizeRj(input.rj);
    assertWork(workId);
    if (releaseId != null) assertRelease(workId, releaseId);
    const args = ['search', query, ...(rj ? ['--rj', rj] : [])];
    const result = await runExecutor(args, timeoutMs);
    if (result.code !== 0) {
      const hint = toolErrorHint(result.stderr || result.stdout);
      throw fail('SAVEDATA_SOURCE_UNAVAILABLE', 502,
        `存档检索工具退出码 ${result.code ?? '未知'}${hint ? `：${hint}` : '，请稍后重试。'}`);
    }
    const parsed = parseSavedataOutput(result.stdout, { rj });
    if (result.partial) {
      parsed.errors.unshift({ source: 'tool', message: '存档检索工具超时，以下为已完成来源的部分结果。' });
    }
    await enrichCandidates(parsed.candidates, parsed.errors);
    const searchedAt = new Date().toISOString();
    if (result.partial && !parsed.candidates.length) {
      throw fail('SAVEDATA_TIMEOUT', 504, `存档检索工具超时（${Math.round(timeoutMs / 1000)} 秒），请稍后重试。`);
    }
    if (!parsed.candidates.length) {
      if (parsed.erroredSources.size && SOURCE_IDS.every((id) => parsed.erroredSources.has(id))) {
        throw fail('SAVEDATA_SOURCE_UNAVAILABLE', 502, '所有存档来源都失败了，请稍后重试。');
      }
      return {
        ok: true, workId, releaseId, query, rj, candidates: [], errors: parsed.errors, searchedAt,
        note: '没有找到存档候选。可以换用日文名主干、去掉版本号，或补 RJ 号后重试。',
      };
    }
    return { ok: true, workId, releaseId, query, rj, candidates: parsed.candidates, errors: parsed.errors, searchedAt };
  }

  // ---------- stage ----------
  async function stage(input = {}) {
    const workId = positiveId(input.workId, 'INVALID_WORK_ID', '作品编号');
    const releaseId = optionalId(input.releaseId, 'INVALID_RELEASE', '版本编号');
    const url = requireDownloadUrl(input.url);
    const target = resolveTarget({ workId, releaseId });
    const destination = join(target.gameDir, SAVE_FOLDER);
    const existing = describeExisting(destination, fileLimits);
    mkdirSync(stagingRootAbs, { recursive: true });
    const stagedId = randomUUID();
    const stagedDir = join(stagingRootAbs, stagedId);
    mkdirSync(stagedDir, { recursive: false });
    const record = {
      schema: 1, stagedId, workId, releaseId: target.releaseId, sourceUrl: url, createdAt: new Date().toISOString(),
    };
    try {
      writeFileSync(join(stagedDir, STAGE_FILE), JSON.stringify(record, null, 2), 'utf8');
      const result = await runExecutor(['fetch', url, '--into', stagedDir], fetchTimeoutMs);
      if (result.partial) throw fail('SAVEDATA_TIMEOUT', 504, '存档下载超时，未完成下载。');
      if (result.code !== 0) {
        const hint = toolErrorHint(result.stderr || result.stdout);
        throw fail('SAVEDATA_FETCH_FAILED', 502,
          `存档下载/解压失败${hint ? `：${hint}` : '，请稍后重试。'}`);
      }
      const source = join(stagedDir, SAVE_FOLDER);
      if (!existsSync(source) || !lstatSync(source).isDirectory()) {
        throw fail('SAVEDATA_FETCH_FAILED', 502, '工具没有生成「全CG存档」目录，已停止。');
      }
      const listed = collectFiles(source, fileLimits);
      if (!listed.files.length) throw fail('SAVEDATA_STAGING_EMPTY', 422, '下载到的「全CG存档」为空，已停止。');
      writeFileSync(join(stagedDir, STAGE_FILE), JSON.stringify({
        ...record, files: listed.files, totalBytes: listed.totalBytes, stagedAt: new Date().toISOString(),
      }, null, 2), 'utf8');
      return {
        ok: true, stagedId, workId, releaseId: target.releaseId, sourceUrl: url,
        files: listed.files, totalBytes: listed.totalBytes, stagedDir: displayPath(stagedDir),
        hasExisting: existing.exists, existingFiles: existing.files,
        ...(existing.truncated && { existingTruncated: true }),
      };
    } catch (error) {
      // staging 只写自己的临时目录；失败时清掉半成品，避免留下可被误装的目录。
      try { rmSync(stagedDir, { recursive: true, force: true }); } catch { /* ignore */ }
      throw error;
    }
  }

  // ---------- 安装 / staging 校验 ----------
  function stagedDirectory(stagedId) {
    if (typeof stagedId !== 'string' || !UUID_PATTERN.test(stagedId)) {
      throw fail('INVALID_STAGED_ID', 400, 'staging 编号无效，请重新查找并下载存档。');
    }
    const root = resolve(stagingRootAbs);
    const dir = resolve(root, stagedId);
    if (dirname(dir).toLowerCase() !== root.toLowerCase()) throw fail('INVALID_STAGED_ID', 400, 'staging 编号越界，已拒绝。');
    return dir;
  }

  function readStageRecord(stagedId) {
    const dir = stagedDirectory(stagedId);
    let text;
    try { text = readFileSync(join(dir, STAGE_FILE), 'utf8'); }
    catch { throw fail('STAGED_NOT_FOUND', 404, 'staging 记录不存在或已过期，请重新查找并下载存档。'); }
    let record;
    try { record = JSON.parse(text); } catch { throw fail('STAGED_NOT_FOUND', 404, 'staging 记录已损坏，请重新下载存档。'); }
    if (!record || record.schema !== 1 || record.stagedId !== stagedId || !Number.isSafeInteger(record.workId)) {
      throw fail('STAGED_NOT_FOUND', 404, 'staging 记录无效，请重新下载存档。');
    }
    const source = join(dir, SAVE_FOLDER);
    if (!existsSync(source) || !lstatSync(source).isDirectory()) {
      throw fail('STAGED_NOT_FOUND', 404, 'staging 目录里没有「全CG存档」，请重新下载存档。');
    }
    return { dir, record, source };
  }

  async function install(input = {}) {
    const workId = positiveId(input.workId, 'INVALID_WORK_ID', '作品编号');
    if (input.confirm !== true) throw fail('CONFIRM_REQUIRED', 409, '把存档安装到游戏目录前需要明确确认。');
    const overwrite = input.overwrite === true;
    const requestedReleaseId = optionalId(input.releaseId, 'INVALID_RELEASE', '版本编号');
    const stagedId = input.stagedId;
    const { dir: stagedDir, record, source } = readStageRecord(stagedId);
    if (record.workId !== workId) {
      throw fail('STAGED_WORK_MISMATCH', 404, '该 staging 存档不属于这个作品。');
    }
    if (record.releaseId != null && requestedReleaseId != null && record.releaseId !== requestedReleaseId) {
      throw fail('STAGED_WORK_MISMATCH', 409, '该 staging 存档是为另一个版本下载的，请重新下载。');
    }
    const releaseId = requestedReleaseId ?? (Number.isSafeInteger(record.releaseId) ? record.releaseId : null);
    const stagedFiles = collectFiles(source, fileLimits);
    if (!stagedFiles.files.length) throw fail('SAVEDATA_STAGING_EMPTY', 422, 'staging 目录里的「全CG存档」为空。');
    const target = resolveTarget({ workId, releaseId });
    const destination = join(target.gameDir, SAVE_FOLDER);
    let backupDir = null;
    const existing = describeExisting(destination, fileLimits);
    if (existing.exists) {
      if (!overwrite) {
        const error = fail('SAVEDATA_EXISTS', 409, '该版本已经存在「全CG存档」。如需替换，请先确认覆盖（旧目录会备份到 staging）。');
        error.existingFiles = existing.files;
        error.totalBytes = existing.totalBytes;
        throw error;
      }
      const stamp = new Date().toISOString().replace(/[:.]/gu, '-');
      backupDir = join(stagedDir, `backup-${SAVE_FOLDER}-${stamp}`);
      movePath(destination, backupDir);
    }
    try {
      cpSync(source, destination, { recursive: true, force: true });
    } catch (error) {
      // 复制失败时不要把半成品留在游戏目录：删掉后把旧目录移回原处。
      try { rmSync(destination, { recursive: true, force: true }); } catch { /* ignore */ }
      if (backupDir) { try { movePath(backupDir, destination); } catch { /* 尽力恢复 */ } }
      throw fail('SAVEDATA_INSTALL_FAILED', 500, `复制存档失败：${scrub(error?.message, 120)}`);
    }
    const installed = collectFiles(destination, fileLimits);
    if (installed.files.length !== stagedFiles.files.length || installed.totalBytes !== stagedFiles.totalBytes) {
      try { rmSync(destination, { recursive: true, force: true }); } catch { /* ignore */ }
      if (backupDir) { try { movePath(backupDir, destination); } catch { /* ignore */ } }
      throw fail('SAVEDATA_INSTALL_FAILED', 500, '复制后的文件数量/大小与 staging 不一致，已回滚。');
    }
    let refreshResult = { refreshed: false };
    try {
      refreshResult = await scanRefresh({
        db, workId, releaseId: target.releaseId, gameDir: target.gameDir, stagedDir, destination,
      }) ?? { refreshed: false };
    } catch (error) {
      refreshResult = { refreshed: false, reason: 'refresh-failed', message: scrub(error?.message, 200) };
    }
    return {
      ok: true, installed: true, destination, files: installed.files, totalBytes: installed.totalBytes,
      ...(backupDir && { backupDir: displayPath(backupDir) }),
      refreshed: refreshResult.refreshed === true,
      ...(refreshResult.hasFullSave !== undefined && { hasFullSave: refreshResult.hasFullSave === true }),
      ...(refreshResult.refreshed !== true && refreshResult.reason && {
        refreshReason: refreshResult.reason,
        ...(refreshResult.message && { refreshMessage: refreshResult.message }),
      }),
    };
  }

  // ---------- status ----------
  async function status(input = {}) {
    const workId = positiveId(input.workId, 'INVALID_WORK_ID', '作品编号');
    const releaseId = optionalId(input.releaseId, 'INVALID_RELEASE', '版本编号');
    const target = resolveTarget({ workId, releaseId });
    const destination = join(target.gameDir, SAVE_FOLDER);
    const existing = describeExisting(destination, fileLimits);
    return {
      ok: true,
      hasExisting: existing.exists,
      existingFiles: existing.files,
      ...(existing.truncated && { existingTruncated: true }),
      // 只给相对库根的版本目录（与 release.rel_path 同值），不把完整盘符路径发给前端。
      ...(target.relPath && { gameDir: target.relPath }),
    };
  }

  const readPreview = (value) => readPreviewImage(value, fetchImage);

  const wrap = (action) => async (input = {}) => {
    try { return await action(input); }
    catch (error) {
      if (error instanceof ReviewError) throw error;
      throw fail('SAVEDATA_FAILED', 500, `存档操作失败：${scrub(error?.message, 120)}`);
    }
  };

  return {
    search: wrap(search),
    stage: wrap(stage),
    install: wrap(install),
    status: wrap(status),
    image: wrap(readPreview),
    // 测试/诊断用：staging 根目录与内部限制。
    stagingRoot: stagingRootAbs,
    limits: fileLimits,
  };
}


// ---------- preview image proxy ----------
export function allowedImageUrl(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text || text.length > MAX_URL || CONTROL.test(text)) return null;
  let url;
  try { url = new URL(text); } catch { return null; }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
  if (isPrivateHost(url.hostname)) return null;
  if (!IMAGE_PATH.test(url.pathname)) return null;
  if (!hostMatches(url.hostname.toLowerCase(), PREVIEW_HOST_SUFFIXES)) return null;
  url.hash = '';
  return url.href;
}

async function readPreviewImage(value, fetchImpl) {
  let url = allowedImageUrl(value);
  if (!url) throw fail('INVALID_IMAGE_URL', 400, '预览图地址不受支持。');
  const signal = AbortSignal.timeout(PAGE_TIMEOUT_MS);
  let response = null;
  for (let hop = 0; hop <= 2; hop += 1) {
    response = await fetchImpl(url, {
      redirect: 'manual', credentials: 'omit', referrerPolicy: 'no-referrer', signal,
      headers: { accept: 'image/*', 'user-agent': 'ButterCoding/0.1 (local game library)' },
    });
    if (![301, 302, 303, 307, 308].includes(response.status)) break;
    const location = response.headers.get('location');
    const next = location ? allowedImageUrl(new URL(location, url).href) : null;
    try { await response.body?.cancel(); } catch { /* ignore */ }
    if (!next || hop === 2) throw fail('SAVEDATA_IMAGE_UNAVAILABLE', 502, '预览图发生了不受支持的重定向。');
    url = next;
  }
  if (!response || response.status !== 200) {
    throw fail('SAVEDATA_IMAGE_UNAVAILABLE', 502, `预览图读取失败（HTTP ${response?.status ?? '??'}）。`);
  }
  const type = String(response.headers.get('content-type') ?? '').toLowerCase();
  if (!/^image\//u.test(type)) throw fail('SAVEDATA_IMAGE_UNAVAILABLE', 415, '预览图返回的不是图片。');
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > MAX_IMAGE_BYTES) {
    throw fail('SAVEDATA_IMAGE_TOO_LARGE', 413, '预览图超过允许的大小。');
  }
  const data = await readBoundedBody(response, MAX_IMAGE_BYTES, signal);
  if (!data.length) throw fail('SAVEDATA_IMAGE_UNAVAILABLE', 422, '预览图为空。');
  return { data, mime: type.split(';')[0] };
}

  const readPreview = (value) => readPreviewImage(value, fetchImage);
