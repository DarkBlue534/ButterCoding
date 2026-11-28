// import-approved-pending.mjs —— 按用户确认的 82 项清单导入
// 61 个可正常接受的候选走批量接受；14 个特殊候选（无入口/被误判合集）强制入库，启动文件留空。
// 用法: node src/import-approved-pending.mjs --db out/review-panel.db [--execute]
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { commitBatch, openLibrary, previewBatch, transaction } from './review-store.mjs';
import { registerImportMetadata } from './import-metadata-queue.mjs';

const NORMAL_IDS = [
  23, 28, 29, 30, 31, 32, 33, 34, 36, 37, 39, 42, 45, 46, 47, 48, 51, 54, 55, 58, 61, 62, 64, 66, 68,
  72, 73, 74, 75, 77, 80, 85, 87, 88, 89, 93, 96, 97, 98, 153, 168, 185, 186, 187, 231, 262, 265, 306,
  308, 324, 325, 342, 357, 361, 397, 409, 415, 424, 451, 492, 499,
];
const FORCED_IDS = [69, 146, 362, 449, 483, 7, 17, 79, 309, 341, 412, 468, 524, 525];
// 保持明确：以下 6 个合集 + 95 暂不导入，等人工拆分/确认。
export const HELD_COLLECTIONS = [26, 81, 91, 296, 383, 384, 95];

function contentTypeFor(category, gameType) {
  if (gameType) return gameType;
  return ({ ACT: 'ACT', RPG_C: 'RPG', GAL: 'ADV' })[category] ?? 'OTHER';
}

function copyRelations(db, candidateId, releaseId) {
  const copyTranslation = db.prepare('INSERT OR IGNORE INTO translation(release_id,kind,rel_path) VALUES (?,?,?)');
  for (const entry of db.prepare('SELECT rel_path AS relPath,kind FROM candidate_translation WHERE candidate_id=? ORDER BY sort,rel_path').all(candidateId)) {
    copyTranslation.run(releaseId, entry.kind, entry.relPath);
  }
  const copySave = db.prepare('INSERT OR IGNORE INTO save_location(release_id,kind,path,detected_by) VALUES (?,?,?,?)');
  for (const entry of db.prepare('SELECT kind,path FROM candidate_save WHERE candidate_id=? ORDER BY sort,kind,path').all(candidateId)) {
    copySave.run(releaseId, entry.kind, entry.path, 'engine_rule');
  }
}

function forceImport(db, id) {
  return transaction(db, () => {
    const row = db.prepare(`SELECT s.id,s.state,s.rel_path AS relPath,s.guess_name AS guessName,s.detected_engine AS engine,
        s.size_bytes AS bytes,s.ts_suggest AS tsSuggest,s.library_root_id AS rootId,
        d.name,d.category,d.structure,d.has_fullsave AS hasFullsave,d.game_type AS gameType
      FROM scan_candidate s LEFT JOIN candidate_detail d ON d.candidate_id=s.id WHERE s.id=?`).get(id);
    if (!row) throw new Error(`候选 ${id} 不存在`);
    if (row.state !== 'pending') throw new Error(`候选 ${id} 状态不是 pending（${row.state}）`);
    const name = String(row.name || row.guessName || row.relPath.split('\\').pop() || `候选 ${id}`).trim();
    const contentType = contentTypeFor(row.category, row.gameType);
    const workId = Number(db.prepare('INSERT INTO work(display_name,title_jp,content_type,note) VALUES (?,?,?,?)')
      .run(name, name, contentType, `用户确认强制导入：候选 #${id}`).lastInsertRowid);
    const releaseId = Number(db.prepare(`INSERT INTO release(work_id,library_root_id,rel_path,category,engine,size_bytes,
        exe_rel,translation_status_id,has_fullsave) VALUES (?,?,?,?,?,?,?,?,?)`)
      .run(workId, row.rootId, row.relPath, row.category, row.engine, row.bytes, null, null, row.hasFullsave).lastInsertRowid);
    copyRelations(db, id, releaseId);
    db.prepare("UPDATE scan_candidate SET state='accepted' WHERE id=?").run(id);
    db.prepare("INSERT INTO candidate_decision(candidate_id,release_id,rj_choice) VALUES (?,?,'none')").run(id, releaseId);
    registerImportMetadata(db, releaseId, workId);
    return { id, workId, releaseId, name, contentType, launch: null };
  });
}

function updateImportedTypes(db, candidateIds) {
  const update = db.prepare('UPDATE work SET content_type=? WHERE id=? AND (content_type IS NULL OR content_type=\'\')');
  for (const id of candidateIds) {
    const row = db.prepare(`SELECT d.category,d.game_type AS gameType,r.work_id AS workId
      FROM candidate_decision cd JOIN release r ON r.id=cd.release_id
      LEFT JOIN candidate_detail d ON d.candidate_id=cd.candidate_id WHERE cd.candidate_id=?`).get(id);
    if (row?.workId) update.run(contentTypeFor(row.category, row.gameType), row.workId);
  }
}

async function main() {
  const { values } = parseArgs({ options: { db: { type: 'string' }, execute: { type: 'boolean' } }, strict: true });
  if (!values.db) throw new Error('需要 --db');
  const db = openLibrary(resolve(values.db));
  try {
    const pending = db.prepare("SELECT id FROM scan_candidate WHERE state='pending' ORDER BY id").all().map((row) => row.id);
    const normal = NORMAL_IDS.filter((id) => pending.includes(id));
    const missingNormal = NORMAL_IDS.filter((id) => !pending.includes(id));
    const chunks = [];
    for (let index = 0; index < normal.length; index += 20) chunks.push(normal.slice(index, index + 20));
    const previews = chunks.map((ids) => ({ ids, ...previewBatch(db, { ids, action: 'accept' }) }));
    console.log(JSON.stringify({ pending: pending.length, normal: normal.length, missingNormal,
      chunks: previews.map((entry) => ({ count: entry.ids.length, canCommit: entry.canCommit })), forced: FORCED_IDS,
      held: HELD_COLLECTIONS }, null, 2));
    if (!values.execute) { console.log('dry-run：未写入。确认后加 --execute。'); return; }
    if (previews.some((entry) => !entry.canCommit)) throw new Error('批量接受预览未通过，先处理冲突');
    let changed = 0;
    for (const entry of previews) {
      const result = commitBatch(db, { ids: entry.ids, action: 'accept', receipt: entry.receipt });
      changed += result.changed;
      updateImportedTypes(db, entry.ids);
    }
    const forced = FORCED_IDS.map((id) => forceImport(db, id));
    updateImportedTypes(db, FORCED_IDS);
    console.log(JSON.stringify({ changed, forced: forced.length, forcedItems: forced }, null, 2));
  } finally { db.close(); }
}

main().catch((error) => { console.error(`导入失败：${error?.message || error}`); process.exitCode = 1; });
