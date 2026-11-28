// Exact-work storefront metadata. Locale alone is not proof of the text's language.
import { setTimeout as wait } from 'node:timers/promises';
import { t2s } from './t2s.mjs';

const ENDPOINT = 'https://www.dlsite.com/maniax/api/=/product.json';
export const DLSITE_CODE = /^RJ\d{6,8}$/i;
const hasHan = /\p{Script=Han}/u;
const hasKana = /[\p{Script=Hiragana}\p{Script=Katakana}]/u;
const stripEdition = (text) => text.replace(/^\s*[【\[（(][^】\]）)]{1,30}[】\]）)]\s*/u, '');
const comparable = (text) => t2s(stripEdition(text)).normalize('NFKC').replace(/[\p{Z}\p{P}\p{S}]+/gu, '').toLowerCase();
const plain = (value) => typeof value !== 'string' ? '' : value
  .replace(/<br\s*\/?>|<\/p\s*>/gi, '\n').replace(/<[^>]*>/g, '')
  .replace(/&#(x[0-9a-f]+|\d+);|&(nbsp|amp|lt|gt|quot|apos);/gi, (entity, numeric, named) => {
    if (!numeric) return { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[named.toLowerCase()];
    const value = numeric[0].toLowerCase() === 'x' ? parseInt(numeric.slice(1), 16) : Number(numeric);
    return value > 0 && value <= 0x10ffff && !(value >= 0xd800 && value <= 0xdfff) ? String.fromCodePoint(value) : entity;
  }).replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
const originalOf = (record) => record.translation_info?.is_original === true ? record.product_id : record.translation_info?.original_workno;
const editions = (record, lang) => (Array.isArray(record.language_editions) ? record.language_editions : [])
  .filter((edition) => edition.edition_type === 'language' && edition.lang === lang && DLSITE_CODE.test(edition.workno ?? ''))
  .map(({ workno }) => workno);

function confirmedChinese(value, japaneseBaseline) {
  const text = plain(value);
  // Test after discarding a localized prefix: 「【简体中文版】」 can surround a Japanese title.
  const content = stripEdition(text);
  if (!hasHan.test(content) || hasKana.test(content) || !comparable(content)) return null;
  const baseline = plain(japaneseBaseline);
  if (!baseline || comparable(text) === comparable(baseline)) return null;
  return t2s(text);
}

export function isLegacyJapaneseDescription(description, source) {
  if (source !== 'dlsite' || !description) return false;
  const kana = (description.match(/[\p{Script=Hiragana}\p{Script=Katakana}]/gu) ?? []).length;
  const han = (description.match(/\p{Script=Han}/gu) ?? []).length;
  return kana >= 5 && kana / (kana + han) > .25;
}

export function createDlsiteLocalizedSource({ fetchImpl = fetch, delayMs = 260, timeoutMs = 14_000 } = {}) {
  const cache = new Map();
  let nextRequest = 0;
  async function load(rj, locale) {
    const key = `${rj}:${locale}`;
    if (cache.has(key)) return cache.get(key);
    if (nextRequest > Date.now()) await wait(nextRequest - Date.now());
    nextRequest = Date.now() + delayMs;
    const url = new URL(ENDPOINT);
    url.searchParams.set('workno', rj);
    url.searchParams.set('locale', locale);
    const response = await fetchImpl(url, {
      headers: { accept: 'application/json', 'accept-language': locale.replace('_', '-'), 'user-agent': 'Mozilla/5.0', cookie: 'adultchecked=1' },
      redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw Object.assign(new Error(`DLsite HTTP ${response.status}`), { status: response.status });
    }
    if (!/^application\/(?:json|javascript)\b/i.test(response.headers.get('content-type') ?? '')) {
      void response.body?.cancel().catch(() => {});
      throw new Error('DLsite returned non-JSON data');
    }
    const data = await response.json();
    if (!Array.isArray(data)) throw new Error('Unexpected DLsite product payload');
    const matches = data.filter((entry) => entry?.product_id === rj);
    if (matches.length > 1 || (!matches.length && data.length)) throw new Error('DLsite response did not match the requested RJ');
    const result = matches[0] ?? null;
    cache.set(key, result);
    return result;
  }
  return {
    async detail(code) {
      const rj = String(code ?? '').toUpperCase();
      if (!DLSITE_CODE.test(rj)) throw new Error('Invalid DLsite code');
      const zh = await load(rj, 'zh_CN');
      if (!zh) return null;
      const ja = await load(rj, 'ja_JP');
      const original = originalOf(zh);
      const jaOriginal = original === rj ? ja : (DLSITE_CODE.test(original ?? '') ? await load(original, 'ja_JP') : null);
      const verifiedOriginal = jaOriginal && originalOf(jaOriginal) === original ? jaOriginal : null;
      let titleCn = confirmedChinese(zh.work_name, ja?.work_name);
      let description = confirmedChinese(zh.intro_s, ja?.intro_s);
      let titleRj = titleCn ? rj : null;
      let descriptionRj = description ? rj : null;
      const chineseSiblings = [...new Set(editions(zh, 'CHI_HANS'))];
      const sibling = chineseSiblings.length === 1 ? chineseSiblings[0] : null;
      if ((!titleCn || !description) && sibling && original) {
        const localized = sibling === rj ? zh : await load(sibling, 'zh_CN');
        const related = localized?.translation_info?.lang === 'CHI_HANS' && originalOf(localized) === original
          && (sibling === rj || editions(localized, 'JPN').includes(original));
        if (related && verifiedOriginal) {
          // A Chinese edition can return the same text in both locales. Compare against its original.
          if (!titleCn) {
            titleCn = confirmedChinese(localized.work_name, jaOriginal.work_name);
            if (titleCn) titleRj = sibling;
          }
          if (!description) {
            description = confirmedChinese(localized.intro_s, jaOriginal.intro_s);
            if (description) descriptionRj = sibling;
          }
        }
      }
      const japanese = plain(verifiedOriginal?.work_name ?? ja?.work_name);
      const titleJp = japanese && (verifiedOriginal || hasKana.test(japanese)) ? japanese : null;
      return { rj, titleCn, description, titleRj, descriptionRj, titleJp,
        titleJpRj: titleJp ? verifiedOriginal?.product_id ?? rj : null };
    },
  };
}
