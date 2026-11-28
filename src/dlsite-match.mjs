import { t2s } from './t2s.mjs';

const RJ = /^RJ\d{6,8}$/i;
const packageNote = /^(?:(?:RJ\d{6,8}|\d{6,8}|18禁ゲーム|PC|Windows|Android|RPG|SLG|ADV|ACT|DL版|同人ゲーム|汉化版?|漢化版?|AI汉化|AI漢化|官中|官方中文|生肉|(?:全)?CG(?:存档|存檔)?|(?:ver\.?|v)\s*\d+(?:\.\d+)*)(?:[ +／,/]+|$))+$/i;
const suffixNote = /(?:[\s_+]+(?:全CG(?:存[档檔])?|存[档檔]|(?:官方中文|完美|精翻|内嵌|内置|AI|机翻)?[汉漢]化版?|官方中文(?:版)?|官中|生肉|[中日]文(?:原)?版|日本語版|RPG|ADV|SLG|PC版)|(?:AI[汉漢]化版?|官方中文(?:版)?|[汉漢]化版|全CG存[档檔]))\s*$/i;
export const normalizedTitle = (value) => String(value ?? '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

export function titleQuery(value) {
  let text = String(value ?? '').normalize('NFKC').trim()
    .replace(/^\s*RJ\s*\d{6,8}(?!\d)(?:[\s_-]+|$)/i, '')
    .replace(/\[([^\]]+)\]|【([^】]+)】|\(([^)]+)\)/g, (all, ...parts) => packageNote.test((parts[0] ?? parts[1] ?? parts[2]).trim()) ? ' ' : all)
    .replace(/_/g, ' ').replace(/\s+/g, ' ').trim();
  for (let prior; text !== prior;) {
    prior = text;
    text = text.replace(/(?:\s|\+)+(?:ver\.?|v)\s*\d+(?:\.\d+)*(?:\s*版)?$/i, '').replace(suffixNote, '').trim();
  }
  // Only a title, not a local path, URL, or email address.
  const key = normalizedTitle(text);
  if (text.length > 160 || /[\\\x00-\x1f]|^\/|\.\.\/|https?:|file:|[\w.+-]+@[\w.-]+\.[a-z]+/i.test(text) || key.length < 2 || /^\d+$/.test(key) || /^(?:game|launcher|unity|rpg|sample|test|unknown|beta)$/.test(key)) return '';
  return text;
}

function similarity(a, b) {
  if (!a || !b) return { score: 0, evidence: '无可比标题' };
  if (a === b) return { score: 1, evidence: '清理目录后全标题相同' };
  // Kana indicate Japanese; never simplify Japanese text as Chinese evidence.
  if (!/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(a + b) && /\p{Script=Han}/u.test(a + b) && t2s(a) === t2s(b)) return { score: .98, evidence: '繁简归一后全标题相同' };
  const x = Array.from(a), y = Array.from(b);
  const small = Math.min(x.length, y.length), large = Math.max(x.length, y.length);
  if (small < 5 || small / large < .55) return { score: 0, evidence: '重合标题太短' };
  // Normalized edit distance is for review ordering only, never a high-confidence hit.
  let row = y.map((_, j) => j + 1);
  row.unshift(0);
  for (let i = 1; i <= x.length; i++) {
    const previous = row;
    row = [i];
    for (let j = 1; j <= y.length; j++) row[j] = Math.min(row[j - 1] + 1, previous[j] + 1, previous[j - 1] + (x[i - 1] !== y[j - 1]));
  }
  const containment = (a.includes(b) || b.includes(a)) ? .88 * small / large : 0;
  return { score: Math.min(.89, Math.max(containment, 1 - row[y.length] / large)), evidence: '近似标题，需复核' };
}

export function rankTitles(queries, candidates) {
  const byId = new Map();
  for (const hit of candidates) {
    if (!hit || !RJ.test(hit.rj ?? '')) continue;
    const rj = hit.rj.toUpperCase();
    const titles = [...new Set([hit.title, hit.titleCnRaw, hit.titleJp])].filter((title) => typeof title === 'string' && title);
    for (const title of titles) for (const query of queries) {
      const result = similarity(normalizedTitle(query), normalizedTitle(title));
      const prev = byId.get(rj);
      if (!prev || result.score > prev.score) byId.set(rj, { rj, title, url: hit.url, circle: hit.circle ?? null, query, ...result, comparedLength: Array.from(normalizedTitle(query)).length });
    }
  }
  return [...byId.values()].sort((a, b) => b.score - a.score || a.rj.localeCompare(b.rj));
}

function enrich(raw) {
  const titleCnRaw = raw.titleCnRaw || null;
  return { ...raw, titleCnRaw, titleCn: titleCnRaw ? t2s(titleCnRaw) : null,
    ...(raw.descriptionCnRaw ? { descriptionCn: t2s(raw.descriptionCnRaw) } : {}) };
}

export async function resolveItem(item, source, hints = []) {
  const base = { name: item.name, path: item.path, category: item.category || '', localRj: item.rj || null, rjSource: item.rjSource || null };
  if (item.structure === 'collection') return { ...base, status: 'skipped', reason: '疑似合集或多版本，先拆成作品再检索' };
  const queries = [...new Set([titleQuery(item.name), ...hints.map(titleQuery)].filter(Boolean))].slice(0, 3);
  // A directory RJ can be checked directly; uncorroborated text-file RJ is only a hint.
  const code = RJ.test(item.rj ?? '') ? item.rj.toUpperCase() : null;
  const explicit = code && (item.rjSource === 'directory_name' || new RegExp(`(?:^|[^a-z0-9])${code}(?![0-9])`, 'i').test(item.name));
  let direct = null;
  if (code) {
    try { direct = await source.detail(code); }
    catch (error) { if (error.code !== 'DLSITE_NOT_FOUND') throw error; }
  }
  const detailFor = (hit) => (direct?.rj === hit.rj) ? direct : source.detail(hit.rj);
  if (direct && explicit) {
    const corroboration = rankTitles(queries, [direct])[0];
    const supported = !queries.length || corroboration?.score >= .98;
    return { ...base, status: supported ? 'verified_id' : 'review', reason: supported ? '目录番号与 DLsite 作品页一致' : '目录番号有效，但标题不一致，可能是译名或其它版本', candidates: corroboration ? [corroboration] : [], metadata: enrich(direct), verifiedRj: code };
  }
  if ((!item.exe && (!item.engine || item.engine === 'unknown')) && !code) return { ...base, status: 'skipped', reason: '未找到入口或引擎，未将目录名外发' };
  if (!queries.length) return { ...base, status: direct ? 'review' : 'skipped', reason: '无可用标题；本地文件中的 RJ 不能单独确认', ...(direct ? { metadata: enrich(direct) } : {}) };
  const hits = direct ? [direct] : [];
  for (const query of queries) hits.push(...await source.search(query));
  const ranked = rankTitles(queries, hits);
  const good = ranked.filter((hit) => hit.score >= .58);
  const best = good[0];
  const candidates = (best ? good : ranked).slice(0, 5).map((hit) => ({ ...hit, score: Number(hit.score.toFixed(3)), localFileHint: Boolean(code === hit.rj && !explicit) }));
  if (!best) return { ...base, status: direct ? 'review' : 'no_match', reason: hits.length ? '搜索结果无足够的标题证据' : 'DLsite 无结果', candidates, ...(direct ? { metadata: enrich(direct) } : {}) };
  const runnerUp = good[1];
  const close = runnerUp && best.score - runnerUp.score < .1;
  const disputed = direct && direct.rj !== best.rj;
  const enough = best.score >= .98 && best.comparedLength >= 5 && !close && !disputed && !(explicit && code !== best.rj);
  if (!enough) return { ...base, status: 'review', reason: close ? '多个 RJ 得分接近，可能是同名或不同语言版本' : disputed ? '搜索结果与本地文件番号冲突' : '标题证据不足以提出唯一番号', candidates };
  try {
    const detail = await detailFor(best);
    const verified = rankTitles(queries, [detail])[0];
    if (detail.rj !== best.rj || !(verified?.score >= .98)) return { ...base, status: 'review', reason: '详情页标题未能复核搜索命中', candidates };
    return { ...base, status: 'proposed', proposedRj: best.rj, reason: '全标题一致，详情页番号校验通过；待人工确认', candidates, metadata: enrich(detail) };
  } catch (error) {
    if (error.code !== 'DLSITE_NOT_FOUND') throw error;
    return { ...base, status: 'review', reason: '候选详情不存在或已下架，不能核验', candidates };
  }
}