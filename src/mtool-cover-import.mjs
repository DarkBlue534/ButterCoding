// mtool-cover-import.mjs —— 从 MTool gameLib 导入用户加过的游戏封面（A-2 / D25）
// 用法: node src/mtool-cover-import.mjs --db <独立.db> --gameLib <MTool gameLib 目录>
//        [--audit out/mtool-audit.json] [--execute] [--overwrite]
//
// MTool 的封面是 gameLib 下与 gljson 同 key 的 `<key>_pic` 文件（JPEG/PNG/WebP）。
// 这里按 gljson 里的 gameExe 路径（兼容扁平化前的 migration_log 旧路径）匹配到版本，
// 再复用 saveCover 写入 `<库根>\_封面\<work_id>.<ext>`；默认 dry-run，已有封面默认跳过。
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve, win32 } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { detectImageType, resolveCoverRoot, saveCover } from './cover.mjs';
import { openLibrary } from './review-store.mjs';

const MAX_COVER = 5 * 1024 * 1024;
const canon = (value) => win32.normalize(String(value ?? '')).replace(/\\+$/, '').toLowerCase();

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
}

function moveMapFromDb(db) {
  const map = new Map();
  try {
    const rows = db.prepare("SELECT detail FROM migration_log WHERE op='flatten' AND ok=1 ORDER BY id").all();
    for (const row of rows) {
      let detail;
      try { detail = JSON.parse(row.detail); } catch { continue; }
      if (!detail?.oldPath || !detail?.newPath || detail.rolledBack) continue;
      map.set(canon(detail.oldPath), detail.newPath);
    }
  } catch { /* 旧库没有 migration_log 时退化为直接路径匹配 */ }
  return map;
}

function gameDirOf(record) {
  const exe = record?.constArgs?.gameExe;
  if (typeof exe === 'string' && exe.trim()) return dirname(exe);
  const lib = record?.libConf?.path;
  if (typeof lib === 'string' && lib.trim()) return /\.exe$/i.test(lib) ? dirname(lib) : lib;
  return null;
}

export function planMtoolCoverImport(db, { gameLibPath = process.env.GAME_LIBRARY_MTOOL_LIB ?? null, auditPath = null } = {}) {
  if (!gameLibPath) throw new Error('需要 MTool gameLib 路径：--gameLib 或环境变量 GAME_LIBRARY_MTOOL_LIB');
  const lib = resolve(gameLibPath);
  if (!existsSync(lib)) throw new Error(`MTool gameLib 不存在：${lib}`);
  const moveMap = moveMapFromDb(db);
  const releases = db.prepare(`SELECT r.id AS releaseId,r.work_id AS workId,r.rel_path AS relPath,
      w.display_name AS workName,w.cover_source AS coverSource,w.cover_path AS coverPath,
      lr.path AS root
    FROM release r JOIN work w ON w.id=r.work_id JOIN library_root lr ON lr.id=r.library_root_id`).all();
  const byPath = new Map();
  for (const release of releases) byPath.set(canon(win32.join(release.root, release.relPath)), release);

  const auditByKey = new Map();
  if (auditPath && existsSync(auditPath)) {
    try {
      const audit = readJson(auditPath);
      for (const item of audit.live ?? []) {
        if (item?.key && (item.exeDir || item.dir)) auditByKey.set(item.key, item.exeDir ?? item.dir);
      }
    } catch { /* audit 仅作为旧路径补充 */ }
  }

  const entries = [];
  const gljsons = readdirSync(lib).filter((name) => /\.gljson$/i.test(name));
  for (const file of gljsons) {
    const key = basename(file, '.gljson');
    const picPath = join(lib, `${key}_pic`);
    let record;
    try { record = readJson(join(lib, file)); } catch { continue; }
    let gameDir = gameDirOf(record);
    let release = gameDir ? byPath.get(canon(gameDir)) : null;
    if (!release && gameDir) {
      const moved = moveMap.get(canon(gameDir));
      if (moved) release = byPath.get(canon(moved)) ?? null;
    }
    if (!release) {
      const auditDir = auditByKey.get(key);
      if (auditDir) {
        const mapped = moveMap.get(canon(auditDir)) ?? auditDir;
        release = byPath.get(canon(mapped)) ?? null;
        if (release) gameDir = mapped;
      }
    }
    const entry = { key, file, picPath, gameDir: gameDir ?? null, releaseId: release?.releaseId ?? null,
      workId: release?.workId ?? null, workName: release?.workName ?? null,
      coverSource: release?.coverSource ?? null, hasCover: Boolean(release?.coverPath), type: null, size: null, reason: null };
    if (!release) entry.reason = 'gameLib 记录匹配不到已入库版本';
    else if (!existsSync(picPath)) entry.reason = 'MTool 没有这个游戏的 _pic 封面';
    else {
      try {
        const stat = statSync(picPath);
        entry.size = stat.size;
        const data = readFileSync(picPath).subarray(0, 32);
        entry.type = detectImageType(data);
        if (!entry.type) entry.reason = '不是 JPEG/PNG/WebP';
        else if (stat.size > MAX_COVER) entry.reason = '封面超过 5MB';
      } catch (error) { entry.reason = `读取封面失败：${error?.message || error}`; }
    }
    entries.push(entry);
  }
  return {
    gameLibPath: lib, entries,
    matched: entries.filter((entry) => entry.releaseId),
    importable: entries.filter((entry) => entry.releaseId && entry.type && !entry.reason ? true : entry.releaseId && entry.type && !entry.hasCover),
    summary: {
      gljson: entries.length,
      matched: entries.filter((entry) => entry.releaseId).length,
      withPic: entries.filter((entry) => entry.releaseId && entry.type).length,
      alreadyHasCover: entries.filter((entry) => entry.releaseId && entry.hasCover).length,
      unmatched: entries.filter((entry) => !entry.releaseId).length,
      noPic: entries.filter((entry) => entry.releaseId && !entry.type).length,
    },
  };
}

function requireStat(path) {
  return statSync(path);
}

export function importMtoolCovers(db, { gameLibPath = process.env.GAME_LIBRARY_MTOOL_LIB ?? null, auditPath = null, dryRun = true, overwrite = false } = {}) {
  const plan = planMtoolCoverImport(db, { gameLibPath, auditPath });
  if (dryRun) return { dryRun: true, ...plan };
  const applied = [];
  const failures = [];
  const skipped = [];
  for (const entry of plan.matched) {
    if (!entry.type) continue;
    if (entry.hasCover && !overwrite) { skipped.push({ releaseId: entry.releaseId, workId: entry.workId, reason: '已有封面，跳过' }); continue; }
    try {
      const data = readFileSync(entry.picPath);
      const root = resolveCoverRoot(db, entry.workId);
      if (!root) throw new Error('找不到作品所属库根');
      const result = saveCover(db, { workId: entry.workId, libraryRoot: root, data });
      db.prepare(`INSERT INTO migration_log(op,target,from_path,to_path,ok,detail) VALUES ('cover_move',?,?,?,1,?)`)
        .run(`work:${entry.workId}`, entry.picPath, result.coverPath,
          JSON.stringify({ kind: 'mtool_cover', releaseId: entry.releaseId, type: entry.type }));
      applied.push({ releaseId: entry.releaseId, workId: entry.workId, from: entry.picPath, coverPath: result.coverPath, bytes: data.length });
    } catch (error) {
      failures.push({ releaseId: entry.releaseId, workId: entry.workId, error: error?.message || String(error) });
    }
  }
  return { dryRun: false, ...plan, applied, skipped, failures };
}

async function main() {
  const { values } = parseArgs({ options: {
    db: { type: 'string' }, gameLib: { type: 'string' }, audit: { type: 'string' },
    execute: { type: 'boolean' }, overwrite: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  }, strict: true });
  if (values.help) {
    console.log('用法：node src/mtool-cover-import.mjs --db <独立.db> --gameLib <MTool gameLib 目录> [--audit out/mtool-audit.json] [--execute] [--overwrite]');
    return 0;
  }
  if (!values.db) throw new Error('需要 --db');
  const gameLib = values.gameLib ?? process.env.GAME_LIBRARY_MTOOL_LIB ?? null;
  if (!gameLib) throw new Error('需要 --gameLib <MTool gameLib 目录>（或环境变量 GAME_LIBRARY_MTOOL_LIB）');
  const dbPath = resolve(values.db);
  const db = new DatabaseSync(dbPath, { readOnly: !values.execute });
  try {
    const plan = planMtoolCoverImport(db, { gameLibPath: gameLib, auditPath: values.audit ?? null });
    console.log(`MTool 封面：gljson ${plan.summary.gljson} 个，匹配 ${plan.summary.matched} 个，有 _pic ${plan.summary.withPic} 个，已有封面 ${plan.summary.alreadyHasCover} 个，未匹配 ${plan.summary.unmatched} 个`);
    for (const entry of plan.matched.slice(0, 20)) console.log(`  #${entry.releaseId} ${entry.workName} ← ${basename(entry.picPath)}${entry.reason ? `（${entry.reason}）` : ''}`);
    if (!values.execute) { console.log('dry-run：未写入。确认后加 --execute（默认不覆盖已有封面）。'); return 0; }
    const result = importMtoolCovers(db, { gameLibPath: gameLib, auditPath: values.audit ?? null, dryRun: false, overwrite: values.overwrite === true });
    console.log(`导入完成：写入 ${result.applied.length} 个，跳过 ${result.skipped.length} 个，失败 ${result.failures.length} 个`);
    for (const failure of result.failures.slice(0, 10)) console.error(`  #${failure.releaseId} ${failure.error}`);
    return result.failures.length ? 1 : 0;
  } finally { db.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => { console.error(`MTool 封面导入失败：${error?.message || error}`); process.exitCode = 1; });
}
