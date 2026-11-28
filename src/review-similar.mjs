import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { win32 } from 'node:path';

const MiB = 1024 ** 2;
export const similarLimits = Object.freeze({
  bucket: 24, pairs: 16_384, perCandidate: 4, sizeProbes: 48,
  hashFileBytes: 4 * MiB, hashTotalBytes: 16 * MiB,
});
const RJ = /^RJ\d{6,8}$/i;
const validId = (id) => Number.isSafeInteger(id) && id > 0;
const diskKey = (value) => value.replace(/\//g, '\\').toLowerCase();
const goodPart = (part) => part.length > 0 && !/[<>:"/\\|?*\x00-\x1f]|[. ]$/.test(part)
  && !/^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/i.test(part);

function relativeParts(value) {
  if (typeof value !== 'string' || !value || value.length > 512) return null;
  const parts = value.split(/[\\/]/);
  return parts.length <= 24 && parts.every(goodPart) ? parts : null;
}

function candidatePath(candidate) {
  const { root, rootMode, relPath } = candidate;
  // No UNC, device namespace, drive-relative, traversal, or inferred relative roots.
  if (rootMode != null && rootMode !== 'absolute') return null;
  if (typeof root !== 'string' || root.length > 512 || !/^[a-z]:[\\/]/i.test(root)) return null;
  const rootBody = root.slice(3).replace(/[\\/]$/, '');
  const rootParts = rootBody ? relativeParts(rootBody) : [];
  const gameParts = relativeParts(relPath);
  if (!rootParts || !gameParts) return null;
  const drive = `${root.slice(0, 2)}\\`;
  const game = win32.join(drive, ...rootParts, ...gameParts);
  const exeParts = relativeParts(candidate.exe);
  if (candidate.exe && !exeParts) return null;
  const exeName = exeParts?.at(-1);
  const file = exeName && /\.exe$/i.test(exeName) ? win32.join(game, ...exeParts) : null;
  return { drive, rootParts, gameParts, exeParts, file, fileKey: file && diskKey(file), key: diskKey(game) };
}

function ordinaryEntry(path) {
  const { drive, rootParts, gameParts, exeParts, file } = path;
  const parts = [...rootParts, ...gameParts, ...exeParts];
  let current = drive;
  const driveInfo = lstatSync(drive, { bigint: true });
  if (!driveInfo.isDirectory() || driveInfo.isSymbolicLink()) return null;
  let result;
  for (let i = 0; i < parts.length; i++) {
    current = win32.join(current, parts[i]);
    result = lstatSync(current, { bigint: true });
    if (result.isSymbolicLink() || !(i === parts.length - 1 ? result.isFile() : result.isDirectory())) return null;
  }
  // Also reject canonical redirection not represented as a symlink in lstat.
  if (result.nlink !== 1n || diskKey(realpathSync.native(file)) !== diskKey(file)) return null;
  return result;
}

const sameFile = (a, b) => Boolean(a && b && a.isFile() && b.isFile() && a.nlink === 1n && b.nlink === 1n
  && a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.ctimeNs === b.ctimeNs && a.mtimeNs === b.mtimeNs);

function probeWindows(candidate, { hash, maxBytes, expectedSize }) {
  if (process.platform !== 'win32') return null;
  const path = candidatePath(candidate);
  if (!path?.file) return null;
  try {
    const info = ordinaryEntry(path);
    if (!info || info.size <= 0n || info.size > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    const size = Number(info.size);
    if (!hash) return { size };
    if (size !== expectedSize || size > maxBytes || size > similarLimits.hashFileBytes || info.ino === 0n) return null;
    const fd = openSync(path.file, constants.O_RDONLY);
    try {
      // The open descriptor must still refer to the ordinary file observed above.
      if (!sameFile(info, fstatSync(fd, { bigint: true })) || !sameFile(info, ordinaryEntry(path))) return null;
      const digest = createHash('sha256');
      const buffer = Buffer.alloc(Math.min(size, 64 * 1024));
      for (let offset = 0; offset < size;) {
        const count = readSync(fd, buffer, 0, Math.min(buffer.length, size - offset), offset);
        if (!count) return null;
        digest.update(buffer.subarray(0, count));
        offset += count;
      }
      if (!sameFile(info, fstatSync(fd, { bigint: true })) || !sameFile(info, ordinaryEntry(path))) return null;
      return { size, sha256: digest.digest('hex') };
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

// Keep unknown bracket annotations, digits, subtitles, and Japanese text. Only
// explicit RJ/version markers and delimited package labels may be discarded.
const VERSION = '(?:ver\\.?\\s*\\d+(?:\\.\\d+){0,5}|v\\s*\\d+(?:\\.\\d+){1,5})(?:\\s*版)?';
const PACKAGE = '(?:AI[汉漢]化版?|[汉漢]化版?|官方中文(?:版)?|官中|生肉|日文原版|日本語版|全CG存[档檔]|PC版)';
const bracketNoise = new RegExp(`^(?:${VERSION}|${PACKAGE}|RJ\\s*\\d{6,8})$`, 'iu');
const endNoise = new RegExp(`(?:[\\s_+]+|\\s+-\\s+)(?:${VERSION}|${PACKAGE})$`, 'iu');
const generic = /^(?:game|games|launcher|unity|rpg|adv|slg|sample|test|unknown|beta|ゲーム|遊戲|游戏|同人(?:ゲーム|游戏|遊戲)|未命名|新建文件夹|新建資料夾|合集)$/u;
function titleKey(value) {
  if (typeof value !== 'string' || !value || value.length > 240 || /[\\/\x00-\x1f]/.test(value)) return null;
  let title = value.normalize('NFC')
    // Narrow fullwidth ASCII only, not compatibility-folded Japanese or symbols.
    .replace(/[！-～]/gu, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
    .replace(/\u3000/g, ' ').trim().toLowerCase()
    .replace(/^rj\s*\d{6,8}(?!\d)(?:[\s_\-]+|$)/i, '')
    .replace(/\[([^\[\]]+)\]|【([^【】]+)】|\(([^()]+)\)/gu, (all, square, wide, round) =>
      bracketNoise.test((square ?? wide ?? round).trim()) ? ' ' : all);
  let prior;
  do {
    prior = title;
    title = title.trim().replace(endNoise, '').trim();
  } while (prior !== title);
  title = title.replace(/[_\s]+/gu, ' ').trim();
  const content = Array.from(title).filter((ch) => /[\p{L}\p{N}]/u.test(ch));
  if (!/\p{L}/u.test(title) || generic.test(title) || content.length > 120) return null;
  const cjk = content.filter((ch) => /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(ch));
  if (content.length < (cjk.length >= 3 ? 4 : 7)) return null;
  return title;
}

function numeralKey(title) {
  return (title.match(/\p{N}+|[一二三四五六七八九〇零十百千壱弐参壹貳叁兩两]+|\b[ivxlcdm]+\b/giu) ?? []).join('\0');
}

function oneEdit(a, b) {
  if (a.length > b.length) [a, b] = [b, a];
  if (b.length - a.length > 1) return false;
  let i = 0, j = 0, changes = 0;
  while (j < b.length) {
    if (i < a.length && a[i] === b[j]) { i++; j++; continue; }
    if (++changes > 1) return false;
    if (a.length === b.length) i++;
    j++;
  }
  return changes === 1;
}

function indexRow(map, key, row) {
  if (!map.has(key)) map.set(key, []);
  const bucket = map.get(key);
  if (bucket === null) return;
  if (bucket.length === similarLimits.bucket) map.set(key, null); // Suppress very common groups.
  else bucket.push(row);
}

/**
 * Title hints with optional bounded read-only evidence. `probe`, for tests,
 * accepts (candidate, {hash, maxBytes, expectedSize}) and returns {size, sha256?}
 * or null. The native probe accesses only the named entry file. Hints never
 * establish identity and must not trigger writes or a merge.
 */
export function buildSimilarHints(candidates, { probe = probeWindows } = {}) {
  const rows = [];
  const ids = new Set();
  for (const candidate of candidates) {
    if (!candidate || !validId(candidate.id) || ids.has(candidate.id) || candidate.state === 'skipped'
      || !['direct', 'wrapped'].includes(candidate.structure) || candidate.engine === 'collection' || candidate.acceptable === false) continue;
    const path = candidatePath(candidate);
    // scan.guessName can discard unmarked digits; it cannot supply identity evidence.
    const title = titleKey(candidate.name);
    if (!path || !title) continue;
    const rjs = [candidate.rj, candidate.dlsite?.choice === true ? candidate.dlsite.rj : null]
      .filter((value) => typeof value === 'string' && RJ.test(value)).map((value) => value.toUpperCase());
    if (new Set(rjs).size > 1) continue;
    ids.add(candidate.id);
    rows.push({ candidate, path, title, code: rjs[0] ?? null, chars: Array.from(title), nums: numeralKey(title) });
  }
  rows.sort((a, b) => a.candidate.id - b.candidate.id);
  const exact = new Map(), close = new Map();
  for (const row of rows) {
    indexRow(exact, row.title, row);
    const { chars, path, nums } = row;
    if (path.file && chars.length >= 9) indexRow(close, JSON.stringify([chars.slice(0, 2), chars.slice(-2), nums]), row);
  }

  const noEvidence = Object.freeze({ size: null, sha256: null });
  const sizes = new Map(), hashes = new Map(), hints = new Map();
  let probes = 0, hashedBytes = 0, pairs = 0;
  function callProbe(row, args) {
    try {
      const info = probe(row.candidate, args);
      if (!Number.isSafeInteger(info?.size) || info.size <= 0) return noEvidence;
      return { size: info.size, sha256: typeof info.sha256 === 'string' && /^[a-f\d]{64}$/i.test(info.sha256) ? info.sha256.toLowerCase() : null };
    } catch { return noEvidence; }
  }
  function size(row) {
    const key = row.path.fileKey;
    if (!key) return null;
    if (!sizes.has(key)) {
      if (probes >= similarLimits.sizeProbes) return null;
      probes++;
      sizes.set(key, callProbe(row, { hash: false, maxBytes: 0, expectedSize: null }).size);
    }
    return sizes.get(key);
  }
  function hash(row, bytes) {
    const key = row.path.fileKey;
    if (hashes.has(key)) return hashes.get(key);
    if (bytes > similarLimits.hashFileBytes || hashedBytes + bytes > similarLimits.hashTotalBytes) return null;
    hashedBytes += bytes; // Reserve even on failed read.
    const info = callProbe(row, { hash: true, maxBytes: bytes, expectedSize: bytes });
    const digest = info.size === bytes ? info.sha256 : null;
    hashes.set(key, digest);
    return digest;
  }
  function exeEvidence(a, b) {
    if (!a.path.file || !b.path.file) return { exe: 'unavailable' };
    const aSize = size(a), bSize = size(b);
    if (aSize == null || bSize == null) return { exe: 'unavailable' };
    if (aSize !== bSize) return { exe: 'different_size' };
    const aHash = hash(a, aSize), bHash = aHash && hash(b, bSize);
    if (aHash && bHash && aHash === bHash) return { exe: 'same_sha256' };
    return { exe: 'same_size', ...(aHash && bHash ? { differentSha256: true } : {}) };
  }
  function save(a, b, score, evidence) {
    const id = a.candidate.id;
    const { id: candidateId, name, root, relPath } = b.candidate;
    const entry = { candidateId, name, root, relPath, score, evidence };
    const list = hints.get(id) ?? [];
    const previous = list.findIndex((other) => other.path === b.path.key);
    if (previous >= 0) {
      const old = list[previous].entry;
      if (old.score > score || (old.score === score && old.candidateId < candidateId)) return;
      list.splice(previous, 1);
    }
    list.push({ path: b.path.key, entry });
    list.sort((u, v) => v.entry.score - u.entry.score || u.entry.candidateId - v.entry.candidateId);
    if (list.length > similarLimits.perCandidate) list.pop();
    hints.set(id, list);
  }
  function compare(index, title) {
    for (const entries of index.values()) {
      if (!entries) continue;
      for (let i = 0; i < entries.length; i++) for (let j = i + 1; j < entries.length; j++) {
        if (pairs >= similarLimits.pairs) return;
        pairs++;
        const a = entries[i], b = entries[j];
        if (a.path.key === b.path.key || (a.code && b.code)) continue;
        if (title === 'similar' && (a.title === b.title || !oneEdit(a.chars, b.chars))) continue;
        const evidence = { title, ...exeEvidence(a, b) };
        if (title === 'similar' && evidence.exe !== 'same_sha256') continue;
        const score = title === 'similar' ? .86 : evidence.differentSha256 ? .81
          : { same_sha256: .99, same_size: .94, different_size: .78, unavailable: .80 }[evidence.exe];
        save(a, b, score, evidence);
        save(b, a, score, evidence);
      }
    }
  }
  compare(exact, 'exact');
  compare(close, 'similar');
  return new Map([...hints].sort(([a], [b]) => a - b).map(([id, list]) => [id, list.map(({ entry }) => entry)]));
}
