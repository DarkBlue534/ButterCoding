// restore-jsonl.mjs —— 从 JSONL 导出重建独立数据库（7.13 迁移/备份的可逆部分）
// 用法: node src/restore-jsonl.mjs --jsonl <导出.jsonl> --db <新库.db> [--execute]
//
// 安全约定：
// - 默认 dry-run：只校验并统计，不创建/不写任何数据库；
// - --execute 只允许写入「不存在的目标 .db」，绝不覆盖已有数据库；
// - 在一个事务里按依赖顺序插入并保留原 id，失败整体回滚；外键校验打开。
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { DatabaseSync } from 'node:sqlite';

export const EXPORT_SCHEMA = 'game-library/export@1';
const SCHEMA_URL = new URL('../schema.sql', import.meta.url);
// Dependency order: parents before children. Only tables present in the export
// meta are imported; exportJsonl currently writes these tables.
const TABLE_ORDER = [
  'library_root', 'ts_option', 'tag', 'work', 'release', 'install', 'translation', 'save_location',
  'release_launch', 'work_tag', 'meta_cache', 'scan_candidate', 'candidate_detail', 'candidate_launch',
  'candidate_translation', 'candidate_save', 'candidate_dlsite', 'candidate_decision', 'review_release_group',
  'favorite_folder', 'favorite_folder_work',
];

export class RestoreError extends Error {
  constructor(message, code = 'RESTORE_FATAL') {
    super(message);
    this.name = 'RestoreError';
    this.code = code;
  }
}

export function readExportJsonl(file, { fileSystem = { readFile: readFileSync } } = {}) {
  if (typeof file !== 'string' || !file.trim()) throw new RestoreError('需要指定 JSONL 导出文件', 'RESTORE_INPUT_INVALID');
  let text;
  try { text = fileSystem.readFile(resolve(file), 'utf8'); }
  catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes(error?.code)) throw new RestoreError(`JSONL 导出不存在：${file}`, 'RESTORE_INPUT_MISSING');
    throw new RestoreError(`无法读取 JSONL 导出 ${file}（${error?.code || '读取失败'}）`, 'RESTORE_INPUT_UNREADABLE');
  }
  const lines = text.split(/\r?\n/).filter((line) => line.trim());
  if (!lines.length) throw new RestoreError('JSONL 导出为空', 'RESTORE_INPUT_INVALID');
  const rows = [];
  let meta = null;
  for (const [index, line] of lines.entries()) {
    let row;
    try { row = JSON.parse(line); } catch { throw new RestoreError(`第 ${index + 1} 行不是有效 JSON`, 'RESTORE_INPUT_INVALID'); }
    if (index === 0) {
      if (row?.type !== 'meta' || row?.schema !== EXPORT_SCHEMA || !Array.isArray(row.tables)) {
        throw new RestoreError('JSONL 首行必须是受支持的 meta（schema/表清单）', 'RESTORE_INPUT_INVALID');
      }
      meta = row;
      continue;
    }
    if (!row || typeof row.type !== 'string' || !row.data || typeof row.data !== 'object' || Array.isArray(row.data)) {
      throw new RestoreError(`第 ${index + 1} 行结构无效`, 'RESTORE_INPUT_INVALID');
    }
    rows.push({ type: row.type, data: row.data });
  }
  return { meta, rows };
}

function columnsFor() {
  // Validate against the real schema (temp DB) so dry-run and execute agree.
  const temp = new DatabaseSync(':memory:');
  try {
    temp.exec(readFileSync(SCHEMA_URL, 'utf8'));
    const tables = new Map();
    for (const row of temp.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all()) {
      tables.set(row.name, temp.prepare(`PRAGMA table_info('${row.name}')`).all().map((column) => column.name));
    }
    return tables;
  } finally { temp.close(); }
}

function targetState(dbPath) {
  if (!existsSync(dbPath)) return { exists: false, empty: true, works: 0, releases: 0 };
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const hasWork = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='work'").get());
    const works = hasWork ? db.prepare('SELECT count(*) AS count FROM work').get().count : 0;
    const releases = hasWork ? db.prepare('SELECT count(*) AS count FROM release').get().count : 0;
    return { exists: true, empty: works === 0 && releases === 0, works, releases };
  } catch (error) {
    throw new RestoreError(`目标数据库无法读取（${error?.message || error}）；请换一个新 .db`, 'RESTORE_TARGET_UNREADABLE');
  } finally { db.close(); }
}

export function planRestoreJsonl({ jsonlPath, dbPath, fileSystem } = {}) {
  if (typeof dbPath !== 'string' || !/\.db$/i.test(dbPath)) throw new RestoreError('--db 需要独立的 .db 文件路径', 'RESTORE_TARGET_INVALID');
  const target = resolve(dbPath);
  const { meta, rows } = readExportJsonl(jsonlPath, fileSystem ? { fileSystem } : undefined);
  const columns = columnsFor();
  const supported = TABLE_ORDER.filter((table) => meta.tables.includes(table));
  const unsupported = meta.tables.filter((table) => !TABLE_ORDER.includes(table) && columns.has(table) === false);
  const counts = {};
  const unknown = new Set();
  for (const row of rows) {
    if (!columns.has(row.type)) { unknown.add(row.type); continue; }
    for (const key of Object.keys(row.data)) {
      if (!columns.get(row.type).includes(key)) throw new RestoreError(`表 ${row.type} 不存在列 ${key}，导出文件可能来自不同版本`, 'RESTORE_SCHEMA_MISMATCH');
    }
    counts[row.type] = (counts[row.type] ?? 0) + 1;
  }
  if (unknown.size) throw new RestoreError(`导出包含未知表：${[...unknown].join('、')}`, 'RESTORE_SCHEMA_MISMATCH');
  for (const table of supported) {
    if (!counts[table]) counts[table] = 0;
  }
  const state = targetState(target);
  if (state.exists && !state.empty) {
    throw new RestoreError(`目标数据库已有 ${state.works} 个作品 / ${state.releases} 个版本，拒绝覆盖；请指定一个不存在的新 .db`, 'RESTORE_TARGET_NOT_EMPTY');
  }
  return {
    jsonlPath: resolve(jsonlPath),
    target,
    targetExists: state.exists,
    meta,
    tables: supported,
    counts,
    totalRows: rows.length,
    unsupportedTables: unsupported,
    rows,
  };
}

// Execute the import into a brand new database (never overwrite an existing one).
export function restoreJsonl({ jsonlPath, dbPath } = {}) {
  const plan = planRestoreJsonl({ jsonlPath, dbPath });
  if (plan.targetExists) throw new RestoreError('目标数据库已存在；为避免覆盖请指定一个不存在的 .db', 'RESTORE_TARGET_EXISTS');
  mkdirSync(dirname(plan.target), { recursive: true });
  const db = new DatabaseSync(plan.target);
  try {
    db.exec('PRAGMA foreign_keys = ON');
    db.exec(readFileSync(SCHEMA_URL, 'utf8'));
    db.exec('BEGIN IMMEDIATE');
    try {
      const groups = new Map(plan.tables.map((table) => [table, []]));
      for (const row of plan.rows) {
        if (!groups.has(row.type)) continue;
        groups.get(row.type).push(row.data);
      }
      for (const table of plan.tables) {
        for (const data of groups.get(table)) {
          const keys = Object.keys(data);
          if (!keys.length) continue;
          const sql = `INSERT INTO ${table} (${keys.map((key) => `"${key}"`).join(',')}) VALUES (${keys.map(() => '?').join(',')})`;
          db.prepare(sql).run(...keys.map((key) => data[key]));
        }
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    const counts = {};
    for (const table of plan.tables) counts[table] = db.prepare(`SELECT count(*) AS count FROM ${table}`).get().count;
    return { ...plan, imported: counts };
  } catch (error) {
    try { db.close(); } catch { /* closed below */ }
    // A failed restore should not leave a half-written database behind.
    try { if (existsSync(plan.target)) rmSync(plan.target, { force: true }); } catch { /* best effort */ }
    if (error instanceof RestoreError) throw error;
    throw new RestoreError(`导入失败已回滚：${error?.message || error}`, 'RESTORE_FAILED');
  } finally {
    try { db.close(); } catch { /* already closed */ }
  }
}

async function main() {
  const { values } = parseArgs({ options: {
    jsonl: { type: 'string' }, db: { type: 'string' }, execute: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  }, strict: true });
  if (values.help) { console.log('用法：node src/restore-jsonl.mjs --jsonl <导出.jsonl> --db <新库.db> [--execute]'); return 0; }
  const plan = planRestoreJsonl({ jsonlPath: values.jsonl, dbPath: values.db });
  console.log(`校验通过：${plan.totalRows} 行，表 ${plan.tables.filter((table) => plan.counts[table]).join('、')}`);
  console.log(`目标：${plan.target}（${plan.targetExists ? '已存在且为空' : '不存在，将新建'}）`);
  if (!values.execute) { console.log('dry-run：未写入数据库。确认后加 --execute。'); return 0; }
  const result = restoreJsonl({ jsonlPath: values.jsonl, dbPath: values.db });
  console.log(`导入完成：${JSON.stringify(result.imported)}`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().then((code) => { process.exitCode = code; }).catch((error) => {
    console.error(`导入失败：${error?.message || error}`);
    process.exitCode = 1;
  });
}
