// Explicit, source-attributed field selection. Search and translation preview do not write SQLite.
import { createHash, randomBytes } from 'node:crypto';
import { detectImageType, MAX_COVER_BYTES, resolveCoverRoot, stageMetadataCover } from './cover.mjs';
import { ReviewError, transaction } from './review-store.mjs';
import { canApplyImportMetadata, completeImportMetadata } from './import-metadata-queue.mjs';
import { resourcePostImageUrl } from './resource-post.mjs';

const sourceIds = new Map([
  ['dlsite', /^(?:RJ|VJ)\d{6,8}$/u],
  ['steam', /^[1-9]\d{0,9}$/u],
  ['vndb', /^v[1-9]\d{0,9}$/u],
  ['bangumi', /^[1-9]\d{0,9}$/u],
  ['source-post', /^post-[1-9]\d{3,11}$/u],
]);
const columns = new Map([['titleJp', 'title_jp'], ['titleZh', 'title_cn_raw'], ['maker', 'circle'],
  ['releaseDate', 'release_date'], ['aliases', 'alias']]);
const fieldKeys = ['cover', 'tags', 'description', ...columns.keys()];
const imageRules = new Map([
  ['dlsite', [new Set(['img.dlsite.jp']), /^\/(?:modpub\/images2\/|resize\/images2\/)/u]],
  ['vndb', [new Set(['t.vndb.org', 's.vndb.org', 'vndb.org']), /^\/cv\//u]],
  ['bangumi', [new Set(['lain.bgm.tv', 'lain.bangumi.tv', 'img1.bangumi.tv']), /^\/pic\/cover\//u]],
  ['steam', [new Set([
    'shared.fastly.steamstatic.com', 'shared.akamai.steamstatic.com', 'shared.cloudflare.steamstatic.com',
    'cdn.fastly.steamstatic.com', 'cdn.akamai.steamstatic.com', 'cdn.cloudflare.steamstatic.com',
    'cdn.steamstatic.com', 'steamcdn-a.akamaihd.net', 'cdn.edgecast.steamstatic.com',
  ]), /^\/(?:store_item_assets\/steam\/)?(?:steam\/)?apps\/[1-9]\d*\//u]],
]);
const selectionIdPattern = /^[a-f0-9]{48}$/u;
const revisionPattern = /^[a-f0-9]{64}$/u;
const ttlMs = 20 * 60_000;
const maxSelections = 24;
const problem = (message, status, code) => new ReviewError(message, status, code);
const validId = value => Number.isSafeInteger(value) && value > 0;
const mimeByType = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };

export function metadataCoverUrl(value, source) {
  if (source === 'source-post') return resourcePostImageUrl(value);
  if (typeof value !== 'string' || value.length > 1200 || /[\\\p{Cc}]/u.test(value)) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.port || url.username || url.password
      || !/^\/[A-Za-z0-9_./-]+\.(?:jpe?g|png|webp)$/iu.test(url.pathname)) return null;
    const rules = source === undefined ? imageRules.values() : [imageRules.get(source)];
    if (![...rules].some(rule => rule?.[0].has(url.hostname) && rule[1].test(url.pathname))) return null;
    url.hash = '';
    // Accept only the standard numeric Steam cache-buster; paths self-identify all other images.
    if (!/^\?t=\d{1,16}$/u.test(url.search)) url.search = '';
    return url.href;
  } catch { return null; }
}

export async function downloadMetadataCover(value, { source, fetchImpl = fetch } = {}) {
  const url = metadataCoverUrl(value, source);
  if (!url) throw problem('该候选没有受支持的封面地址。', 400, 'METADATA_COVER_UNAVAILABLE');
  // Resource-post images are served from a same-family CDN via a short redirect; follow it
  // only while every hop still matches the resource-post image allowlist.
  const followRedirects = source === 'source-post';
  const signal = AbortSignal.timeout(8000);
  let response, reader;
  const cancel = () => { try { void (reader ?? response?.body)?.cancel().catch(() => {}); } catch { /* best effort */ } };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    let current = url;
    const request = (target) => fetchImpl(target, { signal, redirect: followRedirects ? 'manual' : 'error', credentials: 'omit',
      headers: { accept: 'image/jpeg,image/png,image/webp' } });
    response = await request(current);
    for (let hop = 0; followRedirects && [301, 302, 303, 307, 308].includes(response.status); hop += 1) {
      if (hop >= 2) throw new Error();
      const location = response.headers.get('location');
      try { await response.body?.cancel(); } catch { /* ignore */ }
      const next = location ? metadataCoverUrl(new URL(location, current).href, 'source-post') : null;
      if (!next) throw new Error();
      current = next;
      response = await request(current);
    }
    if (!response.ok || response.status !== 200
      || (!followRedirects && (response.redirected || (response.url && response.url !== url)))
      || !response.body || Number(response.headers.get('content-length')) > MAX_COVER_BYTES) throw new Error();
    reader = response.body.getReader();
    let buffer = Buffer.allocUnsafe(16 * 1024);
    let size = 0;
    for (;;) {
      signal.throwIfAborted();
      const { done, value: chunk } = await reader.read();
      if (done) break;
      const nextSize = size + chunk.byteLength;
      if (nextSize > MAX_COVER_BYTES) throw new Error();
      if (nextSize > buffer.length) {
        const grown = Buffer.allocUnsafe(Math.min(MAX_COVER_BYTES, Math.max(nextSize, buffer.length * 2)));
        buffer.copy(grown, 0, 0, size);
        buffer = grown;
      }
      buffer.set(chunk, size);
      size = nextSize;
    }
    signal.throwIfAborted();
    const data = buffer.subarray(0, size);
    const mime = mimeByType[detectImageType(data)];
    if (!mime) throw new Error();
    return { data, mime };
  } catch {
    cancel();
    throw problem('封面下载失败或图片格式、大小不受支持，未应用资料。', 502, 'METADATA_COVER_DOWNLOAD_FAILED');
  } finally {
    signal.removeEventListener('abort', cancel);
    reader?.releaseLock();
  }
}

function tagsOf(db, workId) {
  return db.prepare(`SELECT t.id,t.label FROM work_tag wt JOIN tag t ON t.id=wt.tag_id
    WHERE wt.work_id=? ORDER BY t.label,t.id`).all(workId);
}

function liveWork(db, releaseId) {
  const work = db.prepare(`SELECT w.id,w.display_name AS name,w.rj_code AS rj,w.locked,w.description,
    w.description_source AS source,w.cover_path,w.cover_source,w.cover_origin,w.title_jp,w.title_cn_raw,w.circle,w.release_date,w.alias,
    r.library_root_id AS rootId,r.rel_path AS releasePath,r.exe_rel AS releaseExe,r.engine AS releaseEngine,l.path AS rootPath,
    (SELECT max(e.id) FROM edit_history e WHERE e.target='work' AND e.target_id=w.id AND e.field='cover_path') AS coverEdit
    FROM release r JOIN work w ON w.id = r.work_id JOIN library_root l ON l.id=r.library_root_id
    WHERE r.id = ? AND NOT EXISTS (SELECT 1 FROM release_trash t WHERE t.release_id = r.id AND t.restored_at IS NULL)`).get(releaseId);
  return work && { ...work, tags: tagsOf(db, work.id), coverRoot: resolveCoverRoot(db, work.id) };
}

export function metadataSnapshotRevision(work) {
  return work ? revision(work) : null;
}

function revision(work) {
  // `coverEdit` catches manual same-path uploads whose database cover columns need not change.
  return createHash('sha256').update(JSON.stringify([work.id, work.rootId, work.rootPath, work.releasePath, work.releaseExe, work.releaseEngine,
    work.name, work.rj, work.description, work.source,
    work.cover_path, work.cover_source, work.cover_origin, work.coverRoot, work.coverEdit,
    ...[...columns.values()].map(column => work[column]), work.tags.map(row => [row.id, row.label])])).digest('hex');
}

function currentFields(work) {
  return { cover: Boolean(work.cover_path), tags: work.tags.map(row => row.label), description: work.description,
    ...Object.fromEntries([...columns].map(([field, column]) => [field, work[column]])) };
}

const clip = (value, limit) => value.slice(0, limit).replace(/[\uD800-\uDBFF]$/u, '').trimEnd();
const line = (value, limit = 200) => typeof value === 'string'
  ? clip(value.toWellFormed().normalize('NFC').replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, ' ').trim(), limit) : '';
const cleanDescription = value => typeof value === 'string' ? clip(value.toWellFormed().normalize('NFC').replace(/\r\n?/gu, '\n')
  .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu, '').trim(), 4000) : '';
const languagePattern = /^[a-z]{2,3}(?:[-_][a-z\d]{2,8}){0,3}$/iu;
const chinese = /^zh(?:-|$)/u;
const supportedTranslation = /^(?:en|ja)$/u;

function verifiedDescription(candidate) {
  const description = cleanDescription(candidate.description);
  if (!description) return null;
  const language = typeof candidate.descriptionLanguage === 'string' && languagePattern.test(candidate.descriptionLanguage)
    ? candidate.descriptionLanguage.replaceAll('_', '-').replace(/^[a-z]+/iu, base => base.toLowerCase()) : 'und';
  // Never infer Chinese from unlabelled Han text (Japanese can use the same characters).
  // A Latin script alone does not identify English.
  const translationLanguage = language !== 'und' ? language.split('-')[0]
    : /[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(description) ? 'ja'
      : /^[\p{Script=Latin}\p{Number}\p{Punctuation}\p{Symbol}\s]+$/u.test(description)
        && /\b(?:the|and|with|into|from|you|your|is|are|of)\b/iu.test(description) ? 'en' : 'und';
  return { description, language, translationLanguage, source: `${candidate.source}:${language}:${candidate.id}` };
}

function fullDate(value) {
  if (typeof value !== 'string' || !/^(?!0000)\d{4}-\d{2}-\d{2}$/u.test(value)) return null;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value ? value : null;
}

function candidateChoice(candidate) {
  // A resource-post candidate is only usable when the user explicitly picks it; it is never
  // treated as a verified storefront record and never binds an RJ number.
  const fromPost = candidate?.source === 'source-post' && candidate.verified === false && candidate.match === 'post';
  if (!fromPost && candidate?.verified !== true) return null;
  if (typeof candidate.id !== 'string' || !sourceIds.get(candidate.source)?.test(candidate.id)) return null;
  const description = verifiedDescription(candidate);
  const values = Object.create(null);
  const cover = metadataCoverUrl(candidate.coverUrl, candidate.source);
  if (cover) values.cover = cover;
  const tags = [...new Set((Array.isArray(candidate.tags) ? candidate.tags : []).slice(0, 24)
    .map(value => line(value, 80)).filter(value => value && value.length <= 40))];
  if (tags.length) values.tags = tags;
  if (description && chinese.test(description.language) && /\p{Script=Han}/u.test(description.description)) values.description = description.description;
  for (const field of ['titleJp', 'titleZh', 'maker']) {
    const value = line(candidate[field]);
    if (value) values[field] = value;
  }
  const date = fullDate(candidate.releaseDate);
  if (date) values.releaseDate = date;
  const aliases = [...new Set([...(Array.isArray(candidate.aliases) ? candidate.aliases.slice(0, 12) : []), candidate.altName]
    .flatMap(value => typeof value === 'string' ? value.split(/\s*\|\s*/u).slice(0, 12) : [])
    .map(value => line(value, 140)).filter(Boolean))];
  const alias = aliases.join(' | ');
  if (alias) values.aliases = alias.length <= 400 ? alias : aliases.reduce((joined, item) =>
    joined.length + item.length + 3 <= 400 ? [joined, item].filter(Boolean).join(' | ') : joined, '');
  return { description, values, translation: null };
}

function previewCandidate(candidate, choice, locked = false) {
  const fields = locked ? [] : fieldKeys.filter(key => choice?.values[key] !== undefined || (key === 'description' && choice?.translation));
  const values = choice?.values ?? {};
  return { ...candidate, applicableFields: fields,
    ...Object.fromEntries([...columns.keys()].filter(key => values[key] !== undefined)
      .map(key => [key, key === 'aliases' ? values[key].split(' | ') : values[key]])),
    ...(values.tags && { tags: [...values.tags] }),
    canApplyDescription: !locked && Boolean(choice?.description),
    canTranslateDescription: !locked && Boolean(!choice?.values.description && supportedTranslation.test(choice?.description?.translationLanguage ?? '')),
    ...(choice?.description && { description: choice.description.description, descriptionLanguage: choice.description.language }),
    ...(choice?.translation && { translatedDescription: choice.translation.text, translatedDescriptionLanguage: choice.translation.language,
      translationProvider: choice.translation.provider }),
  };
}

// Batch mode never persists browser-supplied metadata values. Rebuild the same validated
// choices from the local generation report and require its generation-time revision.
function batchChoice(candidate) {
  const choice = candidateChoice(candidate);
  if (!choice) return null;
  if (['id', 'exact'].includes(candidate.match)) {
    const label = line(choice.values.titleZh || choice.values.titleJp || candidate.title, 160);
    if (label) choice.values.displayName = label;
  }
  return choice;
}

export function previewBatchMetadata(work, candidates, missing) {
  const matches = candidates.filter(candidate => batchChoice(candidate) && ['id', 'exact'].includes(candidate.match));
  const strong = matches.filter(candidate => candidate.match === 'id');
  const suggested = strong.length === 1 ? strong[0] : strong.length === 0 && matches.length === 1 ? matches[0] : null;
  return {
    currentFields: { ...currentFields(work), displayName: work.name },
    candidates: candidates.map(candidate => {
      const choice = batchChoice(candidate);
      const preview = previewCandidate(candidate, choice, Boolean(work.locked));
      if (choice?.values.displayName && choice.values.displayName !== work.name && !work.locked) {
        preview.displayName = choice.values.displayName;
        preview.applicableFields.push('displayName');
      }
      const suggestedFields = candidate === suggested ? preview.applicableFields.filter(field => missing.includes(field)) : [];
      return { ...preview, safeSelect: suggestedFields.length > 0, suggestedFields };
    }),
  };
}

export function createMetadataDescriptionSelection(db, { fetchImpl = fetch, coverFileSystem } = {}) {
  const selections = new Map();
  let translating = false;
  let downloading = false;
  const prune = (now) => {
    for (const [id, selection] of selections) if (selection.until <= now) selections.delete(id);
  };
  const selectionPayload = (selectionId, selection, work) => ({ id: selectionId, workId: work.id, revision: selection.expectedRevision,
    replacesDescription: Boolean(work.description?.trim()),
    ...(selection.importReview && { importReview: true }),
    currentFields: { ...currentFields(work), ...(selection.importReview && { displayName: work.name }) } });

  function identify(body, { requireConfirm = true, legacy = false } = {}) {
    const { selectionId, expectedRevision, releaseId, workId, source, id, confirm } = body ?? {};
    if ((requireConfirm && confirm !== true) || !validId(releaseId) || !validId(workId)
      || typeof selectionId !== 'string' || !selectionIdPattern.test(selectionId)
      || typeof expectedRevision !== 'string' || !revisionPattern.test(expectedRevision)
      || typeof id !== 'string' || !sourceIds.get(source)?.test(id)) {
      throw problem('请从本次搜索选中一条已核验的候选，并按要求确认应用。', 400, 'INVALID_METADATA_SELECTION');
    }
    prune(Date.now());
    const selection = selections.get(selectionId);
    if (selection?.releaseId !== releaseId || selection.workId !== workId) throw problem('此版本的搜索结果已失效，请重新搜索。', 409, 'METADATA_SELECTION_EXPIRED');
    if (legacy && selection.fieldsOnly) throw problem('请在本次搜索结果中选择要应用的资料字段。', 400, 'INVALID_METADATA_SELECTION');
    const choice = selection.choices.get(`${source}:${id}`);
    if (!choice || (legacy && !choice.description)) throw problem('此候选没有可应用的已核验资料。', 400,
      legacy ? 'METADATA_DESCRIPTION_UNAVAILABLE' : 'METADATA_FIELDS_UNAVAILABLE');
    return { selection, selectionId, expectedRevision, releaseId, source, id, choice, legacy };
  }

  function validate(context) {
    const { selection, selectionId, expectedRevision, releaseId, legacy, batch } = context;
    prune(Date.now());
    if (!batch && selections.get(selectionId) !== selection) throw problem('此版本的搜索结果已失效，请重新搜索。', 409, 'METADATA_SELECTION_EXPIRED');
    const work = liveWork(db, releaseId);
    if (expectedRevision !== selection.expectedRevision || work?.id !== selection.workId || revision(work) !== expectedRevision) {
      throw problem('本地作品或资料已变更，请重新搜索并确认。', 409, legacy ? 'METADATA_DESCRIPTION_CHANGED' : 'METADATA_CHANGED');
    }
    if (work.locked) throw problem('作品资料已锁定，未应用。', 409, legacy ? 'METADATA_DESCRIPTION_LOCKED' : 'METADATA_LOCKED');
    if (selection.importReview && !canApplyImportMetadata(db, releaseId, work.id, selection.importContext)) {
      throw problem('该入库审核已处理或重试，请重新打开候选。', 409, 'IMPORT_METADATA_UNAVAILABLE');
    }
    return work;
  }

  function applyFields(context, fields, coverData) {
    const { choice, source, id, legacy, selection } = context;
    let staged;
    let applied;
    try {
      applied = transaction(db, () => {
        const work = validate(context);
        const audit = db.prepare("INSERT INTO edit_history(target,target_id,field,old_value,new_value) VALUES ('work',?,?,?,?)");
        const changedFields = [];
        const set = (column, value, oldValue = work[column]) => {
          if (value === oldValue) return false;
          db.prepare(`UPDATE work SET ${column}=? WHERE id=?`).run(value, work.id);
          audit.run(work.id, column, oldValue ?? null, value);
          return true;
        };
        for (const field of fields) {
          let changed = false;
          if (field === 'description') {
            const translation = !legacy && choice.translation;
            const text = translation ? translation.text : choice.description.description;
            const attribution = translation ? `${source}:${translation.language}:${id}:machine:${translation.provider}:${choice.description.translationLanguage}` : choice.description.source;
            const changedText = set('description', text);
            const changedSource = set('description_source', attribution, work.source);
            changed = changedText || changedSource;
          } else if (field === 'cover') {
            staged = stageMetadataCover(db, { workId: work.id, libraryRoot: work.coverRoot, data: coverData, fileSystem: coverFileSystem });
            set('cover_path', staged.coverPath);
            set('cover_source', 'custom'); // An explicitly selected remote cover is protected from background overwrites.
            set('cover_origin', `${source}:${id}`);
            changed = true;
          } else if (field === 'tags') {
            for (const label of choice.values.tags) {
              const tag = db.prepare('SELECT id FROM tag WHERE label=? COLLATE NOCASE').get(label);
              const tagId = tag?.id ?? Number(db.prepare("INSERT INTO tag(label,kind,is_builtin) VALUES (?,'custom',0)").run(label).lastInsertRowid);
              if (db.prepare('INSERT OR IGNORE INTO work_tag(work_id,tag_id) VALUES (?,?)').run(work.id, tagId).changes) changed = true;
            }
            if (changed) audit.run(work.id, 'tags', work.tags.map(row => row.label).join(','), tagsOf(db, work.id).map(row => row.label).join(','));
          } else if (field === 'displayName' && (context.batch || selection.importReview)) {
            changed = set('display_name', choice.values.displayName, work.name);
          } else changed = set(columns.get(field), choice.values[field]);
          if (changed) changedFields.push(field);
        }
        if (changedFields.length) db.prepare("UPDATE work SET updated_at=datetime('now','localtime') WHERE id=?").run(work.id);
        if (selection.importReview) completeImportMetadata(db, context.releaseId);
        const final = liveWork(db, context.releaseId);
        return { changed: changedFields.length > 0, changedFields, workId: work.id,
          ...(selection.importReview && { importReview: true, importStatus: 'applied' }),
          currentFields: { ...currentFields(final), ...(selection.importReview && { displayName: final.name }) },
          revision: revision(final), ...(legacy && { description: final.description, source: final.source }) };
      });
    } catch (error) {
      staged?.rollback();
      throw error;
    }
    staged?.finish();
    selection.expectedRevision = applied.revision;
    return applied;
  }

  return {
    snapshot(releaseId) { return validId(releaseId) ? liveWork(db, releaseId) : null; },
    offer(releaseId, result, work, { fieldsOnly = false, importContext } = {}) {
      const choices = new Map();
      const importReview = Boolean(importContext);
      const candidates = result.candidates.map(candidate => {
        const choice = importReview ? batchChoice(candidate) : candidateChoice(candidate);
        const preview = previewCandidate(candidate, choice, !work || Boolean(work.locked));
        if (work && !work.locked && choice?.values.displayName && choice.values.displayName !== work.name) {
          preview.displayName = choice.values.displayName;
          preview.applicableFields.push('displayName');
        }
        if (fieldsOnly) preview.canApplyDescription = preview.applicableFields.includes('description');
        if (work && !work.locked && choice && (choice.description || preview.applicableFields.length)) {
          // Retain our own copies, independent of response/UI mutations.
          choice.candidate = structuredClone(candidate);
          choices.set(`${candidate.source}:${candidate.id}`, choice);
        }
        return preview;
      });
      if (work?.locked) return { ...result, candidates, metadataLocked: true, descriptionLocked: true };
      if (!choices.size) return { ...result, candidates };
      const now = Date.now();
      prune(now);
      while (selections.size >= maxSelections) selections.delete(selections.keys().next().value);
      const id = randomBytes(24).toString('hex');
      const selection = { workId: work.id, releaseId, choices, fieldsOnly, importReview, importContext,
        expectedRevision: revision(work), until: now + ttlMs };
      selections.set(id, selection);
      return { ...result, candidates, selection: selectionPayload(id, selection, work) };
    },
    apply(body) {
      const result = applyFields(identify(body, { legacy: true }), ['description']);
      const { changed, workId, description, source, revision: expectedRevision } = result;
      return { changed, workId, description, source, revision: expectedRevision };
    },
    async applyMetadata(body) {
      return applyChecked(identify(body), body.fields);
    },
    async applyBatchCandidate({ workId, releaseId, expectedRevision, candidate, fields }) {
      const choice = batchChoice(candidate);
      if (!validId(workId) || !validId(releaseId) || !revisionPattern.test(expectedRevision ?? '') || !choice) {
        throw problem('此候选没有可应用的已核验资料。', 400, 'METADATA_FIELDS_UNAVAILABLE');
      }
      return applyChecked({ batch: true, choice, expectedRevision, releaseId,
        source: candidate.source, id: candidate.id, selection: { workId, expectedRevision } }, fields);
    },
    async translate(body, translator) {
      const context = identify(body, { requireConfirm: false });
      return translateChoice(context, translator);
    },
  };

  async function applyChecked(context, fields) {
      const allowed = context.batch || context.selection.importReview ? [...fieldKeys, 'displayName'] : fieldKeys;
      if (!Array.isArray(fields) || fields.length < 1 || fields.length > allowed.length) {
        throw problem('请选择要应用的资料字段。', 400, 'INVALID_METADATA_FIELDS');
      }
      const checkedFields = [...fields];
      if (new Set(checkedFields).size !== checkedFields.length || checkedFields.some(field => !allowed.includes(field))) {
        throw problem('请选择要应用的资料字段。', 400, 'INVALID_METADATA_FIELDS');
      }
      const { choice } = context;
      if (checkedFields.some(field => choice.values[field] === undefined && !(field === 'description' && choice.translation))) {
        throw problem('候选没有所选字段，简介只可应用原生中文或已预览的机器译文。', 400, 'METADATA_FIELDS_UNAVAILABLE');
      }
      let cover;
      if (checkedFields.includes('cover')) {
        validate(context);
        if (downloading) throw problem('已有封面下载正在进行，请稍后重试。', 429, 'METADATA_COVER_BUSY');
        downloading = true;
        try { cover = await downloadMetadataCover(choice.values.cover, { source: context.source, fetchImpl }); }
        finally { downloading = false; }
      }
      return applyFields(context, checkedFields, cover?.data);
  }

  async function translateChoice(context, translator) {
      const { choice, source, id, selection, selectionId } = context;
      let work = validate(context);
      const original = choice.description;
      if (!original || choice.values.description || !supportedTranslation.test(original.translationLanguage)) {
        throw problem('此候选没有可机翻的日文或英文简介。', 400, 'METADATA_TRANSLATION_UNAVAILABLE');
      }
      if (!choice.translation) {
        if (typeof translator !== 'function') throw problem('本地简介翻译未配置。', 503, 'METADATA_TRANSLATION_UNAVAILABLE');
        if (translating) throw problem('已有翻译正在进行，请稍后重试。', 429, 'METADATA_TRANSLATION_BUSY');
        translating = true;
        try {
          const result = await translator({ text: original.description, sourceLanguage: original.translationLanguage, targetLanguage: 'zh-Hans', source, id });
          work = validate(context); // A lock, stale edit, reassignment or expiry during translation invalidates the preview.
          const text = cleanDescription(result?.text);
          if (!text || text === original.description || !/\p{Script=Han}/u.test(text) || result.language !== 'zh-Hans'
            || typeof result.provider !== 'string' || !/^[a-z][a-z0-9_-]{0,39}$/u.test(result.provider)) {
            throw problem('翻译未返回有效的简体中文简介，未应用。', 502, 'METADATA_TRANSLATION_FAILED');
          }
          choice.translation = { text, language: result.language, provider: result.provider };
        } finally { translating = false; }
      }
      return { candidate: previewCandidate(structuredClone(choice.candidate), choice), selection: selectionPayload(selectionId, selection, work) };
  }
}
