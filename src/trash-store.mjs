// trash-store.mjs —— 版本级软删除（需求 7.10 D-1..D-4）
//
// 约定：
// - 游戏目录永远只从「库根 + release.rel_path」推导，绝不接受外部传入的绝对路径；
// - 移动只在同一个库根内进行：<库根>\<rel_path> → <库根>\_垃圾桶\<YYYYMMDD-HHmmss[-随机]>\<rel_path>；
// - 只对磁盘做 rename / mkdir / 递归删除，不复制、不覆盖、不跟随链接；
// - 重复组可只回收库内登记（原目录留在原地）；这类记录的恢复/清空都不做文件操作；
// - 数据库写入都在事务里完成；移动成功但写库失败时把目录移动回原位，保证磁盘和数据库一致。
//
// 集成方（loadState / server / UI）注意：
// - 这些函数自己管理事务，不要再套 transaction()；
// - listTrash() 只返回未还原的记录；trashedReleaseIds() 给 loadState 用来排除已软删除的版本；
// - emptyTrash/emptyAllTrash 默认同时删除 release 行（永久删除，无法还原），可用 purgeRelease=false 保留。
import { randomBytes } from 'node:crypto';
import {
  chmodSync, lstatSync, mkdirSync, readdirSync, realpathSync, renameSync, rmdirSync, unlinkSync,
} from 'node:fs';
import { win32 } from 'node:path';
import { ReviewError, transaction } from './review-store.mjs';

export const TRASH_DIR_NAME = '_垃圾桶';

const STAMP = /^\d{8}-\d{6}(?:-[0-9a-f]{6})?$/;
const DRIVE = /^[A-Za-z]:[\\/]/;
const INVALID_PART = /[<>:"/\\|?*\x00-\x1f]|[. ]$|^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const DAY_MS = 86400000;

const fail = (message, status, code, extra = {}) => new ReviewError(message, status, code, extra);
const unsafe = (message) => fail(message, 409, 'TRASH_UNSAFE');
const invalid = (message) => fail(message, 400, 'INVALID');
const idValue = (id) => Number.isSafeInteger(id) && id > 0;
const canon = (value) => win32.normalize(value).replace(/\\+$/, '').toLowerCase();
const dirName = (value) => win32.basename(value);
const isPlainPart = (part) => Boolean(part) && !INVALID_PART.test(part);

const nodeFs = {
  lstat: (path) => lstatSync(path),
  realpath: (path) => realpathSync.native(path),
  readdir: (path) => readdirSync(path),
  mkdir: (path, options) => mkdirSync(path, options),
  rename: (source, target) => renameSync(source, target),
  rmdir: (path) => rmdirSync(path),
  unlink: (path) => unlinkSync(path),
  chmod: (path, mode) => chmodSync(path, mode),
};
const fs = (fileSystem) => fileSystem ?? nodeFs;

// ---------- 路径安全 ----------
function libraryRootPath(value) {
  if (typeof value !== 'string' || !DRIVE.test(value)) {
    throw unsafe('库根必须是合法的 Windows 盘符绝对路径，无法安全操作垃圾桶');
  }
  const root = win32.normalize(value);
  const parts = (root.length === 3 ? [] : root.slice(3)).split(/[\\/]/).filter(Boolean);
  if (parts.some((part) => !isPlainPart(part))) throw unsafe('库根路径包含非法目录名，无法安全操作垃圾桶');
  return root.length === 3 ? root : root.replace(/\\+$/, '');
}

function safeRelative(value) {
  if (typeof value !== 'string' || !value || win32.isAbsolute(value) || /^[\\/]{2}/.test(value)) return null;
  const parts = value.split(/[\\/]/);
  if (parts.some((part) => !isPlainPart(part) || part === '.' || part === '..')) return null;
  return parts.join('\\');
}

function releaseContext(row) {
  const root = libraryRootPath(row.root);
  const relPath = safeRelative(row.relPath);
  if (!relPath || canon(relPath.split('\\')[0]) === canon(TRASH_DIR_NAME)) {
    throw unsafe('版本保存的相对路径无效（不能包含 ..、盘符、UNC 或链接），拒绝移动');
  }
  const absolutePath = win32.join(root, relPath);
  const relative = win32.relative(root, absolutePath);
  if (!safeRelative(relative) || canon(relative) !== canon(relPath)) {
    throw unsafe('版本路径不在库根内，拒绝移动');
  }
  return { root, relPath, absolutePath };
}

// 从盘符根开始逐级 lstat：祖先必须是普通目录、不是链接/junction、真实路径与字面路径一致
// （一致性检查同时拒绝 8.3 短名别名）。requireFull=false 时遇到不存在就停下，供「创建前校验」用。
function assertPlainAncestors(absolutePath, fileSystem, { requireFull = true } = {}) {
  const volume = win32.parse(absolutePath).root;
  if (!DRIVE.test(absolutePath) || /^[\\/]{2}/.test(absolutePath)) throw unsafe('路径不是盘符绝对路径，拒绝操作');
  const segments = absolutePath.slice(volume.length).split(/[\\/]/).filter(Boolean);
  let current = volume;
  const inspect = (path) => {
    let stat;
    try { stat = fileSystem.lstat(path); }
    catch (error) {
      if (error?.code === 'ENOENT') {
        if (requireFull) throw fail(`找不到路径或库根离线：${path}`, 404, 'TRASH_NOT_FOUND');
        return false;
      }
      throw fail(`无法读取路径（${error?.code || '未知错误'}）：${path}`, 409, 'TRASH_PATH_ACCESS');
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw unsafe(`路径不是普通目录，或存在链接/重定向：${path}`);
    }
    let real;
    try { real = fileSystem.realpath(path); }
    catch (error) { throw fail(`无法解析路径真实位置（${error?.code || '未知错误'}）：${path}`, 409, 'TRASH_PATH_ACCESS'); }
    if (canon(real) !== canon(path)) throw unsafe(`路径被短名或链接重定向：${path}`);
    return true;
  };
  if (!inspect(volume)) return false;
  for (const part of segments) {
    current = win32.join(current, part);
    if (!inspect(current)) return false;
  }
  return true;
}

function lstatPath(absolutePath, fileSystem, missingMessage) {
  try { return fileSystem.lstat(absolutePath); }
  catch (error) {
    if (error?.code === 'ENOENT') throw fail(missingMessage, 404, 'TRASH_NOT_FOUND');
    throw fail(`无法读取目录（${error?.code || '未知错误'}）：${absolutePath}`, 409, 'TRASH_PATH_ACCESS');
  }
}

function pathExists(absolutePath, fileSystem) {
  try { fileSystem.lstat(absolutePath); return true; }
  catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw fail(`无法检查路径（${error?.code || '未知错误'}）：${absolutePath}`, 409, 'TRASH_PATH_ACCESS');
  }
}

// 只读递归统计：不跟随 junction/符号链接；读取失败立即报错，不静默跳过。
function scanTree(absolutePath, fileSystem) {
  let filesCount = 0;
  let sizeBytes = 0;
  const walk = (directory) => {
    let names;
    try { names = fileSystem.readdir(directory); }
    catch (error) {
      if (error?.code === 'ENOENT') throw fail(`统计时目录已不存在：${directory}`, 404, 'TRASH_NOT_FOUND');
      throw fail(`无法读取目录（${error?.code || '未知错误'}）：${directory}`, 409, 'TRASH_PATH_ACCESS');
    }
    for (const name of names) {
      const child = win32.join(directory, name);
      let stat;
      try { stat = fileSystem.lstat(child); }
      catch (error) {
        if (error?.code === 'ENOENT') throw fail(`统计时文件已不存在：${child}`, 404, 'TRASH_NOT_FOUND');
        throw fail(`无法读取文件信息（${error?.code || '未知错误'}）：${child}`, 409, 'TRASH_PATH_ACCESS');
      }
      if (stat.isSymbolicLink()) continue; // 不跟随链接，也不把链接本身计入
      if (stat.isDirectory()) walk(child);
      else if (stat.isFile()) { filesCount++; sizeBytes += Number(stat.size) || 0; }
    }
  };
  walk(absolutePath);
  return { filesCount, sizeBytes };
}

const sameVolume = (a, b) => (a?.dev === undefined || b?.dev === undefined ? true : String(a.dev) === String(b.dev));

// ---------- 数据库行 ----------
const releaseSql = `SELECT r.id,r.work_id AS workId,r.library_root_id AS libraryRootId,r.rel_path AS relPath,
    w.display_name AS workName,lr.path AS root,lr.label AS rootLabel,lr.online AS rootOnline
  FROM release r JOIN work w ON w.id=r.work_id JOIN library_root lr ON lr.id=r.library_root_id WHERE r.id=?`;

const recordColumns = `SELECT t.id,t.release_id AS releaseId,t.work_id AS workId,t.library_root_id AS libraryRootId,
    t.original_rel_path AS originalRelPath,t.trashed_rel_path AS trashedRelPath,t.size_bytes AS sizeBytes,
    t.files_count AS filesCount,t.reason,t.trashed_at AS trashedAt,t.restored_at AS restoredAt,
    w.display_name AS workName,lr.path AS root,lr.label AS rootLabel,lr.online AS rootOnline
  FROM release_trash t LEFT JOIN work w ON w.id=t.work_id LEFT JOIN library_root lr ON lr.id=t.library_root_id`;
const openRecordSql = `${recordColumns} WHERE t.restored_at IS NULL`;
const recordSql = `${recordColumns} WHERE t.id=?`;
const openByReleaseSql = `${recordColumns} WHERE t.release_id=? AND t.restored_at IS NULL`;

function assertNotOverlapping(db, row, relPath) {
  const key = canon(relPath);
  const others = db.prepare('SELECT id,rel_path AS relPath FROM release WHERE library_root_id=? AND id<>?')
    .all(row.libraryRootId, row.id);
  if (others.some((other) => {
    const otherKey = canon(other.relPath);
    return otherKey.startsWith(`${key}\\`) || key.startsWith(`${otherKey}\\`);
  })) {
    throw fail('该版本目录与其他版本路径重叠，不能单独移入垃圾桶', 409, 'TRASH_CONFLICT');
  }
}

function normalizeReason(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw invalid('删除原因必须是文本');
  const reason = value.trim();
  if (reason.length > 500) throw invalid('删除原因最多 500 个字符');
  if (/[\x00-\x1f\x7f]/.test(reason)) throw invalid('删除原因不能包含控制字符');
  return reason || null;
}

const pad = (value) => String(value).padStart(2, '0');
function stampOf(now) {
  const date = now instanceof Date ? now : new Date(now);
  if (Number.isNaN(date.getTime())) throw invalid('垃圾桶时间戳无效');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-`
    + `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}
const randomSuffix = () => randomBytes(3).toString('hex');

// 分配 <库根>\_垃圾桶\<时间戳[-随机]>\，返回相对/绝对目标路径。只读，不创建目录。
function allocateTarget(root, relPath, now, fileSystem) {
  const base = stampOf(now);
  for (let attempt = 0; attempt < 10; attempt++) {
    const name = attempt === 0 ? base : `${base}-${randomSuffix()}`;
    const trashBaseRel = win32.join(TRASH_DIR_NAME, name);
    const trashBase = win32.join(root, trashBaseRel);
    if (pathExists(trashBase, fileSystem)) continue;
    return {
      trashBaseRel,
      trashBase,
      trashedRelPath: win32.join(trashBaseRel, relPath),
      target: win32.join(trashBase, relPath),
    };
  }
  throw fail('无法分配垃圾桶时间戳目录（同名目录过多），请稍后重试', 409, 'TRASH_CONFLICT');
}

// 严格判定「由本模块写入的垃圾桶相对路径」：_垃圾桶\<时间戳>\<rel_path>（至少三层）。
function trashPathParts(trashedRelPath) {
  const parts = trashedRelPath.split('\\').filter(Boolean);
  if (parts.length < 3) return null;
  if (canon(parts[0]) !== canon(TRASH_DIR_NAME)) return null;
  if (!STAMP.test(parts[1])) return null;
  return parts;
}

function removeEmptyDir(directory, fileSystem) {
  try { fileSystem.rmdir(directory); return true; } catch { return false; }
}

// 从 directory 开始向上清理空目录，直到垃圾桶根（不含垃圾桶根本身）。
function pruneEmptyTrashParents(directory, trashRoot, fileSystem) {
  let current = directory;
  while (canon(current) !== canon(trashRoot) && canon(current) !== canon(win32.dirname(current))) {
    if (!removeEmptyDir(current, fileSystem)) return;
    current = win32.dirname(current);
  }
}

function unlinkPath(absolutePath, fileSystem) {
  try { fileSystem.unlink(absolutePath); return; }
  catch (error) {
    if (error?.code === 'ENOENT') return;
    // Windows 只读文件需要先去掉只读属性再删；只对文件本身操作，不跟随链接。
    if (error?.code === 'EPERM' || error?.code === 'EACCES') {
      try { fileSystem.chmod(absolutePath, 0o666); } catch { /* 继续尝试删除 */ }
      try { fileSystem.unlink(absolutePath); return; }
      catch (retry) { if (retry?.code === 'ENOENT') return; error = retry; }
    }
    throw fail(`永久删除失败（${error?.code || '未知错误'}）：${absolutePath}`, 409, 'TRASH_MOVE_FAILED');
  }
}

// 递归永久删除，不跟随任何链接（链接本身只 unlink）；顶层若是链接则拒绝。
function removeTree(absolutePath, fileSystem, { isRoot = true } = {}) {
  let stat;
  try { stat = fileSystem.lstat(absolutePath); }
  catch (error) {
    if (error?.code === 'ENOENT') return;
    throw fail(`永久删除前无法读取路径（${error?.code || '未知错误'}）：${absolutePath}`, 409, 'TRASH_MOVE_FAILED');
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    if (isRoot && stat.isSymbolicLink()) throw unsafe(`垃圾桶中的路径是链接，拒绝跟随删除：${absolutePath}`);
    unlinkPath(absolutePath, fileSystem);
    return;
  }
  let names;
  try { names = fileSystem.readdir(absolutePath); }
  catch (error) {
    if (error?.code === 'ENOENT') return;
    throw fail(`永久删除前无法读取目录（${error?.code || '未知错误'}）：${absolutePath}`, 409, 'TRASH_MOVE_FAILED');
  }
  for (const name of names) removeTree(win32.join(absolutePath, name), fileSystem, { isRoot: false });
  try { fileSystem.rmdir(absolutePath); }
  catch (error) {
    if (error?.code === 'ENOENT') return;
    throw fail(`永久删除目录失败（${error?.code || '未知错误'}）：${absolutePath}`, 409, 'TRASH_MOVE_FAILED');
  }
}

function ageInDays(trashedAt, now) {
  const match = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(String(trashedAt ?? ''));
  if (!match) return null;
  const at = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]),
    Number(match[4]), Number(match[5]), Number(match[6])).getTime();
  const diff = now.getTime() - at;
  return diff <= 0 ? 0 : Math.floor(diff / DAY_MS);
}

// ---------- 预览（D-3：显示「将移动 N 个文件（X GB）」） ----------
export function planTrashRelease(db, { releaseId, fileSystem } = {}) {
  if (!idValue(releaseId)) throw invalid('版本编号无效');
  const files = fs(fileSystem);
  const row = db.prepare(releaseSql).get(releaseId);
  if (!row) throw fail('版本不存在或已变动，请刷新列表', 404, 'TRASH_NOT_FOUND');
  if (db.prepare(openByReleaseSql).get(releaseId)) {
    throw fail('该版本已在垃圾桶中，不能重复删除', 409, 'TRASH_CONFLICT');
  }
  const { root, relPath, absolutePath } = releaseContext(row);
  assertNotOverlapping(db, row, relPath);
  const stat = lstatPath(absolutePath, files, '找不到该版本的游戏目录，库根可能离线或目录已被移动');
  if (stat.isSymbolicLink()) throw unsafe(`版本目录是链接，拒绝移动：${absolutePath}`);
  if (!stat.isDirectory()) throw unsafe(`版本路径不是普通目录，拒绝移动：${absolutePath}`);
  assertPlainAncestors(absolutePath, files);
  const { filesCount, sizeBytes } = scanTree(absolutePath, files);
  return {
    releaseId: row.id,
    workId: row.workId,
    workName: row.workName ?? dirName(relPath),
    root,
    relPath,
    absolutePath,
    filesCount,
    sizeBytes,
  };
}

// Only called under the caller's BEGIN IMMEDIATE, after confirming a server-rebuilt range.
// An empty trashed_rel_path is not a valid physical trash path. Older binaries reject
// it instead of operating on the original folder or on the library root.
const isRegistrationOnly = (record) => record.trashedRelPath === '';
export function trashReleaseRegistrationsInTransaction(db, releaseIds) {
  if (!db.isTransaction) throw new Error('Registration trash requires a transaction');
  if (!Array.isArray(releaseIds) || !releaseIds.length || !releaseIds.every(idValue)
      || new Set(releaseIds).size !== releaseIds.length) throw invalid('要回收的版本编号无效');
  const active = db.prepare(`SELECT id,work_id AS workId,library_root_id AS libraryRootId,rel_path AS relPath
    FROM release WHERE id=? AND NOT EXISTS (
      SELECT 1 FROM release_trash t WHERE t.release_id=release.id AND t.restored_at IS NULL)`);
  const insert = db.prepare(`INSERT INTO release_trash
    (release_id,work_id,library_root_id,original_rel_path,trashed_rel_path,reason)
    VALUES (?,?,?,?,'','重复检测：只回收平台登记')`);
  return releaseIds.map((releaseId) => {
    const row = active.get(releaseId);
    if (!row) throw fail('该版本不存在或已在垃圾桶中', 409, 'TRASH_CONFLICT');
    const { changes, lastInsertRowid } = insert.run(row.id, row.workId, row.libraryRootId, row.relPath);
    if (changes !== 1) throw fail('未能回收版本登记', 409, 'TRASH_CONFLICT');
    return { trashId: Number(lastInsertRowid), releaseId };
  });
}

// ---------- 软删除（D-1） ----------
// 返回 { trashId, trashedRelPath }；目录移动和 release_trash 记录要么都成功，要么都回滚。
export function trashRelease(db, { releaseId, reason = null, fileSystem, now = new Date() } = {}) {
  if (!idValue(releaseId)) throw invalid('版本编号无效');
  const files = fs(fileSystem);
  const cleanReason = normalizeReason(reason);
  return transaction(db, () => {
    const row = db.prepare(releaseSql).get(releaseId);
    if (!row) throw fail('版本不存在或已变动，请刷新列表', 404, 'TRASH_NOT_FOUND');
    if (db.prepare(openByReleaseSql).get(releaseId)) {
      throw fail('该版本已在垃圾桶中，不能重复删除', 409, 'TRASH_CONFLICT');
    }
    const { root, relPath, absolutePath } = releaseContext(row);
    assertNotOverlapping(db, row, relPath);

    const sourceStat = lstatPath(absolutePath, files, '找不到该版本的游戏目录，库根可能离线或目录已被移动');
    if (sourceStat.isSymbolicLink()) throw unsafe(`版本目录是链接，拒绝移动：${absolutePath}`);
    if (!sourceStat.isDirectory()) throw unsafe(`版本路径不是普通目录，拒绝移动：${absolutePath}`);
    assertPlainAncestors(absolutePath, files);
    const { filesCount, sizeBytes } = scanTree(absolutePath, files);

    // 垃圾桶根必须存在或是普通目录；已存在但不安全（链接/文件）就直接拒绝。
    const trashRoot = win32.join(root, TRASH_DIR_NAME);
    if (pathExists(trashRoot, files)) assertPlainAncestors(trashRoot, files);

    const { trashBase, target, trashedRelPath } = allocateTarget(root, relPath, now, files);
    const targetParent = win32.dirname(target);
    const cleanupTargetDirs = () => {
      if (canon(targetParent) !== canon(trashBase)) removeEmptyDir(targetParent, files);
      removeEmptyDir(trashBase, files);
    };
    try { files.mkdir(targetParent, { recursive: true }); }
    catch (error) { throw fail(`无法创建垃圾桶目录（${error?.code || '未知错误'}）：${targetParent}`, 409, 'TRASH_MOVE_FAILED'); }

    try {
      assertPlainAncestors(targetParent, files);
      const targetStat = lstatPath(targetParent, files, '垃圾桶目录创建后不可用');
      if (!sameVolume(sourceStat, targetStat)) {
        throw fail('游戏目录与垃圾桶不在同一个磁盘卷，拒绝跨卷移动', 409, 'TRASH_CROSS_VOLUME');
      }
      try { files.rename(absolutePath, target); }
      catch (error) {
        cleanupTargetDirs();
        if (error?.code === 'EXDEV') {
          throw fail('游戏目录与垃圾桶不在同一个磁盘卷，拒绝跨卷移动', 409, 'TRASH_CROSS_VOLUME');
        }
        throw fail(`移动游戏目录到垃圾桶失败（${error?.code || '未知错误'}）：${absolutePath}`, 409, 'TRASH_MOVE_FAILED');
      }
    } catch (error) {
      cleanupTargetDirs();
      throw error;
    }

    let trashId;
    try {
      trashId = Number(db.prepare(`INSERT INTO release_trash
        (release_id,work_id,library_root_id,original_rel_path,trashed_rel_path,size_bytes,files_count,reason)
        VALUES (?,?,?,?,?,?,?,?)`)
        .run(row.id, row.workId, row.libraryRootId, relPath, trashedRelPath, sizeBytes, filesCount, cleanReason).lastInsertRowid);
    } catch (error) {
      // 数据库写失败：把目录移动回原位，再让事务回滚。回滚失败时显式报错，不留下错误状态。
      try { files.rename(target, absolutePath); }
      catch (restoreError) {
        throw fail(`写入垃圾桶记录失败且目录回滚失败，请手动检查：${absolutePath}`, 500, 'TRASH_ROLLBACK_FAILED', {
          absolutePath, target, reason: String(restoreError?.message ?? restoreError),
        });
      }
      cleanupTargetDirs();
      throw fail(`写入垃圾桶记录失败，已回滚移动（${error?.message || '未知错误'}）`, 500, 'TRASH_MOVE_FAILED');
    }
    return { trashId, trashedRelPath };
  });
}

// ---------- 垃圾桶视图（D-2） ----------
export function listTrash(db, { now = new Date() } = {}) {
  const reference = now instanceof Date ? now : new Date(now);
  return db.prepare(`${openRecordSql} ORDER BY t.trashed_at DESC,t.id DESC`).all().map((row) => {
    let root = null;
    let originalPath = null;
    let trashedPath = null;
    try {
      root = libraryRootPath(row.root);
      const originalRel = safeRelative(row.originalRelPath);
      const trashedRel = safeRelative(row.trashedRelPath);
      if (originalRel) originalPath = win32.join(root, originalRel);
      if (trashedRel) trashedPath = win32.join(root, trashedRel);
    } catch { /* 库根配置异常时照常列出记录，路径留空让界面提示 */ }
    return {
      id: row.id,
      releaseId: row.releaseId,
      workId: row.workId,
      workName: row.workName ?? (row.originalRelPath ? dirName(row.originalRelPath) : null),
      libraryRootId: row.libraryRootId,
      rootLabel: row.rootLabel ?? null,
      root,
      rootOnline: Boolean(row.rootOnline),
      originalRelPath: row.originalRelPath,
      originalPath,
      trashedRelPath: isRegistrationOnly(row) ? null : row.trashedRelPath,
      trashedPath,
      ...(isRegistrationOnly(row) && { filesMoved: false }),
      filesCount: Number(row.filesCount ?? 0),
      sizeBytes: Number(row.sizeBytes ?? 0),
      reason: row.reason ?? null,
      trashedAt: row.trashedAt,
      ageDays: ageInDays(row.trashedAt, reference),
    };
  });
}

// 供 loadState 排除未还原的软删除版本。
export function trashedReleaseIds(db) {
  return new Set(db.prepare('SELECT DISTINCT release_id AS releaseId FROM release_trash WHERE restored_at IS NULL ORDER BY release_id')
    .all().map((row) => row.releaseId));
}

// Logical trash never touched a path. Only expose the same registration again, and
// refuse to restore/purge it if another workflow changed its identity while hidden.
function assertSameRegistration(db, record) {
  const release = db.prepare(`SELECT work_id AS workId,library_root_id AS libraryRootId,rel_path AS relPath
    FROM release WHERE id=?`).get(record.releaseId);
  if (!release) throw fail('版本不存在或已删除', 404, 'TRASH_NOT_FOUND');
  if (release.workId !== record.workId || release.libraryRootId !== record.libraryRootId
      || release.relPath !== record.originalRelPath) {
    throw fail('版本登记已变化，与垃圾桶记录不一致，请刷新并检查', 409, 'TRASH_CONFLICT');
  }
  return release;
}

// ---------- 还原（D-2） ----------
export function restoreTrash(db, { trashId, fileSystem } = {}) {
  if (!idValue(trashId)) throw invalid('垃圾桶记录编号无效');
  const files = fs(fileSystem);
  return transaction(db, () => {
    const record = db.prepare(recordSql).get(trashId);
    if (!record) throw fail('垃圾桶记录不存在或已彻底清空', 404, 'TRASH_NOT_FOUND');
    if (record.restoredAt !== null) throw fail('该条目已经还原，不能重复操作', 409, 'TRASH_CONFLICT');
    if (isRegistrationOnly(record)) {
      const release = assertSameRegistration(db, record);
      const restored = db.prepare(`UPDATE release_trash SET restored_at=datetime('now','localtime')
        WHERE id=? AND restored_at IS NULL RETURNING restored_at AS restoredAt`).get(trashId);
      if (!restored) throw fail('未能恢复版本登记', 409, 'TRASH_CONFLICT');
      return { restored: true, trashId, releaseId: record.releaseId, relPath: release.relPath,
        filesMoved: false, absolutePath: null, sizeBytes: 0, filesCount: 0, restoredAt: restored.restoredAt };
    }
    const root = libraryRootPath(record.root);
    const originalRel = safeRelative(record.originalRelPath);
    const trashedRel = safeRelative(record.trashedRelPath);
    if (!originalRel || !originalRel.length) throw unsafe('垃圾桶记录缺少原始路径，拒绝还原');
    if (!trashedRel || !trashPathParts(trashedRel)) throw unsafe('垃圾桶记录中的路径不在 _垃圾桶 下，拒绝还原');

    const release = db.prepare('SELECT id,rel_path AS relPath FROM release WHERE id=?').get(record.releaseId);
    if (!release) throw fail('版本不存在或已删除，无法还原', 404, 'TRASH_NOT_FOUND');
    if (canon(release.relPath) !== canon(originalRel)) {
      throw fail('版本路径已变化，与原位置不一致，不能自动还原', 409, 'TRASH_CONFLICT');
    }

    const trashedAbsolute = win32.join(root, trashedRel);
    const originalAbsolute = win32.join(root, originalRel);
    const originalParent = win32.dirname(originalAbsolute);
    if (canon(win32.relative(root, originalAbsolute)) !== canon(originalRel)) {
      throw unsafe('原始路径不在库根内，拒绝还原');
    }

    const sourceStat = lstatPath(trashedAbsolute, files, '垃圾桶中的目录已不存在，可能已被手动删除');
    if (sourceStat.isSymbolicLink()) throw unsafe(`垃圾桶中的路径是链接，拒绝还原：${trashedAbsolute}`);
    if (!sourceStat.isDirectory()) throw unsafe(`垃圾桶中的路径不是普通目录，拒绝还原：${trashedAbsolute}`);
    assertPlainAncestors(trashedAbsolute, files);
    if (pathExists(originalAbsolute, files)) {
      throw fail('原位置已存在同名目录或文件，拒绝覆盖；请先处理冲突后重试', 409, 'TRASH_CONFLICT');
    }
    // 原路径的已存在祖先必须是普通目录；缺失部分稍后重建。
    assertPlainAncestors(originalParent, files, { requireFull: false });

    try { files.mkdir(originalParent, { recursive: true }); }
    catch (error) { throw fail(`无法重建原目录（${error?.code || '未知错误'}）：${originalParent}`, 409, 'TRASH_MOVE_FAILED'); }
    assertPlainAncestors(originalParent, files);

    const parentStat = lstatPath(originalParent, files, '重建后的原目录不可用');
    if (!sameVolume(sourceStat, parentStat)) {
      throw fail('垃圾桶与原位置不在同一个磁盘卷，拒绝跨卷还原', 409, 'TRASH_CROSS_VOLUME');
    }

    try { files.rename(trashedAbsolute, originalAbsolute); }
    catch (error) {
      if (error?.code === 'EXDEV') throw fail('垃圾桶与原位置不在同一个磁盘卷，拒绝跨卷还原', 409, 'TRASH_CROSS_VOLUME');
      throw fail(`从垃圾桶还原失败（${error?.code || '未知错误'}）：${trashedAbsolute}`, 409, 'TRASH_MOVE_FAILED');
    }
    try {
      db.prepare("UPDATE release_trash SET restored_at=datetime('now','localtime') WHERE id=? AND restored_at IS NULL").run(trashId);
    } catch (error) {
      try { files.rename(originalAbsolute, trashedAbsolute); }
      catch (rollbackError) {
        throw fail(`写入还原记录失败且目录回滚失败，请手动检查：${originalAbsolute}`, 500, 'TRASH_ROLLBACK_FAILED', {
          absolutePath: originalAbsolute, target: trashedAbsolute, reason: String(rollbackError?.message ?? rollbackError),
        });
      }
      throw fail(`写入还原记录失败，已回滚移动（${error?.message || '未知错误'}）`, 500, 'TRASH_MOVE_FAILED');
    }
    const restored = db.prepare('SELECT restored_at AS restoredAt FROM release_trash WHERE id=?').get(trashId);
    // 时间戳目录已空则顺手清掉，避免 _垃圾桶 里堆积空目录（尽力而为）。
    pruneEmptyTrashParents(win32.dirname(trashedAbsolute), win32.join(root, TRASH_DIR_NAME), files);
    return {
      restored: true,
      trashId,
      releaseId: record.releaseId,
      relPath: originalRel,
      absolutePath: originalAbsolute,
      sizeBytes: Number(record.sizeBytes ?? 0),
      filesCount: Number(record.filesCount ?? 0),
      restoredAt: restored?.restoredAt ?? null,
    };
  });
}

// ---------- 彻底清空（D-2：手动、只删桶内记录指向的路径） ----------
function emptyTarget(record, files) {
  const root = libraryRootPath(record.root);
  const trashedRel = safeRelative(record.trashedRelPath);
  const parts = trashedRel ? trashPathParts(trashedRel) : null;
  if (!parts) throw unsafe('垃圾桶记录中的路径不在 _垃圾桶 下，拒绝永久删除');
  const absolutePath = win32.join(root, trashedRel);
  if (canon(win32.relative(root, absolutePath)) !== canon(trashedRel)) {
    throw unsafe('垃圾桶记录路径不在库根内，拒绝永久删除');
  }
  let missing = false;
  try { files.lstat(absolutePath); }
  catch (error) {
    if (error?.code !== 'ENOENT') throw fail(`无法读取垃圾桶路径（${error?.code || '未知错误'}）：${absolutePath}`, 409, 'TRASH_PATH_ACCESS');
    missing = true;
  }
  if (!missing) assertPlainAncestors(absolutePath, files);
  return { record, root, absolutePath, missing };
}

function purgeRecord(db, record, purgeRelease) {
  db.prepare('DELETE FROM release_trash WHERE id=?').run(record.id);
  if (purgeRelease) db.prepare('DELETE FROM release WHERE id=?').run(record.releaseId);
  return { filesCount: Number(record.filesCount ?? 0), sizeBytes: Number(record.sizeBytes ?? 0) };
}

export function emptyTrash(db, { trashId, fileSystem, purgeRelease = true } = {}) {
  if (!idValue(trashId)) throw invalid('垃圾桶记录编号无效');
  if (typeof purgeRelease !== 'boolean') throw invalid('purgeRelease 必须是布尔值');
  const files = fs(fileSystem);
  const record = db.prepare(recordSql).get(trashId);
  if (!record) throw fail('垃圾桶记录不存在或已彻底清空', 404, 'TRASH_NOT_FOUND');
  if (record.restoredAt !== null) throw fail('该条目已经还原，不在垃圾桶中', 409, 'TRASH_CONFLICT');
  if (isRegistrationOnly(record)) return transaction(db, () => {
    const current = db.prepare(recordSql).get(trashId);
    if (!current || current.restoredAt !== null || !isRegistrationOnly(current)) {
      throw fail('该条目已变动，不在垃圾桶中', 409, 'TRASH_CONFLICT');
    }
    assertSameRegistration(db, current);
    return { trashId, releaseId: current.releaseId, missingTarget: false, purgedRelease: purgeRelease,
      filesMoved: false, ...purgeRecord(db, current, purgeRelease) };
  });
  const { root, absolutePath, missing } = emptyTarget(record, files);
  if (!missing) {
    removeTree(absolutePath, files);
    pruneEmptyTrashParents(win32.dirname(absolutePath), win32.join(root, TRASH_DIR_NAME), files);
  }
  return transaction(db, () => ({
    trashId,
    releaseId: record.releaseId,
    missingTarget: missing,
    purgedRelease: purgeRelease,
    ...purgeRecord(db, record, purgeRelease),
  }));
}

export function emptyAllTrash(db, { fileSystem, purgeRelease = true } = {}) {
  if (typeof purgeRelease !== 'boolean') throw invalid('purgeRelease 必须是布尔值');
  const files = fs(fileSystem);
  const records = db.prepare(`${openRecordSql} ORDER BY t.id`).all();
  // 先整体校验所有目标，任何一条记录路径不安全就全部不动（永久删除不可撤销）。
  const targets = records.map((record) => {
    if (isRegistrationOnly(record)) {
      assertSameRegistration(db, record);
      return { record, registrationOnly: true };
    }
    return emptyTarget(record, files);
  });
  let count = 0;
  let filesCount = 0;
  let sizeBytes = 0;
  const releaseIds = [];
  let registrationOnlyCount = 0;
  for (const { record, root, absolutePath, missing, registrationOnly } of targets) {
    let purged;
    if (registrationOnly) {
      purged = emptyTrash(db, { trashId: record.id, purgeRelease });
      registrationOnlyCount++;
    } else {
      if (!missing) {
        removeTree(absolutePath, files);
        pruneEmptyTrashParents(win32.dirname(absolutePath), win32.join(root, TRASH_DIR_NAME), files);
      }
      purged = transaction(db, () => purgeRecord(db, record, purgeRelease));
    }
    count++;
    filesCount += purged.filesCount;
    sizeBytes += purged.sizeBytes;
    releaseIds.push(record.releaseId);
  }
  return { count, filesCount, sizeBytes, releaseIds, purgedRelease: purgeRelease,
    ...(registrationOnlyCount && { registrationOnlyCount }) };
}
