// version-merge.mjs —— 作品/版本合并与拆分（G-2/G-3：只动数据库关系，不移动磁盘文件，可逆）
// 用法：由 server/CLI 调用；合并多作品到目标作品、把单个版本拆到新作品。
//
// 安全约定：只变更作品归属和相关数据库行，绝不改 release.rel_path 或磁盘。
// 版本归属和显式收藏状态变化写 edit_history，便于人工核对。
import { hasFavoriteFolders, ReviewError, transaction } from './review-store.mjs';

const fail = (message, status = 400, code = 'MERGE_INVALID') => { throw new ReviewError(message, status, code); };
const ints = (values) => [...new Set((Array.isArray(values) ? values : []).filter((value) => Number.isSafeInteger(value) && value > 0))];

function loadWorks(db, ids) {
  const placeholders = ids.map(() => '?').join(',');
  return db.prepare(`SELECT id,display_name AS displayName,title_jp AS titleJp,rj_code AS rj,circle,
      release_date AS releaseDate,cover_path AS coverPath,cover_source AS coverSource
    FROM work WHERE id IN (${placeholders}) ORDER BY id`).all(...ids);
}

export function planMerge(db, { workIds, targetWorkId } = {}) {
  if (!Number.isSafeInteger(targetWorkId) || targetWorkId <= 0) fail('目标作品编号无效', 400, 'MERGE_INVALID_ID');
  const ids = ints(workIds);
  if (ids.length < 2) fail('合并至少需要两个作品', 400, 'MERGE_TOO_FEW');
  if (!ids.includes(targetWorkId)) fail('目标作品必须在待合并作品列表中', 400, 'MERGE_TARGET_NOT_INCLUDED');
  const works = loadWorks(db, ids);
  if (works.length !== ids.length) fail('部分作品不存在或已变动，请刷新列表', 404, 'MERGE_WORK_NOT_FOUND');
  const releases = db.prepare(`SELECT id,work_id AS workId,rel_path AS relPath FROM release
    WHERE work_id IN (${ids.map(() => '?').join(',')}) ORDER BY id`).all(...ids);
  const tags = db.prepare(`SELECT work_id AS workId,tag_id AS tagId FROM work_tag
    WHERE work_id IN (${ids.map(() => '?').join(',')}) ORDER BY work_id,tag_id`).all(...ids);
  const target = works.find((work) => work.id === targetWorkId);
  const sources = works.filter((work) => work.id !== targetWorkId);
  const circles = [...new Set(works.map((work) => work.circle).filter(Boolean))];
  const warnings = [];
  if (circles.length > 1) warnings.push({ code: 'CIRCLE_DIFFERS', message: `待合并作品的社团不同：${circles.join('、')}` });
  const rjs = works.map((work) => work.rj).filter(Boolean);
  if (new Set(rjs).size > 1) warnings.push({ code: 'RJ_DIFFERS', message: `待合并作品的 RJ 不同：${rjs.join('、')}` });
  return {
    targetWorkId,
    entries: releases.map((release) => ({
      releaseId: release.id, fromWorkId: release.workId, relPath: release.relPath,
      workName: works.find((work) => work.id === release.workId)?.displayName ?? '',
    })),
    works: works.map((work) => ({ ...work, releaseCount: releases.filter((release) => release.workId === work.id).length })),
    summary: {
      works: works.length, sources: sources.length, releases: releases.length,
      tagsToMerge: new Set(tags.map((tag) => tag.tagId)).size,
      deletedWorks: sources.length,
    },
    warnings,
  };
}

function setFavorite(db, workId, favorite) {
  const { changes } = db.prepare(`UPDATE work SET favorite=?,updated_at=datetime('now','localtime')
    WHERE id=? AND favorite=?`).run(favorite, workId, 1 - favorite);
  if (changes) db.prepare(`INSERT INTO edit_history(target,target_id,field,old_value,new_value)
    VALUES ('work',?,'favorite',?,?)`).run(workId, String(1 - favorite), String(favorite));
}

// Move every release of the source works onto the target work; union tags and favorites.
export function mergeWorks(db, { workIds, targetWorkId } = {}) {
  return transaction(db, () => {
    const plan = planMerge(db, { workIds, targetWorkId });
    const releaseRows = db.prepare(`SELECT id,work_id AS workId FROM release WHERE work_id IN
      (${plan.works.map(() => '?').join(',')}) AND work_id<>?`).all(...plan.works.map((work) => work.id), targetWorkId);
    const history = db.prepare(`INSERT INTO edit_history(target,target_id,field,old_value,new_value)
      VALUES ('release',?,'work_id',?,?)`);
    for (const release of releaseRows) {
      db.prepare('UPDATE release SET work_id=?,updated_at=datetime(\'now\',\'localtime\') WHERE id=?').run(targetWorkId, release.id);
      history.run(release.id, String(release.workId), String(targetWorkId));
    }
    const tagRows = db.prepare(`SELECT work_id AS workId,tag_id AS tagId FROM work_tag WHERE work_id IN
      (${plan.works.map(() => '?').join(',')}) AND work_id<>?`).all(...plan.works.map((work) => work.id), targetWorkId);
    const addTag = db.prepare('INSERT OR IGNORE INTO work_tag(work_id,tag_id) VALUES (?,?)');
    for (const row of tagRows) addTag.run(targetWorkId, row.tagId);
    const sources = plan.works.filter((work) => work.id !== targetWorkId).map((work) => work.id);
    if (hasFavoriteFolders(db)) {
      const favorite = db.prepare('SELECT favorite FROM work WHERE id=?');
      const copyMemberships = db.prepare(`INSERT INTO favorite_folder_work(folder_id,work_id)
        SELECT folder_id,? FROM favorite_folder_work WHERE work_id=?
        ON CONFLICT(folder_id,work_id) DO NOTHING`);
      for (const workId of sources) {
        if (favorite.get(workId).favorite !== 1) continue;
        setFavorite(db, targetWorkId, 1);
        copyMemberships.run(targetWorkId, workId);
      }
    }
    for (const workId of sources) {
      db.prepare('DELETE FROM work_tag WHERE work_id=?').run(workId);
      db.prepare('DELETE FROM work WHERE id=?').run(workId);
    }
    db.prepare("UPDATE work SET updated_at=datetime('now','localtime') WHERE id=?").run(targetWorkId);
    return { targetWorkId, movedReleases: releaseRows.length, mergedTags: tagRows.length,
      deletedWorks: sources.length, plan };
  });
}

export function planSplit(db, { releaseId } = {}) {
  if (!Number.isSafeInteger(releaseId) || releaseId <= 0) fail('版本编号无效', 400, 'SPLIT_INVALID_ID');
  const release = db.prepare(`SELECT r.id AS releaseId,r.work_id AS workId,r.rel_path AS relPath,
      w.display_name AS workName,w.circle,w.release_date AS releaseDate
    FROM release r JOIN work w ON w.id=r.work_id WHERE r.id=?`).get(releaseId);
  if (!release) fail('版本不存在或已变动，请刷新列表', 404, 'SPLIT_RELEASE_NOT_FOUND');
  const count = db.prepare('SELECT count(*) AS count FROM release WHERE work_id=?').get(release.workId).count;
  return {
    releaseId, workId: release.workId, workName: release.workName, relPath: release.relPath,
    workReleaseCount: count, suggestedName: `${release.workName}（拆分）`,
    canSplit: true, warnings: count <= 1 ? [{ code: 'ONLY_RELEASE', message: '该作品只有一个版本，拆分后两个作品都只剩一个版本。' }] : [],
  };
}

// Create a new work for this release; does not move files and does not copy cover by default.
export function splitRelease(db, { releaseId, displayName, titleJp = null, rj = null, copyTags = false } = {}) {
  return transaction(db, () => {
    const plan = planSplit(db, { releaseId });
    const name = typeof displayName === 'string' ? displayName.trim() : '';
    if (!name) fail('拆分需要新的作品名', 400, 'SPLIT_NAME_REQUIRED');
    if (name.length > 120) fail('作品名过长（最多 120 字符）', 400, 'SPLIT_NAME_TOO_LONG');
    if (rj != null && !/^RJ\d{6,10}$/i.test(String(rj).trim())) fail('RJ 号格式不正确', 400, 'SPLIT_RJ_INVALID');
    let workId;
    try {
      workId = Number(db.prepare(`INSERT INTO work(display_name,title_jp,rj_code,circle,release_date)
        VALUES (?,?,?,?,?)`).run(name, titleJp ? String(titleJp).trim() : null,
        rj ? String(rj).trim().toUpperCase() : null,
        plan.circle ?? null, plan.releaseDate ?? null).lastInsertRowid);
    } catch (error) {
      if (/UNIQUE constraint failed: work.rj_code/i.test(String(error?.message))) fail('该 RJ 号已被其他作品使用', 409, 'SPLIT_RJ_EXISTS');
      throw error;
    }
    db.prepare("UPDATE release SET work_id=?,updated_at=datetime('now','localtime') WHERE id=?").run(workId, releaseId);
    db.prepare(`INSERT INTO edit_history(target,target_id,field,old_value,new_value)
      VALUES ('release',?,'work_id',?,?)`).run(releaseId, String(plan.workId), String(workId));
    // A new work does not inherit the original's favorites. If the original is now an
    // empty shell, move the explicit favorite and its folders rather than losing them.
    if (plan.workReleaseCount === 1 && hasFavoriteFolders(db)
      && db.prepare('SELECT favorite FROM work WHERE id=?').get(plan.workId).favorite === 1) {
      setFavorite(db, workId, 1);
      db.prepare('UPDATE favorite_folder_work SET work_id=? WHERE work_id=?').run(workId, plan.workId);
      setFavorite(db, plan.workId, 0);
    }
    if (copyTags) {
      const tags = db.prepare('SELECT tag_id AS tagId FROM work_tag WHERE work_id=?').all(plan.workId);
      const add = db.prepare('INSERT OR IGNORE INTO work_tag(work_id,tag_id) VALUES (?,?)');
      for (const tag of tags) add.run(workId, tag.tagId);
    }
    return { workId, releaseId, fromWorkId: plan.workId, displayName: name, copiedTags: copyTags, plan };
  });
}
