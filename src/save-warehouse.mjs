// save-warehouse.mjs —— 存档仓库：存档位置解析、备份计划/执行、还原计划/执行（需求 §7.15 P-1..P-4 / P-7）
//
// 设计（与 review-store 的 ReviewError / transaction / save_location 语义保持一致）：
// - save_location 里 in_game 存「相对版本目录」的路径（可能用 / 分隔）；其余 kind 存库外路径，
//   允许 %VAR%，由调用方注入 env 展开（测试注入临时目录，绝不碰真实 %USERPROFILE%）。
// - 本模块只做「存档仓库」本身：识别后的位置 → 备份到 <库根>\_存档仓库\<workId>\<YYYYMMDD-HHmmss>\，
//   manifest.json 记录原始绝对路径 / 相对仓库路径 / 大小 / sha256 / 时间；还原时按 manifest 写回。
// - 安全边界：
//   * 任何写入根一律由「当前 save_location 记录 + 当前 env」重新推导，manifest 里的 originalAbs
//     只做一致性校验，绝不用 manifest 路径决定写到哪里（防 manifest 篡改写到任意位置）；
//   * in_game 路径必须仍在版本目录内；外部路径必须是盘符绝对路径，拒绝 .. 与非法段；
//   * 不跟随 junction / 符号链接（备份时跳过并记录，还原时目标出现链接则拒绝）；
//   * 冲突绝不静默：manifest 与本地内容不同的文件在 restoreSave(mode='overwrite') 下必须先经
//     planRestore 确认并显式传 confirmConflicts=true，否则抛 SAVE_CONFLICT_UNCONFIRMED；
//     mode='skip-existing' 永不覆盖已存在文件。
// - 增量：与上一份 snapshot manifest 中相同 rel + saveLocationId、且 size 与 mtimeNs 都相同的文件，
//   复用旧 sha256 并在 manifest 里标 reused=true；本轮仍执行复制（实现简单、结果可校验），
//   因此 reusedFiles 表示「复用了多少文件哈希」，不是「少复制了多少文件」。
// - 契约（给 server/UI）：
//   resolveSaveLocations(db,{releaseId,env}) → [{saveLocationId,kind,path,absPath,exists,isDirectory}]（只读）
//   planSaveBackup(db,{releaseId,env}) → {releaseId,workId,root,vaultBase,locations,missing,totals}（只读）
//   backupSaveLocations(db,{releaseId,now,env,fileSystem}) →
//     {snapshotIds,manifestPath,vaultPath,rootPath,totals,reusedFiles}
//   planRestore(db,{snapshotId,env}) → {snapshotId,releaseId,workId,manifestPath,vaultPath,targets,totals,files,conflicts,vaultMissing}
//   restoreSave(db,{snapshotId,mode='overwrite'|'skip-existing',env,fileSystem,now,confirmConflicts}) →
//     {written,skipped,conflicts,overwritten,mode,snapshotId,restoreLogId,manifestPath,vaultPath,conflictFiles}
import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync, copyFileSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, readSync,
  renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { chmodSync } from 'node:fs';
import { win32 } from 'node:path';
import { ReviewError, transaction } from './review-store.mjs';

export const MANIFEST_SCHEMA = 'game-library/save-vault@1';
export const VAULT_DIR = '_存档仓库';
export const SAVE_KINDS = Object.freeze(['in_game', 'localLow', 'roaming', 'docs', 'custom']);
export const RESTORE_MODES = Object.freeze(['overwrite', 'skip-existing']);

const KIND_SET = new Set(SAVE_KINDS);
const DRIVE_ROOT = /^[a-z]:\\$/i;
const SHA256 = /^[0-9a-f]{64}$/;
const TMP_SUFFIX = () => `.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
const reserved = /^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])$/i;

const fail = (message, status = 400, code = 'SAVE_INVALID', extra = {}) => {
  throw new ReviewError(message, status, code, extra);
};

// ---------- 通用路径工具 ----------

// 单个 Windows 文件/目录名：拒绝 . / .. / 非法字符 / 结尾点空格 / 保留设备名。
function safePart(part) {
  return Boolean(part) && part !== '.' && part !== '..'
    && !/[<>:"/\\|?*\x00-\x1f]/.test(part)
    && !/[. ]$/.test(part)
    && !reserved.test(part.split('.')[0].trimEnd());
}

// 'a\b/c' → ['a','b','c']；默认拒绝空串/绝对/非法段（allowEmpty=true 时允许空表示「根」）。
function safeSegments(value, { allowEmpty = false } = {}) {
  if (typeof value !== 'string') return null;
  const trimmed = value.replace(/[\\/]+$/, '');
  if (!trimmed) return allowEmpty ? [] : null;
  if (/^[\\/]/.test(trimmed)) return null;
  const segments = trimmed.split(/[\\/]/);
  return segments.every(safePart) ? segments : null;
}

// target 是否严格位于 root 之下（不含相等）。
function within(rootAbs, targetAbs) {
  const relative = win32.relative(rootAbs, targetAbs);
  return Boolean(relative) && !relative.startsWith('..') && !win32.isAbsolute(relative);
}

function samePath(left, right) {
  return win32.normalize(left).toLowerCase() === win32.normalize(right).toLowerCase();
}

// 盘符绝对路径 → 规范化绝对路径；拒绝 ..、非法段、非盘符路径。
// 注意：必须在 normalize 之前检查 ..，因为 win32.normalize 会把 .. 折叠掉，事后就看不到了。
function checkedAbsolute(value, code, message) {
  if (typeof value !== 'string' || !/^[A-Za-z]:[\\/]/.test(value)) fail(message, 409, code);
  const rawSegments = value.slice(2).split(/[\\/]/).filter(Boolean);
  if (rawSegments.some((segment) => segment === '.' || segment === '..')) fail(message, 409, code);
  const normalized = win32.normalize(value);
  const parsed = win32.parse(normalized);
  const segments = safeSegments(normalized.slice(parsed.root.length), { allowEmpty: true });
  if (!segments) fail(message, 409, code);
  return segments.length ? win32.join(parsed.root, ...segments) : parsed.root;
}

// 库根：允许盘符根（D:\），但拒绝相对路径与非法段。
function libraryRootPath(value) {
  const root = checkedAbsolute(value, 'SAVE_ROOT_UNSUPPORTED', '库根必须是合法的 Windows 盘符绝对路径');
  return root;
}

// 存档位置：不允许整个盘符根（避免一次备份整个盘）。
function saveAbsolute(value) {
  const abs = checkedAbsolute(value, 'SAVE_PATH_INVALID', '存档路径必须是合法的 Windows 盘符绝对路径');
  if (DRIVE_ROOT.test(abs)) fail('存档路径不能是盘符根目录，请登记更具体的目录', 409, 'SAVE_PATH_INVALID');
  return abs;
}

// %VAR% 展开：只展开 env 里存在的变量；变量缺失/为空 → 记录 missing，调用方报 SAVE_PATH_UNRESOLVED。
function expandTemplate(value, env) {
  const missing = [];
  const expanded = String(value).replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (_, name) => {
    const found = env ? env[name] : undefined;
    if (typeof found !== 'string' || !found) { missing.push(name); return ''; }
    return found;
  });
  return { expanded, missing };
}

function templateSegments(template) {
  return String(template).split(/[\\/]/).filter(Boolean);
}

// 带 %VAR% 的模板路径在变量之后仍可逐段核对的后缀；无变量时返回 null。
function literalTailSegments(template) {
  const segments = templateSegments(template);
  let lastVariable = -1;
  for (const [index, segment] of segments.entries()) if (segment.includes('%')) lastVariable = index;
  return lastVariable < 0 ? null : segments.slice(lastVariable + 1);
}

function endsWithSegments(absPath, tail) {
  if (!tail || !tail.length) return true;
  const segments = absPath.split(/[\\/]/).filter(Boolean);
  if (segments.length < tail.length) return false;
  const offset = segments.length - tail.length;
  return tail.every((segment, index) => segments[offset + index].toLowerCase() === segment.toLowerCase());
}

// ---------- fileSystem（可注入，测试用于故障注入；默认真实 fs） ----------

const realFs = {
  lstatSync, readdirSync, mkdirSync, copyFileSync, renameSync, rmSync, readFileSync, writeFileSync,
  openSync, readSync, closeSync, chmodSync,
};
function fileSystemOf(override) {
  return override ? { ...realFs, ...override } : realFs;
}
function tryLstat(fsx, absPath) {
  try { return fsx.lstatSync(absPath, { bigint: true }); }
  catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes(error?.code)) return null;
    throw error;
  }
}
function fileHash(fsx, absPath) {
  const hash = createHash('sha256');
  const fd = fsx.openSync(absPath, 'r');
  try {
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    for (;;) {
      const read = fsx.readSync(fd, buffer, 0, buffer.length, null);
      if (!read) break;
      hash.update(buffer.subarray(0, read));
    }
  } finally { fsx.closeSync(fd); }
  return hash.digest('hex');
}
function listHash(files) {
  return createHash('sha256').update(JSON.stringify(files.map((file) => [file.rel, file.size, file.sha256]))).digest('hex');
}

// ---------- 版本 / 存档位置解析 ----------

function releaseRow(db, releaseId) {
  if (!Number.isSafeInteger(releaseId) || releaseId <= 0) fail('版本 ID 无效', 400, 'SAVE_INVALID_ID');
  const row = db.prepare(`SELECT r.id AS releaseId,r.work_id AS workId,r.rel_path AS relPath,r.engine,r.platform,
      w.display_name AS workName,w.rj_code AS rjCode,
      lr.id AS libraryRootId,lr.path AS root,lr.mode AS rootMode
    FROM release r JOIN work w ON w.id=r.work_id JOIN library_root lr ON lr.id=r.library_root_id
    WHERE r.id=?`).get(releaseId);
  if (!row) fail('版本不存在或已变动，请刷新列表', 404, 'SAVE_RELEASE_NOT_FOUND');
  if (row.rootMode !== 'absolute') fail('存档仓库目前只支持盘符绝对路径的库根', 409, 'SAVE_ROOT_UNSUPPORTED');
  const relSegments = safeSegments(row.relPath);
  if (!relSegments) fail('版本目录路径不合法，无法定位存档位置', 409, 'SAVE_RELEASE_UNSAFE');
  return { ...row, rootAbs: libraryRootPath(row.root), relSegments };
}

function locationOf(release, row, env, fsx) {
  if (!KIND_SET.has(row.kind)) fail('存档类型无效，已拒绝', 409, 'SAVE_KIND_INVALID');
  if (typeof row.path !== 'string' || !row.path.trim()) fail('已登记的存档路径为空', 409, 'SAVE_PATH_INVALID');
  const releaseRoot = win32.join(release.rootAbs, ...release.relSegments);
  let absPath;
  if (row.kind === 'in_game') {
    const segments = safeSegments(row.path);
    if (!segments) fail('游戏目录内的存档路径不合法（不能含 ..、盘符或非法字符）', 409, 'SAVE_PATH_INVALID');
    absPath = win32.join(releaseRoot, ...segments);
    if (!within(releaseRoot, absPath)) fail('游戏内存档路径越出版本目录，已拒绝', 409, 'SAVE_PATH_INVALID');
  } else {
    const { expanded, missing } = expandTemplate(row.path, env);
    if (missing.length) fail(`无法展开存档路径里的环境变量 %${missing[0]}%（当前环境未定义）`, 409, 'SAVE_PATH_UNRESOLVED');
    absPath = saveAbsolute(expanded);
  }
  // 存档仓库自身不能被当作存档来源/还原目标，否则整库递归。
  const vaultRoot = win32.join(release.rootAbs, VAULT_DIR);
  if (samePath(absPath, vaultRoot) || within(vaultRoot, absPath)) {
    fail('存档位置位于存档仓库内部，已拒绝（会造成递归备份）', 409, 'SAVE_PATH_UNSAFE');
  }
  const stat = tryLstat(fsx, absPath);
  return {
    saveLocationId: Number(row.id), kind: row.kind, path: row.path, absPath,
    exists: Boolean(stat),
    isDirectory: Boolean(stat && stat.isDirectory() && !stat.isSymbolicLink()),
    isFile: Boolean(stat && stat.isFile() && !stat.isSymbolicLink()),
    isLink: Boolean(stat && stat.isSymbolicLink()),
  };
}

function resolveLocationsInternal(db, release, env, fsx) {
  const rows = db.prepare('SELECT id,kind,path,detected_by AS detectedBy FROM save_location WHERE release_id=? ORDER BY id').all(release.releaseId);
  return rows.map((row) => locationOf(release, row, env, fsx));
}

export function resolveSaveLocations(db, { releaseId, env = process.env } = {}) {
  const release = releaseRow(db, releaseId);
  return resolveLocationsInternal(db, release, env, realFs)
    .map(({ saveLocationId, kind, path, absPath, exists, isDirectory }) => ({ saveLocationId, kind, path, absPath, exists, isDirectory }));
}

// ---------- 目录树遍历（不跟随链接） ----------

// rootAbs 是目录时递归；是单个文件时只收这一个文件（rel = 文件名）。
function walkSourceTree(fsx, rootAbs, { excludedAbs = [] } = {}) {
  const excluded = excludedAbs.map((entry) => win32.normalize(entry).toLowerCase());
  const isExcluded = (abs) => {
    const norm = win32.normalize(abs).toLowerCase();
    return excluded.some((entry) => norm === entry || norm.startsWith(`${entry}\\`));
  };
  const files = [];
  const skippedLinks = [];
  let bytes = 0;
  const pushFile = (abs, rel, stat) => {
    const size = Number(stat.size);
    files.push({ rel, abs, size, mtimeNs: stat.mtimeNs.toString() });
    bytes += size;
  };
  const visit = (abs, rel) => {
    if (isExcluded(abs)) return;
    const stat = fsx.lstatSync(abs, { bigint: true });
    if (stat.isSymbolicLink()) { skippedLinks.push(rel || '.'); return; }
    if (stat.isDirectory()) {
      const names = fsx.readdirSync(abs).sort();
      for (const name of names) visit(win32.join(abs, name), rel ? `${rel}\\${name}` : name);
      return;
    }
    if (!stat.isFile()) { skippedLinks.push(rel || '.'); return; }
    pushFile(abs, rel, stat);
  };
  if (!rootAbs) return { files, skippedLinks, bytes };
  visit(rootAbs, '');
  return { files, skippedLinks, bytes };
}

function kindDirectories(locations) {
  const used = new Set();
  const map = new Map();
  for (const location of locations) {
    let name = location.kind;
    if (used.has(name)) name = `${location.kind}-${location.saveLocationId}`;
    while (used.has(name)) name = `${name}-x`;
    used.add(name);
    map.set(location.saveLocationId, name);
  }
  return map;
}

function stampOf(now) {
  const pad = (value, width = 2) => String(value).padStart(width, '0');
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

function localDateTime(now) {
  const pad = (value) => String(value).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
}

function uniqueVaultPath(fsx, vaultBase, stamp) {
  let candidate = win32.join(vaultBase, stamp);
  for (let index = 2; tryLstat(fsx, candidate); index += 1) candidate = win32.join(vaultBase, `${stamp}-${index}`);
  return candidate;
}

// 快照 root_path 必须是 <库根>\_存档仓库\<workId>\<时间戳>，防止被改到库外/别处。
function vaultPathFromSnapshot(release, rootPath) {
  const segments = safeSegments(rootPath);
  if (!segments || !segments.length) fail('快照的仓库路径不合法，已拒绝', 409, 'SAVE_MANIFEST_UNSAFE');
  if (segments[0] !== VAULT_DIR || segments[1] !== String(release.workId) || segments.length < 3) {
    fail('快照的仓库路径不在当前作品仓库内，已拒绝', 409, 'SAVE_MANIFEST_UNSAFE');
  }
  const vaultPath = win32.join(release.rootAbs, ...segments);
  if (!within(release.rootAbs, vaultPath)) fail('快照的仓库路径越出库根，已拒绝', 409, 'SAVE_MANIFEST_UNSAFE');
  return vaultPath;
}

// ---------- 备份计划 ----------

function locationPlan(fsx, location, { excludedAbs }) {
  const base = {
    saveLocationId: location.saveLocationId, kind: location.kind, path: location.path, absPath: location.absPath,
    exists: location.exists, isDirectory: location.isDirectory, isLink: location.isLink,
  };
  if (!location.exists) return { ...base, files: 0, bytes: 0, skippedLinks: [], missing: true };
  if (location.isLink) {
    return { ...base, files: 0, bytes: 0, skippedLinks: ['.'], missing: false, unsafe: true };
  }
  if (location.isFile) {
    const stat = fsx.lstatSync(location.absPath, { bigint: true });
    return { ...base, files: 1, bytes: Number(stat.size), skippedLinks: [], missing: false };
  }
  if (!location.isDirectory) return { ...base, files: 0, bytes: 0, skippedLinks: ['.'], missing: false, unsafe: true };
  const tree = walkSourceTree(fsx, location.absPath, { excludedAbs });
  return { ...base, files: tree.files.length, bytes: tree.bytes, skippedLinks: tree.skippedLinks, missing: false };
}

export function planSaveBackup(db, { releaseId, env = process.env } = {}) {
  const release = releaseRow(db, releaseId);
  const locations = resolveLocationsInternal(db, release, env, realFs);
  const excluded = locations.filter((location) => !classifySaveLocation(location, release).safe)
    .map((location) => ({ saveLocationId: location.saveLocationId, kind: location.kind, path: location.path,
      absPath: location.absPath, reason: classifySaveLocation(location, release).reason }));
  const safeLocations = locations.filter((location) => classifySaveLocation(location, release).safe);
  const vaultRoot = win32.join(release.rootAbs, VAULT_DIR);
  const plans = safeLocations.map((location) => locationPlan(realFs, location, { excludedAbs: [vaultRoot] }));
  const missing = plans.filter((entry) => entry.missing)
    .map(({ saveLocationId, kind, path, absPath }) => ({ saveLocationId, kind, path, absPath }));
  return {
    releaseId: release.releaseId,
    workId: release.workId,
    workName: release.workName,
    engine: release.engine,
    relPath: release.relPath,
    root: release.rootAbs,
    vaultBase: win32.join(release.rootAbs, VAULT_DIR, String(release.workId)),
    locations: plans,
    missing,
    excluded,
    totals: {
      locations: plans.length,
      excluded: excluded.length,
      existing: plans.filter((entry) => !entry.missing).length,
      missing: missing.length,
      files: plans.reduce((sum, entry) => sum + entry.files, 0),
      bytes: plans.reduce((sum, entry) => sum + entry.bytes, 0),
      skippedLinks: plans.reduce((sum, entry) => sum + entry.skippedLinks.length, 0),
    },
  };
}

const SAVE_WORD = /(?:^|[\\/])(?:save(?:s|data|file|files)?|savedata|存档|セーブ|全cg存档|全cg|full_?save|persistent|profile|userdata)(?:[\\/]|$)/i;
const SAVE_FILE = /\.(?:sav|save|rpgsave|rmmzsave|rvdata2?|dat|json)$/i;
const WHOLE_GAME_DIRS = new Set(['data', 'resources', 'www', 'game', 'assets', 'audio', 'fonts', 'js', 'img', 'lib', 'content']);
const GENERIC_EXTERNAL = [
  /\\appdata\\roaming$/i, /\\appdata\\locallow$/i, /\\appdata\\local$/i, /\\documents$/i,
  /\\appdata\\roaming\\game$/i, /\\appdata\\locallow\\game$/i,
];

// P-1 的存档位置识别有时会把整个游戏目录（data/www/Resources）或通用目录当成存档。
// 备份前只保留「看起来确实是存档」的位置，避免把整包游戏复制进仓库。
export function classifySaveLocation(location, release) {
  if (location.kind !== 'in_game') {
    const abs = String(location.absPath ?? '');
    if (GENERIC_EXTERNAL.some((pattern) => pattern.test(abs))) {
      return { safe: false, reason: '外部路径是通用根目录/通用 Game 目录，疑似扫描误报' };
    }
    return { safe: true, reason: '' };
  }
  const rel = String(location.path ?? '').replace(/\//g, '\\').replace(/\\+$/, '');
  const segments = rel.split('\\').filter(Boolean);
  if (!segments.length) return { safe: false, reason: '游戏内路径是版本根目录' };
  const releaseRoot = win32.join(release.rootAbs, ...release.relSegments);
  if (String(location.absPath ?? '').toLowerCase() === releaseRoot.toLowerCase()) {
    return { safe: false, reason: '游戏内路径等于版本根目录' };
  }
  if (SAVE_WORD.test(rel) || (segments.length === 1 && SAVE_FILE.test(segments[0]))) return { safe: true, reason: '' };
  const last = segments.at(-1).toLowerCase();
  if (WHOLE_GAME_DIRS.has(last)) return { safe: false, reason: `路径看起来是整包游戏目录（${last}）` };
  return { safe: false, reason: '路径不像存档目录（未命中 save/存档/全CG 等）' };
}

// ---------- 备份执行 ----------

function previousManifest(db, release, fsx) {
  const row = db.prepare('SELECT root_path AS rootPath FROM save_snapshot WHERE release_id=? ORDER BY id DESC LIMIT 1').get(release.releaseId);
  if (!row) return null;
  let vaultPath;
  try { vaultPath = vaultPathFromSnapshot(release, row.rootPath); }
  catch { return null; } // 旧记录异常不影响新备份
  const manifestPath = win32.join(vaultPath, 'manifest.json');
  const stat = tryLstat(fsx, manifestPath);
  if (!stat || stat.isSymbolicLink() || !stat.isFile()) return null;
  try { return JSON.parse(fsx.readFileSync(manifestPath, 'utf8')); }
  catch { return null; }
}

function reuseIndex(manifest) {
  const map = new Map();
  for (const entry of manifest?.entries ?? []) {
    if (!entry || !Number.isSafeInteger(entry.saveLocationId) || !Array.isArray(entry.files)) continue;
    for (const file of entry.files) {
      if (!file || typeof file.rel !== 'string' || !SHA256.test(String(file.sha256))) continue;
      map.set(`${entry.saveLocationId}|${file.rel}`, file);
    }
  }
  return map;
}

function copyDirectoryIntoVault(fsx, location, targetRoot, { excludedAbs, reuse }) {
  const tree = walkSourceTree(fsx, location.absPath, { excludedAbs });
  const files = [];
  let bytes = 0;
  let reusedFiles = 0;
  for (const file of tree.files) {
    const segments = safeSegments(file.rel);
    if (!segments) fail(`存档目录里的文件名不合法：${file.rel}`, 409, 'SAVE_PATH_INVALID');
    const previous = reuse.get(`${location.saveLocationId}|${file.rel}`);
    const reusable = Boolean(previous)
      && Number(previous.size) === file.size && String(previous.mtimeNs) === file.mtimeNs;
    const sha256 = reusable ? previous.sha256 : fileHash(fsx, file.abs);
    if (reusable) reusedFiles += 1;
    const targetAbs = win32.join(targetRoot, ...segments);
    if (!within(targetRoot, targetAbs)) fail('仓库内的目标路径越出本次备份目录，已拒绝', 409, 'SAVE_PATH_INVALID');
    fsx.mkdirSync(win32.dirname(targetAbs), { recursive: true });
    fsx.copyFileSync(file.abs, targetAbs);
    const record = { rel: file.rel, size: file.size, sha256, mtimeNs: file.mtimeNs };
    if (reusable) record.reused = true;
    files.push(record);
    bytes += file.size;
  }
  return { files, bytes, reusedFiles, skippedLinks: tree.skippedLinks };
}

function copySingleFileIntoVault(fsx, location, targetRoot, { reuse }) {
  const stat = fsx.lstatSync(location.absPath, { bigint: true });
  const rel = win32.basename(location.absPath);
  const size = Number(stat.size);
  const mtimeNs = stat.mtimeNs.toString();
  const previous = reuse.get(`${location.saveLocationId}|${rel}`);
  const reusable = Boolean(previous) && Number(previous.size) === size && String(previous.mtimeNs) === mtimeNs;
  const sha256 = reusable ? previous.sha256 : fileHash(fsx, location.absPath);
  const targetAbs = win32.join(targetRoot, rel);
  fsx.mkdirSync(targetRoot, { recursive: true });
  fsx.copyFileSync(location.absPath, targetAbs);
  const record = { rel, size, sha256, mtimeNs };
  if (reusable) record.reused = true;
  return { files: [record], bytes: size, reusedFiles: reusable ? 1 : 0, skippedLinks: [] };
}

export function backupSaveLocations(db, { releaseId, now = new Date(), env = process.env, fileSystem } = {}) {
  const fsx = fileSystemOf(fileSystem);
  const release = releaseRow(db, releaseId);
  const resolved = resolveLocationsInternal(db, release, env, fsx);
  const excluded = resolved.filter((location) => !classifySaveLocation(location, release).safe)
    .map((location) => ({ saveLocationId: location.saveLocationId, kind: location.kind, path: location.path,
      absPath: location.absPath, reason: classifySaveLocation(location, release).reason }));
  const locations = resolved.filter((location) => classifySaveLocation(location, release).safe);
  const kindDirs = kindDirectories(locations);
  const backupable = locations.filter((location) => location.exists && !location.isLink);
  if (!backupable.length) {
    fail('没有可备份的存档内容（所有存档位置都不存在、是链接或不像存档目录），未创建仓库', 409, 'SAVE_NOTHING_TO_BACKUP',
      { excluded });
  }
  const previous = previousManifest(db, release, fsx);
  const reuse = reuseIndex(previous);
  const relVaultBase = win32.join(VAULT_DIR, String(release.workId));
  const vaultBase = win32.join(release.rootAbs, relVaultBase);
  const vaultPath = uniqueVaultPath(fsx, vaultBase, stampOf(now));
  const rootPath = win32.join(relVaultBase, win32.basename(vaultPath));
  const manifestPath = win32.join(vaultPath, 'manifest.json');
  const vaultRoot = win32.join(release.rootAbs, VAULT_DIR);
  const totals = { locations: locations.length, backedUp: 0, missing: 0, files: 0, bytes: 0, skippedLinks: 0, reusedFiles: 0 };
  const snapshotIds = [];
  try {
    transaction(db, () => {
      fsx.mkdirSync(vaultPath, { recursive: true });
      const entries = [];
      for (const location of locations) {
        const kindDir = kindDirs.get(location.saveLocationId);
        const entry = {
          saveLocationId: location.saveLocationId,
          kind: location.kind,
          pathTemplate: location.path,
          originalAbs: location.absPath,
          relativeVault: kindDir,
          existing: location.exists,
          files: [],
          bytes: 0,
          skippedLinks: [],
        };
        if (location.exists && !location.isLink) {
          const targetRoot = win32.join(vaultPath, kindDir);
          const copied = location.isFile
            ? copySingleFileIntoVault(fsx, location, targetRoot, { reuse })
            : copyDirectoryIntoVault(fsx, location, targetRoot, { excludedAbs: [vaultRoot], reuse });
          entry.files = copied.files;
          entry.bytes = copied.bytes;
          entry.skippedLinks = copied.skippedLinks;
          totals.backedUp += 1;
          totals.files += copied.files.length;
          totals.bytes += copied.bytes;
          totals.skippedLinks += copied.skippedLinks.length;
          totals.reusedFiles += copied.reusedFiles;
          const snapshotId = Number(db.prepare(`INSERT INTO save_snapshot(release_id,save_location_id,root_path,size_bytes,hash)
            VALUES (?,?,?,?,?)`).run(release.releaseId, location.saveLocationId, rootPath, copied.bytes, listHash(copied.files)).lastInsertRowid);
          snapshotIds.push(snapshotId);
        } else {
          if (location.isLink) entry.unsafe = 'link';
          totals.missing += location.exists ? 0 : 1;
        }
        entries.push(entry);
      }
      const manifest = {
        schema: MANIFEST_SCHEMA,
        generatedAt: now.toISOString(),
        release: { id: release.releaseId, relPath: release.relPath, engine: release.engine },
        work: { id: release.workId, displayName: release.workName, rjCode: release.rjCode ?? null },
        libraryRoot: release.rootAbs,
        vault: { rootPath, workId: release.workId, stamp: win32.basename(vaultPath) },
        entries,
      };
      fsx.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    });
    return { snapshotIds, manifestPath, vaultPath, rootPath, totals, reusedFiles: totals.reusedFiles };
  } catch (error) {
    try { fsx.rmSync(vaultPath, { recursive: true, force: true }); } catch { /* 尽力清理 */ }
    if (error instanceof ReviewError) throw error;
    throw new ReviewError(`存档备份失败，已回滚数据库并清理本次仓库：${error?.message || error}`, 500, 'SAVE_BACKUP_FAILED');
  }
}

// ---------- 还原：上下文 / 校验 ----------

function snapshotRow(db, snapshotId) {
  if (!Number.isSafeInteger(snapshotId) || snapshotId <= 0) fail('快照 ID 无效', 400, 'SAVE_INVALID_ID');
  const row = db.prepare(`SELECT id,release_id AS releaseId,save_location_id AS saveLocationId,root_path AS rootPath,
      size_bytes AS sizeBytes,hash,created_at AS createdAt
    FROM save_snapshot WHERE id=?`).get(snapshotId);
  if (!row) fail('存档快照不存在或已删除', 404, 'SAVE_SNAPSHOT_NOT_FOUND');
  return row;
}

function readManifest(fsx, vaultPath) {
  const manifestPath = win32.join(vaultPath, 'manifest.json');
  const stat = tryLstat(fsx, manifestPath);
  if (!stat || stat.isSymbolicLink() || !stat.isFile()) {
    fail('存档仓库里找不到 manifest.json，无法安全还原', 409, 'SAVE_MANIFEST_MISSING');
  }
  let manifest;
  try { manifest = JSON.parse(fsx.readFileSync(manifestPath, 'utf8')); }
  catch { fail('manifest.json 无法解析，已拒绝还原', 409, 'SAVE_MANIFEST_INVALID'); }
  if (!manifest || manifest.schema !== MANIFEST_SCHEMA || !Array.isArray(manifest.entries)) {
    fail(`manifest.json 结构无效（需要 ${MANIFEST_SCHEMA}）`, 409, 'SAVE_MANIFEST_INVALID');
  }
  return { manifest, manifestPath };
}

// 校验 manifest 每条记录仍对应「当前」save_location：id/kind/模板路径必须一致；
// originalAbs 仅做一致性核对，真正的写入根始终取 current.absPath。
function manifestTargets(release, manifest, locations) {
  const byId = new Map(locations.map((location) => [location.saveLocationId, location]));
  const kindDirs = kindDirectories(locations);
  const targets = [];
  for (const entry of manifest.entries) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      fail('manifest 里的存档记录结构无效，已拒绝还原', 409, 'SAVE_MANIFEST_TAMPERED');
    }
    const current = byId.get(entry.saveLocationId);
    if (!current) {
      fail(`manifest 引用的存档位置 #${entry.saveLocationId} 已不在当前登记中，请重新识别存档位置`, 409, 'SAVE_LOCATION_CHANGED');
    }
    if (entry.kind !== current.kind) fail('manifest 与当前登记的存档类型不一致，已拒绝', 409, 'SAVE_MANIFEST_TAMPERED');
    if (typeof entry.pathTemplate === 'string' && entry.pathTemplate !== current.path) {
      fail('manifest 记录的存档路径模板与当前登记不一致，请重新识别存档位置', 409, 'SAVE_LOCATION_CHANGED');
    }
    if (!Array.isArray(entry.files)) fail('manifest 里的文件清单无效，已拒绝还原', 409, 'SAVE_MANIFEST_TAMPERED');
    if (entry.relativeVault !== kindDirs.get(current.saveLocationId)) {
      fail('manifest 的仓库子目录与当前登记不一致，已拒绝还原', 409, 'SAVE_MANIFEST_TAMPERED');
    }
    if (typeof entry.originalAbs !== 'string') fail('manifest 缺少原始绝对路径，已拒绝还原', 409, 'SAVE_MANIFEST_TAMPERED');
    const originalAbs = checkedAbsolute(entry.originalAbs, 'SAVE_MANIFEST_TAMPERED', 'manifest 记录的原始路径不合法，已拒绝还原');
    const tail = literalTailSegments(current.path);
    if (tail === null) {
      if (!samePath(originalAbs, current.absPath)) {
        fail('manifest 记录的原始路径与当前登记的存档位置不一致，已拒绝还原（防篡改）', 409, 'SAVE_MANIFEST_TAMPERED');
      }
    } else if (!endsWithSegments(originalAbs, tail)) {
      fail('manifest 记录的原始路径与登记的存档路径不匹配，已拒绝还原（防篡改）', 409, 'SAVE_MANIFEST_TAMPERED');
    }
    targets.push({ ...current, originalAbs, relativeVault: kindDirs.get(current.saveLocationId), files: entry.files });
  }
  return targets;
}

function loadRestoreContext(db, { snapshotId, env, fsx }) {
  const snapshot = snapshotRow(db, snapshotId);
  const release = releaseRow(db, snapshot.releaseId);
  const locations = resolveLocationsInternal(db, release, env, fsx);
  const vaultPath = vaultPathFromSnapshot(release, snapshot.rootPath);
  const { manifest, manifestPath } = readManifest(fsx, vaultPath);
  if (manifest.release?.id !== undefined && Number(manifest.release.id) !== release.releaseId) {
    fail('manifest 属于其他版本，已拒绝还原', 409, 'SAVE_MANIFEST_TAMPERED');
  }
  if (manifest.work?.id !== undefined && Number(manifest.work.id) !== release.workId) {
    fail('manifest 属于其他作品，已拒绝还原', 409, 'SAVE_MANIFEST_TAMPERED');
  }
  const targets = manifestTargets(release, manifest, locations);
  return { snapshot, release, locations, targets, vaultPath, manifestPath, manifest };
}

// 目标位置是否被「已存在的文件/链接」挡住（会阻止创建目录或文件）。
function blockedAncestor(fsx, targetRoot, segments) {
  let current = targetRoot;
  const check = (abs) => {
    const stat = tryLstat(fsx, abs);
    if (!stat) return false;
    if (stat.isSymbolicLink() || !(stat.isDirectory())) return true;
    return false;
  };
  if (check(current)) return current;
  for (const segment of segments) {
    current = win32.join(current, segment);
    const stat = tryLstat(fsx, current);
    if (!stat) return null; // 更深的路径不可能存在
    if (stat.isSymbolicLink() || !stat.isDirectory()) return current;
  }
  return null;
}

function buildRestorePlan(context, fsx) {
  const files = [];
  const conflicts = [];
  const vaultMissing = [];
  for (const target of context.targets) {
    // save_location 也可能直接指向单个文件（不是目录），此时 rel 只能是该文件名，写入目标就是文件本身。
    const singleFile = target.isFile === true;
    for (const file of target.files) {
      const segments = safeSegments(file?.rel);
      if (!segments) fail('manifest 里的文件路径不合法，已拒绝还原（防篡改）', 409, 'SAVE_MANIFEST_TAMPERED');
      const size = file.size;
      if (!Number.isSafeInteger(size) || size < 0 || !SHA256.test(String(file.sha256))) {
        fail('manifest 里的文件大小/哈希无效，已拒绝还原', 409, 'SAVE_MANIFEST_TAMPERED');
      }
      const sourceAbs = win32.join(context.vaultPath, target.relativeVault, ...segments);
      if (!within(context.vaultPath, sourceAbs)) fail('manifest 文件路径越出仓库目录，已拒绝还原', 409, 'SAVE_MANIFEST_TAMPERED');
      const sourceStat = tryLstat(fsx, sourceAbs);
      if (!sourceStat || sourceStat.isSymbolicLink() || !sourceStat.isFile()) {
        vaultMissing.push({ saveLocationId: target.saveLocationId, kind: target.kind, rel: file.rel, reason: 'missing' });
        continue;
      }
      if (Number(sourceStat.size) !== size) {
        vaultMissing.push({ saveLocationId: target.saveLocationId, kind: target.kind, rel: file.rel, reason: 'size-mismatch' });
        continue;
      }
      let targetAbs;
      let targetRoot;
      let targetDirs;
      if (singleFile) {
        if (segments.length !== 1 || win32.basename(target.absPath) !== segments[0]) {
          fail('manifest 与当前登记的单文件存档位置不一致，已拒绝还原（防篡改）', 409, 'SAVE_MANIFEST_TAMPERED');
        }
        targetAbs = target.absPath;
        targetRoot = win32.dirname(target.absPath);
        targetDirs = [];
      } else {
        targetAbs = win32.join(target.absPath, ...segments);
        targetRoot = target.absPath;
        targetDirs = segments.slice(0, -1);
      }
      if (!within(targetRoot, targetAbs)) fail('manifest 文件路径越出存档位置，已拒绝还原', 409, 'SAVE_MANIFEST_TAMPERED');
      const blocked = blockedAncestor(fsx, targetRoot, targetDirs);
      let status;
      let reason = null;
      if (blocked) { status = 'conflict'; reason = 'path-blocked'; }
      else {
        const stat = tryLstat(fsx, targetAbs);
        if (!stat) status = 'missing';
        else if (stat.isSymbolicLink() || !stat.isFile()) { status = 'conflict'; reason = stat.isSymbolicLink() ? 'target-link' : 'target-not-file'; }
        else if (fileHash(fsx, targetAbs) === file.sha256) status = 'same';
        else { status = 'conflict'; reason = 'changed'; }
      }
      const record = {
        saveLocationId: target.saveLocationId, kind: target.kind, targetRoot, rel: file.rel,
        size, sha256: file.sha256, targetAbs, sourceAbs, status, reason,
      };
      files.push(record);
      if (status === 'conflict') conflicts.push(record);
    }
  }
  return {
    files, conflicts, vaultMissing,
    totals: {
      files: files.length,
      missing: files.filter((file) => file.status === 'missing').length,
      same: files.filter((file) => file.status === 'same').length,
      conflicts: conflicts.length,
      overwrite: files.filter((file) => file.status !== 'missing').length,
      skipExisting: files.filter((file) => file.status === 'conflict').length + files.filter((file) => file.status === 'same').length,
    },
  };
}

const conflictBrief = (file) => ({
  saveLocationId: file.saveLocationId, kind: file.kind, rel: file.rel, targetAbs: file.targetAbs, reason: file.reason,
});

export function planRestore(db, { snapshotId, env = process.env } = {}) {
  const context = loadRestoreContext(db, { snapshotId, env, fsx: realFs });
  const plan = buildRestorePlan(context, realFs);
  return {
    snapshotId: context.snapshot.id,
    releaseId: context.release.releaseId,
    workId: context.release.workId,
    workName: context.release.workName,
    manifestPath: context.manifestPath,
    vaultPath: context.vaultPath,
    generatedAt: context.manifest.generatedAt ?? null,
    targets: context.targets.map((target) => ({
      saveLocationId: target.saveLocationId, kind: target.kind, path: target.path,
      originalAbs: target.originalAbs, targetAbs: target.absPath, relativeVault: target.relativeVault,
    })),
    totals: plan.totals,
    files: plan.files,
    conflicts: plan.conflicts.map(conflictBrief),
    vaultMissing: plan.vaultMissing,
  };
}

// ---------- 还原执行 ----------

// 目标目录逐级校验：只允许普通目录，不许链接；缺失则创建。
function ensureTargetDirectories(fsx, rootAbs, segments) {
  const inspect = (abs) => {
    const stat = tryLstat(fsx, abs);
    if (!stat) return false;
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      fail(`还原目标路径不是普通目录（存在链接/文件占位）：${abs}`, 409, 'SAVE_TARGET_UNSAFE', { path: abs });
    }
    return true;
  };
  if (!inspect(rootAbs)) fsx.mkdirSync(rootAbs, { recursive: true });
  let current = rootAbs;
  for (const segment of segments) {
    current = win32.join(current, segment);
    if (!inspect(current)) fsx.mkdirSync(current);
  }
  return current;
}

// 先写同目录临时文件再改名，避免半截文件；失败清理临时文件。
function writeFileAtomic(fsx, sourceAbs, targetAbs) {
  const temporary = `${targetAbs}${TMP_SUFFIX()}`;
  try {
    fsx.copyFileSync(sourceAbs, temporary);
    // Windows 只读属性会阻止 rename 覆盖目标；先清掉只读位，保留内容。
    try { fsx.chmodSync(targetAbs, 0o666); } catch { /* 目标不存在或不可 chmod */ }
    fsx.renameSync(temporary, targetAbs);
  } catch (error) {
    try { fsx.rmSync(temporary, { force: true }); } catch { /* 尽力清理 */ }
    throw error;
  }
}

export function restoreSave(db, {
  snapshotId, mode = 'overwrite', env = process.env, fileSystem, now = new Date(), confirmConflicts = false,
} = {}) {
  if (!RESTORE_MODES.includes(mode)) fail('还原模式无效（只支持 overwrite / skip-existing）', 400, 'SAVE_MODE_INVALID');
  const fsx = fileSystemOf(fileSystem);
  const context = loadRestoreContext(db, { snapshotId, env, fsx });
  const plan = buildRestorePlan(context, fsx);
  if (plan.vaultMissing.length) {
    fail('存档仓库缺少 manifest 记录的文件，已拒绝还原（仓库不完整或被改动）', 409, 'SAVE_VAULT_INCOMPLETE',
      { files: plan.vaultMissing.slice(0, 50) });
  }
  // 冲突绝不静默：overwrite 必须先经 planRestore 交由用户确认，再显式 confirmConflicts=true。
  if (mode === 'overwrite' && plan.conflicts.length && confirmConflicts !== true) {
    fail('目标位置存在与仓库内容不同的存档；请先调用 planRestore 让用户选择，确认后再还原',
      409, 'SAVE_CONFLICT_UNCONFIRMED', { conflicts: plan.conflicts.slice(0, 50).map(conflictBrief) });
  }
  // 「位置被文件/链接挡住」这类冲突无法靠覆盖解决，一律拒绝。
  const unsafe = plan.conflicts.find((file) => file.reason !== 'changed');
  if (unsafe) fail('还原目标路径被链接或文件占位，已拒绝写入', 409, 'SAVE_TARGET_UNSAFE', conflictBrief(unsafe));

  let written = 0;
  let skipped = 0;
  let overwritten = 0;
  try {
    for (const file of plan.files) {
      if (file.status !== 'missing') {
        if (mode === 'skip-existing') { skipped += 1; continue; }
        overwritten += 1;
      }
      const segments = safeSegments(file.rel);
      ensureTargetDirectories(fsx, file.targetRoot, segments.slice(0, -1));
      writeFileAtomic(fsx, file.sourceAbs, file.targetAbs);
      written += 1;
    }
  } catch (error) {
    if (error instanceof ReviewError) throw error;
    throw new ReviewError(`存档还原写入失败：${error?.message || error}`, 500, 'SAVE_RESTORE_FAILED');
  }

  const detail = {
    mode,
    snapshotId: context.snapshot.id,
    releaseId: context.release.releaseId,
    workId: context.release.workId,
    manifestPath: context.manifestPath,
    vaultPath: context.vaultPath,
    manifestGeneratedAt: context.manifest.generatedAt ?? null,
    restoredAt: localDateTime(now),
    totals: plan.totals,
    written,
    skipped,
    overwritten,
    conflicts: plan.conflicts.slice(0, 500).map(conflictBrief),
    targets: context.targets.map((target) => ({
      saveLocationId: target.saveLocationId, kind: target.kind, path: target.path,
      originalAbs: target.originalAbs, targetAbs: target.absPath,
    })),
  };
  let restoreLogId;
  try {
    restoreLogId = transaction(db, () => Number(db.prepare(`INSERT INTO save_restore_log(snapshot_id,mode,detail_json,restored_at)
      VALUES (?,?,?,?)`).run(context.snapshot.id, mode, JSON.stringify(detail), localDateTime(now)).lastInsertRowid));
  } catch (error) {
    throw new ReviewError(`存档还原审计写入失败：${error?.message || error}`, 500, 'SAVE_RESTORE_LOG_FAILED');
  }
  return {
    written, skipped, conflicts: plan.conflicts.length, overwritten, mode,
    snapshotId: context.snapshot.id,
    restoreLogId,
    manifestPath: context.manifestPath,
    vaultPath: context.vaultPath,
    conflictFiles: plan.conflicts.map(conflictBrief),
  };
}
