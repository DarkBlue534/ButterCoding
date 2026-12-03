// cover.mjs —— 封面文件保存（需求 A-2 / D25 / E-3）
//
// 设计要点：
// - 封面统一存 `<库根>\_封面\`；手动上传使用作品编号，批量字段事务使用含随机后缀的文件名以保留旧图至事务提交；
// - 只接受 JPEG / PNG / WebP（magic bytes），≤5MB，至少 1x1；不解码图片内容；
// - 同目录排他临时文件（wx + fsync）后 rename 原子替换，替换成功再清理旧扩展名文件；
// - 库根、`_封面` 目录和目标文件逐级校验，拒绝 junction / 符号链接 / 硬链接 / 越界路径；
// - 数据库更新与 edit_history 写在同一事务；cover_source='custom' 表示自动抓取不得覆盖。
//
// 对外契约：
//   detectImageType(buffer) -> 'jpg' | 'png' | 'webp' | null
//   saveCover(db, { workId, libraryRoot, data, fileSystem }) -> { changed, coverPath, path, mime, size, replaced }
//   stageMetadataCover(db, { workId, libraryRoot, data, fileSystem }) -> { coverPath, rollback, finish }
//   readCover(db, { workId, libraryRoot, fileSystem }) -> { path, mime, size } | null
//   removeCover(db, { workId, libraryRoot, fileSystem }) -> { changed, coverPath }
//   resolveCoverRoot(db, workId) -> 库根绝对路径 | null

import { randomBytes } from 'node:crypto';
import {
  closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync,
  renameSync, rmSync, writeSync,
} from 'node:fs';
import { win32 } from 'node:path';
import { ReviewError, transaction } from './review-store.mjs';

export const COVER_DIR = '_封面';
export const MAX_COVER_BYTES = 5 * 1024 * 1024;
export const COVER_TYPES = Object.freeze(['jpg', 'png', 'webp']);
const TYPE_EXT = Object.freeze({ jpg: 'jpg', png: 'png', webp: 'webp' });
const MIME = Object.freeze({ jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' });
const STALE_COVER = /^\d+\.(?:jpg|jpeg|png|webp)$/i;

function writeExclusive(file, data) {
  const fd = openSync(file, 'wx');
  try {
    writeSync(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export const defaultFileSystem = {
  stat: (path, options) => lstatSync(path, options),
  real: (path) => realpathSync.native(path),
  mkdir: (path, options) => mkdirSync(path, options),
  readdir: (path) => readdirSync(path),
  writeNewFile: writeExclusive,
  rename: (from, to) => renameSync(from, to),
  remove: (path, options) => rmSync(path, options),
};

const fail = (message, code = 'INVALID', status = 400) => { throw new ReviewError(message, status, code); };
const idValue = (id) => Number.isSafeInteger(id) && id > 0;
const canon = (value) => win32.normalize(value).replace(/\\+$/, '').toLowerCase();
// Windows 文件名合法性：拒绝非法字符、尾点/尾空格和保留设备名。
const validPart = (part) => Boolean(part)
  && !/[<>:"/\\|?*\x00-\x1f]|[. ]$|^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part);

// 按 magic bytes 判断图片类型；只认 JPEG / PNG / WebP，其余返回 null。
export function detectImageType(buffer) {
  if (!(buffer instanceof Uint8Array) || buffer.length < 4) return null;
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'jpg';
  if (buffer.length >= 8 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e
    && buffer[3] === 0x47 && buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a) return 'png';
  if (buffer.length >= 12 && buffer[0] === 0x52 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x46
    && buffer[8] === 0x57 && buffer[9] === 0x45 && buffer[10] === 0x42 && buffer[11] === 0x50) return 'webp';
  return null;
}

// 读取图片尺寸用于「至少 1x1」校验；仅做只读头解析，解析不出时返回 null（不因未知变体拒绝）。
function jpegDimensions(buffer) {
  let offset = 2;
  while (offset + 8 <= buffer.length) {
    if (buffer[offset] !== 0xff) { offset += 1; continue; }
    const marker = buffer[offset + 1];
    if (marker === 0xff) { offset += 1; continue; }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { offset += 2; continue; }
    if (marker === 0xd9 || marker === 0xda) return null;
    const length = buffer.readUInt16BE(offset + 2);
    if (length < 2) return null;
    const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSof) {
      if (offset + 9 > buffer.length) return null;
      return { height: buffer.readUInt16BE(offset + 5), width: buffer.readUInt16BE(offset + 7) };
    }
    offset += 2 + length;
  }
  return null;
}

function pngDimensions(buffer) {
  if (buffer.length < 24 || buffer.toString('latin1', 12, 16) !== 'IHDR') return null;
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

function webpDimensions(buffer) {
  if (buffer.length < 20) return null;
  const fourcc = buffer.toString('latin1', 12, 16);
  if (fourcc === 'VP8X') {
    // VP8X 载荷：flags(1) reserved(3) canvasWidth-1(3, LE) canvasHeight-1(3, LE)
    if (buffer.length < 30) return null;
    return {
      width: (buffer[24] | (buffer[25] << 8) | (buffer[26] << 16)) + 1,
      height: (buffer[27] | (buffer[28] << 8) | (buffer[29] << 16)) + 1,
    };
  }
  if (fourcc === 'VP8L') {
    if (buffer.length < 25 || buffer[20] !== 0x2f) return null;
    const bits = buffer.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
  }
  if (fourcc === 'VP8 ') {
    if (buffer.length < 30 || buffer[23] !== 0x9d || buffer[24] !== 0x01 || buffer[25] !== 0x2a) return null;
    return {
      width: (buffer[26] | (buffer[27] << 8)) & 0x3fff,
      height: ((buffer[27] >> 6) | (buffer[28] << 2) | ((buffer[29] & 0x03) << 10)) & 0x3fff,
    };
  }
  return null;
}

function imageDimensions(buffer, type) {
  try {
    if (type === 'jpg') return jpegDimensions(buffer);
    if (type === 'png') return pngDimensions(buffer);
    if (type === 'webp') return webpDimensions(buffer);
    return null;
  } catch {
    return null;
  }
}

// ---------- 路径与链接安全 ----------

function driveAbsolute(value) {
  if (typeof value !== 'string' || !/^[A-Za-z]:[\\/]/.test(value)) return null;
  const normalized = win32.normalize(value);
  const parts = normalized.slice(3).split(/[\\/]/).filter(Boolean);
  if (parts.some((part) => !validPart(part))) return null;
  return normalized.length === 3 ? normalized : normalized.replace(/\\+$/, '');
}

function inspectDirectory(dir, fileSystem, label) {
  let stat;
  try {
    stat = fileSystem.stat(dir, { bigint: true });
  } catch (error) {
    if (error instanceof ReviewError) throw error;
    if (['ENOENT', 'ENOTDIR'].includes(error?.code)) fail(`${label}不存在或不是目录：${dir}`, 'COVER_ROOT_INVALID', 409);
    fail(`无法检查${label}：${dir}（${error?.code || '读取失败'}）`, 'COVER_ROOT_INVALID', 409);
  }
  if (stat.isSymbolicLink()) fail(`拒绝使用链接/junction 的${label}：${dir}`, 'COVER_ROOT_INVALID', 409);
  if (!stat.isDirectory()) fail(`${label}不是普通目录：${dir}`, 'COVER_ROOT_INVALID', 409);
  let real;
  try { real = fileSystem.real(dir); }
  catch { fail(`无法解析${label}的真实路径：${dir}`, 'COVER_ROOT_INVALID', 409); }
  if (canon(real) !== canon(dir)) fail(`拒绝使用经链接重定向的${label}：${dir}`, 'COVER_ROOT_INVALID', 409);
  return stat;
}

function directoryExists(dir, fileSystem) {
  try {
    fileSystem.stat(dir, { bigint: true });
    return true;
  } catch (error) {
    if (error instanceof ReviewError) throw error;
    if (['ENOENT', 'ENOTDIR'].includes(error?.code)) return false;
    fail(`无法检查路径：${dir}（${error?.code || '读取失败'}）`, 'COVER_ROOT_INVALID', 409);
  }
}

function checkedRoot(libraryRoot, fileSystem) {
  const root = driveAbsolute(libraryRoot);
  if (!root) fail('库根必须是合法的 Windows 盘符绝对路径', 'COVER_ROOT_INVALID', 400);
  inspectDirectory(root, fileSystem, '库根');
  return root;
}

function ensureCoverDirectory(root, fileSystem) {
  const dir = win32.join(root, COVER_DIR);
  if (!directoryExists(dir, fileSystem)) {
    try { fileSystem.mkdir(dir, { recursive: true }); }
    catch (error) { fail(`无法创建封面目录：${dir}（${error?.code || '写入失败'}）`, 'COVER_ROOT_INVALID', 500); }
  }
  inspectDirectory(dir, fileSystem, '封面目录');
  return dir;
}

// 目标文件若已存在，必须是普通文件、非链接、非硬链接，否则拒绝替换。
function inspectReplaceTarget(target, fileSystem) {
  let stat;
  try {
    stat = fileSystem.stat(target, { bigint: true });
  } catch (error) {
    if (error instanceof ReviewError) throw error;
    if (['ENOENT', 'ENOTDIR'].includes(error?.code)) return false;
    fail(`无法检查封面目标文件：${target}（${error?.code || '读取失败'}）`, 'COVER_PATH_UNSAFE', 409);
  }
  assertCoverFileSafe(target, stat, fileSystem);
  return true;
}

function assertCoverFileSafe(target, stat, fileSystem) {
  if (stat.isSymbolicLink()) fail(`拒绝使用链接/junction 的封面文件：${target}`, 'COVER_PATH_UNSAFE', 409);
  if (!stat.isFile()) fail(`封面路径不是普通文件：${target}`, 'COVER_PATH_UNSAFE', 409);
  if (Number(stat.nlink) !== 1) fail(`拒绝使用硬链接的封面文件：${target}`, 'COVER_PATH_UNSAFE', 409);
  let real;
  try { real = fileSystem.real(target); }
  catch { fail(`无法解析封面文件真实路径：${target}`, 'COVER_PATH_UNSAFE', 409); }
  if (canon(real) !== canon(target)) fail(`拒绝使用经链接重定向的封面文件：${target}`, 'COVER_PATH_UNSAFE', 409);
}

// cover_path 只允许 `_封面\<安全文件名>`：恰好两级、文件名安全、扩展名可用于预览。
function coverRelative(value) {
  if (typeof value !== 'string' || !value || value.length > 512) return null;
  const text = value.replace(/\//g, '\\');
  if (/[\x00-\x1f]/.test(text) || win32.isAbsolute(text)) return null;
  const parts = text.split('\\');
  if (parts.length !== 2 || parts[0].toLowerCase() !== COVER_DIR.toLowerCase()) return null;
  const name = parts[1];
  if (!validPart(name)) return null;
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return null;
  const ext = name.slice(dot + 1).toLowerCase();
  if (!MIME[ext]) return null;
  return { relative: `${COVER_DIR}\\${name}`, name, ext };
}

function workRow(db, workId) {
  if (!idValue(workId)) fail('作品编号无效');
  const row = db.prepare('SELECT id,cover_path AS coverPath,cover_source AS coverSource FROM work WHERE id=?').get(workId);
  if (!row) fail('作品不存在或已变动，请刷新列表', 'WORK_NOT_FOUND', 404);
  return row;
}

function removeStaleCoverFiles(coverDir, workId, keepName, oldPath, fileSystem) {
  const names = new Set();
  const old = coverRelative(oldPath);
  if (old) names.add(old.name);
  let entries = [];
  try { entries = fileSystem.readdir(coverDir); } catch { /* 清理是尽力而为 */ }
  for (const entry of entries) {
    if (typeof entry === 'string' && STALE_COVER.test(entry) && Number.parseInt(entry, 10) === workId) names.add(entry);
  }
  for (const name of names) {
    if (name.toLowerCase() === keepName.toLowerCase()) continue;
    try { fileSystem.remove(win32.join(coverDir, name), { force: true }); } catch { /* 旧文件清理失败不影响本次保存 */ }
  }
}

// ---------- 对外 API ----------

function checkedCoverData(data) {
  if (!(data instanceof Uint8Array)) fail('封面数据必须是二进制图片', 'COVER_FORMAT', 400);
  const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (!bytes.length) fail('封面图片为空', 'COVER_FORMAT', 400);
  const type = detectImageType(bytes);
  if (!type) fail('封面只支持 JPG / PNG / WebP 图片', 'COVER_FORMAT', 415);
  if (bytes.length > MAX_COVER_BYTES) {
    fail(`封面图片不能超过 5MB（当前 ${(bytes.length / 1024 / 1024).toFixed(2)}MB）`, 'COVER_TOO_LARGE', 413);
  }
  const dimensions = imageDimensions(bytes, type);
  if (dimensions && (dimensions.width < 1 || dimensions.height < 1)) {
    fail('封面图片尺寸无效（至少 1x1）', 'COVER_FORMAT', 400);
  }

  return { bytes, ext: TYPE_EXT[type] };
}

// Install a new unreferenced image inside the existing safe cover directory. Until the
// caller commits its SQLite change, the old cover remains intact even for the same format.
// The caller MUST roll back the asset on failure and finish it only after a successful commit.
export function stageMetadataCover(db, { workId, libraryRoot, data, fileSystem = defaultFileSystem } = {}) {
  const work = workRow(db, workId);
  const { bytes, ext } = checkedCoverData(data);
  const root = checkedRoot(libraryRoot, fileSystem);
  const dir = ensureCoverDirectory(root, fileSystem);
  const name = `${workId}-metadata-${randomBytes(16).toString('hex')}.${ext}`;
  const target = win32.join(dir, name);
  const temp = win32.join(dir, `.${name}.tmp`);
  const removeSafe = (file) => {
    inspectDirectory(root, fileSystem, '库根');
    inspectDirectory(dir, fileSystem, '封面目录');
    if (inspectReplaceTarget(file, fileSystem)) fileSystem.remove(file, { force: true });
  };
  if (inspectReplaceTarget(target, fileSystem)) fail('封面文件名冲突，请重试。', 'COVER_WRITE', 409);
  try {
    fileSystem.writeNewFile(temp, bytes);
    inspectDirectory(dir, fileSystem, '封面目录');
    if (!inspectReplaceTarget(temp, fileSystem) || inspectReplaceTarget(target, fileSystem)) {
      fail('封面目标文件已变化，请重试。', 'COVER_WRITE', 409);
    }
    fileSystem.rename(temp, target);
  } catch (error) {
    try { removeSafe(temp); } catch { /* best effort */ }
    if (error instanceof ReviewError) throw error;
    fail('无法写入新封面。', 'COVER_WRITE', 500);
  }
  const coverPath = `${COVER_DIR}\\${name}`;
  return {
    coverPath,
    rollback() {
      try { removeSafe(target); } catch { /* best effort */ }
    },
    finish() {
      // Never remove another work's shared legacy cover or a now-unsafe filesystem target.
      try {
        const old = coverRelative(work.coverPath);
        if (!old || old.relative === coverPath || db.prepare(`SELECT 1 FROM work
          WHERE replace(cover_path,'/',char(92))=? COLLATE NOCASE LIMIT 1`).get(old.relative)) return;
        removeSafe(win32.join(dir, old.name));
      } catch { /* obsolete unreferenced file cleanup is best effort */ }
    },
  };
}

// 保存/替换作品封面。data 必须已是二进制图片；fileSystem 可注入用于测试。
export function saveCover(db, { workId, libraryRoot, data, fileSystem = defaultFileSystem } = {}) {
  workRow(db, workId);
  const { bytes, ext } = checkedCoverData(data);
  const root = checkedRoot(libraryRoot, fileSystem);
  const coverDir = ensureCoverDirectory(root, fileSystem);
  const name = `${workId}.${ext}`;
  const target = win32.join(coverDir, name);
  const existed = inspectReplaceTarget(target, fileSystem);

  const temp = win32.join(coverDir, `.${name}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`);
  let written = false;
  try {
    fileSystem.writeNewFile(temp, bytes);
    fileSystem.rename(temp, target);
    written = true;
  } catch (error) {
    try { fileSystem.remove(temp, { force: true }); } catch { /* best effort */ }
    if (error instanceof ReviewError) throw error;
    fail(`无法写入封面文件：${target}（${error?.code || '写入失败'}）`, 'COVER_WRITE', 500);
  }

  const coverPath = `${COVER_DIR}\\${name}`;
  let oldPath;
  try {
    oldPath = transaction(db, () => {
      const current = db.prepare('SELECT cover_path AS coverPath FROM work WHERE id=?').get(workId);
      if (!current) fail('作品不存在或已变动，请刷新列表', 'WORK_NOT_FOUND', 404);
      db.prepare("UPDATE work SET cover_path=?,cover_source='custom',updated_at=datetime('now','localtime') WHERE id=?")
        .run(coverPath, workId);
      db.prepare("INSERT INTO edit_history(target,target_id,field,old_value,new_value) VALUES ('work',?,'cover_path',?,?)")
        .run(workId, current.coverPath ?? null, coverPath);
      return current.coverPath ?? null;
    });
  } catch (error) {
    // 数据库没记住新封面时，不能留下未登记文件（同扩展名覆盖时保留被替换的原图更稳妥）。
    if (written && !existed) { try { fileSystem.remove(target, { force: true }); } catch { /* best effort */ } }
    if (error instanceof ReviewError) throw error;
    fail(`无法更新封面记录（${error?.code || '写入失败'}）`, 'COVER_WRITE', 500);
  }

  removeStaleCoverFiles(coverDir, workId, name, oldPath, fileSystem);
  return { changed: 1, coverPath, path: target, mime: MIME[ext], size: bytes.length, replaced: oldPath };
}

// 读取封面：只读校验路径与文件类型，返回可直接给界面的绝对路径；无封面/文件已丢失返回 null。

// 优先在传入库根读取；库间转移后旧根没有文件时，自动在作品的其他库根中查找。
export function readCover(db, { workId, libraryRoot, fileSystem = defaultFileSystem } = {}) {
  const local = readCoverAtRoot(db, { workId, libraryRoot, fileSystem });
  if (local) return local;
  const fallback = resolveCoverRoot(db, workId, fileSystem);
  if (fallback && canon(fallback) !== canon(libraryRoot)) {
    return readCoverAtRoot(db, { workId, libraryRoot: fallback, fileSystem });
  }
  return null;
}

function readCoverAtRoot(db, { workId, libraryRoot, fileSystem = defaultFileSystem } = {}) {
  const work = workRow(db, workId);
  if (!work.coverPath) return null;
  const parsed = coverRelative(work.coverPath);
  if (!parsed) fail('封面路径无效或不安全（只允许 _封面\\<文件名>）', 'COVER_PATH_UNSAFE', 409);
  const root = checkedRoot(libraryRoot, fileSystem);
  const coverDir = win32.join(root, COVER_DIR);
  if (!directoryExists(coverDir, fileSystem)) return null;
  inspectDirectory(coverDir, fileSystem, '封面目录');
  const target = win32.join(coverDir, parsed.name);
  let stat;
  try {
    stat = fileSystem.stat(target, { bigint: true });
  } catch (error) {
    if (error instanceof ReviewError) throw error;
    if (['ENOENT', 'ENOTDIR'].includes(error?.code)) return null;
    fail(`无法读取封面文件：${target}（${error?.code || '读取失败'}）`, 'COVER_READ', 500);
  }
  assertCoverFileSafe(target, stat, fileSystem);
  return { path: target, mime: MIME[parsed.ext], size: Number(stat.size) };
}

// 取作品关联库根。优先返回实际存在封面文件的根，避免库间转移后只认第一个版本根。
export function resolveCoverRoot(db, workId, fileSystem = defaultFileSystem) {
  if (!idValue(workId)) fail('作品编号无效');
  const rows = db.prepare(`SELECT DISTINCT lr.id AS rootId,lr.path AS root
    FROM release r JOIN library_root lr ON lr.id=r.library_root_id
    WHERE r.work_id=? ORDER BY r.id`).all(workId);
  if (!rows.length) return null;
  const work = db.prepare('SELECT cover_path AS coverPath FROM work WHERE id=?').get(workId);
  const parsed = work ? coverRelative(work.coverPath) : null;
  if (parsed) {
    for (const row of rows) {
      const root = driveAbsolute(row.root);
      if (!root) continue;
      const target = win32.join(root, COVER_DIR, parsed.name);
      try {
        const stat = fileSystem.stat(target, { bigint: true });
        if (stat.isFile()) return root;
      } catch (error) {
        if (error instanceof ReviewError) throw error;
        if (!['ENOENT', 'ENOTDIR'].includes(error?.code) && error?.code) continue;
      }
    }
  }
  return rows[0].root;
}

// 把现有封面复制到目标库根的 _封面 目录；不覆盖已有文件，也不改 DB 的 cover_path。
export function copyCoverToRoot(db, { workId, libraryRoot, fileSystem = defaultFileSystem } = {}) {
  const work = workRow(db, workId);
  if (!work.coverPath) return { copied: false, reason: 'no_cover', coverPath: null };
  const parsed = coverRelative(work.coverPath);
  if (!parsed) fail('封面路径无效或不安全（只允许 _封面\\<文件名>）', 'COVER_PATH_UNSAFE', 409);
  const sourceRoot = resolveCoverRoot(db, workId, fileSystem);
  if (!sourceRoot) fail('该作品没有已入库版本，无法复制封面', 'COVER_NO_RELEASE', 409);
  const source = readCover(db, { workId, libraryRoot: sourceRoot, fileSystem });
  if (!source) return { copied: false, reason: 'cover_missing', coverPath: work.coverPath };
  const root = checkedRoot(libraryRoot, fileSystem);
  const dir = ensureCoverDirectory(root, fileSystem);
  const target = win32.join(dir, parsed.name);
  if (inspectReplaceTarget(target, fileSystem)) {
    return { copied: false, reason: 'target_exists', coverPath: work.coverPath, path: target };
  }
  let data;
  try { data = fileSystem.readFile ? fileSystem.readFile(source.path) : readFileSync(source.path); }
  catch (error) { fail(`无法读取封面文件：${source.path}（${error?.code || '读取失败'}）`, 'COVER_READ', 500); }
  try { fileSystem.writeNewFile(target, data); }
  catch (error) { fail(`无法复制封面文件：${target}（${error?.code || '写入失败'}）`, 'COVER_WRITE', 500); }
  return { copied: true, coverPath: work.coverPath, path: target, bytes: data.length };
}

// 删除封面文件并清空 work.cover_path / cover_source；文件已丢失时仍清空数据库记录。
export function removeCover(db, { workId, libraryRoot, fileSystem = defaultFileSystem } = {}) {
  const work = workRow(db, workId);
  if (!work.coverPath) return { changed: 0, coverPath: null };
  const parsed = coverRelative(work.coverPath);
  if (!parsed) fail('封面路径无效或不安全（只允许 _封面\\<文件名>）', 'COVER_PATH_UNSAFE', 409);
  const root = checkedRoot(libraryRoot, fileSystem);
  const coverDir = win32.join(root, COVER_DIR);
  if (directoryExists(coverDir, fileSystem)) {
    inspectDirectory(coverDir, fileSystem, '封面目录');
    const target = win32.join(coverDir, parsed.name);
    let stat = null;
    try {
      stat = fileSystem.stat(target, { bigint: true });
    } catch (error) {
      if (error instanceof ReviewError) throw error;
      if (!['ENOENT', 'ENOTDIR'].includes(error?.code)) {
        fail(`无法读取封面文件：${target}（${error?.code || '读取失败'}）`, 'COVER_READ', 500);
      }
    }
    if (stat) {
      assertCoverFileSafe(target, stat, fileSystem);
      try { fileSystem.remove(target, { force: true }); }
      catch (error) { fail(`无法删除封面文件：${target}（${error?.code || '删除失败'}）`, 'COVER_WRITE', 500); }
    }
  }
  const coverPath = work.coverPath;
  transaction(db, () => {
    db.prepare("UPDATE work SET cover_path=NULL,cover_source='none',updated_at=datetime('now','localtime') WHERE id=?")
      .run(workId);
    db.prepare("INSERT INTO edit_history(target,target_id,field,old_value,new_value) VALUES ('work',?,'cover_path',?,NULL)")
      .run(workId, coverPath);
  });
  return { changed: 1, coverPath };
}

