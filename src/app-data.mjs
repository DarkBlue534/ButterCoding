// app-data.mjs —— 本机数据目录（数据库、设置）与程序目录分离。
// 默认 %LOCALAPPDATA%\ButterCoding；测试或便携部署可用 GAME_LIBRARY_DATA_DIR 覆盖。
import { win32 } from 'node:path';

export const APP_DATA_FOLDER = 'ButterCoding';
export const DATA_DIR_ENV = 'GAME_LIBRARY_DATA_DIR';

export function appDataDirectory(env = process.env) {
  const override = typeof env[DATA_DIR_ENV] === 'string' ? env[DATA_DIR_ENV].trim() : '';
  if (override) {
    if (!/^[a-z]:[\\/]/i.test(override)) throw new Error(`本机数据目录必须是盘符绝对路径：${override}`);
    return win32.resolve(override);
  }
  const base = env.LOCALAPPDATA || env.APPDATA;
  if (typeof base !== 'string' || !/^[a-z]:[\\/]/i.test(base)) throw new Error('无法确定本机数据目录（缺少 LOCALAPPDATA）。');
  return win32.join(base, APP_DATA_FOLDER);
}
