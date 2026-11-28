// dlsite-workbench.mjs —— 批量自动匹配结果的人工处理工作台数据层
import { readFileSync } from 'node:fs';
import { ReviewError, transaction } from './review-store.mjs';

export const WORKBENCH_STATUSES = new Set(['applied', 'skipped']);

function reportPathDefault() {
  return new URL('../out/auto-match-report.json', import.meta.url);
}

export function loadWorkbench(db, { reportPath = reportPathDefault() } = {}) {
  let report;
  try { report = JSON.parse(readFileSync(reportPath, 'utf8')); }
  catch (error) {
    if (error?.code === 'ENOENT') return { total: 0, counts: {}, items: [], report: null };
    throw new ReviewError(`读取自动匹配报告失败：${error.message}`, 500, 'MATCH_REPORT_READ');
  }
  const ids = (report.results ?? []).map((item) => item.workId).filter(Number.isSafeInteger);
  const works = new Map();
  if (ids.length) {
    const placeholders = ids.map(() => '?').join(',');
    for (const row of db.prepare(`SELECT w.id AS workId,w.display_name AS displayName,w.title_jp AS titleJp,
        w.rj_code AS rjCode,w.circle,w.cover_path AS coverPath,w.favorite,w.rating,
        (SELECT rj_code FROM dlsite_match_confirmation c WHERE c.work_id=w.id) AS confirmedRj,
        (SELECT status FROM dlsite_match_decision d WHERE d.work_id=w.id) AS decision,
        (SELECT note FROM dlsite_match_decision d WHERE d.work_id=w.id) AS decisionNote
      FROM work w WHERE w.id IN (${placeholders})`).all(...ids)) works.set(row.workId, row);
  }
  const items = (report.results ?? []).map((entry) => {
    const work = works.get(entry.workId) ?? {};
    const candidates = (entry.candidates ?? []).map((candidate) => ({
      rj: candidate.rj, title: candidate.title, titleJp: candidate.titleJp,
      circle: candidate.circle, releaseDate: candidate.releaseDate, tags: candidate.tags ?? [],
      score: candidate.score, coverUrl: candidate.coverUrl, url: candidate.url,
      matchedTerm: candidate.matchedTerm ?? null,
    }));
    return {
      workId: entry.workId, releaseId: entry.releaseId,
      displayName: work.displayName ?? entry.displayName,
      titleJp: work.titleJp ?? null, currentRj: work.rjCode ?? null, circle: work.circle ?? null,
      coverPath: work.coverPath ?? null, favorite: Boolean(work.favorite), rating: work.rating ?? null,
      confirmed: Boolean(work.confirmedRj), decision: work.decision ?? null, decisionNote: work.decisionNote ?? null,
      status: entry.status, japaneseNames: entry.japaneseNames ?? [], candidates,
    };
  });
  const counts = {};
  for (const item of items) counts[item.status] = (counts[item.status] ?? 0) + 1;
  return { total: items.length, counts, items, report: { generatedAt: report.generatedAt, complete: report.complete } };
}

export function setWorkbenchDecision(db, { workId, status, rj = null, note = null } = {}) {
  if (!Number.isSafeInteger(workId) || workId <= 0) throw new ReviewError('作品编号无效', 400, 'MATCH_WORK_INVALID');
  if (!WORKBENCH_STATUSES.has(status)) throw new ReviewError('处理状态无效', 400, 'MATCH_STATUS_INVALID');
  const work = db.prepare('SELECT id FROM work WHERE id=?').get(workId);
  if (!work) throw new ReviewError('作品不存在或已变动', 404, 'MATCH_WORK_NOT_FOUND');
  transaction(db, () => {
    db.prepare(`INSERT INTO dlsite_match_decision(work_id,status,rj_code,note,updated_at)
      VALUES (?,?,?,?,datetime('now','localtime'))
      ON CONFLICT(work_id) DO UPDATE SET status=excluded.status,rj_code=excluded.rj_code,
        note=excluded.note,updated_at=excluded.updated_at`)
      .run(workId, status, rj, note);
  });
  return { workId, status, rj, note };
}
