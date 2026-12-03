// device-sync.mjs —— P5 设备同步：每台设备只写自己的 manifest，按字段时间戳合并。
//
// 不复制游戏文件，不覆盖更新更晚的本地字段。相同时间戳但值不同只记
// sync_conflict，等用户选择；手动/自动同步都走同一套 preview/apply。
import { createHash, randomUUID } from 'node:crypto';
import {
  lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, renameSync, writeFileSync,
} from 'node:fs';
import { win32 } from 'node:path';
import { WORK_FIELDS, ensurePortableIds } from './portable-model.mjs';

export const SYNC_DIR = '.sync';
export const SYNC_SCHEMA = 'buttercoding/device-manifest@1';
const MAX_BYTES = 8 * 1024 * 1024;
const DEVICE_RE = /^[a-z0-9][a-z0-9-]{7,63}$/;
const SYNC_FIELDS = WORK_FIELDS.filter((field) => !['manual_order', 'chapter_no', 'chapter_label'].includes(field));

export class SyncError extends Error {
  constructor(message, status = 400, code = 'SYNC_INVALID', extra = {}) {
    super(message);
    this.name = 'SyncError';
    this.status = status;
    this.code = code;
    Object.assign(this, extra);
  }
}
const fail = (message, code = 'SYNC_INVALID', extra = {}) => { throw new SyncError(message, 400, code, extra); };
const idOk = (value) => Number.isSafeInteger(value) && value > 0;
const nonEmpty = (value) => value !== null && value !== undefined && String(value).trim() !== '';

function getState(db, key) {
  return db.prepare('SELECT value FROM app_state WHERE key=?').get(key)?.value ?? null;
}
function setState(db, key, value) {
  db.prepare(`INSERT INTO app_state(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(key, value);
}

export function ensureDevice(db, { deviceId = null, deviceName = null } = {}) {
  let id = deviceId || getState(db, 'device.id');
  let name = deviceName || getState(db, 'device.name') || '本机';
  if (!id) { id = randomUUID(); setState(db, 'device.id', id); }
  if (!DEVICE_RE.test(id)) {
    if (deviceId) fail('设备编号无效', 'SYNC_DEVICE_INVALID');
    id = randomUUID(); setState(db, 'device.id', id);
  }
  if (deviceName || !getState(db, 'device.name')) setState(db, 'device.name', name);
  return { deviceId: id, deviceName: name };
}

function manifestDir(rootPath) { return win32.join(rootPath, SYNC_DIR); }
function manifestPath(rootPath, deviceId) { return win32.join(manifestDir(rootPath), deviceId, 'manifest.json'); }

function checksum(payload) {
  return createHash('sha256').update(JSON.stringify({ ...payload, checksum: undefined })).digest('hex');
}

function parseAtMs(value) {
  if (Number.isFinite(Number(value)) && value !== null && value !== '') return Number(value);
  if (typeof value !== 'string') return 0;
  const parsed = Date.parse(value.includes('T') ? value : value.replace(' ', 'T'));
  return Number.isFinite(parsed) ? parsed : 0;
}

function fieldTimes(db, workId) {
  const work = db.prepare('SELECT updated_at AS at FROM work WHERE id=?').get(workId);
  const fallback = parseAtMs(work?.at);
  const rows = db.prepare('SELECT field,updated_at_ms AS at FROM work_field_time WHERE work_id=?').all(workId);
  const times = new Map();
  for (const row of rows) times.set(row.field, Number(row.at));
  // Older edits predate work_field_time; use their second-level time as a floor.
  const legacy = db.prepare("SELECT field,created_at AS at FROM edit_history WHERE target='work' AND target_id=? ORDER BY id").all(workId);
  for (const row of legacy) {
    if (!times.has(row.field)) times.set(row.field, parseAtMs(row.at));
  }
  return { fallback, times };
}

function coverHash(rootPath, coverPath) {
  if (!nonEmpty(coverPath)) return null;
  try {
    const path = win32.join(rootPath, coverPath);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isFile()) return null;
    return createHash('sha256').update(readFileSync(path)).digest('hex');
  } catch { return null; }
}

function buildManifest(db, root, deviceId, deviceName, now = new Date()) {
  ensurePortableIds(db);
  const works = db.prepare(`SELECT w.* FROM work w WHERE w.merged_into_id IS NULL AND EXISTS (
      SELECT 1 FROM release r WHERE r.work_id=w.id AND r.library_root_id=? AND NOT EXISTS (
        SELECT 1 FROM release_trash t WHERE t.release_id=r.id AND t.restored_at IS NULL)) ORDER BY w.id`).all(root.id);
  const releases = db.prepare(`SELECT work_id AS workId,rel_path AS relPath,library_root_id AS rootId
    FROM release WHERE library_root_id=? AND NOT EXISTS (SELECT 1 FROM release_trash t WHERE t.release_id=release.id AND t.restored_at IS NULL)`).all(root.id);
  const items = works.map((work) => {
    const { fallback, times } = fieldTimes(db, work.id);
    const fields = {};
    for (const field of SYNC_FIELDS) {
      fields[field] = { value: work[field] ?? null, atMs: times.get(field) ?? fallback ?? 0 };
    }
    return { workId: work.id, portableId: work.portable_id ?? null, fields,
      presence: releases.filter((release) => release.workId === work.id).map((release) => ({ relPath: release.relPath, rootId: release.rootId })),
      coverHash: coverHash(root.path, work.cover_path) };
  });
  const payload = { schema: SYNC_SCHEMA, deviceId, deviceName, generatedAt: now.toISOString(), catalogId: root.catalog_id ?? null,
    works: items };
  payload.checksum = checksum(payload);
  return payload;
}

export function writeDeviceManifest(db, { rootId, deviceId = null, deviceName = null, now = new Date() } = {}) {
  if (!idOk(rootId)) fail('库根编号无效');
  const root = db.prepare('SELECT id,path,label,online,catalog_id AS catalogId FROM library_root WHERE id=?').get(rootId);
  if (!root) fail('库根不存在或已变动', 'SYNC_ROOT_MISSING', 404);
  if (!root.online) return { written: false, reason: 'offline', rootId };
  const device = ensureDevice(db, { deviceId, deviceName });
  const dir = manifestDir(root.path);
  const own = win32.join(dir, device.deviceId);
  const stat = lstatSync(own, { throwIfNoEntry: false });
  if (stat && (stat.isSymbolicLink() || !stat.isDirectory())) fail('同步目录不是普通目录', 'SYNC_PATH_UNSAFE');
  if (!stat) mkdirSync(own, { recursive: true });
  const payload = buildManifest(db, root, device.deviceId, device.deviceName, now);
  const target = manifestPath(root.path, device.deviceId);
  const temp = `${target}.tmp-${process.pid}-${randomUUID()}`;
  try {
    writeFileSync(temp, `${JSON.stringify(payload, null, 2)}\n`);
    renameSync(temp, target);
  } catch (error) {
    try { rmSync(temp, { force: true }); } catch { /* best effort */ }
    fail(`无法写入设备 manifest：${error?.message || error}`, 'SYNC_WRITE', { status: 500 });
  }
  setState(db, `sync.last.${rootId}`, now.toISOString());
  setState(db, 'sync.device', JSON.stringify(device));
  return { written: true, rootId, device, path: target, works: payload.works.length };
}

export function readIncomingManifests(rootPath, ownDeviceId) {
  const dir = manifestDir(rootPath);
  const stat = lstatSync(dir, { throwIfNoEntry: false });
  if (!stat) return [];
  if (stat.isSymbolicLink() || !stat.isDirectory()) fail('同步目录不是普通目录', 'SYNC_PATH_UNSAFE');
  const manifests = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === ownDeviceId || !DEVICE_RE.test(entry.name)) continue;
    const path = win32.join(dir, entry.name, 'manifest.json');
    let file;
    try { file = lstatSync(path, { throwIfNoEntry: false }); } catch { continue; }
    if (!file || file.isSymbolicLink() || !file.isFile()) continue;
    if (Number(file.size) > MAX_BYTES) continue;
    let payload;
    try { payload = JSON.parse(readFileSync(path, 'utf8')); } catch { continue; }
    if (!payload || payload.schema !== SYNC_SCHEMA || payload.deviceId !== entry.name || !Array.isArray(payload.works)) continue;
    if (checksum(payload) !== payload.checksum) continue;
    manifests.push({ path, manifest: payload });
  }
  return manifests;
}

function localTimestamp(db, workId, field, fallback) {
  const precise = db.prepare('SELECT updated_at_ms AS at FROM work_field_time WHERE work_id=? AND field=?').get(workId, field);
  if (precise) return Number(precise.at);
  const row = db.prepare(`SELECT created_at AS at FROM edit_history WHERE target='work' AND target_id=? AND field=?
    ORDER BY id DESC LIMIT 1`).get(workId, field);
  return row ? parseAtMs(row.at) : fallback ?? 0;
}

function compareAt(left, right) {
  const l = Number(left) || 0;
  const r = Number(right) || 0;
  return l === r ? 0 : l < r ? -1 : 1;
}

export function previewDeviceSync(db, { rootId, deviceId = null, deviceName = null } = {}) {
  const root = db.prepare('SELECT id,path,label,online,catalog_id AS catalogId FROM library_root WHERE id=?').get(rootId);
  if (!root) fail('库根不存在或已变动', 'SYNC_ROOT_MISSING', 404);
  if (!root.online) fail('库根当前离线，无法同步设备 manifest', 'SYNC_ROOT_OFFLINE');
  const own = writeDeviceManifest(db, { rootId, deviceId, deviceName });
  if (!own.written) fail('库根离线或不可写', 'SYNC_ROOT_OFFLINE');
  const incoming = readIncomingManifests(root.path, own.device.deviceId);
  const changes = [];
  const conflicts = [];
  const unknown = [];
  for (const { manifest } of incoming) {
    for (const remote of manifest.works) {
      if (!remote.portableId) { unknown.push({ deviceId: manifest.deviceId, reason: '缺少 portableId' }); continue; }
      const local = db.prepare('SELECT * FROM work WHERE portable_id=?').get(remote.portableId);
      if (!local) { unknown.push({ deviceId: manifest.deviceId, portableId: remote.portableId, reason: '本机没有对应作品' }); continue; }
      const fallback = db.prepare('SELECT updated_at AS at FROM work WHERE id=?').get(local.id)?.at ?? null;
      for (const field of SYNC_FIELDS) {
        const remoteField = remote.fields?.[field];
        if (!remoteField || !nonEmpty(remoteField.value)) continue;
        const remoteAt = Number.isFinite(Number(remoteField.atMs)) ? Number(remoteField.atMs) : parseAtMs(remoteField.at);
        const localValue = local[field];
        if (String(localValue ?? '') === String(remoteField.value ?? '')) continue;
        const localAt = localTimestamp(db, local.id, field, fallback);
        const cmp = compareAt(remoteAt, localAt);
        if (cmp > 0) {
          changes.push({ workId: local.id, portableId: local.portable_id, field, localValue, remoteValue: remoteField.value,
            remoteAt, localAt, deviceId: manifest.deviceId });
        } else if (cmp === 0) {
          conflicts.push({ workId: local.id, portableId: local.portable_id, field, localValue, remoteValue: remoteField.value,
            localAt, remoteAt, deviceId: manifest.deviceId });
        }
      }
    }
  }
  return { rootId, device: own.device, incomingDevices: incoming.map((entry) => ({
    deviceId: entry.manifest.deviceId, deviceName: entry.manifest.deviceName, generatedAt: entry.manifest.generatedAt,
  })), changes, conflicts, unknown, lastSyncAt: new Date().toISOString() };
}

export function applyDeviceSync(db, { rootId, deviceId = null, deviceName = null, confirm = false } = {}) {
  if (confirm !== true) fail('同步应用需要明确确认', 'SYNC_CONFIRM_REQUIRED');
  const preview = previewDeviceSync(db, { rootId, deviceId, deviceName });
  const applied = [];
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const change of preview.changes) {
      if (!SYNC_FIELDS.includes(change.field)) continue;
      const work = db.prepare('SELECT * FROM work WHERE id=?').get(change.workId);
      if (!work) continue;
      const current = work[change.field];
      if (String(current ?? '') !== String(change.localValue ?? '')) continue;
      db.prepare(`UPDATE work SET ${change.field}=?,updated_at=datetime('now','localtime') WHERE id=?`)
        .run(change.remoteValue, change.workId);
      db.prepare("INSERT INTO edit_history(target,target_id,field,old_value,new_value) VALUES ('work',?,?,?,?)")
        .run(change.workId, change.field, change.localValue == null ? null : String(change.localValue), String(change.remoteValue));
      applied.push(change);
    }
    for (const conflict of preview.conflicts) {
      const open = db.prepare(`SELECT id FROM sync_conflict WHERE work_id=? AND field=? AND device_id=? AND resolved_at IS NULL`)
        .get(conflict.workId, conflict.field, conflict.deviceId);
      if (!open) {
        db.prepare(`INSERT INTO sync_conflict(work_id,field,local_value,remote_value,device_id) VALUES (?,?,?,?,?)`)
          .run(conflict.workId, conflict.field, conflict.localValue == null ? null : String(conflict.localValue),
            String(conflict.remoteValue), conflict.deviceId);
      }
    }
    setState(db, `sync.last.${rootId}`, new Date().toISOString());
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    fail(`同步失败，已回滚：${error?.message || error}`, 'SYNC_APPLY_FAILED', { status: 409 });
  }
  return { rootId, ...preview, applied, appliedCount: applied.length,
    conflictCount: preview.conflicts.length, lastSyncAt: new Date().toISOString() };
}

export function listSyncConflicts(db, { rootId = null } = {}) {
  const rows = db.prepare(`SELECT c.id,c.work_id AS workId,c.field,c.local_value AS localValue,c.remote_value AS remoteValue,
      c.device_id AS deviceId,c.created_at AS createdAt,w.display_name AS displayName
    FROM sync_conflict c JOIN work w ON w.id=c.work_id WHERE c.resolved_at IS NULL
    ${idOk(rootId) ? 'AND EXISTS (SELECT 1 FROM release r WHERE r.work_id=c.work_id AND r.library_root_id=?)' : ''}
    ORDER BY c.id DESC`).all(...(idOk(rootId) ? [rootId] : []));
  return { items: rows };
}

export function resolveSyncConflict(db, { conflictId, choice, confirm = false } = {}) {
  if (!idOk(conflictId)) fail('冲突编号无效');
  if (!['local', 'remote', 'dismiss'].includes(choice)) fail('请选择保留本地、采用远端或忽略');
  if (confirm !== true) fail('处理同步冲突需要明确确认', 'SYNC_CONFIRM_REQUIRED');
  const row = db.prepare("SELECT * FROM sync_conflict WHERE id=? AND resolved_at IS NULL").get(conflictId);
  if (!row) fail('同步冲突不存在或已处理', 'SYNC_CONFLICT_MISSING', 404);
  if (!SYNC_FIELDS.includes(row.field)) fail('该字段不支持同步', 'SYNC_FIELD_INVALID');
  db.exec('BEGIN IMMEDIATE');
  try {
    if (choice === 'remote') {
      const work = db.prepare('SELECT * FROM work WHERE id=?').get(row.work_id);
      db.prepare(`UPDATE work SET ${row.field}=?,updated_at=datetime('now','localtime') WHERE id=?`).run(row.remote_value, row.work_id);
      db.prepare("INSERT INTO edit_history(target,target_id,field,old_value,new_value) VALUES ('work',?,?,?,?)")
        .run(row.work_id, row.field, work?.[row.field] == null ? null : String(work[row.field]), String(row.remote_value));
    }
    db.prepare("UPDATE sync_conflict SET resolved_at=datetime('now','localtime') WHERE id=?").run(row.id);
    db.exec('COMMIT');
    return { conflictId: row.id, choice };
  } catch (error) {
    db.exec('ROLLBACK');
    fail(`处理冲突失败，已回滚：${error?.message || error}`, 'SYNC_RESOLVE_FAILED', { status: 409 });
  }
}

export function syncStatus(db, { rootId = null } = {}) {
  ensureDevice(db);
  const device = { deviceId: getState(db, 'device.id'), deviceName: getState(db, 'device.name') ?? '本机' };
  const conflicts = listSyncConflicts(db, { rootId }).items;
  return { device, lastSyncAt: idOk(rootId) ? getState(db, `sync.last.${rootId}`) : null, conflicts };
}
