// archive-status.mjs —— 归档/MTool 清单与磁盘、平台数据库的四种状态对账（X-2，只读）
// 用法: node src/archive-status.mjs --db <独立.db> [--archived state/archived_games.json] [--csv <文件>] [--md <文件>]
//
// 「库」指 MTool 归档清单（state/archived_games.json 的 items）：
// - both     库有+盘有：归档记录的游戏目录仍存在
// - libOnly  库有+盘无：归档记录还在，但目录/入口已不存在
// - diskOnly 盘有+库无：磁盘上有目录，但没有 MTool 归档记录
// - dbOnly   额外补充：平台数据库已入库、但 MTool 归档清单里没有（不等于盘上没有）
import { lstatSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { DatabaseSync } from 'node:sqlite';

const STATE_LABELS = { both: '库有+盘有', libOnly: '库有+盘无', diskOnly: '盘有+库无', dbOnly: '仅平台库有（MTool 无）' };
const csvEscape = (value) => `"${String(value ?? '').replaceAll('"', '""')}"`;
const canon = (value) => String(value || '').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
const defaultFileSystem = {
  stat: (path) => lstatSync(path, { throwIfNoEntry: false }),
};

export class ArchiveStatusError extends Error {
  constructor(message, code = 'ARCHIVE_STATUS_FATAL') {
    super(message);
    this.name = 'ArchiveStatusError';
    this.code = code;
  }
}

export function loadArchived(file) {
  if (typeof file !== 'string' || !file.trim()) throw new ArchiveStatusError('需要指定归档清单 JSON', 'ARCHIVED_INVALID');
  let raw;
  try { raw = readFileSync(resolve(file), 'utf8'); }
  catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes(error?.code)) throw new ArchiveStatusError(`归档清单不存在：${file}`, 'ARCHIVED_MISSING');
    throw new ArchiveStatusError(`无法读取归档清单 ${file}（${error?.code || '读取失败'}）`, 'ARCHIVED_UNREADABLE');
  }
  let data;
  try { data = JSON.parse(raw); } catch { throw new ArchiveStatusError('归档清单不是有效 JSON', 'ARCHIVED_INVALID'); }
  if (!Array.isArray(data?.items)) throw new ArchiveStatusError('归档清单缺少 items 数组', 'ARCHIVED_INVALID');
  return {
    generatedAt: typeof data.generatedAt === 'string' ? data.generatedAt : null,
    lib: typeof data.lib === 'string' ? data.lib : null,
    items: data.items.filter((item) => item && typeof item === 'object'),
    diskOnly: Array.isArray(data.diskOnly) ? data.diskOnly.filter((item) => item && typeof item === 'object') : [],
  };
}

function readDbReleases(dbPath, fileSystem) {
  if (typeof dbPath !== 'string' || !dbPath.trim()) throw new ArchiveStatusError('需要 --db 指定数据库文件', 'DB_INVALID');
  const resolved = resolve(dbPath);
  const stat = fileSystem.stat(resolved);
  if (!stat || !stat.isFile()) throw new ArchiveStatusError(`数据库不存在或不是普通文件：${resolved}`, 'DB_MISSING');
  let db;
  try { db = new DatabaseSync(resolved, { readOnly: true }); }
  catch (error) { throw new ArchiveStatusError(`无法以只读方式打开数据库 ${resolved}（${error?.message || '失败'}）`, 'DB_UNREADABLE'); }
  try {
    const hasTrash = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='release_trash'").get());
    const sql = `SELECT r.id AS releaseId,w.display_name AS displayName,w.rj_code AS rj,
        r.rel_path AS relPath,lr.path AS root
      FROM release r JOIN work w ON w.id=r.work_id JOIN library_root lr ON lr.id=r.library_root_id
      ${hasTrash ? 'WHERE NOT EXISTS (SELECT 1 FROM release_trash t WHERE t.release_id=r.id AND t.restored_at IS NULL)' : ''}`;
    return db.prepare(sql).all().map((row) => ({ ...row, absolutePath: join(row.root, row.relPath) }));
  } catch (error) {
    if (/no such table/i.test(String(error?.message))) throw new ArchiveStatusError('数据库缺少 release/work/library_root 表，无法对账；请先用新版 review-server 打开一次以升级 schema', 'DB_SCHEMA');
    throw new ArchiveStatusError(`读取数据库失败：${error?.message || error}`, 'DB_READ_FAILED');
  } finally { db.close(); }
}

export function archiveStatus(dbPath, { archivedPath, fileSystem = defaultFileSystem } = {}) {
  const archived = loadArchived(archivedPath);
  const releases = readDbReleases(dbPath, fileSystem);
  const releasesByPath = new Map(releases.map((release) => [canon(release.absolutePath), release]));
  const matchedReleaseIds = new Set();
  const rows = [];

  for (const item of archived.items) {
    const dir = typeof item.dir === 'string' ? item.dir : '';
    const exe = typeof item.exe === 'string' ? item.exe : '';
    const dirStat = dir ? fileSystem.stat(dir) : null;
    const exeStat = exe ? fileSystem.stat(exe) : null;
    const diskOk = Boolean(dirStat?.isDirectory?.() || (exe && exeStat?.isFile?.()));
    const release = releasesByPath.get(canon(dir));
    if (release) matchedReleaseIds.add(release.releaseId);
    rows.push({
      state: diskOk ? 'both' : 'libOnly',
      stateLabel: STATE_LABELS[diskOk ? 'both' : 'libOnly'],
      title: item.title || item.titleCn || item.name || '',
      titleCn: item.titleCn || '',
      dir, exe: exe || '',
      cat: item.cat || '',
      mtoolKey: item.key || '',
      dbReleaseId: release?.releaseId ?? null,
      note: diskOk ? '' : '归档记录指向的目录/入口已不存在',
    });
  }

  for (const item of archived.diskOnly) {
    const dir = typeof item.dir === 'string' ? item.dir : '';
    const release = releasesByPath.get(canon(dir));
    if (release) matchedReleaseIds.add(release.releaseId);
    rows.push({
      state: 'diskOnly',
      stateLabel: STATE_LABELS.diskOnly,
      title: item.name || basename(dir) || '',
      titleCn: '',
      dir, exe: '',
      cat: item.cat || '',
      mtoolKey: '',
      dbReleaseId: release?.releaseId ?? null,
      note: release ? '磁盘上有目录、MTool 无记录，但平台数据库已入库' : '磁盘上有目录，但没有 MTool 归档记录',
    });
  }

  for (const release of releases) {
    if (matchedReleaseIds.has(release.releaseId)) continue;
    const stat = fileSystem.stat(release.absolutePath);
    rows.push({
      state: 'dbOnly',
      stateLabel: STATE_LABELS.dbOnly,
      title: release.displayName || basename(release.relPath),
      titleCn: '',
      dir: release.absolutePath,
      exe: '',
      cat: '',
      mtoolKey: '',
      dbReleaseId: release.releaseId,
      note: stat?.isDirectory?.() ? '平台已入库，MTool 清单未收录' : '平台已入库，但目录已不存在',
    });
  }

  const counts = { both: 0, libOnly: 0, diskOnly: 0, dbOnly: 0, total: rows.length };
  for (const row of rows) counts[row.state]++;
  return {
    generatedAt: new Date().toISOString(),
    archivedGeneratedAt: archived.generatedAt,
    mtoolLib: archived.lib,
    csvPath: null,
    counts,
    rows,
  };
}

const normalizeSearch = (value) => String(value || '').toLowerCase()
  .replace(/[\s\u3000_\-—–/\\|,，.。:：;；!！?？+＋~～"'“”‘’()（）[\]【】<>《》]/g, '');

// W-3: before downloading/archiving, check whether a title/dir is already archived.
export function checkArchived(archivedPath, query, { fileSystem = defaultFileSystem, limit = 20 } = {}) {
  const needle = normalizeSearch(query);
  if (!needle) throw new ArchiveStatusError('需要提供要查询的标题/目录关键词', 'ARCHIVED_QUERY_EMPTY');
  const archived = loadArchived(archivedPath);
  const matches = [];
  for (const item of archived.items) {
    const haystack = normalizeSearch([item.title, item.titleCn, item.name, item.dir, item.exe].filter(Boolean).join(' '));
    if (!haystack.includes(needle)) continue;
    const dirStat = item.dir ? fileSystem.stat(item.dir) : null;
    matches.push({
      title: item.title || item.titleCn || item.name || '',
      titleCn: item.titleCn || '',
      dir: item.dir || '',
      exe: item.exe || '',
      cat: item.cat || '',
      mtoolKey: item.key || '',
      diskExists: Boolean(dirStat?.isDirectory?.()),
    });
    if (matches.length >= limit) break;
  }
  return { query: String(query), matchedAtLeastLimit: matches.length >= limit, matches };
}

export function archiveStatusCsv(report) {
  const header = ['state', 'stateLabel', 'title', 'titleCn', 'dir', 'exe', 'cat', 'mtoolKey', 'dbReleaseId', 'note'];
  return `\ufeff${[header, ...report.rows.map((row) => header.map((key) => row[key]))]
    .map((line) => line.map(csvEscape).join(',')).join('\r\n')}\r\n`;
}

export function archiveStatusMarkdown(report) {
  const c = report.counts;
  return [
    '# 归档/MTool 清单对账（只读）', '',
    `- 生成时间：${report.generatedAt}`,
    `- 归档清单生成时间：${report.archivedGeneratedAt ?? '未知'}`,
    `- MTool 库：${report.mtoolLib ?? '未记录'}`,
    `- 总计 ${c.total}：库有+盘有 ${c.both}、库有+盘无 ${c.libOnly}、盘有+库无 ${c.diskOnly}、仅平台库有 ${c.dbOnly}`,
    '', '| 状态 | 标题 | 目录 | 平台版本 | 说明 |', '| --- | --- | --- | --- | --- |',
    ...report.rows.map((row) => `| ${row.stateLabel} | ${row.title.replaceAll('|', '/')} | ${row.dir.replaceAll('|', '/')} | ${row.dbReleaseId ?? ''} | ${row.note.replaceAll('|', '/')} |`),
    '',
  ].join('\n');
}

async function main() {
  const { values } = parseArgs({ options: {
    db: { type: 'string' }, archived: { type: 'string' }, csv: { type: 'string' }, md: { type: 'string' },
    help: { type: 'boolean', short: 'h' },
  }, strict: true });
  if (values.help) {
    console.log('用法：node src/archive-status.mjs --db <独立.db> [--archived state/archived_games.json] [--csv <文件>] [--md <文件>]');
    return 0;
  }
  if (!values.archived) { console.error('需要 --archived <MTool归档清单.json>（或设置 GAME_LIBRARY_ARCHIVED）'); return 1; }
  const report = archiveStatus(values.db, { archivedPath: values.archived });
  console.log(`库有+盘有 ${report.counts.both}　库有+盘无 ${report.counts.libOnly}　盘有+库无 ${report.counts.diskOnly}　仅平台库有 ${report.counts.dbOnly}`);
  if (values.csv) { writeFileSync(resolve(values.csv), archiveStatusCsv(report), 'utf8'); console.log(`CSV：${resolve(values.csv)}`); }
  if (values.md) { writeFileSync(resolve(values.md), archiveStatusMarkdown(report), 'utf8'); console.log(`Markdown：${resolve(values.md)}`); }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().then((code) => { process.exitCode = code; }).catch((error) => {
    console.error(`对账失败：${error?.message || error}`);
    process.exitCode = 1;
  });
}
