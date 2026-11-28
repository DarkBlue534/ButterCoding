// scan-all.mjs —— 按数据库里的启用库根逐个只读扫描（增量缓存），不写数据库
// 用法: node src/scan-all.mjs --db <独立.db> [--out <输出目录>] [--size] [--only <库根ID>]
//
// 每个库根输出独立报告/缓存：scan-<rootId>.json / scan-cache-<rootId>.json。
// 退出码：0=全部完整 2=有逐候选读取错误 1=致命（数据库/输出/无启用库根）。
import { lstatSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { scanLibrary } from './scan.mjs';
import { assertSafeOutput } from './scan-cache.mjs';

const USAGE = '用法：node src/scan-all.mjs --db <独立.db> [--out <输出目录>] [--size] [--only <库根ID>]';

function fail(message) {
  const error = new Error(message);
  error.code = 'SCAN_ALL_FATAL';
  throw error;
}

function readRoots(dbPath) {
  if (typeof dbPath !== 'string' || !dbPath.trim()) fail('需要 --db 指定数据库文件');
  const resolved = resolve(dbPath);
  if (!/\.db$/i.test(resolved)) fail(`数据库需要独立的 .db 文件：${resolved}`);
  let stat;
  try { stat = lstatSync(resolved); } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes(error?.code)) fail(`数据库不存在：${resolved}`);
    fail(`无法读取数据库 ${resolved}（${error?.code || '读取失败'}）`);
  }
  if (stat.isSymbolicLink() || !stat.isFile()) fail(`数据库必须是普通文件：${resolved}`);
  let db;
  try { db = new DatabaseSync(resolved, { readOnly: true }); }
  catch (error) { fail(`无法以只读方式打开数据库 ${resolved}（${error?.message || '失败'}）`); }
  try {
    const rows = db.prepare('SELECT id,label,path,scan_enabled AS scanEnabled FROM library_root ORDER BY is_default DESC,id').all();
    return { dbPath: resolved, rows };
  } finally { db.close(); }
}

export async function scanAllRoots({ dbPath, outDir, size = false, only = null } = {}) {
  const { dbPath: database, rows } = readRoots(dbPath);
  const roots = rows.filter((row) => Number(row.scanEnabled) === 1 && (only == null || Number(row.id) === Number(only)));
  if (!roots.length) fail(only == null ? '数据库中没有启用的库根（library_root.scan_enabled=1）' : `找不到启用且编号为 ${only} 的库根`);
  const output = resolve(outDir ?? join(database, '..', 'scan-reports'));
  try { mkdirSync(output, { recursive: true }); }
  catch (error) { fail(`无法创建输出目录 ${output}（${error?.code || '写入失败'}）`); }
  const results = [];
  for (const root of roots) {
    const jsonPath = join(output, `scan-${root.id}.json`);
    const cachePath = join(output, `scan-cache-${root.id}.json`);
    // Every output must stay outside every library root (not just its own).
    for (const other of rows) {
      assertSafeOutput(jsonPath, { root: other.path, aliases: [cachePath], });
      assertSafeOutput(cachePath, { root: other.path, aliases: [jsonPath] });
    }
    try {
      const report = scanLibrary(root.path, { size, jsonPath, cachePath });
      results.push({ rootId: root.id, label: root.label, root: root.path, ok: report.complete,
        total: report.total, errors: report.errors.length, suspectedArchive: report.stats.suspectedArchive,
        durationMs: report.stats.durationMs, maxRssMb: report.stats.maxRssMb, jsonPath, cachePath });
    } catch (error) {
      if (error?.code === 'SCAN_ROOT_MISSING' || error?.code === 'SCAN_ROOT_UNREADABLE') {
        results.push({ rootId: root.id, label: root.label, root: root.path, ok: false, fatal: true, error: error.message });
        continue;
      }
      throw error;
    }
  }
  const failed = results.filter((result) => !result.ok);
  const totals = results.reduce((sum, result) => ({
    candidates: sum.candidates + (result.total ?? 0),
    errors: sum.errors + (result.errors ?? 0),
    durationMs: sum.durationMs + (result.durationMs ?? 0),
  }), { candidates: 0, errors: 0, durationMs: 0, roots: results.length });
  totals.roots = results.length;
  return { output, results, totals, complete: failed.length === 0 };
}

async function main() {
  const { values } = parseArgs({ options: {
    db: { type: 'string' }, out: { type: 'string' }, size: { type: 'boolean' },
    only: { type: 'string' }, help: { type: 'boolean', short: 'h' },
  }, strict: true });
  if (values.help) { console.log(USAGE); return 0; }
  const summary = await scanAllRoots({ dbPath: values.db, outDir: values.out, size: values.size === true, only: values.only });
  for (const result of summary.results) {
    console.log(`${result.ok ? '完成' : '未完成'}  #${result.rootId} ${result.root} → ${result.total ?? '—'} 候选`
      + `${result.fatal ? `（${result.error}）` : `，错误 ${result.errors}，耗时 ${result.durationMs}ms`}`);
  }
  console.log(`\n共 ${summary.totals.roots} 个库根，候选合计 ${summary.totals.candidates}，读取错误 ${summary.totals.errors}，耗时 ${summary.totals.durationMs}ms`);
  console.log(`输出目录：${summary.output}`);
  if (!summary.complete) return 2;
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().then((code) => { process.exitCode = code; }).catch((error) => {
    console.error(`扫描失败：${error?.message || error}`);
    process.exitCode = 1;
  });
}
