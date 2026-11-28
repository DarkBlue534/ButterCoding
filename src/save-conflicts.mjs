// save-conflicts.mjs —— 存档仓库冲突/可还原预览（P-7，只读）
// 用法: node src/save-conflicts.mjs --db <独立.db> [--json <文件>] [--csv <文件>] [--md <文件>]
//
// 对每个有存档快照的版本，用最新快照跑 planRestore，汇总：
// - conflict：本地文件与仓库内容不同（还原会覆盖，必须由用户选择）
// - local-missing：本地文件已不存在（可从仓库还原）
// - vault-incomplete：仓库缺 manifest 文件/大小不符
// - ok：两边一致
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { planRestore } from './save-warehouse.mjs';

const csvCell = (value) => {
  const text = value === null || value === undefined ? '' : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
};

export function listSaveConflicts(db, { env = process.env } = {}) {
  const rows = db.prepare(`SELECT r.id AS releaseId,w.display_name AS workName,MAX(s.id) AS snapshotId
    FROM save_snapshot s JOIN release r ON r.id=s.release_id JOIN work w ON w.id=r.work_id
    GROUP BY r.id ORDER BY r.id`).all();
  const items = [];
  for (const row of rows) {
    try {
      const plan = planRestore(db, { snapshotId: row.snapshotId, env });
      const status = plan.vaultMissing.length ? 'vault-incomplete'
        : plan.totals.conflicts ? 'conflict'
          : plan.totals.missing ? 'local-missing' : 'ok';
      items.push({
        releaseId: row.releaseId, workName: row.workName, snapshotId: row.snapshotId, status,
        files: plan.totals.files, conflicts: plan.totals.conflicts, same: plan.totals.same,
        missing: plan.totals.missing, vaultMissing: plan.vaultMissing.length,
        vaultPath: plan.vaultPath,
        conflictFiles: plan.conflicts.slice(0, 20).map((file) => ({ rel: file.rel, reason: file.reason })),
      });
    } catch (error) {
      items.push({
        releaseId: row.releaseId, workName: row.workName, snapshotId: row.snapshotId, status: 'error',
        error: error?.message || String(error), code: error?.code || null,
      });
    }
  }
  const counts = { releases: items.length, ok: 0, conflict: 0, 'local-missing': 0, 'vault-incomplete': 0, error: 0 };
  for (const item of items) counts[item.status] += 1;
  return { generatedAt: new Date().toISOString(), counts, items };
}

export function saveConflictsCsv(report) {
  const lines = ['releaseId,workName,snapshotId,status,files,conflicts,same,missing,vaultMissing,error'];
  for (const item of report.items) {
    lines.push([item.releaseId, item.workName, item.snapshotId, item.status, item.files ?? '', item.conflicts ?? '',
      item.same ?? '', item.missing ?? '', item.vaultMissing ?? '', item.error ?? ''].map(csvCell).join(','));
  }
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

export function saveConflictsMarkdown(report) {
  const c = report.counts;
  return [
    '# 存档仓库冲突预览（只读）', '',
    `- 生成时间：${report.generatedAt}`,
    `- 有快照的版本 ${c.releases}：一致 ${c.ok}、冲突 ${c.conflict}、本地缺失 ${c['local-missing']}、仓库不完整 ${c['vault-incomplete']}、读取失败 ${c.error}`,
    '', '| 版本 | 作品 | 状态 | 文件 | 冲突 | 本地缺失 | 仓库缺失 |', '| --- | --- | --- | --- | --- | --- | --- |',
    ...report.items.map((item) => `| ${item.releaseId} | ${String(item.workName ?? '').replaceAll('|', '/')} | ${item.status} | ${item.files ?? ''} | ${item.conflicts ?? ''} | ${item.missing ?? ''} | ${item.vaultMissing ?? ''} |`),
    '',
  ].join('\n');
}

function main() {
  const { values } = parseArgs({ options: {
    db: { type: 'string' }, json: { type: 'string' }, csv: { type: 'string' }, md: { type: 'string' },
    help: { type: 'boolean', short: 'h' },
  }, strict: true });
  if (values.help) { console.log('用法：node src/save-conflicts.mjs --db <独立.db> [--json/--csv/--md <文件>]'); return 0; }
  if (!values.db) throw new Error('需要 --db 指定数据库');
  const db = new DatabaseSync(resolve(values.db), { readOnly: true });
  try {
    const report = listSaveConflicts(db);
    const c = report.counts;
    console.log(`存档冲突预览：${c.releases} 个有快照版本（一致 ${c.ok} / 冲突 ${c.conflict} / 本地缺失 ${c['local-missing']} / 仓库不完整 ${c['vault-incomplete']} / 失败 ${c.error}）`);
    if (values.json) writeFileSync(resolve(values.json), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    if (values.csv) writeFileSync(resolve(values.csv), saveConflictsCsv(report), 'utf8');
    if (values.md) writeFileSync(resolve(values.md), saveConflictsMarkdown(report), 'utf8');
    return 0;
  } finally { db.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { process.exitCode = main(); }
  catch (error) { console.error(`存档冲突预览失败：${error?.message || error}`); process.exitCode = 1; }
}
