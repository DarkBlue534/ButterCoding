// 构建 Windows x64 免安装发行包。
// 固定 Node.js 版本与 SHA-256、固定时间戳与文件顺序，同一源码应得到相同 zip。
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildZip, readZip } from './lib/zip.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const packageJson = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
const VERSION = packageJson.version;
const PACKAGE_NAME = `ButterCoding-v${VERSION}-win-x64`;
const NODE_VERSION = 'v26.13.1';
const NODE_ZIP_SHA = 'e2edda75bfb089654705cf65a13b58933bfd5f57148e8ebda916f58a2474f1f7';
const NODE_URL = `https://nodejs.org/dist/${NODE_VERSION}/node-${NODE_VERSION}-win-x64.zip`;

// 公开仓库里只保留通用检查：绝对用户目录、本机运行目录、数据库文件等。
// 维护者如需扫描内部私有内容，请在发布流程里用仓库外的检查清单，不要把私有词写进公开源码。
const FORBIDDEN = [
  [/[A-Z]:\\Users\\/i, '绝对用户目录路径'],
  [/\.dsh[\\/]/i, '本机运行目录'],
  [/[A-Z]:\\Games\\/i, '示例库根之外的绝对路径'],
];

const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex');

function walk(directory, base = directory, result = []) {
  for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
    const absolute = join(directory, entry.name);
    if (entry.isDirectory()) walk(absolute, base, result);
    else if (entry.isFile()) result.push(relative(base, absolute).replaceAll('\\', '/'));
  }
  return result;
}

function textOf(data) {
  if (data.includes(0)) return null;
  try { return new TextDecoder('utf-8', { fatal: true }).decode(data); } catch { return null; }
}

function scan(entries) {
  const hits = [];
  for (const entry of entries) {
    const text = textOf(entry.data);
    if (!text) continue;
    for (const [pattern, label] of FORBIDDEN) {
      const match = pattern.exec(text);
      if (match) hits.push({ path: entry.name, label, sample: text.slice(Math.max(0, match.index - 40), match.index + 80).replace(/\s+/g, ' ') });
    }
  }
  return hits;
}

async function downloadNode(cachePath) {
  if (existsSync(cachePath)) {
    const data = readFileSync(cachePath);
    if (sha256(data) === NODE_ZIP_SHA) return data;
    rmSync(cachePath, { force: true });
  }
  console.log(`下载 Node.js ${NODE_VERSION}…`);
  const response = await fetch(NODE_URL, { redirect: 'follow' });
  if (!response.ok) throw new Error(`下载 Node.js 失败：HTTP ${response.status}`);
  const data = Buffer.from(await response.arrayBuffer());
  if (sha256(data) !== NODE_ZIP_SHA) throw new Error('Node.js 压缩包 SHA-256 与预期不符');
  mkdirSync(dirname(cachePath), { recursive: true });
  writeFileSync(cachePath, data);
  return data;
}

function extractNode(zipBuffer) {
  const entries = readZip(zipBuffer);
  const prefix = `node-${NODE_VERSION}-win-x64/`;
  const find = (name) => entries.find((entry) => entry.name === `${prefix}${name}`);
  const exe = find('node.exe');
  const license = find('LICENSE');
  if (!exe || !license) throw new Error('Node.js 压缩包缺少 node.exe 或 LICENSE');
  return { exe: exe.data, license: license.data };
}

function collect() {
  const files = [];
  const add = (repoPath, packagePath = repoPath) => {
    const absolute = join(ROOT, repoPath);
    if (!existsSync(absolute)) throw new Error(`缺少文件：${repoPath}`);
    files.push({ name: packagePath, data: readFileSync(absolute) });
  };
  for (const name of walk(join(ROOT, 'src'))) if (name.endsWith('.mjs')) add(`src/${name}`);
  for (const name of walk(join(ROOT, 'ui'))) add(`ui/${name}`);
  for (const name of walk(join(ROOT, 'data'))) add(`data/${name}`);
  for (const name of walk(join(ROOT, 'tools'))) if (name.endsWith('.mjs') || name.endsWith('.ps1')) add(`tools/${name}`);
  for (const name of walk(join(ROOT, 'tools', '7z'))) add(`tools/7z/${name}`);
  add('schema.sql');
  add('engines.json');
  add('启动 ButterCoding.cmd');
  add('LICENSE');
  add('examples/archive-client.mjs');
  add('examples/README.md');
  add('docs/快速上手.md', '快速上手.md');
  add('docs/外部归档接入.md', '外部归档接入.md');
  add('CHANGELOG.md', '更新日志.md');
  add('THIRD-PARTY-NOTICES.md', '第三方许可.md');
  return files;
}

async function main() {
  const args = process.argv.slice(2);
  const nodeZipArg = args.indexOf('--node-zip');
  const nodeZip = nodeZipArg >= 0 ? resolve(args[nodeZipArg + 1] ?? '') : join(ROOT, '.cache', `node-${NODE_VERSION}-win-x64.zip`);
  if (nodeZipArg >= 0 && !existsSync(nodeZip)) throw new Error(`找不到 --node-zip：${nodeZip}`);
  const node = extractNode(existsSync(nodeZip) ? readFileSync(nodeZip) : await downloadNode(nodeZip));

  const staging = join(ROOT, 'pack', PACKAGE_NAME);
  rmSync(join(ROOT, 'pack'), { recursive: true, force: true });
  mkdirSync(staging, { recursive: true });
  const files = collect();
  files.push({ name: 'runtime/node.exe', data: node.exe });
  files.push({ name: 'runtime/LICENSE', data: node.license });
  for (const file of files) {
    const target = join(staging, file.name);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, file.data);
  }

  const manifest = {
    name: 'ButterCoding',
    version: VERSION,
    platform: 'win-x64',
    portable: true,
    runtime: `Node.js ${NODE_VERSION}`,
    files: files.map((file) => ({ path: file.name, bytes: file.data.length, sha256: sha256(file.data) })),
  };
  const manifestData = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
  files.push({ name: 'PACKAGE-MANIFEST.json', data: manifestData });
  writeFileSync(join(staging, 'PACKAGE-MANIFEST.json'), manifestData);
  const sums = files.slice().sort((a, b) => a.name.localeCompare(b.name, 'en'))
    .map((file) => `${sha256(file.data)}  ${file.name}`).join('\n') + '\n';
  writeFileSync(join(staging, 'SHA256SUMS.txt'), sums);
  files.push({ name: 'SHA256SUMS.txt', data: Buffer.from(sums) });

  const hits = scan(files);
  if (hits.length) throw new Error(`发布包包含禁止内容：\n${hits.map((hit) => `${hit.path}（${hit.label}）`).join('\n')}`);

  const zip = buildZip(files.map((file) => ({ name: `${PACKAGE_NAME}/${file.name}`, data: file.data })));
  const dist = join(ROOT, 'dist');
  mkdirSync(dist, { recursive: true });
  const zipPath = join(dist, `${PACKAGE_NAME}.zip`);
  writeFileSync(zipPath, zip);
  const digest = sha256(zip);
  writeFileSync(`${zipPath}.sha256`, `${digest}  ${PACKAGE_NAME}.zip\n`);
  console.log(JSON.stringify({ version: VERSION, package: PACKAGE_NAME, zip: zipPath, sha256: digest,
    bytes: zip.length, files: files.length, runtime: NODE_VERSION }, null, 2));
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
