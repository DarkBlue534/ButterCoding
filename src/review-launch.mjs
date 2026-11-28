import { createHash } from 'node:crypto';
import { closeSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, readdirSync, rmdirSync } from 'node:fs';
import { execFile, spawn } from 'node:child_process';
import { win32 } from 'node:path';
import { ReviewError, launchKindOf, transaction } from './review-store.mjs';
import { buildLaunch, findLocaleEmulator } from './locale.mjs';
import { detectMtoolEvidence, emptyMtoolEvidence, isLegacyMtoolScript } from './mtool-evidence.mjs';
import { bringGameToFront } from './windows-game-foreground.mjs';

const scanRules = new Map(JSON.parse(readFileSync(new URL('../engines.json', import.meta.url), 'utf8'))
  .rules.map((rule) => [rule.id, rule.launch]));
const auxiliaryExe = /unins|uninst|uninstall|install(?:er)?|setup|config|notification|crash|vc_redist|dxsetup|ffdec|launcher_?setup|update|updater|repair|卸载|删除|移除|修复|更新|检查|检测|设置|設定|削除/i;
const reserved = /^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])$/i;
const shellMeta = /[%!^&|<>]/;
// These are shell indirections or script/installation formats, not documents
// that this application can safely hand to an arbitrary association.
const blockedAssociations = new Set(('.url .website .webloc .desktop .application .appref-ms .library-ms .search-ms .searchconnector-ms '
  + '.settingcontent-ms .scf .shs .shb .rdp .pif .cpl .msc .msi .msp .mst .msix .msixbundle .appx .appxbundle .reg .inf .ins .isp '
  + '.com .scr .ws .wsc .wsf .wsh .sct .hta .htc .js .jse .vbs .vbe .ps1 .ps1xml .ps2 .ps2xml .psc1 .psc2 .psd1 .psm1 '
  + '.py .pyw .pl .rb .sh .jar .lnk .chm .hlp .diagcab .cab .torrent .inetloc').split(' '));
const reselectMtool = () => error('旧版 MTool 脚本不再执行，请重新选择 MTool（使用本机运行时）或选择普通游戏入口。',
  409, 'DESKTOP_MTOOL_RESELECT');
const safePart = (part) => Boolean(part) && !/[<>:"/\\|?*\x00-\x1f]|[. ]$/.test(part)
  && !reserved.test(part.split('.')[0].trimEnd());
const parts = (value) => {
  if (typeof value !== 'string') return null;
  const list = value.split(/[\\/]/);
  return list.every(safePart) ? list : null;
};
const nonAscii = (value) => /[^\x00-\x7f]/.test(value);
const SAVE_KINDS = new Set(['in_game', 'localLow', 'roaming', 'docs', 'custom']);
const LAUNCH_METHODS = new Set(['mtool', 'manual']);
const DESKTOP_DISABLED = '桌面操作仅在 Windows 桌面启动模式中启用。';
let pickerInFlight = false;
// `%USERPROFILE%` / `%APPDATA%` 等；其余百分号原样保留。
function expandEnvironment(value) {
  let missing = '';
  const expanded = String(value).replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (_, name) => {
    const found = process.env[name];
    if (typeof found !== 'string' || !found) { missing = missing || name; return ''; }
    return found;
  });
  return { expanded, missing };
}

function drivePath(value) {
  if (typeof value !== 'string' || !/^[a-z]:[\\/]/i.test(value)) return null;
  const volume = value[0].toUpperCase() + ':\\';
  const tail = value.slice(3).replace(/[\\/]$/, '');
  const subdirs = value.length === 3 ? [] : parts(tail);
  return subdirs ? { volume, subdirs } : null;
}
const error = (message, status, code) => new ReviewError(message, status, code);
const releaseSql = `SELECT r.id,r.work_id AS workId,r.library_root_id AS rootId,r.created_at AS createdAt,r.updated_at AS updatedAt,
    r.rel_path AS relPath,r.exe_rel AS exe,r.engine,r.platform,i.locale AS locale,
    lr.path AS root,lr.mode AS rootMode,p.method AS launchMethod,p.launcher_rel AS launcherRel
  FROM release r JOIN library_root lr ON lr.id=r.library_root_id
  LEFT JOIN install i ON i.release_id=r.id
  LEFT JOIN launch_preference p ON p.release_id=r.id`;
// Use a discriminator that is not a legal Windows path. Older releases will
// reject this stored preference instead of running the game exe without MTool.
const MTOOL_RUNTIME_PREFIX = 'mtool-runtime:';
function preferenceOf(row) {
  if (!row?.launchMethod) return null;
  if (row.launchMethod === 'mtool' && row.launcherRel.startsWith(MTOOL_RUNTIME_PREFIX)) {
    return { method: 'mtool', launcherRel: row.launcherRel.slice(MTOOL_RUNTIME_PREFIX.length), via: 'runtime' };
  }
  return { method: row.launchMethod, launcherRel: row.launcherRel };
}
const BASE_PATH_REASON = '库根或版本路径无效，仅支持 Windows 盘符绝对库根。';

// Explicit choices do not depend on the scanner's default exe or engine rule.
function platformLaunchReason(row, localeEmulator) {
  if (row.platform !== 'pc') return '当前仅支持 Windows PC 版本的直接启动。';
  if (row.locale && row.locale !== 'none' && !localeEmulator) {
    return '该版本选择了区域模拟，但未检测到 Locale Emulator；请安装/配置后重试，或把区域改为「不模拟」。';
  }
  return null;
}
function baseLaunchReason(row, localeEmulator) {
  return platformLaunchReason(row, localeEmulator)
    ?? (row.rootMode === 'absolute' && drivePath(row.root) && parts(row.relPath) ? null : BASE_PATH_REASON);
}
function desktopLaunchReason(row, localeEmulator, launchRel = row.exe) {
  const platformReason = platformLaunchReason(row, localeEmulator);
  if (platformReason) return platformReason;
  const kind = launchKindOf(launchRel);
  if (!kind) return '该版本没有识别到可启动文件（exe/批处理/快捷方式），可打开目录后手动运行。';
  const rule = scanRules.get(row.engine);
  if (kind === 'exe' && (rule?.kind !== 'direct' || !Array.isArray(rule?.args) || rule.args.length !== 0)) {
    return '该引擎没有受支持的直接启动方式，可尝试打开目录后手动运行。';
  }
  const relative = parts(launchRel);
  if (!relative) return '启动文件路径无效，可尝试打开目录后手动运行。';
  if (isLegacyMtoolScript(launchRel)) return '已登记入口是旧版 MTool 脚本，请重新选择启动方式。';
  if (auxiliaryExe.test(relative.at(-1))) return '没有已登记的普通启动文件，可打开目录后手动运行。';
  if (kind === 'cmd' && shellMeta.test(launchRel)) return '批处理启动文件路径含命令解释器特殊字符，暂不支持自动启动；请打开目录手动运行。';
  return baseLaunchReason(row, localeEmulator);
}

// Inspect every component, including ancestors of the library root. Native
// resolution must not substitute a different target or expand a short alias.
const fs = {
  stat: lstatSync,
  real: realpathSync.native,
  list: readdirSync,
  readFile: (path) => readFileSync(path),
  readSmallFile(path, limit, expected) {
    const fd = openSync(path, 'r');
    try {
      const stat = fstatSync(fd, { bigint: true });
      if (!stat.isFile() || stat.nlink !== 1n || stat.size === 0n || stat.size > BigInt(limit)
        || ['dev', 'ino', 'birthtimeNs'].some((key) => stat[key] !== expected[key])) return null;
      const size = Number(stat.size);
      const buffer = Buffer.alloc(size + 1);
      const length = readSync(fd, buffer, 0, buffer.length, 0);
      return length === size ? buffer.subarray(0, length) : null;
    } finally { closeSync(fd); }
  },
  mkdir: (path, options) => mkdirSync(path, options),
  rmdir: (path) => rmdirSync(path),
};
function checkedPath(volume, segments, isFile, filesystem, capture) {
  let path = volume;
  let stat;
  const inspect = (file) => {
    stat = filesystem.stat(path, { bigint: true });
    if (stat.isSymbolicLink() || (file ? !stat.isFile() || stat.nlink !== 1n : !stat.isDirectory())
      || filesystem.real(path).toLowerCase() !== path.toLowerCase()) {
      throw error('拒绝访问：目录或入口不是普通路径，或存在链接、重定向。', 409, 'DESKTOP_UNSAFE_PATH');
    }
  };
  try {
    inspect(false);
    for (const [index, part] of segments.entries()) {
      path = win32.join(path, part);
      inspect(isFile && index === segments.length - 1);
    }
  } catch (cause) {
    if (cause instanceof ReviewError) throw cause;
    if (['ENOENT', 'ENOTDIR'].includes(cause?.code)) {
      throw error('找不到库根、游戏目录或入口；请检查硬盘连接和路径是否已变动。', 409, 'DESKTOP_MISSING');
    }
    throw error('无法安全读取库根、游戏目录或入口；请检查访问权限和硬盘。', 409, 'DESKTOP_PATH_ACCESS');
  }
  capture?.(stat);
  return path;
}
function checkedAbsolute(absolute, isFile, filesystem) {
  const parsed = drivePath(absolute);
  if (!parsed || (isFile && !parsed.subdirs.length)) {
    throw error('拒绝访问：目录或入口不是合法的盘符绝对路径。', 409, 'DESKTOP_UNSAFE_PATH');
  }
  return checkedPath(parsed.volume, parsed.subdirs, isFile, filesystem);
}

function relativeSelection(folder, selected) {
  const absolute = drivePath(selected);
  if (!absolute?.subdirs.length || /[\\/]$/.test(selected)) return null;
  const relative = win32.relative(folder, win32.join(absolute.volume, ...absolute.subdirs));
  return parts(relative)?.join('\\') ?? null;
}

function detached(file, args, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { ...options, shell: false, detached: true, stdio: 'ignore' });
    child.once('error', reject);
    child.once('spawn', () => { child.unref(); resolve({ pid: child.pid }); });
  });
}
function runToExit(file, args, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { ...options, shell: false, stdio: 'ignore', windowsHide: true });
    child.once('error', reject);
    child.once('exit', (code) => (code === 0 ? resolve() : reject(new Error(`exit ${code}`))));
  });
}
const commandShell = () => process.env.ComSpec || win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe');
const powershell = () => win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

const encodePowerShell = (script) => Buffer.from(script, 'utf16le').toString('base64');
const utf8Console = '$ErrorActionPreference = "Stop"; [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false);';
// The PowerShell process is hidden; an ownerless common dialog can open
// behind the browser. Give this modal picker its own temporary topmost owner.
const pickerScript = encodePowerShell(`${utf8Console}
$ProgressPreference = 'SilentlyContinue'
Add-Type -AssemblyName System.Windows.Forms
$owner = [System.Windows.Forms.Form]::new()
$dialog = $null
try {
  $area = [System.Windows.Forms.Screen]::FromPoint([System.Windows.Forms.Cursor]::Position).WorkingArea
  $owner.FormBorderStyle = 'None'
  $owner.ShowInTaskbar = $false
  $owner.StartPosition = 'Manual'
  $owner.Bounds = [System.Drawing.Rectangle]::new([int]($area.X + $area.Width / 2), [int]($area.Y + $area.Height / 2), 1, 1)
  $owner.Opacity = 0
  $owner.TopMost = $true
  $owner.Show()
  $owner.Activate()
  $dialog = [System.Windows.Forms.OpenFileDialog]::new()
  $dialog.Title = 'ButterCoding - 选择游戏启动文件'
  $dialog.InitialDirectory = $env:GL_PICK_FOLDER
  $dialog.Filter = '所有文件 (*.*)|*.*'
  $dialog.Multiselect = $false
  $dialog.CheckFileExists = $true
  $dialog.CheckPathExists = $true
  $dialog.DereferenceLinks = $false
  $dialog.RestoreDirectory = $true
  $chosen = $null
  if ($dialog.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) { $chosen = $dialog.FileName }
  [Console]::WriteLine((@{path = $chosen} | ConvertTo-Json -Compress))
} finally {
  if ($null -ne $dialog) { $dialog.Dispose() }
  $owner.Dispose()
}
`);
// Explorer can reuse an existing process or window. Match the exact folder
// reported by the shell, not a PID or window title shared by other folders.
const explorerForegroundScript = encodePowerShell(`${utf8Console}
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class LibraryExplorerWindow {
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr window);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr window);
  [DllImport("user32.dll")] static extern bool ShowWindowAsync(IntPtr window, int command);
  [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr window, int index);
  [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr window, IntPtr after, int x, int y, int w, int h, uint flags);

  public static bool IsForeground(IntPtr window) { return GetForegroundWindow() == window; }
  public static string Raise(IntPtr window) {
    if (IsIconic(window)) ShowWindowAsync(window, 9); // SW_RESTORE
    SetForegroundWindow(window);
    if (IsForeground(window)) return "foreground";
    // Windows can veto focus stealing. Raise visually without sending keys,
    // then restore the original non-topmost status so it is not pinned.
    const uint flags = 0x0213; // no move, size, activation or owner reorder
    if ((GetWindowLong(window, -20) & 8) != 0) return "already-topmost";
    if (!SetWindowPos(window, new IntPtr(-1), 0, 0, 0, 0, flags)) return "unchanged";
    return SetWindowPos(window, new IntPtr(-2), 0, 0, 0, 0, flags) ? "raised" : "unchanged";
  }
}
'@
$folder = [System.IO.Path]::GetFullPath($env:GL_OPEN_FOLDER).TrimEnd('\\')
$shell = New-Object -ComObject Shell.Application
$deadline = [System.Diagnostics.Stopwatch]::StartNew()
$state = 'not-found'
do {
  $match = [IntPtr]::Zero
  foreach ($window in $shell.Windows()) {
    try {
      if ([System.IO.Path]::GetFileName($window.FullName) -ine 'explorer.exe') { continue }
      $uri = [Uri]$window.LocationURL
      if (!$uri.IsAbsoluteUri -or !$uri.IsFile -or $uri.IsUnc -or $uri.LocalPath.TrimEnd('\\') -ine $folder) { continue }
      $hwnd = [IntPtr]([long]$window.HWND)
      if ($hwnd -eq [IntPtr]::Zero) { continue }
      if ($match -eq [IntPtr]::Zero) { $match = $hwnd }
      if ([LibraryExplorerWindow]::IsForeground($hwnd)) { $match = $hwnd; break }
    } catch { } # A window may have navigated or closed during enumeration.
  }
  if ($match -ne [IntPtr]::Zero) { $state = [LibraryExplorerWindow]::Raise($match); break }
  Start-Sleep -Milliseconds 100
} while ($deadline.ElapsedMilliseconds -lt 2500)
[Console]::WriteLine((@{state = $state} | ConvertTo-Json -Compress))
`);
const shortcutScript = encodePowerShell(`${utf8Console}
$s = (New-Object -ComObject WScript.Shell).CreateShortcut($env:GL_LNK)
[Console]::WriteLine((@{target=$s.TargetPath; args=$s.Arguments} | ConvertTo-Json -Compress))
`);
// Pass a checked local path as data via the environment; do not construct a
// command line or ask Explorer to interpret the selected document as a verb.
const associationScript = encodePowerShell(`${utf8Console}
Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
public static class LibraryFileAssociation {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct ExecuteInfo {
    public uint cbSize, fMask;
    public IntPtr hwnd;
    public string lpVerb, lpFile, lpParameters, lpDirectory;
    public int nShow;
    public IntPtr hInstApp, lpIDList;
    public string lpClass;
    public IntPtr hkeyClass;
    public uint dwHotKey;
    public IntPtr hIcon, hProcess;
  }
  [DllImport("shell32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  [return: MarshalAs(UnmanagedType.Bool)] static extern bool ShellExecuteEx(ref ExecuteInfo info);
  [DllImport("shlwapi.dll", CharSet = CharSet.Unicode)]
  static extern int AssocQueryString(uint flags, uint kind, string ext, string verb, StringBuilder value, ref uint length);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern uint GetDriveType(string root);
  [DllImport("kernel32.dll")] static extern uint GetProcessId(IntPtr process);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);

  public static uint Open(string file, string directory, bool checkOnly, out int failure) {
    failure = 0;
    uint drive = GetDriveType(Path.GetPathRoot(file));
    if (drive < 2 || drive == 4) { failure = 123; return 0; } // remote or invalid
    string ext = Path.GetExtension(file);
    uint length = 0;
    // ASSOCF_NOTRUNCATE | ASSOCF_INIT_IGNOREUNKNOWN, ASSOCSTR_COMMAND.
    // Require a real extension association, not the generic Open With UI.
    bool associated = ext.Length != 0 && AssocQueryString(0x420, 1, ext, null, null, ref length) >= 0 && length > 1;
    if (!associated && ext.Length != 0) { // DelegateExecute-based handlers
      length = 0;
      associated = AssocQueryString(0x420, 18, ext, null, null, ref length) >= 0 && length > 1;
    }
    if (!associated) { failure = 1155; return 0; }
    if (checkOnly) return 0;
    var info = new ExecuteInfo {
      cbSize = (uint)Marshal.SizeOf(typeof(ExecuteInfo)), fMask = 0x0540,
      lpFile = file, lpDirectory = directory, nShow = 1
    }; // NOCLOSEPROCESS | NOASYNC | FLAG_NO_UI
    if (!ShellExecuteEx(ref info)) { failure = Marshal.GetLastWin32Error(); if (failure == 0) failure = 1; return 0; }
    if (info.hProcess == IntPtr.Zero) return 0; // already-running app accepted the document
    try { return GetProcessId(info.hProcess); } finally { CloseHandle(info.hProcess); }
  }
}
'@
[int]$failure = 0
$pidStarted = [LibraryFileAssociation]::Open($env:GL_ASSOC_FILE, $env:GL_ASSOC_CWD, ($env:GL_ASSOC_CHECK -eq '1'), [ref]$failure)
[Console]::WriteLine((@{pid = $pidStarted; failure = $failure} | ConvertTo-Json -Compress))
`);
function windowsJson(script, variables, timeout) {
  return new Promise((resolve, reject) => {
    execFile(powershell(), ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', script], {
      shell: false, windowsHide: true, env: { ...process.env, ...variables }, encoding: 'utf8', timeout, maxBuffer: 128 * 1024,
    }, (cause, output) => {
      if (cause) return reject(cause);
      try { resolve(JSON.parse(output)); } catch (error) { reject(error); }
    });
  });
}

// Launch files may be plain executables, batch files or shortcuts. Each kind has
// its own spawn path; nothing here runs a browser-supplied path or arguments.
const windowsActions = {
  async open(folder) {
    const windowsDir = process.env.SystemRoot;
    if (!drivePath(windowsDir)) throw new Error('Windows SystemRoot not available');
    const opened = await detached(win32.join(windowsDir, 'explorer.exe'), [folder], { cwd: windowsDir });
    // Opening still succeeds if the shell is slow or the desktop forbids activation.
    const result = await windowsJson(explorerForegroundScript, { GL_OPEN_FOLDER: folder }, 6000).catch(() => null);
    return { ...opened, foreground: result?.state ?? 'unavailable' };
  },
  launch(exe, cwd, args = []) { return detached(exe, args, { cwd }); },
  checkAssociation(file, cwd) { return this.openAssociated(file, cwd, true); },
  async openAssociated(file, cwd, checkOnly = false) {
    const result = await windowsJson(associationScript, { GL_ASSOC_FILE: file, GL_ASSOC_CWD: cwd, GL_ASSOC_CHECK: checkOnly ? '1' : '0' }, 20_000);
    if (result?.failure === 1155 || result?.failure === 31) {
      throw error('Windows 未为该文件类型设置默认打开方式。请设置文件关联或改选游戏入口。', 409, 'DESKTOP_NO_ASSOCIATION');
    }
    if (result?.failure === 123) throw error('入口必须是本机文件，不能是远程路径。', 409, 'DESKTOP_UNSAFE_PATH');
    if (result?.failure !== 0) throw new Error('Windows could not open the file association');
    return Number.isInteger(result.pid) && result.pid > 0 ? { pid: result.pid } : {};
  },
  command(file, cwd) {
    const shell = commandShell();
    if (!drivePath(shell)) throw new Error('ComSpec not available');
    // /s strips the outer quote pair. The inner pair then protects the exact
    // validated path (including spaces); cmd.exe does not use Node's quoting.
    return detached(shell, ['/d', '/s', '/v:off', '/c', `""${file}""`], { cwd, windowsVerbatimArguments: true });
  },
  async makeJunction(link, target) {
    // Environment variables avoid quoting/caret issues with non-ASCII targets;
    // [ ] in real directory names are PowerShell wildcards, so escape the target.
    await runToExit(powershell(), ['-NoProfile', '-NonInteractive', '-Command',
      'New-Item -ItemType Junction -Path $env:GL_LINK -Target ([WildcardPattern]::Escape($env:GL_TARGET)) | Out-Null'],
    { env: { ...process.env, GL_LINK: link, GL_TARGET: target } });
  },
  async pickLaunchFile(folder) {
    const result = await windowsJson(pickerScript, { GL_PICK_FOLDER: folder }, 120_000);
    if (result?.path === null || typeof result?.path === 'string') return result.path;
    throw new Error('invalid native picker result');
  },
  resolveShortcut(file) {
    return windowsJson(shortcutScript, { GL_LNK: file }, 15_000);
  },
};

const ASCII_BASE_NAME = 'game-library-ascii';
function asciiBase(realDirectory) {
  const candidates = [];
  if (process.env.LOCALAPPDATA && /^[a-z]:[\\/]/i.test(process.env.LOCALAPPDATA) && !nonAscii(process.env.LOCALAPPDATA)) {
    candidates.push(win32.join(process.env.LOCALAPPDATA, ASCII_BASE_NAME));
  }
  candidates.push(win32.join(win32.parse(realDirectory).root, ASCII_BASE_NAME));
  return candidates.find((path) => !nonAscii(path)) ?? null;
}

// The engine requires an all-ASCII path. Create (or reuse) a junction inside an
// ASCII base directory and launch the game through it.
async function ensureAsciiDirectory(realDirectory, filesystem, actions) {
  const base = asciiBase(realDirectory);
  if (!base) throw error('无法建立纯 ASCII 兼容路径：系统目录包含非 ASCII 字符。', 409, 'DESKTOP_ASCII_UNAVAILABLE');
  const hash = createHash('sha1').update(realDirectory.toLowerCase()).digest('hex').slice(0, 16);
  const link = win32.join(base, `r${hash}`);
  try { filesystem.mkdir(base, { recursive: true }); }
  catch { throw error('无法创建纯 ASCII 兼容路径目录；请检查访问权限。', 409, 'DESKTOP_ASCII_FAILED'); }
  let st = null;
  try { st = filesystem.stat(link, { bigint: true }); } catch (cause) {
    if (!['ENOENT', 'ENOTDIR'].includes(cause?.code)) throw error('无法检查纯 ASCII 兼容路径；请检查访问权限。', 409, 'DESKTOP_ASCII_FAILED');
  }
  if (st) {
    if (!st.isSymbolicLink()) throw error('纯 ASCII 兼容路径的位置已被普通目录占用，请手动清理后重试。', 409, 'DESKTOP_ASCII_CONFLICT');
    let resolved = '';
    try { resolved = filesystem.real(link); } catch { /* treat as stale */ }
    if (resolved && resolved.toLowerCase() === realDirectory.toLowerCase()) return link;
    try { filesystem.rmdir(link); }
    catch { throw error('旧的纯 ASCII 兼容路径无法重建，请手动删除后重试。', 409, 'DESKTOP_ASCII_STALE'); }
  }
  try { await actions.makeJunction(link, realDirectory); }
  catch { throw error('建立纯 ASCII 兼容路径失败；请检查磁盘权限或安全软件拦截。', 409, 'DESKTOP_ASCII_FAILED'); }
  let resolved = '';
  try { resolved = filesystem.real(link); } catch { /* reported below */ }
  if (!resolved || resolved.toLowerCase() !== realDirectory.toLowerCase()) {
    throw error('纯 ASCII 兼容路径校验失败，已拒绝启动。', 409, 'DESKTOP_ASCII_STALE');
  }
  return link;
}

const launchFailureHint = (cause) => {
  const code = String(cause?.code ?? '');
  const errno = Number(cause?.errno);
  const message = String(cause?.message ?? '');
  if (code === 'EACCES' || code === 'EPERM') return '请检查文件权限或 Windows 安全拦截。';
  if (code === 'ENOENT') return '启动文件或依赖已不存在；请检查目录是否被移动。';
  if (code === 'ENOEXEC' || errno === 193 || /not a valid win32/i.test(message)) return '入口不是有效的 Windows 程序（可能是脚本、快捷方式或已损坏）。';
  if (errno === -1073741515 || errno === 0xc0000135 || /0xc0000135/i.test(message)) return '缺少运行库或 DLL（例如 VC++ 运行库）；请安装对应依赖后重试。';
  if (errno === -1073741701 || errno === 0xc000007b || /0xc000007b/i.test(message)) return '程序架构或运行库不匹配（32/64 位），请检查系统环境。';
  if (errno === -1073741795 || errno === 0xc000001d) return 'CPU 指令不支持或程序已损坏。';
  return '请检查启动文件是否为有效的 Windows 程序，以及所需运行库是否安装。';
};

// L-4: explain broken executables before spawning them. Reads only the header
// bytes; a missing readFile injection skips the static check (mock tests).
function inspectWindowsBinary(buffer) {
  if (!buffer || buffer.length < 64) return '文件过小，可能已损坏或不完整。';
  if (buffer[0] !== 0x4d || buffer[1] !== 0x5a) return '不是 Windows MZ/PE 程序（可能是脚本、文本或已损坏）。';
  const peOffset = buffer.readUInt32LE(0x3c);
  if (peOffset < 64 || peOffset + 26 > buffer.length || buffer.toString('latin1', peOffset, peOffset + 4) !== 'PE\0\0') {
    return 'PE 头损坏，无法作为可执行程序运行。';
  }
  const machine = buffer.readUInt16LE(peOffset + 4);
  if (![0x014c, 0x8664, 0xaa64, 0x01c0, 0x01c4].includes(machine)) return '不支持的 CPU 架构或文件已损坏。';
  const magic = buffer.readUInt16LE(peOffset + 24);
  if (![0x10b, 0x20b].includes(magic)) return 'PE 可选头格式未知（可能是 16 位程序，现代 Windows 已不能直接运行）。';
  return null;
}

function assertRunnableExe(file, filesystem) {
  if (typeof filesystem.readFile !== 'function') return;
  let buffer;
  try { buffer = filesystem.readFile(file); }
  catch { throw error('无法读取启动文件；请检查文件权限、安全软件拦截或文件是否被占用。', 409, 'DESKTOP_PATH_ACCESS'); }
  const problem = inspectWindowsBinary(buffer);
  if (problem) throw error(`启动文件不可用：${problem}`, 409, 'DESKTOP_INVALID_BINARY');
}

function checkedLaunchEntry(folder, launchRel, filesystem) {
  const relative = parts(launchRel);
  if (!relative) throw error('请选择版本目录内的有效文件。', 409, 'DESKTOP_UNSAFE_PATH');
  const kind = launchKindOf(launchRel) ?? 'association';
  if (isLegacyMtoolScript(launchRel)) throw reselectMtool();
  if (kind === 'association' && blockedAssociations.has(win32.extname(relative.at(-1)).toLowerCase())) {
    throw error('不允许通过 Windows 文件关联启动网络快捷方式、脚本、安装程序或系统入口。', 409, 'DESKTOP_UNSUPPORTED');
  }
  const file = checkedAbsolute(win32.join(folder, ...relative), true, filesystem);
  if (kind === 'cmd' && shellMeta.test(file)) {
    throw error('批处理启动文件路径含命令解释器特殊字符，暂不支持自动启动。', 409, 'DESKTOP_UNSUPPORTED');
  }
  if (kind === 'exe') assertRunnableExe(file, filesystem);
  return { file, kind, relative: relative.join('\\') };
}

async function resolveLaunchEntry(folder, launchRel, filesystem, actions) {
  const chosen = checkedLaunchEntry(folder, launchRel, filesystem);
  if (chosen.kind !== 'lnk') return { chosen, target: chosen };
  let shortcut;
  try { shortcut = await actions.resolveShortcut(chosen.file); }
  catch { throw error('无法安全读取快捷方式的目标。', 502, 'DESKTOP_SHORTCUT_FAILED'); }
  checkedLaunchEntry(folder, chosen.relative, filesystem);
  if (!shortcut?.target) throw error('快捷方式没有有效目标，已拒绝启动。', 409, 'DESKTOP_UNSUPPORTED');
  if (shortcut.args) throw error('快捷方式带启动参数，暂不支持自动启动；请打开目录手动运行。', 409, 'DESKTOP_UNSUPPORTED');
  const relative = relativeSelection(folder, shortcut.target);
  if (relative === null) throw error('快捷方式指向版本目录之外或路径无效，已拒绝启动。', 409, 'DESKTOP_UNSAFE_PATH');
  if (!['exe', 'cmd'].includes(launchKindOf(relative))) {
    throw error('快捷方式目标不是可启动文件，已拒绝启动。', 409, 'DESKTOP_UNSUPPORTED');
  }
  return { chosen, target: checkedLaunchEntry(folder, relative, filesystem) };
}

export function createDesktopActions(db, { enabled = false, platform = process.platform, handlers, filesystem = fs,
  sessionTracker = null, localeEmulator = findLocaleEmulator(), mtoolExe = null, mtoolLocation = null } = {}) {
  const allowed = enabled === true && platform === 'win32';
  // Tests inject their own handlers; production uses the real Windows actions.
  const actions = handlers ?? windowsActions;
  const releaseById = db.prepare(releaseSql + ' WHERE r.id=?');
  const workTitlesById = db.prepare('SELECT title_jp,display_name,alias FROM work WHERE id=?');
  const allReleases = db.prepare(releaseSql);
  const releaseSaves = db.prepare('SELECT id,kind,path FROM save_location WHERE release_id=? ORDER BY id');
  const upsert = db.prepare(`INSERT INTO launch_preference(release_id,method,launcher_rel) VALUES (?,?,?)
    ON CONFLICT(release_id) DO UPDATE SET method=excluded.method, launcher_rel=excluded.launcher_rel`);
  const inFlight = new Set();
  const changed = () => error('等待期间版本或目录已变动，请刷新页面后重新选择。', 409, 'DESKTOP_RELEASE_CHANGED');
  function assertCurrent(row) {
    const current = releaseById.get(row.id);
    if (!current || Object.keys(row).some((key) => current[key] !== row[key])) throw changed();
  }
  function savePreference(row, preference) {
    transaction(db, () => {
      assertCurrent(row);
      const stored = preference.via === 'runtime' ? MTOOL_RUNTIME_PREFIX + preference.launcherRel : preference.launcherRel;
      upsert.run(row.id, preference.method, stored);
    });
  }
  function mtoolRuntime() {
    const location = mtoolLocation?.status();
    if (location?.configured && !location.ok) {
      throw error('已选择的本机 MTool 安装目录无效或已移动，请重新选择 MTool 安装目录。', 409, 'DESKTOP_MTOOL_RUNTIME');
    }
    const exe = location?.ok ? location.exe : mtoolExe;
    if (!location?.ok && !exe) {
      // 首次使用且没有可用目录：界面据此给出下载/选择/暂不使用，不直接报失败。
      throw error('还没有可用的本机 MTool，请先选择 MTool 解压目录，或改用普通启动。', 409, 'DESKTOP_MTOOL_NOT_CONFIGURED');
    }
    if (win32.extname(exe ?? '').toLowerCase() !== '.exe') {
      throw error('未配置本机 MTool.exe，请安装 MTool 或改用手动选择。', 409, 'DESKTOP_MTOOL_NOT_CONFIGURED');
    }
    try {
      const file = checkedAbsolute(exe, true, filesystem);
      const cwd = win32.dirname(file);
      checkedAbsolute(win32.join(cwd, 'package.json'), true, filesystem);
      assertRunnableExe(file, filesystem);
      return { file, cwd };
    } catch (cause) {
      if (!(cause instanceof ReviewError)) throw cause;
      throw error('无法安全使用本机 MTool，请检查 MTool.exe 及同目录的安装文件。', 409, 'DESKTOP_MTOOL_RUNTIME');
    }
  }
  // 存档目录：外部路径允许在库根之外，但仍要求从盘符起逐级是普通目录、拒绝链接/重定向。
  function savableFolder(absolute, filesystem) {
    const parsed = win32.parse(absolute);
    const segments = absolute.slice(parsed.root.length).split(/[\\/]/).filter(Boolean);
    try {
      return checkedPath(parsed.root, segments, false, filesystem);
    } catch (cause) {
      if (cause instanceof ReviewError) {
        if (cause.code === 'DESKTOP_UNSAFE_PATH') {
          throw error('拒绝打开存档目录：不是普通路径，或存在链接、重定向。', 409, 'DESKTOP_SAVE_UNSAFE');
        }
        if (cause.code === 'DESKTOP_MISSING') {
          throw error('找不到已登记的存档目录；请检查硬盘连接和路径是否已变动。', 409, 'DESKTOP_SAVE_MISSING');
        }
      }
      throw error('无法安全读取已登记的存档目录；请检查访问权限。', 409, 'DESKTOP_SAVE_UNSAFE');
    }
  }
  return {
    capabilities: { openRelease: allowed, launchRelease: allowed, openSave: allowed, openFullSave: allowed, mtoolLaunchProbe: allowed },
    probeMtoolLaunch(id) {
      if (!allowed) throw error(DESKTOP_DISABLED, 403, 'DESKTOP_DISABLED');
      if (!Number.isSafeInteger(id) || id <= 0) throw error('需要已入库版本的正整数 ID。', 400, 'DESKTOP_INVALID_ID');
      const row = releaseById.get(id);
      if (!row) throw error('找不到已入库的版本。', 404, 'DESKTOP_RELEASE_NOT_FOUND');
      if (baseLaunchReason(row, localeEmulator)) return emptyMtoolEvidence();
      const root = drivePath(row.root);
      const directory = [...root.subdirs, ...parts(row.relPath)];
      try {
        checkedPath(root.volume, directory, false, filesystem);
      } catch (cause) {
        if (!(cause instanceof ReviewError)) throw cause;
        return emptyMtoolEvidence();
      }
      const work = workTitlesById.get(row.workId);
      const titles = [work?.title_jp, work?.display_name, ...(work?.alias ?? '').split(/[|｜\r\n]+/u)];
      const prefix = (folder) => folder ? [...directory, folder] : directory;
      return detectMtoolEvidence({
        titles,
        list: (folder) => filesystem.list(checkedPath(root.volume, prefix(folder), false, filesystem)),
        checkFile(folder, name) {
          if (!safePart(name)) return null;
          let stat;
          const file = checkedPath(root.volume, [...prefix(folder), name], true, filesystem, (entry) => { stat = entry; });
          return { file, stat };
        },
        readSmallFile: ({ file, stat }, limit) => filesystem.readSmallFile?.(file, limit, stat),
      });
    },
    launchReasons: () => allowed ? new Map(allReleases.all().map((row) => [row.id, desktopLaunchReason(row, localeEmulator)])) : new Map(),
    launchState: () => new Map(allReleases.all().map((row) => [row.id, {
      desktopLaunchUnavailableReason: allowed ? desktopLaunchReason(row, localeEmulator) : null,
      launchMethodUnavailableReason: allowed ? baseLaunchReason(row, localeEmulator) : DESKTOP_DISABLED,
      launchPreference: preferenceOf(row),
    }])),
    async run(action, body) {
      if (!allowed) throw error(DESKTOP_DISABLED, 403, 'DESKTOP_DISABLED');
      const settingsOnly = action === 'launch-preference';
      const launchAction = action === 'launch' || settingsOnly;
      if (!launchAction && action !== 'open' && action !== 'open-save' && action !== 'open-fullsave') {
        throw error('未知桌面操作。', 400, 'DESKTOP_INVALID_ACTION');
      }
      const saveAction = action === 'open-save';
      const fullSaveAction = action === 'open-fullsave';
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw error('仅接受已入库版本的正整数 ID。', 400, 'DESKTOP_INVALID_ID');
      }
      const keys = Object.keys(body);
      if (keys.some((key) => key !== 'id' && !(saveAction && key === 'kind') && !(launchAction && key === 'method'))
        || !Number.isSafeInteger(body.id) || body.id <= 0) {
        throw error('仅接受已入库版本的正整数 ID，不接受自定义路径。', 400, 'DESKTOP_INVALID_ID');
      }
      const methodSpecified = launchAction && Object.hasOwn(body, 'method');
      if ((settingsOnly || methodSpecified) && !LAUNCH_METHODS.has(body.method) && !(action === 'launch' && body.method === 'saved')) {
        throw error('启动方式无效。', 400, 'DESKTOP_INVALID_METHOD');
      }
      if (saveAction && 'kind' in body && (typeof body.kind !== 'string' || !SAVE_KINDS.has(body.kind))) {
        throw error('存档类型无效。', 400, 'DESKTOP_UNSUPPORTED');
      }
      const row = releaseById.get(body.id);
      if (!row) throw error('找不到已入库的版本。', 404, 'DESKTOP_RELEASE_NOT_FOUND');
      if (inFlight.has(row.id)) throw error('正在处理该版本的桌面操作，请稍后再试。', 409, 'DESKTOP_BUSY');
      const root = row.rootMode === 'absolute' && drivePath(row.root);
      const release = parts(row.relPath);
      if (!root || !release) throw error('库根或版本路径无效，仅支持 Windows 盘符绝对库根。', 409, 'DESKTOP_UNSAFE_PATH');
      const directory = [...root.subdirs, ...release];
      inFlight.add(row.id);
      try {
        if (action === 'open') {
          const folder = checkedPath(root.volume, directory, false, filesystem);
          // Explorer's own command line recognizes comma-separated switches.
          if (folder.includes(',')) throw error('此目录包含资源管理器命令分隔符，请手动打开。', 409, 'DESKTOP_UNSAFE_PATH');
          try { await actions.open(folder); }
          catch { throw error('Windows 无法打开此目录；请检查资源管理器和访问权限。', 502, 'DESKTOP_OPEN_FAILED'); }
          return;
        }
        if (action === 'open-save') {
          // 只从数据库已登记的 save_location 里取路径，绝不接受浏览器传入的路径。
          const rows = releaseSaves.all(row.id);
          if (!rows.length) throw error('该版本还没有登记存档位置。', 409, 'DESKTOP_SAVE_MISSING');
          const matches = body.kind === undefined ? rows : rows.filter((entry) => entry.kind === body.kind);
          if (!matches.length) throw error(`该版本没有登记「${body.kind}」类型的存档位置。`, 409, 'DESKTOP_SAVE_MISSING');
          const save = matches[0];
          let folder;
          if (save.kind === 'in_game') {
            const relative = parts(save.path);
            if (!relative) throw error('已登记的游戏目录内存档路径不合法，已拒绝打开。', 409, 'DESKTOP_SAVE_UNSAFE');
            const releaseRoot = win32.join(root.volume, ...directory);
            folder = savableFolder(win32.join(releaseRoot, ...relative), filesystem);
            const remain = win32.relative(releaseRoot, folder);
            if (!remain || remain.startsWith('..') || win32.isAbsolute(remain)) {
              throw error('存档路径越出版本目录，已拒绝打开。', 409, 'DESKTOP_SAVE_UNSAFE');
            }
          } else {
            const { expanded, missing } = expandEnvironment(save.path);
            if (missing) throw error(`无法展开存档路径里的环境变量 %${missing}%。`, 409, 'DESKTOP_SAVE_MISSING');
            if (!drivePath(expanded)) throw error('已登记的存档路径不合法，已拒绝打开。', 409, 'DESKTOP_SAVE_UNSAFE');
            folder = savableFolder(expanded, filesystem);
          }
          if (folder.includes(',')) throw error('此目录包含资源管理器命令分隔符，请手动打开。', 409, 'DESKTOP_SAVE_UNSAFE');
          try { await actions.open(folder); }
          catch { throw error('Windows 无法打开此存档目录；请检查资源管理器和访问权限。', 502, 'DESKTOP_OPEN_FAILED'); }
          return;
        }
        if (action === 'open-fullsave') {
          // A-3: only open already-registered paths or a conventional 全CG存档 folder inside the release.
          const rows = releaseSaves.all(row.id);
          const tagged = rows.find((entry) => /全\s*CG|CG存档|全cg/i.test(entry.path));
          let folder = null;
          if (tagged) {
            if (tagged.kind === 'in_game') {
              const relative = parts(tagged.path);
              if (relative) {
                const releaseRoot = win32.join(root.volume, ...directory);
                folder = savableFolder(win32.join(releaseRoot, ...relative), filesystem);
                const remain = win32.relative(releaseRoot, folder);
                if (!remain || remain.startsWith('..') || win32.isAbsolute(remain)) {
                  throw error('全CG存档路径越出版本目录，已拒绝打开。', 409, 'DESKTOP_SAVE_UNSAFE');
                }
              }
            } else {
              const { expanded, missing } = expandEnvironment(tagged.path);
              if (!missing && drivePath(expanded)) folder = savableFolder(expanded, filesystem);
            }
          }
          if (!folder) {
            for (const name of ['全CG存档', '全CG', 'CG存档']) {
              try { folder = checkedPath(root.volume, [...directory, name], false, filesystem); break; }
              catch { /* try next conventional folder */ }
            }
          }
          if (!folder) throw error('该版本没有可打开的全CG存档目录（未登记且版本目录下也没有全CG存档文件夹）。', 409, 'DESKTOP_SAVE_MISSING');
          if (folder.includes(',')) throw error('此目录包含资源管理器命令分隔符，请手动打开。', 409, 'DESKTOP_SAVE_UNSAFE');
          try { await actions.open(folder); }
          catch { throw error('Windows 无法打开此全CG存档目录；请检查资源管理器和访问权限。', 502, 'DESKTOP_OPEN_FAILED'); }
          return;
        }
        const saved = preferenceOf(row);
        const method = methodSpecified ? body.method : (saved ? 'saved' : null);
        let launchRel = row.exe;
        const reason = method ? baseLaunchReason(row, localeEmulator) : desktopLaunchReason(row, localeEmulator);
        if (reason) throw error(reason, 409, 'DESKTOP_UNSUPPORTED');
        const identity = (stat) => [stat.dev, stat.ino, stat.birthtimeNs];
        let folderIdentity;
        const folder = checkedPath(root.volume, directory, false, filesystem, (stat) => { folderIdentity = identity(stat); });
        const confirmFolder = () => {
          assertCurrent(row);
          checkedPath(root.volume, directory, false, filesystem, (stat) => {
            if (identity(stat).some((value, index) => value !== folderIdentity[index])) throw changed();
          });
        };
        const useMtoolRuntime = method === 'mtool' || (method === 'saved' && saved?.method === 'mtool');
        if (method === 'saved') {
          if (!saved) throw error('该版本尚未记住启动方式，请先选择。', 409, 'DESKTOP_PREFERENCE_MISSING');
          if (useMtoolRuntime && saved.via !== 'runtime') throw reselectMtool();
          if (!useMtoolRuntime) launchRel = saved.launcherRel;
        } else if (method === 'manual') {
          if (pickerInFlight) throw error('已有文件选择窗口打开，请先完成或取消该选择。', 409, 'DESKTOP_PICKER_BUSY');
          let selected;
          pickerInFlight = true;
          try { selected = await actions.pickLaunchFile(folder); }
          catch (cause) {
            throw error(cause?.killed ? '等待文件选择超时，请重试。' : '无法打开 Windows 文件选择窗口，请重试。',
              cause?.killed ? 504 : 502, 'DESKTOP_PICKER_FAILED');
          } finally { pickerInFlight = false; }
          if (selected === null) return { preference: preferenceOf(releaseById.get(row.id)), cancelled: true };
          confirmFolder();
          launchRel = relativeSelection(folder, selected);
          if (launchRel === null) {
            throw error('请选择当前版本目录内的文件。', 409, 'DESKTOP_UNSAFE_PATH');
          }
        }
        const locale = row.locale && row.locale !== 'none' ? row.locale : null;
        if (useMtoolRuntime) {
          if (launchKindOf(launchRel) !== 'exe' || auxiliaryExe.test(win32.basename(launchRel))) {
            throw error('该版本未登记可交给 MTool 的游戏 EXE。请先在版本详情登记正确入口。',
              409, 'DESKTOP_MTOOL_GAME_EXE');
          }
          if (locale) {
            throw error('MTool 不能传递区域模拟。请关闭区域模拟，或改用手动选择。', 409, 'DESKTOP_MTOOL_CONFIG');
          }
        }
        const { chosen, target } = await resolveLaunchEntry(folder, launchRel, filesystem, actions);
        confirmFolder();
        if (target.kind === 'association' && locale) {
          throw error('通过 Windows 文件关联打开不能使用区域模拟。请改选游戏 EXE，或关闭区域模拟。', 409, 'DESKTOP_UNSUPPORTED');
        }
        const preference = useMtoolRuntime ? { method: 'mtool', launcherRel: chosen.relative, via: 'runtime' }
          : (method === 'manual' ? { method, launcherRel: chosen.relative } : saved);
        const runtime = useMtoolRuntime ? mtoolRuntime() : null;
        if (settingsOnly) {
          if (target.kind === 'association' && actions.checkAssociation) {
            try { await actions.checkAssociation(target.file, win32.dirname(target.file)); }
            catch (cause) {
              if (cause instanceof ReviewError) throw cause;
              throw error('无法验证 Windows 默认文件关联，请改选游戏入口或重试。', 502, 'DESKTOP_LAUNCH_FAILED');
            }
            confirmFolder();
            checkedLaunchEntry(folder, chosen.relative, filesystem);
          }
          savePreference(row, preference);
          return { preference, cancelled: false };
        }
        const rule = scanRules.get(row.engine);
        let launchBase = folder;
        if (!runtime && target.kind !== 'association' && rule?.needsAsciiPath && nonAscii(folder)) {
          launchBase = await ensureAsciiDirectory(folder, filesystem, actions);
          confirmFolder();
          checkedLaunchEntry(folder, chosen.relative, filesystem);
          if (chosen !== target) checkedLaunchEntry(folder, target.relative, filesystem);
        }
        const launchFile = win32.join(launchBase, target.relative);
        const cwd = win32.dirname(launchFile);
        let launched;
        try {
          if (runtime) {
            // Select the trusted NW.js app explicitly, then let MTool detect
            // the engine from the single absolute game executable argument.
            launched = await actions.launch(runtime.file, runtime.cwd, [`--nwapp=${runtime.cwd}`, launchFile]);
          } else if (target.kind === 'cmd') {
            if (shellMeta.test(launchFile)) throw error('批处理启动路径含命令解释器特殊字符。', 409, 'DESKTOP_UNSUPPORTED');
            launched = await actions.command(launchFile, cwd);
          } else if (target.kind === 'association') {
            launched = await actions.openAssociated(launchFile, cwd);
          } else {
            const wrapped = locale ? buildLaunch({ file: launchFile, cwd, locale, localeEmulator }) : { file: launchFile, cwd };
            launched = wrapped.args?.length ? await actions.launch(wrapped.file, wrapped.cwd, wrapped.args) : await actions.launch(wrapped.file, wrapped.cwd);
          }
        } catch (cause) {
          if (cause instanceof ReviewError) throw cause;
          throw error(`Windows 无法启动入口；${launchFailureHint(cause)}`, 502, 'DESKTOP_LAUNCH_FAILED');
        }
        if (LAUNCH_METHODS.has(method)) savePreference(row, preference);
        // MTool is not the game's process and may already be running.
        if (!useMtoolRuntime && Number.isInteger(launched?.pid) && launched.pid > 0) {
          sessionTracker?.start(row.id, launched.pid);
          const foreground = handlers ? handlers.bringGameToFront : bringGameToFront;
          if (foreground) void Promise.resolve().then(() => foreground(launched.pid)).catch(() => {});
        }
        if (method) return { preference, cancelled: false };
        // Keep the exact legacy {ok:true} HTTP envelope for id-only requests
        // before a saved method has been established.
      } finally { inFlight.delete(row.id); }
    },
    // Called when the local server closes so running play sessions are settled.
    dispose() { sessionTracker?.dispose?.(); },
  };
}

// The launcher passes only the trusted loopback address assigned to its server.
export function openPanelBrowser(port) {
  const windowsDir = process.env.SystemRoot;
  if (process.platform !== 'win32' || !drivePath(windowsDir) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('无法安全调用 Windows 默认浏览器。');
  }
  return detached(win32.join(windowsDir, 'System32', 'rundll32.exe'),
    ['url.dll,FileProtocolHandler', `http://127.0.0.1:${port}/`], { cwd: win32.join(windowsDir, 'System32') });
}
