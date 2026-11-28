// Public title-only discovery. No Google scraping; interactive Google URLs are prepared separately.
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { candidatesForSearch, matchTitleKey } from './program-title-search-terms.mjs';

const cli = parseArgs({options:{ input:{type:'string'}, output:{type:'string'}, mode:{type:'string'}, limit:{type:'string',default:'1000'}, ids:{type:'string'} }}).values;
const limit = Number(cli.limit);
if (!cli.input || !cli.output || !['dlsite','steam'].includes(cli.mode) || !Number.isInteger(limit) || limit < 1 || limit > 1000)
  throw new Error('Usage: --input PROGRAM-TITLES.json --output NEW.jsonl --mode dlsite|steam [--limit N]');
const {rows} = JSON.parse(readFileSync(cli.input,'utf8'));
const ids = cli.ids ? new Set(cli.ids.split(',').map(Number)) : null;
if (ids && [...ids].some(id => !Number.isSafeInteger(id) || id < 1)) throw new Error('Invalid work IDs');
const jobs = new Map();
for (const row of rows) {
  if (ids && !ids.has(row.workId)) continue;
  for (const c of candidatesForSearch(row)) {
    if (cli.mode === 'steam' && !c.kinds.some(k => ['unity-app-info','pe-product','renpy-config-name','unreal-display-title'].includes(k)) && !/[a-z]{4}/iu.test(c.title)) continue;
    if (!jobs.has(c.key)) jobs.set(c.key, { title:c.title, key:c.key, workIds:[] });
    const ids = jobs.get(c.key).workIds;
    if (!ids.includes(row.workId)) ids.push(row.workId);
  }
}
const tasks = [...jobs.values()].slice(0,limit);
writeFileSync(cli.output, '', {flag:'wx'});
const save = row => appendFileSync(cli.output, JSON.stringify(row)+'\n');
let previous = 0;
async function request(url, max = 3 * 1024 * 1024) {
  await delay(Math.max(0, previous + (cli.mode==='steam'?650:700) - Date.now()));
  previous = Date.now();
  const r = await fetch(url,{ headers:{'User-Agent':'ButterCoding (public catalogue metadata lookup)','Accept-Language':'ja,en;q=0.8,zh-CN;q=0.7',accept:'application/json,text/html;q=0.9'}, signal:AbortSignal.timeout(10000) });
  if (!r.ok) { await r.body?.cancel(); throw Object.assign(new Error(`HTTP ${r.status}`),{status:r.status}); }
  const accum = [];
  let size=0;
  const reader=r.body.getReader();
  try {
    while (true) {
      const {done,value}=await reader.read(); if(done) break;
      size+=value.length;
      if(size>max){await reader.cancel();throw new Error('RESPONSE_TOO_LARGE');}
      accum.push(value);
    }
  } finally { reader.releaseLock(); }
  const content=Buffer.concat(accum,size).toString('utf8');
  if (/\/(?:sorry|captcha|challenge)\//i.test(new URL(r.url).pathname) || /<title>\s*(?:Just a moment|Access Denied)/iu.test(content)) throw Object.assign(new Error('ACCESS_CHALLENGE'),{status:403});
  return content;
}
const plain = x => typeof x==='string' ? x.replace(/<br\s*\/?>/giu,'\n').replace(/<[^>]*>/gu,'').replace(/&quot;/gu,'"').replace(/&#39;|&apos;/gu,"'").replace(/&nbsp;/gu,' ').replace(/&lt;/gu,'<').replace(/&gt;/gu,'>').replace(/&amp;/gu,'&').trim() : null;
const dlUrl = (section,param,value) => {
  const u=new URL(`https://www.dlsite.com/${section}/api/=/product.json`);
  u.searchParams.set(param,value);u.searchParams.set('locale','ja_JP');return u;
};
function dlRecord(raw, section, detail=false) {
  if (!/^(?:RJ|VJ|BJ)\d{6,8}$/iu.test(raw?.product_id??'') || !plain(raw.work_name)) return null;
  const id=raw.product_id.toUpperCase();
  const declared = ['home','maniax','soft','pro','girls','bl','appx'].includes(raw.site_id) ? raw.site_id : section;
  const title=plain(raw.work_name);
  const edition=raw.translation_info ?? {};
  return { id, title, maker:plain(raw.maker_name), date:raw.regist_date?.slice(0,10)??null, alt:plain(raw.alt_name), category:raw.work_type??null, section:declared,
    original: (edition.is_original===true?id:edition.original_workno) ?? null,
    url:`https://www.dlsite.com/${declared}/work/=/product_id/${id}.html/`,
    ...(detail?{ intro:plain(raw.intro_s)?.slice(0,4000)??null }:{}),
  };
}
const equals = (a,b) => Boolean(a&&b&&matchTitleKey(a)===matchTitleKey(b));
const dlCache=new Map(), steamCache=new Map();
async function dlsite(job) {
  const first=JSON.parse(await request(dlUrl('maniax','keyword',job.title)));
  if (!Array.isArray(first)) throw new Error('INVALID_DLSITE_SEARCH');
  const hits=first.map(x=>dlRecord(x,'maniax')).filter(Boolean);
  const selected=hits.filter(h=>equals(h.title,job.title)||equals(h.alt,job.title)).slice(0,4);
  const details=[];
  for (const hit of selected) {
    if (!dlCache.has(hit.id)) {
      const records=JSON.parse(await request(dlUrl(hit.section,'workno',hit.id)));
      const found=Array.isArray(records)?records.map(x=>dlRecord(x,hit.section,true)).find(x=>x?.id===hit.id):null;
      dlCache.set(hit.id,found??null);
    }
    if (dlCache.get(hit.id)) details.push(dlCache.get(hit.id));
  }
  return { hits: hits.slice(0,12), total:hits.length, exactCount:hits.filter(h=>equals(h.title,job.title)||equals(h.alt,job.title)).length, details };
}
async function steam(job) {
  const url=new URL('https://store.steampowered.com/search/');
  url.searchParams.set('term',job.title);url.searchParams.set('category1','998');url.searchParams.set('ignore_preferences','1');url.searchParams.set('l','english');
  const html = await request(url);
  const hits=[];
  for (const m of html.matchAll(/<a\b([^>]*\bsearch_result_row\b[^>]*)>([\s\S]*?)<\/a>/giu)) {
    const id = /\bdata-ds-appid="(\d+)"/iu.exec(m[1])?.[1];
    const title = plain(/<span class="title">([\s\S]*?)<\/span>/iu.exec(m[2])?.[1]);
    if(id&&title) hits.push({id,title,url:`https://store.steampowered.com/app/${id}/`});
  }
  const details=[];
  for(const hit of hits.filter(h=>equals(h.title,job.title)).slice(0,4)) {
    if(!steamCache.has(hit.id)) {
      const u=new URL('https://store.steampowered.com/api/appdetails');u.searchParams.set('appids',hit.id);u.searchParams.set('l','english');
      const r=JSON.parse(await request(u)),d=r[hit.id];
      const g=d?.success&&d.data?.type==='game'&&String(d.data.steam_appid)===hit.id?d.data:null;
      steamCache.set(hit.id,g?{...hit,title:g.name,developers:g.developers??[],publishers:g.publishers??[],date:g.release_date?.date??null,intro:plain(g.short_description)?.slice(0,4000)??null}:null);
    }
    if(steamCache.get(hit.id)) details.push(steamCache.get(hit.id));
  }
  return {hits:hits.slice(0,12),total:hits.length,exactCount:hits.filter(h=>equals(h.title,job.title)).length,details};
}
let success=0,failed=0,exact=0,stopped=null,consecutive=0;
for(const j of tasks) {
  try {
    const result=await (cli.mode==='dlsite'?dlsite(j):steam(j));
    save({...j,source:cli.mode,status:'ok',...result});success++;consecutive=0;exact+=Number(result.details.length>0);
  } catch(error) {
    const code=error?.cause?.code??error?.status??error?.message??'error';
    save({...j,source:cli.mode,status:'failed',code});failed++;consecutive++;
    if ([403,429,503].includes(error?.status)||consecutive===4){stopped=code;break;} // no bypass or retries
  }
}
console.log(JSON.stringify({source:cli.mode,planned:tasks.length,success,failed,exact,stopped}));
