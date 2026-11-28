// scan-cache.mjs —— 扫描缓存与输出安全（只读扫描器的增量/续扫支持）
//
// 设计要点：
// - 缓存是带 schema 版本的 JSON，签名包含真实库根、扫描版本、规则版本和选项；
// - 每候选保存路径键、指纹、分类结果和结果校验和，只缓存成功结果；
// - 指纹覆盖结构/入口探测实际读取的层级（inode、精确 mtime/ctime、大小），
//   需要时附带最多 12 个顶层 <=512KiB RJ 文本的 SHA-256，`--size` 时附带整棵树摘要；
// - 同目录排他写临时文件后再替换，异常退出不破坏上次正本；
// - 拒绝输出到真实库根、输入/输出别名、链接/重定向目录和硬链接文件。

import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync,
  renameSync, rmSync, writeSync,
} from 'node:fs';
import { win32 } from 'node:path';

export const CACHE_SCHEMA = 'game-library/scan-cache@1';
// Bump whenever classification logic in scan.mjs changes (rulesVersion only
// tracks engines.json); a version bump invalidates every existing cache entry.
export const SCAN_VERSION = 5;

export class ScanError extends Error {
  constructor(message, code = 'SCAN_FATAL') {
    super(message);
    this.name = 'ScanError';
    this.code = code;
  }
}

export const digestJson = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const rulesFingerprint = (rules) => digestJson(rules);

const canon = (value) => {
  const normalized = win32.normalize(value).replace(/\\+$/, '');
  return (normalized || win32.parse(value).root).toLowerCase();
};
// Canonical lookup key for relative paths: separators normalized, case folded.
export const canonicalPath = (value) => canon(value);
const resolveWin = (value) => win32.normalize(win32.resolve(value));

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
  readdir: (path, options) => readdirSync(path, options),
  readFile: (path, options) => readFileSync(path, options),
  real: (path) => realpathSync.native(path),
  mkdir: (path, options) => mkdirSync(path, options),
  writeNewFile: writeExclusive,
  rename: (from, to) => renameSync(from, to),
  remove: (path, options) => rmSync(path, options),
};

// Walk every existing component (drive to file) and prove none is a link,
// junction, redirected path or (for the file itself) a hard link.
function checkComponents(file, fileSystem) {
  const parsed = win32.parse(file);
  const parts = file.slice(parsed.root.length).split(/[\\/]/).filter(Boolean);
  let current = parsed.root;
  let missing = false;
  for (const [index, part] of parts.entries()) {
    current = win32.join(current, part);
    if (missing) continue;
    const isLast = index === parts.length - 1;
    let stat;
    try {
      stat = fileSystem.stat(current, { bigint: true });
    } catch (error) {
      if (['ENOENT', 'ENOTDIR'].includes(error?.code)) { missing = true; continue; }
      throw new ScanError(`无法检查输出路径 ${current}（${error?.code || '读取失败'}）`, 'SCAN_OUTPUT_UNREADABLE');
    }
    if (stat.isSymbolicLink()) throw new ScanError(`拒绝写入链接或重定向目录：${current}`, 'SCAN_OUTPUT_LINK');
    if (isLast) {
      if (!stat.isFile()) throw new ScanError(`输出路径不是普通文件：${current}`, 'SCAN_OUTPUT_NOT_FILE');
      if (stat.nlink !== 1n) throw new ScanError(`拒绝写入硬链接文件：${current}`, 'SCAN_OUTPUT_HARDLINK');
    } else if (!stat.isDirectory()) {
      throw new ScanError(`输出路径的上级不是普通目录：${current}`, 'SCAN_OUTPUT_NOT_DIRECTORY');
    }
    if (canon(fileSystem.real(current)) !== canon(current)) {
      throw new ScanError(`拒绝写入经链接重定向的路径：${current}`, 'SCAN_OUTPUT_LINK');
    }
  }
}

function inside(root, file) {
  const relative = win32.relative(root, file);
  return relative === '' || (!relative.startsWith('..') && !win32.isAbsolute(relative));
}

// Validate a report/cache output path before a scan starts and before every write.
export function assertSafeOutput(file, { root = '', aliases = [], fileSystem = defaultFileSystem } = {}) {
  if (typeof file !== 'string' || !file.trim()) throw new ScanError('输出路径不能为空', 'SCAN_OUTPUT_INVALID');
  const normalized = resolveWin(file);
  if (!/^[a-z]:[\\/]/i.test(normalized)) throw new ScanError(`输出必须是 Windows 盘符绝对路径：${normalized}`, 'SCAN_OUTPUT_INVALID');
  const protectedPaths = [root, resolveWin(root)].filter(Boolean);
  for (const protectedPath of protectedPaths) {
    let realRoot;
    try { realRoot = fileSystem.real(protectedPath); }
    catch { realRoot = protectedPath; }
    if (inside(canon(realRoot), canon(normalized)) || inside(canon(resolveWin(protectedPath)), canon(normalized))) {
      throw new ScanError(`拒绝把输出写进库根：${normalized}`, 'SCAN_OUTPUT_IN_ROOT');
    }
  }
  // Compare the raw and the resolved form of every alias: a link can make two
  // different spellings point at the same file.
  for (const alias of aliases.filter((value) => typeof value === 'string' && value.trim())) {
    if (canon(resolveWin(alias)) === canon(normalized)) {
      throw new ScanError(`输出路径与输入或另一个输出相同/互为别名：${normalized}`, 'SCAN_OUTPUT_ALIAS');
    }
    try {
      if (canon(fileSystem.real(resolveWin(alias))) === canon(fileSystem.real(normalized))) {
        throw new ScanError(`输出路径与输入或另一个输出相同/互为别名：${normalized}`, 'SCAN_OUTPUT_ALIAS');
      }
    } catch (error) {
      if (error instanceof ScanError) throw error;
      // Target may not exist yet; the raw comparison above already ran.
    }
  }
  checkComponents(normalized, fileSystem);
  return normalized;
}

// Atomic replace: exclusive temp file in the same directory, fsync, rename.
export function writeOutputAtomic(file, data, { fileSystem = defaultFileSystem } = {}) {
  const normalized = resolveWin(file);
  const parent = win32.dirname(normalized);
  try { fileSystem.mkdir(parent, { recursive: true }); }
  catch (error) { throw new ScanError(`无法创建输出目录 ${parent}（${error?.code || '写入失败'}）`, 'SCAN_OUTPUT_WRITE'); }
  checkComponents(normalized, fileSystem);
  if (canon(fileSystem.real(parent)) !== canon(parent)) {
    throw new ScanError(`拒绝写入经链接重定向的目录：${parent}`, 'SCAN_OUTPUT_LINK');
  }
  const temp = win32.join(parent, `.${win32.basename(normalized)}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`);
  try {
    // A previously killed writer may have left a temp file behind; clean only
    // names matching this exact output file before writing the new checkpoint.
    if (typeof fileSystem.readdir === 'function') {
      const prefix = `.${win32.basename(normalized)}.tmp-`;
      try {
        for (const name of fileSystem.readdir(parent)) {
          if (typeof name === 'string' && name.startsWith(prefix)) {
            try { fileSystem.remove(win32.join(parent, name), { force: true }); } catch { /* best effort */ }
          }
        }
      } catch { /* best effort */ }
    }
    fileSystem.writeNewFile(temp, data);
    fileSystem.rename(temp, normalized);
  } catch (error) {
    try { fileSystem.remove(temp, { force: true }); } catch { /* best effort */ }
    if (error instanceof ScanError) throw error;
    throw new ScanError(`无法写入 ${normalized}（${error?.code || '写入失败'}）`, 'SCAN_OUTPUT_WRITE');
  }
  return normalized;
}

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const LAUNCH_KIND = new Set(['exe', 'cmd', 'lnk']);
const TRANSLATION_KIND = new Set(['json', 'loader', 'mtool_dir', 'other']);
const SAVE_KIND = new Set(['in_game', 'localLow', 'roaming', 'docs', 'custom']);
const isLaunchFiles = (value) => Array.isArray(value) && value.every((entry) => isObject(entry)
  && typeof entry.rel === 'string' && LAUNCH_KIND.has(entry.kind));
const isTranslationResources = (value) => Array.isArray(value) && value.every((entry) => isObject(entry)
  && typeof entry.rel === 'string' && TRANSLATION_KIND.has(entry.kind));
const isSaveLocations = (value) => Array.isArray(value) && value.every((entry) => isObject(entry)
  && SAVE_KIND.has(entry.kind) && typeof entry.path === 'string' && ['in_game', 'external'].includes(entry.target));
const isItem = (item) => isObject(item) && typeof item.name === 'string' && typeof item.path === 'string'
  && ['direct', 'wrapped', 'collection'].includes(item.structure) && typeof item.engine === 'string'
  && isLaunchFiles(item.launchFiles) && isTranslationResources(item.translationResources)
  && isSaveLocations(item.saveLocations);
function validResult(result) {
  if (!isObject(result)) return false;
  if (result.kind === 'item') return isItem(result.item);
  if (result.kind === 'archive') return isObject(result.archive) && typeof result.archive.path === 'string';
  return false;
}

export class ScanCache {
  constructor({ file = null, root, rulesVersion, size = false, fileSystem = defaultFileSystem } = {}) {
    this.fileSystem = fileSystem;
    this.file = file ? resolveWin(file) : null;
    this.root = root;
    this.rulesVersion = rulesVersion;
    this.options = { size: Boolean(size) };
    this.entries = new Map();
    this.stats = {
      enabled: Boolean(file), file: this.file, hits: 0, misses: 0, corrupt: 0,
      stale: 0, cleaned: 0, entries: 0,
    };
  }

  load() {
    if (!this.file) return this;
    let text;
    try {
      text = this.fileSystem.readFile(this.file, 'utf8');
    } catch (error) {
      if (error?.code !== 'ENOENT') this.stats.stale++;
      return this;
    }
    let payload;
    try { payload = JSON.parse(text); }
    catch { this.stats.stale++; return this; }
    const signatureOk = payload?.schema === CACHE_SCHEMA
      && payload?.scanVersion === SCAN_VERSION
      && payload?.rulesVersion === this.rulesVersion
      && payload?.root === this.root
      && JSON.stringify(payload?.options) === JSON.stringify(this.options)
      && isObject(payload?.entries);
    if (!signatureOk) { this.stats.stale++; return this; }
    for (const [key, entry] of Object.entries(payload.entries)) {
      if (!key || !isObject(entry) || typeof entry.fingerprint !== 'string' || !/^[0-9a-f]{64}$/.test(entry.fingerprint)
        || !validResult(entry.result) || digestJson(entry.result) !== entry.checksum) {
        this.stats.corrupt++;
        continue;
      }
      this.entries.set(key, { relPath: entry.relPath, fingerprint: entry.fingerprint, result: entry.result, checksum: entry.checksum });
    }
    this.stats.entries = this.entries.size;
    return this;
  }

  get(key, fingerprint) {
    if (!this.file) return null;
    const entry = this.entries.get(key);
    if (entry && entry.fingerprint === fingerprint) {
      this.stats.hits++;
      return structuredClone(entry.result);
    }
    this.stats.misses++;
    return null;
  }

  set(key, relPath, fingerprint, result) {
    if (!this.file) return;
    this.entries.set(key, { relPath, fingerprint, result, checksum: digestJson(result) });
    this.stats.entries = this.entries.size;
  }

  prune(seenKeys) {
    if (!this.file) return;
    for (const key of [...this.entries.keys()]) {
      if (seenKeys.has(key)) continue;
      this.entries.delete(key);
      this.stats.cleaned++;
    }
    this.stats.entries = this.entries.size;
  }

  payload() {
    const entries = {};
    for (const key of [...this.entries.keys()].sort()) {
      const entry = this.entries.get(key);
      entries[key] = { relPath: entry.relPath, fingerprint: entry.fingerprint, result: entry.result, checksum: entry.checksum };
    }
    return {
      schema: CACHE_SCHEMA,
      scanVersion: SCAN_VERSION,
      rulesVersion: this.rulesVersion,
      root: this.root,
      options: this.options,
      generatedAt: new Date().toISOString(),
      entries,
    };
  }

  checkpoint() {
    if (!this.file) return;
    writeOutputAtomic(this.file, JSON.stringify(this.payload()), { fileSystem: this.fileSystem });
  }
}
