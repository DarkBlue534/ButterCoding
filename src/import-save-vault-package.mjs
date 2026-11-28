// import-save-vault-package.mjs —— P-5 存档仓库换机迁移包导入
// 用法: node src/import-save-vault-package.mjs --db <独立.db> --zip <迁移包.zip> --release-id <目标版本> [--execute]
//
// 迁移包由 exportSaveVaultPackage 生成：migration-package.json + <workId>/<时间戳>/manifest.json。
// 导入到另一台机器时，按目标版本的 save_location（kind + pathTemplate）重新映射位置，
// 重写 manifest 的 originalAbs / libraryRoot / saveLocationId，再登记 save_snapshot；
// 之后即可用现有的存档还原功能恢复。默认 dry-run，--execute 前先备份数据库。
import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, win32 } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { backupLibrary } from './backup.mjs';
import { PACKAGE_SCHEMA, VAULT_DIR } from './save-vault-package.mjs';
import { ReviewError, openLibrary, transaction } from './review-store.mjs';

const fail = (message, code = 'SAVE_PACKAGE_IMPORT_FAILED', status = 400) => { throw new ReviewError(message, status, code); };
const canon = (value) => win32.normalize(String(value ?? '')).replace(/\\+$/, '').toLowerCase();
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));

function powershellExtract(zipPath, destination) {
  return new Promise((resolvePromise, reject) => {
    const shell = win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const script = 'Expand-Archive -LiteralPath $env:GL_ZIP -DestinationPath $env:GL_DEST -Force';
    const child = spawn(shell, ['-NoProfile', '-NonInteractive', '-Command', script], {
      shell: false, windowsHide: true, stdio: 'ignore',
      env: { ...process.env, GL_ZIP: zipPath, GL_DEST: destination },
    });
    child.once('error', reject);
    child.once('exit', (code) => (code === 0 ? resolvePromise() : reject(new Error(`Expand-Archive exit ${code}`))));
  });
}

function findPackageRoot(dir) {
  const direct = join(dir, 'migration-package.json');
  if (existsSync(direct)) return dir;
  let entries = [];
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return null; }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const found = findPackageRoot(join(dir, entry.name));
    if (found) return found;
  }
  return null;
}

function expandTemplate(value, env = process.env) {
  let missing = '';
  const expanded = String(value).replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (_, name) => {
    const found = env[name];
    if (typeof found !== 'string' || !found) { missing = missing || name; return ''; }
    return found;
  });
  return { expanded, missing };
}

function targetAbs(entry, releaseRoot, env) {
  if (entry.kind === 'in_game') return win32.join(releaseRoot, entry.pathTemplate.replace(/\//g, '\\'));
  const { expanded, missing } = expandTemplate(entry.pathTemplate, env);
  if (missing) return null;
  return win32.normalize(expanded.replace(/\//g, '\\'));
}

function releaseRow(db, releaseId) {
  if (!Number.isSafeInteger(releaseId) || releaseId <= 0) fail('目标版本编号无效', 'SAVE_PACKAGE_INVALID_ID');
  const row = db.prepare(`SELECT r.id AS releaseId,r.work_id AS workId,r.rel_path AS relPath,
      w.display_name AS workName,w.rj_code AS rj,w.title_jp AS titleJp,
      lr.id AS rootId,lr.path AS root,lr.mode AS rootMode
    FROM release r JOIN work w ON w.id=r.work_id JOIN library_root lr ON lr.id=r.library_root_id
    WHERE r.id=?`).get(releaseId);
  if (!row) fail('目标版本不存在或已变动', 'SAVE_PACKAGE_RELEASE_NOT_FOUND', 404);
  if (row.rootMode !== 'absolute') fail('目标库根不是盘符绝对路径，无法导入迁移包', 'SAVE_PACKAGE_ROOT_UNSUPPORTED', 409);
  return { ...row, releaseRoot: win32.join(row.root, row.relPath) };
}

function readSnapshots(packageRoot, meta, targetWorkId) {
  const workDir = join(packageRoot, String(meta.vaultDirectory ?? meta.release?.workId ?? ''));
  if (!existsSync(workDir)) fail('迁移包里找不到存档仓库目录', 'SAVE_PACKAGE_NO_VAULT', 409);
  const entries = readdirSync(workDir, { withFileTypes: true }).filter((entry) => entry.isDirectory());
  if (!entries.length) fail('迁移包里没有快照目录', 'SAVE_PACKAGE_EMPTY', 409);
  return entries.map((entry) => {
    const dir = join(workDir, entry.name);
    const manifestPath = join(dir, 'manifest.json');
    if (!existsSync(manifestPath)) fail(`快照 ${entry.name} 缺少 manifest.json`, 'SAVE_PACKAGE_MANIFEST_MISSING', 409);
    const manifest = readJson(manifestPath);
    if (!Array.isArray(manifest.entries)) fail(`快照 ${entry.name} 的 manifest 结构无效`, 'SAVE_PACKAGE_MANIFEST_INVALID', 409);
    return { sourceDir: dir, sourceName: entry.name, manifest, targetName: entry.name, manifestPath };
  });
}

async function inspectPackage(db, { zipPath, releaseId, extract, env, temp }) {
  if (typeof zipPath !== 'string' || !existsSync(resolve(zipPath))) fail('迁移包 zip 不存在', 'SAVE_PACKAGE_ZIP_MISSING', 404);
  const release = releaseRow(db, releaseId);
  await extract(resolve(zipPath), temp);
  const packageRoot = findPackageRoot(temp);
  if (!packageRoot) fail('迁移包里找不到 migration-package.json', 'SAVE_PACKAGE_INVALID', 409);
  const meta = readJson(join(packageRoot, 'migration-package.json'));
  if (meta.schema !== PACKAGE_SCHEMA) fail(`迁移包 schema 不匹配：${meta.schema ?? '缺失'}`, 'SAVE_PACKAGE_SCHEMA', 409);
  const snapshots = readSnapshots(packageRoot, meta, release.workId);
  const locations = db.prepare('SELECT id,kind,path FROM save_location WHERE release_id=? ORDER BY id').all(releaseId);
  const plans = snapshots.map((snapshot) => {
    const unmatched = [];
    const matches = [];
    for (const entry of snapshot.manifest.entries) {
      const target = locations.find((location) => location.kind === entry.kind && canon(location.path) === canon(entry.pathTemplate));
      if (!target) unmatched.push({ kind: entry.kind, pathTemplate: entry.pathTemplate });
      else matches.push({ entry, target });
    }
    return { ...snapshot, matches, unmatched };
  });
  const compatible = plans.every((snapshot) => snapshot.unmatched.length === 0);
  return {
    zipPath: resolve(zipPath), packageRoot, meta, release, snapshots: plans, compatible,
    targetVault: win32.join(release.root, VAULT_DIR, String(release.workId)),
    unmatched: plans.flatMap((snapshot) => snapshot.unmatched),
  };
}

export async function planImportSaveVaultPackage(db, { zipPath, releaseId, extract = powershellExtract, env = process.env } = {}) {
  const temp = mkdtempSync(join(tmpdir(), 'save-package-import-'));
  try {
    return await inspectPackage(db, { zipPath, releaseId, extract, env, temp });
  } finally {
    try { rmSync(temp, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}

// Execute import: copy vaults, rewrite manifests, register save_snapshot rows.
export async function importSaveVaultPackage(db, { zipPath, releaseId, extract = powershellExtract, env = process.env, now = new Date() } = {}) {
  const temp = mkdtempSync(join(tmpdir(), 'save-package-import-'));
  try {
    const plan = await inspectPackage(db, { zipPath, releaseId, extract, env, temp });
    if (!plan.compatible) {
      fail(`迁移包与目标版本不兼容：${plan.unmatched.map((entry) => `${entry.kind}:${entry.pathTemplate}`).slice(0, 6).join('、')} 未登记`,
        'SAVE_PACKAGE_INCOMPATIBLE', 409);
    }
    const imported = [];
    transaction(db, () => {
      for (const snapshot of plan.snapshots) {
        const targetRel = win32.join(VAULT_DIR, String(plan.release.workId), snapshot.targetName);
        const targetAbsPath = win32.join(plan.release.root, targetRel);
        if (existsSync(targetAbsPath)) fail(`目标仓库快照已存在：${targetRel}`, 'SAVE_PACKAGE_TARGET_EXISTS', 409);
        mkdirSync(win32.dirname(targetAbsPath), { recursive: true });
        cpSync(snapshot.sourceDir, targetAbsPath, { recursive: true });
        const entries = snapshot.manifest.entries.map((entry) => {
          const match = snapshot.matches.find((item) => item.entry === entry);
          const absolute = targetAbs(entry, plan.release.releaseRoot, env);
          return {
            ...entry,
            saveLocationId: match.target.id,
            pathTemplate: match.target.path,
            ...(absolute ? { originalAbs: absolute } : {}),
          };
        });
        const manifest = {
          ...snapshot.manifest,
          generatedAt: now.toISOString(),
          importedFrom: plan.meta.release ?? null,
          release: { ...(snapshot.manifest.release ?? {}), id: plan.release.releaseId, relPath: plan.release.relPath },
          libraryRoot: plan.release.root,
          entries,
        };
        writeFileSync(join(targetAbsPath, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
        for (const match of snapshot.matches) {
          const entry = match.entry;
          const size = (entry.files ?? []).reduce((sum, file) => sum + (Number(file.size) || 0), 0);
          const snapshotId = Number(db.prepare(`INSERT INTO save_snapshot(release_id,save_location_id,root_path,size_bytes,hash,created_at)
            VALUES (?,?,?,?,?,datetime('now','localtime'))`).run(
            plan.release.releaseId, match.target.id, targetRel, size, null).lastInsertRowid);
          imported.push({ snapshotId, releaseId: plan.release.releaseId, saveLocationId: match.target.id, rootPath: targetRel, targetAbsPath });
        }
      }
    });
    return { ...plan, imported };
  } finally {
    try { rmSync(temp, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}

async function main() {
  const { values } = parseArgs({ options: {
    db: { type: 'string' }, zip: { type: 'string' }, 'release-id': { type: 'string' },
    execute: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  }, strict: true });
  if (values.help) {
    console.log('用法：node src/import-save-vault-package.mjs --db <独立.db> --zip <迁移包.zip> --release-id <目标版本ID> [--execute]');
    return 0;
  }
  if (!values.db || !values.zip || !values['release-id']) throw new Error('需要 --db/--zip/--release-id');
  const releaseId = Number(values['release-id']);
  if (!values.execute) {
    const db = new DatabaseSync(resolve(values.db), { readOnly: true });
    try {
      const plan = await planImportSaveVaultPackage(db, { zipPath: values.zip, releaseId });
      console.log(`导入预演：${plan.snapshots.length} 个快照，兼容=${plan.compatible}，目标版本 #${releaseId} ${plan.release.workName}`);
      for (const snapshot of plan.snapshots) console.log(`  ${snapshot.sourceName}: 匹配 ${snapshot.matches.length} 个位置${snapshot.unmatched.length ? `，未匹配 ${snapshot.unmatched.length}` : ''}`);
      console.log('dry-run：未写入数据库/仓库。确认后加 --execute。');
      return plan.compatible ? 0 : 1;
    } finally { db.close(); }
  }
  const backupDir = join(resolve(values.db), '..', 'backups');
  const backup = backupLibrary(resolve(values.db), { outDir: backupDir });
  const db = openLibrary(resolve(values.db));
  try {
    const result = await importSaveVaultPackage(db, { zipPath: values.zip, releaseId });
    console.log(`备份：${backup.snapshotPath}`);
    console.log(`导入完成：${result.imported.length} 个快照`);
    for (const item of result.imported) console.log(`  snapshot #${item.snapshotId} → ${item.rootPath}`);
    return 0;
  } finally { db.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().then((code) => { process.exitCode = code; }).catch((error) => {
    console.error(`迁移包导入失败：${error?.message || error}`);
    process.exitCode = 1;
  });
}
