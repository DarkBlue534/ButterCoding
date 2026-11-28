// Reads only PlayerSettings identity from a Windows player SerializedFile.
// Format references (layout facts only): AssetStudio SerializedFile format and
// https://github.com/unity-technologies/unitydatatools/tree/main/TestCommon/Data
const PLAYER_SETTINGS = 129;
const MAX_METADATA = 4 * 1024 * 1024;
const MAX_TYPES = 16_384;
const MAX_OBJECTS = 131_072;
const MAX_TREE_NODES = 65_536;
const MAX_PREFIX = 512;
const MAX_STRING = 1024;
const INVALID = Symbol('invalid or unsupported Unity SerializedFile');
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const ALIGN_BYTES = 0x4000;
const COMMON = new Map([[49, 'Array'], [55, 'Base'], [76, 'bool'], [81, 'char'], [106, 'data'],
  [208, 'GUID'], [222, 'int'], [795, 'size'], [807, 'SInt32'], [840, 'string'], [914, 'UInt32'], [934, 'unsigned int']]);

function check(condition) {
  if (!condition) throw INVALID;
}

function safeLong(value) {
  check(value <= BigInt(Number.MAX_SAFE_INTEGER));
  return Number(value);
}

function align4(offset) {
  return offset + (4 - offset % 4) % 4;
}

class Cursor {
  constructor(bytes, little) {
    this.bytes = bytes;
    this.little = little;
    this.at = 0;
  }
  take(n) {
    const at = this.at;
    check(n >= 0 && n <= this.bytes.length - at);
    this.at += n;
    return at;
  }
  align() { this.take(align4(this.at) - this.at); }
  u8() { return this.bytes[this.take(1)]; }
  u16() { return this.little ? this.bytes.readUInt16LE(this.take(2)) : this.bytes.readUInt16BE(this.take(2)); }
  u32() { return this.little ? this.bytes.readUInt32LE(this.take(4)) : this.bytes.readUInt32BE(this.take(4)); }
  i32() { return this.u32() | 0; }
  u64() { return safeLong(this.little ? this.bytes.readBigUInt64LE(this.take(8)) : this.bytes.readBigUInt64BE(this.take(8))); }
  count(max) {
    const n = this.u32();
    check(n <= max);
    return n;
  }
  bool() {
    const n = this.u8();
    check(n <= 1);
    return n === 1;
  }
  cString(max = 512) {
    const buf = this.bytes.subarray(this.at, this.at + max + 1);
    const length = buf.indexOf(0);
    check(length >= 0);
    this.take(length + 1);
    return buf.toString('latin1', 0, length);
  }
  buffer(n) { const start = this.take(n); return this.bytes.subarray(start, this.at); }
}

function parseHeader(read, size) {
  const first = read(0, 20);
  const revision = first.readUInt32BE(8);
  check(revision >= 9 && revision <= 23);
  check(first[16] <= 1 && first[17] === 0 && first[18] === 0 && first[19] === 0);
  const headerSize = revision < 22 ? 20 : 48;
  let metadataSize, fileSize, dataOffset;
  if (revision < 22) {
    metadataSize = first.readUInt32BE(0);
    fileSize = first.readUInt32BE(4);
    dataOffset = first.readUInt32BE(12);
  } else {
    const extra = read(20, 28);
    metadataSize = extra.readUInt32BE(0);
    fileSize = safeLong(extra.readBigUInt64BE(4));
    dataOffset = safeLong(extra.readBigUInt64BE(12));
  }
  check(fileSize === size && metadataSize <= MAX_METADATA && metadataSize > 0
    && dataOffset >= headerSize + metadataSize && dataOffset <= size && dataOffset % 4 === 0);
  return { revision, headerSize, metadataSize, dataOffset, little: first[16] === 0 };
}

function treeString(strings, offset) {
  if (offset >= 0x8000_0000) return COMMON.get(offset - 0x8000_0000);
  check(offset < strings.length);
  const data = strings.subarray(offset, offset + 513);
  const length = data.indexOf(0);
  check(length > 0);
  return data.toString('latin1', 0, length);
}

function readBlobTree(cursor, revision, inspect) {
  const count = cursor.count(MAX_TREE_NODES);
  const stringLength = cursor.u32();
  const stride = revision >= 19 ? 32 : 24;
  const entries = cursor.buffer(count * stride);
  const strings = cursor.buffer(stringLength);
  if (!inspect) return null;
  const nodes = [];
  const row = new Cursor(entries, cursor.little);
  for (let i = 0; i < count; i++) {
    row.take(2);
    const depth = row.u8();
    const flags = row.u8();
    const type = treeString(strings, row.u32());
    const name = treeString(strings, row.u32());
    const size = row.i32();
    row.take(4);
    const meta = row.u32();
    row.take(stride - 24);
    check(i === 0 ? depth === 0 : depth > 0 && depth <= nodes[i - 1].depth + 1);
    nodes.push({ depth, type, name, size, flags, meta });
  }
  return nodes;
}

function readLegacyTree(cursor, inspect) {
  // v9/v11 recursively encode nodes; use an explicit stack to cap nesting.
  const pending = [1];
  const nodes = inspect ? [] : null;
  let count = 0;
  while (pending.length) {
    const depth = pending.length - 1;
    if (pending[depth] === 0) { pending.pop(); continue; }
    check(++count <= MAX_TREE_NODES && depth < 64);
    --pending[depth];
    const type = cursor.cString(), name = cursor.cString(), size = cursor.i32();
    cursor.take(4); // node index
    const flags = cursor.u32();
    cursor.take(4); // node revision
    const meta = cursor.u32();
    const children = cursor.count(MAX_TREE_NODES);
    if (children) pending.push(children);
    if (inspect) nodes.push({ depth, type, name, size, flags, meta });
  }
  return nodes;
}

function readTreeInfo(cursor, inspect) {
  cursor.take(16); // TypeTree hash, possibly referring to a separate file
  const bytes = cursor.buffer(cursor.u32());
  if (!bytes.length || !inspect) return null;
  const blob = new Cursor(bytes, cursor.little);
  check(blob.buffer(4).toString('latin1') === 'mhtt');
  const treeRevision = blob.u32();
  check(treeRevision === 23);
  const nodes = readBlobTree(blob, treeRevision, true);
  blob.take(blob.count(MAX_TYPES) * 16); // hashes of referenced subtrees
  check(blob.at === bytes.length);
  return nodes;
}

function typeRecord(cursor, revision, typeTrees, isReference = false) {
  const classId = cursor.i32();
  const stripped = revision >= 16 && cursor.bool();
  const scriptIndex = revision >= 17 ? cursor.u16() : 0xffff;
  if (revision >= 13) {
    const scriptHash = (revision < 16 ? classId < 0 : classId === 114) || (isReference && scriptIndex < 0x8000);
    cursor.take(scriptHash ? 32 : 16);
  }
  let nodes = null;
  if (typeTrees) {
    const inspect = classId === PLAYER_SETTINGS && !isReference;
    if (revision >= 23) nodes = readTreeInfo(cursor, inspect);
    else if (revision >= 12 || revision === 10) nodes = readBlobTree(cursor, revision, inspect);
    else nodes = readLegacyTree(cursor, inspect);
    if (revision >= 21) {
      if (isReference) {
        cursor.cString(); cursor.cString(); cursor.cString();
      } else cursor.take(cursor.count(MAX_TYPES) * 4);
    }
  }
  return { classId, stripped, nodes };
}

function finishMetadata(cursor, revision, typeTrees) {
  if (revision >= 11) {
    const scripts = cursor.count(MAX_OBJECTS);
    for (let i = 0; i < scripts; i++) {
      cursor.take(4);
      if (revision >= 14) cursor.align();
      cursor.take(revision >= 14 ? 8 : 4);
    }
  }
  const externals = cursor.count(MAX_OBJECTS);
  for (let i = 0; i < externals; i++) {
    cursor.cString(4096); cursor.take(20); cursor.cString(4096);
  }
  if (revision >= 20) {
    const refs = cursor.count(MAX_TYPES);
    for (let i = 0; i < refs; i++) typeRecord(cursor, revision, typeTrees, true);
  }
  cursor.cString(4096); // userInformation
  check(cursor.at === cursor.bytes.length);
}

function findPlayerSettings(cursor, header, size, typeTrees) {
  const { revision, dataOffset } = header;
  const count = cursor.count(MAX_TYPES);
  const types = [], byClass = new Map();
  for (let i = 0; i < count; i++) {
    const type = typeRecord(cursor, revision, typeTrees);
    types.push(type);
    if (revision < 16) {
      check(type.classId !== PLAYER_SETTINGS || !byClass.has(PLAYER_SETTINGS));
      byClass.set(type.classId, type);
    }
  }
  const bigId = revision < 14 && cursor.count(1) === 1;
  const objectCount = cursor.count(MAX_OBJECTS);
  if (!types.some(type => type.classId === PLAYER_SETTINGS)) return null;
  const ranges = [];
  let player = null;
  for (let i = 0; i < objectCount; i++) {
    if (revision >= 14) cursor.align();
    cursor.take(revision >= 14 || bigId ? 8 : 4); // path ID
    const relative = revision >= 22 ? cursor.u64() : cursor.u32();
    const length = cursor.u32();
    const typeId = cursor.i32();
    const classId = revision < 16 ? cursor.u16() : types[typeId]?.classId;
    const type = revision < 16 ? byClass.get(typeId) : types[typeId];
    cursor.take(revision < 17 ? 2 : 0); // destroyed flag (<11), otherwise script index
    const stripped = (revision === 15 || revision === 16) && cursor.bool();
    check(classId !== undefined && relative <= size - dataOffset - length);
    if (classId === PLAYER_SETTINGS || type?.classId === PLAYER_SETTINGS) {
      const offset = dataOffset + relative;
      check(!player && classId === PLAYER_SETTINGS && type?.classId === PLAYER_SETTINGS
        && !stripped && !type.stripped && offset % 4 === 0 && length > 0);
      player = { offset, length, nodes: type.nodes };
    } else if (length) {
      ranges.push(relative, relative + length);
    }
  }
  finishMetadata(cursor, revision, typeTrees);
  if (player) {
    const start = player.offset - dataOffset, end = start + player.length;
    for (let i = 0; i < ranges.length; i += 2) check(start >= ranges[i + 1] || end <= ranges[i]);
  }
  return player;
}

function treeLayout(nodes) {
  check(nodes?.[0]?.type === 'PlayerSettings' && nodes[0].name === 'Base');
  let offset = 0, names = 0;
  const booleans = [];
  for (let i = 1; i < nodes.length;) {
    const root = nodes[i];
    let end = i + 1;
    while (end < nodes.length && nodes[end].depth > 1) ++end;
    if (root.name === 'companyName' || root.name === 'productName') {
      const array = nodes[i + 1], length = nodes[i + 2], item = nodes[i + 3];
      check(names < 2 && root.name === ['companyName', 'productName'][names]
        && root.type === 'string' && root.size === -1 && end === i + 4
        && array.depth === 2 && array.type === 'Array' && array.name === 'Array' && (array.flags & 1) !== 0
        && length.depth === 3 && (length.type === 'int' || length.type === 'SInt32') && length.name === 'size' && length.size === 4
        && item.depth === 3 && item.type === 'char' && item.name === 'data' && item.size === 1
        && ((array.meta | root.meta) & ALIGN_BYTES) !== 0);
      ++names;
    } else if (names === 0) {
      check(root.name && root.flags === 0);
      if (root.type === 'bool') {
        check(root.size === 1 && end === i + 1);
        booleans.push(offset);
      } else if (root.type === 'int' || root.type === 'SInt32') {
        check(root.size === 4 && end === i + 1);
      } else {
        check(root.type === 'GUID' && root.size === 16 && end === i + 5);
        for (let j = i + 1; j < end; j++) {
          check(nodes[j].depth === 2 && nodes[j].size === 4 && nodes[j].flags === 0
            && !(nodes[j].meta & ALIGN_BYTES) && ['UInt32', 'unsigned int'].includes(nodes[j].type));
        }
      }
      offset += root.size;
      if (root.meta & ALIGN_BYTES) offset = align4(offset);
      check(offset <= MAX_PREFIX);
    } else check(names === 2); // the two strings are adjacent in supported layouts
    i = end;
  }
  check(names === 2 && offset > 0 && offset % 4 === 0);
  return { offset, booleans };
}

function strippedLayout(version) {
  const [, majorText, minorText, , stream] = version;
  const major = Number(majorText), minor = Number(minorText);
  // Confirmed against release (runtime, not editor) class-129 layout dumps:
  // https://github.com/AssetRipper/TypeTreeDumps/tree/main/StructsDump/release
  // Unknown release streams do not get a guessed layout.
  check(stream === 'f' || stream === 'p');
  if (major === 5 && minor <= 6) {
    if (minor === 0) return { offset: 28, booleans: [0] };
    if (minor <= 2) return { offset: 20, booleans: [0] };
    if (minor === 3) return { offset: 20, booleans: [0, 12] };
    return { offset: 36, booleans: [16, 28] };
  }
  if (major === 2017 && minor <= 4) return { offset: 36, booleans: minor < 2 ? [16, 28] : [16, 17, 28] };
  if ((major >= 2018 && major <= 2023 && minor <= 4) || (major === 6000 && minor <= 5)) {
    return { offset: 36, booleans: [16, 17, 18, 28] };
  }
  throw INVALID;
}

function readIdentity(read, player, little, layout) {
  const { offset, length } = player;
  let at = layout.offset;
  check(at <= length - 8);
  const prefix = read(offset, at);
  check(layout.booleans.every(i => prefix[i] <= 1));
  function readString() {
    check(at <= length - 4);
    const word = read(offset + at, 4);
    const n = little ? word.readUInt32LE() : word.readUInt32BE();
    at += 4;
    const next = align4(at + n);
    check(n <= MAX_STRING && next <= length);
    const value = n ? UTF8.decode(read(offset + at, n)) : '';
    check(!/[\u0000-\u001f\u007f-\u009f\ufffd]/u.test(value));
    at = next;
    return value;
  }
  const maker = readString();
  const title = readString();
  check(title.trim());
  return { title, maker: maker || null };
}

// readRange(offset, byteLength) is a synchronous exact read, or returns null.
// No archive decoding, whole-file reads, string searches in assets, or external code execution.
export function readUnityTitle(readRange, size) {
  if (!Number.isSafeInteger(size) || size < 20 || typeof readRange !== 'function') return null;
  const read = (offset, length) => {
    check(offset >= 0 && length >= 0 && offset <= size - length);
    const bytes = readRange(offset, length);
    check(Buffer.isBuffer(bytes) && bytes.length === length);
    return bytes;
  };
  try {
    const header = parseHeader(read, size);
    const metadata = new Cursor(read(header.headerSize, header.metadataSize), header.little);
    const version = /^(\d{1,4})\.(\d{1,2})\.(\d{1,4})(?:([abfp])\d{1,5}(?:c\d{1,5})?)?$/u.exec(metadata.cString(48));
    check(version && Number(version[1]) >= 3);
    const target = metadata.i32();
    check(target === 5 || target === 19); // StandaloneWindows / StandaloneWindows64
    const typeTrees = header.revision < 13 || metadata.bool();
    const player = findPlayerSettings(metadata, header, size, typeTrees);
    if (!player) return null;
    // New-format files may omit the inline tree and reference it externally.
    // Do not open any external files; only use known runtime layouts in that case.
    const inline = typeTrees && (header.revision < 23 || player.nodes !== null);
    return readIdentity(read, player, header.little, inline ? treeLayout(player.nodes) : strippedLayout(version));
  } catch (error) {
    if (error === INVALID || (error instanceof TypeError && error.code === 'ERR_ENCODING_INVALID_ENCODED_DATA')) return null;
    throw error;
  }
}
