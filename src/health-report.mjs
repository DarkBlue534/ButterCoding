// health-report.mjs —— 只读健康报告导出（JSON / CSV / Markdown）
// 用法: node src/health-report.mjs --db <独立.db> [--json <文件>] [--csv <文件>] [--md <文件>]
import { existsSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { healthCsv, healthReport } from './review-health.mjs';

const mdCell = (value) => String(value ?? '').replaceAll('|', '/').replaceAll('\n', ' ');
export function healthMarkdown(report) {
  const c = report.counts;
  const lines = [
    '# 健康检查报告（只读）', '',
    `- 生成时间：${report.generatedAt}`,
    `- 版本 ${c.releases} 个，问题 ${c.issues} 条：error ${c.bySeverity.error} / warning ${c.bySeverity.warning} / info ${c.bySeverity.info}`,
    '',
  ];
  if (report.items.length) {
    lines.push('| 版本 | 作品 | 相对路径 | 问题 |', '| --- | --- | --- | --- |');
    for (const item of report.items.slice(0, 200)) {
      lines.push(`| ${item.releaseId} | ${mdCell(item.workName)} | ${mdCell(item.relPath)} | ${item.issues.map((issue) => `${issue.code}(${issue.severity}) ${issue.message}`).map(mdCell).join('<br>')} |`);
    }
    if (report.items.length > 200) lines.push('', `> 仅显示前 200 条，共 ${report.items.length} 条。`);
  } else {
    lines.push('没有发现问题。');
  }
  lines.push('');
  return lines.join('\n');
}

function main() {
  const { values } = parseArgs({ options: {
    db: { type: 'string' }, json: { type: 'string' }, csv: { type: 'string' }, md: { type: 'string' },
    help: { type: 'boolean', short: 'h' },
  }, strict: true });
  if (values.help) { console.log('用法：node src/health-report.mjs --db <独立.db> [--json <文件>] [--csv <文件>] [--md <文件>]'); return 0; }
  if (!values.db) throw new Error('需要 --db 指定数据库');
  const dbPath = resolve(values.db);
  if (!existsSync(dbPath)) throw new Error(`数据库不存在：${dbPath}`);
  const db = new DatabaseSync(dbPath, { readOnly: true });
  let report;
  try { report = healthReport(db); } finally { db.close(); }
  const c = report.counts;
  console.log(`健康检查：${c.releases} 个版本 / ${c.issues} 条问题（error ${c.bySeverity.error} / warning ${c.bySeverity.warning} / info ${c.bySeverity.info}）`);
  if (values.json) { writeFileSync(resolve(values.json), `${JSON.stringify(report, null, 2)}\n`, 'utf8'); console.log(`JSON：${resolve(values.json)}`); }
  if (values.csv) { writeFileSync(resolve(values.csv), healthCsv(report), 'utf8'); console.log(`CSV：${resolve(values.csv)}`); }
  if (values.md) { writeFileSync(resolve(values.md), healthMarkdown(report), 'utf8'); console.log(`Markdown：${resolve(values.md)}`); }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { process.exitCode = main(); }
  catch (error) { console.error(`健康报告失败：${error?.message || error}`); process.exitCode = 1; }
}
