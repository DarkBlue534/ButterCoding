import { createServer } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createReadStream, mkdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { commitBatch, decideCandidate, editFavoriteFolders, editLaunchFile, editLibraryRoot, editOptions, editReleaseLocale, editReleaseLaunchConfig, editReleaseStatus, editTags, editTranslations, editWorkAlias, editWorkContentType, editWorkDisplayName, editWorkFlags, editWorkName, editWorkTags, importDlsite, importScan, listMigrations, loadState, openLibrary, previewBatch, previewCandidate, reorderWorks, ReviewError, setCandidateDraft, setCandidateGameType } from './review-store.mjs';
import { groupRelease, loadReleaseGroups, undoGroup } from './review-group.mjs';
import { buildAudit } from './mtool-audit.mjs';
import { importMtoolAudit, loadMtoolEvidence } from './review-mtool.mjs';
import { buildSimilarHints } from './review-similar.mjs';
import { healthCsv, healthReport } from './review-health.mjs';
import { healthMarkdown } from './health-report.mjs';
import { createPlaySessionTracker, playStats, playStatsCsv } from './play-session.mjs';
import { backupLibrary, exportJsonl } from './backup.mjs';
import { backupSaveLocations, planRestore, planSaveBackup, restoreSave } from './save-warehouse.mjs';
import { exportSaveVaultPackage, listSaveVaultPackages } from './save-vault-package.mjs';
import { importSaveVaultPackage } from './import-save-vault-package.mjs';
import { listSaveConflicts } from './save-conflicts.mjs';
import { archiveStatus, archiveStatusCsv, checkArchived } from './archive-status.mjs';
import { executeRootRepair, planRootRepairFromDb } from './root-repair.mjs';
import { libraryCoverage, migrationSummary } from './release-placement.mjs';
import { createTransferJobs, executeCleanSource, previewCleanSource, previewTransfer, rollbackTransferBatch } from './transfer.mjs';
import { previewCatalogImport, restoreCatalog, saveCatalog } from './portable-catalog.mjs';
import { executeLibraryMerge, previewLibraryMerge, undoLibraryMerge } from './library-merge.mjs';
import { applyDeviceSync, listSyncConflicts, previewDeviceSync, resolveSyncConflict, syncStatus } from './device-sync.mjs';
import { listOperations } from './operation-history.mjs';
import { migrateCovers, planCoverMigration } from './cover-migration.mjs';
import { executeRename, planRenames, readMtoolRecords, rollbackRename, canonPath } from './rename.mjs';
import { executeFlatten, planFlatten, rollbackFlatten } from './flatten.mjs';
import { emptyAllTrash, emptyTrash, listTrash, planTrashRelease, restoreTrash, trashRelease } from './trash-store.mjs';
import { reconcileTrash } from './trash-reconcile.mjs';
import { BUILTIN_TAGS, seedBuiltinTags } from './seed-tags.mjs';
import { mergeWorks, planMerge, planSplit, splitRelease } from './version-merge.mjs';
import { dataQuality, dataQualityCsv, dataQualityMarkdown } from './data-quality.mjs';

const DEFAULT_MTOOL_LIB = '';
const DEFAULT_MTOOL_EXE = '';
import { readCover, removeCover, resolveCoverRoot, saveCover } from './cover.mjs';
import { LOCALE_CHOICES, findLocaleEmulator } from './locale.mjs';
import { createDesktopActions, openPanelBrowser } from './review-launch.mjs';
import { createMtoolLocalLocation, publicMtoolLocation } from './mtool-local-location.mjs';
import { setTranslationPreference, translationPlan } from './translation-launch.mjs';
import { applyDlsiteLookup, lookupDlsite } from './dlsite-lookup.mjs';
import { addSeriesToCollection, addWorkToCollection, assignWorkSeries, confirmCollection, confirmSeries, createCollection, createSeries, deleteCollection, deleteSeries, listCollections, listSeries, removeSeriesFromCollection, removeWorkFromCollection, updateCollection, updateSeries } from './series-collections.mjs';
import { metadataPlan } from './metadata-routing.mjs';
import { createGameMetadataSearch } from './game-metadata-search.mjs';
import { canApplyImportMetadata, createImportMetadataQueue } from './import-metadata-queue.mjs';
import { listMetadataWorkbench, markWorkMetadataReviewAppliedIfComplete, recordImportBatch, touchMetadataReviewedAt } from './metadata-workbench.mjs';
import { createMetadataDescriptionSelection, downloadMetadataCover } from './metadata-description-selection.mjs';
import { createVndbSource } from './vndb-source.mjs';
import { createTwofanSource } from './twofan-source.mjs';
import { createDraft, deleteDraft, listDrafts, selectDraftSource, updateDraft } from './archive-drafts.mjs';
import { applyDraftToWork } from './archive-draft-apply.mjs';
import { fetchMetadataCover } from './metadata-cover-proxy.mjs';
import { createMetadataTranslator } from './metadata-translator.mjs';
import { parseResourcePostUrl, readResourcePost, resourcePostSearchTerms } from './resource-post.mjs';
import { matchTitleKey } from './program-title-search-terms.mjs';
import { detectDuplicates, ignoreDuplicateGroup, restoreDuplicateGroup } from './duplicate-detect.mjs';
import { commitDuplicateKeep, previewDuplicateKeep } from './duplicate-keep.mjs';
import { directImport } from './direct-import.mjs';
import { exportGames } from './export-games.mjs';
import { fetchWorkDescription } from './work-description.mjs';
import { checkLaunchEntries, rescanReleaseLaunch } from './launch-check.mjs';
import { isFolderPickerPurpose, pickWindowsFolder, validateWindowsPickedFolder } from './windows-folder-picker.mjs';
import { createSavedataSearch } from './savedata-search.mjs';
import { scanLibrary } from './scan.mjs';
import { appDataDirectory } from './app-data.mjs';
import { createNetworkSettings } from './network-settings.mjs';

const base = fileURLToPath(new URL('../', import.meta.url));
const APP_DATA = appDataDirectory();
const OUT_DIR = join(base, 'out');
// Read-only acceptance/migration reports the UI may link to or preview.
const REPORT_FILES = new Map([
  ['real-screen-check.md', 'text/markdown; charset=utf-8'],
  ['real-screen-check.json', 'application/json; charset=utf-8'],
  ['real-migration-dryrun.md', 'text/markdown; charset=utf-8'],
  ['windows-acceptance.md', 'text/markdown; charset=utf-8'],
  ['windows-acceptance.json', 'application/json; charset=utf-8'],
  ['real-launch-acceptance.md', 'text/markdown; charset=utf-8'],
  ['real-launch-acceptance.json', 'application/json; charset=utf-8'],
  ['launch-kinds-acceptance.md', 'text/markdown; charset=utf-8'],
  ['launch-kinds-acceptance.json', 'application/json; charset=utf-8'],
  ['accuracy-review.md', 'text/markdown; charset=utf-8'],
  ['accuracy-sample.csv', 'text/csv; charset=utf-8'],
  ['archive-status.md', 'text/markdown; charset=utf-8'],
  ['archive-status.csv', 'text/csv; charset=utf-8'],
  ['trash-reconcile.md', 'text/markdown; charset=utf-8'],
  ['trash-reconcile.csv', 'text/csv; charset=utf-8'],
  ['relative-root-design.md', 'text/markdown; charset=utf-8'],
]);
function safeOutPath(relative) {
  const resolved = resolve(OUT_DIR, relative);
  if (!resolved.toLowerCase().startsWith(OUT_DIR.toLowerCase() + '\\')) return null;
  return resolved;
}
function statOrNull(path) {
  try { const stat = statSync(path); return stat.isFile() ? stat : null; } catch { return null; }
}
const assets = new Map([
  ['/', ['ui/index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['ui/app.js', 'text/javascript; charset=utf-8']],
  ['/styles.css', ['ui/styles.css', 'text/css; charset=utf-8']],
  ['/buttercoding.css', ['ui/buttercoding.css', 'text/css; charset=utf-8']],
  ['/butter-workspaces.css', ['ui/butter-workspaces.css', 'text/css; charset=utf-8']],
  ['/butter-detail.css', ['ui/butter-detail.css', 'text/css; charset=utf-8']],
  ['/butter-icon.svg', ['ui/butter-icon.svg', 'image/svg+xml']],
  ['/library-search.js', ['ui/library-search.js', 'text/javascript; charset=utf-8']],
  ['/first-run.js', ['ui/first-run.js', 'text/javascript; charset=utf-8']],
  ['/first-run.css', ['ui/first-run.css', 'text/css; charset=utf-8']],
  ['/release-settings.js', ['ui/release-settings.js', 'text/javascript; charset=utf-8']],
  ['/release-settings.css', ['ui/release-settings.css', 'text/css; charset=utf-8']],
  ['/pinyin-initials.json', ['data/pinyin-initials.json', 'application/json; charset=utf-8']],
]);
const vndbSource = createVndbSource();
const twofanSource = createTwofanSource();

const operations = new Map([
  ['/api/review', decideCandidate], ['/api/review/preview', previewCandidate], ['/api/translation', editTranslations], ['/api/options', editOptions],
  ['/api/release-launch', editLaunchFile],
  ['/api/work-name', editWorkName], ['/api/work-display-name', editWorkDisplayName],
  ['/api/release-status', editReleaseStatus], ['/api/work-alias', editWorkAlias],
  ['/api/work-flags', editWorkFlags], ['/api/work-order', reorderWorks],
  ['/api/favorite-folders', editFavoriteFolders],
  ['/api/candidate-game-type', setCandidateGameType], ['/api/candidate-draft', setCandidateDraft], ['/api/work-content-type', editWorkContentType],
  ['/api/archive-drafts/create', createDraft], ['/api/archive-drafts/update', updateDraft],
  ['/api/archive-drafts/delete', deleteDraft], ['/api/archive-drafts/select', selectDraftSource],
  ['/api/release-launch-config', editReleaseLaunchConfig],
  ['/api/series', createSeries], ['/api/series/update', updateSeries], ['/api/series/delete', deleteSeries],
  ['/api/series/confirm', confirmSeries],
  ['/api/series/assign', assignWorkSeries],
  ['/api/collections', createCollection], ['/api/collections/update', updateCollection],
  ['/api/collections/delete', deleteCollection], ['/api/collections/confirm', confirmCollection],
  ['/api/collections/work/add', addWorkToCollection], ['/api/collections/work/remove', removeWorkFromCollection],
  ['/api/collections/series/add', addSeriesToCollection], ['/api/collections/series/remove', removeSeriesFromCollection],
  ['/api/release-locale', editReleaseLocale],
  ['/api/release-translation', setTranslationPreference],
  ['/api/tags', editTags], ['/api/work-tags', editWorkTags], ['/api/library-root', editLibraryRoot],
  ['/api/review-batch/preview', previewBatch], ['/api/review-batch/commit', commitBatch],
  ['/api/release-group', groupRelease], ['/api/release-group/undo', undoGroup],
]);
const desktopRoutes = new Map([
  ['/api/release/open', 'open'], ['/api/release/launch', 'launch'],
  ['/api/release/launch-preference', 'launch-preference'],
  ['/api/release/open-save', 'open-save'], ['/api/release/open-fullsave', 'open-fullsave'],
]);
function json(res, status, payload) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
}
const apiError = (message, status = 400) => new ReviewError(message, status);
async function readBinary(req, max) {
  const declared = Number(req.headers['content-length'] || 0);
  if (Number.isFinite(declared) && declared > max) throw apiError('封面图片过大', 413);
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > max) throw apiError('封面图片过大', 413);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
async function readBody(req) {
  const MAX = 64 * 1024;
  if ((req.headers['content-type'] || '').split(';')[0].trim().toLowerCase() !== 'application/json') throw apiError('需要 JSON 请求', 415);
  if (Number(req.headers['content-length'] || 0) > MAX) throw apiError('请求过大', 413);
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > MAX) throw apiError('请求过大', 413);
    chunks.push(chunk);
  }
  let body;
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw apiError('JSON 请求无效'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw apiError('JSON 请求必须为对象');
  return body;
}
function applyHealthIgnores(db, report) {
  const ignored = new Set(db.prepare('SELECT release_id AS releaseId,code FROM health_ignore').all()
    .map((row) => `${row.releaseId}:${row.code}`));
  if (!ignored.size) return report;
  const items = [];
  const bySeverity = {};
  let issueCount = 0;
  for (const item of report.items ?? []) {
    const issues = (item.issues ?? []).filter((issue) => !ignored.has(`${item.releaseId}:${issue.code}`));
    if (!issues.length) continue;
    for (const issue of issues) { bySeverity[issue.severity] = (bySeverity[issue.severity] ?? 0) + 1; issueCount++; }
    items.push({ ...item, issues });
  }
  return { ...report, items, counts: { ...report.counts, issues: issueCount, bySeverity } };
}

// A manual query that is exactly one supported resource-post URL is read as a post, never as free text.
function singleResourcePostQuery(query) {
  if (typeof query !== 'string') return null;
  const value = query.trim();
  if (!value || /[\r\n|｜;；]/u.test(value)) return null;
  return parseResourcePostUrl(value);
}

// Only public fields leave the server; download links, passwords and contacts are never collected.
function publicPostSummary(info) {
  return { source: info.source, url: info.url, postId: info.postId, title: info.title,
    titleJp: info.titleJp, titleZh: info.titleZh, circle: info.circle, releaseDate: info.releaseDate,
    description: info.description, descriptionLanguage: info.descriptionLanguage, images: info.images,
    fetchedAt: info.fetchedAt };
}

function resourcePostCandidate(info, terms) {
  return {
    source: 'source-post', id: `post-${info.postId}`, verified: false, match: 'post',
    title: info.title,
    ...(info.titleJp && { titleJp: info.titleJp }),
    ...(info.titleZh && { titleZh: info.titleZh }),
    ...(info.circle && { maker: info.circle }),
    ...(info.releaseDate && { releaseDate: info.releaseDate }),
    ...(info.description && { description: info.description, descriptionLanguage: info.descriptionLanguage }),
    ...(info.images[0] && { coverUrl: info.images[0] }),
    url: info.url, postUrl: info.url, evidence: [{ source: 'source-post', kind: 'resource_post', term: terms[0] ?? info.title, url: info.url }],
  };
}

export function createReviewServer(db, { logger = console, similarProbe, desktop: desktopOptions, sessionTracker: suppliedTracker,
  metadataSearchOptions, metadataTranslator = createMetadataTranslator(), metadataCoverFetch = metadataSearchOptions?.fetchImpl,
  resourcePostOptions, savedataOptions,
  dbPath = null, importMetadataPollMs, folderPicker, gameLibPath = process.env.GAME_LIBRARY_MTOOL_LIB || DEFAULT_MTOOL_LIB,
  archivedPath = process.env.GAME_LIBRARY_ARCHIVED || join(APP_DATA, 'archived_games.json'), dataDir = null, networkSettings = null } = {}) {
  const settings = networkSettings ?? createNetworkSettings({ directory: dataDir ?? APP_DATA });
  const sessionTracker = suppliedTracker ?? createPlaySessionTracker(db);
  const savedata = createSavedataSearch({ db, ...savedataOptions });
  const mtoolExe = desktopOptions?.mtoolExe ?? (process.env.GAME_LIBRARY_MTOOL_EXE || DEFAULT_MTOOL_EXE);
  const mtoolLocation = desktopOptions?.mtoolLocation ?? (
    process.platform === 'win32' && desktopOptions?.enabled && !desktopOptions.handlers && process.env.LOCALAPPDATA
      ? createMtoolLocalLocation({ directory: join(process.env.LOCALAPPDATA, 'ButterCoding'), fallbackExe: mtoolExe })
      : null
  );
  const desktop = createDesktopActions(db, { ...desktopOptions, mtoolExe, mtoolLocation, sessionTracker });
  const pickFolder = desktopOptions?.enabled && process.platform === 'win32' && (desktopOptions.platform ?? process.platform) === 'win32'
    ? folderPicker ?? pickWindowsFolder : null;
  let folderPickerActive = false;
  const token = randomBytes(32).toString('hex');
  const transferSecret = randomBytes(32).toString('hex');
  const transferJobs = createTransferJobs(db, { secret: transferSecret });
  const searchMetadataImpl = createGameMetadataSearch({ vndb: vndbSource, ...metadataSearchOptions });
  const searchMetadata = async (input) => {
    if (settings.read().lookupEnabled !== true) throw new ReviewError('联网资料查询已关闭，请在本机设置中开启。', 403, 'NETWORK_DISABLED');
    return searchMetadataImpl(input);
  };
  const readPost = (url) => readResourcePost(url, resourcePostOptions);
  const metadataSelection = createMetadataDescriptionSelection(db, { fetchImpl: metadataCoverFetch });
  const importMetadata = createImportMetadataQueue(db, { search: searchMetadata, pollMs: importMetadataPollMs,
    enabled: () => settings.read().lookupEnabled === true, onError: error => logger.error(error) });
  const formalDb = join(OUT_DIR, 'review-panel.db');
  const sameDb = dbPath && (process.platform === 'win32'
    ? resolve(dbPath).toLowerCase() === formalDb.toLowerCase() : resolve(dbPath) === formalDb);
  const localeEmulator = findLocaleEmulator();
  const capabilities = () => ({ ...desktop.capabilities,
    ...(desktop.capabilities.launchRelease && mtoolLocation ? { mtoolLocalLocation: true } : {}),
    releaseMetadataFields: true, importMetadata: true, sourcePostTitle: true, importDuplicateReview: true,
    workDisplayNames: true, sourcePostSearch: true, savedataSearch: true,
    importDuplicateOptional: true, importMetadataBatch: true, folderPicker: Boolean(pickFolder), duplicateKeep: true, duplicateIgnore: true,
    locale: { available: Boolean(localeEmulator), choices: LOCALE_CHOICES },
    migrations: { gameLibPath, defaultDryRun: true } });
  const input = loadState(db).candidates;
  const hints = buildSimilarHints(input, { probe: similarProbe });
  const signature = (c) => JSON.stringify([c.root, c.relPath, c.name, c.exe, c.structure, c.rj, c.dlsite?.choice && c.dlsite.rj]);
  const signatures = new Map(input.map((c) => [c.id, signature(c)]));
  function panelState() {
    const state = loadState(db);
    const mtool = loadMtoolEvidence(db, state.candidates);
    const groups = loadReleaseGroups(db);
    const launchState = desktop.launchState();
    for (const release of state.releases) {
      release.group = groups.get(release.id) ?? null;
      Object.assign(release, launchState.get(release.id));
    }
    const current = new Map(state.candidates.filter((c) => c.state !== 'skipped' && c.acceptable && c.rootMode === 'absolute'
      && signature(c) === signatures.get(c.id)).map((c) => [c.id, c]));
    const pathKey = (item) => `${item.root}\\${item.relPath}`.toLowerCase();
    const releases = new Map(state.releases.map((r) => [pathKey(r), r]));
    const rj = (c) => releases.get(pathKey(c))?.rj ?? c.rj ?? (c.dlsite?.choice ? c.dlsite.rj : null);
    for (const candidate of state.candidates) {
      candidate.mtool = mtool.byId.get(candidate.id) ?? [];
      candidate.similar = current.has(candidate.id) ? (hints.get(candidate.id) ?? []).filter((entry) => {
        const other = current.get(entry.candidateId);
        if (!other || (rj(candidate) && rj(other))) return false;
        const work = releases.get(pathKey(candidate))?.workId;
        return work == null || work !== releases.get(pathKey(other))?.workId;
      }) : [];
    }
    return { csrf: token, ...state, mtool: mtool.rows, series: listSeries(db), collections: listCollections(db),
      capabilities: { ...capabilities(), ...(state.favoriteFolders ? { favoriteFolders: true } : {}) } };
  }
  const server = createServer({ requestTimeout: 10000, headersTimeout: 5000 }, async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    const host = `127.0.0.1:${server.address()?.port}`;
    const origin = `http://${host}`;
    try {
      if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== origin)
        || (req.headers['sec-fetch-site'] && !['none','same-origin'].includes(req.headers['sec-fetch-site']))) throw apiError('仅允许当前本地页面访问', 403);
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const path = url.pathname;
      if (req.method === 'GET' && path === '/api/state') return json(res, 200, panelState());
      if (req.method === 'GET' && path === '/api/savedata/status') {
        const releaseParam = url.searchParams.get('releaseId');
        return json(res, 200, await savedata.status({
          workId: Number(url.searchParams.get('workId')),
          releaseId: releaseParam === null || releaseParam === '' ? undefined : Number(releaseParam),
        }));
      }
      if (req.method === 'GET' && path === '/api/savedata/image') {
        const { data, mime } = await savedata.image(url.searchParams.get('url'));
        res.writeHead(200, { 'content-type': mime, 'content-length': data.length, 'cache-control': 'private, max-age=86400' });
        res.end(data);
        return;
      }
      if (req.method === 'POST' && path.startsWith('/api/savedata/')) {
        assertCsrf(req);
        const body = await readBody(req);
        try {
          if (path === '/api/savedata/search') return json(res, 200, await savedata.search(body));
          if (path === '/api/savedata/stage') return json(res, 200, await savedata.stage(body));
          if (path === '/api/savedata/install') return json(res, 200, await savedata.install(body));
          return json(res, 404, { error: '页面不存在' });
        } catch (error) {
          // 覆盖前需要把现有文件清单带回前端；其余 ReviewError 交给统一错误出口。
          if (error?.code === 'SAVEDATA_EXISTS') {
            return json(res, 409, {
              error: error.message, code: error.code,
              ...(Array.isArray(error.existingFiles) && { existingFiles: error.existingFiles }),
              ...(Number.isFinite(error.totalBytes) && { totalBytes: error.totalBytes }),
            });
          }
          throw error;
        }
      }
      if (path === '/api/settings') {
        if (req.method === 'GET') return json(res, 200, settings.read());
        if (req.method !== 'POST') throw new ReviewError('仅支持 GET/POST。', 405, 'METHOD_NOT_ALLOWED');
        assertCsrf(req);
        const body = (await readBody(req)) ?? {};
        if (body.lookupEnabled !== undefined && typeof body.lookupEnabled !== 'boolean') {
          throw new ReviewError('联网查询开关必须是布尔值。', 400, 'INVALID_SETTINGS');
        }
        if (body.noticeAcknowledged !== undefined && body.noticeAcknowledged !== true) {
          throw new ReviewError('通知确认参数无效。', 400, 'INVALID_SETTINGS');
        }
        const next = settings.set({
          ...(typeof body.lookupEnabled === 'boolean' && { lookupEnabled: body.lookupEnabled }),
          ...(body.noticeAcknowledged === true && { noticeAcknowledged: true }),
        });
        if (next.lookupEnabled) importMetadata.kick();
        return json(res, 200, { ok: true, ...next });
      }
      if (path === '/api/settings/mtool-location' && ['GET', 'POST'].includes(req.method)) {
        if (!desktop.capabilities.launchRelease || !mtoolLocation) throw apiError('本机 MTool 设置仅在 Windows 桌面模式中可用。', 403);
        if (req.method === 'GET') return json(res, 200, publicMtoolLocation(mtoolLocation.status()));
        assertCsrf(req);
        const body = await readBody(req);
        if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== 0) {
          throw apiError('请使用 Windows 目录选择器，不要从浏览器提交路径。', 400);
        }
        try { return json(res, 200, publicMtoolLocation(await mtoolLocation.choose())); }
        catch (error) {
          if (typeof error?.code === 'string' && error.code.startsWith('MTOOL_LOCATION_')) {
            throw new ReviewError(error.message, error.status, error.code);
          }
          throw error;
        }
      }
      if (req.method === 'GET' && path === '/api/release/mtool-launch') {
        const id = url.searchParams.get('id');
        return json(res, 200, desktop.probeMtoolLaunch(id && /^[1-9]\d*$/.test(id) ? Number(id) : NaN));
      }
      if (req.method === 'GET' && path === '/api/release-translation') {
        const releaseId = Number(url.searchParams.get('releaseId'));
        return json(res, 200, translationPlan(db, { releaseId }));
      }
      if (req.method === 'GET' && path === '/api/dlsite/lookup') {
        const query = url.searchParams.get('q') ?? '';
        return json(res, 200, await lookupDlsite(query));
      }
      if (req.method === 'GET' && path === '/api/series') return json(res, 200, { items: listSeries(db) });
      if (req.method === 'GET' && path === '/api/collections') return json(res, 200, { items: listCollections(db) });
      if (req.method === 'GET' && path === '/api/archive-drafts') return json(res, 200, { items: listDrafts(db) });
      if (req.method === 'GET' && path === '/api/duplicates') return json(res, 200, detectDuplicates(db));
      if (req.method === 'POST' && path === '/api/duplicates/ignore') {
        assertCsrf(req);
        return json(res, 200, ignoreDuplicateGroup(db, (await readBody(req)) ?? {}));
      }
      if (req.method === 'POST' && path === '/api/duplicates/restore') {
        assertCsrf(req);
        return json(res, 200, restoreDuplicateGroup(db, (await readBody(req)) ?? {}));
      }      if (req.method === 'POST' && path === '/api/duplicates/keep/preview') {
        assertCsrf(req);
        return json(res, 200, { ok: true, ...previewDuplicateKeep(db, await readBody(req)) });
      }
      if (req.method === 'POST' && path === '/api/duplicates/keep/commit') {
        assertCsrf(req);
        return json(res, 200, commitDuplicateKeep(db, await readBody(req)));
      }
      if (req.method === 'GET' && path === '/api/work-description') {
        return json(res, 200, await fetchWorkDescription(db, { workId: Number(url.searchParams.get('workId')) }));
      }
      if (req.method === 'POST' && path === '/api/work-description') {
        assertCsrf(req);
        const { workId } = await readBody(req);
        return json(res, 200, { ok: true, ...await fetchWorkDescription(db, { workId, refresh: true }) });
      }
      if (req.method === 'POST' && path === '/api/work-manual-fields') {
        assertCsrf(req);
        const body = (await readBody(req)) ?? {};
        const workId = Number(body.workId);
        if (!Number.isSafeInteger(workId) || workId <= 0) throw new ReviewError('作品编号无效。', 400, 'INVALID_WORK');
        if (body.confirm !== true) throw new ReviewError('需要确认后才会写入人工资料。', 409, 'CONFIRM_REQUIRED');
        const maker = typeof body.maker === 'string' ? body.maker.trim() : '';
        const releaseDate = typeof body.releaseDate === 'string' ? body.releaseDate.trim() : '';
        const titleCn = typeof body.titleCn === 'string' ? body.titleCn.trim() : '';
        const alias = typeof body.alias === 'string' ? body.alias.trim() : '';
        const description = typeof body.description === 'string' ? body.description.trim() : '';
        if (maker.length > 120) throw new ReviewError('制作方最多 120 个字符。', 400, 'INVALID_MAKER');
        if (titleCn.length > 200) throw new ReviewError('中文名最多 200 个字符。', 400, 'INVALID_TITLE_CN');
        if (alias.length > 500) throw new ReviewError('别名最多 500 个字符。', 400, 'INVALID_ALIAS');
        if (description.length > 4000) throw new ReviewError('简介最多 4000 个字符。', 400, 'INVALID_DESCRIPTION');
        if (releaseDate && !/^\d{4}-\d{2}-\d{2}$/u.test(releaseDate)) throw new ReviewError('发售日格式应为 YYYY-MM-DD。', 400, 'INVALID_RELEASE_DATE');
        const work = db.prepare('SELECT id,locked FROM work WHERE id=?').get(workId);
        if (!work) throw new ReviewError('作品不存在。', 404, 'WORK_NOT_FOUND');
        if (work.locked) throw new ReviewError('该作品资料已锁定，请先在游戏库解锁。', 409, 'WORK_LOCKED');
        db.prepare(`UPDATE work SET circle=?,release_date=?,title_cn_raw=?,alias=?,description=?,
          description_source=CASE WHEN ?<>'' THEN 'manual' ELSE description_source END,
          updated_at=datetime('now','localtime') WHERE id=?`)
          .run(maker || null, releaseDate || null, titleCn || null, alias || null, description || null,
            description, workId);
        markWorkMetadataReviewAppliedIfComplete(db, workId);
        touchMetadataReviewedAt(db);
        return json(res, 200, { ok: true, workId, maker, releaseDate, titleCn, alias, description });
      }
      if (req.method === 'GET' && path === '/api/launch-check') {
        const releaseId = Number(url.searchParams.get('releaseId'));
        return json(res, 200, checkLaunchEntries(db, { releaseId: Number.isSafeInteger(releaseId) && releaseId > 0 ? releaseId : null }));
      }
      if (req.method === 'POST' && path === '/api/release-launch/rescan') {
        assertCsrf(req);
        const body = (await readBody(req)) ?? {};
        return json(res, 200, { ok: true, ...rescanReleaseLaunch(db, { releaseId: body.releaseId, relPath: body.relPath }) });
      }
      if (req.method === 'POST' && path === '/api/folder-picker') {
        if (!pickFolder) throw new ReviewError('目录选择器仅在本机 Windows 桌面模式中可用。', 403, 'FOLDER_PICKER_DISABLED');
        assertCsrf(req);
        const body = await readBody(req);
        if (!body || Object.keys(body).length !== 1 || !isFolderPickerPurpose(body.purpose)) {
          throw new ReviewError('请选择游戏目录或库根目录。', 400, 'FOLDER_PICKER_INPUT');
        }
        if (folderPickerActive) throw new ReviewError('已有目录选择器打开，请完成当前选择。', 409, 'FOLDER_PICKER_BUSY');
        folderPickerActive = true;
        try {
          const picked = await pickFolder(body.purpose);
          return json(res, 200, { ok: true, path: await validateWindowsPickedFolder(picked) });
        } catch {
          throw new ReviewError('无法读取选择的文件夹。请在 Windows 桌面模式中选择本机盘符下的现有文件夹。', 422, 'FOLDER_PICKER_FAILED');
        } finally { folderPickerActive = false; }
      }
      if (path === '/api/metadata/import-batch' && ['GET', 'POST'].includes(req.method)) {
        try {
          if (req.method === 'GET') return json(res, 200, { csrf: token, ...importMetadata.batchView({
            releaseIds: url.searchParams.get('releaseIds'), before: url.searchParams.get('before'), query: url.searchParams.get('q'),
          }) });
          assertCsrf(req);
          return json(res, 200, { ok: true, ...importMetadata.batchAction((await readBody(req)) ?? {}) });
        } catch (error) {
          if (error?.code === 'INVALID_IMPORT_METADATA_BATCH') throw new ReviewError('请选择有效的入库版本，或刷新批次后重试。', 400, error.code);
          throw error;
        }
      }
      if (req.method === 'GET' && path === '/api/metadata/workbench') {
        const scope = url.searchParams.get('scope') ?? 'inbox';
        const bucket = url.searchParams.get('bucket') ?? '';
        const query = url.searchParams.get('q') ?? '';
        const limit = Number(url.searchParams.get('limit') ?? 100);
        const offset = Number(url.searchParams.get('offset') ?? 0);
        const recentMode = url.searchParams.get('recentMode') ?? 'batch';
        const recentDays = Number(url.searchParams.get('recentDays') ?? 14);
        if (!['inbox', 'enrich', 'manual', 'history', 'all', 'postponed', 'hidden', 'recent'].includes(scope)) {
          throw new ReviewError('资料中心范围无效。', 400, 'INVALID_WORKBENCH_SCOPE');
        }
        return json(res, 200, listMetadataWorkbench(db, { scope: scope === 'all' ? 'all' : scope, bucket, query, limit, offset,
          recentMode, recentDays }));
      }
      if (req.method === 'POST' && path === '/api/metadata/workbench/state') {
        assertCsrf(req);
        const body = (await readBody(req)) ?? {};
        const rawIds = Array.isArray(body.workIds) ? body.workIds : [body.workId];
        const workIds = [...new Set(rawIds.map((value) => Number(value))
          .filter((value) => Number.isSafeInteger(value) && value > 0))];
        if (!workIds.length || workIds.length > 500) throw new ReviewError('请选择 1–500 个作品。', 400, 'INVALID_WORK');
        if (body.confirm !== true) throw new ReviewError('需要确认后才会修改资料中心状态。', 409, 'CONFIRM_REQUIRED');
        if (!['hidden', 'postponed', 'restore'].includes(body.action)) throw new ReviewError('未知的资料状态操作。', 400, 'INVALID_ACTION');
        const marks = workIds.map(() => '?').join(',');
        const found = Number(db.prepare(`SELECT count(*) AS n FROM work WHERE id IN (${marks})`).get(...workIds).n);
        if (found !== workIds.length) throw new ReviewError('部分作品不存在或已删除，请刷新后重试。', 404, 'WORK_NOT_FOUND');
        if (body.action === 'hidden') {
          db.prepare(`UPDATE work SET metadata_hidden=1,metadata_hidden_at=datetime('now','localtime'),
            metadata_postponed=0,metadata_postponed_at=NULL,updated_at=datetime('now','localtime') WHERE id IN (${marks})`)
            .run(...workIds);
        } else if (body.action === 'postponed') {
          db.prepare(`UPDATE work SET metadata_postponed=1,metadata_postponed_at=datetime('now','localtime'),
            metadata_hidden=0,metadata_hidden_at=NULL,updated_at=datetime('now','localtime') WHERE id IN (${marks})`)
            .run(...workIds);
        } else {
          db.prepare(`UPDATE work SET metadata_hidden=0,metadata_hidden_at=NULL,metadata_postponed=0,
            metadata_postponed_at=NULL,updated_at=datetime('now','localtime') WHERE id IN (${marks})`)
            .run(...workIds);
        }
        touchMetadataReviewedAt(db);
        return json(res, 200, { ok: true, workIds, count: workIds.length, action: body.action });
      }      if (req.method === 'GET' && path === '/api/metadata/imports') {
        const before = url.searchParams.get('before');
        try { return json(res, 200, importMetadata.list(before === null ? null : /^\d+$/u.test(before) ? Number(before) : NaN)); }
        catch (error) {
          if (error.code === 'INVALID_IMPORT_METADATA_CURSOR') throw new ReviewError('入库审核页码无效。', 400, error.code);
          throw error;
        }
      }
      if (req.method === 'POST' && path === '/api/metadata/imports') {
        assertCsrf(req);
        try {
          const result = importMetadata.action((await readBody(req)) ?? {});
          touchMetadataReviewedAt(db);
          return json(res, 200, { ok: true, ...result });
        } catch (error) {
          const messages = {
            INVALID_IMPORT_METADATA_ACTION: '请选择并确认重试或跳过。',
            INVALID_SOURCE_POST_TITLE: '请提供一行原始资源帖的公开游戏标题（最多 500 字），不要粘贴路径或下载链接。',
            IMPORT_METADATA_SOURCE_POST_NOT_ALLOWED: '只有「无可信标题」的待审核版本可以补充原帖标题。请刷新列表。',
            IMPORT_METADATA_SEARCHING: '该版本正在搜索，请等本次搜索结束。',
            IMPORT_METADATA_UNAVAILABLE: '该入库审核已处理、已移入回收站或版本已变更。',
          };
          if (Object.hasOwn(messages, error?.code)) throw new ReviewError(messages[error.code], error.status, error.code);
          throw error;
        }
      }
      if (req.method === 'POST' && path === '/api/metadata/search') {
        assertCsrf(req);
        const { query, releaseId, mode, importReview } = (await readBody(req)) ?? {};
        try {
          if ((mode !== undefined || importReview === true) && mode !== 'auto' && mode !== 'manual') throw new ReviewError('无效的搜索方式。', 400, 'INVALID_SEARCH_MODE');
          if (importReview !== undefined && typeof importReview !== 'boolean') throw new ReviewError('无效的入库审核标记。', 400, 'INVALID_IMPORT_METADATA_FLAG');
          if (mode === 'auto' && releaseId == null) throw new ReviewError('自动匹配需要选定一个入库版本。', 400, 'INVALID_RELEASE');
          const work = metadataSelection.snapshot(releaseId);
          if (importReview) {
            const queued = importMetadata.get(releaseId);
            if (mode === 'auto') {
              if (query !== undefined && (typeof query !== 'string' || query.trim())) throw new ReviewError('自动匹配不接受搜索词。', 400, 'INVALID_SEARCH_QUERY');
              return json(res, 200, { ok: true, importStatus: queued.status, ...(queued.errorCode && { errorCode: queued.errorCode }),
                ...(queued.status === 'ready' ? metadataSelection.offer(releaseId, queued.result, work,
                  { fieldsOnly: true, importContext: queued.context })
                  : { candidates: [], terms: queued.result?.terms ?? [], sources: queued.result?.sources ?? [],
                     ...(queued.result?.titleSource === 'source-post' && { titleSource: 'source-post' }) }) });
            }
            const result = await importMetadata.manual({ query, releaseId });
            if (!work || !canApplyImportMetadata(db, releaseId, work.id, queued.context)) {
              throw new ReviewError('该入库审核已处理、已重试或版本已变更。', 409, 'IMPORT_METADATA_UNAVAILABLE');
            }
            return json(res, 200, { ok: true, importStatus: result.candidates.length ? 'ready' : 'no-match',
              ...metadataSelection.offer(releaseId, result, work, { fieldsOnly: true, importContext: queued.context }) });
          }
          const postRef = !importReview && mode === 'manual' ? singleResourcePostQuery(query) : null;
          if (postRef) {
            const info = await readPost(postRef.url);
            const terms = resourcePostSearchTerms(info);
            let discovery;
            try {
              discovery = terms.length
                ? await searchMetadata({ db, query: terms.join('\n'), releaseId, mode: 'manual' })
                : { ok: true, terms: [], sources: [], candidates: [] };
            } catch (error) {
              // A post whose public title yields no usable term still returns the fallback candidate.
              if (error?.code !== 'NO_PUBLIC_TITLE') throw error;
              discovery = { ok: true, terms: [], sources: [], candidates: [] };
            }
            const listed = Array.isArray(discovery.candidates) ? discovery.candidates : [];
            const postKey = matchTitleKey(info.title);
            const duplicated = listed.some((candidate) => [candidate.titleZh, candidate.titleJp, candidate.title]
              .some((value) => typeof value === 'string' && value && matchTitleKey(value) === postKey));
            const candidate = duplicated ? null : resourcePostCandidate(info, terms);
            const payload = { ...discovery, post: publicPostSummary(info),
              candidates: candidate ? [...listed, candidate] : listed };
            return json(res, 200, metadataSelection.offer(releaseId, payload, work, { fieldsOnly: true }));
          }
          const result = await searchMetadata({ db, query, releaseId, mode });
          return json(res, 200, metadataSelection.offer(releaseId, result, work, { fieldsOnly: mode !== undefined }));
        } catch (error) {
          const messages = {
            INVALID_SEARCH_QUERY: '请输入游戏名（最多 3 条，合计最多 500 字）或商店链接。',
            INVALID_RELEASE: '入库版本编号无效。', RELEASE_NOT_FOUND: '这个入库版本不存在或已移入回收站。',
            NO_PUBLIC_TITLE: mode === 'auto'
              ? '未从当前版本的游戏文件中读取到可用于联网的标题，也没有已核验的 DLsite 番号。'
              : '没有可用于联网的公开游戏名。请删掉路径、发布者备注或汉化组标记后重试。',
            SEARCH_BUSY: '已有一个联网搜索在进行，请稍候。',
            IMPORT_METADATA_UNAVAILABLE: '该入库审核已处理、已移入回收站或版本已变更。',
            RESOURCE_POST_URL: '请输入受支持的作品链接。',
            RESOURCE_POST_NOT_FOUND: '无法匿名读取这个资源帖：可能已删除、仅成员可见或需要登录。平台不会使用登录状态；可以改用标题、短标题或番号搜索。',
            RESOURCE_POST_LOGIN_REQUIRED: '这个资源帖需要登录或验证码才能查看。平台不会使用任何登录状态；可以改用标题、短标题或番号搜索。',
            RESOURCE_POST_RATE_LIMITED: '资源站暂时限制了访问频率，请稍后再试。',
            RESOURCE_POST_TOO_LARGE: '资源帖页面超过允许的大小，已停止读取。',
            RESOURCE_POST_TYPE: '资源帖返回的不是网页内容，已停止读取。',
            RESOURCE_POST_TIMEOUT: '读取资源帖超时，请稍后再试。',
            RESOURCE_POST_UNAVAILABLE: '资源站暂时不可用，请稍后再试。',
            RESOURCE_POST_REDIRECT: '资源帖发生了不受支持的重定向，已停止读取。',
            RESOURCE_POST_EMPTY: '资源帖没有可用的公开信息。',
          };
          if (Object.hasOwn(messages, error?.code)) {
            const mapped = new ReviewError(messages[error.code], error.status, error.code);
            // Auto-search failures may still know the planned query words; the panel prefills them.
            if (Array.isArray(error.plannedTerms)) mapped.plannedTerms = error.plannedTerms;
            throw mapped;
          }
          throw error;
        }
      }
      if (req.method === 'POST' && path === '/api/metadata/translate-description') {
        assertCsrf(req);
        return json(res, 200, { ok: true, ...await metadataSelection.translate(await readBody(req), metadataTranslator) });
      }
      if (req.method === 'POST' && path === '/api/metadata/apply-fields') {
        assertCsrf(req);
        const result = await metadataSelection.applyMetadata(await readBody(req));
        markWorkMetadataReviewAppliedIfComplete(db, result.workId);
        touchMetadataReviewedAt(db);
        return json(res, 200, { ok: true, ...result });
      }
      if (req.method === 'POST' && path === '/api/metadata/apply-description') {
        assertCsrf(req);
        return json(res, 200, { ok: true, ...metadataSelection.apply(await readBody(req)) });
      }
      if (req.method === 'GET' && path === '/api/metadata-plan') {
        return json(res, 200, metadataPlan(url.searchParams.get('type') ?? 'OTHER', url.searchParams.get('q') ?? ''));
      }
      if (req.method === 'GET' && path === '/api/metadata/vndb') {
        const query = (url.searchParams.get('q') ?? '').trim();
        if (!query) throw new ReviewError('需要 VNDB 检索关键词', 400, 'VNDB_QUERY');
        try { return json(res, 200, await vndbSource.search(query)); }
        catch (error) { throw new ReviewError(error?.message || 'VNDB 检索失败', error?.status || 502, error?.code || 'VNDB_LOOKUP'); }
      }
      if (req.method === 'GET' && path === '/api/metadata/2dfan') {
        const query = (url.searchParams.get('q') ?? '').trim();
        if (!query) throw new ReviewError('需要 2dfan 检索关键词', 400, 'TWOFAN_QUERY');
        try { return json(res, 200, await twofanSource.search(query)); }
        catch (error) { throw new ReviewError(error?.message || '2dfan 检索失败', error?.status || 502, error?.code || 'TWOFAN_LOOKUP'); }
      }
      if (req.method === 'GET' && path === '/api/dlsite/cover') {        let imageUrl = null;
        try { imageUrl = new URL(url.searchParams.get('url') ?? ''); } catch { /* invalid */ }
        if (!imageUrl || imageUrl.protocol !== 'https:' || imageUrl.hostname !== 'img.dlsite.jp' || imageUrl.username || imageUrl.password) {
          throw apiError('封面地址不在 img.dlsite.jp', 400);
        }
        let imageResponse;
        try { imageResponse = await fetch(imageUrl, { signal: AbortSignal.timeout(20_000) }); }
        catch { throw apiError('封面下载失败', 502); }
        if (!imageResponse.ok) throw apiError(`封面下载失败（HTTP ${imageResponse.status}）`, 502);
        const buffer = Buffer.from(await imageResponse.arrayBuffer());
        if (!buffer.length || buffer.length > 5 * 1024 * 1024) throw apiError('封面为空或超过 5MB', 502);
        res.writeHead(200, { 'Content-Type': imageResponse.headers.get('content-type') || 'image/jpeg', 'Cache-Control': 'private, max-age=3600' });
        res.end(buffer);
        return;
      }
      if (req.method === 'GET' && path === '/api/metadata/cover') {
        const imageUrl = url.searchParams.get('url') ?? '';
        const source = url.searchParams.get('source');
        const { mime, data } = source !== null
          ? await downloadMetadataCover(imageUrl, { source, fetchImpl: metadataCoverFetch })
          : await fetchMetadataCover(imageUrl).then(({ type, buffer }) => ({ mime: type, data: buffer }));
        res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': 'private, max-age=3600', 'X-Content-Type-Options': 'nosniff' });
        res.end(data);
        return;
      }
      if (req.method === 'GET' && path === '/api/health') {
        const report = applyHealthIgnores(db, healthReport(db));
        if (url.searchParams.get('format') === 'csv') {
          res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8' });
          res.end(healthCsv(report));
          return;
        }
        if (url.searchParams.get('format') === 'md') {
          res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8' });
          res.end(healthMarkdown(report));
          return;
        }
        return json(res, 200, report);
      }
      if (req.method === 'GET' && path === '/api/stats') {
        const stats = playStats(db);
        if (url.searchParams.get('format') === 'csv') {
          res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="play-stats.csv"' });
          res.end(playStatsCsv(stats));
          return;
        }
        return json(res, 200, stats);
      }
      if (req.method === 'GET' && path === '/api/export-jsonl') {
        const body = exportJsonl(db, { dbPath: dbPath ?? 'library.db' });
        res.writeHead(200, {
          'Content-Type': 'application/jsonl; charset=utf-8',
          'Content-Disposition': 'attachment; filename="library-export.jsonl"',
        });
        res.end(body);
        return;
      }
      if (req.method === 'POST' && path === '/api/backup') {
        const supplied = req.headers['x-csrf-token'];
        if (req.headers.origin !== origin || typeof supplied !== 'string' || !/^[0-9a-f]{64}$/.test(supplied)
          || !timingSafeEqual(Buffer.from(token), Buffer.from(supplied))) throw apiError('复核令牌无效，请从本地页面刷新后重试', 403);
        if (!dbPath) throw new ReviewError('当前服务未配置数据库路径，无法备份；请用 --db 启动本地服务', 503, 'BACKUP_UNAVAILABLE');
        const result = backupLibrary(dbPath);
        return json(res, 200, { ok: true, ...result });
      }
      if (req.method === 'POST' && path === '/api/work-cover') {
        assertCsrf(req);
        const workId = Number(url.searchParams.get('workId'));
        if (!Number.isSafeInteger(workId) || workId <= 0) throw apiError('作品编号无效');
        const type = (req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
        if (!['image/jpeg', 'image/png', 'image/webp'].includes(type)) throw apiError('封面必须是 JPEG/PNG/WebP', 415);
        const root = resolveCoverRoot(db, workId);
        if (!root) throw new ReviewError('该作品还没有已入库版本，无法保存封面', 409, 'COVER_NO_RELEASE');
        const data = await readBinary(req, 5 * 1024 * 1024 + 1024);
        const result = saveCover(db, { workId, libraryRoot: root, data });
        return json(res, 200, { ok: true, ...result });
      }
      if (req.method === 'POST' && path === '/api/work-cover/remove') {
        assertCsrf(req);
        const body = await readBody(req);
        const workId = body.workId;
        if (!Number.isSafeInteger(workId) || workId <= 0) throw apiError('作品编号无效');
        const root = resolveCoverRoot(db, workId);
        if (!root) throw new ReviewError('该作品还没有已入库版本，无法删除封面', 409, 'COVER_NO_RELEASE');
        return json(res, 200, { ok: true, ...removeCover(db, { workId, libraryRoot: root }) });
      }
      if (req.method === 'GET' && path === '/api/work-cover') {
        const workId = Number(url.searchParams.get('workId'));
        if (!Number.isSafeInteger(workId) || workId <= 0) throw apiError('作品编号无效');
        const root = resolveCoverRoot(db, workId);
        if (!root) throw new ReviewError('该作品还没有已入库版本，无法读取封面', 404, 'COVER_NO_RELEASE');
        const cover = readCover(db, { workId, libraryRoot: root });
        if (!cover) return json(res, 404, { error: '没有封面' });
        res.writeHead(200, { 'Content-Type': cover.mime, 'Content-Length': String(cover.size), 'Cache-Control': 'no-store' });
        createReadStream(cover.path).pipe(res);
        return;
      }
      if (req.method === 'GET' && path === '/api/save/plan-backup') {
        return json(res, 200, planSaveBackup(db, { releaseId: Number(url.searchParams.get('releaseId')) }));
      }
      if (req.method === 'POST' && path === '/api/save/backup') {
        assertCsrf(req);
        const body = await readBody(req);
        return json(res, 200, { ok: true, ...backupSaveLocations(db, { releaseId: body.releaseId }) });
      }
      if (req.method === 'GET' && path === '/api/save/plan-restore') {
        return json(res, 200, planRestore(db, { snapshotId: Number(url.searchParams.get('snapshotId')) }));
      }
      if (req.method === 'POST' && path === '/api/save/restore') {
        assertCsrf(req);
        const body = await readBody(req);
        return json(res, 200, { ok: true, ...restoreSave(db, body) });
      }
      if (req.method === 'GET' && path === '/api/save/packages') {
        return json(res, 200, { items: listSaveVaultPackages(db, { releaseId: Number(url.searchParams.get('releaseId')) }) });
      }
      if (req.method === 'GET' && path === '/api/save/conflicts') {
        return json(res, 200, listSaveConflicts(db));
      }
      if (req.method === 'POST' && path === '/api/save/export-package') {
        assertCsrf(req);
        const body = await readBody(req);
        return json(res, 200, { ok: true, ...await exportSaveVaultPackage(db, { releaseId: body.releaseId }) });
      }
      if (req.method === 'GET' && path === '/api/trash') return json(res, 200, { items: listTrash(db) });
      if (req.method === 'GET' && path === '/api/trash/reconcile') {
        try { return json(res, 200, reconcileTrash(db)); }
        catch (error) { throw new ReviewError(error?.message || '垃圾桶对账失败', 409, error?.code || 'TRASH_RECONCILE_FAILED'); }
      }
      if (req.method === 'GET' && path === '/api/trash/plan') {
        return json(res, 200, planTrashRelease(db, { releaseId: Number(url.searchParams.get('releaseId')) }));
      }
      if (req.method === 'POST' && path === '/api/trash') {
        assertCsrf(req);
        const body = await readBody(req);
        const plan = planTrashRelease(db, { releaseId: body.releaseId });
        return json(res, 200, { ok: true, plan, ...trashRelease(db, { releaseId: body.releaseId, reason: body.reason }) });
      }
      if (req.method === 'POST' && path === '/api/trash/restore') {
        assertCsrf(req);
        const body = await readBody(req);
        return json(res, 200, { ok: true, ...restoreTrash(db, { trashId: body.trashId }) });
      }
      if (req.method === 'POST' && path === '/api/trash/empty') {
        assertCsrf(req);
        const body = await readBody(req);
        if (body.confirm !== true) throw new ReviewError('彻底删除不可恢复，需要明确确认', 409, 'CONFIRM_REQUIRED');
        return json(res, 200, { ok: true, ...emptyTrash(db, { trashId: body.trashId }) });
      }
      if (req.method === 'POST' && path === '/api/trash/empty-all') {
        assertCsrf(req);
        const body = await readBody(req);
        if (body.confirm !== true) throw new ReviewError('彻底删除不可恢复，需要明确确认', 409, 'CONFIRM_REQUIRED');
        return json(res, 200, { ok: true, ...emptyAllTrash(db) });
      }
      if ((req.method === 'GET' || req.method === 'POST') && path === '/api/rename/plan') {
        if (req.method === 'POST') assertCsrf(req);
        const body = req.method === 'POST' ? await readBody(req) : {};
        const plan = planRenames(db, body.releaseIds ? { releaseIds: body.releaseIds } : {});
        try {
          const scan = readMtoolRecords({ gameLibPath });
          plan.mtool = { gameLibPath, fileCount: scan.fileCount, records: scan.records.length, errors: scan.errors.length };
          for (const entry of plan.entries ?? []) {
            entry.mtoolMatches = scan.records
              .filter((record) => record.libPath && canonPath(record.libPath) === canonPath(entry.oldPath))
              .map((record) => ({ file: record.file, libPath: record.libPath, gameExe: record.gameExe, title: record.title }));
          }
        } catch (error) {
          plan.mtoolError = error.message;
        }
        return json(res, 200, plan);
      }
      if (req.method === 'POST' && path === '/api/rename/execute') {
        assertCsrf(req);
        const body = await readBody(req);
        const dryRun = body.dryRun === true || body.confirm !== true;
        const result = executeRename(db, {
          releaseId: body.releaseId,
          gameLibPath: typeof body.gameLibPath === 'string' && body.gameLibPath ? body.gameLibPath : gameLibPath,
          dryRun, titleMode: body.titleMode,
        });
        return json(res, 200, { ok: true, ...result });
      }
      if (req.method === 'POST' && path === '/api/rename/rollback') {
        assertCsrf(req);
        const body = await readBody(req);
        if (body.confirm !== true) throw new ReviewError('回滚会移动真实目录，需要明确确认', 409, 'CONFIRM_REQUIRED');
        return json(res, 200, { ok: true, ...rollbackRename(db, { logId: body.logId }) });
      }
      if (req.method === 'GET' && path === '/api/flatten/plan') {
        return json(res, 200, planFlatten(db, { targetRoot: url.searchParams.get('targetRoot') ?? '' }));
      }
      if (req.method === 'POST' && path === '/api/flatten/execute') {
        assertCsrf(req);
        const body = await readBody(req);
        const dryRun = body.dryRun === true || body.confirm !== true;
        return json(res, 200, { ok: true, ...executeFlatten(db, {
          targetRoot: body.targetRoot,
          gameLibPath: typeof body.gameLibPath === 'string' && body.gameLibPath ? body.gameLibPath : gameLibPath,
          keepJunctions: body.keepJunctions !== false,
          dryRun, titleMode: body.titleMode,
        }) });
      }
      if (req.method === 'POST' && path === '/api/flatten/rollback') {
        assertCsrf(req);
        const body = await readBody(req);
        if (body.confirm !== true) throw new ReviewError('回滚会移动真实目录并删除 junction，需要明确确认', 409, 'CONFIRM_REQUIRED');
        return json(res, 200, { ok: true, ...rollbackFlatten(db, { batchId: body.batchId }) });
      }
      if (req.method === 'GET' && path === '/api/migrations') {
        return json(res, 200, { items: listMigrations(db, { limit: Number(url.searchParams.get('limit') ?? 100) }) });
      }
      if (req.method === 'GET' && path === '/api/operations/history') {
        return json(res, 200, { items: listOperations(db, { limit: Number(url.searchParams.get('limit') ?? 200) }) });
      }
      if (req.method === 'GET' && path === '/api/migration/summary') {
        return json(res, 200, { ok: true, ...migrationSummary(db) });
      }
      if (req.method === 'GET' && path === '/api/migration/coverage') {
        const source = Number(url.searchParams.get('sourceRootId'));
        const target = Number(url.searchParams.get('targetRootId'));
        return json(res, 200, { ok: true, ...libraryCoverage(db, {
          sourceRootId: Number.isSafeInteger(source) && source > 0 ? source : null,
          targetRootId: Number.isSafeInteger(target) && target > 0 ? target : null,
        }) });
      }
      if (req.method === 'POST' && path === '/api/transfer/preview') {
        assertCsrf(req);
        const body = await readBody(req);
        return json(res, 200, { ok: true, ...previewTransfer(db, {
          sourceReleaseIds: body.sourceReleaseIds, targetRootId: body.targetRootId, secret: transferSecret,
        }) });
      }
      if (req.method === 'POST' && path === '/api/transfer/execute') {
        assertCsrf(req);
        const body = await readBody(req);
        if (body.confirm !== true) throw new ReviewError('复制到其他库根需要明确确认', 409, 'CONFIRM_REQUIRED');
        if (typeof body.token !== 'string') throw new ReviewError('转移计划无效，请重新预览', 400, 'TRANSFER_PLAN_INVALID');
        const job = transferJobs.start(body.token);
        return json(res, 202, { ok: true, jobId: job.id, status: job.status });
      }
      if (req.method === 'GET' && path === '/api/transfer/job') {
        const job = transferJobs.get(url.searchParams.get('id'));
        if (!job) throw new ReviewError('转移任务不存在或已过期', 404, 'TRANSFER_JOB_NOT_FOUND');
        return json(res, 200, { ok: true, job });
      }
      if (req.method === 'POST' && path === '/api/transfer/clean-preview') {
        assertCsrf(req);
        return json(res, 200, { ok: true, ...previewCleanSource(db, await readBody(req)) });
      }
      if (req.method === 'POST' && path === '/api/transfer/clean') {
        assertCsrf(req);
        return json(res, 200, { ok: true, ...executeCleanSource(db, await readBody(req)) });
      }
      if (req.method === 'POST' && path === '/api/transfer/rollback') {
        assertCsrf(req);
        return json(res, 200, { ok: true, ...rollbackTransferBatch(db, await readBody(req)) });
      }
      if (req.method === 'GET' && path === '/api/catalog/preview') {
        return json(res, 200, { ok: true, ...previewCatalogImport(db, { rootId: Number(url.searchParams.get('rootId')) }) });
      }
      if (req.method === 'POST' && path === '/api/catalog/save') {
        assertCsrf(req);
        return json(res, 200, { ok: true, ...saveCatalog(db, { rootId: (await readBody(req))?.rootId }) });
      }
      if (req.method === 'POST' && path === '/api/catalog/restore') {
        assertCsrf(req);
        const body = await readBody(req);
        return json(res, 200, { ok: true, ...restoreCatalog(db, { rootId: body.rootId, confirm: body.confirm === true }) });
      }
      if (req.method === 'POST' && path === '/api/merge/preview') {
        assertCsrf(req);
        const body = await readBody(req);
        return json(res, 200, { ok: true, ...previewLibraryMerge(db, { sourcePath: body.sourcePath }) });
      }
      if (req.method === 'POST' && path === '/api/merge/execute') {
        assertCsrf(req);
        const body = await readBody(req);
        return json(res, 200, { ok: true, ...executeLibraryMerge(db, {
          sourcePath: body.sourcePath, decisions: body.decisions, dbPath, confirm: body.confirm === true,
        }) });
      }
      if (req.method === 'POST' && path === '/api/merge/undo') {
        assertCsrf(req);
        const body = await readBody(req);
        return json(res, 200, { ok: true, ...undoLibraryMerge(db, { mergeId: body.mergeId, confirm: body.confirm === true }) });
      }
      if (req.method === 'GET' && path === '/api/sync/status') {
        const rootId = Number(url.searchParams.get('rootId'));
        return json(res, 200, { ok: true, ...syncStatus(db, { rootId: Number.isSafeInteger(rootId) && rootId > 0 ? rootId : null }) });
      }
      if (req.method === 'GET' && path === '/api/sync/conflicts') {
        const rootId = Number(url.searchParams.get('rootId'));
        return json(res, 200, { ok: true, ...listSyncConflicts(db, { rootId: Number.isSafeInteger(rootId) && rootId > 0 ? rootId : null }) });
      }
      if (req.method === 'POST' && path === '/api/sync/preview') {
        assertCsrf(req);
        const body = await readBody(req);
        return json(res, 200, { ok: true, ...previewDeviceSync(db, { rootId: body.rootId, deviceName: body.deviceName }) });
      }
      if (req.method === 'POST' && path === '/api/sync/apply') {
        assertCsrf(req);
        const body = await readBody(req);
        return json(res, 200, { ok: true, ...applyDeviceSync(db, {
          rootId: body.rootId, deviceName: body.deviceName, confirm: body.confirm === true,
        }) });
      }
      if (req.method === 'POST' && path === '/api/sync/conflicts/resolve') {
        assertCsrf(req);
        const body = await readBody(req);
        return json(res, 200, { ok: true, ...resolveSyncConflict(db, {
          conflictId: body.conflictId, choice: body.choice, confirm: body.confirm === true,
        }) });
      }
      if (req.method === 'GET' && path === '/api/archive-status') {
        if (!dbPath) throw new ReviewError('当前服务没有数据库路径，无法做归档对账；请用 --db 启动', 503, 'ARCHIVE_STATUS_UNAVAILABLE');
        let report;
        try { report = archiveStatus(dbPath, { archivedPath }); }
        catch (error) { throw new ReviewError(error?.message || '归档对账失败', 409, error?.code || 'ARCHIVE_STATUS_FAILED'); }
        if (url.searchParams.get('format') === 'csv') {
          res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="archive-status.csv"' });
          res.end(archiveStatusCsv(report));
          return;
        }
        if (url.searchParams.get('summary') === '1') { const { rows, ...summary } = report; void rows; return json(res, 200, summary); }
        return json(res, 200, report);
      }
      if (req.method === 'GET' && path === '/api/archive-check') {
        try {
          return json(res, 200, checkArchived(archivedPath, url.searchParams.get('query') ?? ''));
        } catch (error) {
          throw new ReviewError(error?.message || '归档查询失败', 409, error?.code || 'ARCHIVE_QUERY_FAILED');
        }
      }
      if (req.method === 'GET' && path === '/api/reports') {
        const items = [...REPORT_FILES.keys()].map((name) => {
          const file = safeOutPath(name);
          const stat = file ? statOrNull(file) : null;
          return { name, exists: Boolean(stat), size: stat?.size ?? 0, mtime: stat ? stat.mtime.toISOString() : null };
        });
        return json(res, 200, { items });
      }
      if (req.method === 'GET' && path === '/api/report') {
        const name = url.searchParams.get('name') ?? '';
        const type = REPORT_FILES.get(name);
        const file = type ? safeOutPath(name) : null;
        const stat = file ? statOrNull(file) : null;
        if (!type || !stat) return json(res, 404, { error: '报告不存在' });
        res.writeHead(200, { 'Content-Type': type, 'Content-Length': String(stat.size), 'Cache-Control': 'no-store' });
        createReadStream(file).pipe(res);
        return;
      }
      if (req.method === 'GET' && path === '/api/report-image') {
        const name = url.searchParams.get('name') ?? '';
        if (!/^real-screen\/[A-Za-z0-9._-]+\.png$/.test(name)) return json(res, 404, { error: '图片不存在' });
        const file = safeOutPath(name);
        const stat = file ? statOrNull(file) : null;
        if (!stat) return json(res, 404, { error: '图片不存在' });
        res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': String(stat.size), 'Cache-Control': 'no-store' });
        createReadStream(file).pipe(res);
        return;
      }
      if (req.method === 'GET' && path === '/api/root-repair/plan') {
        try {
          return json(res, 200, planRootRepairFromDb(db, {
            rootId: Number(url.searchParams.get('rootId')),
            newPath: url.searchParams.get('newPath') ?? '',
          }));
        } catch (error) { throw new ReviewError(error?.message || '换盘计划失败', 409, error?.code || 'ROOT_REPAIR_FAILED'); }
      }
      if (req.method === 'POST' && path === '/api/root-repair/execute') {
        assertCsrf(req);
        const body = await readBody(req);
        if (body.confirm !== true) throw new ReviewError('修改库根路径需要明确确认', 409, 'CONFIRM_REQUIRED');
        try { return json(res, 200, { ok: true, ...executeRootRepair(db, { rootId: body.rootId, newPath: body.newPath }) }); }
        catch (error) { throw new ReviewError(error?.message || '换盘修复失败', 409, error?.code || 'ROOT_REPAIR_FAILED'); }
      }
      if (req.method === 'GET' && path === '/api/cover-migration/plan') {
        try { return json(res, 200, planCoverMigration(db)); }
        catch (error) { throw new ReviewError(error?.message || '封面迁移计划失败', 409, error?.code || 'COVER_MIGRATION_FAILED'); }
      }
      if (req.method === 'POST' && path === '/api/cover-migration/execute') {
        assertCsrf(req);
        const body = await readBody(req);
        if (body.confirm !== true) throw new ReviewError('迁移封面会写入库内 _封面 目录，需要明确确认', 409, 'CONFIRM_REQUIRED');
        try { return json(res, 200, { ok: true, ...migrateCovers(db, { dryRun: false, releaseIds: body.releaseIds }) }); }
        catch (error) { throw new ReviewError(error?.message || '封面迁移失败', 409, error?.code || 'COVER_MIGRATION_FAILED'); }
      }
      if (req.method === 'GET' && path === '/api/tags/builtin') {
        return json(res, 200, { builtin: BUILTIN_TAGS.map(([label]) => label), ...seedBuiltinTags(db, { dryRun: true }) });
      }
      if (req.method === 'POST' && path === '/api/tags/seed-builtin') {
        assertCsrf(req);
        const body = await readBody(req);
        if (body.confirm !== true) throw new ReviewError('补充内置标签会写入数据库，需要明确确认', 409, 'CONFIRM_REQUIRED');
        return json(res, 200, { ok: true, ...seedBuiltinTags(db, { dryRun: false }) });
      }
      if (req.method === 'GET' && path === '/api/versions/merge/plan') {
        const workIds = (url.searchParams.get('workIds') ?? '').split(',').map(Number);
        return json(res, 200, planMerge(db, { workIds, targetWorkId: Number(url.searchParams.get('targetWorkId')) }));
      }
      if (req.method === 'POST' && path === '/api/versions/merge') {
        assertCsrf(req);
        const body = await readBody(req);
        if (body.confirm !== true) throw new ReviewError('合并作品会改变版本归属，需要明确确认', 409, 'CONFIRM_REQUIRED');
        return json(res, 200, { ok: true, ...mergeWorks(db, { workIds: body.workIds, targetWorkId: body.targetWorkId }) });
      }
      if (req.method === 'GET' && path === '/api/versions/split/plan') {
        return json(res, 200, planSplit(db, { releaseId: Number(url.searchParams.get('releaseId')) }));
      }
      if (req.method === 'POST' && path === '/api/versions/split') {
        assertCsrf(req);
        const body = await readBody(req);
        if (body.confirm !== true) throw new ReviewError('拆分版本会新建作品并改变版本归属，需要明确确认', 409, 'CONFIRM_REQUIRED');
        return json(res, 200, { ok: true, ...splitRelease(db, body) });
      }
      if (req.method === 'GET' && path === '/api/data-quality') {
        const report = dataQuality(db);
        const format = url.searchParams.get('format');
        if (format === 'csv') {
          res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="data-quality.csv"' });
          res.end(dataQualityCsv(report));
          return;
        }
        if (format === 'md') {
          res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8' });
          res.end(dataQualityMarkdown(report));
          return;
        }
        return json(res, 200, report);
      }
      if (req.method === 'GET' && assets.has(path)) {
        const [file, type] = assets.get(path);
        // Older running servers also read assets from disk. Keep their UI from linking to an unavailable route.
        const contents = readFileSync(join(base, file));
        res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
        res.end(contents);
        return;
      }
      if (req.method === 'GET' && path === '/favicon.ico') { res.writeHead(204); res.end(); return; }
      if (req.method === 'POST' && (operations.has(path) || desktopRoutes.has(path) || path === '/api/dlsite/apply' || path === '/api/save/import-package' || path === '/api/archive-drafts/apply' || path === '/api/import/direct' || path === '/api/export/games' || path === '/api/scan/root' || path === '/api/health/ignore')) {
        const supplied = req.headers['x-csrf-token'];
        if (req.headers.origin !== origin || typeof supplied !== 'string' || !/^[0-9a-f]{64}$/.test(supplied)
          || !timingSafeEqual(Buffer.from(token), Buffer.from(supplied))) throw apiError('复核令牌无效，请从本地页面刷新后重试', 403);
        const body = await readBody(req);
        if (path === '/api/health/ignore') {
          const releaseId = Number(body?.releaseId);
          const code = String(body?.code ?? '').trim();
          if (!Number.isSafeInteger(releaseId) || releaseId <= 0 || !code) throw apiError('参数无效', 400);
          db.prepare('INSERT OR REPLACE INTO health_ignore(release_id,code,note) VALUES (?,?,?)')
            .run(releaseId, code, String(body?.note ?? '').slice(0, 500));
          return json(res, 200, { ok: true, releaseId, code });
        }
        if (path === '/api/scan/root') {
          const root = String(body?.root ?? '').trim();
          if (!/^[a-z]:[\\/]/i.test(root)) throw apiError('扫描库根需要盘符绝对路径。', 400);
          let report;
          try {
            report = scanLibrary(root, { size: false });
          } catch (error) {
            throw new ReviewError(error?.message || '扫描库根失败。', 422, error?.code || 'SCAN_ROOT_FAILED');
          }
          const games = report.items.filter((item) => item.structure !== 'collection');
          return json(res, 200, {
            ok: true,
            root,
            count: games.length,
            items: games.map((item) => ({ name: item.name, path: item.path, engineLabel: item.engineLabel, structure: item.structure })),
            errors: report.errors.slice(0, 20),
          });
        }
        if (path === '/api/import/direct') {
          if (body?.execute === true && body?.confirm !== true) throw apiError('直接导入需要确认', 409);
          let result;
          try {
            result = directImport(db, {
              root: body?.root, paths: body?.paths, contentType: body?.contentType,
              moveFiles: body?.moveFiles === true, execute: body?.execute === true, duplicateDecisions: body?.duplicateDecisions,
              sourcePostTitles: body?.sourcePostTitles, checkDuplicates: body?.checkDuplicates, deferMetadata: body?.deferMetadata,
            });
          } catch (error) {
            const messages = {
              INVALID_SOURCE_POST_TITLE: '请提供一行原始资源帖的公开游戏标题（最多 500 字），不要粘贴路径或下载链接。',
              INVALID_SOURCE_POST_TITLES: '原帖标题应对应本次所选的目录，每个目录最多一条。',
            };
            if (Object.hasOwn(messages, error?.code)) throw new ReviewError(messages[error.code], error.status, error.code);
            throw error;
          }
          const importMetadataReleaseIds = result.results.filter(entry => entry.status === 'imported').map(entry => entry.releaseId);
          if (importMetadataReleaseIds.length) recordImportBatch(db, importMetadataReleaseIds);
          if (importMetadataReleaseIds.length && body?.deferMetadata !== true) importMetadata.kick();
          return json(res, 200, { ok: true, ...result, importMetadataReleaseIds });
        }
        if (path === '/api/export/games') {
          if (body?.execute === true && body?.confirm !== true) throw apiError('导出游戏需要确认', 409);
          return json(res, 200, { ok: true, ...exportGames(db, {
            workIds: Array.isArray(body?.workIds) ? body.workIds.map(Number) : [],
            destination: body?.destination, execute: body?.execute === true,
          }) });
        }
        if (path === '/api/archive-drafts/apply') {
          if (body?.confirm !== true) throw apiError('应用归档草稿需要确认', 409);
          return json(res, 200, { ok: true, ...await applyDraftToWork(db, {
            draftId: Number(body.draftId), workId: Number(body.workId), applyCover: body.applyCover !== false,
          }) });
        }
        if (path === '/api/save/import-package') {
          if (body?.confirm !== true) throw apiError('导入迁移包需要确认', 409);
          if (typeof body.zipPath !== 'string' || !body.zipPath.trim()) throw apiError('需要迁移包 zip 路径', 400);
          const result = await importSaveVaultPackage(db, {
            zipPath: body.zipPath.trim(), releaseId: Number(body.releaseId),
          });
          return json(res, 200, { ok: true, imported: result.imported.length, targetReleaseId: result.release.releaseId });
        }
        if (path === '/api/dlsite/apply') {
          if (!body || body.confirm !== true) throw apiError('需要确认后才能写入 DLsite 元数据/封面', 409);
          const result = await applyDlsiteLookup(db, {
            workId: Number(body.workId), rj: String(body.rj ?? ''),
            covers: body.covers !== false, tags: body.tags !== false,
          });
          markWorkMetadataReviewAppliedIfComplete(db, Number(body.workId));
          touchMetadataReviewedAt(db);
          return json(res, 200, { ok: true, ...result });
        }
        if (desktopRoutes.has(path)) {
          const result = await desktop.run(desktopRoutes.get(path), body);
          return json(res, 200, { ok: true, ...result });
        }
        if (path === '/api/review-batch/preview') {
          return json(res, 200, { ok: true, ...previewBatch(db, body, { requireDuplicateReview: true }) });
        }
        if (path === '/api/review' || path === '/api/review-batch/commit') {
          const result = path === '/api/review'
            ? decideCandidate(db, body, { requireDuplicateReview: true })
            : commitBatch(db, body, { includeImportMetadataIds: true, requireDuplicateReview: true });
          const importMetadataReleaseIds = result.importMetadataReleaseIds ?? (result.releaseId ? [result.releaseId] : []);
          if (importMetadataReleaseIds.length) recordImportBatch(db, importMetadataReleaseIds);
          if (importMetadataReleaseIds.length) importMetadata.kick();
          return json(res, 200, { ok: true, ...result, importMetadataReleaseIds });
        }
        return json(res, 200, { ok: true, ...operations.get(path)(db, body) });
      }
      return json(res, 404, { error: '页面不存在' });
    } catch (error) {
      if (error instanceof ReviewError) {
        return json(res, error.status, { error: error.message, code: error.code,
          ...(Array.isArray(error.plannedTerms) && { plannedTerms: error.plannedTerms }),
          ...(error.workId && { workId: error.workId }) });
      }
      if (typeof error?.code === 'string' && error.code.startsWith('DLSITE_')) {
        return json(res, error.code === 'DLSITE_REGION_BLOCKED' ? 409 : 502,
          { error: error.message, code: error.code, hint: error.code === 'DLSITE_REGION_BLOCKED' ? '请切换到日本节点后重试。' : undefined });
      }
      logger.error(error);
      if (!res.headersSent) return json(res, 500, { error: '本地数据库或资源访问失败，请查看控制台。' });
      res.destroy();
    }
  });
  server.keepAliveTimeout = 3000;
  server.on('listening', () => importMetadata.start());
  server.once('close', () => { importMetadata.stop(); sessionTracker.dispose?.(); transferJobs.dispose?.(); });
  const assertCsrf = (req) => {
    const host = `127.0.0.1:${server.address()?.port}`;
    const supplied = req.headers['x-csrf-token'];
    if (req.headers.origin !== `http://${host}` || typeof supplied !== 'string' || !/^[0-9a-f]{64}$/.test(supplied)
      || !timingSafeEqual(Buffer.from(token), Buffer.from(supplied))) throw apiError('复核令牌无效，请从本地页面刷新后重试', 403);
  };
  return server;
}

async function main() {
  const { values } = parseArgs({ options: {
    db: { type: 'string' }, scan: { type: 'string' }, review: { type: 'string', multiple: true },
    'mtool-audit': { type: 'string' }, 'mtool-lib': { type: 'string' }, archive: { type: 'string' },
    'desktop-actions': { type: 'boolean' }, 'open-browser': { type: 'boolean' },
    port: { type: 'string' }, help: { type: 'boolean', short: 'h' }, 'import-only': { type: 'boolean' },
  } });
  if (values.help) {
    console.log('用法：node review-server.mjs [--db <独立.db>] [--scan <扫描JSON>] [--review <DLsite报告JSON> …] [--mtool-audit <对账JSON> | --mtool-lib <gameLib目录> [--archive <归档JSON>]] [--port 8647] [--import-only] [--desktop-actions [--open-browser]]');
    return;
  }
  if (values['open-browser'] && (!values['desktop-actions'] || values['import-only'] || process.platform !== 'win32')) throw new Error('--open-browser 需要 Windows 桌面服务模式');
  mkdirSync(APP_DATA, { recursive: true });
  const path = resolve(values.db ?? join(APP_DATA, 'library.db'));
  if (!/\.db$/i.test(path)) throw new Error('数据库需要独立的 .db 文件');
  const port = Number(values.port ?? 8647);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('端口无效');
  const readReport = (file) => {
    if (path.toLowerCase() === resolve(file).toLowerCase()) throw new Error('报告不能和数据库使用相同路径');
    return JSON.parse(readFileSync(resolve(file), 'utf8'));
  };
  if ((values['mtool-lib'] && (!values.scan || values['mtool-audit'])) || (values.archive && !values['mtool-lib'])) {
    throw new Error('--mtool-lib 需要 --scan，且不能同时使用 --mtool-audit；--archive 只用于 --mtool-lib');
  }
  const scanReport = values.scan ? readReport(values.scan) : null;
  const reviews = (values.review || []).map(readReport);
  const audit = values['mtool-audit'] ? readReport(values['mtool-audit']) : values['mtool-lib'] ? buildAudit({
    lib: resolve(values['mtool-lib']), archive: values.archive ? resolve(values.archive) : undefined,
    scan: resolve(values.scan), includeSeedMetadata: true, probeOnlyInsideRoot: true,
  }) : null;
  const db = openLibrary(path);
  try {
    if (scanReport) console.log('候选导入：', importScan(db, scanReport));
    for (const review of reviews) console.log('DLsite 复核结果关联：', importDlsite(db, review));
    if (audit) console.log('MTool 复核种子：', importMtoolAudit(db, audit));
    console.log('复核状态：', loadState(db).counts);
    if (values['import-only']) { db.close(); return; }
    const server = createReviewServer(db, { desktop: { enabled: values['desktop-actions'] === true }, dbPath: path, dataDir: APP_DATA });
    await new Promise((done, fail) => {
      server.once('error', fail);
      server.listen(port, '127.0.0.1', () => { server.removeListener('error', fail); done(); });
    });
    console.log(`游戏复核面板：http://127.0.0.1:${server.address().port}/`);
    console.log(`数据库：${path}（关闭：Ctrl+C）`);
    const close = () => server.close(() => db.close());
    process.once('SIGINT', close);
    process.once('SIGTERM', close);
    if (values['open-browser']) {
      try { await openPanelBrowser(server.address().port); }
      catch { console.warn('无法打开默认浏览器，请复制上方本地网址。'); }
    }
  } catch (error) { db.close(); throw error; }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
