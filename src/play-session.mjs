// play-session.mjs —— 启动时长统计：进程存活检查、增量写盘、退出结算与统计
//
// 设计：
// - 启动成功拿到 pid 后开一条 play_session，每 tick 检查进程是否存活；
// - 存活期间增量写 seconds（崩溃/断电最多丢最后一个 tick）；
// - 进程退出或追踪器释放时写 end_at/seconds；下一次启动时把遗留的未结束记录
//   以已写入的 seconds 结算为 crash=1（不猜时长）；
// - 进程存活检查可注入，测试不需要真实启动进程。
export const DEFAULT_TICK_MS = 30 * 1000;
const sqlNow = "datetime('now','localtime')";

export function defaultIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error?.code === 'EPERM'; }
}

// Sessions left open by a crash/forced stop are closed with their last written
// duration; the current run cannot know when they actually ended.
export function recoverOpenSessions(db) {
  return db.prepare(`UPDATE play_session SET end_at=${sqlNow},crash=1 WHERE end_at IS NULL`).run().changes;
}

export function playStats(db) {
  const sessions = db.prepare('SELECT release_id AS releaseId,seconds,start_at AS startAt,end_at AS endAt FROM play_session').all();
  const releases = db.prepare(`SELECT r.id AS releaseId,w.id AS workId,w.display_name AS workName,w.circle,w.release_date AS releaseDate,r.rel_path AS relPath
    FROM release r JOIN work w ON w.id=r.work_id`).all();
  const tags = db.prepare('SELECT wt.work_id AS workId,t.label FROM work_tag wt JOIN tag t ON t.id=wt.tag_id').all();
  const tagsByWork = new Map();
  for (const tag of tags) {
    if (!tagsByWork.has(tag.workId)) tagsByWork.set(tag.workId, []);
    tagsByWork.get(tag.workId).push(tag.label);
  }
  const byId = new Map(releases.map((release) => [release.releaseId, release]));
  const totals = { seconds: 0, sessions: 0, running: 0 };
  const byRelease = new Map();
  const byCircle = new Map();
  const byYear = new Map();
  const byTag = new Map();
  const bump = (map, key, seconds) => {
    if (!key) return;
    map.set(key, (map.get(key) ?? 0) + seconds);
  };
  for (const session of sessions) {
    const seconds = Math.max(0, Number(session.seconds) || 0);
    totals.seconds += seconds;
    totals.sessions++;
    if (session.endAt == null) totals.running++;
    const release = byId.get(session.releaseId);
    if (!release) continue;
    const entry = byRelease.get(session.releaseId) ?? { releaseId: session.releaseId, workName: release.workName,
      relPath: release.relPath, seconds: 0, sessions: 0, lastPlayedAt: null };
    entry.seconds += seconds;
    entry.sessions++;
    if (session.startAt && (!entry.lastPlayedAt || session.startAt > entry.lastPlayedAt)) entry.lastPlayedAt = session.startAt;
    byRelease.set(session.releaseId, entry);
    bump(byCircle, release.circle, seconds);
    const year = /^(\d{4})/.exec(release.releaseDate || '')?.[1];
    bump(byYear, year, seconds);
    for (const tag of tagsByWork.get(release.workId) ?? []) bump(byTag, tag, seconds);
  }
  const sorted = (map, keyName) => [...map.entries()].sort((a, b) => b[1] - a[1])
    .map(([key, seconds]) => ({ [keyName]: key, seconds }));
  return {
    totals,
    byRelease: [...byRelease.values()].sort((a, b) => b.seconds - a.seconds),
    byCircle: sorted(byCircle, 'circle'),
    byYear: sorted(byYear, 'year'),
    byTag: sorted(byTag, 'tag'),
  };
}

export function playStatsCsv(report) {
  const csvCell = (value) => {
    const text = value === null || value === undefined ? '' : String(value);
    return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
  };
  const lines = ['kind,key,seconds,sessions'];
  lines.push(['totals', '', report.totals.seconds, report.totals.sessions].map(csvCell).join(','));
  lines.push(['running', '', '', report.totals.running].map(csvCell).join(','));
  for (const entry of report.byRelease) lines.push(['release', entry.workName, entry.seconds, entry.sessions].map(csvCell).join(','));
  for (const entry of report.byCircle) lines.push(['circle', entry.circle, entry.seconds, ''].map(csvCell).join(','));
  for (const entry of report.byYear) lines.push(['year', entry.year, entry.seconds, ''].map(csvCell).join(','));
  for (const entry of report.byTag) lines.push(['tag', entry.tag, entry.seconds, ''].map(csvCell).join(','));
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

export function createPlaySessionTracker(db, {
  isAlive = defaultIsAlive,
  tickMs = DEFAULT_TICK_MS,
  now = () => Date.now(),
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
  recover = true,
} = {}) {
  const active = new Map();
  let disposed = false;
  if (recover) recoverOpenSessions(db);

  const writeSeconds = (sessionId, seconds) => db.prepare('UPDATE play_session SET seconds=? WHERE id=?').run(seconds, sessionId);

  function finish(state, crashed) {
    if (!active.has(state.releaseId)) return;
    clearIntervalFn(state.timer);
    active.delete(state.releaseId);
    const seconds = Math.max(0, Math.round(((state.endedAt ?? now()) - state.startedAt) / 1000));
    try {
      db.prepare(`UPDATE play_session SET seconds=?,end_at=${sqlNow},crash=? WHERE id=?`).run(seconds, crashed ? 1 : 0, state.sessionId);
    } catch { /* database may be closing */ }
  }

  function tick(state) {
    if (disposed || !active.has(state.releaseId)) return;
    if (!isAlive(state.pid)) { state.endedAt = now(); finish(state, true); return; }
    const seconds = Math.max(0, Math.round((now() - state.startedAt) / 1000));
    writeSeconds(state.sessionId, seconds);
    state.seconds = seconds;
  }

  return {
    start(releaseId, pid) {
      if (disposed || !Number.isInteger(releaseId) || releaseId <= 0) return null;
      if (!Number.isInteger(pid) || pid <= 0) return null;
      if (active.has(releaseId)) return { sessionId: active.get(releaseId).sessionId, alreadyRunning: true };
      try {
        const sessionId = Number(db.prepare('INSERT INTO play_session(release_id,start_at,seconds,crash) VALUES (?,datetime(\'now\',\'localtime\'),0,0)')
          .run(releaseId).lastInsertRowid);
        const state = { sessionId, releaseId, pid, startedAt: now(), seconds: 0, timer: null, endedAt: null };
        state.timer = setIntervalFn(() => tick(state), tickMs);
        state.timer?.unref?.();
        active.set(releaseId, state);
        return { sessionId };
      } catch { return null; }
    },
    tickAll() { for (const state of [...active.values()]) tick(state); },
    running(releaseId) { return active.has(releaseId); },
    dispose() {
      disposed = true;
      for (const state of [...active.values()]) finish(state, false);
    },
  };
}

// Aggregate per-release statistics for loadState without touching session rows.
