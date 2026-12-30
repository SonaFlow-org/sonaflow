// Third engine behind dsp/engine.js: the chain runs inside the APK's Media3
// sink (Rust, the same crate as the wasm build), parameters travel over
// window.SonaFlowPlayer. Exports the same 23 names as audio-graph.js; the
// handle is context-free — there is no Web Audio graph at all on this path.
//
// Wire ids and defaults mirror dsp/src/params.rs (wire order, 55 floats).

import * as graph from "../audio-graph.js";
import { PEQ_BANDS, normalizeBand, normalizeBands } from "../eq-presets-apo.js";
import { nativeChainDisabled } from "../native-player.js";
import { Settings } from "../../modules/storage-sync.js";

export const EQ_FREQUENCIES = graph.EQ_FREQUENCIES;
export const readChainSettings = graph.readChainSettings;
export const chainNeeded = graph.chainNeeded;
export const hasLimiterNeed = graph.hasLimiterNeed;
export const makeBassEnhancerCurve = graph.makeBassEnhancerCurve;
export const makeCrystalCurve = graph.makeCrystalCurve;
export const makeWarmCurve = graph.makeWarmCurve;
export const makeReverbImpulse = graph.makeReverbImpulse;

const PARAM_COUNT = 122;

const ID = {
  preamp: 0,
  eqEnabled: 1,
  eqBand0: 2, // ..32, one per EQ_FREQUENCIES entry
  loudEnabled: 33, loudAmount: 34,
  compEnabled: 35, compAmount: 36,
  wideEnabled: 37, wideAmount: 38,
  bassEnabled: 39, bassAmount: 40,
  morebassEnabled: 41, morebassFreq: 42, morebassGain: 43, morebassVol: 44,
  crystalEnabled: 45, crystalAmount: 46,
  slowEnabled: 47, slowAmount: 48,
  warmEnabled: 49, warmAmount: 50,
  reverbEnabled: 51, reverbAmount: 52,
  playbackRate: 53,
  fxAllowed: 54,
  peqEnabled: 55,
  peqBand0: 56, // ..119, four per band: type, frequency, Q, gain
  autoPreamp: 120,
  voicing: 121,
};

// Smoothing groups from dsp/src/util/smooth.rs.
const TAU = { preamp: 10, eqBand: 10, eqAll: 20, fx: 50, slowWarm: 60, reverb: 80 };

function player() {
  const p = typeof window !== "undefined" ? window.SonaFlowPlayer : null;
  try {
    return p && p.available() ? p : null;
  } catch {
    return null;
  }
}

function post(id, value, tauMs) {
  player()?.setParam(id, Number(value) || 0, tauMs);
}

function fxAllowed() {
  try {
    return window.SF_EDITION?.features?.fx === false ? 0 : 1;
  } catch {
    return 1;
  }
}

function bandIndex(freq) {
  const index = EQ_FREQUENCIES.indexOf(Number(freq));
  return index === -1 ? null : index;
}

/** The full 55-float snapshot in wire order, from chain settings. */
function buildSnapshot(s) {
  const v = new Float32Array(PARAM_COUNT);
  v[ID.preamp] = Number(s.preamp) || 1.0;
  v[ID.eqEnabled] = s.eqEnabled ? 1 : 0;
  for (let i = 0; i < EQ_FREQUENCIES.length; i += 1) {
    v[ID.eqBand0 + i] = Number(s.eqBands?.[EQ_FREQUENCIES[i]]) || 0;
  }
  v[ID.loudEnabled] = s.loudEnabled ? 1 : 0;
  v[ID.loudAmount] = Number(s.loudAmount) || 0;
  v[ID.compEnabled] = s.compEnabled ? 1 : 0;
  v[ID.compAmount] = Number(s.compAmount) || 0;
  v[ID.wideEnabled] = s.wideEnabled ? 1 : 0;
  v[ID.wideAmount] = Number(s.wideAmount) || 0;
  v[ID.bassEnabled] = s.bassEnabled ? 1 : 0;
  v[ID.bassAmount] = Number(s.bassAmount) || 0;
  v[ID.morebassEnabled] = s.morebassEnabled ? 1 : 0;
  v[ID.morebassFreq] = Number(s.morebassFreq) || 59;
  v[ID.morebassGain] = Number(s.morebassGain) || 1;
  v[ID.morebassVol] = Number(s.morebassVol) || 0.83;
  v[ID.crystalEnabled] = s.crystalEnabled ? 1 : 0;
  v[ID.crystalAmount] = Number(s.crystalAmount) || 0;
  v[ID.slowEnabled] = s.slowSmoothEnabled ? 1 : 0;
  v[ID.slowAmount] = Number(s.slowSmoothAmount) || 0;
  v[ID.warmEnabled] = s.warmEnabled ? 1 : 0;
  v[ID.warmAmount] = Number(s.warmAmount) || 0;
  v[ID.reverbEnabled] = s.reverbEnabled ? 1 : 0;
  v[ID.reverbAmount] = Number(s.reverbAmount) || 0;
  v[ID.playbackRate] = Number(s.playbackRate) > 0 ? Number(s.playbackRate) : 1.0;
  v[ID.fxAllowed] = fxAllowed();
  v[ID.peqEnabled] = s.peqEnabled ? 1 : 0;
  const peq = normalizeBands(s.peqBands);
  for (let i = 0; i < PEQ_BANDS; i += 1) {
    const at = ID.peqBand0 + i * 4;
    v[at] = peq[i].type;
    v[at + 1] = peq[i].freq;
    v[at + 2] = peq[i].q;
    v[at + 3] = peq[i].gain;
  }
  v[ID.autoPreamp] = s.autoPreamp ? 1 : 0;
  v[ID.voicing] = s.voicing === "car" ? 1 : 0;
  return v;
}

function postPeqBand(index, band, tau) {
  const b = normalizeBand(band);
  const at = ID.peqBand0 + index * 4;
  post(at, b.type, tau);
  post(at + 1, b.freq, tau);
  post(at + 2, b.q, tau);
  post(at + 3, b.gain, tau);
}

export function applyPeqBand(h, index, band, immediate = false) {
  if (h?.settings) {
    h.settings.peqBands = normalizeBands(h.settings.peqBands);
    h.settings.peqBands[index] = normalizeBand(band);
  }
  postPeqBand(index, band, immediate ? -1 : TAU.eqBand);
  syncChainNeeded();
}

export function applyAutoPreamp(h, enabled, immediate = false) {
  if (h?.settings) h.settings.autoPreamp = enabled === true;
  post(ID.autoPreamp, enabled ? 1 : 0, immediate ? -1 : TAU.preamp);
}

export function applyVoicing(h, voicing, immediate = false) {
  const car = voicing === "car";
  if (h?.settings) h.settings.voicing = car ? "car" : "new";
  post(ID.voicing, car ? 1 : 0, immediate ? -1 : TAU.preamp);
}

/// Metric indexes (dsp/src/abi.rs order).
const METRIC_GAIN_REDUCTION = 6;
const METRIC_AUTO_PREAMP = 7;

/// The shell's engine reports its metrics as a comma-separated string.
function readMetric(index) {
  try {
    const csv = player()?.metrics?.();
    if (typeof csv !== "string") return Promise.resolve(null);
    const v = Number(csv.split(",")[index]);
    return Promise.resolve(Number.isFinite(v) ? v : null);
  } catch {
    return Promise.resolve(null);
  }
}

export function readAutoPreampDb(_h) {
  return readMetric(METRIC_AUTO_PREAMP);
}

/// What the limiter is taking off right now, in dB.
export function readLimiterReductionDb(_h) {
  return readMetric(METRIC_GAIN_REDUCTION);
}

export function applyPeqEnabled(h, enabled, bands, immediate = false) {
  const list = normalizeBands(bands || h?.settings?.peqBands);
  if (h?.settings) {
    h.settings.peqEnabled = enabled === true;
    h.settings.peqBands = list;
  }
  const tau = immediate ? -1 : TAU.eqAll;
  for (let i = 0; i < PEQ_BANDS; i += 1) postPeqBand(i, list[i], tau);
  post(ID.peqEnabled, enabled ? 1 : 0, tau);
  syncChainNeeded();
}

function sendSnapshot(settings) {
  const p = player();
  if (!p) return;
  p.applySnapshot(Array.from(buildSnapshot(settings)).join(","));
  syncChainNeeded();
}

/**
 * With nothing enabled the chain has no work to do, and a sink that touches no
 * samples is one the platform can offload. Every toggle can change the answer —
 * amounts cannot — so this rides along with the enables.
 *
 * Reads storage rather than a handle: a handle carries the settings it was
 * built with, and the toggles that matter here are persisted the moment they
 * are flipped.
 */
function spectrumWanted() {
  try { return (Settings.get("sf_visualizer_style") || "off") !== "off"; } catch { return false; }
}

let _chainOffTimer = null;
let _chainOn = false;
// Past the longest ramp in the chain, so switching off fades instead of stepping.
const CHAIN_OFF_DELAY_MS = 1600;

function syncChainNeeded(settled = false) {
  clearTimeout(_chainOffTimer);
  // The visualizer is a chain consumer too: its FFT frames only exist while
  // the chain sits in the sink, so DSP mode keeps it for a selected visualizer
  // even with every effect off. native-dry stays dry — no spectrum by design.
  const needed = !nativeChainDisabled() &&
    (chainNeeded(readChainSettings(1)) || spectrumWanted());
  if (_chainOn && !needed && !settled) {
    _chainOffTimer = setTimeout(() => syncChainNeeded(true), CHAIN_OFF_DELAY_MS);
    return;
  }
  _chainOn = needed;
  player()?.setDspEnabled(needed);
  // No chain in the sink means no FFT frames; the visualizer bridge listens.
  try { window.dispatchEvent(new CustomEvent("sf-native-chain", { detail: { needed } })); } catch {}
}

// Answer the question before the first track loads: the sink reads the flag
// when it configures, which happens before any chain is built.
syncChainNeeded();
window.addEventListener("sf:visualizer_style_change", () => syncChainNeeded());

/**
 * Context-free handle. The ctx argument is ignored — accepted only so the
 * bridge can call every engine the same way.
 */
export function buildProcessingChain(_ctx, settings) {
  // Kept by reference, same contract as the graph: later updates (playback rate)
  // must reach the next full snapshot, a copy would freeze them at build time.
  const s = settings || readChainSettings(1);
  sendSnapshot(s);
  return { engine: "native", settings: s, input: null, output: null };
}

export function applyPostLimiter(_h, _immediate = false) {
  // The limiter arms itself inside the chain (has_limiter_need in Rust).
}

export function applyPreamp(h, value, immediate = false) {
  if (h?.settings) h.settings.preamp = value;
  post(ID.preamp, value, immediate ? -1 : TAU.preamp);
  syncChainNeeded();
}

export function applyEqBand(h, freq, gain) {
  const index = bandIndex(freq);
  if (index === null) return;
  if (h?.settings?.eqBands) h.settings.eqBands[freq] = gain;
  post(ID.eqBand0 + index, gain, TAU.eqBand);
}

export function applyEqEnabled(h, enabled, bands, immediate = false) {
  if (h?.settings) h.settings.eqEnabled = enabled;
  const tau = immediate ? -1 : TAU.eqAll;
  if (bands) {
    for (let i = 0; i < EQ_FREQUENCIES.length; i += 1) {
      post(ID.eqBand0 + i, Number(bands[EQ_FREQUENCIES[i]]) || 0, tau);
    }
  }
  post(ID.eqEnabled, enabled ? 1 : 0, tau);
  syncChainNeeded();
}

function applyToggle(h, key, enabledId, amountId, enabled, amount, immediate, tau) {
  if (h?.settings) {
    h.settings[`${key}Enabled`] = enabled;
    if (amount !== undefined) h.settings[`${key}Amount`] = amount;
  }
  const t = immediate ? -1 : tau;
  if (amount !== undefined) post(amountId, amount, t);
  post(enabledId, enabled ? 1 : 0, t);
  syncChainNeeded();
}

export function applyLoud(h, enabled, amount, immediate = false) {
  applyToggle(h, "loud", ID.loudEnabled, ID.loudAmount, enabled, amount, immediate, TAU.fx);
}

export function applyCompressor(h, enabled, amount, immediate = false) {
  applyToggle(h, "comp", ID.compEnabled, ID.compAmount, enabled, amount, immediate, TAU.fx);
}

export function applyWidener(h, enabled, amount, immediate = false) {
  applyToggle(h, "wide", ID.wideEnabled, ID.wideAmount, enabled, amount, immediate, TAU.fx);
}

export function applyBass(h, enabled, amount, immediate = false) {
  applyToggle(h, "bass", ID.bassEnabled, ID.bassAmount, enabled, amount, immediate, TAU.fx);
}

export function applyMoreBass(h, immediate = false) {
  // Same contract as the graph: values come from the handle's settings.
  const s = h?.settings ?? readChainSettings(1);
  const tau = immediate ? -1 : TAU.fx;
  post(ID.morebassFreq, Number(s.morebassFreq) || 59, tau);
  post(ID.morebassGain, Number(s.morebassGain) || 1, tau);
  post(ID.morebassVol, Number(s.morebassVol) || 0.83, tau);
  post(ID.morebassEnabled, s.morebassEnabled ? 1 : 0, tau);
  syncChainNeeded();
}

export function applyCrystal(h, enabled, amount, immediate = false) {
  applyToggle(h, "crystal", ID.crystalEnabled, ID.crystalAmount, enabled, amount, immediate, TAU.fx);
}

export function applySlowSmooth(h, enabled, amount, immediate = false) {
  if (h?.settings) {
    h.settings.slowSmoothEnabled = enabled;
    if (amount !== undefined) h.settings.slowSmoothAmount = amount;
  }
  const t = immediate ? -1 : TAU.slowWarm;
  if (amount !== undefined) post(ID.slowAmount, amount, t);
  post(ID.slowEnabled, enabled ? 1 : 0, t);
  // Depth scales with the rate inside the chain, so the rate travels with it —
  // at the same pace as the toggle, or the node's smoothers jump (a click).
  const rate = Number(h?.settings?.playbackRate);
  post(ID.playbackRate, rate > 0 ? rate : 1.0, t);
  syncChainNeeded();
}

export function applyWarm(h, enabled, amount, immediate = false) {
  applyToggle(h, "warm", ID.warmEnabled, ID.warmAmount, enabled, amount, immediate, TAU.slowWarm);
}

export function applyReverb(h, enabled, amount, immediate = false) {
  applyToggle(h, "reverb", ID.reverbEnabled, ID.reverbAmount, enabled, amount, immediate, TAU.reverb);
}

export function applyAllSettings(h, immediate = false) {
  const settings = h?.settings ?? readChainSettings(1);
  if (immediate) {
    sendSnapshot(settings);
    return;
  }
  // Same rule as the wasm engine: a live re-apply ramps, only load time jumps.
  const values = buildSnapshot(settings);
  for (let id = 0; id < values.length; id++) post(id, values[id], TAU.fx);
  syncChainNeeded();
}

/** No module or wasm to fetch: the engine lives in the shell already. */
export function warmUp(_ctx) {
  return Promise.resolve(null);
}
