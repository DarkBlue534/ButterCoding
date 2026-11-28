import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { inflateSync } from 'node:zlib';

const MAGIC = Buffer.from('5850330d0a200a1a8b6701', 'hex');
const HEADER_SIZE = MAGIC.length + 8;
const INVALID = Symbol('invalid or unsupported XP3');
const MAX_INDEX_BYTES = 8 * 1024 * 1024;
const MAX_INDEX_BLOCKS = 8;
const MAX_FILES = 32_768;
const MAX_NAME_WORDS = 1024;
const MAX_SEGMENTS = 256;
const MAX_CONFIG_BYTES = 256 * 1024;
const MAX_CONFIG_TOTAL = 2 * 1024 * 1024;
const MAX_CONFIGS = 32;
const MAX_RESULTS = 128;
const CONFIG_NAMES = new Set(['config.tjs', 'startup.tjs', 'config.ks', 'startup.ks']);
const literal = String.raw`("(?:[^"\\\r\n]|\\[^\r\n])*"|'(?:[^'\\\r\n]|\\[^\r\n])*')`;
const assignment = new RegExp(String.raw`^(?:var\s+|global\s*\.\s*)?(?:windowCaption|gameTitle|caption)\s*=\s*${literal}\s*;?$`);
const methodCall = new RegExp(String.raw`^System\s*\.\s*setTitle\s*\(\s*${literal}\s*\)\s*;?$`);

function check(condition) {
  if (!condition) throw INVALID;
}

function uint64(bytes, offset) {
  const low = bytes.readUInt32LE(offset);
  const high = bytes.readUInt32LE(offset + 4);
  check(high <= 0x1f_ffff);
  return high * 0x1_0000_0000 + low;
}

function exactReader(fd, fileSize) {
  return (position, size, cap) => {
    check(position >= 0 && size >= 0 && size <= cap && position <= fileSize - size);
    const bytes = Buffer.allocUnsafe(size);
    let done = 0;
    while (done < size) {
      const count = readSync(fd, bytes, done, size - done, position + done);
      check(count > 0);
      done += count;
    }
    return bytes;
  };
}

function decodeData(packed, expected, method, cap) {
  check(expected <= cap);
  if (method === 0) {
    check(packed.length === expected);
    return packed;
  }
  check(method === 1 && expected > 0);
  let decoded;
  try { decoded = inflateSync(packed, { maxOutputLength: expected, info: true }); }
  catch { throw INVALID; }
  check(decoded.buffer.length === expected && decoded.engine.bytesWritten === packed.length);
  return decoded.buffer;
}

function* chunks(bytes) {
  let cursor = 0;
  while (cursor < bytes.length) {
    check(bytes.length - cursor >= 12);
    const tag = bytes.toString('latin1', cursor, cursor + 4);
    const length = uint64(bytes, cursor + 4);
    cursor += 12;
    check(length <= bytes.length - cursor);
    yield [tag, bytes.subarray(cursor, cursor + length)];
    cursor += length;
  }
}

function configEntry(file, fileSize) {
  let info;
  let segments;
  let checksum;
  let hasTime = false;
  for (const [tag, contents] of chunks(file)) {
    if (tag === 'info') {
      check(!info && contents.length >= 22);
      info = contents;
    } else if (tag === 'segm') {
      check(!segments && contents.length % 28 === 0 && contents.length <= 28 * MAX_SEGMENTS);
      segments = contents;
    } else if (tag === 'adlr') {
      check(checksum === undefined && contents.length === 4);
      checksum = contents.readUInt32LE(0);
    } else if (tag === 'time') {
      check(!hasTime && contents.length === 8);
      hasTime = true;
    } else throw INVALID;
  }
  // Reject protection and unknown flags; never try filters, alternate name
  // tables, embedded archives, or other ways of opening protected content.
  check(info && segments && info.readUInt32LE(0) === 0);
  const size = uint64(info, 4);
  const packedSize = uint64(info, 12);
  const words = info.readUInt16LE(20);
  const end = 22 + words * 2;
  check(words > 0 && words <= MAX_NAME_WORDS && (info.length === end
    || (info.length === end + 2 && info.readUInt16LE(end) === 0)));
  const entry = info.toString('utf16le', 22, end).replaceAll('\\', '/');
  const parts = entry.split('/');
  const basename = parts.at(-1).toLowerCase();
  const candidate = CONFIG_NAMES.has(basename) && !/[:\x00-\x1f\x7f]/u.test(entry)
    && parts.every((part) => part !== '' && part !== '.' && part !== '..');

  let totalSize = 0;
  let totalPacked = 0;
  const ranges = [];
  for (let i = 0; i < segments.length; i += 28) {
    const method = segments.readUInt32LE(i);
    const position = uint64(segments, i + 4);
    const length = uint64(segments, i + 12);
    const packedLength = uint64(segments, i + 20);
    check((method === 0 || method === 1) && (method !== 0 || length === packedLength)
      && position <= fileSize - packedLength && (packedLength === 0 || position >= HEADER_SIZE)
      && length <= size - totalSize && packedLength <= packedSize - totalPacked);
    totalSize += length;
    totalPacked += packedLength;
    if (candidate) ranges.push({ position, length, packedLength, method });
  }
  check(totalSize === size && totalPacked === packedSize);
  if (candidate && size > 0 && size <= MAX_CONFIG_BYTES && packedSize <= MAX_CONFIG_BYTES) {
    return { entry, size, packedSize, checksum, ranges };
  }
  return null;
}

function readIndex(read, fileSize, first) {
  const occupied = [{ start: 0, end: HEADER_SIZE }];
  const seen = new Set();
  const configs = [];
  let indexOffset = first;
  let fileCount = 0;
  let remainingPacked = MAX_INDEX_BYTES;
  let remainingDecoded = MAX_INDEX_BYTES;
  let remainingConfig = MAX_CONFIG_TOTAL;
  let remainingConfigPacked = MAX_CONFIG_TOTAL;
  for (;;) {
    check(indexOffset >= HEADER_SIZE && !seen.has(indexOffset) && seen.size < MAX_INDEX_BLOCKS);
    seen.add(indexOffset);
    const prefix = read(indexOffset, 9, 9);
    const flags = prefix[0];
    check((flags & 0x7e) === 0);
    const method = flags & 1;
    const hasNext = (flags & 0x80) !== 0;
    const packedLength = uint64(prefix, 1);
    const size = method === 1 ? uint64(read(indexOffset + 9, 8, 8), 0) : packedLength;
    const position = indexOffset + (method === 1 ? 17 : 9);
    check(size <= remainingDecoded && packedLength <= remainingPacked);
    const packed = read(position, packedLength, remainingPacked);
    const index = decodeData(packed, size, method, remainingDecoded);
    remainingPacked -= packedLength;
    remainingDecoded -= size;
    for (const [tag, contents] of chunks(index)) {
      check(tag === 'File' && ++fileCount <= MAX_FILES);
      const config = configEntry(contents, fileSize);
      if (!config) continue;
      check(configs.length < MAX_CONFIGS && config.size <= remainingConfig
        && config.packedSize <= remainingConfigPacked);
      remainingConfig -= config.size;
      remainingConfigPacked -= config.packedSize;
      configs.push(config);
    }
    const end = position + packedLength;
    occupied.push({ start: indexOffset, end: end + (hasNext ? 8 : 0) });
    if (!hasNext) break;
    indexOffset = uint64(read(end, 8, 8), 0);
  }
  occupied.sort((a, b) => a.start - b.start);
  for (let i = 1; i < occupied.length; i++) check(occupied[i - 1].end <= occupied[i].start);
  return { occupied, configs };
}

function adler32(bytes) {
  let a = 1;
  let b = 0;
  for (const byte of bytes) {
    a = (a + byte) % 65521;
    b = (b + a) % 65521;
  }
  return b * 65536 + a;
}

function decodeText(bytes) {
  let encodings = ['utf-8', 'shift_jis'];
  if (bytes[0] === 0xff && bytes[1] === 0xfe) encodings = ['utf-16le'];
  else if (bytes[0] === 0xfe && bytes[1] === 0xff) encodings = ['utf-16be'];
  else if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) encodings = ['utf-8'];
  else if (bytes[0] === 0xfe && bytes[1] === 0xfe) return ''; // KiriKiri transformed script, not plaintext.
  for (const encoding of encodings) {
    try {
      const text = new TextDecoder(encoding, { fatal: true }).decode(bytes);
      return text.includes('\0') ? '' : text;
    } catch { /* Try the other plaintext encoding, if applicable. */ }
  }
  return '';
}

function unquote(literalValue) {
  const raw = literalValue.slice(1, -1);
  const escapes = /\\(?:([\\'"nt])|x([0-9a-f]{2})|u([0-9a-f]{4})|(.))/gi;
  let valid = true;
  const value = raw.replace(escapes, (_, basic, byte, word) => {
    if (byte || word) return String.fromCharCode(parseInt(byte || word, 16));
    if (basic === 'n') return '\n';
    if (basic === 't') return '\t';
    if (basic === '\\' || basic === "'" || basic === '"') return basic;
    valid = false;
    return '';
  }).trim();
  return valid && value.length <= 512 && !/[\x00-\x1f\x7f-\x9f]/u.test(value) ? value : '';
}

function* explicitTitles(text, kagScript) {
  let commentDepth = 0;
  let quote = '';
  for (const line of text.split(/\r\n|\n|\r/)) {
    const beganInQuote = quote !== '';
    if (kagScript && !commentDepth && !beganInQuote && line.trimStart().startsWith(';')) continue;
    let code = '';
    for (let i = 0; i < line.length; i++) {
      const char = line[i];
      const next = line[i + 1];
      if (commentDepth) {
        if (char === '*' && next === '/') { commentDepth--; i++; }
        else if (char === '/' && next === '*') { commentDepth++; i++; }
      } else if (quote) {
        code += char;
        if (char === '\\' && next !== undefined) { code += next; i++; }
        else if (char === quote) quote = '';
      } else if (char === '/' && next === '/') break;
      else if (char === '/' && next === '*') { commentDepth++; code += ' '; i++; }
      else {
        code += char;
        if (char === "'" || char === '"') quote = char;
      }
    }
    if (beganInQuote || quote) continue;
    code = code.trim();
    if (kagScript && code.startsWith(';')) continue;
    if (!kagScript && code.startsWith(';')) code = code.slice(1).trimStart();
    const match = assignment.exec(code) ?? methodCall.exec(code);
    if (match) {
      const title = unquote(match[1]);
      if (title) yield title;
    }
  }
}

/** Find explicit captions in named, plaintext KiriKiri XP3 config entries. */
export function readXp3TitleStrings(filePath) {
  const fd = openSync(filePath, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || !Number.isSafeInteger(stat.size)) return [];
    const read = exactReader(fd, stat.size);
    const header = read(0, HEADER_SIZE, HEADER_SIZE);
    check(header.subarray(0, MAGIC.length).equals(MAGIC));
    const { occupied, configs } = readIndex(read, stat.size, uint64(header, MAGIC.length));
    const result = [];
    for (const { entry, size, ranges, checksum } of configs) {
      const data = Buffer.allocUnsafe(size);
      let cursor = 0;
      for (const { position, length, packedLength, method } of ranges) {
        if (!length && !packedLength) continue;
        check(!occupied.some(({ start, end }) => position < end && start < position + packedLength));
        const packed = read(position, packedLength, MAX_CONFIG_BYTES);
        decodeData(packed, length, method, MAX_CONFIG_BYTES).copy(data, cursor);
        cursor += length;
      }
      if (checksum !== undefined) check(adler32(data) === checksum);
      const titles = new Set();
      for (const title of explicitTitles(decodeText(data), entry.toLowerCase().endsWith('.ks'))) {
        if (titles.has(title)) continue;
        check(result.length < MAX_RESULTS);
        titles.add(title);
        result.push({ entry, title });
      }
    }
    return result;
  } catch (error) {
    if (error === INVALID) return [];
    throw error;
  } finally {
    closeSync(fd);
  }
}
