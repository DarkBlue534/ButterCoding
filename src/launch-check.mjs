// launch-check.mjs —— 批量检查缺启动入口/可疑入口
import { join, win32 } from 'node:path';
import { existsSync } from 'node:fs';
import { scanSingleCandidate, launchKindOf } from './scan.mjs';
import { ReviewError, transaction } from './review-store.mjs';
import { safeRelativePath } from './rename.mjs';

const SUSPICIOUS = /(^|[\\/])(launcher|setup|install|unins|createdump|crash|mypatch|setmovie|alpharomdie|startmenu|config|update|repair)[^\\/]*\.(exe|bat|cmd)$/i;

export function checkLaunchEntries(db, { releaseId = null } = {}) {
  const all = db.prepare(`SELECT r.id AS releaseId,w.display_name AS workName,r.rel_path AS relPath,lr.path AS root,
      r.exe_rel AS exeRel,
      (SELECT count(*) FROM release_launch l WHERE l.release_id=r.id) AS launchCount
    FROM release r JOIN work w ON w.id=r.work_id JOIN library_root lr ON lr.id=r.library_root_id
    ${Number.isSafeInteger(releaseId) && releaseId > 0 ? 'WHERE r.id=?' : ''}
    ORDER BY r.id`).all(...(Number.isSafeInteger(releaseId) && releaseId > 0 ? [releaseId] : []));
  const rows = all.filter((row) => {
    if (!row.exeRel) return true;
    if (SUSPICIOUS.test(row.exeRel)) return true;
    return !existsSync(join(row.root, row.relPath, row.exeRel));
  });
  const items = rows.map((row) => {
    const folder = join(row.root, row.relPath);
    let candidates = [];
    let error = null;
    try {
      const item = scanSingleCandidate(folder);
      candidates = (item.launchFiles ?? []).map((entry) => ({ rel: entry.rel, kind: entry.kind,
        suspicious: SUSPICIOUS.test(entry.rel) }));
    } catch (cause) { error = cause.message; }
    return { releaseId: row.releaseId, workName: row.workName, relPath: row.relPath, root: row.root,
      exeRel: row.exeRel, candidates, error };
  });
  return { total: items.length, missing: items.filter((item) => !item.exeRel && !item.error).length,
    errors: items.filter((item) => item.error).length, items };
}

// Repair an existing release whose launch rows are missing/stale. This is the
// explicit action behind “启动检查 → 设为启动”: it rescans the release folder,
// writes the discovered launch list and chooses one safe entry.
export function rescanReleaseLaunch(db, { releaseId, relPath = null } = {}) {
  if (!Number.isSafeInteger(releaseId) || releaseId <= 0) throw new ReviewError('版本编号无效', 400, 'INVALID_RELEASE');
  const release = db.prepare(`SELECT r.id,r.work_id AS workId,r.rel_path AS relPath,r.engine,lr.path AS root,lr.mode AS rootMode
    FROM release r JOIN library_root lr ON lr.id=r.library_root_id WHERE r.id=?`).get(releaseId);
  if (!release) throw new ReviewError('版本不存在或已变动，请刷新列表', 404, 'RELEASE_NOT_FOUND');
  if (release.rootMode !== 'absolute' || !/^[a-z]:[\\/]/i.test(release.root)) {
    throw new ReviewError('该版本不是 Windows 盘符绝对库根，无法扫描启动入口', 409, 'LAUNCH_UNSUPPORTED_ROOT');
  }
  const folder = win32.join(release.root, release.relPath);
  let item;
  try { item = scanSingleCandidate(folder); }
  catch (error) { throw new ReviewError(`无法扫描版本目录：${error?.message || error}`, 409, 'LAUNCH_SCAN_FAILED'); }
  const candidates = (item.launchFiles ?? []).map((entry) => ({ ...entry,
    suspicious: SUSPICIOUS.test(entry.rel), exists: existsSync(win32.join(folder, entry.rel)) }))
    .filter((entry) => entry.exists);
  const requested = relPath === null || relPath === undefined ? null : safeRelativePath(relPath);
  if (requested) {
    const requestedPath = win32.join(folder, requested);
    const requestedKind = launchKindOf(requested);
    if (!requestedKind || !existsSync(requestedPath)) {
      throw new ReviewError('选择的启动文件不在版本目录中', 409, 'LAUNCH_NOT_FOUND');
    }
    if (!candidates.some((entry) => win32.normalize(entry.rel) === win32.normalize(requested))) {
      candidates.push({ rel: requested, kind: requestedKind, suspicious: SUSPICIOUS.test(requested), exists: true });
    }
  }
  if (!candidates.length) throw new ReviewError('目录中仍未识别到可启动文件，请确认游戏目录完整', 409, 'LAUNCH_NOT_FOUND');
  const selected = requested
    ? candidates.find((entry) => win32.normalize(entry.rel) === win32.normalize(requested))
    : (candidates.find((entry) => entry.kind === 'exe' && !entry.suspicious) ?? candidates[0]);
  if (!selected) throw new ReviewError('选择的启动文件不在本次扫描结果中，请刷新后重选', 409, 'LAUNCH_NOT_FOUND');
  return transaction(db, () => {
    db.prepare("UPDATE release SET exe_rel=?,updated_at=datetime('now','localtime') WHERE id=?").run(selected.rel, releaseId);
    if (item.engine && item.engine !== 'unknown' && (!release.engine || release.engine === 'unknown')) {
      db.prepare("UPDATE release SET engine=? WHERE id=?").run(item.engine, releaseId);
    }
    db.prepare(`INSERT INTO install(release_id,exe_rel) VALUES (?,?)
      ON CONFLICT(release_id) DO UPDATE SET exe_rel=excluded.exe_rel`).run(releaseId, selected.rel);
    db.prepare('DELETE FROM release_launch WHERE release_id=?').run(releaseId);
    const insert = db.prepare('INSERT INTO release_launch(release_id,rel_path,kind,sort,chosen) VALUES (?,?,?,?,?)');
    candidates.forEach((entry, index) => insert.run(releaseId, entry.rel, entry.kind, index, entry.rel === selected.rel ? 1 : 0));
    db.prepare("INSERT INTO edit_history(target,target_id,field,old_value,new_value) VALUES ('release',?,'exe_rel',?,?)")
      .run(releaseId, null, selected.rel);
    return { changed: 1, releaseId, exeRel: selected.rel, engine: item.engine,
      candidates: candidates.map((entry) => ({ rel: entry.rel, kind: entry.kind, suspicious: entry.suspicious })) };
  });
}
