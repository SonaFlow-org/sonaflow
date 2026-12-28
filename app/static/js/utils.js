/**
 * Utilities for SonaFlow
 */

// Anything running on visibilitychange competes with the audio render thread
// right when Android is also snapshotting the window and dropping the process
// priority — that pile-up is audible as a click. Defer it.
export function runIdle(fn, timeout = 2000) {
  if (typeof window.requestIdleCallback === "function") {
    window.requestIdleCallback(() => fn(), { timeout });
  } else {
    setTimeout(fn, 0);
  }
}

// Returning to the page is the same pinch point as leaving it: each module's
// catch-up work gets its own idle slot, spaced apart, instead of one burst.
// Keyed so a quick hide/show does not queue the same work twice.
const VISIBLE_STEP_GAP_MS = 120;
const _visibleSteps = new Map();
let _visibleStepsRunning = false;

function _runNextVisibleStep() {
  const next = _visibleSteps.entries().next();
  if (next.done) { _visibleStepsRunning = false; return; }
  const [key, fn] = next.value;
  _visibleSteps.delete(key);
  runIdle(() => {
    if (document.visibilityState === "visible") {
      try { fn(); } catch (e) { console.warn(`[visible] ${key} failed`, e); }
    }
    setTimeout(_runNextVisibleStep, VISIBLE_STEP_GAP_MS);
  });
}

export function runWhenVisibleStaggered(key, fn) {
  _visibleSteps.set(key, fn);
  if (_visibleStepsRunning) return;
  _visibleStepsRunning = true;
  setTimeout(_runNextVisibleStep, VISIBLE_STEP_GAP_MS);
}

export function formatBytes(bytes) {
  if (!bytes) return "0B";
  const units = ["B", "KB", "MB", "GB"];
  let i = 0; let v = bytes;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(v < 10 && i > 0 ? 1 : 0)}${units[i]}`;
}

export function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

export function cssEscape(s) {
  if (window.CSS && CSS.escape) return CSS.escape(s);
  return String(s).replace(/[^a-zA-Z0-9_-]/g, (c) => `\\${c}`);
}

export function getCookie(name) {
  const value = `; ${document.cookie}`;
  const parts = value.split(`; ${name}=`);
  if (parts.length === 2) return parts.pop().split(';').shift();
}

// Fail fast on half-dead connections (network/provider switch) instead of
// hanging for the OS TCP timeout. opts.timeoutMs overrides; 0 disables.
const DEFAULT_FETCH_TIMEOUT_MS = 20000;

// Compress a JSON/text body only when it actually pays off. Text compresses
// very predictably with gzip (repeated keys/punctuation/digits => comfortably
// over 50% smaller past a couple KB), so we don't need to compress a trial run
// just to measure the ratio — that costs the same CPU as compressing for real.
// Below COMPRESS_MIN_SIZE the fixed gzip overhead (header/footer, Huffman
// tables) isn't worth paying for; above it, it reliably is.
const COMPRESS_MIN_SIZE = 8192;

export async function compressJsonIfWorthwhile(bodyStr) {
  if (typeof CompressionStream === "undefined" || bodyStr.length < COMPRESS_MIN_SIZE) {
    return { body: bodyStr, headers: {} };
  }
  try {
    const cs = new CompressionStream("gzip");
    const blob = await new Response(new Blob([bodyStr]).stream().pipeThrough(cs)).blob();
    return { body: blob, headers: { "Content-Encoding": "gzip" } };
  } catch {
    return { body: bodyStr, headers: {} };
  }
}

// fetchWithCsrf wrapper that gzips the JSON body only when it's worthwhile
// (see compressJsonIfWorthwhile). Small requests (deltas, single toggles) go
// through untouched; large ones (batch id lists) get gzipped when it helps.
export async function postJsonSmart(url, payload, opts = {}) {
  const bodyStr = JSON.stringify(payload);
  const { body, headers } = await compressJsonIfWorthwhile(bodyStr);
  return fetchWithCsrf(url, {
    ...opts,
    method: opts.method || "POST",
    headers: { "Content-Type": "application/json", ...headers, ...(opts.headers || {}) },
    body,
  });
}

export const isDemo = () => !!window.SF_EDITION?.demo;

// A right the server did not mention is allowed: older servers send none.
export const userCan = (right) => window._me?.rights?.[right] !== false;

// 18+ marks live on server-library tracks; the play edition has no server library.
export const hasAdultMarks = () => !window.SF_EDITION?.play;
export const canMarkAdult = () => hasAdultMarks() && userCan("can_mark_18plus");

// The demo server refuses these (manifest demo_refuse); asking would only
// print a network error, so the client answers for it.
export function demoRefused(method, url) {
  const rules = window.SF_EDITION?.demo_refuse;
  if (!rules?.length) return false;
  let path;
  try { path = new URL(url, location.href).pathname; } catch { return false; }
  const verb = String(method || 'GET').toUpperCase();
  return rules.some((rule) => {
    const i = rule.lastIndexOf(' ');
    const ruleVerb = i > 0 ? rule.slice(0, i) : '';
    const prefix = i > 0 ? rule.slice(i + 1) : rule;
    if (ruleVerb && ruleVerb !== verb) return false;
    return prefix.endsWith('/')
      ? path.startsWith(prefix)
      : path === prefix || path.startsWith(prefix + '/') || path.startsWith(prefix + '-');
  });
}

function _demoRefusal() {
  return Promise.resolve(new Response(JSON.stringify({ error: 'demo', detail: 'Not available in the demo' }), {
    status: 403, headers: { 'Content-Type': 'application/json' },
  }));
}

export function fetchWithCsrf(url, opts = {}) {
  const method = opts.method || 'GET';
  if (demoRefused(method, url)) return _demoRefusal();
  if (['POST', 'PUT', 'DELETE', 'PATCH'].includes(method.toUpperCase())) {
    const csrfToken = getCookie('sf_csrf');
    if (csrfToken) {
      if (!opts.headers) opts.headers = {};
      opts.headers['X-CSRF-Token'] = csrfToken;
    }
  }
  const timeoutMs = opts.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  delete opts.timeoutMs;
  if (timeoutMs > 0) {
    // AbortSignal.timeout/any are native, target = modern PWA (Chrome). No polyfill.
    const t = AbortSignal.timeout(timeoutMs);
    opts.signal = (opts.signal && typeof AbortSignal.any === 'function')
      ? AbortSignal.any([opts.signal, t])
      : (opts.signal || t);
  }
  return fetch(url, opts);
}

// The page that holds a row of another device's list: the match nearest to its place
// there (a track may repeat), or that place itself when the row is not here.
export function pageOfRemoteRow(keys, key, index, pageSize) {
  let at = -1;
  keys.forEach((k, i) => {
    if (k === key && (at < 0 || Math.abs(i - index) < Math.abs(at - index))) at = i;
  });
  if (at < 0) at = Math.min(index, Math.max(0, keys.length - 1));
  return Math.floor(at / pageSize) + 1;
}
