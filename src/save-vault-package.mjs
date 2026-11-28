// save-vault-package.mjs —— 存档仓库换机迁移包（P-5）：把某作品的存档仓库快照打成 zip
//
// 只读存档仓库 + 在 `<库根>\_存档仓库\_迁移包\` 下写 zip；不写游戏目录、不碰用户存档。
// 默认用 PowerShell Compress-Archive；测试可注入 archive({paths,targetPath})。
// zip 内包含 `migration-package.json`（schema/作品/快照清单/还原提示）与 `<workId>` 存档仓库目录。
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, win32 } from 'node:path';
import { ReviewError } from './review-store.mjs';

export const PACKAGE_SCHEMA = 'game-library/save-vault-package@1';
export const PACKAGE_DIR = '_迁移包';
export const VAULT_DIR = '_存档仓库';

const defaultFileSystem = {
  stat: (path) => lstatSync(path, { throwIfNoEntry: false }),
  mkdir: (path) => mkdirSync(path, { recursive: true }),
  writeFile: (path, text) => writeFileSync(path, text, 'utf8'),
  readFile: (path) => readFileSync(path, 'utf8'),
  readdir: (path) => readdirSync(path),
  rm: (path) => rmSync(path, { recursive: true, force: true }),
  rename: (from, to) => renameSync(from, to),
};
const driveRoot = (value) => typeof value === 'string' && /^[a-z]:[\\/]/i.test(value);
const timestamp = (now) => now.toISOString().replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '-');
const fail = (message, status, code) => { throw new ReviewError(message, status, code); };

// Default archive writer: PowerShell Compress-Archive over an explicit path list.
function powershellArchive({ paths, targetPath }) {
  return new Promise((resolve, reject) => {
    const script = '$paths = $env:GL_PATHS | ConvertFrom-Json; Compress-Archive -Path @($paths) -DestinationPath $env:GL_ZIP -Force';
    const shell = win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const child = spawn(shell, ['-NoProfile', '-NonInteractive', '-Command', script], {
      shell: false, windowsHide: true, stdio: 'ignore',
      env: { ...process.env, GL_PATHS: JSON.stringify(paths), GL_ZIP: targetPath },
    });
    child.once('error', reject);
    child.once('exit', (code) => (code === 0 ? resolve() : reject(new Error(`Compress-Archive exit ${code}`))));
  });
}

function uniqueTarget(fileSystem, basePath) {
  let target = basePath;
  for (let index = 2; index < 100; index += 1) {
    const stat = fileSystem.stat(target);
    if (!stat) return target;
    target = basePath.replace(/\.zip$/i, `-${index}.zip`);
  }
  fail('迁移包目标名冲突过多，请稍后重试', 409, 'SAVE_PACKAGE_EXISTS');
}

export async function exportSaveVaultPackage(db, { releaseId, now = new Date(), archive = powershellArchive, fileSystem = defaultFileSystem } = {}) {
  if (!Number.isSafeInteger(releaseId) || releaseId <= 0) fail('版本编号无效', 400, 'SAVE_INVALID_ID');
  const release = db.prepare(`SELECT r.id AS releaseId,w.id AS workId,w.display_name AS workName,w.rj_code AS rj,
      w.title_jp AS titleJp,r.rel_path AS relPath,lr.path AS root
    FROM release r JOIN work w ON w.id=r.work_id JOIN library_root lr ON lr.id=r.library_root_id
    WHERE r.id=?`).get(releaseId);
  if (!release) fail('版本不存在或已变动，请刷新列表', 404, 'SAVE_RELEASE_NOT_FOUND');
  if (!driveRoot(release.root)) fail('存档仓库迁移包只支持盘符绝对库根', 409, 'SAVE_ROOT_UNSUPPORTED');
  const workId = String(release.workId);
  const vaultRoot = join(release.root, VAULT_DIR, workId);
  const vaultStat = fileSystem.stat(vaultRoot);
  if (!vaultStat || !vaultStat.isDirectory()) fail('该作品还没有存档仓库快照，先备份存档再导出迁移包', 409, 'SAVE_VAULT_EMPTY');
  const snapshots = db.prepare('SELECT id,root_path AS rootPath FROM save_snapshot WHERE release_id=? ORDER BY id').all(releaseId)
    .filter((snapshot) => {
      const stat = fileSystem.stat(join(release.root, snapshot.rootPath));
      return Boolean(stat && stat.isDirectory());
    });
  if (!snapshots.length) fail('存档仓库里没有可导出的快照目录', 409, 'SAVE_VAULT_EMPTY');

  const packageRoot = join(release.root, VAULT_DIR, PACKAGE_DIR);
  try { fileSystem.mkdir(packageRoot); }
  catch { fail('无法创建迁移包目录；请检查库根写入权限', 409, 'SAVE_PACKAGE_FAILED'); }
  const targetPath = uniqueTarget(fileSystem, join(packageRoot, `work-${workId}-${timestamp(now)}.zip`));
  const tempDir = join(packageRoot, `.tmp-${process.pid}-${createHash('sha1').update(`${now.getTime()}`).digest('hex').slice(0, 8)}`);
  try { fileSystem.mkdir(tempDir); }
  catch { fail('无法创建迁移包临时目录', 409, 'SAVE_PACKAGE_FAILED'); }
  const metaPath = join(tempDir, 'migration-package.json');
  const meta = {
    schema: PACKAGE_SCHEMA,
    generatedAt: now.toISOString(),
    release: {
      releaseId: release.releaseId, workId: release.workId, workName: release.workName,
      rj: release.rj, titleJp: release.titleJp, relPath: release.relPath, libraryRoot: release.root,
    },
    vaultDirectory: workId,
    snapshots: snapshots.map((snapshot) => ({ snapshotId: snapshot.id, rootPath: snapshot.rootPath })),
    restoreHint: `解压后把 ${workId} 目录放回「新库根\\${VAULT_DIR}\\」，再用面板的存档仓库「还原」功能按快照还原。`,
    tool: 'game-library-platform',
  };
  try {
    fileSystem.writeFile(metaPath, JSON.stringify(meta, null, 2));
    await archive({ paths: [vaultRoot, metaPath], targetPath, metaPath });
    const stat = fileSystem.stat(targetPath);
    if (!stat || !stat.isFile()) fail('迁移包没有生成成功', 500, 'SAVE_PACKAGE_FAILED');
    try { fileSystem.rm(tempDir); } catch { /* best effort */ }
    return { zipPath: targetPath, bytes: stat.size, paths: [vaultRoot], packageRoot, meta, snapshots };
  } catch (error) {
    try { fileSystem.rm(tempDir); } catch { /* best effort */ }
    try { const stat = fileSystem.stat(targetPath); if (stat) fileSystem.rm(targetPath); } catch { /* best effort */ }
    if (error instanceof ReviewError) throw error;
    fail(`打包失败：${error?.message || error}`, 500, 'SAVE_PACKAGE_FAILED');
  }
  throw new Error('unreachable');
}

// List previously exported migration packages for a release's work (read-only).
export function listSaveVaultPackages(db, { releaseId, fileSystem = defaultFileSystem } = {}) {
  if (!Number.isSafeInteger(releaseId) || releaseId <= 0) fail('版本编号无效', 400, 'SAVE_INVALID_ID');
  const release = db.prepare(`SELECT w.id AS workId, lr.path AS root
    FROM release r JOIN work w ON w.id=r.work_id JOIN library_root lr ON lr.id=r.library_root_id WHERE r.id=?`).get(releaseId);
  if (!release) fail('版本不存在或已变动，请刷新列表', 404, 'SAVE_RELEASE_NOT_FOUND');
  if (!driveRoot(release.root)) fail('存档仓库迁移包只支持盘符绝对库根', 409, 'SAVE_ROOT_UNSUPPORTED');
  const packageRoot = join(release.root, VAULT_DIR, PACKAGE_DIR);
  let names = [];
  try { names = fileSystem.readdir(packageRoot); } catch { return []; }
  return names
    .filter((name) => /\.zip$/i.test(name))
    .map((name) => {
      const path = join(packageRoot, name);
      const stat = fileSystem.stat(path);
      return stat && stat.isFile() ? { name, path, bytes: stat.size, mtime: stat.mtime?.toISOString?.() ?? null } : null;
    })
    .filter(Boolean)
    .sort((a, b) => (a.name < b.name ? 1 : -1));
}

export default { exportSaveVaultPackage, listSaveVaultPackages, PACKAGE_SCHEMA, PACKAGE_DIR };
