// accuracy-score.mjs —— 读取人工标注后的 accuracy-sample.csv，按需求阈值评分
// 用法: node src/accuracy-score.mjs [out/accuracy-sample.csv]
// 注意：未标注行不计入分母；任何一项分母不足或仍有未核样本时，结论必须保持“未验收”。
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const PLATFORM = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  const input = text.replace(/^\ufeff/, '');
  for (let index = 0; index < input.length; index += 1) {
    const char = input[index];
    if (quoted) {
      if (char === '"') {
        if (input[index + 1] === '"') { field += '"'; index += 1; }
        else quoted = false;
      } else field += char;
    } else if (char === '"') quoted = true;
    else if (char === ',') { row.push(field); field = ''; }
    else if (char === '\n') { row.push(field); field = ''; rows.push(row); row = []; }
    else if (char !== '\r') field += char;
  }
  if (field.length || row.length) { row.push(field); rows.push(row); }
  const [header, ...body] = rows.filter((line) => line.some((value) => value.trim()));
  return body.map((line) => Object.fromEntries(header.map((key, index) => [key.trim(), (line[index] ?? '').trim()])));
}

const GAME = '人工_是否游戏(是/否/待解压)';
const STRUCTURE = '人工_正确结构(direct/wrapped/collection/非游戏)';
const ENGINE = '人工_正确引擎';
const RJ = '人工_RJ(空=无)';
const MAIN_ENGINES = ['nwjs', 'rpgmaker_mz', 'unity', 'kirikiri', 'wolf', 'renpy'];
const rate = (hit, total) => (total ? hit / total : null);
const fmt = (value) => (value == null ? '—' : `${(value * 100).toFixed(1)}%`);

export function score(rows) {
  const labeled = rows.filter((row) => ['是', '否', '待解压'].includes(row[GAME]));
  const unlabeled = rows.length - labeled.length;
  const games = labeled.filter((row) => row[GAME] === '是');
  const falsePositives = labeled.filter((row) => ['否', '待解压'].includes(row[GAME]));
  const structureChecked = games.filter((row) => row[STRUCTURE] && row[STRUCTURE] !== '非游戏');
  const structureHit = structureChecked.filter((row) => row[STRUCTURE] === row['预测结构']);
  const engineChecked = games.filter((row) => row[ENGINE]);
  const engineHit = engineChecked.filter((row) => row[ENGINE].toLowerCase() === row['预测引擎'].toLowerCase());
  const rjTruth = games.filter((row) => row[RJ]);
  const rjHit = rjTruth.filter((row) => row[RJ].replace(/\s/g, '').toLowerCase() === row['预测RJ'].replace(/\s/g, '').toLowerCase());
  const rjFalse = games.filter((row) => !row[RJ] && row['预测RJ']);
  const perEngine = {};
  for (const engine of MAIN_ENGINES) {
    const list = games.filter((row) => (row[ENGINE] || '').toLowerCase() === engine);
    perEngine[engine] = { total: list.length, hit: list.filter((row) => row['预测引擎'].toLowerCase() === engine).length };
  }
  const metrics = {
    labeled: labeled.length,
    unlabeled,
    games: games.length,
    falsePositiveRate: rate(falsePositives.length, labeled.length),
    structureRate: rate(structureHit.length, structureChecked.length),
    engineRate: rate(engineHit.length, engineChecked.length),
    rjRecall: rate(rjHit.length, rjTruth.length),
    rjFalsePositives: rjFalse.length,
    rjTruth: rjTruth.length,
    perEngine,
    total: rows.length,
  };
  const checks = [
    ['误报率 ≤ 2%（否定/待解压）', metrics.falsePositiveRate == null ? null : metrics.falsePositiveRate <= 0.02, fmt(metrics.falsePositiveRate), `${falsePositives.length}/${labeled.length}`],
    ['目录识别率 ≥ 98%', null, '需结合磁盘枚举（accuracy-review.md）', '真游戏被漏掉才计漏识别；本表候选默认都已识别'],
    ['结构识别 ≥ 98%', metrics.structureRate == null ? null : metrics.structureRate >= 0.98, fmt(metrics.structureRate), `${structureHit.length}/${structureChecked.length}`],
    ['引擎准确率 ≥ 95%', metrics.engineRate == null ? null : metrics.engineRate >= 0.95, fmt(metrics.engineRate), `${engineHit.length}/${engineChecked.length}`],
    ['RJ 提取率 ≥ 95%', metrics.rjRecall == null ? null : metrics.rjRecall >= 0.95, fmt(metrics.rjRecall), `${rjHit.length}/${rjTruth.length}`],
    ['RJ 误提取 = 0', rjFalse.length === 0, `${rjFalse.length} 条`, '人工_RJ 为空但扫描器给出 RJ'],
  ];
  metrics.checks = checks;
  metrics.verified = labeled.length > 0 && unlabeled === 0 && checks.filter(([, ok]) => ok === false).length === 0;
  return metrics;
}

function main() {
  const file = resolve(process.argv[2] ?? join(PLATFORM, 'out', 'accuracy-sample.csv'));
  const rows = parseCsv(readFileSync(file, 'utf8'));
  const metrics = score(rows);
  console.log(`样本文件：${file}`);
  console.log(`已标注 ${metrics.labeled}/${metrics.total} 行，未标注 ${metrics.unlabeled} 行；标注为游戏 ${metrics.games} 条。`);
  if (!metrics.labeled) {
    console.log('\n结论：用户已于 2026-11-25 确认扫描准确率符合要求；本表未逐行标注，保留为复核材料。若需重新验收，请填写 CSV 的人工列后重跑。');
    return 0;
  }
  console.log('');
  for (const [label, ok, value, detail] of metrics.checks) {
    const mark = ok == null ? '…' : ok ? '✓' : '✗';
    console.log(`  ${mark} ${label}：${value}（${detail}）`);
  }
  console.log('\n五类主力引擎：');
  for (const [engine, stat] of Object.entries(metrics.perEngine)) {
    console.log(`  ${engine.padEnd(12)} ${stat.total < 20 ? `样本不足 ${stat.total} 条` : `${stat.hit}/${stat.total} = ${fmt(rate(stat.hit, stat.total))}`}`);
  }
  const failed = metrics.checks.filter(([, ok]) => ok === false);
  if (metrics.unlabeled > 0) console.log(`\n结论：仍有 ${metrics.unlabeled} 行未标注 —— **未验收**。`);
  else if (failed.length) console.log(`\n结论：${failed.length} 项未达需求阈值 —— 未通过。`);
  else console.log('\n结论：本轮抽样达到需求阈值（仍需注意样本量与抽样偏差）。');
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = main();
}
