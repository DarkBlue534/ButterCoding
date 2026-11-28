const $ = id => document.getElementById(id);
const offline = globalThis.__METADATA_BATCH_OFFLINE__ ?? null;
const readOnly = offline?.readOnly === true;
const missingCover = readOnly && offline.scope === 'missing-cover';
const PAGE_SIZE = 12;
const CHUNK_SIZE = 20;
const FIELD_LABELS = new Map([
  ['cover', '封面'], ['tags', '标签'], ['description', '中文简介'], ['titleJp', '日文原名'],
  ['titleZh', '中文名'], ['maker', '制作方'], ['releaseDate', '发售日'], ['aliases', '别名'], ['displayName', '显示名'],
]);
const STATUSES = new Map([
  ['ready', ['待审核', 'good', '可展开并核对来源候选。']],
  ['no-match', ['未找到候选', '', '采集没有找到匹配的候选。']],
  ['no-title', ['无可信标题', '', '未取得可信的包内标题或可用编号，请返回游戏库手动查找。']],
  ['error', ['采集失败', 'danger', '该作品的资料采集失败；未修改库内资料。']],
  ['pending', ['待采集', 'warn', '暂未取得候选；可刷新批次查看进度。']],
  ['stale', ['已过期', 'warn', '作品资料或版本已变化，不能应用旧候选。']],
  ['locked', ['已锁定', 'warn', '该作品已锁定，可以预览但不能应用。']],
  ['applied', ['已应用', 'good', '该作品在本批次已应用。']],
]);
const SOURCES = new Map([['dlsite', 'DLsite'], ['steam', 'Steam'], ['vndb', 'VNDB'], ['bangumi', 'Bangumi'], ['brave', '网页索引']]);
const MATCHES = new Map([['id', '番号匹配'], ['exact', '标题吻合'], ['related', '可能相关'], ['clue', '仅线索']]);
const DLSITE_SECTIONS = new Set(['maniax', 'pro', 'home', 'soft', 'girls', 'girls-pro', 'bl', 'comipo', 'books']);
const list = value => Array.isArray(value) ? value : [];
const str = value => typeof value === 'string' ? value : (typeof value === 'number' ? String(value) : '');
const shown = (value, fallback = '—') => str(value).trim() || fallback;
const keyOf = item => str(item.workId);
const candidateKey = candidate => JSON.stringify([candidate.source, candidate.id]);
const sameCandidate = (selected, candidate) => Boolean(selected && (readOnly
  ? selected.candidate === candidate : candidateKey(selected.candidate) === candidateKey(candidate)));
const fieldsText = fields => fields.map(field => FIELD_LABELS.get(field)).filter(Boolean).join('、');
const workName = item => shown(item.displayName, `作品 #${keyOf(item)}`);
const candidateName = c => shown(c.titleZh, shown(c.titleJp, shown(c.title, shown(c.id, '未命名候选'))));
const coverSources = new Set(['dlsite', 'steam', 'vndb', 'bangumi']);
const state = {
  batch: null, items: [], selection: new Map(), touched: new Set(), outcomes: new Map(), unknown: new Set(),
  opened: new Set(), page: 0, filtered: [], loading: false, applying: false, counter: 0, confirmation: null,
};
const rendered = new Map();

function node(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

function httpsUrl(value) {
  if (typeof value !== 'string' || value.length > 2000) return null;
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password && !url.port) return url;
  } catch { /* not an absolute URL */ }
  return null;
}

// Only allow links to verified, matching official catalogue entries. Rebuild URLs to drop arbitrary query strings/fragments.
function catalogueHref(c) {
  if (c.verified !== true) return null;
  const url = httpsUrl(c.url);
  if (!url) return null;
  const id = str(c.id);
  if (c.source === 'dlsite' && /^(?:RJ|VJ)\d{6,8}$/i.test(id) && ['dlsite.com', 'www.dlsite.com'].includes(url.hostname)) {
    const hit = /^\/([a-z0-9-]+)(?:\/(?:touch|smart))?\/work\/=\/product_id\/((?:RJ|VJ)\d{6,8})(?:\.html)?\/?$/i.exec(url.pathname);
    const section = hit?.[1].toLowerCase();
    if (DLSITE_SECTIONS.has(section) && hit[2].toUpperCase() === id.toUpperCase()) {
      return `https://www.dlsite.com/${section}/work/=/product_id/${id.toUpperCase()}.html`;
    }
  }
  if (c.source === 'steam' && url.hostname === 'store.steampowered.com' && /^[1-9]\d{0,9}$/.test(id)
    && /^\/app\/([1-9]\d{0,9})(?:\/|$)/.exec(url.pathname)?.[1] === id) return `https://store.steampowered.com/app/${id}/`;
  if (c.source === 'vndb' && url.hostname === 'vndb.org' && /^v[1-9]\d{0,9}$/.test(id)
    && url.pathname.replace(/\/$/, '') === `/${id}`) return `https://vndb.org/${id}`;
  if (c.source === 'bangumi' && ['bgm.tv', 'bangumi.tv', 'chii.in'].includes(url.hostname) && /^[1-9]\d{0,9}$/.test(id)
    && url.pathname.replace(/\/$/, '') === `/subject/${id}`) return `https://bgm.tv/subject/${id}`;
  return null;
}

function proxyCover(c) {
  const cover = c.verified === true && coverSources.has(c.source) && httpsUrl(c.coverUrl);
  return cover ? `/api/metadata/cover?${new URLSearchParams({ source: c.source, url: cover.href })}` : null;
}

function values(value) {
  return Array.isArray(value) ? value.map(str).filter(Boolean).join('、') : str(value);
}

function oldValue(item, field) {
  if (field === 'displayName') return workName(item);
  const value = item.currentFields?.[field];
  if (field === 'cover') return value === true || str(value) ? '已有封面' : '未填写';
  return shown(values(value), '未填写');
}

function newValue(candidate, field) {
  if (field === 'cover') return proxyCover(candidate) ? '使用该候选的封面' : '封面不可预览';
  return shown(values(candidate[field]), '—');
}

function applicable(candidate) {
  if (candidate.verified !== true) return [];
  return [...new Set(list(candidate.applicableFields))].filter(field => FIELD_LABELS.has(field)
    && (field !== 'displayName' || (typeof candidate.displayName === 'string' && candidate.displayName.trim())));
}

function compareDisplayName(item, candidate) {
  return `${oldValue(item, 'displayName')} → ${newValue(candidate, 'displayName')}`;
}

const effectiveStatus = item => state.outcomes.get(keyOf(item))?.ok === true ? 'applied' : item.status;
const eligible = item => state.batch?.batchId != null && effectiveStatus(item) === 'ready' && !state.unknown.has(keyOf(item));
const mutable = () => !state.loading && !state.applying;
const exportOnly = () => readOnly || state.batch?.readOnly === true;
const hasExportableSelection = selected => Boolean(selected && (readOnly || selected.fields.size));

function renderMode() {
  $('offline-banner').hidden = !exportOnly();
  $('offline-help').hidden = !readOnly;
  $('offline-top').hidden = !readOnly;
  if (readOnly) {
    if (missingCover) {
      document.title = '无封面游戏审核清单 · ButterCoding';
      $('review-title').textContent = '无封面游戏审核清单';
      $('cover-candidate-filter').hidden = false;
    }
    $('review-intro').textContent = missingCover
      ? '只列生成清单时库内未登记封面的作品；已有封面的作品一律不列。同一作品的多个版本只列一次。请核对候选是否对应本地游戏。'
      : '核对候选是否为同一作品，再勾选匹配的版本。默认不选中任何作品；此页面只导出清单，不修改游戏库。';
    $('bulk-help').textContent = '批量勾选仅选筛选结果中唯一、已核验且符合批选条件的候选，不覆盖手动选择。选中后同样包含全部可用字段。';
  }
  if (!readOnly && exportOnly()) $('offline-banner').textContent = '此批次为只读：可核对资料并导出勾选清单，但不会应用任何修改。';
  $('reload').hidden = readOnly;
  $('apply').textContent = exportOnly() ? '导出勾选清单' : '核对并应用';
  $('confirm-heading').textContent = exportOnly() ? '确认导出勾选清单' : '确认应用所选资料';
  $('confirm-apply').textContent = exportOnly() ? '确认导出' : '确认应用';
}

function suggested(item) {
  const safe = item.candidates.filter(candidate => candidate.safeSelect === true && candidate.verified === true);
  if (safe.length !== 1) return null;
  const candidate = safe[0];
  const legal = new Set(applicable(candidate));
  const fields = readOnly ? [...legal]
    : [...new Set(list(candidate.suggestedFields))].filter(field => field !== 'displayName' && legal.has(field));
  return fields.length ? { candidate, fields: new Set(fields) } : null;
}

function filterItems() {
  const status = $('status-filter').value;
  const terms = $('search').value.normalize('NFKC').toLowerCase().trim().split(/\s+/u).filter(Boolean);
  return state.items.filter(item => (!status || (missingCover && status === 'cover-candidate'
    ? eligible(item) && item.candidates.some(candidate => applicable(candidate).includes('cover'))
    : effectiveStatus(item) === status)) && terms.every(term => item.searchText.includes(term)));
}

function itemSearchText(item) {
  return [item.workId, item.releaseId, item.displayName, item.engine, ...list(item.terms),
    ...item.candidates.flatMap(c => [c.id, c.source, c.title, c.titleJp, c.titleZh, c.maker, c.displayName, values(c.aliases)])]
    .map(str).join(' ').normalize('NFKC').toLowerCase();
}

function makeField(item, candidate, field, fieldset, controls) {
  const row = node('div', 'field');
  const checkbox = node('input');
  checkbox.type = 'checkbox';
  checkbox.id = `field-${++state.counter}`;
  const content = node('div');
  const label = node('label', 'field-name', FIELD_LABELS.get(field));
  label.htmlFor = checkbox.id;
  const desc = node('small', '', field === 'displayName'
    ? `单独确认：${compareDisplayName(item, candidate)}`
    : `${list(candidate.suggestedFields).includes(field) ? '建议补全 · ' : ''}当前：${oldValue(item, field)}`);
  desc.id = `${checkbox.id}-detail`;
  checkbox.setAttribute('aria-describedby', desc.id);
  content.append(label, desc);
  if (field !== 'displayName') content.append(node('div', 'field-value', `候选：${newValue(candidate, field)}`));
  row.append(checkbox, content);
  fieldset.append(row);
  controls.set(field, checkbox);
  checkbox.addEventListener('change', () => {
    const key = keyOf(item);
    let current = state.selection.get(key);
    if (!mutable() || !eligible(item) || (current && !sameCandidate(current, candidate))) {
      updateSelection();
      return;
    }
    state.touched.add(key);
    if (checkbox.checked) {
      current ??= { candidate, fields: new Set() };
      current.fields.add(field);
      state.selection.set(key, current);
    } else if (current) {
      current.fields.delete(field);
      if (!current.fields.size) state.selection.delete(key);
    }
    updateSelection(key);
  });
}

function renderCandidate(item, candidate, view) {
  const details = node('details', 'candidate');
  const key = JSON.stringify([keyOf(item), candidateKey(candidate)]);
  details.open = state.opened.has(key);
  const summary = node('summary');
  summary.append(node('strong', '', candidateName(candidate)),
    node('span', 'badge', [SOURCES.get(candidate.source) ?? shown(candidate.source), str(candidate.id),
      MATCHES.get(candidate.match), candidate.verified === true ? '已核验' : '未核验'].filter(Boolean).join(' · ')));
  const body = node('div', 'candidate-body');
  const href = catalogueHref(candidate);
  if (href) {
    const link = node('a', '', `打开 ${SOURCES.get(candidate.source)} 条目（新标签页）`);
    link.href = href;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    body.append(link);
  }
  for (const [label, value] of [['来源标题', candidate.title], ['日文原名', candidate.titleJp], ['中文名', candidate.titleZh],
    ['制作方', candidate.maker], ['发售日', candidate.releaseDate], ['标签', candidate.tags], ['别名', candidate.aliases]]) {
    const text = values(value).trim();
    if (text && text !== candidateName(candidate)) body.append(node('p', '', `${label}：${text}`));
  }
  const available = applicable(candidate);
  if (str(candidate.description).trim() && (readOnly || !available.includes('description'))) {
    body.append(node('p', 'field-value', `简介预览${candidate.descriptionLanguage ? `（${str(candidate.descriptionLanguage)}）` : ''}：${candidate.description}`));
  }
  const imageHref = proxyCover(candidate);
  let preview;
  if (imageHref) {
    if (readOnly) body.append(node('p', 'muted', '离线快照不加载封面，可到来源条目核对。'));
    else {
      preview = node('figure', 'cover-preview');
      preview.append(node('figcaption', 'muted', '候选封面'));
      body.append(preview);
    }
  }
  function loadCover() {
    if (!preview || preview.querySelector('img') || preview.dataset.failed) return;
    const image = node('img');
    image.alt = `${candidateName(candidate)}的候选封面`;
    image.loading = 'lazy';
    image.decoding = 'async';
    image.addEventListener('error', () => {
      preview.dataset.failed = '1';
      image.replaceWith(node('p', 'muted', '封面暂时无法预览。'));
    }, { once: true });
    image.src = imageHref;
    preview.append(image);
  }
  details.addEventListener('toggle', () => {
    if (!details.isConnected) return;
    if (details.open) { state.opened.add(key); loadCover(); }
    else state.opened.delete(key);
  });
  details.append(summary, body);
  if (!readOnly) {
    if (available.length) {
      const fieldset = node('fieldset', 'fields');
      const controls = new Map();
      fieldset.append(node('legend', '', '选择要应用的字段'));
      for (const field of available) makeField(item, candidate, field, fieldset, controls);
      body.append(fieldset);
      view.candidates.push({ candidate, fieldset, controls });
    } else body.append(node('p', 'muted', '该候选没有可应用的字段。'));
    return details;
  }
  body.append(node('p', 'muted', available.length ? `勾选后纳入：${fieldsText(available)}` : '该候选没有可应用的字段。'));
  if (available.includes('displayName')) {
    body.append(node('p', 'warn', `显示名：${compareDisplayName(item, candidate)}`));
  }

  const row = node('div', 'candidate-row');
  const label = node('label', 'candidate-select');
  const picker = node('input');
  picker.type = 'checkbox';
  picker.setAttribute('aria-label', `选择 ${workName(item)} 的候选：${candidateName(candidate)}（${str(candidate.id)}）`);
  label.append(picker, node('span', '', '选择'));
  if (candidate.verified !== true) label.title = '未核验候选仅供查看';
  picker.addEventListener('change', () => {
    const workKey = keyOf(item);
    if (mutable() && eligible(item) && candidate.verified === true) {
      state.touched.add(workKey);
      const selected = state.selection.get(workKey);
      if (picker.checked && selected?.candidate !== candidate) {
        state.selection.set(workKey, { candidate, fields: new Set(available) });
      } else if (!picker.checked && selected?.candidate === candidate) state.selection.delete(workKey);
    }
    updateSelection(workKey);
  });
  row.append(label, details);
  view.candidates.push({ candidate, picker, row });
  return row;
}

function renderWork(item) {
  const article = node('article', 'work');
  const title = node('h3', '', workName(item));
  title.id = `work-${++state.counter}`;
  article.setAttribute('aria-labelledby', title.id);
  const header = node('header');
  const status = node('span');
  header.append(title, status);
  article.append(header, node('p', 'muted', [str(item.engine), `作品 #${item.workId}`, `版本 #${item.releaseId}`].filter(Boolean).join(' · ')));
  const missing = fieldsText(list(item.missing));
  if (missing) article.append(node('p', '', `缺少：${missing}`));
  const searchTerms = values(list(item.terms));
  if (searchTerms) article.append(node('p', 'muted', `检索词：${searchTerms}`));
  const incompleteSources = list(item.sources).filter(source => source && ['partial', 'error'].includes(source.status))
    .map(source => SOURCES.get(source.source)).filter(Boolean);
  if (incompleteSources.length) article.append(node('p', 'muted', `未完整检索：${[...new Set(incompleteSources)].join('、')}。`));
  const note = node('p', 'muted');
  const selection = node('p', 'selection-summary');
  article.append(note, selection);
  const view = { item, status, note, selection, candidates: [] };
  rendered.set(keyOf(item), view);
  if (item.candidates.length) {
    const candidates = node('div', 'candidates');
    for (const candidate of item.candidates) candidates.append(renderCandidate(item, candidate, view));
    article.append(candidates);
  }
  return article;
}

function updateWork(view) {
  const { item, status, note, selection, candidates } = view;
  const key = keyOf(item);
  const outcome = state.outcomes.get(key);
  const unknown = state.unknown.has(key);
  const itemStatus = effectiveStatus(item);
  const info = STATUSES.get(itemStatus) ?? ['未知', 'warn', '未识别的审核状态。'];
  status.className = ['badge', unknown ? 'warn' : info[1]].filter(Boolean).join(' ');
  status.textContent = unknown ? '结果未确认' : info[0];
  note.textContent = outcome?.message ?? (unknown ? '这部作品的提交状态未知；本批次不再提交此项，请在游戏库核对。'
    : readOnly && itemStatus === 'ready' ? '点左侧标题查看详情，勾右侧方框选择版本。' : info[2]);
  const chosen = state.selection.get(key);
  selection.hidden = !hasExportableSelection(chosen);
  selection.textContent = chosen ? `已选：${candidateName(chosen.candidate)} · ${fieldsText([...chosen.fields]) || '无可用字段'}` : '';
  const enabled = mutable() && eligible(item);
  for (const { candidate, fieldset, controls, picker, row } of candidates) {
    const isChosen = sameCandidate(chosen, candidate);
    if (picker) {
      picker.checked = isChosen;
      picker.disabled = !enabled || candidate.verified !== true;
      picker.nextElementSibling.textContent = isChosen ? '已选' : '选择';
      row.classList.toggle('is-selected', isChosen);
    }
    if (!fieldset) continue;
    const blockedByChoice = chosen && !isChosen;
    fieldset.disabled = !enabled || Boolean(blockedByChoice);
    fieldset.firstElementChild.textContent = blockedByChoice ? '已选其他候选；须先取消其字段' : '选择要应用的字段';
    for (const [field, checkbox] of controls) checkbox.checked = isChosen && chosen.fields.has(field);
  }
}

function updateSelection(workKey) {
  const selected = [...state.selection.keys()];
  const filteredKeys = new Set(state.filtered.map(keyOf));
  const visible = selected.filter(key => filteredKeys.has(key)).length;
  const holdCount = selected.filter(key => state.unknown.has(key)).length;
  $('selection-summary').textContent = `已选 ${selected.length} 部作品${selected.length > visible ? `（${selected.length - visible} 部不在当前筛选结果）` : ''}${holdCount ? `；${holdCount} 部结果未确认，不会再次提交` : ''}`;
  $('bulk').disabled = !mutable() || !state.filtered.some(item => eligible(item) && !state.selection.has(keyOf(item)) && !state.touched.has(keyOf(item)) && suggested(item));
  $('clear').disabled = !mutable() || (!selected.length && !state.touched.size);
  $('apply').disabled = !mutable() || (!exportOnly() && !state.batch?.csrf)
    || !state.items.some(item => eligible(item) && hasExportableSelection(state.selection.get(keyOf(item))));
  $('reload').disabled = !mutable();
  if (workKey === undefined) {
    for (const view of rendered.values()) updateWork(view);
  } else if (rendered.has(workKey)) updateWork(rendered.get(workKey));
}

function renderList() {
  state.filtered = filterItems();
  const pages = readOnly ? 1 : Math.max(1, Math.ceil(state.filtered.length / PAGE_SIZE));
  state.page = Math.max(0, Math.min(state.page, pages - 1));
  rendered.clear();
  const start = state.page * PAGE_SIZE;
  const shownItems = readOnly ? state.filtered : state.filtered.slice(start, start + PAGE_SIZE);
  $('list-summary').textContent = readOnly ? `显示 ${shownItems.length} / ${state.items.length} 部作品`
    : state.filtered.length ? `显示 ${start + 1}–${start + shownItems.length} / ${state.filtered.length} 部作品` : '';
  let children = shownItems.map(renderWork);
  if (!children.length) {
    const message = !state.batch ? '尚未读取到批次。' : !state.items.length
      ? (state.batch.progress?.running ? '正在采集，目前没有可显示的作品。' : '暂存区没有待审核作品。') : '没有与当前筛选条件匹配的作品。';
    children = [node('p', 'panel empty', message)];
  }
  $('works').replaceChildren(...children);
  $('pagination').hidden = pages <= 1;
  $('page-number').textContent = `第 ${state.page + 1} / ${pages} 页`;
  $('previous').disabled = state.page <= 0;
  $('next').disabled = state.page + 1 >= pages;
  updateSelection();
}

function ambiguityStorageKey(batchId) { return `buttercoding.metadata-batch.unknown:${batchId}`; }
function readUnknown(batchId) {
  if (readOnly || batchId == null) return new Set();
  try { return new Set(list(JSON.parse(sessionStorage.getItem(ambiguityStorageKey(batchId)))).map(str)); }
  catch { return new Set(); }
}
function saveUnknown() {
  try {
    const storageKey = ambiguityStorageKey(state.batch.batchId);
    if (state.unknown.size) sessionStorage.setItem(storageKey, JSON.stringify([...state.unknown]));
    else sessionStorage.removeItem(storageKey);
  } catch { /* local session storage may be disabled */ }
}

function restoreSelection(oldItems, items) {
  const byKey = new Map(items.map(item => [keyOf(item), item]));
  const oldByKey = new Map(oldItems.map(item => [keyOf(item), item]));
  let discarded = 0;
  for (const [key, selected] of state.selection) {
    const item = byKey.get(key);
    const oldItem = oldByKey.get(key);
    if (state.unknown.has(key) && item?.status === 'applied') {
      state.unknown.delete(key);
      state.selection.delete(key);
      state.outcomes.set(key, { name: workName(item), ok: true, message: '已通过刷新确认应用。' });
      continue;
    }
    // Retain unknown submissions for reconciliation, but never use them to issue a request again.
    if (state.unknown.has(key)) continue;
    const candidate = item?.candidates.find(c => candidateKey(c) === candidateKey(selected.candidate));
    const legal = candidate ? applicable(candidate) : [];
    const fields = [...selected.fields].filter(field => oldItem && item?.releaseId === oldItem.releaseId && legal.includes(field)
      && JSON.stringify(candidate[field === 'cover' ? 'coverUrl' : field]) === JSON.stringify(selected.candidate[field === 'cover' ? 'coverUrl' : field])
      && JSON.stringify(item.currentFields?.[field]) === JSON.stringify(oldItem.currentFields?.[field])
      && (field !== 'displayName' || workName(item) === workName(oldItem)));
    if (fields.length !== selected.fields.size || !item || !eligible(item)) {
      state.selection.delete(key);
      discarded++;
    } else state.selection.set(key, { candidate, fields: new Set(fields) });
  }
  for (const item of items) {
    if (item.status !== 'applied' || !state.unknown.delete(keyOf(item))) continue;
    state.outcomes.set(keyOf(item), { name: workName(item), ok: true, message: '已通过刷新确认应用。' });
  }
  return discarded;
}

function renderBatch(batch, discarded) {
  const progress = batch.progress ?? {};
  const total = Number.isSafeInteger(progress.total) && progress.total > 0 ? progress.total : 0;
  const done = Number.isSafeInteger(progress.done) && progress.done >= 0 ? progress.done : 0;
  const progressBar = $('batch-progress');
  progressBar.hidden = !total && !progress.running;
  if (total) {
    progressBar.max = total;
    progressBar.value = Math.min(total, done);
  } else progressBar.removeAttribute('value');
  const generated = batch.generatedAt != null ? new Date(batch.generatedAt) : null;
  const timestamp = generated && Number.isFinite(generated.getTime()) ? ` · 生成于 ${generated.toLocaleString('zh-CN')}` : '';
  const phase = progress.running ? '正在采集' : (total && done < total ? '采集未完成' : '采集已结束');
  const details = batch.batchId == null && !progress.running
    ? '尚无暂存批次。待采集结果生成后，可刷新此页开始审核。'
    : `${phase}${total ? `：${done} / ${total}` : ''}${timestamp}${discarded ? ` · ${discarded} 部作品的候选或当前资料已变化，已清除其选择，请重新核对。` : ''}`;
  $('batch-status').textContent = details;
}

async function load() {
  if (!mutable()) return;
  state.loading = true;
  $('works').setAttribute('aria-busy', 'true');
  $('batch-status').textContent = '正在读取暂存批次…';
  updateSelection();
  try {
    let data = offline;
    if (!readOnly) {
      const response = await fetch('/api/metadata-batch', { cache: 'no-store', credentials: 'same-origin', redirect: 'error' });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      data = await response.json();
    }
    if (!data || (data.batchId !== null && !str(data.batchId)) || !Array.isArray(data.items)) throw new Error('响应格式无效');
    const oldItems = state.items;
    const sameBatch = state.batch?.batchId === data.batchId;
    const discardedBatch = sameBatch ? 0 : state.selection.size;
    if (!sameBatch) {
      state.selection.clear();
      state.touched.clear();
      state.outcomes.clear();
      state.unknown = readUnknown(data.batchId);
      state.opened.clear();
      state.page = 0;
      $('apply-status').textContent = '';
    }
    state.batch = data;
    renderMode();
    const seen = new Set();
    state.items = data.items.flatMap(item => {
      if (!item || typeof item !== 'object' || !keyOf(item) || !str(item.releaseId) || seen.has(keyOf(item))) return [];
      seen.add(keyOf(item));
      const normalized = { ...item, candidates: list(item.candidates).filter(c => c && typeof c === 'object' && str(c.id) && typeof c.source === 'string') };
      return [{ ...normalized, searchText: itemSearchText(normalized) }];
    });
    const discarded = restoreSelection(oldItems, state.items) + discardedBatch;
    if (!readOnly && data.batchId != null) saveUnknown();
    renderBatch(data, discarded);
    renderResults();
  } catch (error) {
    $('batch-status').textContent = `无法读取暂存批次：${error.message}。${state.batch ? '以下仍显示上次加载的资料；可再次刷新。' : '请刷新批次后重试。'}`;
  } finally {
    state.loading = false;
    $('works').setAttribute('aria-busy', 'false');
    renderList();
  }
}

function selectedEntries() {
  return state.items.filter(eligible).flatMap(item => {
    const selected = state.selection.get(keyOf(item));
    if (!hasExportableSelection(selected)) return [];
    return [{ item, candidate: selected.candidate, payload: { workId: item.workId, releaseId: item.releaseId,
      source: selected.candidate.source, id: selected.candidate.id, fields: [...selected.fields] } }];
  });
}

function confirmEntries() {
  if (!mutable()) return;
  const entries = selectedEntries();
  if (!entries.length) return;
  const chunks = Math.ceil(entries.length / CHUNK_SIZE);
  $('confirm-note').textContent = exportOnly()
    ? `导出 ${entries.length} 部作品的勾选清单。此操作只下载 JSON，不会应用资料。`
    : `将应用 ${entries.length} 部作品的选定字段${chunks > 1 ? `，分 ${chunks} 次提交（每次最多 ${CHUNK_SIZE} 部）` : ''}。请确认候选与库内条目是同一作品；同一作品的所有版本共享资料。`;
  $('confirm-list').replaceChildren(...entries.map(({ item, candidate, payload }) => {
    const line = node('li');
    line.append(node('strong', '', workName(item)), node('div', 'muted', `${candidateName(candidate)} · ${SOURCES.get(candidate.source) ?? candidate.source} ${candidate.id}`),
      node('div', '', payload.fields.length ? `字段：${fieldsText(payload.fields)}` : '无可用字段，仅记录候选'));
    if (payload.fields.includes('displayName')) line.append(node('div', 'warn', `显示名：${compareDisplayName(item, candidate)}`));
    return line;
  }));
  state.confirmation = { batchId: state.batch.batchId, csrf: state.batch.csrf, entries };
  $('confirm-dialog').returnValue = 'cancel';
  $('confirm-dialog').showModal();
}

function renderResults() {
  const results = $('results');
  results.replaceChildren(...[...state.outcomes.values()].map(({ name, ok, message }) => {
    const label = ok === true ? '成功' : (ok === false ? '失败' : '结果未确认');
    const item = node('li');
    item.append(node('strong', ok === true ? 'good' : (ok === false ? 'danger' : 'warn'), `${label} · ${name}：`), document.createTextNode(message));
    return item;
  }));
  $('results-panel').hidden = !state.outcomes.size && !$('apply-status').textContent;
}

async function applyConfirmed({ batchId, csrf, entries }) {
  if (exportOnly() || !mutable() || batchId !== state.batch?.batchId || !csrf) return;
  state.applying = true;
  updateSelection();
  let succeeded = 0;
  let failed = 0;
  let uncertain = 0;
  let sent = 0;
  try {
    for (let offset = 0; offset < entries.length; offset += CHUNK_SIZE) {
      const chunk = entries.slice(offset, offset + CHUNK_SIZE);
      $('apply-status').textContent = `正在提交第 ${offset + 1}–${offset + chunk.length} 部（共 ${entries.length} 部）…`;
      renderResults();
      // Record ambiguity before sending: a reload or interruption may happen after the server writes.
      for (const { item } of chunk) state.unknown.add(keyOf(item));
      saveUnknown();
      sent += chunk.length;
      let byWork = new Map();
      let requestIssue = '';
      try {
        const response = await fetch('/api/metadata-batch/apply', { method: 'POST', credentials: 'same-origin', redirect: 'error',
          headers: { 'Content-Type': 'application/json', 'x-csrf-token': csrf },
          body: JSON.stringify({ batchId, confirm: true, items: chunk.map(entry => entry.payload) }) });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const data = await response.json();
        if (!Array.isArray(data?.results)) throw new Error('响应中缺少逐条结果');
        for (const result of data.results) {
          if (!result || typeof result !== 'object') continue;
          const key = str(result.workId);
          if (key) byWork.set(key, byWork.has(key) ? null : result);
        }
      } catch (error) {
        byWork = new Map();
        requestIssue = `（${error.message}）`;
      }
      for (const { item } of chunk) {
        const key = keyOf(item);
        const result = byWork.get(key);
        if (typeof result?.ok !== 'boolean') {
          uncertain++;
          state.outcomes.set(key, { name: workName(item), ok: null, message: `未收到可确认的结果${requestIssue}。本批次不会再次提交此项，请刷新或到游戏库核对。` });
          continue;
        }
        state.unknown.delete(key);
        if (result.ok) {
          succeeded++;
          state.selection.delete(key);
          const changed = fieldsText(list(result.changedFields));
          state.outcomes.set(key, { name: workName(item), ok: true, message: changed ? `已更新：${changed}。` : shown(result.message, '已确认应用。') });
        } else {
          failed++;
          state.outcomes.set(key, { name: workName(item), ok: false, message: shown(result.message, '未应用，选择已保留。') });
        }
      }
      saveUnknown();
      renderResults();
      if (uncertain) break;
    }
  } finally {
    state.applying = false;
    $('apply-status').textContent = `成功 ${succeeded} 部，失败 ${failed} 部${uncertain ? `，结果未确认 ${uncertain} 部` : ''}${sent < entries.length ? `；其余 ${entries.length - sent} 部未提交` : ''}。`;
    renderResults();
    renderList();
  }
}

function exportConfirmed({ batchId, entries }) {
  const data = { batchId, items: entries.map(entry => entry.payload) };
  const json = JSON.stringify(data, null, 2) + '\n';
  $('export-json').value = json;
  $('export-fallback').hidden = false;
  $('results-heading').textContent = '导出结果';
  $('apply-status').textContent = `已生成 ${entries.length} 部作品的勾选清单。若没有收到下载文件，请复制下方 JSON。未写入游戏库。`;
  renderResults();
  try {
    const file = new Blob([json], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(file);
    const link = node('a');
    link.href = url;
    link.download = 'metadata-batch-selection.json';
    link.hidden = true;
    document.body.append(link);
    try { link.click(); }
    finally {
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
  } catch { /* Sandboxed previews can still use the copyable JSON. */ }
}

function startLiveBatch() {
  const params = new URLSearchParams(location.search);
  const releaseIds = params.get('releaseIds');
  const scoped = releaseIds !== null;
  const initialIds = scoped && /^\d+(,\d+)*$/u.test(releaseIds) ? new Set(releaseIds.split(',').map(Number)) : new Set();
  const endpoint = '/api/metadata/import-batch';
  const statusText = new Map([
    ['unqueued', ['未查询', '可选中并开始查找资料。']],
    ['deferred', ['待开始', '入库完成，尚未启动资料查询。']],
    ['queued', ['已排队', '正在等待前面的版本完成。', 'warn']],
    ['searching', ['正在查询', '资料查询可能需要一些时间。', 'warn']],
    ['ready', ['待核对', '候选已暂存，核对并确认字段后才会写入。', 'good']],
    ['no-match', ['未找到候选', '可重新查询，或进入审核手动查找。']],
    ['no-title', ['无可信标题', '可进入审核手动查找；原帖标题也可在新游戏资料审核列表补充。']],
    ['error', ['查询未完成', '部分来源或查询过程失败；可重新查询。', 'danger']],
    ['stale', ['版本已变更', '旧结果不能用于当前版本。请检查当前版本后再决定是否重新查询。', 'warn']],
    ['applied', ['已应用', '此版本的资料审核已确认。', 'good']],
    ['dismissed', ['已跳过', '此版本的资料审核已跳过。']],
    ['locked', ['资料已锁定', '不在批量查找中变更，须先在游戏库解锁。', 'warn']],
    ['unavailable', ['版本不可用', '版本不存在，或已移入回收站。', 'warn']],
  ]);
  const selected = new Map();
  let rows = [], query = '', cursors = [null], nextBefore = null, maxSelection = 100, csrf = null;
  let busy = false, saving = false, healthy = false, initialized = false, poll, sequence = 0, renderKey;
  let confirmedRetry = null;
  const workList = $('live-works');
  const selectPage = $('live-select-page');
  const queueable = item => ['unqueued', 'deferred'].includes(item.status);
  const selectable = item => !['unavailable','locked','stale','applied','dismissed'].includes(item.status);
  const needsRetry = item => typeof item.retryToken === 'string';
  const inProgress = item => ['queued','searching'].includes(item.status);
  const viewItems = () => [...new Map([...selected, ...rows.map(item => [item.releaseId,item])]).values()];
  const count = n => n.toLocaleString('zh-CN');
  const updateControls = () => {
    const chosen = [...selected.values()];
    const pending = chosen.filter(queueable).length;
    const retries = chosen.filter(needsRetry).length;
    const readOnly = !csrf;
    selectPage.disabled = busy || saving || !rows.some(item => selectable(item) && !selected.has(item.releaseId)) || chosen.length >= maxSelection;
    $('live-clear').disabled = saving || !chosen.length;
    $('live-queue').disabled = saving || busy || !healthy || readOnly || !pending;
    $('live-retry').disabled = saving || busy || !healthy || readOnly || !retries;
    $('live-queue').textContent = `开始查找资料${pending ? `（${count(pending)}）` : ''}`;
    $('live-retry').textContent = `重新查询失败或无结果项${retries ? `（${count(retries)}）` : ''}`;
    $('live-selection').textContent = `已选 ${count(chosen.length)} / ${count(maxSelection)} 个版本${chosen.length ? `，${count(pending)} 个可开始，${count(retries)} 个可重查` : ''}`;
    $('live-reload').disabled = busy || saving;
    $('live-pages').hidden = scoped || (cursors.length === 1 && nextBefore === null);
    $('live-page-count').textContent = `第 ${count(cursors.length)} 页`;
    $('live-previous').disabled = busy || saving || cursors.length === 1;
    $('live-next').disabled = busy || saving || nextBefore === null;
    for (const input of workList.querySelectorAll('input[type="checkbox"]')) {
      input.disabled = busy || saving || input.dataset.available !== 'true' || (!input.checked && chosen.length >= maxSelection);
    }
  };
  const showStatus = text => {
    const status = $('live-status');
    if (status.textContent !== text) status.textContent = text;
  };
  const drawRows = () => {
    const key = JSON.stringify([rows,[...selected.keys()]]);
    if (renderKey === key) return;
    renderKey = key;
    const activeId = workList.contains(document.activeElement) ? document.activeElement.id : null;
    const fragment = document.createDocumentFragment();
    if (!rows.length) fragment.append(node('p', 'panel empty', healthy ? '没有找到符合条件的入库版本。' : '未能读取入库版本；请刷新状态。'));
    for (const item of rows) {
      const id = item.releaseId;
      const row = node('article', 'work live-release');
      row.dataset.releaseId = id;
      row.dataset.status = item.status;
      const name = shown(item.displayName, `版本 #${id}`);
      const label = node('label','live-release-title');
      const check = node('input');
      check.id = `live-release-${id}`;
      check.type = 'checkbox';
      check.checked = selected.has(id);
      check.dataset.available = String(selectable(item));
      check.disabled = !selectable(item);
      const copy = node('span','live-name');
      copy.append(node('strong','',name), node('small','muted',`版本 #${id}${item.versionLabel ? ` · ${item.versionLabel}` : ''}`));
      label.append(check,copy);
      const [text, note, tone] = statusText.get(item.status) ?? ['状态未知', '请刷新状态。'];
      const details = node('div','live-release-details');
      const badgeRow = node('div','row live-badge-row');
      badgeRow.append(node('span', `badge ${tone ?? ''}`, text));
      if (item.canReview || needsRetry(item)) {
        const link = node('a', 'live-review-link', item.canReview ? '核对候选 ↗' : '打开审核 ↗');
        link.href = `/?importMetadataReleaseId=${id}`;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.id = `live-review-${id}`;
        link.setAttribute('aria-label', `${item.canReview ? '核对候选' : '打开审核'}：${name}（新标签页）`);
        badgeRow.append(link);
      }
      const hint = item.errorCode === 'IMPORT_METADATA_STALE'
        ? '旧结果对应的版本信息已变更。可明确重查以获取当前结果。' : note;
      details.append(badgeRow,node('small','muted',hint));
      row.append(label,details);
      fragment.append(row);
      check.addEventListener('change', () => {
        if (check.checked && selected.size < maxSelection) selected.set(id,item);
        else { selected.delete(id); check.checked = false; }
        renderKey = JSON.stringify([rows,[...selected.keys()]]);
        updateControls();
      });
    }
    workList.replaceChildren(fragment);
    if (activeId) ($(activeId) ?? $('live-reload')).focus({ preventScroll: true });
  };
  const get = async (options = {}) => {
    const url = new URL(endpoint, location.origin);
    for (const [name,value] of Object.entries(options)) if (value !== null && value !== '') url.searchParams.set(name,value);
    const response = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(8000) });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || '无法读取资料查询状态。');
    if (!Array.isArray(result.items)) throw new Error('未收到有效的资料状态。');
    return result;
  };
  const schedule = () => {
    clearTimeout(poll);
    if (!document.hidden && viewItems().some(inProgress)) poll = setTimeout(() => void load({ quiet: true }), 2500);
  };
  async function load({ quiet = false } = {}) {
    clearTimeout(poll);
    if (saving) return;
    const request = ++sequence;
    if (!quiet) {
      busy = true;
      workList.setAttribute('aria-busy','true');
      showStatus('正在读取版本状态…');
      updateControls();
    }
    try {
      const activeSelection = scoped || !selected.size ? null : [...selected.keys()].join(',');
      const [pageData, selectionData] = await Promise.all([
        get(scoped ? { releaseIds } : { before: cursors.at(-1), q: query }),
        activeSelection ? get({ releaseIds: activeSelection }) : null,
      ]);
      if (request !== sequence) return;
      rows = pageData.items;
      nextBefore = pageData.nextBefore ?? null;
      csrf = pageData.readOnly === true ? null : pageData.csrf ?? null;
      maxSelection = pageData.maxSelection ?? 100;
      healthy = true;
      if (!initialized && scoped) {
        for (const item of rows) if (initialIds.has(item.releaseId) && selectable(item)) selected.set(item.releaseId,item);
      }
      initialized = true;
      for (const item of [...(selectionData?.items ?? []), ...rows]) {
        if (!selected.has(item.releaseId)) continue;
        if (selectable(item)) selected.set(item.releaseId,item);
        else selected.delete(item.releaseId);
      }
      const items = viewItems();
      const running = items.filter(inProgress).length;
      const ready = items.filter(item => item.canReview).length;
      showStatus(csrf ? `显示 ${count(rows.length)} 个版本 · ${count(running)} 个排队或查询中 · ${count(ready)} 个待核对`
        : '当前为只读模式，可查看状态，不能开始或重查。');
    } catch (error) {
      if (request !== sequence) return;
      healthy = false;
      showStatus(`${error.message} 当前选择已保留，可刷新后再试。`);
      renderKey = undefined;
    } finally {
      if (request === sequence) {
        busy = false;
        workList.setAttribute('aria-busy','false');
        drawRows();
        updateControls();
        schedule();
      }
    }
  }
  async function submit(action, items) {
    if (!healthy || saving || !items.length || !csrf) return;
    ++sequence;
    clearTimeout(poll);
    busy = false;
    saving = true;
    updateControls();
    const body = { action, confirm: true, releaseIds: items.map(item => item.releaseId) };
    if (action === 'retry') body.retryTokens = Object.fromEntries(items.map(item => [item.releaseId,item.retryToken]));
    const notice = $('live-results');
    notice.hidden = false;
    notice.textContent = '正在提交所选版本…';
    try {
      const response = await fetch(endpoint, { method:'POST', headers:{ 'content-type':'application/json','x-csrf-token':csrf },
        body:JSON.stringify(body), signal:AbortSignal.timeout(8000) });
      const result = await response.json();
      if (!response.ok || result.ok !== true || !Array.isArray(result.items)) throw new Error(result.error || '无法确认提交结果。');
      const queued = result.items.filter(item => item.outcome === 'queued').length;
      const preserved = result.items.filter(item => item.outcome === 'preserved').length;
      const running = result.items.filter(item => item.outcome === 'running').length;
      const other = result.items.length - queued - preserved - running;
      notice.textContent = [queued ? `已排队 ${count(queued)} 个版本。` : '没有新增排队。',
        preserved ? `保留 ${count(preserved)} 个已有结果。` : '',
        running ? `${count(running)} 个已在排队或查询。` : '',
        other ? `${count(other)} 个状态已变化或不可执行，请查看列表。` : ''].join('');
    } catch (error) {
      notice.textContent = `${error.message} 不自动重复提交；请核对刷新后的状态。`;
    } finally {
      saving = false;
      void load();
    }
  }
  document.body.classList.add('batch-live-mode');
  // The intro is the only child shared with the legacy / offline report.
  for (const element of $('main').children) if (element !== $('live-batch') && !element.classList.contains('intro')) element.hidden = true;
  $('confirm-dialog').hidden = true;
  $('live-batch').hidden = false;
  $('batch-eyebrow').textContent = '我的游戏库 / 入库资料';
  $('review-title').textContent = '批量查找资料';
  $('review-intro').textContent = '选定已入库的版本，统一开始查询，再逐个核对候选。查询不会改动作品资料、番号、游戏文件或存档。';
  document.title = '批量查找资料 · ButterCoding';
  $('live-search-row').hidden = scoped;
  $('live-all').hidden = !scoped;
  if (scoped) $('live-scope').textContent = '这里仅显示链接指定的入库版本。已为本批次勾选可操作项；只有明确点击按钮才会开始查询。';
  function search() {
    query = $('live-query').value.trim();
    cursors = [null];
    void load();
  }
  $('live-search').addEventListener('click',search);
  $('live-query').addEventListener('keydown',event => { if (event.key === 'Enter' && !event.isComposing) search(); });
  $('live-reload').addEventListener('click',() => void load());
  $('live-clear').addEventListener('click',() => { selected.clear(); drawRows(); updateControls(); });
  selectPage.addEventListener('click',() => {
    for (const item of rows) if (selectable(item) && selected.size < maxSelection) selected.set(item.releaseId,item);
    drawRows();
    updateControls();
  });
  $('live-next').addEventListener('click',() => { if (nextBefore !== null) { cursors.push(nextBefore); void load(); } });
  $('live-previous').addEventListener('click',() => { if (cursors.length > 1) { cursors.pop(); void load(); } });
  $('live-queue').addEventListener('click',() => void submit('queue',[...selected.values()].filter(queueable)));
  const dialog = $('live-confirm');
  $('live-retry').addEventListener('click',() => {
    confirmedRetry = [...selected.values()].filter(needsRetry);
    if (!confirmedRetry.length) return;
    $('live-confirm-note').textContent = `仅重新查询这 ${count(confirmedRetry.length)} 个失败或无结果版本。已就绪的候选不会被清除。`;
    dialog.showModal();
  });
  $('live-confirm-cancel').addEventListener('click',() => dialog.close());
  $('live-confirm-retry').addEventListener('click',() => {
    if (!dialog.open || !confirmedRetry) return;
    const items = confirmedRetry;
    dialog.close();
    void submit('retry',items);
  });
  dialog.addEventListener('close',() => { if (!dialog.open) confirmedRetry = null; });
  document.addEventListener('visibilitychange',() => {
    clearTimeout(poll);
    if (!document.hidden && !busy && !saving) void load({ quiet: true });
  });
  void load();
}

const legacyReport = Boolean(offline) || new URLSearchParams(location.search).get('report') === 'legacy';
if (!legacyReport) startLiveBatch();
else {
$('batch-return').hidden = Boolean(offline);
$('select-export-json').addEventListener('click', () => {
  const output = $('export-json');
  output.focus();
  output.select();
});
$('reload').addEventListener('click', load);
$('search').addEventListener('input', () => { state.page = 0; renderList(); });
$('status-filter').addEventListener('change', () => { state.page = 0; renderList(); });
function changePage(step) {
  state.page += step;
  renderList();
  const preferred = $(step > 0 ? 'next' : 'previous');
  const fallback = $(step > 0 ? 'previous' : 'next');
  if (preferred.disabled && !fallback.disabled) fallback.focus();
}
$('previous').addEventListener('click', () => changePage(-1));
$('next').addEventListener('click', () => changePage(1));
$('bulk').addEventListener('click', () => {
  if (!mutable()) return;
  for (const item of state.filtered) {
    const key = keyOf(item);
    if (!eligible(item) || state.selection.has(key) || state.touched.has(key)) continue;
    const selection = suggested(item);
    if (selection) state.selection.set(key, selection);
  }
  updateSelection();
});
$('clear').addEventListener('click', () => {
  if (!mutable()) return;
  state.selection.clear();
  state.touched.clear();
  updateSelection();
});
$('apply').addEventListener('click', confirmEntries);
$('confirm-cancel').addEventListener('click', () => $('confirm-dialog').close('cancel'));
$('confirm-dialog').addEventListener('close', () => { state.confirmation = null; });
$('confirm-apply').addEventListener('click', () => {
  const confirmed = state.confirmation;
  if (!$('confirm-dialog').open || !confirmed) return;
  state.confirmation = null;
  $('confirm-dialog').close('apply');
  if (exportOnly()) exportConfirmed(confirmed);
  else void applyConfirmed(confirmed);
});
renderMode();
void load();
}
