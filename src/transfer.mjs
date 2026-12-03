// transfer.mjs —— P2 库间转移：先复制、校验、登记，再单独清理源。
//
// 预览只读并签发带 HMAC/TTL 的计划；执行在后台 job 中逐项调用
// relocation.mjs（staging + 校验 + rename），DB 只登记目标 release，
// 绝不创建 work，也绝不覆盖已有目录。源目录只在单独的“清理源”步骤、
// 且目标已校验后才允许回收。
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { lstatSync, mkdirSync, realpathSync, rmSync, statfsSync } from 'node:fs';
import { win32 } from 'node:path';
import { isAbsolute, relative, resolve } from 'node:path';
import { transaction } from './review-store.mjs';
import {
  copyReleaseRelations, ensureLibraryRoot, insertReleaseForExistingDirectory,
} from './release-placement.mjs';
import { moveDirectory, removeDirectory, snapshotDirectory } from './relocation.mjs';
import { copyCoverToRoot } from './cover.mjs';
import { trashRelease, trashReleaseRegistrationsInTransaction } from './trash-store.mjs';

const MAX_ITEMS = 100;
const TOKEN_TTL_MS = 10 * 60 * 1000;
const COPY_BYTES_PER_SECOND = 80 * 1024 * 1024;

export class TransferError extends Error {
  constructor(message, status = 400, code = 'TRANSFER_INVALID', extra = {}) {
    super(message);
    this.name = 'TransferError';
    Object.assign(this, { status, code, ...extra });
  }
}

const fail = (message, code = 'TRANSFER_INVALID', extra = {}) => {
  throw new TransferError(message, 400, code, extra);
};
const idOk = (value) => Number.isSafeInteger(value) && value > 0;
const canon = (value) => win32.normalize(String(value ?? '')).replace(/\\+$/, '').toLowerCase();
const isInside = (parent, child) => {
  const rel = relative(resolve(parent), resolve(child));
  return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${win32.sep}`) && !isAbsolute(rel);
};
const drivePath = (value) => typeof value === 'string' && /^[a-z]:[\\/]/i.test(value);
const identityOf = (stat) => [stat.dev, stat.ino, stat.birthtimeNs, stat.mtimeMs, stat.size].join(':');

function signed(secret, payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = createHmac('sha256', secret).update(body).digest('base64url');
  return `${body}.${sig}`;
}

function verify(secret, token) {
  if (typeof token !== 'string' || !token.includes('.')) fail('转移计划无效，请重新预览', 'TRANSFER_PLAN_INVALID');
  const [body, sig] = token.split('.');
  const expected = createHmac('sha256', secret).update(body).digest('base64url');
  const left = Buffer.from(sig);
  const right = Buffer.from(expected);
  if (left.length !== right.length || !timingSafeEqual(left, right)) fail('转移计划签名无效，请重新预览', 'TRANSFER_PLAN_INVALID');
  let payload;
  try { payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); }
  catch { fail('转移计划内容无效，请重新预览', 'TRANSFER_PLAN_INVALID'); }
  if (!payload || !Array.isArray(payload.entries) || !Number.isFinite(payload.expiresAt)) {
    fail('转移计划内容不完整，请重新预览', 'TRANSFER_PLAN_INVALID');
  }
  if (payload.expiresAt < Date.now()) fail('转移计划已过期，请重新预览', 'TRANSFER_PLAN_EXPIRED');
  return payload;
}

function releaseContext(db, releaseId) {
  return db.prepare(`SELECT r.id AS releaseId,r.work_id AS workId,r.library_root_id AS rootId,r.rel_path AS relPath,
      r.category,r.engine,r.size_bytes AS sizeBytes,r.exe_rel AS exeRel,r.has_fullsave AS hasFullSave,
      w.display_name AS displayName,w.title_jp AS titleJp,w.rj_code AS rj,
      lr.path AS rootPath,lr.label AS rootLabel,lr.online AS rootOnline
    FROM release r JOIN work w ON w.id=r.work_id JOIN library_root lr ON lr.id=r.library_root_id
    WHERE r.id=? AND NOT EXISTS (SELECT 1 FROM release_trash t WHERE t.release_id=r.id AND t.restored_at IS NULL)`).get(releaseId);
}

function targetFor(db, row, targetRootId, reserved) {
  const target = db.prepare('SELECT id,path,label,online FROM library_root WHERE id=?').get(targetRootId);
  if (!target) fail('目标库根不存在', 'TRANSFER_TARGET_MISSING', { targetRootId });
  if (!target.online) fail('目标库根当前离线', 'TRANSFER_TARGET_OFFLINE');
  if (row.rootId === targetRootId) fail('源和目标在同一个库根', 'TRANSFER_SAME_ROOT');
  if (!row.rootOnline) fail('源库根当前离线', 'TRANSFER_SOURCE_OFFLINE');
  if (!drivePath(row.rootPath) || !drivePath(target.path)) fail('库根路径无效', 'TRANSFER_PATH_INVALID');
  let targetRootStat;
  try { targetRootStat = lstatSync(target.path, { throwIfNoEntry: false }); } catch { targetRootStat = undefined; }
  if (!targetRootStat || targetRootStat.isSymbolicLink() || !targetRootStat.isDirectory()) {
    fail('目标库根不存在或不是普通目录', 'TRANSFER_TARGET_INVALID');
  }
  const base = String(row.relPath).replace(/\\+$/, '');
  const parts = base.split('\\');
  if (!parts.length || parts.some((part) => !part || /[<>:"|?*\x00-\x1f]/.test(part))) fail('源相对路径不合法', 'TRANSFER_PATH_INVALID');
  let rel = base;
  let suffix = '';
  let finalPath = win32.join(target.path, rel);
  let sourcePath = win32.join(row.rootPath, base);
  if (canon(sourcePath) === canon(row.rootPath)) fail('源目录不能是库根本身', 'TRANSFER_SOURCE_ROOT');
  if (isInside(sourcePath, target.path)) fail('目标库根不能在源目录内', 'TRANSFER_TARGET_INSIDE_SOURCE');
  const targetReleases = db.prepare(`SELECT r.id AS releaseId,r.work_id AS workId,r.rel_path AS relPath FROM release r
    WHERE r.library_root_id=? AND NOT EXISTS (SELECT 1 FROM release_trash t WHERE t.release_id=r.id AND t.restored_at IS NULL)`).all(targetRootId);
  const same = targetReleases.find((entry) => canon(entry.relPath) === canon(rel));
  if (same) {
    if (same.workId === row.workId) return { action: 'skip', reason: '目标库已有同一作品同一路径', targetRel: rel, targetPath: finalPath, targetRoot: target };
    const label = String(row.rootLabel || '源库').replace(/[\\/:*?"<>|]/g, ' ').trim() || '源库';
    suffix = `（来自 ${label}）`;
  }
  const occupied = (candidate) => targetReleases.some((entry) => canon(entry.relPath) === canon(candidate))
    || reserved.has(canon(candidate))
    || Boolean(lstatSync(win32.join(target.path, candidate), { throwIfNoEntry: false }));
  while (occupied(rel)) {
    const last = parts[parts.length - 1];
    const stem = last.replace(/（来自 [^）]+）$/u, '').replace(/\s+\(\d+\)$/u, '');
    rel = [...parts.slice(0, -1), `${stem}${suffix || `（来自 ${row.rootLabel || '源库'}）`}`].join('\\');
    if (occupied(rel)) rel = [...parts.slice(0, -1), `${stem}（来自 ${row.rootLabel || '源库'}） (${reserved.size + 2})`].join('\\');
  }
  finalPath = win32.join(target.path, rel);
  reserved.add(canon(rel));
  return { action: 'ready', targetRel: rel, targetPath: finalPath, targetRoot: target };
}

function sourceCheck(db, row, sourcePath) {
  let stat;
  try { stat = lstatSync(sourcePath, { bigint: true }); }
  catch { fail(`源目录不存在：${sourcePath}`, 'TRANSFER_SOURCE_MISSING'); }
  if (stat.isSymbolicLink()) fail('源目录是链接/junction，拒绝转移', 'TRANSFER_SOURCE_LINK');
  if (!stat.isDirectory()) fail('源路径不是目录', 'TRANSFER_SOURCE_FILE');
  let real;
  try { real = realpathSync.native(sourcePath); }
  catch { fail('无法解析源目录真实路径', 'TRANSFER_SOURCE_UNSAFE'); }
  if (canon(real) !== canon(sourcePath)) fail('源目录经过链接重定向，拒绝转移', 'TRANSFER_SOURCE_LINK');
  if (db.prepare('SELECT 1 FROM play_session WHERE release_id=? AND end_at IS NULL').get(row.releaseId)) {
    fail('源版本正在游玩，不能转移', 'TRANSFER_SOURCE_PLAYING');
  }
  return { identity: identityOf(stat), size: Number(stat.size) || 0 };
}

export function previewTransfer(db, { sourceReleaseIds, targetRootId, secret, now = Date.now() } = {}) {
  if (!Array.isArray(sourceReleaseIds) || !sourceReleaseIds.length) fail('至少选择一个要转移的版本', 'TRANSFER_EMPTY');
  const ids = [...new Set(sourceReleaseIds)];
  if (ids.length > MAX_ITEMS || !ids.every(idOk)) fail('单次最多转移 100 个版本，编号必须有效', 'TRANSFER_IDS_INVALID');
  if (!idOk(targetRootId)) fail('目标库根编号无效', 'TRANSFER_TARGET_INVALID');
  if (typeof secret !== 'string' || secret.length < 16) throw new Error('transfer secret missing');
  const rows = ids.map((id) => releaseContext(db, id));
  if (rows.some((row) => !row)) fail('部分版本不存在或已在垃圾桶中', 'TRANSFER_RELEASE_MISSING');
  const reserved = new Set();
  const entries = [];
  for (const row of rows) {
    const target = targetFor(db, row, targetRootId, reserved);
    const sourcePath = win32.join(row.rootPath, row.relPath);
    const check = sourceCheck(db, row, sourcePath);
    entries.push({
      sourceReleaseId: row.releaseId, workId: row.workId, title: row.displayName, titleJp: row.titleJp,
      sourceRootId: row.rootId, sourceRoot: row.rootPath, sourceRel: row.relPath, sourcePath,
      targetRootId, targetRoot: target.targetRoot.path, targetRel: target.targetRel, targetPath: target.targetPath,
      action: target.action, reason: target.reason ?? null, identity: check.identity,
      sizeBytes: Number(row.sizeBytes) > 0 ? Number(row.sizeBytes) : check.size,
      exeRel: row.exeRel, category: row.category, engine: row.engine, hasFullSave: Boolean(row.hasFullSave),
    });
  }
  const ready = entries.filter((entry) => entry.action === 'ready');
  if (!ready.length) fail('没有可复制的版本（目标已有同一登记或源不可用）', 'TRANSFER_NOTHING');
  const targetPath = ready[0].targetRoot;
  let freeBytes = null;
  try {
    const stat = statfsSync(targetPath);
    freeBytes = Number(stat.bavail) * Number(stat.bsize);
  } catch { /* free space is optional */ }
  const bytes = ready.reduce((sum, entry) => sum + (Number(entry.sizeBytes) || 0), 0);
  if (freeBytes != null && bytes > freeBytes) fail('目标盘剩余空间不足', 'TRANSFER_NO_SPACE', { bytes, freeBytes });
  const expiresAt = now + TOKEN_TTL_MS;
  const token = signed(secret, { entries: ready.map((entry) => ({
    sourceReleaseId: entry.sourceReleaseId, workId: entry.workId, sourcePath: entry.sourcePath,
    sourceRootId: entry.sourceRootId, sourceRoot: entry.sourceRoot, sourceRel: entry.sourceRel,
    targetRel: entry.targetRel, targetPath: entry.targetPath, targetRootId, targetRoot: entry.targetRoot,
    identity: entry.identity, sizeBytes: entry.sizeBytes,
    exeRel: entry.exeRel, category: entry.category, engine: entry.engine, hasFullSave: entry.hasFullSave,
  })), targetRootId, expiresAt });
  return {
    targetRootId, targetRoot: targetPath, token, expiresAt,
    entries, summary: {
      selected: entries.length, ready: ready.length,
      skipped: entries.filter((entry) => entry.action === 'skip').length,
      bytes, freeBytes,
      estimatedSeconds: Math.max(1, Math.ceil(bytes / COPY_BYTES_PER_SECOND)),
    },
  };
}

function logTransfer(db, row, { batchId, mode, verified, sourceDeleted = 0, status = 'done', detail = null, targetReleaseId = null }) {
  return Number(db.prepare(`INSERT INTO transfer_log(batch_id,work_id,source_release_id,target_release_id,
      source_root,target_root,old_rel,new_rel,mode,verified,source_deleted,status,detail)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    batchId, row.workId, row.sourceReleaseId, targetReleaseId, row.sourceRoot, row.targetRoot,
    row.sourceRel, row.targetRel, mode, Number(Boolean(verified)), Number(Boolean(sourceDeleted)), status,
    detail ? JSON.stringify(detail) : null).lastInsertRowid);
}

export async function executeTransfer(db, { token, secret, batchId = null, fileSystem = null, onProgress = null } = {}) {
  const payload = verify(secret, token);
  const batch = batchId || `transfer-${new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '')}-${randomBytes(3).toString('hex')}`;
  const targetRoot = db.prepare('SELECT id,path,online FROM library_root WHERE id=?').get(payload.targetRootId);
  if (!targetRoot || !targetRoot.online) fail('目标库根已离线或不存在', 'TRANSFER_TARGET_OFFLINE');
  const results = [];
  for (const [index, entry] of payload.entries.entries()) {
    await new Promise((resolve) => setImmediate(resolve));
    onProgress?.({ completed: index, total: payload.entries.length, message: `复制 ${index + 1}/${payload.entries.length}` });
    const row = { ...entry };
    try {
      const check = sourceCheck(db, { ...entry, rootPath: entry.sourceRoot, relPath: entry.sourceRel }, entry.sourcePath);
      if (check.identity !== entry.identity) {
        throw new TransferError('源目录在预览后发生变化，请重新预览', 409, 'TRANSFER_SOURCE_CHANGED');
      }
      const currentSourceRoot = db.prepare('SELECT path FROM library_root WHERE id=?').get(entry.sourceRootId);
      const currentTargetRoot = db.prepare('SELECT path FROM library_root WHERE id=?').get(entry.targetRootId);
      if (!currentSourceRoot || canon(currentSourceRoot.path) !== canon(entry.sourceRoot)
        || !currentTargetRoot || canon(currentTargetRoot.path) !== canon(entry.targetRoot)) {
        throw new TransferError('预览后库根路径已变化，请重新预览', 409, 'TRANSFER_ROOT_CHANGED');
      }
      if (lstatSync(entry.targetPath, { throwIfNoEntry: false })) {
        throw new TransferError(`目标目录已存在：${entry.targetPath}`, 409, 'TRANSFER_TARGET_EXISTS');
      }
      const copied = moveDirectory(entry.sourcePath, entry.targetPath, {
        mode: 'copy', targetRoot: entry.targetRoot, fileSystem, onProgress: null,
      });
      let inserted = null;
      try {
        inserted = transaction(db, () => {
          const { releaseId } = insertReleaseForExistingDirectory(db, {
            workId: entry.workId, rootId: entry.targetRootId, relPath: entry.targetRel,
            category: entry.category ?? 'Translated', engine: entry.engine ?? 'unknown',
            sizeBytes: entry.sizeBytes, exe: entry.exeRel ?? null, hasFullSave: Boolean(entry.hasFullSave),
          });
          copyReleaseRelations(db, entry.sourceReleaseId, releaseId);
          const logId = logTransfer(db, { ...entry, sourceRel: entry.sourceRel }, {
            batchId: batch, mode: 'copy', verified: true, targetReleaseId: releaseId,
            detail: { sourcePath: entry.sourcePath, targetPath: entry.targetPath, files: copied.files, bytes: copied.bytes },
          });
          return { releaseId, logId };
        });
      } catch (error) {
        removeDirectory(entry.targetPath, { fileSystem });
        throw error;
      }
      let cover = null;
      try { cover = copyCoverToRoot(db, { workId: entry.workId, libraryRoot: entry.targetRoot }); }
      catch (error) { cover = { copied: false, error: error.message }; }
      results.push({ status: 'copied', ...entry, targetReleaseId: inserted.releaseId, batchId: batch,
        files: copied.files, bytes: copied.bytes, cover });
    } catch (error) {
      try {
        logTransfer(db, { ...entry, sourceRel: entry.sourceRel }, {
          batchId: batch, mode: 'copy', verified: false, status: 'failed',
          detail: { error: error?.message || String(error), sourcePath: entry.sourcePath, targetPath: entry.targetPath },
        });
      } catch { /* logging is best effort after a failed copy */ }
      results.push({ status: 'failed', ...entry, batchId: batch, error: error?.message || String(error) });
    }
  }
  return { batchId: batch, results,
    copied: results.filter((entry) => entry.status === 'copied').length,
    failed: results.filter((entry) => entry.status === 'failed').length };
}

export function createTransferJobs(db, { secret, fileSystem = null } = {}) {
  const jobs = new Map();
  const cleanup = setInterval(() => {
    const cutoff = Date.now() - 60 * 60 * 1000;
    for (const [id, job] of jobs) if (job.finishedAt && job.finishedAt < cutoff) jobs.delete(id);
  }, 10 * 60 * 1000);
  cleanup.unref?.();
  try {
    db.prepare(`UPDATE transfer_job SET status='interrupted',error=?,updated_at=datetime('now','localtime'),
      finished_at=datetime('now','localtime') WHERE status='running'`)
      .run('服务重启，复制任务已中断；请重新预览并执行（已复制内容不会自动删除）。');
  } catch { /* P0 schema may not have the table yet in an old fixture */ }
  const persist = (job) => {
    try {
      db.prepare(`UPDATE transfer_job SET status=?,progress=?,total=?,message=?,result_json=?,error=?,
        updated_at=datetime('now','localtime'),finished_at=? WHERE id=?`).run(
        job.status, job.progress, job.total, job.message ?? null,
        job.result ? JSON.stringify(job.result) : null, job.error ?? null,
        job.finishedAt ? new Date(job.finishedAt).toISOString() : null, job.id);
    } catch { /* status persistence is best effort, never fail the copy */ }
  };
  const rowToJob = (row) => ({
    id: row.id, status: row.status, progress: Number(row.progress) || 0, total: Number(row.total) || 0,
    message: row.message ?? '', error: row.error ?? null, restored: true,
    result: row.result_json ? (() => { try { return JSON.parse(row.result_json); } catch { return null; } })() : null,
    startedAt: row.created_at, finishedAt: row.finished_at ?? null,
  });
  const get = (id) => {
    const key = String(id);
    if (jobs.has(key)) return jobs.get(key);
    try {
      const row = db.prepare('SELECT * FROM transfer_job WHERE id=?').get(key);
      return row ? rowToJob(row) : null;
    } catch { return null; }
  };
  return {
    start(token) {
      const id = randomBytes(12).toString('hex');
      const job = { id, status: 'running', progress: 0, total: 0, message: '准备复制', result: null, error: null, startedAt: Date.now() };
      jobs.set(id, job);
      try {
        db.prepare(`INSERT INTO transfer_job(id,status,progress,total,message,token,created_at,updated_at)
          VALUES (?,?,?,?,?,?,datetime('now','localtime'),datetime('now','localtime'))`)
          .run(id, job.status, job.progress, job.total, job.message, token);
      } catch { /* persistence is best effort */ }
      Promise.resolve().then(async () => {
        const result = await executeTransfer(db, {
          token, secret, fileSystem,
          onProgress: ({ completed, total, message }) => {
            job.progress = completed;
            job.total = total;
            job.message = message;
            persist(job);
          },
        });
        job.status = result.failed ? 'failed' : 'done';
        job.result = result;
        job.total = result.results.length;
        job.progress = result.results.length;
        job.message = result.failed ? '部分版本复制失败' : '复制完成';
      }).catch((error) => { job.status = 'failed'; job.error = error?.message || String(error); })
        .finally(() => { job.finishedAt = Date.now(); persist(job); });
      return job;
    },
    get,
    dispose() { clearInterval(cleanup); },
  };
}

export function previewCleanSource(db, { batchId } = {}) {
  if (typeof batchId !== 'string' || !batchId.trim()) fail('需要一个转移批次', 'TRANSFER_BATCH_INVALID');
  const rows = db.prepare(`SELECT t.id,t.source_release_id AS sourceReleaseId,t.target_release_id AS targetReleaseId,
      t.source_root AS sourceRoot,t.old_rel AS sourceRel,t.target_root AS targetRoot,t.new_rel AS targetRel,t.source_deleted AS sourceDeleted
    FROM transfer_log t WHERE t.batch_id=? AND t.mode='copy' AND t.status='done' ORDER BY t.id`).all(batchId.trim());
  const entries = rows.map((row) => {
    if (row.sourceDeleted) return { ...row, action: 'already', reason: '源已清理' };
    const sourcePath = win32.join(row.sourceRoot, row.sourceRel);
    const targetPath = win32.join(row.targetRoot, row.targetRel);
    const source = db.prepare('SELECT 1 FROM release WHERE id=?').get(row.sourceReleaseId);
    const target = db.prepare('SELECT 1 FROM release WHERE id=?').get(row.targetReleaseId);
    const sourceExists = Boolean(lstatSync(sourcePath, { throwIfNoEntry: false }));
    const targetExists = Boolean(lstatSync(targetPath, { throwIfNoEntry: false }));
    if (!sourceExists) return { ...row, action: 'skip', reason: '源目录已不存在' };
    if (!targetExists || !target) return { ...row, action: 'skip', reason: '目标版本或目录缺失，拒绝清理源' };
    if (!source) return { ...row, action: 'skip', reason: '源登记已不存在' };
    const sourceState = db.prepare('SELECT 1 FROM play_session WHERE release_id=? AND end_at IS NULL').get(row.sourceReleaseId);
    if (sourceState) return { ...row, action: 'skip', reason: '源正在游玩' };
    return { ...row, sourcePath, targetPath, action: 'ready' };
  });
  return { batchId: batchId.trim(), entries, ready: entries.filter((entry) => entry.action === 'ready').length };
}

export function executeCleanSource(db, { batchId, confirm = false } = {}) {
  if (confirm !== true) fail('清理源目录需要明确确认', 'TRANSFER_CONFIRM_REQUIRED');
  const preview = previewCleanSource(db, { batchId });
  const cleaned = [];
  for (const entry of preview.entries.filter((item) => item.action === 'ready')) {
    try {
      const sourceStat = lstatSync(entry.sourcePath, { throwIfNoEntry: false });
      const targetStat = lstatSync(entry.targetPath, { throwIfNoEntry: false });
      if (!sourceStat || !targetStat) continue;
      // Re-verify the copy's file/byte shape before deleting anything.
      const target = snapshotDirectory(entry.targetPath);
      const source = snapshotDirectory(entry.sourcePath);
      if (target.bytes !== source.bytes || target.filesCount !== source.filesCount) {
        cleaned.push({ ...entry, status: 'failed', error: '目标与源的文件数/字节不一致' });
        continue;
      }
      rmSync(entry.sourcePath, { recursive: true, force: false });
      transaction(db, () => {
        trashReleaseRegistrationsInTransaction(db, [entry.sourceReleaseId]);
        db.prepare("UPDATE transfer_log SET source_deleted=1 WHERE batch_id=? AND source_release_id=?")
          .run(batchId.trim(), entry.sourceReleaseId);
      });
      cleaned.push({ ...entry, status: 'cleaned' });
    } catch (error) {
      cleaned.push({ ...entry, status: 'failed', error: error?.message || String(error) });
    }
  }
  return { batchId: batchId.trim(), cleaned, cleanedCount: cleaned.filter((entry) => entry.status === 'cleaned').length };
}

export function rollbackTransferBatch(db, { batchId, confirm = false } = {}) {
  if (confirm !== true) fail('回滚转移需要明确确认', 'TRANSFER_CONFIRM_REQUIRED');
  const rows = db.prepare(`SELECT id,target_release_id AS targetReleaseId,source_deleted AS sourceDeleted
    FROM transfer_log WHERE batch_id=? AND status='done' AND mode='copy' AND source_deleted=0 ORDER BY id`).all(batchId);
  if (!rows.length) fail('没有可回滚的转移记录', 'TRANSFER_BATCH_NOT_FOUND');
  const results = [];
  for (const row of rows) {
    if (!row.targetReleaseId) { results.push({ status: 'skip', ...row, reason: '没有目标登记' }); continue; }
    try {
      trashRelease(db, { releaseId: row.targetReleaseId, reason: '库间转移回滚' });
      db.prepare("UPDATE transfer_log SET status='rolled_back' WHERE id=?").run(row.id);
      results.push({ status: 'rolled_back', ...row });
    } catch (error) {
      results.push({ status: 'failed', ...row, error: error?.message || String(error) });
    }
  }
  return { batchId, results };
}
