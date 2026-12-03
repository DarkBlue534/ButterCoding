// library-merge.mjs —— P4 库合并：读取另一个 library.db / catalog，匹配并软合并 work。
//
// 不复制源库表、不 ATTACH；只打开源库只读。合并使用 work.merged_into_id 软标记，
// 不用 version-merge.mergeWorks（它会删除源 work）。
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { normalizeTitle } from './duplicate-detect.mjs';
import { WORK_FIELDS } from './portable-model.mjs';
import { readCatalogFromRoot } from './portable-catalog.mjs';
import { backupLibrary } from './backup.mjs';

const MAX_SOURCE_WORKS = 50000;
const FIELD_LABELS = new Map([
  ['display_name', '名称'], ['title_jp', '日文名'], ['title_cn_raw', '中文名'], ['alias', '别名'],
  ['description', '简介'], ['circle', '社团'], ['release_date', '发售日'], ['rj_code', 'RJ'],
  ['cover_path', '封面'], ['favorite', '收藏'], ['series_id', '系列'], ['note', '备注'],
]);
const SMART_FIELDS = ['display_name', 'title_jp', 'title_cn_raw', 'alias', 'description', 'circle',
  'release_date', 'rj_code', 'cover_path', 'favorite', 'series_id', 'note'];

export class MergeError extends Error {
  constructor(message, status = 400, code = 'MERGE_INVALID', extra = {}) {
    super(message);
    this.name = 'MergeError';
    this.status = status;
    this.code = code;
    Object.assign(this, extra);
  }
}
const fail = (message, code = 'MERGE_INVALID', extra = {}) => { throw new MergeError(message, 400, code, extra); };
const idOk = (value) => Number.isSafeInteger(value) && value > 0;
const nonEmpty = (value) => value !== null && value !== undefined && String(value).trim() !== '';
const text = (value) => (typeof value === 'string' ? value.trim() : '');
const norm = (value) => normalizeTitle(value);

function sourceDb(path) {
  if (typeof path !== 'string' || !path.trim()) fail('请选择源库文件或库根', 'MERGE_SOURCE_REQUIRED');
  const resolved = resolve(path.trim());
  const stat = lstatSync(resolved, { throwIfNoEntry: false });
  if (!stat) fail(`源库不存在：${resolved}`, 'MERGE_SOURCE_MISSING');
  if (stat.isSymbolicLink() || !stat.isFile()) fail('源库必须是普通 .db 文件', 'MERGE_SOURCE_UNSAFE');
  let db;
  try { db = new DatabaseSync(resolved, { readOnly: true }); }
  catch (error) { fail(`无法只读打开源库：${error?.message || error}`, 'MERGE_SOURCE_OPEN'); }
  return { db, path: resolved };
}

function readSourceDb(path) {
  const { db, path: sourcePath } = sourceDb(path);
  try {
    const works = db.prepare(`SELECT w.id,w.portable_id AS portableId,w.display_name AS displayName,
        w.title_jp AS titleJp,w.title_cn_raw AS titleCn,w.alias,w.description,w.circle,w.release_date AS releaseDate,
        w.rj_code AS rj,w.cover_path AS coverPath,w.favorite,w.note
      FROM work w WHERE w.merged_into_id IS NULL
      AND EXISTS (SELECT 1 FROM release r WHERE r.work_id=w.id AND NOT EXISTS (
        SELECT 1 FROM release_trash t WHERE t.release_id=r.id AND t.restored_at IS NULL))
      ORDER BY w.id`).all();
    if (works.length > MAX_SOURCE_WORKS) fail('源库作品过多', 'MERGE_SOURCE_TOO_LARGE');
    const releases = db.prepare(`SELECT r.id,r.work_id AS workId,r.portable_id AS portableId,r.rel_path AS relPath,
        r.engine,r.category,r.size_bytes AS sizeBytes,r.exe_rel AS exeRel,r.has_fullsave AS hasFullSave,
        lr.label AS rootLabel,lr.path AS rootPath
      FROM release r JOIN library_root lr ON lr.id=r.library_root_id
      WHERE NOT EXISTS (SELECT 1 FROM release_trash t WHERE t.release_id=r.id AND t.restored_at IS NULL)
      ORDER BY r.work_id,r.id`).all();
    return { kind: 'db', path: sourcePath, works: works.map((work) => ({ ...work,
      display_name: work.displayName, title_jp: work.titleJp, title_cn_raw: work.titleCn,
      rj_code: work.rj, cover_path: work.coverPath, release_date: work.releaseDate,
      releases: releases.filter((release) => release.workId === work.id).map((release) => ({ ...release })) })) };
  } finally {
    try { db.close(); } catch { /* read-only close */ }
  }
}

function readSourceCatalog(path) {
  const resolved = resolve(path.trim());
  const stat = lstatSync(resolved, { throwIfNoEntry: false });
  if (!stat) fail(`源目录不存在：${resolved}`, 'MERGE_SOURCE_MISSING');
  const rootPath = stat.isDirectory() ? resolved : dirname(resolved);
  const found = readCatalogFromRoot(rootPath);
  if (!found) fail('该目录下没有 _ButterCoding\\catalog.json', 'MERGE_CATALOG_MISSING');
  return { kind: 'catalog', path: rootPath, catalog: found.catalog,
    works: found.catalog.works.map((work, index) => ({ ...work, sourceWorkId: -(index + 1),
      displayName: work.display_name, titleJp: work.title_jp, titleCn: work.title_cn_raw, rj: work.rj_code,
      releases: (work.releases ?? []).map((release) => ({ ...release })) })) };
}

export function readMergeSource(path) {
  const stat = lstatSync(resolve(String(path ?? '').trim()), { throwIfNoEntry: false });
  if (!stat) fail('源路径不存在', 'MERGE_SOURCE_MISSING');
  if (stat.isDirectory()) return readSourceCatalog(path);
  if (!/\.db$/i.test(path)) fail('源文件必须是 .db 或库信息目录', 'MERGE_SOURCE_INVALID');
  return readSourceDb(path);
}

function localIndex(db) {
  const works = db.prepare(`SELECT w.*, (SELECT count(*) FROM release r WHERE r.work_id=w.id
      AND NOT EXISTS (SELECT 1 FROM release_trash t WHERE t.release_id=r.id AND t.restored_at IS NULL)) AS releaseCount
    FROM work w WHERE w.merged_into_id IS NULL`).all();
  const releases = db.prepare(`SELECT r.id,r.work_id AS workId,r.portable_id AS portableId,r.rel_path AS relPath,
      r.engine,r.size_bytes AS sizeBytes,lr.path AS rootPath,lr.label AS rootLabel
    FROM release r JOIN library_root lr ON lr.id=r.library_root_id
    WHERE NOT EXISTS (SELECT 1 FROM release_trash t WHERE t.release_id=r.id AND t.restored_at IS NULL)`).all();
  return { works, releases };
}

function titleSet(work) {
  return new Set([work.displayName, work.titleJp, work.titleCn, work.alias]
    .map(norm).filter(Boolean));
}

function similarity(a, b) {
  const left = new Set(norm(a).split(/\s+/).filter(Boolean));
  const right = new Set(norm(b).split(/\s+/).filter(Boolean));
  if (!left.size || !right.size) return 0;
  const common = [...left].filter((value) => right.has(value)).length;
  return common / Math.max(left.size, right.size);
}

function matchWork(index, source) {
  const local = index.works;
  if (source.portableId) {
    const byPortable = local.find((work) => work.portable_id === source.portableId);
    if (byPortable) return { work: byPortable, tier: 'A', reasons: ['portableId'] };
  }
  const sourceRj = norm(source.rj);
  const localReleases = index.releases;
  const pathMatches = [];
  for (const release of source.releases ?? []) {
    const hit = localReleases.find((candidate) => norm(candidate.relPath) === norm(release.relPath));
    if (hit) pathMatches.push(hit.workId);
  }
  if (pathMatches.length) {
    const work = local.find((entry) => entry.id === pathMatches[0]);
    if (work) {
      if (sourceRj && norm(work.rj_code) && sourceRj !== norm(work.rj_code)) return { work: null, tier: 'conflict', reasons: ['rj-conflict', 'relPath'] };
      return { work, tier: 'A', reasons: ['relPath'] };
    }
  }
  const rjMatch = sourceRj ? local.find((work) => norm(work.rj_code) === sourceRj) : null;
  if (rjMatch) {
    return { work: rjMatch, tier: 'A', reasons: ['rj'] };
  }
  if (sourceRj && local.some((work) => norm(work.rj_code) && norm(work.rj_code) !== sourceRj)) {
    // Never auto-merge two works with different non-empty RJ; fall through only if a title
    // match is exact and the local candidate has no RJ conflict (checked below).
  }
  const sourceTitles = titleSet(source);
  const exact = local.find((work) => [...titleSet(work)].some((title) => sourceTitles.has(title))
    && !(sourceRj && norm(work.rj_code) && sourceRj !== norm(work.rj_code)));
  if (exact) return { work: exact, tier: 'B', reasons: ['title-exact'] };
  if (source.alias) {
    const aliasMatch = local.find((work) => norm(work.alias) === norm(source.alias)
      && !(sourceRj && norm(work.rj_code) && sourceRj !== norm(work.rj_code)));
    if (aliasMatch) return { work: aliasMatch, tier: 'C', reasons: ['alias'] };
  }
  const chinese = local.find((work) => source.titleCn && work.title_cn_raw && norm(work.title_cn_raw) === norm(source.titleCn)
    && !(sourceRj && norm(work.rj_code) && sourceRj !== norm(work.rj_code)));
  if (chinese) return { work: chinese, tier: 'C', reasons: ['chinese-title'] };
  let best = null;
  for (const work of local) {
    if (sourceRj && norm(work.rj_code) && sourceRj !== norm(work.rj_code)) continue;
    const score = similarity(source.displayName, work.display_name);
    if (!best || score > best.score) best = { work, score };
  }
  if (best && best.score >= 0.72) return { work: best.work, tier: 'D', reasons: ['similar-title', Number(best.score.toFixed(3))] };
  return { work: null, tier: 'unmatched', reasons: [] };
}

function fieldDiff(target, source) {
  const fields = [];
  for (const key of SMART_FIELDS) {
    const left = target[key];
    const right = source[key];
    const label = FIELD_LABELS.get(key) ?? key;
    if (nonEmpty(left) && nonEmpty(right) && String(left) !== String(right)) fields.push({ field: key, label, local: left, remote: right, state: 'conflict' });
    else if (!nonEmpty(left) && nonEmpty(right)) fields.push({ field: key, label, local: left, remote: right, state: 'fill' });
    else if (nonEmpty(left) && !nonEmpty(right)) fields.push({ field: key, label, local: left, remote: null, state: 'keep' });
  }
  return fields;
}

export function previewLibraryMerge(db, { sourcePath } = {}) {
  const source = readMergeSource(sourcePath);
  const index = localIndex(db);
  const clusters = [];
  for (const work of source.works) {
    const match = matchWork(index, work);
    const target = match.work;
    clusters.push({
      clusterId: `${source.kind}:${work.id ?? work.sourceWorkId}:${target?.id ?? 'unmatched'}`,
      sourceKind: source.kind,
      sourceWorkId: work.id ?? work.sourceWorkId,
      source: { displayName: work.displayName ?? work.display_name, titleJp: work.titleJp ?? work.title_jp,
        rj: work.rj ?? work.rj_code, circle: work.circle, releaseCount: work.releases.length },
      target: target ? { workId: target.id, displayName: target.display_name, titleJp: target.title_jp,
        rj: target.rj_code, circle: target.circle, releaseCount: target.releaseCount } : null,
      tier: match.tier, reasons: match.reasons,
      canMerge: Boolean(target) && match.tier !== 'conflict',
      fields: target ? fieldDiff(target, work) : [],
      releases: work.releases.map((release) => ({ ...release, targetWorkId: target?.id ?? null })),
    });
  }
  return { sourcePath: source.path, sourceKind: source.kind,
    works: source.works.length, clusters,
    summary: { total: clusters.length, A: clusters.filter((c) => c.tier === 'A').length,
      B: clusters.filter((c) => c.tier === 'B').length, C: clusters.filter((c) => c.tier === 'C').length,
      D: clusters.filter((c) => c.tier === 'D').length,
      unmatched: clusters.filter((c) => c.tier === 'unmatched').length,
      conflicts: clusters.filter((c) => c.tier === 'conflict').length } };
}

function canonPath(value) {
  return String(value ?? '').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
}

function importSourceWork(db, remote, sourceKey) {
  const portableId = remote.portableId ?? createHash('sha256').update(String(sourceKey)).digest('hex');
  if (portableId) {
    const existing = db.prepare('SELECT * FROM work WHERE portable_id=?').get(portableId);
    if (existing) return { row: existing, created: false };
  }
  const id = Number(db.prepare('INSERT INTO work(display_name,portable_id) VALUES (?,?)')
    .run(remote.display_name || remote.displayName || remote.title_jp || '未命名作品',
      portableId).lastInsertRowid);
  const fields = WORK_FIELDS.filter((field) => field !== 'rj_code' && nonEmpty(remote[field]) && field !== 'display_name');
  if (fields.length) {
    db.prepare(`UPDATE work SET ${fields.map((field) => `${field}=?`).join(',')},updated_at=datetime('now','localtime') WHERE id=?`)
      .run(...fields.map((field) => remote[field]), id);
  }
  return { row: db.prepare('SELECT * FROM work WHERE id=?').get(id), created: true };
}

function importSourceReleases(db, remote, sourceWorkId) {
  const imported = [];
  const skipped = [];
  for (const release of remote.releases ?? []) {
    if (!release.relPath) { skipped.push({ release, reason: '缺少相对路径' }); continue; }
    const root = release.rootPath
      ? db.prepare('SELECT id,path FROM library_root').all().find((entry) => canonPath(entry.path) === canonPath(release.rootPath))
      : null;
    if (!root) { skipped.push({ release, reason: '本机没有对应库根' }); continue; }
    const existing = db.prepare(`SELECT id FROM release WHERE library_root_id=? AND rel_path=?
      AND NOT EXISTS (SELECT 1 FROM release_trash t WHERE t.release_id=release.id AND t.restored_at IS NULL)`)
      .get(root.id, release.relPath);
    if (existing) { skipped.push({ release, reason: '本机已有同路径版本' }); continue; }
    const duplicatePortable = release.portableId
      ? db.prepare('SELECT id FROM release WHERE portable_id=?').get(release.portableId) : null;
    if (duplicatePortable) { skipped.push({ release, reason: '本机已有同可移植编号版本' }); continue; }
    const created = db.prepare(`INSERT INTO release(work_id,library_root_id,rel_path,engine,category,size_bytes,exe_rel,has_fullsave,portable_id)
      VALUES (?,?,?,?,?,?,?,?,?)`).run(sourceWorkId, root.id, release.relPath, release.engine || 'unknown',
      release.category || 'Translated', release.sizeBytes ?? null, release.exeRel ?? null,
      Number(Boolean(release.hasFullSave)), release.portableId ?? randomUUID());
    imported.push(Number(created.lastInsertRowid));
  }
  return { imported, skipped };
}


function mergeFields(target, source) {
  const next = {};
  for (const key of SMART_FIELDS) {
    if (!nonEmpty(target[key]) && nonEmpty(source[key])) next[key] = source[key];
  }
  const aliases = [...new Set([target.alias, source.alias].flatMap((value) => String(value ?? '').split(/[\/、,，|]/u).map((part) => part.trim()).filter(Boolean)))];
  if (aliases.length) next.alias = aliases.join(' / ');
  if (nonEmpty(source.description) && (!nonEmpty(target.description) || String(source.description).length > String(target.description).length)) {
    next.description = source.description;
  }
  if (target.favorite !== 1 && source.favorite === 1) next.favorite = 1;
  if (!target.series_id && source.series_id) next.series_id = source.series_id;
  return next;
}

export function executeLibraryMerge(db, { sourcePath, decisions, dbPath = null, confirm = false } = {}) {
  if (confirm !== true) fail('合并需要明确确认', 'MERGE_CONFIRM_REQUIRED');
  if (!Array.isArray(decisions) || !decisions.length) fail('至少选择一个要合并的作品');
  if (!dbPath) fail('当前服务没有数据库路径，无法在合并前备份', 'MERGE_BACKUP_UNAVAILABLE', 503);
  const source = readMergeSource(sourcePath);
  const mergeId = `merge-${new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '')}-${randomUUID().slice(0, 8)}`;
  let backup = null;
  try { backup = backupLibrary(dbPath, { outDir: join(dirname(resolve(dbPath)), 'backups', mergeId) }); }
  catch (error) {
    fail(`合并前备份失败：${error?.message || error}`, 'MERGE_BACKUP_FAILED', { status: 500 });
  }
  const results = [];
  const details = [];
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const decision of decisions) {
      const sourceWorkId = Number(decision.sourceWorkId);
      const targetWorkId = Number(decision.targetWorkId);
      if (!idOk(targetWorkId)) { results.push({ status: 'skipped', sourceWorkId, reason: '目标作品无效' }); continue; }
      const target = db.prepare('SELECT * FROM work WHERE id=? AND merged_into_id IS NULL').get(targetWorkId);
      if (!target) { results.push({ status: 'skipped', sourceWorkId, reason: '目标作品不存在' }); continue; }
      const remote = source.works.find((work) => (work.id ?? work.sourceWorkId) === sourceWorkId);
      if (!remote) { results.push({ status: 'skipped', sourceWorkId, reason: '源作品不存在' }); continue; }
      const imported = importSourceWork(db, remote, `${source.kind}:${source.path}:${sourceWorkId}`);
      const sourceRow = imported.row;
      const importedReleases = imported.created ? importSourceReleases(db, remote, sourceRow.id) : { imported: [], skipped: [] };
      if (sourceRow.id === targetWorkId) { results.push({ status: 'skipped', sourceWorkId, reason: '源和目标相同' }); continue; }
      if (sourceRow.merged_into_id) { results.push({ status: 'skipped', sourceWorkId, reason: '源作品已合并' }); continue; }
      const oldSource = Object.fromEntries(WORK_FIELDS.map((field) => [field, sourceRow[field] ?? null]));
      const oldTarget = Object.fromEntries(WORK_FIELDS.map((field) => [field, target[field] ?? null]));
      const fields = mergeFields(target, sourceRow);
      const sets = Object.keys(fields);
      if (sets.length) db.prepare(`UPDATE work SET ${sets.map((field) => `${field}=?`).join(',')},updated_at=datetime('now','localtime') WHERE id=?`)
        .run(...sets.map((field) => fields[field]), targetWorkId);
      db.prepare("INSERT OR IGNORE INTO work_tag(work_id,tag_id) SELECT ?,tag_id FROM work_tag WHERE work_id=?")
        .run(targetWorkId, sourceRow.id);
      db.prepare("INSERT OR IGNORE INTO collection_work(collection_id,work_id,sort_order) SELECT collection_id,?,sort_order FROM collection_work WHERE work_id=?")
        .run(targetWorkId, sourceRow.id);
      const movedReleases = [];
      const releases = db.prepare(`SELECT id FROM release WHERE work_id=? AND NOT EXISTS (
        SELECT 1 FROM release_trash t WHERE t.release_id=release.id AND t.restored_at IS NULL)`).all(sourceRow.id);
      for (const release of releases) {
        const clash = db.prepare(`SELECT 1 FROM release WHERE work_id=? AND portable_id=(SELECT portable_id FROM release WHERE id=?)`)
          .get(targetWorkId, release.id);
        if (clash) continue;
        db.prepare('UPDATE release SET work_id=? WHERE id=?').run(targetWorkId, release.id);
        movedReleases.push(release.id);
      }
      db.prepare("UPDATE work SET merged_into_id=?,updated_at=datetime('now','localtime') WHERE id=?").run(targetWorkId, sourceRow.id);
      const mapping = { sourceWorkId: sourceRow.id, targetWorkId, movedReleases,
        sourceFields: oldSource, targetFields: oldTarget, mergedFields: fields,
        sourceCreated: imported.created, importedReleases: importedReleases.imported,
        importSkipped: importedReleases.skipped.map((entry) => entry.reason) };
      details.push(mapping);
      db.prepare(`INSERT INTO merge_log(merge_id,source_kind,source_ref,target_work_id,mapping_json,field_json,status)
        VALUES (?,?,?,?,?,?,'done')`).run(mergeId, source.kind, source.path, targetWorkId,
        JSON.stringify(mapping), JSON.stringify({ before: oldTarget, after: fields }));
      results.push({ status: 'merged', sourceWorkId: sourceRow.id, targetWorkId, movedReleases: movedReleases.length, sourceCreated: imported.created, importedReleases: importedReleases.imported.length, importSkipped: importedReleases.skipped.length });
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    fail(`合并事务失败，已回滚：${error?.message || error}`, 'MERGE_FAILED', { status: 409 });
  }
  return { mergeId, backup, results, details,
    merged: results.filter((entry) => entry.status === 'merged').length,
    skipped: results.filter((entry) => entry.status === 'skipped').length };
}

export function undoLibraryMerge(db, { mergeId, confirm = false } = {}) {
  if (confirm !== true) fail('撤销合并需要明确确认', 'MERGE_CONFIRM_REQUIRED');
  if (typeof mergeId !== 'string' || !mergeId.trim()) fail('合并批次无效');
  const rows = db.prepare("SELECT * FROM merge_log WHERE merge_id=? AND status='done' ORDER BY id").all(mergeId.trim());
  if (!rows.length) fail('没有可撤销的合并记录', 'MERGE_NOT_FOUND', 404);
  const results = [];
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const row of rows) {
      let mapping;
      try { mapping = JSON.parse(row.mapping_json); } catch { mapping = null; }
      if (!mapping) { results.push({ status: 'skipped', logId: row.id }); continue; }
      const target = db.prepare('SELECT * FROM work WHERE id=?').get(row.target_work_id);
      if (!target) { results.push({ status: 'skipped', logId: row.id, reason: '目标已不存在' }); continue; }
      const source = db.prepare('SELECT * FROM work WHERE id=?').get(mapping.sourceWorkId);
      if (mapping.sourceCreated) {
        // The merge imported this source work and its releases. Undo removes exactly
        // those imported rows so work/release counts return to the pre-merge state.
        for (const releaseId of mapping.importedReleases ?? []) {
          db.prepare('DELETE FROM release WHERE id=?').run(releaseId);
        }
        db.prepare('DELETE FROM work WHERE id=?').run(mapping.sourceWorkId);
        if (mapping.targetFields) {
          const fields = Object.keys(mapping.targetFields).filter((field) => WORK_FIELDS.includes(field));
          db.prepare(`UPDATE work SET ${fields.map((field) => `${field}=?`).join(',')},updated_at=datetime('now','localtime') WHERE id=?`)
            .run(...fields.map((field) => mapping.targetFields[field]), row.target_work_id);
        }
        db.prepare("UPDATE merge_log SET status='undone',undone_at=datetime('now','localtime') WHERE id=?").run(row.id);
        results.push({ status: 'undone', logId: row.id, sourceWorkId: mapping.sourceWorkId, targetWorkId: row.target_work_id, removedImported: true });
        continue;
      }
      if (!source) { results.push({ status: 'skipped', logId: row.id, reason: '源已不存在' }); continue; }
      for (const releaseId of mapping.movedReleases ?? []) {
        if (db.prepare('SELECT 1 FROM release WHERE id=? AND work_id=?').get(releaseId, row.target_work_id)) {
          db.prepare('UPDATE release SET work_id=? WHERE id=?').run(source.id, releaseId);
        }
      }      if (mapping.sourceFields) {
        const fields = Object.keys(mapping.sourceFields).filter((field) => WORK_FIELDS.includes(field));
        db.prepare(`UPDATE work SET ${fields.map((field) => `${field}=?`).join(',')},merged_into_id=NULL,updated_at=datetime('now','localtime') WHERE id=?`)
          .run(...fields.map((field) => mapping.sourceFields[field]), source.id);
      } else {
        db.prepare("UPDATE work SET merged_into_id=NULL,updated_at=datetime('now','localtime') WHERE id=?").run(source.id);
      }
      if (mapping.targetFields) {
        const fields = Object.keys(mapping.targetFields).filter((field) => WORK_FIELDS.includes(field));
        db.prepare(`UPDATE work SET ${fields.map((field) => `${field}=?`).join(',')},updated_at=datetime('now','localtime') WHERE id=?`)
          .run(...fields.map((field) => mapping.targetFields[field]), row.target_work_id);
      }
      db.prepare("UPDATE merge_log SET status='undone',undone_at=datetime('now','localtime') WHERE id=?").run(row.id);
      results.push({ status: 'undone', logId: row.id, sourceWorkId: source.id, targetWorkId: row.target_work_id });
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    fail(`撤销合并失败，已回滚：${error?.message || error}`, 'MERGE_UNDO_FAILED', { status: 409 });
  }
  return { mergeId, results };
}
