// admission-list.mjs —— 真实候选「批量入库预审清单」（只读扫描报告 → CSV/MD/JSON）
// 用法: node src/admission-list.mjs --scan out/scan-report-v3.json --out out/admission-review
//
// 目的：让用户按稳定编号（reviewId）挑选 10–20 个没问题候选；平台只在收到用户回执后
// 才把选中项入库。本模块不写数据库、不改磁盘。
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const csvCell = (value) => {
  const text = value === null || value === undefined ? '' : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
};
const mdCell = (value) => String(value ?? '').replaceAll('|', '/').replaceAll('\n', ' ');

function innerPrefix(item) {
  if (item.structure !== 'wrapped') return '';
  const dir = String(item.path || '');
  const real = String(item.realPath || '');
  if (!dir || !real || !real.toLowerCase().startsWith(dir.toLowerCase() + '\\') && !real.toLowerCase().startsWith(dir.toLowerCase() + '/')) return '';
  return real.slice(dir.length + 1).replace(/\//g, '\\');
}

// Scan report launchFiles for wrapped games are relative to realPath; release paths
// must be relative to the candidate directory (same normalization as importScan).
function rootedLaunch(item, file) {
  const prefix = innerPrefix(item);
  return prefix ? { ...file, rel: `${prefix}\\${file.rel}` } : file;
}

function launchText(item) {
  const files = Array.isArray(item.launchFiles) ? item.launchFiles : [];
  return files.map((file) => {
    const rooted = rootedLaunch(item, file);
    return `${rooted.kind}:${rooted.rel}`;
  }).join(' | ');
}

function suggestedLaunch(item) {
  const files = Array.isArray(item.launchFiles) ? item.launchFiles : [];
  if (files.length) return rootedLaunch(item, files[0]);
  if (typeof item.exe === 'string' && item.exe) return rootedLaunch(item, { rel: item.exe, kind: 'exe' });
  return null;
}

function riskFlags(item) {
  const flags = [];
  if (item.structure === 'collection') flags.push('collection');
  if (!suggestedLaunch(item)) flags.push('no-launch');
  if (!item.engine || item.engine === 'unknown') flags.push('unknown-engine');
  if (suggestedLaunch(item) && suggestedLaunch(item).kind !== 'exe') flags.push('non-exe-launch');
  if (item.needsAsciiPath) flags.push('needs-ascii');
  if (item.hasFullSave) flags.push('fullsave');
  if (!(Array.isArray(item.launchFiles) && item.launchFiles.length) && item.exe) flags.push('legacy-exe');
  return flags;
}

function suggest(item, flags) {
  if (flags.includes('collection') || flags.includes('no-launch')) return 'skip';
  if (flags.includes('unknown-engine') || flags.includes('non-exe-launch')) return 'manual';
  if (Number(item.confidence) < 0.5) return 'manual';
  return 'accept';
}

function translationText(item) {
  const rows = Array.isArray(item.translationResources) ? item.translationResources : [];
  if (!rows.length) return '';
  return rows.map((row) => `${row.kind}:${row.rel}`).join(' | ');
}

function savesText(item) {
  const rows = Array.isArray(item.saveLocations) ? item.saveLocations : [];
  if (!rows.length) return '';
  return rows.map((row) => `${row.kind}:${row.path}`).join(' | ');
}

export function buildAdmissionList(report, { suspected = [] } = {}) {
  if (!report || report.complete !== true) throw new Error('扫描报告不完整（complete !== true），拒绝生成入库预审清单');
  const items = Array.isArray(report.items) ? report.items : [];
  const suspectedPaths = new Set((Array.isArray(report.suspectedArchive) ? report.suspectedArchive : suspected)
    .map((entry) => (typeof entry === 'string' ? entry : entry?.path))
    .filter(Boolean)
    .map((value) => value.toLowerCase()));
  const entries = items.map((item, index) => {
    const flags = riskFlags(item);
    if (suspectedPaths.has(String(item.path || '').toLowerCase())) flags.push('suspected-archive');
    const suggestion = flags.includes('suspected-archive') ? 'skip' : suggest(item, flags);
    const launch = suggestedLaunch(item);
    return {
      reviewId: index + 1,
      decision: suggestion,
      flags,
      name: item.name,
      guessName: item.guessName ?? '',
      category: item.category ?? '',
      path: item.path,
      realPath: item.realPath ?? item.path,
      engine: item.engine ?? '',
      engineLabel: item.engineLabel ?? '',
      structure: item.structure ?? '',
      launchFiles: Array.isArray(item.launchFiles) ? item.launchFiles : [],
      suggestedLaunch: launch,
      exe: item.exe ?? '',
      rj: item.rj ?? '',
      rjSource: item.rjSource ?? '',
      ts: item.ts ?? '',
      tsWhy: item.tsWhy ?? '',
      translationResources: Array.isArray(item.translationResources) ? item.translationResources : [],
      saveLocations: Array.isArray(item.saveLocations) ? item.saveLocations : [],
      hasFullSave: Boolean(item.hasFullSave),
      needsAsciiPath: Boolean(item.needsAsciiPath),
      confidence: Number(item.confidence) || 0,
      sizeBytes: Number(item.sizeBytes) || 0,
    };
  });
  const counts = {
    total: entries.length,
    accept: entries.filter((entry) => entry.decision === 'accept').length,
    manual: entries.filter((entry) => entry.decision === 'manual').length,
    skip: entries.filter((entry) => entry.decision === 'skip').length,
  };
  const shortlist = entries.filter((entry) => entry.decision === 'accept' && entry.confidence >= 0.85 && entry.suggestedLaunch?.kind === 'exe');
  return {
    generatedAt: new Date().toISOString(),
    source: { root: report.root ?? '', generatedAt: report.generatedAt ?? null, scanVersion: report.scanVersion ?? null, complete: report.complete },
    counts,
    shortlistIds: shortlist.map((entry) => entry.reviewId),
    entries,
  };
}

export function admissionCsv(report) {
  const header = ['reviewId', 'decision', 'flags', 'name', 'guessName', 'category', 'engine', 'structure',
    'launchFiles', 'suggestedLaunch', 'rj', 'ts', 'translationResources', 'saveLocations', 'hasFullSave',
    'needsAsciiPath', 'confidence', 'sizeBytes', 'path'];
  const lines = [header.join(',')];
  for (const entry of report.entries) {
    lines.push([
      entry.reviewId, entry.decision, entry.flags.join(' '), entry.name, entry.guessName, entry.category,
      entry.engine, entry.structure, launchText(entry), entry.suggestedLaunch
        ? `${entry.suggestedLaunch.kind}:${entry.suggestedLaunch.rel}` : '',
      entry.rj, entry.ts, translationText(entry), savesText(entry), entry.hasFullSave ? 1 : 0,
      entry.needsAsciiPath ? 1 : 0, entry.confidence, entry.sizeBytes, entry.path,
    ].map(csvCell).join(','));
  }
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

export function admissionMarkdown(report) {
  const counts = report.counts;
  const lines = [
    '# 批量入库预审清单', '',
    `- 生成时间：${report.generatedAt}`,
    `- 来源：${report.source.root || '未知'}（扫描版本 ${report.source.scanVersion ?? '?'}，${counts.total} 个候选）`,
    `- 建议直接入库 **${counts.accept}** 个；需人工判断 **${counts.manual}** 个；建议跳过 **${counts.skip}** 个。`,
    '',
    '## 怎么用', '',
    '1. 在「建议直接入库 / 全部候选」里找 10–20 个你确认没问题的；',
    '2. 把它们的 **reviewId 编号**（可附带名称）发给我；',
    '3. 我只对编号命中、且扫描完整（complete=true）的候选入库；遇到冲突会停下来问，不会批量猜。',
    '',
    '> 预审清单只读生成，不写数据库、不移动任何文件。结构 `collection`（容器）、无启动文件、疑似压缩包的默认建议跳过；未知引擎/非 exe 启动默认建议人工确认。',
    '',
    '## 建议直接入库（置信度 ≥ 0.85 且主启动为 exe 的节选）', '',
    '| 编号 | 目录 | 分类 | 引擎 | 结构 | 启动文件 | 备注 |',
    '| --- | --- | --- | --- | --- | --- | --- |',
    ...report.entries.filter((entry) => entry.decision === 'accept').slice(0, 200).map((entry) => `| ${entry.reviewId} | ${mdCell(entry.name)} | ${mdCell(entry.category)} | ${mdCell(entry.engine)} | ${entry.structure} | ${mdCell(entry.suggestedLaunch ? entry.suggestedLaunch.rel : '')} | ${entry.hasFullSave ? '含全CG存档' : ''}${entry.needsAsciiPath ? ' 需ASCII路径' : ''} |`),
    ...(counts.accept > 200 ? ['', `> 直接入库候选超过 200 个，完整列表见 CSV。`] : []),
    '',
    '## 需人工判断', '',
    '| 编号 | 目录 | 分类 | 引擎 | 结构 | 原因 |',
    '| --- | --- | --- | --- | --- | --- |',
    ...report.entries.filter((entry) => entry.decision === 'manual').slice(0, 200).map((entry) => `| ${entry.reviewId} | ${mdCell(entry.name)} | ${mdCell(entry.category)} | ${mdCell(entry.engine)} | ${entry.structure} | ${mdCell(entry.flags.join(' '))} |`),
    ...(report.entries.filter((entry) => entry.decision === 'manual').length > 200 ? ['', '> 仅显示前 200 条，完整列表见 CSV。'] : []),
    '',
    '## 建议跳过', '',
    '| 编号 | 目录 | 分类 | 原因 |',
    '| --- | --- | --- | --- |',
    ...report.entries.filter((entry) => entry.decision === 'skip').map((entry) => `| ${entry.reviewId} | ${mdCell(entry.name)} | ${mdCell(entry.category)} | ${mdCell(entry.flags.join(' '))} |`),
    '',
    '完整 530 条字段（含翻译资源、存档位置、RJ、置信度、绝对路径）见同名 CSV / JSON。',
    '',
  ];
  return lines.join('\n');
}

export function writeAdmissionList(report, { outPrefix } = {}) {
  if (!outPrefix) throw new Error('需要 --out 指定输出前缀');
  const prefix = resolve(outPrefix);
  mkdirSync(dirname(prefix), { recursive: true });
  const csvPath = `${prefix}.csv`;
  const mdPath = `${prefix}.md`;
  const jsonPath = `${prefix}.json`;
  writeFileSync(csvPath, admissionCsv(report), 'utf8');
  writeFileSync(mdPath, admissionMarkdown(report), 'utf8');
  writeFileSync(jsonPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  return { csvPath, mdPath, jsonPath };
}

function main() {
  const { values } = parseArgs({ options: {
    scan: { type: 'string' }, out: { type: 'string' }, help: { type: 'boolean', short: 'h' },
  }, strict: true });
  if (values.help) { console.log('用法：node src/admission-list.mjs --scan out/scan-report-v3.json --out out/admission-review'); return 0; }
  if (!values.scan || !values.out) throw new Error('需要 --scan 与 --out');
  const report = JSON.parse(readFileSync(resolve(values.scan), 'utf8'));
  const built = buildAdmissionList(report);
  const paths = writeAdmissionList(built, { outPrefix: values.out });
  console.log(`预审清单：${built.counts.total} 个候选（直接入库 ${built.counts.accept} / 人工 ${built.counts.manual} / 跳过 ${built.counts.skip}）`);
  console.log(`CSV：${paths.csvPath}`);
  console.log(`Markdown：${paths.mdPath}`);
  console.log(`JSON：${paths.jsonPath}`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { process.exitCode = main(); }
  catch (error) { console.error(`生成预审清单失败：${error?.message || error}`); process.exitCode = 1; }
}
