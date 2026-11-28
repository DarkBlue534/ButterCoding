import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ReviewError } from './review-store.mjs';
import { t2s } from './t2s.mjs';

const WORKER = fileURLToPath(new URL('../tools/metadata-translator.py', import.meta.url));
const ROOT = fileURLToPath(new URL('../', import.meta.url));
const CONFIG = new URL('../out/metadata-translator/config.json', import.meta.url);
const TARGET = 'zh-Hans';
const INPUT_LIMIT = 12_000;
const TEXT_LIMIT = 16_000;
const STDOUT_LIMIT = 64 * 1024;
const STDERR_LIMIT = 8 * 1024;
const BAD_CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u;

const invalid = () => new ReviewError('简介须为非空纯文本且不超过 12000 个字符。', 400, 'METADATA_TRANSLATION_INVALID');
const unsupported = () => new ReviewError('离线翻译目前仅支持将英文或日文简介译为简体中文。', 422, 'METADATA_TRANSLATION_UNSUPPORTED');
const unavailable = () => new ReviewError('本地翻译不可用。请检查 METADATA_TRANSLATOR_PYTHON 或本地翻译配置，并确认工作区内的依赖和 Argos 模型已安装。', 503, 'METADATA_TRANSLATION_UNAVAILABLE');
const timeout = () => new ReviewError('本地翻译超时。可缩短简介或稍后重试；仍可查看原文。', 504, 'METADATA_TRANSLATION_TIMEOUT');
const busy = () => new ReviewError('本地翻译正忙或请求太频繁，请稍后重试。', 429, 'METADATA_TRANSLATION_BUSY');
const failed = () => new ReviewError('本地翻译未生成可用的译文。可缩短简介后重试，或查看原文。', 502, 'METADATA_TRANSLATION_FAILED');

function language(value) {
  if (typeof value !== 'string' || value.length > 32) return null;
  const match = /^(en|ja)(?:-[a-z]{2}|-\d{3})?$/i.exec(value);
  return match?.[1].toLowerCase();
}

function pythonExecutable(value) {
  let configured = value ?? process.env.METADATA_TRANSLATOR_PYTHON;
  if (configured == null) {
    try { configured = JSON.parse(readFileSync(CONFIG, 'utf8').replace(/^\uFEFF/, '')).pythonPath; }
    catch { throw unavailable(); }
  }
  if (typeof configured !== 'string' || !isAbsolute(configured) || /[\0\r\n]/u.test(configured)) throw unavailable();
  return configured;
}

function integerOption(value, fallback, min, max) {
  const number = value ?? fallback;
  if (!Number.isSafeInteger(number) || number < min || number > max) throw new TypeError('Invalid metadata translator limit');
  return number;
}

/** Create a bounded, workspace-local Argos translator. source and id do not leave the caller. */
export function createMetadataTranslator(options = {}) {
  const timeoutMs = integerOption(options.timeoutMs, 30_000, 1, 120_000);
  const refillMs = integerOption(options.refillMs, 2_000, 1, 60_000);
  const burst = integerOption(options.burst, 3, 1, 10);
  // Injection for tests; all normal calls execute the fixed Python entry.
  const launch = options.spawn ?? spawn;
  let active = false;
  let credits = burst;
  let last = performance.now();
  return async function translate({ text, sourceLanguage, targetLanguage } = {}) {
    const from = language(sourceLanguage);
    if (!from || targetLanguage !== TARGET) throw unsupported();
    if (typeof text !== 'string' || text.length > INPUT_LIMIT || !text.trim() || !text.isWellFormed() || BAD_CONTROL.test(text)) throw invalid();
    const now = performance.now();
    credits = Math.min(burst, credits + (now - last) / refillMs);
    last = now;
    if (active || credits < 1) throw busy();
    const python = pythonExecutable(options.pythonPath);
    credits -= 1;
    active = true;
    return new Promise((resolve, reject) => {
      let child;
      try {
        child = launch(python, ['-I', '-B', '-X', 'utf8', WORKER], {
          cwd: ROOT, stdio: ['pipe', 'pipe', 'pipe'], shell: false, windowsHide: true,
        });
      } catch {
        active = false;
        reject(unavailable());
        return;
      }
      const chunks = [];
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let settled = false;
      const timer = setTimeout(() => stop(timeout()), timeoutMs);
      function finish(error, result) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve(result);
      }
      function stop(error) {
        if (settled) return;
        finish(error);
        // Keep the slot reserved until 'close', even if a kill fails.
        child.stdin.destroy();
        try { child.kill('SIGKILL'); } catch { /* don't propagate child diagnostics */ }
      }
      child.on('error', () => finish(unavailable()));
      child.stdin.on('error', () => { /* the process exit/timeout determines the public error */ });
      child.stdout.on('data', (chunk) => {
        if (settled) return;
        stdoutBytes += chunk.length;
        if (stdoutBytes > STDOUT_LIMIT) stop(failed());
        else chunks.push(chunk);
      });
      child.stderr.on('data', (chunk) => {
        stderrBytes += chunk.length;
        if (stderrBytes > STDERR_LIMIT) stop(failed());
      });
      child.on('close', (code) => {
        active = false;
        if (settled) return;
        if (code !== 0) { finish(failed()); return; }
        try {
          const reply = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
          if (reply.error === 'unavailable') { finish(unavailable()); return; }
          if (typeof reply.text !== 'string' || !reply.text.trim() || !reply.text.isWellFormed()
              || reply.text.length > TEXT_LIMIT || BAD_CONTROL.test(reply.text)) throw failed();
          const translated = t2s(reply.text);
          if (translated.length > TEXT_LIMIT) throw failed();
          finish(null, { text: translated, language: TARGET, provider: 'argos' });
        } catch { finish(failed()); }
      });
      child.stdin.end(JSON.stringify({ text, sourceLanguage: from, targetLanguage: TARGET }));
    });
  };
}
