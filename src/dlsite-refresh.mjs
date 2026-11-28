// dlsite-refresh.mjs —— 对已入库版本做 DLsite 元数据回捞（只生成复核报告，不写正式库）
// 用法: node src/dlsite-refresh.mjs --db <独立.db> [--limit N] [--offset N] [--gap-ms 1500]
//        [--out out/dlsite-refresh.json] [--locale zh_CN]
//
// 结果状态：proposed（高置信，可进入 apply）、review（需人工看候选）、no_match、skipped、error。
// 只读游戏路径不写入数据库；报告可中断后重跑（已处理版本号从报告 offset 继续）。
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { createDlsiteSource } from './dlsite-source.mjs';
import { createDlsiteJsonSource } from './dlsite-json-source.mjs';
import { resolveItem, titleQuery } from './dlsite-match.mjs';
import { openLibrary } from './review-store.mjs';

export const REPORT_SCHEMA = 'game-library/dlsite-refresh@1';

function releaseRows(db, { offset = 0, limit = 20 } = {}) {
  return db.prepare(`SELECT r.id AS releaseId,r.work_id AS workId,r.rel_path AS relPath,r.engine,
      w.display_name AS displayName,w.title_jp AS titleJp,w.rj_code AS rjCode,
      lr.path AS root
    FROM release r JOIN work w ON w.id=r.work_id JOIN library_root lr ON lr.id=r.library_root_id
    WHERE NOT EXISTS (SELECT 1 FROM release_trash t WHERE t.release_id=r.id AND t.restored_at IS NULL)
    ORDER BY r.id LIMIT ? OFFSET ?`).all(Math.max(1, Number(limit) || 20), Math.max(0, Number(offset) || 0));
}

function writeReport(path, report) {
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  renameSync(temp, path);
}

function markdown(report) {
  const lines = ['# DLsite 元数据回捞报告', '', `- 生成时间：${report.generatedAt}`,
    `- 已处理：${report.results.length} / ${report.total}；状态：${Object.entries(report.counts).map(([k, v]) => `${k}=${v}`).join('、')}`, ''];
  for (const result of report.results) {
    if (!['proposed', 'review'].includes(result.status)) continue;
    lines.push(`## #${result.releaseId} ${result.name} → ${result.status}${result.proposedRj ? ` ${result.proposedRj}` : ''}`);
    if (result.proposedRj) lines.push(`- 建议 RJ：${result.proposedRj}`);
    if (result.metadata) lines.push(`- 标题：${result.metadata.title ?? ''} / ${result.metadata.titleJp ?? ''}`);
    if (result.metadata?.circle) lines.push(`- 社团：${result.metadata.circle}`);
    if (result.metadata?.coverUrl) lines.push(`- 封面：${result.metadata.coverUrl}`);
    if (result.reason) lines.push(`- 理由：${result.reason}`);
    for (const candidate of result.candidates?.slice(0, 3) ?? []) lines.push(`  - ${candidate.rj} ${candidate.title}（${candidate.score}）`);
    lines.push('');
  }
  return `${lines.join('\n')}\n`;
}

export async function refreshDlsiteMetadata(db, {
  source, sourceMode = 'json', offset = 0, limit = 20, gapMs = 1500, locale = 'zh_CN', retry403 = 2, backoffMs = 30000, onProgress = () => {},
} = {}) {
  const rows = releaseRows(db, { offset, limit });
  const client = source ?? (sourceMode === 'html' ? createDlsiteSource({ timeoutMs: 20000 }) : createDlsiteJsonSource({ timeoutMs: 20000, locale }));
  const totalRow = db.prepare(`SELECT count(*) c FROM release r WHERE NOT EXISTS
    (SELECT 1 FROM release_trash t WHERE t.release_id=r.id AND t.restored_at IS NULL)`).get();
  const report = { schema: REPORT_SCHEMA, generatedAt: new Date().toISOString(), locale,
    total: totalRow.c, offset, results: [], counts: {}, complete: false };
  const isRateLimit = (error) => error?.code === 'DLSITE_HTTP' && [403, 429].includes(Number(error?.status));
  for (const row of rows) {
    const name = row.titleJp || row.displayName;
    const base = { releaseId: row.releaseId, workId: row.workId, name, currentRj: row.rjCode ?? null };
    if (!titleQuery(name)) {
      report.results.push({ ...base, status: 'skipped', reason: '标题不足以检索' });
    } else {
      let lastError = null;
      let result = null;
      for (let attempt = 0; attempt <= retry403; attempt += 1) {
        try {
          result = await resolveItem({ name, path: join(row.root, row.relPath), engine: row.engine,
            category: '' }, client, [row.displayName !== name ? row.displayName : null].filter(Boolean));
          lastError = null;
          break;
        } catch (error) {
          lastError = error;
          if (!isRateLimit(error) || attempt >= retry403) break;
          onProgress({ ...base, status: 'backoff', reason: `HTTP ${error.status}，${Math.round(backoffMs / 1000)}s 后重试` },
            report.results.length, rows.length, report);
          await delay(backoffMs);
        }
      }
      if (lastError) {
        report.results.push({ ...base, status: 'error', reason: lastError?.message || String(lastError), code: lastError?.code ?? null });
      } else {
        report.results.push({ ...base, status: result.status, reason: result.reason ?? null,
          ...(result.proposedRj ? { proposedRj: result.proposedRj } : {}),
          ...(result.metadata ? { metadata: result.metadata } : {}),
          ...(result.candidates ? { candidates: result.candidates } : {}) });
      }
    }
    const status = report.results.at(-1).status;
    report.counts[status] = (report.counts[status] ?? 0) + 1;
    onProgress(report.results.at(-1), report.results.length, rows.length, report);
    await delay(Math.max(0, gapMs));
  }
  report.complete = offset + rows.length >= totalRow.c;
  return report;
}

async function main() {
  const { values } = parseArgs({ options: {
    db: { type: 'string' }, limit: { type: 'string' }, offset: { type: 'string' }, 'gap-ms': { type: 'string' },
    'retry-403': { type: 'string' }, 'backoff-ms': { type: 'string' },
    out: { type: 'string' }, locale: { type: 'string' }, source: { type: 'string' }, help: { type: 'boolean', short: 'h' },
  }, strict: true });
  if (values.help) {
    console.log('用法：node src/dlsite-refresh.mjs --db <独立.db> [--limit N] [--offset N] [--gap-ms 1500] [--out out/dlsite-refresh.json]');
    return 0;
  }
  if (!values.db) throw new Error('需要 --db');
  const db = openLibrary(resolve(values.db));
  const out = resolve(values.out ?? join(dirname(resolve(values.db)), 'dlsite-refresh.json'));
  const limit = Number(values.limit ?? 20);
  const offset = Number(values.offset ?? 0);
  const gapMs = Number(values['gap-ms'] ?? 1500);
  const retry403 = Number(values['retry-403'] ?? 2);
  const backoffMs = Number(values['backoff-ms'] ?? 30000);
  const started = Date.now();
  try {
    const report = await refreshDlsiteMetadata(db, {
      offset, limit, gapMs, retry403, backoffMs, sourceMode: values.source === 'html' ? 'html' : 'json', locale: values.locale ?? 'zh_CN',
      onProgress: (result, index, total, current) => {
        console.log(`[${index}/${total}] #${result.releaseId} ${result.name} → ${result.status}${result.proposedRj ? ` ${result.proposedRj}` : ''}${result.status === 'error' ? `（${result.reason}）` : ''}`);
        writeReport(out, current);
      },
    });
    report.elapsedSeconds = Number(((Date.now() - started) / 1000).toFixed(1));
    report.markdown = markdown(report);
    writeReport(out, report);
    writeFileSync(out.replace(/\.json$/i, '.md'), report.markdown, 'utf8');
    console.log(`完成 ${report.results.length}/${report.total}；${Object.entries(report.counts).map(([k, v]) => `${k}=${v}`).join('、')}；${report.elapsedSeconds} 秒`);
    console.log(`报告：${out}`);
    return report.results.some((result) => result.status === 'error') ? 1 : 0;
  } finally { db.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => { console.error(`DLsite 回捞失败：${error?.message || error}`); process.exitCode = 1; });
}
