import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';

const INVALID = Symbol('invalid PE version resource');
const RVA_LIMIT = 0x1_0000_0000;
const DIRECTORY_FLAG = 0x8000_0000;
const RT_VERSION = 16;
const MAX_PE_OFFSET = 16 * 1024 * 1024;
const MAX_SECTIONS = 96;
const MAX_OPTIONAL_HEADER = 4096;
const MAX_RESOURCE_EXTENT = 128 * 1024 * 1024;
const MAX_DIRECTORY_ENTRIES = 4096;
const MAX_TREE_ENTRIES = 8192;
const MAX_RESOURCE_NAME_WORDS = 1024;
const MAX_VERSION_LEAVES = 128;
const MAX_VERSION_BYTES = 64 * 1024;
const MAX_BYTES_READ = 4 * 1024 * 1024;
const MAX_VERSION_BLOCKS = 1024;
const MAX_KEY_WORDS = 256;
const MAX_VARIANTS = 512;

const fieldNames = new Map([
  ['productname', 'productName'],
  ['filedescription', 'fileDescription'],
  ['companyname', 'companyName'],
  ['originalfilename', 'originalFilename'],
  ['internalname', 'internalName'],
  ['legalcopyright', 'legalCopyright'],
]);

function requireValid(condition) {
  if (!condition) throw INVALID;
}

// All file reads are positional and limited independently of executable size.
function boundedRead(fd, fileSize) {
  let remainingBudget = MAX_BYTES_READ;
  return (position, length) => {
    requireValid(position >= 0 && length > 0 && length <= MAX_VERSION_BYTES
      && length <= remainingBudget && position <= fileSize - length);
    remainingBudget -= length;
    const bytes = Buffer.allocUnsafe(length);
    let filled = 0;
    while (filled < length) {
      const count = readSync(fd, bytes, filled, length - filled, position + filled);
      requireValid(count > 0);
      filled += count;
    }
    return bytes;
  };
}

function peResourceLayout(read, fileSize) {
  const dos = read(0, 64);
  requireValid(dos.readUInt16LE(0) === 0x5a4d);
  const peOffset = dos.readUInt32LE(0x3c);
  requireValid(peOffset >= dos.length && peOffset <= MAX_PE_OFFSET);
  const coff = read(peOffset, 24);
  requireValid(coff.readUInt32LE(0) === 0x4550);
  const sectionCount = coff.readUInt16LE(6);
  const optionalSize = coff.readUInt16LE(20);
  requireValid(sectionCount > 0 && sectionCount <= MAX_SECTIONS
    && optionalSize >= 2 && optionalSize <= MAX_OPTIONAL_HEADER);
  const optional = read(peOffset + 24, optionalSize);
  const magic = optional.readUInt16LE(0);
  requireValid(magic === 0x10b || magic === 0x20b);
  const directoriesOffset = magic === 0x10b ? 96 : 112;
  requireValid(optionalSize >= directoriesOffset);
  const directoryCount = optional.readUInt32LE(directoriesOffset - 4);
  requireValid(directoryCount <= Math.floor((optionalSize - directoriesOffset) / 8));
  if (directoryCount <= 2) return null;
  const resourceRva = optional.readUInt32LE(directoriesOffset + 16);
  const resourceSize = optional.readUInt32LE(directoriesOffset + 20);
  if (!resourceRva && !resourceSize) return null;
  requireValid(resourceRva > 0 && resourceRva % 4 === 0 && resourceSize >= 16
    && resourceSize <= MAX_RESOURCE_EXTENT && resourceRva + resourceSize <= RVA_LIMIT);

  const sectionOffset = peOffset + 24 + optionalSize;
  const sectionTable = read(sectionOffset, sectionCount * 40);
  const headerEnd = sectionOffset + sectionTable.length;
  const sections = [];
  for (let offset = 0; offset < sectionTable.length; offset += 40) {
    const va = sectionTable.readUInt32LE(offset + 12);
    const rawSize = sectionTable.readUInt32LE(offset + 16);
    const rawOffset = sectionTable.readUInt32LE(offset + 20);
    const virtualSize = sectionTable.readUInt32LE(offset + 8) || rawSize;
    requireValid(va + virtualSize <= RVA_LIMIT && (!rawSize
      || (rawOffset >= headerEnd && rawOffset + rawSize <= fileSize)));
    sections.push({ va, virtualSize, rawOffset, rawSize });
  }

  function fileOffset(rva, length) {
    requireValid(rva > 0 && length > 0 && rva + length <= RVA_LIMIT);
    let position;
    const end = rva + length;
    for (const { va, virtualSize, rawOffset, rawSize } of sections) {
      if (virtualSize === 0 || end <= va || rva >= va + virtualSize) continue;
      requireValid(position === undefined && rva >= va && end <= va + virtualSize
        && end <= va + rawSize);
      position = rawOffset + (rva - va);
    }
    requireValid(position !== undefined);
    return position;
  }

  return { resourceSize, base: fileOffset(resourceRva, resourceSize), fileOffset };
}

function versionPayloads(read, { resourceSize, base, fileOffset }) {
  const occupied = [];
  const namedKeys = new Map();
  const directories = new Set();
  const descriptors = new Set();
  const payloads = new Map();
  let treeEntries = 0;

  function relativeOffset(offset, length, alignment = 4) {
    requireValid(offset % alignment === 0 && offset <= resourceSize - length);
    return base + offset;
  }

  function occupy(start, length) {
    occupied.push({ start, end: start + length });
  }

  function readName(offset) {
    if (namedKeys.has(offset)) return namedKeys.get(offset);
    const start = relativeOffset(offset, 2, 2);
    const words = read(start, 2).readUInt16LE(0);
    requireValid(words > 0 && words <= MAX_RESOURCE_NAME_WORDS);
    const length = words * 2;
    const name = read(relativeOffset(offset + 2, length, 2), length).toString('utf16le');
    requireValid(!name.includes('\0'));
    occupy(start, length + 2);
    namedKeys.set(offset, name);
    return name;
  }

  // The only walked branch has three directory levels: type, name, language.
  // Other resource types are not followed, even if they refer to large subtrees.
  function directory(offset, depth) {
    requireValid(!directories.has(offset));
    directories.add(offset);
    const start = relativeOffset(offset, 16);
    const header = read(start, 16);
    const named = header.readUInt16LE(12);
    const count = named + header.readUInt16LE(14);
    treeEntries += count;
    requireValid(count <= MAX_DIRECTORY_ENTRIES && treeEntries <= MAX_TREE_ENTRIES
      && (depth !== 2 || named === 0));
    occupy(start, 16 + count * 8);
    if (!count) return [];
    const table = read(relativeOffset(offset + 16, count * 8), count * 8);
    const keys = new Set();
    const entries = [];
    for (let i = 0; i < count; i++) {
      const key = table.readUInt32LE(i * 8);
      const pointer = table.readUInt32LE(i * 8 + 4);
      requireValid((key >= DIRECTORY_FLAG) === (i < named)
        && (pointer >= DIRECTORY_FLAG) === (depth < 2));
      const target = pointer & 0x7fff_ffff;
      relativeOffset(target, 16);
      const id = i < named ? readName(key & 0x7fff_ffff) : key;
      requireValid((typeof id === 'string' || id <= 0xffff) && !keys.has(id));
      keys.add(id);
      entries.push({ id, target });
    }
    return entries;
  }

  const type = directory(0, 0).find(({ id }) => id === RT_VERSION);
  if (!type) return [];
  for (const name of directory(type.target, 1)) {
    for (const language of directory(name.target, 2)) {
      const offset = language.target;
      requireValid(!descriptors.has(offset) && descriptors.size < MAX_VERSION_LEAVES);
      descriptors.add(offset);
      const start = relativeOffset(offset, 16);
      occupy(start, 16);
      const descriptor = read(start, 16);
      const rva = descriptor.readUInt32LE(0);
      const length = descriptor.readUInt32LE(4);
      requireValid(rva % 4 === 0 && length >= 6 && length <= MAX_VERSION_BYTES
        && descriptor.readUInt32LE(12) === 0);
      const position = fileOffset(rva, length);
      const previous = payloads.get(position);
      if (previous) requireValid(previous.length === length);
      else {
        payloads.set(position, { position, length });
        occupy(position, length);
      }
    }
  }
  occupied.sort((a, b) => a.start - b.start);
  for (let i = 1; i < occupied.length; i++) requireValid(occupied[i - 1].end <= occupied[i].start);
  return payloads.values();
}

const align4 = (offset) => Math.ceil(offset / 4) * 4;

function versionStrings(bytes) {
  let blocks = 0;

  function padding(start, end) {
    requireValid(end - start <= 3);
    for (let i = start; i < end; i++) requireValid(bytes[i] === 0);
  }

  function block(start, parentEnd) {
    requireValid(++blocks <= MAX_VERSION_BLOCKS && start % 4 === 0 && start + 6 <= parentEnd);
    const end = start + bytes.readUInt16LE(start);
    const valueLength = bytes.readUInt16LE(start + 2);
    const type = bytes.readUInt16LE(start + 4);
    requireValid(end >= start + 8 && end <= parentEnd && (type === 0 || type === 1));
    const keyStart = start + 6;
    let keyEnd = keyStart;
    const keyLimit = Math.min(end, keyStart + (MAX_KEY_WORDS + 1) * 2);
    while (keyEnd + 2 <= keyLimit && bytes.readUInt16LE(keyEnd) !== 0) keyEnd += 2;
    requireValid(keyEnd > keyStart && keyEnd + 2 <= keyLimit);
    const key = bytes.toString('utf16le', keyStart, keyEnd);
    const keyTail = keyEnd + 2;
    const valueStart = valueLength ? align4(keyTail) : keyTail;
    const valueEnd = valueStart + valueLength * (type === 1 ? 2 : 1);
    requireValid(valueEnd <= end);
    padding(keyTail, valueStart);
    return { key, type, end, valueStart, valueEnd, valueLength };
  }

  function* children(parent) {
    let cursor = parent.valueEnd;
    while (cursor < parent.end) {
      const aligned = Math.min(parent.end, align4(cursor));
      padding(cursor, aligned);
      cursor = aligned;
      if (parent.end - cursor <= 3) {
        padding(cursor, parent.end);
        return;
      }
      const child = block(cursor, parent.end);
      cursor = child.end;
      yield child;
    }
  }

  function textValue(leaf) {
    requireValid(leaf.type === 1);
    padding(leaf.valueEnd, leaf.end);
    if (!leaf.valueLength) return null;
    let textEnd = leaf.valueStart;
    while (textEnd < leaf.valueEnd && bytes.readUInt16LE(textEnd) !== 0) textEnd += 2;
    requireValid(textEnd < leaf.valueEnd);
    for (let i = textEnd + 2; i < leaf.valueEnd; i += 2) requireValid(bytes.readUInt16LE(i) === 0);
    return textEnd === leaf.valueStart ? null : bytes.toString('utf16le', leaf.valueStart, textEnd);
  }

  const root = block(0, bytes.length);
  requireValid(root.key === 'VS_VERSION_INFO' && root.type === 0
    && (root.valueLength === 0 || (root.valueLength === 52
      && bytes.readUInt32LE(root.valueStart) === 0xfeef04bd)));
  padding(root.end, bytes.length);
  const variants = [];
  for (const info of children(root)) {
    if (info.key !== 'StringFileInfo') continue;
    requireValid(info.type === 1 && !info.valueLength);
    for (const table of children(info)) {
      // StringTable's own LANGID + code page describes its strings, regardless
      // of the outer resource language or the ordering in VarFileInfo.
      requireValid(table.type === 1 && !table.valueLength && /^[0-9a-f]{8}$/i.test(table.key));
      const variant = { lang: table.key.toLowerCase() };
      for (const leaf of children(table)) {
        const field = fieldNames.get(leaf.key.toLowerCase());
        const value = textValue(leaf);
        if (!field) continue;
        requireValid(!Object.hasOwn(variant, field));
        variant[field] = value;
      }
      variants.push(variant);
    }
  }
  return variants;
}

/** Read PE VERSIONINFO string tables without loading or executing the image. */
export function readPeVersionStrings(filePath) {
  const fd = openSync(filePath, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return [];
    const read = boundedRead(fd, stat.size);
    const layout = peResourceLayout(read, stat.size);
    if (!layout) return [];
    const result = [];
    for (const { position, length } of versionPayloads(read, layout)) {
      const variants = versionStrings(read(position, length));
      requireValid(result.length + variants.length <= MAX_VARIANTS);
      result.push(...variants);
    }
    return result;
  } catch (error) {
    if (error === INVALID) return [];
    throw error;
  } finally {
    closeSync(fd);
  }
}
