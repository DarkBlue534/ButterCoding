// root-repair.mjs —— 库根换盘/移动后的只读计划与 DB-only 修复（R-6）
// 用法: node src/root-repair.mjs --db <独立.db> --root <库根ID> --new-path <新路径> [--execute]
//
// 特点：
// - 默认 dry-run：只读打开数据库，检查新路径下每个 release 是否就位；
// - --execute 只更新 library_root.path（以及迁移日志），**不移动任何文件**；
//   文件必须由用户先在新路径下放好，plan 全部 ok 才允许执行。
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { transaction } from './review-store.mjs';

export class RootRepairError extends Error {
  constructor(message, code = 'ROOT_REPAIR_FATAL') {
    super(message);
    this.name = 'RootRepairError';
    this.code = code;
  }
}
const fail = (message, code) => { throw new RootRepairError(message, code); };
const drivePath = (value) => typeof value === 'string' && /^[a-z]:[\\/]/i.test(value);
const canon = (value) => String(value || '').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();

function openReadOnly(dbPath) {
  if (typeof dbPath !== 'string' || !/\.db$/i.test(dbPath)) fail('--db 需要独立的 .db 文件', 'ROOT_REPAIR_DB_INVALID');
  const resolved = resolve(dbPath);
  if (!existsSync(resolved)) fail(`数据库不存在：${resolved}`, 'ROOT_REPAIR_DB_MISSING');
  try { return new DatabaseSync(resolved, { readOnly: true }); }
  catch (error) { fail(`无法只读打开数据库（${error?.message || error}）`, 'ROOT_REPAIR_DB_UNREADABLE'); }
}

// Plan against an already-open db object (read-only or writable).
export function planRootRepairFromDb(db, { rootId, newPath } = {}) {
  if (!Number.isSafeInteger(rootId) || rootId <= 0) fail('库根编号无效', 'ROOT_REPAIR_INVALID');
  if (!drivePath(newPath)) fail('新库根必须是盘符绝对路径', 'ROOT_REPAIR_INVALID');
  const root = db.prepare('SELECT id,label,path FROM library_root WHERE id=?').get(rootId);
  if (!root) fail('库根不存在或已变动', 'ROOT_REPAIR_NOT_FOUND');
  const newRoot = resolve(newPath);
  if (!existsSync(newRoot)) fail(`新库根目录不存在：${newRoot}`, 'ROOT_REPAIR_NEW_MISSING');
  const releases = db.prepare(`SELECT r.id AS releaseId,w.display_name AS workName,r.rel_path AS relPath
    FROM release r JOIN work w ON w.id=r.work_id WHERE r.library_root_id=?
    AND NOT EXISTS (SELECT 1 FROM release_trash t WHERE t.release_id=r.id AND t.restored_at IS NULL) ORDER BY r.id`).all(rootId);
  const seen = new Map();
  const entries = releases.map((release) => {
    const target = join(newRoot, release.relPath);
    const duplicate = seen.has(canon(target));
    seen.set(canon(target), release.releaseId);
    const status = duplicate ? 'duplicate' : existsSync(target) ? 'ok' : 'missing';
    return {
      ...release, targetPath: target, status,
      note: duplicate ? '新路径下两个版本指向同一目录' : status === 'ok' ? '' : '新路径下找不到该版本目录，请先移动好文件',
    };
  });
  const summary = {
    releases: entries.length,
    ok: entries.filter((entry) => entry.status === 'ok').length,
    missing: entries.filter((entry) => entry.status === 'missing').length,
    duplicate: entries.filter((entry) => entry.status === 'duplicate').length,
  };
  return { rootId, label: root.label, oldPath: root.path, newPath: newRoot, entries, summary,
    canApply: summary.missing === 0 && summary.duplicate === 0 };
}

export function planRootRepair(dbPath, { rootId, newPath } = {}) {
  const db = openReadOnly(dbPath);
  try { return planRootRepairFromDb(db, { rootId, newPath }); }
  catch (error) {
    if (error instanceof RootRepairError) throw error;
    if (/no such table/i.test(String(error?.message))) fail('数据库缺少 release 表，无法制定换盘计划', 'ROOT_REPAIR_SCHEMA');
    fail(`制定换盘计划失败：${error?.message || error}`, 'ROOT_REPAIR_FAILED');
  } finally { db.close(); }
}

// DB-only: update the root path and record the change; never moves files.
export function executeRootRepair(db, { rootId, newPath }) {
  const plan = planRootRepairFromDb(db, { rootId, newPath });
  if (!plan.canApply) fail('新路径下并非所有版本都已就位，拒绝修改库根', 'ROOT_REPAIR_INCOMPLETE');
  return transaction(db, () => {
    db.prepare('UPDATE library_root SET path=? WHERE id=?').run(plan.newPath, rootId);
    const logId = Number(db.prepare(`INSERT INTO migration_log(op,target,from_path,to_path,ok,detail)
      VALUES ('rename',?,?,?,1,?)`).run(
      `library_root:${rootId}`, plan.oldPath, plan.newPath,
      JSON.stringify({ kind: 'root_repair', rootId, summary: plan.summary })).lastInsertRowid);
    return { changed: 1, logId, ...plan };
  });
}

function main() {
  const { values } = parseArgs({ options: {
    db: { type: 'string' }, root: { type: 'string' }, 'new-path': { type: 'string' },
    execute: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  }, strict: true });
  if (values.help) { console.log('用法：node src/root-repair.mjs --db <独立.db> --root <ID> --new-path <新路径> [--execute]'); return 0; }
  const rootId = Number(values.root);
  const newPath = values['new-path'];
  if (!values.execute) {
    const plan = planRootRepair(values.db, { rootId, newPath });
    console.log(`换盘计划：${plan.summary.ok}/${plan.summary.releases} 版本已就位，缺失 ${plan.summary.missing}，重复 ${plan.summary.duplicate}`);
    for (const entry of plan.entries.filter((entry) => entry.status !== 'ok').slice(0, 20)) console.log(`  ${entry.status}  ${entry.relPath}`);
    console.log(plan.canApply ? 'dry-run：可以执行（文件需已放到新路径）。' : 'dry-run：还有缺失/重复，不能执行。');
    return 0;
  }
  const db = new DatabaseSync(resolve(values.db));
  try {
    const result = executeRootRepair(db, { rootId, newPath });
    console.log(`库根已更新：#${rootId} ${result.oldPath} → ${result.newPath}（迁移日志 #${result.logId}）`);
    return 0;
  } finally { db.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { process.exitCode = main(); }
  catch (error) { console.error(`换盘修复失败：${error?.message || error}`); process.exitCode = 1; }
}
