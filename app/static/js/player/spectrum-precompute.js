// Offline spectrum pipeline for iOS: reads already-local track bytes
// (blob playback or browser track cache — never a network refetch), decodes
// via OfflineAudioContext (does not touch the audio session), runs FFT in a
// worker and feeds frames to fake-analyser.js. Loaded only on the native
// audio output path (dynamic import from visualizer-bridge).

import { state } from "./state.js";
import { getActiveMedia } from "./ui.js";
import { Settings } from "../modules/storage-sync.js";
import { getCachedTrackUrl } from "./source-resolver.js";
import { remove as cacheRemove } from "../modules/browser-track-cache.js";
import { usesNativeAudioOutput } from "./visualizer-bridge.js";
import { strategyFor } from "./playback-strategies.js";
import {
  setSpectrumFrames,
  appendSpectrumFrames,
  activateTrackFrames,
  hasFramesFor,
  DECODE_SAMPLE_RATE,
  SPECTRUM_FPS,
} from "./fake-analyser.js";

const PRECOMPUTE_DELAY_MS = 2500;
const MAX_PRECOMPUTE_DURATION_S = 900;
// generous byte cap: 900s of dense audio; the real gate is duration
const MAX_PRECOMPUTE_BYTES = 64 * 1024 * 1024;
const CACHE_POLL_MS = 10000;
const MAX_CACHE_WAIT_MS = 15 * 60 * 1000;

let _jobGen = 0;
let _jobIdSeq = 0;
let _worker = null;
// workerJobId -> trackKey; deleted on cancel so stale chunks are dropped
const _liveJobs = new Map();
// sticky on failure — never reset in catch
const _failedKeys = new Set();
let _currentJobKey = null;

function _sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function _trackDuration(track) {
  const md = track?.duration;
  if (Number.isFinite(md) && md > 0) return md;
  const mel = getActiveMedia();
  const d = mel?.duration;
  return Number.isFinite(d) && d > 0 ? d : 0;
}

function _isEligible(track) {
  if (!track?.key) return false;
  if (Settings.get("sf_ios_visualizer", false) !== true) return false;
  // Power save with visualizers blocked: nobody consumes the frames — don't
  // burn CPU on decode/FFT of every track.
  if (Settings.get("sf_power_save") === true && Settings.get("sf_ps_visualizers", false) === false) return false;
  if (!usesNativeAudioOutput()) return false;
  if (state.videoMode) return false;
  // A strategy-resolved stream has no file to precompute a spectrum from.
  if (strategyFor(track)) return false;
  if ((Settings.get("sf_visualizer_style") || "off") === "off") return false;
  // Duration is NOT checked here: at play time metadata is often not loaded
  // yet. The cap is enforced in the pipeline once bytes/metadata exist.
  return true;
}

function _getWorker() {
  if (_worker) return _worker;
  _worker = new Worker("/static/js/player/spectrum-worker.js");
  _worker.onmessage = (e) => {
    const msg = e.data || {};
    const key = _liveJobs.get(msg.jobId);
    if (!key) return;
    if (msg.type === "frames") {
      appendSpectrumFrames(key, msg.startFrame, msg.bytes);
    } else if (msg.type === "done") {
      _liveJobs.delete(msg.jobId);
    } else if (msg.type === "error") {
      _liveJobs.delete(msg.jobId);
      _failedKeys.add(key);
      console.debug("[Spectrum] worker failed:", msg.message);
    }
  };
  _worker.onerror = (err) => {
    console.debug("[Spectrum] worker error:", err?.message || err);
  };
  return _worker;
}

function _cancelLiveJobs() {
  for (const jobId of _liveJobs.keys()) {
    try { _worker?.postMessage({ type: "cancel", jobId }); } catch {}
  }
  _liveJobs.clear();
  _currentJobKey = null;
}

// sf:cache_updated wakes the waiting loop early so frames start right after
// preCacheTrack lands instead of on the next poll tick.
let _wakeResolve = null;

function _interruptibleSleep(ms) {
  return new Promise((resolve) => {
    _wakeResolve = resolve;
    setTimeout(resolve, ms);
  });
}

function _wakeCacheWait() {
  const r = _wakeResolve;
  _wakeResolve = null;
  if (r) r();
}

async function _acquireBytes(track, isCurrent) {
  const mel = getActiveMedia();
  const src = mel?.currentSrc || "";
  if (src.startsWith("blob:")) {
    try {
      const resp = await fetch(src);
      if (resp.ok) return await resp.arrayBuffer();
    } catch {}
    if (!isCurrent()) return null;
  }
  // Browser track cache: filled after a completed listen (cache-on-listened)
  // or by explicit warmup — so a first networked play usually has
  // no frames; repeat/next plays hit the cache. Keep waiting while this track
  // is still current; sf:cache_updated wakes us immediately. No network fallback.
  const deadline = Date.now() + MAX_CACHE_WAIT_MS;
  while (isCurrent() && Date.now() < deadline) {
    let url = null;
    try { url = await getCachedTrackUrl(track); } catch {}
    if (!isCurrent()) return null;
    if (url) {
      try {
        const resp = await fetch(url);
        if (resp.ok) return await resp.arrayBuffer();
      } catch {} finally {
        try { URL.revokeObjectURL(url); } catch {}
      }
      return null;
    }
    await _interruptibleSleep(CACHE_POLL_MS);
  }
  return null;
}

function _downmixToMono(audioBuf) {
  const ch = audioBuf.numberOfChannels;
  // copy even for mono: the AudioBuffer owns its backing store, transferring it may throw
  if (ch === 1) return new Float32Array(audioBuf.getChannelData(0));
  const len = audioBuf.length;
  const out = new Float32Array(len);
  for (let c = 0; c < ch; c++) {
    const data = audioBuf.getChannelData(c);
    for (let i = 0; i < len; i++) out[i] += data[i];
  }
  const inv = 1 / ch;
  for (let i = 0; i < len; i++) out[i] *= inv;
  return out;
}

async function _decode(bytes) {
  const Ctx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  if (!Ctx) return null;
  const ctx = new Ctx(1, 1, DECODE_SAMPLE_RATE);
  return await ctx.decodeAudioData(bytes);
}

async function _runPipeline(track) {
  const key = track.key;
  if (hasFramesFor(key)) {
    activateTrackFrames(key);
    return;
  }
  if (_failedKeys.has(key)) return;
  if (_currentJobKey === key) return; // single owner per key

  const token = ++_jobGen;
  const isCurrent = () => token === _jobGen && state.currentTrack?.key === key;
  _cancelLiveJobs();
  _currentJobKey = key;

  try {
    const mel = getActiveMedia();
    if (!mel?.currentSrc?.startsWith("blob:")) {
      // don't compete with playback startup for bandwidth/CPU
      await _sleep(PRECOMPUTE_DELAY_MS);
      if (!isCurrent()) return;
    }

    const bytes = await _acquireBytes(track, isCurrent);
    if (!isCurrent()) return;
    if (!bytes) return; // not cached (yet) — silently keep current behavior

    // Size caps live here, not in eligibility: duration is only known once
    // the track actually plays / bytes exist (decode of huge files would OOM iOS).
    const dur = _trackDuration(track);
    if (bytes.byteLength > MAX_PRECOMPUTE_BYTES || dur > MAX_PRECOMPUTE_DURATION_S) {
      _failedKeys.add(key);
      console.debug("[Spectrum] track too large, skipping:", key);
      return;
    }

    let audioBuf;
    try {
      audioBuf = await _decode(bytes);
    } catch (err) {
      _failedKeys.add(key);
      console.debug("[Spectrum] decode failed:", err?.message || err);
      return;
    }
    if (!isCurrent() || !audioBuf) return;
    if (audioBuf.duration > MAX_PRECOMPUTE_DURATION_S) {
      _failedKeys.add(key);
      return;
    }
    // Poisoned cache entry (file cached from a &start= offset before the
    // preCacheTrack fix): frames would misalign with absolute currentTime.
    // Drop the truncated entry so the next play re-caches the full file.
    const expectedDur = _trackDuration(track);
    if (expectedDur > 0 && audioBuf.duration < expectedDur - 10 && audioBuf.duration / expectedDur < 0.9) {
      _failedKeys.add(key);
      console.debug("[Spectrum] cached bytes truncated, dropping cache entry:", key);
      cacheRemove(track.key).catch(() => {});
      return;
    }

    const pcm = _downmixToMono(audioBuf);
    const numFrames = Math.max(1, Math.ceil(audioBuf.duration * SPECTRUM_FPS));
    setSpectrumFrames(key, { numFrames, sampleRate: audioBuf.sampleRate });
    activateTrackFrames(key);

    const jobId = ++_jobIdSeq;
    _liveJobs.set(jobId, key);
    _getWorker().postMessage(
      { type: "job", jobId, pcm: pcm.buffer, sampleRate: audioBuf.sampleRate },
      [pcm.buffer]
    );
  } finally {
    if (_currentJobKey === key && token === _jobGen) _currentJobKey = null;
  }
}

function _kick(track) {
  if (!track) return;
  if (!_isEligible(track)) {
    if (state.currentTrack?.key === track.key) activateTrackFrames(null);
    return;
  }
  _runPipeline(track).catch((err) => {
    _failedKeys.add(track.key);
    console.debug("[Spectrum] pipeline failed:", err?.message || err);
  });
}

window.addEventListener("player:play", (e) => _kick(e.detail || state.currentTrack));
window.addEventListener("sf:visualizer_style_change", () => _kick(state.currentTrack));
// preCacheTrack finished (or any cache write): wake the waiting loop and
// re-kick in case no pipeline was waiting (e.g. earlier give-up conditions).
window.addEventListener("sf:cache_updated", () => {
  _wakeCacheWait();
  _kick(state.currentTrack);
});
window.addEventListener("sf:ios_visualizer_change", (e) => {
  if (e.detail === true) {
    _kick(state.currentTrack);
  } else {
    ++_jobGen;
    _cancelLiveJobs();
    activateTrackFrames(null);
  }
});

function _onPowerSaveFlip() {
  if (_isEligible(state.currentTrack)) {
    _kick(state.currentTrack);
  } else {
    ++_jobGen;
    _cancelLiveJobs();
  }
}
window.addEventListener("sf:power_save_change", _onPowerSaveFlip);
window.addEventListener("sf:ps_visualizers_change", _onPowerSaveFlip);

// Module loads after playback may have already started (dynamic import from
// initAudioCtx on first play) — seed explicitly instead of waiting for the
// next player:play.
if (state.currentTrack) _kick(state.currentTrack);
