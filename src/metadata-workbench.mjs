// 资料中心（方案 B）P1：完成度与审核状态计算。
// 必填只有“标题”和“封面”；缺封面不能算完成；仅缺制作方时附加“需补全”标签。
import { randomBytes } from 'node:crypto';

const TERMINAL = new Set(['applied', 'dismissed']);

const workSql = `
  SELECT w.id, w.display_name AS displayName, w.title_jp AS titleJp, w.title_cn_raw AS titleCnRaw,
    w.alias, w.cover_path AS coverPath, w.circle, w.release_date AS releaseDate, w.rj_code AS rj,
    w.locked, w.created_at AS createdAt, w.description,
    w.metadata_hidden AS metadataHidden, w.metadata_postponed AS metadataPostponed,
    w.import_batch_id AS importBatchId,
    (SELECT count(*) FROM release r WHERE r.work_id=w.id AND NOT EXISTS (SELECT 1 FROM release_trash t
      WHERE t.release_id=r.id AND t.restored_at IS NULL)) AS releaseCount,
    (SELECT r.id FROM release r WHERE r.work_id=w.id AND NOT EXISTS (SELECT 1 FROM release_trash t
      WHERE t.release_id=r.id AND t.restored_at IS NULL) ORDER BY r.id DESC LIMIT 1) AS latestReleaseId
  FROM work w ORDER BY w.id`;

const reviewSql = `SELECT q.release_id AS releaseId, q.work_id AS workId, q.status, q.result_json AS resultJson
  FROM import_metadata_review q ORDER BY q.release_id DESC`;

function parseResult(raw) {
  if (!raw) return { candidates: [], sources: [] };
  try {
    const value = JSON.parse(raw);
    return { candidates: Array.isArray(value?.candidates) ? value.candidates : [],
      sources: Array.isArray(value?.sources) ? value.sources : [],
      terms: Array.isArray(value?.terms) ? value.terms : [] };
  } catch { return { candidates: [], sources: [], terms: [] }; }
}

// A candidate is high-confidence only when it is verified and its identity is exact/ID matched.
function candidateTier(candidate) {
  if (!candidate || candidate.verified !== true) return 'low';
  return candidate.match === 'exact' || candidate.match === 'id' ? 'high' : 'medium';
}

function analyzeCandidates(result) {
  const tiers = result.candidates.map(candidateTier);
  const high = result.candidates.filter((candidate, index) => tiers[index] === 'high');
  const low = result.candidates.filter((candidate, index) => tiers[index] === 'low');
  const sources = [...new Set(result.candidates.map((candidate) => candidate.source).filter(Boolean))];
  return { high, low, highCount: high.length, candidateCount: result.candidates.length, sources };
}

// Between releases of one work pick the most actionable review row.
const REVIEW_PRIORITY = ['searching', 'queued', 'ready', 'no-match', 'no-title', 'error', 'applied', 'dismissed'];

function reviewStateFor(db, workId, latestReleaseId) {
  const rows = db.prepare('SELECT release_id AS releaseId, status, result_json AS resultJson FROM import_metadata_review WHERE work_id=?')
    .all(workId);
  if (!rows.length) return null;
  const ranked = [...rows].sort((a, b) => {
    const ai = REVIEW_PRIORITY.indexOf(a.status);
    const bi = REVIEW_PRIORITY.indexOf(b.status);
    return (ai < 0 ? 99 : ai) - (bi < 0 ? 99 : bi) || b.releaseId - a.releaseId;
  });
  const row = ranked[0];
  const result = parseResult(row.resultJson);
  const analysis = analyzeCandidates(result);
  return { releaseId: row.releaseId, status: row.status, ...analysis, isLatest: row.releaseId === latestReleaseId };
}

const anyPresent = (...values) => values.some((value) => typeof value === 'string' && value.trim().length > 0);

export function workbenchRow(db, work, review, workTags = []) {
  const titlePresent = anyPresent(work.displayName, work.titleJp, work.titleCnRaw, work.alias);
  const coverPresent = anyPresent(work.coverPath);
  const makerPresent = anyPresent(work.circle);
  const missing = [];
  if (!titlePresent) missing.push('title');
  if (!coverPresent) missing.push('cover');
  const tags = [...missing];
  if (!makerPresent) tags.push('maker');
  let status = null;
  let confidence = null;
  let reviewReleaseId = null;
  let canRetry = false;
  if (review) {
    reviewReleaseId = review.releaseId;
    switch (review.status) {
      case 'queued': case 'searching': status = '查找中'; break;
      case 'ready':
        if (review.highCount > 0) { status = '待核对'; confidence = 'high'; }
        else { status = '需人工'; confidence = review.candidateCount ? 'low' : 'none'; }
        break;
      case 'no-match': case 'no-title': status = '需人工'; confidence = 'none'; canRetry = true; break;
      case 'error': status = '需人工'; confidence = 'none'; canRetry = true; break;
      case 'applied': status = '已完成'; break;
      case 'dismissed': status = '已跳过'; break;
      default: status = null;
    }
  }
  // 旧审核记录可能停留在 no-title/no-match/error，但用户已经手动/从详情补全了标题+封面；
  // 这时以实际完成度为准，避免已经完成的条目永久卡在“需人工”。
  if (status === '需人工' && titlePresent && coverPresent
    && ['no-match', 'no-title', 'error'].includes(review?.status)) {
    status = '已完成';
    confidence = null;
    canRetry = false;
  }
  if (status === null) status = missing.length ? '未查找' : '已完成';
  // 已完成必须标题+封面齐全；否则视为仍需人工处理。
  if (status === '已完成' && missing.length) status = '需人工';
  if (status === '已跳过' && missing.length) status = '需人工';
  if (work.locked && status !== '已完成' && status !== '已跳过') status = '已锁定';
  const hidden = Boolean(work.metadataHidden);
  const postponed = Boolean(work.metadataPostponed);
  const pending = !hidden && !postponed
    && (['未查找', '查找中', '待核对', '需人工', '已锁定'].includes(status) || missing.length > 0);
  return {
    workId: work.id, name: work.displayName, titleJp: work.titleJp || '', rj: work.rj || '',
    cover: Boolean(coverPresent), maker: Boolean(makerPresent), title: Boolean(titlePresent),
    releaseCount: work.releaseCount, latestReleaseId: work.latestReleaseId,
    status, confidence, tags, missing, pending, hidden, postponed,
    importBatchId: work.importBatchId || '',
    reviewReleaseId, canRetry,
    candidateCount: review?.candidateCount ?? 0, sources: review?.sources ?? [],
    makerName: work.circle || '', releaseDate: work.releaseDate || '',
    titleCnRaw: work.titleCnRaw || '', alias: work.alias || '', description: work.description || '',
    workTags: Array.isArray(workTags) ? workTags : [],
    addedAt: work.createdAt,
  };
}

export function listMetadataWorkbench(db, { scope = 'inbox', bucket = '', query = '', limit = 100, offset = 0,
  recentMode = 'batch', recentDays = 14 } = {}) {
  const works = db.prepare(workSql).all();
  const tagsByWork = new Map();
  for (const row of db.prepare('SELECT wt.work_id AS workId,t.label FROM work_tag wt JOIN tag t ON t.id=wt.tag_id ORDER BY t.label').all()) {
    if (!tagsByWork.has(row.workId)) tagsByWork.set(row.workId, []);
    tagsByWork.get(row.workId).push(row.label);
  }
  const rows = works.map((work) => workbenchRow(db, work, reviewStateFor(db, work.id, work.latestReleaseId), tagsByWork.get(work.id) ?? []));
  const text = String(query ?? '').trim().toLowerCase();
  const matched = text ? rows.filter((row) => [row.name, row.titleJp, row.rj, String(row.workId)].some(
    (value) => String(value ?? '').toLowerCase().includes(text))) : rows;
  const active = rows.filter((row) => !row.hidden && !row.postponed);
  const days = Math.min(365, Math.max(1, Number(recentDays) || 14));
  const cutoff = db.prepare("SELECT datetime('now','localtime',?) AS cutoff").get(`-${days} days`).cutoff;
  const latestBatch = db.prepare('SELECT max(import_batch_id) AS batch FROM work WHERE import_batch_id IS NOT NULL').get().batch ?? '';
  const lastReviewedAt = readMetadataReviewedAt(db);
  const mode = ['batch', 'days', 'review'].includes(recentMode) ? recentMode : 'batch';
  const recentMatch = (row) => {
    if (!row.pending) return false;
    if (mode === 'batch') return latestBatch ? row.importBatchId === latestBatch : String(row.addedAt ?? '') >= cutoff;
    if (mode === 'days') return String(row.addedAt ?? '') >= cutoff;
    return lastReviewedAt ? String(row.addedAt ?? '') > lastReviewedAt : true;
  };
  const counts = {
    total: rows.length,
    inbox: active.filter((row) => row.pending).length,
    manual: active.filter((row) => row.pending && row.status === '需人工').length,
    review: active.filter((row) => row.status === '待核对').length,
    unqueried: active.filter((row) => row.status === '未查找').length,
    missingRequired: active.filter((row) => row.missing.length > 0).length,
    enrich: active.filter((row) => row.status === '已完成' && !row.maker).length,
    completed: active.filter((row) => row.status === '已完成').length,
    skipped: active.filter((row) => row.status === '已跳过').length,
    locked: active.filter((row) => row.status === '已锁定').length,
    postponed: rows.filter((row) => row.postponed).length,
    hidden: rows.filter((row) => row.hidden).length,
    recent: active.filter((row) => recentMatch(row)).length,
  };
  let selected = matched;
  if (scope === 'hidden') selected = matched.filter((row) => row.hidden);
  else if (scope === 'postponed') selected = matched.filter((row) => row.postponed);
  else {
    selected = matched.filter((row) => !row.hidden && !row.postponed);
    if (scope === 'inbox') selected = selected.filter((row) => row.pending);
    else if (scope === 'recent') selected = selected.filter((row) => recentMatch(row));
    else if (scope === 'enrich') selected = selected.filter((row) => row.status === '已完成' && !row.maker);
    else if (scope === 'manual') selected = selected.filter((row) => row.status === '需人工');
    else if (scope === 'history') selected = selected.filter((row) => ['已完成', '已跳过'].includes(row.status));
  }
  if (bucket === 'manual') selected = selected.filter((row) => row.status === '需人工' && row.canRetry === false);
  else if (bucket === 'retryable') selected = selected.filter((row) => row.status === '需人工' && row.canRetry);
  else if (bucket === 'review') selected = selected.filter((row) => row.status === '待核对');
  else if (bucket === 'unqueried') selected = selected.filter((row) => row.status === '未查找');
  else if (bucket === 'locked') selected = selected.filter((row) => row.status === '已锁定');
  const STATUS_ORDER = { '需人工': 0, '待核对': 1, '查找中': 2, '未查找': 3, '已锁定': 4, '已完成': 5, '已跳过': 6 };
  selected = [...selected].sort((a, b) => (STATUS_ORDER[a.status] ?? 9) - (STATUS_ORDER[b.status] ?? 9)
    || String(b.addedAt ?? '').localeCompare(String(a.addedAt ?? '')) || a.workId - b.workId);
  const safeLimit = Math.min(200, Math.max(1, Number(limit) || 100));
  const safeOffset = Math.max(0, Number(offset) || 0);
  return {
    counts, total: selected.length,
    recentMode: mode, recentDays: days, latestBatch, lastReviewedAt,
    items: selected.slice(safeOffset, safeOffset + safeLimit),
    limit: safeLimit, offset: safeOffset,
  };
}

// 一次导入操作生成一个批次 id，并记到该次导入涉及的 work 上；历史的 work 保持 NULL。
export function recordImportBatch(db, releaseIds = []) {
  const ids = [...new Set((Array.isArray(releaseIds) ? releaseIds : []).map((value) => Number(value))
    .filter((value) => Number.isSafeInteger(value) && value > 0))];
  if (!ids.length) return null;
  const marks = ids.map(() => '?').join(',');
  const works = db.prepare(`SELECT DISTINCT work_id AS workId FROM release WHERE id IN (${marks})`).all(...ids)
    .map((row) => Number(row.workId)).filter((id) => Number.isSafeInteger(id) && id > 0);
  if (!works.length) return null;
  const stamp = String(Date.now());
  const batchId = `${stamp}-${randomBytes(3).toString('hex')}`;
  const workMarks = works.map(() => '?').join(',');
  db.prepare(`UPDATE work SET import_batch_id=? WHERE id IN (${workMarks})`).run(batchId, ...works);
  return { batchId, workIds: works, releaseCount: ids.length };
}

export function readMetadataReviewedAt(db) {
  return db.prepare("SELECT value FROM app_state WHERE key='metadata_reviewed_at'").get()?.value ?? '';
}

export function touchMetadataReviewedAt(db) {
  db.prepare(`INSERT INTO app_state(key,value) VALUES ('metadata_reviewed_at', datetime('now','localtime'))
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run();
  return readMetadataReviewedAt(db);
}

// 标题和封面齐备后，把该作品仍停留在非终态的审核行视为已完成，
// 避免用户从版本详情/人工编辑补齐资料后还继续出现在“需人工”。
export function markWorkMetadataReviewAppliedIfComplete(db, workId) {
  const id = Number(workId);
  if (!Number.isSafeInteger(id) || id <= 0) return 0;
  const work = db.prepare('SELECT display_name AS displayName,title_jp AS titleJp,title_cn_raw AS titleCnRaw,alias,cover_path AS coverPath FROM work WHERE id=?').get(id);
  if (!work) return 0;
  if (!anyPresent(work.displayName, work.titleJp, work.titleCnRaw, work.alias) || !anyPresent(work.coverPath)) return 0;
  return Number(db.prepare(`UPDATE import_metadata_review SET status='applied'
    WHERE work_id=? AND status NOT IN ('applied','dismissed')`).run(id).changes);
}

export function workbenchManualFields(db, workId) {  const row = db.prepare('SELECT id, display_name AS displayName, title_jp AS titleJp, cover_path AS coverPath, circle FROM work WHERE id=?').get(workId);
  if (!row) return null;
  return { workId: row.id, title: anyPresent(row.displayName, row.titleJp), cover: anyPresent(row.coverPath), maker: anyPresent(row.circle) };
}
