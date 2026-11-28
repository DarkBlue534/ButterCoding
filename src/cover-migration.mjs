// cover-migration.mjs —— 把游戏目录里已有的封面图片迁移进 <库根>\_封面\（A-2）
// 用法: node src/cover-migration.mjs --db <独立.db> [--release <id>] [--execute]
//
// 安全约定：默认 dry-run 只读扫描；--execute 只复制/校验图片后用 cover.saveCover 原子写入，
// 不删除/不移动游戏目录里的原图片；已有自定义封面（cover_source='custom'）默认跳过。
import { existsSync, lstatSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, extname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { detectImageType, saveCover } from './cover.mjs';
import { openLibrary } from './review-store.mjs';

export const MAX_COVER_FILE = 5 * 1024 * 1024;
const IMAGE_EXT = /\.(jpe?g|png|webp)$/i;
const COVER_NAME = /^(?:cover|folder|封面|thumb|thumbnail|poster|box|front|package|art|main|keyvisual|カバー|パッケージ|ジャケット|表紙)(?:[\s_\-—.–.].*)?$/i;
const BAD_COVER_NAME = /^(?:thumbnail|thumb_|main_menu|screenshot|360截图|icon|logo|title|立ち絵|character|char_|chara|tachie|face|avatar|\$)/i;
const TITLE_PUNCT = /[\\/:*?"<>|\s_\-—–]/g;
const normalize = (value) => String(value || '').toLowerCase().replace(TITLE_PUNCT, '');

export class CoverMigrationError extends Error {
  constructor(message, code = 'COVER_MIGRATION_FATAL') {
    super(message);
    this.name = 'CoverMigrationError';
    this.code = code;
  }
}
const fail = (message, code) => { throw new CoverMigrationError(message, code); };

function candidateScore(file, release) {
  const stem = basename(file, extname(file));
  const normalized = normalize(stem);
  let score = 0;
  if (COVER_NAME.test(stem)) score += 100;
  for (const [label, weight] of [[release.titleJp, 60], [release.displayName, 50], [release.rj, 40]]) {
    const needle = normalize(label);
    if (needle.length >= 2 && normalized.includes(needle)) score += weight;
  }
  return score;
}

const SKIP_DIRS = new Set(['_封面', 'node_modules', '.git', 'save', 'saves', 'savedata', '存档', '全cg存档']);
const COVER_DIR_RE = /^(?:img|image|images|picture|pictures|pic|graphics|gfx|cover|covers|title|titles|package|banner|banners|menu|system|ui|cg)(?:\d+)?$/i;
const isCoverDir = (name) => COVER_DIR_RE.test(name);

// Collect cover-looking images from the top levels only; only descend into likely cover/media directories.
function collectImages(gameDir, depth, fileSystem, budget) {
  const found = [];
  const walk = (dir, remaining, allowWww) => {
    if (budget.dirs <= 0 || budget.entries <= 0) return;
    let dirents;
    try { dirents = fileSystem.readdir(dir, { withFileTypes: true }); } catch { return; }
    budget.dirs -= 1;
    for (const dirent of dirents) {
      if (budget.entries <= 0) return;
      if (dirent.isSymbolicLink()) continue;
      if (dirent.isFile()) {
        budget.entries -= 1;
        if (!IMAGE_EXT.test(dirent.name)) continue;
        found.push(join(dir, dirent.name));
        continue;
      }
      if (!dirent.isDirectory() || remaining <= 0) continue;
      const lower = dirent.name.toLowerCase();
      if (SKIP_DIRS.has(lower)) continue;
      if (allowWww && lower === 'www') { walk(join(dir, dirent.name), remaining - 1, false); continue; }
      if (isCoverDir(lower)) walk(join(dir, dirent.name), remaining - 1, false);
    }
  };
  walk(gameDir, depth, true);
  return found;
}

export function planCoverMigration(db, { releaseIds = null, depth = 2, fileSystem = { readdir: readdirSync, stat: statSync, lstat: lstatSync } } = {}) {
  let releases;
  try {
    releases = db.prepare(`SELECT r.id AS releaseId,w.id AS workId,w.display_name AS displayName,w.rj_code AS rj,
        w.title_jp AS titleJp,w.cover_source AS coverSource,w.cover_path AS coverPath,
        lr.path AS root,r.rel_path AS relPath
      FROM release r JOIN work w ON w.id=r.work_id JOIN library_root lr ON lr.id=r.library_root_id
      WHERE NOT EXISTS (SELECT 1 FROM release_trash t WHERE t.release_id=r.id AND t.restored_at IS NULL)
      ORDER BY r.id`).all();
  } catch (error) {
    if (/no such table/i.test(String(error?.message))) fail('数据库缺少 release 表，无法制定封面迁移计划', 'COVER_MIGRATION_SCHEMA');
    fail(`读取数据库失败：${error?.message || error}`, 'COVER_MIGRATION_FAILED');
  }
  if (Array.isArray(releaseIds) && releaseIds.length) {
    const wanted = new Set(releaseIds);
    releases = releases.filter((release) => wanted.has(release.releaseId));
  }
  const entries = [];
  for (const release of releases) {
    const gameDir = join(release.root, release.relPath);
    const entry = {
      releaseId: release.releaseId, workId: release.workId, workName: release.displayName,
      root: release.root, coverSource: release.coverSource || 'none', coverPath: release.coverPath || null,
      gameDir, candidates: [], recommended: null, skipReason: null,
    };
    if (release.coverSource === 'custom') entry.skipReason = '已有自定义封面，不覆盖';
    if (!existsSync(gameDir)) { entry.skipReason ??= '游戏目录不存在或不可读'; entries.push(entry); continue; }
    const files = collectImages(gameDir, depth, fileSystem, { dirs: 200, entries: 2500 });
    for (const file of files) {
      let stat;
      try { stat = fileSystem.lstat(file); } catch { continue; }
      if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_COVER_FILE) continue;
      let type = null;
      try { type = detectImageType(readFileSync(file)); } catch { continue; }
      if (!type) continue;
      const stem = basename(file, extname(file));
      if (BAD_COVER_NAME.test(stem)) continue;
      const score = candidateScore(basename(file), release);
      if (score <= 0) continue;
      entry.candidates.push({ file, name: basename(file), type, size: stat.size, score });
    }
    entry.candidates.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
    entry.recommended = entry.candidates[0] ?? null;
    if (!entry.recommended && !entry.skipReason) entry.skipReason = '未找到匹配的封面图片';
    entries.push(entry);
  }
  const summary = {
    releases: entries.length,
    withCandidate: entries.filter((entry) => entry.recommended).length,
    skipped: entries.filter((entry) => !entry.recommended).length,
    custom: entries.filter((entry) => entry.coverSource === 'custom').length,
  };
  return { entries, summary };
}

// Copy the recommended images into the cover store; never deletes source images.
export function migrateCovers(db, { dryRun = true, releaseIds = null } = {}) {
  const plan = planCoverMigration(db, { releaseIds });
  if (dryRun) return { dryRun: true, ...plan };
  const applied = [];
  const failures = [];
  for (const entry of plan.entries) {
    if (!entry.recommended || entry.skipReason) continue;
    let data;
    try { data = readFileSync(entry.recommended.file); }
    catch (error) { failures.push({ releaseId: entry.releaseId, error: `读取图片失败：${error?.message || error}` }); continue; }
    try {
      const result = saveCover(db, { workId: entry.workId, libraryRoot: entry.root, data });
      applied.push({ releaseId: entry.releaseId, workId: entry.workId, from: entry.recommended.file, coverPath: result.coverPath, bytes: data.length });
      db.prepare(`INSERT INTO migration_log(op,target,from_path,to_path,ok,detail) VALUES ('cover_move',?,?,?,1,?)`)
        .run(`work:${entry.workId}`, entry.recommended.file, result.coverPath,
          JSON.stringify({ kind: 'cover_migration', releaseId: entry.releaseId, type: entry.recommended.type }));
    } catch (error) {
      failures.push({ releaseId: entry.releaseId, error: error?.message || String(error) });
    }
  }
  return { dryRun: false, ...plan, applied, failures };
}

function main() {
  const { values } = parseArgs({ options: {
    db: { type: 'string' }, release: { type: 'string' }, execute: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  }, strict: true });
  if (values.help) { console.log('用法：node src/cover-migration.mjs --db <独立.db> [--release <id>] [--execute]'); return 0; }
  if (!values.db) fail('需要 --db 指定数据库', 'COVER_MIGRATION_INVALID');
  const releaseIds = values.release ? [Number(values.release)] : null;
  if (releaseIds && releaseIds.some((id) => !Number.isSafeInteger(id) || id <= 0)) fail('--release 需要正整数版本编号', 'COVER_MIGRATION_INVALID');
  if (!values.execute) {
    const db = new DatabaseSync(resolve(values.db), { readOnly: true });
    try {
      const plan = planCoverMigration(db, { releaseIds });
      console.log(`封面迁移计划：${plan.summary.withCandidate} 个作品有候选图片，${plan.summary.skipped} 个跳过`);
      for (const entry of plan.entries.filter((item) => item.recommended).slice(0, 30)) {
        console.log(`  #${entry.workId} ${entry.workName} → ${entry.recommended.name}（${entry.recommended.type}）`);
      }
      console.log('dry-run：未写入任何文件。确认后加 --execute。');
      return 0;
    } finally { db.close(); }
  }
  const db = openLibrary(resolve(values.db));
  try {
    const result = migrateCovers(db, { dryRun: false, releaseIds });
    console.log(`封面迁移完成：写入 ${result.applied.length} 个，失败 ${result.failures.length} 个`);
    for (const item of result.applied) console.log(`  work #${item.workId} → ${item.coverPath}`);
    for (const item of result.failures) console.error(`  release #${item.releaseId} 失败：${item.error}`);
    return result.failures.length ? 1 : 0;
  } finally { db.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { process.exitCode = main(); }
  catch (error) { console.error(`封面迁移失败：${error?.message || error}`); process.exitCode = 1; }
}
