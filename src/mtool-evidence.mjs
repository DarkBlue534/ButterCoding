import { win32 } from 'node:path';

const BATCH_NAMES = ['与工具一同启动', 'MTool启动', '启动MTool', 'startmtool', 'start mtool', 'start_mtool', 'start-mtool', 'StartWithTool']
  .flatMap((name) => [`${name}.bat`, `${name}.cmd`]);
const DICTIONARY_NAMES = ['translations.json', '翻译文件.json', 'ManualTransFile.json'];
const CONFIG_STEMS = new Set([
  'package', 'package-lock', 'npm-shrinkwrap', 'manifest', 'app', 'appsettings', 'config', 'configuration', 'settings',
  'options', 'preferences', 'system', 'game', 'gameconfig', 'mtool', 'mtoolconfig', 'mtoolsettings', 'tsconfig', 'jsconfig',
]);
const MAX_DICTIONARY_BYTES = 16 * 1024 * 1024;
const normalized = (value) => value.normalize('NFKC').replace(/\s+/gu, ' ').trim().toLowerCase();
const batchPriority = new Map(BATCH_NAMES.map((name, index) => [normalized(name), index]));
const dictionaryPriority = new Map(DICTIONARY_NAMES.map((name, index) => [normalized(name), index]));
const exactOrder = (left, right) => (left < right ? -1 : left > right ? 1 : 0);

export function isLegacyMtoolScript(relative) {
  if (typeof relative !== 'string') return false;
  const name = win32.basename(relative);
  return /\.(?:bat|cmd)$/i.test(name) && batchPriority.has(normalized(name));
}

const hasTranslation = (bytes) => {
  if (!bytes?.length || bytes.length > MAX_DICTIONARY_BYTES) return false;
  const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return false;
  let different = false;
  for (const source of Object.keys(data)) {
    const target = data[source];
    if (typeof target !== 'string') return false;
    if (source.trim() && target.trim() && source.trim() !== target.trim()) different = true;
  }
  return different;
};

// All paths come from non-recursive directory listings, and are separately
// checked by the desktop path validator. Neither script contents nor dictionary
// data are ever sent to the caller; these are recommendations, not launch inputs.
export function detectMtoolEvidence({ titles, list, checkFile, readSmallFile }) {
  const names = new Set(titles.filter((title) => typeof title === 'string').map(normalized).filter(Boolean));
  const entries = (folder) => {
    try { return list(folder).filter((name) => typeof name === 'string' && !/[\\/]/.test(name)); }
    catch { return []; }
  };
  const top = entries('');
  let batchRel = null;
  for (const file of top.filter(isLegacyMtoolScript).sort((a, b) =>
    batchPriority.get(normalized(a)) - batchPriority.get(normalized(b)) || exactOrder(a, b))) {
    try { if (checkFile('', file)) { batchRel = file; break; } }
    catch { /* keep looking for safe evidence */ }
  }
  const www = top.filter((name) => name.toLowerCase() === 'www').sort(exactOrder);
  const dictionaryRank = (file) => dictionaryPriority.get(normalized(file)) ?? DICTIONARY_NAMES.length;
  let translationRel = null;
  search: for (const [folder, children] of [['', top], ...www.map((name) => [name, entries(name)])]) {
    const candidates = children.filter((file) => {
      if (!/\.json$/i.test(file)) return false;
      if (dictionaryPriority.has(normalized(file))) return true;
      const stem = normalized(file.slice(0, -5));
      return !CONFIG_STEMS.has(stem) && names.has(stem);
    }).sort((a, b) => dictionaryRank(a) - dictionaryRank(b) || exactOrder(a, b));
    for (const file of candidates) {
      try {
        const checked = checkFile(folder, file);
        if (checked && hasTranslation(readSmallFile(checked, MAX_DICTIONARY_BYTES))) {
          translationRel = folder ? win32.join(folder, file) : file;
          break search;
        }
      } catch { /* unreadable, malformed or unsafe resources are not evidence */ }
    }
  }
  return { batchRel, translationJson: translationRel !== null, translationRel };
}

export const emptyMtoolEvidence = () => ({ batchRel: null, translationJson: false, translationRel: null });
