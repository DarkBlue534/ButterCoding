import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { stat } from 'node:fs/promises';
import { win32 } from 'node:path';

const exec = promisify(execFile);
const utf8 = new TextDecoder('utf-8', { fatal: true });
const descriptions = {
  import: '选择游戏文件夹（可重复选择多个）',
  'library-root': '请选择存放游戏的库根文件夹',
  export: '请选择导出文件夹',
};
export const isFolderPickerPurpose = value => typeof value === 'string' && Object.hasOwn(descriptions, value);
const replyScript = String.raw`
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
function Write-PickerResult($value) {
  [Console]::WriteLine((@{ path = $value } | ConvertTo-Json -Compress))
}
`;
const dialogScript = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
$owner = [Windows.Forms.Form]::new()
$dialog = $null
try {
  $area = [Windows.Forms.Screen]::FromPoint([Windows.Forms.Cursor]::Position).WorkingArea
  $owner.FormBorderStyle = 'None'
  $owner.ShowInTaskbar = $false
  $owner.StartPosition = 'Manual'
  $owner.Bounds = [Drawing.Rectangle]::new([int]($area.X + $area.Width / 2), [int]($area.Y + $area.Height / 2), 1, 1)
  $owner.Opacity = 0
  $owner.TopMost = $true
  $owner.Show()
  $owner.Activate()
  $dialog = [Windows.Forms.FolderBrowserDialog]::new()
  $dialog.Description = $env:BC_FOLDER_PICKER_DESCRIPTION
  $dialog.ShowNewFolderButton = $false
  if ($dialog.ShowDialog($owner) -eq [Windows.Forms.DialogResult]::OK) {
    Write-PickerResult $dialog.SelectedPath
  } else { Write-PickerResult $null }
} finally {
  if ($null -ne $dialog) { $dialog.Dispose() }
  $owner.Dispose()
}
`;

// Windows PowerShell 5.1's redirected console can otherwise use the local OEM
// code page, irreversibly turning Japanese characters into '?' before Node reads it.
// -EncodedCommand also preserves the script regardless of the console's input page.
export async function runPickerPowerShell(script, env = {}) {
  const powershell = win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const command = Buffer.from(replyScript + script, 'utf16le').toString('base64');
  const { stdout } = await exec(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', command], {
    encoding: 'buffer', env: { ...process.env, ...env }, windowsHide: true, timeout: 120_000, maxBuffer: 32 * 1024,
  });
  const data = JSON.parse(utf8.decode(stdout));
  if (!data || (data.path !== null && typeof data.path !== 'string')) throw new Error('Invalid picker response');
  return data.path;
}

export function pickWindowsFolder(purpose) {
  if (!isFolderPickerPurpose(purpose)) throw new Error('Unsupported picker purpose');
  return runPickerPowerShell(dialogScript, { BC_FOLDER_PICKER_DESCRIPTION: descriptions[purpose] });
}

// Never strip, normalize Unicode, or rebuild a returned filename from its display label.
export async function validateWindowsPickedFolder(path) {
  if (path === null) return null;
  if (typeof path !== 'string' || !/^[A-Za-z]:[\\/]/u.test(path) || /[<>"|?*\u0000-\u001f]/u.test(path)
    || !(await stat(path)).isDirectory()) throw new Error('Invalid selected directory');
  return path;
}
