// cdp.mjs —— 共享的 Chrome DevTools Protocol 封装（登录会话复用）
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const HERE = dirname(fileURLToPath(import.meta.url));
export const ROOT = join(HERE, '..');
export const PROFILE = join(ROOT, 'profile', 'chrome-miku');
export const PORT = 9333;

const CHROME_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
];

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function findChrome() {
  for (const p of CHROME_CANDIDATES) if (existsSync(p)) return p;
  throw new Error('找不到 Chrome/Edge');
}

export async function httpJson(url, timeoutMs = 3000, method = 'GET') {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const r = await fetch(url, { signal: ac.signal, method });
    return await r.json();
  } finally {
    clearTimeout(t);
  }
}

export async function isUp() {
  try {
    await httpJson(`http://127.0.0.1:${PORT}/json/version`, 1500);
    return true;
  } catch {
    return false;
  }
}

export async function launch(url) {
  if (await isUp()) {
    if (url) await openTab(url);
    return 'already-running';
  }
  mkdirSync(PROFILE, { recursive: true });
  const chrome = findChrome();
  const args = [
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${PROFILE}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-features=Translate',
    '--restore-last-session',
  ];
  if (url) args.push(url);
  const child = spawn(chrome, args, { detached: true, stdio: 'ignore' });
  child.unref();
  for (let i = 0; i < 40; i++) {
    await sleep(500);
    if (await isUp()) return 'started';
  }
  throw new Error('Chrome 启动超时：调试端口没起来');
}

export async function openTab(url) {
  try {
    return await httpJson(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(url)}`, 8000);
  } catch {
    return await httpJson(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(url)}`, 8000, 'PUT');
  }
}

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.events = [];
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      } else if (msg.method) {
        this.events.push(msg);
        if (this.events.length > 500) this.events.splice(0, 250);
      }
    });
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP timeout: ${method}`));
        }
      }, 45000);
      timer.unref?.();
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  close() {
    try { this.ws.close(); } catch {}
  }
}

export async function connectPage(targetUrlHint) {
  const list = await httpJson(`http://127.0.0.1:${PORT}/json/list`);
  const pages = list.filter((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  if (!pages.length) throw new Error('没有可用的页面');
  const page = (targetUrlHint && pages.find((p) => p.url.includes(targetUrlHint))) || pages[0];
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    ws.addEventListener('open', res, { once: true });
    ws.addEventListener('error', () => rej(new Error('连不上页面调试接口')), { once: true });
  });
  const cdp = new CDP(ws);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  return cdp;
}

export async function evaluate(cdp, expression) {
  const r = await cdp.send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
    userGesture: true,
  });
  if (r.exceptionDetails) {
    throw new Error('JS 异常: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
  }
  return r.result.value;
}

export async function allCookies(cdp) {
  const r = await cdp.send('Network.getAllCookies');
  return r.cookies || [];
}

// 导航到 url（在同一个标签页里，避免开一堆标签），返回 cdp
export async function navTo(url) {
  const cdp = await connectPage();
  cdp.events.length = 0;
  const loaded = new Promise((resolve) => {
    const t = setTimeout(resolve, 30000);
    const iv = setInterval(() => {
      if (cdp.events.some((e) => e.method === 'Page.loadEventFired')) {
        clearInterval(iv); clearTimeout(t); resolve();
      }
    }, 150);
    iv.unref?.();
    t.unref?.();
  });
  await cdp.send('Page.navigate', { url });
  await loaded;
  await sleep(1200);
  return cdp;
}

// 取页面的可见文本 + 所有链接的 (文字, href)，一步到位
export async function pageSnapshot(cdp) {
  const raw = await evaluate(
    cdp,
    `(() => {
      const txt = document.body ? document.body.innerText : '';
      const links = Array.from(document.querySelectorAll('a[href]'))
        .map(a => ({ text: (a.innerText || '').trim().slice(0, 120), href: a.href }))
        .filter(l => l.href && !l.href.startsWith('javascript:'));
      const passwordFields = Array.from(document.querySelectorAll('input[name^="password_"], input[name="access_password"]'))
        .map(input => {
          const group = input.closest('.input-group');
          const label = (group?.querySelector('.input-group-text')?.innerText || input.name || '').replace(/\s+/g, ' ').trim();
          return { name: input.name || '', label, value: String(input.value || '').trim() };
        });
      return JSON.stringify({ title: document.title, url: location.href, txt, links, passwordFields });
    })()`
  );
  return JSON.parse(raw);
}

export async function closeBrowser() {
  if (!(await isUp())) return false;
  try {
    const v = await httpJson(`http://127.0.0.1:${PORT}/json/version`);
    const ws = new WebSocket(v.webSocketDebuggerUrl);
    await new Promise((r) => ws.addEventListener('open', r, { once: true }));
    ws.send(JSON.stringify({ id: 1, method: 'Browser.close' }));
    await sleep(1500);
    return true;
  } catch {
    return false;
  }
}

// 百度同名 Cookie 会同时存在于 .baidu.com / .passport.baidu.com / .pan.baidu.com 多个域。
// 转存功能必须用 .pan.baidu.com 那个 STOKEN，拿错了会报「请确认登录参数中已经包含了网盘STOKEN」。
export function pickBaiduCreds(cookies) {
  const named = (n) => cookies.filter((c) => c.name === n);
  const byDomain = (n, dom) => named(n).find((c) => c.domain === dom) || named(n)[0];
  return {
    bduss: byDomain('BDUSS', '.baidu.com')?.value || '',
    stoken: byDomain('STOKEN', '.pan.baidu.com')?.value || '',
    ptoken: byDomain('PTOKEN', '.passport.baidu.com')?.value || '',
  };
}
