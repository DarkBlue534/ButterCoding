// release-placement.mjs —— release 位置、库归属与“已有目录登记”的共用层。
//
// 机械移动/复制不在这里；这里只负责数据库位置与 release 关联行，供
// direct-import、库间转移、库分布查询共同调用。
import { win32 } from 'node:path';
import { canonPath, safeRelativePath } from './rename.mjs';
import { detectDuplicates } from './duplicate-detect.mjs';

const POSITIVE = (value) => Number.isSafeInteger(value) && value > 0;
const RELEASE_RELATIVE = (prefix, path) => prefix && path ? win32.join(prefix, path) : path;

function requireId(value, label) {
  if (!POSITIVE(value)) throw new Error(`${label}无效`);
  return value;
}

export function releaseLocationRow(db, releaseId) {
  requireId(releaseId, '版本编号');
  return db.prepare(`SELECT r.id AS releaseId,r.work_id AS workId,r.library_root_id AS rootId,
      r.rel_path AS relPath,r.exe_rel AS exe,lr.path AS rootPath
    FROM release r JOIN library_root lr ON lr.id=r.library_root_id WHERE r.id=?`).get(releaseId) ?? null;
}

// Update only the location columns. Callers own the surrounding transaction.
export function updateReleaseLocation(db, releaseId, rootId, relPath, { updatedAt = null } = {}) {
  requireId(releaseId, '版本编号');
  requireId(rootId, '库根编号');
  const safe = safeRelativePath(relPath);
  if (!safe) throw new Error('版本相对路径不合法');
  const info = updatedAt
    ? db.prepare('UPDATE release SET library_root_id=?,rel_path=?,updated_at=? WHERE id=?').run(rootId, safe, updatedAt, releaseId)
    : db.prepare('UPDATE release SET library_root_id=?,rel_path=? WHERE id=?').run(rootId, safe, releaseId);
  if (info.changes !== 1) throw new Error('版本行已不存在或位置未变化');
  return { releaseId, rootId, relPath: safe };
}

export function ensureLibraryRoot(db, path) {
  if (typeof path !== 'string' || !/^[a-z]:[\\/]/i.test(path)) throw new Error('目标库根必须是盘符绝对路径');
  const rows = db.prepare('SELECT id,path,mode FROM library_root').all();
  const found = rows.find((row) => canonPath(row.path) === canonPath(path));
  if (found) {
    if (found.mode !== 'absolute') throw new Error('目标库根已存在但不是绝对路径模式');
    return Number(found.id);
  }
  const label = win32.basename(path) || path;
  const info = db.prepare("INSERT INTO library_root(label,path,mode,is_default) VALUES (?,?,'absolute',0)").run(label, path);
  return Number(info.lastInsertRowid);
}

// Insert a release and its associated rows for a directory that already exists.
// The caller must provide an existing work; transfer must never create a new work.
export function insertReleaseForExistingDirectory(db, {
  workId, rootId, relPath, category = 'Translated', engine = 'unknown', sizeBytes = null,
  exe = null, hasFullSave = false, launchFiles = [], translationResources = [], saveLocations = [],
  innerPrefix = '',
} = {}) {
  requireId(workId, '作品编号');
  requireId(rootId, '库根编号');
  const safe = safeRelativePath(relPath);
  if (!safe) throw new Error('版本相对路径不合法');
  const releaseId = Number(db.prepare(`INSERT INTO release(work_id,library_root_id,rel_path,category,engine,size_bytes,exe_rel,has_fullsave)
    VALUES (?,?,?,?,?,?,?,?)`).run(workId, rootId, safe, category, engine, sizeBytes, exe || null,
    Number(Boolean(hasFullSave))).lastInsertRowid);
  if (exe) db.prepare('INSERT INTO install(release_id,exe_rel) VALUES (?,?)').run(releaseId, exe);
  const launches = Array.isArray(launchFiles) && launchFiles.length
    ? launchFiles
    : exe ? [{ rel: exe, kind: 'exe' }] : [];
  launches.forEach((entry, index) => {
    if (!entry || typeof entry.rel !== 'string' || !entry.rel) return;
    const rel = RELEASE_RELATIVE(innerPrefix, entry.rel);
    const chosen = entry.chosen === true || (entry.chosen === undefined && entry.rel === exe);
    db.prepare('INSERT OR IGNORE INTO release_launch(release_id,rel_path,kind,sort,chosen) VALUES (?,?,?,?,?)')
      .run(releaseId, rel, entry.kind ?? 'exe', index, Number(chosen));
  });
  for (const entry of Array.isArray(translationResources) ? translationResources : []) {
    if (!entry || typeof entry.rel !== 'string' || !entry.rel) continue;
    db.prepare('INSERT OR IGNORE INTO translation(release_id,kind,rel_path) VALUES (?,?,?)')
      .run(releaseId, entry.kind ?? 'other', RELEASE_RELATIVE(innerPrefix, entry.rel));
  }
  for (const entry of Array.isArray(saveLocations) ? saveLocations : []) {
    if (!entry || typeof entry.path !== 'string' || !entry.path) continue;
    const path = entry.target === 'in_game' ? RELEASE_RELATIVE(innerPrefix, entry.path) : entry.path;
    db.prepare('INSERT OR IGNORE INTO save_location(release_id,kind,path,detected_by) VALUES (?,?,?,?)')
      .run(releaseId, entry.kind ?? 'custom', path, entry.detectedBy ?? 'engine_rule');
  }
  return { releaseId, workId, rootId, relPath: safe };
}

export function copyReleaseRelations(db, sourceReleaseId, targetReleaseId) {
  requireId(sourceReleaseId, '源版本编号');
  requireId(targetReleaseId, '目标版本编号');
  db.prepare(`INSERT OR IGNORE INTO install(release_id,exe_rel,ascii_path,launch_args,locale,loader_kind)
    SELECT ?,exe_rel,ascii_path,launch_args,locale,loader_kind FROM install WHERE release_id=?`)
    .run(targetReleaseId, sourceReleaseId);
  db.prepare(`INSERT OR IGNORE INTO release_launch(release_id,rel_path,kind,sort,chosen)
    SELECT ?,rel_path,kind,sort,chosen FROM release_launch WHERE release_id=?`)
    .run(targetReleaseId, sourceReleaseId);
  db.prepare(`INSERT OR IGNORE INTO translation(release_id,kind,rel_path,note)
    SELECT ?,kind,rel_path,note FROM translation WHERE release_id=?`)
    .run(targetReleaseId, sourceReleaseId);
  db.prepare(`INSERT OR IGNORE INTO save_location(release_id,kind,path,detected_by)
    SELECT ?,kind,path,detected_by FROM save_location WHERE release_id=?`)
    .run(targetReleaseId, sourceReleaseId);
  return { targetReleaseId };
}

// Read-only overview counters. Duplicate detection stays in duplicate-detect.mjs
// (P4); P0 deliberately reports it as unavailable instead of running an O(n²) scan.
export function migrationSummary(db) {
  const roots = Number(db.prepare('SELECT count(*) AS count FROM library_root').get()?.count ?? 0);
  const works = Number(db.prepare(`SELECT count(DISTINCT r.work_id) AS count FROM release r
    JOIN work w ON w.id=r.work_id
    WHERE NOT EXISTS (SELECT 1 FROM release_trash t WHERE t.release_id=r.id AND t.restored_at IS NULL)`).get()?.count ?? 0);
  const singleRootWorks = Number(db.prepare(`SELECT count(*) AS count FROM (
    SELECT r.work_id FROM release r
    WHERE NOT EXISTS (SELECT 1 FROM release_trash t WHERE t.release_id=r.id AND t.restored_at IS NULL)
    GROUP BY r.work_id HAVING count(DISTINCT r.library_root_id)=1)`).get()?.count ?? 0);
  let duplicates = null;
  try { duplicates = Number(detectDuplicates(db).totalGroups); } catch { duplicates = null; }
  const last = db.prepare(`SELECT kind,id,label,createdAt FROM (
      SELECT 'migration' AS kind,id,op AS label,created_at AS createdAt FROM migration_log
      UNION ALL SELECT 'transfer',id,mode,created_at FROM transfer_log
      UNION ALL SELECT 'merge',id,'merge',created_at FROM merge_log
    ) ORDER BY createdAt DESC,id DESC LIMIT 1`).get() ?? null;
  const lastCatalogSavedAt = db.prepare("SELECT max(value) AS at FROM app_state WHERE key LIKE 'catalog.last.%'").get()?.at ?? null;
  const syncLast = db.prepare("SELECT max(value) AS at FROM app_state WHERE key LIKE 'sync.last.%'").get()?.at ?? null;
  const syncConflicts = Number(db.prepare('SELECT count(*) AS count FROM sync_conflict WHERE resolved_at IS NULL').get()?.count ?? 0);
  return {
    roots, works, singleRootWorks, duplicates,
    lastOperation: last ? { kind: last.kind, id: last.id, op: last.label, label: last.label, createdAt: last.createdAt } : null,
    lastCatalogSavedAt,
    syncStatus: { lastSyncAt: syncLast, conflicts: syncConflicts,
      label: syncLast ? `已同步${syncConflicts ? ` · ${syncConflicts} 个冲突` : ''}` : syncConflicts ? `${syncConflicts} 个冲突` : '尚未同步' },
  };
}

// P1 read-only coverage: works × roots, with an optional source/target pair.
// The pair defaults to the first two registered roots; one root is allowed.
export function libraryCoverage(db, { sourceRootId = null, targetRootId = null } = {}) {
  const roots = db.prepare('SELECT id,label,path,online FROM library_root ORDER BY is_default DESC,id').all()
    .map((root) => ({ ...root, online: Boolean(root.online) }));
  const valid = (id) => Number.isSafeInteger(id) && roots.some((root) => root.id === id);
  const source = valid(sourceRootId) ? sourceRootId : roots[0]?.id ?? null;
  const target = valid(targetRootId) ? targetRootId : roots.find((root) => root.id !== source)?.id ?? null;
  const rows = db.prepare(`SELECT w.id AS workId,w.display_name AS displayName,w.title_jp AS titleJp,w.rj_code AS rj,
      r.id AS releaseId,r.rel_path AS relPath,lr.id AS rootId,lr.label AS rootLabel,lr.path AS rootPath,lr.online
    FROM work w JOIN release r ON r.work_id=w.id JOIN library_root lr ON lr.id=r.library_root_id
    WHERE NOT EXISTS (SELECT 1 FROM release_trash t WHERE t.release_id=r.id AND t.restored_at IS NULL)
    ORDER BY w.id,lr.id,r.id`).all();
  const works = new Map();
  for (const row of rows) {
    if (!works.has(row.workId)) works.set(row.workId, {
      workId: row.workId, displayName: row.displayName, titleJp: row.titleJp, rj: row.rj,
      roots: [], releaseLocations: [], sourceReleases: 0, targetReleases: 0,
    });
    const item = works.get(row.workId);
    let root = item.roots.find((entry) => entry.rootId === row.rootId);
    if (!root) {
      root = { rootId: row.rootId, rootLabel: row.rootLabel, rootPath: row.rootPath, online: Boolean(row.online), releases: 0 };
      item.roots.push(root);
    }
    root.releases += 1;
    if (row.rootId === source) item.sourceReleases += 1;
    if (row.rootId === target) item.targetReleases += 1;
    item.releaseLocations.push({ releaseId: row.releaseId, relPath: row.relPath,
      rootId: row.rootId, rootLabel: row.rootLabel, rootPath: row.rootPath, online: Boolean(row.online) });
  }
  const items = [...works.values()].map((item) => {
    const presence = !source ? 'none'
      : !target ? (item.sourceReleases > 0 ? 'sourceOnly' : 'other')
        : item.sourceReleases > 0 && item.targetReleases > 0 ? 'both'
          : item.sourceReleases > 0 ? 'sourceOnly'
            : item.targetReleases > 0 ? 'targetOnly' : 'other';
    return { ...item, presence };
  }).sort((left, right) => left.workId - right.workId);
  const summary = {
    works: items.length,
    both: items.filter((item) => item.presence === 'both').length,
    sourceOnly: items.filter((item) => item.presence === 'sourceOnly').length,
    targetOnly: items.filter((item) => item.presence === 'targetOnly').length,
    other: items.filter((item) => item.presence === 'other').length,
  };
  return { roots, sourceRootId: source, targetRootId: target, items, summary };
}

export function listLibraryDistribution(db, { sourceRootId = null, targetRootId = null } = {}) {
  const params = [];
  const filters = [];
  if (sourceRootId != null) { filters.push('lr.id=?'); params.push(sourceRootId); }
  if (targetRootId != null) { filters.push('lr.id=?'); params.push(targetRootId); }
  const rows = db.prepare(`SELECT w.id AS workId,w.display_name AS displayName,w.title_jp AS titleJp,
      w.rj_code AS rj,lr.id AS rootId,lr.path AS rootPath,lr.label AS rootLabel,lr.online AS online,
      COUNT(r.id) AS releases
    FROM work w
    JOIN release r ON r.work_id=w.id
    JOIN library_root lr ON lr.id=r.library_root_id
    WHERE NOT EXISTS (SELECT 1 FROM release_trash t WHERE t.release_id=r.id AND t.restored_at IS NULL)
      ${filters.length ? `AND ${filters.join(' AND ')}` : ''}
    GROUP BY w.id,lr.id ORDER BY w.id,lr.id`).all(...params);
  const byWork = new Map();
  for (const row of rows) {
    if (!byWork.has(row.workId)) byWork.set(row.workId, {
      workId: row.workId, displayName: row.displayName, titleJp: row.titleJp, rj: row.rj, roots: [],
    });
    byWork.get(row.workId).roots.push({ ...row });
  }
  return [...byWork.values()];
}
