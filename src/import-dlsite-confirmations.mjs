// import-dlsite-confirmations.mjs —— 导入人工确认的 DLsite 匹配；并替换指定作品的 DLsite 封面
// 用法: node src/import-dlsite-confirmations.mjs --db out/review-panel.db [--execute]
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { openLibrary, transaction } from './review-store.mjs';
import { createDlsiteJsonSource } from './dlsite-json-source.mjs';
import { detectImageType, resolveCoverRoot, saveCover } from './cover.mjs';

const TARGET_RJ = 'RJ01672066'; // 亜人少女～異能少女との同棲生活～

export async function importConfirmations(db, { execute = false } = {}) {
  const works = db.prepare(`SELECT id,rj_code AS rj FROM work WHERE rj_code IS NOT NULL AND trim(rj_code)<>'' ORDER BY id`).all();
  const target = db.prepare("SELECT id,display_name AS displayName,rj_code AS rj,cover_path AS coverPath FROM work WHERE rj_code=?").get(TARGET_RJ);
  const source = createDlsiteJsonSource({ timeoutMs: 20_000 });
  try {
    let metadata = null;
    if (target) metadata = await source.detail(TARGET_RJ);
    let cover = null;
    if (execute && target && metadata?.coverUrl) {
      const response = await fetch(metadata.coverUrl, { signal: AbortSignal.timeout(30_000) });
      if (!response.ok) throw new Error(`DLsite 封面下载失败 HTTP ${response.status}`);
      const data = Buffer.from(await response.arrayBuffer());
      if (!data.length || !detectImageType(data)) throw new Error('DLsite 封面不是 JPEG/PNG/WebP');
      const root = resolveCoverRoot(db, target.id);
      if (!root) throw new Error('目标作品没有已入库版本，无法保存封面');
      cover = saveCover(db, { workId: target.id, libraryRoot: root, data });
      db.prepare("UPDATE work SET cover_source='dlsite',updated_at=datetime('now','localtime') WHERE id=?").run(target.id);
      db.prepare("INSERT INTO edit_history(target,target_id,field,old_value,new_value) VALUES ('work',?,'cover_source',?, 'dlsite')")
        .run(target.id, 'custom');
    }
    if (execute) {
      transaction(db, () => {
        const insert = db.prepare(`INSERT INTO dlsite_match_confirmation(work_id,rj_code,source,confirmed_at)
          VALUES (?,?,?,datetime('now','localtime'))
          ON CONFLICT(work_id) DO UPDATE SET rj_code=excluded.rj_code,source=excluded.source,confirmed_at=excluded.confirmed_at`);
        for (const work of works) insert.run(work.id, work.rj, 'dlsite-review-table-20261126');
      });
    }
    return { execute, confirmed: works.length, target, metadata, cover };
  } finally { source.close?.(); }
}

async function main() {
  const { values } = parseArgs({ options: { db: { type: 'string' }, execute: { type: 'boolean' } }, strict: true });
  if (!values.db) throw new Error('需要 --db');
  const db = openLibrary(resolve(values.db));
  try {
    const result = await importConfirmations(db, { execute: values.execute === true });
    console.log(JSON.stringify({ execute: result.execute, confirmed: result.confirmed,
      target: result.target ? { id: result.target.id, name: result.target.displayName, rj: result.target.rj } : null,
      dlsiteTitle: result.metadata?.titleJp ?? null, cover: result.cover ? { path: result.cover.coverPath, bytes: result.cover.size } : null }, null, 2));
    if (!result.execute) console.log('dry-run：未写入。确认后加 --execute。');
    return 0;
  } finally { db.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => { console.error(`导入失败：${error?.message || error}`); process.exitCode = 1; });
}
