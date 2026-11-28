// DLsite 中文区回捞：只生成复核报告和本地网络缓存，不写正式库或游戏目录。
import { lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { createDlsiteSource } from './dlsite-source.mjs';
import { resolveItem, titleQuery } from './dlsite-match.mjs';

const BASE = fileURLToPath(new URL('../', import.meta.url));
const outDir = join(BASE, 'out');
const day = 24 * 60 * 60 * 1000;

function cacheSource(client, cachePath, gapMs) {
  const db = new DatabaseSync(cachePath);
  db.exec(`PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS dlsite_http_cache(
      key TEXT PRIMARY KEY, payload TEXT NOT NULL, fetched_at INTEGER NOT NULL
    )`);
  const get = db.prepare('SELECT payload, fetched_at FROM dlsite_http_cache WHERE key = ?');
  const put = db.prepare('INSERT OR REPLACE INTO dlsite_http_cache VALUES (?, ?, ?)');
  const counters = { live: 0, cached: 0, retries: 0 };
  let nextRequest = 0;
  async function fetchCached(kind, value) {
    // Cache keys do not include any local paths or the cleartext search query.
    const key = `zh-CN:v1:${kind}:` + createHash('sha256').update(value).digest('hex');
    const row = get.get(key);
    if (row) {
      const result = JSON.parse(row.payload);
      const ttl = kind === 'detail' ? 30 * day : (result.length ? 7 : 1) * day;
      if (Date.now() - row.fetched_at < ttl) { counters.cached++; return result; }
    }
    for (let attempt = 0; ; attempt++) {
      await delay(Math.max(0, nextRequest - Date.now()));
      nextRequest = Date.now() + gapMs;
      counters.live++;
      let result;
      try { result = await client[kind](value); }
      catch (error) {
        const transient = ['DLSITE_NETWORK', 'DLSITE_TIMEOUT'].includes(error.code) || (error.code === 'DLSITE_HTTP' && [500, 502, 503, 504].includes(error.status) && !error.retryAfter);
        if (!transient || attempt > 0) throw error;
        nextRequest = Math.max(nextRequest, Date.now() + 3000);
        counters.retries++;
        continue;
      }
      put.run(key, JSON.stringify(result), Date.now());
      return result;
    }
  }
  return { search: (q) => fetchCached('search', q), detail: (rj) => fetchCached('detail', rj), counters, close: () => db.close() };
}

function titleHints(root, item) {
  const dir = resolve(item.realPath || item.path);
  const rel = relative(resolve(root), dir);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return [];
  try {
    let prefix = resolve(root);
    for (const segment of rel.split(sep)) {
      prefix = join(prefix, segment);
      const stat = lstatSync(prefix);
      if (!stat.isDirectory() || stat.isSymbolicLink()) return [];
    }
  } catch { return []; }
  const smallRead = (file) => {
    const stat = lstatSync(file);
    return stat.isFile() && stat.size <= 128 * 1024 ? readFileSync(file, 'utf8').replace(/^\uFEFF/, '') : '';
  };
  const hints = [];
  for (const part of ['', 'www']) {
    try {
      if (part && !lstatSync(join(dir, part)).isDirectory()) continue;
      const title = JSON.parse(smallRead(join(dir, part, 'package.json'))).window?.title;
      if (typeof title === 'string' && titleQuery(title)) hints.push(title);
    } catch { /* Missing or malformed metadata is optional. */ }
  }
  try {
    const n = readdirSync(dir, { withFileTypes: true }).find((entry) => entry.isDirectory() && /_Data$/i.test(entry.name))?.name;
    if (n) {
      const title = smallRead(join(dir, n, 'app.info')).split(/\r?\n/)[1]?.trim();
      if (title && titleQuery(title)) hints.push(title);
    }
  } catch { /* Optional Unity metadata. */ }
  return hints;
}

function writeReport(path, report) {
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(report, null, 2) + '\n', 'utf8');
  renameSync(temporary, path);
}

async function main() {
  const { values: args } = parseArgs({ options: {
    scan: { type: 'string' }, out: { type: 'string' }, category: { type: 'string' }, only: { type: 'string' },
    limit: { type: 'string' }, offset: { type: 'string' }, all: { type: 'boolean' }, spread: { type: 'boolean' },
    'no-local-hints': { type: 'boolean' }, 'gap-ms': { type: 'string' }, help: { type: 'boolean', short: 'h' },
  } });
  if (args.help) {
    console.log('用法：node backfill.mjs [--scan <扫描JSON>] [--out <复核JSON>] [--category <分类>] [--only <关键词>] [--offset N] [--limit N|--all] [--spread] [--no-local-hints] [--gap-ms N]');
    return;
  }
  const int = (name, fallback, min) => {
    const raw = args[name];
    if (raw === undefined) return fallback;
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) < min) throw new Error(`--${name} 须为不小于 ${min} 的整数`);
    return Number(raw);
  };
  if (args.all && args.limit) throw new Error('--all 与 --limit 不可同时使用');
  const gap = int('gap-ms', 1500, 1000);
  const scanPath = resolve(args.scan ?? join(outDir, 'scan-report.json'));
  const output = resolve(args.out ?? join(outDir, 'backfill-review.json'));
  const cachePath = join(outDir, 'dlsite-metadata-cache.db');
  const key = (path) => process.platform === 'win32' ? path.toLowerCase() : path;
  const outputRel = relative(outDir, output);
  if (!/\.json$/i.test(output) || key(dirname(output)) !== key(outDir) || key(output) === key(scanPath) || /^(?:scan-|dlsite-cache)/i.test(outputRel)) throw new Error('复核报告必须是 platform/out 下独立的 JSON 文件，不能覆盖扫描报告或缓存');
  const input = JSON.parse(readFileSync(scanPath, 'utf8'));
  if (typeof input.root !== 'string' || !Array.isArray(input.items) || input.items.some((x) => !x || typeof x.name !== 'string' || typeof x.path !== 'string')) throw new Error('扫描报告格式不正确');
  const offset = int('offset', 0, 0);
  const eligible = input.items.filter((item) => (!args.category || item.category === args.category) && (!args.only || item.name.toLowerCase().includes(args.only.toLowerCase()))).slice(offset);
  const limit = args.all ? eligible.length : int('limit', 20, 1);
  const targets = args.spread && eligible.length > limit && limit > 0
    ? Array.from({ length: limit }, (_, i) => eligible[Math.floor(i * eligible.length / limit)]) : eligible.slice(0, limit);
  mkdirSync(dirname(output), { recursive: true });
  mkdirSync(outDir, { recursive: true });
  const source = cacheSource(createDlsiteSource(), cachePath, gap);
  const report = { schemaVersion: 1, generatedAt: new Date().toISOString(), scan: scanPath, root: input.root, eligible: eligible.length, selected: targets.length, offset, complete: false, results: [], counts: {}, requests: source.counters };
  const started = Date.now();
  let failures = 0;
  let interrupted = false;
  const stop = () => { interrupted = true; };
  process.once('SIGINT', stop);
  try {
    for (const [index, item] of targets.entries()) {
      if (interrupted) { report.stopReason = '操作已中断'; break; }
      let result;
      try {
        const hints = args['no-local-hints'] ? [] : titleHints(input.root, item);
        result = await resolveItem(item, source, hints);
        failures = 0;
      } catch (error) {
        failures++;
        result = { name: item.name, path: item.path, category: item.category, status: 'error', error: error.code || 'UNKNOWN', reason: error.message,
          ...(error.status ? { httpStatus: error.status } : {}), ...(error.retryAfter ? { retryAfter: error.retryAfter } : {}) };
        if (['DLSITE_BLOCKED', 'DLSITE_PARSE'].includes(error.code) || error.retryAfter || failures >= 3) report.stopReason = `已停止后续请求：${error.message}`;
      }
      report.results.push(result);
      report.counts[result.status] = (report.counts[result.status] ?? 0) + 1;
      console.log(`[${index + 1}/${targets.length}] ${item.name} → ${result.status}${result.proposedRj ? ` ${result.proposedRj}` : ''}${result.status === 'error' ? `（${result.reason}）` : ''}`);
      writeReport(output, report);
      if (report.stopReason) break;
    }
    report.complete = !report.stopReason;
    report.elapsedSeconds = Number(((Date.now() - started) / 1000).toFixed(1));
    writeReport(output, report);
    console.log(`完成 ${report.results.length}/${targets.length}；联网 ${source.counters.live} 次，缓存 ${source.counters.cached} 次；${report.elapsedSeconds} 秒`);
    console.log(`复核报告：${output}`);
    if (report.stopReason) console.error(report.stopReason);
    if (report.counts.error || report.stopReason) process.exitCode = 1;
  } finally {
    process.removeListener('SIGINT', stop);
    source.close();
  }
}

main().catch((error) => { console.error(error.message); process.exitCode = 1; });