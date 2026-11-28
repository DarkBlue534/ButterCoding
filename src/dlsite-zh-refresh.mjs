// Refresh Chinese metadata by already-bound DLsite work ID. Preview is read-only.
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { createDlsiteLocalizedSource, DLSITE_CODE, isLegacyJapaneseDescription } from './dlsite-localized.mjs';
import { t2s } from './t2s.mjs';

function activeWorks(db) {
  return db.prepare(`SELECT w.id,w.rj_code AS rj,w.locked,w.title_jp AS titleJp,w.title_cn_raw AS titleCn,
    w.description,w.description_source AS descriptionSource FROM work w
    WHERE EXISTS(SELECT 1 FROM release r WHERE r.work_id=w.id AND NOT EXISTS(
      SELECT 1 FROM release_trash t WHERE t.release_id=r.id AND t.restored_at IS NULL)) ORDER BY w.id`).all();
}

const canReplaceDescription = (work) => !work.description?.trim() || isLegacyJapaneseDescription(work.description, work.descriptionSource);
const hasCode = (work) => DLSITE_CODE.test(work.rj ?? '');
const blank = (text) => !text?.trim();
// The previous JSON importer could copy the Chinese storefront title into title_jp.
const canSetJapanese = (work, japanese, confirmedChinese) => blank(work.titleJp) || Boolean(
  confirmedChinese && t2s(work.titleJp.trim()) === confirmedChinese && t2s(japanese) !== confirmedChinese);

function proposal(work, info) {
  if (!info) return { status: 'not_found', work };
  const changes = {};
  if (info.titleCn && blank(work.titleCn)) changes.titleCn = info.titleCn;
  if (info.titleJp && canSetJapanese(work, info.titleJp, info.titleCn)) changes.titleJp = info.titleJp;
  if (info.description && canReplaceDescription(work)) {
    changes.description = info.description;
    changes.descriptionSource = `dlsite:zh_CN:${info.descriptionRj}`;
  }
  const provenance = { titleRj: info.titleRj, titleJpRj: info.titleJpRj, descriptionRj: info.descriptionRj, locale: 'zh_CN', descriptionKind: 'summary',
    ...(changes.titleJp && !blank(work.titleJp) && { misfiledChineseTitle: info.titleCn }) };
  return { status: Object.keys(changes).length ? 'proposed' : 'unchanged', work, changes, provenance };
}

function printSummary(plan) {
  const counts = {};
  const fields = { titleCn: 0, titleJp: 0, description: 0 };
  for (const {status, changes} of plan.rows) {
    counts[status] = (counts[status] ?? 0) + 1;
    for (const field of Object.keys(fields)) if (changes?.[field]) fields[field]++;
  }
  console.log(JSON.stringify({ total: plan.total, bound: plan.bound, attempted: plan.rows.length, ...counts, ...fields, stopped: plan.stopped }));
}

async function preview(dbPath, reportPath, limit) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  let all;
  try { all = activeWorks(db); } finally { db.close(); }
  const known = all.filter((work) => !work.locked && hasCode(work));
  const source = createDlsiteLocalizedSource();
  const plan = { version: 1, dbPath, createdAt: new Date().toISOString(), total: all.length, bound: known.length, rows: [], stopped: null };
  let consecutiveErrors = 0;
  for (const work of known.slice(0, limit)) {
    try {
      plan.rows.push(proposal(work, await source.detail(work.rj)));
      consecutiveErrors = 0;
    } catch (error) {
      plan.rows.push({ status: 'error', work, message: error.message, httpStatus: error.status });
      if ([401, 403, 429].includes(error.status) || ++consecutiveErrors === 5) {
        plan.stopped = error.message;
        break;
      }
    }
    if (plan.rows.length % 20 === 0) console.log(`DLsite: ${plan.rows.length}/${Math.min(limit, known.length)}`);
  }
  mkdirSync(dirname(reportPath), { recursive: true });
  writeFileSync(reportPath, `${JSON.stringify(plan, null, 2)}\n`, { flag: 'wx' });
  printSummary(plan);
  console.log(`Preview: ${reportPath}`);
}

async function apply(dbPath, reportPath, backupPath) {
  const raw = readFileSync(reportPath, 'utf8');
  const plan = JSON.parse(raw);
  if (plan.version !== 1 || plan.dbPath !== dbPath || !Array.isArray(plan.rows)) throw new Error('Preview database or report format does not match');
  if (plan.stopped) throw new Error('The preview did not finish; do not apply a stopped run');
  const proposed = plan.rows.filter((row) => row.status === 'proposed');
  if (!proposed.length) { printSummary(plan); return; }
  const db = new DatabaseSync(dbPath);
  const sql = new Map([
    ['titleCn', 'title_cn_raw'], ['titleJp', 'title_jp'], ['description', 'description'], ['descriptionSource', 'description_source'],
  ]);
  const hasOld = (snapshot, work) => work && !work.locked && work.rj === snapshot.rj
    && [...sql.keys()].every((field) => work[field] === snapshot[field]);
  const hash = createHash('sha256').update(raw).digest('hex');
  try {
    db.exec('PRAGMA busy_timeout=5000');
    mkdirSync(dirname(backupPath), { recursive: true });
    // Reserve a new backup filename; never overwrite an earlier snapshot.
    writeFileSync(backupPath, '', { flag: 'wx' });
    await backup(db, backupPath);
    const snapshot = new DatabaseSync(backupPath, { readOnly: true });
    try {
      if (Object.values(snapshot.prepare('PRAGMA integrity_check').get())[0] !== 'ok') throw new Error('Backup integrity check failed');
    } finally { snapshot.close(); }
    let applied = 0;
    let changed = 0;
    const fields = { titleCn: 0, titleJp: 0, description: 0 };
    db.exec('BEGIN IMMEDIATE');
    try {
      const current = new Map(activeWorks(db).map((row) => [row.id, row]));
      const audit = db.prepare("INSERT INTO edit_history(target,target_id,field,old_value,new_value) VALUES ('work',?,?,?,?)");
      for (const {work, changes, provenance} of proposed) {
        if (!hasOld(work, current.get(work.id))) { changed++; continue; }
        for (const [field, value] of Object.entries(changes)) {
          if (!sql.has(field) || typeof value !== 'string' || !value.trim()) throw new Error('Invalid preview change');
          if (field === 'titleCn' && (!blank(work.titleCn) || !DLSITE_CODE.test(provenance.titleRj ?? ''))) throw new Error('Existing Chinese title must be preserved');
          if (field === 'titleJp' && (!DLSITE_CODE.test(provenance.titleJpRj ?? '') || !canSetJapanese(work, value, provenance.misfiledChineseTitle))) throw new Error('Existing Japanese title must be preserved unless proven misfiled');
          if (field === 'description' && (!canReplaceDescription(work) || !DLSITE_CODE.test(provenance.descriptionRj ?? '') || changes.descriptionSource !== `dlsite:zh_CN:${provenance.descriptionRj}`)) throw new Error('Invalid Chinese summary provenance');
          db.prepare(`UPDATE work SET ${sql.get(field)}=?,updated_at=datetime('now','localtime') WHERE id=?`).run(value, work.id);
          audit.run(work.id, sql.get(field), work[field], value);
          if (Object.hasOwn(fields, field)) fields[field]++;
        }
        applied++;
      }
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    console.log(JSON.stringify({ applied, changedSincePreview: changed, ...fields, planSha256: hash, backup: backupPath }));
  } finally { db.close(); }
}

const { values } = parseArgs({ options: {
  db: { type: 'string' }, report: { type: 'string' }, limit: { type: 'string' }, apply: { type: 'boolean' }, backup: { type: 'string' },
} });
if (!values.db || !values.report || (values.apply && !values.backup)) throw new Error('Use --db FILE --report FILE [--limit N | --apply --backup FILE]');
const dbPath = resolve(values.db);
const reportPath = resolve(values.report);
const limit = values.limit ? Number(values.limit) : Infinity;
if (limit !== Infinity && (!Number.isSafeInteger(limit) || limit < 1)) throw new Error('--limit must be a positive integer');
if (values.apply) await apply(dbPath, reportPath, resolve(values.backup));
else await preview(dbPath, reportPath, limit);
