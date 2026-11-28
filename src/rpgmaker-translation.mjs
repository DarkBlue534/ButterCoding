// Offline exporter for existing MTool-compatible dictionaries. Never runs a game,
// evaluates a game's plugin registry, or installs files in a game directory.
import { closeSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const pluginName = 'ButterCodingLocalTranslation';
const dictionaryLimit = 32 * 1024 * 1024;
const registryLimit = 2 * 1024 * 1024;
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
const pathKey = path => process.platform === 'win32' ? path.toLowerCase() : path;
const samePath = (a, b) => pathKey(a) === pathKey(b);
const inside = (root, entry) => {
  const rel = relative(pathKey(root), pathKey(entry));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
};
function safeStat(path, kind, optional = false) {
  const root = parse(path).root;
  const parts = path.slice(root.length).split(sep).filter(Boolean);
  let current = root;
  for (let i = -1; i < parts.length; i++) {
    if (i >= 0) current = join(current, parts[i]);
    const expected = i === parts.length - 1 ? kind : 'dir';
    let stat;
    try { stat = lstatSync(current); }
    catch (error) {
      if (optional && error.code === 'ENOENT') return null;
      throw error;
    }
    if (stat.isSymbolicLink() || (expected === 'dir' ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1) ||
      !samePath(realpathSync.native(current), current)) {
      fail('UNSAFE_PATH', '只接受普通目录和普通文件，不跟随链接、联接点、短路径别名或硬链接文件');
    }
    if (i === parts.length - 1) return stat;
  }
}
function readText(path, maxBytes) {
  const stat = safeStat(path, 'file');
  if (stat.size > maxBytes) fail('FILE_TOO_LARGE', `输入文件超过 ${maxBytes} 字节`);
  const fd = openSync(path, 'r');
  try {
    const opened = fstatSync(fd);
    if (stat.dev !== opened.dev || stat.ino !== opened.ino || stat.size !== opened.size || !opened.isFile() || opened.nlink !== 1) {
      fail('FILE_CHANGED', '输入文件在读取前发生变动，请重试');
    }
    const bytes = Buffer.allocUnsafe(stat.size + 1);
    let n = 0;
    while (n < bytes.length) {
      const count = readSync(fd, bytes, n, bytes.length - n, null);
      if (!count) break;
      n += count;
    }
    if (n !== stat.size || stat.mtimeMs !== fstatSync(fd).mtimeMs) fail('FILE_CHANGED', '输入文件在读取期间发生变动，请重试');
    try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, n)); }
    catch { fail('INVALID_ENCODING', '输入必须是 UTF-8（可带 BOM）'); }
  } finally { closeSync(fd); }
}

// Restricted JSON grammar: only an object of strings. Parse tokens separately so
// duplicate source keys cannot silently pick a translation via JSON.parse's last-wins rule.
export function parseTranslationDictionary(text) {
  if (typeof text !== 'string' || Buffer.byteLength(text) > dictionaryLimit) fail('FILE_TOO_LARGE', '翻译 JSON 大小超出上限');
  const whitespace = /[\x20\t\n\r]*/y;
  const nextSpecial = /["\\]/g;
  const ws = () => { whitespace.lastIndex = offset; whitespace.exec(text); offset = whitespace.lastIndex; };
  let offset = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  const invalid = () => fail('INVALID_DICTIONARY', '需要严格的 JSON 对象，每条都是「原文字符串: 译文字符串」');
  const take = ch => { ws(); if (text[offset++] !== ch) invalid(); };
  const token = () => {
    ws();
    const start = offset;
    if (text[start] !== '"') invalid();
    nextSpecial.lastIndex = start + 1;
    let hit;
    while ((hit = nextSpecial.exec(text))) {
      if (hit[0] === '\\') { nextSpecial.lastIndex++; continue; }
      offset = nextSpecial.lastIndex;
      try { return JSON.parse(text.slice(start, offset)); }
      catch { invalid(); }
    }
    invalid();
  };
  const seen = new Map();
  const entries = [];
  const counts = { total: 0, usable: 0, blank: 0, unchanged: 0, controlMismatch: 0, duplicateSame: 0, duplicateConflict: 0 };
  take('{'); ws();
  if (text[offset] !== '}') for (;;) {
    const key = lineEndings(token());
    take(':');
    const value = lineEndings(token());
    counts.total++;
    if (!seen.has(key)) seen.set(key, value);
    else if (seen.get(key) === value) counts.duplicateSame++;
    else seen.set(key, null);
    ws();
    if (text[offset] !== ',') break;
    offset++;
  }
  take('}'); ws();
  if (offset !== text.length) invalid();
  for (const [key, value] of seen) {
    if (value === null) {
      counts.duplicateConflict++;
      entries.push([key, null]); // Block exact, whitespace and line fallback for this key.
    } else if (!key.trim() || !value.trim()) counts.blank++;
    else if (key === value) counts.unchanged++;
    else if (controls(key) !== controls(value)) counts.controlMismatch++;
    else { entries.push([key, value]); counts.usable++; }
  }
  return { entries, counts };
}

function lineEndings(text) { return text.replace(/\r\n?/g, '\n'); }
function controls(text) {
  // Preserve engine escapes, message page breaks, and RPG Maker format arguments.
  return JSON.stringify(text.match(/(?:\\|\x1b)(?:[A-Za-z]+(?:\[[^\]\n]*\])?|[^\n]|$)|%\d+|\f/gm) || []);
}

function locateGame(game) {
  const layouts = [];
  for (const [engine, prefix, core] of [['MZ', '', 'rmmz_core.js'], ['MV', 'www', 'rpg_core.js'], ['MV', '', 'rpg_core.js']]) {
    const app = join(game, prefix);
    if (safeStat(join(app, 'js', core), 'file', true)) layouts.push({ engine, app });
  }
  if (layouts.length !== 1) fail('UNSUPPORTED_LAYOUT', '只支持能唯一识别的解包版 RPG Maker MV / MZ');
  const { app } = layouts[0];
  if (!safeStat(join(app, 'data', 'System.json'), 'file', true)) {
    fail('UNSUPPORTED_LAYOUT', '缺少标准 data/System.json，不能确认这是解包版 MV / MZ');
  }
  return layouts[0];
}

const jsonName = name => /^[^<>:"/\\|?*\x00-\x1f]+\.json$/iu.test(name) &&
  !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(name);
function pickDictionary(game, app) {
  const pointer = join(game, 'lastLoadedTrsFile');
  // Treat only a plain local basename as a hint. Do not open arbitrary paths from this marker.
  if (safeStat(pointer, 'file', true)) {
    const hint = readText(pointer, 4096).trim();
    if (jsonName(hint)) {
      const paths = [...new Set([game, app])].map(dir => join(dir, hint)).filter(file => safeStat(file, 'file', true));
      if (paths.length === 1) return { file: paths[0], pickedBy: 'local-marker' };
      if (paths.length > 1) fail('AMBIGUOUS_DICTIONARY', '游戏根和应用目录都存在同名译文，请用 --dictionary 明确选择');
    }
  }
  const paths = [...new Set([game, app])].flatMap(dir => ['translations.json', '翻译文件.json', 'ManualTransFile.json']
    .map(name => join(dir, name)).filter(file => safeStat(file, 'file', true)));
  if (paths.length !== 1) fail(paths.length ? 'AMBIGUOUS_DICTIONARY' : 'DICTIONARY_NOT_FOUND', '请用 --dictionary 指定已有译文 JSON');
  return { file: paths[0], pickedBy: 'known-name' };
}

function addRegistryEntry(source) {
  // Only the standard generated wrapper and a literal JSON array are accepted.
  // Keep the rest of the registry verbatim, including comments, BOM and parameters.
  let pos = source.charCodeAt(0) === 0xfeff ? 1 : 0;
  const ws = /\s*/y;
  const skip = () => { ws.lastIndex = pos; ws.exec(source); pos = ws.lastIndex; };
  const invalid = () => fail('INVALID_REGISTRY', 'js/plugins.js 不是标准 RPG Maker 插件表；不会执行或改写自定义 JS');
  for (;;) {
    skip();
    if (source.startsWith('//', pos)) {
      const next = source.indexOf('\n', pos + 2);
      if (next === -1) invalid();
      pos = next + 1;
    } else if (source.startsWith('/*', pos)) {
      const next = source.indexOf('*/', pos + 2);
      if (next === -1) invalid();
      pos = next + 2;
    } else break;
  }
  const declaration = /var\s+\$plugins\s*=\s*/y;
  declaration.lastIndex = pos;
  if (!declaration.exec(source)) invalid();
  const start = declaration.lastIndex;
  let end = source.trimEnd().length;
  if (source[end - 1] === ';') end = source.slice(0, end - 1).trimEnd().length;
  let previous;
  try { previous = JSON.parse(source.slice(start, end)); } catch { invalid(); }
  if (!Array.isArray(previous) || previous.some(row => typeof row?.name !== 'string' || typeof row.status !== 'boolean')) invalid();
  const existing = previous.find(row => row.name.toLowerCase() === pluginName.toLowerCase() ||
    (row.status && /^(?:JtJsonTranslationManager|DynamicTranslation)$/i.test(row.name)));
  if (existing) fail('TRANSLATION_PLUGIN_EXISTS', '已有本插件或已启用的常见词典插件，请勿叠加');
  const entry = JSON.stringify({ name: pluginName, status: true, description: 'Offline local dictionary', parameters: {} });
  const eol = source.includes('\r\n') ? '\r\n' : '\n';
  const arrayTail = source.slice(0, end - 1);
  const insertion = arrayTail.trimEnd().length;
  return `${source.slice(0, insertion)}${previous.length ? ',' : ''}${eol}${entry}${arrayTail.slice(insertion) || eol}${source.slice(end - 1)}`;
}

// Runtime code kept ES5-compatible for MV's older bundled NW.js. Hook only the
// standard window display boundary; do not change the event list or save state.
function runtime(entries) {
  if (typeof Window_Base !== 'function' || !Window_Base.prototype) return;
  var dict = Object.create(null);
  for (var i = 0; i < entries.length; i++) dict[entries[i][0]] = entries[i][1];
  function one(text) {
    if (dict[text] !== undefined) return dict[text] === null ? text : dict[text];
    var padded = /^([^\S\n]*)(\S[\s\S]*?\S|\S)([^\S\n]*)$/.exec(text);
    if (!padded) return text;
    var match = dict[padded[2]];
    return typeof match === 'string' ? padded[1] + match + padded[3] : text;
  }
  function translate(text) {
    if (typeof text !== 'string' || text === '') return text;
    var normalized = text.replace(/\r\n?/g, '\n');
    if (dict[normalized] === null) return text;
    var whole = one(normalized);
    if (whole !== normalized) return whole;
    if (normalized.indexOf('\n') < 0) return text;
    var translated = normalized.split('\n').map(one).join('\n');
    return translated === normalized ? text : translated;
  }
  var proto = Window_Base.prototype;
  ['convertEscapeCharacters', 'drawText', 'textWidth'].forEach(function (method) {
    var next = proto[method];
    if (typeof next !== 'function') return;
    proto[method] = function (text) {
      var args = Array.prototype.slice.call(arguments);
      if (args.length) args[0] = translate(text);
      return next.apply(this, args);
    };
  });
}

export function generateTranslationPlugin(entries) {
  const literal = JSON.stringify(entries).replace(/[<\u2028\u2029]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
  return `/*:\n * @target MZ\n * @plugindesc ButterCoding offline translation dictionary (MV/MZ).\n */\n(${runtime.toString()})(${literal});\n`;
}

export function prepareRpgMakerTranslation({ game, dictionary, output }) {
  if (!game) fail('MISSING_GAME', '请提供 --game 游戏目录');
  game = resolve(game);
  safeStat(game, 'dir');
  const { engine, app } = locateGame(game);
  const selection = dictionary ? { file: resolve(dictionary), pickedBy: 'explicit' } : pickDictionary(game, app);
  if (!/\.json$/iu.test(basename(selection.file))) fail('UNSUPPORTED_DICTIONARY', '当前只支持现有 JSON 字典，不读取 MTool 私有缓存');
  const { entries, counts } = parseTranslationDictionary(readText(selection.file, dictionaryLimit));
  if (!counts.usable) fail('NO_USABLE_TRANSLATION', '字典没有可用译文（空项、未翻译、控制符不一致或原文重复冲突）');
  const registryPath = join(app, 'js', 'plugins.js');
  if (safeStat(join(app, 'js', 'plugins', `${pluginName}.js`), 'file', true)) fail('TRANSLATION_PLUGIN_EXISTS', '游戏目录已包含同名插件，拒绝叠加');
  const original = readText(registryPath, registryLimit);
  const registry = addRegistryEntry(original);
  const prefix = relative(game, app);
  const registryRel = join(prefix, 'js', 'plugins.js');
  const pluginRel = join(prefix, 'js', 'plugins', `${pluginName}.js`);
  if (output !== undefined) {
    output = resolve(output);
    if (inside(game, output)) fail('OUTPUT_IN_GAME', '输出必须是游戏目录之外的全新目录');
    safeStat(dirname(output), 'dir');
    // No overwrite/merge. Registry written last; an export error is not a completed patch.
    mkdirSync(output);
    const plugin = join(output, pluginRel);
    mkdirSync(dirname(plugin), { recursive: true });
    writeFileSync(plugin, generateTranslationPlugin(entries), { flag: 'wx' });
    writeFileSync(join(output, registryRel), registry, { flag: 'wx' });
  }
  return { engine, dictionary: basename(selection.file), pickedBy: selection.pickedBy, counts,
    files: [registryRel, pluginRel], originalRegistrySha256: createHash('sha256').update(original).digest('hex'), written: output !== undefined };
}

const usage = 'node src/rpgmaker-translation.mjs --game <目录> [--dictionary <译文.json>] [--output <全新补丁目录>]';
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const { values } = parseArgs({ options: { game: { type: 'string' }, dictionary: { type: 'string' }, output: { type: 'string' }, help: { type: 'boolean' } } });
    if (values.help) console.log(usage);
    else console.log(JSON.stringify(prepareRpgMakerTranslation(values), null, 2));
  } catch (error) {
    console.error(`${error.code ?? 'EXPORT_FAILED'}: ${error.message}\n${usage}`);
    process.exitCode = 1;
  }
}
