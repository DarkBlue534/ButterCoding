// series-collections.mjs —— 系列（章节拆分型）与合集（书架）数据层
import { ReviewError, transaction } from './review-store.mjs';

const fail = (message, status = 400, code = 'GROUP_INVALID') => { throw new ReviewError(message, status, code); };
function cleanText(value, label, max, { required = false, multiline = false } = {}) {
  if (value != null && typeof value !== 'string') fail(`${label}必须是文本`);
  const input = value ?? '';
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/u.test(input)) fail(`${label}不能包含控制字符`);
  const text = (multiline ? input.replace(/\r\n?/gu, '\n') : input).trim();
  if (!multiline && /[\t\r\n\u2028\u2029]/u.test(text)) fail(`${label}必须是单行文本`);
  if (text.length > max) fail(`${label}最多 ${max} 个字符`);
  if (required && !text) fail(`${label}不能为空`);
  return text || null;
}
const seriesName = (value) => cleanText(value, '系列名称', 200, { required: true });
const collectionName = (value) => cleanText(value, '合集名称', 200, { required: true });
const japaneseTitle = (value) => cleanText(value, '日文标题', 200);
const seriesNote = (value) => cleanText(value, '系列备注', 500, { multiline: true });
const collectionDescription = (value) => cleanText(value, '合集简介', 500, { multiline: true });
const id = (value, label = '编号') => {
  const number = typeof value === 'number' || typeof value === 'string' ? Number(value) : NaN;
  if (!Number.isSafeInteger(number) || number <= 0) fail(`${label}无效`);
  return number;
};

export function listSeries(db) {
  const series = db.prepare(`SELECT id,name,title_jp AS titleJp,note,
      auto_created AS autoCreated,confirmed,created_at AS createdAt FROM series ORDER BY id`).all();
  const works = db.prepare(`SELECT w.id,w.display_name AS displayName,w.rj_code AS rj,w.series_id AS seriesId,
      w.chapter_no AS chapterNo,w.chapter_label AS chapterLabel,w.cover_path AS coverPath
    FROM work w WHERE w.series_id IS NOT NULL ORDER BY w.series_id,w.chapter_no,w.id`).all();
  const bySeries = new Map();
  for (const work of works) {
    if (!bySeries.has(work.seriesId)) bySeries.set(work.seriesId, []);
    bySeries.get(work.seriesId).push(work);
  }
  return series.map((entry) => ({ ...entry, works: bySeries.get(entry.id) ?? [] }));
}

export function createSeries(db, { name, titleJp, note = null, autoCreated = false, confirmed = true } = {}) {
  const value = seriesName(name);
  const title = japaneseTitle(titleJp);
  const text = seriesNote(note);
  return transaction(db, () => {
    const idValue = Number(db.prepare('INSERT INTO series(name,title_jp,note,auto_created,confirmed) VALUES (?,?,?,?,?)')
      .run(value, title, text, autoCreated ? 1 : 0, confirmed ? 1 : 0).lastInsertRowid);
    return { id: idValue, name: value };
  });
}

export function confirmSeries(db, { seriesId } = {}) {
  const key = id(seriesId, '系列编号');
  return transaction(db, () => {
    const changes = db.prepare("UPDATE series SET confirmed=1,updated_at=datetime('now','localtime') WHERE id=?").run(key).changes;
    if (!changes) fail('系列不存在', 404, 'SERIES_NOT_FOUND');
    return { seriesId: key, confirmed: true };
  });
}

export function confirmCollection(db, { collectionId } = {}) {
  const key = id(collectionId, '合集编号');
  return transaction(db, () => {
    const changes = db.prepare("UPDATE collection SET confirmed=1,updated_at=datetime('now','localtime') WHERE id=?").run(key).changes;
    if (!changes) fail('合集不存在', 404, 'COLLECTION_NOT_FOUND');
    return { collectionId: key, confirmed: true };
  });
}

export function updateSeries(db, { seriesId, name, titleJp, note } = {}) {
  const seriesKey = id(seriesId, '系列编号');
  return transaction(db, () => {
    const row = db.prepare('SELECT name,title_jp AS titleJp,note FROM series WHERE id=?').get(seriesKey);
    if (!row) fail('系列不存在', 404, 'SERIES_NOT_FOUND');
    const value = name === undefined ? row.name : seriesName(name);
    const title = titleJp === undefined ? row.titleJp : japaneseTitle(titleJp);
    const text = note === undefined ? row.note : seriesNote(note);
    if (value !== row.name || title !== row.titleJp || text !== row.note) {
      db.prepare("UPDATE series SET name=?,title_jp=?,note=?,updated_at=datetime('now','localtime') WHERE id=?")
        .run(value, title, text, seriesKey);
    }
    return { id: seriesKey, name: value };
  });
}

export function deleteSeries(db, { seriesId } = {}) {
  const seriesKey = id(seriesId, '系列编号');
  return transaction(db, () => {
    const row = db.prepare('SELECT id FROM series WHERE id=?').get(seriesKey);
    if (!row) fail('系列不存在', 404, 'SERIES_NOT_FOUND');
    const used = db.prepare('SELECT count(*) c FROM work WHERE series_id=?').get(seriesKey).c;
    if (used) fail(`系列下还有 ${used} 个作品，请先移出系列`, 409, 'SERIES_NOT_EMPTY');
    db.prepare('DELETE FROM collection_series WHERE series_id=?').run(seriesKey);
    db.prepare('DELETE FROM series WHERE id=?').run(seriesKey);
    return { changed: 1 };
  });
}

export function assignWorkSeries(db, { workId, seriesId = null, chapterNo = null, chapterLabel = null, expectedSeriesId } = {}) {
  const workKey = id(workId, '作品编号');
  const seriesKey = seriesId == null || seriesId === '' ? null : id(seriesId, '系列编号');
  const expected = expectedSeriesId == null ? expectedSeriesId : id(expectedSeriesId, '原系列编号');
  let chapter = null;
  let label = null;
  // Chapter metadata only has meaning while the work belongs to a series.
  if (seriesKey !== null) {
    if (chapterNo !== null && chapterNo !== '') {
      chapter = (typeof chapterNo === 'number' || (typeof chapterNo === 'string' && chapterNo.trim()))
        ? Number(chapterNo) : NaN;
      if (!Number.isSafeInteger(chapter) || chapter < 0) fail('章节号必须是非负安全整数');
    }
    label = cleanText(chapterLabel, '章节标签', 100);
  }
  return transaction(db, () => {
    const work = db.prepare('SELECT series_id AS seriesId FROM work WHERE id=?').get(workKey);
    if (!work) fail('作品不存在', 404, 'WORK_NOT_FOUND');
    if (expected !== undefined && work.seriesId !== expected) {
      fail('作品的系列已变更，请刷新后重试', 409, 'SERIES_MEMBERSHIP_CHANGED');
    }
    if (seriesKey) {
      const series = db.prepare('SELECT id FROM series WHERE id=?').get(seriesKey);
      if (!series) fail('系列不存在', 404, 'SERIES_NOT_FOUND');
    }
    db.prepare("UPDATE work SET series_id=?,chapter_no=?,chapter_label=?,updated_at=datetime('now','localtime') WHERE id=?")
      .run(seriesKey, chapter, label, workKey);
    return { workId: workKey, seriesId: seriesKey, chapterNo: chapter };
  });
}

export function listCollections(db) {
  const collections = db.prepare(`SELECT id,name,description,
      auto_created AS autoCreated,confirmed,created_at AS createdAt FROM collection ORDER BY id`).all();
  const works = db.prepare(`SELECT cw.collection_id AS collectionId,w.id,w.display_name AS displayName,w.rj_code AS rj,
      w.cover_path AS coverPath FROM collection_work cw JOIN work w ON w.id=cw.work_id ORDER BY cw.sort_order,w.id`).all();
  const series = db.prepare(`SELECT cs.collection_id AS collectionId,s.id,s.name
      FROM collection_series cs JOIN series s ON s.id=cs.series_id ORDER BY cs.sort_order,s.id`).all();
  const workMap = new Map();
  const seriesMap = new Map();
  for (const work of works) {
    if (!workMap.has(work.collectionId)) workMap.set(work.collectionId, []);
    workMap.get(work.collectionId).push(work);
  }
  for (const entry of series) {
    if (!seriesMap.has(entry.collectionId)) seriesMap.set(entry.collectionId, []);
    seriesMap.get(entry.collectionId).push(entry);
  }
  return collections.map((entry) => ({ ...entry,
    works: workMap.get(entry.id) ?? [], series: seriesMap.get(entry.id) ?? [] }));
}

function ensureCollectionNameAvailable(db, name) {
  if (db.prepare('SELECT 1 FROM collection WHERE name=?').get(name)) {
    fail('合集名称已存在', 409, 'COLLECTION_NAME_EXISTS');
  }
}

export function createCollection(db, { name, description = null, autoCreated = false, confirmed = true } = {}) {
  const value = collectionName(name);
  const text = collectionDescription(description);
  return transaction(db, () => {
    ensureCollectionNameAvailable(db, value);
    const idValue = Number(db.prepare('INSERT INTO collection(name,description,auto_created,confirmed) VALUES (?,?,?,?)')
      .run(value, text, autoCreated ? 1 : 0, confirmed ? 1 : 0).lastInsertRowid);
    return { id: idValue, name: value };
  });
}

export function updateCollection(db, { collectionId, name, description } = {}) {
  const key = id(collectionId, '合集编号');
  return transaction(db, () => {
    const row = db.prepare('SELECT name,description FROM collection WHERE id=?').get(key);
    if (!row) fail('合集不存在', 404, 'COLLECTION_NOT_FOUND');
    const value = name === undefined ? row.name : collectionName(name);
    const text = description === undefined ? row.description : collectionDescription(description);
    if (value !== row.name) ensureCollectionNameAvailable(db, value);
    if (value !== row.name || text !== row.description) {
      db.prepare("UPDATE collection SET name=?,description=?,updated_at=datetime('now','localtime') WHERE id=?")
        .run(value, text, key);
    }
    return { id: key, name: value };
  });
}

export function deleteCollection(db, { collectionId } = {}) {
  const key = id(collectionId, '合集编号');
  return transaction(db, () => {
    db.prepare('DELETE FROM collection WHERE id=?').run(key);
    return { changed: 1 };
  });
}

export function addWorkToCollection(db, { collectionId, workId } = {}) {
  const collectionKey = id(collectionId, '合集编号');
  const workKey = id(workId, '作品编号');
  return transaction(db, () => {
    if (!db.prepare('SELECT id FROM collection WHERE id=?').get(collectionKey)) fail('合集不存在', 404);
    if (!db.prepare('SELECT id FROM work WHERE id=?').get(workKey)) fail('作品不存在', 404);
    const order = (db.prepare('SELECT COALESCE(MAX(sort_order),0)+1 c FROM collection_work WHERE collection_id=?').get(collectionKey).c) || 1;
    db.prepare('INSERT OR IGNORE INTO collection_work(collection_id,work_id,sort_order) VALUES (?,?,?)').run(collectionKey, workKey, order);
    return { collectionId: collectionKey, workId: workKey };
  });
}

export function removeWorkFromCollection(db, { collectionId, workId } = {}) {
  db.prepare('DELETE FROM collection_work WHERE collection_id=? AND work_id=?').run(id(collectionId), id(workId));
  return { changed: 1 };
}

export function addSeriesToCollection(db, { collectionId, seriesId } = {}) {
  const collectionKey = id(collectionId, '合集编号');
  const seriesKey = id(seriesId, '系列编号');
  return transaction(db, () => {
    if (!db.prepare('SELECT id FROM collection WHERE id=?').get(collectionKey)) fail('合集不存在', 404);
    if (!db.prepare('SELECT id FROM series WHERE id=?').get(seriesKey)) fail('系列不存在', 404);
    const order = (db.prepare('SELECT COALESCE(MAX(sort_order),0)+1 c FROM collection_series WHERE collection_id=?').get(collectionKey).c) || 1;
    db.prepare('INSERT OR IGNORE INTO collection_series(collection_id,series_id,sort_order) VALUES (?,?,?)').run(collectionKey, seriesKey, order);
    return { collectionId: collectionKey, seriesId: seriesKey };
  });
}

export function removeSeriesFromCollection(db, { collectionId, seriesId } = {}) {
  db.prepare('DELETE FROM collection_series WHERE collection_id=? AND series_id=?').run(id(collectionId), id(seriesId));
  return { changed: 1 };
}
