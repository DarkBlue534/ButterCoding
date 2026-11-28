// admit-review.mjs —— 按用户回执的 reviewId 入库（默认 dry-run；执行前备份）
// 用法: node src/admit-review.mjs --db out/review-panel.db --review out/admission-review.json \
//         --scan out/scan-report-v3.json --ids 1,8,13 --backup-dir out/backups [--execute]
//
// 只处理用户明确给出的编号；默认 dry-run 只读，--execute 才写数据库（不移动游戏文件）。
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { backupLibrary } from './backup.mjs';
import { decideCandidate, importScan, openLibrary } from './review-store.mjs';

class AdmitError extends Error {
  constructor(message, code = 'ADMIT_FAILED') { super(message); this.name = 'AdmitError'; this.code = code; }
}
const canon = (value) => String(value || '').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
const relFromRoot = (root, path) => {
  const win = String(root).replace(/\//g, '\\').replace(/\\+$/, '');
  const full = String(path).replace(/\//g, '\\');
  if (!canon(full).startsWith(canon(win) + '\\')) return null;
  return full.slice(win.length + 1);
};
const idsFrom = (raw) => String(raw || '').split(/[\s,，]+/).filter(Boolean).map(Number)
  .filter((value) => Number.isSafeInteger(value) && value > 0);

export function readAdmissionInputs({ reviewPath, scanPath }) {
  const review = JSON.parse(readFileSync(resolve(reviewPath), 'utf8'));
  if (!Array.isArray(review.entries) || !review.source?.root) throw new AdmitError('预审清单缺少 entries/source.root', 'ADMIT_REVIEW_INVALID');
  const scan = scanPath ? JSON.parse(readFileSync(resolve(scanPath), 'utf8')) : null;
  if (scan && scan.complete !== true) throw new AdmitError('扫描报告不完整（complete !== true）', 'ADMIT_SCAN_INCOMPLETE');
  return { review, scan };
}

function candidateRows(db, root) {
  let table = true;
  try { db.prepare('SELECT 1 FROM candidate_launch LIMIT 1').get(); } catch { table = false; }
  const rows = db.prepare(`SELECT s.id AS candidateId,s.rel_path AS relPath,s.state,s.rj_code AS rj,
      d.name,d.structure,d.exe_rel AS exeRel,d.category
    FROM scan_candidate s JOIN library_root lr ON lr.id=s.library_root_id
    LEFT JOIN candidate_detail d ON d.candidate_id=s.id
    WHERE lr.path=? ORDER BY s.id`).all(root);
  const launches = table ? db.prepare('SELECT candidate_id AS candidateId,rel_path AS relPath,kind,sort FROM candidate_launch').all() : [];
  const byCandidate = new Map();
  for (const launch of launches) {
    if (!byCandidate.has(launch.candidateId)) byCandidate.set(launch.candidateId, []);
    byCandidate.get(launch.candidateId).push(launch);
  }
  return rows.map((row) => ({ ...row, launches: byCandidate.get(row.candidateId) ?? [] }));
}

// Read-only plan. When `assumeRefreshed` is true, missing scan child tables are treated as fillable.
export function planAdmission({ dbPath, reviewPath, ids, assumeRefreshed = true }) {
  if (!dbPath || !existsSync(resolve(dbPath))) throw new AdmitError('数据库不存在', 'ADMIT_DB_MISSING');
  const { review } = readAdmissionInputs({ reviewPath });
  const wanted = idsFrom(Array.isArray(ids) ? ids.join(',') : ids);
  if (!wanted.length) throw new AdmitError('需要至少一个 reviewId', 'ADMIT_IDS_EMPTY');
  const byId = new Map(review.entries.map((entry) => [entry.reviewId, entry]));
  const missing = wanted.filter((id) => !byId.has(id));
  if (missing.length) throw new AdmitError(`预审清单里没有这些编号：${missing.join(', ')}`, 'ADMIT_UNKNOWN_ID');
  const db = new DatabaseSync(resolve(dbPath), { readOnly: true });
  let rows = [];
  try { rows = candidateRows(db, review.source.root); } catch (error) {
    if (/no such table/i.test(String(error?.message))) rows = [];
    else throw error;
  } finally { db.close(); }
  const byPath = new Map(rows.map((row) => [canon(row.relPath), row]));
  const entries = wanted.map((reviewId) => {
    const entry = byId.get(reviewId);
    const relPath = relFromRoot(review.source.root, entry.path);
    const candidate = relPath ? byPath.get(canon(relPath)) : null;
    const failures = [];
    if (!relPath) failures.push('路径不在预审根目录内');
    if (!candidate) failures.push('数据库还没有该候选（需要先刷新扫描候选）');
    const suggested = entry.suggestedLaunch;
    if (!suggested) failures.push('预审清单没有建议启动文件');
    let launchRel = null;
    if (candidate && suggested) {
      const hit = candidate.launches.find((launch) => canon(launch.relPath) === canon(suggested.rel));
      if (!hit && assumeRefreshed) {
        // Child tables may be stale before refresh; retain suggestion but mark refresh needed.
        failures.push('数据库缺少启动文件子表（需要刷新扫描候选）');
      } else if (!hit) failures.push('建议启动文件不在识别列表里');
      else launchRel = hit.relPath;
    }
    return {
      reviewId, relPath, candidateId: candidate?.candidateId ?? null,
      name: entry.name, guessName: entry.guessName, category: entry.category, engine: entry.engine,
      structure: entry.structure, rj: entry.rj, ts: entry.ts,
      suggestedLaunch: suggested ? `${suggested.kind}:${suggested.rel}` : null,
      launchRel, flags: entry.flags ?? [],
      status: failures.length ? 'blocked' : 'ready', failures,
    };
  });
  return {
    root: review.source.root,
    entries,
    counts: {
      requested: entries.length,
      ready: entries.filter((entry) => entry.status === 'ready').length,
      blocked: entries.filter((entry) => entry.status === 'blocked').length,
    },
  };
}

export function executeAdmission({ dbPath, reviewPath, scanPath, ids, backupDir, now = new Date() }) {
  if (!backupDir) throw new AdmitError('执行入库前必须用 --backup-dir 指定数据库备份目录', 'ADMIT_BACKUP_REQUIRED');
  const wanted = idsFrom(Array.isArray(ids) ? ids.join(',') : ids);
  if (!wanted.length) throw new AdmitError('需要至少一个 reviewId', 'ADMIT_IDS_EMPTY');
  const { scan } = readAdmissionInputs({ reviewPath, scanPath });
  if (!scan) throw new AdmitError('执行入库需要 --scan 完整扫描报告来刷新候选', 'ADMIT_SCAN_REQUIRED');
  const backup = backupLibrary(resolve(dbPath), { outDir: resolve(backupDir), now });
  const db = openLibrary(resolve(dbPath));
  try {
    importScan(db, scan);
    const refreshed = planAdmissionFromDb(db, { reviewPath, ids: wanted });
    const blocked = refreshed.entries.filter((entry) => entry.status !== 'ready');
    if (blocked.length) {
      throw new AdmitError(`刷新候选后仍有 ${blocked.length} 个编号不可入库：${blocked.map((entry) => `${entry.reviewId}(${entry.failures.join('；')})`).join('、')}`, 'ADMIT_PLAN_BLOCKED');
    }
    const results = [];
    for (const entry of refreshed.entries) {
      const ts = entry.ts ? db.prepare('SELECT id FROM ts_option WHERE label=?').get(entry.ts) : null;
      try {
        decideCandidate(db, {
          id: entry.candidateId,
          action: 'accept',
          launchRel: entry.launchRel,
          tsId: ts?.id ?? null,
        });
        results.push({ reviewId: entry.reviewId, relPath: entry.relPath, candidateId: entry.candidateId, ok: true });
      } catch (error) {
        results.push({ reviewId: entry.reviewId, relPath: entry.relPath, candidateId: entry.candidateId, ok: false, error: error?.message || String(error) });
      }
    }
    return { backup, refreshed, results, admitted: results.filter((item) => item.ok).length, failed: results.filter((item) => !item.ok).length };
  } finally { db.close(); }
}

// Same as planAdmission but against an already-open writable db (after importScan refresh).
export function planAdmissionFromDb(db, { reviewPath, ids }) {
  const { review } = readAdmissionInputs({ reviewPath });
  const wanted = idsFrom(Array.isArray(ids) ? ids.join(',') : ids);
  const byId = new Map(review.entries.map((entry) => [entry.reviewId, entry]));
  const missing = wanted.filter((id) => !byId.has(id));
  if (missing.length) throw new AdmitError(`预审清单里没有这些编号：${missing.join(', ')}`, 'ADMIT_UNKNOWN_ID');
  const rows = candidateRows(db, review.source.root);
  const byPath = new Map(rows.map((row) => [canon(row.relPath), row]));
  const entries = wanted.map((reviewId) => {
    const entry = byId.get(reviewId);
    const relPath = relFromRoot(review.source.root, entry.path);
    const candidate = relPath ? byPath.get(canon(relPath)) : null;
    const failures = [];
    if (!relPath) failures.push('路径不在预审根目录内');
    if (!candidate) failures.push('数据库还没有该候选');
    const suggested = entry.suggestedLaunch;
    if (!suggested) failures.push('预审清单没有建议启动文件');
    let launchRel = null;
    if (candidate && suggested) {
      const hit = candidate.launches.find((launch) => canon(launch.relPath) === canon(suggested.rel));
      if (!hit) failures.push('建议启动文件不在识别列表里');
      else launchRel = hit.relPath;
    }
    return {
      reviewId, relPath, candidateId: candidate?.candidateId ?? null, name: entry.name,
      category: entry.category, engine: entry.engine, structure: entry.structure, rj: entry.rj,
      ts: entry.ts, launchRel, suggestedLaunch: suggested ? `${suggested.kind}:${suggested.rel}` : null,
      flags: entry.flags ?? [], status: failures.length ? 'blocked' : 'ready', failures,
    };
  });
  return { root: review.source.root, entries, counts: {
    requested: entries.length,
    ready: entries.filter((entry) => entry.status === 'ready').length,
    blocked: entries.filter((entry) => entry.status === 'blocked').length,
  } };
}

function main() {
  const { values } = parseArgs({ options: {
    db: { type: 'string' }, review: { type: 'string' }, scan: { type: 'string' }, ids: { type: 'string' },
    'backup-dir': { type: 'string' }, execute: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  }, strict: true });
  if (values.help) {
    console.log('用法：node src/admit-review.mjs --db <db> --review <admission-review.json> --ids 1,2 [--scan <scan.json> --backup-dir <dir> --execute]');
    return 0;
  }
  if (!values.db || !values.review || !values.ids) throw new AdmitError('需要 --db/--review/--ids');
  if (!values.execute) {
    const plan = planAdmission({ dbPath: values.db, reviewPath: values.review, ids: values.ids });
    console.log(`入库预演：${plan.counts.ready}/${plan.counts.requested} 可入库，${plan.counts.blocked} 个阻塞`);
    for (const entry of plan.entries) {
      console.log(`  #${entry.reviewId} ${entry.status} ${entry.relPath ?? ''} 启动=${entry.launchRel ?? '-'}${entry.failures.length ? ` 原因=${entry.failures.join('；')}` : ''}`);
    }
    console.log('dry-run：未写入数据库。确认后加 --scan/--backup-dir/--execute。');
    return 0;
  }
  const result = executeAdmission({ dbPath: values.db, reviewPath: values.review, scanPath: values.scan, ids: values.ids, backupDir: values['backup-dir'] });
  console.log(`备份：${result.backup.snapshotPath}`);
  for (const item of result.results) console.log(`  #${item.reviewId} ${item.ok ? '入库成功' : `失败：${item.error}`} ${item.relPath}`);
  console.log(`完成：成功 ${result.admitted} / 失败 ${result.failed}`);
  return result.failed ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { process.exitCode = main(); }
  catch (error) { console.error(`按编号入库失败：${error?.message || error}`); process.exitCode = 1; }
}
