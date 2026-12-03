// direct-import.mjs —— 用户选中已有游戏目录后直接入库（单个/批量）
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { resolve, relative, basename, join, isAbsolute, sep, win32 } from 'node:path';
import { cpSync, lstatSync, mkdirSync, readdirSync, realpathSync } from 'node:fs';
import { scanSingleCandidate } from './scan.mjs';
import { ReviewError, transaction } from './review-store.mjs';
import { registerImportMetadata, validateSourcePostTitle } from './import-metadata-queue.mjs';
import { createDuplicateIndex, duplicateReviewKey } from './duplicate-detect.mjs';
import { extractProgramTitles } from './program-title.mjs';
import { TRASH_DIR_NAME, trashReleaseRegistrationsInTransaction } from './trash-store.mjs';

const keepSecrets = new WeakMap();
const KEEP_PREVIEW_TTL = 10 * 60 * 1000;
const KEEP_EXISTING = 'keep-existing';
const KEEP_NEW = 'keep-new';
const KEEP_SEPARATE = 'keep-separate';
const choicesByName = new Map([['skip', KEEP_EXISTING], ['import', KEEP_SEPARATE],
  ...[KEEP_EXISTING, KEEP_NEW, KEEP_SEPARATE].map((name) => [name, name])]);
const isTrashPath = (path) => path.split(sep).includes(TRASH_DIR_NAME);
const directoryIdentity = (path) => {
  const { dev, ino, birthtimeNs } = lstatSync(path, { bigint: true });
  return [dev, ino, birthtimeNs].join(':');
};
const samePath = (a, b) => physicalKey(a) === physicalKey(b);

const CONTENT_TYPES = new Set(['RPG', 'ADV', 'ACT', 'SLG', 'OTHER']);
const physicalKey = (value) => process.platform === 'win32' ? value.toLowerCase() : value;
const underRoot = (rel) => rel && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
const releaseRelative = (innerPrefix, path) => innerPrefix && path ? win32.join(innerPrefix, path) : path;

function typeOf(value) {
  const type = String(value ?? '').toUpperCase();
  return CONTENT_TYPES.has(type) ? type : 'OTHER';
}

function occupied(folder) {
  try { lstatSync(folder); return true; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

function planDirectories(rootRow, rootPath, realRoot, paths, moveFiles, checkDuplicates) {
  const sources = new Set();
  const reservedDestinations = new Set();
  return paths.map((path) => {
    try {
      const sourceFolder = resolve(path);
      const realSource = realpathSync.native(sourceFolder);
      if (isTrashPath(sourceFolder) || isTrashPath(realSource)) throw new Error('不能直接导入垃圾桶内的目录，请从垃圾桶恢复');
      const sourceIdentity = directoryIdentity(realSource);
      const sourceKey = physicalKey(realSource);
      const realRel = relative(realRoot, realSource);
      if (!realRel) throw new Error('不能将库根本身作为游戏目录导入');
      if (sources.has(sourceKey)) throw new Error('同一物理目录已在本批选择，请只保留一次');
      const outside = !underRoot(realRel);
      if (outside && !moveFiles) throw new Error('目录不在所选库根内；勾选“复制文件到库内”后可复制（保留原目录）');
      if (outside && underRoot(relative(realSource, realRoot))) throw new Error('不能复制包含所选库根的目录');

      const item = scanSingleCandidate(realSource, { size: true });
      if (item.structure === 'collection') throw new Error('扫描仍判断为合集，请拆分或改用候选复核');
      if (!Array.isArray(item.launchFiles) || !item.launchFiles.length || !item.exe) {
        throw new Error('扫描未识别启动文件。请确认游戏目录已完整复制/解压，再重新扫描导入；若仍无法识别，请使用候选复核或手动登记入口。');
      }
      // The release remains the selected outer folder; the scanner's entries are inner-relative.
      const innerPrefix = item.structure === 'wrapped' ? relative(realSource, item.realPath) : '';
      if (item.structure === 'wrapped' && !underRoot(innerPrefix)) throw new Error('扫描到的内层目录不在游戏目录内');
      // Register the real in-root directory rather than an alias that may later be retargeted.
      // The duplicate index resolves registered aliases as well, so they still block re-admission.
      let folder = outside ? '' : join(rootPath, realRel);
      if (outside) {
        const name = basename(sourceFolder);
        folder = join(rootPath, name);
        for (let index = 2; occupied(folder) || reservedDestinations.has(physicalKey(folder)); index++) {
          folder = join(rootPath, `${name} - 导入${index > 2 ? ` ${index}` : ''}`);
        }
        reservedDestinations.add(physicalKey(folder));
      }
      let programTitles = [];
      if (checkDuplicates) {
        try {
          programTitles = extractProgramTitles(item.realPath, { exeRel: item.exe, engine: item.engine }).evidence
            .filter((entry) => entry.strength === 'strong' || entry.strength === 'medium').map((entry) => entry.title);
        } catch { /* optional read-only evidence; the scanned name still applies */ }
      }
      sources.add(sourceKey);
      return { path, sourceFolder, sourceIdentity, realRoot, folder, item, outside, innerPrefix, target: {
        rootId: rootRow.id, root: rootPath, relPath: relative(rootPath, folder), name: item.name,
        titles: [item.guessName, ...programTitles].filter(Boolean), rj: item.rj, engine: item.engine,
        exe: releaseRelative(innerPrefix, item.exe),
        sizeBytes: item.sizeBytes, sourcePath: realSource,
      } };
    } catch (error) {
      return { path, status: 'error', message: error.code === 'ENOENT' ? '目录不存在' : error.message };
    }
  });
}

function decisionMap(values, paths) {
  const decisions = new Map();
  const selected = new Set(paths);
  let invalid = values != null && !Array.isArray(values);
  for (const entry of Array.isArray(values) ? values : []) {
    if (!selected.has(entry?.path)) { invalid = true; continue; }
    const choice = choicesByName.get(entry.choice);
    const valid = choice && typeof entry.reviewKey === 'string';
    decisions.set(entry.path, decisions.has(entry.path) || !valid ? null : { ...entry, choice });
  }
  return { decisions, invalid };
}

function keepNewScope(db, entry, matchCounts, { rj: targetRj, rootId }) {
  const live = entry.matches.filter((match) => match.status !== 'trashed');
  if (live.length !== 1 || !live[0].releaseId) return { blocked: '未能确定唯一未回收的旧版本，只能保留已有登记或独立入库。' };
  const old = live[0];
  if (!old.reasons.some((reason) => reason === 'rj' || reason === 'title-exact')) {
    return { blocked: '仅有近似标题或路径线索，不足以替换旧版本。' };
  }
  if (targetRj && old.rj && !old.reasons.includes('rj')) return { blocked: '新旧版本的 RJ 编号不一致，不能替换。' };
  if (matchCounts.get(old.releaseId) !== 1) return { blocked: '本批多个目录命中同一个旧版本，请单独导入后再选择替换。' };
  // Check the complete active release scope, not just matched rows. Grouping may carry
  // undo obligations, and a running game must not disappear from the active library.
  const state = db.prepare(`SELECT r.*, w.updated_at AS workUpdatedAt,
      (SELECT count(*) FROM release x WHERE x.work_id=r.work_id AND NOT EXISTS (
        SELECT 1 FROM release_trash t WHERE t.release_id=x.id AND t.restored_at IS NULL)) AS liveCount,
      EXISTS (SELECT 1 FROM play_session s WHERE s.release_id=r.id AND s.end_at IS NULL) AS playing,
      EXISTS (SELECT 1 FROM review_release_group g WHERE g.release_id=r.id OR g.source_work_id=r.work_id OR g.target_work_id=r.work_id) AS grouped,
      (SELECT MAX(t.id) FROM release_trash t WHERE t.release_id=r.id) AS lastTrashId,
      (SELECT MAX(s.id) FROM play_session s WHERE s.release_id=r.id) AS lastSessionId
    FROM release r JOIN work w ON w.id=r.work_id WHERE r.id=? AND r.work_id=? AND NOT EXISTS (
      SELECT 1 FROM release_trash t WHERE t.release_id=r.id AND t.restored_at IS NULL)`).get(old.releaseId, old.workId);
  if (!state || state.liveCount !== 1 || state.grouped) return { blocked: '既有版本不唯一或属于人工归组，不能在导入时替换。' };
  if (state.playing || state.status === 'playing') return { blocked: '旧版本仍在游玩，请结束后重新预览。' };
  if (state.library_root_id !== rootId) return { blocked: '新旧版本不在同一库根，不能在保留作品封面的同时替换。' };
  return { state, old: { releaseId: old.releaseId, workId: old.workId, displayName: old.displayName,
    root: old.root, relPath: old.relPath, filesMoved: false } };
}

function signKeep(secret, expires, scope) {
  return createHmac('sha256', secret).update(JSON.stringify(['direct-import-keep-new:v1', expires, scope])).digest();
}

function issueKeepKey(db, scope) {
  let secret = keepSecrets.get(db);
  if (!secret) { secret = randomBytes(32); keepSecrets.set(db, secret); }
  const expires = Date.now() + KEEP_PREVIEW_TTL;
  return `${expires}.${signKeep(secret, expires, scope).toString('hex')}`;
}

function verifyKeepKey(db, token, scope) {
  const parts = typeof token === 'string' && /^(\d{10,15})\.([a-f\d]{64})$/.exec(token);
  const secret = keepSecrets.get(db);
  if (!parts || !secret || !scope || Number(parts[1]) <= Date.now()) return false;
  return timingSafeEqual(signKeep(secret, Number(parts[1]), scope), Buffer.from(parts[2], 'hex'));
}

function buildPreview(db, plans, { checkDuplicates, type, deferMetadata }) {
  const findMatches = plans.some((plan) => plan.item) ? createDuplicateIndex(db) : null;
  const entries = plans.map((plan) => {
    if (!plan.item) return plan;
    const { path, item, folder, outside, target } = plan;
    // Keep the index's true physical-path checks (including registered aliases and
    // trashed records) even when all optional title/RJ/relative-path hints are off.
    const matches = checkDuplicates ? findMatches(target)
      : findMatches({ ...target, name: null, titles: [], rj: null, sourcePath: null }).filter((match) => match.pathConflict);
    const conflict = matches.find((match) => match.pathConflict);
    return { path, status: 'ready', name: item.name, engine: item.engine, exe: item.exe,
      ...(outside ? { destination: folder, moveFiles: true } : {}),
      matches, reviewKey: duplicateReviewKey(target, matches, checkDuplicates ? null : 'physical-only:v1'), pathConflict: Boolean(conflict),
      choices: conflict ? [KEEP_EXISTING] : matches.length ? [KEEP_EXISTING, KEEP_SEPARATE] : [], keepNew: null,
      ...(conflict ? { releaseId: conflict.releaseId, message: '同一物理目录已入库或已被现有版本占用，只能跳过或取消' } : {}),
    };
  });
  const matchCounts = new Map();
  for (const entry of entries) {
    for (const match of entry.matches ?? []) {
      if (match.releaseId && match.status !== 'trashed') matchCounts.set(match.releaseId, (matchCounts.get(match.releaseId) ?? 0) + 1);
    }
  }
  // Private transaction state is kept separate from the browser-facing preview.
  const keepScopes = new Map();
  entries.forEach((entry, index) => {
    if (!entry.matches?.length || entry.pathConflict) return;
    const { blocked, state, old } = keepNewScope(db, entry, matchCounts, plans[index].target);
    if (blocked) { entry.keepNewBlockedReason = blocked; return; }
    const scope = [entry.reviewKey, plans[index].sourceIdentity, type, deferMetadata, old, state];
    keepScopes.set(entry.path, scope);
    entry.choices.splice(1, 0, KEEP_NEW);
    entry.keepNew = { ...old, scopeKey: issueKeepKey(db, scope) };
  });
  return { entries, keepScopes };
}

function sourcePostTitleMap(entries, paths) {
  const titles = new Map();
  if (entries === undefined) return titles;
  const selected = new Set(paths);
  const invalid = () => Object.assign(new Error('INVALID_SOURCE_POST_TITLES'), { code: 'INVALID_SOURCE_POST_TITLES', status: 400 });
  if (!Array.isArray(entries) || entries.length > selected.size) throw invalid();
  for (const entry of entries) {
    const path = typeof entry?.path === 'string' && entry.path.trim();
    if (!path || !selected.has(path) || titles.has(path)) throw invalid();
    validateSourcePostTitle(entry.title); // Before preview, filesystem copies or transactional admission.
    titles.set(path, entry.title);
  }
  return titles;
}

function copyToNewDirectory(source, destination) {
  let created = false;
  try {
    // Never merge into another directory or delete from the source. If copying
    // fails partway, explicitly report the new directory instead of deleting it.
    mkdirSync(destination);
    created = true;
    for (const child of readdirSync(source)) {
      cpSync(join(source, child), join(destination, child), { recursive: true, errorOnExist: true, force: false });
    }
  } catch (error) {
    throw new Error(`复制失败：${error.message}${created ? '；新目标目录可能有未完成的副本，未登记' : ''}`, { cause: error });
  }
}

function admit(db, plan, { type, sourcePostTitle, deferMetadata, replace }) {
  const { item, target, folder, outside, sourceFolder, innerPrefix, realRoot, sourceIdentity } = plan;
  const { rootId, root, relPath, exe, sourcePath } = target;
  if (!samePath(realpathSync.native(root), realRoot) || !samePath(realpathSync.native(sourceFolder), sourcePath)
      || directoryIdentity(sourcePath) !== sourceIdentity || (!outside && !samePath(realpathSync.native(folder), sourcePath))) {
    throw new Error('库根或所选目录已变动，请重新预览');
  }
  db.exec('SAVEPOINT direct_import_entry');
  try {
    const workId = replace?.workId ?? Number(db.prepare('INSERT INTO work(display_name,title_jp,content_type,note) VALUES (?,?,?,?)')
      .run(item.name, item.name, type, `直接导入：${relPath}`).lastInsertRowid);
    const releaseId = Number(db.prepare(`INSERT INTO release(work_id,library_root_id,rel_path,category,engine,size_bytes,exe_rel,has_fullsave)
        VALUES (?,?,?,?,?,?,?,?)`).run(workId, rootId, relPath, 'Translated', item.engine || 'unknown',
      item.sizeBytes ?? null, exe || null, Number(Boolean(item.hasFullSave))).lastInsertRowid);
    if (exe) db.prepare('INSERT INTO install(release_id,exe_rel) VALUES (?,?)').run(releaseId, exe);
    const launches = Array.isArray(item.launchFiles) ? item.launchFiles : item.exe ? [{ rel: item.exe, kind: 'exe' }] : [];
    launches.forEach((entry, index) => db.prepare('INSERT OR IGNORE INTO release_launch(release_id,rel_path,kind,sort,chosen) VALUES (?,?,?,?,?)')
      .run(releaseId, releaseRelative(innerPrefix, entry.rel), entry.kind ?? 'exe', index, Number(entry.rel === item.exe)));
    for (const entry of Array.isArray(item.translationResources) ? item.translationResources : []) {
      db.prepare('INSERT OR IGNORE INTO translation(release_id,kind,rel_path) VALUES (?,?,?)')
        .run(releaseId, entry.kind ?? 'content', releaseRelative(innerPrefix, entry.rel));
    }
    for (const entry of Array.isArray(item.saveLocations) ? item.saveLocations : []) {
      db.prepare('INSERT OR IGNORE INTO save_location(release_id,kind,path,detected_by) VALUES (?,?,?,?)')
        .run(releaseId, entry.kind ?? 'custom', entry.target === 'in_game' ? releaseRelative(innerPrefix, entry.path) : entry.path, 'engine_rule');
    }
    registerImportMetadata(db, releaseId, workId, sourcePostTitle, deferMetadata ? { defer: true } : undefined);
    const trashed = replace ? trashReleaseRegistrationsInTransaction(db, [replace.releaseId]) : null;
    // Apply explicit copies only after all DB statements succeed. Copy failure then
    // rolls back both registrations; a successful copy never touches the old files.
    if (outside) copyToNewDirectory(sourcePath, folder);
    db.exec('RELEASE direct_import_entry');
    return { path: plan.path, status: 'imported', workId, releaseId, name: item.name, destination: folder,
      movedFrom: outside ? sourceFolder : null, ...(outside ? { copiedFrom: sourceFolder } : {}), ...(trashed ? { trashed } : {}) };
  } catch (error) {
    db.exec('ROLLBACK TO direct_import_entry; RELEASE direct_import_entry');
    throw error;
  }
}

export function directImport(db, { root, paths, contentType = 'OTHER', moveFiles = false, execute = false,
  duplicateDecisions, sourcePostTitles, checkDuplicates = true, deferMetadata = false } = {}) {
  if (typeof checkDuplicates !== 'boolean' || typeof deferMetadata !== 'boolean') {
    throw new ReviewError('查重和暂缓查询选项必须为布尔值');
  }
  const rootPath = resolve(root || '');
  let realRoot;
  try { realRoot = realpathSync.native(rootPath); }
  catch { throw new Error(`目标库根不存在：${rootPath}`); }
  const rootRow = db.prepare('SELECT id,path FROM library_root WHERE path=?').get(rootPath);
  if (!rootRow) throw new Error(`目标库根未登记：${rootPath}`);
  if (!Array.isArray(paths) || !paths.length) throw new Error('至少选择一个游戏目录');
  if (paths.length > 100) throw new Error('单次最多导入 100 个目录');
  const unique = [...new Set(paths.map((value) => String(value ?? '').trim()).filter(Boolean))];
  const titles = sourcePostTitleMap(sourcePostTitles, unique);
  const type = typeOf(contentType);
  const plans = planDirectories(rootRow, rootPath, realRoot, unique, moveFiles, checkDuplicates);
  const summary = (results) => ({ root: rootPath, contentType: type, total: unique.length, results,
    counts: results.reduce((acc, entry) => { acc[entry.status] = (acc[entry.status] ?? 0) + 1; return acc; }, {}) });
  const preflight = () => {
    if (db.prepare('SELECT path FROM library_root WHERE id=?').get(rootRow.id)?.path !== rootPath) {
      throw new ReviewError('目标库根已变动，请重新选择', 409, 'IMPORT_ROOT_STALE');
    }
    return buildPreview(db, plans, { checkDuplicates, type, deferMetadata });
  };
  if (!execute) {
    db.exec('SAVEPOINT direct_import_preview');
    try { return summary(preflight().entries); }
    finally { db.exec('RELEASE direct_import_preview'); }
  }

  const { decisions, invalid } = decisionMap(duplicateDecisions, unique);
  // Rebuild the full plan under the same write transaction used for admissions.
  // No inserts (including metadata) or copies occur until all reviews validate.
  return transaction(db, () => {
    const { entries: preview, keepScopes } = preflight();
    let requiresReview = invalid;
    for (const entry of preview) {
      const decision = decisions.get(entry.path);
      if (entry.status !== 'ready') {
        if (decisions.has(entry.path)) { requiresReview = true; entry.reviewRequired = true; }
        continue;
      }
      if (((entry.matches.length || decisions.has(entry.path)) && (!decision || decision.reviewKey !== entry.reviewKey))
        || (entry.pathConflict && decision?.choice !== KEEP_EXISTING)
        || (decision?.choice === KEEP_NEW && !verifyKeepKey(db, decision.scopeKey, keepScopes.get(entry.path)))) {
        requiresReview = true;
        entry.reviewRequired = true;
      }
    }
    if (requiresReview) return { ...summary(preview), requiresReview: true };
    return summary(preview.map((entry, index) => {
      if (entry.status !== 'ready') return entry;
      const choice = decisions.get(entry.path)?.choice;
      if (choice === KEEP_EXISTING) return { ...entry, status: 'skipped', message: '已按确认跳过，未写入或复制' };
      try { return admit(db, plans[index], { type, deferMetadata, sourcePostTitle: titles.get(entry.path),
        replace: choice === KEEP_NEW ? entry.keepNew : null }); }
      catch (error) { return { path: entry.path, status: 'error', message: error.message }; }
    }));
  });
}
