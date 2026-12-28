// Playback timers: delayed start ("alarm") and delayed stop ("sleep").
// Targets are absolute wall-clock stamps in localStorage, so a throttled or
// frozen tab resumes the countdown instead of losing it: never
// count down by decrementing an in-memory value.

import { state, tracePlayback } from "./state.js";
import { audioA, audioB, getActiveMedia } from "./ui.js";
import { togglePlayPause } from "./media.js";
import { applyVolPct } from "./controls.js";
import { setAudioVolume } from "./visualizer-bridge.js";
import { Settings } from "../modules/storage-sync.js";

export const TIMER_START = "start";
export const TIMER_STOP = "stop";

const KEYS = { [TIMER_START]: "sf_timer_start_at", [TIMER_STOP]: "sf_timer_stop_at" };
const FADE_KEYS = { [TIMER_START]: "sf_timer_fade_in", [TIMER_STOP]: "sf_timer_fade_out" };
const FADE_DEFAULTS = { [TIMER_START]: 5, [TIMER_STOP]: 10 };
export const FADE_MAX_S = 120;
const TICK_MS = 1000;
const LATE_TOLERANCE_MS = 15 * 60 * 1000;
const FADE_STEP_MS = 200;

const _targets = { [TIMER_START]: 0, [TIMER_STOP]: 0 };
let _ticker = 0;
let _fadeTimer = 0;
let _fadeFrom = null;

function _readStored(kind) {
  try {
    const raw = localStorage.getItem(KEYS[kind]);
    const at = raw ? Number(raw) : 0;
    return Number.isFinite(at) && at > 0 ? at : 0;
  } catch {
    return 0;
  }
}

function _persist(kind) {
  try {
    if (_targets[kind]) localStorage.setItem(KEYS[kind], String(_targets[kind]));
    else localStorage.removeItem(KEYS[kind]);
  } catch {}
  _tellShell();
}

function _emitChange() {
  window.dispatchEvent(new CustomEvent("sf:playback_timer_change", { detail: { ..._targets } }));
}

export function getTimerAt(kind) { return _targets[kind] || 0; }

export function setTimerAt(kind, atMs) {
  const at = Number(atMs);
  if (!Number.isFinite(at) || at <= Date.now()) return false;
  _targets[kind] = at;
  _persist(kind);
  tracePlayback("timers.set", { kind, at: new Date(at).toISOString() });
  _ensureTicker();
  _emitChange();
  return true;
}

export function clearTimer(kind) {
  if (!_targets[kind]) return;
  _targets[kind] = 0;
  _persist(kind);
  tracePlayback("timers.clear", { kind });
  if (kind === TIMER_STOP) cancelFade();
  _emitChange();
  _stopTickerIfIdle();
}

// ---------- fade ----------

// Ramp length in seconds, 0 = instant. Kept out of applyVolPct so the ramp
// never rewrites the stored sf_volume — the final applyVolPct does that once.
export function getFadeSeconds(kind) {
  const raw = Settings.get(FADE_KEYS[kind], String(FADE_DEFAULTS[kind]));
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return FADE_DEFAULTS[kind];
  return Math.min(FADE_MAX_S, Math.round(n));
}

export function setFadeSeconds(kind, seconds) {
  const n = Number(seconds);
  const safe = Number.isFinite(n) ? Math.min(FADE_MAX_S, Math.max(0, Math.round(n))) : FADE_DEFAULTS[kind];
  Settings.set(FADE_KEYS[kind], String(safe));
  return safe;
}

function _setRawVolume(v) {
  audioA.volume = v;
  audioB.volume = v;
  const mel = getActiveMedia();
  if (mel) mel.volume = v;
  setAudioVolume(v);
}

function cancelFade({ restore = true } = {}) {
  if (!_fadeTimer) return;
  clearInterval(_fadeTimer);
  _fadeTimer = 0;
  _holdPage(false);
  const from = _fadeFrom;
  _fadeFrom = null;
  if (restore && from !== null) applyVolPct(from);
}

function _fadeOutAndPause(mel) {
  if (_fadeTimer) return;
  const seconds = getFadeSeconds(TIMER_STOP);
  const from = typeof mel.volume === "number" ? mel.volume : 1;
  tracePlayback("timers.fade_out", { from, seconds });

  if (seconds <= 0) {
    if (!mel.paused) togglePlayPause();
    return;
  }

  const startedAt = performance.now();
  _fadeFrom = from;
  _holdPage(true);

  const finish = (pause) => {
    cancelFade({ restore: false });
    if (pause && !mel.paused) togglePlayPause();
    // togglePlayPause fades and pauses ~100ms later; restore after that
    setTimeout(() => applyVolPct(from), 250);
  };

  _fadeTimer = setInterval(() => {
    // user paused mid-fade - nothing left to stop
    if (mel.paused) { finish(false); return; }
    const p = Math.min(1, (performance.now() - startedAt) / (seconds * 1000));
    _setRawVolume(from * (1 - p));
    if (p >= 1) finish(true);
  }, FADE_STEP_MS);
}

// Waking up to music at full volume is the whole problem this solves: start
// silent and climb, so the alarm eases in instead of detonating.
function _fadeInAndPlay(mel) {
  const seconds = getFadeSeconds(TIMER_START);
  const target = typeof mel.volume === "number" ? mel.volume : 1;
  tracePlayback("timers.fade_in", { target, seconds });

  if (!mel || seconds <= 0 || _fadeTimer) {
    togglePlayPause();
    return;
  }

  _fadeFrom = target;
  _holdPage(true);
  _setRawVolume(0);
  togglePlayPause();

  const startedAt = performance.now();
  _fadeTimer = setInterval(() => {
    // user hit pause mid-ramp — stop climbing and give the volume back
    if (mel.paused) {
      cancelFade({ restore: false });
      applyVolPct(target);
      return;
    }
    const p = Math.min(1, (performance.now() - startedAt) / (seconds * 1000));
    _setRawVolume(target * p);
    if (p >= 1) {
      cancelFade({ restore: false });
      applyVolPct(target);
    }
  }, FADE_STEP_MS);
}

// ---------- firing ----------

// The lock-screen card disappears when the alarm fires: the platform drops the
// media session it had while paused. Rebuild it right after playback starts —
// without a session there is no audio focus to keep the playback alive.
function _refreshMediaSession() {
  const track = state.currentTrack;
  if (!track) return;
  import("./session.js").then((m) => {
    m.updateMediaSession(track, { force: true });
    m.setMediaSessionPlaybackState("playing", { force: true });
    m.updateMediaSessionPosition();
  }).catch(() => {});
}

function _remote(action) {
  import("../modules/remote/controller-role.js")
    .then(m => m.remoteCommand(action).catch(() => {}))
    .catch(() => {});
}

function _fireStart(now) {
  const at = _targets[TIMER_START];
  if (!at || now < at) return;

  if (now - at > LATE_TOLERANCE_MS) {
    clearTimer(TIMER_START);
    tracePlayback("timers.start_missed", { late: now - at });
    _toast("player.timer.missed", "error");
    return;
  }

  if (window.__REMOTE_CONTROL_ACTIVE__) {
    clearTimer(TIMER_START);
    import("../modules/remote/mirror.js")
      .then(m => { if (m.getMirror()?.paused) _remote("resume"); })
      .catch(() => {});
    return;
  }

  const mel = getActiveMedia();
  // Session restore may still be loading the track - keep waiting inside the
  // tolerance window instead of firing into an empty player.
  if (!state.currentTrack && !mel?.src) return;

  tracePlayback("timers.start_fire", { track: state.currentTrack?.key || null });
  if (mel && !mel.paused) {
    clearTimer(TIMER_START);
    return;
  }
  _fadeInAndPlay(mel);
  _refreshMediaSession();
  clearTimer(TIMER_START);
  _toast("player.timer.started");
  // Autoplay may be refused when the page was reloaded and never touched since
  // - retry once on the first gesture instead of failing silently.
  setTimeout(() => { if (getActiveMedia()?.paused) _armGestureRetry(); }, 600);
}

function _armGestureRetry() {
  const once = (e) => {
    // The play button and Space already toggle playback themselves
    if (e.type === "keydown" && e.code === "Space") return;
    if (e.target?.closest?.("#playerPlay")) return;
    document.removeEventListener("pointerdown", once, true);
    document.removeEventListener("keydown", once, true);
    if (getActiveMedia()?.paused) togglePlayPause();
  };
  document.addEventListener("pointerdown", once, true);
  document.addEventListener("keydown", once, true);
}

function _fireStop(now) {
  const at = _targets[TIMER_STOP];
  if (!at || now < at) return;
  clearTimer(TIMER_STOP);

  if (window.__REMOTE_CONTROL_ACTIVE__) {
    _remote("pause");
    return;
  }

  const mel = getActiveMedia();
  tracePlayback("timers.stop_fire", { paused: !!mel?.paused });
  if (!mel || mel.paused) return;
  _fadeOutAndPause(mel);
  _toast("player.timer.stopped");
}

function _toast(key, type = "info") {
  import("../modules/ui-utils.js")
    .then(m => import("../modules/i18n.js").then(i => m.showToast(i.L(key), type)))
    .catch(() => {});
}

// ---------- ticker ----------

function _check() {
  const now = Date.now();
  _fireStart(now);
  _fireStop(now);
  if (_targets[TIMER_START] || _targets[TIMER_STOP]) {
    window.dispatchEvent(new CustomEvent("sf:playback_timer_tick", { detail: { ..._targets } }));
  } else {
    _stopTickerIfIdle();
  }
}

// The APK freezes the page with the screen off: it is told when to wake it for the
// next timer, and not to freeze it again while a fade runs.
function _tellShell() {
  const next = Math.min(...Object.values(_targets).filter(Boolean));
  try { window.SonaFlowPlayer?.setPageWakeAt(Number.isFinite(next) ? next : 0); } catch {}
}
function _holdPage(needed) {
  try { window.SonaFlowPlayer?.setBackgroundWorkNeeded(needed); } catch {}
}

function _ensureTicker() {
  if (_ticker) return;
  _ticker = setInterval(_check, TICK_MS);
}

function _stopTickerIfIdle() {
  if (_ticker && !_targets[TIMER_START] && !_targets[TIMER_STOP]) {
    clearInterval(_ticker);
    _ticker = 0;
  }
}

// Frozen/throttled tabs skip intervals - re-check the moment we are visible again
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && (_targets[TIMER_START] || _targets[TIMER_STOP])) _check();
});
window.addEventListener("focus", () => {
  if (_targets[TIMER_START] || _targets[TIMER_STOP]) _check();
});

_targets[TIMER_START] = _readStored(TIMER_START);
_targets[TIMER_STOP] = _readStored(TIMER_STOP);
if (_targets[TIMER_START] || _targets[TIMER_STOP]) {
  tracePlayback("timers.restored", { ..._targets });
  _ensureTicker();
}
_tellShell();
