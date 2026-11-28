// archive-drafts.mjs —— 下载/解压前的归档预处理草稿
import { ReviewError, transaction } from './review-store.mjs';
import { CONTENT_TYPES } from './metadata-routing.mjs';

const fail = (message, status = 400, code = 'DRAFT_INVALID') => { throw new ReviewError(message, status, code); };
const text = (value, max = 500) => {
  if (typeof value !== 'string') return null;
  const clean = value.trim();
  if (clean.length > max) fail(`文本最多 ${max} 个字符`);
  if (/[\x00-\x1f\x7f]/u.test(clean)) fail('文本不能包含控制字符');
  return clean || null;
};
const id = (value) => {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number <= 0) fail('草稿编号无效');
  return number;
};
const typeOf = (value) => {
  const type = typeof value === 'string' ? value.trim().toUpperCase() : '';
  if (type && !CONTENT_TYPES.includes(type)) fail('游戏类型无效');
  return type || null;
};

export function listDrafts(db) {
  return db.prepare(`SELECT id,title,local_path AS localPath,source_url AS sourceUrl,content_type AS contentType,
      status,selected_source AS selectedSource,selected_metadata AS selectedMetadata,cover_url AS coverUrl,note,work_id AS workId,
      created_at AS createdAt,updated_at AS updatedAt FROM archive_draft ORDER BY id DESC`).all()
    .map((row) => ({ ...row, selectedMetadata: row.selectedMetadata ? JSON.parse(row.selectedMetadata) : null }));
}

export function createDraft(db, { title, localPath, sourceUrl, contentType, note } = {}) {
  const name = text(title, 300);
  if (!name) fail('草稿标题不能为空');
  return transaction(db, () => {
    const idValue = Number(db.prepare(`INSERT INTO archive_draft(title,local_path,source_url,content_type,note)
      VALUES (?,?,?,?,?)`).run(name, text(localPath, 1000), text(sourceUrl, 1000), typeOf(contentType), text(note, 1000)).lastInsertRowid);
    return listDrafts(db).find((draft) => draft.id === idValue);
  });
}

export function updateDraft(db, { draftId, title, localPath, sourceUrl, contentType, note } = {}) {
  const key = id(draftId);
  return transaction(db, () => {
    if (!db.prepare('SELECT id FROM archive_draft WHERE id=?').get(key)) fail('草稿不存在', 404);
    const current = db.prepare('SELECT * FROM archive_draft WHERE id=?').get(key);
    db.prepare(`UPDATE archive_draft SET title=?,local_path=?,source_url=?,content_type=?,note=?,
      updated_at=datetime('now','localtime') WHERE id=?`)
      .run(title === undefined ? current.title : text(title, 300) || current.title,
        localPath === undefined ? current.local_path : text(localPath, 1000),
        sourceUrl === undefined ? current.source_url : text(sourceUrl, 1000),
        contentType === undefined ? current.content_type : typeOf(contentType),
        note === undefined ? current.note : text(note, 1000), key);
    return listDrafts(db).find((draft) => draft.id === key);
  });
}

export function deleteDraft(db, { draftId } = {}) {
  db.prepare('DELETE FROM archive_draft WHERE id=?').run(id(draftId));
  return { changed: 1 };
}

export function selectDraftSource(db, { draftId, source, metadata } = {}) {
  const key = id(draftId);
  const sourceKey = text(source, 40);
  if (!sourceKey) fail('缺少来源标识');
  if (!metadata || typeof metadata !== 'object') fail('缺少元数据');
  return transaction(db, () => {
    const current = db.prepare('SELECT id FROM archive_draft WHERE id=?').get(key);
    if (!current) fail('草稿不存在', 404);
    const payload = JSON.stringify(metadata);
    db.prepare(`UPDATE archive_draft SET selected_source=?,selected_metadata=?,cover_url=?,
      updated_at=datetime('now','localtime') WHERE id=?`)
      .run(sourceKey, payload, text(metadata.coverUrl, 1000), key);
    return listDrafts(db).find((draft) => draft.id === key);
  });
}
