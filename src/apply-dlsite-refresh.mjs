// apply-dlsite-refresh.mjs —— 把 DLsite 回捞报告中的高置信结果写回平台库
// 用法: node src/apply-dlsite-refresh.mjs --db <独立.db> --report out/dlsite-refresh.json
//        [--execute] [--covers] [--tags] [--overwrite-covers]
//
// 只处理 status=proposed（及 verified_id）的结果；默认只填空缺字段、只给没有封面的作品补封面；
// 不改 display_name。--execute 前请确认报告；封面只接受 img.dlsite.jp 的 JPEG/PNG/WebP，≤5MB。
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve, win32 } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { detectImageType, saveCover } from './cover.mjs';
import { openLibrary, transaction } from './review-store.mjs';

const MAX_COVER = 5 * 1024 * 1024;
const TAG_SYNONYMS = [
  ['NTR', ['NTR', '被NTR', '寝取']],
  ['纯爱', ['纯爱', '純愛', '恋爱']],
  ['后宫', ['后宫', '後宮', 'ハーレム']],
  ['动态CG', ['动态CG', '动画']],
  ['配音', ['配音', '音声', 'ボイス']],
  ['调教', ['调教', '調教', 'しつけ']],
  ['异种', ['异种', '異種']],
  ['催眠', ['催眠', '暗示']],
  ['恶堕', ['恶堕', '堕落', '悪堕']],
  ['触手', ['触手']],
  ['百合', ['百合']],
  ['凌辱', ['凌辱', '強姦', '轮奸']],
  ['巨乳', ['巨乳']],
  ['贫乳', ['贫乳', '微乳']],
  ['恋爱', ['恋爱', '恋愛']],
  ['奇幻', ['奇幻', '幻想', 'ファンタジー']],
  ['学园', ['学园', '学園', '校园']],
  ['异世界', ['异世界', '異世界']],
  ['现代', ['现代', '現代', '日常']],
  ['和风', ['和风', '和風', '和装']],
  ['RPG', ['RPG']], ['ADV', ['ADV']], ['SLG', ['SLG']], ['ACT', ['ACT']],
  ['模拟', ['模拟', '模拟经营', 'シミュレーション']],
  ['解谜', ['解谜', 'パズル']], ['恐怖', ['恐怖', 'ホラー']],
];

function readReport(path) {
  const report = JSON.parse(readFileSync(path, 'utf8'));
  if (!Array.isArray(report.results)) throw new Error('报告格式无效：缺少 results');
  return report;
}

function empty(value) { return value == null || String(value).trim() === ''; }

function planApply(db, report, { covers = false, tags = false, overwriteCovers = false } = {}) {
  const tagRows = db.prepare('SELECT id,label FROM tag').all();
  const plans = [];
  for (const result of report.results ?? []) {
    if (!['proposed', 'verified_id'].includes(result.status) || !result.metadata) continue;
    const work = db.prepare(`SELECT id,display_name AS displayName,title_jp AS titleJp,title_cn_raw AS titleCnRaw,
        circle,rj_code AS rjCode,release_date AS releaseDate,cover_path AS coverPath,cover_source AS coverSource,alias
      FROM work WHERE id=?`).get(result.workId);
    if (!work) continue;
    const meta = result.metadata;
    const updates = [];
    if (empty(work.rjCode) && meta.rj) updates.push({ field: 'rj_code', value: meta.rj });
    if (empty(work.titleJp) && meta.titleJp) updates.push({ field: 'title_jp', value: meta.titleJp });
    if (meta.titleCn && empty(work.titleCnRaw)) updates.push({ field: 'title_cn_raw', value: meta.titleCn });
    if (empty(work.circle) && meta.circle) updates.push({ field: 'circle', value: meta.circle });
    if (empty(work.releaseDate) && meta.releaseDate) updates.push({ field: 'release_date', value: meta.releaseDate });
    if (tags) {
      const existing = String(work.alias ?? '').split(/[|;、]/).map((value) => value.trim()).filter(Boolean);
      const additions = [meta.kana, meta.altName, meta.titleJp, meta.title].filter((value) => typeof value === 'string' && value.trim())
        .filter((value) => value !== work.displayName && value !== work.titleJp && value !== work.titleCnRaw)
        .filter((value) => !existing.includes(value));
      if (additions.length) updates.push({ field: 'alias', value: [...existing, ...new Set(additions)].join(' | ') });
    }
    const matchedTags = [];
    if (tags) {
      for (const [label, synonyms] of TAG_SYNONYMS) {
        const target = tagRows.find((tag) => tag.label === label);
        if (!target) continue;
        const genres = meta.tags ?? [];
        if (genres.some((genre) => synonyms.some((word) => String(genre).toLowerCase().includes(String(word).toLowerCase())))) matchedTags.push(target.id);
      }
    }
    const cover = covers && meta.coverUrl && (!work.coverPath || overwriteCovers) ? meta.coverUrl : null;
    if (updates.length || matchedTags.length || cover) plans.push({ result, work, updates, tagIds: matchedTags, cover });
  }
  return plans;
}

function withinDlsiteCover(url) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && parsed.hostname === 'img.dlsite.jp';
  } catch { return false; }
}

async function fetchCover(url) {
  if (!withinDlsiteCover(url)) throw new Error('封面 URL 不在 img.dlsite.jp');
  const response = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  if (!response.ok) throw new Error(`封面下载失败 HTTP ${response.status}`);
  const buffer = Buffer.from(await response.arrayBuffer());
  if (!buffer.length || buffer.length > MAX_COVER) throw new Error('封面为空或超过 5MB');
  const type = detectImageType(buffer);
  if (!type) throw new Error('封面不是 JPEG/PNG/WebP');
  return buffer;
}

export async function applyDlsiteRefresh(db, report, { covers = false, tags = false, overwriteCovers = false, dryRun = true } = {}) {
  const plans = planApply(db, report, { covers, tags, overwriteCovers });
  if (dryRun) return { dryRun: true, plans };
  const applied = [];
  const failures = [];
  for (const plan of plans) {
    const { result, work } = plan;
    let coverData = null;
    try {
      if (plan.cover) coverData = await fetchCover(plan.cover);
      transaction(db, () => {
        for (const update of plan.updates) {
          db.prepare(`UPDATE work SET ${update.field}=?,updated_at=datetime('now','localtime') WHERE id=?`).run(update.value, work.id);
          db.prepare(`INSERT INTO edit_history(target,target_id,field,old_value,new_value) VALUES ('work',?,?,?,?)`)
            .run(work.id, update.field, work[update.field === 'rj_code' ? 'rjCode' : update.field === 'title_jp' ? 'titleJp'
              : update.field === 'title_cn_raw' ? 'titleCnRaw' : update.field === 'release_date' ? 'releaseDate'
                : update.field === 'alias' ? 'alias' : update.field] ?? null, update.value);
        }
        for (const tagId of plan.tagIds) {
          db.prepare('INSERT OR IGNORE INTO work_tag(work_id,tag_id) VALUES (?,?)').run(work.id, tagId);
        }
      });
      if (coverData) {
        const root = db.prepare(`SELECT lr.path AS root FROM release r JOIN library_root lr ON lr.id=r.library_root_id
          WHERE r.work_id=? ORDER BY r.id LIMIT 1`).get(work.id)?.root;
        if (root) saveCover(db, { workId: work.id, libraryRoot: root, data: coverData });
      }
      applied.push({ workId: work.id, displayName: work.displayName, fields: plan.updates.map((entry) => entry.field),
        tags: plan.tagIds.length, cover: Boolean(coverData) });
    } catch (error) {
      failures.push({ workId: work.id, displayName: work.displayName, error: error?.message || String(error) });
    }
  }
  return { dryRun: false, plans, applied, failures };
}

async function main() {
  const { values } = parseArgs({ options: {
    db: { type: 'string' }, report: { type: 'string' }, execute: { type: 'boolean' },
    covers: { type: 'boolean' }, tags: { type: 'boolean' }, 'overwrite-covers': { type: 'boolean' },
    help: { type: 'boolean', short: 'h' },
  }, strict: true });
  if (values.help) {
    console.log('用法：node src/apply-dlsite-refresh.mjs --db <独立.db> --report out/dlsite-refresh.json [--execute] [--covers] [--tags] [--overwrite-covers]');
    return 0;
  }
  if (!values.db || !values.report) throw new Error('需要 --db/--report');
  const dbPath = resolve(values.db);
  const report = readReport(resolve(values.report));
  const db = new DatabaseSync(dbPath, { readOnly: !values.execute });
  try {
    const result = await applyDlsiteRefresh(db, report, {
      covers: values.covers === true, tags: values.tags === true,
      overwriteCovers: values['overwrite-covers'] === true, dryRun: !values.execute,
    });
    console.log(`DLsite 应用计划：${result.plans.length} 个作品${values.execute ? '（已执行）' : '（dry-run）'}`);
    for (const plan of result.plans.slice(0, 30)) {
      console.log(`  #${plan.work.id} ${plan.work.displayName}：${plan.updates.map((entry) => entry.field).join(',') || '-'}${plan.tagIds.length ? `，标签 ${plan.tagIds.length}` : ''}${plan.cover ? '，封面' : ''}`);
    }
    if (values.execute) {
      console.log(`写入 ${result.applied.length} 个，失败 ${result.failures.length} 个`);
      for (const failure of result.failures.slice(0, 10)) console.error(`  #${failure.workId} ${failure.error}`);
    } else {
      console.log('dry-run：未写入。确认后加 --execute（可搭配 --covers/--tags）。');
    }
    return result.failures?.length ? 1 : 0;
  } finally { db.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => { console.error(`DLsite 应用失败：${error?.message || error}`); process.exitCode = 1; });
}
