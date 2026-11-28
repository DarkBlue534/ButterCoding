// metadata-cover-proxy.mjs —— 受控的 DLsite/VNDB 封面代理
import { ReviewError } from './review-store.mjs';

const ALLOWED_HOSTS = new Set(['img.dlsite.jp', 't.vndb.org', 's.vndb.org', 'img.achost.top']);
const MAX_BYTES = 5 * 1024 * 1024;
const cache = new Map();

function allowed(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && ALLOWED_HOSTS.has(url.hostname);
  } catch { return false; }
}

export async function fetchMetadataCover(value) {
  if (!allowed(value)) throw new ReviewError('封面地址不在允许的 DLsite/VNDB 域名内', 400, 'META_COVER_URL');
  const cached = cache.get(value);
  if (cached && Date.now() - cached.at < 60 * 60 * 1000) return cached;
  const headers = { accept: 'image/*', 'user-agent': 'GameLibrary/0.1' };
  try { if (new URL(value).hostname === 'img.achost.top') headers.referer = 'https://2dfan.com/'; } catch { /* validated above */ }
  const response = await fetch(value, {
    redirect: 'follow', signal: AbortSignal.timeout(20_000), headers,
  });
  if (!allowed(response.url)) throw new ReviewError('封面被重定向到非允许域名', 400, 'META_COVER_REDIRECT');
  if (!response.ok) throw new ReviewError(`封面下载失败 HTTP ${response.status}`, 502, 'META_COVER_HTTP');
  const type = response.headers.get('content-type') ?? '';
  if (!type.startsWith('image/')) throw new ReviewError('远程封面不是图片', 415, 'META_COVER_TYPE');
  const buffer = Buffer.from(await response.arrayBuffer());
  if (!buffer.length || buffer.length > MAX_BYTES) throw new ReviewError('封面为空或超过 5MB', 413, 'META_COVER_SIZE');
  const entry = { at: Date.now(), type, buffer };
  cache.set(value, entry);
  if (cache.size > 120) cache.delete(cache.keys().next().value);
  return entry;
}
