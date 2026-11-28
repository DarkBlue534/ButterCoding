import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { win32 } from 'node:path';

const problem = (message, code = 'MTOOL_LOCATION_INVALID', status = 409) => Object.assign(new Error(message), { code, status });
const nativeEntryNames = ['点我打开工具.bat', 'Use me to open the Tool.bat'];
const safeSegment = value => value && !/[<>:"/\\|?*\x00-\x1f]|[. ]$/.test(value);
const pathKey = path => path.replaceAll('/', '\\').toLowerCase();

function plainPath(path, isFile = false) {
  if (typeof path !== 'string' || !/^[a-z]:\\/i.test(path)) throw problem('请选择本地盘符上的 MTool 解压目录。');
  const root = win32.parse(path).root;
  const parts = path.slice(root.length).split('\\');
  if (parts.some(part => !safeSegment(part))) throw problem('MTool 路径含不安全的目录或文件名。');
  let current = root;
  for (const [index, part] of parts.entries()) {
    current = win32.join(current, part);
    const file = isFile && index === parts.length - 1;
    let stat, actual;
    try { stat = lstatSync(current); actual = realpathSync.native(current); }
    catch { throw problem(`找不到或无法读取 MTool 组件：${current}`); }
    if (stat.isSymbolicLink() || pathKey(actual) !== pathKey(current) || (file ? (!stat.isFile() || stat.nlink > 1) : !stat.isDirectory())) {
      throw problem(`MTool 目录或组件不是普通本地路径：${current}`);
    }
  }
  return current;
}

function assertExe(exe) {
  const fd = openSync(exe, 'r');
  try {
    const header = Buffer.alloc(64), pe = Buffer.alloc(4);
    if (readSync(fd, header, 0, header.length, 0) !== 64 || header.readUInt16LE(0) !== 0x5a4d ||
        readSync(fd, pe, 0, pe.length, header.readUInt32LE(60)) !== 4 || pe.readUInt32LE(0) !== 0x4550) {
      throw problem('MTool.exe 不是有效的 Windows 程序。');
    }
  } finally { closeSync(fd); }
}

export function inspectMtoolDirectory(value) {
  if (typeof value !== 'string' || !/^[a-z]:[\\/]/i.test(value)) throw problem('请选择本地盘符上的 MTool 解压目录。');
  let root = win32.resolve(value);
  // Permit selecting the inner folder by mistake, but always persist the extraction root.
  if (win32.basename(root).toLowerCase() === 'tool') root = win32.dirname(root);
  plainPath(root);
  const entryScript = nativeEntryNames.find(name => {
    try { plainPath(win32.join(root, name), true); return true; } catch { return false; }
  });
  if (!entryScript) throw problem('请选择含「点我打开工具.bat」或「Use me to open the Tool.bat」的 MTool 解压目录。');
  const exe = plainPath(win32.join(root, 'Tool', 'MTool.exe'), true);
  assertExe(exe);
  const cwd = win32.dirname(exe);
  const manifest = plainPath(win32.join(cwd, 'package.json'), true);
  let main;
  try {
    if (lstatSync(manifest).size > 1024 * 1024) throw new Error('oversized');
    main = JSON.parse(readFileSync(manifest, 'utf8').replace(/^\ufeff/, '')).main;
  } catch { throw problem('Tool 目录的 package.json 损坏或不可读。'); }
  if (typeof main !== 'string' || !main.split(/[\\/]/).every(safeSegment)) {
    throw problem('Tool 目录的 package.json 没有安全的本地运行入口。');
  }
  plainPath(win32.join(cwd, main), true);
  return { root, exe, cwd, entryScript };
}

const pickScript = Buffer.from(String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Windows.Forms
$owner = [Windows.Forms.Form]::new()
$dialog = [Windows.Forms.FolderBrowserDialog]::new()
try {
  $area = [Windows.Forms.Screen]::FromPoint([Windows.Forms.Cursor]::Position).WorkingArea
  $owner.FormBorderStyle = 'None'
  $owner.ShowInTaskbar = $false
  $owner.StartPosition = 'Manual'
  $owner.Bounds = [Drawing.Rectangle]::new([int]($area.X + $area.Width/2), [int]($area.Y + $area.Height/2), 1, 1)
  $owner.Opacity = 0
  $owner.TopMost = $true
  $owner.Show()
  $owner.Activate()
  $dialog.Description = '请选择含「点我打开工具.bat」或英文入口的 MTool 解压目录'
  $dialog.ShowNewFolderButton = $false
  if ($env:BC_MTOOL_INITIAL -and [IO.Directory]::Exists($env:BC_MTOOL_INITIAL)) {
    $dialog.SelectedPath = $env:BC_MTOOL_INITIAL
  }
  if ($dialog.ShowDialog($owner) -eq [Windows.Forms.DialogResult]::OK) { $picked = $dialog.SelectedPath } else { $picked = $null }
  @{ path = $picked } | ConvertTo-Json -Compress
} finally { $dialog.Dispose(); $owner.Dispose() }
`, 'utf16le').toString('base64');

function pickFolder(initial) {
  const powershell = win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return new Promise((resolve, reject) => {
    execFile(powershell, ['-NoLogo','-NoProfile','-NonInteractive','-STA','-EncodedCommand',pickScript], {
      env: {...process.env, BC_MTOOL_INITIAL: initial || ''}, windowsHide:true, timeout:120_000, maxBuffer:16 * 1024,
    }, (error, stdout) => {
      try {
        if (error) throw error;
        const {path} = JSON.parse(stdout);
        if (path !== null && typeof path !== 'string') throw new Error('invalid picker response');
        resolve(path);
      } catch { reject(problem('无法打开本机 MTool 目录选择器，请检查 Windows 桌面会话后重试。', 'MTOOL_LOCATION_PICKER', 502)); }
    });
  });
}

export function createMtoolLocalLocation({ directory, fallbackExe, pick = pickFolder } = {}) {
  const file = win32.join(directory, 'mtool-location.json');
  let picking = false;
  function configuredRoot() {
    try {
      const stored = JSON.parse(readFileSync(file, 'utf8'));
      if (stored.version !== 1 || typeof stored.root !== 'string' || !stored.root) throw new Error('invalid settings');
      return stored.root;
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw problem('无法读取已保存的 MTool 目录，请重新选择解压目录。', 'MTOOL_LOCATION_READ');
    }
  }
  function status() {
    let root;
    try { root = configuredRoot(); }
    catch (error) { return {configured:true, ok:false, root:null, problem:error.message}; }
    if (root) {
      try { return {configured:true, ok:true, ...inspectMtoolDirectory(root), problem:null}; }
      catch (error) { return {configured:true, ok:false, root, problem:error.message}; }
    }
    if (typeof fallbackExe === 'string' && /^[a-z]:[\\/]/i.test(fallbackExe)) {
      const candidate = win32.dirname(win32.dirname(fallbackExe));
      try {
        const runtime = inspectMtoolDirectory(candidate);
        if (pathKey(runtime.exe) === pathKey(fallbackExe)) return {configured:false, ok:true, ...runtime, problem:null};
      } catch { /* Legacy explicit overrides need not follow the official extraction layout. */ }
      try {
        const exe = plainPath(win32.resolve(fallbackExe), true);
        assertExe(exe);
        const cwd = win32.dirname(exe);
        plainPath(win32.join(cwd, 'package.json'), true);
        return {configured:false, ok:true, exe, cwd, root:cwd, entryScript:null, problem:null};
      } catch { /* Settings UI offers the native picker below. */ }
    }
    return {configured:false, ok:false, root:null, problem:'尚未找到本机 MTool。请先选择官方解压目录。'};
  }
  function save(root) {
    const layout = inspectMtoolDirectory(root);
    mkdirSync(directory, {recursive:true});
    const temp = win32.join(directory, `.mtool-location-${randomUUID()}.tmp`);
    try {
      const fd = openSync(temp, 'wx');
      try { writeFileSync(fd, JSON.stringify({version:1, root:layout.root})+'\n'); fsyncSync(fd); }
      finally { closeSync(fd); }
      renameSync(temp, file);
    } catch {
      try { unlinkSync(temp); } catch { /* best effort, exact unique temp path */ }
      throw problem('无法保存本机 MTool 目录。', 'MTOOL_LOCATION_WRITE', 500);
    }
    return {configured:true, ok:true, ...layout, problem:null};
  }
  return {status, clear() {
    try { unlinkSync(file); } catch (error) {
      if (error?.code !== 'ENOENT') throw problem('无法清除已保存的 MTool 目录。', 'MTOOL_LOCATION_CLEAR', 500);
    }
    return status();
  }, async choose() {
    if (picking) throw problem('已有 MTool 目录选择器打开，请先完成选择。', 'MTOOL_LOCATION_BUSY');
    picking = true;
    try {
      const chosen = await pick(status().root);
      return chosen === null ? {...status(), cancelled:true} : {...save(chosen), cancelled:false};
    } finally { picking = false; }
  }};
}

export function publicMtoolLocation({configured, ok, root, entryScript = null, problem: message, cancelled}) {
  return {configured, ok, root, entryScript, problem:message ?? null, ...(typeof cancelled === 'boolean' ? {cancelled} : {})};
}
