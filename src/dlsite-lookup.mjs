// dlsite-lookup.mjs —— 人工补全用：中文名/日文名/DLsite 链接 → DLsite 元数据与封面
//
// 搜索只读、不写库；确认后由 applyDlsiteLookup 复用 apply-dlsite-refresh：
// 只填空缺字段、补别名/标签/封面，不覆盖已有 display_name / 自定义封面。
import { createDlsiteJsonSource } from './dlsite-json-source.mjs';
import { applyDlsiteRefresh } from './apply-dlsite-refresh.mjs';
import { normalizedTitle, titleQuery } from './dlsite-match.mjs';

const RJ = /^RJ\d{6,8}$/i;
const URL_RJ = /dlsite\.com\/[a-z0-9-]+\/work\/=\/product_id\/(RJ\d{6,8})/i;

function termsOf(input) {
  const raw = String(input ?? '').trim().slice(0, 500);
  if (!raw) return { rjs: [], terms: [] };
  const rjs = [...raw.matchAll(new RegExp(URL_RJ, 'gi'))].map((match) => match[1].toUpperCase());
  const terms = raw.split(/\r?\n|[|｜;；]/).map((value) => value.trim())
    .filter((value) => value && !URL_RJ.test(value) && titleQuery(value))
    .slice(0, 3);
  if (!rjs.length && !terms.length && RJ.test(raw)) rjs.push(raw.toUpperCase());
  return { rjs: [...new Set(rjs)], terms: [...new Set(terms)] };
}

function candidateMeta(record) {
  return {
    rj: record.rj, title: record.title, titleJp: record.titleJp, titleCn: record.titleCn ?? null,
    circle: record.circle, releaseDate: record.releaseDate, tags: record.tags ?? [],
    coverUrl: record.coverUrl, kana: record.kana ?? null, altName: record.altName ?? null,
    url: record.url,
  };
}

const scoreOf = (record, terms) => {
  if (!terms.length) return 1;
  const titles = [record.title, record.titleJp, record.altName].filter(Boolean).map(normalizedTitle);
  let best = 0;
  for (const term of terms) {
    const needle = normalizedTitle(term);
    if (!needle) continue;
    for (const title of titles) {
      if (title === needle) best = Math.max(best, 1);
      else if (title.includes(needle) || needle.includes(title)) best = Math.max(best, .7);
    }
  }
  return best;
};

export async function lookupDlsite(input, { source, maxCandidates = 8 } = {}) {
  const { rjs, terms } = termsOf(input);
  if (!rjs.length && !terms.length) return { query: String(input ?? ''), terms, candidates: [] };
  const client = source ?? createDlsiteJsonSource({ timeoutMs: 20_000 });
  const records = new Map();
  try {
    for (const rj of rjs) {
      try { const detail = await client.detail(rj); if (detail) records.set(detail.rj.toUpperCase(), detail); }
      catch (error) {
        if (error?.code === 'DLSITE_REGION_BLOCKED') throw error;
      }
    }
    for (const term of terms) {
      let hits = [];
      try { hits = await client.search(term); }
      catch (error) {
        if (error?.code === 'DLSITE_REGION_BLOCKED') throw error;
        continue;
      }
      const ranked = hits.map((hit) => ({ hit, score: scoreOf(hit, [term]) }))
        .filter((entry) => entry.score > 0)
        .sort((a, b) => b.score - a.score || a.hit.rj.localeCompare(b.hit.rj));
      for (const { hit } of ranked.slice(0, 4)) {
        if (!records.has(hit.rj.toUpperCase())) records.set(hit.rj.toUpperCase(), hit);
      }
    }
    const top = [...records.values()].map((record) => ({ record, score: scoreOf(record, terms) }))
      .sort((a, b) => b.score - a.score || a.record.rj.localeCompare(b.record.rj))
      .slice(0, maxCandidates);
    const candidates = [];
    for (const entry of top) {
      let record = entry.record;
      if (!record.tags || !record.coverUrl) {
        try { record = await client.detail(record.rj); } catch { /* 保留搜索摘要 */ }
      }
      candidates.push({ ...candidateMeta(record), score: Number(entry.score.toFixed(3)) });
    }
    return { query: String(input ?? ''), terms, rjs, candidates };
  } finally {
    client.close?.();
  }
}

export async function applyDlsiteLookup(db, { workId, rj, covers = true, tags = true } = {}) {
  if (!Number.isSafeInteger(workId) || workId <= 0) throw new Error('作品编号无效');
  if (!RJ.test(String(rj ?? ''))) throw new Error('DLsite 作品编号无效');
  const client = createDlsiteJsonSource({ timeoutMs: 20_000 });
  let metadata;
  try {
    const record = await client.detail(String(rj).toUpperCase());
    metadata = candidateMeta(record);
  } finally { client.close?.(); }
  const report = {
    schema: 'game-library/dlsite-refresh@1', generatedAt: new Date().toISOString(),
    results: [{ workId, status: 'proposed', proposedRj: metadata.rj, metadata, reason: '人工搜索补全' }],
  };
  const result = await applyDlsiteRefresh(db, report, { covers, tags, overwriteCovers: false, dryRun: false });
  return { metadata, applied: result.applied, failures: result.failures };
}
