// rename.mjs —— 强制统一目录命名（需求 §7.7 X-3）+ 改名后修 MTool gljson（X-4）
//
// 定位：本模块只负责「改名这一个动作」的可逆实现，不接 CLI/server/UI（由 lead 集成）。
// 设计约束：
// - 只读计划（planRenames）与显式执行（executeRename）分离；计划任何时候都不写盘、不写库；
// - 目标目录名严格按 §8：<RJ>_<日文原名> / <社团>_<日文原名> / <日文原名>，清理 Windows 非法字符、
//   首尾点/空格，长度 ≤120，算不出来才回退 RJ 或 work_<id>；
// - 改名是单条 release 的原子动作：先整份备份 MTool gameLib（可注入 backup），再 rename 目录、
//   更新 release.rel_path、原子改写匹配旧绝对路径的 gljson（libConf.path / constArgs.gameExe /
//   标题字段，标题策略可配置），最后写 migration_log(op='rename')；
// - gljson 字段前后值全部写进 migration_log.detail，rollbackRename 只允许回滚一次；
// - 所有文件系统 / 备份动作可注入（测试用临时目录 + 假 gameLib，绝不碰真实库或真实 MTool）。
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync,
  renameSync, rmSync, writeSync,
} from 'node:fs';
import { win32 } from 'node:path';

export const MAX_NAME_LENGTH = 120;
export const MAX_GLJSON_FILES = 5000;
const RJ = /^RJ\d{6,8}$/;
const DRIVE = /^[A-Za-z]:[\\/]/;
const ILLEGAL_CHAR = /[<>:"/\\|?*\x00-\x1f]/;
const ILLEGAL_CHAR_G = /[<>:"/\\|?*\x00-\x1f]/g;
const RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;
const TITLE_MODES = new Set(['keep', 'dir', 'displayName']);

export class RenameError extends Error {
  constructor(message, status = 400, code = 'RENAME_INVALID', extra = {}) {
    super(message);
    this.name = 'RenameError';
    Object.assign(this, { status, code, ...extra });
  }
}

const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const isMissing = (error) => error?.code === 'ENOENT' || error?.code === 'ENOTDIR';

const writeExclusive = (file, data) => {
  const fd = openSync(file, 'wx');
  try {
    writeSync(fd, data);
    fsyncSync(fd);
  } finally { closeSync(fd); }
};

export const defaultFileSystem = {
  stat: (path, options) => lstatSync(path, options),
  readdir: (path, options) => readdirSync(path, options),
  readFile: (path, options) => readFileSync(path, options),
  real: (path) => realpathSync.native(path),
  mkdir: (path, options) => mkdirSync(path, options),
  writeNewFile: writeExclusive,
  rename: (from, to) => renameSync(from, to),
  remove: (path, options) => rmSync(path, options),
};

// ---------- 路径与命名 ----------
export const canonPath = (value) => {
  const normalized = win32.normalize(String(value)).replace(/\\+$/, '');
  return (normalized || win32.parse(String(value)).root).toLowerCase();
};

const validPart = (part) => Boolean(part)
  && !ILLEGAL_CHAR.test(part)
  && !/[. ]$/.test(part)
  && !RESERVED.test(part)
  && part !== '.'
  && part !== '..';

// 盘符绝对路径：规范化并逐段校验，拒绝相对路径、UNC、`..`、非法字符。
export function absoluteDrivePath(value, label = '路径') {
  if (typeof value !== 'string' || !value.trim()) throw new RenameError(`${label}不能为空`, 400, 'PATH_INVALID');
  if (!DRIVE.test(value.trim())) throw new RenameError(`${label}必须是 Windows 盘符绝对路径：${value}`, 400, 'PATH_INVALID');
  const normalized = win32.normalize(value.trim());
  const parsed = win32.parse(normalized);
  const parts = normalized.slice(parsed.root.length).split(/[\\/]/).filter(Boolean);
  if (parts.some((part) => !validPart(part))) throw new RenameError(`${label}包含非法路径段：${value}`, 400, 'PATH_INVALID');
  return normalized.length === parsed.root.length ? normalized : normalized.replace(/\\+$/, '');
}

// 数据库里的 rel_path：相对库根、允许分类子目录，但每段必须安全。
export function safeRelativePath(value) {
  if (typeof value !== 'string' || !value.trim() || win32.isAbsolute(value)) return null;
  const parts = value.trim().replace(/\//g, '\\').split('\\');
  return parts.every(validPart) ? parts.join('\\') : null;
}

export function probePath(fileSystem, path) {
  try { return fileSystem.stat(path); }
  catch (error) {
    if (isMissing(error)) return null;
    throw new RenameError(`无法读取 ${path}（${error?.code || '未知错误'}）`, 500, 'FS_READ_FAILED');
  }
}

const cleanSegment = (value) => {
  if (typeof value !== 'string') return '';
  let text = value.normalize('NFC').replace(ILLEGAL_CHAR_G, ' ').replace(/[\s\u00a0]+/g, ' ').trim();
  text = text.replace(/^[. ]+/, '').replace(/[. ]+$/, '');
  return text;
};

const trimName = (value) => {
  let text = [...value].length > MAX_NAME_LENGTH ? [...value].slice(0, MAX_NAME_LENGTH).join('') : value;
  text = text.replace(/^[. ]+/, '').replace(/[. ]+$/, '');
  return text;
};

const assertValidName = (name) => {
  const problems = [];
  if (!name) problems.push('为空');
  if ([...name].length > MAX_NAME_LENGTH) problems.push(`超过 ${MAX_NAME_LENGTH} 字符`);
  if (ILLEGAL_CHAR.test(name)) problems.push('含 Windows 非法字符');
  if (/^[. ]|[. ]$/.test(name)) problems.push('首尾有点或空格');
  if (name === '.' || name === '..') problems.push('是相对路径保留名');
  if (RESERVED.test(name)) problems.push('是 Windows 保留名');
  if (problems.length) throw new RenameError(`目标目录名不合法（${problems.join('、')}）：${JSON.stringify(name)}`, 400, 'INVALID_NAME', { name });
  return name;
};

const nameWarnings = (name, { truncated = false } = {}) => {
  const warnings = [];
  if (truncated) warnings.push({ code: 'name_truncated', message: `名称超过 ${MAX_NAME_LENGTH} 字符，已截断` });
  if (/^\d+$/.test(name)) warnings.push({ code: 'pure_digits', message: '目录名是纯数字，不符合 §8' });
  if (/^[\u3400-\u9fff]+$/.test(name)) warnings.push({ code: 'pure_chinese', message: '目录名是纯中文，不符合 §8' });
  if (/[()【】]/.test(name)) warnings.push({ code: 'hollow_name', message: '目录名含有 ()/【】 这类空壳符号' });
  if (/(?:^|[_\-\s])v?\d+(?:\.\d+){1,}$/i.test(name)) warnings.push({ code: 'version_suffix', message: '目录名看起来带版本号后缀，版本应放数据库字段' });
  return warnings;
};

// 只计算不校验的命名草稿：前缀（RJ 优先，其次社团）+ 标题（日文原名优先）。
function composeReleaseName(work = {}) {
  const rjRaw = typeof work.rj === 'string' ? work.rj.trim().toUpperCase() : '';
  const rj = RJ.test(rjRaw) ? rjRaw : '';
  const title = cleanSegment(work.titleJp) || cleanSegment(work.displayName);
  const circle = cleanSegment(work.circle);
  const prefix = rj || circle;
  const raw = prefix && title ? `${prefix}_${title}` : (prefix || title);
  return { rj, title, circle, raw: cleanSegment(raw) };
}

// 需求 §8 的目标目录名。返回纯名称（不含路径），无法计算时回退 RJ 或 work_<id>。
// describeReleaseName 额外返回 truncated/warnings，给计划/UI 预览用。
export function describeReleaseName(work = {}) {
  const composed = composeReleaseName(work);
  const truncated = [...composed.raw].length > MAX_NAME_LENGTH;
  let name = trimName(composed.raw);
  if (!name) {
    if (composed.rj) name = composed.rj;
    else {
      const id = Number.isSafeInteger(work?.id) && work.id > 0 ? work.id
        : Number.isSafeInteger(work?.workId) && work.workId > 0 ? work.workId : null;
      if (!id) throw new RenameError('无法计算目标目录名：作品没有 RJ、社团、标题或有效 ID', 400, 'NAME_UNAVAILABLE');
      name = `work_${id}`;
    }
  }
  name = trimName(name);
  assertValidName(name);
  return { name, truncated, warnings: nameWarnings(name, { truncated }) };
}

export function expectedReleaseName(work) {
  return describeReleaseName(work).name;
}

// ---------- MTool gljson 读取与改写 ----------
export function readMtoolRecords({ gameLibPath, fileSystem = defaultFileSystem } = {}) {
  const lib = absoluteDrivePath(gameLibPath, 'MTool gameLib 路径');
  const stat = probePath(fileSystem, lib);
  if (!stat) throw new RenameError(`MTool gameLib 不存在：${lib}`, 404, 'MTOOL_LIB_MISSING');
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new RenameError(`MTool gameLib 必须是普通目录：${lib}`, 409, 'MTOOL_LIB_INVALID');
  let names;
  try { names = fileSystem.readdir(lib); }
  catch (error) { throw new RenameError(`无法读取 MTool gameLib：${lib}（${error?.code || '读取失败'}）`, 500, 'MTOOL_LIB_UNREADABLE'); }
  const files = names.filter((name) => typeof name === 'string' && /\.gljson$/i.test(name))
    .sort((a, b) => a.localeCompare(b, 'en'));
  if (files.length > MAX_GLJSON_FILES) throw new RenameError(`MTool gameLib 记录过多（${files.length} > ${MAX_GLJSON_FILES}）`, 409, 'MTOOL_LIB_TOO_LARGE');
  const records = [];
  const errors = [];
  for (const file of files) {
    const path = win32.join(lib, file);
    try {
      const fileStat = fileSystem.stat(path);
      if (fileStat.isSymbolicLink() || !fileStat.isFile()) throw new RenameError(`不是普通 gljson 文件：${path}`, 409, 'MTOOL_RECORD_INVALID');
      let text = fileSystem.readFile(path, 'utf8');
      if (typeof text !== 'string') text = String(text);
      text = text.replace(/^\uFEFF/, '');
      if (!text.trim()) throw new SyntaxError('empty');
      const document = JSON.parse(text);
      if (!isPlainObject(document)) throw new SyntaxError('not an object');
      const libConf = isPlainObject(document.libConf) ? document.libConf : null;
      const constArgs = isPlainObject(document.constArgs) ? document.constArgs : null;
      records.push({
        file,
        path,
        document,
        libConf,
        libPath: typeof libConf?.path === 'string' ? libConf.path : null,
        gameExe: typeof constArgs?.gameExe === 'string' ? constArgs.gameExe : null,
        title: typeof libConf?.title === 'string' ? libConf.title : null,
        titleUser: typeof libConf?.titleUser === 'string' ? libConf.titleUser : null,
        titleTrs: typeof libConf?.titleTrs === 'string' ? libConf.titleTrs : null,
        engine: typeof libConf?.engine === 'string' ? libConf.engine : null,
      });
    } catch (error) {
      if (error instanceof RenameError) errors.push({ file, path, error: error.code });
      else if (error instanceof SyntaxError) errors.push({ file, path, error: 'invalid_json' });
      else errors.push({ file, path, error: error?.code || 'read_failed' });
    }
  }
  return { gameLibPath: lib, records, errors, fileCount: files.length };
}

function underPath(root, child) {
  if (typeof root !== 'string' || typeof child !== 'string' || !root || !child) return false;
  const rel = win32.relative(root, child);
  return rel === '' || (!rel.startsWith('..') && !win32.isAbsolute(rel));
}

function mapUnderPath(root, target, child) {
  const rel = win32.relative(root, child);
  return rel === '' ? target : win32.join(target, rel);
}

const titleValueFor = (titleMode, { oldTitle, oldName, newName, displayName }) => {
  if (titleMode === 'keep') return null;
  const display = typeof displayName === 'string' ? displayName.trim() : '';
  if (titleMode === 'displayName') return display || newName;
  // 'dir'：只更新「跟随目录名」的标题（空或与旧目录名相同），人工改过的标题保留原译文。
  const followsDir = typeof oldTitle !== 'string' || !oldTitle.trim() || canonPath(oldTitle) === canonPath(oldName);
  return followsDir ? newName : null;
};

// 根据旧绝对路径匹配 gljson，并算出要写的字段；不改 titleUser/titleTrs（保留原译文）。
export function buildMtoolChanges(records, {
  oldPath, newPath, oldName, newName, titleMode = 'dir', displayName = '',
} = {}) {
  if (!TITLE_MODES.has(titleMode)) throw new RenameError(`未知的标题策略：${titleMode}`, 400, 'TITLE_MODE_INVALID');
  if (!oldPath || !newPath) throw new RenameError('缺少旧/新绝对路径，无法匹配 MTool 记录', 400, 'PATH_INVALID');
  const changes = [];
  for (const record of records) {
    if (!record || (!record.libPath && !record.gameExe)) continue;
    const libPathMatches = record.libPath ? underPath(oldPath, record.libPath) : false;
    const exeMatches = record.gameExe ? underPath(oldPath, record.gameExe) : false;
    if (!libPathMatches && !exeMatches) continue;
    const fields = [];
    if (libPathMatches) {
      const next = mapUnderPath(oldPath, newPath, record.libPath);
      if (canonPath(next) !== canonPath(record.libPath)) fields.push({ key: 'libConf.path', old: record.libPath, new: next });
    }
    if (exeMatches) {
      const next = mapUnderPath(oldPath, newPath, record.gameExe);
      if (canonPath(next) !== canonPath(record.gameExe)) fields.push({ key: 'constArgs.gameExe', old: record.gameExe, new: next });
    }
    const title = titleValueFor(titleMode, { oldTitle: record.title, oldName, newName, displayName });
    if (title !== null) {
      const oldTitle = record.title ?? null;
      const changed = oldTitle === null ? true : canonPath(oldTitle) !== canonPath(title);
      if (changed) fields.push({ key: 'libConf.title', old: oldTitle, new: title });
    }
    if (fields.length) changes.push({ file: record.file, path: record.path, fields });
  }
  return changes;
}

const setDocumentField = (document, key, value) => {
  if (key === 'libConf.path') {
    document.libConf = isPlainObject(document.libConf) ? document.libConf : {};
    document.libConf.path = value;
    return;
  }
  if (key === 'libConf.title') {
    document.libConf = isPlainObject(document.libConf) ? document.libConf : {};
    if (value === null) delete document.libConf.title;
    else document.libConf.title = value;
    return;
  }
  if (key === 'constArgs.gameExe') {
    document.constArgs = isPlainObject(document.constArgs) ? document.constArgs : {};
    document.constArgs.gameExe = value;
    return;
  }
  throw new RenameError(`未知的 gljson 字段：${key}`, 500, 'GLJSON_FIELD_UNKNOWN');
};

const writeJsonAtomic = (file, document, fileSystem) => {
  const parent = win32.dirname(file);
  const temp = win32.join(parent, `.${win32.basename(file)}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`);
  const data = `${JSON.stringify(document, null, 2)}\n`;
  try {
    fileSystem.mkdir(parent, { recursive: true });
    fileSystem.writeNewFile(temp, data);
    fileSystem.rename(temp, file);
  } catch (error) {
    try { fileSystem.remove(temp, { force: true }); } catch { /* best effort */ }
    throw new RenameError(`无法原子写入 gljson：${file}（${error?.code || error?.message || '写入失败'}）`, 500, 'GLJSON_WRITE_FAILED');
  }
};

// dispatch: direction='new' 写 detail.fields[].new，direction='old' 写 .old（回滚）。
// continueOnError=true 时返回逐文件失败清单而不抛错（回滚/体检路径用）。
export function setMtoolChanges(changes, { fileSystem = defaultFileSystem, direction = 'new', continueOnError = false } = {}) {
  if (direction !== 'new' && direction !== 'old') throw new RenameError(`未知的改写方向：${direction}`, 400, 'DIRECTION_INVALID');
  const files = [];
  const applied = [];
  const failures = [];
  for (const change of Array.isArray(changes) ? changes : []) {
    if (!change || typeof change.path !== 'string' || !Array.isArray(change.fields)) continue;
    try {
      const text = String(fileSystem.readFile(change.path, 'utf8')).replace(/^\uFEFF/, '');
      const document = JSON.parse(text);
      if (!isPlainObject(document)) throw new Error('JSON 根不是对象');
      for (const field of change.fields) {
        if (!field || typeof field.key !== 'string') continue;
        const value = direction === 'new' ? field.new : field.old;
        setDocumentField(document, field.key, value);
        applied.push({ file: change.file, path: change.path, key: field.key, value });
      }
      writeJsonAtomic(change.path, document, fileSystem);
      files.push(change.file);
    } catch (error) {
      const failure = { file: change.file ?? null, path: change.path, error: error?.message || String(error) };
      failures.push(failure);
      if (!continueOnError) {
        throw new RenameError(`改写 MTool 记录失败：${change.file ?? change.path}（${failure.error}）`, 500, 'GLJSON_REWRITE_FAILED', { failures });
      }
    }
  }
  return { files, applied, failures };
}

// ---------- 备份 MTool gameLib ----------
export function formatBackupTimestamp(now = new Date()) {
  const date = now instanceof Date ? now : new Date(now);
  const p = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`;
}

export function sqliteTimestamp(now = new Date()) {
  const date = now instanceof Date ? now : new Date(now);
  const p = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())} ${p(date.getHours())}:${p(date.getMinutes())}:${p(date.getSeconds())}`;
}

// 默认备份：PowerShell Compress-Archive 打包到 gameLib 父目录 _gameLib_backup_<ts>.zip。
// 不覆盖已有文件；失败统一抛 MTOOL_BACKUP_FAILED。backup 注入时由调用方负责真实备份。
export function backupGameLib({ gameLibPath, now = new Date(), backup, fileSystem = defaultFileSystem } = {}) {
  const lib = absoluteDrivePath(gameLibPath, 'MTool gameLib 路径');
  const stat = probePath(fileSystem, lib);
  if (!stat) throw new RenameError(`MTool gameLib 不存在：${lib}`, 404, 'MTOOL_LIB_MISSING');
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new RenameError(`MTool gameLib 必须是普通目录：${lib}`, 409, 'MTOOL_LIB_INVALID');
  const timestamp = formatBackupTimestamp(now);
  const targetPath = win32.join(win32.dirname(lib), `_gameLib_backup_${timestamp}.zip`);
  if (probePath(fileSystem, targetPath)) throw new RenameError(`备份文件已存在，拒绝覆盖：${targetPath}`, 409, 'MTOOL_BACKUP_EXISTS');
  if (typeof backup === 'function') {
    let result;
    try { result = backup({ gameLibPath: lib, targetPath, timestamp }); }
    catch (error) {
      if (error instanceof RenameError) throw error;
      throw new RenameError(`备份 MTool gameLib 失败：${error?.message || error}`, 500, 'MTOOL_BACKUP_FAILED');
    }
    const path = typeof result === 'string' ? result.trim() : typeof result?.path === 'string' ? result.path.trim() : '';
    if (!path) throw new RenameError('备份处理器没有返回备份路径', 500, 'MTOOL_BACKUP_FAILED');
    return { path, targetPath, timestamp, mode: 'injected' };
  }
  if (process.platform !== 'win32') throw new RenameError('当前平台不支持 PowerShell Compress-Archive 备份', 500, 'MTOOL_BACKUP_UNSUPPORTED');
  const escape = (value) => value.replace(/'/g, "''");
  const script = `Compress-Archive -LiteralPath '${escape(lib)}' -DestinationPath '${escape(targetPath)}' -CompressionLevel Optimal`;
  try {
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
      { windowsHide: true, stdio: 'pipe', timeout: 15 * 60 * 1000 });
  } catch (error) {
    try { fileSystem.remove(targetPath, { force: true }); } catch { /* best effort */ }
    const detail = `${error?.stderr ? String(error.stderr).trim().slice(0, 400) : error?.message || error}`;
    throw new RenameError(`备份 MTool gameLib 失败：${detail}`, 500, 'MTOOL_BACKUP_FAILED');
  }
  if (!probePath(fileSystem, targetPath)) throw new RenameError(`备份命令结束但未找到备份文件：${targetPath}`, 500, 'MTOOL_BACKUP_FAILED');
  return { path: targetPath, targetPath, timestamp, mode: 'powershell' };
}

// ---------- migration_log ----------
export function writeMigrationLog(db, {
  op, target = null, from: fromPath = null, to: toPath = null, backupRef = null, ok = true, detail = null,
} = {}) {
  const info = db.prepare(`INSERT INTO migration_log(op,target,from_path,to_path,backup_ref,ok,detail)
    VALUES (?,?,?,?,?,?,?)`).run(op, target, fromPath, toPath, backupRef, ok ? 1 : 0,
    detail === null ? null : JSON.stringify(detail));
  return Number(info.lastInsertRowid);
}

export function updateMigrationLog(db, { id, detail, ok } = {}) {
  db.prepare('UPDATE migration_log SET detail=?, ok=? WHERE id=?')
    .run(detail === null || detail === undefined ? null : JSON.stringify(detail), ok ? 1 : 0, id);
}

export function parseDetail(value) {
  if (typeof value !== 'string' || !value.trim()) return {};
  try {
    const parsed = JSON.parse(value);
    return isPlainObject(parsed) ? parsed : {};
  } catch { return {}; }
}

// ---------- 计划（只读） ----------
const releaseQuery = `SELECT r.id AS releaseId,r.work_id AS workId,r.library_root_id AS rootId,r.rel_path AS relPath,
    r.size_bytes AS sizeBytes,r.category,
    w.rj_code AS rj,w.display_name AS displayName,w.title_jp AS titleJp,w.circle,
    lr.path AS rootPath,lr.mode AS rootMode
  FROM release r JOIN work w ON w.id=r.work_id JOIN library_root lr ON lr.id=r.library_root_id`;

function releaseIdsOf(raw) {
  if (raw === undefined || raw === null) return null;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 10000) throw new RenameError('releaseIds 必须是非空数组', 400, 'RELEASE_IDS_INVALID');
  const ids = [...new Set(raw.map((id) => Number(id)))];
  if (ids.some((id) => !Number.isSafeInteger(id) || id <= 0)) throw new RenameError('releaseIds 必须都是正整数', 400, 'RELEASE_IDS_INVALID');
  return ids;
}

export function planRenames(db, { releaseIds, fileSystem = defaultFileSystem } = {}) {
  const ids = releaseIdsOf(releaseIds);
  let rows;
  if (ids) {
    rows = db.prepare(`${releaseQuery} WHERE r.id IN (${ids.map(() => '?').join(',')}) ORDER BY r.id`).all(...ids);
    const found = new Set(rows.map((row) => row.releaseId));
    const missing = ids.filter((id) => !found.has(id));
    if (missing.length) throw new RenameError(`版本不存在：${missing.join(', ')}`, 404, 'RELEASE_NOT_FOUND', { missing });
  } else {
    rows = db.prepare(`${releaseQuery} ORDER BY r.id`).all();
  }
  const entries = rows.map((row) => {
    const conflicts = [];
    const warnings = [];
    const relPath = safeRelativePath(row.relPath);
    let described = null;
    try {
      described = describeReleaseName({ rj: row.rj, titleJp: row.titleJp, displayName: row.displayName, circle: row.circle, id: row.workId });
    } catch (error) {
      conflicts.push({ code: 'invalid_name', message: error.message });
    }
    if (row.rootMode !== 'absolute') conflicts.push({ code: 'unsafe_root', message: '库根不是绝对路径模式，不能改名' });
    if (!relPath) conflicts.push({ code: 'unsafe_path', message: `release.rel_path 不合法：${row.relPath}` });
    const oldPath = relPath && row.rootMode === 'absolute' ? win32.join(row.rootPath, relPath) : null;
    const targetName = described?.name ?? null;
    const parentRel = relPath ? win32.dirname(relPath) : '.';
    const targetRelPath = targetName && relPath
      ? (parentRel === '.' ? targetName : win32.join(parentRel, targetName)) : null;
    const targetPath = targetRelPath && row.rootMode === 'absolute' ? win32.join(row.rootPath, targetRelPath) : null;
    const needsRename = Boolean(oldPath && targetPath && canonPath(oldPath) !== canonPath(targetPath));
    if (described) warnings.push(...described.warnings);
    if (oldPath) {
      const sourceStat = probePath(fileSystem, oldPath);
      if (!sourceStat) conflicts.push({ code: 'source_missing', message: `当前游戏目录不存在：${oldPath}` });
      else if (sourceStat.isSymbolicLink()) conflicts.push({ code: 'source_is_link', message: '当前游戏目录是链接，拒绝改名' });
      else if (!sourceStat.isDirectory()) conflicts.push({ code: 'source_not_directory', message: '当前游戏路径不是目录' });
      if (needsRename && targetPath && probePath(fileSystem, targetPath)) {
        conflicts.push({ code: 'target_exists', message: `目标目录已存在：${targetPath}` });
      }
    }
    return {
      releaseId: row.releaseId,
      workId: row.workId,
      rootId: row.rootId,
      rj: row.rj ?? null,
      displayName: row.displayName,
      titleJp: row.titleJp ?? null,
      circle: row.circle ?? null,
      rootPath: row.rootPath,
      relPath: row.relPath,
      oldPath,
      targetName,
      targetRelPath,
      targetPath,
      needsRename,
      conflicts,
      warnings,
    };
  });
  // 同批目标重名（大小写不敏感）。
  const byTarget = new Map();
  for (const entry of entries) {
    if (!entry.targetPath) continue;
    const key = canonPath(entry.targetPath);
    if (!byTarget.has(key)) byTarget.set(key, []);
    byTarget.get(key).push(entry);
  }
  for (const group of byTarget.values()) {
    if (group.length < 2) continue;
    for (const entry of group) entry.conflicts.push({ code: 'duplicate_in_batch', message: '同一批次里有多个版本要改成同一个目录名' });
  }
  const summary = {
    total: entries.length,
    toRename: entries.filter((entry) => entry.needsRename && entry.conflicts.length === 0).length,
    unchanged: entries.filter((entry) => !entry.needsRename && entry.conflicts.length === 0).length,
    conflicts: entries.filter((entry) => entry.conflicts.length > 0).length,
  };
  return { entries, summary };
}

// ---------- 执行（显式写盘） ----------
function loadRelease(db, releaseId) {
  const id = Number(releaseId);
  if (!Number.isSafeInteger(id) || id <= 0) throw new RenameError('version id 必须是正整数', 400, 'RELEASE_ID_INVALID');
  const row = db.prepare(`${releaseQuery} WHERE r.id=?`).get(id);
  if (!row) throw new RenameError('版本不存在或已变动', 404, 'RELEASE_NOT_FOUND');
  return row;
}

export function executeRename(db, {
  releaseId, gameLibPath = null, now = new Date(), fileSystem = defaultFileSystem,
  backup, dryRun = false, titleMode = 'dir',
} = {}) {
  if (!TITLE_MODES.has(titleMode)) throw new RenameError(`未知的标题策略：${titleMode}`, 400, 'TITLE_MODE_INVALID');
  const source = loadRelease(db, releaseId);
  const plan = planRenames(db, { releaseIds: [source.releaseId], fileSystem });
  const entry = plan.entries[0];
  if (dryRun) return { dryRun: true, releaseId: source.releaseId, plan: entry };
  if (entry.conflicts.length) {
    throw new RenameError('目标名或路径存在冲突，未执行改名', 409, 'PLAN_CONFLICT', { conflicts: entry.conflicts, entry });
  }
  if (!entry.needsRename) {
    return { dryRun: false, changed: false, reason: 'already_named', releaseId: source.releaseId, plan: entry };
  }
  if (win32.parse(entry.oldPath).root.toLowerCase() !== win32.parse(entry.targetPath).root.toLowerCase()) {
    throw new RenameError('旧目录与目标目录不在同一个卷，拒绝用改名移动', 409, 'CROSS_VOLUME', { entry });
  }

  // X-4：先整份备份 gameLib，再碰任何文件。
  let backupInfo = null;
  let mtool = null;
  if (gameLibPath) {
    backupInfo = backupGameLib({ gameLibPath, now, backup, fileSystem });
    mtool = readMtoolRecords({ gameLibPath, fileSystem });
  }
  const oldName = win32.basename(entry.relPath);
  const changes = mtool ? buildMtoolChanges(mtool.records, {
    oldPath: entry.oldPath, newPath: entry.targetPath, oldName, newName: entry.targetName, titleMode,
    displayName: entry.displayName,
  }) : [];

  // 执行前再确认一次目标没被占、源还在。
  if (probePath(fileSystem, entry.targetPath)) {
    throw new RenameError(`目标目录已存在：${entry.targetPath}`, 409, 'PLAN_CONFLICT', { conflicts: [{ code: 'target_exists', message: entry.targetPath }] });
  }
  const sourceStat = probePath(fileSystem, entry.oldPath);
  if (!sourceStat || !sourceStat.isDirectory() || sourceStat.isSymbolicLink()) {
    throw new RenameError(`当前游戏目录不可用：${entry.oldPath}`, 409, 'SOURCE_CHANGED');
  }

  const stamp = sqliteTimestamp(now);
  const baseDetail = {
    releaseId: entry.releaseId,
    workId: entry.workId,
    oldRootId: entry.rootId,
    oldRootPath: entry.rootPath,
    oldRelPath: entry.relPath,
    oldPath: entry.oldPath,
    newRootId: entry.rootId,
    newRootPath: entry.rootPath,
    newRelPath: entry.targetRelPath,
    newPath: entry.targetPath,
    titleMode,
    gameLibPath: mtool?.gameLibPath ?? null,
    backupPath: backupInfo?.path ?? null,
    mtool: mtool ? { scanned: mtool.records.length, errors: mtool.errors.length } : null,
    gljson: changes.map((change) => ({ file: change.file, path: change.path, fields: change.fields })),
    rolledBack: false,
  };

  try {
    fileSystem.rename(entry.oldPath, entry.targetPath);
  } catch (error) {
    throw new RenameError(`改名失败：${entry.oldPath} → ${entry.targetPath}（${error?.code || error?.message || '失败'}）`, 500, 'RENAME_MOVE_FAILED', { entry });
  }
  try {
    const info = db.prepare('UPDATE release SET rel_path=?, updated_at=? WHERE id=?')
      .run(entry.targetRelPath, stamp, entry.releaseId);
    if (info.changes !== 1) throw new Error('release 行已不存在');
  } catch (error) {
    try { fileSystem.rename(entry.targetPath, entry.oldPath); } catch { /* best effort */ }
    throw new RenameError(`改名后更新数据库失败，已回退目录：${error?.message || error}`, 500, 'RENAME_DB_FAILED', { entry });
  }

  let gljsonResult = { files: [], applied: [], failures: [] };
  try {
    if (changes.length) gljsonResult = setMtoolChanges(changes, { fileSystem });
  } catch (error) {
    // 半成功状态回收：先把已写的 gljson 还原，再把目录/数据库回退，最后写失败日志。
    setMtoolChanges(changes, { fileSystem, direction: 'old', continueOnError: true });
    try { fileSystem.rename(entry.targetPath, entry.oldPath); } catch { /* best effort */ }
    try { db.prepare('UPDATE release SET rel_path=?, updated_at=? WHERE id=?').run(entry.relPath, stamp, entry.releaseId); } catch { /* best effort */ }
    const logId = writeMigrationLog(db, {
      op: 'rename', target: `release:${entry.releaseId}`, from: entry.oldPath, to: entry.targetPath,
      backupRef: backupInfo?.path ?? null, ok: false,
      detail: { ...baseDetail, error: error?.message || String(error), phase: 'gljson_rewrite' },
    });
    throw new RenameError(`改写 MTool 记录失败，改名已整体回退：${error?.message || error}`, 500, 'GLJSON_REWRITE_FAILED', { migrationLogId: logId, entry });
  }

  const detail = {
    ...baseDetail,
    gljsonResult: { files: gljsonResult.files.length, fields: gljsonResult.applied.length },
    phase: 'done',
  };
  const logId = writeMigrationLog(db, {
    op: 'rename', target: `release:${entry.releaseId}`, from: entry.oldPath, to: entry.targetPath,
    backupRef: backupInfo?.path ?? null, ok: true, detail,
  });
  return {
    dryRun: false,
    changed: true,
    releaseId: entry.releaseId,
    oldRelPath: entry.relPath,
    newRelPath: entry.targetRelPath,
    oldPath: entry.oldPath,
    newPath: entry.targetPath,
    backup: backupInfo,
    mtool: mtool ? {
      gameLibPath: mtool.gameLibPath,
      scanned: mtool.records.length,
      errors: mtool.errors.length,
      matched: changes.length,
      changedFiles: gljsonResult.files,
      changes: detail.gljson,
    } : null,
    migrationLogId: logId,
    plan: entry,
  };
}

// 只允许对「未回滚过」的 rename 记录回滚一次；按 detail 里记录的旧值还原目录名、DB 路径和 gljson 字段。
export function rollbackRename(db, { logId, fileSystem = defaultFileSystem } = {}) {
  const id = Number(logId);
  if (!Number.isSafeInteger(id) || id <= 0) throw new RenameError('迁移记录 id 必须是正整数', 400, 'LOG_ID_INVALID');
  const row = db.prepare(`SELECT id,op,target,from_path AS fromPath,to_path AS toPath,backup_ref AS backupRef,ok,detail
    FROM migration_log WHERE id=?`).get(id);
  if (!row || row.op !== 'rename') throw new RenameError('迁移记录不存在，或不是改名记录', 404, 'LOG_NOT_FOUND');
  const detail = parseDetail(row.detail);
  if (detail.rolledBack === true) throw new RenameError('这条改名记录已经回滚过，不能重复回滚', 409, 'ALREADY_ROLLED_BACK');
  const oldPath = typeof detail.oldPath === 'string' && detail.oldPath ? detail.oldPath : row.fromPath;
  const newPath = typeof detail.newPath === 'string' && detail.newPath ? detail.newPath : row.toPath;
  if (!oldPath || !newPath) throw new RenameError('迁移记录缺少旧/新路径，无法回滚', 409, 'LOG_INVALID');
  if (!probePath(fileSystem, newPath)) throw new RenameError('当前目录已不存在（可能被移动或删除），无法回滚', 409, 'PATH_CHANGED', { newPath });
  if (probePath(fileSystem, oldPath)) throw new RenameError(`原路径已被占用，无法回滚：${oldPath}`, 409, 'TARGET_EXISTS', { oldPath });
  try {
    fileSystem.mkdir(win32.dirname(oldPath), { recursive: true });
    fileSystem.rename(newPath, oldPath);
  } catch (error) {
    throw new RenameError(`回滚移动失败：${newPath} → ${oldPath}（${error?.code || error?.message || '失败'}）`, 500, 'ROLLBACK_MOVE_FAILED');
  }
  const stamp = sqliteTimestamp(new Date());
  const failures = [];
  let dbRestored = false;
  if (Number.isSafeInteger(detail.releaseId) && detail.releaseId > 0) {
    try {
      const info = db.prepare('UPDATE release SET library_root_id=COALESCE(?, library_root_id), rel_path=COALESCE(?, rel_path), updated_at=? WHERE id=?')
        .run(Number.isSafeInteger(detail.oldRootId) ? detail.oldRootId : null,
          typeof detail.oldRelPath === 'string' ? detail.oldRelPath : null, stamp, detail.releaseId);
      dbRestored = info.changes === 1;
      if (!dbRestored) failures.push({ releaseId: detail.releaseId, error: 'release 行已不存在，只还原了目录与 gljson' });
    } catch (error) {
      failures.push({ releaseId: detail.releaseId, error: `数据库还原失败：${error?.message || error}` });
    }
  } else {
    failures.push({ error: '迁移记录缺少 releaseId，未还原数据库路径' });
  }
  const restored = setMtoolChanges(Array.isArray(detail.gljson) ? detail.gljson : [],
    { fileSystem, direction: 'old', continueOnError: true });
  failures.push(...restored.failures);
  const nextDetail = { ...detail, rolledBack: true, rolledBackAt: stamp, rollbackFailures: failures };
  db.prepare('UPDATE migration_log SET detail=? WHERE id=?').run(JSON.stringify(nextDetail), row.id);
  const compensationId = writeMigrationLog(db, {
    op: 'rename', target: row.target, from: newPath, to: oldPath, backupRef: row.backupRef,
    ok: failures.length === 0,
    detail: { rollbackOf: row.id, releaseId: detail.releaseId ?? null, oldPath, newPath, failures },
  });
  return {
    logId: row.id,
    compensationLogId: compensationId,
    releaseId: detail.releaseId ?? null,
    oldPath,
    newPath,
    dbRestored,
    gljsonFilesRestored: restored.files.length,
    gljsonRestored: restored.applied.length,
    failures,
  };
}
