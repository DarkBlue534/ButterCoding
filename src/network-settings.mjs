// network-settings.mjs —— 联网资料查询开关（本机设置，与程序目录分离）
//
// 首次运行默认开启：自动资料检索只发送清理后的公开标题或作品编号，
// 不发送目录、路径、游戏文件或本地备注。用户可以随时关闭；关闭后
// 队列不发起请求、手动搜索返回明确错误，普通入库和启动不受影响。
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { win32 } from 'node:path';

export const NETWORK_SETTINGS_VERSION = 1;
export const NETWORK_SETTINGS_FILE = 'network.json';

const defaults = () => ({ lookupEnabled: true, noticeAcknowledged: false });

export function createNetworkSettings({ directory } = {}) {
  if (typeof directory !== 'string' || !/^[a-z]:[\\/]/i.test(directory)) throw new Error('联网设置需要本机数据目录');
  const file = win32.join(directory, NETWORK_SETTINGS_FILE);

  function read() {
    let text;
    try { text = readFileSync(file, 'utf8'); }
    catch (error) {
      if (error?.code === 'ENOENT') return defaults();
      throw Object.assign(new Error(`无法读取联网设置：${error.message}`), { code: 'NETWORK_SETTINGS_READ', status: 500 });
    }
    try {
      const value = JSON.parse(text);
      if (!value || typeof value !== 'object' || Array.isArray(value) || value.version !== NETWORK_SETTINGS_VERSION) return defaults();
      return {
        lookupEnabled: value.lookupEnabled !== false,
        noticeAcknowledged: value.noticeAcknowledged === true,
      };
    } catch { return defaults(); }
  }

  function write(next) {
    mkdirSync(directory, { recursive: true });
    const temp = win32.join(directory, `.network-${process.pid}-${Date.now()}.tmp`);
    let fd;
    try {
      fd = openSync(temp, 'w');
      writeFileSync(fd, `${JSON.stringify({ version: NETWORK_SETTINGS_VERSION, ...next }, null, 2)}\n`, 'utf8');
      fsyncSync(fd);
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
    try { renameSync(temp, file); } catch (error) {
      try { unlinkSync(temp); } catch { /* best effort */ }
      throw Object.assign(new Error(`无法保存联网设置：${error.message}`), { code: 'NETWORK_SETTINGS_WRITE', status: 500 });
    }
    return next;
  }

  return {
    file,
    read,
    set(patch = {}) {
      const current = read();
      const next = { ...current };
      if (typeof patch.lookupEnabled === 'boolean') next.lookupEnabled = patch.lookupEnabled;
      if (patch.noticeAcknowledged === true) next.noticeAcknowledged = true;
      return write(next);
    },
  };
}
