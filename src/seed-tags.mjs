// seed-tags.mjs —— 恢复内置标签（B-4，只增不删；默认 dry-run）
// 用法: node src/seed-tags.mjs --db <独立.db> [--execute]
//
// 只在用户明确执行时把内置标签补进 tag 表；INSERT OR IGNORE 保证幂等，
// 不覆盖/不改名已存在的同名标签，也不删除任何现有标签或作品关联。
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { openLibrary, transaction } from './review-store.mjs';

export const BUILTIN_TAGS = Object.freeze([
  ['NTR', 'content'], ['纯爱', 'content'], ['后宫', 'content'], ['动态CG', 'content'],
  ['配音', 'content'], ['调教', 'content'], ['异种', 'content'],
  ['催眠', 'content'], ['恶堕', 'content'], ['触手', 'content'], ['百合', 'content'],
  ['凌辱', 'content'], ['巨乳', 'content'], ['贫乳', 'content'], ['恋爱', 'content'],
  ['奇幻', 'meta'], ['学园', 'meta'], ['异世界', 'meta'], ['现代', 'meta'], ['和风', 'meta'],
  ['RPG', 'meta'], ['ADV', 'meta'], ['SLG', 'meta'], ['ACT', 'meta'],
  ['模拟', 'meta'], ['解谜', 'meta'], ['恐怖', 'meta'],
]);

// Returns {added, skipped, dryRun}; dryRun only reads existing labels.
export function seedBuiltinTags(db, { dryRun = true } = {}) {
  const existing = new Map(db.prepare('SELECT label,is_builtin AS isBuiltin FROM tag').all()
    .map((row) => [row.label, Boolean(row.isBuiltin)]));
  const added = [];
  const skipped = [];
  for (const [label, kind] of BUILTIN_TAGS) {
    if (existing.has(label)) { skipped.push({ label, kind, reason: existing.get(label) ? '已存在（内置）' : '已存在（同名自定义标签，保持原样）' }); continue; }
    added.push({ label, kind });
  }
  if (dryRun) return { dryRun: true, added, skipped };
  transaction(db, () => {
    const insert = db.prepare('INSERT OR IGNORE INTO tag(label,kind,is_builtin) VALUES (?,?,1)');
    for (const entry of added) insert.run(entry.label, entry.kind);
  });
  return { dryRun: false, added, skipped };
}

function main() {
  const { values } = parseArgs({ options: {
    db: { type: 'string' }, execute: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  }, strict: true });
  if (values.help) { console.log('用法：node src/seed-tags.mjs --db <独立.db> [--execute]'); return 0; }
  if (!values.db) throw new Error('需要 --db 指定数据库');
  const dbPath = resolve(values.db);
  if (!existsSync(dbPath)) throw new Error(`数据库不存在：${dbPath}`);
  const db = openLibrary(dbPath);
  try {
    const result = seedBuiltinTags(db, { dryRun: !values.execute });
    console.log(`内置标签：将新增 ${result.added.length} 个，跳过 ${result.skipped.length} 个${result.dryRun ? '（dry-run）' : ''}`);
    for (const entry of result.added) console.log(`  + ${entry.label}`);
    for (const entry of result.skipped) console.log(`  = ${entry.label}（${entry.reason}）`);
    if (result.dryRun) console.log('dry-run：未写入。确认后加 --execute。');
    return 0;
  } finally { db.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { process.exitCode = main(); }
  catch (error) { console.error(`内置标签失败：${error?.message || error}`); process.exitCode = 1; }
}
