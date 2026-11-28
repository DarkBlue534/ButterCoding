import { inflateSync } from 'node:zlib';

const MAGIC = Buffer.from('5850330d0a200a1a8b6701', 'hex');
const SCRIPT_LIMIT = 256 * 1024;
const INDEX_LIMIT = 8 * 1024 * 1024;
const PATHS = ['', 'system/', 'data/', 'data/system/'].flatMap(prefix =>
  ['Config.tjs', 'config.tjs', 'startup.tjs', 'Config.ks', 'config.ks', 'startup.ks'].map(name => `${prefix}${name}`));
const ARCHIVED = new Set(PATHS.map(path => path.toLowerCase()));
const literal = String.raw`("(?:[^"\\\r\n]|\\[^\r\n])*"|'(?:[^'\\\r\n]|\\[^\r\n])*')`;
const field = new RegExp(String.raw`^(?:(?:var|const)\s+(?:windowCaption|gameTitle)|(?:System\s*\.\s*title|(?:scWindow|global)\s*\.\s*caption|windowCaption))\s*=\s*${literal}\s*;?$`);
const method = new RegExp(String.raw`^System\s*\.\s*setTitle\s*\(\s*${literal}\s*\)\s*;?$`);

function quoteText(value) {
  let invalid = false;
  const raw = value.slice(1, -1).replace(/\\(?:(u[\da-f]{4}|x[\da-f]{2})|(.))/gi, (_match, code, escaped) => {
    if (code) return String.fromCharCode(parseInt(code.slice(1), 16));
    if (escaped === '\\' || escaped === '"' || escaped === "'") return escaped;
    invalid = true;
    return '';
  }).trim();
  return !invalid && raw.length <= 200 && /\p{L}/u.test(raw) && !/[\x00-\x1f\x7f-\x9f\ud800-\udfff]/u.test(raw) ? raw : null;
}

function captions(raw, path) {
  if (typeof raw !== 'string' || raw.includes('\0')) return [];
  const isKag = /\.ks$/i.test(path);
  const result = new Set();
  let depth = 0, inline = false, quote = '';
  for (const line of raw.split(/\r\n?|\n/)) {
    if (isKag && !depth && !quote) {
      const trimmed = line.trim();
      if (trimmed === '@iscript' || trimmed === '[iscript]') { inline = true; continue; }
      if (trimmed === '@endscript' || trimmed === '[endscript]') { inline = false; continue; }
      if (!inline || trimmed.startsWith(';')) continue;
    }
    let code = '';
    const continued = Boolean(quote);
    for (let i = 0; i < line.length; i++) {
      const c = line[i], n = line[i + 1];
      if (depth) {
        if (c === '*' && n === '/') { depth--; i++; }
        else if (c === '/' && n === '*') { depth++; i++; }
      } else if (quote) {
        code += c;
        if (c === '\\' && n !== undefined) code += line[++i];
        else if (c === quote) quote = '';
      } else if (c === '/' && n === '/') break;
      else if (c === '/' && n === '*') { depth++; code += ' '; i++; }
      else {
        if (c === '"' || c === "'") quote = c;
        code += c;
      }
    }
    if (continued || quote) continue;
    // A leading semicolon in a TJS config is a normal empty statement.
    code = code.trim().replace(/^;\s*/u, '');
    const match = field.exec(code) ?? method.exec(code);
    const title = match && quoteText(match[1]);
    if (title) result.add(title);
    if (result.size > 8) return [];
  }
  return [...result];
}

function decode(bytes) {
  if (bytes[0] === 0xfe && bytes[1] === 0xfe) return null; // transformed script
  const encodings = bytes[0] === 0xff && bytes[1] === 0xfe ? ['utf-16le']
    : bytes[0] === 0xfe && bytes[1] === 0xff ? ['utf-16be'] : ['utf-8', 'shift_jis'];
  for (const encoding of encodings) {
    try { return new TextDecoder(encoding, { fatal: true }).decode(bytes); } catch { /* next encoding */ }
  }
  return null;
}

const invalid = Symbol('invalid XP3');
function requireFormat(condition) { if (!condition) throw invalid; }
function u64(bytes, at) {
  const val = bytes.readBigUInt64LE(at);
  requireFormat(val <= BigInt(Number.MAX_SAFE_INTEGER));
  return Number(val);
}
function unpack(bytes, size, method, limit) {
  requireFormat(size <= limit && [0, 1].includes(method));
  if (!method) { requireFormat(bytes.length === size); return bytes; }
  requireFormat(size > 0);
  try {
    const result = inflateSync(bytes, { maxOutputLength: size, info: true });
    requireFormat(result.buffer.length === size && result.engine.bytesWritten === bytes.length);
    return result.buffer;
  } catch { throw invalid; }
}
function* chunks(bytes) {
  for (let at = 0; at < bytes.length;) {
    requireFormat(bytes.length - at >= 12);
    const length = u64(bytes, at + 4), end = at + 12 + length;
    requireFormat(end <= bytes.length);
    yield [bytes.toString('latin1', at, at + 4), bytes.subarray(at + 12, end)];
    at = end;
  }
}
function indexEntry(contents) {
  const fields = new Map();
  for (const [tag, bytes] of chunks(contents)) {
    requireFormat(['info', 'segm', 'adlr', 'time'].includes(tag) && !fields.has(tag));
    fields.set(tag, bytes);
  }
  const info = fields.get('info'), segm = fields.get('segm'), checksum = fields.get('adlr');
  requireFormat(info?.length >= 22 && segm?.length >= 28 && (!checksum || checksum.length === 4));
  const words = info.readUInt16LE(20), end = 22 + words * 2;
  requireFormat(words > 0 && words <= 1024 && (info.length === end || (info.length === end + 2 && !info.readUInt16LE(end))));
  const name = info.toString('utf16le', 22, end).replaceAll('\\', '/');
  if (!ARCHIVED.has(name.toLowerCase())) return null;
  // Only plaintext entries are eligible. A protected config cannot be replaced by a
  // similarly named plaintext entry in the same archive.
  if (info.readUInt32LE(0) !== 0 || segm.length !== 28) return { name };
  const size = u64(info, 4), packed = u64(info, 12), start = u64(segm, 4);
  if (!size || size > SCRIPT_LIMIT || !packed || packed > SCRIPT_LIMIT) return { name };
  requireFormat(size === u64(segm, 12) && packed === u64(segm, 20));
  return { name, size, packed, start, method: segm.readUInt32LE(0), checksum: checksum?.readUInt32LE(0) };
}
function adler32(bytes) {
  let a = 1, b = 0;
  for (const x of bytes) { a = (a + x) % 65521; b = (b + a) % 65521; }
  return b * 65536 + a;
}

export function readKirikiriArchiveCaptions(readRange, size) {
  if (!Number.isSafeInteger(size) || size < 28) return [];
  const read = (at, length) => {
    requireFormat(Number.isSafeInteger(at) && length <= INDEX_LIMIT && at >= 0 && length >= 0 && at <= size - length);
    const bytes = readRange(at, length);
    requireFormat(Buffer.isBuffer(bytes) && bytes.length === length);
    return bytes;
  };
  try {
    const header = read(0, 19);
    requireFormat(header.subarray(0, 11).equals(MAGIC));
    let index = u64(header, 11), budget = INDEX_LIMIT, packedBudget = INDEX_LIMIT, count = 0;
    const occupied = [[0, 19]], entries = new Map();
    for (let pass = 0; ; pass++) {
      requireFormat(pass < 8 && index >= 19 && !occupied.some(([start, end]) => index >= start && index < end));
      const prefix = read(index, 9), flags = prefix[0], packed = u64(prefix, 1);
      requireFormat((flags & 0x7e) === 0);
      const method = flags & 1, more = Boolean(flags & 0x80);
      const length = method ? u64(read(index + 9, 8), 0) : packed;
      const start = index + (method ? 17 : 9), after = start + packed;
      requireFormat(packed <= packedBudget && length <= budget);
      occupied.push([index, after + (more ? 8 : 0)]);
      for (const [tag, contents] of chunks(unpack(read(start, packed), length, method, budget))) {
        requireFormat(tag === 'File' && ++count <= 32768);
        const entry = indexEntry(contents);
        if (!entry) continue;
        const key = entry.name.toLowerCase();
        requireFormat(!entries.has(key));
        entries.set(key, entry);
      }
      budget -= length; packedBudget -= packed;
      if (!more) break;
      index = u64(read(after, 8), 0);
    }
    occupied.sort((a, b) => a[0] - b[0]);
    for (let i = 1; i < occupied.length; i++) requireFormat(occupied[i][0] >= occupied[i - 1][1]);
    const result = [];
    let total = 0;
    for (const { name, start, size: memberSize, packed, method, checksum } of entries.values()) {
      if (start === undefined || checksum === undefined) continue;
      requireFormat((total += memberSize) <= 2 * 1024 * 1024 && !occupied.some(([a, b]) => start < b && start + packed > a));
      const bytes = unpack(read(start, packed), memberSize, method, SCRIPT_LIMIT);
      if (adler32(bytes) !== checksum) continue;
      for (const title of captions(decode(bytes), name)) result.push({ title, name });
    }
    return result;
  } catch (error) {
    if (error === invalid) return [];
    throw error;
  }
}

export function readKirikiriTitles({ read, text, entries, exeStem }) {
  const kind = 'kirikiri-caption', results = [], sources = new Set();
  for (const path of PATHS) {
    const key = path.toLowerCase();
    if (sources.has(key)) continue;
    const matches = captions(text(path, SCRIPT_LIMIT, 'shift_jis'), path);
    if (matches.length) sources.add(key);
    for (const title of matches) results.push({ title, kind, source: path });
  }
  const archives = new Set(['data.xp3', 'system.xp3', 'startup.xp3', ...(exeStem ? [`${exeStem.toLowerCase()}.xp3`] : [])]);
  for (const entry of entries('.')) {
    if (!entry.isFile() || !archives.has(entry.name.toLowerCase())) continue;
    for (const { title, name } of read(entry.name, readKirikiriArchiveCaptions) ?? []) {
      results.push({ title, kind, source: `${entry.name}!/${name}` });
    }
  }
  return results;
}
