// Release shell: first-run network notice + local settings.
(() => {
  let csrf = null;
  let settings = null;

  async function state() {
    const response = await fetch('/api/state', { cache: 'no-store', credentials: 'same-origin' });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    csrf = data.csrf;
    return data;
  }

  async function getSettings() {
    const response = await fetch('/api/settings', { cache: 'no-store', credentials: 'same-origin' });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    settings = await response.json();
    return settings;
  }

  async function saveSettings(patch) {
    if (!csrf) await state();
    const response = await fetch('/api/settings', {
      method: 'POST',
      cache: 'no-store',
      credentials: 'same-origin',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
      body: JSON.stringify(patch),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data?.error || `HTTP ${response.status}`);
    settings = data;
    return data;
  }

  const makeButton = (text, className) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = className;
    button.textContent = text;
    return button;
  };

  function ensureNav() {
    if (document.getElementById('release-settings-nav')) return;
    const sidebar = document.querySelector('aside.sidebar');
    if (!sidebar) return;
    const footer = sidebar.querySelector('footer.sidebar-note');
    const button = makeButton('本机设置', 'release-settings-nav');
    button.id = 'release-settings-nav';
    button.addEventListener('click', openDialog);
    if (footer) sidebar.insertBefore(button, footer); else sidebar.append(button);
  }

  function ensureBanner() {
    if (!settings || settings.noticeAcknowledged === true) return;
    const home = document.getElementById('view-home');
    if (!home || document.getElementById('release-network-banner')) return;
    const banner = document.createElement('div');
    banner.className = 'release-network-banner';
    banner.id = 'release-network-banner';
    const text = document.createElement('div');
    const title = document.createElement('strong');
    title.textContent = '联网资料查询默认开启';
    const body = document.createElement('p');
    body.textContent = '新入库的版本会把清理后的公开标题或作品编号发送给 DLsite、Steam、VNDB、Bangumi；不会上传游戏文件、目录或本地备注。可随时在本机设置关闭。';
    text.append(title, body);
    const actions = document.createElement('div');
    actions.className = 'actions';
    const aware = makeButton('知道了', 'button secondary compact');
    aware.addEventListener('click', async () => {
      try { await saveSettings({ noticeAcknowledged: true }); banner.remove(); } catch { /* keep */ }
    });
    const open = makeButton('本机设置', 'button primary compact');
    open.addEventListener('click', openDialog);
    actions.append(aware, open);
    banner.append(text, actions);
    home.prepend(banner);
  }

  function openDialog() {
    let dialog = document.getElementById('release-settings-dialog');
    if (dialog) { dialog.showModal(); return; }
    dialog = document.createElement('dialog');
    dialog.className = 'release-settings-dialog';
    dialog.id = 'release-settings-dialog';
    const inner = document.createElement('div');
    inner.className = 'inner';
    const title = document.createElement('h2');
    title.textContent = '本机设置';
    const intro = document.createElement('p');
    intro.textContent = '设置保存在用户目录，不写入游戏库，也不随程序目录移动。';
    const row = document.createElement('div');
    row.className = 'release-settings-row';
    const label = document.createElement('label');
    const check = document.createElement('input');
    check.type = 'checkbox';
    check.id = 'release-settings-network';
    const text = document.createElement('span');
    text.textContent = '允许联网查询游戏资料（DLsite / Steam / VNDB / Bangumi）。关闭后不发起查询；普通入库、启动和本地管理不受影响。';
    label.append(check, text);
    row.append(label);
    const status = document.createElement('p');
    status.id = 'release-settings-status';
    status.style.minHeight = '18px';
    const actions = document.createElement('div');
    actions.className = 'release-settings-actions';
    const close = makeButton('关闭', 'button secondary');
    close.addEventListener('click', () => dialog.close());
    const save = makeButton('保存', 'button primary');
    save.addEventListener('click', async () => {
      save.disabled = true;
      status.textContent = '正在保存…';
      try {
        const next = await saveSettings({ lookupEnabled: check.checked });
        check.checked = next.lookupEnabled;
        status.textContent = next.lookupEnabled ? '已开启联网查询。' : '已关闭联网查询。';
        if (next.noticeAcknowledged) document.getElementById('release-network-banner')?.remove();
      } catch (error) {
        status.textContent = `保存失败：${error.message}`;
      } finally { save.disabled = false; }
    });
    actions.append(close, save);
    inner.append(title, intro, row, status, actions);
    dialog.append(inner);
    document.body.append(dialog);
    dialog.addEventListener('show', async () => {
      try {
        const value = await getSettings();
        check.checked = value.lookupEnabled === true;
        status.textContent = value.lookupEnabled ? '当前：开启' : '当前：关闭';
      } catch (error) { status.textContent = `读取失败：${error.message}`; }
    });
    dialog.showModal();
    dialog.dispatchEvent(new Event('show'));
  }

  async function init() {
    for (let attempt = 0; attempt < 60; attempt++) {
      if (document.getElementById('panels') && !document.getElementById('panels').hidden) break;
      await new Promise((done) => setTimeout(done, 250));
    }
    await state().catch(() => null);
    await getSettings().catch(() => null);
    ensureNav();
    ensureBanner();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
