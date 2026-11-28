// translation-launch.mjs —— 翻译资源的启动挂载计划（MTool / BepInEx / AutoTranslator / 本地汉化）
//
// 设计：
// - 只读检测：translation 表（入库时已识别）+ 游戏目录里的 MTool 启动批处理 / Patch and Run / Loader；
// - 偏好存 translation_preference：auto=按检测自动选，off=不加载翻译，manual=用户指定资源/入口；
// - 启动时只接受版本目录内、非链接的普通文件；不运行浏览器传入的任意路径。
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { win32 } from 'node:path';
import { ReviewError, launchKindOf, transaction } from './review-store.mjs';

const err = (message, status, code, extra = {}) => { throw new ReviewError(message, status, code, extra); };
const safeRel = (value) => {
  if (typeof value !== 'string' || !value || win32.isAbsolute(value)) return null;
  const parts = value.split(/[\\/]/);
  return parts.every((part) => part && part !== '.' && part !== '..' && !/[<>:"/\\|?*\x00-\x1f]/.test(part)) ? parts.join('\\') : null;
};
const canon = (value) => win32.normalize(String(value ?? '')).replace(/\\+$/, '').toLowerCase();
const MToolBatch = /^(?:与工具一同启动|MTool启动|启动MTool|start[ _-]?mtool)\.(?:bat|cmd)$/i;
const PatchRun = /patch.*run|run.*patch/i;

export const defaultFileSystem = {
  lstat: (path) => lstatSync(path),
  readFile: (path, encoding) => readFileSync(path, encoding),
  readdir: (path) => readdirSync(path, { withFileTypes: true }),
};

function releaseRow(db, releaseId) {
  if (!Number.isSafeInteger(releaseId) || releaseId <= 0) err('版本编号无效', 400, 'TRANSLATION_INVALID_ID');
  const row = db.prepare(`SELECT r.id AS releaseId,r.rel_path AS relPath,r.exe_rel AS exe,r.engine,r.platform,
      lr.path AS root,lr.mode AS rootMode
    FROM release r JOIN library_root lr ON lr.id=r.library_root_id WHERE r.id=?`).get(releaseId);
  if (!row) err('版本不存在或已变动', 404, 'TRANSLATION_RELEASE_NOT_FOUND');
  if (row.rootMode !== 'absolute') err('当前仅支持盘符绝对库根', 409, 'TRANSLATION_ROOT_UNSUPPORTED');
  return { ...row, dirAbs: win32.join(row.root, row.relPath) };
}

function fileAt(dir, rel, fsx) {
  const safe = safeRel(rel);
  if (!safe) return null;
  const abs = win32.join(dir, safe);
  try {
    const stat = fsx.lstat(abs);
    if (!stat.isFile() || stat.isSymbolicLink()) return null;
    return { rel: safe, abs, size: Number(stat.size) };
  } catch { return null; }
}

function topLaunchFiles(release, fsx) {
  let entries = [];
  try { entries = fsx.readdir(release.dirAbs); } catch { return []; }
  const files = [];
  for (const entry of entries) {
    if (!entry.isFile() || entry.isSymbolicLink()) continue;
    const kind = launchKindOf(entry.name);
    if (!kind) continue;
    files.push({ rel: entry.name, kind, name: entry.name });
  }
  return files;
}

function resources(release, db, fsx) {
  const rows = db.prepare('SELECT id,kind,rel_path AS relPath,note FROM translation WHERE release_id=? ORDER BY id').all(release.releaseId);
  return rows.map((row) => {
    const safe = safeRel(row.relPath);
    const abs = safe ? win32.join(release.dirAbs, safe) : null;
    let exists = false;
    let isDirectory = false;
    let loadedFile = null;
    if (abs) {
      try {
        const stat = fsx.lstat(abs);
        exists = !stat.isSymbolicLink() && (stat.isFile() || stat.isDirectory());
        isDirectory = stat.isDirectory();
      } catch { /* missing */ }
    }
    if (exists && !isDirectory && row.kind === 'mtool_dir' && row.relPath === 'lastLoadedTrsFile') {
      try {
        const content = fsx.readFile(abs, 'utf8').trim();
        if (/\.(?:json|trs)$/i.test(content)) loadedFile = content;
      } catch { /* ignore */ }
    }
    return { id: row.id, kind: row.kind, path: row.relPath, note: row.note ?? null, exists, isDirectory, loadedFile };
  });
}

export function translationPlan(db, { releaseId, fileSystem = defaultFileSystem } = {}) {
  const release = releaseRow(db, releaseId);
  const fsx = fileSystem;
  const list = resources(release, db, fsx);
  const launchFiles = topLaunchFiles(release, fsx);
  const mtoolBatch = launchFiles.find((entry) => entry.kind === 'cmd' && MToolBatch.test(entry.rel));
  const patchRun = launchFiles.find((entry) => (entry.kind === 'lnk' || entry.kind === 'exe' || entry.kind === 'cmd') && PatchRun.test(entry.name));
  const loaderExe = launchFiles.find((entry) => entry.kind === 'exe' && /^(?:loader|launcher|translat(?:or|ion)|汉化启动)\.exe$/i.test(entry.name));
  const chosen = fileAt(release.dirAbs, release.exe, fsx);
  const chosenRel = chosen?.rel ?? safeRel(release.exe);
  const mtool = list.some((entry) => entry.kind === 'mtool_dir');
  const loader = list.some((entry) => entry.kind === 'loader');
  let recommended = null;
  if (mtool && mtoolBatch) {
    recommended = { mode: 'mtool', launcherRel: mtoolBatch.rel, kind: mtoolBatch.kind,
      label: '通过 MTool「与工具一同启动」加载翻译', confidence: 'high' };
  } else if (loader && patchRun) {
    recommended = { mode: 'loader', launcherRel: patchRun.rel, kind: patchRun.kind,
      label: '通过补丁启动入口（Patch and Run）加载汉化', confidence: 'high' };
  } else if (loader && loaderExe) {
    recommended = { mode: 'loader', launcherRel: loaderExe.rel, kind: loaderExe.kind,
      label: '通过汉化 Loader 启动', confidence: 'medium' };
  } else if (loader && chosenRel) {
    recommended = { mode: 'loader', launcherRel: chosenRel, kind: launchKindOf(chosenRel),
      label: 'BepInEx/AutoTranslator 会随游戏自动加载', confidence: 'medium' };
  } else if (mtool && chosenRel) {
    recommended = { mode: 'mtool', launcherRel: chosenRel, kind: launchKindOf(chosenRel),
      label: '已登记 MTool 翻译，但未找到「与工具一同启动」批处理；将按普通启动', confidence: 'low' };
  } else if (chosenRel) {
    recommended = { mode: 'none', launcherRel: chosenRel, kind: launchKindOf(chosenRel), label: '未检测到可自动加载的翻译', confidence: 'low' };
  }
  const preference = db.prepare(`SELECT mode,translation_id AS translationId,launcher_rel AS launcherRel
    FROM translation_preference WHERE release_id=?`).get(release.releaseId) ?? { mode: 'auto', translationId: null, launcherRel: null };
  const candidates = [
    ...(mtoolBatch ? [{ rel: mtoolBatch.rel, kind: mtoolBatch.kind, label: `MTool：${mtoolBatch.rel}`, type: 'mtool' }] : []),
    ...(patchRun ? [{ rel: patchRun.rel, kind: patchRun.kind, label: `补丁入口：${patchRun.rel}`, type: 'patch' }] : []),
    ...(loaderExe ? [{ rel: loaderExe.rel, kind: loaderExe.kind, label: `Loader：${loaderExe.rel}`, type: 'loader' }] : []),
    ...launchFiles.filter((entry) => !mtoolBatch || entry.rel !== mtoolBatch.rel)
      .filter((entry) => !patchRun || entry.rel !== patchRun.rel)
      .filter((entry) => !loaderExe || entry.rel !== loaderExe.rel)
      .map((entry) => ({ rel: entry.rel, kind: entry.kind, label: `${entry.rel}`, type: 'game' })),
  ];
  return { releaseId: release.releaseId, engine: release.engine, chosenRel, resources: list, candidates, recommended, preference };
}

export function setTranslationPreference(db, { releaseId, mode, translationId = null, launcherRel = null, fileSystem = defaultFileSystem } = {}) {
  const release = releaseRow(db, releaseId);
  if (!['auto', 'off', 'manual'].includes(mode)) err('翻译加载模式无效', 400, 'TRANSLATION_MODE_INVALID');
  if (translationId != null) {
    if (!Number.isSafeInteger(translationId) || translationId <= 0) err('翻译资源编号无效', 400, 'TRANSLATION_INVALID_ID');
    const row = db.prepare('SELECT id FROM translation WHERE id=? AND release_id=?').get(translationId, release.releaseId);
    if (!row) err('翻译资源不属于该版本', 400, 'TRANSLATION_RESOURCE_INVALID');
  }
  let launcher = null;
  if (launcherRel != null && launcherRel !== '') {
    launcher = safeRel(launcherRel);
    if (!launcher || !launchKindOf(launcher)) err('翻译启动入口必须是版本目录内的 exe/bat/cmd/lnk', 400, 'TRANSLATION_LAUNCHER_INVALID');
    if (!fileAt(release.dirAbs, launcher, fileSystem)) err('翻译启动入口不存在或不是普通文件', 409, 'TRANSLATION_LAUNCHER_MISSING');
  }
  if (mode === 'manual' && !launcher && translationId == null) err('手动模式需要选择翻译资源或启动入口', 400, 'TRANSLATION_MANUAL_EMPTY');
  transaction(db, () => {
    db.prepare(`INSERT INTO translation_preference(release_id,mode,translation_id,launcher_rel,updated_at)
      VALUES (?,?,?,?,datetime('now','localtime'))
      ON CONFLICT(release_id) DO UPDATE SET mode=excluded.mode,translation_id=excluded.translation_id,
        launcher_rel=excluded.launcher_rel,updated_at=excluded.updated_at`)
      .run(release.releaseId, mode, translationId, launcher);
    db.prepare(`INSERT INTO edit_history(target,target_id,field,old_value,new_value) VALUES ('release',?,'translation_preference',NULL,?)`)
      .run(release.releaseId, JSON.stringify({ mode, translationId, launcherRel: launcher }));
  });
  return translationPlan(db, { releaseId: release.releaseId, fileSystem });
}

// Resolve the actual launch file for a release. Returns null when preference is off.
export function effectiveLaunch(db, releaseId, { fileSystem = defaultFileSystem } = {}) {
  const plan = translationPlan(db, { releaseId, fileSystem });
  const pref = plan.preference;
  if (pref.mode === 'off') return { plan, relPath: null, kind: null, source: 'off', reason: '用户选择不加载翻译' };
  if (pref.mode === 'manual') {
    const rel = pref.launcherRel ?? plan.recommended?.launcherRel ?? plan.chosenRel;
    if (!rel) return { plan, relPath: null, kind: null, source: 'manual', reason: '手动模式没有可用入口' };
    return { plan, relPath: rel, kind: launchKindOf(rel), source: 'manual', reason: '使用手动翻译入口' };
  }
  if (plan.recommended && plan.recommended.mode !== 'none') {
    return { plan, relPath: plan.recommended.launcherRel, kind: plan.recommended.kind, source: plan.recommended.mode, reason: plan.recommended.label };
  }
  return { plan, relPath: plan.chosenRel, kind: plan.chosenRel ? launchKindOf(plan.chosenRel) : null, source: 'game', reason: '普通启动' };
}

export { canon };
