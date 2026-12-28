// Drop-in replacement for audio-graph.js, backed by the Rust DSP in an AudioWorklet.
//
// Exports exactly the same 23 names with the same signatures, so nothing upstream -
// the equalizer UI, the bridge, the remote control - has to know which engine is
// running. Eight of them are pure helpers and are re-exported unchanged rather than
// reimplemented: reading settings out of storage and deciding whether the chain is
// needed at all must not exist in two places.
//
// Three things worth knowing before changing anything here:
//
//   * buildProcessingChain has to return a usable handle *synchronously*, because
//     the bridge calls it from a synchronous init path. It returns a pair of gain
//     nodes wired straight through, and splices the worklet in between them once the
//     module and the wasm have loaded. Until then audio flows dry.
//   * The wasm bytes are fetched once and copied per attach. They are transferred to
//     the worklet, and a transferred ArrayBuffer is detached, so the cached copy must
//     never be the one that is sent.
//   * Offline rendering stays on the original graph. The splice is asynchronous and
//     an offline context renders immediately, so an export would come out dry. This
//     is a deliberate, temporary limit while the engine is behind a flag.

import * as graph from "../audio-graph.js";
import { usesAheadPath, aheadOutput } from "../ahead-output.js";
import { Settings } from "../../modules/storage-sync.js";
import { PEQ_BANDS, normalizeBand, normalizeBands } from "../eq-presets-apo.js";

// Pure helpers: same implementation, no second copy.
export const EQ_FREQUENCIES = graph.EQ_FREQUENCIES;
export const readChainSettings = graph.readChainSettings;
export const chainNeeded = graph.chainNeeded;
export const hasLimiterNeed = graph.hasLimiterNeed;
export const makeBassEnhancerCurve = graph.makeBassEnhancerCurve;
export const makeCrystalCurve = graph.makeCrystalCurve;
export const makeWarmCurve = graph.makeWarmCurve;
export const makeReverbImpulse = graph.makeReverbImpulse;

const WORKLET_URL = "/static/js/player/dsp/dsp-worklet.js";
const WASM_URL = "/static/js/player/dsp/sonaflow_dsp.wasm";
const PROCESSOR_NAME = "sonaflow-dsp";

// Wire ids, mirroring src/params.rs. A mismatch here is caught by the harness, which
// compares a rendered chain against the reference.
const P = {
  PREAMP: 0,
  EQ_ENABLED: 1,
  EQ_BAND_FIRST: 2,
  LOUD_ENABLED: 33,
  LOUD_AMOUNT: 34,
  COMP_ENABLED: 35,
  COMP_AMOUNT: 36,
  WIDE_ENABLED: 37,
  WIDE_AMOUNT: 38,
  BASS_ENABLED: 39,
  BASS_AMOUNT: 40,
  MOREBASS_ENABLED: 41,
  MOREBASS_FREQ: 42,
  MOREBASS_GAIN: 43,
  MOREBASS_VOL: 44,
  CRYSTAL_ENABLED: 45,
  CRYSTAL_AMOUNT: 46,
  SLOW_ENABLED: 47,
  SLOW_AMOUNT: 48,
  WARM_ENABLED: 49,
  WARM_AMOUNT: 50,
  REVERB_ENABLED: 51,
  REVERB_AMOUNT: 52,
  PLAYBACK_RATE: 53,
  FX_ALLOWED: 54,
  PEQ_ENABLED: 55,
  // Sixteen bands of four: type, frequency, Q, gain.
  PEQ_FIRST: 56,
  AUTO_PREAMP: 120,
  VOICING: 121,
};
const PARAM_COUNT = 122;

// Smoothing times, in ms, grouped as the reference groups them.
const TAU = {
  PREAMP: 10,
  EQ_ALL: 20,
  FX: 50,
  SLOW_WARM: 60,
  REVERB: 80,
};

// Duck the output over this long while the worklet is spliced in, so the topology
// change cannot click. Same idiom and same length as the reference uses.
const SPLICE_RAMP_S = 0.012;

const FX_ALLOWED =
  typeof window === "undefined" || window.SF_EDITION?.features?.fx !== false;

let _bytesPromise = null;
const _modulePromises = new WeakMap();

// Bytes, not a compiled Module: Chrome accepts a WebAssembly.Module on a
// worklet port without error and then never delivers it (checked 2026-09-07).
// The worklet compiles asynchronously on V8's background threads instead.
function wasmBytes() {
  if (!_bytesPromise) {
    _bytesPromise = fetch(WASM_URL).then((response) => {
      if (!response.ok) throw new Error(`wasm fetch failed: ${response.status}`);
      return response.arrayBuffer();
    });
  }
  return _bytesPromise;
}

function ensureModule(ctx) {
  let promise = _modulePromises.get(ctx);
  if (!promise) {
    promise = ctx.audioWorklet.addModule(WORKLET_URL);
    _modulePromises.set(ctx, promise);
  }
  return promise;
}

/// Starts loading before anything needs it, so the splice has usually already
/// happened by the time playback begins.
export function warmUp(ctx) {
  // Ahead path: the chain runs in the worker. Loading a worklet module alone moves the
  // context's rendering onto Chrome's AudioWorklet thread, the one that kept missing
  // its deadline on Android, so only the bytes are fetched.
  if (usesAheadPath()) return wasmBytes().then(() => {});
  try {
    return Promise.all([ensureModule(ctx), wasmBytes()]);
  } catch (err) {
    return Promise.reject(err);
  }
}

/// Set when the Rust chain failed to come up on this device, so the next load does
/// not spend a second of dry sound repeating the attempt. Cleared when the user
/// picks DSP by hand (settings-panel.js).
export const WASM_FAILED_KEY = "sf_dsp_wasm_failed";

export function currentBuild() {
  return (typeof window !== "undefined" && window.APP_BUILD) || "unknown";
}

/// Every way the worklet can fail ends here: the chain keeps its outer gains and
/// runs the Web Audio graph inside them, so a dead engine costs the Rust chain,
/// never the equalizer. `engine` flips, and engine.js routes every later call by it.
function fallbackToWebAudio(h, err) {
  if (!h || h._disposed || h.engine !== "wasm") return;
  h._failed = true;
  if (typeof console !== "undefined") {
    console.warn("[dsp] wasm engine unavailable, falling back to Web Audio", err);
  }
  // Remembered per build: a later build tries the engine again by itself.
  try { Settings.set(WASM_FAILED_KEY, currentBuild()); } catch { /* storage is not the point */ }
  try {
    const fb = graph.buildProcessingChain(h.ctx, h.settings);
    if (h._node) { try { h._node.disconnect(); } catch { /* never attached */ } }
    try { h.input.disconnect(); } catch { /* nothing downstream */ }
    h.input.connect(fb.input);
    fb.output.connect(h.output);
    // The outer gains stay: the bridge holds them and reconnects through them.
    Object.assign(h, fb, { input: h.input, output: h.output, engine: "webaudio", latencyFrames: 0 });
    notifyFallback();
  } catch (e) {
    try { h.input.connect(h.output); } catch { /* already dry */ }
    if (typeof console !== "undefined") {
      console.warn("[dsp] fallback chain failed, staying on the dry path", e);
    }
  }
}

/// Pulled in only when a fallback happens, so dsp/ keeps no static edge into the UI.
function notifyFallback() {
  import("../../modules/ui-utils.js")
    .then((ui) => ui.showToast?.(
      typeof window !== "undefined" && window.L
        ? window.L("admin.audio_path_fallback")
        : "DSP unavailable on this device, using WebView"))
    .catch(() => { /* the toast is a nicety */ });
}

function isOffline(ctx) {
  return typeof OfflineAudioContext !== "undefined" && ctx instanceof OfflineAudioContext;
}

function num(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function bandIndex(freq) {
  const target = Number(freq);
  for (let i = 0; i < EQ_FREQUENCIES.length; i += 1) {
    if (EQ_FREQUENCIES[i] === target) return i;
  }
  return -1;
}

/// Builds the 55-value snapshot from a settings object.
function snapshotFrom(settings) {
  const values = new Float32Array(PARAM_COUNT);
  const s = settings || {};
  values[P.PREAMP] = num(s.preamp, 1);
  values[P.EQ_ENABLED] = s.eqEnabled ? 1 : 0;
  const bands = s.eqBands || {};
  for (let i = 0; i < EQ_FREQUENCIES.length; i += 1) {
    values[P.EQ_BAND_FIRST + i] = num(bands[EQ_FREQUENCIES[i]], 0);
  }
  values[P.LOUD_ENABLED] = s.loudEnabled ? 1 : 0;
  values[P.LOUD_AMOUNT] = num(s.loudAmount, 0.5);
  values[P.COMP_ENABLED] = s.compEnabled ? 1 : 0;
  values[P.COMP_AMOUNT] = num(s.compAmount, 0.5);
  values[P.WIDE_ENABLED] = s.wideEnabled ? 1 : 0;
  values[P.WIDE_AMOUNT] = num(s.wideAmount, 0.5);
  values[P.BASS_ENABLED] = s.bassEnabled ? 1 : 0;
  values[P.BASS_AMOUNT] = num(s.bassAmount, 0.1);
  values[P.MOREBASS_ENABLED] = s.morebassEnabled ? 1 : 0;
  values[P.MOREBASS_FREQ] = num(s.morebassFreq, 59);
  values[P.MOREBASS_GAIN] = num(s.morebassGain, 1);
  values[P.MOREBASS_VOL] = num(s.morebassVol, 0.83);
  values[P.CRYSTAL_ENABLED] = s.crystalEnabled ? 1 : 0;
  values[P.CRYSTAL_AMOUNT] = num(s.crystalAmount, 0.5);
  values[P.SLOW_ENABLED] = s.slowSmoothEnabled ? 1 : 0;
  values[P.SLOW_AMOUNT] = num(s.slowSmoothAmount, 0.45);
  values[P.WARM_ENABLED] = s.warmEnabled ? 1 : 0;
  values[P.WARM_AMOUNT] = num(s.warmAmount, 0.35);
  values[P.REVERB_ENABLED] = s.reverbEnabled ? 1 : 0;
  values[P.REVERB_AMOUNT] = num(s.reverbAmount, 0.5);
  values[P.PLAYBACK_RATE] = num(s.playbackRate, 1);
  values[P.FX_ALLOWED] = FX_ALLOWED ? 1 : 0;
  values[P.PEQ_ENABLED] = s.peqEnabled ? 1 : 0;
  const peq = normalizeBands(s.peqBands);
  for (let i = 0; i < PEQ_BANDS; i += 1) {
    const at = P.PEQ_FIRST + i * 4;
    values[at] = peq[i].type;
    values[at + 1] = peq[i].freq;
    values[at + 2] = peq[i].q;
    values[at + 3] = peq[i].gain;
  }
  values[P.AUTO_PREAMP] = s.autoPreamp ? 1 : 0;
  values[P.VOICING] = s.voicing === "car" ? 1 : 0;
  return values;
}

function postPeqBand(h, index, band, tau) {
  const b = normalizeBand(band);
  const at = P.PEQ_FIRST + index * 4;
  post(h, at, b.type, tau);
  post(h, at + 1, b.freq, tau);
  post(h, at + 2, b.q, tau);
  post(h, at + 3, b.gain, tau);
}

function post(h, id, value, tauMs) {
  if (!h._node) return;
  const v = Number(value);
  if (!Number.isFinite(v)) return;
  h._node.port.postMessage({ type: "param", id, value: v, tauMs });
}

function tauFor(immediate, ms) {
  return immediate ? -1 : ms;
}

function sendSnapshot(h) {
  if (!h._node) return;
  h._node.port.postMessage({ type: "snapshot", values: snapshotFrom(h.settings) });
}

// Ahead path: the same chain runs in ahead-worker.js, before the output. The graph
// keeps only the two gains; parameters go to the worker through the same messages.
async function attachAhead(h) {
  const port = aheadOutput(h.ctx).dspPort;
  h._node = { port, disconnect() {} };
  port.onmessage = (event) => onWorkletMessage(h, event.data);
  sendSnapshot(h);
  port.postMessage({ type: "spectrum", fftSize: 0, smoothing: 0.8, hop: 0 });
  try {
    const copy = (await wasmBytes()).slice(0);
    if (h._disposed) return;
    port.postMessage({ type: "wasm", bytes: copy }, [copy]);
    h._ready = true;
  } catch (err) {
    fallbackToWebAudio(h, err);
  }
}

async function attach(h) {
  if (usesAheadPath()) { await attachAhead(h); return; }
  try {
    const [, bytes] = await warmUp(h.ctx);
    if (h._disposed) return;
    const node = new AudioWorkletNode(h.ctx, PROCESSOR_NAME, {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [2],
      channelCount: 2,
      channelCountMode: "explicit",
      channelInterpretation: "speakers",
    });
    h._node = node;
    node.port.onmessage = (event) => onWorkletMessage(h, event.data);
    node.onprocessorerror = (err) => fallbackToWebAudio(h, err);

    // The snapshot has to reach the engine before it is prepared, and the worklet
    // holds it until then; ordering here is therefore not delicate.
    sendSnapshot(h);
    // Nothing in the browser reads the engine's spectrum — the analyser node
    // feeds the visualizers — so the worklet's analyser is parked before it
    // spends a single FFT. Held by the worklet until the engine is ready.
    node.port.postMessage({ type: "spectrum", fftSize: 0, smoothing: 0.8, hop: 0 });
    // A copy: transferring detaches the buffer, and the cached one is reused.
    const copy = bytes.slice(0);
    node.port.postMessage({ type: "wasm", bytes: copy }, [copy]);

    splice(h, node);
  } catch (err) {
    fallbackToWebAudio(h, err);
  }
}

/// Inserts the worklet between the two gain nodes, briefly ducking so the change of
/// topology cannot be heard.
function splice(h, node) {
  const now = h.ctx.currentTime;
  const gain = h.output.gain;
  try {
    gain.cancelScheduledValues(0);
    gain.setValueAtTime(gain.value, now);
    gain.linearRampToValueAtTime(0, now + SPLICE_RAMP_S);
  } catch {
    /* an unusable param must not stop the splice */
  }
  const swap = () => {
    if (h._disposed) return;
    try {
      h.input.disconnect(h.output);
      h.input.connect(node);
      node.connect(h.output);
      h._ready = true;
    } catch (err) {
      fallbackToWebAudio(h, err);
    }
    const at = h.ctx.currentTime;
    try {
      gain.cancelScheduledValues(0);
      gain.setValueAtTime(0, at);
      gain.linearRampToValueAtTime(1, at + SPLICE_RAMP_S);
    } catch {
      /* as above */
    }
  };
  setTimeout(swap, SPLICE_RAMP_S * 1000 + 10);
}

function onWorkletMessage(h, message) {
  if (!message || typeof message.type !== "string") return;
  if (message.type === "ready") {
    h.latencyFrames = message.latencyFrames | 0;
    h._engineReady = true;
  } else if (message.type === "error") {
    fallbackToWebAudio(h, `worklet error in ${message.where}: ${message.error}`);
  } else if (message.type === "metrics") {
    if (typeof h.onMetrics === "function") h.onMetrics(message.values);
    const waiters = h._metricWaiters;
    h._metricWaiters = null;
    if (waiters) waiters.forEach((resolve) => resolve(message.values));
  }
}

export function buildProcessingChain(ctx, settings) {
  // Offline rendering keeps the original graph: the splice is asynchronous and an
  // offline context renders straight away, so an export would come out dry.
  if (isOffline(ctx)) {
    return graph.buildProcessingChain(ctx, settings);
  }

  const input = ctx.createGain();
  const output = ctx.createGain();
  input.connect(output);

  const h = {
    ctx,
    input,
    output,
    // Held by reference, not copied: callers mutate this object and expect the
    // chain to see it.
    settings,
    offline: false,
    engine: "wasm",
    latencyFrames: 0,
    _node: null,
    _ready: false,
    _engineReady: false,
    _failed: false,
    _disposed: false,
  };
  attach(h);
  return h;
}

/// The limiter arms itself inside the engine from parameters it already has, so
/// there is nothing to send. Kept because the reference exports it and eleven
/// internal callers expect it to exist.
export function applyPostLimiter(_h, _immediate = false) {}

export function applyPreamp(h, value, immediate = false) {
  if (!h) return;
  h.settings.preamp = value;
  post(h, P.PREAMP, value, tauFor(immediate, TAU.PREAMP));
}

export function applyEqBand(h, freq, gain) {
  if (!h) return;
  // Written whether or not the EQ is on: dragging a band with the EQ off stores the
  // value without applying it.
  h.settings.eqBands = h.settings.eqBands || {};
  h.settings.eqBands[freq] = gain;
  const index = bandIndex(freq);
  if (index < 0) return;
  const target = h.settings.eqEnabled ? gain : 0;
  post(h, P.EQ_BAND_FIRST + index, target, TAU.PREAMP);
}

export function applyEqEnabled(h, enabled, bands, immediate = false) {
  if (!h) return;
  h.settings.eqEnabled = enabled;
  if (bands) h.settings.eqBands = bands;
  const tau = tauFor(immediate, TAU.EQ_ALL);
  post(h, P.EQ_ENABLED, enabled ? 1 : 0, tau);
  const map = h.settings.eqBands || {};
  for (let i = 0; i < EQ_FREQUENCIES.length; i += 1) {
    const value = enabled ? num(map[EQ_FREQUENCIES[i]], 0) : 0;
    post(h, P.EQ_BAND_FIRST + i, value, tau);
  }
}

export function applyPeqBand(h, index, band, immediate = false) {
  if (!h) return;
  h.settings.peqBands = normalizeBands(h.settings.peqBands);
  h.settings.peqBands[index] = normalizeBand(band);
  postPeqBand(h, index, h.settings.peqBands[index], tauFor(immediate, TAU.PREAMP));
}

/// The engine computes the amount itself; only the flag travels. The value it
/// settled on comes back as the eighth metric.
export function applyAutoPreamp(h, enabled, immediate = false) {
  if (!h) return;
  h.settings.autoPreamp = enabled === true;
  post(h, P.AUTO_PREAMP, enabled ? 1 : 0, tauFor(immediate, TAU.PREAMP));
}

/// "car" is the pre-2026-09-07 widener split and limiter, kept for comparison.
export function applyVoicing(h, voicing, immediate = false) {
  if (!h) return;
  h.settings.voicing = voicing === "car" ? "car" : "new";
  post(h, P.VOICING, h.settings.voicing === "car" ? 1 : 0, tauFor(immediate, TAU.PREAMP));
}

export function applyPeqEnabled(h, enabled, bands, immediate = false) {
  if (!h) return;
  h.settings.peqEnabled = enabled === true;
  h.settings.peqBands = normalizeBands(bands || h.settings.peqBands);
  const tau = tauFor(immediate, TAU.EQ_ALL);
  post(h, P.PEQ_ENABLED, enabled ? 1 : 0, tau);
  for (let i = 0; i < PEQ_BANDS; i += 1) postPeqBand(h, i, h.settings.peqBands[i], tau);
}

function applyPair(h, enabledId, amountId, enabled, amount, immediate, ms, keys) {
  if (!h) return;
  h.settings[keys.enabled] = enabled;
  h.settings[keys.amount] = amount;
  const tau = tauFor(immediate, ms);
  post(h, enabledId, enabled ? 1 : 0, tau);
  post(h, amountId, amount, tau);
}

export function applyLoud(h, enabled, amount, immediate = false) {
  applyPair(h, P.LOUD_ENABLED, P.LOUD_AMOUNT, enabled, amount, immediate, TAU.FX, {
    enabled: "loudEnabled",
    amount: "loudAmount",
  });
}

export function applyCompressor(h, enabled, amount, immediate = false) {
  applyPair(h, P.COMP_ENABLED, P.COMP_AMOUNT, enabled, amount, immediate, TAU.FX, {
    enabled: "compEnabled",
    amount: "compAmount",
  });
}

export function applyWidener(h, enabled, amount, immediate = false) {
  applyPair(h, P.WIDE_ENABLED, P.WIDE_AMOUNT, enabled, amount, immediate, TAU.FX, {
    enabled: "wideEnabled",
    amount: "wideAmount",
  });
}

export function applyBass(h, enabled, amount, immediate = false) {
  applyPair(h, P.BASS_ENABLED, P.BASS_AMOUNT, enabled, amount, immediate, TAU.FX, {
    enabled: "bassEnabled",
    amount: "bassAmount",
  });
}

/// Takes no values: the four MoreBass controls are set on the settings object by the
/// bridge and read back from here, which the reference relies on too.
export function applyMoreBass(h, immediate = false) {
  if (!h) return;
  const tau = tauFor(immediate, TAU.FX);
  const s = h.settings;
  post(h, P.MOREBASS_ENABLED, s.morebassEnabled ? 1 : 0, tau);
  post(h, P.MOREBASS_FREQ, num(s.morebassFreq, 59), tau);
  post(h, P.MOREBASS_GAIN, num(s.morebassGain, 1), tau);
  post(h, P.MOREBASS_VOL, num(s.morebassVol, 0.83), tau);
}

export function applyCrystal(h, enabled, amount, immediate = false) {
  applyPair(h, P.CRYSTAL_ENABLED, P.CRYSTAL_AMOUNT, enabled, amount, immediate, TAU.FX, {
    enabled: "crystalEnabled",
    amount: "crystalAmount",
  });
}

export function applySlowSmooth(h, enabled, amount, immediate = false) {
  if (!h) return;
  h.settings.slowSmoothEnabled = enabled;
  h.settings.slowSmoothAmount = amount;
  const tau = tauFor(immediate, TAU.SLOW_WARM);
  post(h, P.SLOW_ENABLED, enabled ? 1 : 0, tau);
  post(h, P.SLOW_AMOUNT, amount, tau);
  // Depth is the slider multiplied by how far the rate has been pulled down, so the
  // rate travels with it — at the same pace: -1 here set the node's smoothers to
  // "immediate" and the depth jumped, a click on every toggle.
  post(h, P.PLAYBACK_RATE, num(h.settings.playbackRate, 1), tau);
}

export function applyWarm(h, enabled, amount, immediate = false) {
  applyPair(h, P.WARM_ENABLED, P.WARM_AMOUNT, enabled, amount, immediate, TAU.SLOW_WARM, {
    enabled: "warmEnabled",
    amount: "warmAmount",
  });
}

export function applyReverb(h, enabled, amount, immediate = false) {
  applyPair(h, P.REVERB_ENABLED, P.REVERB_AMOUNT, enabled, amount, immediate, TAU.REVERB, {
    enabled: "reverbEnabled",
    amount: "reverbAmount",
  });
}

/// One message instead of the reference's twelve calls: a snapshot is atomic, so the
/// order the reference applies things in does not have to be reproduced.
export function applyAllSettings(h, immediate = false) {
  if (!h) return;
  if (immediate) {
    sendSnapshot(h);
    return;
  }
  // Nothing in the player re-applies everything while sound is playing today;
  // if something does, it must not jump: the snapshot is applied without
  // smoothing by design (load time), so this goes value by value with a ramp.
  const values = snapshotFrom(h.settings);
  for (let id = 0; id < values.length; id++) post(h, id, values[id], TAU.FX);
}

/// Diagnostics, mirroring how sf_diag reaches the existing graph. Not part of the
/// audio-graph.js surface; nothing in the player calls it.
export function requestMetrics(h, callback) {
  if (!h || !h._node) return false;
  h.onMetrics = callback;
  h._node.port.postMessage({ type: "metrics" });
  return true;
}

/// Metric indexes (dsp/src/abi.rs order).
const METRIC_GAIN_REDUCTION = 6;
const METRIC_AUTO_PREAMP = 7;

/// One metric, one message round trip later; null if the engine is not up.
/// Readers asking at the same time share the worklet's answer.
function readMetric(h, index) {
  return new Promise((resolve) => {
    if (!h || !h._node) {
      resolve(null);
      return;
    }
    const done = (values) => {
      const v = Array.isArray(values) ? values[index] : null;
      resolve(Number.isFinite(v) ? v : null);
    };
    if (h._metricWaiters) {
      h._metricWaiters.push(done);
    } else {
      h._metricWaiters = [done];
      h._node.port.postMessage({ type: "metrics" });
    }
    setTimeout(() => resolve(null), 500);
  });
}

/// The chain computes the auto-preamp itself; the amount comes back as a metric.
export function readAutoPreampDb(h) {
  return readMetric(h, METRIC_AUTO_PREAMP);
}

/// What the limiter is taking off right now, in dB.
export function readLimiterReductionDb(h) {
  return readMetric(h, METRIC_GAIN_REDUCTION);
}

export function setEngineLogging(h, on) {
  if (!h || !h._node) return false;
  h._node.port.postMessage({ type: "log", on: !!on });
  return true;
}
