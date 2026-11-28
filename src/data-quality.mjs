// data-quality.mjs —— 数据质量只读报告（空作品 / 重名 / 无标签等）
// 用法: node src/data-quality.mjs --db <独立.db> [--json <文件>] [--csv <文件>] [--md <文件>]
//
// 只读统计，不删除/不合并；空作品常见于“拆分版本到新作品”后原作品失去全部版本。
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { DatabaseSync } from 'node:sqlite';

const LIMIT = 500;
const csvCell = (value) => {
  const text = value === null || value === undefined ? '' : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
};

export function dataQuality(db, { limit = LIMIT } = {}) {
  const size = Number.isSafeInteger(limit) && limit > 0 && limit <= 5000 ? limit : LIMIT;
  const works = db.prepare('SELECT count(*) AS count FROM work').get().count;
  const releases = db.prepare('SELECT count(*) AS count FROM release').get().count;
  const emptyWorks = db.prepare(`SELECT w.id,w.display_name AS displayName,w.rj_code AS rj
    FROM work w WHERE NOT EXISTS (SELECT 1 FROM release r WHERE r.work_id=w.id)
    ORDER BY w.id LIMIT ?`).all(size);
  const duplicateNames = db.prepare(`SELECT display_name AS displayName,count(*) AS count,
      group_concat(id) AS workIds FROM work GROUP BY display_name HAVING count>1
    ORDER BY count DESC, displayName LIMIT ?`).all(size)
    .map((row) => ({ ...row, workIds: String(row.workIds).split(',').map(Number) }));
  const untaggedWorks = db.prepare(`SELECT w.id,w.display_name AS displayName
    FROM work w WHERE NOT EXISTS (SELECT 1 FROM work_tag wt WHERE wt.work_id=w.id)
    ORDER BY w.id LIMIT ?`).all(size);
  const counts = {
    works, releases,
    emptyWorks: Number(db.prepare(`SELECT count(*) AS count FROM work w
      WHERE NOT EXISTS (SELECT 1 FROM release r WHERE r.work_id=w.id)`).get().count),
    duplicateNames: Number(db.prepare('SELECT count(*) AS count FROM (SELECT display_name FROM work GROUP BY display_name HAVING count(*)>1)').get().count),
    untaggedWorks: Number(db.prepare(`SELECT count(*) AS count FROM work w
      WHERE NOT EXISTS (SELECT 1 FROM work_tag wt WHERE wt.work_id=w.id)`).get().count),
  };
  return {
    generatedAt: new Date().toISOString(),
    counts,
    emptyWorks,
    duplicateNames,
    untaggedWorks,
    truncated: { emptyWorks: counts.emptyWorks > size, duplicateNames: counts.duplicateNames > size, untaggedWorks: counts.untaggedWorks > size },
    itemLimit: size,
  };
}

export function dataQualityCsv(report) {
  const lines = ['kind,id,name,detail'];
  for (const item of report.emptyWorks) lines.push(['emptyWork', item.id, item.displayName, item.rj ?? ''].map(csvCell).join(','));
  for (const item of report.duplicateNames) lines.push(['duplicateName', '', item.displayName, item.workIds.join(' ')].map(csvCell).join(','));
  for (const item of report.untaggedWorks) lines.push(['untaggedWork', item.id, item.displayName, ''].map(csvCell).join(','));
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

export function dataQualityMarkdown(report) {
  const c = report.counts;
  return [
    '# 数据质量报告（只读）', '',
    `- 生成时间：${report.generatedAt}`,
    `- 作品 ${c.works} / 版本 ${c.releases}｜空作品 ${c.emptyWorks}｜重名 ${c.duplicateNames} 组｜无标签作品 ${c.untaggedWorks}`,
    '',
    ...(c.emptyWorks ? ['## 空作品（没有任何版本）', '', ...report.emptyWorks.map((item) => `- #${item.id} ${item.displayName}`), ''] : []),
    ...(c.duplicateNames ? ['## 重名作品', '', ...report.duplicateNames.map((item) => `- ${item.displayName}（${item.workIds.map((id) => `#${id}`).join('、')}）`), ''] : []),
    '',
  ].join('\n');
}

function main() {
  const { values } = parseArgs({ options: {
    db: { type: 'string' }, json: { type: 'string' }, csv: { type: 'string' }, md: { type: 'string' },
    help: { type: 'boolean', short: 'h' },
  }, strict: true });
  if (values.help) { console.log('用法：node src/data-quality.mjs --db <独立.db> [--json/--csv/--md <文件>]'); return 0; }
  if (!values.db) throw new Error('需要 --db 指定数据库');
  const db = new DatabaseSync(resolve(values.db), { readOnly: true });
  try {
    const report = dataQuality(db);
    const c = report.counts;
    console.log(`数据质量：作品 ${c.works} / 版本 ${c.releases}；空作品 ${c.emptyWorks}、重名 ${c.duplicateNames} 组、无标签 ${c.untaggedWorks}`);
    if (values.json) writeFileSync(resolve(values.json), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    if (values.csv) writeFileSync(resolve(values.csv), dataQualityCsv(report), 'utf8');
    if (values.md) writeFileSync(resolve(values.md), dataQualityMarkdown(report), 'utf8');
    return 0;
  } finally { db.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { process.exitCode = main(); }
  catch (error) { console.error(`数据质量报告失败：${error?.message || error}`); process.exitCode = 1; }
}
