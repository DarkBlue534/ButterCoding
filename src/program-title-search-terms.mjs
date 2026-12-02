import { identityText, titleKey } from './program-title.mjs';
import { t2s } from './t2s.mjs';

const label = /^(?:[【［\[]\s*(?:v(?:er(?:sion)?)?\.?\s*\d+(?:\.\d+)*|製品版|正式版|简体中文版|繁体中文版)\s*[】］\]]\s*)+/iu;
const version = /(?:[\s_~～.\-]*(?:製品版|正式版|[oＯ]?v(?:er(?:sion)?)?\.?\s*\d+(?:\.\d+)+(?:[a-z])?|\d+(?:\.\d+)+(?:版)?))\s*$/iu;
const bonus = /(?:\s*\+\s*(?:購入特典|予約特典|初回特典|特典|附赠特典)(?:\s*[x×*]\s*\d{1,2})?)+\s*$/iu;
const undecorated = value => value.normalize('NFKC').replace(bonus, '').trim();
// Only known subtitle delimiters: an unspaced hyphen or arbitrary spaces can be part of a title.
const subtitle = /[~～:：]|\s+[–—-]\s+/u;
export function titleParts(value) {
  const full = typeof value === 'string' ? undecorated(value.slice(0, 500)) : '';
  return [full, ...full.split(subtitle, 8).map(part => part.trim()).filter(part => part && part !== full)];
}
// Explicit auto matching may try more structural splits than manual title searches.
// Keep the full title, preserve ordinary commas, unspaced hyphens and numeric colons,
// and treat paired brackets as a possible subtitle only at a title boundary.
export function automaticTitleParts(value) {
  const [full] = titleParts(value);
  const delimited = full
    .replace(/^(?:【([^】]+)】|「([^」]+)」|『([^』]+)』)\s*(?=\S)/u, '$1$2$3 ~ ')
    .replace(/(?<=\S)\s*(?:\(([^()]+)\)|【([^】]+)】|「([^」]+)」|『([^』]+)』)$/u, ' ~ $1$2$3$4');
  const fragments = delimited.split(/(?:[~!?]+|(?<!\d):|:(?!\d)|[—―]+|\s+[–-]\s+)/u, 8);
  return [full, ...fragments.map(part => part.trim()).filter(part => part && part !== full)];
}
function searchableIdentity(raw, tyrano) {
  if (/(?:[@\\]|(?:^|\s)(?:project|sample|test)[_ -])/iu.test(raw) || (!tyrano && raw.includes('/')) || /^da\d{3,}$/iu.test(raw)) return null;
  if (/^\w+_\w+$/u.test(raw) && /^[\x20-\x7e]+$/u.test(raw)) return null; // ambiguous internal identifier
  return identityText(raw, { tyrano });
}

// Keep manual title and direct lookup behavior separate from automatic cleanup.
export function searchTitle(value, { tyrano = false } = {}) {
  if (typeof value !== 'string') return null;
  let raw = value.normalize('NFKC').replace(/[\u2800\u200b\u200c\u200d\ufeff]+/gu, ' ').trim();
  raw = raw.replace(/\s*[-–—|]*\s*(?:更多资源(?:请关注|发布)?|资源发布|Telegram\s*[@:：]|https?:\/\/|www\.|\|\s*TL\s*:|\[\s*フキダシスキップ\s*:|\[\s*F4\s*\]| - 无奈ovo)(?:.*)$/iu, '');
  raw = raw.replace(label, '').trim();
  for (let i = 0; i < 2; i++) raw = undecorated(raw.replace(version, ''));
  return searchableIdentity(raw, tyrano);
}

const releaseVersion = String.raw`(?:[oO]?v(?:er(?:sion)?)?\.?\s*\d+(?:\.\d+)+(?:[a-z\d]+)?(?:[._+-][a-z\d]+)*(?:\s+(?:hotfix|beta|alpha|rc|build)\s*\d*)?(?:修正版|更新版|版)?|\d+(?:\.\d+)+版|[Bb]uild[.\s_#-]?\d{3,}|製品版|正式版|更新版|修正版)`;
const packageLabel = String.raw`(?:(?:AI|人工|民间|民間|官方|简体|簡體|繁体|繁體|完全|完整|精校|内嵌|內嵌|高质量|高質量)\s*)*(?:官方中文(?:版)?|官中|中文(?:版|化)|[汉漢]化|[机機]翻|[机機]譯|步兵|[无無][码碼]|存[档檔]|全\s*CG|破解|完全版|完整版|通常版|限定版|体験版|试玩版)(?:\s*(?:版|补丁|補丁|整合版|修正版|补全|補全|合集|包|[组組]))?`;
const trailer = String.raw`(?:\b(?:https?|ftp|magnet|file)\s*:|\bwww\.|\b(?:[a-z\d-]+\.)+(?:com|org|net|cn|io|jp|me|gg|xyz|top|link|online|info|cc)(?![a-z\d.-])|\b[\w.+-]+@[\w.-]+\.[a-z]{2,}\b|(?<!\w)@[\p{L}\d_]|(?:[百佰]度云|度[盘盤]|[网網][盘盤]|夸克(?:云|[盘盤])|阿里云[盘盤]|迅雷(?:云|快)[盘盤]|提取[码碼]|取件[码碼]|解[压壓](?:[码碼]|密[码碼])|密[码碼]\s*[:=]|[下][载載](?:[点點]|地址|链接|鏈接|鏈結|站|口令)?|联系(?:方式|我们)?|聯繫(?:方式|我們)?|微信(?:[号號])?|公众号|公眾號|微[博訊讯]|[请請][关關]注|加群|入群|更多[资資]源|[资資]源(?:发布|發佈|分享)|[发發]布(?:者|站)|社[团團]\s*[:=])|\b(?:qq(?:\s*[群号號])?|discord|telegram|wechat|e-?mail|tel|contact|password|passwd|pwd|token|key)\s*[:=]|\b(?:qq(?:\s*[群号號])?|tg)\s*\d{4,}|\b(?:contact\s+(?:me|us)|translated\s+by|translation\s+by|TL\s*:)|フキダシスキップ\s*:|\[\s*F4\s*\]|无奈ovo)`;
const hasTrailer = new RegExp(trailer, 'iu');
const labelledCredit = /(?:[汉漢]化|翻[译譯]|社[团團])[组組]?\s*(?:[:=]|(?:by|制作|製作)\s+)/iu;
const groupLabel = /(?:[汉漢]化|翻[译譯]|字幕)[组組]|社[团團](?:出品|制作|製作|发布|發佈|(?=\s*(?:$|[|_:+~—–-])))/iu;
const nakedVersion = String.raw`\d+\.\d{2,}(?:\.\d+)*(?:[a-z]\d*)?`;
// A calendar date used as a version tail (2026.11.30, 2026-11-30, 2026/11/30).
const dateVersion = String.raw`\d{4}[._/-]\d{1,2}[._/-]\d{1,2}`;
const annotationLabel = new RegExp(`^(?:${releaseVersion}|${nakedVersion}|${packageLabel})(?=$|[\\s:;,+/]|${packageLabel})`, 'iu');
const trailingVersion = new RegExp(`(?:^|[\\s_|+—–-])(?:${nakedVersion}|${dateVersion})$`, 'iu');
const packages = new RegExp(`(?:^|(?<=[\\s_|+~:!?;,—–/-]))${packageLabel}(?=$|[\\s_|+~:!?;,—–/-])|${packageLabel}$`, 'giu');
const versions = new RegExp(`(?:(?<![a-z0-9])|(?=v))${releaseVersion}(?![a-z0-9])`, 'giu');
const bracketed = /\([^()]*\)|\[[^\[\]]*\]|【[^【】]*】|「[^「」]*」|『[^『』]*』|\{[^{}]*\}/gu;

export function automaticSearchTitle(value, { tyrano = false } = {}) {
  if (typeof value !== 'string' || value.length > 500) return null;
  let raw = value.normalize('NFKC').trim().split(/[\r\n\u2028\u2029]/u, 1)[0]
    .replace(/[\p{Cc}\u2800\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]+/gu, ' ').trim();
  if (/^(?:[a-z]:[/\\]|\.{0,2}[/\\]|[\\/]{2}|[\s-]*[+＋]\d{5,})/iu.test(raw)) return null;
  // A qualifying annotation is disposable as a whole (including attribution), while authored
  // brackets can still contain the subtitle. In free text, don't guess how far a credit extends.
  raw = raw.replace(bracketed, (part) => {
    const inner = part.slice(1, -1).trim();
    return hasTrailer.test(inner) || groupLabel.test(inner) || labelledCredit.test(inner) || annotationLabel.test(inner) ? ' ' : part;
  });
  // A free-form group name can precede “汉化组” and can itself contain spaces or hyphens.
  // Without a clear annotation separator, guessing its beginning would leak part of the name.
  const groupAt = raw.search(groupLabel);
  if (groupAt >= 0) {
    const before = raw.slice(0, groupAt);
    const separator = [...before.matchAll(/[|_]|\s+[-–—:+]\s+|(?<=~)\s+/gu)].at(-1);
    if (!separator) return null;
    raw = before.slice(0, separator.index);
  } else {
    const creditAt = raw.search(labelledCredit);
    if (creditAt >= 0) raw = raw.slice(0, creditAt);
  }
  const trailerAt = raw.search(hasTrailer);
  if (trailerAt >= 0) raw = raw.slice(0, trailerAt);
  // Suffixes may be stacked and adjacent (e.g. Ver1.05a官中全CG).
  for (let i = 0; i < 6; i++) {
    const previous = raw;
    raw = undecorated(raw.replace(packages, ' ').trimEnd().replace(trailingVersion, ' ').replace(versions, ' '))
      .replace(/^[\s_|+.:;—–-]+|[\s_|+.:;—–-]+$/gu, '').replace(/\s+/gu, ' ');
    if (previous === raw) break;
  }
  raw = raw.replace(/~(?:\s*~)+/gu, '~');
  // Do not send ambiguous inline packaging strings, search operators, or free-standing contacts.
  if (hasTrailer.test(raw) || groupLabel.test(raw) || /(?:\b(?:steam|site|inurl|intitle|filetype)\s*[:=]|\d{7,}|\.(?:torrent|iso|bin|bat|cmd)\b)/iu.test(raw)) return null;
  return searchableIdentity(raw, tyrano);
}
export const matchTitleKey = value => titleKey(t2s(value ?? ''));
export const exactEnough = value => {
  const k = matchTitleKey(value);
  const cjk = (k.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/gu) ?? []).length;
  const latin = (k.match(/[a-z]/giu) ?? []).length;
  return cjk >= 6 || latin >= 9 || (cjk >= 3 && latin >= 4);
};
export function candidatesForSearch(row, limit = 2) {
  const candidates = new Map();
  for (const group of row.titles) {
    if (group.confidence === 'weak') continue;
    for (const evidence of group.evidence) {
      if (evidence.strength === 'weak') continue;
      const title = searchTitle(evidence.title);
      if (!title) continue;
      const key = matchTitleKey(title);
      if (key.length < 3) continue;
      if (!candidates.has(key)) candidates.set(key, { title, key, makers: [], kinds: [], rawExact: false, confidence: group.confidence });
      const c = candidates.get(key);
      if (evidence.maker && !c.makers.includes(evidence.maker)) c.makers.push(evidence.maker);
      if (!c.kinds.includes(evidence.kind)) c.kinds.push(evidence.kind);
      if (key === matchTitleKey(evidence.title)) c.rawExact = true;
    }
  }
  return [...candidates.values()].slice(0, limit);
}

export function googleSearchUrl(title, maker) {
  const url = new URL('https://www.google.com/search');
  url.searchParams.set('q', `${title}${maker ? ` ${maker}` : ''} 游戏`);
  return url.href;
}
