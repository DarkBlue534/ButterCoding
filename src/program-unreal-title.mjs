// Only project-owned GeneralProjectSettings.ProjectDisplayedTitle is title evidence.
// Cooked Pak format reference: https://github.com/trumank/repak/tree/master/repak/src
import { createHash } from 'node:crypto';
import { gunzipSync, inflateSync } from 'node:zlib';

const CONFIG_LIMIT = 512 * 1024;
const INDEX_LIMIT = 8 * 1024 * 1024;
const MAX_ENTRIES = 200_000;
const KIND = 'unreal-project-display';
const CONFIG_GROUPS = [
  ['Config/Windows/WindowsGame.ini', 'Config/WindowsNoEditor/WindowsGame.ini', 'Config/Windows/WindowsNoEditorGame.ini', 'Config/WindowsNoEditor/WindowsNoEditorGame.ini'],
  ['Config/Windows/Game.ini', 'Config/WindowsNoEditor/Game.ini', 'Config/WindowsGame.ini'],
  ['Config/Game.ini'],
  ['Config/DefaultGame.ini'],
];
const configRank = new Map(CONFIG_GROUPS.flatMap((group, index) => group.map(path => [path.toLowerCase(), index])));
const literal = String.raw`"((?:[^"\\\r\n]|\\["\\nrt])*)"`;
const nsloctext = new RegExp(String.raw`^NSLOCTEXT\s*\(\s*${literal}\s*,\s*${literal}\s*,\s*${literal}\s*\)$`, 'u');
const invtext = new RegExp(String.raw`^INVTEXT\s*\(\s*${literal}\s*\)$`, 'u');
const quoted = new RegExp(`^${literal}$`, 'u');
const unquote = value => value.replace(/\\(["\\nrt])/gu, (_, c) => ({ n: '\n', r: '\r', t: '\t' })[c] ?? c);

function parseConfig(raw) {
  let active = false, title;
  for (const line of raw?.split(/\r\n?|\n/u) ?? []) {
    if (/^\s*\[/u.test(line)) {
      active = /^\s*\[\/Script\/EngineSettings\.GeneralProjectSettings\]\s*(?:[;#].*)?$/iu.test(line);
      continue;
    }
    if (!active) continue;
    const prop = /^\s*([+.!\-]?)ProjectDisplayedTitle\s*=\s*(.*?)\s*$/iu.exec(line);
    if (!prop) continue;
    if (prop[1]) return null;
    const value = prop[2];
    const encoded = nsloctext.exec(value)?.[3] ?? invtext.exec(value)?.[1] ?? quoted.exec(value)?.[1];
    const plain = encoded === undefined ? value : unquote(encoded);
    // Unresolved loc tables, history macros and malformed literals aren't titles.
    if (!plain || encoded === undefined && (/^["']/u.test(plain) || /^[A-Z][A-Z0-9_]+\s*\(/u.test(plain)
      || /^(?:NSLOCTEXT|LOCTEXT|INVTEXT|LOCTABLE|LOCGEN_\w+)\b/iu.test(plain))) return null;
    if (title !== undefined && title !== plain) return null;
    title = plain;
  }
  return title;
}

function decode(bytes, fstring = false) {
  const encoding = fstring ? 'utf-8'
    : bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le'
    : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8';
  return new TextDecoder(encoding, { fatal: true }).decode(bytes);
}

const fail = () => { throw new RangeError('Invalid or unsupported Unreal Pak structure'); };
const sha1 = bytes => createHash('sha1').update(bytes).digest();
class Cursor {
  constructor(bytes) { this.bytes = bytes; this.pos = 0; }
  get end() { return this.pos === this.bytes.length; }
  take(n) {
    if (!Number.isSafeInteger(n) || n < 0 || n > this.bytes.length - this.pos) return fail();
    this.pos += n;
    return this.bytes.subarray(this.pos - n, this.pos);
  }
  u8() { return this.take(1)[0]; }
  u32() { return this.take(4).readUInt32LE(); }
  i32() { return this.take(4).readInt32LE(); }
  u64() {
    const n = Number(this.take(8).readBigUInt64LE());
    return Number.isSafeInteger(n) ? n : fail();
  }
  count(max = MAX_ENTRIES) { const n = this.u32(); return n <= max ? n : fail(); }
  str() {
    const count = this.i32();
    if (!count) return '';
    if (Math.abs(count) > 4096) return fail();
    const bytes = this.take(count < 0 ? -2 * count : count);
    if (bytes[bytes.length - 1] || (count < 0 && bytes[bytes.length - 2])) return fail();
    return count < 0 ? new TextDecoder('utf-16le', { fatal: true }).decode(bytes.subarray(0, -2)) : decode(bytes.subarray(0, -1), true);
  }
}

function footer(read, size) {
  // Known stock modern FPakInfo footer, not a scan for magic anywhere in the file.
  const length = 221, prefix = 17;
  if (size < length) return null;
  const bytes = read(size - length, length);
  if (!bytes || bytes.readUInt32LE(prefix) !== 0x5a6f12e1 || bytes[prefix - 1] !== 0) return null;
  const version = bytes.readUInt32LE(prefix + 4);
  if (version !== 10 && version !== 11) return null;
  const ptr = new Cursor(bytes.subarray(prefix + 8));
  const indexOffset = ptr.u64(), indexSize = ptr.u64(), hash = ptr.take(20);
  const compression = Array.from({ length: 5 }, () => ptr.take(32).toString('ascii').replace(/\0.*$/us, '').toLowerCase());
  return { end: size - length, indexOffset, indexSize, hash, compression };
}

function verifyIndex(read, archive, offset, length, hash, min = 0) {
  if (!length || length > INDEX_LIMIT || offset < min || offset > archive.end - length) return fail();
  const bytes = read(offset, length);
  if (!bytes || !sha1(bytes).equals(hash)) return fail();
  return new Cursor(bytes);
}

function fullEntry(ptr) {
  const start = ptr.pos;
  const offset = ptr.u64(), packed = ptr.u64(), size = ptr.u64(), method = ptr.u32();
  const hash = ptr.take(20);
  const count = method ? ptr.count(65535) : 0;
  const blockData = ptr.take(count * 16);
  const flags = ptr.u8(), blockSize = ptr.u32();
  return { offset, packed, size, method, hash, flags, count, blockSize, blockData, headerSize: ptr.pos - start };
}

function encodedEntry(bytes, offset) {
  if (offset >= bytes.length) return fail();
  const ptr = new Cursor(bytes.subarray(offset));
  const bits = ptr.u32(), method = (bits >>> 23) & 63, flags = (bits >>> 22) & 1;
  const blockSize = (bits & 63) === 63 ? ptr.u32() : (bits & 63) << 11;
  const fileOffset = bits & 0x80000000 ? ptr.u32() : ptr.u64();
  const size = bits & 0x40000000 ? ptr.u32() : ptr.u64();
  const packed = !method ? size : bits & 0x20000000 ? ptr.u32() : ptr.u64();
  const count = (bits >>> 6) & 65535;
  const compressedLengths = count > 1 && !flags ? ptr.take(count * 4) : null;
  return { offset: fileOffset, size, packed, method, flags, count, blockSize, compressedLengths };
}

function unpack(read, archive, entry) {
  if (entry.flags || !entry.size || entry.size > CONFIG_LIMIT || !entry.packed || entry.packed > CONFIG_LIMIT || entry.count > 1024) return null;
  const headerSize = 53 + (entry.method ? 4 + 16 * entry.count : 0);
  if (entry.offset > archive.indexOffset - headerSize - entry.packed) return null;
  const raw = read(entry.offset, headerSize + entry.packed);
  if (!raw) return null;
  const header = fullEntry(new Cursor(raw.subarray(0, headerSize)));
  if (header.flags || header.headerSize !== headerSize || header.size !== entry.size || header.packed !== entry.packed
      || header.method !== entry.method || header.count !== entry.count || (header.offset !== 0 && header.offset !== entry.offset)
      || (entry.hash && !header.hash.equals(entry.hash)) || (entry.blockData && !entry.blockData.equals(header.blockData))) return null;
  const data = raw.subarray(headerSize);
  if (!sha1(data).equals(header.hash)) return null;
  if (!entry.method) return data.length === entry.size && !entry.count ? data : null;
  const method = archive.compression[entry.method - 1];
  const inflate = method === 'zlib' ? inflateSync : method === 'gzip' ? gunzipSync : null;
  if (!inflate || !entry.count || entry.count > 1 && (!header.blockSize || Math.ceil(entry.size / header.blockSize) !== entry.count)) return null;
  const blocks = new Cursor(header.blockData), output = [];
  let end = 0, used = 0;
  for (let i = 0; i < entry.count; i++) {
    const first = blocks.u64() - headerSize, last = blocks.u64() - headerSize;
    if (first !== end || last <= first || last > data.length || entry.compressedLengths && entry.compressedLengths.readUInt32LE(i * 4) !== last - first) return null;
    const limit = entry.count === 1 ? entry.size : Math.min(header.blockSize, entry.size - used);
    const chunk = inflate(data.subarray(first, last), { maxOutputLength: limit });
    if (chunk.length !== limit) return null;
    output.push(chunk);
    end = last; used += chunk.length;
  }
  return end === data.length && used === entry.size ? Buffer.concat(output, used) : null;
}

function readPak(read, size, project) {
  try {
    const archive = footer(read, size);
    if (!archive) return [];
    const index = verifyIndex(read, archive, archive.indexOffset, archive.indexSize, archive.hash);
    const projectKey = project.toLowerCase();
    const mount = index.str().toLowerCase();
    if (mount !== '../../../' && mount !== `../../../${projectKey}/`) return [];
    index.count(); // entry count
    index.take(8); // path-hash seed (resolve through the verified full directory index instead)
    const hasPathHash = index.u32();
    if (hasPathHash > 1) return [];
    if (hasPathHash) index.take(36);
    if (index.u32() !== 1) return [];
    const offset = index.u64(), bytes = index.u64(), hash = index.take(20);
    const encoded = index.take(index.u32());
    const full = [];
    for (let n = index.count(), i = 0; i < n; i++) full.push(fullEntry(index));
    if (!index.end) return [];
    const dirs = verifyIndex(read, archive, offset, bytes, hash, archive.indexOffset + archive.indexSize);
    const candidates = new Map();
    let seen = 0;
    for (let n = dirs.count(), i = 0; i < n; i++) {
      const directory = dirs.str().replace(/^\//u, '');
      const count = dirs.count();
      if ((seen += count) > MAX_ENTRIES) return [];
      for (let j = 0; j < count; j++) {
        const name = dirs.str(), location = dirs.i32();
        if (location === -2147483648 || name.includes('/') || directory && !directory.endsWith('/')) continue;
        const member = directory + name;
        const virtual = (mount + member.toLowerCase()).slice('../../../'.length);
        if (!virtual.startsWith(`${projectKey}/`)) continue;
        const key = virtual.slice(projectKey.length + 1);
        if (!configRank.has(key)) continue;
        if (candidates.has(key)) return [];
        candidates.set(key, { member, location });
      }
    }
    if (!dirs.end) return [];
    const rows = [];
    for (const [key, { member, location }] of candidates) {
      const entry = location >= 0 ? encodedEntry(encoded, location) : full[-location - 1];
      if (!entry) return [];
      let title = null;
      try {
        const content = unpack(read, archive, entry);
        if (content) title = parseConfig(decode(content));
      } catch { /* unreadable canonical config should not imply a weaker one applies */ }
      if (title !== undefined) rows.push({ title, member, rank: configRank.get(key) });
    }
    return rows;
  } catch {
    return [];
  }
}

export function readUnrealTitles({ exeStem, text, entries, inspect }) {
  if (typeof exeStem !== 'string' || !/^[^./\\:\u0000-\u001f][^/\\:\u0000-\u001f]*$/u.test(exeStem)) return [];
  const project = exeStem.replace(/-Win(?:32|64)-(?:Shipping|Development|Test)$/iu, '');
  if (!project) return [];
  const direct = entries('.').filter(x => x.isDirectory() && x.name.toLowerCase() === project.toLowerCase());
  if (direct.length > 1) return [];
  const paired = direct.length && entries(direct[0].name).some(x => x.isDirectory() && /^(?:Config|Content|Binaries)$/iu.test(x.name));
  const rel = name => paired ? `${direct[0].name}/${name}` : name;
  const rows = [];
  for (const [rank, files] of CONFIG_GROUPS.entries()) {
    for (const name of files) {
      const source = rel(name);
      const title = parseConfig(text(source, CONFIG_LIMIT));
      if (title !== undefined) rows.push({ title, rank, source });
    }
    // A loose cooked override takes priority without inspecting any archives.
    if (rows.length && rank < CONFIG_GROUPS.length - 1) break;
  }
  if (inspect && !rows.some(row => row.rank < CONFIG_GROUPS.length - 1)) {
    const pakDir = rel('Content/Paks');
    const files = entries(pakDir).filter(x => x.isFile() && /^[^/\\:\u0000-\u001f]+\.pak$/iu.test(x.name));
    if (files.length <= 12) for (const { name } of files) {
      const file = `${pakDir}/${name}`;
      for (const row of inspect(file, (read, size) => readPak(read, size, project)) ?? []) {
        rows.push({ title: row.title, rank: row.rank, source: `${file}!/${row.member}` });
      }
    }
  }
  const first = Math.min(...rows.map(row => row.rank));
  const selected = rows.filter(row => row.rank === first);
  if (selected.some(row => row.title === null) || new Set(selected.map(row => row.title.normalize('NFC'))).size !== 1) return [];
  return selected.map(({ title, source }) => ({ title, kind: KIND, source }));
}
