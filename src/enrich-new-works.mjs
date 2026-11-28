// enrich-new-works.mjs —— 对本次新入库的旧候选做 DLsite 资料检索（只写报告，不改库）
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { openLibrary } from './review-store.mjs';
import { autoMatchWork } from './dlsite-auto-match.mjs';

const DEFAULT_IDS = Array.from({ length: 75 }, (_, index) => 449 + index);

async function main() {
  const { values } = parseArgs({ options: { db: { type: 'string' }, out: { type: 'string' }, limit: { type: 'string' } }, strict: true });
  if (!values.db) throw new Error('需要 --db');
  const db = openLibrary(resolve(values.db));
  const out = resolve(values.out ?? 'out/new-import-metadata-report.json');
  const ids = DEFAULT_IDS;
  const report = { schema: 'game-library/new-import-metadata@1', generatedAt: new Date().toISOString(), total: ids.length, results: [], counts: {} };
  try {
    for (const [index, workId] of ids.entries()) {
      const work = db.prepare('SELECT id,display_name AS displayName,rj_code AS rj FROM work WHERE id=?').get(workId);
      if (!work) continue;
      let result;
      try {
        const matched = await autoMatchWork(db, { workId });
        const candidates = (matched.candidates ?? []).slice(0, 4);
        result = { workId, displayName: work.displayName, status: candidates[0] ? (candidates[0].score >= .9 ? 'matched' : 'review') : 'no_match',
          candidates, japaneseNames: matched.japaneseNames ?? [] };
      } catch (error) {
        result = { workId, displayName: work.displayName, status: error?.code === 'DLSITE_REGION_BLOCKED' ? 'region_blocked' : 'error',
          candidates: [], error: error?.message || String(error) };
      }
      report.results.push(result);
      report.counts[result.status] = (report.counts[result.status] ?? 0) + 1;
      console.log(`[${index + 1}/${ids.length}] #${workId} ${work.displayName} → ${result.status}${result.candidates[0]?.rj ? ` ${result.candidates[0].rj}` : ''}`);
      writeFileSync(out, JSON.stringify(report, null, 2), 'utf8');
      await new Promise((done) => setTimeout(done, 250));
    }
    report.complete = true;
    writeFileSync(out, JSON.stringify(report, null, 2), 'utf8');
    console.log(`完成：${Object.entries(report.counts).map(([key, value]) => `${key}=${value}`).join('、')}；报告 ${out}`);
  } finally { db.close(); }
}

main().catch((error) => { console.error(`检索失败：${error?.message || error}`); process.exitCode = 1; });
