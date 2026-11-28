import { closeSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';

export function programCatalogueTitleKey(value) {
  return typeof value === 'string' ? value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{M}\p{N}]/gu, '') : '';
}

// Read incrementally: the public Bangumi projection is itself ~200 MB.
function* lines(file) {
  const fd = openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(512 * 1024), decoder = new StringDecoder('utf8');
    let pending = '', n;
    while ((n = readSync(fd, buf, 0, buf.length, null))) {
      const chunk = pending + decoder.write(buf.subarray(0, n));
      let start = 0, end;
      while ((end = chunk.indexOf('\n', start)) !== -1) {
        if (end > start) yield chunk.slice(start, end).replace(/\r$/, '');
        start = end + 1;
      }
      pending = chunk.slice(start);
    }
    pending += decoder.end();
    if (pending) yield pending.replace(/\r$/, '');
  } finally { closeSync(fd); }
}

function copyField(s) {
  if (s === '\\N') return null;
  const escapes = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v' };
  return s.replace(/\\(x[\da-f]{1,2}|[0-7]{1,3}|.)/gi, (_, code) => code[0] === 'x' && code.length > 1
    ? String.fromCharCode(parseInt(code.slice(1), 16)) : /^[0-7]/.test(code)
      ? String.fromCharCode(parseInt(code, 8)) : escapes[code] ?? code);
}

function* tsv(dir, table, readLines) {
  for (const line of readLines(join(dir, `vndb-${table}`))) yield line.split('\t').map(copyField);
}
const cmp = (a, b) => String(a).localeCompare(String(b), 'en', { numeric: true });
const sorted = values => [...(values ?? [])].sort(cmp);
const list = (s, separator) => (s ?? '').split(separator).map(x => x.trim()).filter(Boolean);
const add = (e, key, value) => (e[key] ??= new Set()).add(value);
const record = id => ({ id, date: null });
function date(raw) {
  const parts = (raw ?? '').match(/^(\d{4})(?:-?(\d{2}))?(?:-?(\d{2}))?$/);
  if (!parts) return null;
  const [y, m, d] = parts.slice(1).map(Number);
  if (y < 1900 || y >= 9999) return null;
  const pad = v => String(v).padStart(2, '0');
  return `${y}${m > 0 && m <= 12 ? `-${pad(m)}${d > 0 && d <= 31 ? `-${pad(d)}` : ''}` : ''}`;
}
function earliest(a, b) { return !a || (b && b < a) ? b : a; }

function explicitLinks(text, e) {
  for (const [, code] of text.matchAll(/https?:\/\/(?:[\w-]+\.)?dlsite\.com\/[^\s|<>\]"']*?\/product_id\/(RJ\d{6,8})(?!\w)/gi)) add(e, 'rjs', code.toUpperCase());
  for (const [, app] of text.matchAll(/https?:\/\/store\.steampowered\.com\/app\/(\d+)(?!\w)/gi)) add(e, 'steam', app);
  for (const [, id] of text.matchAll(/https?:\/\/(?:www\.)?vndb\.org\/(v\d+)(?!\w)/gi)) add(e, 'vndb', id.toLowerCase());
  for (const [, id] of text.matchAll(/https?:\/\/(?:www\.)?(?:bgm\.tv|bangumi\.tv|chii\.in)\/subject\/(\d+)(?!\w)/gi)) add(e, 'bangumi', Number(id));
}

function buildIndex() {
  const keys = new Map(), buckets = new Map();
  function signatures(key) {
    const s = [...key];
    return s.length < 5 ? [] : ['p' + s.slice(0, 2).join(''), 's' + s.slice(-2).join('')];
  }
  return {
    add(entry, title, titleSource) {
      const key = programCatalogueTitleKey(title);
      if (!key) return;
      let hits = keys.get(key);
      if (!hits) {
        keys.set(key, hits = []);
        for (const bucket of signatures(key)) {
          let values = buckets.get(bucket);
          if (!values) buckets.set(bucket, values = []);
          values.push(key);
        }
      }
      hits.push({ entry, title, titleSource });
    },
    lookup(title, key) {
      const exact = new Map(), fuzzy = new Map();
      for (const hit of keys.get(key) ?? []) {
        const old = exact.get(hit.entry.id);
        if (!old || (old.title !== title && hit.title === title)) exact.set(hit.entry.id, hit);
      }
      const visited = new Set();
      for (const bucket of signatures(key)) for (const variant of buckets.get(bucket) ?? []) {
        if (visited.has(variant) || variant === key) continue;
        visited.add(variant);
        const score = fuzzyScore(key, variant);
        if (!score) continue;
        for (const hit of keys.get(variant)) {
          if (exact.has(hit.entry.id)) continue;
          const old = fuzzy.get(hit.entry.id);
          if (!old || old.score < score) fuzzy.set(hit.entry.id, { ...hit, score });
        }
      }
      return [...[...exact.values()].sort((a,b) => cmp(a.entry.id, b.entry.id)).map(hit => pack(hit, 'exact', 1)),
        ...[...fuzzy.values()].sort((a,b) => b.score - a.score || cmp(a.entry.id, b.entry.id)).slice(0, 8).map(hit => pack(hit, 'fuzzy', hit.score))];
    },
  };
}

function fuzzyScore(a, b) {
  const aa = [...a], bb = [...b], min = Math.min(aa.length, bb.length), max = Math.max(aa.length, bb.length);
  if (min >= 8 && min / max >= 0.66 && (a.startsWith(b) || b.startsWith(a) || a.endsWith(b) || b.endsWith(a))) return 0.7 + 0.2 * min / max;
  if (max > 120 || max - min > 2 || min < 5) return 0;
  let prev = bb.map((_, i) => i + 1); prev.unshift(0);
  for (let i = 0; i < aa.length; i++) {
    const next = [i + 1];
    for (let j = 0; j < bb.length; j++) next.push(Math.min(prev[j+1] + 1, next[j] + 1, prev[j] + Number(aa[i] !== bb[j])));
    if (Math.min(...next) > 2) return 0;
    prev = next;
  }
  const distance = prev[bb.length];
  return distance > (min >= 9 ? 2 : 1) ? 0 : 1 - distance / max;
}

function pack(hit, match, score) {
  const e = hit.entry, isVn = typeof e.id === 'string';
  const rjs = sorted(e.rjs), steam = sorted(e.steam);
  return {
    id: e.id, title: hit.title, titleSource: hit.titleSource, match, score,
    url: isVn ? `https://vndb.org/${e.id}` : `https://bgm.tv/subject/${e.id}`,
    rjs, steam, makers: sorted(e.makers), year: e.date ? Number(e.date.slice(0, 4)) : null, releaseDate: e.date,
    storeUrls: [...rjs.map(code => `https://www.dlsite.com/maniax/work/=/product_id/${code}.html`), ...steam.map(app => `https://store.steampowered.com/app/${app}/`)],
    vndb: sorted(e.vndb), bangumi: sorted(e.bangumi),
    releases: [...(e.releases ?? [])].map(r => ({ id: r.id, url: `https://vndb.org/${r.id}`, releaseDate: r.date,
      rjs: sorted(r.rjs), steam: sorted(r.steam) })),
  };
}

export function loadProgramTitleCatalogue(dir, { readLines = lines } = {}) {
  const rows = table => tsv(dir, table, readLines);
  const vi = buildIndex(), bi = buildIndex(), vns = new Map(), complete = new Map(), releases = new Map(), entries = new Map();
  for (const [id,,,,,,,,,,,aliases] of rows('vn')) {
    if (!/^v\d+$/.test(id)) throw new Error(`Invalid VNDB work ID: ${id}`);
    const e = record(id); vns.set(id, e);
    for (const a of list(aliases, '\n')) vi.add(e, a, 'vndb:alias');
  }
  for (const [id, lang, official, title, latin] of rows('vn_titles')) {
    const e = vns.get(id);
    if (!e) throw new Error(`Missing VNDB work: ${id}`);
    vi.add(e, title, `vndb:title:${lang}${official === 't' ? ':official' : ''}`);
    vi.add(e, latin, `vndb:romanization:${lang}`);
  }
  // An edition is evidence for a VN only if it maps to one complete work.
  for (const [rid, vid, kind] of rows('releases_vn')) {
    if (complete.has(rid) || kind !== 'complete' || !vns.has(vid)) complete.set(rid, null);
    else complete.set(rid, vns.get(vid));
  }
  for (const [id,,,raw] of rows('releases')) {
    const e = complete.get(id); if (!e) continue;
    const r = record(id); r.date = date(raw); releases.set(id, r); e.date = earliest(e.date, r.date);
  }
  for (const [rid, lang, machine, title, latin] of rows('releases_titles')) {
    const e = complete.get(rid);
    if (e && machine === 'f') {
      vi.add(e, title, `vndb:release:${rid}:${lang}`);
      vi.add(e, latin, `vndb:release-romanization:${rid}:${lang}`);
    }
  }
  const makers = new Map();
  for (const [id,,,name,latin,aliases] of rows('producers')) makers.set(id, [name, latin, ...list(aliases, '\n')].filter(Boolean));
  for (const [rid, pid, dev] of rows('releases_producers')) {
    const e = complete.get(rid);
    if (e && dev === 't') for (const name of makers.get(pid) ?? []) add(e, 'makers', name);
  }
  const extlinks = new Map();
  for (const [id, site, ref] of rows('extlinks')) {
    if (site === 'dlsite' && /^RJ\d{6,8}$/i.test(ref)) extlinks.set(id, ['rjs', ref.toUpperCase()]);
    else if (site === 'steam' && /^\d+$/.test(ref)) extlinks.set(id, ['steam', ref]);
    else if (site === 'website' && /^https?:\/\/(?:www\.)?(?:bgm\.tv|bangumi\.tv|chii\.in)\/subject\//i.test(ref)) extlinks.set(id, ['website', ref]);
  }
  for (const [rid, ext] of rows('releases_extlinks')) {
    const e = complete.get(rid), r = releases.get(rid), link = extlinks.get(ext);
    if (!e || !r || !link) continue;
    if (link[0] === 'website') explicitLinks(link[1], e);
    else { add(r, ...link); add(e, ...link); add(e, 'releases', r); }
  }
  // vn_extlinks references numeric IDs in extlinks, not URLs directly.
  for (const [vid, lid] of rows('vn_extlinks')) {
    const e = vns.get(vid), link = extlinks.get(lid); if (!e || !link) continue;
    if (link[0] === 'website') explicitLinks(link[1], e);
    else add(e, ...link);
  }
  for (const line of readLines(join(dir, 'bangumi-games.jsonl'))) {
    const { id, name, name_cn, date: rawDate, infobox } = JSON.parse(line);
    if (!Number.isSafeInteger(id) || id < 1) throw new Error(`Invalid Bangumi subject ID: ${id}`);
    const e = record(id); entries.set(id, e); e.date = date(rawDate);
    bi.add(e, name, 'bangumi:name'); bi.add(e, name_cn, 'bangumi:name_cn');
    const text = typeof infobox === 'string' ? infobox : '';
    explicitLinks(text, e);
    for (const line of text.split('\n')) {
      const m = line.match(/^\s*\|\s*([^=]+?)\s*=\s*(.*?)\s*$/u);
      if (!m) continue;
      const [, label, value] = m;
      if (/^(?:开发(?:商)?|開發(?:商)?|開発(?:元)?|制作(?:商|公司)?|製作(?:商|公司)?|游戏开发)$/u.test(label)) for (const maker of list(value, /[、;；]/u)) add(e, 'makers', maker);
      if (/^DLsite(?:编号|編號)?$/i.test(label) && /^RJ\d{6,8}$/i.test(value)) add(e, 'rjs', value.toUpperCase());
      if (/^Steam\s*App\s*ID$/i.test(label) && /^\d+$/.test(value)) add(e, 'steam', value);
      if (/^VNDB$/i.test(label) && /^v\d+$/i.test(value)) add(e, 'vndb', value.toLowerCase());
      if (/^(?:别名|別名|原名)$/u.test(label) && !/[{}\[\]|]/u.test(value)) bi.add(e, value, 'bangumi:alias');
    }
  }
  for (const e of vns.values()) for (const id of e.bangumi ?? []) if (entries.has(id)) add(entries.get(id), 'vndb', e.id);
  for (const e of entries.values()) for (const id of e.vndb ?? []) if (vns.has(id)) add(vns.get(id), 'bangumi', e.id);
  return {
    lookup(title) {
      const key = programCatalogueTitleKey(title);
      return key ? { vndb: vi.lookup(title, key), bangumi: bi.lookup(title, key) } : { vndb: [], bangumi: [] };
    },
  };
}
