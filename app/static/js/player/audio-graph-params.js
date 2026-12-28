import { hasActiveBand } from "./eq-presets-apo.js";
// AudioParam plumbing shared by the core chain and the FX stage: ramping without
// zipper noise, collapsing a settled timeline back to a constant, ducking the tail
// before a graph mutation, and the post-limiter that follows whatever is switched on.
//
// Split out of audio-graph.js so the FX stage can be a separate file without either
// side importing the other. Every body here is the original, moved unchanged.

import { Settings } from "../modules/storage-sync.js";

function _num(key, def) {
  const v = parseFloat(Settings.get(key) || String(def));
  return Number.isFinite(v) ? v : def;
}

// Anything that can push the level up arms the limiter. The EQ and the widener
// used to be left out; a +12 dB band on loud material then clipped at the
// output. Below the ceiling the armed stage is transparent.
// Any boost of the preamp counts: a 4% one used to leave a full-scale peak
// above 0 dBFS unprotected. Mirrors PREAMP_BOOST in params.rs.
export function hasLimiterNeed(s) {
  return s.preamp > 1.0001 ||
    s.eqEnabled || (s.peqEnabled === true && hasActiveBand(s.peqBands)) || s.wideEnabled ||
    s.loudEnabled || s.compEnabled || s.bassEnabled || s.morebassEnabled || s.crystalEnabled ||
    s.slowSmoothEnabled || s.warmEnabled || s.reverbEnabled;
}

// setTargetAtTime is an asymptotic approach that never formally ends, so its
// event stays in the AudioParam timeline for the rest of the session. While any
// event is there the param is "sample accurate" and Chromium recomputes biquad
// coefficients per SAMPLE instead of per quantum — measured +38% render cost on
// the 31-band EQ alone, paid forever for a ramp that finished in 100ms.
// Collapsing the timeline back to a constant once the ramp has converged
// restores the fast path (measured: 896ms -> 648ms per 30s of audio).
const SETTLE_TC_FACTOR = 7;

function _runSettle(h) {
  h._settleTimer = null;
  // A duck is in flight (_mutateQuiet): collapsing the timeline now would slam
  // the ducked gain back to its target mid-ramp — exactly the step the duck
  // exists to prevent. Wait for the window to close instead.
  if (h._quietTimer) {
    h._settleDelay = 120;
    h._settleTimer = setTimeout(() => _runSettle(h), 120);
    return;
  }
  h._settleDelay = 0;
  const pending = h._settle;
  h._settle = new Map();
  for (const [param, value] of pending) {
    try {
      param.cancelScheduledValues(0);
      param.value = value;
    } catch {}
  }
}

function _scheduleSettle(h, param, value, tc) {
  if (h.offline) return;
  if (!h._settle) h._settle = new Map();
  h._settle.set(param, value);
  const delay = Math.max(60, tc * SETTLE_TC_FACTOR * 1000 + 30);
  h._settleDelay = Math.max(h._settleDelay || 0, delay);
  if (h._settleTimer) clearTimeout(h._settleTimer);
  h._settleTimer = setTimeout(() => _runSettle(h), h._settleDelay);
}

function _set(h, param, v, immediate, tc) {
  if (immediate) {
    try { param.cancelScheduledValues(0); } catch {}
    param.setValueAtTime(v, h.ctx.currentTime);
    return;
  }
  param.setTargetAtTime(v, h.ctx.currentTime, tc);
  _scheduleSettle(h, param, v, tc);
}

// Rewiring the live signal path steps amplitude and phase between two samples,
// which is an audible click. Duck the chain output, mutate, ramp back.
const QUIET_RAMP_S = 0.012;

function _mutateQuiet(h, fn) {
  if (!h.outGain || h.offline) { fn(); return; }
  if (!h._quietPending) h._quietPending = [];
  h._quietPending.push(fn);
  if (h._quietTimer) return;
  const g = h.outGain.gain;
  const t = h.ctx.currentTime;
  try {
    g.cancelScheduledValues(0);
    g.setValueAtTime(g.value, t);
    g.linearRampToValueAtTime(0, t + QUIET_RAMP_S);
  } catch {}
  h._quietTimer = setTimeout(() => {
    h._quietTimer = null;
    const jobs = h._quietPending;
    h._quietPending = [];
    for (const job of jobs) {
      try { job(); } catch (e) { console.warn("[AudioGraph] quiet mutation failed", e); }
    }
    const t2 = h.ctx.currentTime;
    try {
      g.cancelScheduledValues(0);
      g.setValueAtTime(0, t2);
      g.linearRampToValueAtTime(1, t2 + QUIET_RAMP_S);
    } catch {}
    _scheduleSettle(h, g, 1, QUIET_RAMP_S);
  }, QUIET_RAMP_S * 1000 + 10);
}

// A neutral node still costs a full render quantum every quantum, so "off" has
// to mean "out of the graph" (the pattern the reverb convolver already uses).
function _setSerialBypass(h, flag, src, node, dst, bypass) {
  if (h[flag] === bypass) return;
  h[flag] = bypass;
  try {
    if (bypass) {
      src.disconnect(node);
      node.disconnect(dst);
      src.connect(dst);
    } else {
      src.disconnect(dst);
      src.connect(node);
      node.connect(dst);
    }
  } catch (e) {
    console.warn("[AudioGraph] serial bypass failed", flag, e);
  }
}

// Disconnecting a parallel tap is only silent once its mix gain has reached 0,
// so the tear-down has to wait for the ramp it follows.
function _afterRamp(h, key, tc, immediate, fn) {
  if (!h._tapTimers) h._tapTimers = {};
  if (h._tapTimers[key]) {
    clearTimeout(h._tapTimers[key]);
    h._tapTimers[key] = null;
  }
  if (immediate || h.offline) { fn(); return; }
  h._tapTimers[key] = setTimeout(() => {
    h._tapTimers[key] = null;
    fn();
  }, Math.max(60, tc * SETTLE_TC_FACTOR * 1000 + 30));
}

function _cancelAfterRamp(h, key) {
  if (h._tapTimers && h._tapTimers[key]) {
    clearTimeout(h._tapTimers[key]);
    h._tapTimers[key] = null;
  }
}

// The limiter's curve: hard knee at 20:1 from -3 dB. The old -3 / knee 6 / 14:1
// let +6 dBFS from Loud out at +0.4 dBFS, into clipping.
const LIMITER_THRESHOLD_DB = -3;
const LIMITER_RATIO = 20;
// Blink's makeup for that curve: the full-range gain is the curve at 0 dBFS,
// threshold + (0 - threshold) / ratio, inverted and raised to the 0.6 power.
// It is applied inside the node and cannot be switched off, so a trim gain
// after the node takes exactly it back out — arming the limiter must not make
// everything 1.7 dB louder.
const LIMITER_MAKEUP_DB = 0.6 * -(LIMITER_THRESHOLD_DB + (0 - LIMITER_THRESHOLD_DB) / LIMITER_RATIO);
const LIMITER_TRIM = Math.pow(10, -LIMITER_MAKEUP_DB / 20);

export function applyPostLimiter(h, immediate = false) {
  if (!h.postLimiter) return;
  // The "car" voicing is the stage as it was before 2026-09-07: soft knee,
  // 14:1, the browser's makeup left in — the sound to compare against.
  const car = h.settings.voicing === "car";
  if (hasLimiterNeed(h.settings)) {
    _set(h, h.postLimiter.threshold, LIMITER_THRESHOLD_DB, immediate, 0.04);
    _set(h, h.postLimiter.knee, car ? 6 : 0, immediate, 0.04);
    _set(h, h.postLimiter.ratio, car ? 14 : LIMITER_RATIO, immediate, 0.04);
    _set(h, h.postLimiter.attack, 0.002, immediate, 0.04);
    _set(h, h.postLimiter.release, 0.08, immediate, 0.04);
    if (h.limiterTrim) _set(h, h.limiterTrim.gain, car ? 1 : LIMITER_TRIM, immediate, 0.04);
  } else {
    _set(h, h.postLimiter.threshold, 0, immediate, 0.04);
    _set(h, h.postLimiter.knee, 0, immediate, 0.04);
    _set(h, h.postLimiter.ratio, 1, immediate, 0.04);
    if (h.limiterTrim) _set(h, h.limiterTrim.gain, 1, immediate, 0.04);
  }
}

// Readable names outside; the bodies above keep the ones they were written with.
export {
  _num as numSetting,
  _set as setParam,
  _mutateQuiet as mutateQuiet,
  _setSerialBypass as setSerialBypass,
  _afterRamp as afterRamp,
  _cancelAfterRamp as cancelAfterRamp,
};
