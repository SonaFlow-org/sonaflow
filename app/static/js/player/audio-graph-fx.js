// Stand-in for player/audio-graph-fx.js in editions built without FX.
//
// The core chain imports the FX stage by name, so the file has to exist; this one
// exports the same surface and builds nothing. buildFxStage returning false is what
// tells the core to end the chain at its own limiter, so a build shipping this file
// still plays — preamp, EQ and the limiter, no effects.
//
// readFxSettings still reads the same keys. The settings object then keeps the shape
// it has always had, and the limiter arms on exactly the conditions it used to: the
// FX-less edition never built the effect nodes either, it only skipped them.

import { Settings } from "../modules/storage-sync.js";

function num(key, def) {
  const v = parseFloat(Settings.get(key) || String(def));
  return Number.isFinite(v) ? v : def;
}

export function readFxSettings() {
  return {
    loudEnabled: Settings.get("sf_fx_loud") === true,
    loudAmount: num("sf_fx_loud_amount", 0.5),
    compEnabled: Settings.get("sf_fx_comp") === true,
    compAmount: num("sf_fx_comp_amount", 0.5),
    wideEnabled: Settings.get("sf_fx_wide") === true,
    wideAmount: num("sf_fx_wide_amount", 0.5),
    bassEnabled: Settings.get("sf_fx_bass") === true,
    bassAmount: num("sf_fx_bass_amount", 0.1),
    morebassEnabled: Settings.get("sf_fx_morebass") === true,
    morebassFreq: num("sf_fx_morebass_freq", 59),
    morebassGain: num("sf_fx_morebass_gain", 1),
    morebassVol: num("sf_fx_morebass_vol", 0.83),
    crystalEnabled: Settings.get("sf_fx_crystal") === true,
    crystalAmount: num("sf_fx_crystal_amount", 0.5),
    // No control for it any more: a value saved earlier must not keep it running.
    slowSmoothEnabled: false,
    slowSmoothAmount: 0.45,
    warmEnabled: Settings.get("sf_fx_warm") === true,
    warmAmount: num("sf_fx_warm_amount", 0.35),
    reverbEnabled: Settings.get("sf_fx_reverb") === true,
    reverbAmount: num("sf_fx_reverb_amount", 0.5),
  };
}

// The core never asks for a curve while the FX stage is absent, but a caller that
// does gets a pass-through rather than an undefined.
function identityCurve(n = 512) {
  const curve = new Float32Array(n);
  for (let i = 0; i < n; i++) curve[i] = (i * 2) / (n - 1) - 1;
  return curve;
}

export function makeBassEnhancerCurve() { return identityCurve(); }
export function makeCrystalCurve() { return identityCurve(1024); }
export function makeWarmCurve() { return identityCurve(); }
export function makeReverbImpulse() { return null; }

export function applyLoud() {}
export function applyVoicing() {}
export function applyCompressor() {}
export function applyWidener() {}
export function applyBass() {}
export function applyMoreBass() {}
export function applyCrystal() {}
export function applySlowSmooth() {}
export function applyWarm() {}
export function applyReverb() {}
export function applyFxSettings() {}

export function buildFxStage() {
  return false;
}
