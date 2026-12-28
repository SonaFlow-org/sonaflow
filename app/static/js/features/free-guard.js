/** Keeps settings of features this edition does not have switched off. */
import { Settings, syncFeatureOn, setStorageMode } from "../modules/storage-sync.js";
import { setSpeed } from "../player/controls.js";

const FX_KEYS = [
  "sf_fx_loud", "sf_fx_comp", "sf_fx_wide", "sf_fx_bass", "sf_fx_morebass",
  "sf_fx_crystal", "sf_fx_slow_smooth", "sf_fx_warm", "sf_fx_reverb",
];

const featureOn = (name) => (window.SF_EDITION?.features?.[name]) !== false;

function enforce() {
  // The sweep is main-thread work the audio render competes with.
  if (document.visibilityState === "hidden") return;
  if (!featureOn("fx")) {
    for (const k of FX_KEYS) {
      if (Settings.get(k) === true) Settings.set(k, false, { sync: false, emit: true });
    }
  }
  if (!featureOn("speed")) {
    try { setSpeed(1); } catch {}
  }
  if (!syncFeatureOn() && Settings.get("sf_storage_mode") === "sync") {
    // getStorageMode() already forces LOCAL; also clear the persisted SYNC so
    // the toggle UI reflects "off" after a license lapse.
    try { setStorageMode("local"); } catch {}
  }
}

export function initFreeGuard() {
  // Nothing to guard when all client-gated features are available.
  if (featureOn("fx") && featureOn("speed") && syncFeatureOn()) return;
  enforce();
  // Catch state applied slightly after boot (session restore) and any live edits.
  setTimeout(enforce, 800);
  setTimeout(enforce, 2500);
  setInterval(enforce, 4000);
}
