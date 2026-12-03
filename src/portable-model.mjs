// portable-model.mjs —— 库信息（catalog）的可移植模型与字段合并规则。
//
// 只处理数据库字段：不移动文件、不复制封面、不覆盖非空字段。
import { randomUUID } from 'node:crypto';
import { normalizeTitle } from './duplicate-detect.mjs';

export const CATALOG_SCHEMA = 'buttercoding/catalog@1';

export const WORK_FIELDS = [
  'display_name', 'title_jp', 'title_cn_raw', 'alias', 'description', 'description_source',
  'circle', 'release_date', 'rj_code', 'cover_path', 'cover_source', 'cover_origin', 'note',
  'content_type', 'favorite', 'rating', 'manual_order', 'series_id', 'chapter_no', 'chapter_label',
  'manual_cover_name', 'manual_detail_name',
];

export const RELEASE_FIELDS = [
  'rel_path', 'category', 'engine', 'size_bytes', 'exe_rel', 'has_fullsave', 'platform',
  'translation_status_id', 'launch_args', 'launch_workdir_rel',
];

const idOk = (value) => Number.isSafeInteger(value) && value > 0;
const nonEmpty = (value) => value !== null && value !== undefined && String(value).trim() !== '';

export function ensurePortableIds(db) {
  const changed = { works: 0, releases: 0 };
  const works = db.prepare("SELECT id FROM work WHERE portable_id IS NULL OR portable_id=''").all();
  for (const work of works) {
    db.prepare('UPDATE work SET portable_id=? WHERE id=? AND (portable_id IS NULL OR portable_id=?)')
      .run(randomUUID(), work.id, '');
    changed.works += 1;
  }
  const releases = db.prepare("SELECT id FROM release WHERE portable_id IS NULL OR portable_id=''").all();
  for (const release of releases) {
    db.prepare('UPDATE release SET portable_id=? WHERE id=? AND (portable_id IS NULL OR portable_id=?)')
      .run(randomUUID(), release.id, '');
    changed.releases += 1;
  }
  return changed;
}

export function ensureCatalogId(db, rootId) {
  const root = db.prepare('SELECT id,catalog_id AS catalogId FROM library_root WHERE id=?').get(rootId);
  if (!root) throw new Error('库根不存在或已变动');
  if (root.catalogId) return root.catalogId;
  const catalogId = randomUUID();
  db.prepare('UPDATE library_root SET catalog_id=? WHERE id=?').run(catalogId, rootId);
  return catalogId;
}

export function buildPortableCatalog(db, { rootId, now = new Date() } = {}) {
  if (!idOk(rootId)) throw new Error('库根编号无效');
  const root = db.prepare('SELECT id,label,path,catalog_id AS catalogId FROM library_root WHERE id=?').get(rootId);
  if (!root) throw new Error('库根不存在或已变动');
  const catalogId = root.catalogId || ensureCatalogId(db, rootId);
  ensurePortableIds(db);
  const rows = db.prepare(`SELECT r.id AS releaseId,r.work_id AS workId,r.portable_id AS releasePortableId,
      r.rel_path,r.category,r.engine,r.size_bytes,r.exe_rel,r.has_fullsave,r.platform,
      r.translation_status_id,r.launch_args,r.launch_workdir_rel,
      w.portable_id AS workPortableId,${WORK_FIELDS.map((field) => `w.${field} AS w_${field}`).join(',')}
    FROM release r JOIN work w ON w.id=r.work_id
    WHERE r.library_root_id=? AND NOT EXISTS (SELECT 1 FROM release_trash t WHERE t.release_id=r.id AND t.restored_at IS NULL)
    ORDER BY r.id`).all(rootId);
  const works = new Map();
  const releases = [];
  for (const row of rows) {
    if (!works.has(row.workId)) {
      const work = { portableId: row.workPortableId, releases: [] };
      for (const field of WORK_FIELDS) work[field] = row[`w_${field}`];
      works.set(row.workId, work);
    }
    const release = { portableId: row.releasePortableId, workPortableId: row.workPortableId };
    for (const field of RELEASE_FIELDS) release[field] = row[field];
    works.get(row.workId).releases.push(release);
    releases.push(release);
  }
  return {
    schema: CATALOG_SCHEMA,
    catalogId,
    generatedAt: now.toISOString(),
    root: { label: root.label, catalogId },
    works: [...works.values()],
    releases,
  };
}

function workSignature(work) {
  return new Set([work.display_name, work.title_jp, work.title_cn_raw, work.alias]
    .filter((value) => typeof value === 'string' && value.trim()).map(normalizeTitle).filter(Boolean));
}

function findWork(db, targetRootId, work, allWorks) {
  if (work.portableId) {
    const byPortable = db.prepare('SELECT id FROM work WHERE portable_id=?').get(work.portableId);
    if (byPortable) return { workId: byPortable.id, method: 'portableId' };
  }
  // Same relative path inside the target root.
  for (const release of work.releases ?? []) {
    const byPath = db.prepare(`SELECT r.work_id AS workId FROM release r
      WHERE r.library_root_id=? AND r.rel_path=? AND NOT EXISTS (SELECT 1 FROM release_trash t WHERE t.release_id=r.id AND t.restored_at IS NULL)`)
      .get(targetRootId, release.rel_path);
    if (byPath) return { workId: byPath.workId, method: 'relPath' };
  }
  if (work.rj_code) {
    const byRj = db.prepare('SELECT id FROM work WHERE rj_code=?').get(work.rj_code);
    if (byRj) return { workId: byRj.id, method: 'rj' };
  }
  const signatures = workSignature(work);
  for (const candidate of allWorks) {
    if ([...workSignature(candidate)].some((key) => signatures.has(key))) {
      return { workId: candidate.id, method: 'title' };
    }
  }
  return { workId: null, method: 'new' };
}

export function planCatalogMerge(db, { rootId, catalog } = {}) {
  if (!idOk(rootId)) throw new Error('库根编号无效');
  if (!catalog || catalog.schema !== CATALOG_SCHEMA) throw new Error('库信息版本不支持');
  const root = db.prepare('SELECT id,path,online FROM library_root WHERE id=?').get(rootId);
  if (!root) throw new Error('库根不存在或已变动');
  if (!root.online) throw new Error('库根处于离线状态');
  const allWorks = db.prepare('SELECT * FROM work ORDER BY id').all();
  const works = [];
  const conflicts = [];
  for (const remote of Array.isArray(catalog.works) ? catalog.works : []) {
    if (!remote || typeof remote !== 'object') continue;
    const match = findWork(db, rootId, remote, allWorks);
    if (!match.workId) {
      const releases = (Array.isArray(remote.releases) ? remote.releases : [])
        .filter((entry) => entry && typeof entry.rel_path === 'string')
        .map((entry) => {
          const portable = entry.portableId
            ? db.prepare('SELECT id FROM release WHERE portable_id=?').get(entry.portableId) : null;
          return { action: portable ? 'exists' : 'create', remote: entry, releaseId: portable?.id ?? null };
        });
      works.push({ action: 'create', method: 'new', remote, portableId: remote.portableId ?? null,
        fills: Object.fromEntries(WORK_FIELDS.filter((field) => nonEmpty(remote[field])).map((field) => [field, remote[field]])),
        releases });
      continue;
    }
    const local = allWorks.find((work) => work.id === match.workId);
    const fills = {};
    for (const field of WORK_FIELDS) {
      const remoteValue = remote[field];
      if (!nonEmpty(remoteValue)) continue;
      if (!nonEmpty(local[field])) fills[field] = remoteValue;
      else if (String(local[field]) !== String(remoteValue)) {
        conflicts.push({ workId: local.id, field, localValue: local[field], remoteValue });
      }
    }
    const releases = [];
    for (const remoteRelease of Array.isArray(remote.releases) ? remote.releases : []) {
      if (!remoteRelease || typeof remoteRelease !== 'object' || typeof remoteRelease.rel_path !== 'string') continue;
      const existing = db.prepare(`SELECT id FROM release WHERE library_root_id=? AND rel_path=?
        AND NOT EXISTS (SELECT 1 FROM release_trash t WHERE t.release_id=release.id AND t.restored_at IS NULL)`)
        .get(rootId, remoteRelease.rel_path);
      const portable = remoteRelease.portableId
        ? db.prepare('SELECT id FROM release WHERE portable_id=?').get(remoteRelease.portableId) : null;
      releases.push({ action: existing || portable ? 'exists' : 'create', remote: remoteRelease,
        releaseId: existing?.id ?? portable?.id ?? null });
    }
    works.push({ action: 'merge', method: match.method, workId: match.workId, fills, releases });
  }
  return {
    rootId, catalogId: catalog.catalogId ?? null, generatedAt: catalog.generatedAt ?? null,
    remoteWorks: Array.isArray(catalog.works) ? catalog.works.length : 0,
    remoteReleases: Array.isArray(catalog.releases) ? catalog.releases.length : 0,
    works, conflicts,
  };
}

// Apply only the planned empty-field fills and missing works/releases. Existing
// non-empty values are never overwritten; conflicts are returned to the caller.
export function applyCatalogMerge(db, { rootId, catalog } = {}) {
  const plan = planCatalogMerge(db, { rootId, catalog });
  const result = { createdWorks: 0, mergedWorks: 0, createdReleases: 0, fields: 0, conflicts: plan.conflicts };
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const entry of plan.works) {
      let workId = entry.workId;
      if (entry.action === 'create') {
        const remote = entry.remote;
        workId = Number(db.prepare(`INSERT INTO work(display_name,portable_id) VALUES (?,?)`)
          .run(remote.display_name || remote.title_jp || '未命名作品', remote.portableId ?? randomUUID()).lastInsertRowid);
        const fields = Object.keys(entry.fills ?? {});
        if (fields.length) {
          db.prepare(`UPDATE work SET ${fields.map((field) => `${field}=?`).join(',')},updated_at=datetime('now','localtime') WHERE id=?`)
            .run(...fields.map((field) => entry.fills[field]), workId);
          result.fields += fields.length;
        }
        result.createdWorks += 1;
      } else if (entry.action === 'merge') {
        const sets = Object.keys(entry.fills);
        if (sets.length) {
          db.prepare(`UPDATE work SET ${sets.map((field) => `${field}=?`).join(',')},updated_at=datetime('now','localtime') WHERE id=?`)
            .run(...sets.map((field) => entry.fills[field]), workId);
          result.fields += sets.length;
        }
        result.mergedWorks += 1;
      }
      for (const release of entry.releases ?? []) {
        if (release.action !== 'create') continue;
        const remote = release.remote;
        const info = db.prepare(`INSERT INTO release(work_id,library_root_id,rel_path,category,engine,size_bytes,exe_rel,has_fullsave,portable_id)
          VALUES (?,?,?,?,?,?,?,?,?)`).run(workId, rootId, remote.rel_path, remote.category || 'Translated',
          remote.engine || 'unknown', remote.size_bytes ?? null, remote.exe_rel ?? null,
          Number(Boolean(remote.has_fullsave)), remote.portableId ?? randomUUID());
        result.createdReleases += 1;
        if (remote.exe_rel) db.prepare('INSERT OR IGNORE INTO install(release_id,exe_rel) VALUES (?,?)')
          .run(Number(info.lastInsertRowid), remote.exe_rel);
      }
    }
    db.exec('COMMIT');
    return { ...result, plan };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
