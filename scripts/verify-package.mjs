// 复核发行包：读取 zip、检查必需/禁止文件、清单与 SHA256SUMS 一致。
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readZip } from './lib/zip.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const { version } = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
const PACKAGE_NAME = `ButterCoding-v${version}-win-x64`;
const REQUIRED = [
  '启动 ButterCoding.cmd', 'runtime/node.exe', 'runtime/LICENSE', 'src/review-server.mjs',
  'ui/index.html', 'ui/app.js', 'schema.sql', 'engines.json', 'LICENSE',
  '快速上手.md', '更新日志.md', '第三方许可.md', '外部归档接入.md',
  'examples/archive-client.mjs', 'PACKAGE-MANIFEST.json', 'SHA256SUMS.txt',
  'tools/read-system-proxy.ps1',
  'tools/7z/7z.exe', 'tools/7z/7z.dll', 'tools/7z/License.txt',
];
const FORBIDDEN_NAMES = [/^test\//, /^scripts\//, /^docs\//, /^pack\//, /^dist\//, /\.db$/, /\.zip$/, /\.png$/i];
const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex');

const zipPath = process.argv[2] ?? join(ROOT, 'dist', `${PACKAGE_NAME}.zip`);
const buffer = readFileSync(zipPath);
const prefix = `${PACKAGE_NAME}/`;
const entries = readZip(buffer).map((entry) => ({
  ...entry,
  rel: entry.name.startsWith(prefix) ? entry.name.slice(prefix.length) : entry.name,
  prefixed: entry.name.startsWith(prefix),
}));
const names = entries.map((entry) => entry.rel);
const problems = [];
if (entries.some((entry) => !entry.prefixed)) problems.push('zip 条目没有统一的顶层目录');
for (const required of REQUIRED) if (!names.includes(required)) problems.push(`缺少必需文件：${required}`);
for (const name of names) if (FORBIDDEN_NAMES.some((pattern) => pattern.test(name))) problems.push(`不应发布：${name}`);

const manifest = entries.find((entry) => entry.rel === 'PACKAGE-MANIFEST.json');
if (manifest) {
  const parsed = JSON.parse(manifest.data.toString('utf8'));
  if (parsed.version !== version) problems.push(`清单版本不符：${parsed.version}`);
  const listed = new Map(parsed.files.map((file) => [file.path, file.sha256]));
  for (const entry of entries) {
    if (['PACKAGE-MANIFEST.json', 'SHA256SUMS.txt'].includes(entry.rel)) continue;
    if (!listed.has(entry.rel)) problems.push(`清单缺少条目：${entry.rel}`);
    else if (listed.get(entry.rel) !== sha256(entry.data)) problems.push(`清单哈希不符：${entry.rel}`);
  }
} else problems.push('缺少 PACKAGE-MANIFEST.json');

const sums = entries.find((entry) => entry.rel === 'SHA256SUMS.txt');
if (sums) {
  for (const line of sums.data.toString('utf8').trim().split('\n')) {
    const [hash, name] = line.split(/  (.*)/s);
    const entry = entries.find((candidate) => candidate.rel === name);
    if (!entry || sha256(entry.data) !== hash) problems.push(`SHA256SUMS 不符：${name}`);
  }
} else problems.push('缺少 SHA256SUMS.txt');

const shaFile = `${zipPath}.sha256`;
if (existsSync(shaFile) && readFileSync(shaFile, 'utf8').trim().split(/\s+/)[0] !== sha256(buffer)) {
  problems.push('.zip.sha256 与压缩包不一致');
}

const report = { ok: problems.length === 0, zip: zipPath, sha256: sha256(buffer), bytes: buffer.length,
  entries: names.length, version, problems };
console.log(JSON.stringify(report, null, 2));
if (!report.ok) process.exitCode = 1;
