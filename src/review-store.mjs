import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join, resolve, win32 } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { t2s } from './t2s.mjs';
import { isLegacyJapaneseDescription } from './dlsite-localized.mjs';
import { setMtoolScanStamp } from './review-mtool.mjs';
import { registerImportMetadata } from './import-metadata-queue.mjs';
import { createDuplicateIndex, duplicateReviewKey } from './duplicate-detect.mjs';

const schema = new URL('../schema.sql', import.meta.url);
const RJ = /^RJ\d{6,8}$/;
const dirName = (value) => win32.basename(value);
export class ReviewError extends Error {
  constructor(message, status = 400, code = 'INVALID', extra = {}) {
    super(message);
    Object.assign(this, { status, code, ...extra });
  }
}
const bad = (message) => new ReviewError(message);
const clean = (value, limit = 200) => typeof value === 'string' ? value.trim().slice(0, limit) : '';
const idValue = (id) => Number.isSafeInteger(id) && id > 0;
const validRj = (rj) => typeof rj === 'string' && RJ.test(rj) ? rj : null;
const canon = (p) => win32.normalize(p).replace(/\\+$/, '').toLowerCase();
const validPart = (p) => Boolean(p) && !/[<>:"/\\|?*\x00-\x1f]|[. ]$|^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(p);
function safeRelative(value) {
  if (typeof value !== 'string' || !value || win32.isAbsolute(value)) return null;
  const parts = value.split(/[\\/]/);
  return parts.every(validPart) ? parts.join('\\') : null;
}
function rootPath(value) {
  if (typeof value !== 'string' || !/^[A-Z]:[\\/]/i.test(value) || value.slice(3).split(/[\\/]/).filter(Boolean).some((s) => !validPart(s))) throw bad('库根必须是合法的 Windows 盘符绝对路径');
  const root = win32.normalize(value);
  return root.length === 3 ? root : root.replace(/\\+$/, '');
}
function relativeUnder(root, value) {
  const full = rootPath(value);
  const rel = win32.relative(root, full);
  if (!safeRelative(rel)) throw bad('扫描路径不在库根内，或不是独立游戏目录');
  return rel;
}
export function transaction(db, action) {
  db.exec('BEGIN IMMEDIATE');
  try { const result = action(); db.exec('COMMIT'); return result; }
  catch (error) { db.exec('ROLLBACK'); throw error; }
}

function hasColumn(db, table, column) {
  return db.prepare(`PRAGMA table_info(${table})`).all().some((entry) => entry.name === column);
}

function portableSchemaPending(db) {
  return !hasColumn(db, 'work', 'portable_id')
    || !hasColumn(db, 'work', 'merged_into_id')
    || !hasColumn(db, 'release', 'portable_id')
    || !hasColumn(db, 'library_root', 'catalog_id')
    || !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='transfer_log'").get();
}

// P0 data-migration columns/tables are added to old databases. Keep a
// consistent snapshot beside the database before the first such upgrade.
function backupBeforePortableMigration(db, dbPath) {
  const source = resolve(dbPath);
  const dir = join(dirname(source), 'backups');
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '-');
  mkdirSync(dir, { recursive: true });
  const stem = basename(source).replace(/\.db$/i, '');
  let target = join(dir, `${stem}.pre-data-migration-${stamp}.db`);
  let index = 2;
  while (lstatSync(target, { throwIfNoEntry: false })) target = join(dir, `${stem}.pre-data-migration-${stamp}-${index++}.db`);
  try { db.prepare('VACUUM INTO ?').run(target); }
  catch (error) {
    throw new Error(`数据迁移前备份失败，已拒绝升级数据库：${error?.message || error}`);
  }
  return target;
}

export function openLibrary(path) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 4000');
    const preexisting = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'ts_option' AND type = 'table'").get());
    if (preexisting && portableSchemaPending(db)) backupBeforePortableMigration(db, path);
    db.exec(readFileSync(schema, 'utf8'));
    // 旧库增量列：收藏/评分/手动顺序（只加空列，不改变已有数据）。
    const workColumns = new Set(db.prepare('PRAGMA table_info(work)').all().map((column) => column.name));
    if (!workColumns.has('favorite')) db.exec('ALTER TABLE work ADD COLUMN favorite INTEGER NOT NULL DEFAULT 0');
    if (!workColumns.has('rating')) db.exec('ALTER TABLE work ADD COLUMN rating INTEGER');
    if (!workColumns.has('manual_order')) db.exec('ALTER TABLE work ADD COLUMN manual_order INTEGER NOT NULL DEFAULT 0');
    if (!workColumns.has('series_id')) db.exec('ALTER TABLE work ADD COLUMN series_id INTEGER');
    if (!workColumns.has('chapter_no')) db.exec('ALTER TABLE work ADD COLUMN chapter_no INTEGER');
    if (!workColumns.has('chapter_label')) db.exec('ALTER TABLE work ADD COLUMN chapter_label TEXT');
    if (!workColumns.has('content_type')) db.exec('ALTER TABLE work ADD COLUMN content_type TEXT');
    if (!workColumns.has('cover_origin')) db.exec('ALTER TABLE work ADD COLUMN cover_origin TEXT');
    if (!workColumns.has('description')) db.exec('ALTER TABLE work ADD COLUMN description TEXT');
    if (!workColumns.has('description_source')) db.exec('ALTER TABLE work ADD COLUMN description_source TEXT');
    if (!workColumns.has('metadata_hidden')) db.exec('ALTER TABLE work ADD COLUMN metadata_hidden INTEGER NOT NULL DEFAULT 0');
    if (!workColumns.has('metadata_postponed')) db.exec('ALTER TABLE work ADD COLUMN metadata_postponed INTEGER NOT NULL DEFAULT 0');
    if (!workColumns.has('metadata_hidden_at')) db.exec('ALTER TABLE work ADD COLUMN metadata_hidden_at TEXT');
    if (!workColumns.has('metadata_postponed_at')) db.exec('ALTER TABLE work ADD COLUMN metadata_postponed_at TEXT');
    if (!workColumns.has('import_batch_id')) db.exec('ALTER TABLE work ADD COLUMN import_batch_id TEXT');
    if (!workColumns.has('portable_id')) db.exec('ALTER TABLE work ADD COLUMN portable_id TEXT');
    if (!workColumns.has('merged_into_id')) db.exec('ALTER TABLE work ADD COLUMN merged_into_id INTEGER');
    // 手工命名只覆盖对应界面，不改显示名、原名或旧版全局锁。
    if (!workColumns.has('manual_cover_name') || !workColumns.has('manual_detail_name')) transaction(db, () => {
      const columns = new Set(db.prepare('PRAGMA table_info(work)').all().map((column) => column.name));
      if (!columns.has('manual_cover_name')) db.exec('ALTER TABLE work ADD COLUMN manual_cover_name TEXT');
      if (!columns.has('manual_detail_name')) db.exec('ALTER TABLE work ADD COLUMN manual_detail_name TEXT');
    });
    const detailColumns = new Set(db.prepare('PRAGMA table_info(candidate_detail)').all().map((column) => column.name));
    if (!detailColumns.has('game_type')) db.exec('ALTER TABLE candidate_detail ADD COLUMN game_type TEXT');
    if (!detailColumns.has('draft_id')) db.exec('ALTER TABLE candidate_detail ADD COLUMN draft_id INTEGER');
    const draftColumns = new Set(db.prepare('PRAGMA table_info(archive_draft)').all().map((column) => column.name));
    if (draftColumns.size && !draftColumns.has('work_id')) db.exec('ALTER TABLE archive_draft ADD COLUMN work_id INTEGER');
    const seriesColumns = new Set(db.prepare('PRAGMA table_info(series)').all().map((column) => column.name));
    if (seriesColumns.size && !seriesColumns.has('auto_created')) db.exec('ALTER TABLE series ADD COLUMN auto_created INTEGER NOT NULL DEFAULT 0');
    if (seriesColumns.size && !seriesColumns.has('confirmed')) db.exec('ALTER TABLE series ADD COLUMN confirmed INTEGER NOT NULL DEFAULT 1');
    const collectionColumns = new Set(db.prepare('PRAGMA table_info(collection)').all().map((column) => column.name));
    if (collectionColumns.size && !collectionColumns.has('auto_created')) db.exec('ALTER TABLE collection ADD COLUMN auto_created INTEGER NOT NULL DEFAULT 0');
    if (collectionColumns.size && !collectionColumns.has('confirmed')) db.exec('ALTER TABLE collection ADD COLUMN confirmed INTEGER NOT NULL DEFAULT 1');
    const releaseColumns = new Set(db.prepare('PRAGMA table_info(release)').all().map((column) => column.name));
    if (!releaseColumns.has('launch_args')) db.exec('ALTER TABLE release ADD COLUMN launch_args TEXT');
    if (!releaseColumns.has('launch_workdir_rel')) db.exec('ALTER TABLE release ADD COLUMN launch_workdir_rel TEXT');
    if (!releaseColumns.has('portable_id')) db.exec('ALTER TABLE release ADD COLUMN portable_id TEXT');
    const rootColumns = new Set(db.prepare('PRAGMA table_info(library_root)').all().map((column) => column.name));
    if (!rootColumns.has('catalog_id')) db.exec('ALTER TABLE library_root ADD COLUMN catalog_id TEXT');
    // Unique indexes are created after the old-DB columns above, so schema.sql
    // can still be executed against a pre-P0 database without failing early.
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS ux_work_portable ON work(portable_id) WHERE portable_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS ix_work_merged_into ON work(merged_into_id);
      CREATE UNIQUE INDEX IF NOT EXISTS ux_release_portable ON release(portable_id) WHERE portable_id IS NOT NULL;`);
    if (!preexisting) transaction(db, () => {
      db.exec(`INSERT OR IGNORE INTO ts_option (label, sort, visible, is_builtin, color) VALUES
        ('生肉',10,1,1,'#c92a2a'),('AI汉化',20,1,1,'#1971c2'),('汉化',30,1,1,'#2b8a3e');`);
    });
    return db;
  } catch (error) { db.close(); throw error; }
}

const LAUNCH_PATTERNS = { exe: /\.exe$/i, cmd: /\.(bat|cmd)$/i, lnk: /\.lnk$/i };
export function launchKindOf(relPath) {
  if (typeof relPath !== 'string' || !relPath) return null;
  for (const [kind, pattern] of Object.entries(LAUNCH_PATTERNS)) if (pattern.test(relPath)) return kind;
  return null;
}
// Normalize the scanner's launch-file list into paths relative to the release
// directory. `realRel` is the wrapped inner directory (equal to rel normally);
// scanner paths are relative to it.
function normalizeLaunchFiles(item, rel, realRel) {
  const source = Array.isArray(item.launchFiles) && item.launchFiles.length
    ? item.launchFiles
    : (typeof item.exe === 'string' && item.exe ? [{ rel: item.exe, kind: launchKindOf(item.exe) }] : []);
  const prefix = canon(realRel) === canon(rel) ? '' : win32.relative(rel, realRel);
  if (prefix && canon(prefix).startsWith('..')) throw bad('嵌套游戏路径不在该游戏目录内');
  const files = [];
  for (const entry of source) {
    if (!entry || typeof entry !== 'object') throw bad('扫描报告的启动文件列表无效');
    const inner = safeRelative(entry.rel);
    if (!inner) throw bad('扫描报告里的启动文件路径无效');
    const kind = launchKindOf(inner);
    if (!kind) throw bad(`不支持的启动文件类型：${entry.rel}`);
    if (entry.kind && entry.kind !== kind) throw bad(`启动文件类型与扩展名不一致：${entry.rel}`);
    const stored = safeRelative(prefix ? win32.join(prefix, inner) : inner);
    if (!stored) throw bad('启动文件不在游戏目录内');
    if (!files.some((item_) => canon(item_.rel) === canon(stored))) files.push({ rel: stored, kind });
  }
  const primary = files.find((entry) => canon(entry.rel) === canon(typeof item.exe === 'string' ? item.exe : ''))?.rel
    ?? files[0]?.rel ?? null;
  return { files, primary };
}
function candidateLaunchRows(db, candidateId) {
  return db.prepare('SELECT rel_path AS relPath,kind FROM candidate_launch WHERE candidate_id=? ORDER BY sort,rel_path').all(candidateId);
}

// ---------- 扫描新增识别结果（翻译资源 / 存档位置）的入库校验 ----------
const TRANSLATION_KINDS = new Set(['json', 'loader', 'mtool_dir', 'other']);
const SAVE_KINDS = new Set(['in_game', 'localLow', 'roaming', 'docs', 'custom']);
const SAVE_TARGETS = new Set(['in_game', 'external']);
const ENV_PREFIX = /^(?:%[A-Za-z_][A-Za-z0-9_]*%|[A-Za-z]:)(?=[\\/]|$)/;

// 外部存档路径：`%VAR%\...` 或盘符绝对路径，反斜杠存储（去掉尾部多余分隔符）。
// 拒绝 `..`、控制字符、Windows 非法字符、盘符根目录和可疑的尾点/尾空格。
// `%VAR%\` 这类只有环境变量根的路径保留为环境变量本身（扫描器对空模板会这样输出）。
function externalSavePath(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text || text.length > 1024 || /[\x00-\x1f]/.test(text) || !ENV_PREFIX.test(text)) return null;
  const pieces = text.replace(/\//g, '\\').split('\\');
  if (pieces.some((part) => part === '..' || part === '.')) return null;
  const normalized = win32.normalize(text.replace(/\//g, '\\')).replace(/\\+$/, '');
  const isEnv = normalized.startsWith('%');
  const prefix = /^(?:%[A-Za-z_][A-Za-z0-9_]*%|[A-Za-z]:)/.exec(normalized)?.[0] ?? '';
  if (!prefix) return null;
  const rest = normalized.slice(prefix.length);
  if (!rest) return isEnv ? normalized : null;
  if (!rest.startsWith('\\')) return null;
  const parts = rest.slice(1).split('\\');
  return parts.every(validPart) ? normalized : null;
}
function relativeSavePath(value) {
  const relative = safeRelative(value);
  return relative && relative.length ? relative : null;
}
// 扫描报告的 rel 都相对候选的真实目录（wrapped 时是内层目录）；落库统一相对 release 目录。
function insideRelease(rel, innerPrefix) {
  return safeRelative(innerPrefix ? win32.join(innerPrefix, rel) : rel);
}
function normalizeTranslationRows(item, innerPrefix) {
  const source = item.translationResources === undefined ? [] : item.translationResources;
  if (!Array.isArray(source)) throw bad('扫描报告的翻译资源列表无效');
  const rows = [];
  for (const entry of source) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw bad('扫描报告的翻译资源列表无效');
    if (!TRANSLATION_KINDS.has(entry.kind)) throw bad(`不支持的翻译资源类型：${entry.kind}`);
    const stored = insideRelease(entry.rel, innerPrefix);
    if (!stored) throw bad('翻译资源不在候选目录内');
    const key = canon(stored);
    if (!rows.some((row) => row.key === key)) rows.push({ key, rel: stored, kind: entry.kind });
  }
  return rows;
}
function normalizeSaveRows(item, innerPrefix) {
  const source = item.saveLocations === undefined ? [] : item.saveLocations;
  if (!Array.isArray(source)) throw bad('扫描报告的存档位置列表无效');
  const rows = [];
  for (const entry of source) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw bad('扫描报告的存档位置列表无效');
    const { kind, target } = entry;
    if (!SAVE_KINDS.has(kind) || !SAVE_TARGETS.has(target)) throw bad(`存档位置类型无效：${kind}`);
    if (target === 'in_game') {
      if (kind !== 'in_game') throw bad('游戏目录内存档的类型必须是 in_game');
      const relative = relativeSavePath(entry.path);
      if (!relative) throw bad(`游戏目录内存档路径无效：${entry.path}`);
      const stored = insideRelease(relative, innerPrefix);
      if (!stored) throw bad('游戏目录内存档路径不在候选目录内');
      const key = `in_game:${canon(stored)}`;
      if (!rows.some((row) => row.key === key)) rows.push({ key, kind, path: stored, target });
      continue;
    }
    if (kind === 'in_game') throw bad('外部存档位置不能使用 in_game 类型');
    const external = externalSavePath(entry.path);
    if (!external) throw bad(`外部存档路径无效：${entry.path}`);
    const key = `${kind}:${external.toLowerCase()}`;
    if (!rows.some((row) => row.key === key)) rows.push({ key, kind, path: external, target });
  }
  return rows;
}

export function importScan(db, report) {
  const root = rootPath(report?.root);
  if (!Array.isArray(report.items)) throw bad('缺少扫描候选列表');
  // A scan that hit per-candidate read errors is not a complete report; importing
  // it would silently drop candidates. Legacy reports (no flags) stay importable.
  if (Array.isArray(report.errors) && report.errors.length) {
    throw bad(`扫描报告包含 ${report.errors.length} 条逐候选读取错误，不能作为完整报告导入；请重新扫描或修复读取问题`);
  }
  if (report.complete === false) throw bad('扫描未完整完成，不能导入部分扫描结果');
  return transaction(db, () => {
    let entry = db.prepare('SELECT id,path FROM library_root').all().find((r) => canon(r.path) === canon(root));
    if (!entry) entry = { id: Number(db.prepare('INSERT INTO library_root(label,path) VALUES (?,?)').run(root, root).lastInsertRowid) };
    const prior = new Map(db.prepare('SELECT id,rel_path,state FROM scan_candidate WHERE library_root_id=? ORDER BY id').all(entry.id).map((row) => [canon(row.rel_path), row]));
    const insert = db.prepare(`INSERT INTO scan_candidate (library_root_id,rel_path,detected_engine,rj_code,guess_name,size_bytes,confidence,ts_suggest,ts_suggest_why,batch_id) VALUES (?,?,?,?,?,?,?,?,?,?)`);
    const update = db.prepare(`UPDATE scan_candidate SET detected_engine=?,rj_code=?,guess_name=?,size_bytes=?,confidence=?,ts_suggest=?,ts_suggest_why=? WHERE id=?`);
    const detail = db.prepare(`INSERT INTO candidate_detail(candidate_id,name,category,exe_rel,structure,rj_source,has_fullsave) VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(candidate_id) DO UPDATE SET name=excluded.name,category=excluded.category,exe_rel=excluded.exe_rel,structure=excluded.structure,rj_source=excluded.rj_source,has_fullsave=excluded.has_fullsave`);
    const dropLaunches = db.prepare('DELETE FROM candidate_launch WHERE candidate_id=?');
    const insertLaunch = db.prepare('INSERT INTO candidate_launch(candidate_id,rel_path,kind,sort) VALUES (?,?,?,?)');
    const dropTranslations = db.prepare('DELETE FROM candidate_translation WHERE candidate_id=?');
    const insertTranslation = db.prepare('INSERT INTO candidate_translation(candidate_id,rel_path,kind,sort) VALUES (?,?,?,?)');
    const dropSaves = db.prepare('DELETE FROM candidate_save WHERE candidate_id=?');
    const insertSave = db.prepare('INSERT INTO candidate_save(candidate_id,kind,path,target,sort) VALUES (?,?,?,?,?)');
    const dropSuggestion = db.prepare('DELETE FROM candidate_dlsite WHERE candidate_id=?');
    const batch = `scan-${new Date().toISOString()}`;
    const counts = { inserted: 0, refreshed: 0, kept: 0, duplicate: 0 };
    const seen = new Set();
    for (const item of report.items) {
      const rel = relativeUnder(root, item.path);
      const key = canon(rel);
      if (seen.has(key)) { counts.duplicate++; continue; }
      seen.add(key);
      const name = dirName(rel);
      const structure = item.structure === 'collection' ? 'collection' : item.structure === 'wrapped' ? 'wrapped' : 'direct';
      const realRel = item.realPath ? relativeUnder(root, item.realPath) : rel;
      if (canon(realRel) !== key && !canon(realRel).startsWith(key + '\\')) throw bad('嵌套游戏路径不在该游戏目录内');
      const launch = structure === 'collection' ? { files: [], primary: null } : normalizeLaunchFiles(item, rel, realRel);
      const exe = launch.primary;
      const idBefore = prior.get(key);
      if (idBefore?.state && idBefore.state !== 'pending') { counts.kept++; continue; }
      // `realRel` is the wrapped inner directory; scanner paths are relative to it.
      const innerPrefix = canon(realRel) === key ? '' : win32.relative(rel, realRel);
      const translationRows = structure === 'collection' ? [] : normalizeTranslationRows(item, innerPrefix);
      const saveRows = structure === 'collection' ? [] : normalizeSaveRows(item, innerPrefix);
      const rj = validRj(item.rj);
      const old = idBefore && db.prepare(`SELECT s.rj_code,s.guess_name,d.name,d.exe_rel,d.structure,d.rj_source FROM scan_candidate s LEFT JOIN candidate_detail d ON d.candidate_id=s.id WHERE s.id=?`).get(idBefore.id);
      const oldLaunches = idBefore ? candidateLaunchRows(db, idBefore.id) : [];
      const source = ['directory_name','local_file'].includes(item.rjSource) ? item.rjSource : null;
      const fields = [clean(item.engine, 80) || 'unknown', rj, clean(item.guessName) || name,
        Number.isSafeInteger(item.sizeBytes) && item.sizeBytes >= 0 ? item.sizeBytes : 0,
        Number.isFinite(item.confidence) ? Math.min(1, Math.max(0, item.confidence)) : 0, clean(item.ts, 60) || null, clean(item.tsWhy, 400) || null];
      let id;
      if (idBefore) {
        id = idBefore.id;
        update.run(...fields, id);
        const launchChanged = oldLaunches.length !== launch.files.length
          || launch.files.some((entry, index) => canon(entry.rel) !== canon(oldLaunches[index]?.relPath ?? ''));
        if (old.rj_code !== rj || old.name !== name || old.exe_rel !== exe || old.structure !== structure
          || old.rj_source !== source || old.guess_name !== fields[2] || launchChanged) dropSuggestion.run(id);
        counts.refreshed++;
      } else {
        id = Number(insert.run(entry.id, rel, ...fields, batch).lastInsertRowid);
        counts.inserted++;
      }
      detail.run(id, name, clean(item.category, 80) || null, exe, structure, source, Number(Boolean(item.hasFullSave)));
      dropLaunches.run(id);
      launch.files.forEach((launchFile, index) => insertLaunch.run(id, launchFile.rel, launchFile.kind, index));
      dropTranslations.run(id);
      translationRows.forEach((row, index) => insertTranslation.run(id, row.rel, row.kind, index));
      dropSaves.run(id);
      saveRows.forEach((row, index) => insertSave.run(id, row.kind, row.path, row.target, index));
    }
    setMtoolScanStamp(db, root, report.items);
    return counts;
  });
}

function reviewedMetadata(result) {
  if (!result || !['verified_id','proposed'].includes(result.status)) return null;
  const m = result.metadata;
  const rj = validRj(m?.rj);
  if (!rj || rj !== (result.status === 'proposed' ? result.proposedRj : result.verifiedRj) || !clean(m.title) || typeof m.url !== 'string') return null;
  try {
    const url = new URL(m.url);
    if (url.origin !== 'https://www.dlsite.com' || url.username || url.password || url.search !== '?locale=zh_CN'
      || !new RegExp(`^/[a-z0-9-]+/work/=/product_id/${rj}\\.html/?$`, 'i').test(url.pathname)) return null;
  } catch { return null; }
  return m;
}

export function importDlsite(db, report) {
  const root = rootPath(report?.root);
  if (report.schemaVersion !== 1 || !Array.isArray(report.results)) throw bad('DLsite 复核报告版本不支持');
  return transaction(db, () => {
    const byPath = new Map(db.prepare(`SELECT s.id,s.rel_path,s.rj_code,d.rj_source,lr.path AS root,d.name FROM scan_candidate s
      JOIN library_root lr ON lr.id=s.library_root_id JOIN candidate_detail d ON d.candidate_id=s.id
      WHERE s.state='pending' ORDER BY s.id`).all().filter((r) => canon(r.root) === canon(root)).map((r) => [canon(r.rel_path), r]));
    const read = db.prepare('SELECT result_json FROM candidate_dlsite WHERE candidate_id=?');
    const put = db.prepare(`INSERT INTO candidate_dlsite(candidate_id,result_json) VALUES (?,?) ON CONFLICT(candidate_id) DO UPDATE SET result_json=excluded.result_json`);
    let imported = 0;
    for (const x of report.results) {
      if (!x || !['verified_id','proposed','review','no_match','error','skipped'].includes(x.status)) continue;
      let rel;
      try { rel = relativeUnder(root, x.path); } catch { continue; }
      const candidate = byPath.get(canon(rel));
      if (!candidate || candidate.name !== x.name || candidate.rj_code !== (x.localRj ?? null)
        || candidate.rj_source !== (x.rjSource ?? null)) continue;
      if (x.status === 'verified_id' && (candidate.rj_source !== 'directory_name' || x.verifiedRj !== candidate.rj_code)) continue;
      const m = reviewedMetadata(x);
      const prior = read.get(candidate.id);
      if (prior && reviewedMetadata(JSON.parse(prior.result_json)) && !m) continue;
      put.run(candidate.id, JSON.stringify({ status: x.status, reason: clean(x.reason, 400), ...(m && {
        metadata: m, proposedRj: x.proposedRj, verifiedRj: x.verifiedRj }),
        ...(x.candidates?.[0] && { hint: { rj: validRj(x.candidates[0].rj), title: clean(x.candidates[0].title) } }) }));
      imported++;
    }
    return imported;
  });
}

const candidatesSql = `SELECT s.id,s.library_root_id AS rootId,s.rel_path AS relPath,s.guess_name AS guessName,
  s.rj_code AS rj,s.detected_engine AS engine,s.ts_suggest AS tsSuggest,s.ts_suggest_why AS tsWhy,s.state,s.size_bytes AS bytes,
  lr.path AS root,lr.mode AS rootMode,d.name,d.category,d.exe_rel AS exe,d.structure,d.rj_source AS rjSource,d.has_fullsave AS hasFullsave,d.game_type AS gameType,d.draft_id AS draftId,
  meta.result_json AS dlsiteJson FROM scan_candidate s JOIN library_root lr ON lr.id=s.library_root_id
  LEFT JOIN candidate_detail d ON d.candidate_id=s.id LEFT JOIN candidate_dlsite meta ON meta.candidate_id=s.id`;
function acceptReason(row) {
  if (!row.structure) return '旧扫描候选缺少入口和目录结构，请重新导入扫描报告。';
  if (row.structure === 'collection' || row.engine === 'collection') return '疑似合集，请先拆分或复核，不整包入库。';
  if (!row.exe && (!row.engine || row.engine === 'unknown')) return '找不到可用入口或引擎证据，暂不入库。';
  return null;
}
export function loadState(db) {
  const rows = db.prepare(candidatesSql + ' ORDER BY s.id DESC').all();
  const launchesByCandidate = new Map();
  for (const entry of db.prepare('SELECT candidate_id,rel_path AS relPath,kind FROM candidate_launch ORDER BY candidate_id,sort,rel_path').all()) {
    if (!launchesByCandidate.has(entry.candidate_id)) launchesByCandidate.set(entry.candidate_id, []);
    launchesByCandidate.get(entry.candidate_id).push({ relPath: entry.relPath, kind: entry.kind });
  }
  const translationsByCandidate = new Map();
  for (const entry of db.prepare('SELECT candidate_id,rel_path AS relPath,kind FROM candidate_translation ORDER BY candidate_id,sort,rel_path').all()) {
    if (!translationsByCandidate.has(entry.candidate_id)) translationsByCandidate.set(entry.candidate_id, []);
    translationsByCandidate.get(entry.candidate_id).push({ relPath: entry.relPath, kind: entry.kind });
  }
  const savesByCandidate = new Map();
  for (const entry of db.prepare('SELECT candidate_id,kind,path,target FROM candidate_save ORDER BY candidate_id,sort,kind,path').all()) {
    if (!savesByCandidate.has(entry.candidate_id)) savesByCandidate.set(entry.candidate_id, []);
    savesByCandidate.get(entry.candidate_id).push({ kind: entry.kind, path: entry.path, target: entry.target });
  }
  const counts = { pending: 0, accepted: 0, skipped: 0, merged: 0, releases: 0 };
  const seen = new Set();
  const candidates = [];
  for (const row of rows) {
    const key = `${row.rootId}:${canon(row.relPath)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    counts[row.state]++;
    const { dlsiteJson, ...view } = row;
    const result = dlsiteJson ? JSON.parse(dlsiteJson) : null;
    const m = reviewedMetadata(result);
    const reason = acceptReason(row);
    const fallback = row.exe && launchKindOf(row.exe) ? [{ relPath: row.exe, kind: launchKindOf(row.exe) }] : [];
    candidates.push({ ...view, name: row.name || dirName(row.relPath), acceptable: !reason, acceptReason: reason,
      launchFiles: launchesByCandidate.get(row.id) ?? fallback,
      translationResources: translationsByCandidate.get(row.id) ?? [],
      saveLocations: savesByCandidate.get(row.id) ?? [],
      dlsite: result && { status: result.status, reason: result.reason, rj: m?.rj || result.hint?.rj || null,
        title: m?.titleCn || m?.title || result.hint?.title || null, choice: Boolean(m) } });
  }
  const releases = db.prepare(`SELECT r.id,w.id AS workId,w.display_name AS displayName,w.title_jp AS titleJp,w.rj_code AS rj,
    w.manual_cover_name AS manualCoverName,w.manual_detail_name AS manualDetailName,
    w.title_cn_raw AS titleCnRaw,w.alias,w.circle,w.note,w.release_date AS releaseDate,
    w.favorite,w.rating,w.manual_order AS manualOrder,w.series_id AS seriesId,w.chapter_no AS chapterNo,w.chapter_label AS chapterLabel,w.content_type AS contentType,w.description,w.description_source AS descriptionSource,
    w.cover_path AS coverPath,w.cover_source AS coverSource,
    r.platform,r.status,r.has_patch AS hasPatch,r.has_fullsave AS hasFullsave,r.exe_rel AS exeRel,r.rel_path AS relPath,r.created_at AS addedAt,
    r.launch_args AS launchArgs,r.launch_workdir_rel AS launchWorkdir,lr.path AS root,
    lr.id AS libraryRootId,lr.label AS libraryRootLabel,r.category,r.engine,r.translation_status_id AS tsId,i.locale AS locale
    FROM release r JOIN work w ON w.id=r.work_id JOIN library_root lr ON lr.id=r.library_root_id
    LEFT JOIN install i ON i.release_id=r.id
    WHERE NOT EXISTS (SELECT 1 FROM release_trash t WHERE t.release_id=r.id AND t.restored_at IS NULL)
    ORDER BY r.id DESC`).all();
  counts.releases = releases.length;
  const launchesByRelease = new Map();
  for (const entry of db.prepare('SELECT release_id,rel_path AS relPath,kind,chosen FROM release_launch ORDER BY release_id,sort,rel_path').all()) {
    if (!launchesByRelease.has(entry.release_id)) launchesByRelease.set(entry.release_id, []);
    launchesByRelease.get(entry.release_id).push({ relPath: entry.relPath, kind: entry.kind, chosen: Boolean(entry.chosen) });
  }
  const translationsByRelease = new Map();
  for (const entry of db.prepare('SELECT release_id,rel_path AS relPath,kind FROM translation ORDER BY release_id,id').all()) {
    if (!translationsByRelease.has(entry.release_id)) translationsByRelease.set(entry.release_id, []);
    translationsByRelease.get(entry.release_id).push({ relPath: entry.relPath, kind: entry.kind });
  }
  const savesByRelease = new Map();
  for (const entry of db.prepare('SELECT release_id,kind,path,detected_by AS detectedBy FROM save_location ORDER BY release_id,id').all()) {
    if (!savesByRelease.has(entry.release_id)) savesByRelease.set(entry.release_id, []);
    // save_location 没有 target 列：in_game 存相对路径，其余类型都是库外路径。
    savesByRelease.get(entry.release_id).push({ kind: entry.kind, path: entry.path,
      target: entry.kind === 'in_game' ? 'in_game' : 'external', detectedBy: entry.detectedBy ?? null });
  }
  for (const release of releases) {
    release.coverNameLocked = release.manualCoverName !== null;
    release.detailNameLocked = release.manualDetailName !== null;
    release.titleCn = release.titleCnRaw ? t2s(release.titleCnRaw) : null;
    release.descriptionIsLegacyJapanese = isLegacyJapaneseDescription(release.description, release.descriptionSource);
    const stored = launchesByRelease.get(release.id) ?? [];
    const fallback = release.exeRel && launchKindOf(release.exeRel)
      ? [{ relPath: release.exeRel, kind: launchKindOf(release.exeRel), chosen: true }] : [];
    release.launchFiles = stored.length ? stored : fallback;
    release.launchRel = release.launchFiles.find((entry) => entry.chosen)?.relPath ?? release.exeRel ?? null;
    release.translationResources = translationsByRelease.get(release.id) ?? [];
    release.saveLocations = savesByRelease.get(release.id) ?? [];
  }
  const playByRelease = new Map(db.prepare(`SELECT release_id AS releaseId,count(*) AS playCount,sum(seconds) AS totalSeconds,
      min(start_at) AS firstPlayedAt,max(start_at) AS lastPlayedAt,sum(CASE WHEN end_at IS NULL THEN 1 ELSE 0 END) AS runningCount
    FROM play_session GROUP BY release_id`).all().map((row) => [row.releaseId, row]));
  for (const release of releases) {
    const play = playByRelease.get(release.id);
    release.playCount = Number(play?.playCount ?? 0);
    release.totalSeconds = Number(play?.totalSeconds ?? 0);
    release.firstPlayedAt = play?.firstPlayedAt ?? null;
    release.lastPlayedAt = play?.lastPlayedAt ?? null;
    release.playing = Number(play?.runningCount ?? 0) > 0;
  }
  const snapshotsByRelease = new Map();
  for (const row of db.prepare(`SELECT s.id,s.release_id AS releaseId,s.root_path AS rootPath,s.size_bytes AS sizeBytes,
      s.hash,s.created_at AS createdAt,sl.kind AS kind,sl.path AS savePath
    FROM save_snapshot s LEFT JOIN save_location sl ON sl.id=s.save_location_id ORDER BY s.id DESC`).all()) {
    if (!snapshotsByRelease.has(row.releaseId)) snapshotsByRelease.set(row.releaseId, []);
    snapshotsByRelease.get(row.releaseId).push({ id: row.id, kind: row.kind ?? null, savePath: row.savePath ?? null,
      rootPath: row.rootPath, sizeBytes: row.sizeBytes, hash: row.hash, createdAt: row.createdAt });
  }
  for (const release of releases) release.saveSnapshots = snapshotsByRelease.get(release.id) ?? [];
  const options = db.prepare('SELECT id,label,sort,visible FROM ts_option ORDER BY sort,id').all().map((x) => ({ ...x, visible: Boolean(x.visible) }));
  const libraryRoots = db.prepare('SELECT id,label,path,mode,scan_enabled AS scanEnabled,is_default AS isDefault,online FROM library_root ORDER BY is_default DESC,id').all()
    .map((root) => ({ ...root, scanEnabled: Boolean(root.scanEnabled), isDefault: Boolean(root.isDefault), online: Boolean(root.online) }));
  const tags = db.prepare(`SELECT t.id,t.label,t.kind,t.is_builtin AS isBuiltin,
      (SELECT count(*) FROM work_tag wt WHERE wt.tag_id=t.id) AS count
    FROM tag t ORDER BY t.kind,t.label`).all().map((tag) => ({ ...tag, isBuiltin: Boolean(tag.isBuiltin) }));
  const tagsByWork = new Map();
  for (const row of db.prepare('SELECT wt.work_id AS workId,t.label FROM work_tag wt JOIN tag t ON t.id=wt.tag_id ORDER BY t.label').all()) {
    if (!tagsByWork.has(row.workId)) tagsByWork.set(row.workId, []);
    tagsByWork.get(row.workId).push(row.label);
  }
  for (const release of releases) release.tags = tagsByWork.get(release.workId) ?? [];
  const favoriteFolders = hasFavoriteFolders(db) ? listFavoriteFolders(db, releases) : undefined;
  return { candidates, releases, options, counts, libraryRoots, tags, ...(favoriteFolders ? { favoriteFolders } : {}) };
}

export function hasFavoriteFolders(db) {
  return db.prepare(`SELECT count(*) AS count FROM sqlite_master WHERE type='table'
    AND name IN ('favorite_folder','favorite_folder_work')`).get().count === 2;
}

function listFavoriteFolders(db, releases) {
  const visibleFavorites = new Set(releases.filter((release) => release.favorite === 1).map((release) => release.workId));
  const foldersById = new Map(db.prepare('SELECT id,name FROM favorite_folder ORDER BY id').all()
    .map(({ id, name }) => [id, { id, name, workIds: [] }]));
  for (const { folderId, workId } of db.prepare(`SELECT folder_id AS folderId,work_id AS workId
    FROM favorite_folder_work ORDER BY folder_id,work_id`).all()) {
    // Keep the stored membership while a release is in the trash or temporarily grouped elsewhere.
    if (visibleFavorites.has(workId)) foldersById.get(folderId)?.workIds.push(workId);
  }
  return [...foldersById.values()];
}

function validateTs(db, raw) {
  if (raw === null) return null;
  if (!idValue(raw) || !db.prepare('SELECT 1 FROM ts_option WHERE id=? AND visible=1').get(raw)) throw bad('请选择一个可用翻译状态，或选未标注');
  return raw;
}
const evidenceIdentity = (stat) => [stat.dev, stat.ino, stat.birthtimeNs].map(String);
function assertEvidence(row, capture = false) {
  const relPath = safeRelative(row.relPath);
  if (row.rootMode !== 'absolute' || !relPath) throw bad('当前复核仅支持合法的绝对库根和相对游戏路径');
  let abs = rootPath(row.root);
  const gameParts = relPath.split('\\');
  const segments = [...gameParts, ...(row.exe ? (safeRelative(row.exe) || '').split('\\') : [])];
  const evidence = capture ? [] : null;
  try {
    if (capture) {
      // Refuse links from the drive through the library root as well as underneath it.
      let current = win32.parse(abs).root;
      for (const part of ['', ...abs.slice(current.length).split('\\').filter(Boolean)]) {
        if (part) current = win32.join(current, part);
        const stat = lstatSync(current, { bigint: true });
        if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('mismatch');
        evidence.push(evidenceIdentity(stat));
      }
    }
    for (const [i, part] of segments.entries()) {
      if (!validPart(part)) throw new Error('invalid');
      abs = win32.join(abs, part);
      const stat = lstatSync(abs, { bigint: capture });
      const isEntry = row.exe && i === segments.length - 1;
      if (stat.isSymbolicLink() || (isEntry ? !stat.isFile() : !stat.isDirectory())) throw new Error('mismatch');
      if (capture) {
        const observed = evidenceIdentity(stat);
        if (isEntry || i === gameParts.length - 1) observed.push(...[stat.ctimeNs, stat.mtimeNs, stat.size].map(String));
        evidence.push(observed);
      }
    }
  } catch { throw new ReviewError('目录或入口不可用、为链接或已变动，请重新扫描后确认。', 409, 'EVIDENCE_CHANGED'); }
  return evidence;
}

const releasePathsSql = 'SELECT lr.path,r.rel_path FROM release r JOIN library_root lr ON lr.id=r.library_root_id';
const absoluteKey = (root, relPath) => canon(win32.join(root, relPath));
function candidateDuplicateReview(row, findMatches, { displayName, rj, rjChoice, tsId, launchRel, exists }) {
  const target = {
    rootId: row.rootId, root: row.root, relPath: row.relPath, name: row.name || dirName(row.relPath),
    titles: [dirName(row.relPath), row.guessName, clean(displayName)].filter(Boolean),
    rjs: [validRj(row.rj), rj].filter(Boolean), engine: row.engine, exe: launchRel || row.exe, sizeBytes: row.bytes,
  };
  const matches = findMatches(target);
  const pathConflict = Boolean(exists || matches.some((match) => match.pathConflict));
  const reviewKey = matches.length ? duplicateReviewKey(target, matches, { id: row.id, rjChoice, tsId }) : null;
  return { matches, reviewKey, pathConflict };
}
const duplicateRequired = () => new ReviewError('有可能重复的候选尚未逐条确认，或预检结果已变化；请重新核对。', 409, 'DUPLICATE_REVIEW_REQUIRED');
function planDecision(db, row, { action, displayName, rjChoice = 'none', tsId = null, mergeWorkId, launchRel = null }, batch, findMatches) {
  if (!row) throw new ReviewError('候选不存在', 404);
  const duplicates = db.prepare('SELECT rel_path FROM scan_candidate WHERE library_root_id=? AND id>?').all(row.rootId, row.id);
  if (row.state !== 'pending' || row.decided || duplicates.some((newer) => canon(newer.rel_path) === canon(row.relPath))) {
    throw new ReviewError('此候选已处理或被更新，请刷新列表', 409);
  }
  if (action === 'skip') return { row, action };
  const issue = acceptReason(row);
  if (issue) throw bad(issue);
  if (!['none','local','dlsite'].includes(rjChoice)) throw bad('番号选择无效');
  const metadata = rjChoice === 'dlsite' && row.dlsiteJson ? reviewedMetadata(JSON.parse(row.dlsiteJson)) : null;
  const rj = rjChoice === 'local' ? validRj(row.rj) : metadata?.rj || null;
  if (rjChoice !== 'none' && !rj) throw bad('选择的番号证据已失效');
  if (displayName !== undefined && (typeof displayName !== 'string' || displayName.trim().length > 200)) throw bad('显示名最多 200 个字符');
  const requestedLaunch = launchRel ? safeRelative(launchRel) : null;
  if (launchRel && !requestedLaunch) throw bad('启动文件路径无效');
  const ts = validateTs(db, tsId);
  const abs = absoluteKey(row.root, row.relPath);
  const exists = batch ? batch.releases.has(abs) : db.prepare(releasePathsSql).all().some((r) => absoluteKey(r.path, r.rel_path) === abs);
  if (!findMatches && exists) throw new ReviewError('该游戏目录已入库，不重复建立版本', 409, 'PATH_EXISTS');
  if (batch?.paths.get(abs) > 1) throw new ReviewError('同一游戏目录在本批次中重复出现', 409, 'PATH_EXISTS');
  if (findMatches && mergeWorkId !== undefined) throw bad('查重确认不会合并作品；可入库后单独操作。');
  const review = findMatches && candidateDuplicateReview(row, findMatches, { displayName, rj, rjChoice, tsId, launchRel: requestedLaunch, exists });
  if (review?.pathConflict) return { row, action, review }; // An occupied directory can only be explicitly skipped.
  const sameWork = !findMatches && rj && db.prepare('SELECT id FROM work WHERE rj_code=?').get(rj);
  if (sameWork && mergeWorkId !== sameWork.id) throw new ReviewError('此 RJ 已有作品。请确认作为该作品的另一个版本入库。', 409, 'MERGE_REQUIRED', { workId: sameWork.id });
  if (!sameWork && mergeWorkId !== undefined) throw new ReviewError('要合并的作品已变动，请重新复核', 409);
  // Launch-file choice: the player picks any file the scanner found in the
  // candidate directory (exe / batch / shortcut); default is the first one.
  const launchFiles = row.structure === 'collection' ? [] : candidateLaunchRows(db, row.id);
  if (!launchFiles.length && row.exe && launchKindOf(row.exe)) launchFiles.push({ relPath: row.exe, kind: launchKindOf(row.exe) });
  let launch = null;
  if (launchFiles.length) {
    if (!requestedLaunch) launch = launchFiles[0];
    else {
      launch = launchFiles.find((entry) => canon(entry.relPath) === canon(requestedLaunch));
      if (!launch) throw bad('所选启动文件不在该候选目录中，或扫描结果已变化；请刷新后重试');
    }
  } else if (launchRel) {
    throw bad('该候选没有识别到启动文件，不能指定启动文件');
  }
  const evidence = assertEvidence(row, Boolean(batch));
  const plan = { row, action, displayName, rjChoice, rj, ts, metadata, sameWork, evidence, launchFiles, launch, review };
  // Continuing after a duplicate warning imports independently; approval is not evidence for binding an ID or applying metadata.
  return review?.matches.length ? { ...plan, rjChoice: 'none', rj: null, metadata: null, sameWork: null } : plan;
}
function applyDecision(db, { row, action, displayName, rjChoice, rj, ts, metadata, sameWork, review, launchFiles = [], launch = null }) {
  const { id } = row;
  if (action === 'skip') {
    db.prepare("UPDATE scan_candidate SET state='skipped' WHERE id=?").run(id);
    db.prepare('INSERT INTO candidate_decision(candidate_id) VALUES (?)').run(id);
    return { state: 'skipped' };
  }
  if (review?.pathConflict) throw new ReviewError('该游戏目录已入库，不重复建立版本；可跳过或取消。', 409, 'PATH_EXISTS');
  let workId = sameWork?.id;
  const contentType = clean(row.gameType, 20) || null;
  if (!sameWork) {
    const jp = clean(metadata?.titleJp) || null;
    const cn = clean(metadata?.titleCnRaw) || null;
    const manual = clean(displayName);
    // The display-name input is language-neutral; never convert a manually entered Japanese name.
    const shown = manual || (cn && t2s(cn)) || (jp && (rj ? `${rj}_${jp}` : jp)) || clean(metadata?.title) || row.name || dirName(row.relPath);
    workId = Number(db.prepare(`INSERT INTO work(rj_code,display_name,title_jp,title_cn_raw,circle,release_date,content_type,locked) VALUES (?,?,?,?,?,?,?,?)`)
      .run(rj, shown, jp, cn, clean(metadata?.circle) || null, /^\d{4}-\d{2}-\d{2}$/.test(metadata?.releaseDate) ? metadata.releaseDate : null, contentType, Number(Boolean(manual))).lastInsertRowid);
    if (metadata) {
      db.prepare('INSERT OR IGNORE INTO meta_cache(rj_code,source,raw_json) VALUES (?,?,?)').run(rj, 'dlsite', JSON.stringify(metadata));
      for (const value of Array.isArray(metadata.tags) ? metadata.tags.slice(0, 100) : []) {
        const tag = clean(value, 100);
        if (!tag) continue;
        db.prepare('INSERT OR IGNORE INTO tag(label) VALUES (?)').run(tag);
        db.prepare('INSERT OR IGNORE INTO work_tag(work_id,tag_id) SELECT ?,id FROM tag WHERE label=?').run(workId, tag);
      }
    }
  }
  const releaseId = Number(db.prepare(`INSERT INTO release(work_id,library_root_id,rel_path,category,engine,size_bytes,exe_rel,translation_status_id,has_fullsave) VALUES (?,?,?,?,?,?,?,?,?)`)
    .run(workId, row.rootId, row.relPath, row.category, row.engine, row.bytes, launch?.relPath ?? null, ts, row.hasFullsave).lastInsertRowid);
  if (launch) db.prepare('INSERT INTO install(release_id,exe_rel) VALUES (?,?)').run(releaseId, launch.relPath);
  const insertLaunch = db.prepare('INSERT INTO release_launch(release_id,rel_path,kind,sort,chosen) VALUES (?,?,?,?,?)');
  launchFiles.forEach((entry, index) => {
    insertLaunch.run(releaseId, entry.relPath, entry.kind ?? launchKindOf(entry.relPath), index,
      Number(canon(entry.relPath) === canon(launch?.relPath ?? '')));
  });
  // 扫描识别到的翻译资源和存档位置随入库复制（只登记路径，不移动文件）。
  const copyTranslation = db.prepare('INSERT OR IGNORE INTO translation(release_id,kind,rel_path) VALUES (?,?,?)');
  for (const entry of db.prepare('SELECT rel_path AS relPath,kind FROM candidate_translation WHERE candidate_id=? ORDER BY sort,rel_path').all(id)) {
    copyTranslation.run(releaseId, entry.kind, entry.relPath);
  }
  const copySave = db.prepare('INSERT OR IGNORE INTO save_location(release_id,kind,path,detected_by) VALUES (?,?,?,?)');
  for (const entry of db.prepare('SELECT kind,path,target FROM candidate_save WHERE candidate_id=? ORDER BY sort,kind,path').all(id)) {
    copySave.run(releaseId, entry.kind, entry.path, 'engine_rule');
  }
  const state = sameWork ? 'merged' : 'accepted';
  const linkedDraft = !review?.matches.length && Number(row.draftId) || null;
  if (linkedDraft && workId) {
    const draft = db.prepare('SELECT id,content_type AS contentType FROM archive_draft WHERE id=?').get(linkedDraft);
    if (draft) {
      if (!db.prepare('SELECT content_type FROM work WHERE id=?').get(workId)?.content_type && draft.contentType) {
        db.prepare('UPDATE work SET content_type=? WHERE id=?').run(draft.contentType, workId);
      }
      db.prepare("UPDATE archive_draft SET work_id=?,status='linked',updated_at=datetime('now','localtime') WHERE id=?")
        .run(workId, linkedDraft);
    }
  }
  db.prepare('UPDATE scan_candidate SET state=? WHERE id=?').run(state, id);
  db.prepare('INSERT INTO candidate_decision(candidate_id,release_id,rj_choice) VALUES (?,?,?)').run(id, releaseId, rjChoice);
  registerImportMetadata(db, releaseId, workId);
  return { state, workId, releaseId };
}

function getCandidate(db, id) {
  return db.prepare(candidatesSql + ' WHERE s.id=?').get(id);
}
export function previewCandidate(db, input = {}) {
  if (!idValue(input.id) || input.action !== 'accept') throw bad('无效的候选或动作');
  return planDecision(db, getCandidate(db, input.id), input, null, createDuplicateIndex(db)).review;
}
export function decideCandidate(db, input = {}, { requireDuplicateReview = false } = {}) {
  const { id, action, duplicateReviewKey: approved } = input;
  if (!idValue(id) || !['accept','skip'].includes(action)) throw bad('无效的候选或动作');
  return transaction(db, () => {
    const findMatches = requireDuplicateReview && action === 'accept' ? createDuplicateIndex(db) : null;
    const plan = planDecision(db, getCandidate(db, id), input, null, findMatches);
    if (plan.review && ((plan.review.matches.length || approved !== undefined) && approved !== plan.review.reviewKey)) throw duplicateRequired();
    return applyDecision(db, plan);
  });
}

// Change the launch file of an already admitted release among its scanned options.
export function editLaunchFile(db, { releaseId, relPath } = {}) {
  if (!idValue(releaseId)) throw bad('版本编号无效');
  const requested = safeRelative(relPath);
  if (!requested) throw bad('请选择一个有效的启动文件');
  return transaction(db, () => {
    const release = db.prepare('SELECT id,exe_rel AS exeRel FROM release WHERE id=?').get(releaseId);
    if (!release) throw new ReviewError('版本不存在或已变动，请刷新列表', 404);
    const option = db.prepare('SELECT rel_path AS relPath,kind FROM release_launch WHERE release_id=?').all(releaseId)
      .find((entry) => canon(entry.relPath) === canon(requested));
    if (!option) throw new ReviewError('该启动文件不在此版本的识别列表中，请重新扫描后再选', 409, 'LAUNCH_NOT_FOUND');
    if (canon(release.exeRel ?? '') === canon(option.relPath)) return { changed: 0, relPath: option.relPath };
    db.prepare("UPDATE release SET exe_rel=?,updated_at=datetime('now','localtime') WHERE id=?").run(option.relPath, releaseId);
    db.prepare(`INSERT INTO install(release_id,exe_rel) VALUES (?,?) ON CONFLICT(release_id) DO UPDATE SET exe_rel=excluded.exe_rel`)
      .run(releaseId, option.relPath);
    db.prepare('UPDATE release_launch SET chosen = CASE WHEN rel_path=? THEN 1 ELSE 0 END WHERE release_id=?')
      .run(option.relPath, releaseId);
    db.prepare("INSERT INTO edit_history(target,target_id,field,old_value,new_value) VALUES ('release',?,'exe_rel',?,?)")
      .run(releaseId, release.exeRel, option.relPath);
    return { changed: 1, relPath: option.relPath };
  });
}

const RELEASE_STATUSES = new Set(['unplayed', 'playing', 'cleared', 'dropped', 'fav', 'tidy']);

// 只改数据库：显示名（简体中文名）与版本状态，都写 edit_history 供撤销。
export function editWorkName(db, { workId, displayName } = {}) {
  if (!idValue(workId)) throw bad('作品编号无效');
  if (typeof displayName !== 'string') throw bad('显示名必须是文本');
  const name = displayName.trim();
  if (name.length < 1 || name.length > 200) throw bad('显示名需要 1–200 个字符');
  if (/[\x00-\x1f\x7f]/u.test(name)) throw bad('显示名不能包含控制字符');
  return transaction(db, () => {
    const work = db.prepare('SELECT id,display_name AS displayName FROM work WHERE id=?').get(workId);
    if (!work) throw new ReviewError('作品不存在或已变动，请刷新列表', 404);
    if (work.displayName === name) return { changed: 0 };
    db.prepare("UPDATE work SET display_name=?,locked=1,updated_at=datetime('now','localtime') WHERE id=?").run(name, workId);
    db.prepare("INSERT INTO edit_history(target,target_id,field,old_value,new_value) VALUES ('work',?,'display_name',?,?)")
      .run(workId, work.displayName, name);
    return { changed: 1 };
  });
}

export function editWorkDisplayName(db, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)
    || !['workId', 'scope', 'name'].every((key) => Object.hasOwn(input, key))
    || Object.keys(input).length !== 3) throw bad('需要作品编号、命名范围和显示名');
  const { workId, scope, name: requestedName } = input;
  if (!idValue(workId)) throw bad('作品编号无效');
  if (scope !== 'cover' && scope !== 'detail') throw bad('命名范围必须是封面或详情');
  let name = null;
  if (requestedName !== null) {
    if (typeof requestedName !== 'string' || /[\x00-\x1f\x7f-\x9f\u2028\u2029]|[\ud800-\udfff]/u.test(requestedName)) {
      throw bad('显示名必须为不含控制字符的单行文本，或用 null 清除');
    }
    name = requestedName.trim();
    if (!name || name.length > 200) throw bad('显示名需要 1–200 个字符');
  }
  const field = scope === 'cover' ? 'manual_cover_name' : 'manual_detail_name';
  return transaction(db, () => {
    const work = db.prepare(`SELECT ${field} AS name FROM work WHERE id=?`).get(workId);
    if (!work) throw new ReviewError('作品不存在或已变动，请刷新列表', 404);
    const changed = Number(work.name !== name);
    if (changed) {
      db.prepare(`UPDATE work SET ${field}=?,updated_at=datetime('now','localtime') WHERE id=?`).run(name, workId);
      db.prepare("INSERT INTO edit_history(target,target_id,field,old_value,new_value) VALUES ('work',?,?,?,?)")
        .run(workId, field, work.name, name);
    }
    return { changed, workId, scope, name };
  });
}

export function editWorkFlags(db, { workId, favorite, rating, manualOrder } = {}) {
  if (!idValue(workId)) throw bad('作品编号无效');
  const updates = [];
  if (favorite !== undefined) {
    if (![0, 1, false, true].includes(favorite)) throw bad('收藏状态无效');
    updates.push({ field: 'favorite', value: favorite ? 1 : 0 });
  }
  if (rating !== undefined) {
    if (rating === null || rating === '') updates.push({ field: 'rating', value: null });
    else {
      const value = Number(rating);
      if (!Number.isInteger(value) || value < 1 || value > 5) throw bad('评分必须是 1–5 或留空');
      updates.push({ field: 'rating', value });
    }
  }
  if (manualOrder !== undefined) {
    const value = Number(manualOrder);
    if (!Number.isInteger(value) || value < 0) throw bad('手动顺序必须是非负整数');
    updates.push({ field: 'manual_order', value });
  }
  if (!updates.length) throw bad('没有可保存的收藏/评分/顺序变更');
  return transaction(db, () => {
    const work = db.prepare('SELECT id,favorite,rating,manual_order AS manualOrder FROM work WHERE id=?').get(workId);
    if (!work) throw new ReviewError('作品不存在或已变动，请刷新列表', 404);
    let changed = 0;
    for (const update of updates) {
      const oldValue = update.field === 'favorite' ? work.favorite
        : update.field === 'rating' ? work.rating : work.manualOrder;
      if ((oldValue ?? null) === (update.value ?? null)) continue;
      db.prepare(`UPDATE work SET ${update.field}=?,updated_at=datetime('now','localtime') WHERE id=?`)
        .run(update.value, workId);
      db.prepare("INSERT INTO edit_history(target,target_id,field,old_value,new_value) VALUES ('work',?,?,?,?)")
        .run(workId, update.field, oldValue == null ? null : String(oldValue), update.value == null ? null : String(update.value));
      changed += 1;
    }
    if ((favorite === false || favorite === 0) && hasFavoriteFolders(db)) {
      db.prepare('DELETE FROM favorite_folder_work WHERE work_id=?').run(workId);
    }
    return { changed };
  });
}

function favoriteFolderName(value) {
  if (typeof value !== 'string' || /[\x00-\x1f\x7f-\x9f]/u.test(value)) throw bad('收藏夹名称必须为不含控制字符的文本');
  const name = value.trim();
  if (!name || name.length > 40) throw bad('收藏夹名称需要 1–40 个字符');
  if (name === '默认收藏夹') throw bad('「默认收藏夹」是保留名称');
  return name;
}

export function editFavoriteFolders(db, { action, folderId, workId, name, confirm } = {}) {
  if (!['create', 'rename', 'delete', 'add', 'remove'].includes(action)) throw bad('无效的收藏夹操作');
  if (action !== 'create' && !idValue(folderId)) throw bad('收藏夹编号无效');
  if (['add', 'remove'].includes(action) && !idValue(workId)) throw bad('作品编号无效');
  if (action === 'delete' && confirm !== true) throw bad('删除收藏夹需要明确确认');
  const label = ['create', 'rename'].includes(action) ? favoriteFolderName(name) : null;
  return transaction(db, () => {
    if (!hasFavoriteFolders(db)) throw new ReviewError('当前实例不支持收藏夹', 404, 'FAVORITE_FOLDERS_UNAVAILABLE');
    if (action !== 'create' && !db.prepare('SELECT 1 FROM favorite_folder WHERE id=?').get(folderId)) {
      throw new ReviewError('收藏夹不存在或已删除，请刷新列表', 404, 'FAVORITE_FOLDER_NOT_FOUND');
    }
    if (label !== null) {
      const existing = db.prepare('SELECT id FROM favorite_folder WHERE name=?').get(label);
      if (existing && existing.id !== (action === 'create' ? undefined : folderId)) {
        throw new ReviewError('已有同名收藏夹', 409, 'FAVORITE_FOLDER_NAME_EXISTS');
      }
    }
    if (action === 'create') {
      const row = db.prepare('INSERT INTO favorite_folder(name) VALUES (?)').run(label);
      return { changed: 1, folderId: Number(row.lastInsertRowid) };
    }
    let result;
    if (action === 'rename') {
      result = db.prepare('UPDATE favorite_folder SET name=? WHERE id=? AND name COLLATE BINARY<>?').run(label, folderId, label);
    } else if (action === 'delete') {
      result = db.prepare('DELETE FROM favorite_folder WHERE id=?').run(folderId);
    } else if (action === 'add') {
      const work = db.prepare(`SELECT w.favorite,EXISTS (
        SELECT 1 FROM release r JOIN library_root lr ON lr.id=r.library_root_id WHERE r.work_id=w.id
          AND NOT EXISTS (SELECT 1 FROM release_trash t WHERE t.release_id=r.id AND t.restored_at IS NULL)
      ) AS hasVisibleRelease FROM work w WHERE w.id=?`).get(workId);
      if (!work) throw new ReviewError('作品不存在或已变动，请刷新列表', 404, 'FAVORITE_WORK_NOT_FOUND');
      if (work.favorite !== 1 || !work.hasVisibleRelease) {
        throw new ReviewError('只能添加已收藏且有可见版本的作品', 409, 'FAVORITE_WORK_NOT_VISIBLE');
      }
      result = db.prepare(`INSERT INTO favorite_folder_work(folder_id,work_id) VALUES (?,?)
        ON CONFLICT(folder_id,work_id) DO NOTHING`).run(folderId, workId);
    } else {
      // Removing an obsolete membership is harmless even if the work is no longer visible.
      result = db.prepare('DELETE FROM favorite_folder_work WHERE folder_id=? AND work_id=?').run(folderId, workId);
    }
    return { changed: result.changes, folderId };
  });
}

// 手动排序：按传入的作品顺序写入 manual_order（1..N）。
export function reorderWorks(db, { workIds } = {}) {
  if (!Array.isArray(workIds) || !workIds.length || workIds.length > 5000) throw bad('手动排序列表无效');
  const ids = workIds.map((id) => Number(id));
  if (ids.some((id) => !Number.isInteger(id) || id <= 0) || new Set(ids).size !== ids.length) throw bad('手动排序列表包含无效或重复的作品编号');
  return transaction(db, () => {
    const placeholders = ids.map(() => '?').join(',');
    const existing = db.prepare(`SELECT id FROM work WHERE id IN (${placeholders})`).all(...ids);
    if (existing.length !== ids.length) throw new ReviewError('手动排序列表包含不存在的作品，请刷新后重试', 409);
    const update = db.prepare("UPDATE work SET manual_order=?,updated_at=datetime('now','localtime') WHERE id=?");
    ids.forEach((id, index) => update.run(index + 1, id));
    return { changed: ids.length };
  });
}

export function editReleaseLaunchConfig(db, { releaseId, launchArgs, launchWorkdir } = {}) {
  if (!idValue(releaseId)) throw bad('版本编号无效');
  const updates = [];
  if (launchArgs !== undefined) {
    const value = typeof launchArgs === 'string' ? launchArgs.trim() : '';
    if (value.length > 1000) throw bad('启动参数最多 1000 个字符');
    if (/[\x00-\x1f\x7f]/u.test(value)) throw bad('启动参数不能包含控制字符');
    updates.push({ field: 'launch_args', value: value || null });
  }
  if (launchWorkdir !== undefined) {
    const value = typeof launchWorkdir === 'string' ? launchWorkdir.trim() : '';
    if (value.length > 300) throw bad('工作目录最多 300 个字符');
    const relative = value ? safeRelative(value) : null;
    if (value && !relative) throw bad('工作目录必须是版本目录内的相对路径');
    updates.push({ field: 'launch_workdir_rel', value: relative });
  }
  if (!updates.length) throw bad('没有可保存的启动配置');
  return transaction(db, () => {
    const release = db.prepare('SELECT id,launch_args AS launchArgs,launch_workdir_rel AS launchWorkdir FROM release WHERE id=?').get(releaseId);
    if (!release) throw new ReviewError('版本不存在或已变动，请刷新列表', 404);
    let changed = 0;
    for (const update of updates) {
      const oldValue = update.field === 'launch_args' ? release.launchArgs : release.launchWorkdir;
      if ((oldValue ?? null) === (update.value ?? null)) continue;
      db.prepare(`UPDATE release SET ${update.field}=?,updated_at=datetime('now','localtime') WHERE id=?`)
        .run(update.value, releaseId);
      db.prepare("INSERT INTO edit_history(target,target_id,field,old_value,new_value) VALUES ('release',?,?,?,?)")
        .run(releaseId, update.field, oldValue ?? null, update.value ?? null);
      changed += 1;
    }
    return { changed };
  });
}

const CONTENT_TYPES = new Set(['RPG', 'ADV', 'ACT', 'SLG', 'OTHER']);

export function setCandidateGameType(db, { candidateId, gameType } = {}) {
  if (!idValue(candidateId)) throw bad('候选编号无效');
  const value = gameType == null || gameType === '' ? null : String(gameType).toUpperCase();
  if (value && !CONTENT_TYPES.has(value)) throw bad('游戏类型无效');
  return transaction(db, () => {
    const row = db.prepare('SELECT candidate_id FROM candidate_detail WHERE candidate_id=?').get(candidateId);
    if (!row) throw new ReviewError('候选详情不存在，请刷新后重试', 404);
    db.prepare('UPDATE candidate_detail SET game_type=? WHERE candidate_id=?').run(value, candidateId);
    return { candidateId, gameType: value };
  });
}

export function setCandidateDraft(db, { candidateId, draftId } = {}) {
  if (!idValue(candidateId)) throw bad('候选编号无效');
  const value = draftId == null || draftId === '' ? null : Number(draftId);
  if (value !== null && (!Number.isSafeInteger(value) || value <= 0)) throw bad('草稿编号无效');
  return transaction(db, () => {
    const row = db.prepare('SELECT candidate_id FROM candidate_detail WHERE candidate_id=?').get(candidateId);
    if (!row) throw new ReviewError('候选详情不存在，请刷新后重试', 404);
    if (value !== null && !db.prepare('SELECT id FROM archive_draft WHERE id=?').get(value)) {
      throw new ReviewError('归档草稿不存在', 404, 'DRAFT_NOT_FOUND');
    }
    db.prepare('UPDATE candidate_detail SET draft_id=? WHERE candidate_id=?').run(value, candidateId);
    return { candidateId, draftId: value };
  });
}

export function editWorkContentType(db, { workId, contentType } = {}) {
  if (!idValue(workId)) throw bad('作品编号无效');
  const value = contentType == null || contentType === '' ? null : String(contentType).toUpperCase();
  if (value && !CONTENT_TYPES.has(value)) throw bad('游戏类型无效');
  return transaction(db, () => {
    const row = db.prepare('SELECT content_type AS contentType FROM work WHERE id=?').get(workId);
    if (!row) throw new ReviewError('作品不存在或已变动，请刷新列表', 404);
    if ((row.contentType ?? null) === value) return { changed: 0 };
    db.prepare("UPDATE work SET content_type=?,updated_at=datetime('now','localtime') WHERE id=?").run(value, workId);
    db.prepare("INSERT INTO edit_history(target,target_id,field,old_value,new_value) VALUES ('work',?,'content_type',?,?)")
      .run(workId, row.contentType ?? null, value);
    return { changed: 1 };
  });
}

export function editReleaseStatus(db, { releaseId, status } = {}) {
  if (!idValue(releaseId)) throw bad('版本编号无效');
  if (!RELEASE_STATUSES.has(status)) throw bad('请选择有效的版本状态');
  return transaction(db, () => {
    const release = db.prepare('SELECT id,status FROM release WHERE id=?').get(releaseId);
    if (!release) throw new ReviewError('版本不存在或已变动，请刷新列表', 404);
    if (release.status === status) return { changed: 0 };
    db.prepare("UPDATE release SET status=?,updated_at=datetime('now','localtime') WHERE id=?").run(status, releaseId);
    db.prepare("INSERT INTO edit_history(target,target_id,field,old_value,new_value) VALUES ('release',?,'status',?,?)")
      .run(releaseId, release.status, status);
    return { changed: 1 };
  });
}

export function editWorkAlias(db, { workId, alias } = {}) {
  if (!idValue(workId)) throw bad('作品编号无效');
  if (typeof alias !== 'string') throw bad('别名必须是文本');
  const value = alias.trim();
  if (value.length > 500) throw bad('别名最多 500 个字符');
  if (/[\x00-\x1f\x7f]/u.test(value)) throw bad('别名不能包含控制字符');
  return transaction(db, () => {
    const work = db.prepare('SELECT id,alias FROM work WHERE id=?').get(workId);
    if (!work) throw new ReviewError('作品不存在或已变动，请刷新列表', 404);
    const next = value || null;
    if ((work.alias ?? null) === next) return { changed: 0 };
    db.prepare("UPDATE work SET alias=?,updated_at=datetime('now','localtime') WHERE id=?").run(next, workId);
    db.prepare("INSERT INTO edit_history(target,target_id,field,old_value,new_value) VALUES ('work',?,'alias',?,?)")
      .run(workId, work.alias, next);
    return { changed: 1 };
  });
}

export function editReleaseLocale(db, { releaseId, locale } = {}) {
  if (!idValue(releaseId)) throw bad('版本编号无效');
  const choices = new Set(['none', 'ja-JP', 'zh-CN']);
  if (!choices.has(locale)) throw bad('区域选择无效');
  return transaction(db, () => {
    const release = db.prepare('SELECT id FROM release WHERE id=?').get(releaseId);
    if (!release) throw new ReviewError('版本不存在或已变动，请刷新列表', 404);
    const current = db.prepare('SELECT locale FROM install WHERE release_id=?').get(releaseId)?.locale ?? 'none';
    if (current === locale) return { changed: 0 };
    db.prepare(`INSERT INTO install(release_id,locale) VALUES (?,?) ON CONFLICT(release_id) DO UPDATE SET locale=excluded.locale`)
      .run(releaseId, locale);
    db.prepare("INSERT INTO edit_history(target,target_id,field,old_value,new_value) VALUES ('release',?,'locale',?,?)")
      .run(releaseId, current, locale);
    return { changed: 1 };
  });
}

export function listMigrations(db, { limit = 100 } = {}) {
  const size = Number.isSafeInteger(limit) && limit > 0 && limit <= 500 ? limit : 100;
  return db.prepare(`SELECT id,op,target,from_path AS fromPath,to_path AS toPath,backup_ref AS backupRef,ok,detail,created_at AS createdAt
    FROM migration_log ORDER BY id DESC LIMIT ?`).all(size).map((row) => {
    let detail = null;
    try { detail = row.detail ? JSON.parse(row.detail) : null; } catch { detail = null; }
    return { ...row, ok: Boolean(row.ok), detail };
  });
}

const TAG_KINDS = new Set(['content', 'meta', 'custom']);
const ROOT_MODES = new Set(['absolute', 'relative']);
const cleanLabel = (value, max, field) => {
  if (typeof value !== 'string') throw bad(`${field}必须是文本`);
  const label = value.trim();
  if (!label || label.length > max || /[\x00-\x1f\x7f]/u.test(label)) throw bad(`${field}需要 1–${max} 个字符且不能含控制字符`);
  return label;
};

// 标签集维护与批量打标：只动数据库关系，可撤销记录写在 edit_history。
export function editTags(db, { action, id, label, kind } = {}) {
  if (!['save', 'delete'].includes(action)) throw bad('无效的标签操作');
  return transaction(db, () => {
    if (action === 'delete') {
      if (!idValue(id)) throw bad('标签编号无效');
      const tag = db.prepare('SELECT id,label,is_builtin AS isBuiltin FROM tag WHERE id=?').get(id);
      if (!tag) throw new ReviewError('标签不存在或已变动，请刷新列表', 404);
      if (tag.isBuiltin) throw bad('内置标签不能删除；可改名或留给以后隐藏');
      const detached = db.prepare('SELECT count(*) AS count FROM work_tag WHERE tag_id=?').get(id).count;
      db.prepare('DELETE FROM work_tag WHERE tag_id=?').run(id);
      db.prepare('DELETE FROM tag WHERE id=?').run(id);
      return { changed: 1, detached };
    }
    if (id !== undefined && !idValue(id)) throw bad('标签编号无效');
    const name = cleanLabel(label, 40, '标签名');
    const tagKind = kind === undefined ? 'custom' : kind;
    if (!TAG_KINDS.has(tagKind)) throw bad('标签类型无效');
    if (id !== undefined) {
      const tag = db.prepare('SELECT id,label,kind FROM tag WHERE id=?').get(id);
      if (!tag) throw new ReviewError('标签不存在或已变动，请刷新列表', 404);
      if (tag.label === name && tag.kind === tagKind) return { changed: 0, id };
    }
    if (db.prepare('SELECT id FROM tag WHERE label=? COLLATE NOCASE').get(name)) throw new ReviewError('标签名称已存在', 409, 'TAG_EXISTS');
    if (id === undefined) {
      const newId = Number(db.prepare('INSERT INTO tag(label,kind,is_builtin) VALUES (?,?,0)').run(name, tagKind).lastInsertRowid);
      return { id: newId };
    }
    db.prepare('UPDATE tag SET label=?,kind=? WHERE id=?').run(name, tagKind, id);
    return { changed: 1, id };
  });
}

function tagLabelList(value, field) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 50) throw bad(`${field}必须是数组且不超过 50 项`);
  return [...new Set(value.map((item) => cleanLabel(item, 40, field)))];
}

// 给 1–5000 个作品批量添加/移除标签（缺失标签自动建为自定义标签）。
export function editWorkTags(db, { workIds, add = [], remove = [] } = {}) {
  if (!Array.isArray(workIds) || workIds.length < 1 || workIds.length > 5000 || workIds.some((id) => !idValue(id))) {
    throw bad('请选择 1–5000 个作品');
  }
  const ids = [...new Set(workIds)];
  const addLabels = tagLabelList(add, '新增标签');
  const removeLabels = tagLabelList(remove, '移除标签');
  if (!addLabels.length && !removeLabels.length) throw bad('请至少提供一个要添加或移除的标签');
  return transaction(db, () => {
    for (const workId of ids) {
      if (!db.prepare('SELECT 1 FROM work WHERE id=?').get(workId)) throw new ReviewError('所选作品已变动，请刷新后重试', 409, 'WORK_CHANGED');
    }
    const tagId = (label) => {
      const existing = db.prepare('SELECT id FROM tag WHERE label=? COLLATE NOCASE').get(label);
      if (existing) return existing.id;
      return Number(db.prepare("INSERT INTO tag(label,kind,is_builtin) VALUES (?,'custom',0)").run(label).lastInsertRowid);
    };
    const addIds = addLabels.map(tagId);
    const removeIds = removeLabels.map((label) => db.prepare('SELECT id FROM tag WHERE label=? COLLATE NOCASE').get(label)?.id).filter((id) => id != null);
    let changedWorks = 0;
    let added = 0;
    let removed = 0;
    const labelsOf = (workId) => db.prepare('SELECT t.label FROM work_tag wt JOIN tag t ON t.id=wt.tag_id WHERE wt.work_id=? ORDER BY t.label').all(workId).map((row) => row.label);
    for (const workId of ids) {
      const before = labelsOf(workId);
      for (const id of addIds) added += db.prepare('INSERT OR IGNORE INTO work_tag(work_id,tag_id) VALUES (?,?)').run(workId, id).changes;
      for (const id of removeIds) removed += db.prepare('DELETE FROM work_tag WHERE work_id=? AND tag_id=?').run(workId, id).changes;
      const after = labelsOf(workId);
      if (before.join('\n') !== after.join('\n')) {
        changedWorks++;
        db.prepare("INSERT INTO edit_history(target,target_id,field,old_value,new_value) VALUES ('work',?,'tags',?,?)")
          .run(workId, before.join(','), after.join(','));
      }
    }
    return { changed: changedWorks, added, removed };
  });
}

// 库根管理：添加/改配置/停用/删除（有版本或候选的库根不允许删除或改路径）。
export function editLibraryRoot(db, { action, id, label, path, mode, scanEnabled, isDefault } = {}) {
  if (!['save', 'delete'].includes(action)) throw bad('无效的库根操作');
  return transaction(db, () => {
    if (action === 'delete') {
      if (!idValue(id)) throw bad('库根编号无效');
      const root = db.prepare('SELECT id FROM library_root WHERE id=?').get(id);
      if (!root) throw new ReviewError('库根不存在或已变动，请刷新列表', 404);
      const releases = db.prepare('SELECT count(*) AS count FROM release WHERE library_root_id=?').get(id).count;
      const candidates = db.prepare('SELECT count(*) AS count FROM scan_candidate WHERE library_root_id=?').get(id).count;
      if (releases || candidates) throw new ReviewError('该库根下还有版本或候选，不能删除；可先停用扫描', 409, 'ROOT_IN_USE');
      db.prepare('DELETE FROM library_root WHERE id=?').run(id);
      return { changed: 1 };
    }
    const rootLabel = label === undefined ? null : cleanLabel(label, 60, '库根名称');
    if (mode !== undefined && !ROOT_MODES.has(mode)) throw bad('库根路径模式无效');
    if (scanEnabled !== undefined && typeof scanEnabled !== 'boolean') throw bad('扫描开关必须是布尔值');
    if (isDefault !== undefined && typeof isDefault !== 'boolean') throw bad('默认库根标记必须是布尔值');
    const normalizedPath = path === undefined ? null : rootPath(path);
    const duplicate = (candidatePath, ownId) => db.prepare('SELECT id,path FROM library_root').all()
      .some((row) => canon(row.path) === canon(candidatePath) && row.id !== ownId);
    if (id === undefined) {
      if (!normalizedPath) throw bad('新增库根需要绝对路径');
      if (duplicate(normalizedPath, undefined)) throw new ReviewError('该路径已经是一个库根', 409, 'ROOT_EXISTS');
      const rootId = Number(db.prepare('INSERT INTO library_root(label,path,mode,scan_enabled,is_default) VALUES (?,?,?,?,?)')
        .run(rootLabel ?? normalizedPath, normalizedPath, mode ?? 'absolute', scanEnabled === false ? 0 : 1, isDefault ? 1 : 0).lastInsertRowid);
      if (isDefault) db.prepare('UPDATE library_root SET is_default=0 WHERE id<>?').run(rootId);
      return { id: rootId };
    }
    if (!idValue(id)) throw bad('库根编号无效');
    const root = db.prepare('SELECT id,path FROM library_root WHERE id=?').get(id);
    if (!root) throw new ReviewError('库根不存在或已变动，请刷新列表', 404);
    const inUse = normalizedPath && canon(normalizedPath) !== canon(root.path)
      && (db.prepare('SELECT count(*) AS count FROM release WHERE library_root_id=?').get(id).count
        || db.prepare('SELECT count(*) AS count FROM scan_candidate WHERE library_root_id=?').get(id).count);
    if (inUse) throw new ReviewError('该库根下已有版本或候选，不能直接改路径；请先处理数据或新建库根', 409, 'ROOT_PATH_IN_USE');
    if (normalizedPath && duplicate(normalizedPath, id)) throw new ReviewError('该路径已经是一个库根', 409, 'ROOT_EXISTS');
    if (rootLabel !== null) db.prepare('UPDATE library_root SET label=? WHERE id=?').run(rootLabel, id);
    if (normalizedPath) db.prepare('UPDATE library_root SET path=? WHERE id=?').run(normalizedPath, id);
    if (mode !== undefined) db.prepare('UPDATE library_root SET mode=? WHERE id=?').run(mode, id);
    if (scanEnabled !== undefined) db.prepare('UPDATE library_root SET scan_enabled=? WHERE id=?').run(scanEnabled ? 1 : 0, id);
    if (isDefault !== undefined) {
      db.prepare('UPDATE library_root SET is_default=? WHERE id=?').run(isDefault ? 1 : 0, id);
      if (isDefault) db.prepare('UPDATE library_root SET is_default=0 WHERE id<>?').run(id);
    }
    return { changed: 1 };
  });
}

const batchKeys = new WeakMap();
const batchCandidateSql = candidatesSql.replace(' FROM scan_candidate', ',s.confidence,s.batch_id,cd.candidate_id AS decided FROM scan_candidate')
  + ' LEFT JOIN candidate_decision cd ON cd.candidate_id=s.id WHERE s.id=?';
function batchInput(input) {
  const { ids, action } = input ?? {};
  if (!['accept','skip'].includes(action)) throw bad('无效的批量复核动作');
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > 25) throw bad('请选择 1–25 个候选');
  const selected = [...ids];
  if (selected.some((id) => !idValue(id)) || new Set(selected).size !== selected.length) throw bad('候选编号必须有效且不能重复');
  return { ids: selected, action };
}

function planBatch(db, { ids, action }, requireDuplicateReview) {
  const findMatches = requireDuplicateReview && action === 'accept' ? createDuplicateIndex(db) : null;
  const get = db.prepare(batchCandidateSql);
  const candidates = ids.map((id) => get.get(id));
  const paths = new Map();
  const releases = new Set();
  if (action === 'accept') {
    for (const row of candidates) {
      if (!row) continue;
      const key = absoluteKey(row.root, row.relPath);
      paths.set(key, (paths.get(key) ?? 0) + 1);
    }
    for (const row of db.prepare(releasePathsSql).all()) releases.add(absoluteKey(row.path, row.rel_path));
  }
  const plans = [];
  const rows = candidates.map((row, i) => {
    const view = { id: ids[i], name: row ? row.name || dirName(row.relPath) : null,
      relPath: row?.relPath ?? null, root: row?.root ?? null, action };
    try {
      const plan = planDecision(db, row, { action }, { paths, releases }, findMatches);
      plans.push(plan);
      return { ...view, ok: true, ...plan.review };
    } catch (error) {
      if (!(error instanceof ReviewError)) throw error;
      return { ...view, ok: false, error: error.message };
    }
  });
  return { rows, plans };
}

// Bind the exact ordered selection, action, and observed state without persisting previews.
function batchSignature(key, action, plans) {
  return createHmac('sha256', key).update(JSON.stringify([action, plans.map(({ row, evidence, review }) => [row, evidence, review])])).digest();
}
export function previewBatch(db, input, { requireDuplicateReview = false } = {}) {
  const { ids, action } = batchInput(input);
  const { rows, plans } = planBatch(db, { ids, action }, requireDuplicateReview);
  if (plans.length !== ids.length) return { rows, receipt: null, canCommit: false };
  if (!batchKeys.has(db)) batchKeys.set(db, randomBytes(32));
  const receipt = batchSignature(batchKeys.get(db), action, plans).toString('hex');
  return { rows, receipt, canCommit: true };
}
function approvedBatchPlans(plans, choices = []) {
  if (!Array.isArray(choices) || choices.length > plans.length) throw bad('逐条确认参数无效');
  const byId = new Map();
  for (const entry of choices) {
    if (!idValue(entry?.id) || byId.has(entry.id) || !['import', 'skip'].includes(entry.choice) || typeof entry.reviewKey !== 'string') throw bad('逐条确认参数无效');
    byId.set(entry.id, entry);
  }
  const approved = plans.map((plan) => {
    const choice = byId.get(plan.row.id);
    byId.delete(plan.row.id);
    if (!plan.review?.matches.length && !plan.review?.pathConflict) {
      if (choice) throw duplicateRequired();
      return plan;
    }
    if (!choice || choice.reviewKey !== plan.review.reviewKey) throw duplicateRequired();
    if (choice.choice === 'skip') return { row: plan.row, action: 'skip' };
    if (plan.review.pathConflict) throw new ReviewError('该游戏目录已入库；请跳过或取消，不重复建立版本。', 409, 'PATH_EXISTS');
    return plan;
  });
  if (byId.size) throw bad('逐条确认包含未选中的候选');
  return approved;
}
export function commitBatch(db, input, { includeImportMetadataIds = false, requireDuplicateReview = false } = {}) {
  const { ids, action } = batchInput(input);
  const receipt = input?.receipt;
  if (typeof receipt !== 'string' || receipt.length !== 64 || !/^[0-9a-f]{64}$/.test(receipt)) throw bad('请先预览本次批量复核');
  return transaction(db, () => {
    const { plans } = planBatch(db, { ids, action }, requireDuplicateReview);
    const key = batchKeys.get(db);
    if (!key || plans.length !== ids.length || !timingSafeEqual(Buffer.from(receipt, 'hex'), batchSignature(key, action, plans))) {
      throw new ReviewError('预览已失效；请重新预览。未应用本次批量复核。', 409, 'BATCH_STALE');
    }
    const approved = requireDuplicateReview && action === 'accept' ? approvedBatchPlans(plans, input.duplicateDecisions) : plans;
    const importMetadataReleaseIds = [];
    for (const plan of approved) {
      const { releaseId } = applyDecision(db, plan);
      if (releaseId) importMetadataReleaseIds.push(releaseId);
    }
    return { changed: approved.length, ...(includeImportMetadataIds && { importMetadataReleaseIds }) };
  });
}

function setTranslation(db, row, tsId) {
  if (row.tsId === tsId) return 0;
  db.prepare("UPDATE release SET translation_status_id=?,updated_at=datetime('now','localtime') WHERE id=?").run(tsId, row.id);
  db.prepare("INSERT INTO edit_history(target,target_id,field,old_value,new_value) VALUES ('release',?,'translation_status_id',?,?)")
    .run(row.id, row.tsId === null ? null : String(row.tsId), tsId === null ? null : String(tsId));
  return 1;
}
export function editTranslations(db, { ids, tsId } = {}) {
  if (!Array.isArray(ids) || !ids.length || ids.length > 5000 || ids.some((id) => !idValue(id))) throw bad('请选择 1–5000 个入库版本');
  return transaction(db, () => {
    const ts = validateTs(db, tsId);
    let changed = 0;
    const get = db.prepare('SELECT id,translation_status_id AS tsId FROM release WHERE id=?');
    for (const id of new Set(ids)) {
      const row = get.get(id);
      if (!row) throw new ReviewError('所选版本已变动；未应用本次编辑', 409);
      changed += setTranslation(db, row, ts);
    }
    return { changed };
  });
}
export function editOptions(db, { action, id, label, sort, visible, replacementId } = {}) {
  if (!['save','delete'].includes(action) || (id !== undefined && !idValue(id))) throw bad('无效的状态选项或动作');
  return transaction(db, () => {
    if (id !== undefined && !db.prepare('SELECT 1 FROM ts_option WHERE id=?').get(id)) throw new ReviewError('状态选项已变化，请刷新', 409);
    if (action === 'delete') {
      if (id === undefined || replacementId === id) throw bad('请选择另一个状态，或将已用条目设为未标注');
      const next = validateTs(db, replacementId);
      const rows = db.prepare('SELECT id,translation_status_id AS tsId FROM release WHERE translation_status_id=?').all(id);
      for (const row of rows) setTranslation(db, row, next);
      db.prepare('DELETE FROM ts_option WHERE id=?').run(id);
      return { changed: rows.length };
    }
    if (typeof label !== 'string' || !label.trim() || label.trim().length > 40 || /[\x00-\x1f]/u.test(label)
      || !Number.isSafeInteger(sort) || Math.abs(sort) > 10000 || typeof visible !== 'boolean') throw bad('请填写有效的状态名称、顺序和可见性');
    const name = t2s(label.trim().normalize('NFKC'));
    if (name === '未标注') throw bad('未标注是系统空值，不是自定义选项');
    const other = db.prepare('SELECT id FROM ts_option WHERE label=? COLLATE NOCASE').get(name);
    if (other && other.id !== id) throw new ReviewError('状态名称已存在', 409);
    if (id === undefined) return { id: Number(db.prepare('INSERT INTO ts_option(label,sort,visible) VALUES (?,?,?)').run(name, sort, Number(visible)).lastInsertRowid) };
    db.prepare('UPDATE ts_option SET label=?,sort=?,visible=? WHERE id=?').run(name, sort, Number(visible), id);
    return { id };
  });
}
