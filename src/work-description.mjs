// Fetch an official Simplified Chinese storefront summary on demand.
import { createDlsiteLocalizedSource, DLSITE_CODE, isLegacyJapaneseDescription } from './dlsite-localized.mjs';
import { ReviewError, transaction } from './review-store.mjs';

function getWork(db, workId) {
  const work = db.prepare('SELECT id,rj_code AS rj,locked,description,description_source AS descriptionSource FROM work WHERE id=?').get(Number(workId));
  if (!work) throw new ReviewError('作品不存在', 404);
  return work;
}

function cached(work) {
  if (!work.description?.trim() || isLegacyJapaneseDescription(work.description, work.descriptionSource)) return null;
  return { workId: work.id, description: work.description, source: work.descriptionSource, cached: true };
}

export async function fetchWorkDescription(db, { workId, refresh = false } = {}, source = createDlsiteLocalizedSource()) {
  const work = getWork(db, workId);
  const current = cached(work);
  if (current) return current;
  const unavailable = (reason) => ({ workId: work.id, description: null, source: null, cached: false, reason });
  if (!DLSITE_CODE.test(work.rj ?? '')) return unavailable('没有已绑定的 DLsite 番号，暂时无法自动获取简介。');
  if (!refresh) return unavailable('尚未缓存中文简介。');
  if (work.locked) return unavailable('作品元数据已锁定，未自动改写简介。');
  let result;
  try { result = await source.detail(work.rj); }
  catch { throw new ReviewError('暂时无法读取 DLsite 简介，请稍后重试。', 502, 'DLSITE_DESCRIPTION_UNAVAILABLE'); }
  if (!result?.description) return unavailable('DLsite 暂未提供可确认的简体中文简介。');
  return transaction(db, () => {
    const latest = getWork(db, workId);
    if (latest.rj !== work.rj) return unavailable('DLsite 番号已变更，请刷新后重试。');
    const nowCached = cached(latest);
    if (nowCached) return nowCached;
    if (latest.locked) return unavailable('作品元数据已锁定，未自动改写简介。');
    const provenance = `dlsite:zh_CN:${result.descriptionRj}`;
    db.prepare("UPDATE work SET description=?,description_source=?,updated_at=datetime('now','localtime') WHERE id=?")
      .run(result.description, provenance, work.id);
    const audit = db.prepare("INSERT INTO edit_history(target,target_id,field,old_value,new_value) VALUES ('work',?,?,?,?)");
    audit.run(work.id, 'description', latest.description, result.description);
    audit.run(work.id, 'description_source', latest.descriptionSource, provenance);
    return { workId: work.id, description: result.description, source: provenance, cached: false };
  });
}
