// Track waveform: peaks of the current track and where playback is in them.
// Peaks come from /api/waveform (a share guest: /api/share/<token>/peaks) for files the
// server holds (downloads and library roots); every other source has none. Two consumers:
//  - the seek-bar canvas drawn here (burger toggle sf_waveform);
//  - the Waveform visualizer (visualizers/waveform-visualizer.js), which reads
//    globalThis.__SF_WAVE__ — on the main thread this module's object, in the
//    render worker a copy forwarded by visualizer-offscreen.js.
// ui.js feeds onProgress() from setProgressVisual; this module never imports
// ui.js. Both waves are painted once per track and size: the dim one in the bar,
// the lit one in a window whose right edge is the playhead. progress-motion.js
// moves that window on the compositor, so playback redraws nothing here. Hover
// paints nothing: the handle and the tooltip already say where a click would land.

import { state, tracePlayback } from "./state.js";
import { Settings } from "../modules/storage-sync.js";
import * as waveStore from "./waveform-store.js";
import { runWhenVisibleStaggered } from "../utils.js";
import { setProgressMotionTargets, resyncProgressMotion } from "./progress-motion.js";

const MAIN = "25, 227, 177";            // the "Waves" visualizers' accent
const BAR_W = 2;                        // CSS px
const GAP = 1;
const TOP_SHARE = 0.64;                 // upper lobe; the rest mirrors below
const MID_GAP = 1;
const SKIP_MS = 250;                    // tracks flicked past are not worth a decode on the server
const GROW_MS = 500;
const GROOVE_SHARE = 0.12;              // the wave squeezed to the height of the plain bar
const PREFETCH_DELAY_MS = 2500;         // then quietly fetch what plays next
const CACHE_MAX = 48;
const MAX_DPR = 2;
const WAVE_VIS_KEYS = new Set(["waveform-visualizer"]);

// Shared with the visualizer; the offscreen bridge forwards it per frame.
// x0/x1: the seek bar's span as fractions of the player canvas width.
const _wave = { key: null, peaks: null, pct: 0, x0: 0, x1: 1 };
globalThis.__SF_WAVE__ = _wave;
const SPAN_MEASURE_MS = 500;

const bar = document.getElementById("playerBar_bar");
const bufferedLayer = document.getElementById("playerBar_buffered");
const visCanvas = document.getElementById("playerVisualizer");
let _spanAt = 0;

// Where the seek bar sits over the player canvas, so the visualizer draws the
// wave exactly under it. Two rects twice a second: nothing to measure.
function _measureSpan(force = false) {
  if (!bar || !visCanvas) return;
  const now = performance.now();
  if (!force && now - _spanAt < SPAN_MEASURE_MS) return;
  _spanAt = now;
  const b = bar.getBoundingClientRect();
  const c = visCanvas.getBoundingClientRect();
  if (b.width <= 0 || c.width <= 0) return;
  _wave.x0 = Math.max(0, Math.min(1, (b.left - c.left) / c.width));
  _wave.x1 = Math.max(0, Math.min(1, (b.right - c.left) / c.width));
}

let canvas = null;
let ctx = null;
let onCanvas = null;                     // the lit wave, inside the moving window
let onCtx = null;
let _window = null;
let _needsPaint = false;
let _cw = 0;                             // canvas size in device px
let _ch = 0;
let _dpr = 1;
let _key = null;                         // waveform URL the peaks belong to: the file, not the track object
let _file = "";                          // rel path of that file, to spot the same file under a new URL
let _peaks = null;                       // Uint8Array for _key
let _shown = false;                      // seek-bar canvas is on
let _pct = 0;
let _timer = 0;
let _switchedAt = -Infinity;
let _grow = false;                       // the next paint is the wave's first
let _prefetchTimer = 0;
let _sprites = null;                     // { off, on, tops, bots, step }
let _observer = null;
// A tick landing just behind the extrapolated front is normal jitter, not a
// seek: anything smaller than this many device pixels never moves it back.
const BACKSTEP_PX = 4;

const _cache = new Map();                // key -> Uint8Array (insertion-ordered LRU)
const _inflight = new Map();             // key -> Promise (one owner per fetch)
const _failed = new Set();               // sticky: 4xx/5xx never re-asked

function _log(label, detail) {
  tracePlayback(`waveform.${label}`, detail);
}

function _powerSave() {
  return document.body.classList.contains("power-save");
}

function _seekBarOn() {
  return Settings.get("sf_waveform", true) !== false;
}

function _visualizerOn() {
  return WAVE_VIS_KEYS.has(Settings.get("sf_visualizer_style") || "off");
}

function _wanted() {
  return _seekBarOn() || _visualizerOn();
}

// While this device is a remote, the wave is the controlled device's track.
let _remoteTrack = null;
function _track() {
  return window.__REMOTE_CONTROL_ACTIVE__ ? _remoteTrack : state.currentTrack;
}

const _waveUrl = waveStore.urlFor;

function _makeCanvas(w, h) {
  if (typeof OffscreenCanvas !== "undefined") return new OffscreenCanvas(w, h);
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  return c;
}

function _ensureCanvas() {
  if (canvas || !bar) return;
  canvas = document.createElement("canvas");
  canvas.className = "wave-canvas";
  canvas.setAttribute("aria-hidden", "true");
  if (bufferedLayer && bufferedLayer.parentNode === bar) bufferedLayer.after(canvas);
  else bar.prepend(canvas);
  ctx = canvas.getContext("2d", { alpha: true });
  _window = document.createElement("div");
  _window.className = "wave-played";
  _window.setAttribute("aria-hidden", "true");
  onCanvas = document.createElement("canvas");
  onCanvas.className = "wave-canvas";
  _window.appendChild(onCanvas);
  canvas.after(_window);
  onCtx = onCanvas.getContext("2d", { alpha: true });

  const repaint = () => { _needsPaint = true; _paint(); };
  if (typeof ResizeObserver !== "undefined") {
    _observer = new ResizeObserver(() => { if (_resize()) repaint(); });
    _observer.observe(bar);
  } else {
    window.addEventListener("resize", () => { if (_resize()) repaint(); });
  }
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) runWhenVisibleStaggered("waveform.draw", repaint);
  });
}

// Backing store in device pixels; true when the size actually changed.
function _resize() {
  if (!canvas || !bar) return false;
  const dpr = Math.min(MAX_DPR, window.devicePixelRatio || 1);
  const w = Math.round(bar.clientWidth * dpr);
  const h = Math.round((canvas.clientHeight || 0) * dpr);
  if (w === _cw && h === _ch && dpr === _dpr) return false;
  _cw = w;
  _ch = h;
  _dpr = dpr;
  canvas.width = Math.max(1, w);
  canvas.height = Math.max(1, h);
  if (onCanvas) {
    onCanvas.width = canvas.width;
    onCanvas.height = canvas.height;
  }
  _sprites = null;
  return true;
}

function _lobeGradient(g, y0, y1, rgb, a0, a1) {
  const grd = g.createLinearGradient(0, y0, 0, y1);
  grd.addColorStop(0, `rgba(${rgb}, ${a0})`);
  grd.addColorStop(1, `rgba(${rgb}, ${a1})`);
  return grd;
}

// Two sprites per size: the unplayed and the played waveform. A tick is then
// two drawImage calls, however many bars there are.
function _buildSprites() {
  if (!_peaks || _cw <= 0 || _ch <= 0) return null;
  const step = Math.max(1, Math.round((BAR_W + GAP) * _dpr));
  const bw = Math.max(1, Math.round(BAR_W * _dpr));
  const n = Math.max(1, Math.floor((_cw + step - bw) / step));
  const gap = Math.max(1, Math.round(MID_GAP * _dpr));
  const topH = Math.max(2, Math.round((_ch - gap) * TOP_SHARE));
  const botH = Math.max(1, _ch - gap - topH);
  const mid = topH;                     // y of the mirror line
  const tops = new Uint16Array(n);
  const bots = new Uint16Array(n);
  const per = _peaks.length / n;
  for (let i = 0; i < n; i++) {
    const from = Math.floor(i * per);
    const to = Math.max(from + 1, Math.floor((i + 1) * per));
    let v = 0;
    for (let j = from; j < to && j < _peaks.length; j++) if (_peaks[j] > v) v = _peaks[j];
    const r = v / 255;
    tops[i] = r > 0 ? Math.max(1, Math.round(topH * r)) : 1;
    bots[i] = Math.round(botH * r);
  }

  const paint = (rgb, aTop0, aTop1, aBot0, aBot1) => {
    const c = _makeCanvas(_cw, _ch);
    const g = c.getContext("2d");
    g.fillStyle = _lobeGradient(g, 0, mid, rgb, aTop0, aTop1);
    for (let i = 0, x = 0; i < n; i++, x += step) g.fillRect(x, mid - tops[i], bw, tops[i]);
    g.fillStyle = _lobeGradient(g, mid + gap, _ch, rgb, aBot0, aBot1);
    for (let i = 0, x = 0; i < n; i++, x += step) if (bots[i] > 0) g.fillRect(x, mid + gap, bw, bots[i]);
    return c;
  };
  return {
    off: paint("255, 255, 255", 0.30, 0.16, 0.12, 0.03),
    on: paint(MAIN, 0.95, 0.60, 0.38, 0.06),
    tops, bots, step, bw, mid,
  };
}

function _hideSeekBar() {
  if (!_shown) return;
  _shown = false;
  if (bar) bar.classList.remove("has-wave");
  setProgressMotionTargets({ waveWrap: null, waveInner: null });
  if (ctx && _cw > 0) ctx.clearRect(0, 0, canvas.width, canvas.height);
  if (onCtx && _cw > 0) onCtx.clearRect(0, 0, onCanvas.width, onCanvas.height);
  _sprites = null;
}

function _showSeekBar() {
  if (!bar || !_peaks) return;
  _ensureCanvas();
  if (!_shown) _grow = true;
  _shown = true;
  _sprites = null;
  bar.classList.add("has-wave");
  setProgressMotionTargets({ waveWrap: _window, waveInner: onCanvas });
  _resize();
  _needsPaint = true;
  _paint();
}

function _barVisible() {
  // The bar slides out of view with a transform and the canvas is taller than
  // the groove, so its tail would still show above the screen edge. The hide
  // button marks the body; playback marks the bar.
  if (document.body.classList.contains("player-minimized")) return false;
  return !!bar?.closest(".player-bar")?.classList.contains("is-visible");
}

// Paints both waves whole; nothing here follows playback. A bar that is off
// screen has no height yet, so the paint waits for the next tick that finds it.
function _paint() {
  if (!_shown || !_peaks || !ctx || !_needsPaint) return;
  if (document.hidden || !_barVisible()) return;
  _resize();
  if (!_sprites) _sprites = _buildSprites();
  if (!_sprites) return;
  _needsPaint = false;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(_sprites.off, 0, 0);
  onCtx.clearRect(0, 0, onCanvas.width, onCanvas.height);
  onCtx.drawImage(_sprites.on, 0, 0);
  // The window moves in CSS px of the bar's width, which may have just changed.
  resyncProgressMotion();
  if (_grow) _growOut();
}

// The wave rises out of the plain bar, up and down; the compositor does it. A page
// that has just opened shows it standing: nothing there was asked for yet.
function _growOut() {
  _grow = false;
  if (!canvas.animate || navigator.userActivation?.hasBeenActive === false) return;
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  for (const el of [canvas, _window]) {
    el.animate([
      { scale: `1 ${GROOVE_SHARE}`, opacity: 0.6, easing: "cubic-bezier(.35, .2, .35, 1)" },
      { scale: "1 1.12", opacity: 1, offset: 0.62, easing: "ease-in-out" },
      { scale: "1 1", opacity: 1 },
    ], { duration: GROW_MS });
  }
}

function _remember(key, peaks) {
  // The device keeps what the listener actually uses; with the wave switched
  // off nothing is stored at all.
  if (_wanted()) waveStore.put(key, peaks);
  _cache.delete(key);
  _cache.set(key, peaks);
  while (_cache.size > CACHE_MAX) _cache.delete(_cache.keys().next().value);
}

async function _fetchPeaks(url) {
  const resp = await fetch(url, { credentials: "same-origin", priority: "low" });
  if (!resp.ok) {
    const err = new Error(`HTTP ${resp.status}`);
    err.sticky = true;
    throw err;
  }
  const peaks = new Uint8Array(await resp.arrayBuffer());
  if (peaks.length === 0) {
    const err = new Error("empty peaks");
    err.sticky = true;
    throw err;
  }
  return peaks;
}

function _apply(id, peaks) {
  _peaks = peaks;
  _measureSpan(true);
  _wave.key = id;
  _wave.peaks = peaks;
  if (_seekBarOn()) _showSeekBar();
  _log("ready", { id, points: peaks.length });
}

async function _load(id) {
  let p = _inflight.get(id);
  if (!p) {
    p = _fetchPeaks(id).finally(() => _inflight.delete(id));
    _inflight.set(id, p);
  }
  let peaks = null;
  try {
    peaks = await p;
  } catch (e) {
    // Network errors may pass next time; a server verdict stays.
    if (e?.sticky) _failed.add(id);
    _log("fail", { id, error: String(e?.message || e) });
    return;
  }
  _remember(id, peaks);
  if (id === _key) _apply(id, peaks);
}

// The wave of the next track, fetched while this one plays: advancing then
// draws from the cache instead of waiting for the request.
// Queue is imported lazily to keep this module free of a load-time dependency.
function _schedulePrefetch() {
  if (_prefetchTimer) clearTimeout(_prefetchTimer);
  _prefetchTimer = setTimeout(async () => {
    _prefetchTimer = 0;
    if (_powerSave() || !_wanted() || window.__REMOTE_CONTROL_ACTIVE__) return;
    let next = null;
    try {
      const queue = await import("./queue.js");
      next = queue.getNextTrackForPreload();
    } catch {
      return;                              // queue not ready: nothing to warm
    }
    const id = _waveUrl(next);
    if (!id || id === _key || _cache.has(id) || _failed.has(id) || _inflight.has(id)) return;
    _log("prefetch", { id });
    _load(id);
  }, PREFETCH_DELAY_MS);
}

function _switch(id) {
  if (_timer) { clearTimeout(_timer); _timer = 0; }
  _key = id;
  _peaks = null;
  _wave.key = id;
  _wave.peaks = null;
  _hideSeekBar();
  if (!id || _failed.has(id)) return;
  const cached = _cache.get(id);
  if (cached) { _apply(id, cached); _schedulePrefetch(); return; }
  const now = performance.now();
  const flicking = now - _switchedAt < 2 * SKIP_MS;
  _switchedAt = now;
  const ask = () => { _timer = 0; _load(id); };
  _timer = setTimeout(ask, 2 * SKIP_MS); // a device store that never answers
  waveStore.get(id).then((stored) => {
    if (id !== _key || _peaks) return;
    const asked = !_timer;
    if (stored || !asked) { clearTimeout(_timer); _timer = 0; }
    if (stored) {
      _cache.set(id, stored);
      _apply(id, stored);
      _log("stored", { id, points: stored.length });
    } else if (!asked) {
      if (flicking) _timer = setTimeout(ask, SKIP_MS);
      else ask();
    }
  });
  _schedulePrefetch();
}

function _trackFile(t) {
  return t?.library_rel_path || t?.rel_path || "";
}

// Identity is the waveform URL, i.e. the file: the current track object gets
// replaced during playback (library enrichment, queue rebuild, restart) and
// must not reset, refetch or re-reveal a wave that is already the right one.
// Same file under a new URL keeps the picture and just rebinds the id.
function _retarget(t) {
  const id = _waveUrl(t);
  if (id === _key) return;
  const file = _trackFile(t);
  if (id && _peaks && file && file === _file) {
    _key = id;
    _cache.set(id, _peaks);
    _log("rebind", { id });
    return;
  }
  _file = file;
  _switch(id);
}

// Re-evaluates both consumers for the current track, even while paused, when
// no progress tick would come.
function _refresh() {
  if (!_wanted()) { _file = ""; _switch(null); return; }
  _retarget(_track());
  if (!_peaks) return;
  if (_seekBarOn()) _showSeekBar();
  else _hideSeekBar();
}

window.addEventListener("sf:waveform_change", _refresh);
window.addEventListener("sf:visualizer_style_change", _refresh);
// Also sent on release, with this device's own track.
window.addEventListener("player:remote_state", (e) => {
  _remoteTrack = window.__REMOTE_CONTROL_ACTIVE__ ? e.detail?.track || null : null;
  if (_wanted()) _retarget(_track());
});

// Called by ui.js on every progress tick with the fraction shown in the bar.
export function onProgress(pct) {
  if (!bar) return;
  const next = Math.max(0, Math.min(1, Number(pct) || 0));
  const moved = Math.abs(next - _pct) > 0.0005;
  // Hold the front against jitter: a tick arriving behind the last one would
  // pull the fill back a pixel every time.
  const backstep = (_pct - next) * (_cw || 0);
  const shown = backstep > 0 && backstep < BACKSTEP_PX ? _pct : next;
  _pct = shown;
  _wave.pct = _pct;
  // Paused, the render loop rests; a seek asks the bridge for one redraw burst.
  if (moved && state.lastKnownPaused && _peaks && _visualizerOn()) {
    window.dispatchEvent(new CustomEvent("sf:wave_seek"));
  }
  if (!_wanted()) {
    if (_key !== null) { _file = ""; _switch(null); }
    return;
  }
  _retarget(_track());
  if (_peaks && _visualizerOn()) _measureSpan();
  if (_shown && _needsPaint) _paint();
}
