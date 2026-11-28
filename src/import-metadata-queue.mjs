import { createHash } from 'node:crypto';
import { automaticSearchTitle } from './program-title-search-terms.mjs';

export function validateSourcePostTitle(rawTitle) {
  const title = typeof rawTitle === 'string' && !/[\r\n\u2028\u2029]/u.test(rawTitle) && automaticSearchTitle(rawTitle);
  if (!title) throw queueError('INVALID_SOURCE_POST_TITLE', 400);
  return title;
}

function saveSourcePostTitle(db, releaseId, title) {
  db.prepare(`INSERT INTO import_metadata_source_post (release_id,search_title) VALUES (?,?)
    ON CONFLICT(release_id) DO UPDATE SET search_title=excluded.search_title`).run(releaseId, title);
}

// Store deferred browser admissions without migrating the queue or making them runnable
// by older workers. The explicit batch action clears this private marker.
const deferredCode = 'IMPORT_METADATA_DEFERRED';

// Only semantic admissions call this, inside their release-creation transaction.
export function registerImportMetadata(db, releaseId, workId, sourcePostTitle, { defer = false } = {}) {
  const title = sourcePostTitle === undefined ? null : validateSourcePostTitle(sourcePostTitle);
  db.prepare('INSERT INTO import_metadata_review (release_id,work_id,status,error_code) VALUES (?,?,?,?)')
    .run(releaseId, workId, defer === true ? 'no-title' : 'queued', defer === true ? deferredCode : null);
  if (title) saveSourcePostTitle(db, releaseId, title);
}

const pageSize = 30;
const maxBatchSize = 100;
const batchError = 'INVALID_IMPORT_METADATA_BATCH';
const retryable = new Set(['no-match','no-title','error']);
const inFlight = new Set(['queued','searching']);
const terminal = new Set(['applied','dismissed']);
const notDeferred = `(q.error_code IS NULL OR q.error_code<>'${deferredCode}')`;
// Automatic reviews retain the provider-bounded merged result set rather than just the top hits.
const cacheLimit = 4 * 1024 * 1024;
const active = `q.status NOT IN ('applied','dismissed') AND ${notDeferred}`;
const liveOnly = `NOT EXISTS (SELECT 1 FROM release_trash t WHERE t.release_id=r.id AND t.restored_at IS NULL)`;
const fromLive = `FROM import_metadata_review q JOIN release r ON r.id=q.release_id
  JOIN work w ON w.id=r.work_id JOIN library_root l ON l.id=r.library_root_id
  LEFT JOIN import_metadata_source_post p ON p.release_id=q.release_id
  WHERE ${liveOnly}`;
const fromCatalogue = `FROM release r JOIN work w ON w.id=r.work_id
  JOIN library_root l ON l.id=r.library_root_id
  LEFT JOIN import_metadata_review q ON q.release_id=r.id
  LEFT JOIN import_metadata_source_post p ON p.release_id=r.id
  WHERE ${liveOnly}`;
const routeFields = `r.work_id AS workId,r.library_root_id AS rootId,l.path AS rootPath,
  r.rel_path AS relPath,r.exe_rel AS exe,r.engine,w.rj_code AS rj,p.search_title AS sourcePostTitle`;
// Keep old cache keys valid when a release has no source-post hint.
const searchKey = row => JSON.stringify([row.workId,row.rootId,row.rootPath,row.relPath,row.exe,row.engine,row.rj,
  ...(row.sourcePostTitle == null ? [] : [row.sourcePostTitle])]);
const staleCode = 'IMPORT_METADATA_STALE';
const unavailableCode = 'IMPORT_METADATA_UNAVAILABLE';
const validId = value => Number.isSafeInteger(value) && value > 0;
const failedSource = source => ['partial', 'error', 'rate_limited'].includes(source.status);

function queueError(code, status) {
  return Object.assign(new Error(code), { code, status });
}

function checkedBatchIds(values) {
  if (!Array.isArray(values) || values.length === 0 || values.length > maxBatchSize || !values.every(validId)) {
    throw queueError(batchError, 400);
  }
  return [...new Set(values)];
}

export function createImportMetadataQueue(db, { search, pollMs = 2000, leaseMs = 60_000, onError = () => {}, enabled = () => true }) {
  const rowFields = `q.release_id AS releaseId,q.work_id AS admittedWorkId,q.admission_key AS admissionKey,
    w.display_name AS displayName,q.status,q.attempt,q.lease_until AS leaseUntil,q.search_key AS searchKey,
    q.error_code AS errorCode,${routeFields}`;
  const rowSql = `SELECT ${rowFields} ${fromLive}`;
  const read = db.prepare(`${rowSql} AND q.release_id=? AND ${active}`);
  const readWithResult = db.prepare(`SELECT ${rowFields},q.result_json AS result ${fromLive} AND q.release_id=? AND ${active}`);
  const next = db.prepare(`${rowSql} AND r.work_id=q.work_id
    AND (q.status='queued' OR (q.status='searching' AND q.lease_until<=?)) ORDER BY q.release_id LIMIT 1`);
  const claim = db.prepare(`UPDATE import_metadata_review SET status='searching',lease_until=?,search_key=?,error_code=NULL,result_json=NULL
    WHERE release_id=? AND admission_key=? AND attempt=? AND (status='queued' OR (status='searching' AND lease_until<=?))
    AND NOT EXISTS (SELECT 1 FROM import_metadata_review WHERE status='searching' AND lease_until>?)`);
  const finish = db.prepare(`UPDATE import_metadata_review SET status=?,lease_until=NULL,search_key=?,result_json=?,error_code=?
    WHERE release_id=? AND admission_key=? AND attempt=? AND lease_until=? AND status='searching'`);
  const change = db.prepare(`UPDATE import_metadata_review SET status=?,attempt=attempt+1,lease_until=NULL,search_key=NULL,result_json=NULL,error_code=NULL
    WHERE release_id=? AND admission_key=? AND attempt=? AND status=?`);
  const page = db.prepare(`${rowSql} AND ${active} AND (? IS NULL OR q.release_id<?) ORDER BY q.release_id DESC LIMIT ${pageSize + 1}`);
  const catalogueSql = `SELECT r.id AS id,w.locked,
    (q.result_json IS NOT NULL AND q.status='ready') AS cached,
    ${rowFields} ${fromCatalogue}`;
  const readCatalogue = db.prepare(`${catalogueSql} AND r.id=?`);
  const insertExplicit = db.prepare('INSERT INTO import_metadata_review(release_id,work_id) VALUES (?,?) ON CONFLICT(release_id) DO NOTHING');
  const cataloguePage = db.prepare(`${catalogueSql} AND (? IS NULL OR r.id<?)
    AND (?='' OR instr(lower(w.display_name), lower(?))>0 OR instr(lower(r.rel_path),lower(?))>0 OR r.id=?)
    ORDER BY r.id DESC LIMIT ${pageSize + 1}`);
  let timer, running = false, started = false, manualCount = 0, releaseClaim;
  let generation = 0;

  const projected = row => {
    if (row.admittedWorkId !== row.workId || (row.searchKey && row.searchKey !== searchKey(row))) {
      return { status: 'error', errorCode: staleCode };
    }
    if (row.status === 'searching' && row.leaseUntil <= Date.now()) return { status: 'queued' };
    return { status: row.status, ...(row.errorCode && { errorCode: row.errorCode }) };
  };
  const batchItem = (row, id = row?.id) => {
    if (!row) return { releaseId: id, status: 'unavailable' };
    let status, errorCode;
    if (terminal.has(row.status)) status = row.status;
    else if (row.locked) status = 'locked';
    else if (row.status === null) status = 'unqueued';
    else if (row.admittedWorkId !== row.workId) status = 'stale';
    else if (row.errorCode === deferredCode) status = 'deferred';
    else if (row.status === 'searching' && row.leaseUntil > Date.now()) status = 'searching';
    else ({ status, errorCode } = projected(row));
    const canReview = status === 'ready' && row.cached === 1;
    return { releaseId: id, workId: row.workId, displayName: row.displayName,
      versionLabel: row.relPath?.split(/[\\/]/u).at(-1) ?? '', status,
      ...(errorCode && { errorCode }),
      ...(canReview && { canReview: true }),
      // Only an observed failure can be retried. A replay cannot restart another
      // attempt or an unrelated admission that happens to reuse this release ID.
      ...(retryable.has(status) && { retryToken: createHash('sha256')
        .update(JSON.stringify([row.admissionKey,row.attempt,searchKey(row)])).digest('hex') }) };
  };
  function kick(delay = 0) {
    if (!started || running || manualCount) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      void run().catch(onError);
    }, delay);
    timer.unref();
  }
  async function run() {
    if (!started || running || manualCount) return;
    let allowed = true;
    try { allowed = enabled() !== false; } catch { allowed = false; }
    // 关闭联网资料查询时保持队列不动：不发请求、不标记失败，重新开启后继续。
    if (!allowed) return;
    running = true;
    try {
      const now = Date.now();
      const row = next.get(now);
      if (!row) return;
      const key = searchKey(row);
      const until = now + leaseMs;
      if (!claim.run(until, key, row.releaseId, row.admissionKey, row.attempt, now, now).changes) return;
      const save = (status, result = null, code = null) => finish.run(status, status === 'queued' ? null : key,
        result, code, row.releaseId, row.admissionKey, row.attempt, until);
      const workerGeneration = generation;
      releaseClaim = () => save('queued');
      try {
        const result = await search({ db, releaseId: row.releaseId, mode: 'auto',
          ...(row.sourcePostTitle && { sourcePostTitle: row.sourcePostTitle }) });
        if (workerGeneration !== generation) return;
        const latest = read.get(row.releaseId);
        if (!latest) { save('queued'); return; }
        if (latest.attempt !== row.attempt || latest.leaseUntil !== until) return;
        if (searchKey(latest) !== key) { save('error', null, staleCode); return; }
        const status = result.candidates.length ? 'ready' : result.sources?.some(failedSource) ? 'error' : 'no-match';
        const resultJson = JSON.stringify(result);
        if (Buffer.byteLength(resultJson) > cacheLimit) save('error', null, 'IMPORT_METADATA_CACHE_LIMIT');
        else save(status, resultJson, status === 'error' ? 'IMPORT_METADATA_SOURCE_FAILURE' : null);
      } catch (error) {
        if (workerGeneration !== generation) return;
        if (error?.code === 'SEARCH_BUSY') { save('queued'); return; }
        if (error?.code === 'NETWORK_DISABLED') { save('error', null, 'IMPORT_METADATA_NETWORK_DISABLED'); return; }
        if (error?.code === 'NO_PUBLIC_TITLE') save('no-title');
        else save('error', null, error?.code === 'RELEASE_NOT_FOUND' ? staleCode : 'IMPORT_METADATA_SEARCH_FAILED');
      }
    } finally {
      releaseClaim = undefined;
      running = false;
      kick(pollMs);
    }
  }
  return {
    start() { started = true; kick(pollMs); },
    stop() {
      started = false;
      generation += 1;
      clearTimeout(timer);
      try { releaseClaim?.(); } catch (error) { onError(error); }
    },
    kick,
    batchView({ releaseIds = null, before = null, query = null } = {}) {
      if (releaseIds !== null) {
        if (typeof releaseIds !== 'string' || releaseIds.length > maxBatchSize * 17 || !/^\d+(,\d+)*$/u.test(releaseIds)
          || before !== null || query !== null) throw queueError(batchError, 400);
        const ids = checkedBatchIds(releaseIds.split(',').map(Number));
        return { items: ids.map(id => batchItem(readCatalogue.get(id), id)), nextBefore: null, maxSelection: maxBatchSize };
      }
      const cursor = before === null ? null : typeof before === 'string' && /^\d+$/u.test(before) ? Number(before) : NaN;
      if ((cursor !== null && !validId(cursor)) || (query !== null && (typeof query !== 'string' || query.length > 160))) {
        throw queueError(batchError, 400);
      }
      const term = query?.trim() ?? '';
      const idTerm = /^#?\d+$/u.test(term) ? Number(term.replace(/^#/u,'')) : null;
      const rows = cataloguePage.all(cursor, cursor, term, term, term, validId(idTerm) ? idTerm : null);
      const items = rows.slice(0, pageSize).map(row => batchItem(row));
      return { items, nextBefore: rows.length > pageSize ? items.at(-1).releaseId : null, maxSelection: maxBatchSize };
    },
    batchAction({ releaseIds, action, confirm, retryTokens } = {}) {
      if (confirm !== true || !['queue','retry'].includes(action) || (action === 'queue' && retryTokens !== undefined)) {
        throw queueError(batchError, 400);
      }
      const ids = checkedBatchIds(releaseIds);
      if (action === 'retry' && (!retryTokens || typeof retryTokens !== 'object' || Array.isArray(retryTokens)
        || Object.keys(retryTokens).length !== ids.length || !ids.every(id => Object.hasOwn(retryTokens, id)
          && typeof retryTokens[id] === 'string' && /^[0-9a-f]{64}$/u.test(retryTokens[id])))) throw queueError(batchError, 400);
      let queued = 0, items;
      db.exec('SAVEPOINT import_metadata_batch');
      try {
        items = ids.map(id => {
          const row = readCatalogue.get(id);
          const item = batchItem(row,id);
          const status = item.status;
          let changed = false;
          if (action === 'queue' && status === 'unqueued') changed = insertExplicit.run(id,row.workId).changes > 0;
          else if ((action === 'queue' && status === 'deferred') || (action === 'retry' && retryable.has(status)
            && retryTokens[id] === item.retryToken)) {
            changed = change.run('queued', id, row.admissionKey, row.attempt, row.status).changes > 0;
          }
          if (changed) {
            queued++;
            return { ...batchItem(readCatalogue.get(id),id), outcome: 'queued' };
          }
          const outcome = action === 'queue' && (status === 'ready' || retryable.has(status)) ? 'preserved'
            : inFlight.has(status) ? 'running' : 'unchanged';
          return { ...item, outcome };
        });
        db.exec('RELEASE import_metadata_batch');
      } catch (error) {
        db.exec('ROLLBACK TO import_metadata_batch; RELEASE import_metadata_batch');
        throw error;
      }
      if (queued) kick();
      return { items };
    },
    list(before) {
      if (before !== null && !validId(before)) throw queueError('INVALID_IMPORT_METADATA_CURSOR', 400);
      const rows = page.all(before, before);
      const items = rows.slice(0, pageSize).map(row => ({ releaseId: row.releaseId, workId: row.workId,
        displayName: row.displayName, ...projected(row) }));
      return { items, nextBefore: rows.length > pageSize ? items.at(-1).releaseId : null };
    },
    get(releaseId) {
      if (!validId(releaseId)) throw queueError('INVALID_RELEASE', 400);
      const row = readWithResult.get(releaseId);
      if (!row || row.admittedWorkId !== row.workId) throw queueError(unavailableCode, 409);
      const view = projected(row);
      const resultJson = view.errorCode !== staleCode && row.result;
      return { ...view, context: { attempt: row.attempt, admissionKey: row.admissionKey, route: searchKey(row) },
        result: resultJson ? JSON.parse(resultJson) : null };
    },
    action({ releaseId, action, confirm, sourcePostTitle } = {}) {
      if (!validId(releaseId) || confirm !== true || !['retry','dismiss'].includes(action)
        || (sourcePostTitle !== undefined && action !== 'retry')) {
        throw queueError('INVALID_IMPORT_METADATA_ACTION', 400);
      }
      const title = sourcePostTitle === undefined ? null : validateSourcePostTitle(sourcePostTitle);
      const row = read.get(releaseId);
      if (!row || (action === 'retry' && row.admittedWorkId !== row.workId)) throw queueError(unavailableCode, 409);
      const previous = projected(row).status;
      if (action === 'retry' && previous === 'searching') throw queueError('IMPORT_METADATA_SEARCHING', 409);
      if (title && previous !== 'no-title') throw queueError('IMPORT_METADATA_SOURCE_POST_NOT_ALLOWED', 409);
      const status = action === 'retry' ? 'queued' : 'dismissed';
      if (title) db.exec('SAVEPOINT import_metadata_source_retry');
      try {
        if (!change.run(status, releaseId, row.admissionKey, row.attempt, row.status).changes) throw queueError(unavailableCode, 409);
        if (title) {
          saveSourcePostTitle(db, releaseId, title);
          db.exec('RELEASE import_metadata_source_retry');
        }
      } catch (error) {
        if (title) db.exec('ROLLBACK TO import_metadata_source_retry; RELEASE import_metadata_source_retry');
        throw error;
      }
      if (action === 'retry') kick();
      return { releaseId, status };
    },
    // A user-initiated search wins the next worker slot while this request is active.
    async manual(options) {
      manualCount += 1;
      try { return await search({ ...options, db, mode: 'manual' }); }
      finally { manualCount -= 1; kick(pollMs); }
    },
  };
}

export function canApplyImportMetadata(db, releaseId, workId, { attempt, admissionKey, route }) {
  const row = db.prepare(`SELECT ${routeFields} ${fromLive}
    AND r.id=? AND r.work_id=? AND q.work_id=? AND q.attempt=? AND q.admission_key=? AND ${active}`)
    .get(releaseId, workId, workId, attempt, admissionKey);
  return Boolean(row && searchKey(row) === route);
}

export function completeImportMetadata(db, releaseId) {
  db.prepare(`UPDATE import_metadata_review SET status='applied',lease_until=NULL,search_key=NULL,result_json=NULL,error_code=NULL
    WHERE release_id=?`).run(releaseId);
}
