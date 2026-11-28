// dlsite-auto-match.mjs —— 自动匹配：现有名称 → Bangumi/本地游戏标题获得日文名 → DLsite 检索
//
// 只读；候选由 UI 人工确认后再走 /api/dlsite/apply。支持：
// - 中文名/日文名/目录名/本地 System.json/package.json/app.info 标题
// - Bangumi 公开搜索 API 补充日文名（网络搜索的稳定替代）
// - DLsite product.json 搜索与详情
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { basename, join, win32 } from 'node:path';
import { createDlsiteJsonSource } from './dlsite-json-source.mjs';
import { normalizedTitle, titleQuery } from './dlsite-match.mjs';

const BANGUMI = 'https://api.bgm.tv/search/subject/';
const MAX_NAMES = 8;
const MAX_SEARCHES = 7;

const canon = (value) => win32.normalize(String(value ?? '')).replace(/\\+$/, '').toLowerCase();
const unique = (values) => [...new Set(values.filter(Boolean))];

function safeRead(file, max = 2 * 1024 * 1024) {
  try {
    const stat = existsSync(file) ? readFileSync(file) : null;
    if (!stat || stat.length > max) return null;
    return stat.toString('utf8').replace(/^\uFEFF/, '');
  } catch { return null; }
}

function localTitles(gameDir) {
  const titles = [];
  for (const rel of ['www/data/System.json', 'data/System.json', 'www/js/plugins.js']) {
    const raw = safeRead(join(gameDir, ...rel.split('/')));
    if (!raw) continue;
    try {
      if (rel.endsWith('.json')) {
        const title = JSON.parse(raw)?.gameTitle;
        if (typeof title === 'string' && title.trim()) titles.push(title.trim());
      }
    } catch { /* ignore */ }
  }
  for (const rel of ['package.json', 'www/package.json']) {
    const raw = safeRead(join(gameDir, ...rel.split('/')));
    if (!raw) continue;
    try {
      const title = JSON.parse(raw)?.window?.title;
      if (typeof title === 'string' && title.trim()) titles.push(title.trim());
    } catch { /* ignore */ }
  }
  try {
    for (const entry of readdirSync(gameDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/_Data$/i.test(entry.name)) continue;
      const lines = safeRead(join(gameDir, entry.name, 'app.info'), 256 * 1024)?.split(/\r?\n/);
      if (lines?.[1]?.trim()) titles.push(lines[1].trim());
    }
  } catch { /* ignore */ }
  return unique(titles);
}

async function bangumiSearch(query, fetchImpl) {
  if (!query || !titleQuery(query)) return [];
  try {
    const response = await fetchImpl(`${BANGUMI}${encodeURIComponent(query)}?type=4&responseGroup=small&max_results=5`,
      { headers: { 'user-agent': 'game-library/1.0' }, signal: AbortSignal.timeout(12_000) });
    if (!response.ok) return [];
    const data = await response.json();
    return (Array.isArray(data?.list) ? data.list : []).map((item) => ({
      id: item.id, name: typeof item.name === 'string' ? item.name.trim() : '',
      nameCn: typeof item.name_cn === 'string' ? item.name_cn.trim() : '',
      summary: typeof item.summary === 'string' ? item.summary.slice(0, 200) : '',
    })).filter((item) => item.name);
  } catch { return []; }
}

function releaseRow(db, workId) {
  if (!Number.isSafeInteger(workId) || workId <= 0) throw new Error('作品编号无效');
  const row = db.prepare(`SELECT w.id AS workId,w.display_name AS displayName,w.title_jp AS titleJp,w.title_cn_raw AS titleCnRaw,
      w.alias,r.rel_path AS relPath,lr.path AS root
    FROM work w JOIN release r ON r.work_id=w.id JOIN library_root lr ON lr.id=r.library_root_id
    WHERE w.id=? ORDER BY r.id LIMIT 1`).get(workId);
  if (!row) throw new Error('作品不存在或还没有已入库版本');
  return { ...row, gameDir: win32.join(row.root, row.relPath) };
}

const scoreTitle = (candidate, names) => {
  const title = normalizedTitle(candidate.titleJp || candidate.title || '');
  if (!title) return 0;
  let best = 0;
  for (const name of names) {
    const needle = normalizedTitle(name);
    if (!needle) continue;
    if (title === needle) best = Math.max(best, 1);
    else if (title.includes(needle) || needle.includes(title)) best = Math.max(best, .75);
  }
  return best;
};

export async function autoMatchWork(db, { workId, source, fetchImpl = fetch } = {}) {
  const row = releaseRow(db, workId);
  const client = source ?? createDlsiteJsonSource({ timeoutMs: 20_000 });
  try {
    const baseNames = unique([
      row.titleJp, row.titleCnRaw, row.displayName,
      ...(String(row.alias ?? '').split(/[|;、]/)),
      basename(row.relPath).replace(/\.[^.]+$/, ''),
      ...localTitles(row.gameDir),
    ]).map((value) => String(value).trim()).filter((value) => titleQuery(value)).slice(0, MAX_NAMES);
    const bangumi = [];
    for (const name of baseNames.slice(0, 3)) bangumi.push(...await bangumiSearch(name, fetchImpl));
    const japaneseNames = unique(bangumi.map((item) => item.name)).slice(0, 4);
    const searchNames = unique([...baseNames, ...japaneseNames]).slice(0, MAX_SEARCHES);
    const records = new Map();
    for (const term of searchNames) {
      let hits = [];
      try { hits = await client.search(term); }
      catch (error) {
        if (error?.code === 'DLSITE_REGION_BLOCKED') throw error;
        continue;
      }
      for (const hit of hits.slice(0, 4)) {
        const key = hit.rj.toUpperCase();
        if (!records.has(key)) records.set(key, { ...hit, matchedTerm: term });
        else records.get(key).matchedTerm ??= term;
      }
    }
    const allNames = unique([...baseNames, ...bangumi.flatMap((item) => [item.name, item.nameCn])]);
    const baseSet = new Set(baseNames.map((name) => normalizedTitle(name)).filter(Boolean));
    const candidates = [];
    for (const record of records.values()) {
      let full = record;
      if (!full.tags || !full.coverUrl) {
        try { full = { ...record, ...await client.detail(record.rj) }; }
        catch (error) {
          if (error?.code === 'DLSITE_REGION_BLOCKED') throw error;
        }
      }
      const originalMatch = scoreTitle(full, baseNames);
      const intermediateMatch = scoreTitle(full, japaneseNames);
      const termOriginal = baseSet.has(normalizedTitle(record.matchedTerm));
      let score = originalMatch;
      if (termOriginal && originalMatch >= 0.7) score = Math.max(score, 0.98);
      else if (!score && intermediateMatch) score = intermediateMatch * 0.75;
      candidates.push({
        rj: full.rj, title: full.title ?? null, titleJp: full.titleJp ?? null,
        circle: full.circle ?? null, releaseDate: full.releaseDate ?? null,
        tags: full.tags ?? [], coverUrl: full.coverUrl ?? null, url: full.url ?? null,
        kana: full.kana ?? null, altName: full.altName ?? null,
        score: Number(score.toFixed(3)), matchedTerm: record.matchedTerm ?? null,
      });
    }
    candidates.sort((a, b) => b.score - a.score || a.rj.localeCompare(b.rj));
    // 只保留标题证据足够的候选；低于 0.7 的搜索噪声不进入自动匹配结果。
    const confident = candidates.filter((candidate) => candidate.score >= 0.7);
    return { workId, names: baseNames, japaneseNames, bangumi: bangumi.slice(0, 6), candidates: (confident.length ? confident : candidates.slice(0, 3)).slice(0, 8) };
  } finally { client.close?.(); }
}

export { localTitles, bangumiSearch };
