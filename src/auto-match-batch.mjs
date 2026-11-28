// auto-match-batch.mjs —— 批量自动匹配：所有缺 RJ 的作品，联网得到日文名后匹配 DLsite
// 用法: node src/auto-match-batch.mjs --db <独立.db> [--limit N] [--offset N] [--out out/auto-match-report.json]
//        [--apply-high] [--min-score 0.95]
//
// 默认只生成报告，不写库；--apply-high 只应用 top 候选分数 >= min-score 的结果。
// 网络请求串行，单条约 1-3 秒；进度逐条落盘，可中断后用 --offset 继续。
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { openLibrary } from './review-store.mjs';
import { autoMatchWork } from './dlsite-auto-match.mjs';
import { applyDlsiteLookup } from './dlsite-lookup.mjs';

export const BATCH_SCHEMA = 'game-library/dlsite-auto-match@1';

function candidateSummary(candidate) {
  return {
    rj: candidate.rj, title: candidate.title, titleJp: candidate.titleJp,
    circle: candidate.circle, releaseDate: candidate.releaseDate,
    tags: candidate.tags ?? [], coverUrl: candidate.coverUrl, url: candidate.url,
    score: candidate.score, matchedTerm: candidate.matchedTerm ?? null,
  };
}

function markdown(report) {
  const lines = ['# DLsite 批量自动匹配报告', '', `- 生成时间：${report.generatedAt}`,
    `- 已处理：${report.results.length} / ${report.total}`,
    `- 状态：${Object.entries(report.counts).map(([key, value]) => `${key}=${value}`).join('、')}`];
  if (report.stopReason) lines.push(`- 提前停止：${report.stopReason}`);
  lines.push('', '| 版本 | 作品 | 结果 | 候选 |', '| --- | --- | --- | --- |');
  for (const result of report.results) {
    if (!result.candidates?.length) { lines.push(`| ${result.releaseId} | ${result.displayName} | ${result.status} | — |`); continue; }
    for (const candidate of result.candidates.slice(0, 3)) {
      lines.push(`| ${result.releaseId} | ${result.displayName} | ${candidate.rj} ${candidate.titleJp ?? candidate.title ?? ''} (${candidate.score}) | ${candidate.circle ?? ''} |`);
    }
  }
  return `${lines.join('\n')}\n`;
}

export async function runAutoMatchBatch(db, { offset = 0, limit = 500, applyHigh = false, minScore = 0.95, onProgress = () => {} } = {}) {
  const rows = db.prepare(`SELECT w.id AS workId,w.display_name AS displayName,r.id AS releaseId
    FROM work w JOIN release r ON r.work_id=w.id
    WHERE (w.rj_code IS NULL OR trim(w.rj_code)='')
      AND NOT EXISTS (SELECT 1 FROM release_trash t WHERE t.release_id=r.id AND t.restored_at IS NULL)
    GROUP BY w.id ORDER BY w.id LIMIT ? OFFSET ?`).all(Math.max(1, Number(limit) || 500), Math.max(0, Number(offset) || 0));
  const totalRow = db.prepare(`SELECT count(DISTINCT w.id) c FROM work w JOIN release r ON r.work_id=w.id
    WHERE (w.rj_code IS NULL OR trim(w.rj_code)='') AND NOT EXISTS
      (SELECT 1 FROM release_trash t WHERE t.release_id=r.id AND t.restored_at IS NULL)`).get();
  const report = { schema: BATCH_SCHEMA, generatedAt: new Date().toISOString(), total: totalRow.c, offset,
    results: [], counts: {}, complete: false, stopReason: null };
  for (const row of rows) {
    let result;
    try {
      const matched = await autoMatchWork(db, { workId: row.workId });
      const candidates = (matched.candidates ?? []).map(candidateSummary);
      const top = candidates[0];
      result = { workId: row.workId, releaseId: row.releaseId, displayName: row.displayName,
        status: top ? (top.score >= .9 ? 'matched' : 'review') : 'no_match', candidates,
        japaneseNames: matched.japaneseNames ?? [], ...(top ? { bestRj: top.rj } : {}) };
      if (applyHigh && top && top.score >= minScore) {
        try {
          const applied = await applyDlsiteLookup(db, { workId: row.workId, rj: top.rj, covers: true, tags: true });
          result.applied = true;
          result.applyFailures = applied.failures ?? [];
        } catch (error) {
          result.applied = false;
          result.applyError = error?.message || String(error);
        }
      }
    } catch (error) {
      if (error?.code === 'DLSITE_REGION_BLOCKED') {
        report.stopReason = `${error.message} 请切换到日本节点后重试。`;
        result = { workId: row.workId, releaseId: row.releaseId, displayName: row.displayName, status: 'region_blocked', candidates: [] };
      } else {
        result = { workId: row.workId, releaseId: row.releaseId, displayName: row.displayName, status: 'error',
          candidates: [], error: error?.message || String(error) };
      }
    }
    report.results.push(result);
    report.counts[result.status] = (report.counts[result.status] ?? 0) + 1;
    onProgress(result, report.results.length, rows.length, report);
    if (report.stopReason) break;
    await delay(250);
  }
  report.complete = !report.stopReason && offset + rows.length >= totalRow.c;
  return report;
}

async function main() {
  const { values } = parseArgs({ options: {
    db: { type: 'string' }, offset: { type: 'string' }, limit: { type: 'string' }, out: { type: 'string' },
    'apply-high': { type: 'boolean' }, 'min-score': { type: 'string' }, help: { type: 'boolean', short: 'h' },
  }, strict: true });
  if (values.help) {
    console.log('用法：node src/auto-match-batch.mjs --db <独立.db> [--offset N] [--limit N] [--out out/auto-match-report.json] [--apply-high] [--min-score .95]');
    return 0;
  }
  if (!values.db) throw new Error('需要 --db');
  const db = openLibrary(resolve(values.db));
  const out = resolve(values.out ?? 'out/auto-match-report.json');
  try {
    let latest = null;
    const report = await runAutoMatchBatch(db, {
      offset: Number(values.offset ?? 0), limit: Number(values.limit ?? 500),
      applyHigh: values['apply-high'] === true, minScore: Number(values['min-score'] ?? .95),
      onProgress: (result, index, total, current) => {
        latest = current;
        console.log(`[${index}/${total}] #${result.workId} ${result.displayName} → ${result.status}${result.bestRj ? ` ${result.bestRj}` : ''}${result.applyError ? `（应用失败：${result.applyError}）` : ''}`);
        atomicWrite(out, current);
      },
    });
    report.generatedAt = new Date().toISOString();
    atomicWrite(out, report);
    writeFileSync(out.replace(/\.json$/i, '.md'), markdown(report), 'utf8');
    console.log(`完成 ${report.results.length}/${report.total}：${Object.entries(report.counts).map(([key, value]) => `${key}=${value}`).join('、')}`);
    if (report.stopReason) console.error(report.stopReason);
    console.log(`报告：${out}`);
    return report.stopReason ? 1 : 0;
  } finally { db.close(); }
}

function atomicWrite(file, data) {
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  renameSync(temp, file);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().then((code) => { process.exitCode = code; }).catch((error) => {
    console.error(`批量自动匹配失败：${error?.message || error}`);
    process.exitCode = 1;
  });
}
