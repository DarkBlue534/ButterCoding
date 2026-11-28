// backup.mjs —— 库数据库一致性备份 + JSONL 导出（只读源库，不移动/删除任何文件）
// 用法: node src/backup.mjs --db <独立.db> [--out <目录>] [--jsonl <文件>]
//
// 说明：
// - 用 SQLite `VACUUM INTO` 生成一致性快照，避免直接复制正在使用的 -wal/-shm 主文件；
// - JSONL 导出为只读文本，每行 {type,data}，首行 meta；可用于脚本处理与版本管理；
// - 不覆盖任何已有文件（时间戳命名），不写源数据库。
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { DatabaseSync } from 'node:sqlite';

export const EXPORT_SCHEMA = 'game-library/export@1';
const USAGE = '用法：node src/backup.mjs --db <独立.db> [--out <备份目录>] [--jsonl <导出.jsonl>] [--help]';

class BackupError extends Error {
  constructor(message, code = 'BACKUP_FATAL') {
    super(message);
    this.name = 'BackupError';
    this.code = code;
  }
}

const timestamp = (now = new Date()) => now.toISOString().replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '-');

function validateDatabaseFile(dbPath) {
  if (typeof dbPath !== 'string' || !dbPath.trim()) throw new BackupError('需要 --db 指定数据库文件', 'BACKUP_DB_INVALID');
  const resolved = resolve(dbPath);
  if (!/\.db$/i.test(resolved)) throw new BackupError(`数据库需要独立的 .db 文件：${resolved}`, 'BACKUP_DB_INVALID');
  let stat;
  try { stat = lstatSync(resolved); }
  catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes(error?.code)) throw new BackupError(`数据库不存在：${resolved}`, 'BACKUP_DB_MISSING');
    throw new BackupError(`无法读取数据库 ${resolved}（${error?.code || '读取失败'}）`, 'BACKUP_DB_UNREADABLE');
  }
  if (stat.isSymbolicLink() || !stat.isFile()) throw new BackupError(`数据库必须是普通文件：${resolved}`, 'BACKUP_DB_UNSAFE');
  return resolved;
}

function openReadOnly(dbPath) {
  try { return new DatabaseSync(dbPath, { readOnly: true }); }
  catch (error) { throw new BackupError(`无法以只读方式打开数据库 ${dbPath}（${error?.message || '失败'}）`, 'BACKUP_DB_UNREADABLE'); }
}

const TABLES = [
  'library_root', 'ts_option', 'work', 'release', 'install', 'translation', 'save_location',
  'release_launch', 'work_tag', 'tag', 'scan_candidate', 'candidate_detail', 'candidate_launch',
  'candidate_translation', 'candidate_save', 'review_release_group', 'meta_cache',
  'favorite_folder', 'favorite_folder_work',
];

export function exportJsonl(db, { dbPath, now = new Date() } = {}) {
  const lines = [JSON.stringify({
    type: 'meta',
    schema: EXPORT_SCHEMA,
    generatedAt: now.toISOString(),
    source: basename(dbPath),
    tables: TABLES.filter((table) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table))),
  })];
  for (const table of JSON.parse(lines[0]).tables) {
    const rows = db.prepare(`SELECT * FROM ${table}`).all();
    for (const row of rows) lines.push(JSON.stringify({ type: table, data: row }));
  }
  return `${lines.join('\n')}\n`;
}

// Copy the database with VACUUM INTO (consistent, WAL-aware) and write a JSONL export.
export function backupLibrary(dbPath, { outDir, jsonlPath, now = new Date() } = {}) {
  const source = validateDatabaseFile(dbPath);
  const stamp = timestamp(now);
  const outputDir = outDir ? resolve(outDir) : join(dirname(source), 'backups');
  if (resolve(outputDir).toLowerCase() === dirname(source).toLowerCase()) {
    throw new BackupError('备份目录不能与数据库同目录，请用 --out 指定单独目录', 'BACKUP_OUTPUT_UNSAFE');
  }
  try { mkdirSync(outputDir, { recursive: true }); }
  catch (error) { throw new BackupError(`无法创建备份目录 ${outputDir}（${error?.code || '写入失败'}）`, 'BACKUP_OUTPUT_WRITE'); }
  const stem = basename(source, extname(source));
  const snapshotPath = join(outputDir, `${stem}.backup-${stamp}.db`);
  const jsonlTarget = jsonlPath ? resolve(jsonlPath) : join(outputDir, `${stem}.export-${stamp}.jsonl`);
  if (snapshotPath.toLowerCase() === source.toLowerCase() || jsonlTarget.toLowerCase() === source.toLowerCase()) {
    throw new BackupError('输出不能覆盖源数据库', 'BACKUP_OUTPUT_UNSAFE');
  }
  const db = openReadOnly(source);
  try {
    // VACUUM INTO fails if the target exists, which also protects against overwrite.
    db.prepare('VACUUM INTO ?').run(snapshotPath);
    const jsonl = exportJsonl(db, { dbPath: source, now });
    const temp = `${jsonlTarget}.tmp-${process.pid}-${createHash('sha1').update(String(now.getTime())).digest('hex').slice(0, 8)}`;
    try {
      writeFileSync(temp, jsonl, { encoding: 'utf8', flag: 'wx' });
      renameSync(temp, jsonlTarget);
    } catch (error) {
      try { rmSync(temp, { force: true }); } catch { /* best effort */ }
      try { rmSync(snapshotPath, { force: true }); } catch { /* best effort */ }
      throw new BackupError(`无法写入 JSONL 导出 ${jsonlTarget}（${error?.code || '写入失败'}）`, 'BACKUP_OUTPUT_WRITE');
    }
    const counts = {};
    for (const table of JSON.parse(jsonl.split('\n')[0]).tables) counts[table] = db.prepare(`SELECT count(*) AS count FROM ${table}`).get().count;
    return { source, snapshotPath, jsonlPath: jsonlTarget, counts, generatedAt: now.toISOString() };
  } catch (error) {
    if (error instanceof BackupError) throw error;
    throw new BackupError(`备份失败：${error?.message || error}`, 'BACKUP_FAILED');
  } finally { db.close(); }
}

export function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

async function main() {
  const { values } = parseArgs({ options: {
    db: { type: 'string' }, out: { type: 'string' }, jsonl: { type: 'string' }, help: { type: 'boolean', short: 'h' },
  }, strict: true });
  if (values.help) { console.log(USAGE); return 0; }
  const result = backupLibrary(values.db, { outDir: values.out, jsonlPath: values.jsonl });
  console.log(`备份完成：${result.snapshotPath}`);
  console.log(`JSONL 导出：${result.jsonlPath}`);
  console.log(`表计数：${JSON.stringify(result.counts)}`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().then((code) => { process.exitCode = code; }).catch((error) => {
    console.error(`备份失败：${error?.message || error}`);
    process.exitCode = 1;
  });
}
