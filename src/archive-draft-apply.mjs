// archive-draft-apply.mjs —— 把归档草稿的已选元数据应用到已入库作品
import { detectImageType, resolveCoverRoot, saveCover } from './cover.mjs';
import { ReviewError, transaction } from './review-store.mjs';

const COVER_HOSTS = new Set(['img.dlsite.jp', 't.vndb.org', 's.vndb.org', 'vndb.org', 'img.achost.top']);

function validDate(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null;
}

function coverUrlAllowed(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && COVER_HOSTS.has(url.hostname);
  } catch { return false; }
}

export async function applyDraftToWork(db, { draftId, workId, applyCover = true } = {}) {
  const draftKey = Number(draftId);
  const workKey = Number(workId);
  if (!Number.isSafeInteger(draftKey) || draftKey <= 0) throw new ReviewError('草稿编号无效', 400);
  if (!Number.isSafeInteger(workKey) || workKey <= 0) throw new ReviewError('作品编号无效', 400);
  const draft = db.prepare(`SELECT id,title,content_type AS contentType,selected_source AS selectedSource,
      selected_metadata AS selectedMetadata,cover_url AS coverUrl FROM archive_draft WHERE id=?`).get(draftKey);
  if (!draft) throw new ReviewError('草稿不存在', 404);
  if (!draft.selectedMetadata) throw new ReviewError('草稿还没有选定来源版本', 409);
  let metadata;
  try { metadata = JSON.parse(draft.selectedMetadata); }
  catch { throw new ReviewError('草稿元数据已损坏', 409); }
  const work = db.prepare(`SELECT w.id,w.title_jp AS titleJp,w.title_cn_raw AS titleCn,w.alias,w.circle,w.release_date AS releaseDate,
      w.content_type AS contentType,w.cover_path AS coverPath FROM work w WHERE w.id=?`).get(workKey);
  if (!work) throw new ReviewError('作品不存在', 404);

  const jp = typeof metadata.titleJp === 'string' ? metadata.titleJp.trim() : '';
  const cn = typeof metadata.titleZh === 'string' ? metadata.titleZh.trim()
    : typeof metadata.titleCn === 'string' ? metadata.titleCn.trim() : '';
  const circle = typeof metadata.circle === 'string' ? metadata.circle.trim()
    : Array.isArray(metadata.developers) && typeof metadata.developers[0] === 'string' ? metadata.developers[0].trim() : '';
  const releaseDate = validDate(metadata.releaseDate);
  const aliases = [];
  if (Array.isArray(metadata.aliases)) aliases.push(...metadata.aliases.filter((value) => typeof value === 'string'));
  if (typeof metadata.altName === 'string' && metadata.altName.trim()) aliases.push(metadata.altName.trim());
  const existingAliases = String(work.alias ?? '').split(/\s*\|\s*/).filter(Boolean);
  const mergedAliases = [...new Set([...existingAliases, ...aliases.map((value) => value.trim()).filter(Boolean)])].join(' | ');

  const changes = [];
  transaction(db, () => {
    const set = (field, oldValue, newValue) => {
      if (newValue == null || oldValue) return;
      db.prepare(`UPDATE work SET ${field}=?,updated_at=datetime('now','localtime') WHERE id=?`).run(newValue, workKey);
      db.prepare("INSERT INTO edit_history(target,target_id,field,old_value,new_value) VALUES ('work',?,?,?,?)")
        .run(workKey, field, oldValue ?? null, newValue);
      changes.push(field);
    };
    set('title_jp', work.titleJp, jp || null);
    set('title_cn_raw', work.titleCn, cn || null);
    set('circle', work.circle, circle || null);
    set('release_date', work.releaseDate, releaseDate);
    set('content_type', work.contentType, draft.contentType || null);
    if (mergedAliases && mergedAliases !== (work.alias ?? '')) {
      db.prepare("UPDATE work SET alias=?,updated_at=datetime('now','localtime') WHERE id=?").run(mergedAliases, workKey);
      db.prepare("INSERT INTO edit_history(target,target_id,field,old_value,new_value) VALUES ('work',?,'alias',?,?)")
        .run(workKey, work.alias ?? null, mergedAliases);
      changes.push('alias');
    }
    for (const value of Array.isArray(metadata.tags) ? metadata.tags.slice(0, 50) : []) {
      const tag = typeof value === 'string' ? value.trim() : '';
      if (!tag || tag.length > 100) continue;
      db.prepare('INSERT OR IGNORE INTO tag(label) VALUES (?)').run(tag);
      db.prepare('INSERT OR IGNORE INTO work_tag(work_id,tag_id) SELECT ?,id FROM tag WHERE label=?').run(workKey, tag);
    }
  });

  let cover = null;
  if (applyCover && !work.coverPath && coverUrlAllowed(draft.coverUrl)) {
    try {
      const root = resolveCoverRoot(db, workKey);
      if (root) {
        const coverHeaders = { 'user-agent': 'GameLibrary/0.1', accept: 'image/*' };
        if (new URL(draft.coverUrl).hostname === 'img.achost.top') coverHeaders.referer = 'https://2dfan.com/';
        const response = await fetch(draft.coverUrl, { headers: coverHeaders, signal: AbortSignal.timeout(20_000) });
        if (response.ok) {
          const data = Buffer.from(await response.arrayBuffer());
          if (data.length && detectImageType(data)) {
            cover = saveCover(db, { workId: workKey, libraryRoot: root, data });
            db.prepare("UPDATE work SET cover_source='custom',cover_origin=?,updated_at=datetime('now','localtime') WHERE id=?")
              .run(draft.selectedSource || 'draft', workKey);
            db.prepare("INSERT INTO edit_history(target,target_id,field,old_value,new_value) VALUES ('work',?,'cover_origin',NULL,?)")
              .run(workKey, draft.selectedSource || 'draft');
          }
        }
      }
    } catch { cover = null; }
  }
  db.prepare("UPDATE archive_draft SET work_id=?,status='linked',updated_at=datetime('now','localtime') WHERE id=?")
    .run(workKey, draftKey);
  return { draftId: draftKey, workId: workKey, changes, cover, source: draft.selectedSource };
}
