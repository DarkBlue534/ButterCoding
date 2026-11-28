// Confirming a duplicate scope only trashes registrations. It never operates on game files.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { detectDuplicates } from './duplicate-detect.mjs';
import { ReviewError, transaction } from './review-store.mjs';
import { trashReleaseRegistrationsInTransaction } from './trash-store.mjs';

const secrets = new WeakMap();
const PREVIEW_TTL_MS = 10 * 60 * 1000;
const stale = () => new ReviewError('重复组或版本范围已变动，或确认预览已失效。请刷新后重新预览。', 409, 'DUPLICATE_KEEP_STALE');
const unavailable = (message) => new ReviewError(message, 409, 'DUPLICATE_KEEP_UNAVAILABLE');

function selection(body) {
  const { groupId, keepReleaseId } = body ?? {};
  if (typeof groupId !== 'string' || !/^[a-f\d]{64}$/.test(groupId)
      || !Number.isSafeInteger(keepReleaseId) || keepReleaseId <= 0) {
    throw new ReviewError('重复组或保留版本编号无效');
  }
  return { groupId, keepReleaseId };
}

function resolveScope(db, { groupId, keepReleaseId }, committing = false) {
  // Rebuild using precisely the same default analysis as the read-only report.
  const group = detectDuplicates(db, { includeKeepState: true }).groups.find((item) => item.groupId === groupId);
  if (!group) throw stale();
  const keep = group.keepChoices.find((item) => item.releaseId === keepReleaseId);
  if (group.keepBlockedReason || !keep) {
    if (committing) throw stale();
    throw unavailable(group.keepBlockedReason ?? '所选版本不在当前重复组的可操作范围内。');
  }
  const plan = { groupId, reason: group.reason, score: group.score, hasOverlap: group.hasOverlap, keep,
    trash: group.keepChoices.filter((item) => item.releaseId !== keepReleaseId), excluded: group.keepExcluded, filesMoved: false };
  return { plan, state: [group.works, group.keepState] };
}

// Per database connection, in-memory and process-local: tokens don't cross database
// handles or survive a server restart. Only an issued preview can provide a valid MAC.
function sign(secret, expires, { plan, state }) {
  return createHmac('sha256', secret).update(JSON.stringify(['duplicate-keep:v1', expires, plan, state])).digest();
}

export function previewDuplicateKeep(db, body) {
  const selected = selection(body);
  // A deferred read transaction snapshots all SELECTs but doesn't acquire a write lock
  // or touch library paths. This also works with a SQLite read-only connection.
  db.exec('BEGIN');
  let scope;
  try { scope = resolveScope(db, selected); }
  finally { db.exec('ROLLBACK'); }
  let secret = secrets.get(db);
  if (!secret) { secret = randomBytes(32); secrets.set(db, secret); }
  const expires = Date.now() + PREVIEW_TTL_MS;
  return { ...scope.plan, previewToken: `${expires}.${sign(secret, expires, scope).toString('hex')}` };
}

export function commitDuplicateKeep(db, body) {
  if (body?.confirm !== true) throw new ReviewError('回收未保留的版本登记前，需要明确确认', 409, 'CONFIRM_REQUIRED');
  const selected = selection(body);
  const token = typeof body.previewToken === 'string' ? /^(\d{10,15})\.([a-f\d]{64})$/.exec(body.previewToken) : null;
  const secret = secrets.get(db);
  if (!token || !secret) throw stale();
  const expires = Number(token[1]);
  if (Date.now() >= expires) throw stale();
  return transaction(db, () => {
    const scope = resolveScope(db, selected, true);
    if (Date.now() >= expires || !timingSafeEqual(sign(secret, expires, scope), Buffer.from(token[2], 'hex'))) throw stale();
    // Ignore any client-supplied deletion list; use only the server's verified scope.
    const trashed = trashReleaseRegistrationsInTransaction(db, scope.plan.trash.map((item) => item.releaseId));
    return { ok: true, ...scope.plan, trashed };
  });
}
