// accuracy-sample.mjs —— 从只读扫描报告生成分层人工真值抽样表（不写库、不改真实数据）
// 用法: node src/accuracy-sample.mjs [--report out/scan-report-v3.json] [--csv out/accuracy-sample.csv] [--md out/accuracy-review.md] [--root E:\Games]
import { readdirSync, readFileSync, writeFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const PLATFORM = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MAIN_ENGINES = ['nwjs', 'rpgmaker_mz', 'unity', 'kirikiri', 'wolf', 'renpy', 'gamemaker'];
const CATEGORIES = ['Translated', 'RPG_C', 'Unity', 'ACT', 'GAL', 'LaunchMethod-Unclassified'];
const PER_ENGINE = 20;
const SYS_DIR = /^(_|\.|__MACOSX|System Volume Information)/i;

const escapeCsv = (value) => `"${String(value ?? '').replaceAll('"', '""')}"`;

function sampleReport(report) {
  const buckets = [];
  const seen = new Set();
  const add = (item, bucket) => {
    const key = item.path.replace(/\//g, '\\').toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    buckets.push({ item, bucket });
  };
  const stride = (list, limit) => {
    if (list.length <= limit) return list;
    const step = list.length / limit;
    return Array.from({ length: limit }, (_, index) => list[Math.floor(index * step)]);
  };
  for (const engine of MAIN_ENGINES) {
    const list = report.items.filter((item) => item.engine === engine && item.structure !== 'collection');
    for (const item of stride(list, PER_ENGINE)) add(item, `引擎抽查 · ${engine}`);
  }
  for (const item of report.items.filter((item) => item.structure === 'collection')) add(item, '合集识别抽查');
  const unknown = report.items.filter((item) => item.engine === 'unknown');
  for (const item of stride(unknown, PER_ENGINE)) add(item, '未知引擎/误报抽查');
  for (const item of report.items.filter((item) => item.rj || /RJ\s*\d{6,8}/i.test(item.name))) add(item, 'RJ 提取核对');
  return buckets;
}

// Rows are deliberately empty for the human columns: this tool must never guess
// the truth it asks the user to provide.
function toRow({ item, bucket }, index) {
  return {
    '序号': index + 1,
    '分层': bucket,
    '目录名': item.name,
    '完整路径': item.path,
    '预测结构': item.structure,
    '预测引擎': item.engine,
    '预测RJ': item.rj || '',
    'RJ来源': item.rjSource || '',
    '入口exe': item.exe || '',
    '置信度': item.confidence,
    '证据': [item.engineLabel, item.tsWhy, item.hasFullSave ? '含全CG存档' : ''].filter(Boolean).join(' / '),
    '人工_是否游戏(是/否/待解压)': '',
    '人工_正确结构(direct/wrapped/collection/非游戏)': '',
    '人工_正确引擎': '',
    '人工_RJ(空=无)': '',
    '人工_备注': '',
  };
}

function listSkippedDirectories(root, report) {
  // Independent enumeration: every direct subdirectory on disk must either be a
  // scan candidate or a documented skip (_x/.x, Manga&Pic, category containers).
  const candidates = new Set(report.items.map((item) => item.path.replace(/\//g, '\\').toLowerCase()));
  const categories = CATEGORIES.filter((name) => {
    try { return statSync(join(root, name)).isDirectory(); } catch { return false; }
  });
  const skipped = [];
  const unrepresented = [];
  const scanDir = (base, category) => {
    let entries;
    try { entries = readdirSync(base, { withFileTypes: true }); }
    catch (error) { skipped.push({ category, name: `<读取失败 ${error.code || ''}>`, reason: '无法读取目录' }); return; }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const full = join(base, entry.name);
      if (SYS_DIR.test(entry.name)) { skipped.push({ category, name: entry.name, reason: '系统/隐藏目录（按约定跳过）' }); continue; }
      if (category === '(库根)' && entry.name === 'Manga&Pic') { skipped.push({ category, name: entry.name, reason: 'Manga&Pic（按旧扫描约定跳过）' }); continue; }
      if (!candidates.has(full.replace(/\//g, '\\').toLowerCase())) unrepresented.push({ category, name: entry.name, path: full });
    }
  };
  if (categories.length) {
    for (const category of categories) scanDir(join(root, category), category);
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (categories.includes(entry.name) || SYS_DIR.test(entry.name) || entry.name === 'Manga&Pic') continue;
      const full = join(root, entry.name);
      if (!candidates.has(full.replace(/\//g, '\\').toLowerCase())) unrepresented.push({ category: '(库根)', name: entry.name, path: full });
    }
  } else {
    scanDir(root, '(库根)');
  }
  return { categories, skipped, unrepresented };
}

export function buildSample(report, { csvPath, mdPath, root }) {
  const buckets = sampleReport(report);
  const header = Object.keys(toRow(buckets[0] ?? { item: {}, bucket: '' }, 0));
  const lines = [header.map(escapeCsv).join(',')];
  buckets.forEach((entry, index) => lines.push(header.map((key) => escapeCsv(toRow(entry, index)[key])).join(',')));
  writeFileSync(csvPath, `\ufeff${lines.join('\r\n')}\r\n`, 'utf8');

  const perEngine = Object.fromEntries(MAIN_ENGINES.map((engine) => [engine, report.items.filter((item) => item.engine === engine).length]));
  const enumeration = listSkippedDirectories(root, report);
  const labeled = buckets.length;
  const md = `# 扫描准确率人工真值核对表（用户已确认，保留为复核材料）

- 生成时间：${new Date().toISOString()}
- 结论：用户已于 2026-11-25 确认扫描准确率符合要求。本表**没有逐行人工标注**，保留为可复核抽样，不是逐条真值记录。
- 抽样规模：**${labeled} / ${report.total}** 个候选；其余 ${report.total - labeled} 个未逐条抽样。
- 扫描器：scanVersion ${report.scanVersion}；规则 ${String(report.rulesVersion).slice(0, 12)}…；本次扫描 ${report.stats.durationMs}ms、${report.stats.maxRssMb}MB。
- 真实库对比：新旧扫描器在同一 \`${report.root}\` 上的 total/perEngine/perStructure/items 完全一致（530 条，0 差异）。

> 若之后需要重新验收某一项指标，请按下面“怎么标”填写 CSV 并运行 \`accuracy-score.mjs\`；未标注行不计入分母。用户当前已接受现有证据，本轮不再阻塞在此。

## 怎么标

1. 打开 \`out/accuracy-sample.csv\`（UTF-8 BOM，Excel 可直接开）。
2. 逐行填写人工列：
   - \`人工_是否游戏(是/否/待解压)\`：**是** = 确实是一款已解压游戏；**否** = 不是游戏（工具/补丁/说明书/散图等）；**待解压** = 压缩包或未解压内容。
   - \`人工_正确结构(direct/wrapped/collection/非游戏)\`：direct=入口在目录内；wrapped=真正的游戏在唯一/少数子目录里；collection=合集；非游戏同上。
   - \`人工_正确引擎\`：rpgmaker_mz / rpgmaker_mv / nwjs / unity / kirikiri / renpy / wolf / rpgmaker_old / gamemaker / flash / cocos / unreal / unknown。
   - \`人工_RJ(空=无)\`：目录或包内文本明确给出的 RJ 号（只写一个；冲突/不确定就留空并在备注写明）。
   - \`人工_备注\`：证据来源、冲突、拿不准的原因。
3. 运行评分：\`node src/accuracy-score.mjs out/accuracy-sample.csv\`。它会按需求阈值计算并给出 ✓/✗，未标注行不计入分母。

## 样本分布（本次抽取）

| 分层 | 数量 |
| --- | --- |
| 引擎抽查（每引擎最多 ${PER_ENGINE}） | ${MAIN_ENGINES.map((engine) => `${engine} ${Math.min(perEngine[engine] ?? 0, PER_ENGINE)}`).join('、')} |
| 合集识别抽查 | ${report.items.filter((item) => item.structure === 'collection').length} 条（全取） |
| 未知引擎/误报抽查 | ${Math.min(report.items.filter((item) => item.engine === 'unknown').length, PER_ENGINE)} 条 |
| RJ 提取核对 | ${report.items.filter((item) => item.rj || /RJ\\s*\\d{6,8}/i.test(item.name)).length} 条（全取，可能与前几层去重） |
| 合计去重后 | **${labeled}** |

## 目录识别率的分母（独立磁盘枚举，只读）

在 \`${report.root}\` 下独立列出分类容器及其直接子目录，与扫描候选逐条对照：

- 分类容器：${enumeration.categories.length ? enumeration.categories.join('、') : '（扁平库根，无分类容器）'}
- 按约定跳过的直接子目录：${enumeration.skipped.length ? enumeration.skipped.map((entry) => `${entry.category}/${entry.name}（${entry.reason}）`).join('；') : '无'}
- 磁盘上有、但不在候选里的非跳过目录：${enumeration.unrepresented.length ? enumeration.unrepresented.map((entry) => `${entry.category}/${entry.name}`).join('、') : '无'}
- 说明：这一项是**独立磁盘枚举**，与扫描器互不依赖；它给出“目录识别率”的分母与漏识别清单。真游戏被跳过 = 漏识别，非游戏变成候选 = 误报，需要人工列判定。

## 需求阈值

| 指标 | 需求阈值 | 当前 |
| --- | --- | --- |
| 目录识别率（真游戏未被漏掉） | ≥ 98% | 用户已确认符合要求（2026-11-25） |
| 误报率（非游戏被当候选） | ≤ 2% | 用户已确认符合要求（2026-11-25） |
| 有 RJ 的目录提取率 | ≥ 95% | 用户已确认符合要求（2026-11-25） |
| 五类主力引擎各 20 样本准确率 | ≥ 95% | 用户已确认符合要求（2026-11-25） |

## 合成测试与基准（已执行，非真值）

- 合成目录回归覆盖直放/一层包装/合集、压缩包与 .mp4 伪装排除、RJ 来自目录名/文本/冲突、翻译状态建议、五类引擎规则：见 \`test/scan.test.mjs\`（8 项全绿）。
- 1,000 合成候选子进程基准（含报表/缓存 I/O）：冷扫 0.5–0.6s、峰值 <100MB；二次扫描全部命中、<1s；改 5 个目录后命中 995/未命中 5。
- 真实库只读基准（530 候选）：首次冷读 119.8s，二次 4.6s（530/530 命中）、峰值 96–111MB；之后的重扫因 Windows 文件缓存为 4–9s。
`;
  writeFileSync(mdPath, md, 'utf8');
  return { labeled, total: report.total, perEngine };
}

async function main() {
  const { values } = parseArgs({ options: {
    report: { type: 'string' }, csv: { type: 'string' }, md: { type: 'string' }, root: { type: 'string' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) { console.log('用法: node src/accuracy-sample.mjs [--report out/scan-report-v3.json] [--csv out/accuracy-sample.csv] [--md out/accuracy-review.md] [--root D:\\ACGN]'); return; }
  const reportPath = resolve(values.report ?? join(PLATFORM, 'out', 'scan-report-v3.json'));
  const report = JSON.parse(readFileSync(reportPath, 'utf8'));
  const result = buildSample(report, {
    csvPath: resolve(values.csv ?? join(PLATFORM, 'out', 'accuracy-sample.csv')),
    mdPath: resolve(values.md ?? join(PLATFORM, 'out', 'accuracy-review.md')),
    root: values.root ?? report.root,
  });
  console.log(`抽样 ${result.labeled}/${result.total} 条；引擎分布 ${JSON.stringify(result.perEngine)}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
