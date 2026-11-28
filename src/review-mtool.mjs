import { createHash } from 'node:crypto';
import { win32 as win } from 'node:path';
import { compare, indexRecords, normalizeWinPath, scanRecord } from './mtool-audit.mjs';

const MAX_ROWS = 15000;
const status = new Set(['exact_executable', 'exact_directory', 'ambiguous', 'rj_only', 'no_evidence']);
const pathStates = new Set(['file_exists', 'missing', 'not_a_file', 'inaccessible', 'not_checked', 'unavailable']);
const safeText = (v, max = 360) => typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, max).trim() : '';
const inside = (p, root) => Boolean(p && p !== root && p.startsWith(root.endsWith('\\') ? root : `${root}\\`));
const drivePath = (p) => typeof p === 'string' && /^[a-z]:[\\/]/i.test(p) ? normalizeWinPath(p) : null;
const rjList = (v) => Array.isArray(v) ? [...new Set(v.map((x) => x?.id).filter((x) => /^RJ\d{6,8}$/.test(x)))].sort() : [];
const relation = (root, rel) => root && typeof rel === 'string' && !win.isAbsolute(rel) && !rel.split(/[\\/]/).includes('..')
  ? drivePath(win.join(root, rel)) : null;

function snapshot(root, records) {
  const byPath = new Set();
  return records.map((r, ref) => {
    const dir = drivePath(r?.dir);
    const realDir = drivePath(r?.realDir) || dir;
    const exe = drivePath(r?.exe);
    const collection = r?.collection === true;
    if (!inside(dir, root) || (realDir !== dir && !inside(realDir, dir)) || (exe && !inside(exe, realDir)) || byPath.has(dir)) {
      throw new Error('MTool 对账所用的扫描候选路径不一致或重复');
    }
    byPath.add(dir);
    const collectionDirs = collection && Array.isArray(r.collectionDirs) ? [...new Set(r.collectionDirs.map(drivePath).filter((p) => inside(p, dir)))].sort() : [];
    return { ref, dir, realDir, exe: collection ? null : exe, collection, collectionDirs, rj: rjList(r.rj).map((id) => ({ id })), issues: [] };
  });
}
const stamp = (rows) => createHash('sha256').update(JSON.stringify(rows.map(({ ref, ...row }) => row)
  .sort((a, b) => a.dir < b.dir ? -1 : a.dir > b.dir ? 1 : 0))).digest('hex');

// This does not fail regular candidate import for a malformed/duplicate audit projection;
// in that case the stamp is unknown and a MTool report cannot be trusted for that root.
export function setMtoolScanStamp(db, rootPath, items) {
  const root = drivePath(rootPath);
  let digest = null;
  if (root && items.length <= MAX_ROWS) {
    try { digest = stamp(snapshot(root, items.map((item, i) => scanRecord(item, i, root)))); } catch { /* missing stamp */ }
  }
  db.prepare(`INSERT INTO review_input_scan(root, digest) VALUES (?,?) ON CONFLICT(root) DO UPDATE SET digest=excluded.digest`).run(root, digest);
}

export function importMtoolAudit(db, report) {
  const root = drivePath(report?.inputs?.scanRoot);
  if (!root || report.schemaVersion !== 1 || !Array.isArray(report.live) || !Array.isArray(report.scanCandidates) ||
    report.live.length > MAX_ROWS || report.scanCandidates.length > MAX_ROWS) throw new Error('MTool 对账报告格式不受支持');
  const scans = snapshot(root, report.scanCandidates);
  const digest = stamp(scans);
  if (db.prepare('SELECT digest FROM review_input_scan WHERE root=?').get(root)?.digest !== digest) {
    throw new Error('MTool 对账报告与最新扫描不一致，请先导入同一份扫描报告后重新对账');
  }
  const index = indexRecords(scans, ['dir', 'realDir']);
  const refs = new Set();
  const rows = report.live.map((r) => {
    const ref = safeText(r?.ref, 260);
    if (!/^[^<>:"/\\|?*]{1,253}\.gljson$/i.test(ref) || refs.has(ref.toLowerCase())) throw new Error('MTool 对账报告含非法或重复的记录文件名');
    refs.add(ref.toLowerCase());
    const exe = drivePath(r.exe);
    const dir = exe && win.dirname(exe);
    const evaluated = compare({ ref, exe, dir, exeDir: dir, rj: rjList(r.rj).map((id) => ({ id })), issues: [] }, index);
    const targets = evaluated.candidates.map((match) => {
      const item = scans[match.ref];
      return { dir: item.dir, exe: item.exe, collection: item.collection, rj: item.rj[0]?.id ?? null };
    });
    const metadata = exe && drivePath(r.seed?.path) === exe ? {
      title: safeText(r.seed.title, 1024), titleUser: safeText(r.seed.titleUser, 1024), titleTrs: safeText(r.seed.titleTrs, 1024),
      engine: safeText(r.seed.engine, 128), added: Number.isSafeInteger(r.seed.added) && r.seed.added > 0 ? r.seed.added : null,
      // Pointer only. The service never follows it or serves the referenced file.
      pic: safeText(r.seed.pic, 1024),
    } : null;
    const reasons = [...new Set([...evaluated.reasons, ...(Array.isArray(r.issues) ? r.issues.filter((x) =>
      ['invalid_record','missing_or_invalid_exe_path','non_regular_gljson','invalid_json','read_failed'].includes(x)) : []),
      ...(dir && dir !== root && !inside(dir, root) ? ['outside_scan_root'] : [])])];
    return { ref, title: metadata?.titleUser || metadata?.title || metadata?.titleTrs || null, metadata,
      exe: metadata ? r.seed.path : exe, status: evaluated.status, reasons, targets,
      executableState: pathStates.has(r.executableState) ? r.executableState : 'not_checked',
      archiveStatus: status.has(r.archive?.status) ? r.archive.status : 'no_evidence' };
  });
  // Single SQLite write. This table contains evidence, not executable configuration or game records.
  db.prepare(`INSERT INTO review_mtool_snapshot(root, digest, data) VALUES (?,?,?)
    ON CONFLICT(root) DO UPDATE SET digest=excluded.digest,data=excluded.data`).run(root, digest, JSON.stringify(rows));
  return { root, records: rows.length, linked: rows.filter((r) => r.targets.length).length };
}

export function loadMtoolEvidence(db, candidates) {
  const groups = new Map();
  for (const candidate of candidates) {
    const root = drivePath(candidate.root);
    const absolute = relation(root, candidate.relPath);
    if (!inside(absolute, root) || (candidate.rootMode && candidate.rootMode !== 'absolute') || !candidate.structure) continue;
    if (!groups.has(root)) groups.set(root, new Map());
    groups.get(root).set(absolute, { id: candidate.id, exe: relation(absolute, candidate.exe), rj: candidate.rj ?? null,
      collection: candidate.structure === 'collection' });
  }
  const byId = new Map();
  const rows = [];
  for (const group of db.prepare(`SELECT m.root,m.data,s.digest IS NOT NULL AND s.digest=m.digest AS current
    FROM review_mtool_snapshot m LEFT JOIN review_input_scan s ON s.root=m.root ORDER BY m.root`).all()) {
    const current = groups.get(group.root);
    for (const { targets, ...row } of JSON.parse(group.data)) {
      const found = group.current ? targets.map((x) => {
        const c = current?.get(x.dir);
        return c && c.exe === x.exe && c.rj === x.rj && c.collection === x.collection ? c.id : null;
      }).filter(Boolean) : [];
      const stale = !group.current || found.length !== targets.length;
      const view = { ...row, root: group.root, candidateIds: stale ? [] : found,
        ...(stale && { status: 'stale_scan', reasons: [...row.reasons, 'scan_changed'] }) };
      rows.push(view);
      for (const id of view.candidateIds) {
        if (!byId.has(id)) byId.set(id, []);
        byId.get(id).push(view);
      }
    }
  }
  return { byId, rows };
}
