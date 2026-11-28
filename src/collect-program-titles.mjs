// Collect evidence for an explicitly selected work cohort. Never starts a program or writes SQLite.
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { extractProgramTitles, groupProgramTitles } from './program-title.mjs';

const { values } = parseArgs({ options: {
  db: { type: 'string', default: 'out/review-panel.db' },
  output: { type: 'string' },
  'max-work-id': { type: 'string' },
  'exclude-plan': { type: 'string', multiple: true, default: [] },
} });
const max = Number(values['max-work-id']);
if (!Number.isSafeInteger(max) || max < 1 || !values.output) throw new Error('Specify --max-work-id N --output FILE [--db FILE] [--exclude-plan FILE …]');
const exclude = new Set();
for (const file of values['exclude-plan']) {
  const { rows } = JSON.parse(readFileSync(file, 'utf8'));
  if (!Array.isArray(rows) || rows.some(r => !Number.isSafeInteger(r?.snapshot?.id))) throw new Error(`Invalid existing identity plan: ${file}`);
  for (const row of rows) exclude.add(row.snapshot.id);
}
const db = new DatabaseSync(values.db, { readOnly: true });
let releases, bound;
try {
  const active = `r.work_id<=? AND NOT EXISTS (SELECT 1 FROM release_trash t WHERE t.release_id=r.id AND t.restored_at IS NULL)`;
  releases = db.prepare(`SELECT w.id AS workId,w.locked, r.id AS releaseId, r.rel_path AS rel,r.exe_rel AS exeRel,r.engine, l.path AS root
    FROM release r JOIN work w ON w.id=r.work_id JOIN library_root l ON l.id=r.library_root_id
    WHERE ${active} AND NULLIF(TRIM(COALESCE(w.rj_code,'')),'') IS NULL ORDER BY w.id,r.id`).all(max);
  bound = db.prepare(`SELECT COUNT(DISTINCT w.id) AS n FROM work w JOIN release r ON r.work_id=w.id
    WHERE ${active} AND NULLIF(TRIM(COALESCE(w.rj_code,'')),'') IS NOT NULL`).get(max).n;
} finally { db.close(); }
const inside = (root, path) => {
  const rel = relative(root, path);
  return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
};
const rows = [];
for (const row of releases) {
  if (exclude.has(row.workId)) continue;
  const keep = { workId: row.workId, releaseId: row.releaseId, engine: row.engine, locked: Boolean(row.locked) };
  try {
    const root = realpathSync(row.root), dir = realpathSync(resolve(root, row.rel));
    if (!inside(root, dir)) throw Object.assign(new Error('Release outside of library'), { code: 'OUTSIDE_LIBRARY' });
    const { evidence, problems } = extractProgramTitles(dir, row);
    const titles = groupProgramTitles(evidence);
    rows.push({ ...keep, titles, problems });
  } catch (error) {
    rows.push({ ...keep, titles: [], problems: [{ source: 'release', code: error?.code ?? 'UNREADABLE_RELEASE' }] });
  }
}
const status = {
  bound, knownUnbound: new Set(releases.filter(x => exclude.has(x.workId)).map(x => x.workId)).size,
  releases: rows.length, works: new Set(rows.map(x => x.workId)).size,
  populated: rows.filter(x => x.titles.length).length,
  strong: rows.filter(x => x.titles.some(t => t.confidence === 'strong')).length,
  mediumOnly: rows.filter(x => x.titles[0]?.confidence === 'medium').length,
  weakOnly: rows.filter(x => x.titles[0]?.confidence === 'weak').length,
  withReadProblems: rows.filter(x => x.problems.length).length,
};
writeFileSync(values.output, JSON.stringify({ generatedAt: new Date().toISOString(), maxWorkId: max, status, rows }, null, 2) + '\n', { flag: 'wx' });
console.log(JSON.stringify(status));
