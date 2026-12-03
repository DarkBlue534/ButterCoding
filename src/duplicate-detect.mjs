// duplicate-detect.mjs —— 只读重复作品检测（不自动合并）
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { resolve, sep, win32 } from 'node:path';
import { ReviewError } from './review-store.mjs';

export function normalizeTitle(value) {
  return String(value ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\[【（(][^\]】）)]*[\]】）)]/g, ' ')
    .replace(/\b(ver|v)\s*\d+(?:\.\d+)*\b/gi, ' ')
    .replace(/(全cg|全cg存档|汉化|精翻|机翻|ai汉化|官方中文|dl版|生肉|pc版|patch|补丁|无码|無碼)/giu, ' ')
    .replace(/[\s\-_—–~～:：,，.。!！?？'"“”‘’]+/g, '')
    .trim();
}

const SIMILARITY_THRESHOLD = 0.86;

function tokens(value) {
  return new Set(String(value ?? '').toLowerCase().split(/[\s\-_—–~～:：,，.。!！?？'"“”‘’/\\]+/).filter((token) => token.length >= 2));
}

function tokenSimilarity(ta, tb) {
  if (!ta.size || !tb.size) return 0;
  let shared = 0;
  for (const token of ta) if (tb.has(token)) shared++;
  return shared / Math.max(ta.size, tb.size);
}

function similarity(a, b) {
  return tokenSimilarity(tokens(a), tokens(b));
}

const relativeSpelling = (value) => value ? win32.normalize(value).replace(/\\+$/, '') : '';
const relativeKey = (value) => relativeSpelling(value).toLowerCase();
const physicalKey = (value) => process.platform === 'win32' ? value.toLowerCase() : value;
const rjKey = (value) => String(value ?? '').trim().toUpperCase();
const targetRjs = (target) => [...new Set([target.rj, ...(Array.isArray(target.rjs) ? target.rjs : [])].map(rjKey).filter(Boolean))];
const nativePath = (value) => value.replace(/[\\/]/g, sep);

function physicalPaths(root, relPath) {
  if (!root || !relPath) return [];
  const folder = resolve(nativePath(root), nativePath(relPath));
  try { return [physicalKey(folder), physicalKey(realpathSync.native(folder))]; }
  catch { return [physicalKey(folder)]; } // Retain a registered path even when the disk is offline.
}

function titleEvidence(values) {
  const names = [...new Set(values.filter((value) => typeof value === 'string' && value.trim()))];
  return { keys: new Set(names.map(normalizeTitle).filter(Boolean)), tokenSets: names.map(tokens) };
}

function titleReason(a, b) {
  if ([...a.keys].some((key) => b.keys.has(key))) return 'title-exact';
  if (a.tokenSets.some((ta) => b.tokenSets.some((tb) => tokenSimilarity(ta, tb) >= SIMILARITY_THRESHOLD))) return 'title-similar';
  return null;
}

function versionDiffers(target, release) {
  const engineA = String(target.engine ?? '').toLowerCase();
  const engineB = String(release.engine ?? '').toLowerCase();
  const knownEngine = (value) => value && value !== 'unknown';
  return Boolean(
    (knownEngine(engineA) && knownEngine(engineB) && engineA !== engineB)
    || (target.exe && release.exe && relativeKey(target.exe) !== relativeKey(release.exe))
    || (target.sizeBytes > 0 && release.sizeBytes > 0 && target.sizeBytes !== release.sizeBytes)
  );
}

// Snapshot of duplicate evidence; callers build a fresh index at confirmation time.
// One row per matching release (or one per matching work without a release).
export function createDuplicateIndex(db) {
  const roots = new Map(db.prepare('SELECT id,path FROM library_root').all().map(({ id, path }) => [id, path]));
  const rows = db.prepare(`SELECT w.id AS workId,w.display_name AS displayName,w.title_jp AS titleJp,
      w.title_cn_raw AS titleCn,w.alias,w.rj_code AS rj,r.id AS releaseId,r.library_root_id AS rootId,
      r.rel_path AS relPath,r.exe_rel AS exe,r.engine,r.size_bytes AS sizeBytes,
      CASE WHEN EXISTS (SELECT 1 FROM release_trash t WHERE t.release_id=r.id AND t.restored_at IS NULL)
        THEN 'trashed' ELSE r.status END AS status
    FROM work w LEFT JOIN release r ON r.work_id=w.id ORDER BY w.id,r.id`).all();
  const titlesByWork = new Map();
  for (const row of rows) {
    row.root = roots.get(row.rootId) ?? null;
    row.relKey = relativeKey(row.relPath);
    row.physical = physicalPaths(row.root, row.relPath);
    row.rjKey = rjKey(row.rj);
    if (!titlesByWork.has(row.workId)) titlesByWork.set(row.workId, titleEvidence([row.displayName, row.titleJp, row.titleCn, row.alias]));
  }
  return (target) => {
    const titles = titleEvidence([target.name, ...(Array.isArray(target.titles) ? target.titles : [])]);
    const rjs = new Set(targetRjs(target));
    const rel = relativeKey(target.relPath);
    const physical = new Set(physicalPaths(roots.get(target.rootId) ?? target.root, target.relPath));
    const copySource = target.sourcePath && physicalKey(resolve(target.sourcePath));
    const titleReasons = new Map();
    const matches = [];
    for (const row of rows) {
      if (!titleReasons.has(row.workId)) titleReasons.set(row.workId, titleReason(titles, titlesByWork.get(row.workId)));
      const reasons = [];
      const title = titleReasons.get(row.workId);
      const sameRelPath = Boolean(rel && row.relKey && rel === row.relKey);
      const registeredPath = sameRelPath && row.rootId === target.rootId
        && physicalKey(relativeSpelling(row.relPath)) === physicalKey(relativeSpelling(target.relPath));
      const pathConflict = registeredPath || row.physical.some((key) => physical.has(key));
      if (rjs.has(row.rjKey)) reasons.push('rj');
      if (title) reasons.push(title);
      if (pathConflict || sameRelPath || (copySource && row.physical.includes(copySource))) reasons.push('path');
      if (!reasons.length) continue;
      const identityMatch = reasons.includes('rj') || title === 'title-exact';
      const level = pathConflict ? 'exact'
        : identityMatch ? (versionDiffers(target, row) ? 'new-version' : 'exact') : 'possible';
      const { workId, releaseId, displayName, titleJp, rj: matchedRj, relPath, root, status } = row;
      matches.push({ workId, releaseId, displayName, titleJp, rj: matchedRj, relPath, root, status, reasons, level,
        ...(pathConflict ? { pathConflict: true } : {}) });
    }
    const rank = { exact: 0, 'new-version': 1, possible: 2 };
    return matches.sort((a, b) => Number(Boolean(b.pathConflict)) - Number(Boolean(a.pathConflict))
      || rank[a.level] - rank[b.level] || a.workId - b.workId || (a.releaseId ?? 0) - (b.releaseId ?? 0));
  };
}

function stableContext(value) {
  if (Array.isArray(value)) return value.map(stableContext);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stableContext(value[key])]));
  return value ?? null;
}

// Explicit projections keep the fingerprint stable across object, reason and match ordering.
export function duplicateReviewKey(target, matches, context = null) {
  const identity = [target.rootId ?? null, target.root ?? null, target.relPath ?? null, target.name ?? null,
    [...new Set(Array.isArray(target.titles) ? target.titles : [])].sort(), targetRjs(target).sort(),
    target.engine ?? null, target.exe ?? null, target.sizeBytes ?? null, target.sourcePath ?? null];
  const evidence = matches.map((match) => JSON.stringify([
    match.workId ?? null, match.releaseId ?? null, match.displayName ?? null, match.titleJp ?? null,
    match.rj ?? null, match.relPath ?? null, match.root ?? null, match.status ?? null,
    [...new Set(match.reasons ?? [])].sort(), match.level, Boolean(match.pathConflict),
  ])).sort();
  return createHash('sha256').update(JSON.stringify([identity, evidence, stableContext(context)])).digest('hex');
}

// Independent version-level evidence: literally the same absolute registered path, not a filename,
// work ID, fuzzy match, or a file-content claim. No directory walks or realpath calls here.
// Preserve spelling/case of path segments (a Windows directory can be case-sensitive).
function registeredPath(root, relative) {
  const validPart = (part) => part && !/[<>:"/\\|?*\x00-\x1f]|[. ]$|^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part);
  const parts = relative?.split(/[\\/]/) ?? [];
  if (!parts.length || !parts.every(validPart)) return null;
  const drive = /^[A-Za-z]:[\\/]/.test(root ?? '');
  const posixRoot = !drive && process.platform !== 'win32' && root?.startsWith('/') && !root.startsWith('//');
  if (!drive && !posixRoot) return null;
  const rootParts = root.slice(drive ? 3 : 1).replace(/[\\/]+$/, '').split(drive ? /[\\/]/ : '/').filter(Boolean);
  if (!rootParts.every(validPart)) return null;
  return `${drive ? root.slice(0, 2).toUpperCase() : ''}/${[...rootParts, ...parts].join('/')}`;
}

const legacyRelease = ({ id, workId, relPath, exe }) => ({ id, workId, relPath, exe });
const groupMarker = (group) => createHash('sha256').update(JSON.stringify([
  group.reason, group.key, group.workIds, group.memberIds ?? null,
])).digest('hex');

export function detectDuplicates(db, { similarityThreshold = SIMILARITY_THRESHOLD, includeKeepState = false } = {}) {
  const ignoredRows = (() => {
    try {
      return db.prepare(`SELECT id,group_key AS groupKey,work_ids AS workIds,title,reason,created_at AS createdAt
        FROM duplicate_ignore ORDER BY id DESC`).all();
    } catch { return []; }
  })();
  const ignoredKeys = new Set(ignoredRows.map((row) => row.groupKey));
  const works = db.prepare(`SELECT w.id,w.display_name AS displayName,w.title_jp AS titleJp,w.title_cn_raw AS titleCn,
      w.alias,w.rj_code AS rj,w.circle,w.cover_path AS coverPath,w.created_at AS createdAt,
      (SELECT count(*) FROM release r WHERE r.work_id=w.id AND NOT EXISTS (SELECT 1 FROM release_trash t
        WHERE t.release_id=r.id AND t.restored_at IS NULL)) AS releaseCount
    FROM work w
    WHERE EXISTS (SELECT 1 FROM release r WHERE r.work_id=w.id AND NOT EXISTS (SELECT 1 FROM release_trash t
      WHERE t.release_id=r.id AND t.restored_at IS NULL))
    ORDER BY w.id`).all();
  const workById = new Map(works.map((work) => [work.id, work]));
  const releases = db.prepare(`SELECT r.id,r.work_id AS workId,r.library_root_id AS libraryRootId,
      r.rel_path AS relPath,r.exe_rel AS exe,r.engine,r.size_bytes AS sizeBytes,r.platform,r.status,
      r.category,r.translation_status_id AS translationStatusId,ts.label AS translationStatus,
      r.launch_args AS launchArgs,r.launch_workdir_rel AS launchWorkdirRel,
      r.has_patch AS hasPatch,r.has_fullsave AS hasFullsave,r.created_at AS createdAt,r.updated_at AS updatedAt,
      lr.path AS root,lr.label AS rootLabel,lr.online AS rootOnline,lr.mode AS rootMode,
      (SELECT max(t.id) FROM release_trash t WHERE t.release_id=r.id AND t.restored_at IS NULL) AS openTrashId,
      (SELECT max(t.id) FROM release_trash t WHERE t.release_id=r.id) AS lastTrashId
    FROM release r JOIN library_root lr ON lr.id=r.library_root_id
    LEFT JOIN ts_option ts ON ts.id=r.translation_status_id ORDER BY r.work_id,r.id`).all();
  const byWork = new Map();
  const byPath = new Map();
  for (const release of releases) {
    if (!byWork.has(release.workId)) byWork.set(release.workId, []);
    byWork.get(release.workId).push(release);
    // 已移入回收站的登记不算重复证据：手动保留一个版本后，这一组应立即消失。
    if (release.openTrashId !== null) continue;
    const path = registeredPath(release.root, release.relPath);
    if (!path) continue;
    if (!byPath.has(path)) byPath.set(path, []);
    byPath.get(path).push(release);
  }
  const groups = new Map();
  const rjGroups = new Map();
  for (const work of works) {
    const rj = rjKey(work.rj);
    if (rj) {
      if (!rjGroups.has(rj)) rjGroups.set(rj, new Set());
      rjGroups.get(rj).add(work.id);
    }
    for (const value of [work.displayName, work.titleJp, work.titleCn, work.alias]) {
      const key = normalizeTitle(value);
      if (!key || key.length < 3) continue;
      if (!groups.has(key)) groups.set(key, new Set());
      groups.get(key).add(work.id);
    }
  }
  const duplicates = [];
  const hiddenTitleGroups = [];
  const used = new Set();
  // RJ is the strongest grouping key; it may group works whose titles differ.
  for (const [rj, ids] of rjGroups) {
    if (ids.size < 2) continue;
    const workIds = [...ids].sort((a, b) => a - b);
    if (workIds.some((id) => used.has(id))) continue;
    workIds.forEach((id) => used.add(id));
    duplicates.push({ key: `rj:${rj}`, reason: 'same-rj', score: 1, workIds });
  }
  for (const [key, ids] of groups) {
    if (ids.size < 2) continue;
    const workIds = [...ids].sort((a, b) => a - b);
    const group = { key, reason: 'normalized-title', score: 1, workIds };
    if (workIds.some((id) => used.has(id))) {
      hiddenTitleGroups.push(group);
      continue;
    }
    workIds.forEach((id) => used.add(id));
    duplicates.push(group);
  }
  const remaining = works.filter((work) => !used.has(work.id));
  // Small libraries keep the exhaustive comparison; larger libraries compare
  // only inside normalized-title prefix buckets so a 10k-work library does not
  // become an O(n²) scan.
  const addSimilar = (a, b) => {
    if (a.circle && b.circle && a.circle !== b.circle) return;
    const score = similarity(a.displayName, b.displayName);
    if (score < similarityThreshold) return;
    duplicates.push({ key: `${a.id}-${b.id}`, reason: 'similar-title', score: Number(score.toFixed(3)), workIds: [a.id, b.id] });
  };
  if (remaining.length <= 500) {
    for (let i = 0; i < remaining.length; i++) {
      for (let j = i + 1; j < remaining.length; j++) addSimilar(remaining[i], remaining[j]);
    }
  } else {
    const buckets = new Map();
    for (const work of remaining) {
      const key = normalizeTitle(work.displayName).slice(0, 2) || '#';
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key).push(work);
    }
    for (const bucket of buckets.values()) {
      for (let i = 0; i < bucket.length; i++) {
        for (let j = i + 1; j < bucket.length; j++) addSimilar(bucket[i], bucket[j]);
      }
    }
  }
  for (const [key, matching] of byPath) {
    if (matching.length < 2) continue;
    duplicates.push({ key, reason: 'same-registered-path', score: 1,
      workIds: [...new Set(matching.map((release) => release.workId))],
      memberIds: matching.map((release) => release.id) });
  }
  duplicates.sort((a, b) => b.workIds.length - a.workIds.length || b.score - a.score);
  for (const group of [...duplicates, ...hiddenTitleGroups]) group.groupId = groupMarker(group);
  const visible = duplicates.filter((group) => !ignoredKeys.has(group.groupId));
  const overlapWith = [...duplicates, ...hiddenTitleGroups];
  return { totalWorks: works.length, totalGroups: visible.length, groups: visible.map((group) => {
    const { key, reason, score, groupId, workIds, memberIds } = group;
    const members = memberIds ? new Set(memberIds) : null;
    const otherGroupIds = overlapWith.filter((other) => {
      if (other === group || !other.workIds.some((id) => workIds.includes(id))) return false;
      // Independent path groups cannot share a version. Different title aliases that found
      // the same set of works are not overlapping scopes either.
      if (memberIds && other.memberIds) return false;
      return memberIds || other.memberIds || workIds.join() !== other.workIds.join();
    }).map((other) => other.groupId).sort();
    const keepChoices = [];
    const keepExcluded = [];
    const groupWorks = [];
    const releaseState = [];
    for (const workId of workIds) {
      const { createdAt, ...work } = workById.get(workId);
      const rows = byWork.get(workId) ?? [];
      const active = rows.filter((row) => row.openTrashId === null);
      groupWorks.push({ ...work, releases: rows.filter((row) => !members || members.has(row.id)).map(legacyRelease) });
      for (const row of rows) {
        const choice = { releaseId: row.id, workId, displayName: work.displayName, titleJp: work.titleJp,
          titleCn: work.titleCn, rj: work.rj, circle: work.circle, libraryRootId: row.libraryRootId,
          root: row.root, rootLabel: row.rootLabel, rootOnline: Boolean(row.rootOnline), relPath: row.relPath,
          exe: row.exe, engine: row.engine, platform: row.platform, translationStatus: row.translationStatus,
          sizeBytes: row.sizeBytes, status: row.openTrashId === null ? row.status : 'trashed' };
        const exclusion = row.openTrashId !== null ? 'already-trashed'
          : members ? (members.has(row.id) ? null : 'outside-version-evidence')
            : active.length !== 1 ? 'multiple-active-releases' : null;
        if (exclusion) keepExcluded.push({ ...choice, reason: exclusion });
        else keepChoices.push(choice);
        if (includeKeepState) releaseState.push([createdAt, row]);
      }
    }
    return { key, reason, score, works: groupWorks, groupId, keepChoices, keepExcluded,
      keepBlockedReason: keepChoices.length < 2 ? '当前组不足两个有明确重复证据的未回收版本；未判明的版本不在操作范围内。' : null,
      hasOverlap: otherGroupIds.length > 0,
      ...(includeKeepState ? { keepState: [otherGroupIds, releaseState] } : {}) };
  }),
  ignoredGroups: ignoredRows.map((row) => ({
    id: row.id,
    groupId: row.groupKey,
    title: row.title ?? '',
    reason: row.reason ?? '',
    createdAt: row.createdAt,
    workIds: (() => { try { const parsed = JSON.parse(row.workIds); return Array.isArray(parsed) ? parsed : []; } catch { return []; } })(),
  })),
  ignoredCount: ignoredRows.length };
}

// “确认并非重复”：只记录判断，重复检测不再提示这一组；不合并、不删除、不移动任何数据。
export function ignoreDuplicateGroup(db, { groupId, workIds, title, reason, confirm } = {}) {
  const key = typeof groupId === 'string' ? groupId.trim() : '';
  if (!/^[A-Za-z0-9:_-]{4,120}$/u.test(key)) throw new ReviewError('重复组编号无效，请刷新后重试。', 400, 'INVALID_DUPLICATE_GROUP');
  if (confirm !== true) throw new ReviewError('标记“并非重复”前需要明确确认。', 409, 'CONFIRM_REQUIRED');
  const ids = Array.isArray(workIds) ? [...new Set(workIds.filter((id) => Number.isSafeInteger(id) && id > 0))] : [];
  const text = typeof title === 'string' ? title.replace(/[\u0000-\u001F\u007F]/gu, ' ').trim().slice(0, 200) : '';
  const reasonText = typeof reason === 'string' ? reason.replace(/[\u0000-\u001F\u007F]/gu, ' ').trim().slice(0, 40) : '';
  db.prepare(`INSERT INTO duplicate_ignore(group_key,work_ids,title,reason) VALUES(?,?,?,?)
    ON CONFLICT(group_key) DO UPDATE SET work_ids=excluded.work_ids,title=excluded.title,reason=excluded.reason,
      created_at=datetime('now','localtime')`).run(key, JSON.stringify(ids), text, reasonText);
  const row = db.prepare('SELECT id,group_key AS groupId,work_ids AS workIds,title,reason,created_at AS createdAt FROM duplicate_ignore WHERE group_key=?').get(key);
  return { ok: true, ignored: { ...row, workIds: ids } };
}

export function restoreDuplicateGroup(db, { id } = {}) {
  if (!Number.isSafeInteger(id) || id <= 0) throw new ReviewError('忽略记录编号无效。', 400, 'INVALID_DUPLICATE_IGNORE');
  const result = db.prepare('DELETE FROM duplicate_ignore WHERE id=?').run(id);
  return { ok: true, removed: Number(result.changes) };
}
