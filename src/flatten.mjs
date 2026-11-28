// flatten.mjs —— 库根合并 / 扁平化迁移（需求 §7.14 F-1..F-8，D10）
//
// 目标：把多个分类目录（E:\ACGN\Translated、RPG_C、Unity、ACT、GAL …）合并成一个平铺大库根
// （例如 E:\Games），分类只留在数据库字段里。本模块只做「计划 → 执行 → 回滚」的可逆实现，
// CLI/server/UI 集成由 lead 负责。
//
// 设计约束：
// - planFlatten 只读：不建目录、不写库、不备份；executeFlatten 才写盘；
// - 目标名复用 §8 命名规则（rename.mjs 的 describeReleaseName），移动 + 改名一步到位；
// - 同名冲突、批内重名、跨卷、源缺失都在计划里标出，执行前一律拦下（F-2：无覆盖、无静默改名）；
// - 默认先整份备份 MTool gameLib（可注入 backup），再逐条同卷 rename 目录；
// - 每条移动后更新 release.library_root_id / rel_path，并按过渡模式在旧游戏路径建 junction 指回新位置
//   （旧分类目录保留，里面有 junction；删旧目录是 F-8 后续动作，本模块不删）；
// - 每条写 migration_log(op='flatten')，detail 含 old root/rel、new root/rel、junction、gljson 前后值；
// - 任一条失败立即中止：已完成记录保留（可 rollbackFlatten 逆序回退），不自动回滚。
import { execFileSync } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { win32 } from 'node:path';
import { randomBytes } from 'node:crypto';
import {
  absoluteDrivePath, backupGameLib, buildMtoolChanges, canonPath, defaultFileSystem,
  describeReleaseName, formatBackupTimestamp, parseDetail, probePath, readMtoolRecords,
  safeRelativePath, setMtoolChanges, sqliteTimestamp, updateMigrationLog, writeMigrationLog,
} from './rename.mjs';

const MAX_SCAN_ENTRIES = 50000;
const TITLE_MODES = new Set(['keep', 'dir', 'displayName']);

export class FlattenError extends Error {
  constructor(message, status = 400, code = 'FLATTEN_INVALID', extra = {}) {
    super(message);
    this.name = 'FlattenError';
    Object.assign(this, { status, code, ...extra });
  }
}

// 过渡模式 junction 的默认实现：cmd mklink /J（不需要管理员），删除用 rmdir（不会删目标内容）。
export const defaultLink = {
  create(linkPath, targetPath) {
    if (process.platform !== 'win32') throw new FlattenError('仅 Windows 支持 junction', 500, 'LINK_UNSUPPORTED');
    execFileSync('cmd.exe', ['/d', '/s', '/c', `mklink /J "${linkPath}" "${targetPath}"`], { windowsHide: true, stdio: 'pipe' });
  },
  remove(linkPath) {
    if (process.platform !== 'win32') throw new FlattenError('仅 Windows 支持 junction', 500, 'LINK_UNSUPPORTED');
    let stat;
    try { stat = lstatSync(linkPath); } catch (error) { if (error?.code === 'ENOENT') return false; throw error; }
    if (!stat.isSymbolicLink()) throw new FlattenError(`旧路径不是 junction，拒绝删除：${linkPath}`, 409, 'LINK_NOT_JUNCTION');
    execFileSync('cmd.exe', ['/d', '/s', '/c', `rmdir "${linkPath}"`], { windowsHide: true, stdio: 'pipe' });
    return true;
  },
};

// 目录大小估算（只读；仅在 measureSize=true 且数据库没有 size_bytes 时使用）。
function measureDirectory(path, fileSystem) {
  let bytes = 0;
  let files = 0;
  let visited = 0;
  const queue = [path];
  while (queue.length) {
    const dir = queue.pop();
    let names;
    try { names = fileSystem.readdir(dir); } catch { return null; }
    for (const name of names) {
      if (typeof name !== 'string') continue;
      if (++visited > MAX_SCAN_ENTRIES) return null;
      const full = win32.join(dir, name);
      let stat;
      try { stat = fileSystem.stat(full); } catch { continue; }
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) queue.push(full);
      else if (stat.isFile()) {
        files++;
        bytes += Number(stat.size) || 0;
      }
    }
  }
  return { bytes, files };
}

const flattenReleaseQuery = `SELECT r.id AS releaseId,r.work_id AS workId,r.library_root_id AS rootId,r.rel_path AS relPath,
    r.category,r.size_bytes AS sizeBytes,
    w.rj_code AS rj,w.display_name AS displayName,w.title_jp AS titleJp,w.circle,
    lr.path AS rootPath,lr.mode AS rootMode
  FROM release r JOIN work w ON w.id=r.work_id JOIN library_root lr ON lr.id=r.library_root_id
  WHERE r.id NOT IN (SELECT release_id FROM release_trash WHERE restored_at IS NULL)
  ORDER BY r.id`;

function libraryRootPath(targetRoot) {
  const parsed = win32.parse(targetRoot);
  const parts = targetRoot.slice(parsed.root.length).split(/[\\/]/).filter(Boolean);
  if (!parts.length) throw new FlattenError('目标库根不能是盘符根目录', 400, 'TARGET_ROOT_INVALID');
  return targetRoot;
}

// F-1：完整预览。只读，不创建目标库根、不写任何表。
export function planFlatten(db, { targetRoot, fileSystem = defaultFileSystem, measureSize = false, releaseIds = null, nameOverrides = {} } = {}) {
  const target = libraryRootPath(absoluteDrivePath(targetRoot, '目标库根'));
  const rootStat = probePath(fileSystem, target);
  const issues = [];
  if (rootStat && (rootStat.isSymbolicLink() || !rootStat.isDirectory())) {
    issues.push({ code: 'target_root_not_directory', message: `目标库根已存在但不是普通目录：${target}` });
  }
  let rows = db.prepare(flattenReleaseQuery).all();
  if (Array.isArray(releaseIds) && releaseIds.length) {
    const wanted = new Set(releaseIds.filter((id) => Number.isSafeInteger(id) && id > 0));
    rows = rows.filter((row) => wanted.has(row.releaseId));
  }
  const entries = rows.map((row) => {
    const conflicts = [];
    const warnings = [];
    const relPath = safeRelativePath(row.relPath);
    if (row.rootMode !== 'absolute') conflicts.push({ code: 'unsafe_root', message: '旧库根不是绝对路径模式，不能迁移' });
    if (!relPath) conflicts.push({ code: 'unsafe_path', message: `release.rel_path 不合法：${row.relPath}` });
    const oldPath = relPath && row.rootMode === 'absolute' ? win32.join(row.rootPath, relPath) : null;
    let described = null;
    try {
      described = describeReleaseName({ rj: row.rj, titleJp: row.titleJp, displayName: row.displayName, circle: row.circle, id: row.workId });
    } catch (error) {
      conflicts.push({ code: 'invalid_name', message: error.message });
    }
    if (described) warnings.push(...described.warnings);
    const override = nameOverrides?.[row.releaseId];
    if (override !== undefined && override !== null) {
      const name = String(override).trim();
      if (!name || name.length > 120 || /[<>:"/\\|?*\x00-\x1f]/.test(name) || /[. ]$/.test(name)
        || /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])$/i.test(name.split('.')[0].trimEnd())) {
        conflicts.push({ code: 'invalid_target_name', message: `指定的目标目录名不合法：${name}` });
        described = { name: null, warnings: [] };
      } else {
        described = { name, warnings: [...(described?.warnings ?? [])] };
        warnings.push({ code: 'name_override', message: '使用显式指定的目标目录名（用于消解重名冲突）' });
      }
    }
    const targetName = described?.name ?? null;
    const targetPath = targetName ? win32.join(target, targetName) : null;
    const needsMove = Boolean(oldPath && targetPath && canonPath(oldPath) !== canonPath(targetPath));
    if (oldPath) {
      const sourceStat = probePath(fileSystem, oldPath);
      if (!sourceStat) conflicts.push({ code: 'source_missing', message: `旧游戏目录不存在：${oldPath}` });
      else if (sourceStat.isSymbolicLink()) conflicts.push({ code: 'source_is_link', message: '旧游戏目录是链接，拒绝迁移' });
      else if (!sourceStat.isDirectory()) conflicts.push({ code: 'source_not_directory', message: '旧游戏路径不是目录' });
      if (needsMove && targetPath && probePath(fileSystem, targetPath)) {
        conflicts.push({ code: 'target_exists', message: `目标目录已存在：${targetPath}` });
      }
    }
    const oldVolume = oldPath ? win32.parse(oldPath).root.toLowerCase() : null;
    const newVolume = win32.parse(target).root.toLowerCase();
    if (oldVolume && oldVolume !== newVolume) {
      conflicts.push({ code: 'cross_volume', message: `旧目录在 ${oldVolume.toUpperCase()} 盘，目标库根在 ${newVolume.toUpperCase()} 盘，不能 rename 跨卷移动` });
    }
    let sizeBytes = Number.isSafeInteger(row.sizeBytes) ? row.sizeBytes : null;
    let sizeSource = sizeBytes === null ? null : 'db';
    if (sizeBytes === null && measureSize && oldPath) {
      const measured = measureDirectory(oldPath, fileSystem);
      if (measured) { sizeBytes = measured.bytes; sizeSource = 'measured'; }
    }
    return {
      releaseId: row.releaseId,
      workId: row.workId,
      rootId: row.rootId,
      rj: row.rj ?? null,
      displayName: row.displayName,
      titleJp: row.titleJp ?? null,
      circle: row.circle ?? null,
      category: row.category ?? null,
      rootPath: row.rootPath,
      relPath: row.relPath,
      oldPath,
      targetName,
      targetRelPath: targetName,
      targetPath,
      needsMove,
      conflicts,
      warnings,
      sizeBytes,
      sizeSource,
    };
  });
  const byTarget = new Map();
  for (const entry of entries) {
    if (!entry.targetPath) continue;
    const key = canonPath(entry.targetPath);
    if (!byTarget.has(key)) byTarget.set(key, []);
    byTarget.get(key).push(entry);
  }
  for (const group of byTarget.values()) {
    if (group.length < 2) continue;
    for (const entry of group) entry.conflicts.push({ code: 'duplicate_in_batch', message: '同一批次里有多个版本会落到同一个目标名' });
  }
  const moving = entries.filter((entry) => entry.needsMove && entry.conflicts.length === 0);
  const summary = {
    total: entries.length,
    toMove: moving.length,
    unchanged: entries.filter((entry) => !entry.needsMove && entry.conflicts.length === 0).length,
    conflicts: entries.filter((entry) => entry.conflicts.length > 0).length,
    bytes: moving.reduce((sum, entry) => sum + (entry.sizeBytes ?? 0), 0),
    sizeKnown: moving.filter((entry) => entry.sizeBytes !== null).length,
    sizeUnknown: moving.filter((entry) => entry.sizeBytes === null).length,
  };
  return {
    targetRoot: target,
    targetRootExists: Boolean(rootStat),
    targetRootIsDirectory: rootStat ? Boolean(rootStat.isDirectory()) : null,
    issues,
    entries,
    summary,
  };
}

function ensureLibraryRoot(db, path) {
  const rows = db.prepare('SELECT id,path,mode FROM library_root').all();
  const found = rows.find((row) => canonPath(row.path) === canonPath(path));
  if (found) {
    if (found.mode !== 'absolute') throw new FlattenError('目标库根已存在但不是绝对路径模式', 409, 'TARGET_ROOT_INVALID');
    return Number(found.id);
  }
  const label = win32.basename(path) || path;
  const info = db.prepare("INSERT INTO library_root(label,path,mode,is_default) VALUES (?,?,'absolute',0)").run(label, path);
  return Number(info.lastInsertRowid);
}

const abortError = (message, { batchId, completed, entry, cause, code = 'FLATTEN_ABORTED' }) => {
  const suffix = cause?.message ? `（${cause.message}）` : '';
  return new FlattenError(`${message}${suffix}`, 500, code, { batchId, completed, failedEntry: entry, causeCode: cause?.code ?? null });
};

// F-2/F-3/F-4/F-5/F-7：移动 + 改名 + 建 junction + 修 gljson + 迁移日志。
export function executeFlatten(db, {
  targetRoot, gameLibPath = null, keepJunctions = true, now = new Date(),
  fileSystem = defaultFileSystem, backup, link = defaultLink, dryRun = false,
  titleMode = 'dir', measureSize = false, releaseIds = null, nameOverrides = {},
} = {}) {
  if (!TITLE_MODES.has(titleMode)) throw new FlattenError(`未知的标题策略：${titleMode}`, 400, 'TITLE_MODE_INVALID');
  const plan = planFlatten(db, { targetRoot, fileSystem, measureSize, releaseIds, nameOverrides });
  if (dryRun) return { dryRun: true, plan };
  const target = plan.targetRoot;
  const conflicts = plan.entries.flatMap((entry) => entry.conflicts.map((conflict) => ({ releaseId: entry.releaseId, ...conflict })));
  if (plan.issues.length || conflicts.length) {
    throw new FlattenError('扁平化计划存在冲突，未执行任何移动（F-2：无覆盖、无静默改名）', 409, 'PLAN_CONFLICT', { conflicts, issues: plan.issues, plan });
  }
  if (!plan.entries.some((entry) => entry.needsMove)) {
    return { dryRun: false, changed: false, reason: 'nothing_to_move', batchId: null, targetRoot: target, plan };
  }
  const targetPath = libraryRootPath(absoluteDrivePath(target, '目标库根'));

  // 先整份备份 MTool gameLib，再创建目标库根 / 移动任何游戏目录。
  let backupInfo = null;
  let mtool = null;
  if (gameLibPath) {
    backupInfo = backupGameLib({ gameLibPath, now, backup, fileSystem });
    mtool = readMtoolRecords({ gameLibPath, fileSystem });
  }

  let rootStat = probePath(fileSystem, targetPath);
  if (rootStat && (rootStat.isSymbolicLink() || !rootStat.isDirectory())) {
    throw new FlattenError(`目标库根已存在但不是普通目录：${targetPath}`, 409, 'TARGET_ROOT_INVALID');
  }
  if (!rootStat) {
    try { fileSystem.mkdir(targetPath, { recursive: true }); }
    catch (error) { throw new FlattenError(`无法创建目标库根：${targetPath}（${error?.code || error?.message || '失败'}）`, 500, 'TARGET_ROOT_WRITE'); }
    rootStat = probePath(fileSystem, targetPath);
    if (!rootStat || !rootStat.isDirectory()) throw new FlattenError(`目标库根创建后不可用：${targetPath}`, 500, 'TARGET_ROOT_WRITE');
  }
  const rootId = ensureLibraryRoot(db, targetPath);

  const batchId = `flatten-${formatBackupTimestamp(now)}-${randomBytes(3).toString('hex')}`;
  const stamp = sqliteTimestamp(now);
  const moved = [];
  const skipped = [];
  const junctions = [];
  const logIds = [];
  let gljsonFilesChanged = 0;

  for (const entry of plan.entries) {
    if (!entry.needsMove) {
      skipped.push({ releaseId: entry.releaseId, reason: 'already_at_target', path: entry.targetPath });
      continue;
    }
    // F-4：执行前逐条复核，避免计划生成后被别的东西占用/移走。
    const sourceStat = probePath(fileSystem, entry.oldPath);
    if (!sourceStat || !sourceStat.isDirectory() || sourceStat.isSymbolicLink()) {
      throw abortError(`源目录不可用：${entry.oldPath}`, { batchId, completed: moved, entry });
    }
    if (probePath(fileSystem, entry.targetPath)) {
      throw abortError(`目标目录已存在：${entry.targetPath}`, { batchId, completed: moved, entry, code: 'FLATTEN_TARGET_EXISTS' });
    }
    if (win32.parse(entry.oldPath).root.toLowerCase() !== win32.parse(entry.targetPath).root.toLowerCase()) {
      throw abortError('跨卷移动被拒绝（rename 只能同卷）', { batchId, completed: moved, entry, code: 'CROSS_VOLUME' });
    }
    const changes = mtool ? buildMtoolChanges(mtool.records, {
      oldPath: entry.oldPath,
      newPath: entry.targetPath,
      oldName: win32.basename(entry.relPath),
      newName: entry.targetName,
      titleMode,
      displayName: entry.displayName,
    }) : [];
    const detail = {
      batchId,
      releaseId: entry.releaseId,
      workId: entry.workId,
      category: entry.category,
      oldRootId: entry.rootId,
      oldRootPath: entry.rootPath,
      oldRelPath: entry.relPath,
      oldPath: entry.oldPath,
      newRootId: rootId,
      newRootPath: targetPath,
      newRelPath: entry.targetName,
      newPath: entry.targetPath,
      titleMode,
      gameLibPath: mtool?.gameLibPath ?? null,
      backupPath: backupInfo?.path ?? null,
      moved: false,
      junction: null,
      gljson: changes.map((change) => ({ file: change.file, path: change.path, fields: change.fields })),
      rolledBack: false,
    };

    try {
      fileSystem.rename(entry.oldPath, entry.targetPath);
    } catch (error) {
      writeMigrationLog(db, {
        op: 'flatten', target: `release:${entry.releaseId}`, from: entry.oldPath, to: entry.targetPath,
        backupRef: backupInfo?.path ?? null, ok: false,
        detail: { ...detail, phase: 'move_failed', error: error?.message || String(error) },
      });
      throw abortError(`移动失败：${entry.oldPath} → ${entry.targetPath}`, { batchId, completed: moved, entry, cause: error });
    }
    detail.moved = true;

    try {
      const info = db.prepare('UPDATE release SET library_root_id=?, rel_path=?, updated_at=? WHERE id=?')
        .run(rootId, entry.targetName, stamp, entry.releaseId);
      if (info.changes !== 1) throw new Error('release 行已不存在');
    } catch (error) {
      try { fileSystem.rename(entry.targetPath, entry.oldPath); } catch { /* best effort */ }
      throw abortError('移动后更新数据库失败，已把该目录移回', { batchId, completed: moved, entry, cause: error, code: 'FLATTEN_DB_FAILED' });
    }
    const logId = writeMigrationLog(db, {
      op: 'flatten', target: `release:${entry.releaseId}`, from: entry.oldPath, to: entry.targetPath,
      backupRef: backupInfo?.path ?? null, ok: true, detail,
    });
    logIds.push(logId);
    moved.push({ releaseId: entry.releaseId, oldPath: entry.oldPath, newPath: entry.targetPath, migrationLogId: logId });

    // F-7 过渡模式：旧游戏路径留 junction 指回新位置（旧分类目录保留，不自动删）。
    if (keepJunctions) {
      try {
        fileSystem.mkdir(win32.dirname(entry.oldPath), { recursive: true });
        if (probePath(fileSystem, entry.oldPath)) throw new Error(`旧路径仍被占用：${entry.oldPath}`);
        link.create(entry.oldPath, entry.targetPath);
        detail.junction = { linkPath: entry.oldPath, targetPath: entry.targetPath };
        junctions.push({ releaseId: entry.releaseId, linkPath: entry.oldPath, targetPath: entry.targetPath });
        updateMigrationLog(db, { id: logId, detail, ok: true });
      } catch (error) {
        detail.junctionError = error?.message || String(error);
        detail.phase = 'junction_failed';
        updateMigrationLog(db, { id: logId, detail, ok: false });
        throw abortError(`建立旧路径 junction 失败：${entry.oldPath}`, { batchId, completed: moved, entry, cause: error, code: 'FLATTEN_JUNCTION_FAILED' });
      }
    }

    // X-4/F-3：同步改写 MTool gljson。
    try {
      if (changes.length) {
        const result = setMtoolChanges(changes, { fileSystem });
        detail.gljsonResult = { files: result.files.length, fields: result.applied.length };
        gljsonFilesChanged += result.files.length;
      } else {
        detail.gljsonResult = { files: 0, fields: 0 };
      }
      updateMigrationLog(db, { id: logId, detail, ok: true });
    } catch (error) {
      detail.gljsonError = error?.message || String(error);
      detail.phase = 'gljson_failed';
      updateMigrationLog(db, { id: logId, detail, ok: false });
      throw abortError(`改写 MTool 记录失败：${win32.basename(entry.oldPath)}`, { batchId, completed: moved, entry, cause: error, code: 'FLATTEN_GLJSON_FAILED' });
    }
  }

  return {
    dryRun: false,
    changed: moved.length > 0,
    batchId,
    targetRoot: targetPath,
    rootId,
    backup: backupInfo,
    mtool: mtool ? { gameLibPath: mtool.gameLibPath, scanned: mtool.records.length, errors: mtool.errors.length, gljsonFilesChanged } : null,
    moved: moved.length,
    skipped: skipped.length,
    junctions: junctions.length,
    logIds,
    report: { moved, skipped, junctions },
    plan,
  };
}

// F-5：按批次逆序回退。删除 junction → 目录移回旧位置 → 还原 DB 路径 → 还原 gljson 旧值。
// 单条失败只记录到 failures，不抛出；批次不存在才报错。
export function rollbackFlatten(db, { batchId, fileSystem = defaultFileSystem, link = defaultLink } = {}) {
  if (typeof batchId !== 'string' || !batchId.trim()) throw new FlattenError('需要一个有效的 batchId', 400, 'BATCH_ID_INVALID');
  const all = db.prepare("SELECT id,target,backup_ref AS backupRef,ok,detail FROM migration_log WHERE op='flatten' ORDER BY id").all();
  const rows = all
    .map((row) => ({ row, detail: parseDetail(row.detail) }))
    .filter((item) => item.detail.batchId === batchId.trim());
  if (!rows.length) throw new FlattenError(`找不到批次 ${batchId} 的扁平化迁移记录`, 404, 'BATCH_NOT_FOUND');
  const stamp = sqliteTimestamp(new Date());
  const failures = [];
  const restored = [];
  let junctionsRemoved = 0;
  let gljsonFilesRestored = 0;
  let gljsonFieldsRestored = 0;
  for (const { row, detail } of rows.slice().reverse()) {
    if (detail.rolledBack === true) continue;
    if (detail.moved !== true || !detail.oldPath || !detail.newPath) {
      failures.push({ logId: row.id, releaseId: detail.releaseId ?? null, error: '记录没有实际移动，跳过' });
      continue;
    }
    try {
      if (detail.junction) {
        link.remove(detail.oldPath);
        junctionsRemoved++;
      }
      if (probePath(fileSystem, detail.oldPath)) {
        failures.push({ logId: row.id, releaseId: detail.releaseId ?? null, oldPath: detail.oldPath, error: '旧路径仍被占用，跳过该条回滚' });
        continue;
      }
      if (!probePath(fileSystem, detail.newPath)) {
        failures.push({ logId: row.id, releaseId: detail.releaseId ?? null, newPath: detail.newPath, error: '新目录已不存在，无法移回' });
        continue;
      }
      fileSystem.mkdir(win32.dirname(detail.oldPath), { recursive: true });
      fileSystem.rename(detail.newPath, detail.oldPath);
    } catch (error) {
      failures.push({ logId: row.id, releaseId: detail.releaseId ?? null, error: `移动回旧位置失败：${error?.message || error}` });
      continue;
    }
    let dbRestored = false;
    if (Number.isSafeInteger(detail.releaseId) && detail.releaseId > 0) {
      try {
        const info = db.prepare('UPDATE release SET library_root_id=?, rel_path=?, updated_at=? WHERE id=?')
          .run(detail.oldRootId, detail.oldRelPath, stamp, detail.releaseId);
        dbRestored = info.changes === 1;
        if (!dbRestored) failures.push({ logId: row.id, releaseId: detail.releaseId, error: 'release 行已不存在，只还原了目录' });
      } catch (error) {
        failures.push({ logId: row.id, releaseId: detail.releaseId, error: `数据库还原失败：${error?.message || error}` });
      }
    } else {
      failures.push({ logId: row.id, error: '记录缺少 releaseId，未还原数据库路径' });
    }
    const gljson = setMtoolChanges(Array.isArray(detail.gljson) ? detail.gljson : [],
      { fileSystem, direction: 'old', continueOnError: true });
    gljsonFilesRestored += gljson.files.length;
    gljsonFieldsRestored += gljson.applied.length;
    failures.push(...gljson.failures.map((failure) => ({ logId: row.id, releaseId: detail.releaseId ?? null, ...failure })));
    detail.rolledBack = true;
    detail.rolledBackAt = stamp;
    updateMigrationLog(db, { id: row.id, detail, ok: dbRestored && gljson.failures.length === 0 });
    restored.push({
      logId: row.id, releaseId: detail.releaseId ?? null,
      oldPath: detail.oldPath, newPath: detail.newPath, dbRestored,
    });
  }
  const compensationId = restored.length ? writeMigrationLog(db, {
    op: 'flatten', target: `batch:${batchId.trim()}`, ok: failures.length === 0,
    detail: { rollbackOfBatch: batchId.trim(), restored: restored.length, failures },
  }) : null;
  return {
    batchId: batchId.trim(),
    restored: restored.length,
    junctionsRemoved,
    gljsonFilesRestored,
    gljsonFieldsRestored,
    failures,
    compensationLogId: compensationId,
    restoredItems: restored,
  };
}
