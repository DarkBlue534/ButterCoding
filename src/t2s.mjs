// t2s.mjs —— 繁体 → 简体（基于本地缓存的 OpenCC 词典，字级 T2S + 词组 T2S）
// 词典来源：OpenCC（Apache-2.0）TSCharacters.txt / TSPhrases.txt，已缓存到 platform/data/

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

function dictionary(name) {
  const lines = readFileSync(new URL(`../data/${name}.txt`, import.meta.url), 'utf8');
  const entries = new Map();
  for (const line of lines.split(/\r?\n/)) {
    if (!line || line.startsWith('#')) continue;
    const [key, values] = line.split('\t');
    const value = values?.trim().split(/\s+/)[0];
    if (key && value) entries.set(key, value);
  }
  if (!entries.size) throw new Error(`OpenCC 词典为空：${name}`);
  return entries;
}

const charMap = dictionary('TSCharacters');
const phraseMap = dictionary('TSPhrases');
const node = () => ({ next: new Map() });
const trie = node();
for (const [key, value] of phraseMap) {
  let branch = trie;
  for (const ch of key) {
    if (!branch.next.has(ch)) branch.next.set(ch, node());
    branch = branch.next.get(ch);
  }
  branch.value = value;
}

// 仅对已知中文字段调用。每一步匹配原文中的最长词组；词组输出不再过单字表。
export function t2s(text) {
  const input = Array.from(String(text ?? ''));
  let out = '';
  for (let i = 0; i < input.length;) {
    let branch = trie;
    let longest = null;
    for (let j = i; j < input.length; j++) {
      branch = branch.next.get(input[j]);
      if (!branch) break;
      if (branch.value !== undefined) longest = { value: branch.value, end: j + 1 };
    }
    if (longest) { out += longest.value; i = longest.end; }
    else { out += charMap.get(input[i]) ?? input[i]; i++; }
  }
  return out;
}

export function stats() {
  return { chars: charMap.size, phrases: phraseMap.size };
}

// 直接跑：node t2s.mjs "測試文字"
if (process.argv[1] && process.argv[1].endsWith('t2s.mjs')) {
  const input = process.argv.slice(2).join(' ');
  if (input) console.log(t2s(input));
  else console.log(JSON.stringify(stats()));
}