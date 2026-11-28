// scan.mjs —— 扫描器 v3：可测试的 scanLibrary + 严格 CLI + 增量缓存（只读，不入库）
// 用法: node scan.mjs <库根> [--json <报告.json>] [--cache <缓存.json>] [--size]
//
// 设计约束（见 游戏库管理平台_开发交接.md §4）：
// - 保持旧报告字段 root/generatedAt/total/perEngine/perTs/perStructure/items 与
//   direct/wrapped/collection 语义兼容；扫描只读，不写数据库；
// - 单候选读取失败逐条记入 errors 并跳过，本次退出非 0；库根/输出失败属于致命错误；
// - 有 errors 的报告标记 complete:false，导入侧拒绝，不能当作完整扫描结果；
// - 缓存与输出安全见 scan-cache.mjs。

import { createHash } from 'node:crypto';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import {
  SCAN_VERSION, ScanCache, ScanError, assertSafeOutput, canonicalPath,
  defaultFileSystem, digestJson, rulesFingerprint, writeOutputAtomic,
} from './scan-cache.mjs';

export { SCAN_VERSION, ScanError };

const HERE = dirname(fileURLToPath(import.meta.url));
const RULES_PATH = join(HERE, '..', 'engines.json');
export const CATEGORIES = ['Translated', 'RPG_C', 'Unity', 'ACT', 'GAL', 'LaunchMethod-Unclassified'];
const SYS_DIR = /^(_|\.|__MACOSX|System Volume Information)/i;
// Packaging/updater/cleanup helpers are not game launchers. Chinese/Japanese
// words are included because real libraries ship 卸载/更新/删除 style scripts.
const BAD_EXE = /unins|uninst|uninstall|install(?:er)?|setup|config|notification|crash|vc_redist|dxsetup|ffdec|launcher_?setup|update|updater|repair|卸载|删除|移除|修复|更新|检查|检测|设置|設定|削除/i;
const TEXT_EXT = /\.(txt|md|json|ini|nfo|log|url)$/i;
const ARCHIVE_EXT = /\.(zip|rar|7z|tar|gz|tgz|bz2|xz|zst|lz4|lzh|001|part\d*|r\d{2}|z\d{2}|crdownload|downloading|torrent)$/i;
const MEDIA_EXT = /\.(mp4|mkv|avi|wmv|flv|webm|mov|m4v)$/i;
const SIDECAR_EXT = /\.(txt|md|nfo|url|log|jpe?g|png|gif|bmp|webp|torrent|sfv)$/i;
const RJ_PATTERN = /RJ\s*(\d{6,8})(?!\d)/gi;
const RJ_NAME_PATTERN = /RJ\s*(\d{6,8})(?!\d)/i;
const USAGE = `用法：node scan.mjs <库根> [--json <报告.json>] [--cache <缓存.json>] [--size]

  <库根>             要扫描的绝对目录（只读，可位于分类容器或平铺库根）
  --json <文件>      写出扫描报告（保持旧报告字段兼容）
  --cache <文件>     读取并原子更新增量缓存；退出码 0=完整 2=有逐候选错误 1=致命`;
const USAGE_TEXT = '用法：node scan.mjs <库根> [--json <报告.json>] [--cache <缓存.json>] [--size]';

export class CandidateReadError extends Error {
  constructor(path, cause) {
    const code = cause?.code || 'SCAN_READ_FAILED';
    super(`无法读取 ${path}（${code}）`);
    this.name = 'CandidateReadError';
    this.path = path;
    this.code = code;
    this.cause = cause;
  }
}

export function loadEngineRules(fileSystem = defaultFileSystem) {
  let text;
  try { text = fileSystem.readFile(RULES_PATH, 'utf8'); }
  catch (error) { throw new ScanError(`无法读取引擎规则 ${RULES_PATH}（${error?.code || '读取失败'}）`, 'SCAN_RULES_UNREADABLE'); }
  try {
    const parsed = JSON.parse(text);
    if (!Array.isArray(parsed?.rules)) throw new Error('缺少 rules 数组');
    return parsed.rules;
  } catch (error) {
    throw new ScanError(`引擎规则不是有效 JSON：${error.message}`, 'SCAN_RULES_INVALID');
  }
}

const statOf = (fileSystem, path) => {
  try { return fileSystem.stat(path, { bigint: true }); }
  catch (error) { throw new CandidateReadError(path, error); }
};
const readdirOf = (fileSystem, path) => {
  try { return fileSystem.readdir(path, { withFileTypes: true }); }
  catch (error) { throw new CandidateReadError(path, error); }
};

// Read the levels that structure/entry/RJ detection actually consumes:
// the candidate's children and grandchildren (maxDepth 2), plus the candidate
// directory's own identity.
function readListing(fileSystem, dir, maxDepth = 2) {
  const rootStat = statOf(fileSystem, dir);
  const entries = [];
  const walk = (current, prefix, depth) => {
    for (const dirent of readdirOf(fileSystem, current)) {
      const rel = prefix ? `${prefix}/${dirent.name}` : dirent.name;
      const full = join(current, dirent.name);
      const stat = statOf(fileSystem, full);
      const kind = dirent.isDirectory() ? 'dir' : 'file';
      entries.push({
        rel, name: dirent.name, kind, link: stat.isSymbolicLink(),
        ino: String(stat.ino), mtimeNs: String(stat.mtimeNs), ctimeNs: String(stat.ctimeNs), size: String(stat.size),
      });
      if (depth + 1 < maxDepth && kind === 'dir' && !dirent.isSymbolicLink() && !SYS_DIR.test(dirent.name)) {
        walk(full, rel, depth + 1);
      }
    }
  };
  walk(dir, '', 0);
  return {
    dir: join(dir),
    identity: [String(rootStat.ino), String(rootStat.mtimeNs), String(rootStat.ctimeNs)],
    entries,
  };
}

const listingDigest = (listing) => digestJson(
  [...listing.entries]
    .sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0))
    .map((entry) => [entry.rel, entry.kind, entry.link ? 1 : 0, entry.ino, entry.mtimeNs, entry.ctimeNs, entry.size]),
);

// direct / wrapped / collection，语义与旧扫描器一致。
function structureOf(listing) {
  const directDirs = [];
  const exeParents = new Set();
  for (const entry of listing.entries) {
    if (!entry.rel.includes('/')) {
      if (entry.kind === 'dir' && !SYS_DIR.test(entry.name)) directDirs.push(entry.rel);
    } else {
      const parent = entry.rel.slice(0, entry.rel.indexOf('/'));
      if (!entry.rel.slice(parent.length + 1).includes('/') && entry.kind === 'file'
        && /\.exe$/i.test(entry.name) && !BAD_EXE.test(entry.name)) exeParents.add(parent);
    }
  }
  const withExe = directDirs.filter((name) => exeParents.has(name));
  if (withExe.length >= 2) return { kind: 'collection', inner: '', children: withExe };
  if (withExe.length === 1 && directDirs.length <= 2) return { kind: 'wrapped', inner: withExe[0], children: [] };
  return { kind: 'direct', inner: '', children: [] };
}

function entriesOf(listing, maxDepth = Infinity) {
  const files = new Set();
  const dirs = new Set();
  for (const entry of listing.entries) {
    if ((entry.rel.match(/\//g)?.length ?? 0) + 1 > maxDepth) continue;
    if (entry.kind === 'dir') dirs.add(entry.rel);
    else files.add(entry.rel);
  }
  return { files, dirs };
}

const globToRe = (pattern) => new RegExp('^' + pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^\\/\\\\]*') + '$', 'i');
const normalizeSlashes = (value) => value.replace(/\\/g, '/');

function matchPattern(pattern, entries) {
  const p = normalizeSlashes(pattern);
  if (p.endsWith('/')) return [...entries.dirs].some((value) => normalizeSlashes(value).toLowerCase() === p.slice(0, -1).toLowerCase());
  if (p.includes('*')) {
    const re = globToRe(p);
    return [...entries.files, ...entries.dirs].some((value) => re.test(normalizeSlashes(value)));
  }
  return entries.files.has(p) || entries.dirs.has(p);
}

function detectEngine(entries, rules) {
  const scored = [];
  for (const rule of rules) {
    let strong = 0;
    let weak = 0;
    for (const signal of rule.strong || []) if (matchPattern(signal, entries)) strong++;
    for (const signal of rule.weak || []) if (matchPattern(signal, entries)) weak++;
    if (!strong && weak < 2) continue;
    const confidence = strong ? Math.min(0.98, 0.85 + 0.04 * weak) : Math.min(0.75, 0.45 + 0.1 * weak);
    scored.push({ id: rule.id, label: rule.label, conf: confidence, priority: rule.priority });
  }
  scored.sort((a, b) => b.conf - a.conf || a.priority - b.priority);
  return scored[0] || null;
}

// 启动文件不一定是 .exe：批处理、快捷方式同样可能是玩家实际双击的入口。
// 返回与 release 目录同级的相对路径，规则里列出的 exe 模式优先，其余按类型补充。
const LAUNCH_EXT = /\.(exe|bat|cmd|lnk)$/i;
export function launchKindOf(file) {
  if (/\.exe$/i.test(file)) return 'exe';
  if (/\.(bat|cmd)$/i.test(file)) return 'cmd';
  if (/\.lnk$/i.test(file)) return 'lnk';
  return '';
}

function collectLaunchFiles(entries, rule) {
  const topLevel = [...entries.files].filter((file) => !file.includes('/')).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const ordered = [];
  const add = (rel) => {
    const kind = launchKindOf(rel);
    if (!kind || BAD_EXE.test(rel) || ordered.some((entry) => entry.rel === rel)) return;
    ordered.push({ rel, kind });
  };
  for (const pattern of (rule?.exe ?? ['*.exe'])) {
    const re = globToRe(normalizeSlashes(pattern));
    for (const file of topLevel) if (re.test(normalizeSlashes(file))) add(file);
  }
  for (const file of topLevel) if (LAUNCH_EXT.test(file)) add(file);
  return ordered;
}

// ---------- 存档位置 / 翻译资源识别（只读，结果随报告与候选保存） ----------

const SAVE_DIR_NAMES = ['save', 'savedata', 'saves', '全CG存档', '存档', 'セーブデータ', 'savedata'];
const GENERIC_TRANSLATION = [
  'translations.json', '翻译文件.json', 'loaders', 'game/tl', 'MTool翻译工具.txt',
  'lastLoadedTrsFile', 'BepInEx', 'AutoTranslator', 'www/translations.json',
];
const ENV_BASE = {
  localLow: '%USERPROFILE%\\AppData\\LocalLow',
  roaming: '%APPDATA%',
  docs: '%USERPROFILE%\\Documents',
};

// Like matchPattern, but returns the concrete relative paths that matched.
function findMatches(pattern, entries) {
  const p = normalizeSlashes(pattern);
  const matches = [];
  const push = (value) => {
    const normalized = normalizeSlashes(value).toLowerCase();
    if (!matches.some((existing) => normalizeSlashes(existing).toLowerCase() === normalized)) matches.push(value);
  };
  if (p.endsWith('/')) {
    const target = p.slice(0, -1).toLowerCase();
    for (const dir of entries.dirs) if (normalizeSlashes(dir).toLowerCase() === target) push(dir);
    return matches;
  }
  if (p.includes('*')) {
    const re = globToRe(p);
    for (const value of [...entries.files, ...entries.dirs]) if (re.test(normalizeSlashes(value))) push(value);
    return matches;
  }
  if (entries.files.has(p)) push(p);
  if (entries.dirs.has(p)) push(p);
  return matches;
}

function translationKind(rel) {
  if (/\.json$/i.test(rel)) return 'json';
  if (/MTool翻译工具|lastLoadedTrsFile/i.test(rel)) return 'mtool_dir';
  if (/loaders|(^|\/)(tl|translate)(\/|$)|BepInEx|AutoTranslator/i.test(rel)) return 'loader';
  return 'other';
}

function collectTranslationResources(entries, rule) {
  const patterns = [...GENERIC_TRANSLATION, ...(rule?.translation ?? [])];
  const resources = [];
  for (const pattern of patterns) {
    for (const rel of findMatches(pattern, entries)) {
      if (resources.some((entry) => entry.rel.toLowerCase() === rel.toLowerCase())) continue;
      resources.push({ rel, kind: translationKind(rel) });
      if (resources.length >= 20) return resources;
    }
  }
  return resources;
}

// Unity/Unreal app.info: first line company, second line product. Read-only and
// hashed so the cache fingerprint notices changes.
function readAppInfo(fileSystem, dir, listing) {
  const files = listing.entries
    .filter((entry) => entry.kind === 'file' && /app\.info$/i.test(entry.name))
    .sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0))
    .slice(0, 4);
  const evidence = [];
  let company = '';
  let product = '';
  for (const entry of files) {
    if (Number(entry.size) > 256 * 1024) continue;
    const full = join(dir, entry.rel);
    let buffer;
    try { buffer = fileSystem.readFile(full); }
    catch (error) { throw new CandidateReadError(full, error); }
    evidence.push({ rel: entry.rel, size: entry.size, mtimeNs: entry.mtimeNs, ctimeNs: entry.ctimeNs,
      hash: createHash('sha256').update(buffer).digest('hex') });
    if (!company && !product) {
      const lines = buffer.toString('utf8').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      if (lines.length >= 2) { [company, product] = [lines[0], lines[1]]; }
      else if (lines.length === 1) company = lines[0];
    }
  }
  return { company, product, evidence };
}

function collectSaveLocations(entries, rule, { company, product, exe, name }) {
  const locations = [];
  const add = (kind, path, target) => {
    if (!path) return;
    const key = `${kind}:${normalizeSlashes(path).toLowerCase()}`;
    if (locations.some((entry) => `${entry.kind}:${normalizeSlashes(entry.path).toLowerCase()}` === key)) return;
    locations.push({ kind, path, target });
  };
  const dirByLower = new Map([...entries.dirs].map((dir) => [normalizeSlashes(dir).toLowerCase(), dir]));
  const vars = {
    company, product,
    exeName: exe ? exe.replace(/\.[^.\\/]+$/, '') : '',
    gameDirName: name,
  };
  for (const save of rule?.save ?? []) {
    if (save.kind === 'in_game') {
      const hit = dirByLower.get(normalizeSlashes(save.path).replace(/\/$/, '').toLowerCase());
      if (hit) add('in_game', hit, 'in_game');
      continue;
    }
    const base = ENV_BASE[save.kind];
    if (!base) continue;
    const template = save.path ?? '';
    const resolved = template.replace(/\{(\w+)\}/g, (_, key) => vars[key] ?? `{${key}}`);
    if (/\{[a-zA-Z]+\}/.test(resolved)) continue;
    add(save.kind, join(base, resolved), 'external');
  }
  for (const dir of entries.dirs) {
    const base = dir.includes('/') ? dir.slice(dir.lastIndexOf('/') + 1) : dir;
    if (SAVE_DIR_NAMES.some((known) => known.toLowerCase() === base.toLowerCase())) add('in_game', dir, 'in_game');
  }
  return locations.slice(0, 20);
}

export function extractRjFromName(name) {  const match = name.match(RJ_NAME_PATTERN);
  return match ? `RJ${match[1]}` : '';
}

export function guessCnName(name) {
  return name.replace(/^RJ\s*\d{5,8}[_\-\s]*/i, '').replace(/[_\s]*v?\d+(\.\d+)+\s*$/i, '').trim();
}

export function suggestTranslation(entries, name) {
  const has = (pattern) => matchPattern(pattern, entries);
  if (['MTool翻译工具.txt', '翻译文件.json', 'loaders', 'translations.json', 'www/translations.json', 'game/tl'].some(has)) {
    return { ts: 'AI汉化', why: '包内有 MTool/翻译标记' };
  }
  if (/官中|官方中文|内嵌汉化|官中步兵|精翻/i.test(name)) return { ts: '汉化', why: '标题标注汉化' };
  if (/生肉|日文原版|日本語版/i.test(name)) return { ts: '生肉', why: '标题标注生肉' };
  return { ts: '未标注', why: '无翻译标记' };
}

// Read up to 12 top-level <=512KiB text files for RJ evidence. Returning the
// content hashes lets the fingerprint detect same-length rewrites.
function readRjEvidence(fileSystem, dir, listing) {
  const topLevel = listing.entries
    .filter((entry) => entry.kind === 'file' && !entry.rel.includes('/') && TEXT_EXT.test(entry.name))
    .sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0))
    .slice(0, 12);
  const evidence = [];
  let found = '';
  for (const entry of topLevel) {
    if (Number(entry.size) > 512 * 1024) continue;
    const full = join(dir, entry.rel);
    let buffer;
    try { buffer = fileSystem.readFile(full); }
    catch (error) { throw new CandidateReadError(full, error); }
    evidence.push({ rel: entry.rel, size: entry.size, mtimeNs: entry.mtimeNs, ctimeNs: entry.ctimeNs, hash: createHash('sha256').update(buffer).digest('hex') });
    for (const match of buffer.toString('utf8').matchAll(RJ_PATTERN)) {
      const candidate = `RJ${match[1]}`;
      if (found && found !== candidate) return { rj: '', evidence };
      found = candidate;
    }
  }
  return { rj: found, evidence };
}

// Whole-tree size + digest for --size; depth limit matches the old dirSize (<=6).
function walkSize(fileSystem, dir) {
  let bytes = 0;
  const parts = [];
  const walk = (current, prefix, depth) => {
    if (depth > 6) return;
    for (const dirent of readdirOf(fileSystem, current)) {
      const rel = prefix ? `${prefix}/${dirent.name}` : dirent.name;
      const full = join(current, dirent.name);
      const stat = statOf(fileSystem, full);
      if (dirent.isDirectory()) {
        parts.push(`d:${rel}:${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}`);
        walk(full, rel, depth + 1);
      } else {
        bytes += Number(stat.size);
        parts.push(`f:${rel}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.ino}`);
      }
    }
  };
  walk(dir, '', 0);
  parts.sort();
  return { bytes, digest: digestJson(parts) };
}

function fingerprintCandidate({ listing, innerListing, evidence, appInfo = [], sizeTree }) {
  return digestJson({
    dir: listing.identity,
    listing: listingDigest(listing),
    inner: innerListing ? { dir: innerListing.identity, listing: listingDigest(innerListing) } : null,
    rj: evidence.map((entry) => [entry.rel, entry.size, entry.mtimeNs, entry.ctimeNs, entry.hash]),
    appInfo: appInfo.map((entry) => [entry.rel, entry.size, entry.mtimeNs, entry.ctimeNs, entry.hash]),
    size: sizeTree ? [String(sizeTree.bytes), sizeTree.digest] : null,
  });
}

// Conservative "suspected unextracted archive" detection: only when there is no
// .exe and no engine evidence anywhere at the inspected levels, and every
// top-level file is an archive/volume, a media masquerade, or a small sidecar.
function archiveSuspicion(listing, engine, structure) {
  if (engine || structure.kind !== 'direct') return null;
  const topLevel = listing.entries.filter((entry) => !entry.rel.includes('/'));
  if (topLevel.some((entry) => entry.kind === 'file' && /\.exe$/i.test(entry.name))) return null;
  if (listing.entries.some((entry) => entry.kind === 'file' && /\.exe$/i.test(entry.name))) return null;
  const files = topLevel.filter((entry) => entry.kind === 'file');
  if (!files.length) return null;
  const archive = files.filter((entry) => ARCHIVE_EXT.test(entry.name) || /\.\d{3}$/.test(entry.name));
  const media = files.filter((entry) => MEDIA_EXT.test(entry.name));
  const rest = files.filter((entry) => !archive.includes(entry) && !media.includes(entry));
  if (!archive.length && !media.length) return null;
  if (!rest.every((entry) => SIDECAR_EXT.test(entry.name))) return null;
  return {
    name: files[0].rel,
    reason: archive.length ? '压缩包/分卷，疑似尚未解压' : '视频文件，疑似伪装包',
    evidence: files.slice(0, 10).map((entry) => entry.rel),
  };
}

function classifyCandidate(fileSystem, game, context) {
  const { rules, size, cache, relKey, relPath } = context;
  const listing = readListing(fileSystem, game.dir, 2);
  const structure = structureOf(listing);
  const realDir = structure.kind === 'wrapped' ? join(game.dir, structure.inner) : game.dir;
  const innerListing = structure.kind === 'wrapped' ? readListing(fileSystem, realDir, 2) : null;
  const analysisListing = structure.kind === 'collection' ? listing : (innerListing ?? listing);
  const analysisEntries = structure.kind === 'collection' ? entriesOf(listing, 1) : entriesOf(analysisListing);

  const engine = structure.kind === 'collection' ? null : detectEngine(analysisEntries, rules);
  const rule = engine ? rules.find((item) => item.id === engine.id) : null;
  const nameRj = extractRjFromName(game.name);
  const rjEvidence = nameRj ? { rj: '', evidence: [] } : readRjEvidence(fileSystem, realDir, analysisListing);
  const appInfo = structure.kind === 'collection'
    ? { company: '', product: '', evidence: [] }
    : readAppInfo(fileSystem, realDir, analysisListing);
  const sizeTree = size ? walkSize(fileSystem, realDir) : null;
  const fingerprint = fingerprintCandidate({ listing, innerListing, evidence: rjEvidence.evidence, appInfo: appInfo.evidence, sizeTree });
  const cached = cache.get(relKey, fingerprint);
  if (cached) return cached;

  let result;
  if (structure.kind === 'direct') {
    const suspicion = archiveSuspicion(listing, engine, structure);
    if (suspicion) {
      result = {
        kind: 'archive',
        archive: { name: game.name, path: game.dir, category: game.category, reason: suspicion.reason, evidence: suspicion.evidence },
      };
      cache.set(relKey, relPath, fingerprint, result);
      return result;
    }
  }

  const rj = nameRj || rjEvidence.rj;
  const rjSource = nameRj ? 'directory_name' : rjEvidence.rj ? 'local_file' : null;
  const launchFiles = structure.kind === 'collection' ? [] : collectLaunchFiles(analysisEntries, rule);
  const exe = launchFiles[0]?.rel ?? '';
  const translationResources = structure.kind === 'collection' ? [] : collectTranslationResources(analysisEntries, rule);
  const saveLocations = structure.kind === 'collection' ? [] : collectSaveLocations(analysisEntries, rule, {
    company: appInfo.company, product: appInfo.product, exe, name: game.name,
  });
  const translation = suggestTranslation(analysisEntries, game.name);
  const item = {
    name: game.name,
    category: game.category,
    path: game.dir,
    realPath: realDir,
    structure: structure.kind,
    collectionChildren: structure.children,
    engine: structure.kind === 'collection' ? 'collection' : (engine ? engine.id : 'unknown'),
    engineLabel: structure.kind === 'collection' ? '合集（内含多部）' : (engine ? engine.label : '未知'),
    confidence: engine ? Number(engine.conf.toFixed(2)) : 0,
    exe,
    launchFiles,
    translationResources,
    saveLocations,
    rj,
    rjSource,
    guessName: guessCnName(game.name),
    ts: translation.ts,
    tsWhy: translation.why,
    hasFullSave: analysisEntries.dirs.has('全CG存档') || analysisEntries.dirs.has('存档'),
    needsAsciiPath: rule ? Boolean(rule.launch?.needsAsciiPath) : false,
    savePaths: rule ? (rule.save || []).map((entry) => entry.path) : [],
    sizeBytes: sizeTree ? sizeTree.bytes : 0,
  };
  result = { kind: 'item', item };
  cache.set(relKey, relPath, fingerprint, result);
  return result;
}

function enumerateGames(fileSystem, root) {
  let entries;
  try { entries = fileSystem.readdir(root, { withFileTypes: true }); }
  catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes(error?.code)) throw new ScanError(`库根不存在或不是目录：${root}`, 'SCAN_ROOT_MISSING');
    throw new ScanError(`无法读取库根 ${root}（${error?.code || '读取失败'}）`, 'SCAN_ROOT_UNREADABLE');
  }
  const legacyCategory = CATEGORIES.find((category) => new RegExp(`[/\\\\]${category}[/\\\\]?$`, 'i').test(root)) || '';
  const children = entries.filter((entry) => entry.isDirectory() && !SYS_DIR.test(entry.name));
  const games = [];
  for (const entry of children) {
    const path = join(root, entry.name);
    if (entry.name === 'Manga&Pic' && !legacyCategory) continue;
    if (!legacyCategory && CATEGORIES.includes(entry.name)) {
      let sub;
      try { sub = fileSystem.readdir(path, { withFileTypes: true }); }
      catch (error) {
        if (['ENOENT', 'ENOTDIR'].includes(error?.code)) {
          throw new ScanError(`分类容器已失效：${path}`, 'SCAN_ROOT_UNREADABLE');
        }
        throw new ScanError(`无法读取分类容器 ${path}（${error?.code || '读取失败'}）`, 'SCAN_ROOT_UNREADABLE');
      }
      for (const game of sub) {
        if (game.isDirectory() && !SYS_DIR.test(game.name)) games.push({ dir: join(path, game.name), name: game.name, category: entry.name });
      }
    } else {
      games.push({ dir: path, name: entry.name, category: legacyCategory });
    }
  }
  return games;
}

function emptyReport(root) {
  return {
    root,
    generatedAt: new Date().toISOString(),
    total: 0,
    perEngine: {},
    perTs: {},
    perStructure: {},
    items: [],
    scanVersion: SCAN_VERSION,
    rulesVersion: '',
    options: { size: false },
    complete: true,
    errors: [],
    suspectedArchive: [],
    stats: {},
  };
}

// 单目录扫描：直接选择一个游戏目录时使用，避免为了一个候选扫描整个库根。
export function scanSingleCandidate(input, { fileSystem = defaultFileSystem, size = false, rules = null } = {}) {
  const dir = resolve(input);
  let stat;
  try { stat = statOf(fileSystem, dir); } catch { throw new ScanError(`目录不存在或不可读：${dir}`, 'SCAN_ROOT_MISSING'); }
  if (!stat.isDirectory()) throw new ScanError(`不是目录：${dir}`, 'SCAN_ROOT_MISSING');
  const engineRules = rules ?? loadEngineRules(fileSystem);
  const relPath = win32Basename(dir);
  const relKey = canonicalPath(relPath);
  const cache = { get: () => null, set: () => {} };
  const result = classifyCandidate(fileSystem, { dir, name: relPath, category: '' },
    { rules: engineRules, size, cache, relKey, relPath });
  if (result.kind !== 'item') throw new ScanError('目录更像压缩包/合集，请使用候选复核', 'SCAN_SINGLE_UNSUPPORTED');
  return result.item;
}

function win32Basename(value) {
  const text = String(value).replace(/[\\/]+$/, '');
  return text.slice(Math.max(text.lastIndexOf('\\'), text.lastIndexOf('/')) + 1);
}

// Main entry: read-only scan. Returns the report object (also written when a
// jsonPath was given). Per-candidate failures are collected in report.errors;
// fatal root/output/rule failures throw ScanError.
export function scanLibrary(input, options = {}) {
  const started = process.hrtime.bigint();
  const fileSystem = options.fileSystem ?? defaultFileSystem;
  const size = options.size === true;
  const rules = options.rules ?? loadEngineRules(fileSystem);
  const rulesVersion = options.rulesVersion ?? rulesFingerprint(rules);
  const checkpointEvery = Number.isSafeInteger(options.checkpointEvery) && options.checkpointEvery > 0 ? options.checkpointEvery : 50;
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;

  if (typeof input !== 'string' || !input.trim()) throw new ScanError('需要指定库根目录', 'SCAN_ROOT_INVALID');
  const root = resolve(input);
  let realRoot;
  try { realRoot = fileSystem.real(root); }
  catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes(error?.code)) throw new ScanError(`库根不存在或不是目录：${root}`, 'SCAN_ROOT_MISSING');
    throw new ScanError(`无法解析库根 ${root}（${error?.code || '读取失败'}）`, 'SCAN_ROOT_UNREADABLE');
  }
  const cacheRoot = canonicalPath(realRoot);

  const jsonPath = options.jsonPath ? assertSafeOutput(options.jsonPath, {
    root: realRoot, aliases: [options.cachePath, root], fileSystem,
  }) : null;
  const cachePath = options.cachePath ? assertSafeOutput(options.cachePath, {
    root: realRoot, aliases: [jsonPath, root], fileSystem,
  }) : null;

  const cache = new ScanCache({ file: cachePath, root: cacheRoot, rulesVersion, size, fileSystem }).load();

  const games = enumerateGames(fileSystem, root);
  const items = [];
  const suspectedArchive = [];
  const errors = [];
  const seen = new Set();
  const perEngine = {};
  const perTs = {};
  const perStructure = {};
  let rjHit = 0;
  let rjFromFile = 0;
  let exeMiss = 0;
  let unknown = 0;
  let translationHits = 0;
  let saveHits = 0;
  let processed = 0;

  for (const game of games) {
    const relPath = relative(root, game.dir);
    const relKey = canonicalPath(relPath);
    seen.add(relKey);
    let result;
    try {
      result = classifyCandidate(fileSystem, game, { rules, size, cache, relKey, relPath });
    } catch (error) {
      if (error instanceof CandidateReadError) {
        errors.push({ path: game.dir, name: game.name, code: error.code, message: error.message });
        continue;
      }
      throw error;
    }
    if (result.kind === 'archive') {
      suspectedArchive.push(result.archive);
    } else {
      const { item } = result;
      items.push(item);
      perEngine[item.engine] = (perEngine[item.engine] || 0) + 1;
      perTs[item.ts] = (perTs[item.ts] || 0) + 1;
      perStructure[item.structure] = (perStructure[item.structure] || 0) + 1;
      if (item.rj) rjHit++;
      if (item.rjSource === 'local_file') rjFromFile++;
      if (!item.exe) exeMiss++;
      if (item.engine === 'unknown') unknown++;
      if (item.translationResources?.length) translationHits++;
      if (item.saveLocations?.length) saveHits++;
    }
    processed++;
    if (processed % checkpointEvery === 0) cache.checkpoint();
    onProgress?.({ processed, total: games.length, name: game.name });
  }

  cache.prune(seen);
  cache.checkpoint();

  const durationMs = Number((process.hrtime.bigint() - started) / 1_000_000n);
  const report = emptyReport(root);
  Object.assign(report, {
    generatedAt: new Date().toISOString(),
    total: items.length,
    perEngine,
    perTs,
    perStructure,
    items,
    scanVersion: SCAN_VERSION,
    rulesVersion,
    options: { size },
    complete: errors.length === 0,
    errors,
    suspectedArchive,
    stats: {
      candidates: games.length,
      items: items.length,
      suspectedArchive: suspectedArchive.length,
      errors: errors.length,
      rjHit,
      rjFromFile,
      exeMiss,
      unknown,
      translationHits,
      saveHits,
      durationMs,
      maxRssMb: Math.round(process.resourceUsage().maxRSS / 1024),
      cache: { ...cache.stats },
    },
  });
  if (jsonPath) writeOutputAtomic(jsonPath, JSON.stringify(report, null, 2), { fileSystem });
  return report;
}

const percent = (part, total) => (total ? `${(part / total * 100).toFixed(1)}%` : '0.0%');

export function printSummary(report, { stream = process.stdout } = {}) {
  const { items, total, stats } = report;
  const cached = stats?.cache || {};
  const write = (line = '') => stream.write(`${line}\n`);
  write();
  write(`扫描: ${report.root}`);
  write(`游戏目录 ${total} 个　有 RJ 号 ${stats.rjHit} (${percent(stats.rjHit, total)}，其中从文件里挖到 ${stats.rjFromFile})`
    + `　无 exe ${stats.exeMiss}　引擎未知 ${stats.unknown} (${percent(stats.unknown, total)})`);
  write(`结构: direct ${report.perStructure.direct || 0}　wrapped(套了一层) ${report.perStructure.wrapped || 0}`
    + `　collection(合集) ${report.perStructure.collection || 0}`);
  write(`疑似待解压/伪装包（未计入候选）${stats.suspectedArchive}　识别到翻译资源 ${stats.translationHits} 条　识别到存档位置 ${stats.saveHits} 条`);
  if (cached.enabled) {
    write(`缓存: 命中 ${cached.hits}　未命中 ${cached.misses}　清理 ${cached.cleaned}　损坏 ${cached.corrupt}　签名失效 ${cached.stale}`);
  }
  write();
  write('引擎分布:');
  Object.entries(report.perEngine).sort((a, b) => b[1] - a[1]).forEach(([key, value]) => {
    write(`  ${key.padEnd(14)} ${String(value).padStart(4)}  ${percent(value, total)}`);
  });
  write();
  write('翻译状态建议:');
  Object.entries(report.perTs).sort((a, b) => b[1] - a[1]).forEach(([key, value]) => {
    write(`  ${key.padEnd(8)} ${String(value).padStart(4)}`);
  });
  const unknownItems = items.filter((item) => item.engine === 'unknown').slice(0, 12);
  if (unknownItems.length) {
    write();
    write('未知引擎（前 12）:');
    unknownItems.forEach((item) => write(`  ${item.name}${item.exe ? '  exe=' + item.exe : ''}`));
  }
  const collections = items.filter((item) => item.structure === 'collection').slice(0, 8);
  if (collections.length) {
    write();
    write('合集（前 8）:');
    collections.forEach((item) => write(`  ${item.name} → ${item.collectionChildren.slice(0, 3).join(' / ')}${item.collectionChildren.length > 3 ? ' …' : ''}`));
  }
  write();
  write(`置信度 < 0.8: ${items.filter((item) => item.confidence > 0 && item.confidence < 0.8).length} 条（复核面板重点）`);
  if (report.errors.length) {
    write(`逐候选读取失败 ${report.errors.length} 条（本次结果标记为不完整，导入将被拒绝）:`);
    report.errors.slice(0, 20).forEach((error) => write(`  ${error.path} → ${error.code}`));
    if (report.errors.length > 20) write(`  …另有 ${report.errors.length - 20} 条`);
  }
  write(`耗时 ${stats.durationMs}ms　进程峰值内存 ${stats.maxRssMb}MB`);
}

function parseCli(argv) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        json: { type: 'string' },
        cache: { type: 'string' },
        size: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (error) {
    throw new ScanError(`${error.message}\n${USAGE}`);
  }
  if (parsed.values.help) return { help: true };
  if (parsed.positionals.length !== 1) throw new ScanError(`需要且只能指定一个库根目录。\n${USAGE}`);
  const [root] = parsed.positionals;
  if (!root || root.startsWith('--')) throw new ScanError(`库根不能是选项：${root}\n${USAGE}`);
  return {
    root,
    jsonPath: parsed.values.json,
    cachePath: parsed.values.cache,
    size: parsed.values.size === true,
  };
}

async function main(argv = process.argv.slice(2)) {
  const args = parseCli(argv);
  if (args.help) {
    console.log(USAGE);
    return 0;
  }
  const report = scanLibrary(args.root, {
    size: args.size,
    jsonPath: args.jsonPath,
    cachePath: args.cachePath,
    onProgress: () => process.stdout.write('.'),
  });
  printSummary(report);
  if (args.jsonPath) console.log(`\n详细: ${resolve(args.jsonPath)}`);
  if (args.cachePath) console.log(`缓存: ${resolve(args.cachePath)}`);
  if (report.errors.length) {
    console.error(`\n扫描不完整：${report.errors.length} 个候选读取失败，不能作为完整报告导入。`);
    return 2;
  }
  return 0;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  main().then((code) => { process.exitCode = code; }).catch((error) => {
    if (error instanceof ScanError) console.error(`扫描失败：${error.message}`);
    else console.error(error?.stack || String(error));
    process.exitCode = 1;
  });
}
