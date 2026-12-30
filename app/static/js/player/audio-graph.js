// Core of the shared chain: preamp, the 31-band EQ and the tail limiter, on both a
// live AudioContext and an OfflineAudioContext — the live player (visualizer-bridge)
// and the offline export renderer build the same graph from the same settings
// snapshot, so exports sound like playback.
//
// Everything past the EQ lives in audio-graph-fx.js and is reached only through
// buildFxStage/applyFxSettings, so an edition without FX can drop that file for a
// stub. AudioParam plumbing shared by both halves is in
// audio-graph-params.js. This file re-exports the FX names it does not own, so the
// module's public surface is what it always was.

import { Settings } from "../modules/storage-sync.js";
import { numSetting as _num, setParam as _set, hasLimiterNeed, applyPostLimiter } from "./audio-graph-params.js";
import * as fx from "./audio-graph-fx.js";
import { PEQ_BANDS, BAND_TYPE, normalizeBand, normalizeBands, hasActiveBand } from "./eq-presets-apo.js";
import { EQ_Q, solveEqBands } from "./eq-solve.js";

// The BiquadFilterNode type each parametric band type runs as.
const PEQ_NODE_TYPES = {
  [BAND_TYPE.PK]: "peaking",
  [BAND_TYPE.LS]: "lowshelf",
  [BAND_TYPE.HS]: "highshelf",
  [BAND_TYPE.LP]: "lowpass",
  [BAND_TYPE.HP]: "highpass",
};

const _FX_ALLOWED = typeof window === "undefined" || (window.SF_EDITION?.features?.fx) !== false;

export const EQ_FREQUENCIES = [
  20, 25, 31.5, 40, 50, 63, 80, 100, 125, 160, 200, 250, 315, 400, 500, 630, 800,
  1000, 1250, 1600, 2000, 2500, 3150, 4000, 5000, 6300, 8000, 10000, 12500, 16000, 20000
];

// Stored is the curve the sliders describe (eqTarget); the chain takes the
// filter gains that produce it (eqBands).
export function readChainSettings(playbackRate = 1, sampleRate = 0) {
  let eqTarget = {};
  try { eqTarget = JSON.parse(Settings.get("sf_eq_bands") || "{}") || {}; } catch {}
  return {
    eqEnabled: Settings.get("sf_eq_enabled") === true,
    eqTarget,
    eqBands: solveEqBands(eqTarget, EQ_FREQUENCIES, sampleRate),
    preamp: _num("sf_eq_preamp", 1.0),
    // One power switch for both equalizers.
    peqEnabled: Settings.get("sf_eq_enabled") === true,
    peqBands: normalizeBands(Settings.get("sf_peq_bands")),
    autoPreamp: Settings.get("sf_eq_auto_preamp") !== false,
    // "new" or "car": the chain as it sounds now, or as it sounded before
    // 2026-09-07, kept switchable for comparison on the same track.
    voicing: Settings.get("sf_dsp_voicing") === "car" ? "car" : "new",
    ...fx.readFxSettings(),
    tapePitch: Settings.get("sf_tape_pitch") !== false,
    playbackRate,
  };
}

export function chainNeeded(s) {
  // An attenuation from a hundredth runs the chain; any boost is covered by hasLimiterNeed.
  return s.eqEnabled || peqActive(s) || s.wideEnabled || s.preamp < 0.99 || hasLimiterNeed(s);
}

// Same rule as the engine's peq_active: on, and at least one band not off.
function peqActive(s) {
  return s.peqEnabled === true && hasActiveBand(s.peqBands);
}

// The auto-preamp sweeps the EQs' response on the same points the engine
// does: 64 log-spaced points over 20 Hz..20 kHz plus every active band's
// centre, where a narrow band peaks between grid points.
const AUTO_GRID_POINTS = 64;
const AUTO_GRID_LOW_HZ = 20;
const AUTO_GRID_HIGH_HZ = 20000;

function autoGridFreqs() {
  const out = new Float32Array(AUTO_GRID_POINTS);
  const ratio = AUTO_GRID_HIGH_HZ / AUTO_GRID_LOW_HZ;
  for (let i = 0; i < AUTO_GRID_POINTS; i += 1) {
    out[i] = AUTO_GRID_LOW_HZ * Math.pow(ratio, i / (AUTO_GRID_POINTS - 1));
  }
  return out;
}

/// Peak gain, in dB, of everything linear in the settings that can raise the
/// level: both EQs, Loud's shelves, Crystal's tone stage, Warm's filters and
/// MoreBass's parallel band — the same list the engine sweeps. Measured
/// through a probe BiquadFilterNode's getFrequencyResponse, so the numbers
/// are the browser's own, not a second copy of the formulas. The Bass+
/// shaper (nonlinear), Slow (cuts) and the reverb are not counted.
export function eqPeakGainDb(h) {
  const s = h.settings;
  const sections = [];
  if (s.eqEnabled) {
    for (const freq of EQ_FREQUENCIES) {
      const gain = Number(s.eqBands?.[freq]) || 0;
      if (Math.abs(gain) > 1e-4) sections.push({ type: "peaking", freq, q: EQ_Q, gain });
    }
  }
  if (s.peqEnabled) {
    for (const b of normalizeBands(s.peqBands)) {
      if (b.type === BAND_TYPE.OFF) continue;
      const isPass = b.type === BAND_TYPE.LP || b.type === BAND_TYPE.HP;
      sections.push({
        type: PEQ_NODE_TYPES[b.type],
        freq: b.freq,
        q: isPass ? 20 * Math.log10(b.q) : b.q,
        gain: isPass ? 0 : b.gain,
      });
    }
  }
  if (_FX_ALLOWED) {
    // Same numbers as applyLoud / applyCrystal / applyWarm / applyMoreBass.
    if (s.loudEnabled) {
      const a = Number(s.loudAmount) || 0;
      sections.push({ type: "lowshelf", freq: 80, q: 1, gain: a * 12 });
      sections.push({ type: "highshelf", freq: 10000, q: 1, gain: a * 3 });
    }
    if (s.crystalEnabled) {
      const raw = Number(s.crystalAmount);
      const a = Number.isFinite(raw) ? Math.max(0, Math.min(1, raw)) : 0.5;
      sections.push({ type: "peaking", freq: 3000, q: 0.8, gain: a * 2.5 });
      sections.push({ type: "highshelf", freq: 10500, q: 1, gain: a * 8 });
    }
    if (s.warmEnabled) {
      const raw = Number(s.warmAmount);
      const a = Number.isFinite(raw) ? Math.max(0, Math.min(1, raw)) : 0.35;
      sections.push({ type: "peaking", freq: 190, q: 0.9, gain: a * 3.5 });
      sections.push({ type: "peaking", freq: 950, q: 1.0, gain: -a * 2.5 });
      sections.push({ type: "highshelf", freq: 5200, q: 1, gain: -a * 1.5 });
    }
    if (s.morebassEnabled) {
      const mix = (Number(s.morebassGain) || 0) * (Number(s.morebassVol) || 0);
      if (mix > 0) {
        // A band-pass added in parallel peaks at 1 + mix at its centre, in
        // phase; a peaking section of that gain and the same Q is the shape.
        sections.push({ type: "peaking", freq: Number(s.morebassFreq) || 59, q: 1.2, gain: 20 * Math.log10(1 + mix) });
      }
    }
  }
  if (!sections.length) return 0;
  if (!h.probe) h.probe = h.ctx.createBiquadFilter();
  if (!h.probeGrid) h.probeGrid = autoGridFreqs();
  const nyquist = h.ctx.sampleRate / 2;
  const centres = sections.map(sec => sec.freq).filter(f => f > 0 && f < nyquist);
  const freqs = new Float32Array(h.probeGrid.length + centres.length);
  freqs.set(h.probeGrid);
  freqs.set(centres, h.probeGrid.length);
  const total = new Float64Array(freqs.length);
  const mag = new Float32Array(freqs.length);
  const phase = new Float32Array(freqs.length);
  for (const sec of sections) {
    h.probe.type = sec.type;
    h.probe.frequency.value = sec.freq;
    h.probe.Q.value = sec.q;
    h.probe.gain.value = sec.gain;
    h.probe.getFrequencyResponse(freqs, mag, phase);
    for (let i = 0; i < mag.length; i += 1) {
      total[i] += mag[i] > 0 ? 20 * Math.log10(mag[i]) : 0;
    }
  }
  let peak = -Infinity;
  for (let i = 0; i < total.length; i += 1) if (total[i] > peak) peak = total[i];
  return Number.isFinite(peak) ? peak : 0;
}

// The preamp the graph actually applies. With the auto-preamp on it is the
// compensation alone — the flag takes the control over and the manual value
// waits. Every EQ and FX change lands here so the two stay in step;
// h.autoPreampDb is what the panel shows.
const AUTO_RELEASE_TC = 0.25;

function syncPreamp(h, immediate, tc = 0.01) {
  let value = h.settings.preamp;
  h.autoPreampDb = 0;
  if (h.settings.autoPreamp === true) {
    const peak = eqPeakGainDb(h);
    const comp = peak > 0 ? -peak : 0;
    h.autoPreampDb = -comp;
    value = Math.pow(10, comp / 20);
    // Down with the change that asked for it, back up slowly (tau::AUTO_RELEASE_MS).
    if (value > h.preamp.gain.value) tc = Math.max(tc, AUTO_RELEASE_TC);
  }
  _set(h, h.preamp.gain, value, immediate, tc);
}

export function applyPreamp(h, value, immediate = false) {
  h.settings.preamp = value;
  syncPreamp(h, immediate);
  applyPostLimiter(h, immediate);
}

export function applyAutoPreamp(h, enabled, immediate = false) {
  h.settings.autoPreamp = enabled === true;
  syncPreamp(h, immediate);
}

/// What the auto-preamp takes off, in dB, as a promise so the engines that
/// have to ask their chain for it (wasm, native) share one shape.
export function readAutoPreampDb(h) {
  const v = h ? h.autoPreampDb : null;
  return Promise.resolve(Number.isFinite(v) ? v : null);
}

/// What the tail limiter is taking off right now, in dB (0 = idle), same
/// promise shape as readAutoPreampDb.
export function readLimiterReductionDb(h) {
  const r = h?.postLimiter?.reduction;
  return Promise.resolve(Number.isFinite(r) ? Math.max(0, -r) : null);
}

/// "car" switches the widener's split and the limiter to their pre-2026-09-07
/// shape; anything else is the current voicing. Both halves of the switch
/// live where their nodes do: the split in the FX stage, the limiter in the
/// post-limiter parameters.
export function applyVoicing(h, voicing, immediate = false) {
  h.settings.voicing = voicing === "car" ? "car" : "new";
  fx.applyVoicing(h, h.settings.voicing === "car", immediate);
  applyPostLimiter(h, immediate);
}

export function applyEqBand(h, freq, gain) {
  h.settings.eqBands[freq] = gain;
  const filter = h.eqByFreq ? h.eqByFreq.get(freq) : h.eqFilters.find(f => f.frequency.value === freq);
  // A raw .value step swaps biquad coefficients between two samples while the
  // filter state still carries the old response — that is the zipper noise heard
  // while dragging a band. A 10ms ramp is imperceptible as latency.
  if (filter) _set(h, filter.gain, h.settings.eqEnabled ? gain : 0, false, 0.01);
  if (h.settings.autoPreamp) syncPreamp(h, false);
}

export function applyEqEnabled(h, enabled, bands, immediate = false) {
  h.settings.eqEnabled = enabled;
  if (bands) h.settings.eqBands = bands;
  h.eqFilters.forEach(filter => {
    const gain = enabled ? (h.settings.eqBands[filter.frequency.value] || 0) : 0;
    _set(h, filter.gain, gain, immediate, 0.02);
  });
  if (h.settings.autoPreamp) syncPreamp(h, immediate, 0.02);
  // The EQ is one of the limiter's arming conditions; only the preamp used to re-arm it.
  applyPostLimiter(h, immediate);
}

// One parametric band. The type is a step — the reference has no ramp for a
// filter's kind — and an off band runs as a peaking section at 0 dB, which is
// transparent. Low-pass and high-pass take a plain Q and hand the node the dB
// resonance those types read, the same conversion the engine makes.
export function applyPeqBand(h, index, band, immediate = false, tc = 0.01) {
  if (!Array.isArray(h.settings.peqBands)) h.settings.peqBands = normalizeBands(h.settings.peqBands);
  const b = normalizeBand(band);
  h.settings.peqBands[index] = b;
  const node = h.peqNodes ? h.peqNodes[index] : null;
  if (!node) return;
  const on = h.settings.peqEnabled === true && b.type !== BAND_TYPE.OFF;
  const isPass = b.type === BAND_TYPE.LP || b.type === BAND_TYPE.HP;
  node.type = on ? PEQ_NODE_TYPES[b.type] : "peaking";
  _set(h, node.frequency, b.freq, immediate, tc);
  _set(h, node.Q, isPass ? 20 * Math.log10(b.q) : b.q, immediate, tc);
  _set(h, node.gain, on && !isPass ? b.gain : 0, immediate, tc);
  if (h.settings.autoPreamp) syncPreamp(h, immediate, tc);
  applyPostLimiter(h, immediate);
}

export function applyPeqEnabled(h, enabled, bands, immediate = false) {
  h.settings.peqEnabled = enabled === true;
  if (bands) h.settings.peqBands = normalizeBands(bands);
  else h.settings.peqBands = normalizeBands(h.settings.peqBands);
  for (let i = 0; i < PEQ_BANDS; i += 1) {
    applyPeqBand(h, i, h.settings.peqBands[i], immediate, 0.02);
  }
}

export function applyAllSettings(h, immediate = false) {
  const s = h.settings;
  applyEqEnabled(h, s.eqEnabled, s.eqBands, immediate);
  applyPeqEnabled(h, s.peqEnabled, s.peqBands, immediate);
  fx.applyFxSettings(h, immediate);
  // After the EQs and the effects, so the auto-preamp sees everything it
  // compensates.
  applyAutoPreamp(h, s.autoPreamp, immediate);
  applyPreamp(h, s.preamp, immediate);
  applyVoicing(h, s.voicing, immediate);
  applyPostLimiter(h, immediate);
}

// Builds preamp → EQ → FX → post-limiter on the given context. Caller connects
// something into h.input and h.output into its own sink. Settings object is kept
// by reference on h.settings and mutated by the apply* functions.
export function buildProcessingChain(ctx, settings) {
  const isOffline = typeof OfflineAudioContext !== "undefined" && ctx instanceof OfflineAudioContext;
  const h = { ctx, settings, reverbTapConnected: false, crystalTapConnected: false, offline: isOffline };
  // The FX stage cannot import this module back; it calls this when an effect
  // that raises the level moves, so the auto-preamp follows.
  h.onFxChanged = (immediate) => {
    if (h.settings.autoPreamp === true && h.preamp) syncPreamp(h, immediate, 0.05);
  };

  h.preamp = ctx.createGain();
  h.input = h.preamp;

  let lastNode = h.preamp;
  h.eqFilters = [];
  h.eqByFreq = new Map();
  EQ_FREQUENCIES.forEach((freq) => {
    const filter = ctx.createBiquadFilter();
    filter.type = "peaking";
    filter.frequency.value = freq;
    filter.Q.value = EQ_Q;
    filter.gain.value = 0;
    h.eqFilters.push(filter);
    h.eqByFreq.set(freq, filter);
    lastNode.connect(filter);
    lastNode = filter;
  });

  // Parametric EQ: sixteen sections of whatever type a preset asks for, right
  // after the graphic EQ. All of them stay in the graph; an unused one is a
  // peaking section at 0 dB.
  h.peqNodes = [];
  for (let i = 0; i < PEQ_BANDS; i += 1) {
    const node = ctx.createBiquadFilter();
    node.type = "peaking";
    node.frequency.value = 1000;
    node.Q.value = 1;
    node.gain.value = 0;
    h.peqNodes.push(node);
    lastNode.connect(node);
    lastNode = node;
  }

  // Editions without the FX stage get preamp → EQ → limiter only. The stub the
  // free edition ships returns false here, so a mismatched build still ends in a
  // limiter rather than a chain with no output.
  if (_FX_ALLOWED === false || fx.buildFxStage(ctx, h, lastNode) !== true) {
    h.postLimiter = ctx.createDynamicsCompressor();
    // Same trim as the full stage: the browser's makeup must not make arming
    // the limiter a loudness change.
    h.limiterTrim = ctx.createGain();
    h.postLimiter.connect(h.limiterTrim);
    h.output = h.limiterTrim;
    lastNode.connect(h.postLimiter);
    applyEqEnabled(h, settings.eqEnabled, settings.eqBands, true);
    applyPeqEnabled(h, settings.peqEnabled, settings.peqBands, true);
    applyAutoPreamp(h, settings.autoPreamp, true);
    applyPreamp(h, settings.preamp, true);
    applyVoicing(h, settings.voicing, true);
    applyPostLimiter(h, true);
    return h;
  }

  applyAllSettings(h, true);
  return h;
}

// Owned elsewhere, exported here so importers keep seeing one module.
export { hasLimiterNeed, applyPostLimiter };
export {
  makeBassEnhancerCurve,
  makeCrystalCurve,
  makeWarmCurve,
  makeReverbImpulse,
  applyLoud,
  applyCompressor,
  applyWidener,
  applyBass,
  applyMoreBass,
  applyCrystal,
  applySlowSmooth,
  applyWarm,
  applyReverb,
} from "./audio-graph-fx.js";
