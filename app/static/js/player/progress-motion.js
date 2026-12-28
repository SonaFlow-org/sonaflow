// Progress on the compositor. While a track plays and the visualizer loop runs
// (the screen is being redrawn every frame anyway), one linear animation per
// play / seek / rate change carries the fill, the played part of the wave and
// the handle to the end of the track; the page writes nothing per frame and a
// progress tick only checks for drift. Paused, dragged, of unknown length (live
// streams) or without the Web Animations API, every tick writes plain
// transforms instead — as it does whenever the visualizer is not drawing: the
// animation alone kept an idle iPhone screen compositing at 60 fps (~+25% of a
// core). ui.js registers the fill and the handle, waveform.js the wave window,
// the bridge switches smoothness; this module imports nothing.

const DRIFT_S = 0.3;
const CAN_ANIMATE = typeof Element !== "undefined" && typeof Element.prototype.animate === "function";

const _targets = { fill: null, handle: null, waveWrap: null, waveInner: null };
const _anims = new Map();
let _handleShown = false;
let _smooth = false;
let _run = null;                 // { p0, t0, rate, dur } while animating
let _last = { pct: 0, dur: 0, rate: 1, playing: false };
let _written = new Map();        // target name -> last static transform

function _waveWidth() {
  return _targets.waveInner?.parentElement?.parentElement?.clientWidth || 0;
}

function _transformFor(name, p) {
  switch (name) {
    case "fill": return `scaleX(${p})`;
    case "handle": return `translateX(${p * 100}%)`;
    // The window's right edge is the playhead; the canvas inside is moved back
    // by the same amount so the wave itself stays put.
    case "waveWrap": return `translateX(${(p - 1) * _waveWidth()}px)`;
    case "waveInner": return `translateX(${(1 - p) * _waveWidth()}px)`;
    default: return "";
  }
}

function _active(name) {
  const el = _targets[name];
  if (!el) return null;
  if (name === "handle" && !_handleShown) return null;
  return el;
}

function _cancel(name) {
  const a = _anims.get(name);
  if (a) { a.cancel(); _anims.delete(name); }
}

function _writeStatic(p, force) {
  for (const name of Object.keys(_targets)) {
    const el = _active(name);
    if (!el) continue;
    _cancel(name);
    const t = _transformFor(name, p);
    if (!force && _written.get(name) === t) continue;
    el.style.transform = t;
    _written.set(name, t);
  }
}

function _start(p, dur, rate, now) {
  const ms = ((1 - p) * dur / rate) * 1000;
  if (!(ms > 0)) { _run = null; _writeStatic(p, true); return; }
  _run = { p0: p, t0: now, rate, dur };
  for (const name of Object.keys(_targets)) {
    const el = _active(name);
    if (!el) continue;
    _cancel(name);
    const from = _transformFor(name, p);
    el.style.transform = from;
    _written.set(name, from);
    _anims.set(name, el.animate(
      [{ transform: from }, { transform: _transformFor(name, 1) }],
      { duration: ms, easing: "linear", fill: "forwards" },
    ));
  }
}

function _expected(now) {
  if (!_run) return _last.pct;
  return Math.min(1, _run.p0 + ((now - _run.t0) / 1000) * _run.rate / _run.dur);
}

/** Called on every progress tick and seek with where playback is now. */
export function updateProgressMotion(pct, { dur = 0, rate = 1, playing = false, force = false } = {}) {
  const now = performance.now();
  _last = { pct, dur, rate, playing };
  const animate = CAN_ANIMATE && _smooth && playing && Number.isFinite(dur) && dur > 0 && rate > 0;
  if (!animate) {
    _run = null;
    _writeStatic(pct, force);
    return;
  }
  if (_run && !force && _run.rate === rate && _run.dur === dur &&
      Math.abs(_expected(now) - pct) * dur < DRIFT_S) return;
  _start(pct, dur, rate, now);
}

/** Stops the targets where the animation has them: pause and end, when ticks stop too. */
export function freezeProgressMotion() {
  if (!_run) return;
  const p = _expected(performance.now());
  _run = null;
  _last = { ..._last, pct: p, playing: false };
  _writeStatic(p, true);
}

/** On while the visualizer loop draws; off freezes the bar for the plain ticks. */
export function setProgressMotionSmooth(on) {
  const next = !!on;
  if (next === _smooth) return;
  _smooth = next;
  if (!next) freezeProgressMotion();
}

/** Starts the targets over from where playback is: after a target appears or resizes. */
export function resyncProgressMotion() {
  const now = performance.now();
  _written = new Map();
  if (_run) _start(_expected(now), _run.dur, _run.rate, now);
  else _writeStatic(_last.pct, true);
}

export function setProgressMotionTargets(targets) {
  for (const [name, el] of Object.entries(targets)) {
    if (_targets[name] === el) continue;
    _cancel(name);
    _targets[name] = el || null;
    _written.delete(name);
  }
  resyncProgressMotion();
}

/** The handle's dot is invisible unless hovered or dragged; it only moves then. */
export function setProgressHandleShown(on) {
  const next = !!on;
  if (next === _handleShown) return;
  _handleShown = next;
  if (!next) { _cancel("handle"); return; }
  const now = performance.now();
  const p = _expected(now);
  if (_run && _targets.handle) {
    const ms = ((1 - p) * _run.dur / _run.rate) * 1000;
    const from = _transformFor("handle", p);
    _targets.handle.style.transform = from;
    if (ms > 0) {
      _anims.set("handle", _targets.handle.animate(
        [{ transform: from }, { transform: _transformFor("handle", 1) }],
        { duration: ms, easing: "linear", fill: "forwards" },
      ));
    }
  } else if (_targets.handle) {
    _targets.handle.style.transform = _transformFor("handle", _last.pct);
  }
  _written.set("handle", _transformFor("handle", p));
}
