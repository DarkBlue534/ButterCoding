// Static title evidence from RPG Maker VX / VX Ace. Their F1 help defines
// RPG::System.@game_title; XP's @title_name is a graphic file name, not a
// title. Stock XP uses Game.ini [Game] Title and cannot be read here.
// https://www.rpg-maker.fr/dl/monos/aide/vx/source/rgss/gc_rpg_system.html
// https://miaowm5.github.io/RMVA-F1/RPGVXAcecn/rgss/gc_rpg_system.html
// https://www.rpg-maker.fr/dl/monos/aide/xp/source/rgss/gc_rpg_system.html
// https://www.rpg-maker.fr/dl/monos/aide/xp/source/rgss/rgss.html#game_ini
const MAX_SYSTEM_BYTES = 2 * 1024 * 1024;
const MAX_DEPTH = 64;
const MAX_VALUES = 100_000;
const MAX_COLLECTION = 20_000;
const MAX_FIELDS = 512;
const MAX_SYMBOLS = 4096;
const MAX_SYMBOL_BYTES = 512;
const MAX_TITLE_LENGTH = 200;
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const INVALID = Symbol('invalid RGSS data');
const invalid = () => { throw INVALID; };

// Marshal 4.8 subset used by stock System records, not a Ruby object loader.
// Traverse the complete stream, retaining only strings and reference slots;
// native _dump payloads (e.g. Table/Tone) are opaque byte sequences.
// https://docs.ruby-lang.org/en/3.4/marshal_rdoc.html
export function readRgssSystemTitle(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length > MAX_SYSTEM_BYTES) return null;
  let at = 0;
  let values = 0;
  const symbols = [];
  const objects = [];
  function byte() {
    if (at >= bytes.length) invalid();
    return bytes[at++];
  }
  function tag() { return String.fromCharCode(byte()); }
  function long() {
    const raw = byte();
    const lead = raw < 128 ? raw : raw - 256;
    if (!lead) return 0;
    if (lead > 4) return lead - 5;
    if (lead < -4) return lead + 5;
    const width = Math.abs(lead);
    let result = lead < 0 ? -(256 ** width) : 0;
    for (let i = 0; i < width; i++) result += byte() * 256 ** i;
    return result;
  }
  function count(limit, minBytes = 1) {
    const length = long();
    if (length < 0 || length > limit || length * minBytes > bytes.length - at) invalid();
    return length;
  }
  function byteSequence(limit = MAX_SYSTEM_BYTES) {
    const length = count(limit);
    const start = at;
    at += length;
    return bytes.subarray(start, at);
  }
  function symbol(t = tag()) {
    if (t === ';') {
      const i = long();
      if (i < 0 || i >= symbols.length) invalid();
      return symbols[i];
    }
    if (t !== ':' || symbols.length >= MAX_SYMBOLS) invalid();
    // Stock classes, ivars and encoding metadata use ASCII symbols. Also
    // accept plain UTF-8, but not arbitrary encoded/custom symbol wrappers.
    const name = UTF8.decode(byteSequence(MAX_SYMBOL_BYTES));
    symbols.push(name);
    return name;
  }
  function register(value = null) {
    // MAX_VALUES also caps the reference table, including cyclic collections.
    objects.push(value);
    return value;
  }
  function string() { return register({ bytes: byteSequence(), encoding: 'utf-8' }); }
  function ivars(depth, onField) {
    const length = count(MAX_FIELDS, 3);
    for (let i = 0; i < length; i++) {
      const name = symbol();
      const value = readValue(depth);
      onField?.(name, value);
    }
  }
  function annotated(depth) {
    const t = tag();
    if (t === 'u') {
      // Ruby 1.9 can put the _dump string's ivars here. Its reference slot
      // belongs to the native object, after reading any annotation values.
      symbol();
      byteSequence();
      ivars(depth + 1);
      return register();
    }
    if (t !== '"') invalid();
    const result = string();
    let hasEncoding = false;
    ivars(depth + 1, (name, value) => {
      if (name !== 'E' && name !== 'encoding') return;
      if (hasEncoding) invalid();
      hasEncoding = true;
      if (name === 'E') {
        if (value !== true && value !== false) invalid();
        result.encoding = value ? 'utf-8' : 'us-ascii';
        return;
      }
      if (!value?.bytes || value.bytes.length > 32) invalid();
      const encoding = UTF8.decode(value.bytes).toLowerCase();
      // Unknown encodings on unrelated fields need not obscure the title.
      result.encoding = encoding === 'utf-8' || encoding === 'us-ascii' ? encoding : null;
    });
    return result;
  }
  function readValue(depth) {
    if (depth > MAX_DEPTH || ++values > MAX_VALUES) invalid();
    const t = tag();
    switch (t) {
      case '0': return null;
      case 'T': return true;
      case 'F': return false;
      case 'i': long(); return null;
      case ':': case ';': symbol(t); return null;
      case '@': {
        const i = long();
        if (i < 0 || i >= objects.length) invalid();
        return objects[i];
      }
      case '"': return string();
      case 'I': return annotated(depth);
      case 'u': symbol(); byteSequence(); return register();
      case 'f': byteSequence(128); return register();
      case 'l': {
        const sign = tag();
        if (sign !== '+' && sign !== '-') invalid();
        const digits = count(512, 2);
        at += digits * 2;
        return register();
      }
      case 'o': symbol(); register(); ivars(depth + 1); return null;
      case '[': case '{': case '}': {
        register();
        const arity = t === '[' ? 1 : 2;
        const length = count(MAX_COLLECTION, arity) * arity;
        for (let i = 0; i < length; i++) readValue(depth + 1);
        if (t === '}') readValue(depth + 1);
        return null;
      }
      default: return invalid();
    }
  }
  try {
    if (byte() !== 4 || byte() !== 8 || tag() !== 'o' || symbol() !== 'RPG::System') return null;
    register(); // The root object occupies slot zero, even for back-references.
    const fields = new Set();
    let title;
    ivars(1, (name, value) => {
      if (!name.startsWith('@') || fields.has(name)) invalid();
      fields.add(name);
      if (name === '@game_title') title = value;
    });
    if (at !== bytes.length || !title?.encoding || title.bytes.length > MAX_TITLE_LENGTH * 4) return null;
    if (title.encoding === 'us-ascii' && title.bytes.some(b => b > 0x7f)) return null;
    const text = UTF8.decode(title.bytes);
    if (/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\ufffd\ufeff]/u.test(text)) return null;
    const trimmed = text.trim();
    return trimmed.length && trimmed.length <= MAX_TITLE_LENGTH ? trimmed : null;
  } catch (error) {
    if (error === INVALID || error instanceof TypeError) return null;
    throw error;
  }
}

const MAX_DIRECTORY_BYTES = 4 * 1024 * 1024;
const MAX_ENTRIES = 8192;
const MAX_NAME_BYTES = 1024;
const ARCHIVE_MAGIC = [0x52, 0x47, 0x53, 0x53, 0x41, 0x44, 0]; // RGSSAD\0
const nextKey = key => (Math.imul(key, 7) + 3) >>> 0;
const u32 = (bytes, at = 0) => (bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16) | (bytes[at + 3] << 24)) >>> 0;
const xorWord = (bytes, at, key) => (u32(bytes, at) ^ key) >>> 0;
const keyByte = (key, i) => (key >>> ((i & 3) * 8)) & 0xff;
const canonicalPathByte = b => b === 0x5c ? 0x2f : b >= 0x41 && b <= 0x5a ? b + 0x20 : b;

// Compare only the exact expected data member, with ASCII case-folding and
// either separator. Other filenames are opaque (they may not be UTF-8).
function matchesMember(bytes, wanted, getByte) {
  let matches = bytes.length === wanted.length;
  for (let i = 0; i < bytes.length; i++) {
    const b = getByte(bytes[i], i);
    if (!b) invalid();
    if (matches && canonicalPathByte(b) !== wanted.charCodeAt(i)) matches = false;
  }
  return matches;
}

// RGSSAD v3: u32 seed, XOR directory, and a zero decoded offset terminator.
// v1: rolling-key headers interleaved with payloads; payload bytes do not
// advance the directory key. Both use a per-member rolling key by u32.
// https://reverseengineering.wiki/index.php/Format:RGSSAD
// https://github.com/Ancurio/mkxp/blob/master/src/rgssad.cpp
function findV3Member(read, size, wanted) {
  const key = (Math.imul(u32(read(8, 4)), 9) + 3) >>> 0;
  let at = 12;
  let firstPayload = size;
  let found;
  const ranges = [];
  const directory = (n) => {
    if (at + n > Math.min(firstPayload, MAX_DIRECTORY_BYTES)) invalid();
    const part = read(at, n);
    at += n;
    return part;
  };
  for (;;) {
    const offset = xorWord(directory(4), 0, key);
    if (!offset) break;
    if (ranges.length >= MAX_ENTRIES) invalid();
    firstPayload = Math.min(firstPayload, offset);
    const fields = directory(12);
    const length = xorWord(fields, 0, key);
    const memberKey = xorWord(fields, 4, key);
    const nameLength = xorWord(fields, 8, key);
    if (!nameLength || nameLength > MAX_NAME_BYTES || offset + length > size) invalid();
    const name = directory(nameLength);
    const entry = { offset, length, key: memberKey };
    ranges.push(entry);
    if (matchesMember(name, wanted, (b, i) => b ^ keyByte(key, i))) {
      if (found) invalid();
      found = entry;
    }
  }
  // A claimed System must not alias bytes from another member.
  if (found && ranges.some(r => r !== found && r.length && r.offset < found.offset + found.length
    && found.offset < r.offset + r.length)) invalid();
  return found;
}

function findV1Member(read, size, wanted) {
  let key = 0xdeadcafe;
  let at = 8;
  let metadata = at;
  let entries = 0;
  let found;
  while (at < size) {
    if (++entries > MAX_ENTRIES) invalid();
    const n = xorWord(read(at, 4), 0, key);
    key = nextKey(key);
    if (!n || n > MAX_NAME_BYTES || (metadata += 8 + n) > MAX_DIRECTORY_BYTES) invalid();
    const header = read(at + 4, n + 4);
    const matches = matchesMember(header.subarray(0, n), wanted, b => {
      const value = b ^ (key & 0xff);
      key = nextKey(key);
      return value;
    });
    const length = xorWord(header, n, key);
    key = nextKey(key);
    const offset = at + n + 8;
    if (length > size - offset) invalid();
    if (matches) {
      if (found) invalid();
      found = { offset, length, key };
    }
    at = offset + length;
  }
  return found;
}

/** readRange(offset, length) synchronously returns exactly that many bytes. */
export function readRgssArchiveSystem(readRange, size, member) {
  if (typeof readRange !== 'function' || !Number.isSafeInteger(size) || size < 8 || typeof member !== 'string') return null;
  const wanted = member.replaceAll('\\', '/').toLowerCase();
  const version = wanted === 'data/system.rvdata2' ? 3 : wanted === 'data/system.rvdata' ? 1 : null;
  if (version === null) return null;
  function read(offset, length) {
    if (offset < 0 || length < 0 || offset > size - length) invalid();
    const bytes = readRange(offset, length);
    if (!(bytes instanceof Uint8Array) || bytes.length !== length) invalid();
    return bytes;
  }
  try {
    const header = read(0, 8);
    if (header[7] !== version || ARCHIVE_MAGIC.some((b, i) => b !== header[i])) return null;
    const entry = version === 3 ? findV3Member(read, size, wanted) : findV1Member(read, size, wanted);
    if (!entry?.length || entry.length > MAX_SYSTEM_BYTES) return null;
    const bytes = new Uint8Array(read(entry.offset, entry.length));
    let key = entry.key;
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] ^= keyByte(key, i);
      if ((i & 3) === 3) key = nextKey(key);
    }
    return readRgssSystemTitle(bytes);
  } catch {
    return null;
  }
}
