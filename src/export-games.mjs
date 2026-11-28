// export-games.mjs —— 将已入库游戏目录复制到目标文件夹，并写导出清单
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

function safeName(value) {
  return String(value ?? '').replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ').replace(/\s+/g, ' ').trim().replace(/[. ]+$/g, '').slice(0, 100) || 'game';
}

function uniqueTarget(root, name) {
  let target = join(root, name);
  let index = 2;
  while (existsSync(target)) { target = join(root, `${name} - 导出${index > 2 ? ` ${index}` : ''}`); index += 1; }
  return target;
}

export function exportGames(db, { workIds, destination, execute = false } = {}) {
  if (!Array.isArray(workIds) || !workIds.length) throw new Error('至少选择一个要导出的作品');
  if (!destination || !String(destination).trim()) throw new Error('需要导出目标目录');
  const dest = resolve(String(destination).trim());
  const rows = db.prepare(`SELECT r.id AS releaseId,r.rel_path AS relPath,r.exe_rel AS exe,lr.path AS root,
      w.id AS workId,w.display_name AS displayName,w.title_jp AS titleJp,w.rj_code AS rj,w.content_type AS contentType
    FROM work w JOIN release r ON r.work_id=w.id JOIN library_root lr ON lr.id=r.library_root_id
    WHERE w.id IN (${workIds.map(() => '?').join(',')}) ORDER BY w.id,r.id`).all(...workIds);
  if (!rows.length) throw new Error('没有找到可导出的作品');
  const results = [];
  if (execute) mkdirSync(dest, { recursive: true });
  const manifest = { schema: 'game-library/export@1', generatedAt: new Date().toISOString(), destination: dest, games: [] };
  const byWork = new Map();
  for (const row of rows) {
    if (!byWork.has(row.workId)) byWork.set(row.workId, []);
    byWork.get(row.workId).push(row);
  }
  for (const [workId, releases] of byWork) {
    const first = releases[0];
    const source = join(first.root, first.relPath);
    if (!existsSync(source)) { results.push({ workId, status: 'error', message: `源目录不存在：${source}` }); continue; }
    const target = execute ? uniqueTarget(dest, safeName(first.displayName)) : join(dest, safeName(first.displayName));
    const entry = { workId, displayName: first.displayName, titleJp: first.titleJp, rj: first.rj,
      contentType: first.contentType, target, releases: releases.map((row) => ({ releaseId: row.releaseId,
        relPath: row.relPath, exe: row.exe, source: join(row.root, row.relPath) })) };
    if (!execute) { results.push({ workId, status: 'ready', target }); continue; }
    try {
      if (releases.length === 1) cpSync(source, target, { recursive: true, errorOnExist: true, force: false });
      else {
        mkdirSync(target, { recursive: true });
        for (const release of releases) {
          const releaseSource = join(release.root, release.relPath);
          if (existsSync(releaseSource)) cpSync(releaseSource, join(target, safeName(release.relPath)), { recursive: true, errorOnExist: true, force: false });
        }
      }
      writeFileSync(join(target, '.game-export.json'), JSON.stringify(entry, null, 2), 'utf8');
      manifest.games.push(entry);
      results.push({ workId, status: 'exported', target, releases: releases.length });
    } catch (error) {
      results.push({ workId, status: 'error', message: error.message });
    }
  }
  if (execute) writeFileSync(join(dest, '.game-library-export.json'), JSON.stringify(manifest, null, 2), 'utf8');
  return { destination: dest, total: byWork.size, results,
    counts: results.reduce((acc, entry) => { acc[entry.status] = (acc[entry.status] ?? 0) + 1; return acc; }, {}) };
}
