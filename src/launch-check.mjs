// launch-check.mjs —— 批量检查缺启动入口/可疑入口
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { scanSingleCandidate } from './scan.mjs';

const SUSPICIOUS = /(^|[\\/])(launcher|setup|install|unins|createdump|crash|mypatch|setmovie|alpharomdie|startmenu|config|update|repair)[^\\/]*\.(exe|bat|cmd)$/i;

export function checkLaunchEntries(db) {
  const all = db.prepare(`SELECT r.id AS releaseId,w.display_name AS workName,r.rel_path AS relPath,lr.path AS root,
      r.exe_rel AS exeRel,
      (SELECT count(*) FROM release_launch l WHERE l.release_id=r.id) AS launchCount
    FROM release r JOIN work w ON w.id=r.work_id JOIN library_root lr ON lr.id=r.library_root_id
    ORDER BY r.id`).all();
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
