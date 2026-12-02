// Interactive discovery only. A confirmed storefront record is not proof of the installed edition.
import { realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { extractProgramTitles, groupProgramTitles, isStructuredGameTitle } from './program-title.mjs';
import { automaticSearchTitle, automaticTitleParts, matchTitleKey, searchTitle, exactEnough, titleParts } from './program-title-search-terms.mjs';
import { createDlsiteJsonSource, DLSITE_PRODUCT_ID, dlsiteSection, dlsiteDefaultSection } from './dlsite-json-source.mjs';
import { createVndbSource } from './vndb-source.mjs';
import { createBraveSearchSource, createSteamMetadataSource, createPublicJsonRequester, normalizeProviderDescription,
  STEAM_RATE_LIMIT_COOLDOWN_MS } from './game-search-network.mjs';
import { metadataCoverUrl } from './metadata-description-selection.mjs';
import { t2s } from './t2s.mjs';

const STORES = ['dlsite', 'steam'];
const CATALOGUES = ['vndb', 'bangumi'];
const PROVIDERS = [...STORES, ...CATALOGUES];
const SOURCES = [...PROVIDERS, 'brave'];
const APP = /^[1-9]\d{0,9}$/;
const VN = /^v[1-9]\d{0,9}$/;
const SUBJECT = /^[1-9]\d{0,9}$/;
const MAX_INPUT = 500;
const MAX_TERMS = 5;
const MAX_RESULTS = 18;
const scores = { id: 4, exact: 3, related: 2, clue: 1 };
const titleKey = (text) => matchTitleKey(typeof text === 'string' ? text : '');
const dlsiteLocale = (title) => title && /\p{Script=Latin}/u.test(title)
  && !/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(title) ? 'en_US' : 'ja_JP';
const boundedText = (value, limit = 200) => typeof value === 'string'
  ? value.replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, ' ').trim().slice(0, limit) : '';
const idKey = ({ source, id }) => `${source}:${id}`;
const fail = (code, status) => Object.assign(new Error(code), { code, status });

function httpsUrl(value) {
  if (typeof value !== 'string' || value.length > 1200) return null;
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password && !url.port) return url;
  } catch { /* invalid */ }
  return null;
}

function identifyUrl(value) {
  const url = httpsUrl(value);
  if (!url) return null;
  if (['www.dlsite.com', 'dlsite.com'].includes(url.hostname)) {
    const hit = /^\/([a-z0-9-]+)(?:\/(?:touch|smart))?\/work\/=\/product_id\/([^/.]+)(?:\.html)?\/?$/i.exec(url.pathname);
    if (hit && dlsiteSection(hit[1]) && DLSITE_PRODUCT_ID.test(hit[2])) {
      return { source: 'dlsite', id: hit[2].toUpperCase(), section: dlsiteSection(hit[1]) };
    }
  }
  if (url.hostname === 'store.steampowered.com') {
    const hit = /^\/app\/([1-9]\d{0,9})(?:\/|$)/u.exec(url.pathname);
    if (hit) return { source: 'steam', id: hit[1] };
  }
  if (url.hostname === 'vndb.org' && VN.test(url.pathname.slice(1).replace(/\/$/u, ''))) {
    return { source: 'vndb', id: url.pathname.slice(1).replace(/\/$/u, '') };
  }
  if (['bgm.tv', 'bangumi.tv', 'chii.in'].includes(url.hostname)) {
    const hit = /^\/subject\/([1-9]\d{0,9})\/?$/u.exec(url.pathname);
    if (hit) return { source: 'bangumi', id: hit[1] };
  }
  return null;
}

function canonical({ source, id, section }) {
  if (source === 'dlsite') return `https://www.dlsite.com/${dlsiteSection(section) ?? dlsiteDefaultSection(id)}/work/=/product_id/${id}.html`;
  if (source === 'steam') return `https://store.steampowered.com/app/${id}/`;
  if (source === 'vndb') return `https://vndb.org/${id}`;
  if (source === 'bangumi') return `https://bgm.tv/subject/${id}`;
  return null;
}

function safeTerm(value, tyrano = false) {
  const title = searchTitle(value, { tyrano: tyrano === true });
  // Avoid accidentally sending scene/package labels, search directives or contact numbers.
  return title && !/(?:[\[【]\s*(?:汉化|漢化|机翻|機翻|转载|搬运|补丁|補丁|破解)|\b(?:steam|site|inurl|intitle|filetype|qq|discord|telegram|password|token|key)\s*[:：=]|\d{7,}|\.(?:torrent|iso|bin|bat|cmd)\b)/iu.test(title)
    ? title : null;
}

// Engine identifiers sometimes remove word spacing. Leave Japanese and punctuated titles intact.
const spacedTitle = (value) => /^[A-Za-z0-9]{6,80}$/u.test(value) ? value
  .replace(/([a-z]{3,})(of|and|the)(?=[A-Z](?!f\b|nd\b|he\b))/g, '$1 $2')
  .replace(/([A-Z])([A-Z][a-z])/g, '$1 $2').replace(/([a-z0-9])([A-Z])/g, '$1 $2')
  .replace(/([A-Za-z])(\d+)/g, '$1 $2') : value;

function termsOf(query, local = []) {
  const ids = new Map();
  const base = [];
  for (const value of query.split(/\r?\n|[|｜;；]/u).map(text => text.trim()).filter(Boolean).slice(0, 3)) {
    const id = DLSITE_PRODUCT_ID.test(value) ? { source: 'dlsite', id: value.toUpperCase() }
      : VN.test(value) ? { source: 'vndb', id: value } : identifyUrl(value);
    if (id) ids.set(idKey(id), id);
    else {
      const title = safeTerm(value);
      if (title) base.push(title);
    }
  }
  // A pasted SKU is a direct lookup, not permission to search embedded names as well.
  if (ids.size) return { ids: [...ids.values()], terms: [] };
  base.push(...local.slice(0, 2).map(safeTerm).filter(Boolean));
  const preferred = [...new Set(base.map(spacedTitle))];
  const fragments = preferred.flatMap(value => titleParts(value).slice(1)).map(safeTerm)
    .filter(fragment => fragment && distinctiveFragment(fragment));
  return { ids: [], terms: [...new Set([...preferred, ...fragments, ...base])].slice(0, MAX_TERMS), matchTerms: preferred };
}

function findRelease(db, releaseId) {
  if (!db || !Number.isSafeInteger(releaseId) || releaseId <= 0) throw fail('INVALID_RELEASE', 400);
  const row = db.prepare(`SELECT r.rel_path AS rel, r.exe_rel AS exeRel, r.engine, l.path AS root,
    r.id AS releaseId, r.work_id AS workId, w.display_name AS displayName, w.title_jp AS titleJp,
    w.title_cn_raw AS titleCnRaw, w.alias AS alias
    FROM release r JOIN library_root l ON l.id=r.library_root_id JOIN work w ON w.id=r.work_id WHERE r.id=?
    AND NOT EXISTS (SELECT 1 FROM release_trash t WHERE t.release_id=r.id AND t.restored_at IS NULL)`).get(releaseId);
  if (!row) throw fail('RELEASE_NOT_FOUND', 404);
  return row;
}

function boundDlsiteId(db, release) {
  const row = db.prepare(`SELECT w.rj_code AS id, c.rj_code AS confirmed,
    (SELECT a.result_json FROM candidate_decision d JOIN candidate_dlsite a USING (candidate_id)
     WHERE d.release_id=? AND d.rj_choice='dlsite' ORDER BY d.candidate_id DESC LIMIT 1) AS audit
    FROM work w LEFT JOIN dlsite_match_confirmation c ON c.work_id=w.id AND c.rj_code=w.rj_code
    WHERE w.id=?`).get(release.releaseId, release.workId);
  if (!DLSITE_PRODUCT_ID.test(row?.id ?? '')) return null;
  const id = row.id.toUpperCase();
  // A package label or an unconfirmed work.rj_code alone is not a verified binding.
  let audit;
  try { if (row.audit) audit = JSON.parse(row.audit); } catch { /* invalid JSON is not evidence */ }
  const verified = audit?.status === 'verified_id' ? audit.verifiedRj : audit?.status === 'proposed' ? audit.proposedRj : null;
  const linked = identifyUrl(audit?.metadata?.url);
  const reviewed = verified === id && audit?.metadata?.rj === id && boundedText(audit.metadata.title)
    && linked?.source === 'dlsite' && linked.id === id;
  return row.confirmed || reviewed ? { source: 'dlsite', id, section: reviewed ? linked.section : undefined } : null;
}

function embeddedTitles(row, automatic = false, details = {}) {
  try {
    const root = realpathSync(row.root), dir = realpathSync(resolve(root, row.rel));
    const delta = relative(root, dir);
    if (!delta || delta === '..' || delta.startsWith(`..${sep}`) || isAbsolute(delta)) return [];
    const { evidence } = extractProgramTitles(dir, { ...row, deep: automatic,
      ...(automatic && { transformTitle: automaticSearchTitle }),
    });
    if (!automatic) return groupProgramTitles(evidence).filter(group => group.confidence === 'strong')
      .map(group => safeTerm(group.title)).filter(Boolean).slice(0, 2);
    // Use the spelling/punctuation of the structured field itself. A distinct
    // launcher caption, Game.ini title or app.info name is fallback evidence.
    const internal = new Map();
    for (const entry of evidence) {
      if (entry.strength !== 'strong' || !isStructuredGameTitle(entry.kind)) continue;
      const { title } = entry;
      if (title && !internal.has(titleKey(title))) internal.set(titleKey(title), title);
    }
    if (internal.size) {
      const kinds = new Set(evidence.filter(entry => entry.strength === 'strong' && internal.has(titleKey(entry.title))
        && isStructuredGameTitle(entry.kind)).map(entry => entry.kind));
      const engines = new Set([...kinds].map(kind => ({
        'rgss-system': 'rpgmaker_old', 'unity-player-settings': 'unity', 'tyrano-config': 'tyrano',
        'wolf-game-title': 'wolf', 'kirikiri-caption': 'kirikiri', 'unreal-project-display': 'unreal',
        'nw-window-title': 'nwjs', 'nw-html-title': 'nwjs', 'nw-product-name': 'nwjs',
      })[kind] ?? row.engine));
      if (engines.size === 1) details.engine = [...engines][0];
      details.kind = 'structured';
      return [...internal.values()].sort((a, b) => Number(kana.test(b)) - Number(kana.test(a))).slice(0, 2);
    }
    const engineTitle = entry => entry.kind !== 'nw-window';
    const japanese = entry => kana.test(entry.title);
    const strong = evidence.filter(entry => entry.strength === 'strong');
    strong.sort((a, b) => Number(engineTitle(b)) - Number(engineTitle(a)) || Number(japanese(b)) - Number(japanese(a)));
    const unique = entries => new Map(entries.map(entry => [titleKey(entry.title), entry.title]));
    if (strong.length) { details.kind = 'embedded'; return [...unique(strong).values()].slice(0, 2); }
    // If no engine title exists, accept a single unambiguous public ProductName field.
    // Never substitute the presentation-group title, which can have weaker evidence.
    const products = unique(evidence.filter(entry => ['pe-product', 'app-product', 'nw-product-name'].includes(entry.kind)));
    if (products.size === 1) { details.kind = 'product-name'; return [...products.values()]; }
    return [];
  } catch { return []; } // The manually entered titles remain usable when the library is offline.
}

function pairSimilarity(a, b) {
  const pairs = (key) => new Set(Array.from({ length: Math.max(0, key.length - 1) }, (_, i) => key.slice(i, i + 2)));
  const left = pairs(a), right = pairs(b);
  return 2 * [...left].filter(pair => right.has(pair)).length / (left.size + right.size);
}

const distinctiveFragment = value => exactEnough(value) || (titleKey(value).match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/gu) ?? []).length >= 4;
const usefulAutoFragment = value => !/^(?:完全版|完整版|通常版|限定版|体験版|试玩版|汉化版|漢化版|中文版|日本語版|英語版|体験版付き|序章|序幕|終章|终章|特別編|番外篇|本編|追加版|プロローグ|エピローグ|(?:第)?[一二三四五六七八九十\d]+[章話话部]|chapter|episode|part|volume|version|edition|intro(?:duction)?|prologue|epilogue|ending|main story|side story|expansion|extra|bonus|special|remaster(?:ed)?|(?:chapter|episode|part|volume)\s+(?:\d+|[ivx]+)|demo version|trial version|full version|(?:special|standard|limited|collector'?s|deluxe|complete|definitive|[A-Za-z]+ language) edition)$/iu.test(value)
  && (distinctiveFragment(value) || /^(?:\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}){3,}$/u.test(titleKey(value))
    || /^[a-z]{4,}(?:\s*\d{1,3})?$/iu.test(value)
    || /^[a-z]{4,}\s+(?:II|III|IV|V|VI|VII|VIII|IX|X|XI|XII)$/iu.test(value));
const autoFragments = parts => parts.map(part => automaticSearchTitle(part, { tyrano: true })).filter(part => part && usefulAutoFragment(part));

function autoTermsOf(titles) {
  // Never send the authored full title as-is: strip versions, build numbers and package
  // labels first. Titles that cannot be cleaned are not sent at all.
  const cleaned = (Array.isArray(titles) ? titles : []).map(title => {
    const value = spacedTitle(typeof title === 'string' ? title : '');
    const term = automaticSearchTitle(value, { tyrano: true });
    return term && { title: term, japanese: kana.test(term), chinese: !kana.test(term) && han.test(term) };
  }).filter(Boolean);
  if (!cleaned.length) return { ids: [], terms: [], matchTerms: [], fallback: null };
  const [primary] = cleaned;
  const selected = new Map();
  const add = (term, limit) => {
    if (term && selected.size < limit && !selected.has(titleKey(term))) selected.set(titleKey(term), term);
  };
  // A Japanese title always leads, even when a Chinese/translated title was read first.
  for (const row of cleaned) if (row.japanese) add(row.title, MAX_TERMS);
  // Then the complete primary title after version cleanup (usually the same Japanese title).
  add(primary.title, MAX_TERMS);
  // A Chinese title is auxiliary but must not be crowded out by ordered fragments.
  for (const row of cleaned) if (row.chinese) add(row.title, MAX_TERMS + 1);
  const parts = automaticTitleParts(primary.title).slice(1);
  for (const fragment of autoFragments(parts)) add(spacedTitle(fragment), MAX_TERMS - 1);
  // Keep a spelling without structural punctuation for a clean miss, not as an extra
  // identity reference or an input from a search result.
  const withoutPunctuation = primary.title.replace(/[^\p{L}\p{M}\p{N}\s]+/gu, ' ').replace(/\s+/gu, ' ').trim();
  const fallback = withoutPunctuation && withoutPunctuation !== primary.title ? automaticSearchTitle(withoutPunctuation) : null;
  return { ids: [], terms: [...selected.values()], matchTerms: cleaned.map(row => row.title)
    .filter(term => selected.has(titleKey(term))),
  fallback: fallback && ![...selected.values()].includes(fallback) ? fallback : null };
}

// The queries a search plans to send, in order, including the automatic fallback spelling.
// UI uses it to show (and prefill on failure) what would actually be sent.
function plannedSearchTerms(parsed, automatic) {
  const terms = Array.isArray(parsed?.terms) ? parsed.terms : [];
  // The fallback deliberately shares the primary title's identity key (it only drops
  // punctuation), so it is appended after the already-deduplicated terms.
  return automatic && parsed?.fallback ? [...terms, parsed.fallback] : [...terms];
}

const numbered = (value, automatic) => [(titleKey(value).match(/\d+/gu) ?? []).join(','),
  (automatic ? /\s+(II|III|IV|V|VI|VII|VIII|IX|X|XI|XII)\s*(?:$|[~:!?—―(【「『])/u
    : /\s+(II|III|IV|V|VI|VII|VIII|IX|X|XI|XII)\s*(?:$|[~～:：])/u).exec(value)?.[1] ?? ''].join(':');

const kanaTitle = (value) => typeof value === 'string' && kana.test(value);

// Confirmed Japanese titles are the highest-priority public evidence; Chinese names are a
// last-resort fallback and are never mixed in front of Japanese spelling.
function dbTitleLists(release) {
  const values = [release.titleJp, release.displayName, release.titleCnRaw, release.alias]
    .map((value) => spacedTitle(typeof value === 'string' ? value : '')).filter(Boolean);
  return {
    japanese: values.filter(kanaTitle),
    other: values.filter((value) => !kanaTitle(value)),
  };
}

const uniqueTitles = (values) => [...new Map(values.map((value) => [titleKey(value), value])).values()];

export function inspectAutomaticMetadata({ db, releaseId, sourcePostTitle }) {
  const release = findRelease(db, releaseId);
  const details = { engine: release.engine, kind: null };
  const dbTitles = dbTitleLists(release);
  const fileTitles = embeddedTitles(release, true, details);
  const postTitle = automaticSearchTitle(sourcePostTitle);
  const japanese = uniqueTitles([...dbTitles.japanese,
    ...fileTitles.filter(kanaTitle), ...(postTitle && kanaTitle(postTitle) ? [postTitle] : [])]);
  if (japanese.length) {
    const titleSource = dbTitles.japanese.length ? 'db-jp'
      : postTitle && kanaTitle(postTitle) ? 'source-post' : null;
    return { ...details, ...(titleSource && { titleSource }), parsed: autoTermsOf(japanese) };
  }
  // Program titles are public evidence; they take precedence over the bound ID.
  const fileFallback = uniqueTitles(fileTitles);
  if (fileFallback.length) {
    const jpOnly = fileFallback.filter(kanaTitle);
    return { ...details, chineseFallback: !jpOnly.length, parsed: autoTermsOf(fileFallback) };
  }
  const bound = boundDlsiteId(db, release);
  if (bound) return { ...details, kind: 'bound-id', parsed: { ids: [bound], terms: [] } };
  // A resource-post title is only a fallback, and never overrides a bound ID.
  if (postTitle) {
    return { ...details, titleSource: 'source-post', chineseFallback: !kanaTitle(postTitle), parsed: autoTermsOf([postTitle]) };
  }
  return { ...details, parsed: autoTermsOf([]) };
}

function matchDiscoveryTitle(values, terms, automatic = false) {
  const split = automatic ? (value) => {
    const [full, ...parts] = automaticTitleParts(value);
    return [full, ...autoFragments(parts)];
  } : titleParts;
  const distinctive = automatic ? usefulAutoFragment : distinctiveFragment;
  let match = 'clue';
  for (const value of values) {
    const [full, ...fragments] = split(value);
    const title = titleKey(full);
    if (!title) continue;
    const fragmentKeys = fragments.map(titleKey);
    for (const term of terms) {
      const [queryFull, ...queryFragments] = split(term);
      const key = titleKey(queryFull);
      if (!key) continue;
      if (title === key) return 'exact';
      // A fragment is evidence of a relationship, never a full-title identity. Keep numbered editions separate.
      if (numbered(full, automatic) !== numbered(queryFull, automatic)) continue;
      if ((distinctive(automatic ? queryFull : term) && fragmentKeys.includes(key))
        || (distinctive(full) && queryFragments.some(fragment => titleKey(fragment) === title))) {
        match = 'related';
        continue;
      }
      const min = Math.min(title.length, key.length), max = Math.max(title.length, key.length);
      if (exactEnough(term) && min >= 6 && min / max >= 0.55
        && (title.includes(key) || key.includes(title) || pairSimilarity(title, key) >= 0.77)) match = 'related';
    }
  }
  return match;
}

const bangumiHeaders = { accept: 'application/json', 'user-agent': 'ButterCoding/0.1 (local game library)' };
function bangumiRow(raw) {
  if (raw?.type !== 4 || !SUBJECT.test(String(raw.id ?? '')) || !boundedText(raw.name || raw.name_cn)) return null;
  const infobox = Array.isArray(raw.infobox) ? raw.infobox.slice(0, 80) : [];
  const values = key => {
    const value = infobox.find(item => typeof item?.key === 'string' && key.test(item.key.trim()))?.value;
    return Array.isArray(value) ? value.slice(0, 12).map(item => item?.v).filter(value => typeof value === 'string')
      : typeof value === 'string' ? [value] : [];
  };
  return { id: String(raw.id), title: raw.name || raw.name_cn, titleZh: raw.name_cn,
    titleJp: typeof raw.name === 'string' && /[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(raw.name) ? raw.name : undefined,
    maker: values(/^(?:开发(?:商|者)?|開發(?:商|者)?|開発(?:元)?|developer)$/iu).join(' / '),
    aliases: values(/^(?:别名|別名|alias(?:es)?)$/iu),
    externalLinks: values(/^VNDB$/iu).map(value => /^v[1-9]\d{0,9}$/u.test(value.trim()) ? `https://vndb.org/${value.trim()}` : value.trim()),
    tags: [...(Array.isArray(raw.tags) ? raw.tags.slice(0, 12).map(tag => tag?.name) : []),
      ...(Array.isArray(raw.meta_tags) ? raw.meta_tags.slice(0, 12) : [])],
    description: raw.summary, releaseDate: raw.date ?? raw.air_date, coverUrl: raw.images?.large ?? raw.images?.common };
}

async function bangumiSearch(term, { request, signal }) {
  // The legacy search endpoint serves summaries in medium responses without a private account/token.
  const url = new URL(`https://api.bgm.tv/search/subject/${encodeURIComponent(term)}`);
  url.search = 'type=4&responseGroup=medium&max_results=6';
  const data = await request(url, { headers: bangumiHeaders, signal, notFound: true });
  if (!data || (data.results === 0 && !data.list) || (data.code === 404 && data.error === 'Not Found' && !data.list)) return [];
  if (!Array.isArray(data.list)) throw fail('INVALID_RESPONSE', 502);
  return data.list.slice(0, 6).map(bangumiRow).filter(Boolean);
}

async function bangumiDetail(id, { request, signal }) {
  const data = await request(new URL(`https://api.bgm.tv/v0/subjects/${id}`), { headers: bangumiHeaders, signal, notFound: true });
  if (!data || data.type !== 4) return null;
  const row = bangumiRow(data);
  if (row?.id !== id) throw fail('INVALID_RESPONSE', 502);
  return row;
}

const chinese = language => /^zh(?:-|$)/iu.test(language ?? '');
const kana = /[\p{Script=Hiragana}\p{Script=Katakana}]/u;
const han = /\p{Script=Han}/u;

function inferDescriptionLanguage(text, declared) {
  // Locale isn't a declaration. In particular Bangumi summary is free text, and
  // both storefronts sometimes return the original. Avoid treating Han-only Japanese as zh.
  if (kana.test(text)) return 'ja';
  if (han.test(text)) {
    const normalized = t2s(text);
    const clauses = normalized.match(/这(?:是|款|个|部|里|场)|的(?:故事|世界|冒险|旅程|玩家|游戏)|玩家(?:将|可以|扮演|需要)|你(?:将|可以|需要)|为了|以及|并且|一起|随着|故事(?:讲述|发生)|讲述了|(?:寻找|踏上|展开|探索)(?:之旅|冒险|故事|未知)|将会|在[^\n。！？]{1,20}中/gu) ?? [];
    if (chinese(declared) || (normalized.match(/\p{Script=Han}/gu)?.length >= 8 && new Set(clauses).size >= 2)) {
      return chinese(declared) ? declared : 'zh';
    }
    return 'und';
  }
  if (/\b(?:the|and|with|into|from|you|your|is|are|of)\b/iu.test(text) && /[a-z]{3}/iu.test(text)) return 'en';
  return declared && !chinese(declared) && declared !== 'ja' ? declared : 'und';
}

function providerDescription(row, source, rich) {
  const description = normalizeProviderDescription(row?.description, { bbcode: source === 'vndb' });
  if (!description) return {};
  const declared = typeof row.descriptionLanguage === 'string' && /^[a-z]{2,3}(?:-[a-z\d]{2,8}){0,3}$/iu.test(row.descriptionLanguage)
    ? row.descriptionLanguage : null;
  const language = rich ? inferDescriptionLanguage(description, declared) : declared;
  return { description, ...(language && { descriptionLanguage: language }) };
}

function providerFacts(row, source, rich) {
  const coverUrl = rich ? metadataCoverUrl(row.coverUrl, source) ?? undefined : httpsUrl(row.coverUrl)?.href;
  const list = (values, length, size) => Array.isArray(values)
    ? [...new Set(values.slice(0, length).map(value => boundedText(value, size)).filter(Boolean))] : [];
  const links = rich && Array.isArray(row.externalLinks) ? row.externalLinks.slice(0, 32).map(identifyUrl)
    .filter(link => link && ((source === 'vndb' && link.source === 'bangumi') || (source === 'bangumi' && link.source === 'vndb')))
    .map(link => ({ source: link.source, id: link.id, url: canonical(link) })) : [];
  return {
    ...(rich && { titleZh: boundedText(row.titleZh), aliases: list([...(Array.isArray(row.aliases) ? row.aliases.slice(0, 20) : []), row.altName], 21, 200) }),
    maker: boundedText(Array.isArray(row.developers) ? row.developers.slice(0, rich ? 12 : undefined).join(' / ') : row.maker ?? row.circle),
    releaseDate: boundedText(row.releaseDate, 40),
    coverUrl,
    tags: rich ? list(row.tags, 12, 60) : (Array.isArray(row.tags) ? row.tags : []).slice(0, 12).map(tag => boundedText(tag, 60)).filter(Boolean),
    ...(links.length && { links: links.filter((link, index) => links.findIndex(other => other.url === link.url) === index) }),
    ...providerDescription(row, source, rich),
  };
}

const issue = (error) => {
  if (error?.status === 429) return 'RATE_LIMITED';
  if (error?.code === 'VNDB_HTTP') {
    if (/\bHTTP (?:401|403)\b/u.test(error.message)) return 'ACCESS_DENIED';
    if (/\bHTTP 503\b/u.test(error.message)) return 'UNAVAILABLE';
  }
  if (error?.code === 'DLSITE_REGION_BLOCKED' || error?.status === 451) return 'REGION_BLOCKED';
  if (error?.status === 401 || error?.status === 403) return 'ACCESS_DENIED';
  if (error?.status === 503 || error?.code === 'STEAM_NOT_AVAILABLE') return 'UNAVAILABLE';
  if (['TIMEOUT', 'ABORTED'].includes(error?.code) || ['TimeoutError', 'AbortError'].includes(error?.name ?? error?.cause?.name)) return 'TIMEOUT';
  if (error?.code === 'REDIRECT_BLOCKED') return 'REDIRECT_BLOCKED';
  if (/INVALID_RESPONSE|PARSE/u.test(error?.code ?? '')) return 'INVALID_RESPONSE';
  return 'UPSTREAM_ERROR';
};

export function createGameMetadataSearch({ fetchImpl = fetch, vndb = createVndbSource({ fetchImpl, timeoutMs: 8000 }),
  brave = createBraveSearchSource({ fetchImpl, timeoutMs: 6000 }), steam = createSteamMetadataSource({ fetchImpl, timeoutMs: 6000 }),
  makeDlsite = (signal, locale, interactive) => createDlsiteJsonSource({ timeoutMs: 8000, locale, fetchImpl, signal, includeVj: true, interactive }),
  bangumi, bangumiLookup, timeLimitMs = 25000 } = {}) {
  const requestBangumi = createPublicJsonRequester(fetchImpl, 3500);
  const searchBangumi = bangumi ?? ((term, signal) => bangumiSearch(term, { request: requestBangumi, signal }));
  const detailBangumi = bangumiLookup ?? (!bangumi && ((id, signal) => bangumiDetail(id, { request: requestBangumi, signal })));
  // Serialized interactive requests avoid an unbounded queue and accidental quota bursts.
  let busy = false;
  // After an upstream rate limit or block, don't retry that provider for every UI click.
  const cooldowns = new Map();
  return async function search({ query, releaseId, db, mode, sourcePostTitle } = {}) {
    if (mode !== undefined && mode !== 'auto' && mode !== 'manual') throw fail('INVALID_SEARCH_MODE', 400);
    const rich = mode !== undefined;
    if (mode === 'auto' && query === undefined) query = '';
    if (typeof query !== 'string' || query.length > MAX_INPUT || query.split(/\r?\n|[|｜;；]/u).filter(s => s.trim()).length > 3
      || (mode === 'auto' && query.trim()) || (mode === 'manual' && !query.trim())) {
      throw fail('INVALID_SEARCH_QUERY', 400);
    }
    if (busy) throw fail('SEARCH_BUSY', 429);
    busy = true;
    const dlsiteClients = new Map();
    let plannedTerms;
    try {
      const automatic = mode === 'auto';
      const release = !automatic && releaseId != null ? findRelease(db, releaseId) : null;
      // Auto prefers game-file titles, then a verified binding, then the worker's optional title.
      // Explicit manual queries and pasted IDs never read local title fields.
      const { parsed, titleSource } = automatic ? inspectAutomaticMetadata({ db, releaseId, sourcePostTitle })
        : { parsed: termsOf(query, mode !== 'manual' && !query.trim() && release ? embeddedTitles(release) : []) };
      // Planned queries are known before any provider call, so a failure can still report them.
      plannedTerms = plannedSearchTerms(parsed, automatic);
      if (!parsed.ids.length && !parsed.terms.length) throw fail('NO_PUBLIC_TITLE', 400);
      const { ids, terms, matchTerms = [], fallback } = parsed;
      const titleMatch = (values, references) => matchDiscoveryTitle(values, references, automatic);
      const signal = AbortSignal.timeout(timeLimitMs);
      const dlsite = (locale = 'ja_JP') => {
        if (!dlsiteClients.has(locale)) dlsiteClients.set(locale, makeDlsite(signal, locale, rich));
        return dlsiteClients.get(locale);
      };
      const vndbOptions = { signal, ...(rich && { includeExternalLinks: true }) };
      const catalogues = { vndb: (term) => vndb.search(term, vndbOptions), bangumi: (term) => searchBangumi(term, signal) };
      const status = Object.fromEntries(SOURCES.map(source => [source, { source, succeeded: 0, code: null, paused: false }]));
      const leads = new Map();
      const catalogueRows = new Map();
      const webLinks = new Map();
      const exactListings = new Set();
      const alternatives = new Set();
      const sentTerms = new Set();
      const mergeEvidence = (target, entry) => {
        if (!target.evidence.some(value => value.source === entry.source && value.kind === entry.kind
          && value.term === entry.term && value.url === entry.url)) target.evidence.push(entry);
      };
      const putLead = (record, evidence, header = {}) => {
        const key = idKey(record);
        const old = leads.get(key);
        if (old) {
          mergeEvidence(old, evidence);
          if (header.title && (!old.title || (header.trusted && !old.trusted))) Object.assign(old, header);
        } else leads.set(key, { ...record, ...header, evidence: [evidence] });
      };
      const call = async (source, run, phase = 'discovery', term) => {
        const route = status[source];
        if (route.paused || route.failedPhase === phase) return null;
        const cooldown = cooldowns.get(source);
        if (cooldown?.until > Date.now()) { Object.assign(route, { code: cooldown.code, paused: true }); return null; }
        try {
          signal.throwIfAborted();
          if (term) sentTerms.add(term);
          const value = await run();
          route.succeeded++;
          return value;
        } catch (error) {
          if (['DLSITE_NOT_FOUND', 'NOT_GAME'].includes(error?.code)) { route.succeeded++; return null; }
          const code = issue(error);
          route.code = code;
          if (error?.code === 'STEAM_NOT_AVAILABLE') return null; // SKU-specific, not a provider outage.
          if (['RATE_LIMITED', 'ACCESS_DENIED', 'REGION_BLOCKED', 'REDIRECT_BLOCKED', 'UNAVAILABLE'].includes(code)) {
            route.paused = true;
            const retryAt = Number.isSafeInteger(error?.retryAt) ? error.retryAt : 0;
            const minimumMs = code === 'RATE_LIMITED' && source === 'steam' ? STEAM_RATE_LIMIT_COOLDOWN_MS : 60_000;
            cooldowns.set(source, { code, until: Math.max(Date.now() + minimumMs, retryAt) });
          } else route.failedPhase = phase; // Don't repeat a failed search endpoint or detail endpoint.
          return null;
        }
      };
      const storeSearch = async (source, term, kind = 'store_search', section = 'maniax') => {
        const locale = dlsiteLocale(term);
        const rows = await call(source, async () => {
          const value = source === 'dlsite' ? await dlsite(locale).search(term, { section }) : await steam.search(term, { signal });
          if (!Array.isArray(value)) throw fail('INVALID_RESPONSE', 502);
          return value;
        }, 'discovery', term);
        for (const row of (rows ?? []).slice(0, 12)) {
          const id = String(source === 'dlsite' ? row?.rj ?? '' : row?.id ?? '').toUpperCase();
          if (!(source === 'dlsite' ? DLSITE_PRODUCT_ID : APP).test(id)) continue;
          const title = boundedText(row.title);
          const providerTitles = [title, row.titleJp, row.altName];
          const match = titleMatch(providerTitles, matchTerms);
          if (!title || (!automatic && match === 'clue' && titleMatch(providerTitles, [term]) === 'clue')) continue;
          if (match === 'exact') exactListings.add(source);
          const linked = identifyUrl(row.url);
          putLead({ source, id }, { source, kind, term },
            { title, trusted: !automatic || match !== 'clue', ...(source === 'dlsite' && { locale, section: linked?.id === id ? linked.section : undefined }) });
        }
        return rows !== null;
      };
      const catalogueCandidate = (source, row, match, evidence) => ({
        source, id: String(row.id), title: boundedText(row.title),
        ...(match !== 'clue' && { titleJp: boundedText(row.titleJp), ...providerFacts(row, source, rich) }),
        verified: match !== 'clue', match, url: canonical({ source, id: row.id }), evidence,
      });
      const enrichCatalogue = (target, incoming) => {
        for (const field of ['maker', 'releaseDate', 'coverUrl', 'titleJp', 'titleZh']) {
          if (!target[field] && incoming[field]) target[field] = incoming[field];
        }
        for (const [field, limit] of [['tags', 12], ['aliases', 20]]) {
          target[field] = [...new Set([...target[field], ...incoming[field]])].slice(0, limit);
        }
        if (incoming.links) target.links = [...new Map([...(target.links ?? []), ...incoming.links].map(link => [link.url, link])).values()].slice(0, 32);
        if (incoming.description && (!target.description || (chinese(incoming.descriptionLanguage) && !chinese(target.descriptionLanguage)))) {
          Object.assign(target, { description: incoming.description, descriptionLanguage: incoming.descriptionLanguage });
        }
      };
      const catalogueTitles = row => [row.title, row.titleJp, row.titleZh, ...(Array.isArray(row.aliases) ? row.aliases.slice(0, 20) : [])];
      const catalogueSearch = async (source, term) => {
        const response = await call(source, async () => {
          const payload = await catalogues[source](term);
          if (!Array.isArray(source === 'vndb' ? payload?.results : payload)) throw fail('INVALID_RESPONSE', 502);
          return payload;
        }, 'discovery', term);
        for (const row of (source === 'vndb' ? response?.results ?? [] : response ?? []).slice(0, 8)) {
          const id = String(row?.id ?? '');
          if (!(source === 'vndb' ? VN : SUBJECT).test(id) || !boundedText(row.title)) continue;
          const match = titleMatch(catalogueTitles(row), matchTerms);
          if (match === 'clue' && !automatic) continue;
          if (match === 'exact') exactListings.add(source);
          // Retain the manually requested catalogue alias behavior. Automatic outbound terms
          // are exclusively derived from whitelisted local fields, never remote names or tags.
          if (!automatic && match === 'exact') {
            const jp = safeTerm(source === 'bangumi' ? row.title : row.titleJp);
            if (jp && kana.test(jp) && !terms.some(t => titleKey(t) === titleKey(jp))) alternatives.add(jp);
          }
          const url = canonical({ source, id });
          const evidence = { source, kind: 'catalogue', term, url };
          const key = idKey({ source, id });
          const previous = catalogueRows.get(key);
          if (!previous) catalogueRows.set(key, catalogueCandidate(source, row, match, [evidence]));
          else {
            mergeEvidence(previous, evidence);
            if (!previous.verified && match !== 'clue') {
              catalogueRows.set(key, catalogueCandidate(source, row, match, previous.evidence));
            } else if (match !== 'clue') {
              if (scores[match] > scores[previous.match]) previous.match = match;
              if (rich) enrichCatalogue(previous, providerFacts(row, source, rich));
              else if (!previous.description) Object.assign(previous, providerDescription(row, source));
            }
          }
        }
      };
      const webSearch = async (variants) => {
        if (!brave.configured) return;
        for (const term of variants) {
          const rows = await call('brave', () => brave.search(term, { signal }), 'discovery', term);
          for (const hit of (rows ?? []).slice(0, 8)) {
            const url = httpsUrl(hit.url), title = boundedText(hit.title);
            if (!url || !title) continue;
            const linked = identifyUrl(url.href);
            const match = titleMatch([title], matchTerms);
            if (match === 'exact' && linked) exactListings.add('brave');
            if (linked) {
              // Exact ID, but the web result is discovery evidence only; verify via the fixed origin.
              putLead(linked, { source: 'brave', kind: 'web_index', term, url: canonical(linked) }, { title });
            } else if ((automatic || match !== 'clue') && url.hostname.includes('.') && !/^[\d.]+$/u.test(url.hostname)
              && !/\.(?:local|localhost|internal|test)$/iu.test(url.hostname)) {
              // External pages are never fetched by the service. Remove URL extras before displaying.
              url.search = ''; url.hash = '';
              const evidence = { source: 'brave', kind: 'web_index', term };
              const previous = webLinks.get(url.href);
              if (previous) {
                if (automatic) mergeEvidence(previous, evidence);
              } else webLinks.set(url.href, { source: 'brave', id: url.href, title, url: url.href, match: 'clue', verified: false,
                evidence: [evidence] });
            }
          }
        }
      };
      for (const id of ids) putLead(id, { source: id.source, kind: automatic ? 'bound_id' : 'input_id' });
      const distinct = terms.filter((term, index) => terms.findIndex(other => titleKey(term) === titleKey(other)) === index);
      const has = (rows, source) => [...rows.values()].some(row => row.source === source && (row.trusted || row.verified));
      if (!ids.length && automatic) {
        await Promise.all([
          ...STORES.map(async source => {
            let available = false;
            for (const term of terms) if (await storeSearch(source, term)) available = true;
            if (fallback && !exactListings.has(source)) await storeSearch(source, fallback);
            if (source === 'dlsite' && available && !has(leads, source) && terms.length < MAX_TERMS - Number(Boolean(fallback))
              && /[\p{Script=Han}\p{Script=Katakana}\p{Script=Hiragana}]/u.test(terms[0])) {
              await storeSearch(source, terms[0], 'store_search', 'pro');
            }
          }),
          ...CATALOGUES.map(async source => {
            for (const term of terms) await catalogueSearch(source, term);
            if (fallback && !exactListings.has(source)) await catalogueSearch(source, fallback);
          }),
          (async () => {
            await webSearch(terms);
            if (fallback && !exactListings.has('brave')) await webSearch([fallback]);
          })(),
        ]);
      } else if (!ids.length) {
        const [dlsiteAvailable] = await Promise.all([
          storeSearch('dlsite', terms[0]), storeSearch('steam', terms[0]),
          catalogueSearch('vndb', terms[0]), catalogueSearch('bangumi', terms[0]), webSearch(distinct.slice(0, 2)),
        ]);
        const alternative = [...alternatives].sort()[0];
        const tail = distinct.slice(1);
        await Promise.all([
          ...STORES.map(async source => {
            // Reserve one DLsite query for a catalogue-derived Japanese title when available.
            if (source === 'dlsite' && alternative) await storeSearch(source, alternative, 'catalogue_title');
            const planned = tail.filter(term => !alternative || source !== 'dlsite' || titleKey(term) !== titleKey(alternative))
              .slice(0, source === 'dlsite' && alternative ? 1 : 2);
            const professionalTerm = alternative ?? terms[0];
            const mayUsePro = source === 'dlsite' && dlsiteAvailable
              && /[\p{Script=Han}\p{Script=Katakana}\p{Script=Hiragana}]/u.test(professionalTerm);
            // Keep one of the two variant slots available for the public professional route after a clean miss.
            const slots = 2 - Number(source === 'dlsite' && Boolean(alternative));
            let used = 0;
            for (const term of planned) {
              if (mayUsePro && used === slots - 1 && !has(leads, source)) break;
              await storeSearch(source, term);
              used++;
            }
            if (mayUsePro && used < slots && !has(leads, source)) {
              await storeSearch(source, professionalTerm, alternative ? 'catalogue_title' : 'store_search', 'pro');
            }
          }),
          ...CATALOGUES.map(source => {
            if (!tail.length || has(catalogueRows, source)) return null;
            return catalogueSearch(source, tail[0]);
          }),
        ]);
      }
      const result = await Promise.all(PROVIDERS.map(async source => {
        const candidates = [];
        const input = (lead) => lead.evidence.some(entry => entry.kind === 'input_id' || entry.kind === 'bound_id');
        const priority = (lead) => input(lead) ? 20 : scores[titleMatch([lead.title], matchTerms)] * 3
          + (lead.trusted ? 2 : 0) + (lead.evidence.some(entry => entry.source === 'brave') ? 1 : 0);
        const route = [...leads.values()].filter(row => row.source === source)
          .sort((a, b) => priority(b) - priority(a) || a.id.localeCompare(b.id));
        let details = 0, localizedTried = false;
        for (const lead of route) {
          const catalogue = CATALOGUES.includes(source);
          const previous = catalogue ? catalogueRows.get(idKey(lead)) : null;
          if (previous) {
            for (const evidence of lead.evidence) mergeEvidence(previous, evidence);
            if (previous.verified || !lead.evidence.some(entry => entry.kind === 'web_index')) continue;
          }
          // A new low-match store listing is displayable but does not warrant a detail request
          // or become applicable. A web lead follows the existing fixed-origin verification path.
          const lookup = details < (catalogue && !ids.length ? 2 : 4)
            && !(source === 'vndb' && !vndb.detail) && !(source === 'bangumi' && !detailBangumi)
            && (!automatic || input(lead) || lead.trusted || lead.evidence.some(entry => entry.kind === 'web_index'));
          if (!lookup && !automatic) continue;
          if (lookup) details++;
          const locale = lead.locale ?? dlsiteLocale(terms[0]);
          const detail = lookup ? await call(source, async () => {
            const row = source === 'dlsite' ? await dlsite(locale).detail(lead.id, { section: lead.section })
              : source === 'steam' ? await steam.detail(lead.id, { signal, ...(rich && { includeGenres: true }) })
              : source === 'vndb' ? await vndb.detail?.(lead.id, vndbOptions)
              : await detailBangumi?.(lead.id, signal);
            if (row && ((source === 'dlsite' ? String(row.rj).toUpperCase() : String(row.id)) !== lead.id
              || !boundedText(row.title || row.titleJp))) throw fail('INVALID_RESPONSE', 502);
            return row;
          }, 'detail') : null;
          const title = boundedText(detail?.title || detail?.titleJp || lead.title);
          if (!title) continue; // Never present a bare, unverified input ID as a found result.
          const evidence = [...lead.evidence];
          const detailLink = identifyUrl(detail?.url);
          const url = canonical({ ...lead, section: detailLink?.source === source && detailLink.id === lead.id ? detailLink.section ?? lead.section : lead.section });
          if (detail) evidence.push({ source, kind: catalogue ? 'catalogue' : 'store_detail', url });
          const provenTitles = detail ? [...catalogueTitles(detail), detail.altName] : [title];
          let match = input(lead) ? 'id' : titleMatch(provenTitles, matchTerms);
          // A catalogue alias is useful evidence, but not an exact match to the user's query.
          if (match === 'clue' && detail && evidence.some(entry => entry.kind === 'catalogue_title'
            && titleMatch(provenTitles, [entry.term]) === 'exact')) match = 'related';
          if (match === 'clue' && !automatic && !evidence.some(entry => entry.kind === 'web_index' || entry.kind === 'catalogue_title')) continue;
          // For title discovery, successful ID lookup alone does not prove the web hit matches the title.
          const verified = Boolean(detail) && match !== 'clue';
          if (previous && !verified) continue;
          if (catalogue && verified) {
            const candidate = catalogueCandidate(source, { ...detail, title }, match, evidence);
            if (previous) {
              for (const entry of previous.evidence) mergeEvidence(candidate, entry);
              catalogueRows.set(idKey(candidate), candidate);
            } else candidates.push(candidate);
            continue;
          }
          const facts = verified ? providerFacts(detail, source, rich) : rich ? {} : {
            maker: boundedText(detail?.maker ?? detail?.circle), releaseDate: boundedText(detail?.releaseDate, 40),
            coverUrl: httpsUrl(detail?.coverUrl)?.href,
            tags: (Array.isArray(detail?.tags) ? detail.tags : []).slice(0, 12).map(tag => boundedText(tag, 60)).filter(Boolean),
          };
          if (rich && verified && !localizedTried && !chinese(facts.descriptionLanguage)) {
            localizedTried = true;
            const localized = await call(source, async () => {
              const row = source === 'dlsite' ? await dlsite('zh_CN').detail(lead.id, {
                section: detailLink?.source === 'dlsite' && detailLink.id === lead.id ? detailLink.section : lead.section,
                allowSectionFallback: false,
              }) : await steam.detail(lead.id, { signal, locale: 'schinese' });
              if (row && ((source === 'dlsite' ? String(row.rj).toUpperCase() : String(row.id)) !== lead.id
                || !boundedText(row.title || row.titleJp))) throw fail('INVALID_RESPONSE', 502);
              return row;
            }, 'localized');
            const zh = providerDescription(localized, source, true);
            if (chinese(zh.descriptionLanguage) && zh.description !== facts.description) {
              Object.assign(facts, zh);
              const localizedTitle = boundedText(localized?.titleZh || localized?.title);
              if (han.test(localizedTitle) && !kana.test(localizedTitle) && titleKey(localizedTitle) !== titleKey(title)) {
                facts.titleZh = localizedTitle;
              }
              evidence.push({ source, kind: 'localized_detail', locale: 'zh-CN', url });
            }
          }
          candidates.push({ source, id: lead.id, ...(source === 'dlsite' && { rj: lead.id }),
            title, titleJp: source === 'dlsite' && locale === 'en_US' ? '' : boundedText((verified || !rich) && detail?.titleJp),
            ...facts, url, match, verified, evidence });
        }
        if (rich && source === 'bangumi' && detailBangumi && !ids.length && details < 2) {
          // At most one already verified search hit gets a richer subject read, in the same detail budget.
          const target = [...catalogueRows.values()].filter(row => row.source === 'bangumi' && row.match === 'exact')
            .find(row => !row.tags.length || !row.description || !chinese(row.descriptionLanguage));
          if (target) {
            const row = await call(source, async () => {
              const value = await detailBangumi(target.id, signal);
              if (value && (String(value.id) !== target.id || !boundedText(value.title))) throw fail('INVALID_RESPONSE', 502);
              return value;
            }, 'detail');
            if (row) {
              enrichCatalogue(target, { titleJp: boundedText(row.titleJp), ...providerFacts(row, source, true) });
              mergeEvidence(target, { source, kind: 'catalogue_detail', url: target.url });
            }
          }
        }
        return candidates;
      }));
      const indexed = [...webLinks.values()];
      const candidates = [...result.flat(), ...catalogueRows.values(), ...(automatic ? indexed : indexed.slice(0, 3))];
      const rank = (row) => scores[row.match] * 10 + (row.verified ? 5 : 0) +
        (STORES.includes(row.source) ? 3 : 0) + Math.min(new Set(row.evidence.map(entry => entry.source)).size - 1, 2);
      // Source/ID dedup, not title dedup: editions and translations may be distinct SKUs.
      const ranked = candidates.sort((a, b) => rank(b) - rank(a) || a.source.localeCompare(b.source) || a.id.localeCompare(b.id));
      const sorted = ranked.filter((row, index) => ranked.findIndex(other => idKey(other) === idKey(row)) === index);
      if (automatic) {
        const planned = fallback ? [...terms, fallback] : terms;
        for (const row of sorted) {
          const matched = new Set(row.evidence.map(entry => entry.term));
          row.searchQueries = planned.filter(term => matched.has(term));
          if (row.searchQueries.length) row.searchQuery = row.searchQueries[0];
        }
      }
      // The legacy/manual view is bounded as before. Automatic search retains the combined
      // (already provider-bounded) result set, including non-applicable clues.
      const retained = automatic ? null : new Set(PROVIDERS.map(source => {
        const verified = sorted.filter(row => row.source === source && row.verified);
        return verified.find(row => row.description) ?? verified[0];
      }).filter(Boolean));
      if (retained) for (const row of sorted) {
        if (retained.size >= MAX_RESULTS) break;
        retained.add(row);
      }
      const sources = SOURCES.map(source => {
        const route = status[source];
        const state = route.code ? (route.succeeded ? 'partial' : route.code === 'RATE_LIMITED' ? 'rate_limited' : 'error')
          : route.succeeded ? 'ok' : !ids.length && source === 'brave' && !brave.configured ? 'unconfigured' : 'skipped';
        return { source, status: state, ...(route.code && { code: route.code }) };
      });
      return { ok: true, ...(titleSource && { titleSource }), plannedTerms, terms: [...sentTerms], sources,
        candidates: retained ? sorted.filter(row => retained.has(row)) : sorted };
    } catch (error) {
      // Let the caller show/prefill the intended queries even when no provider result is returned.
      if (plannedTerms && error && typeof error === 'object' && !Array.isArray(error) && error.plannedTerms === undefined) {
        try { error.plannedTerms = plannedTerms; } catch { /* a read-only error keeps its original shape */ }
      }
      throw error;
    } finally {
      busy = false;
      for (const client of dlsiteClients.values()) client.close?.();
    }
  };
}

export { termsOf as gameSearchTerms };
