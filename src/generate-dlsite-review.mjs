// generate-dlsite-review.mjs —— 生成 DLsite 匹配人工核对表（HTML，带封面）
// 用法: node src/generate-dlsite-review.mjs --db out/review-panel.db --out ui/dlsite-review.html
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { DatabaseSync } from 'node:sqlite';

const escape = (value) => String(value ?? '').replace(/[&<>"']/g, (ch) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[ch]));

function buildRows(db) {
  const rows = db.prepare(`SELECT w.id AS workId,w.display_name AS displayName,w.title_jp AS titleJp,
      w.rj_code AS rj,w.circle,w.alias,w.cover_path AS coverPath,w.release_date AS releaseDate,
      r.id AS releaseId,r.rel_path AS relPath,r.category,r.engine
    FROM work w JOIN release r ON r.work_id=w.id
    WHERE w.rj_code IS NOT NULL AND trim(w.rj_code)<>''
    ORDER BY w.id,r.id`).all();
  const works = new Map();
  for (const row of rows) {
    if (!works.has(row.workId)) works.set(row.workId, { ...row, releases: [] });
    works.get(row.workId).releases.push(row);
  }
  return [...works.values()];
}

function render(db, out) {
  const works = buildRows(db);
  const generated = new Date().toLocaleString('zh-CN', { hour12: false });
  const rows = works.map((work) => {
    const search = [work.displayName, work.titleJp, work.rj, work.circle, work.alias, ...work.releases.map((r) => r.relPath)].join(' ');
    const releases = work.releases.map((release) =>
      `<div class="release-line"><code>#${release.releaseId}</code> <span>${escape(release.relPath)}</span><small>${escape(release.category ?? '')} / ${escape(release.engine ?? '')}</small></div>`).join('');
    const aliases = work.alias ? String(work.alias).split(/\s*\|\s*/).filter(Boolean).slice(0, 3) : [];
    return `<tr data-work-id="${work.workId}" data-search="${escape(search.toLowerCase())}">
      <td class="check-cell"><input type="checkbox" class="confirm-check" aria-label="确认匹配"></td>
      <td class="cover-cell"><img loading="lazy" src="/api/work-cover?workId=${work.workId}" alt="${escape(work.displayName)} 封面"></td>
      <td class="local-cell"><strong>${escape(work.displayName)}</strong>${work.titleJp && work.titleJp !== work.displayName ? `<div class="muted">${escape(work.titleJp)}</div>` : ''}${aliases.length ? `<div class="alias">${escape(aliases.join(' / '))}</div>` : ''}</td>
      <td class="version-cell">${releases}</td>
      <td class="dlsite-cell"><strong>${escape(work.titleJp || '')}</strong><div class="rj">${escape(work.rj)} · ${escape(work.circle ?? '')}</div><div class="muted">${escape(work.releaseDate ?? '')}</div><a href="https://www.dlsite.com/maniax/work/=/product_id/${escape(work.rj)}.html/" target="_blank" rel="noreferrer">打开 DLsite</a></td>
      <td class="note-cell"><input type="text" class="note-input" maxlength="120" placeholder="版本备注 / 正确 RJ"></td>
    </tr>`;
  }).join('\n');
  const html = `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>DLsite 匹配核对表</title><link rel="stylesheet" href="/dlsite-review.css"></head>
<body>
<header class="review-head">
  <div><p class="eyebrow">人工核对</p><h1>DLsite 匹配核对表</h1>
  <p class="muted">共 <strong>${works.length}</strong> 个作品 · 生成于 ${escape(generated)}。逐行确认本地游戏与 DLsite 条目是否为同一作品、版本是否对应；勾选和备注自动保存在浏览器本地。</p></div>
  <div class="review-tools"><input id="review-search" type="search" placeholder="搜索作品名 / RJ / 目录…" autocomplete="off">
  <select id="review-filter"><option value="all">全部</option><option value="confirmed">已勾选</option><option value="unconfirmed">未勾选</option></select>
  <button id="review-export" type="button">导出核对 CSV</button></div>
</header>
<div class="review-summary"><span id="review-count"></span><span class="muted">勾选表示“确认是同一作品”；版本不对请在备注写清正确版本/RJ。</span></div>
<div class="table-wrap"><table class="review-table"><thead><tr><th>确认</th><th>封面</th><th>本地游戏</th><th>本地版本</th><th>DLsite 匹配</th><th>备注</th></tr></thead><tbody>${rows}</tbody></table></div>
<script src="/dlsite-review.js" defer></script>
</body></html>`;
  mkdirSync(dirname(resolve(out)), { recursive: true });
  writeFileSync(resolve(out), html, 'utf8');
  console.log(`生成 ${works.length} 个作品：${resolve(out)}`);
}

const { values } = parseArgs({ options: { db: { type: 'string' }, out: { type: 'string' } }, strict: true });
if (!values.db || !values.out) throw new Error('需要 --db 和 --out');
const db = new DatabaseSync(resolve(values.db), { readOnly: true });
try { render(db, values.out); } finally { db.close(); }
