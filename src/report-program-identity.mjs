// Evidence report only: work-level identity is deliberately separate from edition binding.
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { loadProgramTitleCatalogue } from './program-title-catalogue.mjs';
import { candidatesForSearch, exactEnough, googleSearchUrl, matchTitleKey } from './program-title-search-terms.mjs';

const opts = parseArgs({ options:{ input:{type:'string'}, catalogue:{type:'string'}, output:{type:'string'}, dlsite:{type:'string',multiple:true,default:[]}, steam:{type:'string',multiple:true,default:[]} } }).values;
if (!opts.input || !opts.catalogue || !opts.output) throw new Error('Specify --input TITLES.json --catalogue DIR --output EXISTING_DIR [--dlsite RECORDS.jsonl] [--steam RECORDS.jsonl]');
const data = JSON.parse(readFileSync(opts.input, 'utf8'));
const storefronts = [...opts.dlsite, ...opts.steam].flatMap(file => readFileSync(file,'utf8').split(/\r?\n/u).filter(Boolean).map(line=>JSON.parse(line)));
const stores = new Map();
for(const x of storefronts) { if(!stores.has(x.key))stores.set(x.key,[]);stores.get(x.key).push(x); }
const catalogue = loadProgramTitleCatalogue(opts.catalogue);
const cached = new Map();
const canonical = x => matchTitleKey(x);
const makerMatch = (c,names) => c.makers.some(m => canonical(m).length>=3 && names.some(n=>canonical(n)===canonical(m)));
const qualifiedKind = h => !/(?:alias|romanization)/iu.test(h.titleSource);
const same = (a,b) => Boolean(a&&b&&canonical(a)===canonical(b));
const uniq = xs => [...new Set(xs)];
function verifyTerm(c, external, proposals) {
  const v = external.vndb.filter(h=>h.match==='exact'), b = external.bangumi.filter(h=>h.match==='exact');
  const usable = c.confidence==='strong' && exactEnough(c.title);
  const cleanExact = c.rawExact && usable;
  const intersection = v.length===1 && b.length===1 && (v[0].bangumi.includes(b[0].id) || b[0].vndb.includes(v[0].id));
  const quotes = c.storefronts.filter(x=>x.status==='ok');
  for (const x of quotes) {
    const candidates = x.details.filter(d=>same(c.title,d.title));
    for (const d of candidates) {
      const linkedV = v.length===1&&qualifiedKind(v[0])&&(x.source==='dlsite'?v[0].rjs:v[0].steam).includes(d.id);
      const linkedB = b.length===1&&qualifiedKind(b[0])&&(x.source==='dlsite'?b[0].rjs:b[0].steam).includes(d.id);
      const maker = makerMatch(c,x.source==='dlsite'?[d.maker]:d.developers);
      const evidence = [maker?'内嵌发行方/开发商字段吻合':null,linkedV?'VNDB指向同一条目':null,linkedB?'Bangumi指向同一条目':null].filter(Boolean);
      const high = x.exactCount===1&&candidates.length===1&&(maker&&c.confidence==='strong'&&canonical(c.title).length>=4 || cleanExact&&(linkedV||linkedB));
      proposals.push({ level:high?'high':'exact-store-title',platform:x.source,id:d.id,title:d.title,url:d.url,maker:d.maker??d.developers?.join(' / ')??null,date:d.date,detail:d.intro??null,
        original:d.original??null, evidence:['程序标题与商店详情完整标题一致',...evidence],term:c.title });
    }
  }
  if (cleanExact && intersection && qualifiedKind(v[0]) && qualifiedKind(b[0])) {
    proposals.push({level:'high',platform:'vndb',id:v[0].id,title:v[0].title,url:v[0].url,linkedUrl:b[0].url,maker:v[0].makers.join(' / ')||null,date:v[0].releaseDate,
      evidence:['完整内嵌标题吻合','VNDB 与 Bangumi 有明确交叉链接'],term:c.title});
  } else if (usable && v.length===1 && !b.some(x=>x.vndb.length&&!x.vndb.includes(v[0].id)) && qualifiedKind(v[0]) && makerMatch(c,v[0].makers)) {
    proposals.push({level:'high',platform:'vndb',id:v[0].id,title:v[0].title,url:v[0].url,maker:v[0].makers.join(' / ')||null,date:v[0].releaseDate,
      evidence:['完整内嵌标题吻合','开发商与程序记录吻合'],term:c.title});
  } else if (usable && b.length===1 && !v.some(x=>x.bangumi.length&&!x.bangumi.includes(b[0].id)) && qualifiedKind(b[0]) && makerMatch(c,b[0].makers)) {
    proposals.push({level:'high',platform:'bangumi',id:b[0].id,title:b[0].title,url:b[0].url,maker:b[0].makers.join(' / ')||null,date:b[0].releaseDate,
      evidence:['完整内嵌标题吻合','开发商与程序记录吻合'],term:c.title});
  }
}
const rank = {high:2,'exact-store-title':1};
const reportRows=[];
for(const row of data.rows) {
  const terms=candidatesForSearch(row,5), proposals=[];
  for(const c of terms) {
    if(!cached.has(c.key))cached.set(c.key,catalogue.lookup(c.title));
    c.catalogue=cached.get(c.key);
    c.storefronts=stores.get(c.key)??[];
    c.googleUrl=googleSearchUrl(c.title);
    verifyTerm(c,c.catalogue,proposals);
  }
  const best=new Map();
  for(const p of proposals) {const k=`${p.platform}:${p.id}`;if(!best.has(k)||rank[best.get(k).level]<rank[p.level])best.set(k,p);}
  const reviewed=[...best.values()].sort((a,b)=>rank[b.level]-rank[a.level]);
  const high=reviewed.filter(x=>x.level==='high');
  const competing = ['steam','vndb','bangumi'].some(p=>high.filter(x=>x.platform===p).length>1) || uniq(reviewed.map(x=>canonical(x.term))).length>1;
  const any = terms.some(x=>x.catalogue.vndb.length||x.catalogue.bangumi.length||x.storefronts.some(y=>y.hits?.length));
  const status = high.length && !competing ? 'high' : reviewed.length ? 'review' : any ? 'candidates' : terms.length ? 'no-hit' : row.titles.length ? 'weak' : 'no-title';
  reportRows.push({...row,status,competing,reviewed,terms});
}
const counts=Object.fromEntries(['high','review','candidates','no-hit','weak','no-title'].map(s=>[s,reportRows.filter(r=>r.status===s).length]));
const storefrontSummary = Object.fromEntries(['dlsite','steam'].map(s=>{
  const x=storefronts.filter(x=>x.source===s);return [s,{ok:x.filter(x=>x.status==='ok').length,errors:x.filter(x=>x.status==='failed').map(x=>x.code),worksWithDetail:uniq(x.filter(x=>x.details?.length).flatMap(x=>x.workIds)).length}];
}));
const put=(file,value)=>writeFileSync(resolve(opts.output,file),value,{flag:'wx'});
const md = s=>String(s??'').replace(/[|\r\n]/gu,' ').replace(/[\[\]<>]/gu,'');
const links = x=>[...x.catalogue.vndb,...x.catalogue.bangumi].filter(y=>y.match==='exact').slice(0,4).map(y=>`[${md(y.id)}](${y.url})`);
const statusName = { high:'高置信作品',review:'商店同名或候选冲突，待核',candidates:'有目录线索', 'no-hit':'有程序标题，当前来源未命中',weak:'只有弱证据或暂不适合查询','no-title':'未取得标题' };
const collisions = new Map();
for (const row of reportRows.filter(r=>r.status==='high')) for (const p of row.reviewed.filter(x=>x.level==='high')) {
  const k=`${p.platform}:${p.id}`;
  if (!collisions.has(k)) collisions.set(k,{...p,workIds:[]});
  collisions.get(k).workIds.push(row.workId);
}
const duplicateKeys=uniq([...collisions.values()].filter(g=>g.workIds.length>1).map(g=>g.workIds.join(', ')));
put('identity-audit.json',JSON.stringify({generatedAt:new Date().toISOString(),google:'manual links only, search results not read',cohort:data.status,counts,storefrontSummary,possibleDuplicateGroups:duplicateKeys,rows:reportRows},null,2)+'\n');
const report = ['# 早期无 ID 游戏：程序内标题核验', '', `本批 ${data.status.works} 个作品，${data.status.releases} 个版本。之前已带 RJ 的 ${data.status.bound} 个和已有核验记录的 ${data.status.knownUnbound} 个不重复计入。`,
  '', '只读检查。标题来自程序/数据中的明确字段，未用本地文件夹名、EXE 文件名或库显示名当标题。Google 只生成手动搜索链接（未读取到 Google 结果）；目录候选实际来自 VNDB/Bangumi 公共快照与 DLsite/Steam 的公开条目。两处目录交叉链接不等同于两个独立来源。',
  '', '**高置信是作品级判断，不是版本级绑定。** 商店同名、简称、改名转载、不同发行语种、同名发行版或试玩版不会自动写 ID。所有记录未写入生产库。',
  '', '| 状态 | 数量 |','| --- | ---: |',...Object.keys(counts).map(s=>`| ${statusName[s]} | ${counts[s]} |`),
  '', `来源：DLsite 成功搜索 ${storefrontSummary.dlsite.ok} 个词（${storefrontSummary.dlsite.errors.length?`错误：${storefrontSummary.dlsite.errors.join(', ')}`:'无请求错误'}）；Steam 成功搜索 ${storefrontSummary.steam.ok} 个词（${storefrontSummary.steam.errors.length?`错误：${storefrontSummary.steam.errors.join(', ')}`:'无请求错误'}）。错误/停查不是查无此作。`,
  '', `可能是同一作品的多个本地记录（尚未合并）：${duplicateKeys.join('；')||'未见'}。`,
  '', '## 高置信作品（版本仍须复核）','', '| 作品 # | 程序标题 | 核验条目 | 厂商 / 日期 | 证据 |', '| ---: | --- | --- | --- | --- |'];
for(const row of reportRows.filter(x=>x.status==='high')) for(const p of row.reviewed.filter(x=>x.level==='high'))
  report.push(`| ${row.workId} | ${md(p.term)} | [${md(p.title)} (${p.id})](${p.url})${p.linkedUrl?` · [交叉条目](${p.linkedUrl})`:''} | ${md(p.maker)} / ${md(p.date)} | ${md(p.evidence.slice(1).join('；')||p.evidence[0])} |`);
report.push('', '## 其余工作清单','', '| 作品 # | 状态 | 程序标题与手动 Google | 已有正式线索 |', '| ---: | --- | --- | --- |');
for(const row of reportRows.filter(x=>x.status!=='high')) {
  const terms=row.terms.slice(0,2).map(c=>`[${md(c.title)}](${c.googleUrl})`).join(' / ')||row.titles.slice(0,2).map(t=>md(t.title)).join(' / ')||'—';
  const citations=uniq([...row.reviewed.map(p=>`[${md(p.id)}](${p.url})`),...row.terms.flatMap(links)]).slice(0,5).join(' · ')||'—';
  report.push(`| ${row.workId} | ${statusName[row.status]} | ${terms} | ${citations} |`);
}
put('review.md',report.join('\n')+'\n');
console.log(JSON.stringify({counts,storefrontSummary,high:reportRows.filter(row=>row.status==='high').map(row=>[row.workId,...row.reviewed.filter(x=>x.level==='high').map(p=>[p.platform,p.id,p.title,p.url])])}));
