// First-run onboarding for the isolated test kit.
// Adds: library-root guidance, sidebar MTool association, empty-metadata guard.
(() => {
  const SKIP_KEY = 'bc.firstRun.skipped';
  let state = null;
  let mtoolStatus = null;
  let busy = false;
  let rootFlow = false;
  let scanDialog = null;


  const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  };

  async function getState() {
    const response = await fetch('/api/state', { cache: 'no-store', credentials: 'same-origin' });
    if (!response.ok) throw new Error(`无法读取状态（HTTP ${response.status}）`);
    state = await response.json();
    return state;
  }

  async function post(path, body) {
    if (!state?.csrf) await getState();
    const response = await fetch(path, {
      method: 'POST',
      cache: 'no-store',
      credentials: 'same-origin',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'X-CSRF-Token': state.csrf },
      body: JSON.stringify(body ?? {}),
    });
    let data = {};
    try { data = await response.json(); } catch { /* ignore */ }
    if (!response.ok) throw new Error(data?.error || `请求失败（HTTP ${response.status}）`);
    return data;
  }

  async function pickFolder(purpose) {
    const data = await post('/api/folder-picker', { purpose });
    return data.path;
  }

  function roots() {
    return Array.isArray(state?.libraryRoots) ? state.libraryRoots : [];
  }

  function ensureRootNotice() {
    const home = document.getElementById('view-home');
    if (!home) return;
    let notice = document.getElementById('first-run-root-notice');
    if (roots().length) {
      notice?.remove();
      return;
    }
    if (notice) return;
    notice = el('div', 'first-run-root-notice');
    notice.id = 'first-run-root-notice';
    const text = el('div');
    text.append(el('strong', null, '还没有选择游戏库根'), el('p', null, '没有库根就无法导入游戏。先指定一个存放游戏的文件夹。'));
    const button = el('button', 'button primary compact', '选择库根');
    button.type = 'button';
    button.addEventListener('click', () => chooseRoot(button));
    notice.append(text, button);
    home.prepend(notice);
  }

  async function chooseRoot(button) {
    if (busy) return;
    busy = true;
    const old = button?.textContent;
    if (button) { button.disabled = true; button.textContent = '正在打开…'; }
    try {
      const path = await pickFolder('library-root');
      await post('/api/library-root', { action: 'save', label: '游戏库', path });
      localStorage.removeItem(SKIP_KEY);
      rootFlow = true;
      state.libraryRoots = [...(state.libraryRoots || []), { path }];
      const onboarding = document.getElementById('first-run-onboarding');
      if (onboarding?.open) onboarding.close();
      ensureRootNotice();
      await scanAndOffer(path);
    } catch (error) {
      if (button) { button.disabled = false; button.textContent = old || '选择库根'; }
      showError(error.message);
    } finally { busy = false; }
  }

  function setScanStatus(text) {
    const status = document.getElementById('first-run-scan-status');
    if (status) status.textContent = text;
  }

  function setScanActions(actions) {
    const box = document.getElementById('first-run-scan-actions');
    if (!box) return;
    box.replaceChildren();
    for (const action of actions) {
      const button = el('button', action.primary ? 'button primary' : 'button secondary', action.label);
      button.type = 'button';
      button.addEventListener('click', action.run);
      box.append(button);
    }
  }

  function ensureScanDialog() {
    if (scanDialog) return scanDialog;
    scanDialog = el('dialog', 'first-run-dialog');
    scanDialog.id = 'first-run-scan-dialog';
    const inner = el('div', 'inner');
    inner.append(el('h2', null, '扫描库根'));
    const status = el('p', 'lead', '正在扫描这个库根…');
    status.id = 'first-run-scan-status';
    const list = el('ul', 'first-run-scan-list');
    list.id = 'first-run-scan-list';
    const actions = el('div', 'actions');
    actions.id = 'first-run-scan-actions';
    inner.append(status, list, actions);
    scanDialog.append(inner);
    scanDialog.addEventListener('close', () => { rootFlow = false; });
    document.body.append(scanDialog);
    return scanDialog;
  }

  async function scanAndOffer(root) {
    rootFlow = true;
    const dialog = ensureScanDialog();
    const list = document.getElementById('first-run-scan-list');
    list.replaceChildren();
    setScanActions([]);
    setScanStatus('正在扫描库根，请稍候…');
    if (!dialog.open) dialog.showModal();
    let data;
    try {
      data = await post('/api/scan/root', { root });
    } catch (error) {
      setScanStatus(`扫描失败：${error.message}。库根已保存，可以稍后手动导入。`);
      setScanActions([{ label: '完成', primary: true, run: () => location.reload() }]);
      return;
    }
    const items = Array.isArray(data.items) ? data.items : [];
    if (!items.length) {
      setScanStatus('这个库根里没有识别到可导入的游戏。库根已保存，可以稍后从「导入/导出游戏」手动导入。');
      setScanActions([{ label: '完成', primary: true, run: () => location.reload() }]);
      return;
    }
    const preview = items.slice(0, 8);
    for (const item of preview) list.append(el('li', null, `${item.name} · ${item.engineLabel || item.structure || ''}`));
    if (items.length > preview.length) list.append(el('li', null, `…以及另外 ${items.length - preview.length} 个`));
    setScanStatus(`检测发现有 ${data.count} 个游戏，是否直接导入游戏库？`);
    setScanActions([
      { label: `直接导入 ${data.count} 个`, primary: true, run: () => importScanned(root, items) },
      { label: '稍后导入', run: () => location.reload() },
    ]);
  }

  async function importScanned(root, items) {
    setScanStatus('正在导入，请稍候…');
    setScanActions([]);
    try {
      const data = await post('/api/import/direct', {
        root,
        paths: items.map((item) => item.path),
        execute: true,
        confirm: true,
        checkDuplicates: true,
      });
      const imported = (data.results || []).filter((row) => row.status === 'imported').length;
      if (data.requiresReview) {
        setScanStatus('检测到需要确认的重复项，尚未直接导入。库根已保存，请到「导入/导出游戏」核对后确认。');
        setScanActions([
          { label: '去导入页', primary: true, run: () => { location.href = '/#import'; } },
          { label: '稍后', run: () => location.reload() },
        ]);
        return;
      }
      setScanStatus(`已导入 ${imported} 个游戏。正在刷新…`);
      setTimeout(() => location.reload(), 1200);
    } catch (error) {
      setScanStatus(`导入失败：${error.message}。库根已保存，可以到「导入/导出游戏」手动处理。`);
      setScanActions([{ label: '稍后导入', primary: true, run: () => location.reload() }]);
    }
  }

  function showError(message) {
    const box = document.getElementById('first-run-error');
    if (box) box.textContent = message || '';
    else console.warn(message);
  }

  function openMtoolDialog() {
    let dialog = document.getElementById('first-run-mtool-dialog');
    if (dialog) { dialog.showModal(); refreshMtoolStatus(); return; }
    dialog = el('dialog', 'first-run-dialog');
    dialog.id = 'first-run-mtool-dialog';
    const inner = el('div', 'inner');
    inner.append(el('h2', null, '本机 MTool'));
    inner.append(el('p', 'lead', '关联后，平台只把已登记的游戏 EXE 交给本机 MTool；不捆绑、不下载、不修改 MTool。'));
    const line = el('p', 'first-run-mtool-line', '正在读取状态…');
    line.id = 'first-run-mtool-status';
    const error = el('p', 'error');
    error.id = 'first-run-mtool-error';
    const actions = el('div', 'actions');
    const choose = el('button', 'button primary', '选择 MTool 解压目录');
    choose.type = 'button';
    choose.id = 'first-run-mtool-choose';
    const close = el('button', 'button secondary', '关闭');
    close.type = 'button';
    close.addEventListener('click', () => dialog.close());
    choose.addEventListener('click', async () => {
      if (busy) return;
      busy = true;
      choose.disabled = true;
      const old = choose.textContent;
      choose.textContent = '正在打开…';
      error.textContent = '';
      try {
        const result = await post('/api/settings/mtool-location', {});
        if (result?.cancelled) error.textContent = '已取消选择。';
        else if (result?.ok) line.textContent = `已关联：${result.root || ''}`;
        else line.textContent = result?.problem || '尚未关联。';
        await refreshMtoolStatus();
      } catch (err) {
        error.textContent = err.message;
      } finally {
        choose.disabled = false;
        choose.textContent = old;
        busy = false;
      }
    });
    actions.append(choose, close);
    inner.append(line, error, actions);
    dialog.append(inner);
    document.body.append(dialog);
    dialog.addEventListener('close', () => {});
    dialog.showModal();
    refreshMtoolStatus();
  }

  async function refreshMtoolStatus() {
    const label = document.querySelector('#first-run-mtool-nav span.first-run-mtool-label');
    const dot = document.querySelector('#first-run-mtool-nav .dot');
    const line = document.getElementById('first-run-mtool-status');
    try {
      const response = await fetch('/api/settings/mtool-location', { cache: 'no-store', credentials: 'same-origin' });
      if (!response.ok) {
        if (response.status === 403) {
          if (label) label.textContent = 'MTool 仅桌面模式可用';
          if (line) line.textContent = '当前不是桌面模式，无法选择本机 MTool。';
          return;
        }
        throw new Error(`HTTP ${response.status}`);
      }
      mtoolStatus = await response.json();
      const configured = mtoolStatus?.configured === true;
      const ok = mtoolStatus?.ok === true;
      if (label) label.textContent = configured ? (ok ? 'MTool 已关联' : 'MTool 需要重选') : '关联 MTool';
      if (dot) dot.className = `dot ${ok ? 'ok' : 'warn'}`;
      if (line) {
        line.textContent = configured
          ? (ok ? `已关联：${mtoolStatus.root || ''}` : `目录不可用：${mtoolStatus.problem || mtoolStatus.root || ''}`)
          : '尚未关联。未关联也可以普通启动，只是不能使用 MTool。';
      }
    } catch (error) {
      if (label) label.textContent = '关联 MTool';
      if (line) line.textContent = `读取失败：${error.message}`;
    }
  }

  function addMtoolNav() {
    if (document.getElementById('first-run-mtool-nav')) return;
    const sidebar = document.querySelector('aside.sidebar');
    if (!sidebar) return;
    const footer = sidebar.querySelector('footer.sidebar-note');
    const button = el('button', 'first-run-mtool-nav');
    button.type = 'button';
    button.id = 'first-run-mtool-nav';
    const dot = el('span', 'dot');
    const label = el('span', 'first-run-mtool-label', '关联 MTool');
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', 'M4 8h16m-4-4 4 4-4 4M20 16H4m4-4-4 4 4 4');
    svg.append(path);
    button.append(svg, dot, label);
    button.addEventListener('click', openMtoolDialog);
    if (footer) sidebar.insertBefore(button, footer);
    else sidebar.append(button);
    refreshMtoolStatus();
  }

  function showOnboarding() {
    if (document.getElementById('first-run-onboarding')) return;
    const dialog = el('dialog', 'first-run-dialog');
    dialog.id = 'first-run-onboarding';
    const inner = el('div', 'inner');
    inner.append(el('h2', null, '第一次使用 ButterCoding'));
    inner.append(el('p', 'lead', '先指定一个游戏库根，再决定是否关联本机 MTool。两步都可以稍后补，但库根不选就无法导入游戏。'));

    const rootStep = el('div', 'step');
    rootStep.append(el('span', 'num', '1'));
    const rootBody = el('div');
    rootBody.append(el('strong', null, '指定游戏库根'), el('p', null, '选择一个存放游戏的文件夹；导入时游戏可以复制到库根，也可以留在原目录。'));
    const rootState = el('div', 'state', '尚未选择');
    rootState.id = 'first-run-root-state';
    rootBody.append(rootState);
    rootStep.append(rootBody);

    const mtoolStep = el('div', 'step');
    mtoolStep.append(el('span', 'num', '2'));
    const mtoolBody = el('div');
    mtoolBody.append(el('strong', null, '关联本机 MTool（可选）'), el('p', null, '不关联也能普通启动；关联后只把游戏 EXE 交给 MTool，不执行游戏目录里的脚本。'));
    const mtoolState = el('div', 'state', '尚未关联');
    mtoolState.id = 'first-run-mtool-state';
    mtoolBody.append(mtoolState);
    mtoolStep.append(mtoolBody);

    const error = el('p', 'error');
    error.id = 'first-run-error';
    const actions = el('div', 'actions');
    const chooseRootButton = el('button', 'button primary', '选择游戏库根');
    chooseRootButton.type = 'button';
    chooseRootButton.addEventListener('click', () => chooseRoot(chooseRootButton));
    const chooseMtoolButton = el('button', 'button secondary', '关联 MTool');
    chooseMtoolButton.type = 'button';
    chooseMtoolButton.addEventListener('click', () => { dialog.close(); openMtoolDialog(); });
    const skip = el('button', 'button ghost', '稍后设置');
    skip.type = 'button';
    skip.addEventListener('click', () => {
      localStorage.setItem(SKIP_KEY, '1');
      dialog.close();
      ensureRootNotice();
      refreshMtoolStatus();
    });
    actions.append(chooseRootButton, chooseMtoolButton, skip);
    inner.append(rootStep, mtoolStep, error, actions);
    dialog.append(inner);
    document.body.append(dialog);
    dialog.showModal();
  }

  async function syncHome() {
    try {
      await getState();
      ensureRootNotice();
      const entry = document.querySelector('#view-home .home-metadata-entry');
      if (entry) {
        if (!roots().length) entry.hidden = true;
        else {
          try {
            const response = await fetch('/api/metadata/workbench?scope=inbox&limit=1', { cache: 'no-store' });
            const data = await response.json();
            entry.hidden = Number(data?.counts?.inbox ?? 0) === 0;
          } catch { entry.hidden = false; }
        }
      }
      if (!roots().length) {
        if (localStorage.getItem(SKIP_KEY) !== '1' && !rootFlow) showOnboarding();
      }
      if (roots().length) {
        const onboarding = document.getElementById('first-run-onboarding');
        if (onboarding?.open) onboarding.close();
        localStorage.removeItem(SKIP_KEY);
      }
      const rootState = document.getElementById('first-run-root-state');
      if (rootState) {
        if (roots().length) { rootState.textContent = `已选择：${roots()[0].path || ''}`; rootState.className = 'state ok'; }
        else { rootState.textContent = '尚未选择'; rootState.className = 'state'; }
      }
    } catch (error) {
      console.warn('first-run sync failed', error);
    }
  }

  async function init() {
    for (let attempt = 0; attempt < 60; attempt++) {
      if (document.getElementById('panels') && !document.getElementById('panels').hidden) break;
      await new Promise((done) => setTimeout(done, 250));
    }
    addMtoolNav();
    await syncHome();
    setInterval(syncHome, 2500);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
