// 建库与导入扫描候选，不自动建立作品或版本。
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { importScan, loadState, openLibrary } from './review-store.mjs';

const base = fileURLToPath(new URL('../', import.meta.url));
try {
  const { values } = parseArgs({ options: { db: { type:'string' }, scan: { type:'string' } } });
  const scan = resolve(values.scan ?? join(base, 'out', 'scan-report.json'));
  const path = resolve(values.db ?? join(base, 'out', 'library.db'));
  if (path.toLowerCase() === scan.toLowerCase() || !/\.db$/i.test(path)) throw new Error('数据库需要独立的 .db 文件');
  const db = openLibrary(path);
  try {
    console.log('数据库：', path);
    if (existsSync(scan)) console.log('候选导入：', importScan(db, JSON.parse(readFileSync(scan, 'utf8'))));
    else if (values.scan) throw new Error('指定的扫描报告不存在');
    else console.log('未找到默认扫描报告，仅建库');
    console.log('复核状态：', loadState(db).counts);
  } finally { db.close(); }
} catch (error) { console.error(error.message); process.exitCode = 1; }
