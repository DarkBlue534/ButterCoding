const normalize = (value) => value.normalize('NFKC').toLowerCase().replaceAll('\\', '/');
const hasText = (value) => typeof value === 'string' && Boolean(value.trim());

export function workDisplayName(item, scope, { automatic = false } = {}) {
  const fallback = scope === 'cover'
    ? [item.titleCn, item.titleCnRaw]
    : [item.titleJp];
  const manual = scope === 'cover' ? item.manualCoverName : item.manualDetailName;
  return [automatic ? null : manual, ...fallback, item.displayName, item.relPath].find(hasText) ?? '未命名条目';
}

const MANUAL_NAME_FIELDS = [['封面/列表名', 'manualCoverName'], ['详情标题', 'manualDetailName']];

export function searchWords(query) {
  return [...new Set(normalize(query).trim().split(/\s+/).filter(Boolean))];
}

// Search folding can expand a glyph (e.g. an NFKC ligature) or combine marks.
// Record original UTF-16 spans so highlighting never changes the displayed title.
const segmenter = new Intl.Segmenter('zh-CN', { granularity: 'grapheme' });
function project(value) {
  let text = '';
  const spans = [];
  for (const { segment, index } of segmenter.segment(value)) {
    const part = normalize(segment);
    text += part;
    for (let i = 0; i < part.length; i++) spans.push([index, index + segment.length]);
  }
  return { text, spans };
}

export function highlightParts(value, words) {
  if (!words.length) return [{ value, matched: false }];
  const { text, spans } = project(value);
  const ranges = [];
  for (const word of words) {
    let i = text.indexOf(word);
    while (i >= 0) {
      ranges.push([spans[i][0], spans[i + word.length - 1][1]]);
      i = text.indexOf(word, i + word.length);
    }
  }
  const merged = [];
  for (const range of ranges.sort((a, b) => a[0] - b[0])) {
    const last = merged.at(-1);
    if (last && range[0] <= last[1]) last[1] = Math.max(last[1], range[1]);
    else merged.push(range);
  }
  const parts = [];
  let cursor = 0;
  for (const [start, end] of merged) {
    if (start > cursor) parts.push({ value: value.slice(cursor, start), matched: false });
    parts.push({ value: value.slice(start, end), matched: true });
    cursor = end;
  }
  if (cursor < value.length) parts.push({ value: value.slice(cursor), matched: false });
  return parts;
}

// B-2c: 片假名/平假名 → 罗马字，用于按读音搜索日文标题（无外部数据源）。
const HIRAGANA = 'あいうえおかきくけこさしすせそたちつてとなにぬねのはひふへほまみむめもやゆよらりるれろわをんがぎぐげござじずぜぞだぢづでどばびぶべぼぱぴぷぺぽぁぃぅぇぉゃゅょゔ';
const ROMAJI = 'a i u e o ka ki ku ke ko sa shi su se so ta chi tsu te to na ni nu ne no ha hi fu he ho ma mi mu me mo ya yu yo ra ri ru re ro wa wo n ga gi gu ge go za ji zu ze zo da ji zu de do ba bi bu be bo pa pi pu pe po a i u e o ya yu yo vu'.split(' ');
const SINGLE = new Map([...HIRAGANA].map((char, index) => [char, ROMAJI[index]]));
const DIGRAPHS = new Map([
  ['きゃ', 'kya'], ['きゅ', 'kyu'], ['きょ', 'kyo'], ['しゃ', 'sha'], ['しゅ', 'shu'], ['しょ', 'sho'],
  ['ちゃ', 'cha'], ['ちゅ', 'chu'], ['ちょ', 'cho'], ['にゃ', 'nya'], ['にゅ', 'nyu'], ['にょ', 'nyo'],
  ['ひゃ', 'hya'], ['ひゅ', 'hyu'], ['ひょ', 'hyo'], ['みゃ', 'mya'], ['みゅ', 'myu'], ['みょ', 'myo'],
  ['りゃ', 'rya'], ['りゅ', 'ryu'], ['りょ', 'ryo'], ['ぎゃ', 'gya'], ['ぎゅ', 'gyu'], ['ぎょ', 'gyo'],
  ['じゃ', 'ja'], ['じゅ', 'ju'], ['じょ', 'jo'], ['びゃ', 'bya'], ['びゅ', 'byu'], ['びょ', 'byo'],
  ['ぴゃ', 'pya'], ['ぴゅ', 'pyu'], ['ぴょ', 'pyo'],
]);
const KATAKANA = /[\u30a1-\u30f6]/;
const LONG_VOWEL = new Set(['a', 'i', 'u', 'e', 'o']);

export function kanaToRomaji(value) {
  const chars = [...normalize(String(value ?? ''))]
    .map((char) => (KATAKANA.test(char) ? String.fromCodePoint(char.codePointAt(0) - 0x60) : char));
  let text = '';
  let sokuon = false;
  for (let index = 0; index < chars.length; index += 1) {
    const char = chars[index];
    if (char === 'っ') { sokuon = true; continue; }
    if (char === 'ー') {
      const last = text.at(-1);
      if (LONG_VOWEL.has(last)) text += last;
      else text += '-';
      sokuon = false;
      continue;
    }
    let piece = DIGRAPHS.get(char + (chars[index + 1] ?? ''));
    if (piece) index += 1;
    else piece = SINGLE.get(char);
    if (!piece) {
      text += char;
      sokuon = false;
      continue;
    }
    if (sokuon) { text += piece[0]; sokuon = false; }
    text += piece;
  }
  return text;
}

export function pinyinInitials(value, dictionary) {
  if (!dictionary) return '';
  let matchedHan = false;
  let initials = '';
  for (const char of normalize(value)) {
    const code = char.codePointAt(0);
    const initial = dictionary[code >> 8]?.[code & 255];
    if (initial && initial !== '.') {
      matchedHan = true;
      initials += initial;
    }
  }
  return matchedHan ? initials : '';
}

export function indexRelease(item, translation, category, engine, dictionary) {
  const names = MANUAL_NAME_FIELDS.map(([label, key]) => [label, item[key]]);
  const manualNames = names.map(([, value]) => value);
  const fields = [
    ...names,
    ['作品名', item.displayName], ['日文原名', item.titleJp], ['中文名', item.titleCn],
    ['原中文名', item.titleCnRaw === item.titleCn ? null : item.titleCnRaw],
    ['RJ_日文原名', item.rj && item.titleJp ? `${item.rj}_${item.titleJp}` : null],
    ['别名', item.alias], ['归组前名称', item.group?.sourceName], ['RJ 番号', item.rj],
    ['社团', item.circle], ['分类', category], ['引擎', engine], ['翻译状态', translation],
    ['备注', item.note], ['发售日', item.releaseDate], ['目录', item.relPath],
    ['完整目录', [item.root, item.relPath].filter(Boolean).join('\\')], ['入口', item.exeRel]
  ].filter(([, value]) => typeof value === 'string' && value.trim());
  return fields.map(([label, value]) => ({ label, value, text: normalize(value) })).concat(
    [...new Set([item.displayName, item.titleJp, item.titleCn, item.titleCnRaw, item.alias, ...manualNames].filter(hasText))]
      .map((title) => pinyinInitials(title, dictionary)).filter(Boolean)
      .map((value) => ({ label: '拼音首字母', value, text: value, pinyin: true })),
    [...new Set([item.displayName, item.titleJp, item.alias, ...manualNames].filter(hasText))]
      .filter((title) => /[ぁ-んァ-ヶー]/.test(title))
      .map((title) => ({ label: '罗马字', value: kanaToRomaji(title) }))
      .filter((entry) => /[a-z]/.test(entry.value))
      .map((entry) => ({ label: entry.label, value: entry.value, text: entry.value, romaji: true })));
}

// Mixed terms may match across different metadata fields; a version must match all terms.
export function matchRelease(fields, words, pinyin, romaji = false) {
  const hits = [];
  if (!words.length) return hits;
  const pending = new Set(words);
  for (const field of fields) {
    if (field.pinyin && !pinyin) continue;
    if (field.romaji && !romaji) continue;
    const matched = words.filter((word) => field.text.includes(word));
    if (!matched.length) continue;
    hits.push({ ...field, matched });
    for (const word of matched) pending.delete(word);
  }
  return pending.size ? null : hits;
}
