// review-health.mjs —— 只读健康检查（体检报告）
//
// 约束：
// - 只读数据库里已经登记过的路径，不做递归遍历，不移动/修改任何文件；
// - 文件系统通过 `fileSystem.stat` 注入，测试可完全 mock；
// - 判定结果分 error / warning / info：目录与启动文件缺失是 error，存档/翻译资源
//   不存在是 warning（有些游戏还没运行过），命名规范与 ASCII junction 是 info。
import { lstatSync, readFileSync } from 'node:fs';
import { win32 } from 'node:path';

// 需要纯 ASCII 路径启动的引擎（与 review-launch 的 junction 逻辑一致）。
const ASCII_ENGINES = new Map(JSON.parse(readFileSync(new URL('../engines.json', import.meta.url), 'utf8'))
  .rules.map((rule) => [rule.id, Boolean(rule.launch?.needsAsciiPath)]));

const RESERVED = /^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])$/i;
const safePart = (part) => Boolean(part) && !/[<>:"/\\|?*\x00-\x1f]|[. ]$/.test(part)
  && !RESERVED.test(part.split('.')[0].trimEnd());
const nonAscii = (value) => /[^\x00-\x7f]/.test(value);
const statOf = (fileSystem, path) => {
  try { return fileSystem.stat(path); } catch { return null; }
};

const genericExternalSave = (absolute) => /\\AppData\\(?:Roaming|LocalLow)\\[^\\]+\\Game$/i.test(String(absolute || ''))
  || /\\AppData\\(?:Roaming|LocalLow)\\Game$/i.test(String(absolute || ''));
const drivePath = (value) => {
  if (typeof value !== 'string' || !/^[a-z]:[\\/]/i.test(value)) return null;
  const volume = value[0].toUpperCase() + ':\\';
  const tail = value.slice(3).replace(/[\\/]+$/, '');
  const segments = value.length === 3 ? [] : tail.split(/[\\/]/);
  return segments.every(safePart) ? { volume, segments } : null;
};
function relativePath(value) {
  if (typeof value !== 'string' || !value || win32.isAbsolute(value)) return null;
  const segments = value.split(/[\\/]/);
  return segments.every(safePart) ? segments : null;
}
// `%USERPROFILE%` / `%APPDATA%` 等；未知变量返回 missing 供体检报告说明。
function expandEnvironment(value, env = process.env) {
  let missing = '';
  const expanded = value.replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (_, name) => {
    const found = env[name];
    if (typeof found !== 'string' || !found) { missing = missing || name; return ''; }
    return found;
  });
  return { expanded, missing };
}

function groupByRelease(rows) {
  const grouped = new Map();
  for (const row of rows) {
    if (!grouped.has(row.releaseId)) grouped.set(row.releaseId, []);
    grouped.get(row.releaseId).push(row);
  }
  return grouped;
}

export function healthReport(db, { fileSystem = { stat: lstatSync } } = {}) {
  const releases = db.prepare(`SELECT r.id AS releaseId, r.rel_path AS relPath, r.exe_rel AS exeRel, r.engine,
      w.display_name AS workName, w.rj_code AS rj, w.cover_path AS coverPath, w.cover_source AS coverSource,
      lr.path AS root, lr.mode AS rootMode, ts.label AS translationStatus
    FROM release r JOIN work w ON w.id=r.work_id JOIN library_root lr ON lr.id=r.library_root_id
    LEFT JOIN ts_option ts ON ts.id=r.translation_status_id
    ORDER BY r.id`).all();
  const translations = groupByRelease(db.prepare(
    'SELECT release_id AS releaseId,rel_path AS relPath FROM translation ORDER BY release_id,id').all());
  const saves = groupByRelease(db.prepare(
    'SELECT release_id AS releaseId,kind,path FROM save_location ORDER BY release_id,id').all());
  const snapshots = groupByRelease(db.prepare(
    'SELECT release_id AS releaseId,root_path AS rootPath FROM save_snapshot ORDER BY release_id,id').all());
  const items = [];
  const bySeverity = { error: 0, warning: 0, info: 0 };
  for (const release of releases) {
    const issues = [];
    const add = (code, severity, message) => { issues.push({ code, severity, message }); };
    const root = release.rootMode === 'absolute' ? drivePath(release.root) : null;
    const releaseSegments = relativePath(release.relPath);
    const rootAbsolute = root ? win32.join(root.volume, ...root.segments) : null;
    const rootStat = rootAbsolute ? statOf(fileSystem, rootAbsolute) : null;
    const rootOnline = Boolean(rootStat && !rootStat.isSymbolicLink() && rootStat.isDirectory());
    let releaseDir = null;
    let directoryUsable = false;
    if (!root) {
      add('RELEASE_PATH_INVALID', 'error', '库根不是合法的 Windows 盘符绝对路径，无法检查版本目录。');
    } else if (!rootOnline) {
      // R-5：库根整个离线时，逐版本报“目录缺失”只会制造噪音，单独给一条根级提示。
      add('ROOT_OFFLINE', 'error', '库根不存在或不是普通目录：可能移动硬盘离线、盘符变化或目录被改名；插回后可重新检查。');
    } else if (!releaseSegments) {
      add('RELEASE_PATH_INVALID', 'error', '版本相对路径不合法（含 ..、非法字符或为绝对路径）。');
    } else {
      releaseDir = win32.join(root.volume, ...root.segments, ...releaseSegments);
      const stat = statOf(fileSystem, releaseDir);
      if (!stat) {
        add('RELEASE_DIR_MISSING', 'error', '版本目录不存在：可能移动过盘、库根离线或目录已删除。');
      } else if (stat.isSymbolicLink() || !stat.isDirectory()) {
        add('RELEASE_DIR_NOT_DIRECTORY', 'error', '版本路径不是普通目录：疑似链接/重定向或被同名文件占用。');
      } else {
        directoryUsable = true;
      }
    }
    if (!release.exeRel) {
      add('LAUNCH_FILE_MISSING', 'error', '版本没有登记启动文件（exe/批处理/快捷方式）。');
    } else {
      const exeSegments = relativePath(release.exeRel);
      if (!exeSegments) {
        add('LAUNCH_FILE_MISSING', 'error', '登记的启动文件路径不合法，已无法启动。');
      } else if (directoryUsable) {
        const stat = statOf(fileSystem, win32.join(releaseDir, ...exeSegments));
        if (!stat || stat.isSymbolicLink() || !stat.isFile()) {
          add('LAUNCH_FILE_MISSING', 'error', '登记的启动文件不存在或不是普通文件。');
        }
      }
    }
    if (directoryUsable) {
      for (const entry of translations.get(release.releaseId) ?? []) {
        const segments = relativePath(entry.relPath);
        if (!segments) add('TRANSLATION_RESOURCE_MISSING', 'warning', `翻译资源路径不合法：${entry.relPath}`);
        else if (!statOf(fileSystem, win32.join(releaseDir, ...segments))) {
          add('TRANSLATION_RESOURCE_MISSING', 'warning', `翻译资源不存在：${entry.relPath}`);
        }
      }
      for (const save of saves.get(release.releaseId) ?? []) {
        if (save.kind === 'in_game') {
          const segments = relativePath(save.path);
          if (!segments) add('SAVE_PATH_INVALID', 'warning', `游戏目录内存档路径不合法：${save.path}`);
          else if (!statOf(fileSystem, win32.join(releaseDir, ...segments))) {
            add('SAVE_PATH_MISSING', 'warning', `游戏目录内存档目录不存在：${save.path}`);
          }
          continue;
        }
        // external：展开环境变量后按盘符绝对路径检查，允许位于库根之外。
        const { expanded, missing } = expandEnvironment(save.path);
        if (missing) {
          add('SAVE_PATH_UNRESOLVED', 'warning', `外部存档路径无法展开环境变量 %${missing}%：${save.path}`);
          continue;
        }
        const absolute = drivePath(expanded);
        if (!absolute) {
          add('SAVE_PATH_INVALID', 'warning', `外部存档路径不是合法的盘符绝对路径：${save.path}`);
          continue;
        }
        const stat = statOf(fileSystem, win32.join(absolute.volume, ...absolute.segments));
        if (!stat) {
          if (genericExternalSave(expanded)) {
            add('SAVE_PATH_SUSPECT', 'warning', `外部存档路径是通用目录名（${save.path}），可能为扫描误报；建议人工确认后清理。`);
          } else add('SAVE_PATH_MISSING', 'warning', `外部存档目录不存在：${save.path}`);
        } else if (!stat.isDirectory()) add('SAVE_PATH_NOT_DIRECTORY', 'warning', `外部存档路径不是目录：${save.path}`);
      }
      const seenSavePaths = new Map();
      for (const save of saves.get(release.releaseId) ?? []) {
        const key = `${save.kind}|${String(save.path).replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()}`;
        seenSavePaths.set(key, (seenSavePaths.get(key) ?? 0) + 1);
      }
      for (const [key, count] of seenSavePaths) {
        if (count > 1) add('SAVE_LOCATION_DUPLICATE', 'warning', `同一种类/路径的存档位置重复登记 ${count} 次：${key.split('|')[1]}`);
      }
    }
    if (release.translationStatus && release.translationStatus !== '生肉' && !(translations.get(release.releaseId) ?? []).length) {
      add('TRANSLATION_STATUS_WITHOUT_RESOURCE', 'warning', `翻译状态是「${release.translationStatus}」，但没有登记任何翻译资源。`);
    }
    if (release.coverPath) {
      const coverSegments = relativePath(release.coverPath);
      if (!coverSegments || !rootAbsolute) {
        add('COVER_FILE_MISSING', 'warning', `封面路径记录不合法：${release.coverPath}`);
      } else if (!statOf(fileSystem, win32.join(rootAbsolute, ...coverSegments))) {
        add('COVER_FILE_MISSING', 'warning', `封面文件不存在：${release.coverPath}`);
      }
    }
    if (release.coverSource === 'custom' && !release.coverPath) {
      add('COVER_SOURCE_INVALID', 'warning', '作品标记为自定义封面，但没有封面路径记录。');
    }
    for (const snapshot of snapshots.get(release.releaseId) ?? []) {
      const vaultSegments = relativePath(snapshot.rootPath);
      if (!vaultSegments || !rootAbsolute) {
        add('SAVE_SNAPSHOT_MISSING', 'warning', `存档仓库路径记录不合法：${snapshot.rootPath}`);
        continue;
      }
      const vaultStat = statOf(fileSystem, win32.join(rootAbsolute, ...vaultSegments));
      if (!vaultStat || !vaultStat.isDirectory()) {
        add('SAVE_SNAPSHOT_MISSING', 'warning', `存档仓库快照目录不存在：${snapshot.rootPath}`);
      }
    }
    if (release.rj && release.relPath) {
      const base = win32.basename(release.relPath);
      if (!base.toLowerCase().startsWith(`${String(release.rj).toLowerCase()}_`)) {
        add('NAMING_RJ_MISMATCH', 'info', `目录名与 RJ 不一致：建议以 ${release.rj}_ 开头（只提示，不改磁盘）。`);
      }
    }
    if (releaseDir && ASCII_ENGINES.get(release.engine) && nonAscii(releaseDir)) {
      add('ASCII_JUNCTION_REQUIRED', 'info', '该引擎要求纯 ASCII 路径，启动时会自动创建 junction。');
    }
    if (!issues.length) continue;
    for (const issue of issues) bySeverity[issue.severity]++;
    items.push({ releaseId: release.releaseId, workName: release.workName, relPath: release.relPath, issues });
  }
  const issues = items.reduce((total, item) => total + item.issues.length, 0);
  return {
    generatedAt: new Date().toISOString(),
    counts: { releases: releases.length, issues, bySeverity },
    items,
  };
}

const csvCell = (value) => {
  const text = value === null || value === undefined ? '' : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};
// Excel 友好：UTF-8 BOM + CRLF + 固定列顺序。
export function healthCsv(report) {
  const lines = ['releaseId,workName,relPath,code,severity,message'];
  for (const item of report?.items ?? []) {
    for (const issue of item.issues ?? []) {
      lines.push([item.releaseId, item.workName, item.relPath, issue.code, issue.severity, issue.message].map(csvCell).join(','));
    }
  }
  return '\uFEFF' + lines.join('\r\n') + '\r\n';
}
