/**
 * Mirror UI: updates mirror and redraws UI based on target state packets.
 */

import { formatTime, tracePlayback, trackRef } from "../../player/state.js";
import { L } from "../i18n.js";
import {
  timeCur,
  timeDur,
  volFill,
  muteIcon,
  bitrateEl,
  bar,
  btnPlay,
  setProgressVisual,
  setPlayIcon,
  showBar,
  getBitrateDisplayWithFallback,
  renderTrackMetadata,
  getRenderedTrack,
} from "../../player/ui.js";
import {
  ICON_VOL_BASE,
  ICON_VOL_MUTE,
} from "../../player/state.js";

const _mirror = {
  v: 0,
  trk: null,
  pos: 0,
  dur: 0,
  ts: 0,           // server-clock seconds when pos was sampled
  localTs: 0,      // controller performance-clock seconds when pos was received
  paused: true,
  vol: 0.7,
  mute: false,
  mode: "next",
  rate: 1.0,
  speed: null,     // target's user speed; null until the target reports it
  tape: null,
  eq: null,        // target's raw EQ/FX settings
  queue: [],
  q: { len: 0, pos: -1, next: null },
  caps: [],
  loading: false,
};

let _lastTrkKey = null;
let _seekHold = null;

function _visibleBitrateFallback() {
  const text = bitrateEl?.textContent || "";
  if (!text || text === "---") return null;
  return { text, title: bitrateEl?.title || "Bitrate" };
}

function _renderBitrate(t, useVisibleFallback = false) {
  if (!bitrateEl) return;
  const d = getBitrateDisplayWithFallback(t, useVisibleFallback ? _visibleBitrateFallback() : null);
  bitrateEl.textContent = d.text;
  bitrateEl.title = d.title;
}

export function getMirror() { return _mirror; }

export function isRemoteControllerActive() {
  return !!window.__REMOTE_CONTROL_ACTIVE__;
}

export function holdRemoteSeek(posSec, holdMs = 1800) {
  const pos = Number(posSec);
  if (!Number.isFinite(pos)) return;
  const now = performance.now();
  _seekHold = { pos, until: now + holdMs };
  _mirror.pos = Math.max(0, pos);
  _mirror.localTs = now / 1000;
  _renderProgress();
}

export function resetMirror() {
  _mirror.v = 0;
  _mirror.trk = null;
  _mirror.pos = 0;
  _mirror.dur = 0;
  _mirror.ts = 0;
  _mirror.localTs = 0;
  _mirror.paused = true;
  _mirror.vol = 0.7;
  _mirror.mute = false;
  _mirror.mode = "next";
  _mirror.rate = 1.0;
  _mirror.speed = null;
  _mirror.tape = null;
  _mirror.eq = null;
  _mirror.queue = [];
  _mirror.q = { len: 0, pos: -1, next: null };
  _mirror.caps = [];
  _mirror.loading = false;
  _lastTrkKey = null;
  _seekHold = null;
}

function _renderTrack(t) {
  if (!t) {
    renderTrackMetadata(null);
    if (timeCur) timeCur.textContent = "0:00";
    if (timeDur) timeDur.textContent = "0:00";
    if (bitrateEl) {
      bitrateEl.textContent = "---";
      bitrateEl.title = "Bitrate unknown";
    }
    setProgressVisual(0, { force: true, instant: true });
    _lastTrkKey = null;
    _refreshProviderIndicator(null);
    return;
  }
  const key = t.key || `${t.provider}:${t.source_id}`;
  // A late local render (session enrich, boot restore tail) may have painted
  // the local track over the mirror — trust the DOM, not our own bookkeeping.
  const rendered = getRenderedTrack();
  const renderedKey = rendered ? (rendered.key || `${rendered.provider}:${rendered.source_id}`) : null;
  const sameTrack = key === _lastTrkKey && key === renderedKey;
  if (sameTrack) {
    _renderBitrate(t, true);
    if (timeDur) timeDur.textContent = formatTime(t.duration || _mirror.dur || 0);
    return;
  }
  _lastTrkKey = key;

  renderTrackMetadata(t);

  if (timeDur) timeDur.textContent = formatTime(t.duration || _mirror.dur || 0);
  _renderBitrate(t);
  setProgressVisual(0, { force: true, instant: true });
  showBar();
  _refreshProviderIndicator(t);
}

function _refreshProviderIndicator(t) {
  const name = t ? (t.real_provider || t.provider || null) : null;
  import("../providers.js")
    .then(m => { try { m.setActiveProvider(name); } catch {} })
    .catch(() => {});
}

function _renderVolume(vol, mute) {
  const v = mute ? 0 : Math.max(0, Math.min(1, vol));
  if (volFill) volFill.style.width = (v * 100) + "%";
  if (muteIcon) muteIcon.innerHTML = (v === 0) ? ICON_VOL_MUTE : ICON_VOL_BASE;
}

function _renderMode(mode) {
  const btn = document.getElementById("playerMode");
  if (btn && mode) {
    btn.dataset.mode = mode;
    btn.title = L(`player.mode_${mode.replace("-", "_")}`);
  }
}

function _renderLoading(isLoading) {
  tracePlayback("remote.mirror.renderLoading", {
    isLoading: !!isLoading,
    track: trackRef(_mirror.trk),
  });
  bar?.classList?.toggle("is-loading", !!isLoading);
  btnPlay?.classList?.toggle("is-loading", !!isLoading);
}

function _renderProgress() {
  const dur = _mirror.dur || 0;
  const pos = Math.max(0, Math.min(dur || _mirror.pos, _mirror.pos));
  const pct = dur > 0 ? pos / dur : 0;
  setProgressVisual(pct, { force: false });
  if (timeCur) timeCur.textContent = formatTime(pos);
  if (timeDur && dur > 0) timeDur.textContent = formatTime(dur);
}

export function applyMirrorState(msg) {
  if (!msg) return;
  const isFull = !!msg.snapshot;
  const data = msg.snapshot || msg.delta || {};
  tracePlayback("remote.mirror.applyState", {
    v: msg.v,
    full: isFull,
    keys: Object.keys(data),
    track: trackRef(data.trk || _mirror.trk),
    loading: data.loading,
  });
  if (typeof msg.v === "number") {
    if (msg.v <= _mirror.v && !isFull) return;
    _mirror.v = msg.v;
  }

  let trkChanged = false;
  if ("trk" in data) {
    _mirror.trk = data.trk;
    trkChanged = true;
  }
  if ("dur" in data) _mirror.dur = Number(data.dur) || 0;
  const hasPositionSample = "pos" in data || "ts" in data;
  let acceptedPositionSample = hasPositionSample;
  if ("pos" in data) {
    const incomingPos = Number(data.pos) || 0;
    if (_seekHold && performance.now() < _seekHold.until && Math.abs(incomingPos - _seekHold.pos) > 1.5) {
      acceptedPositionSample = false;
    } else {
      _mirror.pos = incomingPos;
      _seekHold = null;
    }
  }
  if (acceptedPositionSample) {
    if ("ts" in data) _mirror.ts = Number(data.ts) || 0;
    _mirror.localTs = performance.now() / 1000;
  }
  if ("paused" in data) _mirror.paused = !!data.paused;
  if ("vol" in data) _mirror.vol = Number(data.vol);
  if ("mute" in data) _mirror.mute = !!data.mute;
  if ("mode" in data) _mirror.mode = data.mode;
  if ("rate" in data) _mirror.rate = Number(data.rate) || 1.0;
  const speedChanged = ("speed" in data) || ("tape" in data);
  if ("speed" in data) _mirror.speed = Number(data.speed) || 1.0;
  if ("tape" in data) _mirror.tape = data.tape === true;
  const eqChanged = "eq" in data;
  if (eqChanged) _mirror.eq = data.eq && typeof data.eq === "object" ? data.eq : null;
  if ("queue" in data) _mirror.queue = Array.isArray(data.queue) ? data.queue.filter(Boolean) : [];
  if ("q" in data) _mirror.q = data.q || { len: 0, pos: -1, next: null };
  if ("caps" in data) _mirror.caps = Array.isArray(data.caps) ? data.caps : [];
  let loadingChanged = false;
  if ("loading" in data) {
    const nextLoading = data.loading === true;
    loadingChanged = nextLoading !== _mirror.loading;
    _mirror.loading = nextLoading;
  }

  if (trkChanged || isFull) _renderTrack(_mirror.trk);
  if (isFull || "vol" in data || "mute" in data) _renderVolume(_mirror.vol, _mirror.mute);
  if (isFull || "mode" in data) _renderMode(_mirror.mode);
  if (isFull || speedChanged) window.dispatchEvent(new CustomEvent("player:remote_speed"));
  if (isFull || eqChanged) window.dispatchEvent(new CustomEvent("player:remote_eq"));
  if (isFull || "paused" in data) setPlayIcon(_mirror.paused);
  if (isFull || loadingChanged) {
    _renderLoading(_mirror.loading);
  }
  if (isFull || "dur" in data || (_mirror.paused && "pos" in data)) _renderProgress();
  if (isFull || trkChanged || "queue" in data || "q" in data || "mode" in data || "paused" in data || loadingChanged) {
    window.dispatchEvent(new CustomEvent("player:remote_state", {
      detail: {
        track: _mirror.trk,
        queue: _mirror.queue,
        queuePos: _mirror.q?.pos ?? -1,
        paused: _mirror.paused,
        loading: _mirror.loading,
      },
    }));
  }
}

/**
 * Linear position interpolation between state frames.
 * Called by controller-role via RAF/timer.
 */
export function renderTick(nowSec = performance.now() / 1000) {
  if (!_mirror.trk) return;
  if (_mirror.paused) {
    _renderProgress();
    return;
  }
  const baseTs = _mirror.localTs || nowSec;
  const dt = Math.max(0, nowSec - baseTs);
  const pos = (_mirror.pos || 0) + dt * (_mirror.rate || 1);
  const dur = _mirror.dur || 0;
  const clamped = dur > 0 ? Math.min(pos, dur) : pos;
  const pct = dur > 0 ? clamped / dur : 0;
  setProgressVisual(pct, { force: false });
  if (timeCur) timeCur.textContent = formatTime(clamped);
}
