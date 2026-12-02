// locale.mjs —— L-3 区域/乱码可选开关（Locale Emulator 可选依赖）
//
// 设计要点：
// - Locale Emulator 是可选的第三方工具：先看环境变量 LOCALE_EMULATOR_PATH（可指向目录或 LEProc.exe），
//   再按常见安装路径探测；每次探测只读 stat，不启动任何程序；
// - 只接受普通文件，目录则拼 LEProc.exe；链接/junction 一律不认，避免被重定向执行别的程序；
// - buildLaunch 只负责把「直接启动」改写成「经 LEProc 包裹」，真正的 spawn 仍由启动链路完成；
// - 区域值是用户可见选项（LOCALE_CHOICES），'none' 表示不模拟区域直接启动；
//   非 none 但找不到 Locale Emulator 时抛 409 LOCALE_UNAVAILABLE，由界面提示安装/设置路径。
//
// 对外契约：
//   LOCALE_CHOICES -> ['none','ja-JP','zh-CN']
//   findLocaleEmulator({ fs, env, candidates }) -> { procPath, source } | null
//   buildLaunch({ file, cwd, locale, localeEmulator }) -> { file, args, cwd, wrapper }

import { lstatSync } from 'node:fs';
import { win32 } from 'node:path';
import { ReviewError } from './review-store.mjs';

export const LOCALE_CHOICES = Object.freeze(['none', 'ja-JP', 'zh-CN']);
export const LOCALE_LABELS = Object.freeze({
  none: '直接启动（不模拟区域）',
  'ja-JP': '日语区域（ja-JP）',
  'zh-CN': '简体中文区域（zh-CN）',
});
export const LOCALE_EMULATOR_EXE = 'LEProc.exe';
export const COMMON_LOCALE_EMULATOR_PATHS = Object.freeze([
  'D:\\Locale Emulator\\LEProc.exe',
  'D:\\Tool\\Locale Emulator\\LEProc.exe',
  'C:\\Program Files\\Locale Emulator\\LEProc.exe',
  'C:\\Program Files (x86)\\Locale Emulator\\LEProc.exe',
  'D:\\LocaleEmulator\\LEProc.exe',
]);
const LE_NAME = /^LEProc(?:64)?\.exe$/i;

const nodeFs = { stat: (path, options) => lstatSync(path, options) };
const fail = (message, status = 400, code = 'INVALID') => { throw new ReviewError(message, status, code); };

function absolutePath(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const normalized = win32.normalize(value.trim());
  return /^[A-Za-z]:[\\/]/.test(normalized) ? normalized : null;
}

// 探测一个候选路径：文件必须是 LEProc.exe，目录则要求存在其中的 LEProc.exe；链接一律不认。
function probeCandidate(value, fileSystem, source) {
  const candidate = absolutePath(value);
  if (!candidate) return null;
  let stat;
  try { stat = fileSystem.stat(candidate, { bigint: true }); }
  catch { return null; }
  if (!stat || stat.isSymbolicLink()) return null;
  if (stat.isFile()) {
    return LE_NAME.test(win32.basename(candidate)) ? { procPath: candidate, source } : null;
  }
  if (!stat.isDirectory()) return null;
  const exe = win32.join(candidate, LOCALE_EMULATOR_EXE);
  let exeStat;
  try { exeStat = fileSystem.stat(exe, { bigint: true }); }
  catch { return null; }
  if (!exeStat || exeStat.isSymbolicLink() || !exeStat.isFile()) return null;
  return { procPath: exe, source };
}

// 查找 Locale Emulator 的 LEProc.exe。返回 { procPath, source }，source 为 env/candidate/common；
// 找不到返回 null（调用方据此决定是否允许区域模拟启动）。fs/env/candidates 均可注入测试。
export function findLocaleEmulator({ fs = nodeFs, env = process.env, candidates } = {}) {
  const fileSystem = fs ?? nodeFs;
  const environment = env ?? {};
  const fromEnv = probeCandidate(environment.LOCALE_EMULATOR_PATH, fileSystem, 'env');
  if (fromEnv) return fromEnv;
  if (Array.isArray(candidates)) {
    for (const candidate of candidates) {
      const found = probeCandidate(candidate, fileSystem, 'candidate');
      if (found) return found;
    }
    return null;
  }
  for (const candidate of COMMON_LOCALE_EMULATOR_PATHS) {
    const found = probeCandidate(candidate, fileSystem, 'common');
    if (found) return found;
  }
  return null;
}

// 把「直接启动某个文件」改写成「经 Locale Emulator 启动」。
// locale 为 none/null 时原样直接启动；非 none 但没有可用的 LEProc 时抛 409 LOCALE_UNAVAILABLE。
// 注：LE 的命令行在不同版本上有 -run / -runas <配置> 等区别；这里使用通用的 `-run <程序>`，
// 具体区域由 Locale Emulator 的全局/默认配置决定，install.locale 只记录用户选择供界面展示。
export function buildLaunch({ file, cwd = null, locale = 'none', localeEmulator = null } = {}) {
  if (typeof file !== 'string' || !file.trim()) fail('启动文件路径无效', 400, 'LAUNCH_FILE_INVALID');
  const choice = locale ?? 'none';
  if (!LOCALE_CHOICES.includes(choice)) {
    fail(`不支持的区域设置：${String(choice)}`, 400, 'LOCALE_INVALID');
  }
  const workingDir = typeof cwd === 'string' && cwd ? cwd : null;
  if (choice === 'none') return { file, args: [], cwd: workingDir, wrapper: 'direct' };

  const procPath = typeof localeEmulator === 'string' ? localeEmulator : localeEmulator?.procPath;
  if (typeof procPath !== 'string' || !procPath.trim()) {
    fail('未检测到 Locale Emulator，无法使用区域模拟启动；请安装后重试，或设置环境变量 LOCALE_EMULATOR_PATH。',
      409, 'LOCALE_UNAVAILABLE');
  }
  return { file: procPath.trim(), args: ['-run', file], cwd: workingDir, wrapper: 'locale-emulator' };
}
