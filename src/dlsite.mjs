// DLsite 站内检索和作品元数据。缓存只保存通过页面校验的结果。
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
const HERE = fileURLToPath(new URL('.', import.meta.url));
const CACHE_PATH = join(HERE, '..', 'out', 'dlsite-cache-v2.json');
const SITE = 'https://www.dlsite.com';
const RJ = /^RJ\d{6,8}$/;
const gap = Math.max(1000, Number(process.env.DLSITE_GAP_MS) || 1800);
const proxy = process.env.DLSITE_PROXY ?? 'http://127.0.0.1:7890';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let cache = { search: {}, work: {} };
let lastRequest = 0;
let requests = 0;

export function loadCache() {
  try { cache = JSON.parse(readFileSync(CACHE_PATH, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

export function saveCache() {
  mkdirSync(dirname(CACHE_PATH), { recursive: true });
  const temporary = `${CACHE_PATH}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(cache, null, 2), 'utf8');
  renameSync(temporary, CACHE_PATH);
}

export const stats = () => ({ requests });
export const workUrl = (id, locale = 'zh_CN') => `${SITE}/maniax/work/=/product_id/${id}.html?locale=${locale}`;

async function fetchHtml(url) {
  for (let attempt = 0; attempt < 2; attempt++) {
    await sleep(Math.max(0, lastRequest + gap - Date.now()));
    lastRequest = Date.now();
    requests++;
    const args = ['--fail', '--silent', '--show-error', '--location', '--max-time', '15', '--user-agent', 'Mozilla/5.0', url];
    if (proxy) args.unshift('--proxy', proxy);
    try {
      const { stdout } = await run('curl.exe', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, windowsHide: true });
      return stdout;
    } catch (error) {
      const status = /returned error: (\d{3})/.exec(error.stderr || '')?.[1];
      if (status === '404' || status === '410') return null;
      if (attempt || status === '403' || status === '429' || error.code === 'ENOENT') {
        throw new Error(`DLsite 请求失败（${status || error.code || '连接异常'}）`);
      }
      await sleep(2000);
    }
  }
}

function entities(value) {
  return String(value ?? '').replace(/&(#(?:x[0-9a-f]+|\d+)|amp|lt|gt|quot|apos|nbsp);/gi, (match, key) => {
    const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
    if (!key.startsWith('#')) return named[key.toLowerCase()] ?? match;
    const number = /^#x/i.test(key) ? parseInt(key.slice(2), 16) : Number(key.slice(1));
    return number <= 0x10FFFF ? String.fromCodePoint(number) : match;
  });
}

const text = (html) => entities(String(html ?? '').replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim();
const langOf = (html) => /<html\b[^>]*\blang=["']([^"']+)/i.exec(html)?.[1] || '';

export function parseSearch(html) {
  const found = new Map();
  const blocks = html.split(/\bdata-list_item_product_id="/i).slice(1);
  for (const block of blocks) {
    const id = /^(RJ\d{6,8})"/i.exec(block)?.[1]?.toUpperCase();
    if (!id || found.has(id)) continue;
    // The result thumbnail advertises the same RJ in its product link.
    const card = block.slice(0, 4500);
    const alt = /<thumb-with-ng-filter-block\b[^>]*\balt="([^"]+)"/i.exec(card)?.[1];
    if (!alt || !card.includes(`/product_id/${id}.html`)) continue;
    const label = entities(alt).trim();
    const parts = /^(.*?)\s*\[([^\]]+)\]\s*$/.exec(label);
    found.set(id, { rj: id, title: parts?.[1] || label, circle: parts?.[2] || '' });
  }
  if (found.size) return [...found.values()];
  if (/class="work_not_found(?:\s|")/.test(html)) return [];
  throw new Error('DLsite 搜索页结构未识别');
}

export async function search(keyword, locale = 'ja_JP') {
  const key = `${locale}:${keyword}`;
  if (Object.hasOwn(cache.search, key)) return cache.search[key];
  const url = `${SITE}/maniax/fsr/=/keyword/${encodeURIComponent(keyword)}/?locale=${locale}`;
  const html = await fetchHtml(url);
  if (!html) throw new Error('DLsite 搜索页不可用');
  const list = parseSearch(html);
  cache.search[key] = list;
  saveCache();
  return list;
}

export function parseWork(html, id) {
  const canonical = /<link\b[^>]*\brel="canonical"[^>]*\bhref="([^"]+)"/i.exec(html)?.[1];
  const canonicalId = /\/product_id\/(RJ\d{6,8})\.html/i.exec(canonical || '')?.[1]?.toUpperCase();
  let product;
  for (const [, raw] of html.matchAll(/<script\b[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const data = JSON.parse(raw);
      if (data?.['@type'] === 'Product') { product = data; break; }
    } catch { /* Other metadata scripts are optional. */ }
  }
  if (canonicalId !== id || String(product?.sku || '').toUpperCase() !== id || !product.name) {
    throw new Error(`DLsite 作品页身份校验失败（请求 ${id}，页面 ${canonicalId || '未知'}，SKU ${product?.sku || '未知'}）`);
  }
  const fields = new Map([...html.matchAll(/<dt\b[^>]*>([\s\S]*?)<\/dt>\s*<dd\b[^>]*>([\s\S]*?)<\/dd>/gi)]
    .map(([, label, value]) => [text(label), value]));
  const genreHtml = fields.get('分类') || fields.get('分類') || fields.get('ジャンル') || '';
  const genres = [...new Map([...genreHtml.matchAll(/<a\b[^>]*\bhref="[^"]*\/genre\/(\d+)[^"]*"[^>]*>([\s\S]*?)<\/a>/gi)]
    .map(([, code, label]) => [code, { code, label: text(label) }])).values()].filter(({ label }) => label);
  const images = [product.image].flat().filter((image) => typeof image === 'string');
  const date = text(fields.get('发售日') || fields.get('發售日') || fields.get('販売日'));
  const cover = images.find((image) => /_img_main\./i.test(image)) || images[0] || '';
  return {
    rj: id, lang: langOf(html), title: entities(product.name).trim(),
    circle: entities(product.brand?.name).trim(), date,
    price: product.offers?.price ?? null, currency: product.offers?.priceCurrency || '',
    genres, description: entities(product.description).trim(), cover: cover.replace(/^\/\//, 'https:'),
  };
}

export async function work(rj, locale = 'zh_CN') {
  const id = String(rj).toUpperCase();
  if (!RJ.test(id)) throw new Error(`无效 RJ 编号 ${id}`);
  const key = `${locale}:${id}`;
  if (Object.hasOwn(cache.work, key)) return cache.work[key];
  const url = workUrl(id, locale);
  const html = await fetchHtml(url);
  if (!html) return null;
  const info = parseWork(html, id);
  const expected = locale === 'ja_JP' ? /^ja(?:[-_]|$)/i : /^zh[-_](CN|TW|Hans|Hant)$/i;
  if (!expected.test(info.lang)) throw new Error(`DLsite 作品页语言异常（${id} ${info.lang || '未知'}）`);
  cache.work[key] = { ...info, url };
  saveCache();
  return cache.work[key];
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  loadCache();
  const [command, value] = process.argv.slice(2);
  if (command === 'search') console.log(await search(value));
  else if (command === 'work') console.log(await work(value));
  else throw new Error('用法：node dlsite.mjs search <关键词> 或 work <RJ编号>');
}
