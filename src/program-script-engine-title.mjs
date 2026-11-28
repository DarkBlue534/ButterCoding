import { createHash } from 'node:crypto';
import { crc32, inflateRawSync } from 'node:zlib';
import { readKirikiriTitles } from './program-kirikiri-deep-title.mjs';
import { readWolfTitles } from './program-wolf-title.mjs';

const MAX_INDEX = 8 * 1024 * 1024;
const MAX_CONFIG = 256 * 1024;
const MAX_HTML = 512 * 1024;
const utf8 = new TextDecoder('utf-8', { fatal: true });
const object = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const own = (o, key) => object(o) && Object.hasOwn(o, key) ? o[key] : undefined;
const decode = bytes => { try { return utf8.decode(bytes); } catch { return null; } };
const json = raw => { try { return JSON.parse(raw); } catch { return null; } };

function rangeReader(read, size) {
  return (at, length) => {
    if (!Number.isSafeInteger(size) || !Number.isSafeInteger(at) || !Number.isInteger(length) || at < 0
      || length < 0 || length > MAX_INDEX || at > size - length) return null;
    const value = read(at, length);
    return Buffer.isBuffer(value) && value.length === length ? value : null;
  };
}

function openAsar(range, size) {
  const read = rangeReader(range, size), head = read(0, 16);
  if (!head || head.readUInt32LE(0) !== 4) return null;
  const headerSize = head.readUInt32LE(4), payload = head.readUInt32LE(8), jsonSize = head.readUInt32LE(12);
  const dataStart = headerSize + 8;
  if (jsonSize < 2 || jsonSize > MAX_INDEX || payload !== 4 + (Math.ceil(jsonSize / 4) * 4)
    || headerSize !== payload + 4 || dataStart > size) return null;
  const header = read(16, jsonSize);
  const root = header && json(decode(header));
  if (!object(own(root, 'files'))) return null;
  return (path, limit, presentOnly = false) => {
    let node = root;
    for (const part of path.split('/')) {
      node = own(own(node, 'files'), part);
      if (!object(node) || Object.hasOwn(node, 'link') || Object.hasOwn(node, 'unpacked')) return null;
    }
    if (Object.hasOwn(node, 'files') || !Number.isSafeInteger(node.size) || node.size <= 0
      || typeof node.offset !== 'string' || !/^(?:0|[1-9]\d{0,15})$/u.test(node.offset)) return null;
    const offset = Number(node.offset);
    if (!Number.isSafeInteger(offset) || offset > size - dataStart - node.size) return null;
    if (presentOnly) return true;
    if (node.size > limit) return null;
    const bytes = read(dataStart + offset, node.size);
    if (!bytes) return null;
    const integrity = own(node, 'integrity');
    if (integrity !== undefined && (integrity?.algorithm !== 'SHA256' || typeof integrity.hash !== 'string'
      || createHash('sha256').update(bytes).digest('hex') !== integrity.hash)) return null;
    return decode(bytes);
  };
}

function openNwZip(range, size) {
  const read = rangeReader(range, size);
  if (size < 22 || read(0, 4)?.readUInt32LE(0) !== 0x04034b50) return null;
  const tail = read(Math.max(0, size - 65557), Math.min(size, 65557));
  if (!tail) return null;
  let e = tail.length - 22;
  for (; e >= 0; e--) {
    if (tail.readUInt32LE(e) === 0x06054b50 && e + 22 + tail.readUInt16LE(e + 20) === tail.length) break;
  }
  if (e < 0 || tail.readUInt32LE(e + 4) !== 0) return null;
  const count = tail.readUInt16LE(e + 10), length = tail.readUInt32LE(e + 12), offset = tail.readUInt32LE(e + 16);
  if (!count || count > 16384 || count !== tail.readUInt16LE(e + 8) || length > MAX_INDEX
    || offset + length !== size - tail.length + e) return null;
  const directory = read(offset, length);
  if (!directory) return null;
  const members = new Map();
  let i = 0;
  for (let n = 0; n < count; n++) {
    if (i + 46 > length || directory.readUInt32LE(i) !== 0x02014b50) return null;
    const nameSize = directory.readUInt16LE(i + 28);
    const after = i + 46 + nameSize + directory.readUInt16LE(i + 30) + directory.readUInt16LE(i + 32);
    if (after > length || directory.readUInt16LE(i + 34) !== 0) return null;
    const name = directory.subarray(i + 46, i + 46 + nameSize);
    const path = nameSize <= 512 && decode(name);
    if (path && !members.has(path)) members.set(path, { name, i });
    else if (path) members.set(path, null); // duplicate member cannot corroborate a title
    i = after;
  }
  if (i !== length) return null;
  return (path, limit, presentOnly = false) => {
    const item = members.get(path);
    if (!item) return null;
    const { name, i } = item;
    const flags = directory.readUInt16LE(i + 8), method = directory.readUInt16LE(i + 10), crc = directory.readUInt32LE(i + 16);
    const packed = directory.readUInt32LE(i + 20), unpacked = directory.readUInt32LE(i + 24), at = directory.readUInt32LE(i + 42);
    const unixType = directory.readUInt32LE(i + 38) >>> 28;
    if (flags & ~0x080e || ![0, 8].includes(method) || (unixType && unixType !== 8) || !packed || !unpacked
      || (method === 0 && packed !== unpacked) || at + 30 + name.length > offset) return null;
    const header = read(at, 30 + name.length);
    if (!header || header.readUInt32LE(0) !== 0x04034b50 || header.readUInt16LE(6) !== flags || header.readUInt16LE(8) !== method
      || header.readUInt16LE(26) !== name.length || !header.subarray(30).equals(name)) return null;
    if (!(flags & 8) && (header.readUInt32LE(14) !== crc || header.readUInt32LE(18) !== packed || header.readUInt32LE(22) !== unpacked)) return null;
    const start = at + header.length + header.readUInt16LE(28);
    if (start + packed > offset) return null;
    if (presentOnly) return true;
    if (packed > limit + 4096 || unpacked > limit) return null;
    const body = read(start, packed);
    if (!body) return null;
    try {
      const output = method === 0 ? body : inflateRawSync(body, { maxOutputLength: unpacked, info: true });
      const bytes = method === 0 ? output : output.buffer;
      if (method !== 0 && output.engine.bytesWritten !== packed || bytes.length !== unpacked || crc32(bytes) !== crc) return null;
      return decode(bytes);
    } catch { return null; }
  };
}

function authored(s, allowPunctuationSlash = false) {
  if (typeof s !== 'string') return null;
  const value = s.trim().normalize('NFC');
  if (value.length < 2 || value.length > 200 || !/\p{L}/u.test(value)
    || /[\x00-\x1f\x7f-\x9f\ud800-\udfff\uFFFD<>\\]/u.test(value)
    || /^(?:[\w+-]+:\/|www\.|[./])|(?:\/\.?\.?\/|\/$)|\.(?:exe|dll|zip|rar|7z|pak|js|json|html?|tjs|ks)$/iu.test(value)
    || /^(?:tyrano(?:script|builder)?|kag3?|sample(?: game)?|new project|game|game title|default(?: game)?|project\d*|rpg\s*maker|electron|nw(?:\.js|js)?)$/iu.test(value)
    || (!allowPunctuationSlash && value.includes('/'))) return null;
  return value;
}

function tyranoTitle(raw) {
  if (typeof raw !== 'string' || raw.includes('\0')) return null;
  const values = new Set();
  for (const line of raw.split(/\r\n?|\n/)) {
    // Tyrano reads semicolon-prefixed key=value records, not executable TJS.
    const field = /^\s*;\s*System\.title\s*=\s*([^\r\n]+)$/u.exec(line);
    if (!field) continue;
    const value = field[1].trim();
    const title = authored(value.replace(/^(["'])(.*)\1$/u, '$2'), true);
    if (!title) return null;
    values.add(title);
  }
  return values.size === 1 ? [...values][0] : null;
}

function mainPath(main) {
  if (typeof main !== 'string' || main.length > 240) return null;
  const path = main.replace(/^\.\//u, '');
  return /^[\p{L}\p{M}\p{N}_.() -]+(?:\/[\p{L}\p{M}\p{N}_.() -]+)*\.(?:html?|[cm]?js)$/iu.test(path)
    && !path.split('/').some(part => part === '.' || part === '..' || part !== part.trim() || part.endsWith('.')) ? path : null;
}

function decodeHtmlTitle(value) {
  return value.replace(/&(amp|quot|apos|nbsp|lt|gt|#\d{1,7}|#x[0-9a-f]{1,6});/giu, (entity, code) => {
    const special = { amp: '&', quot: '"', apos: "'", nbsp: ' ', lt: '<', gt: '>' }[code.toLowerCase()];
    if (special !== undefined) return special;
    const n = code[1]?.toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : Number(code.slice(1));
    return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : entity;
  });
}

function htmlTitle(page) {
  if (typeof page !== 'string' || page.includes('\0')) return null;
  // Scan only head-compatible HTML tokens, not quoted attributes or script text.
  // Disallow ambiguous or malformed markup instead of trying to emulate a browser.
  const token = /<!--[\s\S]*?-->|<!doctype\s+[^<>]*>|<(\/?)([A-Za-z][\w:-]*)((?:[^<>"']|"[^"]*"|'[^']*')*)>/giy;
  const elements = new Set(['html', 'head', 'base', 'link', 'meta', 'title', 'script', 'style']);
  let title = null, at = 0;
  while (at < page.length) {
    while (/\s/u.test(page[at] ?? '')) at++;
    token.lastIndex = at;
    const match = token.exec(page);
    if (!match) return page[at] === undefined ? title : null;
    at = token.lastIndex;
    if (!match[2]) continue;
    const end = Boolean(match[1]), tag = match[2].toLowerCase();
    if ((end && tag === 'head') || (!end && tag === 'body')) return title;
    if (end || !elements.has(tag)) return null;
    if (!['title', 'script', 'style'].includes(tag)) continue;
    const close = new RegExp(`</${tag}\\s*>`, 'giu');
    close.lastIndex = at;
    const after = close.exec(page);
    if (!after) return null;
    if (tag === 'title') {
      if (title || after.index - at > 400) return null;
      title = authored(decodeHtmlTitle(page.slice(at, after.index)).replace(/\s+/gu, ' '));
      if (!title) return null;
    }
    at = close.lastIndex;
  }
  return title;
}

function collect(get, prefix, isNw, checkTyrano) {
  const rows = [];
  const record = (title, kind, path) => { if (title) rows.push({ title, kind, source: `${prefix}${path}` }); };
  if (checkTyrano) for (const root of ['', 'www/']) {
    if (!get(`${root}tyrano/tyrano.js`, MAX_HTML, true)) continue;
    let configs = [];
    for (const name of ['Config.tjs', 'config.tjs']) {
      const path = `${root}data/system/${name}`, title = tyranoTitle(get(path, MAX_CONFIG));
      if (title) configs.push({ path, title });
    }
    if (new Set(configs.map(x => x.title)).size === 1) record(configs[0].title, 'tyrano-config', configs[0].path);
  }
  if (rows.length || !isNw) return rows;
  const manifest = json(get('package.json', MAX_CONFIG));
  const main = mainPath(own(manifest, 'main'));
  if (!main || !get(main, MAX_HTML, true)) return rows;
  const page = /\.html?$/iu.test(main) ? get(main, MAX_HTML) : null;
  const manifestEvidence = (pkg, path) => {
    record(authored(own(own(pkg, 'window'), 'title')), 'nw-window-title', path);
    record(authored(own(pkg, 'productName')), 'nw-product-name', path);
  };
  manifestEvidence(manifest, 'package.json');
  if (main.startsWith('www/')) {
    const nested = json(get('www/package.json', MAX_CONFIG));
    if (`www/${mainPath(own(nested, 'main'))}` === main) manifestEvidence(nested, 'www/package.json');
  }
  record(htmlTitle(page), 'nw-html-title', main);
  return rows;
}

/** Filesystem adapters are bounded and relative to the actual selected launcher's directory. */
export function readScriptEngineTitles({ engine, exeStem, read, text, entries }) {
  if (!exeStem) return [];
  const dirs = entries('.') ?? [];
  const files = new Set(dirs.filter(x => x.isFile()).map(x => x.name.toLowerCase()));
  const isNw = engine === 'nwjs' || files.has('nw.dll') && (files.has('node.dll') || files.has('nw_elf.dll'));
  const result = [];
  const folder = base => (path, limit, only) => {
    const rel = `${base}${path}`;
    if (!only) return text(rel, limit);
    const slash = rel.lastIndexOf('/');
    return (entries(slash < 0 ? '.' : rel.slice(0, slash)) ?? []).some(x => x.isFile() && x.name === rel.slice(slash + 1));
  };
  const resources = dirs.find(x => x.isDirectory() && x.name.toLowerCase() === 'resources');
  const looseTyrano = dirs.some(x => x.isDirectory() && /^(?:tyrano|www)$/iu.test(x.name));
  const tryNwOrTyrano = isNw || resources || looseTyrano || ['unknown', 'unreal', 'electron', 'tyrano'].includes(engine) || !engine;
  if (tryNwOrTyrano) {
    result.push(...collect(folder(''), '', isNw, true));
    if (!isNw && resources) {
      const loc = `${resources.name}/app/`;
      result.push(...collect(folder(loc), loc, false, true));
    }
    if (resources) {
      const asar = `${resources.name}/app.asar`;
      const rows = read(asar, (range, size) => {
        const get = openAsar(range, size);
        return get ? collect(get, `${asar}!/`, isNw, true) : [];
      });
      result.push(...rows ?? []);
    }
    if (isNw && !result.length) for (const item of dirs.filter(x => ['package.nw', 'app.nw'].includes(x.name.toLowerCase())).slice(0, 2)) {
      if (item.isDirectory()) result.push(...collect(folder(`${item.name}/`), `${item.name}/`, true, true));
      else if (item.isFile()) result.push(...read(item.name, (range, size) => {
        const get = openNwZip(range, size);
        return get ? collect(get, `${item.name}!/`, true, true) : [];
      }) ?? []);
    }
  }
  if (engine === 'kirikiri' || files.has('data.xp3') || files.has(`${exeStem.toLowerCase()}.xp3`)) {
    result.push(...readKirikiriTitles({ read, text, entries, exeStem }));
  }
  if (engine === 'wolf' || engine === 'unknown' || !engine || [...files].some(name => /^(?:basicdata|data)\.wolf$/iu.test(name))) {
    result.push(...readWolfTitles(read));
  }
  return result;
}
