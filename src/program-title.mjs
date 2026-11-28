// Program identity evidence only. Paths locate bytes; names of directories and executables are never title evidence.
import { closeSync, fstatSync, lstatSync, openSync, opendirSync, readSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { readPeVersionStrings } from './program-pe-version.mjs';
import { readGmTitleStrings } from './program-gamemaker-title.mjs';
import { readXp3TitleStrings } from './program-xp3-title.mjs';
import { parseRpgMakerSystem, readNwSystemTitles } from './program-nw-title.mjs';
import { readRgssArchiveSystem, readRgssSystemTitle } from './program-rgss-title.mjs';
import { readUnityTitle } from './program-unity-title.mjs';
import { readScriptEngineTitles } from './program-script-engine-title.mjs';
import { readUnrealTitles } from './program-unreal-title.mjs';

// Parsed fields from the game's own system data, not branding from its launcher.
const structured = new Set(['rpgmaker-system', 'rpgmaker-nw-system', 'rgss-system', 'unity-player-settings',
  'tyrano-config', 'wolf-game-title', 'kirikiri-caption', 'unreal-project-display', 'nw-window-title', 'nw-html-title']);
export const isStructuredGameTitle = kind => structured.has(kind);

const GENERIC = /^(?:game|game project|my game|my project|project\d*|new project|default game|untitled|windows|launcher|game launcher|sample(?: game)?|demo|test|nw(?:\.js)?|node(?:\.js)?|node-webkit|nwjs|electron|chromium|unity(?: player)?|unity technologies(?: aps)?|unreal(?: engine)?(?: game)?|game maker(?: studio)?(?: 2)?|gamemaker(?: studio)?(?: 2)?|yo-yo games|yoyo games(?: ltd)?|kirikiri(?:z|2)?|吉里吉里(?:z|2)?|tvp(?:\(kirikiri\))?|tvp2|wolf(?: rpg editor)?|ren['’]?py(?: launcher)?|rpg[ _-]*maker(?:[ _-]+(?:m[ v z]|mv|mz|xp|vx(?: ace)?))?|rpg[ _-]*ツクール(?:mv|mz|xp|vx(?: ace)?)?|adobe flash player|flash player|adobe|kag|kag3|pixi(?:\.js)?|runtime|resource hacker|bepinex|patch(?:er)?|loader|update(?:r)?|uninstall(?:er)?|crash(?:reporter|handler)|ゲーム|测试(?:游戏)?|游戏|新建项目|未命名)$/iu;
const BAD_TITLE = /[\u0000-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069\uFFFD\\/<>]|^(?:https?:|file:|www\.)|\.(?:exe|dll|zip|rar|7z|pak|js|json|html?)$/iu;
export const titleKey = text => String(text ?? '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, '');
// Only callers reading an explicit Tyrano title field may opt in to authored slashes.
export function identityText(value, { tyrano = false } = {}) {
  if (typeof value !== 'string') return null;
  const text = value.trim().normalize('NFC');
  if (/^(?:defaultcompany|player|projector|shockwave flash|ruby game scripting system|rgss\d* player|tvp[ /_-]*kirikiri|tvp\(kirikiri\).*|rpgツクール(?:製ゲーム)?|rpgmaker|rmm[zv]-game|mygame|myname|游戏名称|サンプルゲーム|タイトル|windows application|steam emulator|locale emulator)$/iu.test(text)) return null;
  return text.length >= 2 && text.length <= 200 && titleKey(text).length >= 2 && /\p{L}/u.test(text)
    && !(tyrano && /[/／]/u.test(text) && (/^\.?[/／]|[/／]$|[/／]{2}|[.:：][/／]|[/／]\.\.?[/／]/u.test(text)
      || !/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(text) && !/\s[/／]\s/u.test(text)))
    && !BAD_TITLE.test(tyrano ? text.replace(/[/／]/gu, '／') : text) && !GENERIC.test(text.normalize('NFKC').replace(/\s+/gu, ' ')) ? text : null;
}
const inside = (base, file) => {
  const delta = relative(base, file);
  return delta !== '..' && !delta.startsWith(`..${sep}`) && !isAbsolute(delta);
};

function checkedPath(base, path) {
  const p = resolve(base, path);
  if (!inside(base, p)) return null;
  try {
    const st = lstatSync(p);
    if (st.isSymbolicLink()) return null;
    const real = realpathSync(p);
    return inside(base, real) ? { p, st } : null;
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes(error?.code)) return null;
    throw error;
  }
}
function readProgramFile(base, path, inspect, limit = Number.MAX_SAFE_INTEGER) {
  const entry = checkedPath(base, path);
  if (!entry?.st.isFile() || entry.st.size > limit) return null;
  const fd = openSync(entry.p, 'r');
  try {
    const s = fstatSync(fd);
    if (!s.isFile() || !s.size || s.size !== entry.st.size || s.size > limit || s.ino !== entry.st.ino || s.dev !== entry.st.dev) return null;
    return inspect((offset, length) => {
      if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0
        || length > 16 * 1024 * 1024 || offset > s.size - length) return null;
      const buffer = Buffer.alloc(length);
      return readSync(fd, buffer, 0, length, offset) === length ? buffer : null;
    }, s.size);
  } finally { closeSync(fd); }
}

function readBytes(base, path, limit) {
  return readProgramFile(base, path, (read, size) => read(0, size), limit);
}
function decode(bytes, legacy) {
  if (!bytes) return null;
  try {
    const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le'
      : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8';
    return new TextDecoder(encoding, { fatal: true }).decode(bytes);
  } catch {
    if (!legacy) return null;
    try { return new TextDecoder(legacy, { fatal: true }).decode(bytes); } catch { return null; }
  }
}
function ini(raw, section, fields) {
  const result = Object.create(null);
  let active = false;
  for (const line of raw?.split(/\r\n?|\n/) ?? []) {
    const header = /^\s*\[([^\]]+)\]\s*(?:[;#].*)?$/u.exec(line);
    if (header) { active = header[1].toLowerCase() === section.toLowerCase(); continue; }
    if (!active) continue;
    const prop = /^\s*([A-Za-z][\w.]*)\s*=\s*(.*?)\s*$/u.exec(line);
    if (prop && fields.has(prop[1].toLowerCase())) result[prop[1].toLowerCase()] = prop[2].replace(/^"([^"\r\n]*)"$/u, '$1');
  }
  return result;
}
function htmlTitle(text) {
  const match = /<title\b[^>]*>([^<>]{1,240})<\/title\s*>/iu.exec(text ?? '');
  return match?.[1].replace(/&(amp|quot|apos|nbsp|#\d{1,7}|#x[0-9a-f]{1,6});/giu, (entity, code) => {
    const named = { amp: '&', quot: '"', apos: "'", nbsp: ' ' }[code.toLowerCase()];
    if (named !== undefined) return named;
    const n = code[1]?.toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : Number(code.slice(1));
    return n <= 0x10ffff ? String.fromCodePoint(n) : entity;
  });
}
function toRenpyLiteral(quote, text) {
  return text.replace(/\\(u[\da-f]{4}|U[\da-f]{8}|[\\'"nrt])/giu, (m, sub) => {
    if (sub === quote || sub === '\\') return sub;
    if ('nrt'.includes(sub)) return '\n';
    if (/^[uU][\da-f]{4,8}$/i.test(sub) && parseInt(sub.slice(1), 16) <= 0x10ffff) return String.fromCodePoint(parseInt(sub.slice(1), 16));
    return m;
  });
}

export function extractProgramTitles(directory, { exeRel, engine, deep = false, transformTitle = identityText } = {}) {
  const base = realpathSync(directory);
  const result = { evidence: [], problems: [] };
  const seen = new Set();
  const recordTitle = (title, kind, source, strength, makerRaw) => {
    if (!title) return null;
    const key = `${title}\0${source}\0${kind}`;
    if (!seen.has(key)) {
      seen.add(key);
      result.evidence.push({ title, kind, source, strength, maker: identityText(makerRaw) });
    }
    return title;
  };
  const record = (raw, kind, ...args) => recordTitle(transformTitle(raw, { tyrano: kind === 'tyrano-config' }), kind, ...args);
  const attempt = (label, fn) => {
    try { return fn(); }
    catch (error) { result.problems.push({ source: label, code: error?.code ?? 'UNREADABLE_FORMAT' }); return null; }
  };
  const text = (path, limit = 256 * 1024, legacy) => attempt(path, () => decode(readBytes(base, path, limit), legacy));
  const json = (path, limit = 256 * 1024) => {
    const raw = text(path, limit);
    return raw && attempt(path, () => JSON.parse(raw));
  };
  const entries = dir => attempt(dir, () => {
    const d = checkedPath(base, dir);
    if (!d?.st.isDirectory()) return [];
    const handle = opendirSync(d.p);
    const names = [];
    try {
      for (let entry; (entry = handle.readSync()); ) {
        if (names.length === 2048) return []; // never infer uniqueness from a partial directory listing
        names.push(entry);
      }
    } finally { handle.closeSync(); }
    return names.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  }) ?? [];
  // Only inspect the release's configured EXE, never every EXE, installers, or language patch tools.
  const launch = typeof exeRel === 'string' && /\.exe$/iu.test(exeRel)
    ? attempt('PE VERSIONINFO', () => checkedPath(base, exeRel)) : null;
  if (launch?.st.isFile()) {
    for (const row of attempt('PE VERSIONINFO', () => readPeVersionStrings(launch.p)) ?? []) {
      if (/^(?:unity|the nw\.js|node-webkit|nwjs|nw\.js|chromium|adobe systems|enterbrain|yo-yo games|yoyo games|gotcha gotcha games|kadokawa|epic games)(?:\b|$)/iu.test(row.companyName ?? '')
        || /^(?:games? launcher|launch(?:er)?|setup|uninstall(?:er)?|install(?:er)?|nwjs helper|electron helper|unrealenginebootstrapper|flash player|rpg[ _-]*maker|unity player|windows shipping|crash|mtool)(?:\b|$)/iu.test(row.productName ?? '')) continue;
      const label = `PE VERSIONINFO/${row.lang}`;
      record(row.productName, 'pe-product', label, 'medium', row.companyName);
      if (titleKey(row.fileDescription) !== titleKey(row.productName)) record(row.fileDescription, 'pe-description', label, 'weak', row.companyName);
    }
  }
  const launchDir = launch?.st.isFile() ? relative(base, dirname(launch.p)) || '.' : null;
  const legacyDirs = [...new Set(['.', launchDir].filter(Boolean))];
  for (const dir of deep ? [launchDir ?? '.'] : legacyDirs) {
    const rel = (s) => dir === '.' ? s : `${dir}/${s}`;
    const exeStem = dir === launchDir ? basename(launch.p).replace(/\.exe$/iu, '') : null;
    const looseRpg = [];
    for (const location of ['', 'www/']) {
      const file = rel(`${location}data/System.json`);
      const title = record(parseRpgMakerSystem(text(file, 2 * 1024 * 1024)), 'rpgmaker-system', file, 'strong');
      if (title) looseRpg.push(title);
    }
    if (deep && !looseRpg.length) {
      const packagedRpg = [];
      for (const name of ['package.nw', 'app.nw']) {
        const file = rel(name);
        const entry = attempt(file, () => checkedPath(base, file));
        const packed = entry?.st.isFile()
          ? attempt(file, () => readProgramFile(base, file, readNwSystemTitles)) ?? []
          : entry?.st.isDirectory() ? ['data/System.json', 'www/data/System.json'].map(path =>
            ({ path, title: parseRpgMakerSystem(text(`${file}/${path}`, 2 * 1024 * 1024)) })) : [];
        for (const { path, title: raw } of packed) {
          const title = transformTitle(raw, { tyrano: false });
          if (title) packagedRpg.push({ title, source: `${file}!/${path}` });
        }
      }
      if (new Set(packagedRpg.map(row => titleKey(row.title))).size === 1) {
        for (const row of packagedRpg) recordTitle(row.title, 'rpgmaker-nw-system', row.source, 'strong');
      }
    }
    for (const location of ['', 'www/', 'resources/app/']) {
      const file = rel(`${location}package.json`), pkg = json(file);
      if (typeof pkg?.main !== 'string') continue;
      if (pkg.window && typeof pkg.window === 'object') record(pkg.window.title, 'nw-window', file, 'strong');
      if (typeof pkg.productName === 'string') record(pkg.productName, 'app-product', file, 'medium');
      // A module/slug name on its own is not a title. Require a local HTML entry point.
      if (/^(?:\.\/)?[\w./-]+\.html?$/iu.test(pkg.main)) {
        const page = rel(location + pkg.main.replace(/^\.\//u, ''));
        if (pkg.main.split('/').includes('..')) continue;
        record(htmlTitle(text(page)), 'app-html', page, 'medium');
        record(pkg.name, 'nw-package-name', file, 'weak');
      }
    }
    const names = entries(dir);
    const knownUnity = engine === 'unity' || names.some(x => /^UnityPlayer\.dll$/iu.test(x.name) && x.isFile());
    if (knownUnity || (deep && exeStem)) {
      const data = names.filter(x => x.isDirectory() && /_Data$/iu.test(x.name));
      const selected = data.filter(x => exeStem && x.name.toLowerCase() === `${exeStem.toLowerCase()}_data`);
      // In auto mode never read a differently named build if the launcher is known.
      const paired = selected.length === 1 ? selected[0]
        : !selected.length && (!deep || !exeStem) && knownUnity && data.length === 1 ? data[0] : null;
      if (paired) {
        if (deep) for (const metadata of ['globalgamemanagers', 'mainData']) {
          const file = rel(`${paired.name}/${metadata}`);
          const title = attempt(file, () => readProgramFile(base, file, readUnityTitle));
          if (record(title?.title, 'unity-player-settings', file, 'strong', title?.maker)) break;
        }
        const file = rel(`${paired.name}/app.info`);
        const lines = text(file, 4096)?.split(/\r\n?|\n/);
        if (lines?.[1] && !lines.slice(2).some(y => y.trim()) && knownUnity) record(lines[1], 'unity-app-info', file, 'strong', lines[0]);
      }
    }
    const rgssExtensions = new Set();
    if (engine === 'rpgmaker_old' || engine === 'wolf' || deep) {
      const names = new Set(['Game.ini', 'RPG_RT.ini', ...(exeStem ? [`${exeStem}.ini`] : [])]);
      for (const name of names) {
        const file = rel(name);
        const bytes = attempt(file, () => readBytes(base, file, 64 * 1024));
        const unicode = decode(bytes);
        const texts = unicode !== null ? [['unicode', unicode]] : ['shift_jis', 'gbk', 'big5'].map(c => [c, decode(bytes, c)]).filter(x => x[1]);
        const variants = new Map();
        for (const [charset, raw] of texts) {
          const a = ini(raw, 'Game', new Set(['title', 'library', 'scripts']));
          const b = ini(raw, 'RPG_RT', new Set(['gametitle']));
          const format = /\.(rvdata2?|rxdata)$/iu.exec(a.scripts ?? '')?.[1]?.toLowerCase();
          if (format) rgssExtensions.add(format);
          if (a.title && (/(?:^|[\\/])RGSS[\w.]+\.dll$/iu.test(a.library ?? '') || format))
            variants.set(a.title, { charset, kind: 'rgss-game-ini' });
          if (b.gametitle && (engine === 'rpgmaker_old' || engine === 'wolf')) variants.set(b.gametitle, { charset, kind: 'rt-game-ini' });
        }
        for (const [title, { charset, kind }] of variants) record(title, kind, `${file} (${charset})`, variants.size === 1 ? 'strong' : 'weak');
      }
    }
    if (deep && rgssExtensions.size <= 1) {
      const candidates = [];
      for (const [extension, archiveExt] of [['rvdata2', 'rgss3a'], ['rvdata', 'rgss2a']]) {
        if (rgssExtensions.size && !rgssExtensions.has(extension)) continue;
        const member = `Data/System.${extension}`;
        const file = rel(member);
        const raw = attempt(file, () => {
          const bytes = readBytes(base, file, 2 * 1024 * 1024);
          return bytes && readRgssSystemTitle(bytes);
        });
        const title = transformTitle(raw, { tyrano: false });
        if (title) {
          candidates.push({ title, file });
          continue;
        }
        const archive = [...new Set([exeStem, 'Game'].filter(Boolean).map(stem => rel(`${stem}.${archiveExt}`)))]
          .find(path => attempt(path, () => checkedPath(base, path))?.st.isFile());
        if (!archive) continue;
        const archived = attempt(archive, () => readProgramFile(base, archive,
          (read, size) => readRgssArchiveSystem(read, size, member)));
        const archivedTitle = transformTitle(archived, { tyrano: false });
        if (archivedTitle) candidates.push({ title: archivedTitle, file: `${archive}!/${member}` });
      }
      if (new Set(candidates.map(row => titleKey(row.title))).size === 1) {
        for (const row of candidates) recordTitle(row.title, 'rgss-system', row.file, 'strong');
      }
    }
    if (deep && !result.evidence.some(row => isStructuredGameTitle(row.kind))) {
      const readers = anchor => {
        const path = loc => anchor === '.' ? loc : `${anchor}/${loc}`;
        const inspect = (loc, parser) => attempt(path(loc), () => readProgramFile(base, path(loc), parser));
        return { text: (loc, limit, encoding) => text(path(loc), limit, encoding),
          entries: loc => entries(path(loc)), read: inspect, inspect };
      };
      for (const row of attempt(dir, () => readScriptEngineTitles({ engine, exeStem, ...readers(dir) })) ?? []) {
        record(row.title, row.kind, rel(row.source), row.kind === 'nw-product-name' ? 'medium' : 'strong');
      }
      if (engine === 'unreal' && !result.evidence.some(row => isStructuredGameTitle(row.kind))) {
        const parts = dir.split(/[\\/]/u);
        const [project, bin, os] = parts.slice(-3);
        const shipping = project && /^binaries$/iu.test(bin) && /^(?:win64|win32|windows)$/iu.test(os)
          && `${project}-${os}-shipping`.toLowerCase() === exeStem?.toLowerCase();
        const anchor = shipping ? parts.slice(0, -2).join('/') : dir;
        for (const row of attempt(anchor, () => readUnrealTitles({ exeStem: shipping ? project : exeStem, ...readers(anchor) })) ?? []) {
          record(row.title, row.kind, anchor === '.' ? row.source : `${anchor}/${row.source}`, 'strong');
        }
      }
    }
  }
  for (const dir of deep ? [launchDir ?? '.'] : legacyDirs) {
    const rel = s => dir === '.' ? s : `${dir}/${s}`;
    if (engine === 'gamemaker') {
      const file = rel('data.win');
      const metadata = attempt(file, () => checkedPath(base, file));
      if (metadata?.st.isFile()) for (const item of attempt(file, () => readGmTitleStrings(metadata.p)) ?? []) {
        if (/^GameMaker\s*:\s*Studio$/iu.test(item.title)) continue;
        record(item.title, item.field === 'displayName' ? 'gamemaker-display' : 'gamemaker-project-name', file, item.field === 'displayName' ? 'strong' : 'weak');
      }
    }
    if (engine === 'renpy') {
      for (const x of entries(rel('game')).filter(x => x.isFile() && /\.rpy$/iu.test(x.name)).slice(0, 32)) {
        const file = rel(`game/${x.name}`), raw = text(file, 512 * 1024);
        if (!raw) continue;
        for (const match of raw.matchAll(/^\s*(?:define|default)\s+config\.name\s*=\s*_?\s*\(?\s*(["'])((?:\\.|(?!\1)[^\r\n\\]){1,220})\1[ \t]*\)?[ \t]*(?:#.*)?$/gmu)) {
          record(toRenpyLiteral(match[1], match[2]), 'renpy-config-name', file, 'strong');
        }
      }
    }
    if (engine === 'kirikiri') {
      for (const asset of entries(dir).filter(x => x.isFile() && /\.xp3$/iu.test(x.name)).slice(0, 16)) {
        const path = rel(asset.name), archive = attempt(path, () => checkedPath(base, path));
        if (!archive?.st.isFile()) continue;
        for (const item of attempt(path, () => readXp3TitleStrings(archive.p)) ?? []) record(item.title, 'kirikiri-xp3-caption', `${path}:${item.entry}`, 'strong');
      }
      for (const name of ['Config.tjs', 'config.tjs', 'startup.tjs', 'system/Config.tjs']) {
        const file = rel(name), raw = text(file, 512 * 1024, 'shift_jis');
        if (!raw) continue;
        for (const match of raw.matchAll(/^\s*(?:const\s+|var\s+)?(?:windowCaption|global\.caption|System\.setTitle)\s*(?:=|\()\s*(["'])((?!\1)[^\r\n]{1,180}?)\1\s*(?:\)|;|$)/gmu)) record(match[2], 'kirikiri-caption', file, 'strong');
      }
    }
    if (engine === 'unreal') {
      const file = rel('Config/DefaultGame.ini'), raw = text(file);
      const props = ini(raw, '/Script/EngineSettings.GeneralProjectSettings', new Set(['projectdisplayedtitle', 'projectname', 'companyname']));
      const title = props.projectdisplayedtitle?.replace(/^NSLOCTEXT\("[^"\n]*",\s*"[^"\n]*",\s*"([^"\n]*)"\)$/u, '$1');
      if (title && !title.startsWith('NSLOCTEXT(')) record(title, 'unreal-display-title', file, 'strong', props.companyname);
      record(props.projectname, 'unreal-project-name', file, 'weak', props.companyname);
    }
  }
  return result;
}

export function groupProgramTitles(evidence) {
  const groups = new Map();
  const rank = { strong: 3, medium: 2, weak: 1 };
  for (const e of evidence) {
    const key = titleKey(e.title);
    if (!groups.has(key)) groups.set(key, { title: e.title, confidence: e.strength, evidence: [] });
    const group = groups.get(key);
    if (rank[e.strength] > rank[group.confidence]) { group.title = e.title; group.confidence = e.strength; }
    group.evidence.push(e);
  }
  return [...groups.values()].sort((a, b) => rank[b.confidence] - rank[a.confidence] || b.evidence.length - a.evidence.length);
}
