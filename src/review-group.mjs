import { randomUUID } from 'node:crypto';
import { ReviewError, transaction } from './review-store.mjs';

const isId = (value) => Number.isSafeInteger(value) && value > 0;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const conflict = (message) => new ReviewError(message, 409, 'GROUP_CONFLICT');

function releaseWork(db, releaseId) {
  return db.prepare('SELECT work_id FROM release WHERE id=?').get(releaseId)?.work_id;
}

function workInfo(db, workId) {
  return db.prepare(`SELECT rj_code,
    (SELECT COUNT(*) FROM release WHERE work_id=w.id) AS release_count
    FROM work w WHERE id=?`).get(workId);
}

function assertNoRJ(source, target) {
  if (!source || !target) throw conflict('原作品或目标作品已不存在，请刷新后重试。');
  if (source.rj_code !== null || target.rj_code !== null) throw conflict('仅可对双方均未标注 RJ 的作品操作。');
}

function moveRelease(db, releaseId, from, to) {
  const { changes } = db.prepare('UPDATE release SET work_id=? WHERE id=? AND work_id=?').run(to, releaseId, from);
  if (changes !== 1) throw conflict('版本所属作品已变更，请刷新后重试。');
}

export function groupRelease(db, { releaseId, targetWorkId, sourceWorkId } = {}) {
  if (![releaseId, targetWorkId, sourceWorkId].every(isId) || sourceWorkId === targetWorkId) {
    throw new ReviewError('必须指定版本及不同的原作品和目标作品。');
  }
  return transaction(db, () => {
    if (releaseWork(db, releaseId) !== sourceWorkId) throw conflict('版本不存在或所属作品已变更，请刷新后重试。');
    const source = workInfo(db, sourceWorkId);
    const target = workInfo(db, targetWorkId);
    assertNoRJ(source, target);
    if (db.prepare('SELECT 1 FROM review_release_group WHERE release_id=?').get(releaseId)) {
      throw conflict('此版本已归组，请先撤销原归组。');
    }
    if (db.prepare('SELECT 1 FROM review_release_group WHERE target_work_id=?').get(sourceWorkId)) {
      throw conflict('原作品已有其他版本归入，请先撤销这些归组。');
    }
    if (db.prepare('SELECT 1 FROM review_release_group WHERE source_work_id IN (?,?)').get(sourceWorkId, targetWorkId)) {
      throw conflict('原作品或目标作品仍保留用于撤销，不可再次参与归组。');
    }
    if (source.release_count !== 1) throw conflict('原作品必须只有这一个版本。');
    if (target.release_count === 0) throw conflict('目标作品必须已有版本。');

    // Only change ownership; every dependent record still refers to the same release ID.
    const groupId = randomUUID();
    moveRelease(db, releaseId, sourceWorkId, targetWorkId);
    db.prepare('INSERT INTO review_release_group (release_id,group_id,source_work_id,target_work_id) VALUES (?,?,?,?)')
      .run(releaseId, groupId, sourceWorkId, targetWorkId);
    return { releaseId, groupId, sourceWorkId, targetWorkId };
  });
}

export function undoGroup(db, { releaseId, targetWorkId, groupId } = {}) {
  if (![releaseId, targetWorkId].every(isId) || typeof groupId !== 'string' || !uuid.test(groupId)) {
    throw new ReviewError('必须指定版本、目标作品及当前归组标识。');
  }
  return transaction(db, () => {
    const group = db.prepare('SELECT source_work_id, target_work_id, group_id FROM review_release_group WHERE release_id=?').get(releaseId);
    if (!group || group.group_id !== groupId || group.target_work_id !== targetWorkId || releaseWork(db, releaseId) !== targetWorkId) {
      throw conflict('版本归组已变更或被撤销，请刷新后重试。');
    }
    const sourceWorkId = group.source_work_id;
    const source = workInfo(db, sourceWorkId);
    assertNoRJ(source, workInfo(db, targetWorkId));
    if (source.release_count !== 0) throw conflict('原作品已有版本，不能自动恢复。');

    moveRelease(db, releaseId, targetWorkId, sourceWorkId);
    db.prepare('DELETE FROM review_release_group WHERE release_id=?').run(releaseId);
    return { releaseId, groupId, sourceWorkId, targetWorkId };
  });
}

export function loadReleaseGroups(db) {
  // Read-only snapshots made before this additive table was introduced have no groups.
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='review_release_group'").get()) return new Map();
  const rows = db.prepare(`SELECT g.release_id AS releaseId, g.group_id AS groupId, g.source_work_id AS sourceWorkId,
      w.display_name AS sourceName, g.target_work_id AS targetWorkId
    FROM review_release_group g JOIN work w ON w.id=g.source_work_id
    JOIN release r ON r.id=g.release_id AND r.work_id=g.target_work_id`).all();
  return new Map(rows.map(({ releaseId, ...group }) => [releaseId, group]));
}
