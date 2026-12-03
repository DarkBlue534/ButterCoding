// relocation.mjs —— 目录迁移的机械层：不决定命名、封面、MTool 或业务策略。
//
// 只提供同卷 rename、跨卷 copy（staging → 校验 → 最终 rename）、失败清理、
// 进度/取消和只读目录校验。数据库位置更新、日志和业务回滚由调用方通过
// release-placement / rename 的共用接口完成。
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, cpSync } from 'node:fs';
import { win32 } from 'node:path';
import { probePath } from './rename.mjs';

export const STAGING_DIR = '_迁移中';
const MAX_SCAN_ENTRIES = 50000;

export class RelocationError extends Error {
  constructor(message, status = 400, code = 'RELOCATION_INVALID', extra = {}) {
    super(message);
    this.name = 'RelocationError';
    Object.assign(this, { status, code, ...extra });
  }
}

const fail = (message, code = 'RELOCATION_INVALID', extra = {}) => {
  throw new RelocationError(message, 400, code, extra);
};

export function sameVolume(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false;
  return win32.parse(left).root.toLowerCase() === win32.parse(right).root.toLowerCase();
}

export function assertNotDriveRoot(path) {
  if (typeof path !== 'string' || !/^[a-z]:[\\/]/i.test(path)) fail('必须是盘符绝对路径', 'PATH_INVALID');
  if (win32.parse(path).root.toLowerCase() === path.toLowerCase()) fail('不能直接操作盘符根目录', 'ROOT_DRIVE');
  return path;
}

// Recursive size estimate. Only used for planning; never writes.
export function measureDirectory(path, fileSystem, { maxEntries = MAX_SCAN_ENTRIES } = {}) {
  let bytes = 0;
  let files = 0;
  let visited = 0;
  const queue = [path];
  while (queue.length) {
    const dir = queue.pop();
    let names;
    try { names = fileSystem.readdir(dir); } catch { return null; }
    for (const name of names) {
      if (typeof name !== 'string') continue;
      if (++visited > maxEntries) return null;
      const full = win32.join(dir, name);
      let stat;
      try { stat = fileSystem.stat(full); } catch { continue; }
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) queue.push(full);
      else if (stat.isFile()) {
        files++;
        bytes += Number(stat.size) || 0;
      }
    }
  }
  return { bytes, files };
}

// Build a stable relative-file manifest. The optional hash is off by default
// because P2 can enable it for small batches without slowing large copies.
export function snapshotDirectory(path, { fileSystem = null, hash = false, maxEntries = MAX_SCAN_ENTRIES, signal = null } = {}) {
  const files = [];
  let bytes = 0;
  let visited = 0;
  const walk = (dir, prefix) => {
    if (signal?.aborted) throw new RelocationError('迁移已取消', 409, 'CANCELLED');
    const names = fileSystem ? fileSystem.readdir(dir) : readdirSync(dir);
    for (const name of names.sort()) {
      if (typeof name !== 'string') continue;
      if (++visited > maxEntries) fail('目录文件过多，已停止', 'TOO_MANY_ENTRIES');
      const full = fileSystem ? win32.join(dir, name) : win32.join(dir, name);
      const stat = fileSystem ? fileSystem.stat(full) : lstatSync(full);
      const rel = prefix ? `${prefix}/${name}` : name;
      if (stat.isSymbolicLink()) fail(`目录含链接，拒绝迁移：${rel}`, 'SYMLINK_UNSAFE');
      if (stat.isDirectory()) walk(full, rel);
      else if (stat.isFile()) {
        const size = Number(stat.size) || 0;
        bytes += size;
        files.push({ rel, size, ...(hash ? { sha256: hashFile(full) } : {}) });
      }
    }
  };
  walk(path, '');
  files.sort((a, b) => a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0);
  return { files, filesCount: files.length, bytes };
}

function hashFile(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function copyTree(source, target, { fileSystem = null } = {}) {
  if (!fileSystem) {
    mkdirSync(target);
    for (const child of readdirSync(source)) cpSync(win32.join(source, child), win32.join(target, child), {
      recursive: true, errorOnExist: true, force: false,
    });
    return;
  }
  fileSystem.mkdir(target);
  for (const child of fileSystem.readdir(source)) {
    const from = win32.join(source, child);
    const to = win32.join(target, child);
    const stat = fileSystem.stat(from);
    if (stat.isSymbolicLink()) fail(`目录含链接，拒绝复制：${child}`, 'SYMLINK_UNSAFE');
    if (stat.isDirectory()) copyTree(from, to, { fileSystem });
    else fileSystem.copyFile(from, to);
  }
}

function verifyCopy(source, target, { fileSystem = null, hash = false } = {}) {
  const before = snapshotDirectory(source, { fileSystem, hash, signal: null });
  const after = snapshotDirectory(target, { fileSystem, hash, signal: null });
  if (before.filesCount !== after.filesCount || before.bytes !== after.bytes) {
    fail(`复制校验失败：文件数/字节不一致（${before.filesCount}/${before.bytes} → ${after.filesCount}/${after.bytes}）`, 'COPY_VERIFY_FAILED');
  }
  const left = new Map(before.files.map((entry) => [entry.rel, entry]));
  for (const entry of after.files) {
    const expected = left.get(entry.rel);
    if (!expected || expected.size !== entry.size) fail(`复制校验失败：相对路径不一致（${entry.rel}）`, 'COPY_VERIFY_FAILED');
    if (hash && expected.sha256 !== entry.sha256) fail(`复制校验失败：哈希不一致（${entry.rel}）`, 'COPY_VERIFY_FAILED');
  }
  return { files: after.filesCount, bytes: after.bytes };
}

export function prepareTargetRoot(targetPath, { fileSystem = null } = {}) {
  assertNotDriveRoot(targetPath);
  let stat = probePath(fileSystem ?? fakeFs(), targetPath);
  if (stat && (stat.isSymbolicLink() || !stat.isDirectory())) fail('目标库根已存在但不是普通目录', 'TARGET_ROOT_INVALID');
  if (!stat) {
    try {
      if (fileSystem) fileSystem.mkdir(targetPath, { recursive: true });
      else mkdirSync(targetPath, { recursive: true });
    } catch (error) { fail(`无法创建目标库根（${error?.code || error?.message || '失败'}）`, 'TARGET_ROOT_WRITE'); }
  }
  return targetPath;
}

function fakeFs() {
  return {
    readdir: readdirSync, stat: lstatSync, mkdir: mkdirSync, rename: renameSync, remove: rmSync,
    copyFile: (from, to) => cpSync(from, to, { errorOnExist: true, force: false }), readSmallFile: () => null,
  };
}

// Move one directory. Same-volume operations use POSIX-ish rename; cross-volume
// operations copy to staging, verify, then rename into place and remove staging.
export function moveDirectory(sourcePath, targetPath, {
  mode = 'rename', fileSystem = null, targetRoot = null, signal = null, hash = false, onProgress = null,
} = {}) {
  if (!sourcePath || !targetPath) fail('缺少源目录或目标目录');
  assertNotDriveRoot(targetPath);
  const sourceStat = probePath(fileSystem ?? fakeFs(), sourcePath);
  if (!sourceStat) fail(`源目录不存在：${sourcePath}`, 'SOURCE_MISSING');
  if (sourceStat.isSymbolicLink()) fail('源目录是链接，拒绝迁移', 'SOURCE_IS_LINK');
  if (!sourceStat.isDirectory()) fail('源路径不是目录', 'SOURCE_NOT_DIRECTORY');
  if (probePath(fileSystem ?? fakeFs(), targetPath)) fail(`目标目录已存在：${targetPath}`, 'TARGET_EXISTS');
  if (signal?.aborted) throw new RelocationError('迁移已取消', 409, 'CANCELLED');
  const fsx = fileSystem ?? fakeFs();
  if (mode === 'rename') {
    if (!sameVolume(sourcePath, targetPath)) fail('跨卷不能 rename，请使用 copy', 'CROSS_VOLUME');
    fsx.mkdir(win32.dirname(targetPath), { recursive: true });
    try { fsx.rename(sourcePath, targetPath); }
    catch (error) { throw new RelocationError(`移动目录失败：${error?.message || error}`, 500, 'MOVE_FAILED', { cause: error }); }
    onProgress?.({ phase: 'renamed', sourcePath, targetPath });
    return { mode, moved: true, copied: false, sourcePath, targetPath, files: null, bytes: null };
  }
  if (mode !== 'copy') fail(`未知迁移方式：${mode}`, 'MODE_INVALID');
  const root = targetRoot || win32.dirname(targetPath);
  prepareTargetRoot(root, { fileSystem: fileSystem ?? fakeFs() });
  const parent = win32.dirname(targetPath);
  fsx.mkdir(parent, { recursive: true });
  const staging = win32.join(root, STAGING_DIR, randomUUID());
  fsx.mkdir(win32.dirname(staging), { recursive: true });
  try {
    onProgress?.({ phase: 'copying', sourcePath, staging });
    copyTree(sourcePath, staging, { fileSystem });
    if (signal?.aborted) throw new RelocationError('迁移已取消', 409, 'CANCELLED');
    const verified = verifyCopy(sourcePath, staging, { fileSystem, hash });
    onProgress?.({ phase: 'verified', files: verified.files, bytes: verified.bytes });
    if (probePath(fsx, targetPath)) fail(`目标目录已存在：${targetPath}`, 'TARGET_EXISTS');
    fsx.rename(staging, targetPath);
    onProgress?.({ phase: 'promoted', targetPath });
    return { mode, moved: false, copied: true, sourcePath, targetPath, staging: null, ...verified };
  } catch (error) {
    try { fsx.remove(staging, { recursive: true, force: true }); } catch { /* best effort */ }
    throw error;
  }
}

export function removeDirectory(path, { fileSystem = null } = {}) {
  if (!path) return false;
  try {
    if (fileSystem) fileSystem.remove(path, { recursive: true, force: true });
    else rmSync(path, { recursive: true, force: true });
    return true;
  } catch { return false; }
}
