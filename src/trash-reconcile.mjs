// trash-reconcile.mjs —— 垃圾桶对账（只读）：桶内目录 vs release_trash 未还原记录
// 用法: node src/trash-reconcile.mjs --db <独立.db> [--csv <文件>] [--md <文件>]
//
// 目的：发现 D-4 遗留的两类问题，不删除/不移动任何文件：
// - orphan：_垃圾桶 里存在、但没有任何未还原记录指向的目录（例如移入后写库前进程被杀）
// - missing：记录还在、但桶内目录已被手工删掉/移动
import { existsSync, lstatSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { DatabaseSync } from 'node:sqlite';

export const TRASH_DIR = '_垃圾桶';
const canon = (value) => String(value || '').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
const fail = (message, code = 'TRASH_RECONCILE_FAILED') => { throw new Error(`${code}: ${message}`); };
const defaultFileSystem = {
  lstat: (path) => lstatSync(path, { throwIfNoEntry: false }),
  readdir: (path) => readdirSync(path, { withFileTypes: true }),
};
const csvCell = (value) => {
  const text = value === null || value === undefined ? '' : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
};

function walkLeafDirs(rootAbs, fileSystem, limit = 5000) {
  const leaves = [];
  let visited = 0;
  const stack = [{ abs: rootAbs, rel: '' }];
  while (stack.length && visited < limit) {
    const current = stack.pop();
    let entries;
    try { entries = fileSystem.readdir(current.abs); } catch { continue; }
    visited += 1;
    let childCount = 0;
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const abs = join(current.abs, entry.name);
      const stat = fileSystem.lstat(abs);
      if (!stat || stat.isSymbolicLink()) continue;
      childCount += 1;
      stack.push({ abs, rel: current.rel ? `${current.rel}\\${entry.name}` : entry.name });
    }
    if (childCount === 0 && current.rel) leaves.push({ abs: current.abs, rel: current.rel });
  }
  return { leaves, truncated: visited >= limit };
}

export function reconcileTrash(db, { fileSystem = defaultFileSystem } = {}) {
  const roots = db.prepare('SELECT id,label,path FROM library_root ORDER BY id').all();
  let records;
  try {
    records = db.prepare(`SELECT t.id AS trashId,t.release_id AS releaseId,t.work_id AS workId,
        t.library_root_id AS rootId,t.trashed_rel_path AS trashedRelPath,t.size_bytes AS sizeBytes,
        t.files_count AS filesCount,t.reason,t.trashed_at AS trashedAt,w.display_name AS workName,lr.path AS root
      FROM release_trash t LEFT JOIN work w ON w.id=t.work_id LEFT JOIN library_root lr ON lr.id=t.library_root_id
      WHERE t.restored_at IS NULL AND t.trashed_rel_path<>'' ORDER BY t.id`).all(); // Only physical trash has a disk target.
  } catch (error) {
    if (/no such table/i.test(String(error?.message))) fail('数据库缺少 release_trash 表；请先用新版 review-server 打开一次升级 schema', 'TRASH_RECONCILE_SCHEMA');
    fail(`读取垃圾桶记录失败：${error?.message || error}`, 'TRASH_RECONCILE_FAILED');
  }
  const recordsByRoot = new Map();
  for (const record of records) {
    if (!recordsByRoot.has(record.rootId)) recordsByRoot.set(record.rootId, []);
    recordsByRoot.get(record.rootId).push(record);
  }
  const rootReports = [];
  const enriched = [];
  const allOrphans = [];
  let orphanCount = 0;
  let missingCount = 0;
  for (const root of roots) {
    const rootRecords = recordsByRoot.get(root.id) ?? [];
    const trashAbs = join(root.path, TRASH_DIR);
    const stat = fileSystem.lstat(trashAbs);
    const online = Boolean(stat && stat.isDirectory() && !stat.isSymbolicLink());
    const recordPathSet = new Set(rootRecords.map((record) => canon(record.trashedRelPath)));
    const diskLeaves = online ? walkLeafDirs(trashAbs, fileSystem).leaves : [];
    const orphans = diskLeaves.filter((leaf) => !recordPathSet.has(canon(`${TRASH_DIR}\\${leaf.rel}`)))
      .map((leaf) => ({ rootId: root.id, rootLabel: root.label, relPath: `${TRASH_DIR}\\${leaf.rel}`, absPath: leaf.abs }));
    allOrphans.push(...orphans);
    const rootMissing = [];
    for (const record of rootRecords) {
      const abs = join(root.path, record.trashedRelPath);
      const recordStat = fileSystem.lstat(abs);
      const present = Boolean(recordStat && recordStat.isDirectory() && !recordStat.isSymbolicLink());
      if (!present) { missingCount += 1; rootMissing.push(record.trashId); }
      enriched.push({ ...record, root, present, status: present ? 'present' : 'missing',
        absPath: abs, note: present ? '' : online ? '记录还在，但桶内目录已不存在' : '库根离线，无法确认桶内目录' });
    }
    orphanCount += orphans.length;
    rootReports.push({ rootId: root.id, label: root.label, path: root.path, online,
      records: rootRecords.length, present: rootRecords.length - rootMissing.length,
      missing: rootMissing.length, orphans: orphans.length });
  }
  return {
    generatedAt: new Date().toISOString(),
    roots: rootReports,
    records: enriched,
    orphans: allOrphans,
    counts: { roots: roots.length, rootsOffline: rootReports.filter((root) => !root.online).length,
      records: enriched.length, present: enriched.filter((record) => record.present).length,
      missing: missingCount, orphans: orphanCount },
  };
}

export function trashReconcileCsv(report) {
  const lines = ['kind,rootId,rootLabel,relPath,status,detail'];
  for (const record of report.records) {
    lines.push([ 'record', record.rootId, record.root.label, record.trashedRelPath, record.status, record.note ].map(csvCell).join(','));
  }
  for (const orphan of report.orphans) {
    lines.push(['orphan', orphan.rootId, orphan.rootLabel, orphan.relPath, 'orphan', '桶内有目录但没有未还原记录'].map(csvCell).join(','));
  }
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

export function trashReconcileMarkdown(report) {
  const c = report.counts;
  return [
    '# 垃圾桶对账（只读）', '',
    `- 生成时间：${report.generatedAt}`,
    `- 库根 ${c.roots}（离线 ${c.rootsOffline}）｜未还原记录 ${c.records}（就位 ${c.present} / 缺失 ${c.missing}）｜孤儿目录 ${c.orphans}`,
    '', '| 库根 | 路径 | 在线 | 记录 | 就位 | 缺失 | 孤儿 |', '| --- | --- | --- | --- | --- | --- | --- |',
    ...report.roots.map((root) => `| ${root.label} | ${root.path} | ${root.online ? '是' : '否'} | ${root.records} | ${root.present} | ${root.missing} | ${root.orphans} |`),
    '',
    ...(report.orphans.length ? ['## 孤儿目录', '', ...report.orphans.map((orphan) => `- ${orphan.relPath}`), ''] : []),
    '',
  ].join('\n');
}

function main() {
  const { values } = parseArgs({ options: {
    db: { type: 'string' }, csv: { type: 'string' }, md: { type: 'string' }, help: { type: 'boolean', short: 'h' },
  }, strict: true });
  if (values.help) { console.log('用法：node src/trash-reconcile.mjs --db <独立.db> [--csv <文件>] [--md <文件>]'); return 0; }
  const resolved = resolve(values.db ?? '');
  if (!values.db || !existsSync(resolved)) fail(`数据库不存在：${values.db ?? ''}`, 'TRASH_RECONCILE_DB_MISSING');
  const db = new DatabaseSync(resolved, { readOnly: true });
  try {
    const report = reconcileTrash(db);
    console.log(`垃圾桶对账：记录 ${report.counts.records}（缺失 ${report.counts.missing}），孤儿目录 ${report.counts.orphans}`);
    if (values.csv) { writeFileSync(resolve(values.csv), trashReconcileCsv(report), 'utf8'); console.log(`CSV：${resolve(values.csv)}`); }
    if (values.md) { writeFileSync(resolve(values.md), trashReconcileMarkdown(report), 'utf8'); console.log(`Markdown：${resolve(values.md)}`); }
    return 0;
  } finally { db.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { process.exitCode = main(); }
  catch (error) { console.error(`垃圾桶对账失败：${error?.message || error}`); process.exitCode = 1; }
}
