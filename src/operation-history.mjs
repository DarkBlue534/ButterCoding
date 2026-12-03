// operation-history.mjs —— 数据迁移的统一只读历史查询。
// migration_log 的 op 有 CHECK 约束，新操作写 transfer_log / merge_log；
// 这里只做联合展示，不修改任何日志表。
const json = (value) => {
  if (!value) return null;
  try { return JSON.parse(value); } catch { return null; }
};

function migrationItems(db, limit) {
  return db.prepare(`SELECT id,op,target,from_path AS fromPath,to_path AS toPath,
      backup_ref AS backupRef,ok,detail,created_at AS createdAt
    FROM migration_log ORDER BY id DESC LIMIT ?`).all(limit).map((row) => ({
    kind: 'migration', id: row.id, op: row.op, label: row.op,
    target: row.target, fromPath: row.fromPath, toPath: row.toPath,
    backupRef: row.backupRef, ok: Boolean(row.ok), detail: json(row.detail),
    createdAt: row.createdAt,
  }));
}

function transferItems(db, limit) {
  return db.prepare(`SELECT id,batch_id AS batchId,work_id AS workId,source_release_id AS sourceReleaseId,
      target_release_id AS targetReleaseId,source_root AS sourceRoot,target_root AS targetRoot,
      old_rel AS oldRel,new_rel AS newRel,mode,verified,source_deleted AS sourceDeleted,status,detail,
      created_at AS createdAt FROM transfer_log ORDER BY id DESC LIMIT ?`).all(limit).map((row) => ({
    kind: 'transfer', id: row.id, op: 'transfer', label: row.mode === 'move' ? '转移' : '复制',
    ...row, verified: Boolean(row.verified), sourceDeleted: Boolean(row.sourceDeleted),
    ok: row.status === 'done', detail: json(row.detail),
  }));
}

function mergeItems(db, limit) {
  return db.prepare(`SELECT id,merge_id AS mergeId,source_kind AS sourceKind,source_ref AS sourceRef,
      target_work_id AS targetWorkId,mapping_json AS mappingJson,field_json AS fieldJson,status,
      undone_at AS undoneAt,created_at AS createdAt FROM merge_log ORDER BY id DESC LIMIT ?`).all(limit)
    .map((row) => ({
      kind: 'merge', id: row.id, op: 'merge', label: '合并', mergeId: row.mergeId,
    target: `work:${row.targetWorkId}`, ok: row.status === 'done' && !row.undoneAt,
    mapping: json(row.mappingJson), fields: json(row.fieldJson), createdAt: row.createdAt,
  }));
}

export function listOperations(db, { limit = 100 } = {}) {
  const size = Number.isSafeInteger(limit) && limit > 0 ? Math.min(limit, 500) : 100;
  const items = [...migrationItems(db, size), ...transferItems(db, size), ...mergeItems(db, size)];
  return items.sort((left, right) => String(right.createdAt || '').localeCompare(String(left.createdAt || ''))
    || right.id - left.id).slice(0, size);
}
