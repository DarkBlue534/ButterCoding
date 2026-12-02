#!/usr/bin/env node
// savedata-sources.mjs — 全CG存档多来源检索（只读搜索；下载由 savedata.mjs 或人工完成）
//
// 用法:
//   node tools/savedata-sources.mjs search <日文名/中文名> [--rj RJxxxxxxxx]
//   node tools/savedata-sources.mjs search <关键词> --source doujin,sakuriahe,sagaoz,seiya
//
// 来源:
//   doujin   https://doujin-savedata.blog.jp
//   sakuriahe https://sakuriahe.com
//   sagaoz   https://sagaoz.net/savedata/  (同人分类索引)
//   seiya    https://seiya-saiga.com/save.html
//
// 说明: 这个工具只负责“哪些站有候选”，不自动写游戏目录；下载/校验仍走 savedata.mjs 或人工确认。
import { navTo, evaluate } from './cdp.mjs';
import { mkdirSync, writeFileSync, rmSync, readdirSync, statSync, existsSync, renameSync, cpSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, extname, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/147 Safari/537.36';
const HERE = dirname(fileURLToPath(import.meta.url));
const SEVEN = [
  join(HERE, '7z', '7z.exe'),
  'C:\\Program Files\\7-Zip\\7z.exe',
  'C:\\Program Files (x86)\\7-Zip\\7z.exe',
  join(HERE, '7z-zstd', '7z.exe'),
].find((p) => existsSync(p)) || '';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const norm = (s) => String(s || '').replace(/\s+/g, '').toLowerCase();
const SEARCH_FETCH_TIMEOUT_MS = 10000;
const DOWNLOAD_TIMEOUT_MS = 120000;
const searchSignal = () => AbortSignal.timeout(SEARCH_FETCH_TIMEOUT_MS);

async function fetchText(url, referer = '', encoding = '') {
  const r = await fetch(url, { headers: { 'user-agent': UA, ...(referer ? { referer } : {}) }, signal: searchSignal() });
  if (!r.ok) throw new Error(`HTTP ${r.status} ${url}`);
  const buf = Buffer.from(await r.arrayBuffer());
  if (encoding) return new TextDecoder(encoding).decode(buf);
  const charset = (r.headers.get('content-type') || '').match(/charset=([^;\s]+)/i)?.[1]?.toLowerCase() || '';
  if (charset && !/utf-?8/.test(charset)) {
    try { return new TextDecoder(charset).decode(buf); } catch { /* fallback */ }
  }
  return buf.toString('utf8');
}

async function fetchTextViaBrowser(url) {
  const navigate = (async () => {
    const cdp = await navTo(url);
    try {
      await sleep(500);
      return await evaluate(cdp, `document.documentElement.outerHTML`);
    } finally { try { cdp.close(); } catch {} }
  })();
  return await Promise.race([
    navigate,
    new Promise((_, reject) => setTimeout(() => reject(new Error('浏览器加载超时')), 10000)),
  ]);
}

function decodeHtml(value) {
  return String(value || '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ');
}

function titleMatch(title, keyword, rj) {
  const t = norm(title);
  const k = norm(keyword);
  if (!k) return false;
  if (rj && t.includes(norm(rj))) return true;
  if (t.includes(k)) return true;
  const parts = String(keyword).split(/\s+/).filter(Boolean);
  return parts.length > 1 && parts.every((p) => t.includes(norm(p)));
}

// ---------- doujin-savedata ----------
async function searchDoujin(keyword) {
  const site = 'https://doujin-savedata.blog.jp';
  const html = await fetchText(`${site}/search?q=${encodeURIComponent(keyword)}`, site);
  const out = [];
  for (const m of html.matchAll(/ld_blog_vars\.articles\.push\(\{([\s\S]*?)\}\);/g)) {
    const body = m[1];
    const permalink = (body.match(/permalink\s*:\s*'([^']+)'/) || [])[1];
    const title = (body.match(/title\s*:\s*'([^']*)'/) || [])[1];
    if (permalink && title) out.push({ site: 'doujin', title: decodeHtml(title), permalink, date: (body.match(/date\s*:\s*'([^']*)'/) || [])[1] || '' });
  }
  return out;
}

// ---------- sakuriahe ----------
async function searchSakuriahe(keyword) {
  const site = 'https://sakuriahe.com';
  const html = await fetchText(`${site}/?s=${encodeURIComponent(keyword)}`, site);
  const out = [];
  const seen = new Set();
  // 只取搜索结果卡片的 h2.post-title，不要抓侧栏“攻略記事”链接。
  for (const m of html.matchAll(/<h2[^>]*class="[^"]*post-title[^"]*"[^>]*>[\s\S]{0,200}?<a[^>]+href="(https:\/\/sakuriahe\.com\/archives\/\d+)"[^>]*>([\s\S]*?)<\/a>/g)) {
    const permalink = m[1];
    const title = decodeHtml(m[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
    if (!title || seen.has(permalink) || !titleMatch(title, keyword, '')) continue;
    seen.add(permalink);
    out.push({ site: 'sakuriahe', title, permalink, date: '', saves: [] });
  }
  return out;
}

// ---------- sagaoz ----------
// 同人分类索引；每页是 Shift_JIS 静态表。只查同人分类，避免抓完整商业游戏库。
const SAGAOZ_PAGES = [
  'dojin/d1a.htm', 'dojin/d1ueo.htm', 'dojin/d2ka.htm', 'dojin/d3sa.htm',
  'dojin/d4ta.htm', 'dojin/d5na.htm', 'dojin/d6ha.htm', 'dojin/d7ma.htm',
  'dojin/d8ya.htm', 'dojin/d9ra.htm', 'dojin/d9wa.htm',
];

async function searchSagaoz(keyword) {
  const site = 'https://sagaoz.net/savedata';
  const out = [];
  // 11 个分页并行抓取；单页 10s 超时，避免一个慢页拖死整个搜索。
  const pages = await Promise.allSettled(SAGAOZ_PAGES.map(async (page) => {
    const r = await fetch(`${site}/${page}`, { headers: { 'user-agent': UA }, signal: searchSignal() });
    if (!r.ok) return null;
    return { page, html: new TextDecoder('shift_jis').decode(Buffer.from(await r.arrayBuffer())) };
  }));
  let readablePages = 0;
  for (const result of pages) {
    if (result.status !== 'fulfilled' || !result.value) continue;
    readablePages += 1;
    const { page, html } = result.value;
    for (const m of html.matchAll(/<TR>([\s\S]*?)<\/TR>/gi)) {
      const row = m[1];
      const hrefs = [...row.matchAll(/href="([^"]+\.(?:zip|rar|7z|lzh))"/gi)].map((x) => x[1]);
      if (!hrefs.length) continue;
      const title = decodeHtml(row.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
      if (!titleMatch(title, keyword, '')) continue;
      out.push({
        site: 'sagaoz', title, permalink: `${site}/${page}`, date: '',
        saves: hrefs.map((h) => ({ url: new URL(h, `${site}/${page}`).href, label: 'sagaoz' })),
      });
    }
  }
  if (!readablePages) throw new Error('Sagaoz 分页全部抓取失败');
  return out;
}

// ---------- seiya-saiga ----------
async function searchSeiya(keyword) {
  const page = 'https://seiya-saiga.com/save.html';
  let html;
  try {
    html = await fetchText(page, '', 'shift_jis');
  } catch {
    html = await fetchTextViaBrowser(page);
  }
  const out = [];
  for (const m of html.matchAll(/<TR[^>]*>([\s\S]*?)<\/TR>/gi)) {
    const row = m[1];
    const hrefs = [...row.matchAll(/href="([^"]+\.(?:zip|rar|7z|lzh))"/gi)].map((x) => x[1]);
    if (!hrefs.length) continue;
    const title = decodeHtml(row.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
    if (!titleMatch(title, keyword, '')) continue;
    out.push({
      site: 'seiya', title, permalink: page, date: '',
      saves: hrefs.map((h) => ({ url: new URL(h, page).href, label: 'seiya' })),
    });
  }
  return out;
}

const SOURCES = { doujin: searchDoujin, sakuriahe: searchSakuriahe, sagaoz: searchSagaoz, seiya: searchSeiya };

async function searchAll(keyword, { source = '', rj = '', emit = null } = {}) {
  const ids = source ? source.split(',').map((s) => s.trim()).filter(Boolean) : Object.keys(SOURCES);
  const results = [];
  await Promise.allSettled(ids.map(async (id) => {
    const fn = SOURCES[id];
    if (!fn) { const row = { site: id, error: '未知来源' }; results.push(row); emit?.(row); return; }
    try {
      const rows = await fn(keyword, rj);
      for (const row of rows) { results.push(row); emit?.(row); }
    } catch (error) {
      const row = { site: id, error: error.message };
      results.push(row);
      emit?.(row);
    }
  }));
  return results;
}

async function cmdFetch(url, { into, cn = '' } = {}) {
  if (!/^https?:\/\//.test(url || '')) throw new Error('fetch 需要直接存档 URL（从 search 的 SAVE 行复制）');
  if (!into) throw new Error('必须给 --into "<游戏目录>"');
  if (!SEVEN) throw new Error('缺少 7-Zip 解压组件：请重新解压完整安装包（tools/7z），或安装 7-Zip。');
  const r = await fetch(url, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  if (!r.ok) throw new Error(`HTTP ${r.status} ${url}`);
  const contentType = r.headers.get('content-type') || '';
  const buf = Buffer.from(await r.arrayBuffer());
  let ext = extname(new URL(url).pathname).toLowerCase();
  if (!['.zip', '.rar', '.7z', '.lzh', '.lha'].includes(ext)) {
    ext = /zip/i.test(contentType) ? '.zip' : /rar/i.test(contentType) ? '.rar' : '.zip';
  }
  mkdirSync(into, { recursive: true });
  const archive = join(into, `.savedata_${Date.now()}${ext}`);
  const tmp = join(into, '.savedata_tmp');
  const dest = join(into, '全CG存档');
  writeFileSync(archive, buf);
  rmSync(tmp, { recursive: true, force: true });
  rmSync(dest, { recursive: true, force: true });
  const x = spawnSync(SEVEN, ['x', archive, `-o${tmp}`, '-y'], { encoding: 'utf8', windowsHide: true });
  if (x.status !== 0) {
    rmSync(archive, { force: true });
    throw new Error(`解压失败: ${String(x.stdout || x.stderr || '').slice(-300)}`);
  }
  let src = tmp;
  const top = readdirSync(tmp);
  if (top.length === 1 && statSync(join(tmp, top[0])).isDirectory()) src = join(tmp, top[0]);
  // 只保留存档文件；说明文件/截图/快捷方式不要混进去。
  const SAVE_EXT = /\.(rmmzsave|rpgsave|rxdata|rvdata2?|sav|save|dat|json|ini|cfg|sp|asd)$/i;
  for (const name of readdirSync(src)) {
    const p = join(src, name);
    if (statSync(p).isDirectory()) continue;
    if (!SAVE_EXT.test(name)) rmSync(p, { force: true });
  }
  rmSync(dest, { recursive: true, force: true });
  // rename 跨目录失败时回退到复制；这里只用 rename。
  try { renameSync(src, dest); } catch { cpSync(src, dest, { recursive: true }); }
  rmSync(tmp, { recursive: true, force: true });
  rmSync(archive, { force: true });
  console.log(`存档已安装: ${dest}`);
  console.log(`来源: ${url}`);
  return { ok: true, dest, url };
}

async function main() {
  const [cmd, keyword, ...rest] = process.argv.slice(2);
  const opt = (name) => { const i = rest.indexOf(`--${name}`); return i >= 0 ? rest[i + 1] : ''; };
  if (cmd === 'fetch') {
    return cmdFetch(keyword, { into: opt('into'), cn: opt('cn') });
  }
  if (cmd !== 'search' || !keyword) {
    console.log('用法:');
    console.log('  node tools/savedata-sources.mjs search <关键词> [--rj RJxxxxxxxx] [--source doujin,sakuriahe,sagaoz,seiya]');
    console.log('  node tools/savedata-sources.mjs fetch <存档URL> --into "<游戏目录>"');
    process.exit(2);
  }
  let n = 0;
  const emit = (row) => {
    if (row.error) { console.log(`[${row.site}] ERROR ${row.error}`); return; }
    n += 1;
    console.log(`[${row.site}] ${row.title}`);
    console.log(`  ${row.permalink}`);
    for (const s of row.saves || []) console.log(`  SAVE ${s.label || ''} ${s.url}`);
  };
  // 每个来源完成就立即输出，父进程超时杀工具时仍能拿到已完成的候选。
  await searchAll(keyword, { source: opt('source'), rj: opt('rj'), emit });
  if (!n) console.log('没有候选；请改用日文名主干、去版本号的标题，或补 --rj。');
}

main().then(() => process.exit(0)).catch((e) => {
  // Keep the final line human-readable: the server truncates long stderr from the tail.
  console.error(e.stack || e);
  console.error(`ERROR: ${e?.message || e}`);
  process.exit(1);
});
