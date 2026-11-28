import { lstatSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import path, { win32 as win } from 'node:path';
import { fileURLToPath } from 'node:url';

const platform = fileURLToPath(new URL('../', import.meta.url));
const defaults = {
  // 对账输入都来自用户自己的 MTool 安装与本地扫描；需要显式传入，不设隐藏默认路径。
  lib: null,
  archive: null,
  scan: null,
};
const parseJson = (file) => JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
const plain = (value) => value && typeof value === 'object' && !Array.isArray(value);
const localDrive = /^[a-z]:\\/i;

// Match lexical Win32 path identity only; no basename or fuzzy equality, ADS,
// device paths, drive-relative paths, 8.3 alias expansion or Unicode folding.
export function normalizeWinPath(value) {
  if (typeof value !== 'string' || /[\x00-\x1f*?"<>|]/.test(value)) return null;
  const input = value.replaceAll('/', '\\');
  if (!localDrive.test(input) && !/^\\\\[^\\]+\\[^\\]+(?:\\|$)/.test(input)) return null;
  if (input.startsWith('\\\\') && input.slice(2).split('\\').slice(0, 2).some((segment) => segment === '.' || segment === '..')) return null;
  const tail = input.slice(localDrive.test(input) ? 2 : 0);
  if (tail.includes(':') || tail.split('\\').some((segment) =>
    (segment !== '.' && segment !== '..' && /[ .]$/.test(segment)) ||
    /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(segment))) return null;
  const normalized = win.normalize(input);
  const root = win.parse(normalized).root;
  return (normalized.length > root.length ? normalized.replace(/\\+$/, '') : root).toLowerCase();
}

const under = (candidate, root) => Boolean(candidate && root &&
  (candidate === root || candidate.startsWith(root.endsWith('\\') ? root : `${root}\\`)));
const dirname = (p) => p ? win.dirname(p) : null;
const baseName = (p) => p ? win.basename(p) : '';
const resolveUnder = (dir, value) => {
  if (!dir || !value || typeof value !== 'string' || win.isAbsolute(value) || value.includes(':')) return null;
  // Reject special/alias syntax before joining, and do not let relative paths escape.
  if (value.split(/[\\/]/).includes('..')) return null;
  const result = normalizeWinPath(`${dir}\\${value}`);
  return result !== dir && under(result, dir) ? result : null;
};
const validRj = (value) => typeof value === 'string' && /^RJ[0-9]{6,8}$/i.test(value) ? value.toUpperCase() : null;
const slug = (value) => typeof value === 'string' && /^[a-z0-9_-]{1,128}$/i.test(value) ? value : null;

function rjEvidence(fields, explicit) {
  const evidence = new Map();
  const add = (id, field) => {
    if (!evidence.has(id)) evidence.set(id, new Set());
    evidence.get(id).add(field);
  };
  if (validRj(explicit)) add(validRj(explicit), 'rj');
  for (const [field, value] of fields) {
    for (const token of value.matchAll(/(?<![a-z0-9])RJ[0-9]{6,8}(?![a-z0-9])/gi)) add(token[0].toUpperCase(), field);
  }
  return [...evidence].map(([id, sources]) => ({ id, sources: [...sources] }));
}

function sourceRecord(item, ref, live) {
  const valid = plain(item);
  const exe = normalizeWinPath(live ? item?.path : item?.exe);
  const exeDir = dirname(exe);
  const dir = live ? exeDir : normalizeWinPath(item?.dir);
  return {
    ref,
    key: slug(live ? item?.libConfKey : item?.key),
    exe, dir, exeDir,
    rj: rjEvidence([['exe.basename', baseName(exe)], ['exe.parent.basename', baseName(exeDir)], ['dir.basename', baseName(dir)]], item?.rj),
    issues: [
      ...(!valid ? ['invalid_record'] : []),
      ...(!exe ? ['missing_or_invalid_exe_path'] : []),
      ...(!live && !dir ? ['missing_or_invalid_directory'] : []),
      ...(!live && exeDir && dir && exeDir !== dir ? ['exe_directory_disagreement'] : []),
    ],
  };
}

export function scanRecord(item, index, root) {
  const dir = normalizeWinPath(item?.path);
  const realDir = normalizeWinPath(item?.realPath);
  const collection = item?.structure === 'collection';
  const scanRj = validRj(item?.rj);
  return {
    ref: index, dir, realDir, collection,
    exe: normalizeWinPath(item?.exe) ?? resolveUnder(realDir ?? dir, item?.exe),
    collectionDirs: collection && Array.isArray(item.collectionChildren) ?
      [...new Set(item.collectionChildren.map((child) => resolveUnder(dir, child)).filter(Boolean))] : [],
    rj: scanRj ? [{ id: scanRj, sources: [item.rjSource === 'directory_name' || item.rjSource === 'local_file' ? `rj:${item.rjSource}` : 'rj'] }] : [],
    issues: [...(!under(dir, root) ? ['missing_or_outside_scan_directory'] : []),
      ...(realDir && !under(realDir, dir) ? ['real_directory_outside_candidate'] : [])],
  };
}

export function indexRecords(records, fields) {
  const index = new Map();
  const add = (kind, value, record, field) => {
    if (!value) return;
    const key = `${kind}:${value}`;
    if (!index.has(key)) index.set(key, []);
    index.get(key).push({ record, field });
  };
  for (const record of records) {
    if (record.issues.includes('invalid_record') || record.issues.includes('missing_or_outside_scan_directory')) continue;
    add('exe', record.exe, record, 'exe');
    for (const field of fields) add(record.collection ? 'collection_directory' : 'directory', record[field], record, field);
    for (const dir of record.collectionDirs ?? []) add('collection_directory', dir, record, 'collectionDirs');
    for (const { id } of record.rj) add(record.collection ? 'collection_rj' : 'rj', id, record, 'rj');
  }
  return index;
}

export function compare(record, index) {
  const paths = new Map(), matches = new Map();
  for (const field of ['exeDir', 'dir']) if (record[field] && !paths.has(record[field])) paths.set(record[field], field);
  const add = (kind, value, from) => {
    if (!value) return;
    for (const { record: target, field: to } of index.get(`${kind}:${value}`) ?? []) {
      if (!matches.has(target.ref)) matches.set(target.ref, { ref: target.ref, target, evidence: [] });
      matches.get(target.ref).evidence.push({ kind, value, from, to });
    }
  };
  add('exe', record.exe, 'exe');
  for (const [value, field] of paths) {
    add('directory', value, field);
    add('collection_directory', value, field);
  }
  for (const { id } of record.rj) {
    add('rj', id, 'rj');
    add('collection_rj', id, 'rj');
  }
  const candidates = [...matches.values()];
  const differentRj = candidates.some(({ target, evidence }) =>
    record.rj.length && target.rj.length && evidence.some(({ kind }) => kind === 'exe' || kind === 'directory') &&
    !record.rj.some(({ id }) => target.rj.some((entry) => entry.id === id)));
  const hasMultiRj = record.rj.length > 1 || candidates.some(({ target }) => target.rj.length > 1);
  const reasons = [
    ...(candidates.length > 1 ? ['multiple_candidates'] : []),
    ...(differentRj ? ['path_rj_disagreement'] : []),
    ...(hasMultiRj ? ['multiple_rj_in_record'] : []),
    ...(candidates.some(({ target }) => target.collection) ? ['collection_not_work_identity'] : []),
    ...(candidates.length && [record, ...candidates.map(({ target }) => target)].some(({ issues }) =>
      issues.includes('exe_directory_disagreement') || issues.includes('real_directory_outside_candidate')) ? ['inconsistent_candidate_paths'] : []),
  ];
  const kinds = new Set(candidates.flatMap(({ evidence }) => evidence.map(({ kind }) => kind)));
  return {
    status: reasons.length ? 'ambiguous' : kinds.has('exe') ? 'exact_executable' :
      kinds.has('directory') ? 'exact_directory' : kinds.has('rj') ? 'rj_only' : 'no_evidence',
    reasons,
    candidates: candidates.map(({ ref, evidence }) => ({ ref, evidence })),
  };
}

export function pathState(exe) {
  if (!exe) return 'unavailable';
  if (process.platform !== 'win32' || !localDrive.test(exe)) return 'not_checked';
  try { return statSync(exe).isFile() ? 'file_exists' : 'not_a_file'; }
  catch (error) { return ['ENOENT', 'ENOTDIR'].includes(error.code) ? 'missing' : 'inaccessible'; }
}

function scopedPathState(exe) {
  if (!exe) return 'unavailable';
  if (process.platform !== 'win32' || !localDrive.test(exe)) return 'not_checked';
  const drive = win.parse(exe).root;
  const parts = exe.slice(drive.length).split('\\');
  let current = drive;
  try {
    for (const [i, part] of parts.entries()) {
      current = win.join(current, part);
      const info = lstatSync(current);
      if (info.isSymbolicLink()) return 'not_checked';
      if (i === parts.length - 1) return info.isFile() ? 'file_exists' : 'not_a_file';
      if (!info.isDirectory()) return 'missing';
    }
    return 'unavailable';
  } catch (error) { return ['ENOENT', 'ENOTDIR'].includes(error.code) ? 'missing' : 'inaccessible'; }
}

export function buildAudit({ lib = defaults.lib, archive = defaults.archive, scan = defaults.scan,
  includeSeedMetadata = false, probeOnlyInsideRoot = false, probe = probeOnlyInsideRoot ? scopedPathState : pathState } = {}) {
  if (!lib) throw new Error('MTool 对账需要 gameLib 目录（--lib）');
  if (!scan) throw new Error('MTool 对账需要扫描报告（--scan）');
  const archived = readReport(archive, 'archive');
  const scanned = readReport(scan, 'scan');
  const root = normalizeWinPath(scanned.root);
  if (!root) throw new Error('Scan report has no valid absolute Windows root');
  const files = readdirSync(lib, { withFileTypes: true }).filter((entry) => /\.gljson$/i.test(entry.name))
    .sort((a, b) => a.name.localeCompare(b.name, 'en'));
  const live = files.map((entry) => {
    let conf, error;
    if (!entry.isFile()) error = 'non_regular_gljson';
    else try { conf = parseJson(path.join(lib, entry.name))?.libConf; }
    catch (cause) { error = cause instanceof SyntaxError ? 'invalid_json' : 'read_failed'; }
    const record = sourceRecord(conf, entry.name, true);
    if (error) record.issues.push(error);
    if (includeSeedMetadata && plain(conf)) {
      const fields = ['title', 'titleUser', 'titleTrs', 'engine', 'pic'];
      record.seed = Object.fromEntries(fields.filter((key) => typeof conf[key] === 'string').map((key) => [key, conf[key].slice(0, 1024)]));
      if (normalizeWinPath(conf.path) === record.exe && record.exe) record.seed.path = conf.path;
      if (Number.isSafeInteger(conf.added) && conf.added > 0) record.seed.added = conf.added;
    }
    return record;
  });
  const archiveRecords = archived.items.map((item, index) => sourceRecord(item, index, false));
  const scanRecords = scanned.items.map((item, index) => scanRecord(item, index, root));
  const scanIndex = indexRecords(scanRecords, ['dir', 'realDir']);
  const liveIndex = indexRecords(live, ['dir']);
  const archiveIndex = indexRecords(archiveRecords, ['dir', 'exeDir']);
  const states = new Map();
  function withScan(record) {
    const { exe, exeDir, dir } = record;
    if (!states.has(exe)) states.set(exe, probeOnlyInsideRoot && exe && !under(exe, root) ? 'not_checked' : probe(exe));
    const executableState = states.get(exe);
    const scope = exeDir ?? dir;
    const scanEvidence = compare(record, scanIndex);
    const coverage = !scope ? 'unknown' : !under(scope, root) ? 'outside_scan_root' :
      scanEvidence.candidates.some(({ evidence }) => evidence.some(({ kind }) => !kind.endsWith('rj'))) ? 'has_scan_path_evidence' : 'inside_root_no_scan_path_evidence';
    return { ...record, executableState, stalePath: executableState === 'missing' || executableState === 'not_a_file', coverage, scan: scanEvidence };
  }
  const liveRows = live.map((record) => ({ ...withScan(record), archive: compare(record, archiveIndex) }));
  const archiveRows = archiveRecords.map((record) => ({ ...withScan(record), live: compare(record, liveIndex) }));
  return {
    schemaVersion: 1, generatedAt: new Date().toISOString(),
    inputs: { lib: path.resolve(lib), archive: path.resolve(archive), scan: path.resolve(scan), scanRoot: root,
      archiveGeneratedAt: dateField(archived.generatedAt), scanGeneratedAt: dateField(scanned.generatedAt) },
    policy: 'Review evidence only; no merge. Archive and live can share provenance; their agreement is not independent verification. Numeric refs are zero-based input items indexes; gljson refs are filenames.',
    summary: {
      live: summarize(liveRows, 'archive'), archive: summarize(archiveRows, 'live'), scanTotal: scanRecords.length,
      scanWithAnyLiveEvidence: candidateCount(liveRows), scanWithAnyArchiveEvidence: candidateCount(archiveRows),
    },
    live: liveRows, archive: archiveRows, scanCandidates: scanRecords,
  };
}

function readReport(file, label) {
  let value;
  try { value = parseJson(file); }
  catch (error) { throw new Error(`Cannot read ${label} report (${error.code ?? 'invalid JSON'})`); }
  if (!plain(value) || !Array.isArray(value.items)) throw new Error(`Invalid ${label} report: expected an object with items[]`);
  return value;
}
const dateField = (value) => typeof value === 'string' && /^\d{4}-\d\d-\d\dT[\d:.+-]+Z?$/.test(value) ? value : null;
const tally = (rows, get) => Object.fromEntries([...new Set(rows.map(get))].sort().map((name) => [name, rows.filter((row) => get(row) === name).length]));
const candidateCount = (rows) => new Set(rows.flatMap(({ scan }) => scan.candidates.map(({ ref }) => ref))).size;
function summarize(rows, peer) {
  return {
    total: rows.length, recordsWithIssues: rows.filter(({ issues }) => issues.length).length,
    stalePaths: rows.filter(({ stalePath }) => stalePath).length,
    executableState: tally(rows, (r) => r.executableState), coverage: tally(rows, (r) => r.coverage),
    scan: tally(rows, (r) => r.scan.status), [peer]: tally(rows, (r) => r[peer].status),
  };
}

export function csvCell(value) {
  let text = String(value ?? '');
  // Quoting alone does not prevent spreadsheet formula execution.
  if (/^[\t\r\n]|^[\s\p{Cc}\p{Cf}]*[=+\-@＝＋－＠]/u.test(text)) text = `'${text}`;
  return `"${text.replaceAll('"', '""')}"`;
}

export function auditCsv(audit) {
  const header = ['source', 'ref', 'key', 'exe', 'dir', 'rj', 'issues', 'executable_state', 'stale_path', 'coverage',
    'scan_status', 'scan_reasons', 'scan_evidence_json', 'peer_status', 'peer_reasons', 'peer_evidence_json'];
  const rows = ['live', 'archive'].flatMap((source) => audit[source].map((row) => {
    const peer = row[source === 'live' ? 'archive' : 'live'];
    return [source, row.ref, row.key, row.exe, row.dir, row.rj.map(({ id }) => id).join(';'), row.issues.join(';'), row.executableState,
      row.stalePath, row.coverage, row.scan.status, row.scan.reasons.join(';'), JSON.stringify(row.scan.candidates),
      peer.status, peer.reasons.join(';'), JSON.stringify(peer.candidates)];
  }));
  return `\uFEFF${[header, ...rows].map((row) => row.map(csvCell).join(',')).join('\r\n')}\r\n`;
}

export function writeAudit(audit, outDir) {
  const sources = Object.values({ lib: audit.inputs.lib, archive: audit.inputs.archive, scan: audit.inputs.scan }).map((source) => realpathSync(source));
  const out = realpathSync(outDir);
  const same = (left, right) => process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
  const relative = path.relative(sources[0], out);
  if (!relative || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`))) {
    throw new Error('Refusing output inside the MTool input directory');
  }
  const outputs = [['mtool-audit.json', `${JSON.stringify(audit, null, 2)}\n`], ['mtool-audit.csv', auditCsv(audit)]];
  for (const [name] of outputs) {
    const file = path.join(out, name);
    if (sources.some((source) => same(source, file))) throw new Error(`Refusing to overwrite input: ${name}`);
    try { lstatSync(file); throw new Error(`Refusing to overwrite existing output: ${name}`); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  for (const [name, contents] of outputs) writeFileSync(path.join(out, name), contents, { flag: 'wx' });
}

function main(args) {
  const help = 'Usage: node platform/src/mtool-audit.mjs [--lib DIR] [--archive FILE] [--scan FILE] [--no-probe] [--summary-only]';
  if (args.includes('--help')) { console.log(help); return; }
  const options = {};
  let summaryOnly = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--no-probe') options.probe = (exe) => exe ? 'not_checked' : 'unavailable';
    else if (arg === '--summary-only') summaryOnly = true;
    else if (['--lib', '--archive', '--scan'].includes(arg) && args[index + 1] && !args[index + 1].startsWith('--')) options[arg.slice(2)] = args[++index];
    else throw new Error(help);
  }
  const audit = buildAudit(options);
  if (!summaryOnly) {
    const expected = path.join(realpathSync(platform), 'out');
    const out = realpathSync(expected);
    if (path.relative(expected, out)) throw new Error('Refusing redirected platform/out directory');
    writeAudit(audit, out);
  }
  console.log(JSON.stringify(audit.summary, null, 2));
}

if (process.argv[1] && pathToThisScript(process.argv[1])) {
  try { main(process.argv.slice(2)); }
  catch (error) { console.error(`MTool audit: ${error.message}`); process.exitCode = 1; }
}
function pathToThisScript(arg) {
  return path.relative(path.resolve(arg), fileURLToPath(import.meta.url)) === '';
}
