// NW.js can ship its app directory as package.nw/app.nw (ZIP). Only read the two
// canonical RPG Maker system entries; no path extraction, code loading or disk writes.
import { crc32, inflateRawSync } from 'node:zlib';

const PATHS = ['data/System.json', 'www/data/System.json'];
const MAX_DIRECTORY = 4 * 1024 * 1024;
const MAX_MEMBER = 2 * 1024 * 1024;
const utf8 = new TextDecoder('utf-8', { fatal: true });

export function parseRpgMakerSystem(raw) {
  try {
    const value = JSON.parse(raw);
    return value && typeof value.gameTitle === 'string' && (Array.isArray(value.actors) || Array.isArray(value.elements)
      || Number.isInteger(value.startMapId) || typeof value.currencyUnit === 'string') ? value.gameTitle : null;
  } catch { return null; }
}

export function readNwSystemTitles(readRange, size) {
  const read = (pos, len) => {
    if (!Number.isSafeInteger(pos) || !Number.isSafeInteger(len) || pos < 0 || len < 0 || pos + len > size) return null;
    const bytes = readRange(pos, len);
    return Buffer.isBuffer(bytes) && bytes.length === len ? bytes : null;
  };
  if (!Number.isSafeInteger(size) || size < 22 || !read(0, 4)?.equals(Buffer.from('PK\x03\x04', 'latin1'))) return [];
  const tail = read(Math.max(0, size - 65557), Math.min(size, 65557));
  if (!tail) return [];
  let end = tail.length - 22;
  for (; end >= 0; end--) {
    if (tail.readUInt32LE(end) === 0x06054b50 && end + 22 + tail.readUInt16LE(end + 20) === tail.length) break;
  }
  if (end < 0 || tail.readUInt32LE(end + 4) !== 0) return []; // split archives are not supported
  const count = tail.readUInt16LE(end + 10);
  const length = tail.readUInt32LE(end + 12), offset = tail.readUInt32LE(end + 16);
  if (!count || count !== tail.readUInt16LE(end + 8) || count > 16384 || length > MAX_DIRECTORY
    || offset + length !== size - tail.length + end) return [];
  const central = read(offset, length);
  if (!central) return [];
  const targets = new Map();
  let i = 0;
  for (let n = 0; n < count; n++) {
    if (i + 46 > length || central.readUInt32LE(i) !== 0x02014b50) return [];
    const nameLength = central.readUInt16LE(i + 28), extra = central.readUInt16LE(i + 30), comment = central.readUInt16LE(i + 32);
    const next = i + 46 + nameLength + extra + comment;
    if (next > length) return [];
    const name = central.subarray(i + 46, i + 46 + nameLength);
    const target = PATHS.find(path => name.equals(Buffer.from(path)));
    if (target) {
      if (targets.has(target)) return []; // ambiguous (cannot know which one the runtime sees)
      if (central.readUInt16LE(i + 34) !== 0) return [];
      targets.set(target, {
        name, flags: central.readUInt16LE(i + 8), method: central.readUInt16LE(i + 10), crc: central.readUInt32LE(i + 16),
        packed: central.readUInt32LE(i + 20), unpacked: central.readUInt32LE(i + 24), pos: central.readUInt32LE(i + 42),
      });
    }
    i = next;
  }
  if (i !== length) return [];
  const results = [];
  for (const [path, item] of targets) {
    const { name, flags, method, crc, packed, unpacked, pos } = item;
    // Allow UTF-8 names, deflate options and a trailing data descriptor; reject encryption.
    if (flags & ~0x080e || ![0, 8].includes(method) || !packed || !unpacked || packed > MAX_MEMBER + 65536
      || unpacked > MAX_MEMBER || (method === 0 && packed !== unpacked) || pos + 30 + name.length > offset) continue;
    const header = read(pos, 30 + name.length);
    if (!header || header.readUInt32LE(0) !== 0x04034b50 || header.readUInt16LE(6) !== flags
      || header.readUInt16LE(8) !== method || header.readUInt16LE(26) !== name.length || !header.subarray(30).equals(name)) continue;
    if (!(flags & 8) && (header.readUInt32LE(14) !== crc || header.readUInt32LE(18) !== packed || header.readUInt32LE(22) !== unpacked)) continue;
    const start = pos + header.length + header.readUInt16LE(28);
    if (start + packed > offset) continue;
    const body = read(start, packed);
    if (!body) continue;
    try {
      const bytes = method === 0 ? body : inflateRawSync(body, { maxOutputLength: unpacked });
      if (bytes.length !== unpacked || crc32(bytes) !== crc) continue;
      const title = parseRpgMakerSystem(utf8.decode(bytes));
      if (title) results.push({ path, title });
    } catch { /* malformed compressed/UTF-8 entry */ }
  }
  return results;
}
