import { highlightParts, indexRelease, matchRelease, pinyinInitials, searchWords } from './library-search.js';

const byId = (id) => document.getElementById(id);
const numberFormat = new Intl.NumberFormat('zh-CN');
const scoreFormat = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 3 });
const collator = new Intl.Collator('zh-CN', { numeric: true });
const NO_VALUE = 'unassigned';
const REVIEW_PAGE_SIZE = 10;
const REVIEW_BATCH_LIMIT = 25;
const LIBRARY_PAGE_SIZE = 20;
const STATE_LABEL = new Map([
  ['pending', '待复核'], ['accepted', '已接受'], ['skipped', '已跳过'], ['merged', '已合并']
]);
const CATEGORY_LABEL = new Map([
  ['', '未分类'], ['Translated', '汉化专区'], ['RPG_C', 'RPG_C'], ['Unity', 'Unity'],
  ['ACT', 'ACT'], ['GAL', 'GAL'], ['LaunchMethod-Unclassified', '启动方式未分类']
]);
const STRUCTURE_LABEL = new Map([['direct', '直放'], ['wrapped', '单层包装'], ['collection', '疑似合集']]);
const LOCAL_SOURCE_LABEL = new Map([['directory_name', '本地目录名'], ['local_file', '本地附带文件']]);
const DLSITE_LABEL = new Map([
  ['verified_id', '番号已校验'], ['proposed', '有建议番号'], ['review', '证据待核对'],
  ['no_match', '未找到可靠匹配'], ['skipped', '未检索'], ['error', '检索或校验异常']
]);
const MTOOL_LABEL = new Map([
  ['exact_executable', '入口路径精确匹配'], ['exact_directory', '仅目录匹配'],
  ['ambiguous', '合集或证据冲突'], ['rj_only', '仅 RJ 线索'], ['no_evidence', '无匹配证据'], ['stale_scan', '扫描证据过期']
]);
const EXECUTABLE_LABEL = new Map([
  ['file_exists', '文件存在'], ['missing', '入口缺失'], ['not_a_file', '入口不是文件'],
  ['inaccessible', '无法访问'], ['not_checked', '未检查'], ['unavailable', '未提供入口']
]);
const MTOOL_REASON = new Map([
  ['multiple_candidates', '关联多个候选'], ['path_rj_disagreement', '路径与 RJ 线索冲突'],
  ['multiple_rj_in_record', '同一记录有多个 RJ'], ['collection_not_work_identity', '疑似合集，不能据此判定同一作品'],
  ['inconsistent_candidate_paths', '记录的目录与入口路径不一致'], ['scan_changed', '当前候选与对账时的扫描记录不一致'],
  ['outside_scan_root', '入口在本次扫描根目录之外'], ['invalid_record', '记录内容无效'],
  ['missing_or_invalid_exe_path', '入口路径缺失或无效'], ['non_regular_gljson', '记录来源不是普通文件'],
  ['invalid_json', '记录格式无效'], ['read_failed', '无法读取记录']
]);
const COMPARE_TITLE = new Map([['exact', '标题一致'], ['similar', '标题相似']]);
const COMPARE_EXE = new Map([
  ['same_sha256', '入口 SHA-256 相同'], ['same_size', '入口大小相同（未证实内容相同）'],
  ['different_size', '入口大小不同'], ['unavailable', '无可用入口对比']
]);
const LAUNCH_KIND_LABEL = new Map([['exe', '程序'], ['cmd', '批处理'], ['lnk', '快捷方式']]);
const SAVE_KIND_LABEL = new Map([
  ['in_game', '游戏内'], ['localLow', 'LocalLow'], ['roaming', 'Roaming'], ['docs', '文档'], ['custom', '自定义']
]);
// 全CG存档目录：登记路径里带「全CG / CG存档」即视为已登记的全CG位置。
const FULLSAVE_PATH = /全\s*CG|CG\s*存档|全cg/i;
const RELEASE_STATUS_LABEL = new Map([
  ['unplayed', '待玩'], ['playing', '在玩'], ['cleared', '通关'], ['dropped', '弃坑'], ['fav', '收藏'], ['tidy', '待整理']
]);
const RELEASE_STATUS_OPTIONS = [...RELEASE_STATUS_LABEL];
const TAG_KIND_LABEL = new Map([['content', '内容'], ['meta', '元信息'], ['custom', '自定义']]);
const TAG_KIND_OPTIONS = [...TAG_KIND_LABEL];
const SEVERITY_LABEL = new Map([['error', '错误'], ['warning', '警告'], ['info', '提示']]);
const SEARCH_HISTORY_KEY = 'game-library.search-history.v1';
const RECENT_RELEASES_KEY = 'game-library.recent-releases.v1';
const TRASH_AGE_DISMISSED_KEY = 'game-library.trash-age-warning-dismissed.v1';
const TRASH_AGE_DAYS = 30;
const HISTORY_LIMIT = 10;
const COVER_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
const COVER_MAX_BYTES = 5 * 1024 * 1024;
const LOCALE_LABEL = new Map([
  ['none', '直接启动（不模拟区域）'], ['ja-JP', '日语区域（ja-JP）'], ['zh-CN', '简体中文区域（zh-CN）']
]);
const OP_LABEL = new Map([['rename', '改名'], ['flatten', '扁平化']]);
const RESTORE_REASON_LABEL = new Map([
  ['changed', '本地内容与仓库不同'], ['path-blocked', '目标路径被文件/链接挡住'],
  ['target-link', '目标是链接'], ['target-not-file', '目标不是普通文件']
]);
// 真实画面截图固定 6 个已知样本（与 real-screen-check.md 一致）；加载失败时退化为占位。
const REPORT_SHOTS = [
  ['1-rpgmaker_mz.png', '1 · RPG Maker MZ'],
  ['2-nwjs.png', '2 · NW.js'],
  ['3-unity.png', '3 · Unity'],
  ['4-kirikiri.png', '4 · Kirikiri'],
  ['5-wolf.png', '5 · Wolf'],
  ['6-renpy.png', '6 · Ren\'Py']
];
const ARCHIVE_STATE_LABEL = new Map([
  ['both', '库有+盘有'], ['libOnly', '库有+盘无'], ['diskOnly', '盘有+库无'], ['dbOnly', '仅平台库有']
]);
const ARCHIVE_ROW_LIMIT = 200;
const RECONCILE_ROW_LIMIT = 50;
const VIEW_TEXT = {
  home: ['我的游戏库', '首页', '浏览完整游戏封面，选中作品查看版本或启动游戏。'],
  metadata: ['我的游戏库', '新游戏资料审核', '新版本入库后自动查找资料。在这里核对来源、候选及要应用的字段。'],
  review: ['更多工具', '候选复核', '核对本地扫描结果，仅将确认的版本加入独立复核库。'],
  mtool: ['更多工具', 'MTool 对账', '仅查看对账证据，不启动游戏、不写入记录，也不自动合并。'],
  match: ['更多工具', 'DLsite 匹配', '处理批量自动匹配候选：应用前核对本地与 DLsite，应用/跳过均会留下记录。'],
  groups: ['我的游戏库', '系列 / 合集', '系列用于章节拆分作品，合集用于任意书架；两者不移动文件、不改变启动与存档。'],
  intake: ['更多工具', '归档预处理', '下载前先选类型和信息源；保存你确认的元数据，归档后再导入候选库。'],
  duplicates: ['入库与整理', '重复检测', '检测同名、相近标题和同一登记路径。查看结果不会更改任何版本。'],
  import: ['入库与整理', '导入 / 导出游戏', '导入已准备好的游戏目录；或把已入库游戏复制到目标文件夹，便于换机迁移。'],
  library: ['我的游戏库', '已入库', '按作品浏览封面和详情，也可切到列表查看与管理本地版本。'],
  stats: ['我的游戏库', '统计', '汇总已记录的启动会话，按作品、社团、年份与标签查看游玩时长。'],
  health: ['入库与整理', '健康检查', '只读检查已入库版本登记的目录、启动文件、翻译资源和存档位置。'],
  options: ['更多工具', '翻译状态选项', '管理翻译状态词表；选项可以排序、隐藏或替换。'],
  manage: ['入库与整理', '管理', '维护标签集、多个库根与本地备份；只改数据库记录，不移动文件。'],
  trash: ['更多工具', '垃圾桶', '查看移入垃圾桶的版本：可还原，彻底删除不可恢复；所有操作都先预览再确认。'],
  migrate: ['更多工具', '迁移', '统一目录命名与扁平化迁移；计划与 dry-run 预览只读，确认后才移动真实目录。'],
  reports: ['更多工具', '验收报告', '只读查看验收报告、真实画面截图与归档对账结果；不写入任何文件。']
};

const model = {
  state: null, view: 'home', busy: false, stale: false,
  reviewPage: 0, reviewId: null, reviewDrafts: new Map(), reviewOnPage: [],
  reviewSelection: new Set(), reviewPreview: null,
  mtoolPage: 0,
  libraryPage: 0, librarySelection: new Set(), libraryOnPage: [],
  libraryIndex: new Map(), libraryHits: new Map(), dictionary: null, keyboardResult: -1, releaseDetailItems: [],
  optionId: null, decision: null,
  importPreview: null, candidateDuplicateReview: null,
  importReviewId: null, importQueueBefore: null, importQueueRequest: 0,
  importQueueTimer: 0, importQueueSignature: null,
  matchPage: 0, matchLoaded: false, matchLoading: false, matchWorkbench: null,
  series: [], collections: [], releasesByWork: new Map(),
  groupEditor: null, groupMember: null, chapterSeriesId: null,
  homeScope: 'all', homePage: 0, homeSelectedKey: null, homeSelectedReleaseId: null,
  draftsLoaded: false, draftsLoading: false, drafts: [],
  duplicatesLoaded: false, duplicatesLoading: false, duplicates: null,
  health: null, healthLoaded: false, healthLoading: false, healthError: null,
  stats: null, statsLoaded: false, statsLoading: false, statsError: null,
  tagId: null, rootId: null,
  searchTimer: 0,
  coverState: new Map(), coverStamps: new Map(),
  trash: null, trashLoaded: false, trashLoading: false, trashError: null,
  renamePlan: null, renameLoaded: false, renameLoading: false, renameError: null,
  renameSelection: new Set(), renamePreview: null, renameResult: null,
  migrations: null, migrationsLoaded: false, migrationsLoading: false, migrationsError: null,
  flattenPlan: null, flattenLoaded: false, flattenLoading: false, flattenError: null,
  flattenPreview: null, flattenResult: null,
  releaseExtrasId: null, savePlan: null, saveRestorePlan: null, releaseGroup: null,
  reports: null, reportsLoaded: false, reportsLoading: false, reportsError: null,
  archiveSummary: null, archiveLoaded: false, archiveLoading: false, archiveUnavailable: false, archiveError: null,
  archiveRows: null, archiveRowsTotal: 0, archiveTruncated: false, archiveDetailLoading: false,
  rootRepairRootId: null, rootRepairPath: '', rootRepairPlan: null,
  rootRepairLoading: false, rootRepairError: null, rootRepairResult: null,
  coverMigrationPlan: null, coverMigrationLoading: false, coverMigrationError: null, coverMigrationResult: null,
  trashReconcile: null, trashReconcileLoading: false, trashReconcileError: null,
  archiveCheckQuery: '', archiveCheckResult: null, archiveCheckLoading: false, archiveCheckError: null
};

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function makeButton(text, className, onClick) {
  const button = el('button', className, text);
  button.type = 'button';
  if (onClick) button.addEventListener('click', onClick);
  return button;
}

function makeOption(value, label) {
  const option = el('option', '', label);
  option.value = value;
  return option;
}

function field(label, control) {
  const wrapper = el('label', 'field');
  wrapper.append(el('span', '', label), control);
  return wrapper;
}

function display(value, fallback = '未记录') {
  return typeof value === 'string' && value.trim() ? value : fallback;
}

function mapped(labels, value, fallback) {
  return labels.get(value) ?? display(value, fallback);
}

function launchFilesOf(item) {
  return Array.isArray(item?.launchFiles)
    ? item.launchFiles.filter((entry) => entry && typeof entry.relPath === 'string' && entry.relPath)
    : [];
}

function launchLabel(entry) {
  return `${mapped(LAUNCH_KIND_LABEL, entry.kind, '未知类型')} · ${entry.relPath}`;
}

function defaultLaunchRel(item, files) {
  const primary = typeof item.exe === 'string' && item.exe ? normalized(item.exe) : '';
  return files.find((entry) => primary && normalized(entry.relPath) === primary)?.relPath ?? files[0]?.relPath ?? null;
}

function count(value) {
  return numberFormat.format(value);
}

// 游玩时长按「小时 / 分钟」显示；不足一分钟单独说明，避免出现 0 分钟。
function formatDuration(value) {
  const total = Math.max(0, Math.round(Number(value) || 0));
  if (total <= 0) return '0 分钟';
  if (total < 60) return '不到 1 分钟';
  const minutes = Math.floor(total / 60);
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours && rest) return `${count(hours)} 小时 ${count(rest)} 分钟`;
  if (hours) return `${count(hours)} 小时`;
  return `${count(minutes)} 分钟`;
}

function formatTimestamp(value) {
  if (typeof value !== 'string' || !value) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString('zh-CN');
}

function tagKindName(kind) {
  return mapped(TAG_KIND_LABEL, kind, '自定义');
}

function playCountText(item) {
  return `${count(Number(item?.playCount) || 0)} 次`;
}

// ---------- 本地轻量记忆（搜索历史 / 最近浏览） ----------
function readStoredList(key) {
  try {
    const parsed = JSON.parse(localStorage.getItem(key) ?? '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeStoredList(key, entries) {
  try {
    localStorage.setItem(key, JSON.stringify(entries));
  } catch { /* 隐私模式或存储被禁用时忽略 */ }
}

function saveKindName(kind) {
  return mapped(SAVE_KIND_LABEL, kind, '自定义');
}

function releaseStatusName(status) {
  return mapped(RELEASE_STATUS_LABEL, status, '未记录');
}

function categoryName(value) {
  return mapped(CATEGORY_LABEL, value ?? '', '未分类');
}

function engineName(value) {
  if (value === 'collection') return '合集';
  if (!value || value === 'unknown') return '未知引擎';
  return value;
}

function candidateName(item) {
  return display(item.name, display(item.relPath, '未命名候选'));
}

function releaseName(item) {
  return display(item.displayName, display(item.relPath, '未命名条目'));
}

function coverName(item) {
  return display(item.titleCn, display(item.titleCnRaw, releaseName(item)));
}

function stateBadge(value) {
  const klass = STATE_LABEL.has(value) ? `badge ${value}` : 'badge';
  return el('span', klass, mapped(STATE_LABEL, value, '未知状态'));
}

function selectValues(select, entries, preferred, fallback) {
  const available = new Set(entries.map(([value]) => value));
  select.replaceChildren(...entries.map(([value, label]) => makeOption(value, label)));
  select.value = available.has(preferred) ? preferred : fallback;
}

// Facet selects (circle/year) are rebuilt only when the option set changes, so typing
// in the search box does not reset an open dropdown or the current selection.
function syncFacetSelect(id, entries, allLabel, selected) {
  const select = byId(id);
  const signature = entries.map(([value]) => value).join('\u0001');
  if (select.dataset.signature !== signature) {
    select.replaceChildren(makeOption('', allLabel), ...entries.map(([value, label]) => makeOption(value, label)));
    select.dataset.signature = signature;
  }
  select.value = entries.some(([value]) => value === selected) ? selected : '';
}

function categoryOptions(items) {
  const categories = [...new Set(items.map((item) => item.category ?? ''))];
  categories.sort((a, b) => collator.compare(categoryName(a), categoryName(b)));
  return [['', '全部分类'], ...categories.map((category) => [`c:${category}`, categoryName(category)])];
}

function optionsList(visibleOnly = false) {
  return model.state.options.filter((option) => !visibleOnly || option.visible)
    .sort((a, b) => a.sort - b.sort || a.id - b.id);
}

function assignmentOptions(excludedId) {
  return [[NO_VALUE, '未标注（空）'], ...optionsList(true)
    .filter((option) => option.id !== excludedId)
    .map((option) => [String(option.id), option.label])];
}

function assignment(value) {
  return value === NO_VALUE ? null : Number(value);
}

function matchesCategory(item, category) {
  return !category || category === `c:${item.category ?? ''}`;
}

function normalized(value) {
  return String(value ?? '').normalize('NFKC').toLocaleLowerCase('zh-CN').replace(/\\/g, '/');
}

function matchesQuery(values, words) {
  if (!words.length) return true;
  const haystack = values.map(normalized);
  return words.every((word) => haystack.some((value) => value.includes(word)));
}

function queryWords(id) {
  return normalized(byId(id).value).trim().split(/\s+/).filter(Boolean);
}

function addDetail(list, label, value, { path = false, wide = false } = {}) {
  const group = el('div', wide ? 'wide' : '');
  const content = el('dd');
  content.append(path ? el('bdi', 'path', display(value)) : el('bdi', '', display(value)));
  group.append(el('dt', '', label), content);
  list.append(group);
}

function showNotice(kind, message) {
  const notice = byId('notice');
  notice.textContent = message;
  notice.dataset.kind = kind;
  notice.hidden = false;
}

function clearNotice() {
  byId('notice').hidden = true;
  byId('notice').textContent = '';
}

function canWrite() {
  return Boolean(model.state) && !model.busy && !model.stale;
}

function updateControls() {
  const locked = !canWrite();
  byId('refresh').disabled = model.busy;
  byId('panels').setAttribute('aria-busy', String(model.busy));
  byId('option-save').disabled = locked;
  byId('option-delete').disabled = locked;
  const accept = byId('review-accept');
  const skip = byId('review-skip');
  if (accept) accept.disabled = locked || accept.dataset.blocked === 'true';
  if (skip) skip.disabled = locked;
  updateBatchControls();
  updateReviewBatchControls();
  updateDirectImportControls();
  document.querySelectorAll('.group-action').forEach((button) => { button.disabled = locked; });
  document.querySelectorAll('.manage-action').forEach((button) => { button.disabled = locked; });
  document.querySelectorAll('.metadata-write-action').forEach((button) => { button.disabled = locked || button.dataset.blocked === 'true'; });
  document.querySelectorAll('.favorite-write').forEach((button) => { button.disabled = locked; });
  document.querySelectorAll('.group-control').forEach((control) => {
    control.disabled = locked || control.dataset.blocked === 'true';
  });
  for (const id of ['work-name-input', 'work-name-save', 'release-status-select', 'release-status-save']) {
    const control = byId(id);
    if (control) control.disabled = locked;
  }
  document.querySelectorAll('.desktop-action').forEach((button) => {
    button.disabled = locked || button.dataset.blocked === 'true';
  });
  for (const id of ['tag-save', 'tag-label', 'tag-kind', 'root-save', 'root-label', 'backup-run', 'tag-seed-builtin']) {
    const control = byId(id);
    if (control) control.disabled = locked;
  }
  // 第三批磁盘/破坏性操作：统一用 .disk-action 跟随全局锁定，另由各视图设置 dataset.blocked。
  document.querySelectorAll('.disk-action').forEach((button) => {
    button.disabled = locked || button.dataset.blocked === 'true';
  });
  for (const id of ['release-cover-file', 'release-locale-select', 'release-locale-save', 'release-cover-upload']) {
    const control = byId(id);
    if (control) control.disabled = locked || control.dataset.blocked === 'true';
  }
  const rootPath = byId('root-path');
  if (rootPath) rootPath.disabled = locked || model.rootId != null;
  const rootBrowse = byId('root-browse');
  rootBrowse.hidden = model.rootId != null || model.state?.capabilities?.folderPicker !== true;
  rootBrowse.disabled = locked;
  updateFeatureControls();
}

// 第五批新增控件的可用性：GET 类按钮只受 busy/loading 影响，写操作同样受全局锁定约束。
function updateFeatureControls() {
  const locked = !canWrite();
  const set = (id, disabled) => {
    const node = byId(id);
    if (node) node.disabled = disabled;
  };
  set('root-repair-preview', model.busy || model.rootRepairLoading);
  set('root-repair-root', model.busy || model.rootRepairLoading);
  set('root-repair-path', model.busy || model.rootRepairLoading);
  set('root-repair-execute', locked || model.rootRepairLoading || !model.rootRepairPlan?.canApply);
  set('cover-migration-plan', model.busy || model.coverMigrationLoading);
  set('cover-migration-execute', locked || model.coverMigrationLoading
    || !(Number(model.coverMigrationPlan?.summary?.withCandidate) > 0));
  set('trash-reconcile-run', model.busy || model.trashReconcileLoading);
  const query = byId('archive-check-query');
  set('archive-check-submit', model.busy || model.archiveCheckLoading || !query?.value?.trim());
}

function setBusy(busy) {
  model.busy = busy;
  updateControls();
}

class RequestError extends Error {
  constructor(message, status, body) {
    super(message);
    this.status = status;
    this.code = body?.code;
    this.workId = body?.workId;
  }
}

async function request(path, payload, { statusOnly = false } = {}) {
  const headers = { Accept: 'application/json' };
  const params = { cache: 'no-store', credentials: 'same-origin', mode: 'same-origin', redirect: 'error', headers };
  if (payload !== undefined) {
    params.method = 'POST';
    headers['Content-Type'] = 'application/json';
    headers['X-CSRF-Token'] = model.state.csrf;
    params.body = JSON.stringify(payload);
  }
  let response;
  try {
    response = await fetch(path, params);
  } catch {
    throw new RequestError('无法连接到本地服务。', 0);
  }
  let body;
  try {
    body = await response.json();
  } catch {
    throw new RequestError(`本地服务返回了无法读取的响应（HTTP ${response.status}）。`, response.ok ? 0 : response.status);
  }
  if (!response.ok || (!statusOnly && payload !== undefined && body?.ok !== true)) {
    throw new RequestError(display(body?.error, `请求未成功（HTTP ${response.status}）。`), response.ok ? 0 : response.status, body);
  }
  return body;
}

async function loadState() {
  const data = await request('/api/state');
  if (typeof data?.csrf !== 'string' || !data.csrf || !Array.isArray(data.candidates) ||
      !Array.isArray(data.releases) || !Array.isArray(data.options) || !data.counts) {
    throw new RequestError('本地服务返回的数据结构不完整。', 0);
  }
  model.state = data;
  mtoolLaunchProbes.clear();
  model.series = asList(data.series);
  model.collections = asList(data.collections);
  model.releasesByWork = new Map();
  for (const item of data.releases) {
    if (!model.releasesByWork.has(item.workId)) model.releasesByWork.set(item.workId, []);
    model.releasesByWork.get(item.workId).push(item);
  }
  rebuildLibraryIndex();
  model.stale = false;
  syncLocalNotice();
  byId('desktop-mode').textContent = data.capabilities?.openRelease ? '桌面模式 · 可打开本地目录' : '仅管理记录';
  byId('import-metadata-batch-link').hidden = data.capabilities?.importMetadataBatch !== true;
}

async function refresh(manual = false) {
  if (model.busy) return;
  clearNotice();
  if (manual) showNotice('working', '正在刷新本地数据…');
  byId('loading-title').textContent = '正在读取本地数据…';
  setBusy(true);
  try {
    await loadState();
    if (manual) {
      model.coverState.clear();
      homeCoverRanks.clear();
      homeFirstCoverCheckDone = false;
    }
    renderAll();
    if (model.view === 'metadata') void loadImportMetadataQueue(model.importQueueBefore);
    if (model.healthLoaded || model.view === 'health') await loadHealth();
    if (model.statsLoaded || model.view === 'stats') await loadStats();
    if (model.trashLoaded || model.view === 'trash') await loadTrash();
    if (model.view === 'duplicates') await loadDuplicates();
    if (model.renameLoaded || model.view === 'migrate') {
      await loadRenamePlan();
      await loadMigrations();
    }
    if (manual) showNotice('success', '数据已刷新。');
  } catch (error) {
    model.stale = true;
    byId('loading-title').textContent = '无法读取本地数据';
    const recovery = model.state ? '当前显示上次读到的数据；请刷新后再保存。' : '请确认已启动本地服务，然后点击「刷新数据」。';
    showNotice('error', `${error.message} ${recovery}`);
  } finally {
    setBusy(false);
  }
}

async function mutate(path, payload, success, { onSaved, onError, notify = showNotice, keepBrowsePosition = false } = {}) {
  if (!canWrite()) return;
  notify('working', '正在保存…');
  setBusy(true);
  try {
    let response;
    try {
      response = await request(path, payload);
    } catch (error) {
      if (onError?.(error)) {
        clearNotice();
        return;
      }
      if (!error.status || error.status === 403 || error.status >= 500) {
        model.stale = true;
        notify('error', `${error.message} 本次保存结果尚未核对，请刷新后再操作。`);
      } else {
        notify('error', error.message);
      }
      return;
    }
    try {
      await loadState();
      onSaved?.(response);
      renderAll({ keepBrowsePosition });
      notify('success', success);
      if (response?.importMetadataReleaseIds?.length) handleImportedMetadata(response.importMetadataReleaseIds);
    } catch (error) {
      model.stale = true;
      notify('error', `${success} 未能重新读取数据，请点击「刷新数据」。${error.message}`);
    }
  } finally {
    setBusy(false);
  }
}

function viewFromLocation() {
  const url = new URL(location.href);
  const hash = url.hash.replace(/^#\/?(?:view-)?/u, '');
  const route = hash === 'main' ? url.searchParams.get('view') : hash || url.searchParams.get('view');
  if (['new-game-metadata', 'import-metadata', 'import-metadata-queue'].includes(route)) return 'metadata';
  return Object.hasOwn(VIEW_TEXT, route) ? route : 'home';
}

function setView(view, focus = true, updateUrl = true) {
  if (!Object.hasOwn(VIEW_TEXT, view)) return;
  const previous = model.view;
  if (updateUrl && (previous !== view || viewFromLocation() !== view)) {
    const url = new URL(location.href);
    url.searchParams.delete('view');
    url.hash = view === 'home' ? '' : view === 'metadata' ? 'new-game-metadata' : view;
    history.pushState(null, '', url);
  }
  if (previous === 'metadata' && view !== previous) {
    clearTimeout(model.importQueueTimer);
    model.importQueueRequest++;
  }
  model.view = view;
  byId('main').dataset.currentView = view;
  const [eyebrow, heading, description] = VIEW_TEXT[view];
  byId('page-eyebrow').textContent = eyebrow;
  byId('page-heading').textContent = heading;
  byId('command-view').textContent = heading;
  const toolbox = byId('nav-toolbox');
  if (toolbox.querySelector(`[data-view="${view}"]`)) toolbox.open = true;
  else if (matchMedia('(max-width: 740px)').matches) toolbox.open = false;
  byId('page-description').textContent = description;
  document.querySelectorAll('[data-view]').forEach((button) => {
    if (button.dataset.view === view) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  });
  Object.keys(VIEW_TEXT).forEach((key) => { byId(`view-${key}`).hidden = key !== view; });
  if (previous !== view && view === 'home' && model.state) renderHome();
  if (previous !== view && view === 'library' && model.state) renderLibrary();
  if (view === 'health' && !model.healthLoaded && !model.healthLoading) loadHealth();
  if (view === 'stats' && !model.statsLoaded && !model.statsLoading) loadStats();
  if (view === 'match' && !model.matchLoaded && !model.matchLoading) loadMatchWorkbench();
  if (view === 'intake' && !model.draftsLoaded && !model.draftsLoading) loadDrafts();
  if (view === 'duplicates' && (previous !== view || !model.duplicatesLoaded)) void loadDuplicates();
  if (view === 'import') renderImportForm();
  if (view === 'metadata' && previous !== view && model.state) void loadImportMetadataQueue(null);
  if (view === 'trash' && !model.trashLoaded && !model.trashLoading) loadTrash();
  if (view === 'migrate') {
    if (!model.renameLoaded && !model.renameLoading) loadRenamePlan();
    if (!model.migrationsLoaded && !model.migrationsLoading) loadMigrations();
  }
  if (view === 'reports') {
    if (!model.reportsLoaded && !model.reportsLoading) loadReports();
    if (!model.archiveLoaded && !model.archiveLoading && !model.archiveUnavailable) loadArchiveStatus();
  }
  if (focus) {
    byId('page-heading').focus({ preventScroll: true });
    byId('main').scrollIntoView({ block: 'start' });
  }
}

function renderEvidenceFilters() {
  const list = mtoolRows();
  const candidate = byId('review-mtool');
  const queue = byId('mtool-status');
  selectValues(candidate, [['', '不限 MTool 证据'], ['any', '有 MTool 证据'], ['none', '无关联证据'],
    ['anomaly', '有待核对的 MTool 证据'], ...MTOOL_LABEL], candidate.value, '');
  selectValues(queue, [['anomaly', '需核对'], ['', '全部记录'], ...MTOOL_LABEL,
    ...[...EXECUTABLE_LABEL].filter(([value]) => value !== 'file_exists').map(([value, text]) => [`exe:${value}`, `文件状态：${text}`])],
  queue.value, 'anomaly');
  byId('nav-mtool').hidden = !list.length;
  byId('nav-mtool').textContent = count(list.filter(isMtoolAnomaly).length);
}

function renderAll({ keepBrowsePosition = false } = {}) {
  byId('loading').hidden = true;
  byId('panels').hidden = false;
  for (const key of ['pending', 'accepted', 'skipped', 'merged', 'releases']) {
    const value = model.state.counts[key];
    byId(`count-${key}`).textContent = Number.isFinite(value) ? count(value) : '—';
  }
  const pending = model.state.counts.pending;
  byId('nav-pending').hidden = !Number.isFinite(pending);
  byId('nav-pending').textContent = Number.isFinite(pending) ? count(pending) : '';
  const reviewCategory = byId('review-category');
  const libraryCategory = byId('library-category');
  selectValues(reviewCategory, categoryOptions(model.state.candidates), reviewCategory.value, '');
  selectValues(libraryCategory, categoryOptions(model.state.releases), libraryCategory.value, '');
  renderEvidenceFilters();
  renderLibraryFilters();
  renderReview();
  renderMtool();
  renderLibrary({ keepCoverPosition: keepBrowsePosition });
  renderHome({ keepSelection: keepBrowsePosition });
  renderMatch();
  renderGroups();
  renderIntake();
  renderDuplicates();
  renderRecent();
  renderOptions();
  renderHealth();
  renderStats();
  renderManage();
  renderTrash();
  renderMigrate();
}

// ---------- 通用格式化 / 封面 ----------
function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value <= 0) return '0 B';
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  if (value < 1024 * 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)} MB`;
  return `${(value / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function coverUrl(workId) {
  const stamp = model.coverStamps.get(workId);
  return `/api/work-cover?workId=${encodeURIComponent(workId)}${stamp ? `&t=${stamp}` : ''}`;
}

function coverPlaceholderNode(text = '无封面') {
  return el('span', 'cover-placeholder', text);
}

// 缩略图：有封面时显示图片，加载失败或已知无封面时退化为占位，不阻塞列表渲染。
function coverThumb(workId, className = '') {
  const box = el('span', `cover-slot ${className}`.trim());
  box.dataset.workId = String(workId);
  if (model.coverState.get(workId) === 'missing') {
    box.dataset.coverState = 'missing';
    box.append(coverPlaceholderNode());
    return box;
  }
  const img = el('img', 'cover-image');
  img.alt = '';
  img.decoding = 'async';
  img.loading = 'lazy';
  img.src = coverUrl(workId);
  img.addEventListener('load', () => {
    model.coverState.set(workId, 'present');
    box.dataset.coverState = 'present';
  });
  img.addEventListener('error', () => {
    model.coverState.set(workId, 'missing');
    box.dataset.coverState = 'missing';
    img.remove();
    if (!box.querySelector('.cover-placeholder')) box.append(coverPlaceholderNode());
  });
  box.append(img);
  return box;
}

// 详情里的封面预览：使用与缩略图一致的状态缓存，但尺寸更大。
function coverPreviewNode(workId) {
  const box = el('span', 'cover-slot cover-preview');
  box.dataset.workId = String(workId);
  if (model.coverState.get(workId) === 'missing') {
    box.dataset.coverState = 'missing';
    box.append(coverPlaceholderNode('未设置封面'));
    return box;
  }
  const img = el('img', 'cover-image');
  img.alt = '作品封面预览';
  img.loading = 'eager';
  img.src = coverUrl(workId);
  img.addEventListener('load', () => {
    model.coverState.set(workId, 'present');
    box.dataset.coverState = 'present';
  });
  img.addEventListener('error', () => {
    model.coverState.set(workId, 'missing');
    box.dataset.coverState = 'missing';
    img.remove();
    if (!box.querySelector('.cover-placeholder')) box.append(coverPlaceholderNode('未设置封面'));
  });
  box.append(img);
  return box;
}

let diskFeedbackTimer = 0;
function diskFeedback(element, kind, message) {
  if (!element) return;
  element.hidden = !message;
  element.textContent = message;
  element.dataset.kind = kind;
  clearTimeout(diskFeedbackTimer);
  if (kind === 'success') {
    diskFeedbackTimer = setTimeout(() => {
      if (element.dataset.kind === 'success') element.hidden = true;
    }, 6000);
  }
}

function makePage(id, items, page, size) {
  const pages = Math.max(1, Math.ceil(items.length / size));
  page = Math.max(0, Math.min(page, pages - 1));
  const pager = byId(id);
  pager.hidden = !items.length || (id === 'home-pager' && pages === 1);
  for (const direction of ['first', 'prev', 'next', 'last']) {
    pager.querySelector(`[data-page="${direction}"]`).disabled = ['first', 'prev'].includes(direction) ? page === 0 : page + 1 === pages;
  }
  pager.querySelector('[data-page="label"]').textContent = `第 ${count(page + 1)} / ${count(pages)} 页`;
  pager.dataset.pages = String(pages);
  const jump = pager.querySelector('form');
  const input = jump.querySelector('input');
  jump.hidden = pages === 1;
  input.max = String(pages);
  input.value = String(page + 1);
  return [page, items.slice(page * size, (page + 1) * size)];
}

function wirePager(prefix, rerender, afterChange) {
  const pager = byId(`${prefix}-pager`);
  const key = `${prefix}Page`;
  const first = makeButton('首页', 'button secondary compact');
  first.dataset.page = 'first';
  const last = makeButton('尾页', 'button secondary compact');
  last.dataset.page = 'last';
  const jump = el('form', 'pager-jump');
  jump.noValidate = true;
  const input = el('input');
  input.type = 'number';
  input.min = '1';
  input.step = '1';
  input.required = true;
  input.setAttribute('aria-label', '页码');
  const go = el('button', 'button secondary compact', '跳转');
  go.type = 'submit';
  jump.append(input, go);
  pager.prepend(first);
  pager.append(last, jump);
  const navigate = (page, control) => {
    model[key] = page;
    rerender();
    if (afterChange) afterChange();
    else if (control.disabled) input.focus({ preventScroll: true });
  };
  pager.addEventListener('click', (event) => {
    const button = event.target.closest('button[data-page]');
    if (!button || button.disabled) return;
    const page = { first: 0, prev: model[key] - 1, next: model[key] + 1, last: Number(pager.dataset.pages) - 1 }[button.dataset.page];
    navigate(page, button);
  });
  jump.addEventListener('submit', (event) => {
    event.preventDefault();
    const page = input.valueAsNumber;
    if (Number.isSafeInteger(page) && page >= 1 && page <= Number(pager.dataset.pages)) navigate(page - 1, input);
    else if (!pager.hidden && !jump.hidden && input.getClientRects().length) input.reportValidity();
  });
}

function setResultCount(id, matched, total) {
  byId(id).textContent = `${count(matched)} / ${count(total)} 条`;
}

const REVIEW_FILTERS = ['review-query', 'review-state', 'review-category', 'review-mtool', 'review-similar'];
const asList = (value) => Array.isArray(value) ? value.filter((item) => item != null) : [];
const mtoolRows = () => asList(model.state.mtool);
const candidateMtool = (item) => asList(item.mtool);
const candidateSimilar = (item) => asList(item.similar);
const mtoolReasons = (record) => asList(record.reasons).map((reason) => mapped(MTOOL_REASON, reason, '')).filter(Boolean);

function isMtoolAnomaly(record) {
  return record.status !== 'exact_executable' || record.executableState !== 'file_exists' ||
    Boolean(record.archiveStatus && record.archiveStatus !== 'exact_executable') || mtoolReasons(record).length > 0;
}

function mtoolMatches(list, mode) {
  if (!mode) return true;
  if (mode === 'any') return list.length > 0;
  if (mode === 'none') return list.length === 0;
  return list.some((record) => mode === 'anomaly' ? isMtoolAnomaly(record) :
    mode.startsWith('exe:') ? record.executableState === mode.slice(4) : record.status === mode);
}

function similarMatches(list, mode) {
  if (!mode) return true;
  if (mode === 'any') return list.length > 0;
  if (mode === 'none') return list.length === 0;
  return list.some((item) => item.evidence?.title === mode || item.evidence?.exe === mode);
}

function reviewMatches() {
  const state = byId('review-state').value;
  const category = byId('review-category').value;
  const mtool = byId('review-mtool').value;
  const similar = byId('review-similar').value;
  const words = queryWords('review-query');
  return model.state.candidates.filter((item) => (!state || item.state === state) && matchesCategory(item, category) &&
    mtoolMatches(candidateMtool(item), mtool) && similarMatches(candidateSimilar(item), similar) &&
    matchesQuery([item.name, item.relPath, item.root, item.rj, item.dlsite?.rj, item.dlsite?.title, item.engine, categoryName(item.category),
      ...candidateMtool(item).flatMap((record) => [record.ref, record.title, record.exe])], words));
}

function renderReview() {
  const items = model.state.candidates;
  const matches = reviewMatches();
  const available = new Set(matches.filter((item) => item.state === 'pending').map((item) => item.id));
  for (const id of model.reviewSelection) if (!available.has(id)) model.reviewSelection.delete(id);
  [model.reviewPage, model.reviewOnPage] = makePage('review-pager', matches, model.reviewPage, REVIEW_PAGE_SIZE);
  if (!model.reviewOnPage.some((item) => item.id === model.reviewId)) {
    model.reviewId = model.reviewOnPage[0]?.id ?? null;
  }
  setResultCount('review-results', matches.length, items.length);
  byId('review-empty').hidden = matches.length !== 0;
  renderReviewRows();
  renderReviewDetail();
}

function resetReviewFilters() {
  for (const id of REVIEW_FILTERS) byId(id).value = '';
  model.reviewPage = 0;
}

function showCandidate(id) {
  let index = reviewMatches().findIndex((item) => item.id === id);
  if (index < 0) {
    resetReviewFilters();
    index = reviewMatches().findIndex((item) => item.id === id);
  }
  if (index < 0) return;
  model.reviewId = id;
  model.reviewPage = Math.floor(index / REVIEW_PAGE_SIZE);
  setView('review', false);
  renderReview();
  byId('review-detail').focus();
}

function renderReviewRows() {
  const rows = model.reviewOnPage.map((item) => {
    const li = el('li');
    const title = candidateName(item);
    const button = makeButton('', 'row-button', () => {
      model.reviewId = item.id;
      byId('review-rows').querySelector('[aria-current]')?.removeAttribute('aria-current');
      button.setAttribute('aria-current', 'true');
      renderReviewDetail();
      if (window.matchMedia('(max-width: 930px)').matches) byId('review-detail').focus();
    });
    button.setAttribute('aria-controls', 'review-detail');
    if (item.id === model.reviewId) button.setAttribute('aria-current', 'true');
    const meta = [categoryName(item.category), engineName(item.engine), item.relPath].filter(Boolean).join(' · ');
    button.append(el('bdi', 'row-title', title), el('bdi', 'row-meta', meta), stateBadge(item.state));
    const mtoolCount = candidateMtool(item).length;
    const similarCount = candidateSimilar(item).length;
    if (mtoolCount || similarCount) {
      const hints = [mtoolCount && `MTool ${count(mtoolCount)} 条`, similarCount && `相似提示 ${count(similarCount)} 条`].filter(Boolean);
      button.append(el('span', 'row-evidence', hints.join(' · ')));
    }
    li.append(button);
    if (item.state === 'pending') {
      const pick = el('label', 'review-batch-pick');
      const check = el('input');
      check.type = 'checkbox';
      check.dataset.candidate = String(item.id);
      check.setAttribute('aria-label', `批量勾选：${title}`);
      check.addEventListener('change', () => {
        if (check.checked && model.reviewSelection.size < REVIEW_BATCH_LIMIT) model.reviewSelection.add(item.id);
        else model.reviewSelection.delete(item.id);
        updateReviewBatchControls();
      });
      pick.append(check);
      li.append(pick);
    }
    return li;
  });
  byId('review-rows').replaceChildren(...rows);
  updateReviewBatchControls();
}

function supportsImportDuplicateReview() {
  return model.state?.capabilities?.importDuplicateReview === true;
}

const DUPLICATE_LEVELS = new Map([
  ['exact', '精确重复'], ['possible', '可能重复'], ['new-version', '同作品新版本']
]);
const DUPLICATE_REASONS = new Map([
  ['rj', 'RJ 番号一致'], ['title-exact', '标题一致'], ['title-similar', '标题相似'], ['path', '相对路径相同或同一目录']
]);
const DUPLICATE_PATH_NOTE = '此目录已经登记，不能再次导入；只能跳过该项或取消。';
const DUPLICATE_IMPORT_NOTE = '仍然导入会新建独立作品和版本，不合并、不绑定 RJ、不自动应用资料。';

function needsDuplicateChoice(row) {
  return Boolean(row.pathConflict || row.reviewRequired || asList(row.matches).length);
}

const DUPLICATE_CHOICE_LABEL = new Map([
  ['keep-existing', '保留库中版本（不导入此目录）'],
  ['keep-new', '保留新版本（回收旧版本登记）'],
  ['keep-separate', '两个都保留（独立登记）'],
  ['skip', '跳过此项'], ['import', '仍然导入'],
]);

function duplicateOptions(row) {
  return Array.isArray(row.choices) ? row.choices.filter((choice) => DUPLICATE_CHOICE_LABEL.has(choice)
    && (choice !== 'keep-new' || row.keepNew?.scopeKey)) : row.pathConflict ? ['skip'] : ['import', 'skip'];
}

function duplicateChoicesReady(rows, choices, getKey) {
  return rows.every((row) => typeof row.reviewKey === 'string' && row.reviewKey
    && duplicateOptions(row).includes(choices.get(getKey(row))));
}

function duplicateVersionStatus(match) {
  if (['trashed', 'trash', 'deleted'].includes(match.status)) return '垃圾桶';
  return RELEASE_STATUS_LABEL.get(match.status) ?? (match.status === 'active' ? '已入库' : display(match.status));
}

function duplicateMatchTitle(match) {
  return display(match.displayName, display(match.titleJp, `作品 #${match.workId}`));
}

function openDuplicateMatchDetails(match) {
  const dialog = byId('duplicate-match-dialog');
  if (dialog.open) return;
  const release = model.state?.releases.find((item) => item.id === match.releaseId);
  byId('duplicate-match-title').textContent = `${duplicateMatchTitle(match)} · 查重详情`;
  const fields = byId('duplicate-match-fields');
  fields.replaceChildren();
  addDetail(fields, '作品 / 版本', `#${match.workId} / ${match.releaseId == null ? '无已入库版本' : `#${match.releaseId}`}`);
  addDetail(fields, '版本状态', duplicateVersionStatus(match));
  addDetail(fields, '匹配级别', mapped(DUPLICATE_LEVELS, match.level, '待核对'));
  addDetail(fields, '日文原名', match.titleJp);
  addDetail(fields, 'RJ 番号', match.rj);
  addDetail(fields, '库根', match.root, { path: true, wide: true });
  addDetail(fields, '版本目录', match.relPath, { path: true, wide: true });
  addDetail(fields, '命中依据', asList(match.reasons).map((reason) => mapped(DUPLICATE_REASONS, reason)).join('、'));
  if (release) {
    addDetail(fields, '游戏引擎', engineName(release.engine));
    addDetail(fields, '启动文件', release.exeRel, { path: true, wide: true });
  }
  dialog.showModal();
}

function renderDuplicateMatches(row) {
  const block = el('div', 'duplicate-review-evidence');
  if (row.pathConflict) block.append(el('p', 'block-reason', DUPLICATE_PATH_NOTE));
  else if (row.reviewRequired && !asList(row.matches).length) block.append(el('p', 'help', '上次命中的版本已变化，当前没有查重命中；请重新选择。'));
  const list = el('ul', 'duplicate-review-list');
  for (const match of asList(row.matches)) {
    const card = el('li', 'duplicate-review-card');
    const head = el('div', 'duplicate-review-card-head');
    const badge = el('span', 'badge', mapped(DUPLICATE_LEVELS, match.level, '待核对'));
    badge.dataset.level = match.level;
    head.append(el('strong', '', duplicateMatchTitle(match)), badge);
    const reasons = asList(match.reasons).map((reason) => mapped(DUPLICATE_REASONS, reason));
    const detailLabel = match.releaseId == null ? '查看作品详情' : '查看版本详情';
    const matchRef = `作品 #${match.workId} · ${match.releaseId == null ? '无已入库版本' : `版本 #${match.releaseId}`}`;
    const detail = makeButton(detailLabel, 'button secondary compact', () => openDuplicateMatchDetails(match));
    detail.setAttribute('aria-label', `${detailLabel}：${duplicateMatchTitle(match)}，${matchRef}`);
    card.append(head, el('span', 'meta', matchRef),
      el('span', 'meta', `RJ：${display(match.rj, '未绑定')} · 版本状态：${duplicateVersionStatus(match)}`),
      el('span', 'meta', `日文原名：${display(match.titleJp)}`),
      el('bdi', 'path', `目录：${[match.root, match.relPath].filter(Boolean).join(' / ') || '未记录'}`),
      el('span', 'meta', `命中依据：${reasons.join('、') || '未记录'}`));
    if (match.level === 'new-version') card.append(el('span', 'meta', '仅凭命中依据提示，不代表已确认是同一作品。'));
    card.append(detail);
    list.append(card);
  }
  if (list.childElementCount) block.append(list);
  return block;
}

function renderDuplicateChoice(row, name, choices, key, onChange) {
  const fieldset = el('fieldset', 'duplicate-review-choice');
  const options = el('div', 'source-choice');
  for (const choice of duplicateOptions(row)) {
    const label = DUPLICATE_CHOICE_LABEL.get(choice);
    const input = el('input');
    input.type = 'radio';
    input.name = name;
    input.value = choice;
    input.checked = choices.get(key) === choice;
    input.addEventListener('change', () => {
      if (!input.checked) return;
      choices.set(key, choice);
      onChange();
    });
    const labelNode = el('label', 'check-row');
    labelNode.append(input, el('span', '', label));
    options.append(labelNode);
  }
  fieldset.append(el('legend', '', `处理「${display(row.name, row.path || `候选 #${row.id}`)}」`), options);
  if (row.keepNew) fieldset.append(el('p', 'help', `将回收旧版本 #${row.keepNew.releaseId} 的登记，不移动或删除游戏文件。保留作品与收藏；旧版本的历史和存档不会转到新版本。`));
  else if (row.keepNewBlockedReason) fieldset.append(el('p', 'help', row.keepNewBlockedReason));
  if (!row.reviewKey) fieldset.append(el('p', 'block-reason', '查重结果不完整，请重新预览。'));
  return fieldset;
}

function updateReviewBatchControls() {
  const total = model.reviewSelection.size;
  const locked = !canWrite();
  byId('review-batch-count').textContent = `已选 ${count(total)} / ${REVIEW_BATCH_LIMIT} 条`;
  byId('review-batch-action').disabled = locked;
  byId('review-batch-open').disabled = locked || !total || !byId('review-batch-action').value;
  byId('review-batch-clear').disabled = locked || !total;
  const preview = model.reviewPreview;
  byId('review-batch-commit').disabled = locked || !preview?.receipt ||
    !duplicateChoicesReady(preview.duplicateRows, preview.choices, (row) => row.id);
  byId('review-rows').querySelectorAll('input[data-candidate]').forEach((check) => {
    check.checked = model.reviewSelection.has(Number(check.dataset.candidate));
    check.disabled = locked || (total >= REVIEW_BATCH_LIMIT && !check.checked);
  });
}

async function previewReviewBatch(changed = false) {
  const ids = [...model.reviewSelection];
  const action = byId('review-batch-action').value;
  if (!canWrite() || !ids.length || !['accept', 'skip'].includes(action)) return;
  model.reviewPreview = null;
  clearNotice();
  showNotice('working', '正在核对所选候选…');
  setBusy(true);
  try {
    const result = await request('/api/review-batch/preview', { ids, action });
    if (!Array.isArray(result.rows) || result.rows.length !== ids.length) throw new RequestError('预览结果不完整。', 0);
    const byCandidate = new Map(model.state.candidates.map((c) => [c.id, c]));
    const receipt = result.canCommit && result.rows.every((row) => row.ok) && typeof result.receipt === 'string' ? result.receipt : null;
    const duplicateRows = action === 'accept' && supportsImportDuplicateReview() ? result.rows.filter((row) => row.ok && needsDuplicateChoice(row)) : [];
    const choices = new Map();
    model.reviewPreview = { ids, action, receipt, duplicateRows, choices };
    const title = action === 'accept' ? '按默认值确认入库' : '批量跳过';
    byId('review-batch-title').textContent = `${title} · ${count(ids.length)} 条`;
    const description = action === 'accept'
      ? '使用目录名作为显示名，不选 RJ，翻译状态未标注；仍然导入会新建独立作品，不合并、不自动应用资料。'
      : '把下列候选标为已跳过，不入库，不移动或删除目录。';
    byId('review-batch-close').textContent = duplicateRows.length ? '取消' : '返回';
    byId('review-batch-commit').textContent = duplicateRows.length ? '提交所选处理方式' : '确认提交整批';
    byId('review-batch-summary').textContent = [changed && '查重证据或候选已变化，上一次提交未写入。请重新核对。', description,
      duplicateRows.length && `有 ${count(duplicateRows.length)} 条命中查重，请逐条选择仍然导入或跳过。`,
      receipt ? '预览未写入。确认后将按选择提交；任一条发生变化会取消整批。' : '有条目未通过核对。请返回调整勾选或改为逐条复核，本批不会写入。'].filter(Boolean).join('\n');
    const rows = result.rows.map((row) => {
      const li = el('li');
      li.append(el('strong', '', display(row.name, `候选 #${row.id}`)), el('bdi', 'path', [row.root, row.relPath].filter(Boolean).join(' / ')));
      li.append(el('p', '', row.ok ? (action === 'accept' ? (row.pathConflict ? '目录冲突' : needsDuplicateChoice(row) ? '需要逐条确认' : '可入库 · 新建作品，翻译状态未标注') : '可跳过') : `无法处理：${display(row.error, '候选未通过核对')}`));
      if (duplicateRows.includes(row)) {
        li.append(renderDuplicateMatches(row), renderDuplicateChoice(row, `batch-duplicate-${row.id}`, choices, row.id, updateReviewBatchControls));
      }
      const c = byCandidate.get(row.id);
      if (action === 'accept' && c) {
        const rjs = [...new Set([c.rj, c.dlsite?.choice ? c.dlsite.rj : null].filter(Boolean))];
        if (rjs.length) li.append(el('p', '', `有 RJ 线索 ${rjs.join(' / ')}，批量入库不会使用。`));
        if (candidateSimilar(c).length) li.append(el('p', '', '有相似候选；不会合并。'));
      }
      return li;
    });
    byId('review-batch-rows').replaceChildren(...rows);
    clearNotice();
    byId('review-batch-dialog').showModal();
  } catch (error) {
    if (error.status === 403) model.stale = true;
    showNotice('error', error.message);
  } finally {
    setBusy(false);
  }
}

function mtoolRecord(record, showLinks = false) {
  const result = el('li', 'mtool-record');
  const heading = el(showLinks ? 'h3' : 'h4', 'record-title');
  heading.append(el('bdi', '', display(record.title, display(record.ref, '未命名记录'))));
  result.append(heading);
  const fields = el('dl', 'detail-fields');
  addDetail(fields, 'MTool 记录来源', record.ref, { path: true, wide: true });
  if (showLinks && record.root) addDetail(fields, '对照的扫描根目录', record.root, { path: true, wide: true });
  addDetail(fields, '记录入口（仅显示）', record.exe, { path: true, wide: true });
  addDetail(fields, '扫描对账', mapped(MTOOL_LABEL, record.status, '未记录'));
  addDetail(fields, '入口文件状态', mapped(EXECUTABLE_LABEL, record.executableState, '未记录'));
  addDetail(fields, '归档清单对账', mapped(MTOOL_LABEL, record.archiveStatus, '未记录'));
  const reasons = mtoolReasons(record);
  if (reasons.length) addDetail(fields, '待核对原因', reasons.join('；'), { wide: true });
  result.append(fields);
  const metadata = record.metadata;
  if (metadata) {
    const extra = el('dl', 'detail-fields');
    for (const [label, value] of [['原始标题', metadata.title], ['用户标题', metadata.titleUser],
      ['翻译标题', metadata.titleTrs], ['记录引擎', metadata.engine]]) {
      if (display(value, '')) addDetail(extra, label, value, { wide: label.endsWith('标题') });
    }
    if (extra.childElementCount) {
      const disclosure = el('details', 'mtool-metadata');
      disclosure.append(el('summary', 'muted', '查看来源元数据'), extra);
      result.append(disclosure);
    }
  }
  if (showLinks) {
    const ids = new Set(asList(record.candidateIds));
    const targets = model.state.candidates.filter((item) => ids.has(item.id));
    const links = el('div', 'candidate-links');
    if (!targets.length) links.append(el('p', 'muted', '无可查看的关联候选。'));
    for (const target of targets) {
      const button = makeButton(`查看候选：${candidateName(target)}`, 'button secondary compact candidate-jump', () => showCandidate(target.id));
      button.title = [target.root, target.relPath].filter(Boolean).join(' / ');
      links.append(button);
    }
    result.append(links);
  }
  return result;
}

function renderMtool() {
  const items = mtoolRows();
  const mode = byId('mtool-status').value;
  const words = queryWords('mtool-query');
  const matches = items.filter((record) => mtoolMatches([record], mode) && matchesQuery([
    record.ref, record.title, record.exe, record.root, record.metadata?.title, record.metadata?.titleTrs, record.metadata?.titleUser,
    record.metadata?.engine, record.status, record.executableState, mapped(MTOOL_LABEL, record.status, ''),
    mapped(EXECUTABLE_LABEL, record.executableState, ''), ...mtoolReasons(record)
  ], words));
  const page = makePage('mtool-pager', matches, model.mtoolPage, LIBRARY_PAGE_SIZE);
  model.mtoolPage = page[0];
  setResultCount('mtool-results', matches.length, items.length);
  byId('mtool-empty').hidden = matches.length > 0;
  byId('mtool-empty-title').textContent = items.length ? '没有符合条件的 MTool 记录' : '暂无 MTool 对账记录';
  byId('mtool-empty-message').textContent = items.length ? '可清除关键词或切换到「全部记录」。' : '本次复核未提供可显示的 MTool 对账结果。';
  byId('mtool-rows').replaceChildren(...page[1].map((record) => mtoolRecord(record, true)));
}

function candidateMtoolSection(item) {
  const section = el('section', 'evidence');
  section.append(el('h3', '', 'MTool 对账证据'));
  const evidence = candidateMtool(item);
  if (!evidence.length) section.append(el('p', 'muted', '没有关联的 MTool 对账证据。'));
  else {
    const list = el('ul', 'evidence-list');
    list.append(...evidence.map((record) => mtoolRecord(record)));
    section.append(list, el('p', 'help', '归档清单可能与 MTool 记录同源；一致不等于独立验证，也不会自动入库或合并。'));
  }
  return section;
}

function candidateSimilarSection(item) {
  const section = el('section', 'evidence');
  section.append(el('h3', '', '相似候选（仅供核对）'));
  const hints = candidateSimilar(item);
  if (!hints.length) section.append(el('p', 'muted', '没有相似候选提示。'));
  else {
    const list = el('ul', 'evidence-list');
    for (const hint of hints) {
      const entry = el('li', 'similar-record');
      const heading = el('h4', 'record-title');
      heading.append(el('bdi', '', display(hint.name, display(hint.relPath, '未命名候选'))));
      const fields = el('dl', 'detail-fields');
      addDetail(fields, '扫描根目录', hint.root, { path: true, wide: true });
      addDetail(fields, '相对目录', hint.relPath, { path: true, wide: true });
      addDetail(fields, '标题对比', mapped(COMPARE_TITLE, hint.evidence?.title, '未记录'));
      addDetail(fields, '入口对比', mapped(COMPARE_EXE, hint.evidence?.exe, '未记录'));
      if (Number.isFinite(hint.score)) addDetail(fields, '相似排序分（0–1）', scoreFormat.format(hint.score));
      entry.append(heading, fields);
      if (model.state.candidates.some((other) => other.id === hint.candidateId && other.id !== item.id)) {
        entry.append(makeButton('查看此候选', 'button secondary compact candidate-jump', () => showCandidate(hint.candidateId)));
      }
      list.append(entry);
    }
    section.append(list, el('p', 'help', '相似提示和入口哈希相同均不能证明是同一作品；不会因这些证据自动合并。'));
  }
  return section;
}

function infoGroup(title, build) {
  const section = el('section', 'info-block');
  section.append(el('h3', '', title));
  build(section);
  return section;
}

function infoEntry(...children) {
  const entry = el('li');
  entry.append(...children);
  return entry;
}

function saveLocationsGroup(entries, item) {
  return infoGroup('存档位置', (section) => {
    if (!entries.length) {
      section.append(el('p', 'muted info-empty', '未识别到'));
      return;
    }
    const canOpen = Boolean(model.state?.capabilities?.openSave);
    const list = el('ul', 'info-list');
    for (const entry of entries) {
      const external = entry.target === 'external' || entry.kind !== 'in_game';
      const line = infoEntry(
        el('span', 'badge kind', saveKindName(entry.kind)),
        el('bdi', 'path', display(entry.path, '未记录路径'))
      );
      if (external) line.append(el('span', 'badge external', '系统目录'));
      if (canOpen && item && Number.isSafeInteger(item.id)) {
        const button = makeButton('打开', 'button secondary compact desktop-action save-open',
          () => openSaveLocation(item, entry, button));
        button.dataset.kind = entry.kind;
        button.title = `打开${saveKindName(entry.kind)}存档目录`;
        button.setAttribute('aria-label', `打开${saveKindName(entry.kind)}存档目录：${display(entry.path, '未记录路径')}`);
        button.disabled = !canWrite();
        line.append(button);
      }
      list.append(line);
    }
    section.append(list);
  });
}

function candidateResourceSections(item) {
  const groups = el('div', 'info-groups');
  groups.append(saveLocationsGroup(asList(item.saveLocations), null));
  return groups;
}

function setReleaseFeedback(kind, message = '') {
  const node = byId('release-feedback');
  if (!node) return;
  if (!message) {
    node.hidden = true;
    node.textContent = '';
    delete node.dataset.kind;
    return;
  }
  node.textContent = message;
  node.dataset.kind = kind;
  node.hidden = false;
}

async function openSaveLocation(item, entry, button) {
  if (!canWrite() || !model.state?.capabilities?.openSave) return;
  if (button) button.disabled = true;
  clearNotice();
  setReleaseFeedback('working', '正在请求打开存档目录…');
  showNotice('working', '正在请求打开存档目录…');
  try {
    await request('/api/release/open-save', { id: item.id, kind: entry.kind });
    setReleaseFeedback('success', `已请求 Windows 打开${saveKindName(entry.kind)}存档目录。`);
    showNotice('success', '已请求 Windows 打开存档目录。');
  } catch (error) {
    const uncertain = !error.status ? ' 当前结果未知，请先查看窗口，不要直接重试。' : '';
    setReleaseFeedback('error', error.message + uncertain);
    showNotice('error', error.message + uncertain);
  } finally {
    if (button) button.disabled = !canWrite();
  }
}

function currentReleaseItem() {
  return model.releaseDetailItems.find((entry) => String(entry.id) === byId('release-version').value) ?? null;
}

function refreshReleaseDetailItems() {
  if (!model.state) return;
  const fresh = new Map(model.state.releases.map((release) => [release.id, release]));
  model.releaseDetailItems = model.releaseDetailItems.map((entry) => fresh.get(entry.id) ?? entry);
}

function renderReleaseInfo(item) {
  byId('release-info').replaceChildren(
    saveLocationsGroup(asList(item.saveLocations), item)
  );
  renderReleaseFullsave(item);
}

// 全CG存档目录：桌面模式可用 + 版本登记了全CG存档或存档路径带「全CG/CG存档」时才显示。
function fullsaveQualified(item) {
  if (!item) return false;
  if (Number(item.hasFullsave) === 1) return true;
  return asList(item.saveLocations).some((entry) =>
    FULLSAVE_PATH.test(display(entry.path, '')) || FULLSAVE_PATH.test(display(entry.kind, '')));
}

function renderReleaseFullsave(item) {
  const holder = byId('release-fullsave');
  if (!holder) return;
  const enabled = model.state?.capabilities?.openFullSave === true && fullsaveQualified(item);
  holder.hidden = !enabled;
  if (!enabled) {
    holder.replaceChildren();
    return;
  }
  const button = makeButton('打开全CG存档目录', 'button secondary compact desktop-action',
    () => openFullsaveLocation(item, button));
  button.id = 'release-open-fullsave';
  button.title = '让 Windows 打开该版本的全CG存档目录（只打开，不修改文件）';
  button.setAttribute('aria-label', '打开全CG存档目录');
  button.disabled = !canWrite();
  holder.replaceChildren(button);
}

async function openFullsaveLocation(item, button) {
  if (!canWrite() || model.state?.capabilities?.openFullSave !== true) return;
  if (button) button.disabled = true;
  clearNotice();
  setReleaseFeedback('working', '正在请求打开全CG存档目录…');
  showNotice('working', '正在请求打开全CG存档目录…');
  try {
    await request('/api/release/open-fullsave', { id: item.id });
    setReleaseFeedback('success', '已请求打开全CG存档目录。');
    showNotice('success', '已请求打开全CG存档目录。');
  } catch (error) {
    const uncertain = !error.status ? ' 当前结果未知，请先查看窗口，不要直接重试。' : '';
    setReleaseFeedback('error', error.message + uncertain);
    showNotice('error', error.message + uncertain);
  } finally {
    if (button) button.disabled = !canWrite();
  }
}

function renderReleaseTags(item) {
  const holder = byId('release-tags');
  if (!holder) return;
  const tags = asList(item?.tags);
  holder.replaceChildren(...tags.map((label) => el('span', 'tag-chip', label)));
  holder.toggleAttribute('data-empty', !tags.length);
}

const CONTENT_TYPE_OPTIONS = [['', '未分类'], ['RPG', 'RPG'], ['ADV', 'ADV / 文字冒险'], ['ACT', 'ACT'], ['SLG', 'SLG'], ['OTHER', '其他']];
const METADATA_SOURCES = {
  dlsite: ['DLsite', (q) => `https://www.dlsite.com/maniax/fsr/=/keyword/${encodeURIComponent(q)}`],
  vndb: ['VNDB', (q) => `https://vndb.org/v/all?q=${encodeURIComponent(q)}`],
  bangumi: ['Bangumi', (q) => `https://bgm.tv/subject_search/${encodeURIComponent(q)}?cat=4`],
  erogamescape: ['ErogameScape', (q) => `https://erogamescape.dyndns.org/~ap2/ero/toukei_kaiseki/search.php?word=${encodeURIComponent(q)}`],
  twofan: ['2dfan', (q) => `https://2dfan.com/search?q=${encodeURIComponent(q)}`],
  moegirl: ['萌娘百科', (q) => `https://zh.moegirl.org.cn/index.php?search=${encodeURIComponent(q)}`],
};
const METADATA_ROUTES = {
  RPG: ['dlsite', 'bangumi', 'vndb', 'erogamescape', 'twofan', 'moegirl'],
  ADV: ['vndb', 'twofan', 'dlsite', 'bangumi', 'moegirl'],
  ACT: ['dlsite', 'bangumi', 'vndb', 'twofan', 'moegirl'], SLG: ['dlsite', 'bangumi', 'vndb', 'twofan', 'moegirl'],
  OTHER: ['dlsite', 'bangumi', 'vndb', 'twofan', 'moegirl'],
};
function metadataLinks(type, query) {
  const keys = METADATA_ROUTES[type] ?? METADATA_ROUTES.OTHER;
  const holder = el('div', 'metadata-links');
  keys.forEach((key, index) => {
    const [label, build] = METADATA_SOURCES[key];
    const anchor = el('a', 'metadata-link', `${index + 1}. ${label}`);
    anchor.href = build(query || '');
    anchor.target = '_blank';
    anchor.rel = 'noreferrer';
    holder.append(anchor);
  });
  return holder;
}

function candidatePreprocessSection(item) {
  const section = el('section', 'preprocess');
  section.append(el('h3', '', '人工预处理'));
  section.append(el('p', 'help', '先选游戏类型；类型决定信息源检索优先级。RPG 优先 DLsite，ADV/GAL 优先 VNDB、2dfan。'));
  const type = el('select');
  type.id = 'candidate-game-type';
  selectValues(type, CONTENT_TYPE_OPTIONS, item.gameType ?? '', '');
  type.disabled = !canWrite();
  type.addEventListener('change', () => {
    mutate('/api/candidate-game-type', { candidateId: item.id, gameType: type.value }, '游戏类型已保存。', {
      onSaved: () => renderReviewDetail(),
    });
  });
  section.append(field('游戏类型', type));
  const query = candidateName(item);
  section.append(el('p', 'meta', `按类型检索：${CONTENT_TYPE_OPTIONS.find(([value]) => value === (item.gameType ?? ''))?.[1] ?? '未分类'}`));
  section.append(metadataLinks(item.gameType, query));

  const draftBox = el('div', 'preprocess-draft');
  draftBox.append(el('h5', '', '关联归档草稿'));
  if (!model.draftsLoaded) {
    draftBox.append(el('p', 'muted', '正在读取草稿…'));
    if (!model.draftsLoading) loadDrafts();
  } else {
    const drafts = model.drafts.filter((draft) => draft.selectedMetadata);
    if (!drafts.length) draftBox.append(el('p', 'muted', '还没有已选来源的草稿；可先去「归档预处理」创建。'));
    else {
      const select = el('select');
      select.id = 'candidate-draft-select';
      const name = candidateName(item).toLowerCase();
      const relPath = String(item.relPath ?? '').toLowerCase();
      const suggested = drafts.find((draft) => {
        const title = String(draft.title).toLowerCase();
        const localDir = String(draft.localPath ?? '').split(/[\\/]/).filter(Boolean).pop()?.toLowerCase() ?? '';
        return (name && (name.includes(title) || title.includes(name)))
          || (relPath && ((localDir && relPath.includes(localDir)) || relPath.includes(title)));
      });
      selectValues(select, [['', '不关联草稿'], ...drafts.map((draft) => [String(draft.id),
        `${draft.title} · ${draft.selectedSource}${draft.workId ? '（已关联作品）' : ''}`])],
      String(item.draftId ?? suggested?.id ?? ''), '');
      select.disabled = !canWrite();
      select.addEventListener('change', () => {
        mutate('/api/candidate-draft', { candidateId: item.id, draftId: select.value || null }, '归档草稿关联已保存。', {
          onSaved: () => renderReviewDetail(),
        });
      });
      draftBox.append(field('归档草稿', select));
      draftBox.append(el('p', 'help', '入库时会自动关联该草稿；元数据可在入库后的游戏详情里一键应用。'));
    }
  }
  section.append(draftBox);
  return section;
}

function renderReleaseFlags(item) {
  const holder = byId('release-flags');
  if (!holder) return;
  const rating = el('select');
  rating.id = 'release-rating';
  selectValues(rating, [['', '未评分'], ['1', '★ 1'], ['2', '★ 2'], ['3', '★ 3'], ['4', '★ 4'], ['5', '★ 5']],
    item.rating == null ? '' : String(item.rating), '');
  rating.disabled = !canWrite();
  rating.addEventListener('change', () => {
    mutate('/api/work-flags', { workId: item.workId, rating: rating.value === '' ? null : Number(rating.value) }, '评分已保存。', {
      onSaved: () => { if (byId('release-dialog').open) renderReleaseDetails(); },
    });
  });
  holder.replaceChildren(field('评分', rating), el('span', 'muted', `手动顺序：${item.manualOrder || '未设置'}`));
  const type = el('select');
  type.id = 'work-content-type';
  selectValues(type, CONTENT_TYPE_OPTIONS, item.contentType ?? '', '');
  type.disabled = !canWrite();
  type.addEventListener('change', () => {
    mutate('/api/work-content-type', { workId: item.workId, contentType: type.value }, '游戏类型已保存。', {
      onSaved: () => { if (byId('release-dialog').open) renderReleaseDetails(); },
    });
  });
  holder.append(field('游戏类型', type));
}

function renderReleaseEdit(item) {
  const editable = canWrite();
  byId('release-edit-note').textContent = `作品 #${item.workId} · 版本 #${item.id}；修改只写入数据库并记录编辑历史，不移动文件。`;
  const input = byId('work-name-input');
  input.value = display(item.displayName, '');
  input.setCustomValidity('');
  input.disabled = !editable;
  byId('work-name-save').disabled = !editable;
  const status = byId('release-status-select');
  selectValues(status, RELEASE_STATUS_OPTIONS, item.status ?? 'unplayed', 'unplayed');
  status.disabled = !editable;
  byId('release-status-save').disabled = !editable;
}

function renderReviewDetail() {
  const content = byId('detail-content');
  const item = model.reviewOnPage.find((candidate) => candidate.id === model.reviewId);
  if (!item) {
    const empty = el('div', 'empty');
    empty.append(el('strong', '', '暂无可显示的候选详情'));
    content.replaceChildren(empty);
    return;
  }
  const titleRow = el('div', 'detail-heading');
  const title = el('h3');
  title.append(el('bdi', '', candidateName(item)));
  titleRow.append(title, stateBadge(item.state));
  const fields = el('dl', 'detail-fields');
  addDetail(fields, '分类', categoryName(item.category));
  addDetail(fields, '引擎', engineName(item.engine));
  addDetail(fields, '目录结构', mapped(STRUCTURE_LABEL, item.structure, '未知结构'));
  addDetail(fields, '启动文件（仅显示）', item.exe, { path: true });
  addDetail(fields, '扫描根目录', item.root, { path: true, wide: true });
  addDetail(fields, '相对目录', item.relPath, { path: true, wide: true });
  addDetail(fields, '本地 RJ 线索', display(item.rj, '没有本地号码'));
  addDetail(fields, '本地线索来源', mapped(LOCAL_SOURCE_LABEL, item.rjSource, '无'));
  addDetail(fields, '扫描翻译建议（非入库值）', display(item.tsSuggest, '无建议'));
  addDetail(fields, '翻译建议依据', display(item.tsWhy, '未提供'));

  const evidence = el('section', 'evidence');
  evidence.append(el('h3', '', 'DLsite 回捞证据'));
  const dl = item.dlsite;
  if (dl) {
    const listing = el('dl', 'detail-fields');
    addDetail(listing, '检索状态', mapped(DLSITE_LABEL, dl.status, '状态未记载'));
    addDetail(listing, 'DLsite 番号线索', display(dl.rj, '无展示番号'));
    addDetail(listing, 'DLsite 标题', display(dl.title, '未取得标题'), { wide: true });
    addDetail(listing, '回捞依据', display(dl.reason, '未提供回捞说明'), { wide: true });
    evidence.append(listing);
    if (dl.choice !== true && dl.rj) evidence.append(el('p', 'help', '该番号仅作线索，不可作为 DLsite 来源入库。'));
  } else {
    evidence.append(el('p', 'muted', '没有导入此候选的 DLsite 回捞记录。'));
  }
  content.replaceChildren(titleRow, candidatePreprocessSection(item), fields, candidateResourceSections(item), evidence,
    candidateMtoolSection(item), candidateSimilarSection(item));
  if (item.state !== 'pending') {
    const readOnly = item.state === 'skipped' ? '此候选已跳过，只能查看扫描证据。' : '此候选已处理，只能查看扫描证据。实际入库记录请到已入库查看。';
    content.append(el('p', 'muted read-only', readOnly));
    return;
  }
  if (item.acceptable === false) {
    content.append(el('p', 'block-reason', `暂不能入库：${display(item.acceptReason, '没有足够的作品证据。')}`));
  }
  content.append(makeReviewForm(item));
  updateControls();
}

function makeReviewForm(item) {
  const draft = model.reviewDrafts.get(item.id) ?? { displayName: '', rjChoice: 'none', rjEvidence: null, ts: NO_VALUE };
  model.reviewDrafts.set(item.id, draft);
  const form = el('form', 'review-form');
  const acceptanceBlocked = item.acceptable === false;
  const launches = launchFilesOf(item);
  if (launches.length && !launches.some((entry) => entry.relPath === draft.launchRel)) {
    draft.launchRel = defaultLaunchRel(item, launches);
  }
  const nameInput = el('input');
  nameInput.id = 'review-name';
  nameInput.type = 'text';
  nameInput.maxLength = 200;
  nameInput.disabled = acceptanceBlocked;
  nameInput.placeholder = candidateName(item);
  nameInput.value = draft.displayName;
  nameInput.addEventListener('input', () => { draft.displayName = nameInput.value; });
  const nameHelp = el('p', 'help', '留空时，采用 DLsite 来源会优先使用其作品名；其它情况沿用目录名。');
  nameHelp.id = 'review-name-help';
  nameInput.setAttribute('aria-describedby', nameHelp.id);
  const nameGroup = el('div');
  nameGroup.append(field('入库显示名称（可选）', nameInput), nameHelp);
  form.append(nameGroup);

  const source = el('fieldset');
  const choices = el('div', 'source-choice');
  const validRj = (value) => typeof value === 'string' && /^RJ\d{6,8}$/i.test(value);
  const rjChoices = [
    ['none', '不填 RJ', true],
    ['local', `采用本地${item.rj ? `：${item.rj}` : '线索'}`, validRj(item.rj)],
    ['dlsite', `采用 DLsite${item.dlsite?.rj ? `：${item.dlsite.rj}` : ' 证据'}`, item.dlsite?.choice === true && validRj(item.dlsite.rj)]
  ];
  const evidenceKeys = {
    none: null,
    local: JSON.stringify([item.rj, item.rjSource]),
    dlsite: JSON.stringify([item.dlsite?.rj, item.dlsite?.title, item.dlsite?.status, item.dlsite?.reason])
  };
  if (!rjChoices.some(([value, , available]) => available && value === draft.rjChoice) ||
      draft.rjEvidence !== evidenceKeys[draft.rjChoice]) {
    draft.rjChoice = 'none';
    draft.rjEvidence = null;
  }
  source.disabled = acceptanceBlocked;
  for (const [value, label, available] of rjChoices) {
    const input = el('input');
    input.type = 'radio';
    input.name = 'rj-source';
    input.value = value;
    input.disabled = !available;
    input.checked = draft.rjChoice === value;
    input.addEventListener('change', () => {
      if (input.checked) {
        draft.rjChoice = value;
        draft.rjEvidence = evidenceKeys[value];
      }
    });
    const choice = el('label', 'check-row');
    choice.append(input, el('bdi', '', label));
    choices.append(choice);
  }
  source.append(el('legend', '', '入库 RJ 来源'), choices, el('p', 'help', '默认不填。仅在确认番号与该版本对应后，再选用具体来源。'));
  form.append(source);

  const status = el('select');
  status.disabled = acceptanceBlocked;
  selectValues(status, assignmentOptions(), draft.ts, NO_VALUE);
  draft.ts = status.value;
  status.addEventListener('change', () => { draft.ts = status.value; });
  form.append(field('入库翻译状态', status));

  let launchSelect = null;
  if (launches.length) {
    launchSelect = el('select');
    launchSelect.id = 'review-launch';
    launchSelect.disabled = acceptanceBlocked;
    selectValues(launchSelect, launches.map((entry) => [entry.relPath, launchLabel(entry)]), draft.launchRel, launches[0].relPath);
    draft.launchRel = launchSelect.value;
    launchSelect.addEventListener('change', () => { draft.launchRel = launchSelect.value; });
    const launchGroup = el('div');
    launchGroup.append(field('启动文件', launchSelect),
      el('p', 'help', '选择入库后使用的启动入口；已入库版本可在详情中改选。'));
    form.append(launchGroup);
  } else {
    form.append(el('p', 'help', '未识别到可启动文件，可入库后打开目录手动运行。'));
  }

  const actions = el('div', 'form-actions');
  const accept = el('button', 'button primary', '确认入库');
  accept.id = 'review-accept';
  accept.type = 'submit';
  accept.dataset.blocked = String(acceptanceBlocked);
  const skip = makeButton('跳过此候选', 'button secondary', () => {
    if (!canWrite()) return;
    openDecision({
      title: '跳过此候选？', text: `「${candidateName(item)}」不会入库。跳过后，此工作台中只能查看候选证据。`,
      label: '确认跳过', danger: true, onConfirm: () => submitReview(item, { id: item.id, action: 'skip' })
    });
  });
  skip.id = 'review-skip';
  actions.append(accept, skip);
  form.append(actions);
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (!canWrite() || acceptanceBlocked) return;
    const displayName = nameInput.value.trim();
    const payload = {
      id: item.id, action: 'accept', ...(displayName ? { displayName } : {}),
      rjChoice: draft.rjChoice, tsId: assignment(status.value)
    };
    if (launchSelect) payload.launchRel = launchSelect.value || draft.launchRel;
    if (supportsImportDuplicateReview()) void previewCandidateDuplicate(item, payload);
    else void submitReview(item, payload);
  });
  return form;
}

async function previewCandidateDuplicate(item, payload, changed = false) {
  if (!canWrite()) return;
  clearNotice();
  setBusy(true);
  let preview;
  try {
    preview = await request('/api/review/preview', payload);
  } catch (error) {
    if (error.status === 403) model.stale = true;
    showNotice('error', error.message);
    return;
  } finally {
    setBusy(false);
  }
  const duplicate = needsDuplicateChoice(preview);
  if (!changed && !duplicate) return submitReview(item, payload);
  const dialog = byId('review-duplicate-dialog');
  model.candidateDuplicateReview = { item, payload, preview };
  byId('review-duplicate-title').textContent = `${payload.displayName || candidateName(item)} · 入库查重`;
  byId('review-duplicate-summary').textContent = [changed && '查重证据已变化，上一次确认未写入。请重新核对。',
    preview.pathConflict ? DUPLICATE_PATH_NOTE : duplicate ? DUPLICATE_IMPORT_NOTE : '当前没有查重命中。请重新确认后再入库。',
    duplicate && !preview.reviewKey && '查重结果不完整，请取消并重试。'].filter(Boolean).join('\n');
  const matches = byId('review-duplicate-matches');
  matches.replaceChildren(renderDuplicateMatches({ ...preview, pathConflict: false }));
  const proceed = byId('review-duplicate-import');
  proceed.textContent = duplicate ? '仍然导入' : '确认入库';
  proceed.hidden = Boolean(preview.pathConflict);
  proceed.disabled = duplicate && !preview.reviewKey;
  dialog.showModal();
}

async function submitReview(item, payload) {
  const index = model.reviewOnPage.findIndex((row) => row.id === item.id);
  const next = model.reviewOnPage[index + 1] ?? model.reviewOnPage[index - 1];
  const success = payload.action === 'skip' ? '候选已跳过。' : payload.mergeWorkId ? '已明确合并到现有作品，版本已入库。' : '候选已确认入库。';
  let duplicateChanged = false;
  await mutate('/api/review', payload, success, {
    onSaved: () => {
      model.reviewDrafts.delete(item.id);
      if (model.reviewId === item.id) model.reviewId = next?.id ?? null;
    },
    onError: (error) => {
      if (payload.action !== 'accept' || payload.mergeWorkId || error.status !== 409) return false;
      if (supportsImportDuplicateReview()) {
        duplicateChanged = error.code === 'DUPLICATE_REVIEW_REQUIRED';
        return duplicateChanged;
      }
      if (error.code !== 'MERGE_REQUIRED' || !Number.isSafeInteger(error.workId) || error.workId <= 0) return false;
      const bySource = payload.rjChoice === 'local' ? item.rj : item.dlsite?.rj;
      const existing = model.state.releases.find((release) => release.workId === error.workId);
      const target = existing ? `「${releaseName(existing)}」（#${error.workId}）` : `作品 #${error.workId}`;
      openDecision({
        title: '合并到已有作品？',
        text: `「${payload.displayName || candidateName(item)}」所选的 ${display(bySource, 'RJ')} 已关联到已入库${target}。\n合并会保留已有的作品名称，把当前目录作为该作品的另一个版本入库。仅当它们确实是同一作品时才确认。`,
        label: '确认合并并入库', onConfirm: () => submitReview(item, { ...payload, mergeWorkId: error.workId })
      });
      return true;
    }
  });
  if (duplicateChanged) {
    const nextPayload = { ...payload };
    delete nextPayload.duplicateReviewKey;
    await previewCandidateDuplicate(item, nextPayload, true);
  }
}

function reviewGroupTargets(item) {
  const targets = new Map();
  for (const other of model.state.releases) {
    if (other.workId === item.workId || other.rj || other.group) continue;
    if (!targets.has(other.workId)) targets.set(other.workId, other);
  }
  return [...targets.values()].sort((a, b) => collator.compare(releaseName(a), releaseName(b)) || a.workId - b.workId);
}

function beginReleaseGroup(item) {
  if (!canWrite()) return;
  const targets = new Map(reviewGroupTargets(item).map((other) => [String(other.workId), other]));
  if (!targets.size) return;
  const detail = (other) => [other.root, other.relPath].filter(Boolean).join(' / ');
  openDecision({
    title: '将版本归到哪个作品？',
    text: `来源：${releaseName(item)}（作品 #${item.workId}）\n${detail(item)}\n\n只在确定两个目录是同一作品时归组。将保留目标作品名、版本的翻译状态和路径，不改文件；可恢复来源作品。`,
    label: '检查归组目标', replacementLabel: '目标作品（均无 RJ）',
    entries: [...targets].map(([id, target]) => [id, `${releaseName(target)}（#${id}）· ${detail(target)}`]),
    onConfirm: (value) => {
      const target = targets.get(value);
      if (!target) return;
      openDecision({
        title: '确认归组？',
        text: `来源：${releaseName(item)}（#${item.workId}）\n${detail(item)}\n\n目标：${releaseName(target)}（#${target.workId}）\n${detail(target)}\n\n只更改版本归属，不移动目录、不覆盖目标元数据。`,
        label: '确认归组', onConfirm: () => mutate('/api/release-group', {
          releaseId: item.id, sourceWorkId: item.workId, targetWorkId: target.workId
        }, '版本已归组，可从该版本撤销。')
      });
    }
  });
}

function confirmUndoGroup(item) {
  if (!canWrite() || !item.group) return;
  const { targetWorkId, groupId, sourceWorkId, sourceName } = item.group;
  openDecision({
    title: '拆回原作品？',
    text: `将「${releaseName(item)}」的此版本恢复为「${display(sourceName, '原作品')}」（#${sourceWorkId}）的版本。\n${[item.root, item.relPath].filter(Boolean).join(' / ')}\n\n目录、翻译状态和其他版本都不会改变。`,
    label: '确认拆回', onConfirm: () => mutate('/api/release-group/undo', { releaseId: item.id, targetWorkId, groupId }, '版本已拆回原作品。')
  });
}

function rebuildLibraryIndex() {
  if (!model.state) return;
  const options = new Map(model.state.options.map(({ id, label }) => [id, label]));
  model.libraryIndex = new Map(model.state.releases.map((item) => [item.id,
    indexRelease(item, options.get(item.tsId) ?? '未标注', categoryName(item.category), engineName(item.engine), model.dictionary)
  ]));
}

function appendHighlight(node, value, words) {
  for (const part of highlightParts(value, words)) {
    node.append(part.matched ? el('mark', '', part.value) : document.createTextNode(part.value));
  }
}

function appendSearchHits(node, hits, words) {
  if (!hits?.length) return;
  const preview = el('small', 'search-hits');
  const labels = [...new Set(hits.map((hit) => hit.label))];
  preview.append(document.createTextNode(`命中：${labels.join('、')}`));
  const first = hits.find((hit) => !['作品名', '目录', '完整目录'].includes(hit.label));
  if (first) {
    preview.append(' · ');
    const excerpt = el('span');
    const at = first.text.indexOf(first.matched[0]);
    const value = first.value.length <= 95 ? first.value : `${at > 24 ? '…' : ''}${first.value.slice(Math.max(0, at - 24), Math.max(0, at - 24) + 95)}…`;
    appendHighlight(excerpt, value, words);
    preview.append(excerpt);
  }
  node.append(preview);
}

async function runDesktop(action, item) {
  if (!canWrite()) return;
  setBusy(true);
  clearNotice();
  try {
    await request(`/api/release/${action}`, { id: item.id });
    showNotice('success', action === 'launch' ? '已启动选定入口。是否进入游戏请查看游戏窗口。' : '已请求 Windows 打开目录。');
  } catch (error) {
    const uncertain = !error.status ? ' 当前结果未知，请先查看窗口，不要直接重试。' : '';
    showNotice('error', error.message + uncertain);
  } finally {
    setBusy(false);
  }
}

const LAUNCH_METHOD_LABELS = new Map([
  ['mtool', '使用本机 MTool'],
  ['manual', '不使用 MTool（手动选择启动文件）'],
]);

function launchMethodDescription(preference) {
  if (!preference) return '未设置 · 启动前请选择方式';
  if (preference.method === 'mtool' && preference.via !== 'runtime') return '旧 MTool 脚本设置 · 需要重新选择启动方式';
  return [LAUNCH_METHOD_LABELS.get(preference.method), preference.launcherRel].filter(Boolean).join(' · ');
}

// The Windows desktop server advertises this separately from ordinary launch support.
const mtoolLaunchProbes = new Map();
const canProbeMtoolLaunch = () => model.state?.capabilities?.mtoolLaunchProbe === true;

function watchMtoolLaunchProbe(item, target, isCurrent, apply) {
  if (!canProbeMtoolLaunch()) return;
  const state = model.state;
  let probe = mtoolLaunchProbes.get(item.id);
  if (!probe || probe.expiresAt <= Date.now()) {
    const pending = { expiresAt: Infinity };
    pending.result = request(`/api/release/mtool-launch?id=${encodeURIComponent(item.id)}`).then((data) => {
      pending.expiresAt = Date.now() + 30_000;
      return data;
    }, () => {
      pending.expiresAt = Date.now() + 5_000;
      return null;
    });
    mtoolLaunchProbes.set(item.id, pending);
    probe = pending;
  }
  probe.result.then((data) => {
    if (data && model.state === state && mtoolLaunchProbes.get(item.id) === probe && target.isConnected && isCurrent()) apply(data);
  });
}

function mtoolRecommendationReason({ batchRel, translationJson, translationRel }) {
  const hints = [];
  if (batchRel) hints.push(`MTool 启动脚本：${batchRel}`);
  if (translationJson === true || translationRel) hints.push(`可能用于 MTool 的翻译 JSON${translationRel ? `：${translationRel}` : ''}`);
  return hints.length ? `检测到${hints.join('；')}。仅作推荐，不运行该脚本，也不保证翻译可用。` : '';
}

function appendMtoolLaunchRecommendation(holder, item, isCurrent) {
  if (!canProbeMtoolLaunch() || !model.state.capabilities?.launchRelease || !supportsLaunchMethods(item) || launchBlockReason(item)) return;
  const slot = el('div', 'mtool-launch-recommendation');
  slot.hidden = true;
  holder.append(slot);
  watchMtoolLaunchProbe(item, slot, isCurrent, (data) => {
    const reason = mtoolRecommendationReason(data);
    if (!reason) return;
    const button = makeButton('推荐使用本机 MTool', 'button secondary compact desktop-action', () => {
      if (!slot.hidden && slot.isConnected && isCurrent()) openLaunchMethod(item, { edit: true });
    });
    button.disabled = !canWrite();
    slot.append(button, el('small', 'meta', reason));
    slot.hidden = false;
  });
}

const CHOOSE_LAUNCH_AGAIN = new Set([
  'DESKTOP_PREFERENCE_MISSING', 'DESKTOP_MISSING', 'DESKTOP_UNSAFE_PATH', 'DESKTOP_PATH_ACCESS',
  'DESKTOP_UNSUPPORTED', 'DESKTOP_INVALID_BINARY', 'DESKTOP_SHORTCUT_FAILED',
  'DESKTOP_MTOOL_MISSING', 'DESKTOP_MTOOL_RUNTIME', 'DESKTOP_MTOOL_GAME_EXE', 'DESKTOP_MTOOL_CONFIG',
  'DESKTOP_MTOOL_RESELECT',
]);

function launchMethodFeedback(id, message = '') {
  const node = byId(id);
  node.textContent = message;
  node.hidden = !message;
}

function openLaunchMethod(item, { edit = false, error = '' } = {}) {
  const dialog = byId('launch-method-dialog');
  if (dialog.open || !canWrite() || !model.state.capabilities?.launchRelease) return;
  const current = model.state.releases.find((entry) => entry.id === item.id);
  if (!current || !supportsLaunchMethods(current) || launchBlockReason(current)) return;
  item = current;
  byId('launch-method-title').textContent = edit ? '启动方式设置' : '选择启动方式';
  byId('launch-method-version').textContent = `${releaseName(item)} · 版本 #${item.id}\n${[item.root, item.relPath].filter(Boolean).join(' / ')}`;
  const preference = item.launchPreference;
  const selectedMethod = preference?.method === 'mtool' && preference.via !== 'runtime' ? '' : preference?.method ?? '';
  launchMethodFeedback('launch-method-current', `当前设置：${launchMethodDescription(preference)}`);
  const help = byId('launch-method-help');
  help.textContent = '此处只保存设置。保存后请另点「启动」。切换到手动方式会打开 Windows 文件选择窗口，显示所有文件（*.*）；请只选择信任的文件。';
  if (canProbeMtoolLaunch()) {
    const evidence = el('span');
    evidence.setAttribute('role', 'status');
    help.append(evidence);
    watchMtoolLaunchProbe(item, evidence, () => dialog.open, (data) => {
      const reason = mtoolRecommendationReason(data);
      if (reason) evidence.textContent = `\n推荐使用本机 MTool：${reason}`;
    });
  }
  launchMethodFeedback('launch-method-error', error);
  launchMethodFeedback('launch-method-status');
  const select = byId('launch-method-select');
  selectValues(select, [['', '请选择启动方式'], ...LAUNCH_METHOD_LABELS], selectedMethod, '');
  select.options[0].disabled = true;
  const repick = byId('launch-method-repick');
  repick.hidden = selectedMethod !== 'manual';
  select.onchange = () => saveLaunchMethod(item, select.value, selectedMethod);
  repick.onclick = () => saveLaunchMethod(item, 'manual', selectedMethod);
  updateControls();
  dialog.showModal();
  bindMtoolLocation(dialog);
}

function bindMtoolLocation(dialog) {
  const area = byId('launch-mtool-location');
  const button = byId('launch-mtool-location-pick');
  const clearButton = byId('launch-mtool-location-clear');
  const status = byId('launch-mtool-location-state');
  const first = byId('launch-mtool-first');
  const firstPick = byId('launch-mtool-first-pick');
  const firstSkip = byId('launch-mtool-first-skip');
  const cancel = byId('launch-method-cancel');
  area.hidden = model.state.capabilities?.mtoolLocalLocation !== true;
  button.onclick = null; clearButton.onclick = null; firstPick.onclick = null; firstSkip.onclick = null;
  if (area.hidden) return;
  const path = '/api/settings/mtool-location';
  const help = '请选择包含官方入口脚本（「点我打开工具.bat」或英文入口）的 MTool 解压根目录。';
  let reading = true;
  const applyLocation = (location, prefix = '') => {
    if (model.state && location) model.state.preferences = { ...(model.state.preferences ?? {}), mtool: location };
    const text = location?.ok && location.root
      ? `${location.configured ? '已选目录' : '当前默认目录'}：${location.root}`
      : location?.problem || '尚无可用目录。';
    status.textContent = `${prefix}${text}\n${help}`;
    first.hidden = location?.ok === true;
    clearButton.hidden = location?.configured !== true;
    area.dataset.ok = String(location?.ok === true);
    if (byId('settings-dialog').open) renderSettingsDialog();
  };
  const renderStatus = applyLocation;
  const chooseDirectory = async () => {
    if (!canWrite() || !dialog.open) return;
    reading = false;
    setBusy(true);
    cancel.disabled = true;
    dialog.setAttribute('aria-busy', 'true');
    launchMethodFeedback('launch-method-error');
    launchMethodFeedback('launch-method-status', '请在 Windows 文件夹选择窗口中选择目录或取消。');
    try {
      const result = await request(path, {}, { statusOnly: true });
      if (!result.cancelled && !result.ok) throw new Error(result.problem || '无法保存此目录。');
      renderStatus(result, result.cancelled ? '已取消，原配置未更改。' : '已保存。');
      launchMethodFeedback('launch-method-status');
    } catch (error) {
      launchMethodFeedback('launch-method-status');
      launchMethodFeedback('launch-method-error', error.message);
    } finally {
      cancel.disabled = false;
      dialog.removeAttribute('aria-busy');
      setBusy(false);
      button.focus();
    }
  };
  const clearDirectory = async () => {
    if (!canWrite() || !dialog.open) return;
    reading = false;
    setBusy(true);
    cancel.disabled = true;
    dialog.setAttribute('aria-busy', 'true');
    launchMethodFeedback('launch-method-error');
    launchMethodFeedback('launch-method-status', '正在清除已保存的 MTool 目录…');
    try {
      const result = await request(path, { action: 'clear' }, { statusOnly: true });
      renderStatus(result, '已清除已保存目录。');
      launchMethodFeedback('launch-method-status');
    } catch (error) {
      launchMethodFeedback('launch-method-status');
      launchMethodFeedback('launch-method-error', error.message);
    } finally {
      cancel.disabled = false;
      dialog.removeAttribute('aria-busy');
      setBusy(false);
      clearButton.focus();
    }
  };
  button.onclick = chooseDirectory;
  firstPick.onclick = chooseDirectory;
  firstSkip.onclick = () => {
    dialog.close();
    showNotice('success', '已跳过本机 MTool 配置；普通启动和手动选择入口不受影响。');
  };
  clearButton.onclick = clearDirectory;
  const isCurrent = () => reading && dialog.open && button.onclick === chooseDirectory;
  request(path).then((data) => {
    if (isCurrent()) renderStatus(data);
  }).catch((error) => {
    if (isCurrent()) {
      status.textContent = `无法读取本机 MTool 目录：${error.message}\n${help}`;
      first.hidden = false;
    }
  });
}

// ---------- 本机设置：MTool 目录与联网资料查询 ----------
function preferences() {
  return model.state?.preferences ?? { network: { lookupEnabled: true, noticeAcknowledged: false }, mtool: null };
}

function syncLocalNotice() {
  const notice = byId('local-notice');
  if (!notice) return;
  notice.hidden = !model.state || preferences().network?.noticeAcknowledged === true;
}

function renderSettingsDialog() {
  if (!model.state) return;
  const pref = preferences();
  const state = byId('settings-mtool-state');
  const mtool = pref.mtool;
  const canSetup = model.state.capabilities?.mtoolLocalLocation === true;
  if (!canSetup) {
    state.textContent = '当前不是 Windows 桌面模式，无法选择本机 MTool 目录。';
    state.dataset.kind = '';
  } else if (mtool?.ok && mtool.root) {
    state.textContent = `${mtool.configured ? '已配置' : '使用默认目录'}：${mtool.root}${mtool.entryScript ? `（入口：${mtool.entryScript}）` : ''}`;
    state.dataset.kind = 'ok';
  } else if (mtool?.configured) {
    state.textContent = `配置不可用：${mtool.root ?? ''}${mtool.problem ? `\n${mtool.problem}` : ''}`;
    state.dataset.kind = 'warning';
  } else {
    state.textContent = '未配置（可选；不配置也能普通启动）';
    state.dataset.kind = '';
  }
  byId('settings-mtool-pick').disabled = !canSetup || !canWrite();
  byId('settings-mtool-clear').disabled = !canSetup || !canWrite() || mtool?.configured !== true;
  byId('settings-network').checked = pref.network?.lookupEnabled !== false;
  settingsFeedback('settings-mtool-feedback');
  settingsFeedback('settings-network-feedback');
}

function settingsFeedback(id, message = '', kind = 'status') {
  const node = byId(id);
  node.textContent = message;
  node.hidden = !message;
  node.dataset.kind = kind;
}

function openSettings() {
  if (!model.state) return;
  renderSettingsDialog();
  const dialog = byId('settings-dialog');
  if (!dialog.open) dialog.showModal();
  byId('settings-mtool-pick').focus();
}

async function pickMtoolFromSettings() {
  if (!canWrite()) return;
  byId('settings-mtool-pick').disabled = true;
  setBusy(true);
  try {
    const result = await request('/api/settings/mtool-location', {}, { statusOnly: true });
    if (model.state && result) model.state.preferences = { ...(model.state.preferences ?? {}), mtool: result };
    renderSettingsDialog();
    settingsFeedback('settings-mtool-feedback', result.cancelled ? '已取消，未更改设置。'
      : result.ok ? '已保存 MTool 目录。需要时回到游戏再点「启动」。' : (result.problem || '无法使用此目录。'),
    result.ok && !result.cancelled ? 'success' : 'status');
  } catch (error) {
    settingsFeedback('settings-mtool-feedback', error.message, 'error');
  } finally {
    byId('settings-mtool-pick').disabled = false;
    setBusy(false);
  }
}

async function clearMtoolFromSettings() {
  if (!canWrite()) return;
  byId('settings-mtool-clear').disabled = true;
  setBusy(true);
  try {
    const result = await request('/api/settings/mtool-location', { action: 'clear' }, { statusOnly: true });
    if (model.state && result) model.state.preferences = { ...(model.state.preferences ?? {}), mtool: result };
    renderSettingsDialog();
    settingsFeedback('settings-mtool-feedback', '已清除本机 MTool 目录设置。普通启动不受影响。', 'success');
  } catch (error) {
    settingsFeedback('settings-mtool-feedback', error.message, 'error');
  } finally {
    byId('settings-mtool-clear').disabled = false;
    setBusy(false);
  }
}

async function setNetworkLookup(enabled) {
  if (!canWrite()) return;
  byId('settings-network').disabled = true;
  setBusy(true);
  try {
    const data = await request('/api/settings/network', { lookupEnabled: enabled });
    if (model.state) {
      model.state.preferences = { ...(model.state.preferences ?? {}), network: { ...(model.state.preferences?.network ?? {}), ...data.network } };
    }
    renderSettingsDialog();
    settingsFeedback('settings-network-feedback',
      enabled ? '已开启联网资料查询。新入库的游戏会按说明发送清理后的公开标题。' : '已关闭联网资料查询；不会发出任何资料查询。', 'success');
  } catch (error) {
    byId('settings-network').checked = preferences().network?.lookupEnabled !== false;
    settingsFeedback('settings-network-feedback', error.message, 'error');
  } finally {
    byId('settings-network').disabled = false;
    setBusy(false);
  }
}

async function acknowledgeNetworkNotice() {
  if (!canWrite()) return;
  byId('local-notice-ack').disabled = true;
  try {
    const data = await request('/api/settings/network-notice', { acknowledged: true });
    if (model.state) {
      model.state.preferences = { ...(model.state.preferences ?? {}), network: { ...(model.state.preferences?.network ?? {}), ...data.network } };
    }
    syncLocalNotice();
  } catch (error) {
    showNotice('error', error.message);
  } finally {
    byId('local-notice-ack').disabled = false;
  }
}

async function saveLaunchMethod(item, method, previousMethod) {
  const dialog = byId('launch-method-dialog');
  if (!dialog.open || !canWrite() || !LAUNCH_METHOD_LABELS.has(method)) return;
  const cancel = byId('launch-method-cancel');
  const select = byId('launch-method-select');
  clearNotice();
  setBusy(true);
  cancel.disabled = true;
  dialog.setAttribute('aria-busy', 'true');
  launchMethodFeedback('launch-method-error');
  launchMethodFeedback('launch-method-status', method === 'manual' ? '请在 Windows 文件选择窗口中选择文件或取消。' : '正在保存…');
  try {
    const result = await request('/api/release/launch-preference', { id: item.id, method });
    if (result.cancelled) {
      launchMethodFeedback('launch-method-status', '已取消文件选择，原设置未更改。');
      return;
    }
    const latest = model.state.releases.find((entry) => entry.id === item.id);
    item.launchPreference = result.preference;
    if (latest) latest.launchPreference = result.preference;
    dialog.close();
    const message = `已保存：${launchMethodDescription(result.preference)}。请另点「启动」。`;
    if (byId('release-dialog').open && currentReleaseItem()?.id === item.id) {
      refreshReleaseDetailItems();
      renderReleaseDetails({ keepMetadata: true });
      setReleaseFeedback('success', message);
    }
    showNotice('success', message);
  } catch (error) {
    launchMethodFeedback('launch-method-status');
    launchMethodFeedback('launch-method-error', error.message + (!error.status ? ' 保存结果未知，请关闭此处并刷新数据后核对。' : ''));
    if (error.code === 'DESKTOP_MTOOL_NOT_CONFIGURED') {
      // 第一次点 MTool 且没有可用配置：把下载 / 选择目录 / 暂不使用直接摆出来。
      byId('launch-mtool-first').hidden = false;
      byId('launch-mtool-first-pick').focus();
    }
  } finally {
    select.value = previousMethod;
    setBusy(false);
    cancel.disabled = false;
    dialog.removeAttribute('aria-busy');
    if (dialog.open) (method === 'manual' && previousMethod === 'manual' ? byId('launch-method-repick') : select).focus();
    else if (byId('release-dialog').open && currentReleaseItem()?.id === item.id) byId('release-launch-method-edit')?.focus();
  }
}

async function runSavedLaunch(item, afterLaunch) {
  if (!canWrite()) return;
  const releaseDialog = byId('release-dialog');
  clearNotice();
  setBusy(true);
  let reopen = '';
  try {
    const result = await request('/api/release/launch', { id: item.id, method: 'saved' });
    if (releaseDialog.open && currentReleaseItem()?.id === item.id) releaseDialog.close();
    afterLaunch?.();
    showNotice('success', (result.preference ?? item.launchPreference)?.method === 'mtool'
      ? '已把游戏入口交给本机 MTool。游戏是否启动、翻译是否加载，请查看 MTool 窗口。'
      : '已启动选定入口。是否进入游戏请查看游戏窗口。');
  } catch (error) {
    const message = error.message + (!error.status ? ' 当前结果未知，请先查看窗口，不要直接重试。' : '');
    showNotice('error', message);
    if (CHOOSE_LAUNCH_AGAIN.has(error.code)) reopen = message;
  } finally {
    setBusy(false);
    if (reopen) openLaunchMethod(item, { edit: true, error: reopen });
  }
}

// A running older server can serve updated static assets before it is restarted.
const supportsLaunchMethods = (item) => Object.hasOwn(item, 'launchPreference');
const launchBlockReason = (item) => supportsLaunchMethods(item) ? item.launchMethodUnavailableReason : item.desktopLaunchUnavailableReason;

function startRelease(item, afterLaunch) {
  if (!canWrite() || !model.state.capabilities?.launchRelease) return;
  const current = model.state.releases.find((entry) => entry.id === item.id);
  if (!current || launchBlockReason(current)) return;
  if (!supportsLaunchMethods(current)) {
    if (byId('release-dialog').open) byId('release-dialog').close();
    openDecision({
      title: '启动所选游戏版本？',
      text: `${releaseName(current)} · 版本 #${current.id}\n${[current.root, current.relPath, current.exeRel].filter(Boolean).join(' / ')}\n\n仅在信任此本地程序时运行。`,
      label: '确认启动', onConfirm: () => { afterLaunch?.(); runDesktop('launch', current); },
    });
  } else if (current.launchPreference?.method === 'mtool' && current.launchPreference.via !== 'runtime') {
    openLaunchMethod(current, { error: '旧设置使用游戏目录里的 MTool 脚本，请重新选择启动方式。' });
  } else if (current.launchPreference) runSavedLaunch(current, afterLaunch);
  else openLaunchMethod(current);
}

byId('launch-method-cancel').addEventListener('click', () => byId('launch-method-dialog').close());
byId('launch-method-dialog').addEventListener('cancel', (event) => { if (model.busy) event.preventDefault(); });
byId('open-settings').addEventListener('click', () => {
  if (byId('nav-toolbox').open) byId('nav-toolbox').open = false;
  openSettings();
});
byId('local-notice-ack').addEventListener('click', () => { void acknowledgeNetworkNotice(); });
byId('local-notice-settings').addEventListener('click', openSettings);
byId('settings-mtool-pick').addEventListener('click', () => { void pickMtoolFromSettings(); });
byId('settings-mtool-clear').addEventListener('click', () => { void clearMtoolFromSettings(); });
byId('settings-network').addEventListener('change', (event) => { void setNetworkLookup(event.target.checked); });
for (const button of document.querySelectorAll('[data-close-settings]')) {
  button.addEventListener('click', () => byId('settings-dialog').close());
}

function releaseActions(item, showDetails, { chooseChapter } = {}) {
  const group = el('div', 'release-actions');
  if (showDetails) group.append(makeButton('详情', 'button secondary compact', () => showReleaseDetails([item])));
  const capabilities = model.state.capabilities;
  const reason = !chooseChapter && capabilities?.launchRelease && launchBlockReason(item);
  if (chooseChapter) {
    group.append(makeButton(capabilities?.launchRelease ? '启动 · 选择章节' : '查看章节', 'button primary compact', chooseChapter));
  } else if (capabilities?.launchRelease) {
    const button = makeButton('启动', 'button primary compact desktop-action', () => startRelease(item));
    button.dataset.blocked = String(Boolean(reason));
    button.disabled = !canWrite() || Boolean(reason);
    group.append(button);
  }
  if (capabilities?.openRelease) {
    const button = makeButton('打开目录', 'button secondary compact desktop-action', () => {
      if (byId('release-dialog').open) byId('release-dialog').close();
      runDesktop('open', item);
    });
    button.disabled = !canWrite();
    group.append(button);
  }
  if (reason) group.append(el('small', 'meta', reason));
  return group;
}

function showReleaseDetails(items, { drawer = false, importReview = false } = {}) {
  if (!items.length) return;
  const dialog = byId('release-dialog');
  model.importReviewId = importReview ? items[0].id : null;
  for (const fold of dialog.querySelectorAll('.bc-release-fold')) {
    fold.open = importReview ? fold.id === 'release-metadata-fold' : fold.id === 'release-facts-fold';
  }
  dialog.classList.toggle('is-drawer', drawer);
  dialog.classList.toggle('is-import-review', importReview);
  model.releaseDetailItems = items;
  model.releaseGroup = null;
  const select = byId('release-version');
  selectValues(select, items.map(({ id, relPath }) => [String(id), `#${id} · ${relPath}`]), String(items[0].id), String(items[0].id));
  byId('release-version-field').hidden = items.length === 1;
  setReleaseFeedback('');
  if (!importReview) recordRecent(items[0]);
  renderReleaseDetails();
  dialog.showModal();
  if (importReview) dialog.scrollTop = 0;
}

function renderReleaseDraft(item) {
  const holder = byId('release-draft');
  if (!holder) return;
  holder.replaceChildren();
  if (!model.draftsLoaded) {
    holder.append(el('p', 'help', '正在读取归档草稿…'));
    if (!model.draftsLoading) loadDrafts();
    return;
  }
  const candidates = model.drafts.filter((draft) => draft.selectedMetadata);
  if (!candidates.length) return;
  const block = el('section', 'release-group-block');
  block.append(el('h4', '', '应用归档草稿'));
  block.append(el('p', 'help', '只补作品空缺字段和封面；不覆盖已填写的显示名/标题/封面。'));
  const select = el('select');
  select.id = 'release-draft-select';
  selectValues(select, candidates.map((draft) => [String(draft.id),
    `${draft.title} · ${draft.selectedSource}${draft.workId ? '（已关联）' : ''}`]), '', '');
  const apply = makeButton('应用草稿', 'button secondary compact', async () => {
    if (!select.value || !canWrite()) return;
    setBusy(true);
    try {
      const result = await request('/api/archive-drafts/apply', {
        draftId: Number(select.value), workId: item.workId, applyCover: true, confirm: true,
      });
      await loadState();
      model.draftsLoaded = false;
      await loadDrafts();
      renderAll();
      if (byId('release-dialog').open) renderReleaseDetails();
      showNotice('success', `已应用草稿${result.cover ? '（含封面）' : ''}。`);
    } catch (error) {
      showNotice('error', error.message);
    } finally { setBusy(false); }
  });
  apply.disabled = !canWrite();
  const row = el('div', 'release-group-row');
  row.append(field('归档草稿', select), apply);
  block.append(row);
  holder.append(block);
}

// ---------- 版本详情：联网搜索只读；选中来源并确认后才应用 ----------
const RELEASE_METADATA_SOURCES = new Map([
  ['dlsite', 'DLsite'], ['steam', 'Steam'], ['vndb', 'VNDB'], ['bangumi', 'Bangumi'], ['brave', 'Brave 网页线索'],
]);
const RELEASE_METADATA_STATUS = new Map([
  ['ok', '已完成'], ['partial', '部分完成'], ['error', '查询失败'], ['skipped', '未查询'],
  ['unconfigured', '未配置'], ['rate_limited', '频率受限'],
]);
const RELEASE_METADATA_MATCH = new Map([
  ['id', '条目编号匹配'], ['exact', '标题完全匹配'], ['related', '相关名称'], ['clue', '仅作线索'],
]);

function metadataHttpsUrl(value) {
  if (typeof value !== 'string' || !/^https:\/\//i.test(value)) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password ? url : null;
  } catch { return null; }
}

function releaseMetadataCover(candidate) {
  const newFlow = model.state?.capabilities?.releaseMetadataFields === true;
  if (newFlow ? candidate.verified !== true || candidate.source === 'brave'
    : candidate.source !== 'dlsite' && candidate.source !== 'vndb') return null;
  const url = metadataHttpsUrl(candidate.coverUrl);
  if (!url || url.port) return null;
  if (!newFlow && !(candidate.source === 'dlsite' ? ['img.dlsite.jp'] : ['t.vndb.org', 's.vndb.org']).includes(url.hostname)) return null;
  const cover = el('div', 'dlsite-result-cover');
  const image = el('img');
  image.loading = 'lazy';
  image.alt = '';
  image.addEventListener('error', () => { cover.textContent = '封面不可用'; }, { once: true });
  const params = new URLSearchParams({ url: url.href });
  if (newFlow) params.set('source', candidate.source);
  image.src = `/api/metadata/cover?${params}`;
  cover.append(image);
  return cover;
}

function verifiedReleaseMetadataRj(candidate) {
  return candidate.source === 'dlsite' && candidate.verified === true && typeof candidate.rj === 'string'
    && /^RJ\d{6,8}$/i.test(candidate.rj) ? candidate.rj.toUpperCase() : '';
}

function releaseMetadataRjConflicts(item, rj) {
  return Boolean(item.rj && String(item.rj).trim().toUpperCase() !== rj);
}

async function applyReleaseMetadata(item, rj) {
  const current = model.state?.releases.find((entry) => entry.id === item.id);
  if (!canWrite() || !current || current.workId !== item.workId || releaseMetadataRjConflicts(current, rj)
    || !byId('release-dialog').open || currentReleaseItem()?.id !== item.id) return;
  setBusy(true);
  setReleaseFeedback('working', `正在应用 ${rj}…`);
  let response;
  try {
    response = await request('/api/dlsite/apply', { workId: item.workId, rj, covers: true, tags: true, confirm: true });
    model.coverState.delete(item.workId);
    model.coverStamps.set(item.workId, Date.now());
    await loadState();
    renderAll();
    refreshReleaseDetailItems();
    const failure = asList(response.failures)[0];
    const message = failure ? `未能完整应用 ${rj}：${display(failure.error, '请核对作品资料。')}`
      : asList(response.applied).length ? `已应用 ${rj} 的作品资料。` : `没有需要补全的 ${rj} 作品资料。`;
    if (byId('release-dialog').open && currentReleaseItem()?.id === item.id) {
      if (!failure) renderReleaseDetails();
      setReleaseFeedback(failure ? 'error' : 'success', message);
    } else showNotice(failure ? 'error' : 'success', message);
  } catch (error) {
    const uncertain = response || !error.status || error.status === 403 || error.status >= 500;
    if (uncertain) model.stale = true;
    const message = `${error.message}${uncertain ? ' 请刷新数据核对后再操作。' : ''}`;
    if (byId('release-dialog').open && currentReleaseItem()?.id === item.id) setReleaseFeedback('error', message);
    else showNotice('error', message);
  } finally { setBusy(false); }
}

function metadataLanguage(value) {
  const labels = { ja: '日文原文', en: '英文原文', zh: '中文', 'zh-cn': '简体中文', 'zh-hans': '简体中文', 'zh-hant': '繁体中文', 'zh-tw': '繁体中文' };
  const key = String(value).toLowerCase();
  return Object.hasOwn(labels, key) ? labels[key] : '来源原文';
}

function releaseDescriptionSource(value) {
  if (!value) return '已缓存';
  const [source, language, , translation] = value.split(':');
  const name = RELEASE_METADATA_SOURCES.get(source);
  return name ? `${name}${language ? ` · ${metadataLanguage(language.replaceAll('_', '-'))}` : ''}${translation ? ' · 机器翻译' : ''}` : value;
}

async function applyReleaseSynopsis(item, candidate, selection, status) {
  const active = () => byId('release-dialog').open && currentReleaseItem()?.id === item.id
    && currentReleaseItem()?.workId === selection.workId;
  if (!canWrite() || !active()) return;
  const source = RELEASE_METADATA_SOURCES.get(candidate.source);
  setBusy(true);
  status.textContent = `正在应用 ${source} 简介…`;
  try {
    const data = await request('/api/metadata/apply-description', { selectionId: selection.id,
      expectedRevision: selection.revision, releaseId: item.id, workId: selection.workId,
      source: candidate.source, id: candidate.id, confirm: true });
    selection.revision = data.revision;
    selection.replacesDescription = true;
    const patch = { description: data.description, descriptionSource: data.source, descriptionIsLegacyJapanese: false };
    for (const entry of model.state.releases) if (entry.workId === data.workId) Object.assign(entry, patch);
    refreshReleaseDetailItems();
    renderHome();
    renderLibrary();
    const message = data.changed ? `已应用 ${source} 简介。` : `已在使用这条 ${source} 简介。`;
    if (active()) {
      renderReleaseDescription(currentReleaseItem());
      status.textContent = message;
      setReleaseFeedback('success', message);
    } else showNotice('success', message);
  } catch (error) {
    const uncertain = !error.status || error.status === 403 || error.status >= 500;
    if (uncertain) model.stale = true;
    const message = `${error.message}${uncertain ? ' 请刷新数据核对后再操作。' : ''}`;
    if (active()) status.textContent = message;
    else showNotice('error', message);
  } finally { setBusy(false); }
}

const RELEASE_METADATA_FIELDS = new Map([
  ['cover', '封面'], ['tags', '标签'], ['description', '中文简介'], ['titleJp', '日文原名'],
  ['titleZh', '中文名'], ['maker', '制作方'], ['releaseDate', '发售日'], ['aliases', '别名'], ['displayName', '显示名'],
]);
const metadataIsChinese = (value) => /^zh(?:$|[-_])/iu.test(String(value));

function releaseMetadataContext(item, candidate, selection) {
  return { selectionId: selection.id, expectedRevision: selection.revision, releaseId: item.id,
    workId: selection.workId, source: candidate.source, id: candidate.id };
}

async function applySelectedReleaseMetadata(item, candidate, selection, fields, status) {
  const active = () => byId('release-dialog').open && status.isConnected
    && currentReleaseItem()?.id === item.id && currentReleaseItem()?.workId === selection.workId;
  if (!canWrite() || !active() || selection.invalid) return;
  const notifyFields = () => status.closest('.dlsite-results')?.querySelectorAll('.release-metadata-candidate-fields')
    .forEach((holder) => holder.dispatchEvent(new Event('metadata-fields-changed')));
  setBusy(true);
  status.textContent = '正在应用所选作品资料…';
  let result;
  try {
    result = await request('/api/metadata/apply-fields', { ...releaseMetadataContext(item, candidate, selection), fields, confirm: true });
    selection.revision = result.revision;
    selection.currentFields = result.currentFields;
    if (selection.importReview) {
      selection.invalid = true;
      notifyFields();
      status.closest('.dlsite-results')?.dispatchEvent(new Event('import-review-applied'));
      if (model.view === 'metadata') void loadImportMetadataQueue(model.importQueueBefore);
    }
    if (fields.includes('cover')) {
      model.coverState.delete(item.workId);
      homeCoverRanks.delete(item.workId);
      model.coverStamps.set(item.workId, Date.now());
    }
    await loadState();
    renderAll();
    refreshReleaseDetailItems();
    const names = asList(result.changedFields).map((key) => RELEASE_METADATA_FIELDS.get(key)).filter(Boolean).join('、');
    const message = result.changed ? `已应用${names || '所选资料'}。` : '所选资料已是最新，无需修改。';
    if (active()) {
      renderReleaseDetails({ keepMetadata: true });
      notifyFields();
      status.textContent = message;
      setReleaseFeedback('success', message);
    } else showNotice('success', message);
  } catch (error) {
    const uncertain = Boolean(result) || !error.status || error.status === 403;
    if (uncertain) model.stale = true;
    const message = `${error.message}${uncertain ? ' 请刷新数据核对后再操作。' : ''}`;
    if (active()) {
      if (error.status === 409) { selection.invalid = true; notifyFields(); }
      status.textContent = message;
    } else showNotice('error', message);
  } finally { setBusy(false); }
}

function renderCandidateMetadataFields(holder, item, initial, selection, locked, { hasChinese, searchLinked } = {}) {
  let candidate = initial;
  const reviewPicks = new Map();
  let updateFields = () => {};
  holder.addEventListener('metadata-fields-changed', () => updateFields());
  const feedback = el('p', 'meta');
  feedback.setAttribute('role', 'status');
  const render = () => {
    holder.replaceChildren();
    const description = candidate.translatedDescription || candidate.description;
    if (description) {
      const preview = el('details', 'release-description-box');
      const language = candidate.translatedDescription ? '简体中文 · 离线机译' : metadataLanguage(candidate.descriptionLanguage);
      preview.open = Boolean(candidate.translatedDescription);
      preview.append(el('summary', '', `简介预览 · ${language}`), el('p', '', description));
      holder.append(preview);
      if (candidate.translatedDescription) {
        const original = el('details', 'release-description-box');
        original.append(el('summary', '', `查看${metadataLanguage(candidate.descriptionLanguage)}`), el('p', '', candidate.description));
        holder.append(original);
      }
    }
    const linked = asList(candidate.links).find((link) => link.source === 'bangumi' && /^\d+$/.test(link.id));
    if (candidate.verified && linked && searchLinked) {
      holder.append(makeButton('查找关联的 Bangumi 中文资料', 'button secondary compact', () => searchLinked(linked)));
    }
    if (locked || selection?.workId !== item.workId || !candidate.verified) {
      holder.append(el('p', 'meta', locked ? '作品资料已锁定 · 仅供预览'
        : !candidate.verified ? '仅供查看 · 此线索未核验' : '来源没有可应用的作品资料。'));
      return;
    }
    let translate;
    if (candidate.canTranslateDescription && !candidate.translatedDescription) {
      if (hasChinese) holder.append(el('p', 'meta', '如果中文候选是同一作品，可优先使用来源中文简介。'));
      translate = makeButton('离线翻译为中文', 'button secondary compact metadata-write-action', async () => {
        if (!canWrite() || selection.invalid || !holder.isConnected) return;
        translate.dataset.blocked = 'true';
        translate.disabled = true;
        feedback.textContent = '正在本机翻译简介…';
        try {
          const data = await request('/api/metadata/translate-description', releaseMetadataContext(item, candidate, selection));
          if (!holder.isConnected || !byId('release-dialog').open || currentReleaseItem()?.id !== item.id) return;
          if (selection.revision !== data.selection.revision) return;
          candidate = { ...candidate, ...data.candidate };
          feedback.textContent = '中文译文已生成，预览确认后才会保存。';
          render();
        } catch (error) {
          if (error.status === 409) {
            selection.invalid = true;
            holder.closest('.dlsite-results')?.querySelectorAll('.release-metadata-candidate-fields')
              .forEach((node) => node.dispatchEvent(new Event('metadata-fields-changed')));
          }
          feedback.textContent = error.message;
        } finally {
          translate.dataset.blocked = String(Boolean(selection.invalid));
          translate.disabled = !canWrite() || Boolean(selection.invalid);
        }
      });
      translate.disabled = !canWrite() || Boolean(selection.invalid);
      holder.append(translate);
    }
    const fields = [...RELEASE_METADATA_FIELDS.keys()].filter((key) => asList(candidate.applicableFields).includes(key));
    if (!fields.length) {
      updateFields = () => { if (translate && selection.invalid) { translate.dataset.blocked = 'true'; translate.disabled = true; } };
      holder.append(el('p', 'meta', '暂无可应用字段。'), feedback);
      return;
    }
    const choices = el('fieldset', 'release-metadata-fields');
    choices.append(el('legend', '', '选择要应用的字段'));
    const importReview = selection.importReview === true;
    const picked = new Map();
    const previouslyFilled = new Set();
    for (const key of fields) {
      const label = el('label', 'release-metadata-field');
      const control = el('input');
      control.type = 'checkbox';
      const replacing = key !== 'tags' && Boolean(selection.currentFields?.[key]);
      control.checked = importReview ? (reviewPicks.get(key) ?? true) : key !== 'displayName' && !replacing;
      const proposed = { titleJp: candidate.titleJp, titleZh: candidate.titleZh, maker: candidate.maker,
        releaseDate: candidate.releaseDate, aliases: asList(candidate.aliases).join(' / '),
        displayName: candidate.displayName ? `${display(selection.currentFields?.displayName, releaseName(item))} → ${candidate.displayName}` : null }[key];
      const name = RELEASE_METADATA_FIELDS.get(key);
      const hint = el('span', '');
      hint.dataset.metadataField = key;
      hint.dataset.metadataLabel = `${name}${proposed ? `：${proposed}` : ''}`;
      label.append(control, hint);
      choices.append(label);
      picked.set(key, control);
    }
    const selectedFields = () => fields.filter((key) => picked.get(key).checked);
    const source = RELEASE_METADATA_SOURCES.get(candidate.source) ?? '来源';
    const apply = makeButton(`应用 ${source} 所选资料…`, 'button secondary compact metadata-write-action', () => {
      if (!canWrite() || selection.invalid) return;
      const fields = selectedFields();
      if (!fields.length) return;
      const names = fields.map((key) => key === 'displayName'
        ? `显示名（${display(selection.currentFields?.displayName, releaseName(item))} → ${candidate.displayName}）`
        : `${RELEASE_METADATA_FIELDS.get(key)}${key === 'tags' ? '（合并）' : selection.currentFields?.[key] ? '（替换已有）' : ''}`);
      openDecision({ title: `确认应用 ${source} 作品资料？`, label: '确认应用所选资料',
        text: `将「${candidate.titleZh || candidate.titleJp || candidate.title || candidate.id}」（${candidate.id}）的${names.join('、')}应用到「${releaseName(item)}」。请确认是同一作品。\n\n同作品的所有版本共享这些字段；不会绑定番号，也不会改游戏文件或存档。`,
        onConfirm: () => applySelectedReleaseMetadata(item, candidate, selection, fields, feedback) });
    });
    let selectionCount;
    const bulkButtons = [];
    const update = () => {
      const selected = selectedFields().length;
      apply.dataset.blocked = String(Boolean(selection.invalid) || selected === 0);
      apply.disabled = !canWrite() || apply.dataset.blocked === 'true';
      if (translate && selection.invalid) { translate.dataset.blocked = 'true'; translate.disabled = true; }
      if (!importReview) return;
      for (const [key, control] of picked) reviewPicks.set(key, control.checked);
      const countText = `已选 ${selected} / ${fields.length} 项`;
      if (selectionCount.textContent !== countText) selectionCount.textContent = countText;
      for (const button of bulkButtons) button.disabled = Boolean(selection.invalid);
    };
    if (importReview) {
      const toolbar = el('div', 'release-metadata-field-tools');
      for (const [action, label] of [['all', '全选'], ['none', '全不选'], ['invert', '反选']]) {
        const button = makeButton(label, 'button secondary compact', () => {
          if (selection.invalid) return;
          for (const control of picked.values()) {
            if (!control.disabled) control.checked = action === 'invert' ? !control.checked : action === 'all';
          }
          update();
        });
        button.dataset.fieldSelection = action;
        bulkButtons.push(button);
      }
      selectionCount = el('span', 'meta release-metadata-field-count');
      selectionCount.setAttribute('role', 'status');
      toolbar.append(...bulkButtons, selectionCount);
      choices.insertBefore(toolbar, choices.firstElementChild.nextElementSibling);
    }
    updateFields = () => {
      for (const hint of choices.querySelectorAll('[data-metadata-field]')) {
        const key = hint.dataset.metadataField;
        const replacing = key !== 'tags' && Boolean(selection.currentFields?.[key]);
        if (!importReview && replacing && !previouslyFilled.has(key)) picked.get(key).checked = false;
        if (replacing) previouslyFilled.add(key);
        else previouslyFilled.delete(key);
        hint.textContent = `${hint.dataset.metadataLabel}（${key === 'tags' ? '合并，保留已有标签' : replacing ? '替换已有' : '补充'}）`;
      }
      for (const control of picked.values()) control.disabled = Boolean(selection.invalid);
      update();
    };
    choices.addEventListener('change', update);
    updateFields();
    holder.append(choices, apply, feedback);
  };
  render();
}

function releaseMetadataCard(item, candidate, selection, descriptionLocked, callbacks) {
  const source = RELEASE_METADATA_SOURCES.get(candidate.source) ?? '未知来源';
  const title = display(candidate.titleZh, display(candidate.titleJp, display(candidate.title, display(candidate.id, '无标题'))));
  const card = el('article', 'dlsite-result');
  let choice;
  const cover = releaseMetadataCover(candidate);
  if (cover) card.append(cover);
  const body = el('div', 'dlsite-result-body');
  const labels = el('ul', 'release-metadata-labels');
  labels.append(el('li', '', source), el('li', '', RELEASE_METADATA_MATCH.get(candidate.match) ?? '匹配类型未知'),
    el('li', '', candidate.verified === true ? '来源条目已核验' : '来源条目未核验'));
  if (candidate.verified && candidate.description && metadataIsChinese(candidate.descriptionLanguage)) labels.append(el('li', '', '来源中文简介'));
  if (callbacks.importReview) {
    labels.children[0].classList.add('metadata-provider');
    if (candidate.verified) labels.children[2].classList.add('metadata-verified');
  }
  body.append(labels, el('h4', '', title));
  const alternateTitle = [candidate.titleJp, candidate.title].find((name) => name && name !== title);
  if (alternateTitle) body.append(el('p', 'meta', alternateTitle));
  const originLabel = candidate.source === 'brave' ? metadataHttpsUrl(candidate.url)?.hostname : candidate.rj || candidate.id;
  const facts = [originLabel, candidate.maker, candidate.releaseDate].filter(Boolean);
  if (facts.length) body.append(el('p', 'meta', facts.join(' · ')));
  const tags = asList(candidate.tags);
  if (tags.length) {
    const visibleTags = tags.slice(0, 8);
    body.append(el('p', 'meta', visibleTags.join(' · ')));
    if (tags.length > visibleTags.length) {
      const moreTags = el('details', 'release-metadata-more-tags');
      moreTags.append(el('summary', 'meta', `另外 ${tags.length - visibleTags.length} 个标签`), el('p', 'meta', tags.slice(visibleTags.length).join(' · ')));
      body.append(moreTags);
    }
  }
  const evidence = [...new Set(asList(candidate.evidence).map(({ source: key, term }) => {
    const label = RELEASE_METADATA_SOURCES.get(key);
    return label && (term ? `${label}「${term}」` : label);
  }).filter(Boolean))];
  if (evidence.length) body.append(el('p', 'meta metadata-match-terms', `检索依据：${evidence.join('、')}`));
  else {
    const terms = [...new Set(asList(candidate.searchQueries).length ? candidate.searchQueries : [candidate.searchQuery])].filter(Boolean);
    if (terms.length) body.append(el('p', 'meta metadata-match-terms', `命中检索词：${terms.join('、')}`));
  }
  const url = metadataHttpsUrl(candidate.url);
  if (url) {
    const link = el('a', 'dlsite-result-link', candidate.source === 'brave' ? '打开线索网页' : '查看来源条目');
    link.href = url.href;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    body.append(link);
  }
  if (model.state.capabilities?.releaseMetadataFields) {
    const fields = el('div', 'release-metadata-candidate-fields');
    renderCandidateMetadataFields(fields, item, candidate, selection, descriptionLocked, callbacks);
    if (callbacks.importReview && selection && candidate.verified && !descriptionLocked
      && (asList(candidate.applicableFields).length || candidate.canTranslateDescription)) {
      choice = el('details', 'release-description-box import-metadata-choice');
      choice.setAttribute('name', 'import-metadata-choice');
      choice.append(el('summary', '', '核对资料并选择字段'), fields);
    } else body.append(fields);
  } else {
  if (candidate.description) {
    const preview = el('details', 'release-description-box');
    preview.append(el('summary', '', `简介预览 · ${metadataLanguage(candidate.descriptionLanguage)}`), el('p', '', candidate.description));
    body.append(preview);
  }
  if (candidate.canApplyDescription && selection?.workId === item.workId) {
    const feedback = el('p', 'meta');
    feedback.setAttribute('role', 'status');
    const apply = makeButton(`应用 ${source} 简介…`, 'button secondary compact manage-action', () => {
      if (!canWrite()) return;
      openDecision({
        title: `确认应用 ${source} 简介？`,
        text: `将使用「${title}」（${candidate.id}）的简介作为本地作品「${releaseName(item)}」的简介。请确认两者对应。\n\n${selection.replacesDescription ? '这会替换当前简介。' : '这会补充当前简介。'}作品的所有版本共用简介；不会更改番号、标题、标签、封面或游戏文件。`,
        label: '确认应用简介', onConfirm: () => applyReleaseSynopsis(item, candidate, selection, feedback),
      });
    });
    apply.disabled = !canWrite();
    body.append(apply, feedback);
  } else body.append(el('p', 'meta', candidate.source === 'brave' || !candidate.verified
    ? '仅供查看 · 此线索未核验' : selection && selection.workId !== item.workId
      ? '本地作品已变更，请刷新后重新搜索。' : descriptionLocked && candidate.description
        ? '作品资料已锁定 · 简介仅供预览' : '来源没有提供可应用的简介。'));
  }

  // Keep the separate existing RJ enrichment flow; applying a synopsis never binds a SKU.
  const rj = verifiedReleaseMetadataRj(candidate);
  // A fuzzy result can offer its synopsis, but not establish a new RJ binding.
  const titleAgrees = ['id', 'exact'].includes(candidate.match) || (candidate.match === 'related' && Boolean(item.rj));
  if (!callbacks.importReview && rj && titleAgrees && !releaseMetadataRjConflicts(item, rj)) {
    const fill = makeButton('补全 DLsite 资料…', 'button secondary compact manage-action', () => {
      if (!canWrite()) return;
      openDecision({
        title: '确认补全 DLsite 作品资料？',
        text: `将使用「${title}」（${rj}）补全本地作品「${releaseName(item)}」的空缺字段，并可补充别名和标签。请确认两者对应。\n\n不覆盖显示名或已有封面。作品资料由该作品的所有版本共用。`,
        label: '确认补全资料', onConfirm: () => applyReleaseMetadata(item, rj),
      });
    });
    fill.disabled = !canWrite();
    body.append(fill);
  }
  card.append(body);
  if (choice) card.append(choice);
  return card;
}

function renderReleaseMetadataSearch(item) {
  const holder = byId('release-metadata-search');
  const modern = model.state.capabilities?.releaseMetadataFields === true;
  const importReview = modern && model.importReviewId === item.id;
  const help = el('p', 'help', importReview
    ? '先确认候选是同一作品，再勾选要应用的字段。确认前不会修改游戏资料。'
    : modern
      ? '自动匹配优先读取当前版本游戏文件里的可信标题，尝试以全名、短标题和副标题检索；未读到可信标题时，才使用已核验的番号。手动搜索可以输入全名、短标题、副标题、番号或条目链接。两种方式都只返回候选，确认前不会写入游戏库。'
      : '可用作品全名、短标题或副标题模糊搜索，也可粘贴 DLsite 番号或支持的来源链接。留空时尝试读取游戏包内的标题，不使用目录名。搜索不会写入库；可预览结果，再选择要应用的简介。');
  help.id = 'release-metadata-help';
  const query = el('textarea');
  query.id = 'release-metadata-query';
  query.rows = 3;
  query.maxLength = 500;
  query.placeholder = '例如：短标题、副标题、VJ015296，或作品条目链接（最多 3 行）';
  query.setAttribute('aria-describedby', help.id);
  // Legacy imports can initialize both title fields from the folder basename.
  const storedTitle = display(item.titleJp, '').trim();
  const folderLabel = String(item.relPath ?? '').split(/[\\/]/).at(-1);
  query.value = storedTitle !== folderLabel && storedTitle !== item.displayName
    && storedTitle.length <= query.maxLength && !/[\r\n]/.test(storedTitle) ? storedTitle : '';
  const status = el('p', 'help release-metadata-status');
  status.setAttribute('role', 'status');
  const results = el('div', 'dlsite-results');
  const clearResults = () => results.replaceChildren();
  const active = () => holder.contains(query) && byId('release-dialog').open && currentReleaseItem()?.id === item.id;
  let poll = 0;
  let applyFinished = false;
  const stopPolling = () => { clearTimeout(poll); poll = 0; };
  results.addEventListener('import-review-applied', () => {
    applyFinished = true;
    stopPolling();
    status.textContent = '本次新版本审核已完成。';
    actions.hidden = true;
    if (manual) manual.hidden = true;
    query.disabled = true;
  }, { once: true });
  const runSearch = async (mode, linked) => {
    stopPolling();
    if (applyFinished) return;
    if (!active() || query.readOnly) return;
    if (linked) query.value = linked.url;
    const text = mode === 'auto' ? '' : query.value.trim();
    const terms = text.split(/\r?\n|[|｜;；]/u).filter((term) => term.trim());
    clearResults();
    if (modern && mode === 'manual' && !text) {
      status.textContent = '请输入标题、番号或链接，或者选用自动匹配。';
      query.focus();
      return;
    }
    if (terms.length > 3 || text.length > query.maxLength) {
      status.textContent = '最多输入 3 行标题、番号或支持的条目链接，总计不超过 500 字符。';
      query.focus();
      return;
    }
    status.textContent = mode === 'auto' ? '正在自动匹配作品资料…' : '正在联网搜索…';
    search.disabled = true;
    if (automate) automate.disabled = true;
    query.readOnly = true;
    try {
      const data = await request('/api/metadata/search', modern
        ? { mode, releaseId: item.id, ...(mode === 'manual' ? { query: text } : {}), ...(importReview && { importReview: true }) }
        : { query: text, releaseId: item.id });
      if (!active()) return;
      const importStatus = mode === 'auto' ? (data.errorCode === 'IMPORT_METADATA_STALE' ? 'stale' : data.importStatus) : undefined;
      if (importReview && mode === 'auto' && ['queued', 'searching'].includes(importStatus)) {
        status.textContent = importStatus === 'queued' ? '已入库，正在排队查询作品资料…' : '已入库，正在查询作品资料…';
        poll = setTimeout(() => { if (active()) void runSearch('auto'); }, 1800);
        return;
      }
      const nativeChinese = (candidate) => candidate.verified && candidate.description && metadataIsChinese(candidate.descriptionLanguage);
      const candidates = asList(data.candidates).slice();
      if (modern) {
        const strongMatch = ({ match }) => match === 'id' || match === 'exact';
        candidates.sort((a, b) => Number(strongMatch(b)) - Number(strongMatch(a)) || Number(Boolean(nativeChinese(b))) - Number(Boolean(nativeChinese(a))));
      }
      const queried = asList(data.terms);
      const sources = asList(data.sources);
      const hasPartialFailure = sources.some(({ status: state }) => ['partial', 'error', 'rate_limited'].includes(state));
      const fallback = '可手动输入标题、番号或来源链接，或关闭后继续审核。';
      const noTitleHint = canUseSourcePostTitle()
        ? '可回到「新游戏资料审核」列表，补充原帖公开标题后重新排队。' : fallback;
      const importFailure = ({ 'no-title': `未读到可信标题或已核验番号，未进行标题搜索。${noTitleHint}`,
        'no-match': `自动搜索未找到候选。${fallback}`, error: `自动搜索未完成。可重试。${fallback}`,
        stale: `本地版本有变更。可重新匹配。${fallback}`,
        applied: '此版本的资料审核已完成。', dismissed: '已跳过此版本的资料审核。' })[importStatus];
      if (importReview) retry.hidden = mode !== 'auto' || !['error', 'no-match', 'no-title', 'stale'].includes(importStatus);
      status.textContent = candidates.length ? `找到 ${count(candidates.length)} 条候选；请核对本地游戏是否为同一作品。${hasPartialFailure ? '部分查询未完成，详见渠道状态。' : ''}`
        : `${importFailure || '未取得候选。可检查渠道状态，或在同一搜索框换用短标题、副标题、番号或条目链接。'}${hasPartialFailure ? ' 部分查询未完成，详见渠道状态。' : ''}`;
      if (importReview && mode === 'auto' && data.titleSource === 'source-post') {
        results.append(el('p', 'help import-metadata-title-source', '检索标题来源：资源帖公开标题'));
      }
      if (queried.length) results.append(el('p', 'help metadata-query-terms', `实际检索词：${queried.join(' / ')}`));
      if (sources.length) {
        const list = el('ul', 'release-metadata-labels');
        list.setAttribute('aria-label', '搜索渠道状态');
        for (const { source, status: state, code } of sources) {
          const label = RELEASE_METADATA_SOURCES.get(source) ?? '未知渠道';
          const description = RELEASE_METADATA_STATUS.get(state) ?? '状态未知';
          const reasons = { REGION_BLOCKED: '地区限制', RATE_LIMITED: '请求频率受限', ACCESS_DENIED: '访问受限',
            TIMEOUT: '超时', UNAVAILABLE: '条目或渠道暂不可用', INVALID_RESPONSE: '响应格式异常', REDIRECT_BLOCKED: '来源发生重定向' };
          const reason = Object.hasOwn(reasons, code) ? `：${reasons[code]}` : '';
          list.append(el('li', '', `${label} · ${description}${reason}`));
        }
        results.append(list);
      }
      const callbacks = { importReview, hasChinese: candidates.some(nativeChinese), searchLinked: (link) => runSearch('manual', link) };
      for (const candidate of candidates) results.append(releaseMetadataCard(item, candidate, data.selection, data.metadataLocked || data.descriptionLocked, callbacks));
    } catch (error) {
      if (active()) status.textContent = `搜索失败：${error.message}${mode === 'auto' ? ' 可改用手动联网搜索。' : ''}`;
    } finally {
      query.readOnly = false;
      search.disabled = false;
      if (automate) automate.disabled = false;
    }
  };
  const automate = modern ? makeButton(importReview ? '刷新自动匹配结果' : '自动匹配信息', 'button primary compact', () => runSearch('auto')) : null;
  if (automate) automate.id = 'release-metadata-auto';
  const search = makeButton(modern ? '手动联网搜索' : '联网搜索', `button ${modern ? 'secondary' : 'primary'} compact`, () => runSearch('manual'));
  const retry = makeButton('重试自动匹配', 'button secondary compact metadata-write-action', async () => {
    stopPolling();
    if (await updateImportReview(item.id, 'retry') && active()) void runSearch('auto');
  });
  retry.hidden = true;
  query.addEventListener('input', () => {
    stopPolling();
    status.textContent = '';
    clearResults();
  });
  const actions = el('div', 'release-metadata-actions');
  if (automate) actions.append(automate);
  const queryField = field('手动输入作品标题、番号或来源链接', query);
  const manual = importReview ? el('details', 'import-review-manual') : null;
  if (manual) {
    actions.append(retry, makeButton('跳过本次审核…', 'button secondary compact metadata-write-action', () => confirmDismissImportReview(item.id, releaseName(item))));
    manual.append(el('summary', '', '手动联网搜索'), queryField, search);
    holder.replaceChildren(help, actions, manual, status, results);
  } else {
    actions.append(search);
    holder.replaceChildren(help, queryField, actions, status, results);
  }
}

// ---------- 已入库详情：封面 / 区域 / 存档仓库 / 危险操作 ----------
function releaseBlock(title, build) {
  const section = el('section', 'release-block');
  section.append(el('h3', '', title));
  build(section);
  return section;
}

function renderReleaseExtras(item) {
  const holder = byId('release-extras');
  if (!holder) return;
  if (model.releaseExtrasId !== item.id) {
    model.releaseExtrasId = item.id;
    model.savePlan = null;
    model.saveRestorePlan = null;
  }
  holder.replaceChildren(
    releaseCoverBlock(item),
    releaseLocaleBlock(item),
    releaseSaveVaultBlock(item),
    releaseDangerBlock(item)
  );
  updateControls();
}

function setCoverFeedback(kind, message) {
  diskFeedback(byId('release-cover-feedback'), kind, message);
}

function releaseCoverBlock(item) {
  return releaseBlock('封面', (section) => {
    const row = el('div', 'cover-manage');
    row.append(coverPreviewNode(item.workId));
    const controls = el('div', 'cover-preview-controls');
    const input = el('input');
    input.type = 'file';
    input.id = 'release-cover-file';
    input.accept = COVER_TYPES.join(',');
    const upload = makeButton('上传封面', 'button primary compact disk-action', () => {
      const file = input.files?.[0] ?? null;
      if (!file) {
        setCoverFeedback('error', '请先选择一张封面图片。');
        return;
      }
      uploadReleaseCover(item.workId, file);
    });
    upload.id = 'release-cover-upload';
    upload.dataset.blocked = 'true';
    input.addEventListener('change', () => {
      upload.dataset.blocked = String(!input.files?.length);
      setCoverFeedback('', '');
      updateControls();
    });
    const remove = makeButton('移除封面', 'button danger quiet compact disk-action', () => confirmRemoveCover(item));
    remove.id = 'release-cover-remove';
    remove.dataset.blocked = String(!item.coverPath);
    const actions = el('div', 'form-actions');
    actions.append(upload, remove);
    const feedback = el('p', 'form-feedback');
    feedback.id = 'release-cover-feedback';
    feedback.hidden = true;
    controls.append(field('上传 / 替换封面（JPEG / PNG / WebP，单个不超过 5MB）', input), actions, feedback);
    row.append(controls);
    section.append(row, el('p', 'help', item.coverPath
      ? `当前封面：${item.coverPath}（来源 ${display(item.coverSource, '未知')}）；只会写入库根 _封面 目录，不修改游戏目录。`
      : '还没有封面。上传后作品卡片和版本列表会显示缩略图；加载失败时显示占位，不阻塞列表。'));
  });
}

async function uploadReleaseCover(workId, file) {
  if (!canWrite() || !file) return;
  if (!COVER_TYPES.includes(file.type)) {
    setCoverFeedback('error', '封面只支持 JPEG / PNG / WebP 图片。');
    return;
  }
  if (file.size > COVER_MAX_BYTES) {
    setCoverFeedback('error', `封面图片过大（${formatBytes(file.size)}，上限 5MB）。`);
    return;
  }
  setCoverFeedback('working', '正在上传封面…');
  showNotice('working', '正在上传封面…');
  setBusy(true);
  try {
    const data = await file.arrayBuffer();
    const response = await fetch(`/api/work-cover?workId=${encodeURIComponent(workId)}`, {
      method: 'POST', cache: 'no-store', credentials: 'same-origin', mode: 'same-origin', redirect: 'error',
      headers: { Accept: 'application/json', 'Content-Type': file.type, 'X-CSRF-Token': model.state.csrf },
      body: data
    });
    let body = null;
    try { body = await response.json(); } catch { body = null; }
    if (!response.ok || body?.ok !== true) {
      throw new RequestError(display(body?.error, `封面上传失败（HTTP ${response.status}）。`), response.ok ? 0 : response.status, body);
    }
    model.coverStamps.set(workId, Date.now());
    model.coverState.delete(workId);
    homeCoverRanks.delete(workId);
    await loadState();
    refreshReleaseDetailItems();
    renderAll();
    if (byId('release-dialog').open) renderReleaseDetails();
    setCoverFeedback('success', '封面已更新。');
    showNotice('success', '封面已更新。');
  } catch (error) {
    if (!error.status || error.status === 403 || error.status >= 500) model.stale = true;
    setCoverFeedback('error', error.message);
    showNotice('error', error.message);
  } finally {
    setBusy(false);
  }
}

function confirmRemoveCover(item) {
  if (!canWrite() || !item?.coverPath) return;
  openDecision({
    title: '移除封面？',
    text: `将删除作品 #${item.workId} 的封面文件（${item.coverPath}）。\n只删除库根 _封面 目录里的封面图片，不移动或删除游戏目录。`,
    label: '确认移除封面', danger: true,
    onConfirm: () => mutate('/api/work-cover/remove', { workId: item.workId }, '封面已移除。', {
      onSaved: () => {
        model.coverStamps.delete(item.workId);
        model.coverState.set(item.workId, 'missing');
        if (byId('release-dialog').open) {
          refreshReleaseDetailItems();
          renderReleaseDetails();
        }
      }
    })
  });
}

function releaseLocaleBlock(item) {
  const locale = model.state?.capabilities?.locale;
  const available = locale?.available === true;
  const choices = Array.isArray(locale?.choices) && locale.choices.length ? locale.choices : ['none', 'ja-JP', 'zh-CN'];
  return releaseBlock('区域模拟（Locale Emulator）', (section) => {
    const select = el('select');
    select.id = 'release-locale-select';
    selectValues(select, choices.map((value) => [value, LOCALE_LABEL.get(value) ?? value]), item.locale ?? 'none', 'none');
    select.dataset.blocked = String(!available);
    const save = makeButton('保存区域选择', 'button primary compact disk-action', () => saveReleaseLocale(item.id));
    save.id = 'release-locale-save';
    save.dataset.blocked = String(!available);
    const actions = el('div', 'form-actions');
    actions.append(save);
    const note = el('p', 'help');
    note.id = 'release-locale-note';
    note.textContent = available
      ? '已检测到 Locale Emulator：区域选择记录到数据库，启动时经 LEProc 包裹；不改动游戏文件。'
      : '未检测到 Locale Emulator，区域选择不可用；安装 Locale Emulator 后重启本地服务，或设置环境变量 LOCALE_EMULATOR_PATH。';
    section.append(field('启动时模拟区域', select), actions, note);
  });
}

function saveReleaseLocale(releaseId) {
  if (!canWrite()) return;
  const select = byId('release-locale-select');
  if (!select || select.disabled) return;
  mutate('/api/release-locale', { releaseId, locale: select.value }, '区域选择已保存。', {
    onSaved: () => {
      if (byId('release-dialog').open) {
        refreshReleaseDetailItems();
        renderReleaseDetails();
      }
    }
  });
}

function savePlanText(plan) {
  const totals = plan.totals ?? {};
  const lines = [`将备份 ${count(Number(totals.files) || 0)} 个文件（${formatBytes(totals.bytes)}），涉及 ${count(Number(totals.existing) || 0)} 个存档位置；缺失 ${count(Number(totals.missing) || 0)} 个位置。`];
  for (const location of asList(plan.locations)) {
    lines.push(`· ${saveKindName(location.kind)}：${display(location.path, '未记录路径')}${location.missing
      ? '（当前不存在，跳过）' : `（${count(Number(location.files) || 0)} 个文件，${formatBytes(location.bytes)}）`}`);
  }
  if (totals.skippedLinks) lines.push(`· 跳过链接 ${count(totals.skippedLinks)} 处（不跟随链接）`);
  lines.push('确认备份只把存档复制到仓库，不移动或删除本地存档。');
  return lines.join('\n');
}

function restorePlanText(plan) {
  const totals = plan.totals ?? {};
  const conflicts = asList(plan.conflicts);
  const lines = [`快照将还原 ${count(Number(totals.files) || 0)} 个文件：缺失 ${count(Number(totals.missing) || 0)}、内容相同 ${count(Number(totals.same) || 0)}、冲突 ${count(Number(totals.conflicts) || 0)}；仓库缺失 ${count(asList(plan.vaultMissing).length)}。`];
  for (const conflict of conflicts.slice(0, 20)) {
    lines.push(`· 冲突：${saveKindName(conflict.kind)} ${display(conflict.rel, '未记录文件')}（${RESTORE_REASON_LABEL.get(conflict.reason) ?? display(conflict.reason, '原因未知')}）`);
  }
  if (conflicts.length > 20) lines.push(`· …另有 ${count(conflicts.length - 20)} 个冲突未列出`);
  if (conflicts.length) lines.push('冲突不会被静默覆盖：请选择「用仓库版本覆盖」或「保留本地（跳过已有）」。');
  return lines.join('\n');
}

function releaseSaveVaultBlock(item) {
  const snapshots = asList(item.saveSnapshots);
  return releaseBlock('存档仓库', (section) => {
    section.append(el('p', 'help', '备份把存档复制到库根 _存档仓库 目录并记录清单；还原前先预览冲突，不会静默覆盖本地存档。'));
    const backupActions = el('div', 'form-actions');
    const planBackup = makeButton('预览备份', 'button secondary compact disk-action', () => previewSaveBackup(item.id));
    planBackup.id = 'save-plan-backup';
    const backup = makeButton('确认备份', 'button primary compact disk-action', () => backupSaves(item.id));
    backup.id = 'save-backup';
    backup.dataset.blocked = String(!model.savePlan || model.savePlan.releaseId !== item.id);
    backupActions.append(planBackup, backup);
    section.append(backupActions);
    const planBody = el('div', 'migration-result');
    planBody.id = 'save-plan-body';
    planBody.hidden = !(model.savePlan && model.savePlan.releaseId === item.id);
    if (!planBody.hidden) planBody.textContent = savePlanText(model.savePlan);
    section.append(planBody);

    section.append(el('h4', 'save-subtitle', `已备份快照（${count(snapshots.length)} 个）`));
    const snapshotList = el('ul', 'info-list save-snapshots');
    if (!snapshots.length) snapshotList.append(el('li', 'muted', '尚无备份快照；先预览备份再确认。'));
    for (const snapshot of snapshots) {
      const row = el('li');
      row.dataset.snapshotId = String(snapshot.id);
      row.append(el('span', 'badge kind', saveKindName(snapshot.kind)),
        el('span', '', formatTimestamp(snapshot.createdAt) || '未记录时间'),
        el('span', 'meta', formatBytes(snapshot.sizeBytes)),
        el('span', 'meta', display(snapshot.rootPath, '未记录仓库路径')));
      snapshotList.append(row);
    }
    section.append(snapshotList);

    const restoreControls = el('div', 'save-restore-controls');
    const select = el('select');
    select.id = 'save-snapshot-select';
    const selected = model.saveRestorePlan && snapshots.some((snapshot) => snapshot.id === model.saveRestorePlan.snapshotId)
      ? String(model.saveRestorePlan.snapshotId) : String(snapshots[0]?.id ?? '');
    selectValues(select, snapshots.map((snapshot) => [String(snapshot.id),
      `${formatTimestamp(snapshot.createdAt) || '未记录时间'} · ${saveKindName(snapshot.kind)} · ${formatBytes(snapshot.sizeBytes)}`]), selected, '');
    const planRestore = makeButton('预览还原', 'button secondary compact disk-action', () => previewSaveRestore());
    planRestore.id = 'save-plan-restore';
    planRestore.dataset.blocked = String(!snapshots.length);
    restoreControls.append(field('选择要还原的快照', select), planRestore);
    section.append(restoreControls);

    const restoreBody = el('div', 'migration-result');
    restoreBody.id = 'save-restore-body';
    restoreBody.hidden = !model.saveRestorePlan;
    if (model.saveRestorePlan) restoreBody.textContent = restorePlanText(model.saveRestorePlan);
    section.append(restoreBody);

    const ready = Boolean(model.saveRestorePlan && Number(select.value) === model.saveRestorePlan.snapshotId);
    const restoreActions = el('div', 'form-actions');
    const overwrite = makeButton('用仓库版本覆盖', 'button danger quiet compact disk-action', () => restoreSaves('overwrite'));
    overwrite.id = 'save-restore-overwrite';
    overwrite.dataset.blocked = String(!ready);
    const skip = makeButton('保留本地（跳过已有）', 'button secondary compact disk-action', () => restoreSaves('skip-existing'));
    skip.id = 'save-restore-skip';
    skip.dataset.blocked = String(!ready);
    restoreActions.append(overwrite, skip);
    section.append(restoreActions);
    select.addEventListener('change', () => {
      if (model.saveRestorePlan && Number(select.value) !== model.saveRestorePlan.snapshotId) {
        model.saveRestorePlan = null;
        renderReleaseDetails();
      }
    });

    section.append(el('h4', 'save-subtitle', '换机迁移包'));
    const packageInput = el('input');
    packageInput.type = 'text';
    packageInput.id = 'save-package-path';
    packageInput.placeholder = '把迁移包 zip 复制到本机后填写完整路径';
    const exportButton = makeButton('导出迁移包', 'button secondary compact disk-action', async () => {
      if (!canWrite()) return;
      setBusy(true);
      try {
        const result = await request('/api/save/export-package', { releaseId: item.id });
        section.querySelector('#save-package-result').textContent = `已导出：${result.zipPath ?? '完成'}（${formatBytes(result.bytes)}）`;
      } catch (error) {
        section.querySelector('#save-package-result').textContent = `导出失败：${error.message}`;
      } finally { setBusy(false); }
    });
    exportButton.disabled = !canWrite() || !snapshots.length;
    const importButton = makeButton('导入到当前版本', 'button primary compact disk-action', async () => {
      if (!canWrite() || !packageInput.value.trim()) return;
      setBusy(true);
      try {
        const result = await request('/api/save/import-package', {
          releaseId: item.id, zipPath: packageInput.value.trim(), confirm: true,
        });
        section.querySelector('#save-package-result').textContent = `已导入 ${result.imported} 个快照；刷新后可在上方还原。`;
        await loadState();
        renderAll();
        if (byId('release-dialog').open) renderReleaseDetails();
      } catch (error) {
        section.querySelector('#save-package-result').textContent = `导入失败：${error.message}`;
      } finally { setBusy(false); }
    });
    importButton.disabled = !canWrite();
    const packageActions = el('div', 'form-actions');
    packageActions.append(exportButton, importButton);
    const packageResult = el('p', 'help');
    packageResult.id = 'save-package-result';
    section.append(field('迁移包 zip 路径', packageInput), packageActions, packageResult);
  });
}

async function previewSaveBackup(releaseId) {
  if (!canWrite()) return;
  showNotice('working', '正在生成备份预览…');
  setBusy(true);
  try {
    const plan = await request(`/api/save/plan-backup?releaseId=${encodeURIComponent(releaseId)}`);
    if (!plan || typeof plan !== 'object' || !plan.totals || !Array.isArray(plan.locations)) {
      throw new RequestError('备份预览结果不完整。', 0);
    }
    model.savePlan = { ...plan, releaseId };
    clearNotice();
    if (byId('release-dialog').open) renderReleaseDetails();
  } catch (error) {
    if (!error.status || error.status === 403 || error.status >= 500) model.stale = true;
    showNotice('error', error.message);
  } finally {
    setBusy(false);
  }
}

function backupSaves(releaseId) {
  if (!canWrite() || !model.savePlan || model.savePlan.releaseId !== releaseId) return;
  mutate('/api/save/backup', { releaseId }, '存档备份完成。', {
    onSaved: () => {
      model.savePlan = null;
      model.saveRestorePlan = null;
      if (byId('release-dialog').open) {
        refreshReleaseDetailItems();
        renderReleaseDetails();
      }
    }
  });
}

async function previewSaveRestore() {
  if (!canWrite()) return;
  const select = byId('save-snapshot-select');
  const snapshotId = Number(select?.value);
  if (!Number.isSafeInteger(snapshotId) || snapshotId <= 0) return;
  showNotice('working', '正在生成还原预览…');
  setBusy(true);
  try {
    const plan = await request(`/api/save/plan-restore?snapshotId=${encodeURIComponent(snapshotId)}`);
    if (!plan || typeof plan !== 'object' || !plan.totals || !Array.isArray(plan.conflicts)) {
      throw new RequestError('还原预览结果不完整。', 0);
    }
    model.saveRestorePlan = plan;
    clearNotice();
    if (byId('release-dialog').open) renderReleaseDetails();
  } catch (error) {
    if (!error.status || error.status === 403 || error.status >= 500) model.stale = true;
    showNotice('error', error.message);
  } finally {
    setBusy(false);
  }
}

function restoreSaves(mode) {
  if (!canWrite()) return;
  const plan = model.saveRestorePlan;
  const select = byId('save-snapshot-select');
  if (!plan || !select || Number(select.value) !== plan.snapshotId) return;
  const conflicts = Number(plan.totals?.conflicts) || 0;
  const run = () => mutate('/api/save/restore',
    { snapshotId: plan.snapshotId, mode, ...(mode === 'overwrite' ? { confirmConflicts: true } : {}) },
    mode === 'overwrite' ? '已用仓库版本覆盖本地存档。' : '已保留本地文件，只补回缺失的存档。', {
      onSaved: () => {
        model.saveRestorePlan = null;
        if (byId('release-dialog').open) {
          refreshReleaseDetailItems();
          renderReleaseDetails();
        }
      }
    });
  if (mode === 'overwrite') {
    openDecision({
      title: '用仓库版本覆盖本地存档？',
      text: `快照 #${plan.snapshotId}\n将覆盖 ${count(Number(plan.totals?.overwrite) || 0)} 个本地文件，其中 ${count(conflicts)} 个与仓库内容不同（冲突）。\n覆盖不可自动撤销；如只想补回缺失文件，请改用「保留本地（跳过已有）」。`,
      label: '用仓库版本覆盖', danger: true, onConfirm: run
    });
    return;
  }
  run();
}

function trashReleaseButton(item, id, label) {
  const button = makeButton(label, 'button danger quiet compact disk-action', () => beginTrashRelease(item));
  button.id = id;
  button.disabled = !canWrite();
  return button;
}

function releaseDangerBlock(item) {
  const section = el('section', 'release-block release-danger');
  section.append(el('h3', '', '危险操作'));
  const actions = el('div', 'form-actions');
  actions.append(trashReleaseButton(item, 'release-trash', '移入垃圾桶'));
  section.append(actions, el('p', 'help', '移入垃圾桶只把当前版本的目录移动到库根 _垃圾桶，不删除文件，也不影响同作品的其他版本。可在「垃圾桶」视图还原。'));
  return section;
}

async function beginTrashRelease(item) {
  if (!canWrite()) return;
  showNotice('working', '正在统计版本目录…');
  setBusy(true);
  try {
    const plan = await request(`/api/trash/plan?releaseId=${encodeURIComponent(item.id)}`);
    if (!plan || plan.releaseId !== item.id || !Number.isFinite(Number(plan.filesCount)) || !Number.isFinite(Number(plan.sizeBytes))) {
      throw new RequestError('垃圾桶计划与所选版本不符或结果不完整。', 0);
    }
    clearNotice();
    openDecision({
      title: '将此版本移入垃圾桶？',
      text: `「${display(plan.workName, releaseName(item))}」的版本 #${item.id} · ${item.relPath}\n${display(plan.absolutePath, '')}\n\n将移动 ${count(Number(plan.filesCount))} 个文件（${formatBytes(plan.sizeBytes)}）到「_垃圾桶」。\n只移出这个版本，同作品的其他版本保留。此操作不会永久删除文件，可在「垃圾桶」视图还原。`,
      label: '确认移入垃圾桶', danger: true,
      onConfirm: () => moveReleaseToTrash(item.id)
    });
  } catch (error) {
    if (!error.status || error.status === 403 || error.status >= 500) model.stale = true;
    showNotice('error', error.message);
  } finally {
    setBusy(false);
  }
}

function moveReleaseToTrash(releaseId) {
  mutate('/api/trash', { releaseId }, '版本已移入垃圾桶。', {
    onSaved: () => {
      model.trashLoaded = false;
      if (byId('release-dialog').open) byId('release-dialog').close();
      loadTrash();
    }
  });
}

// ---------- 已入库详情：版本归组（合并作品 / 拆分版本） ----------
// 只改数据库里的作品与版本归属（release.work_id、work_tag、work 行），不移动磁盘文件。
function releaseGroupTargets(item) {
  const targets = new Map();
  for (const release of model.state?.releases ?? []) {
    if (release.workId === item.workId || targets.has(release.workId)) continue;
    targets.set(release.workId, release);
  }
  return [...targets.values()]
    .sort((a, b) => collator.compare(releaseName(a), releaseName(b)) || a.workId - b.workId);
}

function resetReleaseGroup(item) {
  model.releaseGroup = {
    itemId: item.id, mode: null, message: null,
    mergeTarget: '', mergePlan: null, mergePlanTarget: null, mergeLoading: false, mergeError: null,
    splitPlan: null, splitLoading: false, splitError: null, splitPreviewed: false,
    splitName: '', splitNameTouched: false, splitCopyTags: false
  };
}

function releaseGroupItem() {
  const group = model.releaseGroup;
  if (!group) return null;
  return model.releaseDetailItems.find((item) => item.id === group.itemId) ?? null;
}

function setReleaseGroupMessage(kind, text) {
  if (!model.releaseGroup) return;
  model.releaseGroup.message = { kind, text };
}

function mergePlanText(plan) {
  const summary = plan?.summary ?? {};
  const value = (key) => count(Number(summary[key]) || 0);
  return `将合并 ${value('works')} 个作品、${value('releases')} 个版本（含目标作品自身）到目标作品 #${count(Number(plan?.targetWorkId) || 0)}；`
    + `标签并集 ${value('tagsToMerge')} 个；合并后删除 ${value('deletedWorks')} 个来源作品。只改数据库版本归属，不移动文件。`;
}

function splitPlanText(plan, name) {
  return `当前作品「${display(plan?.workName, '未命名作品')}」（#${count(Number(plan?.workId) || 0)}）共有 `
    + `${count(Number(plan?.workReleaseCount) || 0)} 个版本；拆分后此版本会归到新作品「${display(name, display(plan?.suggestedName, '新作品'))}」。`
    + '只改数据库归属，不移动文件。';
}

function appendGroupWarnings(panel, id, warnings, title) {
  const box = el('div', 'group-warnings');
  box.id = id;
  box.setAttribute('role', 'alert');
  const list = el('ul', 'group-warning-list');
  const entries = asList(warnings);
  if (entries.length) {
    for (const entry of entries) {
      list.append(el('li', '', typeof entry === 'string' ? entry : display(entry?.message, display(entry?.code, '未知警告'))));
    }
  } else {
    list.append(el('li', 'muted', '没有额外警告。'));
  }
  box.append(el('strong', '', title), list);
  panel.append(box);
  return box;
}

function appendGroupError(panel, id, message) {
  const error = el('p', 'form-feedback group-error');
  error.id = id;
  error.dataset.kind = 'error';
  error.setAttribute('role', 'alert');
  if (message) error.textContent = message;
  else error.hidden = true;
  panel.append(error);
  return error;
}

function renderReleaseMergePanel(item, targets, locked) {
  const group = model.releaseGroup;
  const panel = el('div', 'group-panel');
  panel.id = 'release-merge-panel';
  if (!targets.length) {
    panel.append(el('p', 'help', '当前是库里唯一的作品，没有其他作品可作为合并目标；可以先用「拆分到新作品」再合并回去。'));
    return panel;
  }
  const select = el('select');
  select.id = 'release-merge-target';
  selectValues(select, [['', '请选择目标作品'], ...targets.map((target) => [String(target.workId),
    `${display(target.displayName, display(target.relPath, '未命名作品'))}${target.rj ? ` · ${target.rj}` : ''}（#${target.workId}）`])],
  group.mergeTarget ?? '', '');
  select.disabled = locked || group.mergeLoading;
  select.addEventListener('change', () => {
    group.mergeTarget = select.value;
    group.mergePlan = null;
    group.mergePlanTarget = null;
    group.mergeError = null;
    renderReleaseGrouping(item);
  });
  panel.append(field('目标作品（当前作品的所有版本会整体归入）', select));
  panel.append(el('p', 'help', '合并会把当前作品和所选目标作品的版本一起归到目标作品、标签取并集，并删除来源作品行；只改数据库关系，不移动任何文件。'));
  const ready = Boolean(group.mergePlan && group.mergePlanTarget === Number(group.mergeTarget));
  const preview = makeButton(group.mergeLoading ? '正在预览…' : '预览合并', 'button secondary compact disk-action',
    () => previewReleaseMerge(item));
  preview.id = 'release-merge-preview';
  preview.dataset.blocked = String(locked || group.mergeLoading || !group.mergeTarget);
  preview.disabled = preview.dataset.blocked === 'true';
  const confirm = makeButton('确认合并', 'button primary compact disk-action', () => confirmReleaseMerge(item));
  confirm.id = 'release-merge-confirm';
  confirm.dataset.blocked = String(locked || group.mergeLoading || !ready);
  confirm.disabled = confirm.dataset.blocked === 'true';
  const actions = el('div', 'form-actions');
  actions.append(preview, confirm);
  panel.append(actions);

  const summary = el('p', 'help group-summary');
  summary.id = 'release-merge-summary';
  if (group.mergePlan) summary.textContent = mergePlanText(group.mergePlan);
  else summary.hidden = true;
  panel.append(summary);
  if (group.mergePlan) appendGroupWarnings(panel, 'release-merge-warnings', group.mergePlan.warnings, '合并前请确认：');
  appendGroupError(panel, 'release-merge-error', group.mergeError);
  return panel;
}

function renderReleaseSplitPanel(item, locked) {
  const group = model.releaseGroup;
  const panel = el('div', 'group-panel');
  panel.id = 'release-split-panel';
  const input = el('input');
  input.type = 'text';
  input.id = 'release-split-name';
  input.maxLength = 120;
  input.autocomplete = 'off';
  input.placeholder = '新作品显示名（最多 120 字符）';
  input.value = group.splitName ?? '';
  input.disabled = locked || group.splitLoading;
  input.addEventListener('input', () => {
    group.splitName = input.value;
    group.splitNameTouched = true;
  });
  panel.append(field('新作品名', input));
  const copy = el('label', 'check-row');
  const checkbox = el('input');
  checkbox.type = 'checkbox';
  checkbox.id = 'release-split-copy-tags';
  checkbox.checked = Boolean(group.splitCopyTags);
  checkbox.disabled = locked || group.splitLoading;
  checkbox.addEventListener('change', () => { group.splitCopyTags = checkbox.checked; });
  copy.append(checkbox, el('span', '', '把原作品的标签复制到新作品'));
  panel.append(copy);
  panel.append(el('p', 'help', '拆分只把这个版本归到新作品，原作品保留其余版本（若只剩这一个版本，原作品会从列表消失）；只改数据库关系，不移动任何文件，可再合并回去。'));

  const preview = makeButton(group.splitLoading ? '正在预览…' : '预览拆分', 'button secondary compact disk-action',
    () => previewReleaseSplit(item));
  preview.id = 'release-split-preview';
  preview.dataset.blocked = String(locked || group.splitLoading);
  preview.disabled = preview.dataset.blocked === 'true';
  const confirm = makeButton('确认拆分', 'button primary compact disk-action', () => confirmReleaseSplit(item));
  confirm.id = 'release-split-confirm';
  const ready = Boolean(group.splitPreviewed && group.splitPlan && group.splitPlan.releaseId === item.id
    && group.splitPlan.canSplit && String(group.splitName ?? '').trim());
  confirm.dataset.blocked = String(locked || group.splitLoading || !ready);
  confirm.disabled = confirm.dataset.blocked === 'true';
  const actions = el('div', 'form-actions');
  actions.append(preview, confirm);
  panel.append(actions);

  const summary = el('p', 'help group-summary');
  summary.id = 'release-split-summary';
  if (group.splitPreviewed && group.splitPlan) summary.textContent = splitPlanText(group.splitPlan, group.splitName);
  else summary.hidden = true;
  panel.append(summary);
  if (group.splitPreviewed && group.splitPlan) appendGroupWarnings(panel, 'release-split-warnings', group.splitPlan.warnings, '拆分前请确认：');
  appendGroupError(panel, 'release-split-error', group.splitError);
  return panel;
}

function renderReleaseGrouping(item) {
  const holder = byId('release-group');
  if (!holder || !model.state) return;
  if (!model.releaseGroup || model.releaseGroup.itemId !== item.id) resetReleaseGroup(item);
  const group = model.releaseGroup;
  const targets = releaseGroupTargets(item);
  const locked = !canWrite();
  holder.replaceChildren();
  holder.append(el('h3', '', '版本归组'));
  const note = el('p', 'help');
  note.id = 'release-group-note';
  note.textContent = `当前作品 #${count(Number(item.workId) || 0)} · ${display(item.displayName, display(item.relPath, '未命名作品'))}`
    + `${item.rj ? `（${item.rj}）` : ''}。合并作品或拆分版本只改数据库里的归属关系，不移动、不删除任何文件。`;
  holder.append(note);
  const status = el('p', 'form-feedback');
  status.id = 'release-group-status';
  status.setAttribute('role', 'status');
  if (group.message) {
    status.dataset.kind = group.message.kind;
    status.textContent = group.message.text;
  } else {
    status.hidden = true;
  }
  holder.append(status);
  const actions = el('div', 'form-actions release-group-actions');
  const mergeToggle = makeButton('合并到其他作品', 'button secondary compact disk-action', () => toggleReleaseGroupMode('merge'));
  mergeToggle.id = 'release-merge-toggle';
  mergeToggle.setAttribute('aria-expanded', String(group.mode === 'merge'));
  mergeToggle.dataset.blocked = String(locked || !targets.length);
  mergeToggle.disabled = mergeToggle.dataset.blocked === 'true';
  if (!targets.length) mergeToggle.title = '没有其他作品可合并';
  const splitToggle = makeButton('拆分到新作品', 'button secondary compact disk-action', () => toggleReleaseGroupMode('split'));
  splitToggle.id = 'release-split-toggle';
  splitToggle.setAttribute('aria-expanded', String(group.mode === 'split'));
  splitToggle.dataset.blocked = String(locked);
  splitToggle.disabled = splitToggle.dataset.blocked === 'true';
  actions.append(mergeToggle, splitToggle);
  holder.append(actions);
  if (!targets.length) {
    holder.append(el('p', 'help group-hint', '当前只有一个作品，暂时没有可合并的目标作品。'));
  }
  if (group.mode === 'merge') holder.append(renderReleaseMergePanel(item, targets, locked));
  if (group.mode === 'split') holder.append(renderReleaseSplitPanel(item, locked));
}

function toggleReleaseGroupMode(mode) {
  const item = releaseGroupItem();
  if (!item || !model.releaseGroup || !canWrite()) return;
  model.releaseGroup.mode = model.releaseGroup.mode === mode ? null : mode;
  renderReleaseGrouping(item);
}

async function previewReleaseMerge(item) {
  const group = model.releaseGroup;
  if (!group || group.itemId !== item.id || group.mergeLoading || !canWrite()) return;
  const targetWorkId = Number(group.mergeTarget);
  if (!Number.isSafeInteger(targetWorkId) || targetWorkId <= 0 || targetWorkId === item.workId) return;
  group.mergeLoading = true;
  group.mergeError = null;
  group.mergePlan = null;
  group.mergePlanTarget = null;
  renderReleaseGrouping(item);
  try {
    const plan = await request(`/api/versions/merge/plan?workIds=${item.workId},${targetWorkId}&targetWorkId=${targetWorkId}`);
    if (model.releaseGroup !== group || group.itemId !== item.id || Number(group.mergeTarget) !== targetWorkId) return;
    if (!plan || typeof plan !== 'object' || plan.targetWorkId !== targetWorkId || !plan.summary
      || !Array.isArray(plan.warnings) || !Array.isArray(plan.entries)) {
      throw new RequestError('合并预览结果不完整。', 0);
    }
    group.mergePlan = plan;
    group.mergePlanTarget = targetWorkId;
    group.mergeError = null;
    clearNotice();
  } catch (error) {
    group.mergePlan = null;
    group.mergePlanTarget = null;
    group.mergeError = error.message;
    if (!error.status || error.status === 403 || error.status >= 500) model.stale = true;
  } finally {
    group.mergeLoading = false;
    if (model.releaseGroup === group) renderReleaseGrouping(item);
  }
}

function confirmReleaseMerge(item) {
  const group = model.releaseGroup;
  const plan = group?.mergePlan;
  const targetWorkId = Number(group?.mergeTarget);
  if (!canWrite() || !plan || plan.targetWorkId !== targetWorkId || targetWorkId === item.workId) return;
  const target = model.state.releases.find((release) => release.workId === targetWorkId);
  const targetName = target ? releaseName(target) : `作品 #${targetWorkId}`;
  const summary = plan.summary ?? {};
  openDecision({
    title: '确认合并版本归属？',
    text: `将把「${releaseName(item)}」（作品 #${item.workId}）的全部版本归入「${targetName}」（作品 #${targetWorkId}）。\n`
      + `涉及 ${count(Number(summary.works) || 0)} 个作品、${count(Number(summary.releases) || 0)} 个版本；标签并集 ${count(Number(summary.tagsToMerge) || 0)} 个；合并后删除 ${count(Number(summary.deletedWorks) || 0)} 个来源作品。\n\n`
      + '只修改数据库里的版本归属与标签并集，不移动、不删除任何磁盘文件；之后可用「拆分到新作品」恢复。',
    label: '确认合并',
    onConfirm: () => mutate('/api/versions/merge',
      { workIds: [item.workId, targetWorkId], targetWorkId, confirm: true },
      '版本归属已合并（只改数据库，未移动文件）。', {
        onSaved: (response) => {
          const mergedInto = Number(response?.targetWorkId) || targetWorkId;
          const versions = model.state.releases.filter((release) => release.workId === mergedInto);
          if (byId('release-dialog').open) byId('release-dialog').close();
          if (versions.length) showReleaseDetails(versions);
          setReleaseGroupMessage('success', '版本归属已合并（只改数据库，未移动文件）。');
          if (byId('release-dialog').open) renderReleaseDetails();
        },
        onError: (error) => {
          const group = model.releaseGroup;
          if (group && group.itemId === item.id) {
            group.mergeError = (!error.status || error.status === 403 || error.status >= 500)
              ? `${error.message} 本次合并结果尚未核对，请刷新后再操作。` : error.message;
            if (!error.status || error.status === 403 || error.status >= 500) model.stale = true;
            renderReleaseGrouping(item);
          }
          return true;
        }
      })
  });
}

async function previewReleaseSplit(item) {
  const group = model.releaseGroup;
  if (!group || group.itemId !== item.id || group.splitLoading || !canWrite()) return;
  group.splitLoading = true;
  group.splitError = null;
  group.splitPreviewed = false;
  renderReleaseGrouping(item);
  try {
    const plan = await request(`/api/versions/split/plan?releaseId=${item.id}`);
    if (model.releaseGroup !== group || group.itemId !== item.id) return;
    if (!plan || typeof plan !== 'object' || plan.releaseId !== item.id || typeof plan.workReleaseCount !== 'number'
      || !Array.isArray(plan.warnings)) {
      throw new RequestError('拆分预览结果不完整。', 0);
    }
    if (plan.workId !== item.workId) {
      throw new RequestError('作品归属已变动，请关闭详情后刷新再试。', 0);
    }
    group.splitPlan = plan;
    group.splitPreviewed = Boolean(plan.canSplit);
    if (!group.splitNameTouched || !String(group.splitName ?? '').trim()) {
      group.splitName = plan.suggestedName;
      group.splitNameTouched = false;
    }
    group.splitError = null;
    clearNotice();
  } catch (error) {
    group.splitPlan = null;
    group.splitPreviewed = false;
    group.splitError = error.message;
    if (!error.status || error.status === 403 || error.status >= 500) model.stale = true;
  } finally {
    group.splitLoading = false;
    if (model.releaseGroup === group) renderReleaseGrouping(item);
  }
}

function confirmReleaseSplit(item) {
  const group = model.releaseGroup;
  const plan = group?.splitPlan;
  const displayName = String(group?.splitName ?? '').trim();
  if (!canWrite() || !group?.splitPreviewed || !plan || plan.releaseId !== item.id || !plan.canSplit) return;
  if (!displayName) {
    group.splitError = '请输入新作品名。';
    renderReleaseGrouping(item);
    return;
  }
  if (displayName.length > 120) {
    group.splitError = '新作品名过长（最多 120 字符）。';
    renderReleaseGrouping(item);
    return;
  }
  openDecision({
    title: '确认拆分到新作品？',
    text: `将把版本 #${item.id}（${display(item.relPath, '未记录目录')}）从「${display(plan.workName, releaseName(item))}」（作品 #${plan.workId}，共 ${count(Number(plan.workReleaseCount) || 0)} 个版本）拆到新作品「${displayName}」。\n`
      + `${group.splitCopyTags ? '新作品会复制原作品的标签。' : '新作品不复制原作品标签。'}\n\n`
      + '只修改数据库里的版本归属，不移动、不删除任何磁盘文件；之后可以再合并回去。',
    label: '确认拆分',
    onConfirm: () => mutate('/api/versions/split',
      { releaseId: item.id, displayName, ...(group.splitCopyTags ? { copyTags: true } : {}), confirm: true },
      '版本已拆分到新作品（只改数据库关系，未移动文件）。', {
        onSaved: (response) => {
          const releaseId = Number(response?.releaseId) || item.id;
          const fresh = model.state.releases.find((release) => release.id === releaseId);
          if (byId('release-dialog').open) byId('release-dialog').close();
          if (fresh) showReleaseDetails([fresh]);
          setReleaseGroupMessage('success',
            `已将版本 #${releaseId} 拆分到新作品「${display(response?.displayName, displayName)}」（只改数据库关系，未移动文件）。`);
          if (byId('release-dialog').open) renderReleaseDetails();
        },
        onError: (error) => {
          const group = model.releaseGroup;
          if (group && group.itemId === item.id) {
            group.splitError = (!error.status || error.status === 403 || error.status >= 500)
              ? `${error.message} 本次拆分结果尚未核对，请刷新后再操作。` : error.message;
            if (!error.status || error.status === 403 || error.status >= 500) model.stale = true;
            renderReleaseGrouping(item);
          }
          return true;
        }
      })
  });
}

function renderReleaseDescription(item) {
  const holder = byId('release-description');
  if (!holder) return;
  holder.replaceChildren();
  if (item.description) {
    const details = el('details', 'release-description-box');
    details.open = !item.descriptionIsLegacyJapanese;
    const source = item.descriptionIsLegacyJapanese ? 'DLsite 日文原文'
      : releaseDescriptionSource(item.descriptionSource);
    details.append(el('summary', '', `简介 · ${source}`));
    details.append(el('p', '', item.description));
    holder.append(details);
    if (!item.descriptionIsLegacyJapanese) return;
  }
  const summary = el('details', 'release-description-box');
  summary.open = true;
  summary.append(el('summary', '', '游戏简介'), el('p', '', '暂无简体中文简介。'));
  if (item.rj) summary.append(workDescriptionButton(item, () => renderReleaseDescription(item)));
  holder.prepend(summary);
}

function renderReleaseDetails({ keepMetadata = false } = {}) {
  const item = model.releaseDetailItems.find((candidate) => String(candidate.id) === byId('release-version').value);
  if (!item) return;
  const dialog = byId('release-dialog');
  const drawer = dialog.classList.contains('is-drawer');
  const importReview = dialog.classList.contains('is-import-review');
  byId('release-title').textContent = drawer ? display(item.titleJp, releaseName(item)) : releaseName(item);
  const context = byId('release-review-context');
  context.hidden = !importReview;
  if (importReview) {
    context.textContent = `新游戏资料审核  /  本地版本 #${item.id}`;
    byId('release-detail-actions').replaceChildren(makeButton('关闭', 'button secondary compact', () => dialog.close()));
    if (!keepMetadata) renderReleaseMetadataSearch(item);
    updateControls();
    return;
  }
  const hero = byId('release-hero-cover');
  hero.hidden = true;
  hero.replaceChildren();
  if (item.coverPath) {
    const thumb = coverThumb(item.workId, 'bc-release-cover');
    const image = thumb.querySelector('img');
    if (image) {
      hero.append(thumb);
      image.loading = 'eager';
      image.addEventListener('load', () => { if (hero.firstChild === thumb) hero.hidden = false; });
      image.addEventListener('error', () => { if (hero.firstChild === thumb) hero.hidden = true; });
    }
  }
  const list = byId('release-details');
  list.replaceChildren();
  for (const [label, value] of [['版本', `#${item.id}`], ['RJ 番号', item.rj], ['日文原名', item.titleJp], ['中文名', item.titleCnRaw],
    ['社团', item.circle], ['发售日', item.releaseDate], ['分类', categoryName(item.category)], ['引擎', engineName(item.engine)],
    ['翻译状态', model.state.options.find((option) => option.id === item.tsId)?.label ?? '未标注'],
    ['版本状态', releaseStatusName(item.status)],
    ['补丁', item.hasPatch ? '有' : '未登记'], ['全CG存档', item.hasFullsave ? '有' : '未登记'],
    ['平台', item.platform], ['别名', item.alias], ['备注', item.note]]) addDetail(list, label, value);
  addDetail(list, '目录', [item.root, item.relPath].filter(Boolean).join(' / '), { path: true, wide: true });
  addDetail(list, '入口', item.exeRel, { path: true, wide: true });
  addDetail(list, '启动文件（原登记）', item.launchRel, { path: true, wide: true });
  if (supportsLaunchMethods(item)) addDetail(list, '启动方式', launchMethodDescription(item.launchPreference), { path: true, wide: true });
  addDetail(list, '库根', item.libraryRootLabel);
  addDetail(list, '累计时长', formatDuration(item.totalSeconds));
  addDetail(list, '游玩次数', playCountText(item));
  addDetail(list, '最近启动', item.lastPlayedAt ? formatTimestamp(item.lastPlayedAt) : '未记录');
  if (item.playing) addDetail(list, '运行状态', '运行中');
  renderReleaseDescription(item);
  renderReleaseTags(item);
  renderReleaseFlags(item);
  renderReleaseGroups(item);
  renderReleaseDraft(item);
  renderReleaseEdit(item);
  renderReleaseGrouping(item);
  renderReleaseInfo(item);
  if (!keepMetadata) renderReleaseMetadataSearch(item);
  renderReleaseExtras(item);
  const actions = byId('release-detail-actions');
  actions.replaceChildren(releaseActions(item, false));
  actions.append(releaseFavoriteButton(item));
  if (model.state.capabilities?.launchRelease && supportsLaunchMethods(item)) {
    const editMethod = makeButton('启动方式设置', 'button secondary compact desktop-action', () => {
      if (canWrite()) openLaunchMethod(item, { edit: true });
    });
    editMethod.id = 'release-launch-method-edit';
    editMethod.dataset.blocked = String(Boolean(item.launchMethodUnavailableReason));
    editMethod.disabled = !canWrite() || Boolean(item.launchMethodUnavailableReason);
    actions.append(editMethod);
  }
  actions.append(makeButton('关闭', 'button secondary', () => byId('release-dialog').close()));
  appendMtoolLaunchRecommendation(actions, item, () => byId('release-dialog').open && currentReleaseItem()?.id === item.id);
}

// 手动排序：仅封面墙/作品卡片启用拖拽；拖完按 DOM 顺序写入手动顺序。
let manualDragCard = null;
function setupManualDrag(holder, sortMode) {
  const cards = [...holder.querySelectorAll('[data-work-id]')];
  for (const card of cards) {
    card.draggable = sortMode === 'manual';
    card.classList.toggle('is-manual-drag', sortMode === 'manual');
    if (!card.dataset.manualDragBound) {
      card.dataset.manualDragBound = '1';
      card.addEventListener('dragstart', (event) => {
        if (!card.draggable) { event.preventDefault(); return; }
        manualDragCard = card;
        card.classList.add('is-dragging');
        event.dataTransfer.effectAllowed = 'move';
        event.dataTransfer.setData('text/plain', card.dataset.workId);
      });
      card.addEventListener('dragend', () => {
        card.classList.remove('is-dragging');
        manualDragCard = null;
      });
      card.addEventListener('dragover', (event) => {
        if (!manualDragCard || manualDragCard === card) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'move';
      });
      card.addEventListener('drop', (event) => {
        if (!manualDragCard || manualDragCard === card) return;
        event.preventDefault();
        const rect = card.getBoundingClientRect();
        const after = event.clientY > rect.top + rect.height / 2;
        card.parentElement.insertBefore(manualDragCard, after ? card.nextSibling : card);
        const workIds = [...card.parentElement.querySelectorAll('[data-work-id]')].map((node) => Number(node.dataset.workId));
        manualDragCard.classList.remove('is-dragging');
        manualDragCard = null;
        mutate('/api/work-order', { workIds }, '手动顺序已保存。', {
          onSaved: () => { model.manualOrderDirty = false; },
        });
      });
    }
  }
}
function renderLibraryFilters() {
  const items = model.state.releases;
  const usage = new Map();
  for (const item of items) {
    const key = item.tsId == null ? NO_VALUE : item.tsId;
    usage.set(key, (usage.get(key) ?? 0) + 1);
  }
  const countText = (value) => `（${count(value === '' ? items.length : (usage.get(value) ?? 0))} 条）`;
  const filter = byId('library-status');
  selectValues(filter, [
    ['', `全部翻译状态${countText('')}`], [NO_VALUE, `未标注${countText(NO_VALUE)}`],
    ...optionsList().map((option) => [String(option.id),
      `${option.label}${option.visible ? '' : '（已隐藏）'}${countText(option.id)}`])
  ], filter.value, '');
  const batch = byId('batch-status');
  selectValues(batch, [['', '请选择目标状态'], ...assignmentOptions()], batch.value, '');
  const releaseStatus = byId('library-release-status');
  selectValues(releaseStatus, [['', '全部版本状态'], ...RELEASE_STATUS_OPTIONS], releaseStatus.value, '');
  const rootFilter = byId('library-root');
  const roots = asList(model.state.libraryRoots);
  selectValues(rootFilter, [['', '全部库根'], ...roots.map((root) => [String(root.id),
    `${display(root.label, root.path)}${root.isDefault ? '（默认）' : ''}${root.online ? '' : '（离线）'}`])], rootFilter.value, '');
  const tags = asList(model.state.tags);
  const tagFilter = byId('library-tag');
  selectValues(tagFilter, [['', '全部标签'], ...tags.map((tag) => [tag.label, `${tag.label}（${count(tag.count)}）`])],
    tagFilter.value, '');
  const engineFilter = byId('library-engine');
  const engines = [...new Set(items.map((item) => item.engine ?? 'unknown'))];
  engines.sort((a, b) => collator.compare(engineName(a), engineName(b)));
  selectValues(engineFilter, [['', '全部引擎'], ...engines.map((engine) => [engine, engineName(engine)])], engineFilter.value, '');
  const tagOptions = byId('batch-tag-options');
  if (tagOptions) tagOptions.replaceChildren(...tags.map((tag) => makeOption(tag.label, tag.label)));
  renderTranslationChips();
}

// ---------- 翻译状态快捷 chips（保留 #library-status 作为无障碍/兼容入口，两者同步） ----------
function renderTranslationChips() {
  const holder = byId('library-status-chips');
  if (!holder) return;
  const entries = [['', '全部'], ...optionsList(true).map((option) => [String(option.id), option.label])];
  // 没有任何可见翻译状态时整行隐藏（「全部」单独出现没有意义）。
  holder.hidden = entries.length <= 1;
  if (holder.hidden) {
    holder.replaceChildren();
    return;
  }
  const current = byId('library-status').value;
  holder.replaceChildren(...entries.map(([value, label]) => {
    const chip = el('button', 'chip translation-chip', label);
    chip.type = 'button';
    chip.dataset.value = value;
    chip.setAttribute('aria-pressed', String(value === current));
    chip.addEventListener('click', () => selectTranslationStatus(value));
    return chip;
  }));
}

// 只改选中态，不重建 chips：select 变化 / 重新渲染后保持同步。
function syncTranslationChips() {
  const holder = byId('library-status-chips');
  if (!holder || holder.hidden) return;
  const current = byId('library-status').value;
  for (const chip of holder.querySelectorAll('.translation-chip')) {
    chip.setAttribute('aria-pressed', String(chip.dataset.value === current));
  }
}

function selectTranslationStatus(value) {
  const select = byId('library-status');
  if (select.value === value) {
    syncTranslationChips();
    return;
  }
  select.value = value;
  select.dispatchEvent(new Event('change', { bubbles: true }));
  syncTranslationChips();
}

const LIBRARY_SORTS = new Map([
  ['default', null],
  ['rj', (a, b) => (a.rj ? 0 : 1) - (b.rj ? 0 : 1) ||
    collator.compare(a.rj ?? '', b.rj ?? '') || collator.compare(releaseName(a), releaseName(b)) || a.id - b.id],
  ['name', (a, b) => collator.compare(releaseName(a), releaseName(b)) || a.id - b.id],
  ['lastPlayed', (a, b) => (b.lastPlayedAt ? 1 : 0) - (a.lastPlayedAt ? 1 : 0) ||
    String(b.lastPlayedAt ?? '').localeCompare(String(a.lastPlayedAt ?? '')) ||
    collator.compare(releaseName(a), releaseName(b)) || a.id - b.id],
  ['seconds', (a, b) => (Number(b.totalSeconds) || 0) - (Number(a.totalSeconds) || 0) ||
    collator.compare(releaseName(a), releaseName(b)) || a.id - b.id],
  ['launchCount', (a, b) => (Number(b.playCount) || 0) - (Number(a.playCount) || 0) ||
    collator.compare(releaseName(a), releaseName(b)) || a.id - b.id],
  ['addedDesc', (a, b) => String(b.addedAt ?? '').localeCompare(String(a.addedAt ?? '')) ||
    (Number(b.id) || 0) - (Number(a.id) || 0)],
  ['addedAsc', (a, b) => String(a.addedAt ?? '').localeCompare(String(b.addedAt ?? '')) ||
    (Number(a.id) || 0) - (Number(b.id) || 0)],
  ['releaseDateDesc', (a, b) => String(b.releaseDate ?? '').localeCompare(String(a.releaseDate ?? '')) ||
    collator.compare(releaseName(a), releaseName(b))],
  ['releaseDateAsc', (a, b) => String(a.releaseDate ?? '').localeCompare(String(b.releaseDate ?? '')) ||
    collator.compare(releaseName(a), releaseName(b))],
  ['nameJp', (a, b) => collator.compare(a.titleJp || releaseName(a), b.titleJp || releaseName(b)) || a.id - b.id],
  ['circle', (a, b) => collator.compare(a.circle ?? '', b.circle ?? '') || collator.compare(releaseName(a), releaseName(b))],
  ['status', (a, b) => ({ playing: 0, unplayed: 1, completed: 2, dropped: 3 }[a.status ?? 'unplayed'] ?? 1)
    - ({ playing: 0, unplayed: 1, completed: 2, dropped: 3 }[b.status ?? 'unplayed'] ?? 1)
    || collator.compare(releaseName(a), releaseName(b))],
  ['category', (a, b) => collator.compare(categoryName(a.category), categoryName(b.category)) ||
    collator.compare(releaseName(a), releaseName(b))],
  ['engine', (a, b) => collator.compare(engineName(a.engine), engineName(b.engine)) ||
    collator.compare(releaseName(a), releaseName(b))],
  ['favorite', (a, b) => (Number(b.favorite) || 0) - (Number(a.favorite) || 0) ||
    String(b.addedAt ?? '').localeCompare(String(a.addedAt ?? ''))],
  ['rating', (a, b) => (Number(b.rating) || 0) - (Number(a.rating) || 0) ||
    collator.compare(releaseName(a), releaseName(b))],
  ['manual', (a, b) => (Number(a.manualOrder) || 0) - (Number(b.manualOrder) || 0) ||
    Number(a.id) - Number(b.id)],
  ['random', () => Math.random() - 0.5]
]);

function sortLibrary(matches, mode) {
  const compare = LIBRARY_SORTS.get(mode);
  if (compare) matches.sort(compare);
  return matches;
}

// 作品卡片（查看方式=作品卡片）：一个作品一张卡片，列出匹配/总版本数与搜索命中。
function libraryWorkCard(versions, workCounts, words) {
  const item = versions[0];
  const card = el('article', 'library-work');
  card.dataset.workId = String(item.workId);
  const title = el('h3');
  appendHighlight(title, releaseName(item), words);
  card.append(coverThumb(item.workId), title, el('p', 'meta', [item.rj, item.circle].filter(Boolean).join(' · ')),
    el('p', 'meta', `匹配 ${count(versions.length)} / ${count(workCounts.get(item.workId))} 个版本`));
  appendSearchHits(card, versions.flatMap((version) => model.libraryHits.get(version.id)), words);
  card.append(makeButton('查看作品详情', 'button secondary compact', () => showReleaseDetails(versions)));
  return card;
}

// 封面墙卡片（查看方式=封面墙）：大封面 + 简体中文名/日文名 + RJ + 翻译状态 + 版本数；整卡可点开详情。
function libraryCoverCard(versions, workCounts, options, words) {
  const item = versions[0];
  const card = el('article', 'cover-card');
  card.dataset.workId = String(item.workId);
  card.tabIndex = -1;
  card.setAttribute('role', 'group');
  card.setAttribute('aria-label', `作品：${coverName(item)}`);
  const open = () => showReleaseDetails(versions, { drawer: true });
  card.addEventListener('click', (event) => {
    if (event.target instanceof Element && event.target.closest('a, button')) return;
    open();
  });
  const openButton = makeButton('版本详情', 'button secondary compact cover-open-details', open);
  openButton.setAttribute('aria-label', `打开作品详情：${coverName(item)}`);
  openButton.dataset.favoriteFocus = 'library-open:' + item.workId;
  const frame = el('div', 'cover-frame');
  const thumb = coverThumb(item.workId);
  thumb.classList.add('cover-frame-image');
  thumb.addEventListener('click', (event) => {
    if (thumb.dataset.coverState !== 'present') return;
    event.stopPropagation();
    openCoverLightbox(item, versions, options);
  });
  const hover = el('span', 'cover-hover');
  hover.append(el('span', 'cover-hover-title', coverName(item)));
  const hoverMeta = [item.circle, options.get(item.tsId)?.label ?? (item.tsId == null ? '未标注' : '未知状态')].filter(Boolean).join(' · ');
  if (hoverMeta) hover.append(el('span', 'cover-hover-meta', hoverMeta));
  frame.append(thumb, hover, favoriteToggle(item, { iconOnly: true, key: 'library-star:' + item.workId }));
  if (model.coverState.get(item.workId) !== 'missing') {
    frame.append(makeButton('查看大图', 'button primary compact cover-zoom', (event) => {
      event.stopPropagation();
      openCoverLightbox(item, versions, options);
    }));
  }
  card.append(frame);
  const title = el('h3');
  appendHighlight(title, coverName(item), words);
  card.append(title);
  if (item.titleJp && item.titleJp !== title.textContent) card.append(el('p', 'cover-meta cover-title-jp', item.titleJp));
  const metaText = [item.rj, item.circle].filter(Boolean).join(' · ');
  if (metaText) card.append(el('p', 'cover-meta', metaText));
  const badge = el('p', 'cover-meta cover-status');
  badge.append(el('span', 'badge', options.get(item.tsId)?.label ?? (item.tsId == null ? '未标注' : '未知状态')),
    el('span', 'cover-version-count', `共 ${count(workCounts.get(item.workId))} 个版本`));
  card.append(badge, openButton);
  appendSearchHits(card, versions.flatMap((version) => model.libraryHits.get(version.id)), words);
  return card;
}

function openCoverLightbox(item, versions, options, series) {
  const dialog = byId('cover-lightbox');
  if (model.coverState.get(item.workId) === 'missing') return;
  const title = series?.name ?? coverName(item);
  const subtitle = series ? series.titleJp : item.titleJp;
  byId('cover-lightbox-title').textContent = title;
  byId('cover-lightbox-subtitle').textContent = subtitle && subtitle !== title ? subtitle : '';
  byId('cover-lightbox-details').textContent = [
    item.rj,
    item.circle,
    options.get(item.tsId)?.label ?? (item.tsId == null ? '未标注' : '未知状态'),
    `共 ${count(versions.length)} 个版本`,
  ].filter(Boolean).join(' · ');
  const image = byId('cover-lightbox-image');
  image.alt = `${title} 封面`;
  image.src = coverUrl(item.workId);
  dialog.showModal();
}

const LIBRARY_VIEW_LABELS = { details: '详情', coverwall: '网格', versions: '列表', works: '作品卡片' };

function syncLibraryViewTabs() {
  const select = byId('library-layout');
  const holder = document.querySelector('.library-view-tabs');
  if (!select || !holder) return;
  for (const button of holder.querySelectorAll('[data-layout]')) {
    const active = button.dataset.layout === select.value;
    button.setAttribute('aria-pressed', String(active));
    button.classList.toggle('is-active', active);
  }
  const hint = byId('library-view-hint');
  if (hint) hint.textContent = `当前：${LIBRARY_VIEW_LABELS[select.value] ?? '版本列表'}`;
}

async function loadDrafts() {
  if (model.draftsLoading) return;
  model.draftsLoading = true;
  try {
    const data = await request('/api/archive-drafts');
    model.drafts = asList(data.items);
    model.draftsLoaded = true;
    renderIntake();
    // Only the draft controls depend on this response. Rebuilding facts or descriptions
    // here would discard the user's text selection (and potentially move the scroll anchor).
    const release = byId('release-dialog')?.open && currentReleaseItem();
    if (release) renderReleaseDraft(release);
    if (model.reviewId) renderReviewDetail();
  } catch (error) {
    showNotice('error', `读取归档草稿失败：${error.message}`);
  } finally { model.draftsLoading = false; }
}

function draftCandidateNode(draft, source, candidate) {
  const node = el('article', 'draft-candidate');
  if (candidate.coverUrl) {
    const image = el('img', 'draft-candidate-cover');
    image.loading = 'lazy';
    image.alt = candidate.titleJp || candidate.title || candidate.rj || '封面';
    image.src = `/api/metadata/cover?url=${encodeURIComponent(candidate.coverUrl)}`;
    image.addEventListener('error', () => image.remove());
    node.append(image);
  }
  const body = el('div', 'draft-candidate-body');
  body.append(el('strong', '', candidate.titleJp || candidate.title || candidate.rj || candidate.id));
    body.append(el('p', 'meta', [
    source === 'dlsite' ? candidate.rj : candidate.id,
    source === 'dlsite' ? candidate.circle : ((candidate.developers ?? []).join(' / ') || candidate.circle),
    candidate.releaseDate,
    candidate.rating ? `★ ${candidate.rating}` : null,
  ].filter(Boolean).join(' · ')));
  if (candidate.tags?.length) body.append(el('p', 'meta', candidate.tags.slice(0, 6).join('、')));
  const use = makeButton('采用这个版本', 'button primary compact', () => {
    selectDraftCandidate(draft, source, candidate);
  });
  use.disabled = !canWrite();
  body.append(use);
  node.append(body);
  return node;
}

async function searchDraft(draft, source) {
  if (!canWrite()) return;
  const holder = byId(`draft-results-${draft.id}`);
  if (!holder) return;
  holder.replaceChildren(el('p', 'muted', source === 'dlsite' ? '正在检索 DLsite…' : '正在检索 VNDB（有频率限制）…'));
  setBusy(true);
  try {
    const query = draft.selectedMetadata?.titleJp || draft.title;
    let data;
    if (source === 'dlsite') data = await request(`/api/dlsite/lookup?q=${encodeURIComponent(query)}`);
    else if (source === '2dfan') data = await request(`/api/metadata/2dfan?q=${encodeURIComponent(query)}`);
    else data = await request(`/api/metadata/vndb?q=${encodeURIComponent(query)}`);
    const candidates = source === 'dlsite' ? asList(data.candidates) : asList(data.results);
    holder.replaceChildren(...(candidates.length
      ? candidates.slice(0, 8).map((candidate) => draftCandidateNode(draft, source, candidate))
      : [el('p', 'muted', '没有找到候选。')]));
  } catch (error) {
    holder.replaceChildren(el('p', 'form-feedback error', error.message));
  } finally { setBusy(false); }
}

async function searchDraftBoth(draft) {
  if (!canWrite()) return;
  const holder = byId(`draft-results-${draft.id}`);
  if (!holder) return;
  holder.replaceChildren(el('p', 'muted', '正在同时检索 DLsite 和 VNDB…'));
  setBusy(true);
  try {
    const query = draft.selectedMetadata?.titleJp || draft.title;
    const [dlResult, vnResult] = await Promise.allSettled([
      request(`/api/dlsite/lookup?q=${encodeURIComponent(query)}`),
      request(`/api/metadata/vndb?q=${encodeURIComponent(query)}`),
    ]);
    const sections = [];
    const addSection = (label, candidates, source) => {
      const section = el('div', 'draft-source-section');
      section.append(el('h5', '', label));
      if (!candidates.length) section.append(el('p', 'muted', '没有候选。'));
      else section.append(...candidates.slice(0, 6).map((candidate) => draftCandidateNode(draft, source, candidate)));
      sections.push(section);
    };
    if (dlResult.status === 'fulfilled') addSection('DLsite', asList(dlResult.value.candidates), 'dlsite');
    else sections.push(Object.assign(el('p', 'form-feedback error', `DLsite：${dlResult.reason.message}`), { className: 'form-feedback error' }));
    if (vnResult.status === 'fulfilled') addSection('VNDB', asList(vnResult.value.results), 'vndb');
    else sections.push(el('p', 'form-feedback error', `VNDB：${vnResult.reason.message}`));
    const dlCount = dlResult.status === 'fulfilled' ? asList(dlResult.value.candidates).length : 0;
    const vnCount = vnResult.status === 'fulfilled' ? asList(vnResult.value.results).length : 0;
    if (!dlCount && !vnCount) {
      try {
        const fallback = await request(`/api/metadata/2dfan?q=${encodeURIComponent(query)}`);
        addSection('2dfan（DLsite/VNDB 均无结果，自动兜底）', asList(fallback.results), '2dfan');
      } catch (error) {
        sections.push(el('p', 'form-feedback error', `2dfan：${error.message}`));
      }
    }
    holder.replaceChildren(...sections);
  } catch (error) {
    holder.replaceChildren(el('p', 'form-feedback error', error.message));
  } finally { setBusy(false); }
}

async function selectDraftCandidate(draft, source, candidate) {
  setBusy(true);
  try {
    await request('/api/archive-drafts/select', {
      draftId: draft.id, source, metadata: { ...candidate, source },
    });
    model.draftsLoaded = false;
    await loadDrafts();
    showNotice('success', `已采用 ${source} 版本。`);
  } catch (error) {
    showNotice('error', error.message);
  } finally { setBusy(false); }
}

async function loadDuplicates() {
  if (model.duplicatesLoading) return model.duplicatesLoading;
  const refreshButton = byId('dup-refresh');
  const feedback = byId('dup-feedback');
  refreshButton.disabled = true;
  feedback.textContent = '正在检测…';
  model.duplicatesLoading = (async () => {
    try {
      model.duplicates = await request('/api/duplicates');
      model.duplicatesLoaded = true;
      feedback.textContent = model.duplicates.totalGroups > model.duplicates.groups.length
        ? `目前显示 ${count(model.duplicates.groups.length)} / ${count(model.duplicates.totalGroups)} 组。` : '';
      return true;
    } catch (error) {
      model.duplicates = null;
      model.duplicatesLoaded = false;
      feedback.textContent = `重复检测失败：${error.message}`;
      return false;
    } finally {
      model.duplicatesLoading = null;
      refreshButton.disabled = false;
      renderDuplicates();
    }
  })();
  return model.duplicatesLoading;
}

async function runLaunchCheck() {
  const holder = byId('launch-check-results');
  if (!holder) return;
  holder.replaceChildren(el('p', 'muted', '正在扫描缺少启动入口的版本目录…'));
  setBusy(true);
  try {
    const data = await request('/api/launch-check');
    const rows = data.items.map((item) => {
      const row = el('div', 'launch-check-row');
      row.append(el('b', '', item.workName));
      row.append(el('small', 'meta', item.relPath));
      if (item.error) row.append(el('span', 'form-feedback error', item.error));
      if (!item.candidates.length) row.append(el('span', 'muted', '没有找到可启动文件'));
      if (item.candidates.length) {
        const select = el('select');
        selectValues(select, item.candidates.map((entry) => [entry.rel,
          `${entry.rel}${entry.suspicious ? '（可疑）' : ''}`]), item.candidates[0].rel, '');
        const save = makeButton('设为启动', 'button primary compact', () => {
          mutate('/api/release-launch', { releaseId: item.releaseId, relPath: select.value }, '启动文件已保存。', {
            onSaved: () => runLaunchCheck(),
          });
        });
        save.disabled = !canWrite();
        row.append(select, save);
      }
      return row;
    });
    holder.replaceChildren(el('p', 'help', `共 ${data.total} 个缺入口版本；扫描错误 ${data.errors} 个。`), ...rows);
  } catch (error) {
    holder.replaceChildren(el('p', 'form-feedback error', error.message));
  } finally { setBusy(false); }
}

const duplicateReason = (reason) => ({ 'normalized-title': '同名', 'same-registered-path': '同一登记路径' })[reason] ?? '标题相似';

function renderDuplicates() {
  if (!model.duplicatesLoaded || !model.duplicates) {
    byId('dup-count').textContent = '—';
    byId('dup-empty').hidden = true;
    byId('dup-list').replaceChildren();
    return;
  }
  const data = model.duplicates;
  byId('dup-count').textContent = `${count(data.groups.length)} 组 / ${count(data.totalWorks)} 作品`;
  byId('dup-empty').hidden = data.groups.length !== 0;
  byId('dup-list').replaceChildren(...data.groups.map((group, index) => {
    const card = el('article', 'dup-card');
    const head = el('div', 'dup-head');
    head.append(el('strong', '', `第 ${index + 1} 组 · ${duplicateReason(group.reason)}`));
    if (group.reason !== 'same-registered-path') head.append(el('span', 'meta', `相似度 ${group.score}`));
    card.append(head);
    const works = el('div', 'dup-works');
    for (const work of group.works) {
      const row = el('div', 'dup-work');
      row.append(el('b', '', work.displayName));
      row.append(el('span', 'meta', [work.rj, work.circle, `${work.releaseCount ?? work.releases.length} 个版本`].filter(Boolean).join(' · ')));
      for (const release of work.releases) row.append(el('small', 'path', release.relPath));
      const open = makeButton('查看详情', 'button secondary compact', () => {
        const items = model.state?.releases.filter((release) => release.workId === work.id &&
          (group.reason !== 'same-registered-path' || work.releases.some(({ id }) => id === release.id))) ?? [];
        if (items.length) showReleaseDetails(items, { drawer: true });
        else showNotice('error', '找不到该组的在库版本，请刷新数据。');
      });
      row.append(open);
      works.append(row);
    }
    card.append(works);
    if (model.state?.capabilities?.duplicateKeep === true && group.groupId) {
      if (group.keepBlockedReason) card.append(el('p', 'help', group.keepBlockedReason));
      else if (asList(group.keepChoices).length >= 2) {
        const choose = makeButton('选择保留哪个版本', 'button secondary compact disk-action', () => openDuplicateKeep(group));
        choose.classList.add('dup-keep-open');
        choose.disabled = !canWrite();
        card.append(choose);
      }
    }
    return card;
  }));
}

const DUP_KEEP_EXCLUSION = new Map([
  ['already-trashed', '已在回收站'], ['multiple-active-releases', '同作品有多个在库版本，标题证据不足以选择其中某个版本'],
  ['outside-version-evidence', '不在本组的登记路径范围内'],
]);
let duplicateKeepSession;

function duplicateKeepEntry(entry) {
  const body = el('div', 'dup-keep-entry');
  body.append(el('strong', '', `${display(entry.displayName, '未命名')} · 版本 #${entry.releaseId} / 作品 #${entry.workId}`));
  const facts = [entry.titleJp, entry.titleCn, entry.rj, statusLabelForDuplicate(entry), entry.exe && `入口：${entry.exe}`].filter(Boolean);
  if (facts.length) body.append(el('small', 'meta', [...new Set(facts)].join(' · ')));
  body.append(el('bdi', 'path', [entry.root, entry.relPath].filter(Boolean).join('  /  ') || '未登记路径'));
  if (entry.reason) body.append(el('small', 'help', mapped(DUP_KEEP_EXCLUSION, entry.reason)));
  return body;
}

function statusLabelForDuplicate(entry) {
  return entry.status === 'trashed' || entry.reason === 'already-trashed' ? '已回收' : releaseStatusName(entry.status);
}

function renderDuplicateKeepScope(preview) {
  const section = (heading, entries) => {
    const block = el('section', 'dup-keep-list');
    block.append(el('h3', '', `${heading}（${count(entries.length)}）`));
    const list = el('ul');
    for (const entry of entries) {
      const li = el('li');
      li.append(duplicateKeepEntry(entry));
      list.append(li);
    }
    block.append(entries.length ? list : el('p', 'help', '无'));
    return block;
  };
  byId('duplicate-keep-scope').replaceChildren(
    el('p', 'help', `重复依据：${duplicateReason(preview.reason)}。${preview.hasOverlap ? '有版本涉及其它重复组，本次仅处理下列回收范围。' : ''}`),
    section('保留', [preview.keep]), section('移入回收站（仅登记）', preview.trash),
    section('排除，不变更', asList(preview.excluded)),
    el('p', 'help', '所有游戏文件、目录、存档及作品资料原样保留；回收的登记可在垃圾桶还原。'));
}

function renderDuplicateKeepControls() {
  const session = duplicateKeepSession;
  const reviewing = Boolean(session?.preview);
  byId('duplicate-keep-choices').hidden = reviewing;
  byId('duplicate-keep-choices').disabled = !session || session.pending;
  byId('duplicate-keep-scope').hidden = !reviewing;
  byId('duplicate-keep-preview').hidden = reviewing;
  byId('duplicate-keep-preview').disabled = !session?.keepReleaseId || session.pending || session.invalid;
  byId('duplicate-keep-back').hidden = !reviewing;
  byId('duplicate-keep-back').disabled = !session || session.pending || session.invalid;
  byId('duplicate-keep-commit').hidden = !reviewing;
  byId('duplicate-keep-commit').disabled = !reviewing || session.pending || session.invalid;
  byId('duplicate-keep-cancel').disabled = session?.pending === 'commit';
}

function openDuplicateKeep(group) {
  const dialog = byId('duplicate-keep-dialog');
  if (!canWrite() || model.view !== 'duplicates' || dialog.open) return;
  duplicateKeepSession = { groupId: group.groupId, keepReleaseId: null, preview: null, pending: null, invalid: false };
  const options = asList(group.keepChoices).map((entry) => {
    const label = el('label', 'dup-keep-option');
    const input = el('input');
    input.type = 'radio';
    input.name = 'duplicate-keep-choice';
    input.value = String(entry.releaseId);
    input.addEventListener('change', () => {
      if (input.checked && duplicateKeepSession) duplicateKeepSession.keepReleaseId = entry.releaseId;
      renderDuplicateKeepControls();
    });
    label.append(input, duplicateKeepEntry(entry));
    return label;
  });
  byId('duplicate-keep-options').replaceChildren(...options);
  byId('duplicate-keep-scope').replaceChildren();
  byId('duplicate-keep-feedback').textContent = '';
  byId('duplicate-keep-help').textContent = `${duplicateReason(group.reason)}。先选要保留的版本，再预览准确范围。取消或保持原样不会更改任何记录。`;
  renderDuplicateKeepControls();
  dialog.showModal();
  byId('duplicate-keep-cancel').focus();
}

async function previewDuplicateKeep(event) {
  event.preventDefault();
  const session = duplicateKeepSession;
  if (!session?.keepReleaseId || session.preview || session.pending || session.invalid || !canWrite()) return;
  session.pending = 'preview';
  renderDuplicateKeepControls();
  const feedback = byId('duplicate-keep-feedback');
  feedback.textContent = '正在生成只读预览…';
  try {
    const preview = await request('/api/duplicates/keep/preview', { groupId: session.groupId, keepReleaseId: session.keepReleaseId });
    if (duplicateKeepSession !== session) return;
    if (preview.groupId !== session.groupId || preview.keep?.releaseId !== session.keepReleaseId ||
        preview.filesMoved !== false || !asList(preview.trash).length || typeof preview.previewToken !== 'string') {
      throw new RequestError('服务返回的回收范围不完整。', 0);
    }
    session.preview = preview;
    renderDuplicateKeepScope(preview);
    feedback.textContent = '请核对上述版本和路径；确认前不会写入。';
    byId('duplicate-keep-cancel').focus();
  } catch (error) {
    if (duplicateKeepSession !== session) return;
    session.invalid = error.status === 409;
    feedback.textContent = error.message;
    if (session.invalid) void loadDuplicates();
  } finally {
    session.pending = null;
    if (duplicateKeepSession === session) renderDuplicateKeepControls();
  }
}

async function commitDuplicateKeep() {
  const session = duplicateKeepSession;
  if (!session?.preview || session.pending || session.invalid || !canWrite() || model.view !== 'duplicates') return;
  const dialog = byId('duplicate-keep-dialog');
  session.pending = 'commit';
  setBusy(true);
  renderDuplicateKeepControls();
  const feedback = byId('duplicate-keep-feedback');
  feedback.textContent = '正在回收预览列出的版本登记…';
  try {
    const result = await request('/api/duplicates/keep/commit', { groupId: session.groupId, keepReleaseId: session.keepReleaseId,
      previewToken: session.preview.previewToken, confirm: true });
    duplicateKeepSession = null;
    dialog.close();
    const label = `已保留版本 #${session.keepReleaseId}，回收 ${count(asList(result.trashed).length)} 个版本登记；没有移动或删除文件。`;
    try {
      await loadState();
      renderAll();
      const refreshed = await loadDuplicates();
      await loadTrash();
      showNotice(refreshed && !model.trashError ? 'success' : 'error', `${label}${refreshed && !model.trashError ? '' : ' 列表未全部刷新，请手动刷新。'}`);
    } catch {
      model.stale = true;
      showNotice('error', `${label} 未能刷新数据，请手动刷新。`);
    }
  } catch (error) {
    session.invalid = true;
    if (!error.status || error.status === 403 || error.status >= 500) model.stale = true;
    feedback.textContent = `${error.message} 请关闭预览并刷新后核对结果。`;
    void loadDuplicates();
  } finally {
    session.pending = null;
    setBusy(false);
    if (duplicateKeepSession === session) renderDuplicateKeepControls();
  }
}

function renderImportFolders() {
  const holder = byId('import-folders');
  if (!holder) return;
  const raw = byId('import-paths')?.value ?? '';
  const paths = raw.split(/\r?\n/).map((value) => value.trim()).filter(Boolean);
  const setPaths = (next) => {
    byId('import-paths').value = next.join('\n');
    renderImportFolders();
    invalidateDirectImportPreview();
    updateDirectImportControls();
  };
  if (!paths.length) {
    holder.replaceChildren(el('p', 'muted', '还没有选择文件夹。点击上方按钮开始选择。'));
    return;
  }
  holder.replaceChildren(...paths.map((folder) => {
    const chip = el('div', 'import-folder-chip');
    chip.append(el('bdi', 'path', folder));
    chip.append(makeButton('移除', 'button danger quiet compact', () => setPaths(paths.filter((value) => value !== folder))));
    return chip;
  }));
}

function renderExportOptions() {
  const select = byId('export-works');
  if (!select) return;
  const selected = new Set([...select.selectedOptions].map((option) => option.value));
  const query = String(byId('export-query')?.value ?? '').trim().toLowerCase();
  const norm = (value) => String(value ?? '').toLowerCase().replace(/[\s\-_·/\\:：]+/g, '');
  const works = model.exportWorks ?? [];
  const filtered = query
    ? works.filter((item) => [item.titleCnRaw, item.titleJp, item.relPath, item.rj, item.circle, display(item.titleCnRaw, item.titleJp || item.relPath)]
      .some((value) => norm(value).includes(norm(query))))
    : works;
  const options = filtered.map((item) => {
    const option = el('option', '', coverName(item));
    option.value = String(item.workId);
    option.selected = selected.has(option.value);
    return option;
  });
  if (!options.length) {
    const option = el('option', '', '没有匹配的作品');
    option.value = '';
    option.disabled = true;
    options.push(option);
  }
  select.replaceChildren(...options);
}

function renderImportForm() {
  const root = byId('import-root');
  const roots = asList(model.state?.libraryRoots);
  const current = root.value;
  selectValues(root, roots.map((entry) => [entry.path, `${display(entry.label, entry.path)} · ${entry.path}`]), current, roots[0]?.path ?? '');
  const type = byId('import-type');
  selectValues(type, CONTENT_TYPE_OPTIONS.filter(([value]) => value), type.value || 'OTHER', 'OTHER');
  const works = new Map();
  for (const item of asList(model.state.releases)) if (!works.has(item.workId)) works.set(item.workId, item);
  model.exportWorks = [...works.values()];
  renderExportOptions();
  renderImportFolders();
  if (model.importPreview && model.importPreview.signature !== directImportSignature()) invalidateDirectImportPreview();
  updateDirectImportControls();
}

const IMPORT_METADATA_LABEL = new Map([
  ['queued', '等待自动匹配'], ['searching', '正在查询'], ['ready', '有候选可核对'],
  ['no-match', '未找到候选'], ['no-title', '没有可信标题'], ['error', '查询未完成'], ['stale', '版本有变更'], ['deferred', '等待发起批量查询'],
]);

function openLinkedImportMetadata() {
  const url = new URL(location.href);
  const value = url.searchParams.get('importMetadataReleaseId');
  if (value === null) return;
  url.searchParams.delete('importMetadataReleaseId');
  history.replaceState(history.state, '', url);
  if (!/^[1-9]\d*$/u.test(value) || !Number.isSafeInteger(Number(value))) return;
  setView('metadata', false);
  if (!openImportMetadata(Number(value))) showNotice('error', '该版本已变动或不再可审核。请返回批量资料页刷新。');
}

function openImportMetadata(releaseId) {
  if (!model.state?.capabilities?.importMetadata || document.querySelector('dialog[open]')) return false;
  const release = model.state.releases.find((item) => item.id === releaseId);
  if (!release) return false;
  showReleaseDetails([release], { drawer: true, importReview: true });
  byId('release-metadata-auto')?.click();
  return true;
}

function handleImportedMetadata(ids) {
  if (!model.state?.capabilities?.importMetadata || !ids.length) return;
  if (model.view === 'metadata') void loadImportMetadataQueue(null);
  if (ids.length === 1 && openImportMetadata(ids[0])) return;
  showNotice('success', `${count(ids.length)} 个新版本已入库，正在自动查找资料。`);
  const link = makeButton('查看待审核资料', 'button secondary compact', () => {
    if (model.view !== 'metadata') setView('metadata');
    else if (model.importQueueBefore !== null) void loadImportMetadataQueue(null);
    byId('import-metadata-title').focus();
  });
  byId('notice').append(' ', link);
}

function canUseSourcePostTitle() {
  const capabilities = model.state?.capabilities;
  return capabilities?.importMetadata === true && capabilities.sourcePostTitle === true;
}

function sourcePostTitleRetryForm({ releaseId, displayName }) {
  const details = el('details', 'import-source-post');
  const form = el('form', 'import-source-post-form');
  const title = el('input');
  title.type = 'text';
  title.name = 'sourcePostTitle';
  title.maxLength = 500;
  title.required = true;
  title.autocomplete = 'off';
  const hint = el('p', 'help', '只填写原帖公开的游戏标题，不要输入链接、密码、路径或下载说明。');
  hint.id = `import-source-post-help-${releaseId}`;
  title.setAttribute('aria-describedby', hint.id);
  const submit = makeButton('用原帖标题重新排队…', 'button secondary compact metadata-write-action');
  submit.type = 'submit';
  const update = () => {
    submit.dataset.blocked = String(!title.value.trim() || title.value.length > title.maxLength);
    submit.disabled = !canWrite() || submit.dataset.blocked === 'true';
  };
  title.addEventListener('input', update);
  update();
  const available = () => details.isConnected && model.view === 'metadata' && canUseSourcePostTitle() && canWrite();
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const sourcePostTitle = title.value.trim();
    if (!available() || !sourcePostTitle || title.value.length > title.maxLength) return;
    openDecision({ title: '确认用资源帖公开标题重新排队？', label: '确认重新排队',
      text: `将为「${displayName || `版本 #${releaseId}`}」用「${sourcePostTitle}」自动查找候选。只提交待审候选，不会应用资料或绑定番号。`,
      onConfirm: () => {
        if (!available()) { showNotice('error', '该条目的审核状态已变更，请在列表中重新核对。'); return; }
        return updateImportReview(releaseId, 'retry', sourcePostTitle);
      },
    });
  });
  form.append(field('原帖公开标题', title), hint, submit);
  details.append(el('summary', '', '补充原帖公开标题'), form);
  return details;
}

async function loadImportMetadataQueue(before = null) {
  clearTimeout(model.importQueueTimer);
  if (model.view !== 'metadata' || !model.state) return;
  const serial = ++model.importQueueRequest;
  const feedback = byId('import-metadata-feedback');
  const supported = model.state.capabilities?.importMetadata === true;
  byId('import-metadata-refresh').disabled = !supported;
  if (!supported) {
    feedback.textContent = '当前服务不支持新游戏资料审核队列。';
    byId('import-metadata-results').replaceChildren();
    byId('import-metadata-latest').hidden = byId('import-metadata-more').hidden = true;
    model.importQueueSignature = null;
    return;
  }
  const isCurrent = () => model.importQueueRequest === serial && model.view === 'metadata';
  const poll = (ms) => { model.importQueueTimer = setTimeout(() => {
    if (isCurrent()) void loadImportMetadataQueue(before);
  }, ms); };
  model.importQueueBefore = before;
  if (!model.importQueueSignature) feedback.textContent = '正在读取审核列表…';
  try {
    const data = await request(`/api/metadata/imports${before ? `?before=${before}` : ''}`);
    if (!isCurrent()) return;
    const items = asList(data.items);
    const supportsSourcePostTitle = canUseSourcePostTitle();
    const signature = JSON.stringify([before, data.nextBefore, supportsSourcePostTitle, items]);
    const text = items.length ? `此页 ${count(items.length)} 个版本等待处理。` : '没有待审核的新游戏资料。';
    if (feedback.textContent !== text) feedback.textContent = text;
    if (model.importQueueSignature !== signature) {
      model.importQueueSignature = signature;
      const results = byId('import-metadata-results');
      const oldRows = new Map([...results.children].map((row) => [row.dataset.releaseId, row]));
      const rows = items.map((entry) => {
        const state = entry.errorCode === 'IMPORT_METADATA_STALE' ? 'stale' : entry.status;
        const allowSourcePostTitle = supportsSourcePostTitle && state === 'no-title';
        const key = JSON.stringify([entry.displayName, state, allowSourcePostTitle]);
        const releaseId = String(entry.releaseId);
        const existing = oldRows.get(releaseId);
        if (existing?.dataset.queueKey === key) { oldRows.delete(releaseId); return existing; }
        const row = el('div', 'import-result-row');
        row.dataset.releaseId = releaseId;
        row.dataset.queueKey = key;
        row.append(el('span', 'import-result-status', IMPORT_METADATA_LABEL.get(state) ?? '待审核'),
          el('span', '', entry.displayName ? `${entry.displayName} · #${entry.releaseId}` : `版本 #${entry.releaseId}`));
        row.append(makeButton('核对候选', 'button secondary compact', async () => {
          if (openImportMetadata(entry.releaseId)) return;
          if (!model.busy && !document.querySelector('dialog[open]') && !model.state.releases.some(({ id }) => id === entry.releaseId)) {
            await refresh();
            if (model.view !== 'metadata' || openImportMetadata(entry.releaseId)) return;
          }
          showNotice('error', '暂时无法打开该版本，请刷新数据后重试。');
        }));
        if (allowSourcePostTitle) row.append(sourcePostTitleRetryForm(entry));
        return row;
      });
      // Polling other entries should not discard a title in progress or move its input focus.
      for (const row of oldRows.values()) row.remove();
      rows.forEach((row, index) => {
        if (results.children[index] !== row) results.insertBefore(row, results.children[index] ?? null);
      });
      byId('import-metadata-latest').hidden = before == null;
      const more = byId('import-metadata-more');
      more.hidden = !Number.isSafeInteger(data.nextBefore);
      more.dataset.before = more.hidden ? '' : String(data.nextBefore);
    }
    poll(items.some(({ status }) => status === 'queued' || status === 'searching') ? 3500 : 15000);
  } catch (error) {
    if (!isCurrent()) return;
    feedback.textContent = `无法刷新审核列表：${error.message}`;
    poll(15000);
  }
}

async function updateImportReview(releaseId, action, sourcePostTitle) {
  if (!canWrite() || (sourcePostTitle !== undefined && (action !== 'retry' || !canUseSourcePostTitle()))) return false;
  setBusy(true);
  try {
    await request('/api/metadata/imports', { releaseId, action, confirm: true,
      ...(sourcePostTitle !== undefined && { sourcePostTitle }) });
    if (action === 'dismiss' && model.importReviewId === releaseId) byId('release-dialog').close();
    if (model.view === 'metadata') void loadImportMetadataQueue(model.importQueueBefore);
    showNotice('success', action === 'dismiss' ? '已跳过本次资料审核，游戏保持原样。' : '已重新排队查询资料。');
    return true;
  } catch (error) {
    if (model.importReviewId === releaseId && byId('release-dialog').open) setReleaseFeedback('error', error.message);
    else showNotice('error', error.message);
    return false;
  } finally { setBusy(false); }
}

function confirmDismissImportReview(releaseId, name) {
  if (!canWrite()) return;
  openDecision({ title: '跳过本次资料审核？', label: '确认跳过审核',
    text: `「${name}」保留已入库状态，不应用任何候选，也不会改动游戏文件。以后仍可从版本详情手动查找资料。`,
    onConfirm: () => updateImportReview(releaseId, 'dismiss') });
}

const IMPORT_RESULT_LABEL = new Map([['ready', '可导入'], ['imported', '已导入'], ['skipped', '已跳过'], ['error', '无法导入']]);

function renderImportResults(data, reviewIds = [], preview = null, deferred = false) {
  const holder = byId('import-results');
  if (!data) { holder.replaceChildren(); return; }
  const summary = el('p', 'help', `共 ${data.total} 个目录：${Object.entries(data.counts ?? {}).map(([key, value]) => `${mapped(IMPORT_RESULT_LABEL, key)} ${value}`).join('、') || '无'}`);
  const rows = asList(data.results).map((entry, index) => {
    const row = el('div', 'import-result-row');
    const duplicate = preview?.duplicateRows.includes(entry);
    row.append(el('span', 'import-result-status', duplicate ? (entry.pathConflict ? '目录冲突' : '需要确认') : mapped(IMPORT_RESULT_LABEL, entry.status)));
    row.append(el('bdi', '', entry.name || entry.path));
    if (entry.name && entry.path && entry.path !== entry.name) row.append(el('bdi', 'path', entry.path));
    if (entry.destination && entry.destination !== entry.path) row.append(el('bdi', 'path', `目标：${entry.destination}`));
    if (entry.message) row.append(el('span', 'meta', entry.message));
    if (duplicate) {
      const review = el('div', 'import-result-review');
      review.append(renderDuplicateMatches(entry), renderDuplicateChoice(entry, `direct-duplicate-${index}`, preview.choices, entry.path, updateDirectImportControls));
      row.append(review);
    }
    if (asList(entry.trashed).length) row.append(el('span', 'meta', `已回收登记 ${entry.trashed.map((item) => `#${item.releaseId}`).join('、')}，文件保留。`));
    if (!deferred && entry.status === 'imported' && reviewIds.includes(entry.releaseId)) {
      row.append(makeButton('核对候选', 'button secondary compact', () => {
        if (!openImportMetadata(entry.releaseId)) showNotice('error', '暂时无法打开该版本，请刷新数据后重试。');
      }));
    } else if (entry.status === 'imported' && !model.state.capabilities?.importMetadata && data.total === 1) {
      row.append(makeButton('查找已导入作品的资料', 'button secondary compact', () => {
        const release = model.state?.releases.find((item) => item.id === entry.releaseId);
        if (!release) { showNotice('error', '找不到刚导入的版本，请刷新数据后从游戏库查看。'); return; }
        showReleaseDetails([release], { drawer: true });
        byId('release-metadata-fold').open = true;
        byId('release-metadata-query').focus();
      }));
    }
    return row;
  });
  const batchLink = reviewIds.length && model.state?.capabilities?.importMetadataBatch === true
    ? el('a', 'button secondary compact', deferred ? '批量查询资料' : '查看资料审核') : null;
  if (batchLink) {
    batchLink.id = 'import-batch-review';
    batchLink.href = `/metadata-batch.html?releaseIds=${reviewIds.join(',')}`;
  }
  holder.replaceChildren(summary, ...(batchLink ? [batchLink] : []), ...(rows.length ? rows : [el('p', 'muted', '没有结果。')]));
}

function directImportOptions() {
  const paths = byId('import-paths').value.split(/\r?\n/u).map((value) => value.trim()).filter(Boolean);
  return {
    root: byId('import-root').value,
    paths,
    contentType: byId('import-type').value,
    moveFiles: supportsImportDuplicateReview() && byId('import-move').checked,
    ...(model.state?.capabilities?.importMetadataBatch === true && { deferMetadata: paths.length > 1 }),
  };
}

function directImportSignature() {
  return JSON.stringify(directImportOptions());
}

function updateDirectImportControls() {
  const locked = !canWrite();
  const duplicateReview = supportsImportDuplicateReview();
  const options = directImportOptions();
  const hasPaths = Boolean(options.root && options.paths.length);
  const preview = model.importPreview;
  const current = Boolean(preview && preview.signature === JSON.stringify(options));
  const nativePicker = model.state?.capabilities?.folderPicker;
  for (const id of ['import-root', 'import-type', 'import-paths']) byId(id).disabled = locked;
  for (const id of ['import-browse', 'export-browse']) byId(id).disabled = locked || nativePicker === false;
  byId('import-folders').querySelectorAll('button').forEach((button) => { button.disabled = locked; });
  byId('import-copy-help').hidden = !model.state || duplicateReview;
  byId('import-move').disabled = locked || !duplicateReview;
  byId('import-preview').disabled = locked || !hasPaths;
  byId('import-cancel').hidden = !preview;
  byId('import-cancel').disabled = locked;
  const mustPreview = duplicateReview && model.state?.capabilities?.importDuplicateOptional !== true;
  byId('import-execute').disabled = locked || !hasPaths || (mustPreview && !current)
    || (current && (!preview.actionable || !duplicateChoicesReady(preview.duplicateRows, preview.choices, (row) => row.path)));
  byId('import-execute').textContent = current && preview.duplicateRows.length ? '提交所选处理方式' : '确认导入';
  byId('import-results').querySelectorAll('input[type="radio"]').forEach((input) => { input.disabled = locked; });
}

function invalidateDirectImportPreview(message = '导入条件已变化，请重新预览。') {
  if (!model.importPreview) return;
  model.importPreview = null;
  renderImportResults(null);
  byId('import-feedback').textContent = message;
  updateDirectImportControls();
}

function showDirectImportPreview(data, signature, changed = false, checkDuplicates) {
  const duplicateRows = supportsImportDuplicateReview() ? asList(data.results).filter(needsDuplicateChoice) : [];
  const preview = { signature, checkDuplicates, duplicateRows, choices: new Map(), actionable: duplicateRows.length > 0 || asList(data.results).some((row) => row.status === 'ready') };
  model.importPreview = preview;
  renderImportResults(data, [], preview);
  byId('import-feedback').textContent = [changed && '查重证据已变化，未导入或复制任何目录。请重新核对。',
    duplicateRows.length ? `有 ${count(duplicateRows.length)} 项需要确认。请核对目录和版本，逐条选择要保留的版本。`
      : preview.actionable ? '预览完成；可以确认导入。' : '没有可导入的目录，请检查预览结果。'].filter(Boolean).join(' ');
}

async function runDirectImport(execute) {
  if (!canWrite()) return;
  const options = directImportOptions();
  if (!options.root || !options.paths.length) { showNotice('error', '请选择库根并填写至少一个游戏目录。'); return; }
  const signature = JSON.stringify(options);
  const preview = model.importPreview?.signature === signature ? model.importPreview : null;
  const optional = model.state?.capabilities?.importDuplicateOptional === true;
  if (execute && ((!optional && supportsImportDuplicateReview() && !preview) || (preview && (!preview.actionable ||
    !duplicateChoicesReady(preview.duplicateRows, preview.choices, (row) => row.path))))) return;
  const checkDuplicates = optional ? (execute ? preview?.checkDuplicates ?? false : true) : undefined;
  const duplicateDecisions = execute && preview ? preview.duplicateRows.map(({ path, reviewKey, keepNew }) => {
    const choice = preview.choices.get(path);
    return { path, choice, reviewKey, ...(choice === 'keep-new' && { scopeKey: keepNew.scopeKey }) };
  }) : [];
  invalidateDirectImportPreview('');
  clearNotice();
  setBusy(true);
  byId('import-feedback').textContent = execute ? '正在导入…' : '正在预览查重…';
  try {
    const data = await request('/api/import/direct', {
      ...options, execute, confirm: execute, ...(optional && { checkDuplicates }), ...(duplicateDecisions.length && { duplicateDecisions }),
    });
    if (!execute || data.requiresReview) {
      if (signature === directImportSignature()) showDirectImportPreview(data, signature, Boolean(data.requiresReview && preview), checkDuplicates);
      else byId('import-feedback').textContent = '导入条件已变化，请重新预览。';
      return;
    }
    const ids = asList(data.importMetadataReleaseIds);
    renderImportResults(data, ids, null, options.deferMetadata);
    byId('import-feedback').textContent = '导入处理完成，结果见下方。';
    try {
      await loadState();
      renderAll();
      if (!options.deferMetadata) handleImportedMetadata(ids);
    } catch (error) {
      model.stale = true;
      showNotice('error', `导入结果已返回，但未能刷新游戏库。请刷新数据后再查看审核。${error.message}`);
    }
  } catch (error) {
    if (error.status === 403) model.stale = true;
    byId('import-feedback').textContent = `失败：${error.message}`;
    showNotice('error', error.message);
  } finally { setBusy(false); }
}

function confirmDirectImport() {
  if (!canWrite()) return;
  const preview = model.importPreview;
  if (supportsImportDuplicateReview() && preview?.signature === directImportSignature()) return runDirectImport(true);
  if (supportsImportDuplicateReview() && model.state?.capabilities?.importDuplicateOptional !== true) return;
  const { paths, moveFiles } = directImportOptions();
  if (!paths.length) { showNotice('error', '请先填写游戏目录。'); return; }
  openDecision({
    title: '确认导入这些目录？',
    text: `将不做标题或番号查重，尝试导入 ${paths.length} 个目录。同一目录仍不能重复登记。${moveFiles ? '库外文件将复制到目标库。' : ''}不会移动或删除源文件，也不会自动应用资料。`,
    label: '确认导入', onConfirm: () => runDirectImport(true),
  });
}

function browseDesktopFolder(purpose) {
  return model.state?.capabilities?.folderPicker === true
    ? request('/api/folder-picker', { purpose }) : request('/api/import/browse');
}

async function browseImportFolder() {
  if (!canWrite()) return;
  byId('import-feedback').textContent = '请在弹出的窗口中选择目录…';
  setBusy(true);
  try {
    const data = await browseDesktopFolder('import');
    if (data.path) {
      const input = byId('import-paths');
      const paths = input.value.split(/\r?\n/).map((value) => value.trim()).filter(Boolean);
      if (!paths.includes(data.path)) paths.push(data.path);
      const next = paths.join('\n');
      if (input.value !== next) {
        input.value = next;
        renderImportFolders();
        invalidateDirectImportPreview();
      }
      byId('import-feedback').textContent = `已选择：${data.path}；可继续选择其他文件夹。`;
    } else {
      byId('import-feedback').textContent = '未选择目录。';
    }
  } catch (error) {
    byId('import-feedback').textContent = error.message;
  } finally { setBusy(false); }
}

function renderExportResults(data) {
  const holder = byId('export-results');
  if (!data) { holder.replaceChildren(); return; }
  const summary = el('p', 'help', `共 ${data.total} 个作品：${Object.entries(data.counts ?? {}).map(([key, value]) => `${key}=${value}`).join('、') || '无'}`);
  const rows = (data.results ?? []).map((entry) => {
    const row = el('div', 'import-result-row');
    row.append(el('span', 'import-result-status', entry.status));
    row.append(el('span', '', entry.target || `#${entry.workId}`));
    if (entry.message) row.append(el('span', 'meta', entry.message));
    return row;
  });
  holder.replaceChildren(summary, ...rows);
}

function selectedExportWorkIds() {
  return [...byId('export-works').selectedOptions].map((option) => Number(option.value)).filter(Boolean);
}

async function runExportGames(execute) {
  if (!canWrite()) return;
  const workIds = selectedExportWorkIds();
  const destination = byId('export-destination').value.trim();
  if (!workIds.length || !destination) { showNotice('error', '请选择作品并填写导出目录。'); return; }
  setBusy(true);
  byId('export-feedback').textContent = execute ? '正在导出…' : '正在预览…';
  try {
    const data = await request('/api/export/games', { workIds, destination, execute, confirm: execute });
    renderExportResults(data);
    byId('export-feedback').textContent = execute ? '导出完成。' : '预览完成；确认后开始复制。';
  } catch (error) {
    byId('export-feedback').textContent = `失败：${error.message}`;
    showNotice('error', error.message);
  } finally { setBusy(false); }
}

function confirmExportGames() {
  const workIds = selectedExportWorkIds();
  if (!workIds.length) { showNotice('error', '请先选择作品。'); return; }
  openDecision({
    title: '确认导出这些游戏？',
    text: `将复制 ${workIds.length} 个作品到目标目录，不删除库内文件。`,
    label: '确认导出', onConfirm: () => runExportGames(true),
  });
}

async function browseExportDestination() {
  if (!canWrite()) return;
  setBusy(true);
  try {
    const data = await browseDesktopFolder('export');
    if (data.path) byId('export-destination').value = data.path;
  } catch (error) { showNotice('error', error.message); }
  finally { setBusy(false); }
}

function draftCard(draft) {
  const card = el('article', 'draft-card');
  const head = el('div', 'draft-card-head');
  head.append(el('strong', '', draft.title));
  head.append(el('span', 'match-status-badge', CONTENT_TYPE_OPTIONS.find(([value]) => value === (draft.contentType ?? ''))?.[1] ?? '未分类'));
  card.append(head);
  card.append(el('p', 'meta', [draft.localPath, draft.sourceUrl].filter(Boolean).join(' · ') || '未记录本地路径'));
  const selected = draft.selectedMetadata;
  if (selected) {
    const box = el('div', 'draft-selected');
    if (selected.coverUrl) {
      const image = el('img', 'draft-selected-cover');
      image.loading = 'lazy';
      image.alt = '已选封面';
      image.src = `/api/metadata/cover?url=${encodeURIComponent(selected.coverUrl)}`;
      image.addEventListener('error', () => image.remove());
      box.append(image);
    }
    box.append(el('b', '', `已采用：${draft.selectedSource}`));
    box.append(el('p', '', selected.titleJp || selected.title || ''));
    box.append(el('p', 'meta', [selected.rj || selected.id, (selected.circle ?? (selected.developers ?? []).join(' / ')),
      selected.releaseDate, selected.tags?.slice(0, 6).join('、')].filter(Boolean).join(' · ')));
    card.append(box);
  }
  const actions = el('div', 'draft-actions');
  const both = makeButton('同时搜 DLsite + VNDB', 'button primary compact', () => searchDraftBoth(draft));
  const dlsite = makeButton('搜 DLsite', 'button secondary compact', () => searchDraft(draft, 'dlsite'));
  const vndb = makeButton('搜 VNDB', 'button secondary compact', () => searchDraft(draft, 'vndb'));
  const twofan = makeButton('搜 2dfan（备选）', 'button secondary compact', () => searchDraft(draft, '2dfan'));
  const remove = makeButton('删除草稿', 'button secondary compact', async () => {
    if (!canWrite()) return;
    setBusy(true);
    try { await request('/api/archive-drafts/delete', { draftId: draft.id }); model.draftsLoaded = false; await loadDrafts(); }
    catch (error) { showNotice('error', error.message); }
    finally { setBusy(false); }
  });
  actions.append(both, dlsite, vndb, twofan, remove);
  card.append(actions);
  card.append(metadataLinks(draft.contentType, draft.title));
  const results = el('div', 'draft-results');
  results.id = `draft-results-${draft.id}`;
  card.append(results);
  return card;
}

function renderIntake() {
  if (!model.draftsLoaded) return;
  byId('intake-count').textContent = `${count(model.drafts.length)} 个草稿`;
  byId('draft-empty').hidden = model.drafts.length !== 0;
  byId('draft-list').replaceChildren(...model.drafts.map(draftCard));
}

function workDescriptionButton(item, onLoaded) {
  const button = makeButton('获取中文简介', 'button secondary compact', async () => {
    if (!canWrite()) return;
    button.disabled = true;
    feedback.textContent = '正在从 DLsite 获取…';
    try {
      const data = await request('/api/work-description', { workId: item.workId });
      if (!data.description) { feedback.textContent = data.reason ?? '未找到简介。'; return; }
      const patch = { description: data.description, descriptionSource: data.source, descriptionIsLegacyJapanese: false };
      for (const entry of model.state.releases) {
        if (entry.workId === item.workId) Object.assign(entry, patch);
      }
      Object.assign(item, patch);
      if (button.isConnected) onLoaded();
    } catch (error) {
      feedback.textContent = `未能获取简介：${error.message}`;
    } finally { button.disabled = false; }
  });
  const box = el('div', 'work-description-loader');
  const feedback = el('span', 'meta');
  feedback.setAttribute('role', 'status');
  box.append(button, feedback);
  return box;
}

function addHeroArt(hero, body, item, prefix) {
  const fallback = el('div', `${prefix}-cover hero-cover-fallback`);
  const icon = el('img');
  icon.src = '/butter-icon.svg';
  icon.alt = '';
  fallback.setAttribute('aria-hidden', 'true');
  fallback.append(icon);
  body.append(fallback);
  if (!item.coverPath || model.coverState.get(item.workId) === 'missing') return;
  const background = el('img', `${prefix}-bg`);
  background.alt = '';
  background.src = coverUrl(item.workId);
  background.addEventListener('error', () => background.remove());
  hero.append(background);
  const cover = el('img', `${prefix}-cover`);
  cover.alt = '';
  cover.src = background.src;
  cover.addEventListener('load', () => fallback.replaceWith(cover));
}

// Work favorites are independent of per-release status. A folder is an extra
// membership of a starred work; the default folder is always derived.
const DEFAULT_FAVORITE_FOLDER = 'default';
let activeFavoriteFolder = DEFAULT_FAVORITE_FOLDER;
let favoritePicker = null;
let editingFavoriteFolder = null;
const favoriteDragType = 'application/x-buttercoding-favorite';
let favoriteDragWork = null;
let favoriteToastTimer;

function favoriteFolders() {
  return model.state.capabilities?.favoriteFolders === true ? asList(model.state.favoriteFolders) : [];
}

function favoriteWork(workId) {
  return model.state.releases.find((entry) => entry.workId === workId);
}

function favoriteFocus(key, fallback) {
  const target = key && [...document.querySelectorAll('[data-favorite-focus]')]
    .find((node) => node.dataset.favoriteFocus === key);
  (target ?? fallback)?.focus({ preventScroll: true });
}

function favoriteNotice(kind, message) {
  let notice;
  if (byId('favorite-folder-editor').open) notice = byId('favorite-folder-editor-feedback');
  else if (byId('favorite-picker').open) notice = byId('favorite-picker-feedback');
  else if (byId('release-dialog').open) { setReleaseFeedback(kind, message); return; }
  else if (byId('home-game-dialog').open) notice = byId('home-game-dialog').querySelector('.favorite-dialog-feedback');
  else notice = byId('favorite-toast');
  if (!notice) return;
  notice.hidden = false;
  notice.dataset.kind = kind;
  notice.textContent = message;
  if (notice.id === 'favorite-toast') {
    clearTimeout(favoriteToastTimer);
    if (kind !== 'working') favoriteToastTimer = setTimeout(() => { notice.hidden = true; }, 4500);
  }
}

async function saveFavorite(path, payload, success, { source, onSaved, fallback } = {}) {
  const focusKey = source?.dataset.favoriteFocus;
  await mutate(path, payload, success, {
    notify: favoriteNotice,
    keepBrowsePosition: true,
    onSaved: (response) => {
      refreshReleaseDetailItems();
      if (byId('release-dialog').open && currentReleaseItem()) {
        const old = byId('release-favorite');
        if (old) old.replaceWith(releaseFavoriteButton(currentReleaseItem()));
      }
      if (byId('favorite-picker').open) renderFavoritePicker();
      onSaved?.(response);
    }
  });
  if (focusKey || fallback) favoriteFocus(focusKey, fallback?.());
}

function favoriteToggle(item, { iconOnly = false, key, name = coverName(item) } = {}) {
  const starred = Boolean(item.favorite);
  const button = makeButton(iconOnly ? (starred ? '★' : '☆') : (starred ? '★ 已收藏' : '☆ 收藏'),
    iconOnly ? 'cover-star favorite-write' : 'button secondary compact favorite-action favorite-write', () => {
      const current = favoriteWork(item.workId);
      if (!canWrite() || !current) return;
      const favorite = !current.favorite;
      const folders = favoriteFolders().filter((folder) => folder.workIds.includes(item.workId));
      const save = () => saveFavorite('/api/work-flags', { workId: item.workId, favorite },
        favorite ? '已加入默认收藏夹' : '已取消收藏', {
          source: button,
          fallback: () => model.homeScope === 'favorite' ? activeFavoriteFolderButton() : null
        });
      if (!favorite && folders.length) {
        openDecision({ title: '确认取消收藏？', text: `「${name}」将从默认收藏夹和 ${folders.length} 个自建收藏夹移出。不会删除游戏或更改版本状态。`,
          label: '确认取消收藏', danger: true, onConfirm: save });
      } else void save();
    });
  button.disabled = !canWrite();
  button.dataset.favoriteFocus = key;
  button.setAttribute('aria-label', `收藏：${name}`);
  button.setAttribute('aria-pressed', String(starred));
  button.title = `${starred ? '取消收藏' : '收藏'}：${name}`;
  return button;
}

function chapterFavoriteButton(work, key, iconOnly = false) {
  const chapters = work.series.works.filter((chapter) => work.versions.some((version) => version.workId === chapter.id))
    .map((chapter) => ({ workId: chapter.id, name: groupWorkLabel(chapter) }));
  const button = makeButton(iconOnly ? '☆' : '☆ 选择收藏章节', iconOnly ? 'cover-star' : 'button secondary compact favorite-action', () => {
    openFavoritePicker({ type: 'chapter', chapters }, button, '选择收藏章节：' + work.name,
      '只会收藏你选择的单个章节，不会收藏整套系列。');
  });
  button.dataset.favoriteFocus = key;
  button.setAttribute('aria-label', '选择收藏章节：' + work.name);
  button.setAttribute('aria-haspopup', 'dialog');
  button.title = '选择收藏章节';
  return button;
}

function releaseFavoriteButton(item) {
  const button = favoriteToggle(item, { key: 'release-star' });
  button.id = 'release-favorite';
  return button;
}

function activeFavoriteFolderButton() {
  return byId('favorite-folder-tabs').querySelector('[aria-pressed="true"]');
}

function changeFavoriteMembership(folder, workId, action, source) {
  if (!canWrite() || !favoriteWork(workId)?.favorite || !favoriteFolders().some((entry) => entry.id === folder.id)) return;
  if (folder.workIds.includes(workId) === (action === 'add')) return;
  void saveFavorite('/api/favorite-folders', { action, folderId: folder.id, workId },
    action === 'add' ? `已加入「${folder.name}」` : `已从「${folder.name}」移出`, { source });
}

function renderFavoritePicker() {
  const list = byId('favorite-picker-list');
  if (!favoritePicker) return;
  if (favoritePicker.type === 'chapter') {
    list.replaceChildren(...favoritePicker.chapters.flatMap(({ workId, name }) => {
      const item = favoriteWork(workId);
      if (!item) return [];
      const row = el('div', 'favorite-control-row');
      row.append(el('span', '', name), favoriteToggle(item, { key: `picker-star:${workId}`, name }));
      return [row];
    }));
  } else {
    const item = favoriteWork(favoritePicker.workId);
    list.replaceChildren(...favoriteFolders().map((folder) => {
      const row = el('div', 'favorite-control-row');
      const member = folder.workIds.includes(item.workId);
      const button = makeButton(member ? '移出' : '添加', 'button secondary compact favorite-write', () => {
        changeFavoriteMembership(folder, item.workId, member ? 'remove' : 'add', button);
      });
      button.dataset.favoriteFocus = `member:${folder.id}`;
      button.disabled = !canWrite();
      button.setAttribute('aria-label', `${member ? '移出' : '添加到'}「${folder.name}」`);
      row.append(el('span', '', folder.name), button);
      return row;
    }));
    if (!list.childElementCount) list.append(el('p', '', '还没有自建收藏夹。关闭后可使用「新建收藏夹」。'));
  }
}

function openFavoritePicker(picker, source, title, help) {
  const dialog = byId('favorite-picker');
  if (dialog.open) return;
  favoritePicker = { ...picker, focus: source.dataset.favoriteFocus };
  byId('favorite-picker-title').textContent = title;
  byId('favorite-picker-help').textContent = help;
  byId('favorite-picker-feedback').hidden = true;
  renderFavoritePicker();
  dialog.showModal();
}

function editFavoriteFolder(folder) {
  if (!canWrite()) return;
  editingFavoriteFolder = folder;
  byId('favorite-folder-editor-title').textContent = folder ? '重命名收藏夹' : '新建收藏夹';
  byId('favorite-folder-name').value = folder?.name ?? '';
  byId('favorite-folder-editor-feedback').hidden = true;
  byId('favorite-folder-editor').showModal();
}

function renderFavoriteFolders() {
  const panel = byId('favorite-folders');
  panel.hidden = model.homeScope !== 'favorite' || model.state.capabilities?.favoriteFolders !== true;
  if (panel.hidden) return null;
  const tabs = byId('favorite-folder-tabs');
  const tools = byId('favorite-folder-tools');
  const focusedKey = panel.contains(document.activeElement) ? document.activeElement.dataset.favoriteFocus : null;
  const folders = favoriteFolders();
  const selected = folders.find((folder) => folder.id === activeFavoriteFolder) ?? null;
  activeFavoriteFolder = selected?.id ?? DEFAULT_FAVORITE_FOLDER;
  tabs.replaceChildren(...[{ id: DEFAULT_FAVORITE_FOLDER, name: '默认收藏夹' }, ...folders].map((folder) => {
    const button = makeButton(folder.name, 'button secondary compact', () => {
      if (activeFavoriteFolder === folder.id) return;
      activeFavoriteFolder = folder.id;
      model.homePage = 0;
      renderHome();
      activeFavoriteFolderButton()?.focus({ preventScroll: true });
    });
    button.dataset.favoriteFocus = `folder:${folder.id}`;
    button.dataset.favoriteFolder = String(folder.id);
    button.setAttribute('aria-pressed', String(folder.id === activeFavoriteFolder));
    if (folder.id !== DEFAULT_FAVORITE_FOLDER) {
      button.addEventListener('dragover', (event) => {
        if (!favoriteDragWork || !canWrite() || !event.dataTransfer?.types.includes(favoriteDragType) || folder.workIds.includes(favoriteDragWork)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'copy';
        button.classList.add('is-drop-target');
      });
      button.addEventListener('dragleave', () => button.classList.remove('is-drop-target'));
      button.addEventListener('drop', (event) => {
        if (!favoriteDragWork || !canWrite() || event.dataTransfer?.getData(favoriteDragType) !== String(favoriteDragWork)) return;
        event.preventDefault();
        button.classList.remove('is-drop-target');
        const workId = favoriteDragWork;
        favoriteDragWork = null;
        changeFavoriteMembership(folder, workId, 'add');
      });
    }
    return button;
  }));
  const controls = [[ '新建收藏夹', 'folder-create', () => editFavoriteFolder(null) ]];
  if (selected) controls.push(['重命名', 'folder-rename', () => editFavoriteFolder(selected)], ['删除收藏夹', 'folder-delete', () => {
    if (!canWrite()) return;
    openDecision({ title: '确认删除收藏夹？', text: `删除「${selected.name}」只清除该收藏夹的归属；作品仍保留在默认收藏夹和其他已加入的文件夹，不会删除游戏。`,
      label: '确认删除收藏夹', danger: true, onConfirm: () => saveFavorite('/api/favorite-folders',
        { action: 'delete', folderId: selected.id, confirm: true }, '已删除收藏夹', { fallback: activeFavoriteFolderButton }) });
  }]);
  tools.replaceChildren(...controls.map(([label, key, action]) => {
    const button = makeButton(label, 'button secondary compact favorite-write', action);
    button.disabled = !canWrite();
    button.dataset.favoriteFocus = key;
    return button;
  }));
  if (focusedKey) favoriteFocus(focusedKey, activeFavoriteFolderButton());
  return selected;
}

const browseStorageKey = 'buttercoding.sort-direction.v1';
let browseSortPreference = {};
try { browseSortPreference = JSON.parse(localStorage.getItem(browseStorageKey) ?? '{}') || {}; } catch { /* session only */ }
if (typeof browseSortPreference !== 'object' || Array.isArray(browseSortPreference)) browseSortPreference = {};

function reverseBrowseSort(view, mode) {
  return !['manual', 'random'].includes(mode) && browseSortPreference[`${view}:${mode}`] === 'reverse';
}

function syncBrowseDirection(view, mode) {
  const group = byId(`${view}-sort-direction`);
  group.hidden = ['manual', 'random'].includes(mode);
  for (const button of group.querySelectorAll('[data-direction]')) {
    button.setAttribute('aria-pressed', String((button.dataset.direction === 'reverse') === reverseBrowseSort(view, mode)));
  }
}

const HOME_TARGET_PAGE_SIZE = 40;
let homeColumns = 1;

function gridColumnCount(grid, fallback) {
  return grid.clientWidth ? getComputedStyle(grid).gridTemplateColumns.trim().split(/\s+/).length : fallback;
}

function fullRowPageSize(columns, target) {
  return columns * Math.max(1, Math.round(target / columns));
}

function homeGridColumns() {
  return gridColumnCount(byId('home-wall'), homeColumns);
}
const HOME_FIRST_PAINT_COVERS = 24;
const HOME_INLINE_INSPECTOR = matchMedia('(min-width: 1060px)');
// Keep the ranking stable across pages, even when offscreen thumbnails finish loading.
let homeFirstCoverCheckDone = false;
const homeCoverRanks = new Map();

function homeArt(item) {
  if (item.coverPath) return coverThumb(item.workId, 'home-art');
  const stage = el('span', 'cover-slot home-art');
  stage.dataset.coverState = 'missing';
  stage.append(coverPlaceholderNode());
  return stage;
}

function homeVersion(work) {
  return work.versions.find((item) => item.id === model.homeSelectedReleaseId) ?? (work.series ? work.lastPlayed : work.primary);
}

function openHomeVersionDetails(work, { autoMatch = false } = {}) {
  const item = homeVersion(work);
  if (byId('release-dialog').open) return;
  showReleaseDetails([item, ...work.versions.filter((entry) => entry !== item && entry.workId === item.workId)], { drawer: true });
  if (autoMatch) {
    const fold = byId('release-metadata-fold');
    const button = byId('release-metadata-auto');
    if (!button) return;
    fold.open = true;
    fold.querySelector('summary')?.focus();
    button.click();
  }
}

function openHomeWork(work) {
  if (!work.series) { openHomeVersionDetails(work); return; }
  const dialog = byId('home-game-dialog');
  if (dialog.open) return;
  dialog.dataset.homeKey = work.key;
  renderHomeInspector(work, byId('home-game-details'));
  dialog.showModal();
}

function renderHomeInspectors(work) {
  renderHomeInspector(work);
  const dialog = byId('home-game-dialog');
  if (!dialog.open) return;
  if (work?.key === dialog.dataset.homeKey) renderHomeInspector(work, byId('home-game-details'));
  else dialog.close();
}

const hasHomeDescription = (item) => item.description && !item.descriptionIsLegacyJapanese;

function renderHomeInspector(work, panel = byId('home-inspector')) {
  panel.hidden = !work;
  panel.replaceChildren();
  if (!work) return;
  const options = new Map(model.state.options.map((option) => [option.id, option]));
  const { series, versions } = work;
  const item = homeVersion(work);
  const cover = series ? work.primary : item;
  // Summary metadata belongs to the game, not to whichever chapter version is selected for file actions.
  const info = series ? work.info : item;
  const summary = series ? work.summary : item;
  const head = el('div', 'home-inspector-head');
  head.append(el('span', 'home-inspector-indicator'), el('span', '', '已选游戏'));
  const art = homeArt(cover);
  const artFrame = el('div', 'home-inspector-art');
  artFrame.append(art);
  const image = art.querySelector('img');
  if (image) {
    const zoom = makeButton('查看大图 ↗', 'button secondary compact home-zoom', () => openCoverLightbox(cover, versions, options, series));
    zoom.hidden = art.dataset.coverState !== 'present';
    image.addEventListener('load', () => { zoom.hidden = false; });
    artFrame.append(zoom);
  }
  const body = el('div', 'home-inspector-body');
  const title = el('h2', '', series?.name ?? display(item.titleJp, releaseName(item)));
  title.id = `${panel.id}-title`;
  if (series && panel.id === 'home-game-details') {
    title.tabIndex = -1;
    title.autofocus = true;
  }
  body.append(title);
  const metadata = [series?.titleJp, info.circle, info.releaseDate, info.rj].filter(Boolean).join(' · ');
  if (metadata) body.append(el('p', 'home-inspector-meta', metadata));
  const tags = el('div', 'home-inspector-badges');
  const statuses = new Set(versions.map((version) => version.status));
  const status = series && statuses.size > 1 ? '章节状态不一'
    : item.status === 'fav' ? '版本状态：收藏' : RELEASE_STATUS_LABEL.get(item.status) ?? '待玩';
  tags.append(el('span', 'badge', (series ? versions.some((version) => version.playing) : item.playing) ? '运行中' : status));
  if (series) tags.append(el('span', 'home-inspector-version-count', `${count(series.works.length)} 个章节`));
  tags.append(el('span', 'home-inspector-version-count', `${count(versions.length)} 个版本`));
  body.append(tags);
  if (versions.length > 1) {
    const select = el('select');
    select.id = `${panel.id}-version`;
    const label = (version) => `#${version.id} · ${version.relPath}`;
    const choices = series ? series.works.flatMap((chapter) => versions.filter((version) => version.workId === chapter.id)
      .map((version) => [String(version.id), `${groupWorkLabel(chapter)} · ${label(version)}`]))
      : versions.map((version) => [String(version.id), label(version)]);
    selectValues(select, choices, String(item.id), String(item.id));
    select.addEventListener('change', () => {
      model.homeSelectedReleaseId = Number(select.value);
      renderHomeInspectors(work);
      byId(select.id)?.focus({ preventScroll: true });
    });
    body.append(field('游戏版本', select));
  }
  const actions = releaseActions(item, false, { chooseChapter: series ? () => openSeriesChapters(series) : undefined });
  const details = makeButton('版本详情', 'button secondary compact home-open-work', () => openHomeVersionDetails(work));
  const starKey = panel.id + ':star';
  const star = series ? chapterFavoriteButton(work, starKey) : favoriteToggle(item, { key: starKey, name: work.name });
  actions.prepend(details, star);
  if (model.state.capabilities?.releaseMetadataFields && !item.coverPath) {
    const autoMatch = makeButton('自动匹配信息', 'button secondary compact home-match-metadata', () => openHomeVersionDetails(work, { autoMatch: true }));
    actions.append(autoMatch);
  }
  actions.append(trashReleaseButton(item, `${panel.id}-trash`, '删除此版本'));
  body.append(actions);
  if (panel.id === 'home-game-details') {
    const feedback = el('p', 'form-feedback favorite-dialog-feedback');
    feedback.hidden = true;
    feedback.setAttribute('role', 'status');
    body.append(feedback);
  }
  // The series summary has no one-click launch; recommendations remain available in version details.
  const isCurrent = () => model.view === 'home' && model.homeSelectedKey === work.key && homeVersion(work).id === item.id;
  if (!series && isCurrent()) appendMtoolLaunchRecommendation(body, item, isCurrent);
  const facts = el('dl', 'home-inspector-facts');
  addDetail(facts, '版本翻译', options.get(item.tsId)?.label ?? '未标注');
  addDetail(facts, '累计游玩', formatDuration(versions.reduce((sum, version) => sum + (Number(version.totalSeconds) || 0), 0)));
  addDetail(facts, '最近启动', work.lastPlayed.lastPlayedAt ? formatTimestamp(work.lastPlayed.lastPlayedAt) : '从未');
  body.append(facts);
  const about = el('details', 'home-inspector-about');
  about.open = true;
  about.append(el('summary', '', '游戏简介'));
  if (hasHomeDescription(summary)) {
    about.append(el('p', '', summary.description));
    if (series && (!series.titleJp || summary.titleJp !== series.titleJp)) {
      const chapter = series.works.find((entry) => entry.id === summary.workId);
      if (chapter) about.append(el('p', '', `简介来源：${groupWorkLabel(chapter)}`));
    }
  } else {
    about.append(el('p', '', '暂无简体中文简介。'));
    const source = summary.rj ? summary : info;
    if (source.rj) about.append(workDescriptionButton(source, () => {
      renderHomeInspectors(work);
      panel.querySelector('.home-inspector-about summary')?.focus({ preventScroll: true });
    }));
  }
  body.append(about);
  if (series?.note) {
    const notes = el('details', 'home-inspector-about');
    notes.append(el('summary', '', '游戏备注'), el('p', '', series.note));
    body.append(notes);
  }
  panel.append(head, artFrame, body);
}

function selectHomeWork(work) {
  if (model.homeSelectedKey === work.key) return;
  model.homeSelectedKey = work.key;
  model.homeSelectedReleaseId = null;
  for (const card of byId('home-wall').children) {
    const tile = card.querySelector('.home-cover-tile');
    const selected = tile.dataset.homeKey === work.key;
    tile.setAttribute('aria-pressed', String(selected));
    tile.tabIndex = selected ? 0 : -1;
    card.querySelectorAll('button:not(.home-cover-tile)').forEach((button) => { button.tabIndex = selected ? 0 : -1; });
  }
  renderHomeInspector(work);
}

function homeCoverTile(work, words, index, pageItems) {
  const item = work.primary;
  const selected = work.key === model.homeSelectedKey;
  const tile = makeButton('', 'home-cover-tile', () => {
    selectHomeWork(work);
    if (!HOME_INLINE_INSPECTOR.matches) openHomeWork(work);
  });
  tile.dataset.homeKey = work.key;
  tile.dataset.coverWorkId = String(item.workId);
  if (work.series) tile.dataset.seriesId = String(work.series.id);
  else tile.dataset.workId = String(item.workId);
  const name = work.name;
  tile.title = name;
  tile.tabIndex = selected ? 0 : -1;
  tile.setAttribute('aria-pressed', String(selected));
  const caption = el('span', 'home-cover-caption');
  const title = el('span', 'home-cover-name');
  appendHighlight(title, name, words);
  caption.append(title);
  const sub = work.series ? `系列 · ${count(work.series.works.length)} 个章节` : [work.parentSeries?.name, item.circle, item.rj].filter(Boolean).join(' · ');
  if (sub) caption.append(el('span', 'home-cover-meta', sub));
  tile.setAttribute('aria-label', work.series ? `${name}，${sub}` : name);
  tile.append(homeArt(item), caption);
  tile.addEventListener('dblclick', () => { if (HOME_INLINE_INSPECTOR.matches) openHomeWork(work); });
  tile.addEventListener('keydown', (event) => {
    if (event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      selectHomeWork(work);
      openHomeWork(work);
      return;
    }
    const grid = byId('home-wall');
    const columns = homeGridColumns();
    const col = index % columns;
    const delta = { ArrowLeft: col > 0 ? -1 : 0, ArrowRight: col < columns - 1 ? 1 : 0,
      ArrowUp: -columns, ArrowDown: columns, Home: -index, End: pageItems.length - 1 - index }[event.key];
    if (delta == null) return;
    event.preventDefault();
    const next = index + delta;
    if (!delta || !pageItems[next]) return;
    selectHomeWork(pageItems[next]);
    const nextTile = grid.children[next].querySelector('.home-cover-tile');
    nextTile.focus({ preventScroll: true });
    nextTile.scrollIntoView({ block: 'nearest' });
  });
  const card = el('div', 'home-cover-card');
  card.dataset.homeKey = work.key;
  card.dataset.coverWorkId = String(item.workId);
  const starKey = 'home-star:' + work.key;
  const star = work.series ? chapterFavoriteButton(work, starKey, true) : favoriteToggle(item, { iconOnly: true, key: starKey, name });
  star.tabIndex = selected ? 0 : -1;
  card.append(tile, star);
  if (model.homeScope === 'favorite' && model.state.capabilities?.favoriteFolders === true) {
    const membership = makeButton('收藏夹…', 'button secondary compact home-folder-member', () => {
      openFavoritePicker({ type: 'membership', workId: item.workId }, membership, '管理收藏夹：' + name,
        '默认收藏夹保留星标作品；以下操作只影响对应的自建收藏夹。');
    });
    membership.dataset.favoriteFocus = 'home-membership:' + work.key;
    membership.setAttribute('aria-haspopup', 'dialog');
    membership.tabIndex = selected ? 0 : -1;
    card.append(membership);
    if (favoriteFolders().length) {
      card.draggable = true;
      card.classList.add('favorite-drag-source');
      card.querySelectorAll('img').forEach((image) => { image.draggable = false; });
      card.addEventListener('dragstart', (event) => {
        if (!canWrite() || !item.favorite || event.target !== card) { event.preventDefault(); return; }
        favoriteDragWork = item.workId;
        event.dataTransfer.effectAllowed = 'copy';
        event.dataTransfer.setData(favoriteDragType, String(item.workId));
        card.classList.add('is-dragging');
      });
      card.addEventListener('dragend', () => {
        favoriteDragWork = null;
        card.classList.remove('is-dragging');
        byId('favorite-folder-tabs').querySelectorAll('.is-drop-target').forEach((node) => node.classList.remove('is-drop-target'));
      });
    }
  }
  return card;
}

function resetHomeBrowse() {
  byId('global-query').value = '';
  model.homeScope = 'all';
  model.homePage = 0;
  submitLibrarySearch();
  byId('global-query').focus();
}

function checkHomeFirstCovers(grid, tiles) {
  homeFirstCoverCheckDone = true;
  const checks = tiles.slice(0, HOME_FIRST_PAINT_COVERS).map((tile) => {
    const art = tile.querySelector('.home-art');
    const image = art.querySelector('img');
    if (!image) return Promise.resolve(art.dataset.workId ? 'missing' : 'unassigned');
    image.loading = 'eager';
    if (image.complete) return Promise.resolve(image.naturalWidth ? 'present' : 'missing');
    return new Promise((resolve) => {
      image.addEventListener('load', () => resolve('present'), { once: true });
      image.addEventListener('error', () => resolve('missing'), { once: true });
    });
  });
  void Promise.all(checks).then((results) => {
    if (!results.includes('missing') || model.view !== 'home' || grid.firstElementChild !== tiles[0] ||
        grid.contains(document.activeElement) || byId('home-inspector').contains(document.activeElement) ||
        byId('release-dialog').open || window.scrollY > 0) return;
    results.forEach((state, i) => {
      if (state !== 'unassigned') homeCoverRanks.set(Number(tiles[i].dataset.coverWorkId), state === 'present' ? 2 : 0);
    });
    if (results[tiles.findIndex((tile) => tile.dataset.homeKey === model.homeSelectedKey)] === 'missing') {
      model.homeSelectedKey = null;
      model.homeSelectedReleaseId = null;
    }
    renderHome();
  });
}

function homeArtRank(item) {
  return item.coverPath ? homeCoverRanks.get(item.workId) ?? 1 : 0;
}

function renderHome({ keepSelection = false } = {}) {
  if (!model.state || model.view !== 'home') return;
  const sort = byId('home-sort').value;
  syncBrowseDirection('home', sort);
  const recent = model.homeScope === 'recent';
  const defaultOrder = ({ cover: recent ? '最近启动优先' : '有封面优先', addedDesc: '入库时间由新到旧',
    lastPlayed: '启动时间由近到远', releaseDateDesc: '发售日由新到旧', name: '按名称排列' })[sort];
  const undated = ['addedDesc', 'releaseDateDesc'].includes(sort) || (sort === 'lastPlayed' && !recent);
  byId('home-sort-note').textContent = '正序：' + defaultOrder + '；倒序：完全反转。' + (undated ? '未记录时间的作品正序排在最后，倒序排在最前。' : '');
  const folder = renderFavoriteFolders();
  const folderWorkIds = folder ? new Set(folder.workIds) : null;
  const words = searchWords(byId('global-query').value);
  const groups = new Map();
  const seriesById = new Map(model.series.map((series) => [series.id, series]));
  for (const item of model.state.releases) {
    if (model.homeScope === 'favorite' && (!item.favorite || (folderWorkIds && !folderWorkIds.has(item.workId)))) continue;
    const parentSeries = seriesById.get(item.seriesId);
    const series = model.homeScope === 'favorite' ? null : parentSeries;
    const key = series ? `series:${series.id}` : `work:${item.workId}`;
    if (!groups.has(key)) groups.set(key, { key, series, parentSeries, versions: [] });
    groups.get(key).versions.push(item);
  }
  const matches = [];
  for (const { key, series, parentSeries, versions } of groups.values()) {
    const ordered = sortLibrary([...versions], 'lastPlayed');
    const lastPlayed = ordered[0];
    if (model.homeScope === 'recent' && !lastPlayed.lastPlayedAt) continue;
    const initials = words.length && parentSeries && model.dictionary ? pinyinInitials(parentSeries.name, model.dictionary) : '';
    const seriesFields = parentSeries ? [parentSeries.name, parentSeries.titleJp, initials] : [];
    const seriesMatch = parentSeries && matchesQuery(seriesFields, words);
    const matched = seriesMatch ? ordered : ordered.filter((item) => {
      const work = parentSeries?.works.find((entry) => entry.id === item.workId);
      const fields = work ? [...seriesFields, groupWorkLabel(work)] : seriesFields;
      const remaining = words.filter((word) => !fields.some((value) => normalized(value).includes(word)));
      return matchRelease(model.libraryIndex.get(item.id) ?? [], remaining, true, false) !== null;
    });
    if (!matched.length) continue;
    // The cover is independent of the search hit and never decides which release launches.
    const primary = series ? ordered.reduce((best, item) => homeArtRank(item) > homeArtRank(best) ? item : best, lastPlayed) : matched[0];
    const latest = sortLibrary([...versions], 'addedDesc')[0];
    const newest = series ? sortLibrary([...versions], 'releaseDateDesc')[0] : primary;
    const info = series && (ordered.find((item) => series.titleJp && item.titleJp === series.titleJp) ??
      ordered.find((item) => item.rj || item.circle || item.releaseDate) ?? primary);
    const summary = series && (hasHomeDescription(info) ? info : ordered.find(hasHomeDescription) ?? info);
    const chapter = !series && parentSeries?.works.find((entry) => entry.id === primary.workId);
    matches.push({ key, series, parentSeries, primary, info, summary, versions, latest, lastPlayed, newest,
      name: series?.name ?? (chapter ? groupWorkLabel(chapter) : coverName(primary)) });
  }
  if ((model.homeScope === 'recent' && sort === 'cover') || sort === 'lastPlayed') {
    matches.sort((a, b) => LIBRARY_SORTS.get('lastPlayed')(a.lastPlayed, b.lastPlayed));
  } else if (sort === 'cover' || sort === 'addedDesc') {
    matches.sort((a, b) => (sort === 'cover' ? homeArtRank(b.primary) - homeArtRank(a.primary) : 0) ||
      LIBRARY_SORTS.get('addedDesc')(a.latest, b.latest));
  } else if (sort === 'name') {
    matches.sort((a, b) => collator.compare(a.name, b.name) || a.primary.id - b.primary.id);
  } else {
    matches.sort((a, b) => LIBRARY_SORTS.get(sort)(a.newest, b.newest));
  }
  // Stable state order breaks comparator ties; reverse the entire result before paging.
  if (reverseBrowseSort('home', sort)) matches.reverse();
  const grid = byId('home-wall');
  const focusedTile = grid.contains(document.activeElement);
  const focusedKey = focusedTile ? document.activeElement.dataset.favoriteFocus : null;
  grid.hidden = !matches.length;
  byId('home-inspector').hidden = !matches.length;
  const columns = homeGridColumns();
  const pageSize = fullRowPageSize(columns, HOME_TARGET_PAGE_SIZE);
  if (keepSelection) {
    const selectedIndex = matches.findIndex((work) => work.key === model.homeSelectedKey);
    if (selectedIndex >= 0) model.homePage = Math.floor(selectedIndex / pageSize);
  }
  homeColumns = columns;
  const [page, pageItems] = makePage('home-pager', matches, model.homePage, pageSize);
  const selected = pageItems.find((work) => work.key === model.homeSelectedKey) ?? pageItems[0];
  const selectedKey = selected?.key ?? null;
  if (selectedKey !== model.homeSelectedKey) model.homeSelectedReleaseId = null;
  model.homeSelectedKey = selectedKey;
  model.homePage = page;
  byId('home-wall-title').textContent = words.length ? '搜索结果' : ({ all: '封面墙', recent: '最近游玩', favorite: folder?.name ?? '我的收藏' })[model.homeScope];
  byId('home-result-count').textContent = `${count(matches.length)} / ${count(groups.size)} 款游戏`;
  for (const button of document.querySelectorAll('[data-home-scope]')) {
    button.setAttribute('aria-pressed', String(button.dataset.homeScope === model.homeScope));
  }
  const tiles = pageItems.map((work, index) => homeCoverTile(work, words, index, pageItems));
  grid.replaceChildren(...tiles);
  if (focusedTile) favoriteFocus(focusedKey, grid.querySelector('.home-cover-tile[aria-pressed="true"]'));
  if (!homeFirstCoverCheckDone && page === 0 && model.view === 'home' && model.homeScope === 'all' && sort === 'cover' && !reverseBrowseSort('home', sort) && !words.length &&
      tiles.some((tile) => tile.querySelector('.home-art img'))) checkHomeFirstCovers(grid, tiles);
  const empty = byId('home-empty');
  empty.hidden = Boolean(selected);
  empty.replaceChildren();
  if (!selected) {
    const icon = el('img');
    icon.src = '/butter-icon.svg';
    icon.alt = '';
    const [title, text] = !model.state.releases.length ? ['游戏库还是空的', '导入已有游戏目录，或在候选复核里确认入库。']
      : words.length ? ['没有找到符合条件的游戏', '试试作品名、拼音或 RJ 番号。']
      : model.homeScope === 'recent' ? ['还没有游玩记录', '从全部游戏选择一款开始。']
      : folder ? ['这个收藏夹是空的', '可从默认收藏夹拖入作品，或使用作品卡片上的「收藏夹…」。']
      : ['还没有收藏', '点击作品封面上的星标，即可加入默认收藏夹。'];
    empty.append(icon, el('h3', '', title), el('p', '', text), !model.state.releases.length
      ? makeButton('导入游戏', 'button primary compact', () => setView('import'))
      : makeButton(words.length ? '清除搜索' : '返回全部游戏', 'button secondary compact', resetHomeBrowse));
  }
  renderHomeInspectors(selected);
}

async function loadMatchWorkbench() {
  if (model.matchLoading) return;
  model.matchLoading = true;
  try {
    model.matchWorkbench = await request('/api/dlsite/workbench');
    model.matchLoaded = true;
    renderMatch();
  } catch (error) {
    byId('match-rows').replaceChildren(el('p', 'form-feedback error', `读取匹配报告失败：${error.message}`));
    model.matchLoaded = false;
  } finally { model.matchLoading = false; }
}

function matchFilteredItems() {
  const data = model.matchWorkbench;
  if (!data) return [];
  const query = (byId('match-query')?.value ?? '').trim().toLowerCase();
  const filter = byId('match-status')?.value ?? '';
  return (data.items ?? []).filter((item) => {
    if (filter === 'done' && !(item.decision || item.confirmed)) return false;
    if (filter === 'pending' && (item.decision || item.confirmed)) return false;
    if (filter && !['done', 'pending'].includes(filter) && item.status !== filter) return false;
    if (!query) return true;
    const text = [item.displayName, item.titleJp, item.currentRj, item.circle,
      ...item.candidates.flatMap((candidate) => [candidate.rj, candidate.title, candidate.titleJp, candidate.circle]),
      ...(item.japaneseNames ?? [])].join(' ').toLowerCase();
    return text.includes(query);
  });
}

function renderMatch() {
  const holder = byId('match-rows');
  if (!holder) return;
  if (!model.matchWorkbench) {
    holder.replaceChildren(el('p', 'muted', '正在读取匹配报告…'));
    byId('match-empty').hidden = true;
    return;
  }
  const matches = matchFilteredItems();
  const [page, pageItems] = makePage('match-pager', matches, model.matchPage, 20);
  model.matchPage = page;
  byId('match-results').textContent = `${count(matches.length)} / ${count(model.matchWorkbench.total)} 条`;
  byId('match-empty').hidden = matches.length !== 0;
  const rows = pageItems.map((item) => {
    const row = el('article', 'match-row');
    const local = el('div', 'match-local');
    local.append(coverThumb(item.workId));
    const localBody = el('div', 'match-local-body');
    localBody.append(el('strong', '', item.displayName));
    localBody.append(el('p', 'meta', [item.currentRj, item.circle, item.confirmed ? '已确认' : null,
      item.decision === 'skipped' ? '已跳过' : null].filter(Boolean).join(' · ')));
    localBody.append(el('span', `match-status-badge status-${item.status}`, item.status));
    localBody.append(makeButton('详情', 'button secondary compact', () => {
      const release = model.state.releases.find((entry) => entry.workId === item.workId);
      if (release) showReleaseDetails([release], { drawer: true });
    }));
    local.append(localBody);
    const candidates = el('div', 'match-candidates');
    const list = item.candidates.length ? item.candidates.slice(0, 4) : [];
    if (!list.length) candidates.append(el('p', 'muted', '报告没有候选；可到版本详情使用联网搜索。'));
    for (const candidate of list) {
      const candidateNode = el('div', 'match-candidate');
      const cover = el('div', 'match-candidate-cover');
      if (candidate.coverUrl) {
        const image = el('img');
        image.loading = 'lazy';
        image.alt = candidate.title ?? candidate.rj;
        image.src = `/api/dlsite/cover?url=${encodeURIComponent(candidate.coverUrl)}`;
        image.addEventListener('error', () => { image.remove(); });
        cover.append(image);
      }
      const body = el('div', 'match-candidate-body');
      body.append(el('strong', '', candidate.titleJp || candidate.title || candidate.rj));
      body.append(el('p', 'meta', [candidate.rj, candidate.circle, candidate.releaseDate,
        `score ${candidate.score ?? '—'}`].filter(Boolean).join(' · ')));
      const actions = el('div', 'match-candidate-actions');
      const apply = makeButton('应用', 'button primary compact', () => applyMatchCandidate(item, candidate));
      apply.disabled = !canWrite() || item.decision === 'skipped' || item.currentRj === candidate.rj;
      const skip = makeButton('跳过', 'button secondary compact', () => skipMatchCandidate(item));
      skip.disabled = !canWrite() || Boolean(item.decision);
      actions.append(apply, skip);
      body.append(actions);
      candidateNode.append(cover, body);
      candidates.append(candidateNode);
    }
    row.append(local, candidates);
    return row;
  });
  holder.replaceChildren(...(rows.length ? rows : [el('p', 'muted', '没有符合条件的候选。')]));
  const nav = byId('nav-match');
  if (nav) {
    const pending = (model.matchWorkbench.items ?? []).filter((item) => !item.decision && !item.confirmed).length;
    nav.hidden = !pending;
    nav.textContent = pending ? count(pending) : '';
  }
}

async function applyMatchCandidate(item, candidate) {
  if (!canWrite()) return;
  if (!candidate?.rj) return;
  showNotice('working', `正在应用 ${candidate.rj}…`);
  setBusy(true);
  try {
    await request('/api/dlsite/apply', { workId: item.workId, rj: candidate.rj, covers: true, tags: true, confirm: true });
    await request('/api/dlsite/workbench/decision', { workId: item.workId, status: 'applied', rj: candidate.rj });
    await loadState();
    model.matchLoaded = false;
    await loadMatchWorkbench();
    renderAll();
    showNotice('success', `已应用 ${candidate.rj}。`);
  } catch (error) {
    showNotice('error', error.message);
  } finally { setBusy(false); }
}

async function skipMatchCandidate(item) {
  if (!canWrite() || !item) return;
  mutate('/api/dlsite/workbench/decision', { workId: item.workId, status: 'skipped' }, '已跳过该候选。', {
    onSaved: () => { model.matchLoaded = false; loadMatchWorkbench(); },
  });
}

function groupButton(text, action, variant = 'secondary', write = true) {
  const button = makeButton(text, `button ${variant} compact${write ? ' group-control' : ''}`, action);
  if (write) button.disabled = !canWrite();
  return button;
}

function groupWorkLabel(work) {
  const chapter = [work.chapterNo == null ? '' : `第 ${work.chapterNo} 章`, work.chapterLabel].filter(Boolean).join(' · ');
  return `${chapter ? `${chapter} — ` : ''}${display(work.displayName, `作品 #${work.id}`)}`;
}

function groupAbout(entry) {
  return [entry.titleJp, entry.note ?? entry.description].filter(Boolean).join('\n');
}

function groupWorkLine(work, actions = [], { chapterDialog = false } = {}) {
  const line = el('div', 'group-work-line');
  line.dataset.workId = String(work.id);
  const name = el('span', 'group-work-name', groupWorkLabel(work));
  if (work.rj) name.append(el('small', 'meta', work.rj));
  const controls = el('div', 'group-work-actions');
  const versions = sortLibrary([...(model.releasesByWork.get(work.id) ?? [])], 'lastPlayed');
  if (versions.length) {
    const pick = el('select');
    let active = versions.length === 1 ? versions[0] : null;
    if (versions.length > 1) {
      pick.setAttribute('aria-label', `${groupWorkLabel(work)}的版本`);
      selectValues(pick, [['', '请选择要启动的版本'], ...versions.map((item) => [String(item.id), `#${item.id} · ${item.relPath}`])], '', '');
      controls.append(pick);
    }
    const details = groupButton('详情', () => {
      if (chapterDialog) byId('series-chapters-dialog').close();
      const first = active ?? versions[0];
      showReleaseDetails([first, ...versions.filter((item) => item !== first)], { drawer: true });
    }, 'secondary', false);
    const launch = makeButton('启动', 'button primary compact desktop-action', () => {
      if (active) startRelease(active, () => { if (chapterDialog) byId('series-chapters-dialog').close(); });
    });
    const reason = el('small', 'meta');
    const syncLaunch = () => {
      const text = !model.state.capabilities?.launchRelease ? '当前模式不支持启动' : active && launchBlockReason(active);
      launch.dataset.blocked = String(!active || Boolean(text));
      launch.disabled = !canWrite() || launch.dataset.blocked === 'true';
      reason.textContent = text || '';
      reason.hidden = !text;
    };
    pick.addEventListener('change', () => {
      active = versions.find((item) => String(item.id) === pick.value) ?? null;
      syncLaunch();
    });
    syncLaunch();
    controls.append(details, launch, ...actions, reason);
  } else {
    controls.append(el('small', 'meta', '没有可用版本'), ...actions);
  }
  line.append(name, controls);
  return line;
}

function renderSeriesChapters() {
  const dialog = byId('series-chapters-dialog');
  const series = model.series.find((entry) => entry.id === model.chapterSeriesId);
  if (!series) { if (dialog.open) dialog.close(); return; }
  byId('series-chapters-title').textContent = `${series.name} · 选择章节启动`;
  const about = byId('series-chapters-about');
  about.textContent = groupAbout(series);
  about.hidden = !about.textContent;
  const words = searchWords(byId('series-chapters-query').value);
  const matches = series.works.filter((work) => matchesQuery([groupWorkLabel(work), work.rj], words));
  byId('series-chapters-list').replaceChildren(...(matches.length
    ? matches.map((work) => groupWorkLine(work, [], { chapterDialog: true }))
    : [el('p', 'help', series.works.length ? '没有匹配的章节。' : '还没有加入游戏。')]));
}

function openSeriesChapters(series) {
  model.chapterSeriesId = series.id;
  byId('series-chapters-query').value = '';
  renderSeriesChapters();
  byId('series-chapters-dialog').showModal();
}

function groupFormError(id, message = '') {
  const node = byId(id);
  node.textContent = message;
  node.hidden = !message;
}

function openGroupEditor(kind, entry) {
  model.groupEditor = { kind, entry };
  byId('group-editor-title').textContent = `编辑${kind === 'series' ? '系列' : '合集'}资料`;
  byId('group-editor-name').value = entry.name;
  byId('group-editor-jp-field').hidden = kind !== 'series';
  byId('group-editor-jp').value = entry.titleJp ?? '';
  byId('group-editor-about').value = entry.note ?? entry.description ?? '';
  groupFormError('group-editor-error');
  byId('group-editor-dialog').showModal();
}

function renderGroupMemberPicker() {
  if (!model.groupMember) return;
  const { kind, entry } = model.groupMember;
  const words = searchWords(byId('group-member-query').value);
  const excluded = new Set(entry.works.map((work) => work.id));
  const seriesNames = new Map(model.series.map((series) => [series.id, series.name]));
  const options = [];
  for (const [id, versions] of model.releasesByWork) {
    if (excluded.has(id) || !versions.some((item) => matchRelease(model.libraryIndex.get(item.id) ?? [], words, true, false) !== null ||
        (words.length === 1 && String(id) === words[0]))) continue;
    const item = versions[0];
    const previous = kind === 'series' && seriesNames.get(item.seriesId);
    options.push([String(id), `${coverName(item)}${item.rj ? ` · ${item.rj}` : ''} · #${id}${previous ? `（当前：${previous}）` : ''}`]);
  }
  options.sort((a, b) => collator.compare(a[1], b[1]));
  const select = byId('group-member-work');
  selectValues(select, [['', options.length ? '请选择一款游戏' : '没有符合条件的可添加游戏'], ...options], select.value, '');
  syncGroupMemberSubmit();
}

function syncGroupMemberSubmit() {
  const button = byId('group-member-submit');
  button.dataset.blocked = String(!byId('group-member-work').value);
  button.disabled = !canWrite() || button.dataset.blocked === 'true';
}

function openGroupMember(kind, entry) {
  model.groupMember = { kind, entry };
  byId('group-member-form').reset();
  byId('group-member-title').textContent = `向「${entry.name}」添加游戏`;
  const chapter = byId('group-member-chapter');
  chapter.hidden = kind !== 'series';
  chapter.querySelectorAll('input').forEach((input) => { input.disabled = chapter.hidden; });
  groupFormError('group-member-error');
  renderGroupMemberPicker();
  byId('group-member-dialog').showModal();
}

function updateGroup(path, payload, success, dialogId, errorId) {
  mutate(path, payload, success, {
    onSaved: () => {
      if (dialogId && byId(dialogId).open) byId(dialogId).close();
      if (byId('release-dialog').open) {
        refreshReleaseDetailItems();
        if (model.releaseDetailItems.length) renderReleaseDetails();
      }
      if (byId('series-chapters-dialog').open) renderSeriesChapters();
    },
    onError: (error) => {
      if (!error.status || error.status === 403 || error.status >= 500) {
        if (dialogId && byId(dialogId).open) byId(dialogId).close();
        return false; // Preserve mutate's uncertain-result lockout.
      }
      if (error.code === 'SERIES_MEMBERSHIP_CHANGED') {
        if (dialogId && byId(dialogId).open) byId(dialogId).close();
        model.stale = true;
        return false;
      }
      if (!errorId || !byId(dialogId).open) return false;
      groupFormError(errorId, error.message);
      return true;
    },
  });
}

function renderGroups() {
  const seriesById = new Map(model.series.map((entry) => [entry.id, entry]));
  for (const [kind, entries, title, listId, countId] of [
    ['series', model.series, '系列', 'series-list', 'series-count'],
    ['collections', model.collections, '合集', 'collection-list', 'collections-count'],
  ]) {
    const isSeries = kind === 'series';
    byId(countId).textContent = `${count(entries.length)} 个`;
    byId(listId).replaceChildren(...(entries.length ? entries.map((entry) => {
      const card = el('article', 'group-card');
      card.dataset.groupId = String(entry.id);
      const idKey = isSeries ? 'seriesId' : 'collectionId';
      const head = el('div', 'group-card-head');
      head.append(el('strong', '', entry.name), el('span', 'badge', entry.confirmed ? '已确认' : '待确认'));
      const toolbar = el('div', 'group-work-actions group-toolbar');
      const update = (suffix, message) => updateGroup(`/api/${kind}/${suffix}`, { [idKey]: entry.id }, message);
      toolbar.append(groupButton('编辑资料', () => openGroupEditor(kind, entry)),
        groupButton('添加游戏', () => openGroupMember(kind, entry)));
      if (!entry.confirmed) toolbar.append(groupButton('确认分组', () => update('confirm', '已确认分组。')));
      toolbar.append(groupButton(`删除${title}`, () => openDecision({
        title: `删除「${entry.name}」？`, text: '只删除分组及成员关系，不会删除游戏、目录或存档。',
        label: `删除${title}`, danger: true, onConfirm: () => update('delete', `已删除${title}。`),
      }), 'danger'));
      const works = el('div', 'group-works');
      for (const work of entry.works) {
        const remove = groupButton('移出', () => openDecision({
          title: `从${title}移出「${groupWorkLabel(work)}」？`,
          text: '只移出当前分组，不会从游戏库移除，也不会删除任何文件。', label: '确认移出',
          onConfirm: () => isSeries
            ? updateGroup('/api/series/assign', { workId: work.id, seriesId: null, expectedSeriesId: entry.id }, '已移出系列。')
            : updateGroup('/api/collections/work/remove', { collectionId: entry.id, workId: work.id }, '已移出合集。'),
        }));
        works.append(groupWorkLine(work, [remove]));
      }
      for (const member of entry.series ?? []) {
        const series = seriesById.get(member.id);
        if (!series) continue;
        const details = el('details', 'group-subseries');
        details.append(el('summary', '', `${series.name} · ${count(series.works.length)} 个章节`));
        const actions = el('div', 'group-work-actions group-toolbar');
        actions.append(groupButton('选择章节', () => openSeriesChapters(series), 'secondary', false),
          groupButton('移出系列', () => updateGroup('/api/collections/series/remove', {
            collectionId: entry.id, seriesId: series.id,
          }, '已从合集移出系列。')));
        details.append(actions, ...series.works.map((work) => groupWorkLine(work)));
        works.append(details);
      }
      if (!works.childElementCount) works.append(el('p', 'help', `空${title}。`));
      if (!isSeries) {
        const available = model.series.filter((series) => !entry.series.some((member) => member.id === series.id));
        if (available.length) {
          const add = el('div', 'group-add-row');
          const select = el('select');
          select.setAttribute('aria-label', `添加系列到${entry.name}`);
          selectValues(select, [['', '选择要添加的系列'], ...available.map((series) => [String(series.id), series.name])], '', '');
          add.append(select, groupButton('添加系列', () => {
            if (select.value) updateGroup('/api/collections/series/add', { collectionId: entry.id, seriesId: Number(select.value) }, '已加入系列。');
          }));
          card.append(head, toolbar, add);
        }
      }
      if (!card.childElementCount) card.append(head, toolbar);
      const about = groupAbout(entry);
      if (about) head.after(el('p', 'group-about', about));
      card.append(works);
      return card;
    }) : [el('p', 'help', `还没有${title}。`)]));
  }
}

function renderReleaseGroups(item) {
  const holder = byId('release-groups');
  if (!holder) return;
  holder.replaceChildren();

  const block = el('section', 'release-group-block');
  block.append(el('h4', '', '系列 / 合集'));
  const current = model.series.find((series) => series.works.some((work) => work.id === item.workId));
  const series = el('select');
  series.id = 'release-series-select';
  selectValues(series, [['', '不归入系列'], ...model.series.map((entry) => [String(entry.id), entry.name])],
    current ? String(current.id) : '', '');
  const chapter = el('input');
  chapter.type = 'number';
  chapter.min = '0';
  chapter.id = 'release-chapter-no';
  chapter.placeholder = '章节号';
  chapter.value = item.chapterNo ?? '';
  const chapterLabel = el('input');
  chapterLabel.type = 'text';
  chapterLabel.id = 'release-chapter-label';
  chapterLabel.maxLength = 100;
  chapterLabel.placeholder = '章节名（可选）';
  chapterLabel.value = item.chapterLabel ?? '';
  const save = groupButton('保存系列/章节', () => {
    if (!chapter.reportValidity()) return;
    updateGroup('/api/series/assign', {
      workId: item.workId, seriesId: series.value || null, expectedSeriesId: current?.id ?? null,
      chapterNo: chapter.value === '' ? null : Number(chapter.value), chapterLabel: chapterLabel.value,
    }, '系列信息已保存。');
  });
  const assignRow = el('div', 'release-group-row');
  assignRow.append(field('系列', series), field('章节号', chapter), field('章节名', chapterLabel));
  block.append(assignRow, save);
  const collectionBox = el('div', 'release-collections');
  collectionBox.append(el('h5', '', '加入合集'));
  for (const collection of model.collections) {
    const label = el('label', 'check-line');
    const check = el('input');
    check.type = 'checkbox';
    check.checked = collection.works.some((work) => work.id === item.workId);
    check.className = 'group-control';
    check.disabled = !canWrite();
    check.addEventListener('change', () => {
      const add = check.checked;
      check.checked = !add; // Display committed membership until the snapshot is refreshed.
      const path = add ? '/api/collections/work/add' : '/api/collections/work/remove';
      updateGroup(path, { collectionId: collection.id, workId: item.workId }, add ? '已加入合集。' : '已移出合集。');
    });
    label.append(check, el('span', '', collection.name));
    collectionBox.append(label);
  }
  if (!model.collections.length) collectionBox.append(el('p', 'muted', '还没有合集；先去「系列 / 合集」创建。'));
  block.append(collectionBox);
  holder.append(block);
}
function renderLibraryDetails(groups, options) {
  const holder = byId('library-details');
  const entries = [...groups.values()].map((versions) => versions[0]);
  if (!entries.length) { holder.replaceChildren(); return; }
  const currentId = Number(model.detailsWorkId);
  const current = entries.find((item) => item.workId === currentId) ?? entries[0];
  model.detailsWorkId = current.workId;
  const description = current.description;
  const wrapper = el('div', 'details-layout');
  const list = el('div', 'details-list');
  for (const item of entries) {
    const button = el('button', `details-list-item${item.workId === current.workId ? ' is-active' : ''}`);
    button.type = 'button';
    button.append(coverThumb(item.workId));
    const body = el('span', 'details-list-body');
    body.append(el('strong', '', releaseName(item)));
    body.append(el('small', 'meta', [item.rj, options.get(item.tsId)?.label].filter(Boolean).join(' · ')));
    button.append(body);
    button.dataset.workId = String(item.workId);
    button.setAttribute('aria-pressed', String(item.workId === current.workId));
    button.addEventListener('click', () => {
      model.detailsWorkId = item.workId;
      const scroll = { top: list.scrollTop, left: list.scrollLeft };
      renderLibraryDetails(groups, options);
      holder.querySelector('.details-list').scrollTo(scroll);
      holder.querySelector(`.details-list-item[data-work-id="${item.workId}"]`)?.focus({ preventScroll: true });
    });
    list.append(button);
  }
  const center = el('div', 'details-center');
  const hero = el('div', 'details-hero');
  const heroBody = el('div', 'details-hero-body');
  addHeroArt(hero, heroBody, current, 'details');
  const copy = el('div', 'details-copy');
  copy.append(el('p', 'eyebrow', [current.circle, current.releaseDate].filter(Boolean).join(' · ') || '未记录'));
  copy.append(el('h2', '', releaseName(current)));
  const actions = releaseActions(current, false);
  actions.append(makeButton('详情', 'button secondary compact', () => showReleaseDetails(groups.get(current.workId), { drawer: true })));
  copy.append(actions);
  if (description) {
    const box = el('div', 'details-description');
    box.append(el('p', '', description));
    copy.append(box);
  } else if (current.rj) {
    copy.append(workDescriptionButton(current, () => renderLibraryDetails(groups, options)));
  }
  heroBody.append(copy);
  hero.append(heroBody);
  center.append(hero);
  const right = el('aside', 'details-side');
  const facts = el('dl', 'details-facts');
  for (const [label, value] of [['RJ', current.rj], ['社团', current.circle], ['发售日', current.releaseDate],
    ['类型', current.contentType], ['分类', categoryName(current.category)], ['翻译', options.get(current.tsId)?.label ?? '未标注'],
    ['游玩', formatDuration(current.totalSeconds)], ['最近启动', current.lastPlayedAt ? formatTimestamp(current.lastPlayedAt) : '未记录']]) {
    addDetail(facts, label, value);
  }
  right.append(facts);
  const tags = asList(current.tags);
  if (tags.length) {
    const tagBox = el('div', 'details-tags');
    tagBox.append(...tags.map((tag) => el('span', 'tag-chip', tag)));
    right.append(tagBox);
  }
  wrapper.append(list, center, right);
  holder.replaceChildren(wrapper);
}

let libraryCoverColumns = 1;

function renderLibrary({ keepCoverPosition = false } = {}) {
  syncLibraryViewTabs();
  const allItems = model.state.releases;
  const coverOnly = byId('library-cover-only').checked;
  const items = coverOnly ? allItems.filter((item) => Boolean(item.coverPath)) : allItems;
  const category = byId('library-category').value;
  const status = byId('library-status').value;
  const releaseStatus = byId('library-release-status').value;
  const contentTypeFilter = byId('library-content-type')?.value ?? '';
  const rootFilter = byId('library-root').value;
  const tagFilter = byId('library-tag').value;
  const engineFilter = byId('library-engine').value;
  const circleFilter = byId('library-circle').value;
  const yearFilter = byId('library-year').value;
  const sortMode = byId('library-sort').value;
  syncBrowseDirection('library', sortMode);
  const words = searchWords(byId('global-query').value);
  const pinyin = byId('library-pinyin').checked;
  const romaji = byId('library-romaji').checked;
  const activeFilters = [coverOnly, category, status, releaseStatus, contentTypeFilter, rootFilter, tagFilter, engineFilter, circleFilter, yearFilter, !pinyin, romaji].filter(Boolean).length;
  const filterCount = byId('library-filter-count');
  filterCount.hidden = !activeFilters;
  filterCount.textContent = `${activeFilters} 项启用`;
  const layout = byId('library-layout').value;
  const details = layout === 'details';
  const coverwall = layout === 'coverwall';
  const cards = layout === 'works' || coverwall;
  const options = new Map(model.state.options.map((option) => [option.id, option]));
  const circles = [...new Set(items.map((item) => item.circle).filter(Boolean))]
    .sort((a, b) => collator.compare(a, b));
  syncFacetSelect('library-circle', circles.map((circle) => [circle, circle]), '全部社团', circleFilter);
  const years = [...new Set(items.map((item) => /^(\d{4})/.exec(item.releaseDate || '')?.[1]).filter(Boolean))]
    .sort((a, b) => Number(b) - Number(a));
  syncFacetSelect('library-year', years.map((year) => [year, `${year} 年`]), '全部年份', yearFilter);
  const workCounts = new Map();
  for (const item of items) workCounts.set(item.workId, (workCounts.get(item.workId) ?? 0) + 1);
  const noRjWorks = new Set(items.filter((item) => !item.rj && !item.group).map((item) => item.workId));
  model.libraryHits = new Map();
  const matches = items.filter((item) => {
    if (!matchesCategory(item, category) || (status && item.tsId !== assignment(status))) return false;
    if (releaseStatus && (item.status ?? 'unplayed') !== releaseStatus) return false;
    if (contentTypeFilter && (item.contentType ?? '') !== contentTypeFilter) return false;
    if (rootFilter && String(item.libraryRootId ?? '') !== rootFilter) return false;
    if (tagFilter && !asList(item.tags).includes(tagFilter)) return false;
    if (engineFilter && (item.engine ?? 'unknown') !== engineFilter) return false;
    if (circleFilter && (item.circle ?? '') !== circleFilter) return false;
    if (yearFilter && !(item.releaseDate ?? '').startsWith(yearFilter)) return false;
    const hits = matchRelease(model.libraryIndex.get(item.id) ?? [], words, pinyin, romaji);
    if (hits === null) return false;
    model.libraryHits.set(item.id, hits);
    return true;
  });
  sortLibrary(matches, sortMode);
  const groups = new Map();
  if (cards || details) for (const item of matches) {
    if (!groups.has(item.workId)) groups.set(item.workId, []);
    groups.get(item.workId).push(item);
  }
  const reverse = reverseBrowseSort('library', sortMode);
  const orderedGroups = (cards || details) && reverse ? new Map([...groups].reverse()) : groups;
  if (!cards && !details && reverse) matches.reverse();
  const available = new Set(matches.map((item) => item.id));
  for (const id of model.librarySelection) if (!available.has(id)) model.librarySelection.delete(id);
  const coverGrid = byId('library-works');
  const focused = coverwall && coverGrid.contains(document.activeElement) ? document.activeElement.closest('[data-work-id]') : null;
  const focusedFavorite = focused ? document.activeElement.dataset.favoriteFocus : null;
  const anchor = (focused ?? coverGrid.firstElementChild)?.dataset.workId;
  coverGrid.hidden = !matches.length || !cards;
  coverGrid.classList.toggle('is-coverwall', coverwall);
  const columns = coverwall ? gridColumnCount(coverGrid, libraryCoverColumns) : 1;
  if (coverwall) libraryCoverColumns = columns;
  const size = fullRowPageSize(columns, LIBRARY_PAGE_SIZE);
  const itemsToPage = cards ? [...orderedGroups.values()] : matches;
  if (coverwall && keepCoverPosition && anchor) {
    const index = itemsToPage.findIndex((versions) => String(versions[0].workId) === anchor);
    if (index >= 0) model.libraryPage = Math.floor(index / size);
  }
  const [page, pageItems] = makePage('library-pager', itemsToPage, model.libraryPage, size);
  model.libraryPage = page;
  model.libraryOnPage = cards ? [] : pageItems;
  model.keyboardItems = pageItems.map((item) => cards ? item : [item]);
  model.keyboardResult = -1;
  setResultCount('library-results', matches.length, items.length);
  const empty = matches.length === 0;
  byId('library-table-wrap').hidden = empty || cards || details;
  byId('library-details').hidden = empty || !details;
  byId('library-pager').hidden = empty || details;
  byId('batch-form').hidden = cards || details;
  if (details && !empty) renderLibraryDetails(orderedGroups, options);
  coverGrid.replaceChildren(...(cards ? pageItems.map((versions) => coverwall
    ? libraryCoverCard(versions, workCounts, options, words)
    : libraryWorkCard(versions, workCounts, words)) : []));
  if (keepCoverPosition && focused) {
    const nextCard = [...coverGrid.children].find((card) => card.dataset.workId === anchor);
    if (nextCard) {
      favoriteFocus(focusedFavorite, nextCard);
    }
  }
  setupManualDrag(coverGrid, sortMode);
  byId('library-empty').hidden = !empty;
  byId('library-empty-title').textContent = items.length ? '没有符合条件的条目' : '还没有已入库条目';
  byId('library-empty-message').textContent = items.length ? '请尝试其他关键词或清除筛选。' : '先在候选复核中确认入库。';
  byId('library-empty-action').textContent = items.length ? '清除筛选' : '前往候选复核';
  const rows = model.libraryOnPage.map((item) => {
    const tr = el('tr');
    const checkCell = el('td', 'check-column');
    const check = el('input');
    check.type = 'checkbox';
    check.setAttribute('aria-label', `勾选 ${releaseName(item)}`);
    check.addEventListener('change', () => {
      if (check.checked) model.librarySelection.add(item.id);
      else model.librarySelection.delete(item.id);
      updateBatchControls();
    });
    checkCell.append(check);
    const work = el('td');
    const cell = el('div', 'library-work-cell');
    const body = el('div', 'library-work-body');
    const name = el('strong');
    const title = el('bdi');
    const path = el('bdi', 'path');
    appendHighlight(title, releaseName(item), words);
    appendHighlight(path, display(item.relPath, '未记录目录'), words);
    name.append(title);
    body.append(name, path);
    appendSearchHits(body, model.libraryHits.get(item.id), words);
    if (item.root) body.append(el('small', '', item.root));
    cell.append(coverThumb(item.workId), body);
    work.append(cell);
    const cat = el('td', '', categoryName(item.category));
    cat.append(el('small', '', engineName(item.engine)));
    if (item.contentType) cat.append(el('small', 'type-badge', item.contentType));
    const option = options.get(item.tsId);
    const translation = el('td');
    translation.append(el('span', 'badge', option?.label ?? (item.tsId == null ? '未标注' : '未知状态')));
    if (option && !option.visible) translation.append(el('small', '', '选项已隐藏'));
    const grouping = el('td');
    const groupSize = workCounts.get(item.workId);
    if (item.group) {
      grouping.append(makeButton('拆回原作品', 'button secondary compact group-action', () => confirmUndoGroup(item)));
      grouping.append(el('small', 'library-group-note', `原作品：${display(item.group.sourceName, `#${item.group.sourceWorkId}`)}`));
    } else if (!item.rj && groupSize === 1 && noRjWorks.size > 1) {
      grouping.append(makeButton('归到其他作品', 'button secondary compact group-action', () => beginReleaseGroup(item)));
    } else if (groupSize > 1) grouping.append(el('span', 'badge', `${count(groupSize)} 个版本`));
    else grouping.textContent = '—';
    grouping.querySelector('button')?.toggleAttribute('disabled', !canWrite());
    const actions = el('td');
    actions.append(releaseActions(item, true));
    tr.append(checkCell, work, cat, el('td', '', display(item.rj, '—')), translation, grouping, actions);
    return tr;
  });
  byId('library-rows').replaceChildren(...rows);
  updateBatchControls();
  syncTranslationChips();
}

function updateBatchControls() {
  const total = model.librarySelection.size;
  byId('batch-form').classList.toggle('is-idle', !total);
  byId('batch-count').textContent = `已选 ${count(total)} 条`;
  byId('batch-status').disabled = !canWrite() || !total;
  byId('batch-submit').disabled = !canWrite() || !total || !byId('batch-status').value;
  byId('batch-clear').disabled = !total;
  const tagReady = Boolean(byId('batch-tag')?.value.trim());
  byId('batch-tag-add').disabled = !canWrite() || !total || !tagReady;
  byId('batch-tag-remove').disabled = !canWrite() || !total || !tagReady;
  let checked = 0;
  const rows = byId('library-rows').rows;
  model.libraryOnPage.forEach((item, index) => {
    const selected = model.librarySelection.has(item.id);
    const row = rows[index];
    if (row) {
      row.querySelector('input[type="checkbox"]').checked = selected;
      row.classList.toggle('is-selected', selected);
    }
    if (selected) checked++;
  });
  const pageCheck = byId('library-check-page');
  pageCheck.disabled = !model.libraryOnPage.length;
  pageCheck.checked = checked > 0 && checked === model.libraryOnPage.length;
  pageCheck.indeterminate = checked > 0 && !pageCheck.checked;
}

function resetLibraryFilters() {
  byId('global-query').value = '';
  byId('library-category').value = '';
  byId('library-status').value = '';
  byId('library-release-status').value = '';
  byId('library-content-type').value = '';
  byId('library-root').value = '';
  byId('library-tag').value = '';
  byId('library-engine').value = '';
  byId('library-circle').value = '';
  byId('library-year').value = '';
  byId('library-sort').value = 'default';
  model.libraryPage = 0;
  renderLibrary();
  byId('global-query').focus();
}

// 批量打标：所选版本按 workId 去重后一次性提交，避免逐条请求。
function selectedWorkIds() {
  const releaseById = new Map(model.state.releases.map((release) => [release.id, release]));
  const ids = [];
  for (const releaseId of model.librarySelection) {
    const workId = releaseById.get(releaseId)?.workId;
    if (Number.isSafeInteger(workId) && !ids.includes(workId)) ids.push(workId);
  }
  return ids;
}

function submitBatchTags(mode) {
  const input = byId('batch-tag');
  const label = input.value.trim();
  const workIds = selectedWorkIds();
  if (!canWrite() || !workIds.length || !label || !['add', 'remove'].includes(mode)) return;
  const payload = { workIds, ...(mode === 'add' ? { add: [label] } : { remove: [label] }) };
  const success = mode === 'add'
    ? `已为 ${count(workIds.length)} 个作品添加标签「${label}」。`
    : `已为 ${count(workIds.length)} 个作品移除标签「${label}」。`;
  mutate('/api/work-tags', payload, success, {
    onSaved: () => { input.value = ''; updateBatchControls(); }
  });
}

function renderOptions() {
  const options = optionsList();
  const usage = new Map();
  for (const item of model.state.releases) usage.set(item.tsId, 1 + (usage.get(item.tsId) ?? 0));
  byId('options-table-wrap').hidden = !options.length;
  byId('options-empty').hidden = Boolean(options.length);
  const rows = options.map((option) => {
    const row = el('tr');
    const name = el('td');
    const label = el('strong');
    label.append(el('bdi', '', option.label));
    name.append(label);
    const visibility = el('td');
    visibility.append(el('span', option.visible ? 'badge accepted' : 'badge', option.visible ? '可选' : '已隐藏'));
    const action = el('td');
    const edit = makeButton('编辑', 'button secondary compact', () => loadOptionEditor(option.id, true));
    edit.setAttribute('aria-label', `编辑状态选项 ${option.label}`);
    action.append(edit);
    row.append(name, el('td', '', count(option.sort)), visibility, el('td', '', `${count(usage.get(option.id) ?? 0)} 条`), action);
    return row;
  });
  byId('options-rows').replaceChildren(...rows);
  if (model.optionId != null && !options.some((option) => option.id === model.optionId)) loadOptionEditor(null);
}

function loadOptionEditor(id, focus = false) {
  const option = optionsList().find((item) => item.id === id);
  model.optionId = option?.id ?? null;
  const defaultSort = optionsList().at(-1)?.sort;
  byId('option-editor-title').textContent = option ? '编辑选项' : '新建选项';
  byId('option-editor-note').textContent = option ? `修改「${option.label}」的名称、排序或可见性。` : '可见选项可用于新入库和批量设置。';
  byId('option-label').value = option?.label ?? '';
  byId('option-label').setCustomValidity('');
  byId('option-sort').value = option?.sort ?? (Number.isSafeInteger(defaultSort + 10) ? defaultSort + 10 : 0);
  byId('option-sort').setCustomValidity('');
  byId('option-visible').checked = option ? Boolean(option.visible) : true;
  byId('option-delete').hidden = !option;
  if (focus) byId('option-label').focus();
}

function openDecision({ title, text, label, danger = false, entries, replacementLabel, onConfirm }) {
  const dialog = byId('decision-dialog');
  if (dialog.open) return;
  model.decision = onConfirm;
  byId('decision-title').textContent = title;
  byId('decision-text').textContent = text;
  const confirm = byId('decision-confirm');
  confirm.textContent = label;
  confirm.className = `button ${danger ? 'danger' : 'primary'}`;
  const replacement = byId('decision-replacement');
  byId('decision-replacement-field').hidden = !entries;
  replacement.disabled = !entries;
  replacement.required = Boolean(entries);
  if (entries) {
    byId('decision-replacement-label').textContent = replacementLabel ?? '删除后替换为';
    selectValues(replacement, [['', replacementLabel ? '请选择目标' : '请选择替换方式'], ...entries], '', '');
  }
  confirm.disabled = Boolean(entries);
  dialog.showModal();
  byId('decision-cancel').focus();
}

// ---------- 搜索历史 ----------
function searchHistoryEntries() {
  return readStoredList(SEARCH_HISTORY_KEY)
    .filter((entry) => typeof entry === 'string' && entry.trim())
    .map((entry) => entry.trim());
}

function renderSearchHistory() {
  const row = byId('search-history');
  if (!row) return;
  const input = byId('global-query');
  const entries = searchHistoryEntries();
  byId('search-history-clear').hidden = !entries.length;
  byId('search-history-chips').replaceChildren(...entries.map((entry) => {
    const chip = makeButton(entry, 'chip', () => applySearchHistory(entry));
    chip.title = `搜索：${entry}`;
    chip.addEventListener('mousedown', (event) => event.preventDefault());
    return chip;
  }));
  const focused = document.activeElement === input;
  row.hidden = !(entries.length && focused && !input.value.trim());
}

function recordSearchHistory(value) {
  const text = String(value ?? '').trim();
  if (!text) return;
  const key = normalized(text);
  const entries = searchHistoryEntries().filter((entry) => normalized(entry) !== key);
  entries.unshift(text);
  writeStoredList(SEARCH_HISTORY_KEY, entries.slice(0, HISTORY_LIMIT));
  renderSearchHistory();
}

function scheduleSearchHistory(value) {
  clearTimeout(model.searchTimer);
  const text = String(value ?? '').trim();
  if (!text) return;
  model.searchTimer = setTimeout(() => recordSearchHistory(text), 600);
}

function applySearchHistory(entry) {
  if (!model.state) return;
  const input = byId('global-query');
  input.value = entry;
  recordSearchHistory(entry);
  submitLibrarySearch();
  input.focus();
  renderSearchHistory();
}

// ---------- 最近浏览 ----------
function recentReleaseEntries() {
  return readStoredList(RECENT_RELEASES_KEY)
    .filter((entry) => entry && Number.isSafeInteger(entry.releaseId) && typeof entry.name === 'string');
}

function recordRecent(item) {
  if (!item || !Number.isSafeInteger(item.id)) return;
  const entries = recentReleaseEntries().filter((entry) => entry.releaseId !== item.id);
  entries.unshift({ releaseId: item.id, name: releaseName(item) });
  writeStoredList(RECENT_RELEASES_KEY, entries.slice(0, HISTORY_LIMIT));
  renderRecent();
}

function renderRecent() {
  const holder = byId('recent-chips');
  if (!holder) return;
  const releases = model.state?.releases ?? [];
  const entries = recentReleaseEntries().map((entry) => {
    const release = releases.find((item) => item.id === entry.releaseId);
    return release ? { release, name: releaseName(release) } : null;
  }).filter(Boolean);
  byId('recent-releases').hidden = !entries.length;
  holder.replaceChildren(...entries.map(({ release, name }) => {
    const chip = makeButton(name, 'chip', () => showReleaseDetails([release]));
    chip.title = `#${release.id} · ${display(release.relPath, '未记录目录')}`;
    return chip;
  }));
}

// ---------- 健康检查 ----------
function formatHealthTime(value) {
  if (typeof value !== 'string' || !value) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString('zh-CN');
}

function renderHealth() {
  const loading = byId('health-loading');
  if (!loading) return;
  const report = model.health;
  const wrap = byId('health-table-wrap');
  const empty = byId('health-empty');
  const error = byId('health-error');
  byId('health-refresh').disabled = model.healthLoading;
  byId('health-severity').disabled = !report;
  for (const key of ['error', 'warning', 'info']) byId(`health-count-${key}`).textContent = '—';
  byId('health-generated').textContent = '';
  if (model.healthLoading && !report) {
    loading.hidden = false;
    error.hidden = true;
    empty.hidden = true;
    wrap.hidden = true;
    byId('health-summary').textContent = '正在读取健康检查结果…';
    return;
  }
  loading.hidden = true;
  if (model.healthError) {
    error.hidden = false;
    empty.hidden = true;
    wrap.hidden = true;
    byId('health-summary').textContent = '健康检查未能完成。';
    byId('health-error-message').textContent = model.healthError;
    return;
  }
  error.hidden = true;
  if (!report) {
    empty.hidden = false;
    wrap.hidden = true;
    byId('health-summary').textContent = '尚未执行健康检查；切换到本视图会自动检查。';
    byId('health-empty-title').textContent = '尚未检查';
    byId('health-empty-message').textContent = '';
    return;
  }
  const counts = report.counts ?? {};
  const bySeverity = counts.bySeverity ?? {};
  byId('health-summary').textContent =
    `共检查 ${count(Number(counts.releases) || 0)} 个已入库版本，记录 ${count(Number(counts.issues) || 0)} 个问题。`;
  byId('health-generated').textContent = report.generatedAt ? `检查时间：${formatHealthTime(report.generatedAt)}` : '';
  for (const key of ['error', 'warning', 'info']) {
    byId(`health-count-${key}`).textContent = count(Number(bySeverity[key]) || 0);
  }
  const severity = byId('health-severity').value;
  const rows = [];
  for (const item of asList(report.items)) {
    for (const issue of asList(item.issues)) {
      if (severity && issue.severity !== severity) continue;
      const tr = el('tr');
      const work = el('td');
      work.append(el('strong', '', display(item.workName, '未命名作品')), el('small', '', `#${item.releaseId}`));
      const directory = el('td');
      directory.append(el('bdi', 'path', display(item.relPath, '未记录目录')));
      const code = el('td');
      code.append(el('span', `badge health-${issue.severity}`, mapped(SEVERITY_LABEL, issue.severity, '问题')),
        el('code', '', display(issue.code, '—')));
      const message = el('td');
      message.append(el('span', '', display(issue.message, '未提供说明')));
      const action = el('td');
      const ignore = makeButton('忽略', 'button secondary compact', async () => {
        ignore.disabled = true;
        try {
          await request('/api/health/ignore', { releaseId: item.releaseId, code: issue.code });
          model.healthLoaded = false;
          await loadHealth();
        } catch (error) { showNotice('error', error.message); ignore.disabled = false; }
      });
      ignore.disabled = !canWrite();
      action.append(ignore);
      tr.append(work, directory, code, message, action);
      rows.push(tr);
    }
  }
  byId('health-rows').replaceChildren(...rows);
  wrap.hidden = rows.length === 0;
  empty.hidden = rows.length !== 0;
  const total = Number(counts.issues) || 0;
  if (!rows.length) {
    byId('health-empty-title').textContent = total ? '当前筛选下没有问题' : '未发现问题';
    byId('health-empty-message').textContent = total
      ? '可切换严重程度筛选查看全部问题。'
      : '已登记目录、启动文件、翻译资源与存档位置均未发现问题。';
  }
}

async function loadHealth() {
  if (model.healthLoading) return;
  model.healthLoading = true;
  model.healthError = null;
  renderHealth();
  try {
    const report = await request('/api/health');
    if (!report || typeof report !== 'object' || !report.counts || !Array.isArray(report.items)) {
      throw new RequestError('健康检查返回的数据结构不完整。', 0);
    }
    model.health = report;
    model.healthLoaded = true;
  } catch (error) {
    model.health = null;
    model.healthError = error.message;
  } finally {
    model.healthLoading = false;
    renderHealth();
  }
}

// ---------- 游玩统计 ----------
function statRows(tbodyId, emptyId, entries, buildCells) {
  const tbody = byId(tbodyId);
  if (!tbody) return;
  tbody.replaceChildren(...entries.map((entry) => {
    const tr = el('tr');
    tr.append(...buildCells(entry));
    return tr;
  }));
  const wrap = tbody.closest('.table-scroll');
  if (wrap) wrap.hidden = entries.length === 0;
  const note = byId(emptyId);
  if (note) note.hidden = entries.length > 0;
}

function renderStats() {
  const loading = byId('stats-loading');
  if (!loading) return;
  const report = model.stats;
  const body = byId('stats-body');
  const empty = byId('stats-empty');
  const error = byId('stats-error');
  byId('stats-refresh').disabled = model.statsLoading;
  for (const id of ['stats-seconds', 'stats-sessions', 'stats-running']) byId(id).textContent = '—';
  if (model.statsLoading && !report) {
    loading.hidden = false;
    error.hidden = true;
    empty.hidden = true;
    body.hidden = true;
    byId('stats-summary').textContent = '正在读取游玩统计…';
    return;
  }
  loading.hidden = true;
  if (model.statsError) {
    error.hidden = false;
    empty.hidden = true;
    body.hidden = true;
    byId('stats-summary').textContent = '游玩统计未能读取。';
    byId('stats-error-message').textContent = model.statsError;
    return;
  }
  error.hidden = true;
  if (!report) {
    empty.hidden = false;
    body.hidden = true;
    byId('stats-summary').textContent = '尚未读取游玩统计。';
    byId('stats-empty-title').textContent = '尚未统计';
    byId('stats-empty-message').textContent = '点击「重新统计」读取本地游玩记录。';
    return;
  }
  const totals = report.totals ?? {};
  const sessions = Number(totals.sessions) || 0;
  const running = Number(totals.running) || 0;
  const byRelease = asList(report.byRelease);
  byId('stats-seconds').textContent = formatDuration(totals.seconds);
  byId('stats-sessions').textContent = count(sessions);
  byId('stats-running').textContent = count(running);
  byId('stats-summary').textContent =
    `共 ${count(sessions)} 次会话，覆盖 ${count(byRelease.length)} 个版本；运行中 ${count(running)} 条。`;
  if (!sessions) {
    empty.hidden = false;
    body.hidden = true;
    byId('stats-empty-title').textContent = '还没有游玩记录';
    byId('stats-empty-message').textContent = '通过已入库详情启动游戏后，这里会按作品、社团、年份与标签汇总时长。';
    return;
  }
  empty.hidden = true;
  body.hidden = false;
  statRows('stats-release-rows', 'stats-release-empty', byRelease, (entry) => {
    const directory = el('td');
    directory.append(el('bdi', 'path', display(entry.relPath, '未记录目录')));
    return [
      el('td', '', display(entry.workName, '未命名作品')),
      directory,
      el('td', '', formatDuration(entry.seconds)),
      el('td', '', `${count(Number(entry.sessions) || 0)} 次`),
      el('td', '', entry.lastPlayedAt ? formatTimestamp(entry.lastPlayedAt) : '未记录')
    ];
  });
  statRows('stats-circle-rows', 'stats-circle-empty', asList(report.byCircle), (entry) => [
    el('td', '', display(entry.circle, '未知社团')), el('td', '', formatDuration(entry.seconds))
  ]);
  statRows('stats-year-rows', 'stats-year-empty', asList(report.byYear), (entry) => [
    el('td', '', display(entry.year == null ? '' : String(entry.year), '未记录年份')),
    el('td', '', formatDuration(entry.seconds))
  ]);
  statRows('stats-tag-rows', 'stats-tag-empty', asList(report.byTag), (entry) => [
    el('td', '', display(entry.tag, '未命名标签')), el('td', '', formatDuration(entry.seconds))
  ]);
}

async function loadStats() {
  if (model.statsLoading) return;
  model.statsLoading = true;
  model.statsError = null;
  renderStats();
  try {
    const report = await request('/api/stats');
    if (!report || typeof report !== 'object' || !report.totals || !Array.isArray(report.byRelease) ||
        !Array.isArray(report.byCircle) || !Array.isArray(report.byYear) || !Array.isArray(report.byTag)) {
      throw new RequestError('游玩统计返回的数据结构不完整。', 0);
    }
    model.stats = report;
    model.statsLoaded = true;
  } catch (error) {
    model.stats = null;
    model.statsError = error.message;
  } finally {
    model.statsLoading = false;
    renderStats();
  }
}

// ---------- 管理：标签 / 库根 / 维护 ----------
function renderManage() {
  renderTags();
  renderRoots();
  renderRootRepair();
  renderCoverMigration();
  renderAutoMatch();
  if (!model.autoMatchReport) loadAutoMatchReport();
}

function renderAutoMatch() {
  const holder = byId('auto-match-results');
  const status = byId('auto-match-status');
  if (!holder || !status) return;
  const report = model.autoMatchReport;
  if (!report) {
    status.textContent = '未读取';
    holder.replaceChildren(el('p', 'muted', '点击「刷新报告」读取批量匹配结果。'));
    return;
  }
  const counts = report.counts ?? {};
  status.textContent = report.processed ? `${report.processed}/${report.total}` : '空报告';
  const summary = byId('auto-match-summary');
  summary.hidden = false;
  summary.textContent = `状态：${report.complete ? '已完成' : (report.running ? '运行中' : '未完成')}；计数：${Object.entries(counts).map(([key, value]) => `${key}=${value}`).join('、') || '—'}${report.stopReason ? `；提前停止：${report.stopReason}` : ''}`;
  const rows = Array.isArray(report.sample) ? report.sample : [];
  holder.replaceChildren();
  if (!rows.length) {
    holder.append(el('p', 'muted', '报告里还没有 matched 结果。'));
    return;
  }
  for (const row of rows) {
    const item = el('div', 'auto-match-row');
    item.append(el('strong', '', `#${row.workId} ${row.displayName}`),
      el('span', 'meta', [row.rj, row.title].filter(Boolean).join(' · ')));
    holder.append(item);
  }
}

async function loadAutoMatchReport() {
  try {
    model.autoMatchReport = await request('/api/dlsite/auto-match/report');
    renderAutoMatch();
  } catch (error) {
    const status = byId('auto-match-status');
    if (status) status.textContent = '读取失败';
    const holder = byId('auto-match-results');
    if (holder) holder.replaceChildren(el('p', 'form-feedback error', `读取批量匹配报告失败：${error.message}`));
  }
}

function renderTags() {
  const tags = asList(model.state?.tags);
  const countNode = byId('tags-count');
  if (!countNode) return;
  countNode.textContent = `${count(tags.length)} 个`;
  const body = byId('tags-rows');
  body.replaceChildren(...tags.map((tag) => {
    const row = el('tr');
    const name = el('td');
    const label = el('strong');
    label.append(el('bdi', '', tag.label));
    name.append(label);
    const kind = el('td');
    kind.append(el('span', 'badge tag-kind', tagKindName(tag.kind)));
    const actions = el('td');
    const group = el('div', 'release-actions');
    const edit = makeButton('改名', 'button secondary compact manage-action', () => loadTagEditor(tag));
    edit.disabled = !canWrite();
    edit.setAttribute('aria-label', `改标签名 ${tag.label}`);
    group.append(edit);
    if (!tag.isBuiltin) {
      const remove = makeButton('删除', 'button danger quiet compact manage-action', () => confirmDeleteTag(tag));
      remove.disabled = !canWrite();
      remove.setAttribute('aria-label', `删除标签 ${tag.label}`);
      group.append(remove);
    }
    actions.append(group);
    row.append(name, kind, el('td', '', `${count(Number(tag.count) || 0)} 个作品`),
      el('td', '', tag.isBuiltin ? '内置' : '—'), actions);
    return row;
  }));
  byId('tags-table-wrap').hidden = tags.length === 0;
  byId('tags-empty').hidden = tags.length > 0;
  if (model.tagId != null && !tags.some((tag) => tag.id === model.tagId)) resetTagEditor();
}

function loadTagEditor(tag) {
  model.tagId = tag?.id ?? null;
  byId('tag-label').value = tag?.label ?? '';
  byId('tag-label').setCustomValidity('');
  selectValues(byId('tag-kind'), TAG_KIND_OPTIONS, tag?.kind ?? 'custom', 'custom');
  byId('tag-save').textContent = tag ? '保存改名' : '新增标签';
  byId('tag-edit-note').textContent = tag
    ? `正在改名「${tag.label}」；标签类型默认保持不变。`
    : '新增自定义标签；改名时默认保留原标签类型。';
  byId('tag-cancel').hidden = !tag;
  updateControls();
}

function resetTagEditor() {
  model.tagId = null;
  byId('tag-label').value = '';
  byId('tag-label').setCustomValidity('');
  selectValues(byId('tag-kind'), TAG_KIND_OPTIONS, 'content', 'content');
  byId('tag-save').textContent = '新增标签';
  byId('tag-edit-note').textContent = '新增自定义标签；改名时默认保留原标签类型。';
  byId('tag-cancel').hidden = true;
  updateControls();
}

function confirmDeleteTag(tag) {
  if (!canWrite() || tag.isBuiltin) return;
  openDecision({
    title: '删除自定义标签？',
    text: `将删除标签「${tag.label}」，并从 ${count(Number(tag.count) || 0)} 个作品上移除。\n内置标签不能删除；只改数据库记录，不移动文件。`,
    label: '确认删除', danger: true,
    onConfirm: () => mutate('/api/tags', { action: 'delete', id: tag.id }, '标签已删除。', {
      onSaved: () => { if (model.tagId === tag.id) resetTagEditor(); }
    })
  });
}

function renderRoots() {
  const roots = asList(model.state?.libraryRoots);
  const countNode = byId('roots-count');
  if (!countNode) return;
  countNode.textContent = `${count(roots.length)} 个`;
  const body = byId('roots-rows');
  body.replaceChildren(...roots.map((root) => {
    const row = el('tr');
    const name = el('td');
    const label = el('strong');
    label.append(el('bdi', '', display(root.label, root.path)));
    name.append(label);
    const path = el('td');
    path.append(el('bdi', 'path', display(root.path, '未记录路径')));
    const scan = el('td');
    scan.append(el('span', root.scanEnabled ? 'badge accepted' : 'badge skipped', root.scanEnabled ? '扫描开启' : '扫描关闭'));
    const isDefault = el('td');
    if (root.isDefault) isDefault.append(el('span', 'badge role-default', '默认'));
    else isDefault.textContent = '—';
    const online = el('td');
    online.append(el('span', root.online ? 'badge accepted' : 'badge role-offline', root.online ? '在线' : '离线'));
    const actions = el('td');
    const group = el('div', 'release-actions');
    const edit = makeButton('改名', 'button secondary compact manage-action', () => loadRootEditor(root));
    edit.disabled = !canWrite();
    edit.setAttribute('aria-label', `改库根名称 ${root.label}`);
    group.append(edit);
    const toggle = makeButton(root.scanEnabled ? '停用扫描' : '启用扫描', 'button secondary compact manage-action',
      () => toggleRootScan(root));
    toggle.disabled = !canWrite();
    group.append(toggle);
    if (!root.isDefault) {
      const makeDefault = makeButton('设为默认', 'button secondary compact manage-action', () => {
        if (!canWrite()) return;
        mutate('/api/library-root', { action: 'save', id: root.id, isDefault: true },
          `已将「${display(root.label, root.path)}」设为默认库根。`);
      });
      makeDefault.disabled = !canWrite();
      group.append(makeDefault);
    }
    const remove = makeButton('删除', 'button danger quiet compact manage-action', () => confirmDeleteRoot(root));
    remove.disabled = !canWrite();
    group.append(remove);
    actions.append(group);
    row.append(name, path, scan, isDefault, online, actions);
    return row;
  }));
  byId('roots-table-wrap').hidden = roots.length === 0;
  byId('roots-empty').hidden = roots.length > 0;
  if (model.rootId != null && !roots.some((root) => root.id === model.rootId)) resetRootEditor();
}

function loadRootEditor(root) {
  model.rootId = root?.id ?? null;
  byId('root-label').value = root?.label ?? '';
  byId('root-label').setCustomValidity('');
  byId('root-path').value = root?.path ?? '';
  byId('root-path').setCustomValidity('');
  byId('root-path').disabled = Boolean(root);
  byId('root-save').textContent = root ? '保存改名' : '保存库根';
  byId('root-edit-note').textContent = root
    ? `正在改库根名称「${display(root.label, root.path)}」；路径不可在此修改。`
    : '请选择文件夹或输入盘符绝对路径，再保存库根。';
  byId('root-cancel').hidden = !root;
  updateControls();
}

function resetRootEditor() {
  model.rootId = null;
  byId('root-label').value = '';
  byId('root-label').setCustomValidity('');
  byId('root-path').value = '';
  byId('root-path').setCustomValidity('');
  byId('root-path').disabled = !canWrite();
  byId('root-save').textContent = '保存库根';
  byId('root-edit-note').textContent = '新增需要名称和盘符绝对路径，例如 E:\\Games；改名时路径不可修改。';
  byId('root-cancel').hidden = true;
  updateControls();
}

function toggleRootScan(root) {
  if (!canWrite()) return;
  const enabled = !root.scanEnabled;
  mutate('/api/library-root', { action: 'save', id: root.id, scanEnabled: enabled },
    `库根「${display(root.label, root.path)}」已${enabled ? '启用' : '停用'}扫描。`);
}

function confirmDeleteRoot(root) {
  if (!canWrite()) return;
  openDecision({
    title: '删除库根？',
    text: `将删除库根「${display(root.label, root.path)}」（${display(root.path, '未记录路径')}）。\n仅当该库根下没有版本或候选时才会删除成功；否则服务端会拒绝。只改数据库记录，不移动文件。`,
    label: '确认删除', danger: true,
    onConfirm: () => mutate('/api/library-root', { action: 'delete', id: root.id }, '库根已删除。', {
      onSaved: () => { if (model.rootId === root.id) resetRootEditor(); }
    })
  });
}

// ---------- 管理：库根换盘修复（只改数据库路径，不移动文件） ----------
function renderRootRepair() {
  const select = byId('root-repair-root');
  if (!select) return;
  const roots = asList(model.state?.libraryRoots);
  const current = roots.find((root) => root.id === model.rootRepairRootId) ?? roots[0] ?? null;
  model.rootRepairRootId = current?.id ?? null;
  select.replaceChildren(...roots.map((root) => makeOption(String(root.id),
    `${display(root.label, root.path)}（${display(root.path, '未记录路径')}）`)));
  if (current) select.value = String(current.id);
  const pathInput = byId('root-repair-path');
  if (document.activeElement !== pathInput && pathInput.value !== model.rootRepairPath) {
    pathInput.value = model.rootRepairPath;
  }
  byId('root-repair-loading').hidden = !model.rootRepairLoading;
  byId('root-repair-error').hidden = !model.rootRepairError;
  if (model.rootRepairError) byId('root-repair-error-message').textContent = model.rootRepairError;
  const plan = model.rootRepairPlan;
  byId('root-repair-body').hidden = !plan;
  const result = byId('root-repair-result');
  result.hidden = !model.rootRepairResult;
  if (model.rootRepairResult) {
    result.dataset.kind = model.rootRepairResult.kind;
    result.textContent = model.rootRepairResult.text;
  }
  if (plan) {
    const summary = plan.summary ?? {};
    byId('root-repair-summary').textContent = [
      `库根「${display(plan.label, '未命名')}」：${display(plan.oldPath, '未记录')} → ${display(plan.newPath, '未记录')}`,
      `共 ${count(Number(summary.releases) || 0)} 个版本：就位 ${count(Number(summary.ok) || 0)}、缺失 ${count(Number(summary.missing) || 0)}、重复 ${count(Number(summary.duplicate) || 0)}。`
    ].join('；');
    const note = byId('root-repair-apply-note');
    note.hidden = false;
    note.textContent = plan.canApply
      ? '所有版本在新路径下都已就位，可以确认修改库根：只改数据库路径，不移动任何文件。'
      : '还有缺失或重复的版本，不能确认修改库根；请先把文件放到新路径下，再重新预览。';
    const entries = asList(plan.entries);
    byId('root-repair-table-wrap').hidden = entries.length === 0;
    byId('root-repair-empty').hidden = entries.length > 0;
    const statusLabels = {
      ok: ['accepted', '就位'], missing: ['role-offline', '缺失'], duplicate: ['merged', '重复']
    };
    byId('root-repair-rows').replaceChildren(...entries.map((entry) => {
      const tr = el('tr');
      tr.dataset.status = display(entry.status, '');
      const version = el('td');
      version.append(el('strong', '', `#${count(Number(entry.releaseId) || 0)}`),
        el('small', '', display(entry.workName, '未命名作品')));
      const from = el('td');
      from.append(el('bdi', 'path', display(entry.relPath, '—')));
      const target = el('td');
      target.append(el('bdi', 'path', display(entry.targetPath, '—')));
      const status = el('td');
      const [tone, text] = statusLabels[entry.status] ?? ['skipped', display(entry.status, '未知')];
      status.append(el('span', `badge ${tone}`, text));
      tr.append(version, from, target, status, el('td', '', display(entry.note, '—')));
      return tr;
    }));
  } else {
    byId('root-repair-table-wrap').hidden = true;
    byId('root-repair-empty').hidden = true;
    byId('root-repair-apply-note').hidden = true;
    byId('root-repair-rows').replaceChildren();
  }
  updateFeatureControls();
}

function invalidateRootRepairPlan() {
  if (model.rootRepairPlan) {
    model.rootRepairPlan = null;
    model.rootRepairError = null;
    model.rootRepairResult = null;
  }
  renderRootRepair();
}

async function previewRootRepair() {
  if (model.rootRepairLoading) return;
  const rootId = Number(byId('root-repair-root').value);
  const newPath = byId('root-repair-path').value.trim();
  model.rootRepairPath = newPath;
  if (!Number.isSafeInteger(rootId) || rootId <= 0) {
    model.rootRepairPlan = null;
    model.rootRepairError = '请选择要修复的库根。';
    renderRootRepair();
    return;
  }
  if (!newPath) {
    model.rootRepairPlan = null;
    model.rootRepairError = '请输入新库根绝对路径，例如 E:\\Games。';
    renderRootRepair();
    return;
  }
  model.rootRepairLoading = true;
  model.rootRepairError = null;
  model.rootRepairResult = null;
  renderRootRepair();
  try {
    const plan = await request(`/api/root-repair/plan?rootId=${encodeURIComponent(rootId)}&newPath=${encodeURIComponent(newPath)}`);
    if (!plan || typeof plan !== 'object' || !Array.isArray(plan.entries) || typeof plan.canApply !== 'boolean') {
      throw new RequestError('换盘计划返回的数据结构不完整。', 0);
    }
    model.rootRepairPlan = plan;
    model.rootRepairRootId = rootId;
    clearNotice();
  } catch (error) {
    model.rootRepairPlan = null;
    model.rootRepairError = error.message;
    if (!error.status || error.status === 403 || error.status >= 500) model.stale = true;
  } finally {
    model.rootRepairLoading = false;
    renderRootRepair();
  }
}

function confirmRootRepair() {
  const plan = model.rootRepairPlan;
  if (!plan || !plan.canApply || !canWrite()) return;
  openDecision({
    title: '确认修改库根路径？',
    text: `将把库根「${display(plan.label, '未命名')}」的数据库路径从 ${display(plan.oldPath, '未记录')} 改为 ${display(plan.newPath, '未记录')}。\n只修改数据库里的库根路径，不移动任何文件；新路径下 ${count(Number(plan.summary?.ok) || 0)} 个版本目录已就位。`,
    label: '确认修改库根',
    onConfirm: () => mutate('/api/root-repair/execute',
      { rootId: plan.rootId, newPath: plan.newPath, confirm: true },
      '库根路径已更新（只改数据库，未移动文件）。', {
        onSaved: (response) => {
          const saved = response?.summary ?? {};
          model.rootRepairPlan = null;
          model.rootRepairError = null;
          model.rootRepairPath = '';
          model.rootRepairResult = {
            kind: 'success',
            text: [
              '库根路径已更新（只改数据库，未移动文件）。',
              `#${count(Number(plan.rootId) || 0)} ${display(plan.oldPath, '未记录')} → ${display(response?.newPath ?? plan.newPath, '未记录')}`,
              `就位 ${count(Number(saved.ok) || 0)} / ${count(Number(saved.releases) || 0)} 个版本；迁移日志 #${count(Number(response?.logId) || 0)}。`
            ].join('\n')
          };
        }
      })
  });
}

// ---------- 管理：封面迁移（复制推荐图片进 _封面，不覆盖自定义封面） ----------
function renderCoverMigration() {
  const loading = byId('cover-migration-loading');
  if (!loading) return;
  loading.hidden = !model.coverMigrationLoading;
  byId('cover-migration-error').hidden = !model.coverMigrationError;
  if (model.coverMigrationError) byId('cover-migration-error-message').textContent = model.coverMigrationError;
  const plan = model.coverMigrationPlan;
  byId('cover-migration-body').hidden = !plan;
  const result = byId('cover-migration-result');
  result.hidden = !model.coverMigrationResult;
  if (model.coverMigrationResult) {
    result.dataset.kind = model.coverMigrationResult.kind;
    result.textContent = model.coverMigrationResult.text;
  }
  const counts = plan?.summary ?? null;
  byId('cover-migration-summary').textContent = plan
    ? `共 ${count(Number(counts?.releases) || 0)} 个版本：有候选 ${count(Number(counts?.withCandidate) || 0)}、跳过 ${count(Number(counts?.skipped) || 0)}、已有自定义封面 ${count(Number(counts?.custom) || 0)}。确认后只把推荐图片复制进 _封面，不覆盖自定义封面，也不改动游戏目录里的原图。`
    : '';
  if (plan) {
    const entries = asList(plan.entries);
    byId('cover-migration-table-wrap').hidden = entries.length === 0;
    byId('cover-migration-empty').hidden = entries.length > 0;
    byId('cover-migration-rows').replaceChildren(...entries.map((entry) => {
      const tr = el('tr');
      tr.dataset.status = entry.recommended ? 'candidate' : 'skipped';
      const work = el('td');
      work.append(el('strong', '', display(entry.workName, '未命名作品')),
        el('small', '', `版本 #${count(Number(entry.releaseId) || 0)}`));
      const file = el('td');
      file.append(el('bdi', 'path', display(entry.recommended?.name, '—')));
      const meta = el('td');
      const candidate = entry.recommended;
      meta.textContent = candidate
        ? `${String(candidate.type ?? '').toUpperCase()} · ${formatBytes(candidate.size)}`
        : '—';
      const status = el('td');
      if (candidate) status.append(el('span', 'badge accepted', '可迁移'));
      else status.textContent = display(entry.skipReason, '跳过');
      tr.append(work, file, meta, status);
      return tr;
    }));
  } else {
    byId('cover-migration-table-wrap').hidden = true;
    byId('cover-migration-empty').hidden = true;
    byId('cover-migration-rows').replaceChildren();
  }
  updateFeatureControls();
}

async function loadCoverMigrationPlan() {
  if (model.coverMigrationLoading) return;
  model.coverMigrationLoading = true;
  model.coverMigrationError = null;
  model.coverMigrationResult = null;
  renderCoverMigration();
  try {
    const plan = await request('/api/cover-migration/plan');
    if (!plan || typeof plan !== 'object' || !Array.isArray(plan.entries) || typeof plan.summary !== 'object') {
      throw new RequestError('封面迁移计划返回的数据结构不完整。', 0);
    }
    model.coverMigrationPlan = plan;
    clearNotice();
  } catch (error) {
    model.coverMigrationPlan = null;
    model.coverMigrationError = error.message;
    if (!error.status || error.status === 403 || error.status >= 500) model.stale = true;
  } finally {
    model.coverMigrationLoading = false;
    renderCoverMigration();
  }
}

function confirmCoverMigration() {
  const plan = model.coverMigrationPlan;
  const withCandidate = Number(plan?.summary?.withCandidate) || 0;
  if (!plan || !withCandidate || !canWrite()) return;
  openDecision({
    title: '确认迁移这些封面？',
    text: `将把 ${count(withCandidate)} 个作品目录里的推荐封面图片复制进对应库根的 _封面 目录。\n已有自定义封面的作品会跳过（${count(Number(plan.summary?.custom) || 0)} 个），不会覆盖；不移动、不删除游戏目录里的原图。`,
    label: '确认迁移',
    onConfirm: () => mutate('/api/cover-migration/execute', { confirm: true }, '封面迁移完成。', {
      onSaved: (response) => {
        const applied = asList(response?.applied);
        const failures = asList(response?.failures);
        for (const item of applied) {
          model.coverStamps.set(item.workId, Date.now());
          model.coverState.delete(item.workId);
          homeCoverRanks.delete(item.workId);
        }
        model.coverMigrationPlan = null;
        model.coverMigrationResult = {
          kind: failures.length ? 'error' : 'success',
          text: [
            '封面迁移完成。',
            `写入 ${count(applied.length)} 张，失败 ${count(failures.length)} 张。`,
            ...applied.slice(0, 20).map((item) => `作品 #${count(Number(item.workId) || 0)} ← ${display(item.from, '未记录')} → ${display(item.coverPath, '未记录')}`),
            ...failures.slice(0, 20).map((item) => `版本 #${count(Number(item.releaseId) || 0)} 失败：${display(item.error, '未知错误')}`)
          ].join('\n')
        };
      }
    })
  });
}

async function runBackup() {
  if (!canWrite()) return;
  const result = byId('backup-result');
  result.hidden = false;
  result.dataset.kind = 'working';
  result.textContent = '正在备份本地数据库…';
  setBusy(true);
  clearNotice();
  try {
    const response = await request('/api/backup', {});
    const counts = response?.counts ?? {};
    const summary = Object.entries(counts).map(([table, value]) => `${table}=${count(Number(value) || 0)}`).join('、');
    result.dataset.kind = 'success';
    result.textContent = [
      '备份完成。',
      `快照：${display(response?.snapshotPath, '未记录路径')}`,
      `JSONL：${display(response?.jsonlPath, '未记录路径')}`,
      `表计数：${summary || '未提供'}`
    ].join('\n');
    showNotice('success', '备份已完成。');
  } catch (error) {
    result.dataset.kind = 'error';
    if (error.status === 503 && error.code === 'BACKUP_UNAVAILABLE') {
      result.textContent = '当前服务未用 --db 启动，无法备份。';
    } else {
      result.textContent = `备份失败：${error.message}`;
      if (!error.status || error.status === 403 || error.status >= 500) model.stale = true;
    }
  } finally {
    setBusy(false);
  }
}

// ---------- 垃圾桶视图 ----------
async function loadTrash() {
  if (model.trashLoading) return;
  model.trashLoading = true;
  model.trashError = null;
  renderTrash();
  try {
    const data = await request('/api/trash');
    if (!data || typeof data !== 'object' || !Array.isArray(data.items)) {
      throw new RequestError('垃圾桶返回的数据结构不完整。', 0);
    }
    model.trash = data.items;
    model.trashLoaded = true;
  } catch (error) {
    model.trash = null;
    model.trashError = error.message;
  } finally {
    model.trashLoading = false;
    renderTrash();
  }
}

function trashAgeDismissed() {
  try { return localStorage.getItem(TRASH_AGE_DISMISSED_KEY) === '1'; } catch { return false; }
}

function dismissTrashAgeWarning() {
  try { localStorage.setItem(TRASH_AGE_DISMISSED_KEY, '1'); } catch { /* 隐私模式忽略 */ }
  renderTrash();
}

function confirmTrashRestore(entry) {
  if (!canWrite()) return;
  mutate('/api/trash/restore', { trashId: entry.id }, entry.filesMoved === false ? '版本登记已还原，游戏文件未移动。' : '版本已从垃圾桶还原。', {
    onSaved: () => { model.duplicatesLoaded = false; model.trashLoaded = false; loadTrash(); }
  });
}

function confirmTrashEmpty(entry) {
  if (!canWrite()) return;
  const logical = entry.filesMoved === false;
  openDecision({
    title: logical ? '永久移除版本登记？' : '彻底删除垃圾桶条目？',
    text: logical ? `将永久移除版本 #${entry.releaseId}「${display(entry.workName, entry.originalRelPath)}」的已回收登记。不删除或移动游戏文件；登记不可从垃圾桶还原。`
      : `将永久删除版本「${display(entry.workName, entry.originalRelPath)}」的 ${count(Number(entry.filesCount) || 0)} 个文件（${formatBytes(entry.sizeBytes)}）。\n此操作不可恢复，会同时删除垃圾桶记录与版本记录；其它版本不受影响。`,
    label: logical ? '确认移除登记' : '确认彻底删除', danger: true,
    onConfirm: () => mutate('/api/trash/empty', { trashId: entry.id, confirm: true }, logical ? '版本登记已移除，游戏文件保持原样。' : '垃圾桶条目已彻底删除。', {
      onSaved: () => { model.duplicatesLoaded = false; model.trashLoaded = false; loadTrash(); }
    })
  });
}

function confirmEmptyAllTrash() {
  if (!canWrite()) return;
  const items = asList(model.trash);
  if (!items.length) return;
  const files = items.reduce((sum, entry) => sum + (Number(entry.filesCount) || 0), 0);
  const bytes = items.reduce((sum, entry) => sum + (Number(entry.sizeBytes) || 0), 0);
  openDecision({
    title: '清空整个垃圾桶？',
    text: items.some((entry) => entry.filesMoved === false)
      ? `将永久移除 ${count(items.length)} 条版本登记。其中 ${count(items.filter((entry) => entry.filesMoved === false).length)} 条是仅登记回收，原文件保持不变。${items.some((entry) => entry.filesMoved !== false) ? `物理回收项的目录及其中 ${count(files)} 个文件（${formatBytes(bytes)}）将被真正删除。` : ''}\n此操作不可恢复。`
      : `将永久删除 ${count(items.length)} 个版本、${count(files)} 个文件（${formatBytes(bytes)}）。\n此操作不可恢复，垃圾桶中的目录会被真正删除。`,
    label: '确认清空垃圾桶', danger: true,
    onConfirm: () => mutate('/api/trash/empty-all', { confirm: true }, '垃圾桶已清空。', {
      onSaved: () => { model.trashLoaded = false; loadTrash(); }
    })
  });
}

function renderTrash() {
  const loading = byId('trash-loading');
  if (!loading) return;
  const items = asList(model.trash);
  const nav = byId('nav-trash');
  if (nav) {
    nav.hidden = !model.trashLoaded || !items.length;
    nav.textContent = model.trashLoaded ? count(items.length) : '';
  }
  byId('trash-reload').disabled = model.trashLoading;
  byId('trash-loading').hidden = !(model.trashLoading && !model.trashLoaded);
  byId('trash-error').hidden = !model.trashError;
  if (model.trashError) byId('trash-error-message').textContent = model.trashError;
  const tableWrap = byId('trash-table-wrap');
  const empty = byId('trash-empty');
  const rowHolder = byId('trash-rows');
  const ready = Boolean(model.trashLoaded);
  tableWrap.hidden = !ready || items.length === 0;
  empty.hidden = !ready || items.length > 0;
  byId('trash-empty-all').dataset.blocked = String(!items.length);
  if (ready) {
    const files = items.reduce((sum, entry) => sum + (Number(entry.filesCount) || 0), 0);
    const bytes = items.reduce((sum, entry) => sum + (Number(entry.sizeBytes) || 0), 0);
    const logical = items.filter((entry) => entry.filesMoved === false).length;
    byId('trash-summary').textContent = items.length
      ? `垃圾桶中有 ${count(items.length)} 个版本。${logical ? `其中 ${count(logical)} 个仅回收登记，原文件未移动。` : ''}${items.length > logical ? `物理回收项共 ${count(files)} 个文件（${formatBytes(bytes)}），还原会移回原处。` : ''} 永久移除不可恢复。`
      : '垃圾桶是空的。仅回收登记不会移动文件；物理回收的目录暂存在库根 _垃圾桶，可还原。';
  }
  const rows = items.map((entry) => {
    const tr = el('tr');
    const work = el('td');
    work.append(el('strong', '', display(entry.workName, '未命名作品')), el('small', '', `版本 #${entry.releaseId}`));
    const logical = entry.filesMoved === false;
    if (logical) work.append(el('small', 'badge', '仅回收登记 · 文件未移动'));
    const original = el('td');
    original.append(el('bdi', 'path', display(entry.originalPath, display(entry.originalRelPath, '未记录路径'))));
    if (entry.rootLabel) original.append(el('small', '', entry.rootLabel));
    const size = el('td', '', logical ? '—' : formatBytes(entry.sizeBytes));
    const files = el('td', '', logical ? '—' : count(Number(entry.filesCount) || 0));
    const at = el('td', '', formatTimestamp(entry.trashedAt) || '未记录');
    const age = el('td');
    const days = Number(entry.ageDays);
    age.append(el('span', Number.isFinite(days) && days >= TRASH_AGE_DAYS ? 'badge trash-old' : 'badge',
      Number.isFinite(days) ? `已存放 ${count(days)} 天` : '未记录天数'));
    const actions = el('td');
    const group = el('div', 'release-actions');
    const restore = makeButton('还原', 'button secondary compact disk-action', () => confirmTrashRestore(entry));
    restore.disabled = !canWrite();
    const destroy = makeButton(logical ? '移除登记' : '彻底删除', 'button danger quiet compact disk-action', () => confirmTrashEmpty(entry));
    destroy.disabled = !canWrite();
    group.append(restore, destroy);
    actions.append(group);
    tr.append(work, original, size, files, at, age, actions);
    return tr;
  });
  rowHolder.replaceChildren(...rows);
  const staleEntries = items.filter((entry) => Number(entry.ageDays) >= TRASH_AGE_DAYS);
  const warning = byId('trash-age-warning');
  const showWarning = ready && staleEntries.length > 0 && !trashAgeDismissed();
  warning.hidden = !showWarning;
  if (showWarning) {
    const staleFiles = staleEntries.reduce((sum, entry) => sum + (Number(entry.filesCount) || 0), 0);
    byId('trash-age-text').textContent = `有 ${count(staleEntries.length)} 个版本（共 ${count(staleFiles)} 个文件）在垃圾桶中已超过 ${TRASH_AGE_DAYS} 天，建议还原或彻底删除；本提示只显示一次，不会自动删除任何文件。`;
  }
  renderTrashReconcile();
  updateControls();
}

// ---------- 垃圾桶：对账面板（只读，不删除/不移动） ----------
function renderTrashReconcile() {
  const loading = byId('trash-reconcile-loading');
  if (!loading) return;
  loading.hidden = !model.trashReconcileLoading;
  byId('trash-reconcile-error').hidden = !model.trashReconcileError;
  if (model.trashReconcileError) byId('trash-reconcile-error-message').textContent = model.trashReconcileError;
  const report = model.trashReconcile;
  byId('trash-reconcile-body').hidden = !report;
  byId('trash-reconcile-run').textContent = report ? '重新对账' : '开始对账';
  if (report) {
    const counts = report.counts ?? {};
    const set = (id, value) => { byId(id).textContent = count(Number(value) || 0); };
    set('trash-reconcile-count-records', counts.records);
    set('trash-reconcile-count-present', counts.present);
    set('trash-reconcile-count-missing', counts.missing);
    set('trash-reconcile-count-orphans', counts.orphans);
    set('trash-reconcile-count-roots-offline', counts.rootsOffline);
    byId('trash-reconcile-generated').textContent = `对账时间：${formatReportTime(report.generatedAt)} · 库根 ${count(Number(counts.roots) || 0)} 个（离线 ${count(Number(counts.rootsOffline) || 0)}）。只读对账，不删除、不移动任何文件。`;
    const roots = asList(report.roots);
    byId('trash-reconcile-roots').replaceChildren(...roots.map((root) => {
      const tr = el('tr');
      tr.dataset.online = String(Boolean(root.online));
      const label = el('td');
      label.append(el('strong', '', display(root.label, '未命名库根')));
      const path = el('td');
      path.append(el('bdi', 'path', display(root.path, '未记录路径')));
      const online = el('td');
      online.append(el('span', root.online ? 'badge accepted' : 'badge role-offline', root.online ? '在线' : '离线'));
      tr.append(label, path, online,
        el('td', '', count(Number(root.records) || 0)),
        el('td', '', count(Number(root.present) || 0)),
        el('td', '', count(Number(root.missing) || 0)),
        el('td', '', count(Number(root.orphans) || 0)));
      return tr;
    }));
    const orphans = asList(report.orphans);
    byId('trash-reconcile-orphans').replaceChildren(...(orphans.length
      ? orphans.slice(0, RECONCILE_ROW_LIMIT).map((orphan) => {
        const li = el('li');
        li.append(el('strong', '', display(orphan.relPath, '未记录路径')),
          el('small', '', `库根 ${display(orphan.rootLabel, '未命名')} · ${display(orphan.absPath, '')}`));
        return li;
      })
      : [el('li', 'reconcile-none', '没有发现孤儿目录。')]));
    const orphanNote = byId('trash-reconcile-orphans-note');
    orphanNote.hidden = orphans.length <= RECONCILE_ROW_LIMIT;
    if (!orphanNote.hidden) {
      orphanNote.textContent = `仅显示前 ${count(RECONCILE_ROW_LIMIT)} 条，共 ${count(orphans.length)} 条；完整明细请运行 trash-reconcile CLI。`;
    }
    const records = asList(report.records);
    const missing = records.filter((record) => record.status === 'missing');
    byId('trash-reconcile-missing').replaceChildren(...(missing.length
      ? missing.slice(0, RECONCILE_ROW_LIMIT).map((record) => {
        const li = el('li');
        li.append(el('strong', '', display(record.workName, '未命名作品')),
          el('small', '', `版本 #${count(Number(record.releaseId) || 0)} · ${display(record.trashedRelPath, '未记录路径')}${record.note ? ` · ${record.note}` : ''}`));
        return li;
      })
      : [el('li', 'reconcile-none', '没有发现缺失记录。')]));
    const missingNote = byId('trash-reconcile-missing-note');
    missingNote.hidden = missing.length <= RECONCILE_ROW_LIMIT;
    if (!missingNote.hidden) {
      missingNote.textContent = `仅显示前 ${count(RECONCILE_ROW_LIMIT)} 条，共 ${count(missing.length)} 条；完整明细请运行 trash-reconcile CLI。`;
    }
  } else {
    byId('trash-reconcile-roots').replaceChildren();
    byId('trash-reconcile-orphans').replaceChildren();
    byId('trash-reconcile-missing').replaceChildren();
    byId('trash-reconcile-orphans-note').hidden = true;
    byId('trash-reconcile-missing-note').hidden = true;
  }
  updateFeatureControls();
}

async function loadTrashReconcile() {
  if (model.trashReconcileLoading) return;
  model.trashReconcileLoading = true;
  model.trashReconcileError = null;
  renderTrashReconcile();
  try {
    const report = await request('/api/trash/reconcile');
    if (!report || typeof report !== 'object' || !report.counts || !Array.isArray(report.roots) || !Array.isArray(report.records)) {
      throw new RequestError('垃圾桶对账返回的数据结构不完整。', 0);
    }
    model.trashReconcile = report;
    clearNotice();
  } catch (error) {
    model.trashReconcile = null;
    model.trashReconcileError = error.message;
    if (!error.status || error.status === 403 || error.status >= 500) model.stale = true;
  } finally {
    model.trashReconcileLoading = false;
    renderTrashReconcile();
  }
}

// ---------- 迁移视图：改名 ----------
async function loadRenamePlan() {
  if (model.renameLoading) return;
  model.renameLoading = true;
  model.renameError = null;
  renderMigrate();
  try {
    const plan = await request('/api/rename/plan');
    if (!plan || typeof plan !== 'object' || !Array.isArray(plan.entries)) {
      throw new RequestError('改名计划返回的数据结构不完整。', 0);
    }
    model.renamePlan = plan;
    model.renameLoaded = true;
    model.renamePreview = null;
    const available = new Set(plan.entries.map((entry) => entry.releaseId));
    for (const releaseId of model.renameSelection) if (!available.has(releaseId)) model.renameSelection.delete(releaseId);
  } catch (error) {
    model.renamePlan = null;
    model.renameError = error.message;
  } finally {
    model.renameLoading = false;
    renderMigrate();
  }
}

async function previewRenamePlan() {
  if (!canWrite()) return;
  const entries = asList(model.renamePlan?.entries);
  const releaseId = [...model.renameSelection].find((id) => entries.some((entry) => entry.releaseId === id));
  if (!releaseId) return;
  const gameLibPath = byId('rename-gamelib').value.trim();
  showNotice('working', '正在生成改名 dry-run 预览…');
  setBusy(true);
  try {
    const result = await request('/api/rename/execute', {
      releaseId, dryRun: true, ...(gameLibPath ? { gameLibPath } : {})
    });
    if (result?.dryRun !== true) throw new RequestError('预览没有返回 dry-run 结果，已停止；未移动任何文件。', 0);
    model.renamePreview = { releaseId, result, gameLibPath };
    clearNotice();
    renderMigrate();
    showNotice('success', 'dry-run 预览完成：未移动任何文件。');
  } catch (error) {
    if (!error.status || error.status === 403 || error.status >= 500) model.stale = true;
    showNotice('error', error.message);
  } finally {
    setBusy(false);
  }
}

function executeRenameConfirmed() {
  if (!canWrite() || !model.renamePreview) return;
  const preview = model.renamePreview;
  const entry = preview.result?.plan ?? {};
  const conflicts = asList(entry.conflicts);
  const gameLibPath = byId('rename-gamelib').value.trim();
  openDecision({
    title: '确认执行改名？',
    text: `将把 ${display(entry.oldPath, display(entry.relPath, `版本 #${preview.releaseId}`))} 改名为 ${display(entry.targetName, '（未计算）')}。\n${entry.targetPath ? `目标：${entry.targetPath}\n` : ''}${conflicts.length ? `注意：计划里有 ${count(conflicts.length)} 条冲突，服务端会拒绝执行，不会移动文件。\n` : ''}确认后会移动真实目录并更新数据库；如填写了 MTool gameLib 路径，执行前会整份备份 gameLib 并同步 gljson。`,
    label: '确认执行改名', danger: true,
    onConfirm: () => mutate('/api/rename/execute',
      { releaseId: preview.releaseId, confirm: true, ...(gameLibPath ? { gameLibPath } : {}) },
      '改名已完成。', {
        onSaved: (response) => {
          model.renameResult = response;
          model.renamePreview = null;
          loadRenamePlan();
          loadMigrations();
        }
      })
  });
}

function renameResultText(result) {
  if (!result) return '';
  const lines = [result.changed ? `改名完成：#${result.releaseId} → ${display(result.newRelPath, '未记录目标')}` : '未改名（目录名已经符合规则，或服务端未移动文件）。'];
  if (result.dryRun) lines[0] = 'dry-run 结果（未移动任何文件）。';
  if (result.oldPath || result.newPath) lines.push(`目录：${display(result.oldPath, '未记录')} → ${display(result.newPath, '未记录')}`);
  if (result.mtool) lines.push(`MTool：匹配 ${count(Number(result.mtool.matched) || 0)} 条记录，扫描 ${count(Number(result.mtool.scanned) || 0)} 条，错误 ${count(Number(result.mtool.errors) || 0)} 条。`);
  else lines.push('MTool：未提供 gameLib 路径，跳过 gljson 同步。');
  if (result.backup?.path) lines.push(`gameLib 备份：${result.backup.path}`);
  if (result.migrationLogId != null) lines.push(`迁移记录 #${result.migrationLogId}（可在迁移历史回滚一次）。`);
  return lines.join('\n');
}

function renderRename() {
  const loading = byId('rename-loading');
  if (!loading) return;
  const plan = model.renamePlan;
  const entries = asList(plan?.entries);
  byId('rename-reload').disabled = model.renameLoading;
  byId('rename-loading').hidden = !(model.renameLoading && !plan);
  byId('rename-error').hidden = !model.renameError;
  if (model.renameError) byId('rename-error-message').textContent = model.renameError;
  byId('rename-table-wrap').hidden = entries.length === 0;
  byId('rename-empty').hidden = !(plan && entries.length === 0);
  const summary = byId('rename-summary');
  summary.textContent = plan
    ? `共 ${count(Number(plan.summary?.total) || entries.length)} 个版本：可改名 ${count(Number(plan.summary?.toRename) || 0)}、无需改名 ${count(Number(plan.summary?.unchanged) || 0)}、有冲突 ${count(Number(plan.summary?.conflicts) || 0)}。勾选一条后先「预览执行（dry-run）」，确认没有文件被移动，再「确认执行改名」。`
    : '';
  const mtool = byId('rename-mtool');
  if (plan?.mtoolError) {
    mtool.textContent = `MTool gameLib 不可用：${plan.mtoolError}。改名仍可预览和执行，但不会同步 gljson；执行前请确认路径，或留空跳过 MTool。`;
    mtool.dataset.kind = 'warning';
  } else if (plan?.mtool) {
    mtool.textContent = `MTool gameLib：${display(plan.mtool.gameLibPath, plan.mtool.gameLibPath)}（${count(Number(plan.mtool.fileCount) || 0)} 个 gljson，识别 ${count(Number(plan.mtool.records) || 0)} 条记录，${count(Number(plan.mtool.errors) || 0)} 条读取失败）。执行前会整份备份。`;
    mtool.dataset.kind = 'ok';
  } else {
    mtool.textContent = '';
  }
  const previewBody = byId('rename-preview-report');
  if (model.renamePreview) {
    const entry = model.renamePreview.result?.plan ?? {};
    const conflicts = asList(entry.conflicts);
    const warnings = asList(entry.warnings);
    const lines = [
      'dry-run 预览：服务器没有移动任何文件。',
      `版本 #${model.renamePreview.releaseId}`,
      `当前：${display(entry.oldPath, display(entry.relPath, '未记录'))}`,
      `目标：${display(entry.targetName, '未计算')}${entry.targetPath ? `（${entry.targetPath}）` : ''}`,
      `需要改名：${entry.needsRename ? '是' : '否（目录名已符合规则）'}`,
      conflicts.length ? `冲突 ${count(conflicts.length)} 条：${conflicts.map((item) => display(item.message, item.code)).join('；')}` : '冲突：无',
      warnings.length ? `警告 ${count(warnings.length)} 条：${warnings.map((item) => display(item.message, item.code)).join('；')}` : '警告：无',
      `MTool 匹配：${count(asList(entry.mtoolMatches).length)} 条`
    ];
    previewBody.textContent = lines.join('\n');
    previewBody.hidden = false;
  } else {
    previewBody.hidden = true;
    previewBody.textContent = '';
  }
  const resultBody = byId('rename-result');
  resultBody.hidden = !model.renameResult;
  if (model.renameResult) resultBody.textContent = renameResultText(model.renameResult);
  const rows = entries.map((entry) => {
    const tr = el('tr');
    const checkCell = el('td', 'check-column');
    const check = el('input');
    check.type = 'checkbox';
    check.dataset.releaseId = String(entry.releaseId);
    check.checked = model.renameSelection.has(entry.releaseId);
    check.setAttribute('aria-label', `勾选改名版本 #${entry.releaseId}`);
    check.addEventListener('change', () => {
      if (check.checked) model.renameSelection.add(entry.releaseId);
      else model.renameSelection.delete(entry.releaseId);
      if (model.renamePreview && !check.checked && model.renamePreview.releaseId === entry.releaseId) model.renamePreview = null;
      renderRename();
    });
    checkCell.append(check);
    const current = el('td');
    current.append(el('bdi', 'path', display(entry.relPath, '未记录目录')));
    if (entry.oldPath) current.append(el('small', '', entry.oldPath));
    const target = el('td', 'rename-name');
    target.append(el('strong', '', display(entry.targetName, '无法计算')));
    if (entry.targetPath) target.append(el('small', 'path', entry.targetPath));
    const needs = el('td');
    needs.append(el('span', entry.needsRename ? 'badge pending' : 'badge accepted', entry.needsRename ? '需要改名' : '已合规'));
    const issues = el('td');
    const conflicts = asList(entry.conflicts);
    const warnings = asList(entry.warnings);
    if (conflicts.length) conflicts.forEach((item) => issues.append(el('p', 'conflict-line', display(item.message, item.code))));
    if (warnings.length) warnings.forEach((item) => issues.append(el('p', 'muted', display(item.message, item.code))));
    if (!conflicts.length && !warnings.length) issues.textContent = '—';
    const mtool = el('td', '', plan?.mtoolError ? '—' : `${count(asList(entry.mtoolMatches).length)} 条`);
    tr.append(checkCell, current, target, needs, issues, mtool);
    return tr;
  });
  byId('rename-rows').replaceChildren(...rows);
  updateRenameControls();
}

function updateRenameControls() {
  const preview = byId('rename-preview');
  if (!preview) return;
  const entries = asList(model.renamePlan?.entries);
  const selected = [...model.renameSelection].filter((id) => entries.some((entry) => entry.releaseId === id));
  preview.dataset.blocked = String(!entries.length || !selected.length);
  byId('rename-execute').dataset.blocked = String(!model.renamePreview || !selected.includes(model.renamePreview.releaseId));
  const pageCheck = byId('rename-check-page');
  const checked = entries.filter((entry) => model.renameSelection.has(entry.releaseId)).length;
  pageCheck.disabled = !entries.length;
  pageCheck.checked = entries.length > 0 && checked === entries.length;
  pageCheck.indeterminate = checked > 0 && checked !== entries.length;
  updateControls();
}

// ---------- 迁移视图：扁平化 ----------
async function loadFlattenPlan() {
  const input = byId('flatten-target');
  const targetRoot = input.value.trim();
  if (!targetRoot) {
    showNotice('error', '请先填写目标库根（例如 E:\\Games），再加载计划。');
    renderFlatten();
    return;
  }
  model.flattenLoading = true;
  model.flattenError = null;
  renderFlatten();
  try {
    const plan = await request(`/api/flatten/plan?targetRoot=${encodeURIComponent(targetRoot)}`);
    if (!plan || typeof plan !== 'object' || !Array.isArray(plan.entries) || !plan.summary) {
      throw new RequestError('扁平化计划返回的数据结构不完整。', 0);
    }
    model.flattenPlan = plan;
    model.flattenLoaded = true;
    model.flattenPreview = null;
  } catch (error) {
    model.flattenPlan = null;
    model.flattenError = error.message;
  } finally {
    model.flattenLoading = false;
    renderMigrate();
  }
}

async function previewFlatten() {
  if (!canWrite() || !model.flattenPlan) return;
  const targetRoot = model.flattenPlan.targetRoot || byId('flatten-target').value.trim();
  const gameLibPath = byId('rename-gamelib').value.trim();
  const keepJunctions = byId('flatten-keep-junctions').checked;
  showNotice('working', '正在生成扁平化 dry-run 预览…');
  setBusy(true);
  try {
    const result = await request('/api/flatten/execute', {
      targetRoot, dryRun: true, keepJunctions, ...(gameLibPath ? { gameLibPath } : {})
    });
    if (result?.dryRun !== true) throw new RequestError('预览没有返回 dry-run 结果，已停止；未移动任何文件。', 0);
    model.flattenPreview = { result, targetRoot, keepJunctions, gameLibPath };
    clearNotice();
    renderMigrate();
    showNotice('success', 'dry-run 预览完成：未移动任何文件。');
  } catch (error) {
    if (!error.status || error.status === 403 || error.status >= 500) model.stale = true;
    showNotice('error', error.message);
  } finally {
    setBusy(false);
  }
}

function executeFlattenConfirmed() {
  if (!canWrite() || !model.flattenPreview) return;
  const preview = model.flattenPreview;
  const plan = preview.result?.plan ?? model.flattenPlan;
  const summary = plan?.summary ?? {};
  openDecision({
    title: '确认执行扁平化？',
    text: `目标库根：${display(plan?.targetRoot, preview.targetRoot)}\n将移动 ${count(Number(summary.toMove) || 0)} 个版本（约 ${formatBytes(summary.bytes)}），跳过 ${count(Number(summary.unchanged) || 0)} 个已就位的版本。\n${Number(summary.conflicts) ? `注意：计划中有 ${count(Number(summary.conflicts))} 个冲突，服务端会拒绝执行，不会移动文件。\n` : ''}${preview.keepJunctions ? '会在旧路径建立 junction 指回新位置。' : '不会在旧路径建立 junction（旧目录保持为空）。'}\n确认后会移动真实目录、更新数据库，并按需备份 MTool gameLib。`,
    label: '确认执行扁平化', danger: true,
    onConfirm: () => mutate('/api/flatten/execute',
      { targetRoot: preview.targetRoot, confirm: true, keepJunctions: preview.keepJunctions, ...(preview.gameLibPath ? { gameLibPath: preview.gameLibPath } : {}) },
      '扁平化迁移已执行。', {
        onSaved: (response) => {
          model.flattenResult = response;
          model.flattenPreview = null;
          loadFlattenPlan();
          loadMigrations();
        }
      })
  });
}

function flattenResultText(result) {
  if (!result) return '';
  const lines = [result.changed
    ? `扁平化完成：移动 ${count(Number(result.moved) || 0)} 个、跳过 ${count(Number(result.skipped) || 0)} 个，建立 junction ${count(Number(result.junctions) || 0)} 个。`
    : '没有需要移动的版本（dry-run 或都已就位）。'];
  if (result.batchId) lines.push(`批次：${result.batchId}`);
  if (result.targetRoot) lines.push(`目标库根：${result.targetRoot}`);
  if (result.backup?.path) lines.push(`gameLib 备份：${result.backup.path}`);
  if (result.dryRun) lines[0] = 'dry-run 结果（未移动任何文件）。';
  return lines.join('\n');
}

function confirmFlattenRollback(batchId) {
  if (!canWrite() || !batchId) return;
  openDecision({
    title: '回滚这个扁平化批次？',
    text: `将按批次 ${batchId} 逆序把目录移回旧位置，并尽量删除旧路径的 junction、还原数据库路径与 gljson。\n回滚会移动真实目录，失败项会列在结果里，不会静默跳过。`,
    label: '确认回滚批次', danger: true,
    onConfirm: () => mutate('/api/flatten/rollback', { batchId, confirm: true }, '扁平化批次已回滚。', {
      onSaved: () => {
        model.flattenResult = null;
        loadRenamePlan();
        loadFlattenPlan();
        loadMigrations();
      }
    })
  });
}

function renderFlatten() {
  const holder = byId('flatten-rows');
  if (!holder) return;
  const plan = model.flattenPlan;
  const summary = plan?.summary ?? null;
  byId('flatten-loading').hidden = !model.flattenLoading;
  byId('flatten-error').hidden = !model.flattenError;
  if (model.flattenError) byId('flatten-error-message').textContent = model.flattenError;
  byId('flatten-empty').hidden = !(model.flattenLoaded ? !plan : true) || model.flattenLoading;
  const summaryNode = byId('flatten-summary');
  summaryNode.textContent = summary
    ? `共 ${count(Number(summary.total) || 0)} 个版本：将移动 ${count(Number(summary.toMove) || 0)}、无变化 ${count(Number(summary.unchanged) || 0)}、冲突 ${count(Number(summary.conflicts) || 0)}；移动大小 ${formatBytes(summary.bytes)}（${count(Number(summary.sizeUnknown) || 0)} 个版本大小未知）。`
    : '';
  const report = byId('flatten-report');
  report.hidden = !plan;
  const rows = [];
  for (const entry of asList(plan?.entries)) {
    const li = el('li');
    li.dataset.releaseId = String(entry.releaseId);
    li.append(el('strong', '', `#${entry.releaseId} ${entry.needsMove ? '将移动' : '无需移动'}`),
      el('bdi', 'path', display(entry.oldPath, display(entry.relPath, '未记录'))),
      el('bdi', 'path', `→ ${display(entry.targetPath, display(entry.targetName, '未计算'))}`));
    const conflicts = asList(entry.conflicts);
    if (conflicts.length) li.append(el('p', 'conflict', `冲突：${conflicts.map((item) => display(item.message, item.code)).join('；')}`));
    const warnings = asList(entry.warnings);
    if (warnings.length) li.append(el('p', 'muted', `警告：${warnings.map((item) => display(item.message, item.code)).join('；')}`));
    rows.push(li);
  }
  for (const issue of asList(plan?.issues)) {
    const li = el('li');
    li.append(el('p', 'conflict', display(issue.message, issue.code)));
    rows.push(li);
  }
  holder.replaceChildren(...rows);
  const previewBody = byId('flatten-preview-report');
  if (model.flattenPreview) {
    const previewPlan = model.flattenPreview.result?.plan ?? plan;
    const previewSummary = previewPlan?.summary ?? {};
    previewBody.textContent = [
      'dry-run 预览：服务器没有移动任何文件，也没有创建目标库根或 junction。',
      `目标库根：${display(previewPlan?.targetRoot, model.flattenPreview.targetRoot)}`,
      `将移动：${count(Number(previewSummary.toMove) || 0)} 个版本（约 ${formatBytes(previewSummary.bytes)}）`,
      `冲突：${count(Number(previewSummary.conflicts) || 0)} 个；未知大小：${count(Number(previewSummary.sizeUnknown) || 0)} 个`,
      `旧路径 junction：${model.flattenPreview.keepJunctions ? '执行时保留' : '不保留'}`
    ].join('\n');
    previewBody.hidden = false;
  } else {
    previewBody.hidden = true;
    previewBody.textContent = '';
  }
  const resultBody = byId('flatten-result');
  resultBody.hidden = !model.flattenResult;
  if (model.flattenResult) resultBody.replaceChildren();
  if (model.flattenResult) {
    resultBody.append(el('p', '', flattenResultText(model.flattenResult)));
    if (model.flattenResult.batchId) {
      const rollback = makeButton('回滚此批次', 'button danger quiet compact disk-action',
        () => confirmFlattenRollback(model.flattenResult.batchId));
      rollback.dataset.blocked = String(!canWrite());
      const actions = el('div', 'form-actions');
      actions.append(rollback);
      resultBody.append(actions);
    }
  }
  const hasPlan = Boolean(plan);
  byId('flatten-plan').disabled = model.flattenLoading;
  byId('flatten-preview').dataset.blocked = String(!hasPlan || !asList(plan?.entries).length);
  byId('flatten-execute').dataset.blocked = String(!model.flattenPreview);
  updateControls();
}

// ---------- 迁移视图：历史 ----------
async function loadMigrations() {
  if (model.migrationsLoading) return;
  model.migrationsLoading = true;
  model.migrationsError = null;
  renderMigrations();
  try {
    const data = await request('/api/migrations?limit=200');
    if (!data || typeof data !== 'object' || !Array.isArray(data.items)) {
      throw new RequestError('迁移历史返回的数据结构不完整。', 0);
    }
    model.migrations = data.items;
    model.migrationsLoaded = true;
  } catch (error) {
    model.migrations = null;
    model.migrationsError = error.message;
  } finally {
    model.migrationsLoading = false;
    renderMigrations();
  }
}

function confirmRenameRollback(row) {
  if (!canWrite()) return;
  openDecision({
    title: '回滚这次改名？',
    text: `将把目录从 ${display(row.toPath, '当前路径')} 移回 ${display(row.fromPath, '原路径')}，并还原数据库路径与 gljson 字段。\n回滚会移动真实目录；每条改名记录只能回滚一次。`,
    label: '确认回滚', danger: true,
    onConfirm: () => mutate('/api/rename/rollback', { logId: row.id, confirm: true }, '改名已回滚。', {
      onSaved: () => { loadRenamePlan(); loadMigrations(); }
    })
  });
}

function renderMigrations() {
  const body = byId('migration-rows');
  if (!body) return;
  byId('migrations-loading').hidden = !(model.migrationsLoading && !model.migrationsLoaded);
  byId('migrations-error').hidden = !model.migrationsError;
  if (model.migrationsError) byId('migrations-error-message').textContent = model.migrationsError;
  const items = asList(model.migrations);
  byId('migration-table-wrap').hidden = items.length === 0;
  byId('migrations-empty').hidden = !(model.migrationsLoaded && items.length === 0);
  const rows = items.map((row) => {
    const tr = el('tr');
    const id = el('td', '', `#${row.id}`);
    const op = el('td');
    op.append(el('span', 'badge', OP_LABEL.get(row.op) ?? display(row.op, '未知')));
    const at = el('td', '', formatTimestamp(row.createdAt) || '未记录');
    const from = el('td');
    from.append(el('bdi', 'path', display(row.fromPath, '—')));
    const to = el('td');
    to.append(el('bdi', 'path', display(row.toPath, '—')));
    const result = el('td');
    result.append(el('span', row.ok ? 'badge accepted' : 'badge pending', row.ok ? '成功' : '失败'));
    const detail = row.detail ?? {};
    if (detail.rolledBack) result.append(el('small', '', '已回滚'));
    else if (detail.rollbackOf) result.append(el('small', '', `回滚记录（原 #${detail.rollbackOf}）`));
    const actions = el('td');
    const group = el('div', 'release-actions');
    if (!detail.rolledBack && !detail.rollbackOf && row.op === 'rename') {
      const button = makeButton('回滚', 'button secondary compact disk-action', () => confirmRenameRollback(row));
      button.disabled = !canWrite();
      group.append(button);
    } else if (!detail.rolledBack && !detail.rollbackOf && row.op === 'flatten' && detail.batchId) {
      const button = makeButton('回滚批次', 'button secondary compact disk-action', () => confirmFlattenRollback(detail.batchId));
      button.disabled = !canWrite();
      group.append(button);
    }
    if (detail.batchId && row.op === 'flatten') actions.append(el('small', '', `批次 ${detail.batchId}`));
    actions.append(group);
    tr.append(id, op, at, from, to, result, actions);
    return tr;
  });
  body.replaceChildren(...rows);
  updateControls();
}

function renderMigrate() {
  renderRename();
  renderFlatten();
  renderMigrations();
  const gameLibInput = byId('rename-gamelib');
  if (gameLibInput && !gameLibInput.dataset.seeded) {
    gameLibInput.value = model.state?.capabilities?.migrations?.gameLibPath ?? '';
    gameLibInput.dataset.seeded = 'true';
  }
}

// ---------- 验收报告 / 真实画面截图（只读） ----------
function formatReportTime(value) {
  return formatTimestamp(value) || '未记录';
}

function reportRow(item) {
  const tr = el('tr');
  tr.dataset.reportRow = item.name;
  const reportCell = el('td');
  const nameButton = makeButton(item.name, 'report-name', () => previewReport(item.name));
  nameButton.dataset.reportName = item.name;
  const meta = el('small', 'report-meta');
  meta.append(el('span', `badge ${item.exists ? 'accepted' : 'skipped'}`, item.exists ? '存在' : '缺失'));
  meta.append(document.createTextNode(item.exists
    ? ` · ${formatBytes(item.size)} · ${formatReportTime(item.mtime)}`
    : ' · 文件不存在，无法预览'));
  reportCell.append(nameButton, meta);
  const actionCell = el('td');
  const preview = makeButton('预览', 'button secondary compact', () => previewReport(item.name));
  preview.dataset.reportPreview = item.name;
  preview.disabled = !item.exists;
  actionCell.append(preview);
  tr.append(reportCell, actionCell);
  return tr;
}

function renderReportShots() {
  const holder = byId('report-shots');
  if (!holder || holder.dataset.rendered === 'true') return;
  holder.dataset.rendered = 'true';
  holder.replaceChildren(...REPORT_SHOTS.map(([file, label]) => {
    const figure = el('figure', 'report-shot');
    figure.dataset.shotFile = file;
    const src = `/api/report-image?name=${encodeURIComponent(`real-screen/${file}`)}`;
    const link = el('a', 'report-shot-link');
    link.setAttribute('href', src);
    link.target = '_blank';
    link.rel = 'noopener';
    link.title = `在新标签查看 ${file}`;
    const image = el('img');
    image.alt = `真实画面截图：${label}`;
    image.decoding = 'async';
    image.setAttribute('src', src);
    image.addEventListener('load', () => { figure.dataset.shotState = 'loaded'; });
    image.addEventListener('error', () => {
      figure.dataset.shotState = 'missing';
      link.remove();
      if (!figure.querySelector('.report-shot-placeholder')) {
        figure.insertBefore(el('span', 'report-shot-placeholder', '截图缺失'), figure.firstChild);
      }
    });
    link.append(image);
    figure.append(link, el('figcaption', 'report-shot-caption', label));
    return figure;
  }));
}

function renderReports() {
  if (!byId('reports-loading')) return;
  byId('reports-loading').hidden = !(model.reportsLoading && !model.reportsLoaded);
  byId('reports-error').hidden = !model.reportsError;
  if (model.reportsError) byId('reports-error-message').textContent = model.reportsError;
  const ready = model.reportsLoaded && !model.reportsError;
  const items = asList(model.reports);
  byId('reports-body').hidden = !ready;
  byId('reports-table-wrap').hidden = !(ready && items.length > 0);
  byId('reports-empty').hidden = !(ready && items.length === 0);
  byId('report-rows').replaceChildren(...(ready ? items.map(reportRow) : []));
  if (ready) renderReportShots();
  renderArchiveCheck();
}

async function loadReports() {
  if (model.reportsLoading) return;
  model.reportsLoading = true;
  model.reportsError = null;
  renderReports();
  try {
    const data = await request('/api/reports');
    if (!data || !Array.isArray(data.items)) throw new RequestError('报告列表返回的数据结构不完整。', 0);
    model.reports = data.items.filter((item) => item && typeof item.name === 'string');
    model.reportsLoaded = true;
  } catch (error) {
    model.reports = null;
    model.reportsLoaded = false;
    model.reportsError = error.message;
  } finally {
    model.reportsLoading = false;
    renderReports();
  }
}

// 预览文本一律写入 textContent（不拼 innerHTML），避免报告内容被当成 HTML 解析。
async function previewReport(name) {
  if (typeof name !== 'string' || !name) return;
  const preview = byId('report-preview');
  const title = byId('report-preview-title');
  const meta = byId('report-preview-meta');
  const open = byId('report-open');
  const url = `/api/report?name=${encodeURIComponent(name)}`;
  title.textContent = `报告预览 · ${name}`;
  meta.textContent = '正在读取…';
  preview.textContent = '正在读取…';
  open.hidden = true;
  try {
    const response = await fetch(url, {
      cache: 'no-store', credentials: 'same-origin', mode: 'same-origin', redirect: 'error',
      headers: { Accept: 'text/plain' }
    });
    if (!response.ok) throw new Error(`读取报告失败（HTTP ${response.status}）。`);
    const text = await response.text();
    preview.textContent = text || '（报告内容为空）';
    meta.textContent = `${name} · ${response.headers.get('content-type') ?? '未知类型'} · ${count(text.length)} 个字符`;
  } catch (error) {
    preview.textContent = `无法预览「${name}」：${error.message}\n仍可用「在新标签打开」直接查看该报告。`;
    meta.textContent = `${name} · 文本读取失败`;
  } finally {
    open.href = url;
    open.hidden = false;
  }
}

// ---------- 归档对账（只读；服务未用 --db 启动时 503 友好提示） ----------
function archiveSummaryLine(summary) {
  return [
    `生成时间：${formatReportTime(summary.generatedAt)}`,
    `归档清单生成时间：${formatReportTime(summary.archivedGeneratedAt)}`,
    `MTool 库：${display(summary.mtoolLib, '未记录')}`,
    `总计：${count(Number(summary.counts?.total) || 0)} 行`
  ].join('　·　');
}

function renderArchiveRows() {
  if (!byId('archive-rows')) return;
  const rows = asList(model.archiveRows);
  byId('archive-detail-wrap').hidden = !rows.length;
  byId('archive-rows').replaceChildren(...rows.map((row) => {
    const tr = el('tr');
    tr.dataset.archiveState = display(row.state, '');
    const title = el('td');
    title.append(el('strong', '', display(row.title, '未命名')));
    if (row.titleCn) title.append(el('small', '', row.titleCn));
    const directory = el('td');
    directory.append(el('bdi', 'path', display(row.dir, '—')));
    tr.append(
      el('td', '', display(row.stateLabel, ARCHIVE_STATE_LABEL.get(row.state) ?? '未知状态')),
      title,
      directory,
      el('td', '', row.dbReleaseId == null ? '—' : `#${count(row.dbReleaseId)}`),
      el('td', '', display(row.note, '—'))
    );
    return tr;
  }));
  const truncated = byId('archive-truncated');
  truncated.hidden = !model.archiveTruncated;
  if (model.archiveTruncated) {
    truncated.textContent = `仅显示前 ${count(ARCHIVE_ROW_LIMIT)} 行，共 ${count(model.archiveRowsTotal)} 行；完整明细请导出 CSV。`;
  }
}

function renderArchive() {
  if (!byId('archive-loading')) return;
  const unavailable = model.archiveUnavailable;
  byId('archive-loading').hidden = !(model.archiveLoading && !model.archiveLoaded && !unavailable);
  byId('archive-unavailable').hidden = !unavailable;
  byId('archive-error').hidden = !model.archiveError || unavailable;
  if (model.archiveError) byId('archive-error-message').textContent = model.archiveError;
  const ready = model.archiveLoaded && Boolean(model.archiveSummary);
  byId('archive-body').hidden = !ready;
  const detail = byId('archive-detail');
  detail.disabled = !ready || model.archiveDetailLoading;
  detail.textContent = model.archiveDetailLoading ? '加载中…'
    : (ready && asList(model.archiveRows).length ? '重新加载明细' : '加载明细');
  if (ready) {
    const counts = model.archiveSummary.counts ?? {};
    for (const key of ['both', 'libOnly', 'diskOnly', 'dbOnly']) {
      byId(`archive-count-${key}`).textContent = count(Number(counts[key]) || 0);
    }
    byId('archive-summary').textContent = archiveSummaryLine(model.archiveSummary);
  } else {
    byId('archive-detail-wrap').hidden = true;
    byId('archive-truncated').hidden = true;
  }
  renderArchiveRows();
}

async function loadArchiveStatus() {
  if (model.archiveLoading) return;
  model.archiveLoading = true;
  model.archiveError = null;
  model.archiveUnavailable = false;
  renderArchive();
  try {
    const data = await request('/api/archive-status?summary=1');
    if (!data || typeof data !== 'object' || !data.counts || typeof data.counts !== 'object') {
      throw new RequestError('归档对账返回的数据结构不完整。', 0);
    }
    model.archiveSummary = data;
    model.archiveLoaded = true;
    model.archiveRows = null;
    model.archiveRowsTotal = 0;
    model.archiveTruncated = false;
  } catch (error) {
    model.archiveSummary = null;
    model.archiveLoaded = false;
    model.archiveRows = null;
    model.archiveRowsTotal = 0;
    model.archiveTruncated = false;
    if (error.code === 'ARCHIVE_STATUS_UNAVAILABLE' || error.status === 503) model.archiveUnavailable = true;
    else model.archiveError = error.message;
  } finally {
    model.archiveLoading = false;
    renderArchive();
  }
}

async function loadArchiveDetail() {
  if (!model.archiveLoaded || model.archiveDetailLoading) return;
  model.archiveDetailLoading = true;
  renderArchive();
  try {
    const data = await request('/api/archive-status');
    if (!data || !Array.isArray(data.rows)) throw new RequestError('归档明细返回的数据结构不完整。', 0);
    model.archiveRows = data.rows.slice(0, ARCHIVE_ROW_LIMIT);
    model.archiveRowsTotal = data.rows.length;
    model.archiveTruncated = data.rows.length > ARCHIVE_ROW_LIMIT;
    clearNotice();
  } catch (error) {
    if (error.code === 'ARCHIVE_STATUS_UNAVAILABLE' || error.status === 503) {
      model.archiveUnavailable = true;
      model.archiveLoaded = false;
      model.archiveSummary = null;
    } else {
      showNotice('error', error.message);
    }
  } finally {
    model.archiveDetailLoading = false;
    renderArchive();
  }
}

// ---------- 归档查重（只读查询 MTool 归档清单） ----------
function renderArchiveCheck() {
  const loading = byId('archive-check-loading');
  if (!loading) return;
  loading.hidden = !model.archiveCheckLoading;
  byId('archive-check-error').hidden = !model.archiveCheckError;
  if (model.archiveCheckError) byId('archive-check-error-message').textContent = model.archiveCheckError;
  const result = model.archiveCheckResult;
  const matches = asList(result?.matches);
  const summary = byId('archive-check-summary');
  summary.hidden = !result;
  byId('archive-check-table-wrap').hidden = !result || matches.length === 0;
  byId('archive-check-empty').hidden = !result || matches.length > 0;
  if (result) {
    summary.textContent = `查询「${display(result.query, '未记录')}」：命中 ${count(matches.length)} 条${result.matchedAtLeastLimit ? '（已达显示上限，仅展示前 20 条）' : ''}。只读查询，不写入、不移动任何文件。`;
    byId('archive-check-empty-query').textContent = display(result.query, '');
  }
  byId('archive-check-rows').replaceChildren(...matches.map((match) => {
    const tr = el('tr');
    tr.dataset.diskExists = String(Boolean(match.diskExists));
    const title = el('td');
    title.append(el('strong', '', display(match.title, '未命名作品')));
    if (match.titleCn) title.append(el('small', '', match.titleCn));
    const dir = el('td');
    dir.append(el('bdi', 'path', display(match.dir, '—')));
    const disk = el('td');
    disk.append(el('span', match.diskExists ? 'badge accepted' : 'badge role-offline',
      match.diskExists ? '磁盘存在' : '磁盘不存在'));
    tr.append(title, dir, el('td', '', display(match.cat, '—')), disk);
    return tr;
  }));
  updateFeatureControls();
}

async function runArchiveCheck() {
  if (model.archiveCheckLoading) return;
  const input = byId('archive-check-query');
  const query = input.value.trim();
  model.archiveCheckQuery = input.value;
  if (!query) {
    model.archiveCheckResult = null;
    model.archiveCheckError = '请输入要查询的标题或目录关键词。';
    renderArchiveCheck();
    return;
  }
  model.archiveCheckLoading = true;
  model.archiveCheckError = null;
  renderArchiveCheck();
  try {
    const data = await request(`/api/archive-check?query=${encodeURIComponent(query)}`);
    if (!data || typeof data !== 'object' || !Array.isArray(data.matches)) {
      throw new RequestError('归档查重返回的数据结构不完整。', 0);
    }
    model.archiveCheckResult = data;
    clearNotice();
  } catch (error) {
    model.archiveCheckResult = null;
    model.archiveCheckError = error.message;
    if (!error.status || error.status === 403 || error.status >= 500) model.stale = true;
  } finally {
    model.archiveCheckLoading = false;
    renderArchiveCheck();
  }
}

for (const node of document.querySelectorAll('[data-view], [data-goto-view]')) {
  node.addEventListener('click', (event) => {
    if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    if (node.matches('a')) event.preventDefault();
    setView(node.dataset.view ?? node.dataset.gotoView);
  });
}
const restoreLocationView = () => {
  if (location.hash === '#main') return;
  const view = viewFromLocation();
  if (view !== model.view) setView(view, true, false);
};
window.addEventListener('popstate', restoreLocationView);
window.addEventListener('hashchange', restoreLocationView);
for (const button of document.querySelectorAll('[data-home-scope]')) {
  button.addEventListener('click', () => {
    if (model.homeScope === button.dataset.homeScope) return;
    model.homeScope = button.dataset.homeScope;
    model.homePage = 0;
    renderHome();
  });
}
byId('home-sort').addEventListener('change', () => renderHome({ keepSelection: true }));
for (const view of ['home', 'library']) {
  byId(view + '-sort-direction').addEventListener('click', (event) => {
    const direction = event.target.closest('button')?.dataset.direction;
    const mode = byId(view + '-sort').value;
    if (!direction || ['manual', 'random'].includes(mode)) return;
    browseSortPreference[view + ':' + mode] = direction;
    try { localStorage.setItem(browseStorageKey, JSON.stringify(browseSortPreference)); } catch { /* session only */ }
    if (view === 'home') renderHome({ keepSelection: true });
    else renderLibrary({ keepCoverPosition: true });
  });
}
byId('favorite-picker').addEventListener('close', () => {
  const source = favoritePicker?.focus;
  favoritePicker = null;
  favoriteFocus(source, activeFavoriteFolderButton());
});
byId('favorite-folder-cancel').addEventListener('click', () => byId('favorite-folder-editor').close());
byId('favorite-folder-form').addEventListener('submit', (event) => {
  event.preventDefault();
  if (!canWrite()) return;
  const name = byId('favorite-folder-name').value.trim();
  if (!name) { favoriteNotice('error', '请输入收藏夹名称。'); return; }
  const folder = editingFavoriteFolder;
  const payload = folder ? { action: 'rename', folderId: folder.id, name } : { action: 'create', name };
  void saveFavorite('/api/favorite-folders', payload, folder ? '已重命名收藏夹' : '已新建收藏夹', {
    onSaved: ({ folderId }) => {
      activeFavoriteFolder = folderId;
      model.homePage = 0;
      byId('favorite-folder-editor').close();
    },
    fallback: () => byId('favorite-folder-editor').open ? byId('favorite-folder-name') : activeFavoriteFolderButton()
  });
});
wirePager('home', renderHome, () => {
  const selected = byId('home-wall').querySelector('.home-cover-tile[aria-pressed="true"]');
  selected?.focus({ preventScroll: true });
  selected?.scrollIntoView({ block: 'nearest' });
});
const coverGridObserver = new ResizeObserver(() => {
  if (!model.state) return;
  if (model.view === 'home' && homeGridColumns() !== homeColumns) renderHome({ keepSelection: true });
  if (model.view === 'library' && byId('library-layout').value === 'coverwall' &&
      gridColumnCount(byId('library-works'), libraryCoverColumns) !== libraryCoverColumns) renderLibrary({ keepCoverPosition: true });
});
coverGridObserver.observe(byId('home-wall'));
coverGridObserver.observe(byId('library-works'));
byId('refresh').addEventListener('click', () => refresh(true));
for (const [prefix, rerender, filterIds] of [
  ['review', renderReview, REVIEW_FILTERS],
  ['mtool', renderMtool, ['mtool-query', 'mtool-status']],
  ['library', renderLibrary, ['library-category', 'library-status', 'library-layout', 'library-pinyin', 'library-romaji',
    'library-cover-only', 'library-release-status', 'library-content-type', 'library-root', 'library-tag', 'library-engine', 'library-circle', 'library-year', 'library-sort']]
]) {
  const pageKey = `${prefix}Page`;
  for (const id of filterIds) {
    byId(id).addEventListener(id.endsWith('query') ? 'input' : 'change', () => {
      model[pageKey] = 0;
      rerender();
    });
  }
  wirePager(prefix, rerender);
}
byId('review-reset').addEventListener('click', () => {
  resetReviewFilters();
  renderReview();
  byId('review-query').focus();
});
byId('review-batch-action').addEventListener('change', updateReviewBatchControls);
byId('review-batch-clear').addEventListener('click', () => {
  model.reviewSelection.clear();
  updateReviewBatchControls();
});
byId('review-batch-form').addEventListener('submit', (event) => {
  event.preventDefault();
  previewReviewBatch();
});
const reviewBatchDialog = byId('review-batch-dialog');
byId('review-batch-close').addEventListener('click', () => reviewBatchDialog.close());
reviewBatchDialog.addEventListener('close', () => {
  if (!reviewBatchDialog.open) model.reviewPreview = null;
  updateReviewBatchControls();
});
byId('review-batch-commit-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const batch = model.reviewPreview;
  if (!canWrite() || !batch?.receipt || !reviewBatchDialog.open ||
      !duplicateChoicesReady(batch.duplicateRows, batch.choices, (row) => row.id)) return;
  const { ids, action, receipt, duplicateRows, choices } = batch;
  const duplicateDecisions = duplicateRows.map(({ id, reviewKey }) => ({ id, choice: choices.get(id), reviewKey }));
  const skipped = action === 'skip' ? ids.length : duplicateDecisions.filter(({ choice }) => choice === 'skip').length;
  const success = skipped === ids.length ? `已批量跳过 ${count(skipped)} 条。`
    : `已批量入库 ${count(ids.length - skipped)} 条${skipped ? `，跳过 ${count(skipped)} 条` : ''}。`;
  model.reviewPreview = null;
  reviewBatchDialog.close();
  let duplicateChanged = false;
  await mutate('/api/review-batch/commit', { ids, action, receipt, ...(duplicateDecisions.length && { duplicateDecisions }) }, success, {
    onSaved: () => {
      for (const id of ids) {
        model.reviewDrafts.delete(id);
        model.reviewSelection.delete(id);
      }
      byId('review-batch-action').value = '';
    },
    onError: (error) => {
      duplicateChanged = supportsImportDuplicateReview() && error.status === 409 &&
        ['BATCH_STALE', 'DUPLICATE_REVIEW_REQUIRED'].includes(error.code);
      return duplicateChanged;
    }
  });
  if (duplicateChanged) await previewReviewBatch(true);
});
const candidateDuplicateDialog = byId('review-duplicate-dialog');
byId('review-duplicate-cancel').addEventListener('click', () => candidateDuplicateDialog.close());
candidateDuplicateDialog.addEventListener('close', () => {
  if (!candidateDuplicateDialog.open) model.candidateDuplicateReview = null;
});
for (const [id, skip] of [['review-duplicate-skip', true], ['review-duplicate-import', false]]) {
  byId(id).addEventListener('click', () => {
    const review = model.candidateDuplicateReview;
    if (!canWrite() || !candidateDuplicateDialog.open || !review) return;
    const { item, payload, preview } = review;
    if (!skip && (preview.pathConflict || (needsDuplicateChoice(preview) && !preview.reviewKey))) return;
    model.candidateDuplicateReview = null;
    candidateDuplicateDialog.close();
    void submitReview(item, skip ? { id: item.id, action: 'skip' }
      : { ...payload, ...(preview.reviewKey && { duplicateReviewKey: preview.reviewKey }) });
  });
}
const globalQuery = byId('global-query');
byId('release-version').addEventListener('change', () => {
  setReleaseFeedback('');
  renderReleaseDetails();
  const item = currentReleaseItem();
  if (item) recordRecent(item);
});
byId('work-name-form').addEventListener('submit', (event) => {
  event.preventDefault();
  if (!canWrite() || !byId('release-dialog').open) return;
  const item = currentReleaseItem();
  if (!item) return;
  const input = byId('work-name-input');
  const displayName = input.value.trim();
  input.setCustomValidity('');
  if (!displayName) {
    input.setCustomValidity('请输入 1–200 个字符的显示名。');
    input.reportValidity();
    return;
  }
  if (displayName === item.displayName) {
    setReleaseFeedback('success', '显示名没有变化。');
    return;
  }
  mutate('/api/work-name', { workId: item.workId, displayName }, '显示名已保存。', {
    onSaved: () => {
      if (!byId('release-dialog').open) return;
      refreshReleaseDetailItems();
      renderReleaseDetails();
      setReleaseFeedback('success', '显示名已保存。');
    }
  });
});
byId('release-status-form').addEventListener('submit', (event) => {
  event.preventDefault();
  if (!canWrite() || !byId('release-dialog').open) return;
  const item = currentReleaseItem();
  if (!item) return;
  const status = byId('release-status-select').value;
  if (!RELEASE_STATUS_LABEL.has(status)) {
    setReleaseFeedback('error', '请选择有效的版本状态。');
    return;
  }
  if (item.status === status) {
    setReleaseFeedback('success', '版本状态没有变化。');
    return;
  }
  mutate('/api/release-status', { releaseId: item.id, status }, '版本状态已保存。', {
    onSaved: () => {
      if (!byId('release-dialog').open) return;
      refreshReleaseDetailItems();
      renderReleaseDetails();
      setReleaseFeedback('success', '版本状态已保存。');
    }
  });
});
byId('health-refresh').addEventListener('click', () => loadHealth());
byId('health-retry').addEventListener('click', () => loadHealth());
byId('health-severity').addEventListener('change', renderHealth);
byId('search-history-clear').addEventListener('click', () => {
  writeStoredList(SEARCH_HISTORY_KEY, []);
  renderSearchHistory();
  byId('global-query').focus();
});
function submitLibrarySearch() {
  if (!model.state) return;
  model.libraryPage = 0;
  if (model.view === 'home') {
    model.homePage = 0;
    renderHome();
  } else {
    if (model.view !== 'library') setView('library', false);
    renderLibrary();
  }
  renderSearchHistory();
  scheduleSearchHistory(globalQuery.value);
}
globalQuery.addEventListener('input', (event) => { if (!event.isComposing) submitLibrarySearch(); });
globalQuery.addEventListener('compositionend', submitLibrarySearch);
globalQuery.addEventListener('focus', renderSearchHistory);
globalQuery.addEventListener('blur', () => setTimeout(renderSearchHistory, 120));
document.addEventListener('keydown', (event) => {
  if (event.isComposing || document.querySelector('dialog[open]')) return;
  if ((event.ctrlKey || event.metaKey) && ['k', 'f'].includes(event.key.toLowerCase()) && !event.altKey) {
    event.preventDefault();
    globalQuery.focus();
    globalQuery.select();
  }
});
globalQuery.addEventListener('keydown', (event) => {
  if (event.isComposing || !model.state || !['ArrowUp', 'ArrowDown', 'Enter'].includes(event.key)) return;
  if (model.view === 'home') {
    const tile = byId('home-wall').querySelector('.home-cover-tile[aria-pressed="true"]');
    if (!tile || event.key === 'ArrowUp') return;
    event.preventDefault();
    tile.focus({ preventScroll: true });
    tile.scrollIntoView({ block: 'nearest' });
    if (event.key === 'Enter') tile.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', cancelable: true }));
    return;
  }
  if (model.view !== 'library') submitLibrarySearch();
  const results = model.keyboardItems ?? [];
  if (!results.length) return;
  event.preventDefault();
  if (event.key === 'Enter') {
    showReleaseDetails(results[Math.max(0, model.keyboardResult)]);
    return;
  }
  const step = event.key === 'ArrowDown' ? 1 : -1;
  model.keyboardResult = Math.max(0, Math.min(results.length - 1, model.keyboardResult + step));
  const rows = byId('library-layout').value === 'works' ? byId('library-works').children : byId('library-rows').children;
  for (const row of rows) row.toggleAttribute('data-active', row === rows[model.keyboardResult]);
  rows[model.keyboardResult]?.scrollIntoView({ block: 'nearest' });
});
fetch('/pinyin-initials.json').then((response) => {
  if (!response.ok) throw new Error('拼音数据加载失败');
  return response.json();
}).then((dictionary) => {
  model.dictionary = dictionary;
  rebuildLibraryIndex();
  if (model.state) {
    if (model.view === 'home' && searchWords(globalQuery.value).length) renderHome();
    renderLibrary();
  }
}).catch(() => {
  const toggle = byId('library-pinyin');
  toggle.checked = false;
  toggle.disabled = true;
  toggle.parentElement.querySelector('span').textContent = '拼音索引不可用';
});
byId('library-empty-action').addEventListener('click', () => {
  if (model.state.releases.length) resetLibraryFilters();
  else setView('review');
});
byId('library-check-page').addEventListener('change', (event) => {
  for (const item of model.libraryOnPage) {
    if (event.target.checked) model.librarySelection.add(item.id);
    else model.librarySelection.delete(item.id);
  }
  updateBatchControls();
});
byId('batch-clear').addEventListener('click', () => {
  model.librarySelection.clear();
  updateBatchControls();
});
byId('batch-status').addEventListener('change', updateBatchControls);
byId('batch-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const status = byId('batch-status');
  const ids = [...model.librarySelection];
  if (!canWrite() || !ids.length || !status.value) return;
  const tsId = assignment(status.value);
  const label = status.selectedOptions[0].textContent;
  openDecision({
    title: '批量修改翻译状态？', text: `将为已勾选的 ${count(ids.length)} 条已入库记录设置「${label}」。`, label: '确认应用',
    onConfirm: () => mutate('/api/translation', { ids, tsId }, `已更新 ${count(ids.length)} 条记录的翻译状态。`, {
      onSaved: () => {
        for (const id of ids) model.librarySelection.delete(id);
        status.value = '';
      }
    })
  });
});
byId('batch-tag').addEventListener('input', updateBatchControls);
byId('batch-tag').addEventListener('keydown', (event) => {
  if (event.isComposing || event.key !== 'Enter') return;
  event.preventDefault();
  submitBatchTags('add');
});
byId('batch-tag-add').addEventListener('click', () => submitBatchTags('add'));
byId('batch-tag-remove').addEventListener('click', () => submitBatchTags('remove'));
byId('stats-refresh').addEventListener('click', () => loadStats());
byId('stats-retry').addEventListener('click', () => loadStats());
byId('tag-label').addEventListener('input', () => byId('tag-label').setCustomValidity(''));
byId('tag-cancel').addEventListener('click', () => resetTagEditor());
byId('tag-seed-builtin').addEventListener('click', () => {
  if (!canWrite()) return;
  openDecision({
    title: '补充内置标签？',
    text: '只新增缺失的内置标签（NTR/纯爱/后宫/动态CG/配音/调教/异种）。同名自定义标签保持原样，不删除任何标签或作品关联。',
    label: '确认补充',
    onConfirm: () => mutate('/api/tags/seed-builtin', { confirm: true }, '内置标签已补齐。'),
  });
});
byId('tag-form').addEventListener('submit', (event) => {
  event.preventDefault();
  if (!canWrite()) return;
  const input = byId('tag-label');
  const label = input.value.trim();
  if (!label) {
    input.setCustomValidity('请输入 1–40 个字符的标签名。');
    input.reportValidity();
    return;
  }
  const editing = model.tagId != null;
  if (editing) {
    const current = model.state.tags.find((tag) => tag.id === model.tagId);
    if (current && current.label === label) {
      showNotice('success', '标签名没有变化。');
      return;
    }
  }
  const payload = { action: 'save', ...(editing ? { id: model.tagId } : {}), label, kind: byId('tag-kind').value };
  mutate('/api/tags', payload, editing ? '标签已改名。' : '标签已创建。', {
    onSaved: () => resetTagEditor()
  });
});
byId('root-label').addEventListener('input', () => byId('root-label').setCustomValidity(''));
byId('root-path').addEventListener('input', () => byId('root-path').setCustomValidity(''));
byId('root-cancel').addEventListener('click', () => resetRootEditor());
byId('root-browse').addEventListener('click', async () => {
  if (!canWrite() || model.rootId != null || model.state.capabilities.folderPicker !== true) return;
  setBusy(true);
  try {
    const data = await request('/api/folder-picker', { purpose: 'library-root' });
    if (data.path && model.rootId == null) {
      const path = byId('root-path');
      path.value = data.path;
      path.setCustomValidity('');
      const label = byId('root-label');
      if (!label.value.trim()) label.value = (data.path.split(/[\\/]/u).filter(Boolean).at(-1) ?? data.path).slice(0, 60);
      label.setCustomValidity('');
      byId('root-edit-note').textContent = '已选择目录。请核对库根名称后点击「保存库根」。';
    }
  } catch (error) { showNotice('error', error.message); }
  finally { setBusy(false); }
});
byId('root-form').addEventListener('submit', (event) => {
  event.preventDefault();
  if (!canWrite()) return;
  const labelInput = byId('root-label');
  const pathInput = byId('root-path');
  const label = labelInput.value.trim();
  const path = pathInput.value.trim();
  if (!label) {
    labelInput.setCustomValidity('请输入 1–60 个字符的库根名称。');
    labelInput.reportValidity();
    return;
  }
  if (model.rootId == null) {
    if (!/^[a-zA-Z]:[\\/]/.test(path) || /[<>"|?*\x00-\x1f]/.test(path)) {
      pathInput.setCustomValidity('请输入盘符绝对路径，例如 E:\\Games。');
      pathInput.reportValidity();
      return;
    }
    mutate('/api/library-root', { action: 'save', label, path }, '库根已创建。', {
      onSaved: () => resetRootEditor()
    });
    return;
  }
  mutate('/api/library-root', { action: 'save', id: model.rootId, label }, '库根名称已保存。', {
    onSaved: () => resetRootEditor()
  });
});
byId('backup-run').addEventListener('click', () => runBackup());
byId('save-conflicts-check').addEventListener('click', async () => {
  if (!model.state) return;
  const box = byId('save-conflicts-result');
  box.hidden = false;
  box.textContent = '正在检查存档仓库冲突…';
  try {
    const report = await request('/api/save/conflicts');
    const c = report.counts;
    box.textContent = `有快照版本 ${c.releases}：一致 ${c.ok}、冲突 ${c.conflict}、本地缺失 ${c['local-missing']}、仓库不完整 ${c['vault-incomplete']}、读取失败 ${c.error}。冲突可在版本详情里选择覆盖/保留本地。`;
    if (c.conflict || c['vault-incomplete'] || c.error) box.dataset.kind = 'warning';
    else box.dataset.kind = 'success';
  } catch (error) {
    box.dataset.kind = 'error';
    box.textContent = `存档冲突检查失败：${error.message}`;
  }
});
byId('data-quality-check').addEventListener('click', async () => {
  if (!model.state) return;
  const box = byId('data-quality-result');
  box.hidden = false;
  box.textContent = '正在检查数据质量…';
  try {
    const report = await request('/api/data-quality');
    const c = report.counts;
    box.textContent = `作品 ${c.works} / 版本 ${c.releases}：空作品 ${c.emptyWorks}、重名 ${c.duplicateNames} 组、无标签 ${c.untaggedWorks}。只读统计，不会删除或合并任何数据。`;
    box.dataset.kind = c.emptyWorks || c.duplicateNames ? 'warning' : 'success';
  } catch (error) {
    box.dataset.kind = 'error';
    box.textContent = `数据质量检查失败：${error.message}`;
  }
});
byId('new-option').addEventListener('click', () => loadOptionEditor(null, true));
byId('option-label').addEventListener('input', () => byId('option-label').setCustomValidity(''));
byId('option-sort').addEventListener('input', () => byId('option-sort').setCustomValidity(''));
byId('option-form').addEventListener('submit', (event) => {
  event.preventDefault();
  if (!canWrite()) return;
  const id = model.optionId;
  const input = byId('option-label');
  const sortInput = byId('option-sort');
  const label = input.value.trim();
  const sort = sortInput.valueAsNumber;
  if (!label) {
    input.setCustomValidity('请输入非空白的状态名称。');
    input.reportValidity();
    return;
  }
  if (!Number.isSafeInteger(sort)) {
    sortInput.setCustomValidity('排序值必须为整数。');
    sortInput.reportValidity();
    return;
  }
  const visible = byId('option-visible').checked;
  const payload = { action: 'save', ...(id == null ? {} : { id }), label, sort, visible };
  mutate('/api/options', payload, id == null ? '状态选项已创建。' : '状态选项已保存。', {
    onSaved: (response) => {
      if (model.optionId !== id) return;
      const saved = model.state.options.find((option) => option.id === (id ?? response.id)) ??
        (id == null ? model.state.options.find((option) => option.label === label) : undefined);
      loadOptionEditor(saved?.id ?? null);
    }
  });
});
byId('option-delete').addEventListener('click', () => {
  if (!canWrite()) return;
  const option = model.state.options.find((item) => item.id === model.optionId);
  if (!option) return;
  const uses = model.state.releases.filter((item) => item.tsId === option.id).length;
  openDecision({
    title: '删除翻译状态选项？',
    text: `将永久删除「${option.label}」（当前有 ${count(uses)} 条已入库记录使用）。请选择将已有标记清空，或改为另一项可见状态。`,
    label: '确认删除', danger: true, entries: assignmentOptions(option.id),
    onConfirm: (value) => mutate('/api/options', { action: 'delete', id: option.id, replacementId: assignment(value) }, '状态选项已删除。', {
      onSaved: () => { if (model.optionId === option.id) loadOptionEditor(null); }
    })
  });
});
byId('dup-refresh').addEventListener('click', loadDuplicates);
byId('duplicate-keep-form').addEventListener('submit', previewDuplicateKeep);
byId('duplicate-keep-cancel').addEventListener('click', () => {
  duplicateKeepSession = null;
  byId('duplicate-keep-dialog').close();
});
byId('duplicate-keep-dialog').addEventListener('cancel', (event) => {
  if (duplicateKeepSession?.pending === 'commit') event.preventDefault();
  else duplicateKeepSession = null;
});
byId('duplicate-keep-back').addEventListener('click', () => {
  if (!duplicateKeepSession || duplicateKeepSession.pending) return;
  duplicateKeepSession.preview = null;
  byId('duplicate-keep-feedback').textContent = '';
  renderDuplicateKeepControls();
  byId('duplicate-keep-options').querySelector(':checked')?.focus();
});
byId('duplicate-keep-commit').addEventListener('click', commitDuplicateKeep);
byId('decision-cancel').addEventListener('click', () => byId('decision-dialog').close());
byId('auto-match-refresh')?.addEventListener('click', () => loadAutoMatchReport());
byId('launch-check-run')?.addEventListener('click', () => runLaunchCheck());
const releaseDialog = byId('release-dialog');
function isReleaseBackdrop(event) {
  if (event.target !== releaseDialog) return false;
  const { left, right, top, bottom } = releaseDialog.getBoundingClientRect();
  return event.clientX < left || event.clientX >= right || event.clientY < top || event.clientY >= bottom;
}
let pressedReleaseBackdrop = false;
releaseDialog?.addEventListener('pointerdown', (event) => {
  pressedReleaseBackdrop = event.button === 0 && isReleaseBackdrop(event);
});
releaseDialog?.addEventListener('pointercancel', () => { pressedReleaseBackdrop = false; });
releaseDialog?.addEventListener('click', (event) => {
  // A drag from selectable text to the backdrop can also target the dialog on click.
  if (pressedReleaseBackdrop && isReleaseBackdrop(event)) releaseDialog.close();
  pressedReleaseBackdrop = false;
});
byId('import-preview').addEventListener('click', () => runDirectImport(false));
byId('import-execute').addEventListener('click', () => confirmDirectImport());
byId('import-cancel').addEventListener('click', () => {
  invalidateDirectImportPreview('已取消导入，没有写入或复制任何目录。');
  byId('import-preview').focus();
});
for (const id of ['import-root', 'import-type', 'import-move', 'import-paths']) {
  byId(id).addEventListener(id === 'import-paths' ? 'input' : 'change', () => {
    if (id === 'import-paths') renderImportFolders();
    if (model.importPreview && model.importPreview.signature !== directImportSignature()) invalidateDirectImportPreview();
    updateDirectImportControls();
  });
}
byId('import-browse').addEventListener('click', () => browseImportFolder());
byId('import-metadata-refresh').addEventListener('click', () => loadImportMetadataQueue(model.importQueueBefore));
byId('import-metadata-latest').addEventListener('click', () => loadImportMetadataQueue(null));
byId('import-metadata-more').addEventListener('click', (event) => loadImportMetadataQueue(Number(event.currentTarget.dataset.before)));
byId('export-preview')?.addEventListener('click', () => runExportGames(false));
byId('export-query')?.addEventListener('input', () => renderExportOptions());
byId('export-execute')?.addEventListener('click', () => confirmExportGames());
byId('export-browse')?.addEventListener('click', () => browseExportDestination());
selectValues(byId('draft-type'), CONTENT_TYPE_OPTIONS, '', '');
byId('draft-form')?.addEventListener('submit', (event) => {
  event.preventDefault();
  if (!canWrite()) return;
  const title = byId('draft-title').value.trim();
  if (!title) return;
  setBusy(true);
  request('/api/archive-drafts/create', {
    title, localPath: byId('draft-path').value.trim(), sourceUrl: byId('draft-url').value.trim(),
    contentType: byId('draft-type').value,
  }).then(() => {
    byId('draft-title').value = '';
    byId('draft-path').value = '';
    byId('draft-url').value = '';
    model.draftsLoaded = false;
    return loadDrafts();
  }).catch((error) => showNotice('error', error.message)).finally(() => setBusy(false));
});
for (const [prefix, kind, label] of [['series', 'series', '系列'], ['collection', 'collections', '合集']]) {
  byId(`${prefix}-create`).classList.add('group-control');
  byId(`${prefix}-form`).addEventListener('submit', (event) => {
    event.preventDefault();
    const input = byId(`${prefix}-name`);
    const name = input.value.trim();
    if (!name) { showNotice('error', `请填写${label}名称。`); return; }
    mutate(`/api/${kind}`, { name }, `已创建${label}。`, { onSaved: () => { input.value = ''; } });
  });
}
for (const button of document.querySelectorAll('[data-close-group-dialog]')) {
  button.addEventListener('click', () => byId(button.dataset.closeGroupDialog).close());
}
byId('series-chapters-query').addEventListener('input', renderSeriesChapters);
byId('group-member-query').addEventListener('input', renderGroupMemberPicker);
byId('group-member-work').addEventListener('change', syncGroupMemberSubmit);
byId('group-editor-form').addEventListener('submit', (event) => {
  event.preventDefault();
  if (!canWrite() || !model.groupEditor) return;
  const { kind, entry } = model.groupEditor;
  const name = byId('group-editor-name').value.trim();
  const about = byId('group-editor-about').value;
  if (!name) { groupFormError('group-editor-error', '名称不能为空。'); return; }
  const payload = kind === 'series'
    ? { seriesId: entry.id, name, titleJp: byId('group-editor-jp').value, note: about }
    : { collectionId: entry.id, name, description: about };
  groupFormError('group-editor-error');
  updateGroup(`/api/${kind}/update`, payload, '资料已保存。', 'group-editor-dialog', 'group-editor-error');
});
byId('group-member-form').addEventListener('submit', (event) => {
  event.preventDefault();
  if (!canWrite() || !model.groupMember) return;
  const { kind, entry } = model.groupMember;
  const workId = Number(byId('group-member-work').value);
  if (!workId) return;
  groupFormError('group-member-error');
  if (kind !== 'series') {
    updateGroup('/api/collections/work/add', { collectionId: entry.id, workId }, '已加入合集。', 'group-member-dialog', 'group-member-error');
    return;
  }
  const previous = model.releasesByWork.get(workId)?.[0]?.seriesId ?? null;
  const chapterNo = byId('group-member-no').value;
  const chapterLabel = byId('group-member-label').value;
  const add = () => updateGroup('/api/series/assign', {
    workId, seriesId: entry.id, expectedSeriesId: previous,
    chapterNo: chapterNo === '' ? null : Number(chapterNo), chapterLabel,
  }, '已加入系列。', 'group-member-dialog', 'group-member-error');
  if (previous != null && previous !== entry.id) {
    const current = model.series.find((series) => series.id === previous);
    openDecision({ title: '将游戏移到另一个系列？',
      text: `一个作品只能属于一个系列。确认后会从「${current?.name ?? `系列 #${previous}`}」移到「${entry.name}」，不会改动游戏文件。`,
      label: '确认移动', onConfirm: add });
  } else add();
});
byId('match-query')?.addEventListener('input', () => { model.matchPage = 0; renderMatch(); });
byId('match-status')?.addEventListener('change', () => { model.matchPage = 0; renderMatch(); });
byId('match-reload')?.addEventListener('click', () => { model.matchLoaded = false; loadMatchWorkbench(); });
wirePager('match', renderMatch);
byId('auto-match-start')?.addEventListener('click', () => {
  mutate('/api/dlsite/auto-match/start', { confirm: true }, '批量自动匹配已启动，可稍后刷新报告。', {
    onSaved: () => setTimeout(() => loadAutoMatchReport(), 800),
  });
});
for (const button of document.querySelectorAll('.library-view-tabs [data-layout]')) {
  button.addEventListener('click', () => {
    const select = byId('library-layout');
    if (!select || select.value === button.dataset.layout) return;
    select.value = button.dataset.layout;
    select.dispatchEvent(new Event('change', { bubbles: true }));
    syncLibraryViewTabs();
  });
}
byId('cover-lightbox-close').addEventListener('click', () => byId('cover-lightbox').close());
byId('cover-lightbox').addEventListener('click', (event) => {
  if (event.target === byId('cover-lightbox')) byId('cover-lightbox').close();
});
byId('decision-replacement').addEventListener('change', (event) => { byId('decision-confirm').disabled = !event.target.value; });
byId('decision-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const replacement = byId('decision-replacement');
  if (!model.decision || !canWrite() || (!replacement.disabled && !replacement.value)) return;
  const confirm = model.decision;
  model.decision = null;
  byId('decision-dialog').close();
  confirm(replacement.value);
});

byId('trash-reload').addEventListener('click', () => loadTrash());
byId('trash-retry').addEventListener('click', () => loadTrash());
byId('trash-age-dismiss').addEventListener('click', dismissTrashAgeWarning);
byId('trash-empty-all').addEventListener('click', confirmEmptyAllTrash);
byId('rename-reload').addEventListener('click', () => loadRenamePlan());
byId('rename-retry').addEventListener('click', () => loadRenamePlan());
byId('rename-preview').addEventListener('click', () => previewRenamePlan());
byId('rename-execute').addEventListener('click', () => executeRenameConfirmed());
byId('rename-check-page').addEventListener('change', (event) => {
  for (const entry of asList(model.renamePlan?.entries)) {
    if (event.target.checked) model.renameSelection.add(entry.releaseId);
    else model.renameSelection.delete(entry.releaseId);
  }
  renderRename();
});
byId('migrations-reload').addEventListener('click', () => loadMigrations());
byId('flatten-plan').addEventListener('click', () => loadFlattenPlan());
byId('flatten-preview').addEventListener('click', () => previewFlatten());
byId('flatten-execute').addEventListener('click', () => executeFlattenConfirmed());
byId('flatten-target').addEventListener('input', () => {
  if (model.flattenPlan && byId('flatten-target').value.trim() !== model.flattenPlan.targetRoot) {
    model.flattenPreview = null;
    byId('flatten-preview-report').hidden = true;
    renderFlatten();
  }
});
byId('reports-reload').addEventListener('click', () => loadReports());
byId('reports-retry').addEventListener('click', () => loadReports());
byId('archive-reload').addEventListener('click', () => loadArchiveStatus());
byId('archive-retry').addEventListener('click', () => loadArchiveStatus());
byId('archive-unavailable-retry').addEventListener('click', () => loadArchiveStatus());
byId('archive-detail').addEventListener('click', () => loadArchiveDetail());
byId('root-repair-root').addEventListener('change', (event) => {
  model.rootRepairRootId = Number(event.target.value);
  invalidateRootRepairPlan();
});
byId('root-repair-path').addEventListener('input', (event) => {
  model.rootRepairPath = event.target.value;
  invalidateRootRepairPlan();
});
byId('root-repair-preview').addEventListener('click', () => previewRootRepair());
byId('root-repair-execute').addEventListener('click', () => confirmRootRepair());
byId('cover-migration-plan').addEventListener('click', () => loadCoverMigrationPlan());
byId('cover-migration-execute').addEventListener('click', () => confirmCoverMigration());
byId('trash-reconcile-run').addEventListener('click', () => loadTrashReconcile());
byId('archive-check-form').addEventListener('submit', (event) => {
  event.preventDefault();
  runArchiveCheck();
});
byId('archive-check-query').addEventListener('input', () => updateFeatureControls());

setView(viewFromLocation(), false, false);
void refresh().then(() => { if (model.state && !model.stale) openLinkedImportMetadata(); });
