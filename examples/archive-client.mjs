#!/usr/bin/env node
// 外部归档示例客户端（通用，不绑定任何模型或代理）
//
// 它演示受支持的本地流程：
//   1. 只读预检（含查重提示）        POST /api/import/direct  execute:false
//   2. 用户明确确认后入库            POST /api/import/direct  execute:true, confirm:true
//   3. 新版本自动进入「新游戏资料审核」 GET  /api/metadata/imports
//
// 安全边界：只连本机 HTTP 服务，不绕过确认，不复制/移动不在参数里的目录，
// 不直接写数据库。遇到重复提示时必须由人明确决定，示例默认拒绝继续。
//
// 用法（Windows PowerShell，先启动 ButterCoding 并记下它打印的端口）：
//   node examples/archive-client.mjs --origin http://127.0.0.1:8647 \
//     --root "E:\Games" --path "E:\Incoming\示例游戏" --add-root
//   # 预检通过后，再加 --confirm 才真正入库：
//   node examples/archive-client.mjs --origin http://127.0.0.1:8647 \
//     --root "E:\Games" --path "E:\Incoming\示例游戏" --confirm
import { win32 } from 'node:path';

function usage(message) {
  if (message) console.error(`错误：${message}\n`);
  console.error(`用法：
  node examples/archive-client.mjs --origin <http://127.0.0.1:端口> --root <已登记库根> --path <游戏目录> [<游戏目录> …]
       [--add-root] [--confirm] [--accept-duplicates]

选项：
  --root               目标库根（盘符绝对路径；未登记时需 --add-root）
  --path               要入库的游戏目录，可重复或一次给多个
  --add-root           库根未登记时先登记（只写平台库，不移动文件）
  --confirm            明确确认后执行入库；不加时只做只读预检
  --accept-duplicates  预检发现同名/同路径时，允许继续（同路径只跳过，不覆盖）`);
  process.exit(message ? 2 : 0);
}

const values = { paths: [] };
for (let index = 2; index < process.argv.length; index++) {
  const arg = process.argv[index];
  const next = () => {
    const value = process.argv[++index];
    if (value === undefined) usage(`${arg} 缺少取值`);
    return value;
  };
  if (arg === '--origin') values.origin = next();
  else if (arg === '--root') values.root = next();
  else if (arg === '--path') values.paths.push(next());
  else if (arg === '--add-root') values.addRoot = true;
  else if (arg === '--confirm') values.confirm = true;
  else if (arg === '--accept-duplicates') values.acceptDuplicates = true;
  else if (arg === '--help' || arg === '-h') usage();
  else usage(`未知参数：${arg}`);
}
if (!values.origin) usage('需要 --origin');
if (!values.root) usage('需要 --root');
if (!values.paths.length) usage('至少给一个 --path');
if (!/^[a-z]:[\\/]/i.test(values.root)) usage('--root 必须是盘符绝对路径');

const origin = values.origin.replace(/\/+$/, '');
if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) usage('--origin 只接受本机 http://127.0.0.1:端口');

let csrf = null;
async function api(path, { method = 'GET', body } = {}) {
  const headers = { Accept: 'application/json', Origin: origin };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    if (!csrf) throw new Error('缺少本次会话的 CSRF 令牌，请先读取 /api/state');
    headers['X-CSRF-Token'] = csrf;
  }
  const response = await fetch(`${origin}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`${data.error ?? `HTTP ${response.status}`}${data.code ? `（${data.code}）` : ''}`);
  return data;
}

const key = (path) => win32.resolve(path).toLowerCase();

async function main() {
  const state = await api('/api/state');
  if (typeof state.csrf !== 'string' || !state.csrf) throw new Error('本地服务没有返回会话令牌');
  csrf = state.csrf;

  const roots = Array.isArray(state.libraryRoots) ? state.libraryRoots : [];
  let root = roots.find((entry) => entry?.path && key(entry.path) === key(values.root));
  if (!root) {
    if (!values.addRoot) throw new Error(`库根尚未登记：${values.root}\n先在界面「管理 → 库根」添加，或加 --add-root。`);
    const created = await api('/api/library-root', { method: 'POST', body: { action: 'save', label: '外部归档示例', path: win32.resolve(values.root) } });
    root = { id: created.id, path: win32.resolve(values.root) };
    console.log(`已登记库根 #${root.id}：${root.path}`);
  }

  console.log(`\n预检：${values.paths.length} 个目录 → 库根 ${root.path}`);
  const preview = await api('/api/import/direct', {
    method: 'POST', body: { root: root.path, paths: values.paths, execute: false },
  });
  for (const entry of preview.results ?? []) {
    if (entry.status !== 'ready') {
      console.log(`- [${entry.status}] ${entry.path}${entry.message ? `：${entry.message}` : ''}`);
      continue;
    }
    const hints = [];
    if (entry.matches?.length) hints.push(`${entry.matches.length} 条查重提示`);
    if (entry.pathConflict) hints.push('同一物理目录已被占用');
    console.log(`- [就绪] ${entry.name}（${entry.engine ?? '未知引擎'}）${hints.length ? `；${hints.join('；')}` : ''}`);
  }
  const blocked = (preview.results ?? []).filter((entry) => entry.status !== 'ready');
  const duplicated = (preview.results ?? []).filter((entry) => entry.status === 'ready' && (entry.matches?.length || entry.pathConflict));
  if (blocked.length) throw new Error('有目录未通过预检，未写入任何内容；请按上面的提示处理后重试。');

  if (!values.confirm) {
    console.log('\n这是只读预检，没有写入、复制或移动任何文件。');
    if (duplicated.length) console.log('存在查重提示；确认继续需要 --confirm 和 --accept-duplicates（同路径只会跳过）。');
    else console.log('确认无误后，加 --confirm 再运行一次即可入库。');
    return;
  }

  let duplicateDecisions = [];
  if (duplicated.length) {
    if (!values.acceptDuplicates) throw new Error('存在查重提示；核对后加 --accept-duplicates 才会继续（不会覆盖同路径）。');
    duplicateDecisions = duplicated.map((entry) => ({
      path: entry.path,
      reviewKey: entry.reviewKey,
      choice: entry.pathConflict ? 'skip' : 'import',
    }));
    for (const decision of duplicateDecisions) console.log(`- 查重决定：${decision.choice === 'skip' ? '跳过' : '仍然导入'} ${decision.path}`);
  }

  const result = await api('/api/import/direct', {
    method: 'POST',
    body: { root: root.path, paths: values.paths, execute: true, confirm: true, ...(duplicateDecisions.length && { duplicateDecisions }) },
  });
  const imported = (result.results ?? []).filter((entry) => entry.status === 'imported');
  const skipped = (result.results ?? []).filter((entry) => entry.status === 'skipped');
  for (const entry of imported) console.log(`- 已入库：#${entry.releaseId}（作品 #${entry.workId}）${entry.name}`);
  for (const entry of skipped) console.log(`- 已跳过：${entry.path}${entry.message ? `（${entry.message}）` : ''}`);
  if (!imported.length) { console.log('\n没有新增版本，因此没有新的资料审核项。'); return; }

  // 新版本会在后台进入「新游戏资料审核」；这里只读取状态，不替用户应用任何资料。
  await new Promise((done) => setTimeout(done, 800));
  const queue = await api('/api/metadata/imports');
  const wanted = new Set(imported.map((entry) => entry.releaseId));
  const rows = (queue.items ?? []).filter((item) => wanted.has(item.releaseId));
  console.log('\n新游戏资料审核（只读）：');
  if (!rows.length) {
    console.log('- 队列尚未显示这些版本；稍后打开界面的「新游戏资料审核」查看。');
  } else {
    for (const row of rows) console.log(`- 版本 #${row.releaseId}：${row.status}${row.errorCode ? `（${row.errorCode}）` : ''}`);
    console.log('请在界面的「新游戏资料审核」核对来源与字段后，由你确认应用；本示例不会自动应用或绑定编号。');
  }
}

main().catch((error) => {
  console.error(`\n失败：${error.message}`);
  process.exitCode = 1;
});
