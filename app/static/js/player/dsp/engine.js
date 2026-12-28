// Chooses the audio engine, and routes every call to the one that built the chain.
//
// Exports the same 23 names as audio-graph.js with the same signatures, so the only
// change anywhere else is which module the bridge imports from. The alternative -
// branching at the one place a chain is created - would not have been enough: the
// twenty-six apply calls would still be reaching into a handle built by the other
// engine.
//
// Which engine is used is decided per device by `sf_dsp_engine`, read once when the
// chain is built. Everything after that follows the handle, so a chain keeps working
// with the engine it was made by even if the setting changes underneath it.

import * as webaudio from "../audio-graph.js";
import * as wasm from "./wasm-engine.js";
import * as native from "./native-engine.js";
import { nativePlayerAvailable } from "../native-player.js";
import { Settings } from "../../modules/storage-sync.js";

export const ENGINE_KEY = "sf_dsp_engine";
export const ENGINE_WEBAUDIO = "webaudio";
export const ENGINE_WASM = "wasm";
export const ENGINE_NATIVE = "native";
export const ENGINE_NATIVE_DRY = "native-dry";
export { WASM_FAILED_KEY } from "./wasm-engine.js";

// Validates only with wasm SIMD (simd128), which the engine artefact needs:
// Chrome/WebView 91+, Safari 16.4+ (dsp/MODULES.md).
const SIMD_PROBE = new Uint8Array([
  0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0,
  10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11,
]);

let _wasmSupported = null;

/// AudioWorklet is a secure-context API: over plain http the worklet can never
/// load, which is the usual shape of a self-hosted server on a LAN address.
export function secureContextOk() {
  return typeof window === "undefined" || window.isSecureContext !== false;
}

/// Whether this browser can host the Rust chain at all. Synchronous by necessity:
/// the engine is chosen before there is an AudioContext to ask.
export function wasmSupported() {
  if (_wasmSupported !== null) return _wasmSupported;
  try {
    _wasmSupported = secureContextOk()
      && typeof WebAssembly !== "undefined"
      && typeof AudioWorkletNode !== "undefined"
      && WebAssembly.validate(SIMD_PROBE);
  } catch {
    _wasmSupported = false;
  }
  return _wasmSupported;
}

/// Supported, and not already known to fail in this build: a chain that fell back
/// stays on Web Audio until the user asks for DSP again or a new build arrives
/// (the flag holds the failing build; an old `true` counts as another build).
function wasmUsable() {
  if (!wasmSupported()) return false;
  try {
    return Settings.get(wasm.WASM_FAILED_KEY, false) !== wasm.currentBuild();
  } catch {
    return true;
  }
}

/// The engine this device is set to use. Anything unrecognised means the one
/// that has always been there. On an APK with the native player, no explicit
/// choice means native — that is the whole point of the shell.
export function selectedEngine() {
  let value = null;
  try {
    value = Settings.get(ENGINE_KEY, null);
  } catch {
    /* storage unavailable: stay on the default */
  }
  // "native-dry" is the same player with the chain off, not a fourth engine.
  if ((value === ENGINE_NATIVE || value === ENGINE_NATIVE_DRY) && nativePlayerAvailable()) {
    return ENGINE_NATIVE;
  }
  // "wasm" on an APK means the same Rust chain in its best host: the Media3
  // player. Read-time mapping, not a stored migration — a storage-snapshot
  // restore cannot undo it.
  if (value === ENGINE_WASM) {
    return nativePlayerAvailable() ? ENGINE_NATIVE : (wasmUsable() ? ENGINE_WASM : ENGINE_WEBAUDIO);
  }
  if (value === ENGINE_WEBAUDIO) return ENGINE_WEBAUDIO;
  // No choice stored: the Rust chain wherever it can run, the Web Audio graph
  // wherever it cannot. A browser without wasm SIMD would otherwise play dry.
  return nativePlayerAvailable() ? ENGINE_NATIVE : (wasmUsable() ? ENGINE_WASM : ENGINE_WEBAUDIO);
}

function selected() {
  const engine = selectedEngine();
  return engine === ENGINE_NATIVE ? native : engine === ENGINE_WASM ? wasm : webaudio;
}

/// A handle carries its own engine, so calls follow the chain rather than the
/// current setting.
function forHandle(h) {
  if (h && h.engine === ENGINE_NATIVE) return native;
  return h && h.engine === ENGINE_WASM ? wasm : webaudio;
}

// Pure helpers with a single implementation. Reading settings out of storage and
// deciding whether the chain is needed must not exist twice, so these are the
// original functions, not wrappers.
export const EQ_FREQUENCIES = webaudio.EQ_FREQUENCIES;
export const readChainSettings = webaudio.readChainSettings;
export const chainNeeded = webaudio.chainNeeded;
export const hasLimiterNeed = webaudio.hasLimiterNeed;
export const makeBassEnhancerCurve = webaudio.makeBassEnhancerCurve;
export const makeCrystalCurve = webaudio.makeCrystalCurve;
export const makeWarmCurve = webaudio.makeWarmCurve;
export const makeReverbImpulse = webaudio.makeReverbImpulse;

export function buildProcessingChain(ctx, settings) {
  return selected().buildProcessingChain(ctx, settings);
}

export function applyPostLimiter(h, immediate = false) {
  return forHandle(h).applyPostLimiter(h, immediate);
}

export function applyPreamp(h, value, immediate = false) {
  return forHandle(h).applyPreamp(h, value, immediate);
}

export function applyEqBand(h, freq, gain) {
  return forHandle(h).applyEqBand(h, freq, gain);
}

export function applyPeqBand(h, index, band, immediate = false) {
  return forHandle(h).applyPeqBand(h, index, band, immediate);
}

export function applyAutoPreamp(h, enabled, immediate = false) {
  return forHandle(h).applyAutoPreamp(h, enabled, immediate);
}

export function applyVoicing(h, voicing, immediate = false) {
  return forHandle(h).applyVoicing(h, voicing, immediate);
}

/// Promise of the auto-preamp's current attenuation in dB, or null.
export function readAutoPreampDb(h) {
  return forHandle(h).readAutoPreampDb(h);
}

/// Promise of the limiter's current gain reduction in dB, or null.
export function readLimiterReductionDb(h) {
  return forHandle(h).readLimiterReductionDb(h);
}

export function applyPeqEnabled(h, enabled, bands, immediate = false) {
  return forHandle(h).applyPeqEnabled(h, enabled, bands, immediate);
}

export function applyEqEnabled(h, enabled, bands, immediate = false) {
  return forHandle(h).applyEqEnabled(h, enabled, bands, immediate);
}

export function applyLoud(h, enabled, amount, immediate = false) {
  return forHandle(h).applyLoud(h, enabled, amount, immediate);
}

export function applyCompressor(h, enabled, amount, immediate = false) {
  return forHandle(h).applyCompressor(h, enabled, amount, immediate);
}

export function applyWidener(h, enabled, amount, immediate = false) {
  return forHandle(h).applyWidener(h, enabled, amount, immediate);
}

export function applyBass(h, enabled, amount, immediate = false) {
  return forHandle(h).applyBass(h, enabled, amount, immediate);
}

export function applyMoreBass(h, immediate = false) {
  return forHandle(h).applyMoreBass(h, immediate);
}

export function applyCrystal(h, enabled, amount, immediate = false) {
  return forHandle(h).applyCrystal(h, enabled, amount, immediate);
}

export function applySlowSmooth(h, enabled, amount, immediate = false) {
  return forHandle(h).applySlowSmooth(h, enabled, amount, immediate);
}

export function applyWarm(h, enabled, amount, immediate = false) {
  return forHandle(h).applyWarm(h, enabled, amount, immediate);
}

export function applyReverb(h, enabled, amount, immediate = false) {
  return forHandle(h).applyReverb(h, enabled, amount, immediate);
}

export function applyAllSettings(h, immediate = false) {
  return forHandle(h).applyAllSettings(h, immediate);
}

/// Starts loading the wasm engine early, so the splice has happened before playback
/// begins. A no-op on the default engine.
export function warmUpEngine(ctx) {
  if (selectedEngine() !== ENGINE_WASM) return Promise.resolve(null);
  return wasm.warmUp(ctx).catch((err) => {
    if (typeof console !== "undefined") {
      console.warn("[dsp] warm-up failed; the chain will fall back to Web Audio", err);
    }
    return null;
  });
}
