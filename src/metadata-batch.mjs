// A local, separate candidate report. Reading or generating it never mutates the library.
import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { ReviewError } from './review-store.mjs';
import { createMetadataDescriptionSelection, metadataSnapshotRevision, previewBatchMetadata } from './metadata-description-selection.mjs';

const schema = 'metadata-batch-v1';
const MAX_BYTES = 48 * 1024 * 1024;
export const MAX_BATCH_APPLY = 20;
const empty = value => !String(value ?? '').trim();
const uid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/u;
const rev = /^[a-f\d]{64}$/u;
const problem = (text, status = 400, code = 'METADATA_BATCH') => new ReviewError(text, status, code);

export function metadataBatchInventory(db) {
  const rows = db.prepare(`WITH live AS (
    SELECT r.*, l.online, l.mode FROM release r JOIN library_root l ON l.id=r.library_root_id
    WHERE NOT EXISTS (SELECT 1 FROM release_trash t WHERE t.release_id=r.id AND t.restored_at IS NULL)
  ) SELECT r.id AS releaseId,r.engine,r.work_id AS workId,w.display_name AS displayName,w.locked,
    w.cover_path,w.description,w.title_jp,w.title_cn_raw,w.circle,w.release_date,w.alias,
    EXISTS(SELECT 1 FROM work_tag wt WHERE wt.work_id=w.id) AS tagged
    FROM live r JOIN work w ON w.id=r.work_id
    ORDER BY w.id, (r.online AND r.mode='absolute') DESC, (r.exe_rel IS NOT NULL AND trim(r.exe_rel)<>'') DESC, r.id DESC`).all();
  const groups = new Map();
  for (const row of rows) {
    const { workId, releaseId, engine, displayName } = row;
    if (!groups.has(workId)) {
      const missing = [empty(row.cover_path) && 'cover', !row.tagged && 'tags', empty(row.description) && 'description',
        empty(row.title_jp) && 'titleJp', empty(row.title_cn_raw) && 'titleZh', empty(row.circle) && 'maker',
        empty(row.release_date) && 'releaseDate', empty(row.alias) && 'aliases'].filter(Boolean);
      // Localizations/aliases are optional; no search solely because one localized title or optional field is absent.
      const target = ['cover', 'tags', 'description'].some(field => missing.includes(field))
        || (missing.includes('titleJp') && missing.includes('titleZh'));
      groups.set(workId, { workId, displayName, missing, target, locked: Boolean(row.locked), releases: [] });
    }
    groups.get(workId).releases.push({ releaseId, engine });
  }
  return [...groups.values()];
}

export function readMetadataBatchReport(path) {
  if (!path) return null;
  try {
    const info = statSync(path);
    if (!info.isFile() || info.size > MAX_BYTES) throw problem('批量报告格式无效或太大。', 500, 'METADATA_BATCH_REPORT');
    const report = JSON.parse(readFileSync(path, 'utf8'));
    if (report?.schema !== schema || !uid.test(report.batchId ?? '') || !Array.isArray(report.items) || report.items.length > 10000) {
      throw problem('批量报告格式无效。', 500, 'METADATA_BATCH_REPORT');
    }
    return report;
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    if (error instanceof SyntaxError) throw problem('批量报告格式无效。', 500, 'METADATA_BATCH_REPORT');
    throw error;
  }
}

export function saveMetadataBatchReport(path, report) {
  const body = JSON.stringify(report);
  if (Buffer.byteLength(body) > MAX_BYTES) throw problem('批量报告超过大小上限。', 500, 'METADATA_BATCH_REPORT');
  const tmp = `${path}.partial`;
  writeFileSync(tmp, body, 'utf8');
  renameSync(tmp, path);
}

const inScope = (group, scope) => group && (scope === 'missing-cover' ? group.missing.includes('cover') : group.target);

export function newMetadataBatchReport(inventory, { scope } = {}) {
  return { schema, batchId: randomUUID(), generatedAt: new Date().toISOString(), complete: false,
    ...(scope ? { scope } : {}),
    items: inventory.filter(group => inScope(group, scope)).map(({ target, releases, locked, ...group }) => ({
      ...group, ...releases[0], status: locked ? 'locked' : 'pending', terms: [], candidates: [],
    })) };
}

export function rebuildMissingCoverReport(db, ...previousReports) {
  const selection = createMetadataDescriptionSelection(db);
  const inventory = metadataBatchInventory(db);
  const groups = new Map(inventory.map(group => [group.workId, group]));
  const caches = previousReports.filter(Boolean).map(report => new Map(report.items.map(item => [item.workId, item])));
  const report = newMetadataBatchReport(inventory, { scope: 'missing-cover' });
  for (const item of report.items) {
    if (item.status !== 'pending') continue;
    for (const cache of caches) {
      const old = cache.get(item.workId);
      if (!old || !['ready', 'no-match', 'no-title', 'error'].includes(old.status)
        || !groups.get(item.workId).releases.some(release => release.releaseId === old.releaseId)) continue;
      const snapshot = selection.snapshot(old.releaseId);
      if (!snapshot || old.revision !== metadataSnapshotRevision(snapshot)) continue;
      const { releaseId, engine, status, revision, titleEvidence, terms, sources, candidates } = old;
      Object.assign(item, { releaseId, engine, status, revision, titleEvidence, terms, sources, candidates });
      break;
    }
  }
  return report;
}

export async function generateMetadataBatch({ db, report, search, inspect, save, pauseMs = 800, limit = Infinity, signal, onProgress = () => {} }) {
  const groups = new Map(metadataBatchInventory(db).map(group => [group.workId, group]));
  const selection = createMetadataDescriptionSelection(db);
  let processed = 0;
  for (const item of report.items) {
    if (processed >= limit || signal?.aborted) break;
    if (item.status !== 'pending') continue;
    const group = groups.get(item.workId);
    if (!inScope(group, report.scope) || group.locked) {
      item.status = group?.locked ? 'locked' : 'stale';
    } else {
      // Pick the first structured-title release if available. Do not search several editions
      // for the same work or combine fields from different candidates.
      let selected, inspectionError = false;
      for (const release of group.releases.slice(0, 12)) {
        let evidence;
        try { evidence = inspect({ db, ...release }); }
        catch { inspectionError = true; continue; }
        if (!evidence || !evidence.parsed.terms.length && !evidence.parsed.ids.length) continue;
        const rank = evidence.kind === 'structured' ? 3 : evidence.kind === 'embedded' ? 2 : evidence.kind === 'bound-id' ? 1 : 0;
        if (!selected || rank > selected.rank) selected = { ...release, evidence, rank };
        if (rank === 3) break;
      }
      const releaseId = selected?.releaseId ?? group.releases[0].releaseId;
      const work = selection.snapshot(releaseId);
      item.releaseId = releaseId;
      item.engine = selected?.evidence.engine ?? selected?.engine ?? group.releases[0].engine;
      item.revision = metadataSnapshotRevision(work);
      item.titleEvidence = selected?.evidence.kind ?? null;
      if (!work || work.id !== item.workId || work.locked) item.status = work?.locked ? 'locked' : 'stale';
      else if (!selected) item.status = inspectionError ? 'error' : 'no-title';
      else {
        try {
          const result = await search({ db, releaseId, mode: 'auto' });
          item.terms = result.terms;
          item.sources = result.sources;
          item.candidates = result.candidates;
          item.status = result.candidates.length ? 'ready'
            : result.sources.some(source => ['ok', 'partial'].includes(source.status)) ? 'no-match' : 'error';
        } catch (error) {
          item.status = error?.code === 'NO_PUBLIC_TITLE' ? 'no-title' : 'error';
        }
        if (pauseMs) await delay(pauseMs);
      }
    }
    processed += 1;
    if (processed % 4 === 0) save(report);
    onProgress(item, processed);
  }
  report.generatedAt = new Date().toISOString();
  report.complete = !report.items.some(item => item.status === 'pending');
  save(report);
  return report;
}

function reviewRow(selection, item, applied) {
  const { revision, candidates, ...summary } = item;
  const work = selection.snapshot(item.releaseId);
  const status = !work || work.id !== item.workId ? 'stale' : Boolean(work.locked) ? 'locked'
    : applied ? 'applied' : revision && revision !== metadataSnapshotRevision(work) ? 'stale' : item.status;
  const canSelect = status === 'ready';
  const preview = work && ['ready', 'locked', 'applied', 'stale'].includes(status)
    ? previewBatchMetadata({ ...work, locked: !canSelect }, candidates ?? [], item.missing) : null;
  return { ...summary, status, ...preview, candidates: preview?.candidates ?? [] };
}

export function metadataBatchView(selection, report, { applied = new Set(), readOnly = false } = {}) {
  if (!report) return { batchId: null, readOnly, progress: { total: 0, done: 0, running: false }, items: [] };
  return { batchId: report.batchId, generatedAt: report.generatedAt, readOnly,
    ...(report.scope === 'missing-cover' ? { scope: report.scope } : {}),
    progress: { total: report.items.length, done: report.items.filter(item => item.status !== 'pending').length, running: false },
    items: report.items.map(item => reviewRow(selection, item, applied.has(`${report.batchId}:${item.workId}`))),
  };
}

export function createMetadataBatchReview(selection, { path, readOnly = false, readReport = () => readMetadataBatchReport(path) } = {}) {
  const applied = new Set();
  let applying = false;
  return {
    view: () => metadataBatchView(selection, readReport(), { applied, readOnly }),
    async apply(body) {
      if (readOnly) throw problem('这是只读审核页。', 403, 'METADATA_BATCH_READ_ONLY');
      const { batchId, confirm, items } = body ?? {};
      if (confirm !== true || typeof batchId !== 'string' || !uid.test(batchId) || !Array.isArray(items)
        || !items.length || items.length > MAX_BATCH_APPLY || items.some(item => !Number.isSafeInteger(item?.workId)
          || !Number.isSafeInteger(item.releaseId) || typeof item.source !== 'string' || typeof item.id !== 'string')
        || new Set(items.map(item => item.workId)).size !== items.length) throw problem('请逐项勾选资料并确认，每次最多提交 20 个不同的作品。');
      if (applying) throw problem('已有批量应用正在进行。', 429, 'METADATA_BATCH_BUSY');
      const report = readReport();
      if (report?.batchId !== batchId) throw problem('批量搜索报告已更新，请刷新后重新确认。', 409, 'METADATA_BATCH_CHANGED');
      const rows = new Map(report.items.map(item => [item.workId, item]));
      applying = true;
      try {
        const results = [];
        for (const { workId, releaseId, source, id, fields } of items) {
          try {
            const row = rows.get(workId), key = `${batchId}:${workId}`;
            const candidate = row?.candidates?.find(candidate => candidate.source === source && candidate.id === id);
            if (row?.status !== 'ready' || row.releaseId !== releaseId || !rev.test(row.revision ?? '') || !candidate || applied.has(key)) {
              throw problem('这条候选已失效、不可应用或已处理。', 409, 'METADATA_BATCH_CHANGED');
            }
            const { changedFields } = await selection.applyBatchCandidate({ workId, releaseId, expectedRevision: row.revision, candidate, fields });
            applied.add(key);
            results.push({ workId, ok: true, changedFields });
          } catch (error) {
            results.push({ workId, ok: false, code: error?.code, message: error instanceof ReviewError ? error.message : '写入失败，未应用此作品。' });
          }
        }
        return { results };
      } finally { applying = false; }
    },
  };
}
