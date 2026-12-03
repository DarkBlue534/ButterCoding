// portable-catalog.mjs —— <库根>\_ButterCoding\catalog.json 的原子读写与校验。
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, copyFileSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync,
} from 'node:fs';
import { win32 } from 'node:path';
import { safeRelativePath } from './rename.mjs';
import {
  CATALOG_SCHEMA, applyCatalogMerge, buildPortableCatalog, ensureCatalogId, planCatalogMerge,
} from './portable-model.mjs';

export const CATALOG_DIR = '_ButterCoding';
export const CATALOG_FILE = 'catalog.json';
export const MAX_CATALOG_BYTES = 8 * 1024 * 1024;
const MAX_WORKS = 20000;
const MAX_RELEASES = 100000;

export class CatalogError extends Error {
  constructor(message, status = 400, code = 'CATALOG_INVALID', extra = {}) {
    super(message);
    this.name = 'CatalogError';
    this.status = status;
    this.code = code;
    Object.assign(this, extra);
  }
}
const fail = (message, code = 'CATALOG_INVALID', extra = {}) => { throw new CatalogError(message, 400, code, extra); };
const idOk = (value) => Number.isSafeInteger(value) && value > 0;
const nonEmpty = (value) => value !== null && value !== undefined && String(value).trim() !== '';

function contentFingerprint(catalog) {
  return JSON.stringify({
    schema: catalog.schema, catalogId: catalog.catalogId, root: catalog.root,
    works: catalog.works, releases: catalog.releases,
  });
}

function checksumFor(catalog) {
  const payload = {
    schema: catalog.schema, catalogId: catalog.catalogId, generatedAt: catalog.generatedAt,
    root: catalog.root, works: catalog.works, releases: catalog.releases,
  };
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

function safeRelative(value, label) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') fail(`${label}必须是字符串`);
  const safe = safeRelativePath(value);
  if (!safe) fail(`${label}必须是库根内相对路径，不能含绝对路径、..、ADS 或非法字符`);
  return safe;
}

function normalizeCatalog(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('库信息不是对象');
  if (raw.schema !== CATALOG_SCHEMA) fail('库信息版本不受支持', 'CATALOG_SCHEMA');
  if (typeof raw.catalogId !== 'string' || raw.catalogId.length < 8 || raw.catalogId.length > 100) fail('库信息 catalogId 无效');
  if (!Array.isArray(raw.works) || !Array.isArray(raw.releases)) fail('库信息缺少 works/releases');
  if (raw.works.length > MAX_WORKS || raw.releases.length > MAX_RELEASES) fail('库信息条目过多', 'CATALOG_TOO_LARGE');
  if (typeof raw.checksum !== 'string' || !/^[0-9a-f]{64}$/i.test(raw.checksum)) fail('库信息缺少有效校验和');
  if (checksumFor(raw) !== raw.checksum.toLowerCase()) fail('库信息校验和不匹配，已拒绝读取', 'CATALOG_CHECKSUM');
  const works = raw.works.map((work, index) => {
    if (!work || typeof work !== 'object' || Array.isArray(work)) fail(`第 ${index + 1} 个作品格式无效`);
    return {
      ...work,
      portableId: typeof work.portableId === 'string' && work.portableId ? work.portableId : null,
      cover_path: safeRelative(work.cover_path, '封面路径'),
      releases: (Array.isArray(work.releases) ? work.releases : []).map((release, releaseIndex) => {
        if (!release || typeof release !== 'object' || Array.isArray(release)) fail(`第 ${index + 1} 个作品的第 ${releaseIndex + 1} 个版本格式无效`);
        return { ...release,
          portableId: typeof release.portableId === 'string' && release.portableId ? release.portableId : null,
          rel_path: safeRelative(release.rel_path, '版本相对路径'),
          exe_rel: safeRelative(release.exe_rel, '启动文件相对路径') };
      }),
    };
  });
  const releases = raw.releases.map((release, index) => {
    if (!release || typeof release !== 'object' || Array.isArray(release)) fail(`第 ${index + 1} 个版本格式无效`);
    return { ...release,
      portableId: typeof release.portableId === 'string' && release.portableId ? release.portableId : null,
      rel_path: safeRelative(release.rel_path, '版本相对路径'),
      exe_rel: safeRelative(release.exe_rel, '启动文件相对路径') };
  });
  return { ...raw, works, releases };
}

function catalogPath(rootPath) {
  return win32.join(rootPath, CATALOG_DIR, CATALOG_FILE);
}

export function readCatalogFromRoot(rootPath) {
  const path = catalogPath(rootPath);
  let stat;
  try { stat = lstatSync(path, { throwIfNoEntry: false }); }
  catch (error) { fail(`无法检查库信息文件：${error?.code || error}`, 'CATALOG_READ', { path }); }
  if (!stat) return null;
  if (stat.isSymbolicLink() || !stat.isFile()) fail('库信息文件不是普通文件，已拒绝读取', 'CATALOG_UNSAFE', { path });
  if (Number(stat.size) > MAX_CATALOG_BYTES) fail('库信息文件过大，已拒绝读取', 'CATALOG_TOO_LARGE', { path });
  let raw;
  try { raw = JSON.parse(readFileSync(path, 'utf8')); }
  catch (error) { fail(`库信息 JSON 无效：${error?.message || error}`, 'CATALOG_JSON', { path }); }
  return { path, catalog: normalizeCatalog(raw) };
}

export function saveCatalog(db, { rootId, now = new Date() } = {}) {
  if (!idOk(rootId)) fail('库根编号无效');
  const root = db.prepare('SELECT id,label,path,online,catalog_id AS catalogId FROM library_root WHERE id=?').get(rootId);
  if (!root) fail('库根不存在或已变动', 'CATALOG_ROOT_MISSING', 404);
  if (!root.online) return { saved: false, reason: 'offline', rootId };
  if (!/^[a-z]:[\\/]/i.test(root.path)) fail('库根路径无效');
  const dir = win32.join(root.path, CATALOG_DIR);
  let dirStat;
  try { dirStat = lstatSync(dir, { throwIfNoEntry: false }); }
  catch { dirStat = undefined; }
  if (dirStat && (dirStat.isSymbolicLink() || !dirStat.isDirectory())) fail('_ButterCoding 不是普通目录');
  if (!dirStat) mkdirSync(dir, { recursive: true });
  const catalog = buildPortableCatalog(db, { rootId, now });
  const catalogId = ensureCatalogId(db, rootId);
  catalog.catalogId = catalogId;
  catalog.root = { ...catalog.root, catalogId };
  catalog.generatedAt = now.toISOString();
  const normalized = normalizeCatalog({ ...catalog, checksum: checksumFor(catalog) });
  const path = catalogPath(root.path);
  const text = `${JSON.stringify(normalized, null, 2)}\n`;
  let existing = null;
  try { existing = readCatalogFromRoot(root.path)?.catalog ?? null; } catch { existing = null; }
  if (existing && contentFingerprint(existing) === contentFingerprint(catalog)) {
    return { saved: false, reason: 'unchanged', rootId, path, checksum: existing.checksum };
  }
  const temp = win32.join(dir, `catalog.json.tmp-${process.pid}-${randomUUID()}`);
  try {
    const fd = openSync(temp, 'w');
    try { writeSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
    if (existing) copyFileSync(path, `${path}.bak`);
    renameSync(temp, path);
  } catch (error) {
    try { rmSync(temp, { force: true }); } catch { /* best effort */ }
    fail(`无法写入库信息：${error?.message || error}`, 'CATALOG_WRITE', { path });
  }
  db.prepare(`INSERT INTO app_state(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`)
    .run(`catalog.last.${rootId}`, now.toISOString());
  return {
    saved: true, rootId, path, checksum: normalized.checksum,
    works: normalized.works.length, releases: normalized.releases.length,
    catalogId,
  };
}

export function previewCatalogImport(db, { rootId } = {}) {
  if (!idOk(rootId)) fail('库根编号无效');
  const root = db.prepare('SELECT id,path,label,online FROM library_root WHERE id=?').get(rootId);
  if (!root) fail('库根不存在或已变动', 'CATALOG_ROOT_MISSING', 404);
  if (!root.online) fail('库根当前离线，请插回磁盘后再读取库信息', 'CATALOG_ROOT_OFFLINE');
  const found = readCatalogFromRoot(root.path);
  if (!found) return { found: false, rootId, rootPath: root.path };
  const plan = planCatalogMerge(db, { rootId, catalog: found.catalog });
  return { found: true, rootId, rootPath: root.path, path: found.path,
    catalog: { catalogId: found.catalog.catalogId, generatedAt: found.catalog.generatedAt },
    ...plan };
}

export function restoreCatalog(db, { rootId, confirm = false } = {}) {
  if (confirm !== true) fail('恢复库信息需要明确确认', 'CATALOG_CONFIRM_REQUIRED');
  const root = db.prepare('SELECT id,path,online FROM library_root WHERE id=?').get(rootId);
  if (!root) fail('库根不存在或已变动', 'CATALOG_ROOT_MISSING', 404);
  if (!root.online) fail('库根当前离线，不能恢复库信息', 'CATALOG_ROOT_OFFLINE');
  const found = readCatalogFromRoot(root.path);
  if (!found) fail('该库根没有可恢复的库信息', 'CATALOG_NOT_FOUND', 404);
  const result = applyCatalogMerge(db, { rootId, catalog: found.catalog });
  db.prepare('UPDATE library_root SET catalog_id=? WHERE id=?').run(found.catalog.catalogId, rootId);
  return { rootId, ...result };
}
