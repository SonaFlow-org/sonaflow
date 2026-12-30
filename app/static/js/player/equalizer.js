import { Settings } from "../modules/storage-sync.js";
import * as audioEngine from "./visualizer-bridge.js";
import { getCurrentSpeed, setSpeed, setTapePitch, syncSpeedUi } from "./controls.js";
import { L } from "../modules/i18n.js";
import { isRemoteControllerActive as isRemoteController, getMirror } from "../modules/remote/mirror.js";
import { PEQ_BANDS, BAND_TYPE, normalizeBand, normalizeBands, parseApo, serializeApo } from "./eq-presets-apo.js";
import { peqResponseDb, bellEdges } from "./peq-response.js";
import { solveEqBands, eqResponseDb, spreadSlider } from "./eq-solve.js";

const _ED = window.SF_EDITION || {};
const FX_ALLOWED = (_ED.features?.fx) !== false;
const SPEED_ALLOWED = (_ED.features?.speed) !== false;
const HEADPHONES_ALLOWED = (_ED.features?.headphones) !== false;
const HEADPHONES_ICON = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 18v-6a9 9 0 0 1 18 0v6"/><path d="M21 19a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h3zM3 19a2 2 0 0 0 2 2h1a2 2 0 0 0 2-2v-3a2 2 0 0 0-2-2H3z"/></svg>';
const EQ_BANDS_LIMIT = (_ED.limits?.eq_bands) || 0;
const _bandModeAllowed = (m) => !EQ_BANDS_LIMIT || m <= EQ_BANDS_LIMIT;
const _upsell = (feature) => window.dispatchEvent(new CustomEvent("sf:upsell", { detail: { feature } }));

const PRESETS = {
  "Bass Boost": { 20: 6, 25: 6, 31.5: 5.5, 40: 5, 50: 4, 63: 3, 80: 2, 100: 1 },
  "Treble Boost": { 4000: 2, 5000: 3, 6300: 4, 8000: 5, 10000: 6, 12500: 6, 16000: 6, 20000: 6 },
  "Rock": { 31.5: 4.5, 63: 3.5, 125: 3, 250: 1, 1000: -1, 2000: 2, 4000: 3.5, 8000: 4.5, 16000: 5 },
  "Pop": { 31.5: -1.5, 63: 2.5, 125: 3.5, 250: 3, 500: 1, 1000: -1, 2000: -1.5, 4000: -1, 8000: 1.5, 16000: 2 },
  "Jazz": { 31.5: 3, 63: 2, 125: 1.5, 250: 2, 500: -1, 1000: -1.5, 2000: 0, 4000: 1.5, 8000: 2.5, 16000: 3 },
  "Electronic": { 31.5: 5, 63: 4, 250: 0, 500: -2, 1000: -1.5, 2000: 0, 4000: 1.5, 8000: 4, 16000: 5 },
  "Vocal Boost": { 500: 1.5, 1000: 3, 2000: 3.5, 4000: 3, 8000: 1.5 },
};

const PRESET_I18N_KEYS = {
  "Bass Boost": "eq.preset.bass_boost",
  "Treble Boost": "eq.preset.treble_boost",
  "Rock": "eq.preset.rock",
  "Pop": "eq.preset.pop",
  "Jazz": "eq.preset.jazz",
  "Electronic": "eq.preset.electronic",
  "Vocal Boost": "eq.preset.vocal_boost",
};

const PEQ_TYPE_LABELS = {
  [BAND_TYPE.PK]: 'PK',
  [BAND_TYPE.LS]: 'LS',
  [BAND_TYPE.HS]: 'HS',
  [BAND_TYPE.LP]: 'LP',
  [BAND_TYPE.HP]: 'HP',
};

const PEQ_TYPE_ORDER = [BAND_TYPE.PK, BAND_TYPE.LS, BAND_TYPE.HS, BAND_TYPE.LP, BAND_TYPE.HP];

const FX_KEYS = ["loud", "comp", "wide", "bass", "morebass", "crystal", "slow_smooth", "warm", "reverb"];
const FX_CONFIG = [
  { key: 'loud', label: 'Loud', desc: 'Bass + presence', defaultAmount: 0.5 },
  { key: 'comp', label: 'Comp', desc: 'Compression', defaultAmount: 0.5 },
  { key: 'wide', label: 'Wide', desc: 'Stereo width', defaultAmount: 0.5 },
  { key: 'bass', label: 'Bass+', desc: 'Harmonic enhancer', defaultAmount: 0.1 },
  { key: 'morebass', label: 'MoreBass', desc: 'Sub bass boost', params: [
    { id: 'freq', label: 'Hz', min: 30, max: 120, step: 1, default: 59, fmt: v => String(Math.round(v)) },
    { id: 'gain', label: 'G', min: 0, max: 3, step: 0.05, default: 1, fmt: v => v.toFixed(2) },
    { id: 'vol', label: 'V', min: 0, max: 1, step: 0.01, default: 0.83, fmt: v => Math.round(v * 100) + '%' },
  ]},
  { key: 'crystal', label: 'Crystal', desc: 'Air exciter', defaultAmount: 0.5 },
  { key: 'slow_smooth', label: 'Slow Smooth', desc: 'Slow playback smoother', defaultAmount: 0.45 },
  { key: 'warm', label: 'Warm', desc: 'Voice body + color', defaultAmount: 0.35 },
  { key: 'reverb', label: 'Reverb', desc: 'Slowed + reverb space', defaultAmount: 0.5 },
];

function clampNumber(value, min, max, fallback) {
  const parsed = parseFloat(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}

function isEqualizerAvailable() {
  // The APK's native engine runs the full chain outside Web Audio: EQ/FX stay.
  // native-dry is that player with the chain off — every control here is dead,
  // so the panel hides instead of promising what the mode does not do.
  if (audioEngine.usesNativePlayerPath()) return !audioEngine.nativeChainDisabled();
  return !audioEngine.usesNativeAudioOutput();
}

function fxMethodName(fx) {
  return String(fx || "")
    .split("_")
    .filter(Boolean)
    .map(part => part.charAt(0).toUpperCase() + part.slice(1))
    .join("");
}

const _remoteEqTimers = new Map();
// Last local edit sent to the target: its echo must not snap a slider back mid-drag
let _lastRemoteEqSendAt = 0;
const REMOTE_ECHO_QUIET_MS = 700;

// Raw setting strings from the target, read the way Settings.get reads its own
function _rawSettingReader(map) {
  return (key) => {
    const v = map[key];
    if (v === undefined || v === null) return null;
    if (v === "true") return true;
    if (v === "false") return false;
    return v;
  };
}

function sendRemoteEq(action, payload = {}, { throttleMs = 0, key = action } = {}) {
  _lastRemoteEqSendAt = performance.now();
  const fire = () => {
    _remoteEqTimers.delete(key);
    import("../modules/remote/controller-role.js")
      .then(m => m.remoteCommand(action, payload).catch(() => {}))
      .catch(() => {});
  };
  if (!throttleMs) {
    const pending = _remoteEqTimers.get(key);
    if (pending) clearTimeout(pending);
    fire();
    return;
  }
  if (_remoteEqTimers.has(key)) return;
  _remoteEqTimers.set(key, setTimeout(fire, throttleMs));
}

// Limiter light: lit from WARM dB of gain reduction, red from HOT, and it
// keeps its last peak for HOLD ms so a short hit can be seen.
const LIMITER_POLL_MS = 100;
const LIMITER_WARM_DB = 0.3;
const LIMITER_HOT_DB = 3;
const LIMITER_HOLD_MS = 900;
// Points of the drawn response per gap between two sliders.
const CURVE_POINTS = { 10: 12, 15: 8, 31: 4 };

// Interpolates preset anchor points to all target frequencies (log-scale).
// For freqs outside the defined range the nearest anchor value is used.
function interpolatePreset(anchorMap, allFreqs) {
  const anchors = Object.entries(anchorMap)
    .map(([f, g]) => [parseFloat(f), g])
    .sort((a, b) => a[0] - b[0]);

  if (anchors.length === 0) return {};

  const result = {};
  allFreqs.forEach(freq => {
    const lower = anchors.filter(([f]) => f <= freq);
    const upper = anchors.filter(([f]) => f >= freq);
    if (lower.length === 0) {
      result[freq] = upper[0][1];
    } else if (upper.length === 0) {
      result[freq] = lower[lower.length - 1][1];
    } else {
      const [f0, g0] = lower[lower.length - 1];
      const [f1, g1] = upper[0];
      if (f0 === f1) {
        result[freq] = g0;
      } else {
        const t = (Math.log(freq) - Math.log(f0)) / (Math.log(f1) - Math.log(f0));
        result[freq] = +(g0 + t * (g1 - g0)).toFixed(2);
      }
    }
  });
  return result;
}


// The preamp is stored as a linear gain 0..2; the panel reads and takes it in dB.
export function preampDbText(gain) {
  if (!(gain > 0.001)) return '−∞ dB';
  const db = 20 * Math.log10(gain);
  if (Math.abs(db) < 0.05) return '0 dB';
  return `${db > 0 ? '+' : '−'}${Math.abs(db).toFixed(1)} dB`;
}

export function preampGainFromDb(text) {
  const s = String(text ?? '').replace(/−/g, '-').replace(/db/i, '').trim();
  if (/^-?\s*(∞|inf)/i.test(s)) return 0;
  if (!/^[-+]?\d+([.,]\d*)?$/.test(s)) return null;
  const db = parseFloat(s.replace(',', '.'));
  return Math.min(2, Math.max(0, Math.pow(10, db / 20)));
}

class Equalizer {
  constructor() {
    this.container = null;
    this.frequencies = audioEngine.getEqFrequencies();
    this.bandMode = parseInt(Settings.get("sf_eq_band_count") || "10");
    if (!_bandModeAllowed(this.bandMode)) this.bandMode = 10;
    this.isVisible = false;
    this.fxOpen = false;
    this.peqOpen = false;
    this._loadState((key) => Settings.get(key));

    this.init();
    if (isRemoteController()) this._syncRemoteView();
  }

  // Sound settings from any source: this device's Settings, or a remote target's
  _loadState(get) {
    this.enabled = get("sf_eq_enabled") === true;
    try { this.gains = JSON.parse(get("sf_eq_bands") || "{}"); } catch { this.gains = {}; }
    this.preamp = parseFloat(get("sf_eq_preamp") || "1.0");
    this.balance = clampNumber(get("sf_balance"), -1, 1, 0);
    this.mono = get("sf_mono") === true;
    this.peqBands = normalizeBands(get("sf_peq_bands"));
    this.autoPreamp = get("sf_eq_auto_preamp") !== false;

    FX_CONFIG.forEach(fx => {
      this[this._fxStateKey(fx.key)] = get(`sf_fx_${fx.key}`) === true;
      if (fx.params) {
        fx.params.forEach(p => {
          this[this._fxParamKey(fx.key, p.id)] = clampNumber(get(`sf_fx_${fx.key}_${p.id}`), p.min, p.max, p.default);
        });
      } else {
        this[this._fxAmountKey(fx.key)] = parseFloat(get(`sf_fx_${fx.key}_amount`) || String(fx.defaultAmount));
      }
    });
  }

  // Panel shows the controlled device's values while controlling, own ones after.
  // UI only: neither side's settings or audio are touched here.
  _syncRemoteView() {
    if (this._remoteViewTimer) { clearTimeout(this._remoteViewTimer); this._remoteViewTimer = null; }
    if (isRemoteController()) {
      const wait = REMOTE_ECHO_QUIET_MS - (performance.now() - _lastRemoteEqSendAt);
      if (wait > 0) {
        this._remoteViewTimer = setTimeout(() => this._syncRemoteView(), wait);
        return;
      }
      const eq = getMirror()?.eq;
      if (!eq) return;
      this._loadState(_rawSettingReader(eq));
    } else {
      this._loadState((key) => Settings.get(key));
    }
    // Back on our own settings the engine gets them again: they may have been
    // restored from the server while the panel showed the other device
    const remote = isRemoteController();
    const ui = { persist: false, applyAudio: !remote };
    this.syncUI();
    if (!remote) {
      audioEngine.setEqEnabled(this.enabled);
      audioEngine.setEqBands(this.gains);
    }
    this.setPreamp(this.preamp, ui);
    this.setAutoPreamp(this.autoPreamp, ui);
    this.setBalance(this.balance, ui);
    this.setMono(this.mono, ui);
    FX_CONFIG.forEach(fx => {
      this.setFxEnabled(fx.key, this[this._fxStateKey(fx.key)], ui);
      if (fx.params) {
        fx.params.forEach(p => this.setFxParam(fx.key, p.id, this[this._fxParamKey(fx.key, p.id)], ui));
      } else {
        this.setFxAmount(fx.key, this[this._fxAmountKey(fx.key)], ui);
      }
    });
    this.setPeqBands(this.peqBands, ui);
    this.renderSliders();
    this.updateCurve();
    this._syncHeadphonesAccess();
    if (!isRemoteController()) this._refreshAutoPreamp();
  }

  init() {
    this.createPanel();
    this.renderSliders();
    this.updateCurve();
    this.syncUI();
    this._syncHeadphonesChip();

    window.addEventListener('sf:toggle_equalizer', () => this.toggle());
    document.getElementById("playerEqualizer")?.addEventListener("click", () => this.toggle());
    window.addEventListener('player:remote_eq', () => this._syncRemoteView());

    window.addEventListener('sf:eq_enabled_change', (e) => {
      if (isRemoteController()) return;
      this.enabled = e.detail === true;
      this.syncUI();
      audioEngine.setEqEnabled(this.enabled);
      this.updateCurve();
      this._refreshAutoPreamp();
    });

    window.addEventListener('sf:eq_bands_change', (e) => {
      if (isRemoteController()) return;
      try {
        this.gains = JSON.parse(e.detail);
        if (this.enabled) audioEngine.setEqBands(this.gains);
        this.renderSliders();
        this.updateCurve();
      } catch {}
    });

    window.addEventListener('sf:eq_preamp_change', (e) => {
      if (isRemoteController()) return;
      this.setPreamp(clampNumber(e.detail, 0, 2, 1.0), { persist: false, applyAudio: false });
    });

    // Synced or restored parametric settings: the panel follows, and the
    // chain is told, because nothing else applies them.
    window.addEventListener('sf:headphones_change', () => this._syncHeadphonesChip());
    window.addEventListener('sf:peq_bands_change', (e) => {
      if (isRemoteController()) return;
      this.setPeqBands(normalizeBands(e.detail), { persist: false });
    });
    window.addEventListener('sf:eq_auto_preamp_change', (e) => {
      if (isRemoteController()) return;
      this.setAutoPreamp(e.detail === true, { persist: false });
    });

    // Balance can also arrive from restored settings — the bridge applies it to
    // the graph itself, this only keeps the panel in sync.
    window.addEventListener('sf:balance_change', (e) => {
      if (isRemoteController()) return;
      this.setBalance(clampNumber(e.detail, -1, 1, 0), { persist: false, applyAudio: false });
    });

    window.addEventListener('sf:mono_change', (e) => {
      if (isRemoteController()) return;
      this.setMono(e.detail === true, { persist: false, applyAudio: false });
    });

    FX_CONFIG.forEach(cfg => {
      const fx = cfg.key;
      window.addEventListener(`sf:fx_${fx}_change`, (e) => {
        if (isRemoteController()) return;
        this.setFxEnabled(fx, e.detail === true, { persist: false, applyAudio: false });
      });
      if (cfg.params) {
        cfg.params.forEach(p => {
          window.addEventListener(`sf:fx_${fx}_${p.id}_change`, (e) => {
            if (isRemoteController()) return;
            const value = parseFloat(e.detail);
            this.setFxParam(fx, p.id, Number.isFinite(value) ? value : p.default, { persist: false, applyAudio: false });
          });
        });
      } else {
        window.addEventListener(`sf:fx_${fx}_amount_change`, (e) => {
          if (isRemoteController()) return;
          const amount = parseFloat(e.detail);
          this.setFxAmount(fx, Number.isFinite(amount) ? amount : 0.5, { persist: false, applyAudio: false });
        });
      }
    });

    const handleOutsideClick = (e) => {
      const isDragging = document.getElementById('playerBar_bar')?.classList.contains('dragging') || 
                         document.getElementById('volBar')?.classList.contains('dragging');
      if (isDragging) return;

      const insideEq = this.container.contains(e.target) || e.target.closest('.eq-toggle-btn');
      const insidePlayer = e.target.closest('#playerBar') || e.target.closest('#videoPlayer');
      // Dialogs opened from the EQ (FX preamp hint, upsell) live outside the
      // panel — dismissing one must close only that dialog.
      const insideDialog = e.target.closest('.modal, #upsellModal');
      if (this.isVisible && !insideEq && !insidePlayer && !insideDialog) {
        this.hide();
      }
    };
    document.addEventListener('mousedown', handleOutsideClick);
    document.addEventListener('touchstart', handleOutsideClick, { passive: true });
  }

  createPanel() {
    const html = `
      <div id="eqPanel" class="eq-panel">
        <div class="eq-header">
          <div class="eq-header-left">
            <div class="eq-title">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="4" y1="21" x2="4" y2="14"></line><line x1="4" y1="10" x2="4" y2="3"></line><line x1="12" y1="21" x2="12" y2="12"></line><line x1="12" y1="8" x2="12" y2="3"></line><line x1="20" y1="21" x2="20" y2="16"></line><line x1="20" y1="12" x2="20" y2="3"></line><line x1="2" y1="14" x2="6" y2="14"></line><line x1="10" y1="8" x2="14" y2="8"></line><line x1="18" y1="16" x2="22" y2="16"></line></svg>
              <span data-i18n="eq.title">${L("eq.title")}</span>
            </div>
            <div class="eq-band-switch">
              ${[10, 15, 31].map(m => `<div class="eq-band-btn ${this.bandMode === m ? 'is-active' : ''} ${_bandModeAllowed(m) ? '' : 'is-locked'}" data-bands="${m}">${m}</div>`).join('')}
            </div>
          </div>
          <div class="eq-controls">
            <div class="eq-balance-wrap">
              <span class="eq-preamp-label" data-i18n="eq.balance">${L("eq.balance")}</span>
              <div class="eq-slider-wrap balance-slider">
                <span class="eq-balance-side">L</span>
                <input type="range" min="-1" max="1" step="0.01" value="${this.balance}" class="balance-input" aria-label="Balance">
                <span class="eq-balance-side">R</span>
              </div>
              <input type="number" class="eq-value-input balance-value-input" min="-1" max="1" step="0.01" value="${this._formatControlValue(this.balance)}" aria-label="Balance value">
            </div>
            <div class="eq-preamp-wrap ${this.autoPreamp ? 'is-auto' : ''}">
              <span class="eq-preamp-label" data-i18n="eq.preamp">${L("eq.preamp")}</span>
              <div class="eq-slider-wrap preamp-slider" style="height: 40px; width: 300px; transform: rotate(0deg); display: flex; align-items: center; background: rgba(255,255,255,0.05); border-radius: 8px; padding: 0 8px;">
                 <input type="range" min="0" max="2" step="0.01" value="${this.preamp}" class="preamp-input" style="width: 100%; height: 4px; appearance: none; background: rgba(255,255,255,0.1); border-radius: 2px; outline: none;">
              </div>
              <div class="eq-preamp-pill ${this.autoPreamp ? 'is-active' : ''}">
                <input type="text" inputmode="decimal" class="eq-value-input preamp-value-input" value="${preampDbText(this.preamp)}" aria-label="Preamp value, dB">
                <button type="button" class="eq-auto-preamp-btn" id="eqAutoPreampBtn" data-i18n="eq.auto_preamp" data-i18n-title="eq.auto_preamp_title" title="${L("eq.auto_preamp_title")}">${L("eq.auto_preamp")}</button>
              </div>
            </div>
            <button class="eq-fx-open-btn ${this.fxOpen ? 'is-active' : ''} ${FX_ALLOWED ? '' : 'is-locked'}" id="eqFxOpenBtn">FX</button>
            <button class="eq-fx-open-btn eq-hp-open ${this.peqOpen ? 'is-active' : ''}" id="eqPeqOpenBtn" data-i18n-title="eq.hp_open" title="${L("eq.hp_open")}" aria-label="${L("eq.hp_open")}">${HEADPHONES_ICON}</button>
            <button class="player-btn eq-power-btn ${this.enabled ? 'is-active' : ''}" id="eqPowerBtn" style="width: 32px; height: 32px; margin-left: 10px;">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M18.36 6.64a9 9 0 1 1-12.73 0"></path><line x1="12" y1="2" x2="12" y2="12"></line></svg>
            </button>
          </div>
          <div class="eq-limiter-led" id="eqLimiterLed" data-i18n-title="eq.limiter_led_title" title="${L("eq.limiter_led_title")}">
            <span class="eq-limiter-value"></span>
            <span class="eq-limiter-dot"></span>
          </div>
        </div>

        <svg class="eq-mini-curve" viewBox="0 0 320 56" preserveAspectRatio="none" aria-hidden="true">
          <line class="eq-mini-axis" x1="0" y1="28" x2="320" y2="28"></line>
          <path class="eq-mini-path" d=""></path>
        </svg>
        <div class="eq-sliders-container" id="eqSliders">
          <svg class="eq-curve-svg"><path class="eq-curve-path" d=""></path></svg>
        </div>

        <div class="eq-presets">
          <div class="eq-preset-btn eq-reset-btn" id="eqResetBtn" data-i18n="eq.reset">${L("eq.reset")}</div>
          ${Object.keys(PRESETS).map(name => `<div class="eq-preset-btn" data-preset="${name}" data-i18n="${PRESET_I18N_KEYS[name]}">${L(PRESET_I18N_KEYS[name]) || name}</div>`).join('')}
          ${SPEED_ALLOWED ? `
          <div class="eq-speed-control">
            <span class="eq-speed-label">Speed</span>
            <input type="range" class="eq-speed-slider" data-speed-control min="0.25" max="3.0" step="0.01" value="${getCurrentSpeed()}">
            <span class="eq-speed-value" data-speed-value>${getCurrentSpeed().toFixed(2).replace(/\.00$/, '.0').replace(/50$/, '5')}x</span>
            <button type="button" class="eq-speed-mini-btn" data-eq-speed-reset>1x</button>
            <button type="button" class="eq-speed-mini-btn" data-eq-tape-pitch data-tape-pitch>Tape</button>
          </div>` : `
          <div class="eq-speed-control is-locked" data-upsell-btn="speed">
            <span class="eq-speed-label">Speed</span>
            <span class="eq-speed-value">🔒</span>
          </div>`}
          <button type="button" class="eq-speed-mini-btn eq-mono-btn ${this.mono ? 'is-active' : ''}" id="eqMonoBtn" title="Force mono">Mono</button>
        </div>

        <div class="eq-fx-panel ${this.fxOpen ? 'is-open' : ''}" id="eqFxPanel">
          ${(FX_ALLOWED ? FX_CONFIG : []).map(fx => `
          <div class="eq-fx-row">
            <button class="eq-fx-toggle ${this[this._fxStateKey(fx.key)] ? 'is-active' : ''}" data-fx="${fx.key}">
              <svg width="10" height="10" viewBox="0 0 10 10"><circle cx="5" cy="5" r="4" fill="currentColor"/></svg>
            </button>
            <div class="eq-fx-info">
              <span class="eq-fx-name">${fx.label}</span>
              <span class="eq-fx-desc">${fx.desc}</span>
            </div>
            ${fx.params ? fx.params.map(p => `
            <div class="eq-fx-param">
              <span class="eq-fx-param-label">${p.label}</span>
              <input type="range" class="eq-fx-slider eq-fx-param-slider" data-fx-param="${fx.key}:${p.id}" min="${p.min}" max="${p.max}" step="${p.step}" value="${this[this._fxParamKey(fx.key, p.id)]}" aria-label="${fx.label} ${p.label}">
              <span class="eq-fx-param-value" data-fx-param-value="${fx.key}:${p.id}">${p.fmt(this[this._fxParamKey(fx.key, p.id)])}</span>
            </div>`).join('') : `
            <input type="range" class="eq-fx-slider" data-fx-amount="${fx.key}" min="0" max="1" step="0.01" value="${this[this._fxAmountKey(fx.key)]}">
            <input type="number" class="eq-value-input eq-fx-value-input" data-fx-value="${fx.key}" min="0" max="1" step="0.01" value="${this._formatControlValue(this[this._fxAmountKey(fx.key)])}" aria-label="${fx.label} value">`}
          </div>`).join('')}
        </div>
        ${this._peqPanelHtml()}
      </div>
      <div class="eq-backdrop" id="eqBackdrop"></div>
    `;

    document.body.insertAdjacentHTML('beforeend', html);
    this.container = document.getElementById('eqPanel');
    this._wireCompactLayout();

    // Suppress long-press context menu (copy image / text selection) on mobile
    this.container.addEventListener('contextmenu', (e) => e.preventDefault());
    document.getElementById('eqBackdrop').addEventListener('contextmenu', (e) => e.preventDefault());

    this.container.querySelectorAll('.eq-band-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const mode = parseInt(btn.dataset.bands);
        if (!_bandModeAllowed(mode)) { _upsell("eq_bands"); return; }
        this.setBandMode(mode);
      });
    });

    this.container.querySelector('.eq-power-btn').addEventListener('click', () => this.toggleEnabled());

    /*
     * Dragging fires `input` dozens of times a second, and persisting on each one
     * writes localStorage, rebuilds the UI mirror and forces a full state
     * snapshot — that is what made these sliders feel like they stick. The sound
     * still follows the finger; only the saving waits for `change`, which fires
     * once the slider is released.
     */
    const preampInput = this.container.querySelector('.preamp-input');
    this._updatePreampFill(preampInput, this.preamp);
    preampInput.addEventListener('input', (e) => {
      this.setPreamp(parseFloat(e.target.value), { persist: false });
    });
    preampInput.addEventListener('change', (e) => {
      this.setPreamp(parseFloat(e.target.value));
    });

    const balanceInput = this.container.querySelector('.balance-input');
    this._updateBalanceFill(balanceInput, this.balance);
    balanceInput.addEventListener('input', (e) => {
      this.setBalance(parseFloat(e.target.value), { persist: false });
    });
    balanceInput.addEventListener('change', (e) => {
      this.setBalance(parseFloat(e.target.value));
    });
    // Dead centre is hard to hit by dragging.
    balanceInput.addEventListener('dblclick', () => this.setBalance(0));

    const balanceValueInput = this.container.querySelector('.balance-value-input');
    // A click centres the balance; the selected text can still be typed over.
    balanceValueInput.addEventListener('click', (e) => {
      this.setBalance(0);
      e.target.value = this._formatControlValue(0);
      e.target.select();
    });
    balanceValueInput.addEventListener('input', (e) => {
      if (e.target.value === "" || e.target.value === "-") return;
      this.setBalance(clampNumber(e.target.value, -1, 1, this.balance));
    });
    balanceValueInput.addEventListener('change', (e) => {
      const value = clampNumber(e.target.value, -1, 1, this.balance);
      this.setBalance(value);
      e.target.value = this._formatControlValue(value);
    });

    const preampValueInput = this.container.querySelector('.preamp-value-input');
    preampValueInput.addEventListener('input', (e) => {
      const gain = preampGainFromDb(e.target.value);
      if (gain !== null) this.setPreamp(gain);
    });
    preampValueInput.addEventListener('change', (e) => {
      const gain = preampGainFromDb(e.target.value);
      this.setPreamp(gain === null ? this.preamp : gain);
      e.target.value = preampDbText(this.preamp);
    });

    this.container.querySelector('#eqAutoPreampBtn').addEventListener('click', () => {
      this.setAutoPreamp(!this.autoPreamp);
    });

    this.container.querySelector('#eqResetBtn').addEventListener('click', () => this.reset());

    this.container.querySelectorAll('.eq-preset-btn[data-preset]').forEach(btn => {
      btn.addEventListener('click', () => this.applyPreset(btn.dataset.preset));
    });

    this.container.querySelector('.eq-speed-slider')?.addEventListener('input', (e) => {
      setSpeed(parseFloat(e.target.value));
    });
    this.container.querySelector('[data-eq-speed-reset]')?.addEventListener('click', () => {
      setSpeed(1.0);
    });
    this.container.querySelector('[data-eq-tape-pitch]')?.addEventListener('click', (e) => {
      setTapePitch(!e.currentTarget.classList.contains('is-active'));
    });
    this.container.querySelector('#eqMonoBtn')?.addEventListener('click', () => {
      this.setMono(!this.mono);
    });
    this.container.querySelector('[data-upsell-btn]')?.addEventListener('click', (e) => {
      _upsell(e.currentTarget.dataset.upsellBtn);
    });
    if (SPEED_ALLOWED) syncSpeedUi(getCurrentSpeed());
    this._placeHeaderButtons();
    if (!this._headerMql) {
      this._headerMql = window.matchMedia('(max-width: 600px)');
      this._headerMql.addEventListener('change', () => this._placeHeaderButtons());
    }

    this.container.querySelector('#eqFxOpenBtn').addEventListener('click', () => {
      if (!FX_ALLOWED) { _upsell("fx"); return; }
      this._setFxOpen(!this.fxOpen);
    });

    this._wirePeq();

    this.container.querySelectorAll('.eq-fx-toggle').forEach(btn => {
      btn.addEventListener('click', () => {
        const fx = btn.dataset.fx;
        const turnOn = !this[this._fxStateKey(fx)];
        this.setFxEnabled(fx, turnOn);
      });
    });

    this.container.querySelectorAll('.eq-fx-slider[data-fx-amount]').forEach(slider => {
      this._updateFxFill(slider, parseFloat(slider.value));
      slider.addEventListener('input', (e) => {
        const fx = e.target.dataset.fxAmount;
        this.setFxAmount(fx, parseFloat(e.target.value), { persist: false });
      });
      slider.addEventListener('change', (e) => {
        const fx = e.target.dataset.fxAmount;
        this.setFxAmount(fx, parseFloat(e.target.value));
      });
    });

    this.container.querySelectorAll('.eq-fx-param-slider').forEach(slider => {
      this._updateFxParamFill(slider);
      slider.addEventListener('input', (e) => {
        const [fx, param] = e.target.dataset.fxParam.split(':');
        this.setFxParam(fx, param, parseFloat(e.target.value), { persist: false });
      });
      slider.addEventListener('change', (e) => {
        const [fx, param] = e.target.dataset.fxParam.split(':');
        this.setFxParam(fx, param, parseFloat(e.target.value));
      });
    });

    this.container.querySelectorAll('.eq-fx-value-input').forEach(input => {
      input.addEventListener('input', (e) => {
        if (e.target.value === "") return;
        this.setFxAmount(e.target.dataset.fxValue, clampNumber(e.target.value, 0, 1, this[this._fxAmountKey(e.target.dataset.fxValue)]));
      });
      input.addEventListener('change', (e) => {
        const fx = e.target.dataset.fxValue;
        const value = clampNumber(e.target.value, 0, 1, this[this._fxAmountKey(fx)]);
        this.setFxAmount(fx, value);
        e.target.value = this._formatControlValue(value);
      });
    });

    // A vertical move scrolls the panel; only where the panel cannot move any
    // further (it fits, or sits at that end) is it stopped, so the page behind
    // never scrolls. Blocking every vertical move left the FX list stuck.
    this.container.addEventListener('touchmove', (e) => {
      const touch = e.touches[0];
      const dx = Math.abs(touch.clientX - (this._touchStartX || touch.clientX));
      const dy = Math.abs(touch.clientY - (this._touchStartY || touch.clientY));
      if (dy <= dx) return;
      const c = this.container;
      const fingerDown = touch.clientY > (this._touchStartY || touch.clientY);
      const atTop = c.scrollTop <= 0;
      const atBottom = c.scrollTop + c.clientHeight >= c.scrollHeight - 1;
      if (c.scrollHeight <= c.clientHeight + 1 || (fingerDown && atTop) || (!fingerDown && atBottom)) {
        e.preventDefault();
      }
    }, { passive: false });

    this.container.addEventListener('touchstart', (e) => {
      this._touchStartX = e.touches[0].clientX;
      this._touchStartY = e.touches[0].clientY;
    }, { passive: true });
  }

  setBandMode(mode) {
    this.bandMode = mode;
    this.container.querySelectorAll('.eq-band-btn').forEach(btn => {
      btn.classList.toggle('is-active', parseInt(btn.dataset.bands) === mode);
    });
    Settings.set("sf_eq_band_count", mode);
    this.renderSliders();
    this.updateCurve();
  }

  syncUI() {
    const powerBtn = document.getElementById('eqPowerBtn');
    if (powerBtn) {
      powerBtn.classList.toggle('is-active', this.enabled);
      powerBtn.setAttribute('aria-pressed', String(this.enabled));
    }
    this.container?.classList.toggle('is-eq-off', !this.enabled);
    if (this.headphones) this.headphones.render();
    else if (this.container) this._syncHeadphonesChip();

    const mainToggle = document.getElementById('playerEqualizer');
    if (mainToggle) {
      const available = isEqualizerAvailable();
      mainToggle.hidden = !available;
      mainToggle.setAttribute('aria-hidden', available ? 'false' : 'true');
      mainToggle.disabled = !available;
      if (!available && this.isVisible) this.hide();
      if (this.enabled) mainToggle.classList.add('is-active');
      else mainToggle.classList.remove('is-active');
    }
  }

  _fxName(fx) {
    return fxMethodName(fx);
  }

  _fxStateKey(fx) {
    return `fx${this._fxName(fx)}`;
  }

  _fxAmountKey(fx) {
    return `${this._fxStateKey(fx)}Amount`;
  }

  _fxParamKey(fx, param) {
    return `${this._fxStateKey(fx)}${fxMethodName(param)}`;
  }

  _fxParamConfig(fx, param) {
    return FX_CONFIG.find(c => c.key === fx)?.params?.find(p => p.id === param) || null;
  }

  _formatControlValue(value) {
    const safeValue = Number.isFinite(value) ? value : 0;
    return safeValue.toFixed(2);
  }

  setBalance(value, { persist = true, applyAudio = true } = {}) {
    const safeValue = clampNumber(value, -1, 1, 0);
    this.balance = safeValue;
    const slider = this.container?.querySelector('.balance-input');
    if (slider) {
      slider.value = String(safeValue);
      this._updateBalanceFill(slider, safeValue);
    }
    const valueInput = this.container?.querySelector('.balance-value-input');
    if (valueInput && document.activeElement !== valueInput) {
      valueInput.value = this._formatControlValue(safeValue);
    }
    if (persist && applyAudio && isRemoteController()) {
      sendRemoteEq("eq_balance", { value: safeValue }, { throttleMs: 80, key: "eq_balance_live" });
      return;
    }
    if (persist) Settings.set("sf_balance", safeValue);
    if (applyAudio) audioEngine.setBalance(safeValue);
  }

  /**
   * Speed, 1x, Tape and Mono live in the presets strip, which scrolls sideways:
   * on a phone they sit past every preset and read as missing. On a narrow
   * screen they move up into the controls row — Mono beside Balance, the speed
   * slider with its two buttons on the line below — and back on a wide one.
   */
  _wireCompactLayout() {
    const narrow = window.matchMedia('(max-width: 600px)');
    const apply = () => {
      const controls = this.container?.querySelector('.eq-controls');
      const presets = this.container?.querySelector('.eq-presets');
      const balance = this.container?.querySelector('.eq-balance-wrap');
      const speed = this.container?.querySelector('.eq-speed-control');
      const mono = this.container?.querySelector('.eq-mono-btn');
      if (!controls || !presets || !balance) return;
      if (narrow.matches) {
        if (mono) balance.after(mono);
        if (speed) (mono || balance).after(speed);
      } else {
        if (speed) presets.append(speed);
        if (mono) presets.append(mono);
      }
      controls.classList.toggle('is-compact', narrow.matches);
    };
    apply();
    narrow.addEventListener('change', apply);
  }

  setMono(enabled, { persist = true, applyAudio = true } = {}) {
    this.mono = enabled === true;
    this.container?.querySelector('#eqMonoBtn')?.classList.toggle('is-active', this.mono);
    if (persist && applyAudio && isRemoteController()) {
      sendRemoteEq("eq_mono", { enabled: this.mono });
      return;
    }
    if (persist) Settings.set("sf_mono", this.mono);
    if (applyAudio) audioEngine.setMono(this.mono);
  }

  setPreamp(value, { persist = true, applyAudio = true } = {}) {
    const safeValue = clampNumber(value, 0, 2, 1.0);
    this.preamp = safeValue;
    const slider = this.container?.querySelector('.preamp-input');
    // With the auto-preamp on the slider shows what it set, not the waiting manual value.
    if (slider && (!this.autoPreamp || isRemoteController())) {
      slider.value = String(safeValue);
      this._updatePreampFill(slider, safeValue);
    }
    const valueInput = this.container?.querySelector('.preamp-value-input');
    if (valueInput && document.activeElement !== valueInput && !this.autoPreamp) {
      valueInput.value = preampDbText(safeValue);
    }
    if (persist && applyAudio && isRemoteController()) {
      sendRemoteEq("eq_preamp", { value: safeValue });
      return;
    }
    if (persist) Settings.set("sf_eq_preamp", safeValue);
    if (applyAudio) audioEngine.setEqPreamp(safeValue);
  }

  setAutoPreamp(enabled, { persist = true, applyAudio = true } = {}) {
    this.headphones?.endCompare();
    // Switched off by hand it leaves its level as the manual one: with a big
    // boost the old manual value would come back many dB louder.
    const keepLevel = this.autoPreamp && enabled !== true && persist && applyAudio && !isRemoteController();
    if (keepLevel) this.setPreamp(Math.pow(10, -audioEngine.getAutoPreampDb() / 20));
    this.autoPreamp = enabled === true;
    this.container?.querySelector('.eq-preamp-pill')?.classList.toggle('is-active', this.autoPreamp);
    // The auto-preamp takes the control over: the manual slider goes dim and
    // shows what the engine set, until the flag is switched off again.
    this.container?.querySelector('.eq-preamp-wrap')?.classList.toggle('is-auto', this.autoPreamp);
    const box = this.container?.querySelector('.preamp-value-input');
    if (box) box.readOnly = this.autoPreamp;
    if (!this.autoPreamp && !(persist && isRemoteController())) this._showPreampValue(this.preamp);
    if (persist && applyAudio && isRemoteController()) {
      sendRemoteEq("eq_auto_preamp", { enabled: this.autoPreamp });
      return;
    }
    if (persist) Settings.set("sf_eq_auto_preamp", this.autoPreamp);
    if (applyAudio) audioEngine.setAutoPreamp(this.autoPreamp);
    this._showAutoPreamp();
  }

  // Slider and value box only; the stored preamp is untouched.
  _showPreampValue(value) {
    const slider = this.container?.querySelector('.preamp-input');
    if (slider) {
      slider.value = String(value);
      this._updatePreampFill(slider, value);
    }
    const valueInput = this.container?.querySelector('.preamp-value-input');
    if (valueInput && document.activeElement !== valueInput && !this.autoPreamp) {
      valueInput.value = preampDbText(value);
    }
  }

  // What the auto-preamp is taking off: the dimmed slider mirrors the gain and
  // the value box shows the dB figure in place of the manual number.
  _showAutoPreamp() {
    // This device's engine says nothing about the controlled one's preamp
    if (isRemoteController() || !this.autoPreamp || !this.container) return;
    const db = audioEngine.getAutoPreampDb();
    this._showPreampValue(Math.pow(10, -db / 20));
    const box = this.container.querySelector('.preamp-value-input');
    if (box) box.value = db > 0.005 ? `−${db.toFixed(1)} dB` : '0 dB';
  }

  // Once per frame however many changes a drag makes.
  _refreshAutoPreamp() {
    if (this._autoPreampRaf) return;
    this._autoPreampRaf = requestAnimationFrame(() => {
      this._autoPreampRaf = null;
      this._showAutoPreamp();
    });
  }

  setFxEnabled(fx, enabled, { persist = true, applyAudio = true } = {}) {
    if (!FX_KEYS.includes(fx)) return;
    const isEnabled = enabled === true;
    this[this._fxStateKey(fx)] = isEnabled;
    this.container?.querySelector(`.eq-fx-toggle[data-fx="${fx}"]`)?.classList.toggle('is-active', isEnabled);
    if (persist && applyAudio && isRemoteController()) {
      sendRemoteEq("eq_fx_enabled", { fx, enabled: isEnabled });
      return;
    }
    if (persist) Settings.set(`sf_fx_${fx}`, isEnabled);
    if (applyAudio) {
      const setter = `setFx${this._fxName(fx)}`;
      if (audioEngine[setter]) audioEngine[setter](isEnabled);
    }
    this._refreshAutoPreamp();
  }

  setFxAmount(fx, amount, { persist = true, applyAudio = true } = {}) {
    if (!FX_KEYS.includes(fx)) return;
    const safeAmount = Number.isFinite(amount) ? Math.max(0, Math.min(1, amount)) : 0.5;
    this[this._fxAmountKey(fx)] = safeAmount;
    const slider = this.container?.querySelector(`.eq-fx-slider[data-fx-amount="${fx}"]`);
    if (slider) {
      slider.value = String(safeAmount);
      this._updateFxFill(slider, safeAmount);
    }
    const valueInput = this.container?.querySelector(`.eq-fx-value-input[data-fx-value="${fx}"]`);
    if (valueInput && document.activeElement !== valueInput) {
      valueInput.value = this._formatControlValue(safeAmount);
    }
    if (persist && applyAudio && isRemoteController()) {
      sendRemoteEq("eq_fx_amount", { fx, amount: safeAmount });
      return;
    }
    if (persist) Settings.set(`sf_fx_${fx}_amount`, safeAmount);
    if (applyAudio) {
      const setter = `setFx${this._fxName(fx)}Amount`;
      if (audioEngine[setter]) audioEngine[setter](safeAmount);
    }
    this._refreshAutoPreamp();
  }

  setFxParam(fx, param, value, { persist = true, applyAudio = true } = {}) {
    const p = this._fxParamConfig(fx, param);
    if (!p) return;
    const safeValue = clampNumber(value, p.min, p.max, p.default);
    this[this._fxParamKey(fx, param)] = safeValue;
    const slider = this.container?.querySelector(`.eq-fx-param-slider[data-fx-param="${fx}:${param}"]`);
    if (slider) {
      slider.value = String(safeValue);
      this._updateFxParamFill(slider);
    }
    const valueSpan = this.container?.querySelector(`[data-fx-param-value="${fx}:${param}"]`);
    if (valueSpan) valueSpan.textContent = p.fmt(safeValue);
    if (persist && applyAudio && isRemoteController()) {
      sendRemoteEq("eq_fx_param", { fx, param, value: safeValue });
      return;
    }
    if (persist) Settings.set(`sf_fx_${fx}_${param}`, safeValue);
    if (applyAudio) {
      const setter = `setFx${this._fxName(fx)}${fxMethodName(param)}`;
      if (audioEngine[setter]) audioEngine[setter](safeValue);
    }
    this._refreshAutoPreamp();
  }

  // ---- Parametric EQ ----

  _peqPanelHtml() {
    return `
        <div class="eq-fx-panel eq-peq-panel ${this.peqOpen ? 'is-open' : ''}" id="eqPeqPanel">
          ${HEADPHONES_ALLOWED ? '<div class="eq-hp" id="eqHeadphones"></div>' : `<div class="eq-hp is-locked" id="eqHeadphonesLocked" role="button" tabindex="0">
            <div class="eq-hp-head"><span class="eq-hp-icon">${HEADPHONES_ICON}</span>
              <div class="eq-hp-text"><span class="eq-hp-name" data-i18n="eq.hp_title">${L("eq.hp_title")}</span><span class="eq-fx-desc" data-i18n="eq.hp_desc">${L("eq.hp_desc")}</span></div>
            </div>
          </div>`}
          <div class="eq-fx-row eq-peq-head">
            <div class="eq-fx-info">
              <span class="eq-fx-name" data-i18n="eq.peq">${L("eq.peq")}</span>
              <span class="eq-fx-desc" data-i18n="eq.peq_desc">${L("eq.peq_desc")}</span>
            </div>
            <div class="eq-peq-actions">
              <button type="button" class="eq-speed-mini-btn" id="eqPeqImport" data-i18n="eq.peq_import">${L("eq.peq_import")}</button>
              <button type="button" class="eq-speed-mini-btn" id="eqPeqExport" data-i18n="eq.peq_export">${L("eq.peq_export")}</button>
              <button type="button" class="eq-speed-mini-btn" id="eqPeqClear" data-i18n="eq.peq_clear">${L("eq.peq_clear")}</button>
              <button type="button" class="eq-speed-mini-btn eq-peq-help-btn" id="eqPeqHelpBtn" data-i18n-title="eq.peq_help_title" title="${L("eq.peq_help_title")}" aria-label="${L("eq.peq_help_title")}">?</button>
              <input type="file" id="eqPeqFile" accept=".txt,text/plain" hidden>
            </div>
            <span class="eq-peq-status" id="eqPeqStatus"></span>
          </div>
          <div class="eq-peq-help" id="eqPeqHelp">
            ${["intro", "pk", "ls", "hs", "lp", "hp", "hz", "q", "db", "tip"].map((k) => `<p data-i18n="eq.peq_help_${k}">${L("eq.peq_help_" + k)}</p>`).join("")}
          </div>
          <div class="eq-peq-bands" id="eqPeqBands">
            ${this.peqBands.map((band, i) => this._peqRowHtml(i, band)).join('')}
          </div>
        </div>`;
  }

  // A band row is an FX row: the circle switches it, the name is its type and
  // cycles on click, and each of Hz / Q / dB is a slider with a value box. No
  // <select>: its native popup is outside the panel, and a click there read
  // as a click outside and closed the equalizer.
  _peqRowHtml(i, band) {
    const off = band.type === BAND_TYPE.OFF;
    const isPass = band.type === BAND_TYPE.LP || band.type === BAND_TYPE.HP;
    const tipKey = { freq: 'eq.peq_tip_hz', q: 'eq.peq_tip_q', gain: 'eq.peq_tip_db' };
    const param = (name, label, sliderValue, min, max, step, extraClass = '') => `
            <div class="eq-fx-param eq-peq-param ${extraClass}">
              <span class="eq-fx-param-label" data-i18n-title="${tipKey[name]}" title="${L(tipKey[name])}">${label}</span>
              <input type="range" class="eq-fx-slider eq-fx-param-slider" data-peq-band="${i}" data-peq-field="${name}" min="0" max="1" step="0.001" value="${sliderValue}" aria-label="Band ${i + 1} ${label}">
              <input type="number" class="eq-value-input eq-fx-value-input eq-peq-input" data-peq-band="${i}" data-peq-field="${name}" min="${min}" max="${max}" step="${step}" value="${this._fmtPeq(name, band[name])}" aria-label="Band ${i + 1} ${label} value">
            </div>`;
    return `
          <div class="eq-fx-row eq-peq-row ${off ? 'is-off' : ''} ${isPass ? 'is-pass' : ''}" data-peq-row="${i}">
            <button class="eq-fx-toggle ${off ? '' : 'is-active'}" data-peq-toggle="${i}" aria-label="Band ${i + 1}">
              <svg width="10" height="10" viewBox="0 0 10 10"><circle cx="5" cy="5" r="4" fill="currentColor"/></svg>
            </button>
            <div class="eq-fx-info eq-peq-info">
              <button type="button" class="eq-fx-name eq-peq-type" data-peq-type="${i}" data-i18n-title="eq.peq_tip_type" title="${L("eq.peq_tip_type")}">${this._peqTypeLabel(i, band)} ▾</button>
              <span class="eq-fx-desc" data-peq-desc="${i}">${this._peqDescText(i, band)}</span>
              <div class="eq-peq-type-menu" data-peq-menu="${i}">
                ${PEQ_TYPE_ORDER.map((t) => `<button type="button" class="eq-speed-mini-btn eq-peq-type-opt ${this._peqTypeLabel(i, band) === PEQ_TYPE_LABELS[t] ? 'is-active' : ''}" data-peq-pick="${i}" data-peq-kind="${t}">${PEQ_TYPE_LABELS[t]}</button>`).join('')}
              </div>
            </div>
            ${param('freq', 'Hz', this._peqSliderPos('freq', band.freq), 10, 22000, 1)}
            ${param('q', 'Q', this._peqSliderPos('q', band.q), 0.1, 30, 0.01)}
            ${param('gain', 'dB', this._peqSliderPos('gain', band.gain), -24, 24, 0.1, 'eq-peq-gain')}
          </div>`;
  }

  // "Band 3 · ≈ 37–97 Hz": where the band acts, so a centre frequency is not
  // read as a single frequency.
  _peqDescText(i, band) {
    const label = L("eq.peq_band", { n: i + 1 });
    if (band.type === BAND_TYPE.OFF) return label;
    const one = (f) => (f >= 1000 ? `${(f / 1000).toFixed(f >= 10000 ? 0 : 1)} kHz` : `${Math.round(f)} Hz`);
    let text;
    if (band.type === BAND_TYPE.PK) {
      const { lo, hi } = bellEdges(band.freq, band.q);
      const pair = hi < 1000 ? `${Math.round(lo)}–${Math.round(hi)} Hz` : `${one(lo)}–${one(hi)}`;
      text = L("eq.peq_range_pk", { range: pair });
    } else if (band.type === BAND_TYPE.LS) {
      text = L("eq.peq_range_ls", { f: one(band.freq) });
    } else if (band.type === BAND_TYPE.HS) {
      text = L("eq.peq_range_hs", { f: one(band.freq) });
    } else if (band.type === BAND_TYPE.LP) {
      text = L("eq.peq_range_lp", { f: one(band.freq) });
    } else {
      text = L("eq.peq_range_hp", { f: one(band.freq) });
    }
    return `${label} · ${text}`;
  }

  _peqTypeLabel(i, band) {
    const type = band.type === BAND_TYPE.OFF ? (this._peqLastType?.[i] || BAND_TYPE.PK) : band.type;
    return PEQ_TYPE_LABELS[type] || 'PK';
  }

  _fmtPeq(field, value) {
    if (field === 'freq') return String(Math.round(value * 10) / 10);
    if (field === 'q') return String(Math.round(value * 100) / 100);
    return value.toFixed(1);
  }

  // Sliders run 0..1; frequency and Q are logarithmic on them, gain is linear.
  _peqSliderPos(field, value) {
    if (field === 'freq') return (Math.log(value / 10) / Math.log(2200)).toFixed(4);
    if (field === 'q') return (Math.log(value / 0.1) / Math.log(300)).toFixed(4);
    return ((value + 24) / 48).toFixed(4);
  }

  _peqSliderValue(field, pos) {
    const p = Math.max(0, Math.min(1, Number(pos) || 0));
    if (field === 'freq') return Math.round(10 * Math.pow(2200, p));
    if (field === 'q') return Math.round(0.1 * Math.pow(300, p) * 100) / 100;
    return Math.round((p * 48 - 24) * 10) / 10;
  }

  togglePeqBand(i) {
    const band = this.peqBands[i];
    if (!band) return;
    if (band.type === BAND_TYPE.OFF) {
      this.ensureEnabled();
      this.setPeqBand(i, { type: this._peqLastType?.[i] || BAND_TYPE.PK });
    } else {
      this._peqLastType = this._peqLastType || {};
      this._peqLastType[i] = band.type;
      this.setPeqBand(i, { type: BAND_TYPE.OFF });
    }
  }

  pickPeqType(i, kind) {
    if (!this.peqBands[i] || !PEQ_TYPE_ORDER.includes(kind)) return;
    this._peqLastType = this._peqLastType || {};
    this._peqLastType[i] = kind;
    this.ensureEnabled();
    this.setPeqBand(i, { type: kind });
  }

  // The five types under the name, inside the panel: a native <select> pops
  // outside it and its click read as a click past the equalizer.
  _togglePeqMenu(i) {
    const menu = this.container?.querySelector(`[data-peq-menu="${i}"]`);
    if (!menu) return;
    const open = !menu.classList.contains('is-open');
    this._closePeqMenus();
    menu.classList.toggle('is-open', open);
  }

  _closePeqMenus() {
    this.container?.querySelectorAll('.eq-peq-type-menu.is-open').forEach((m) => m.classList.remove('is-open'));
  }

  // On a phone the title row has the space: FX, PEQ, then the band switch,
  // then the power button go there; wider, they stay with the preamp as the
  // markup has them. Listeners travel with the nodes.
  _placeHeaderButtons() {
    const c = this.container;
    if (!c) return;
    const left = c.querySelector('.eq-header-left');
    const bands = c.querySelector('.eq-band-switch');
    const fx = c.querySelector('#eqFxOpenBtn');
    const peq = c.querySelector('#eqPeqOpenBtn');
    const power = c.querySelector('#eqPowerBtn');
    if (!left || !bands || !fx || !peq || !power) return;
    const phone = window.matchMedia('(max-width: 600px)').matches;
    if (phone) {
      if (!this._headerHome) {
        this._headerHome = [fx, peq, power].map((el) => ({ el, parent: el.parentElement, next: el.nextSibling }));
      }
      left.insertBefore(fx, bands);
      left.insertBefore(peq, bands);
      left.appendChild(power);
    } else if (this._headerHome) {
      for (const { el, parent, next } of this._headerHome) parent.insertBefore(el, next);
      this._headerHome = null;
    }
  }

  // FX and the parametric section share the space under the sliders: one at
  // a time, opening one closes the other.
  _setFxOpen(open) {
    if (open && this.peqOpen) this._setPeqOpen(false);
    this.fxOpen = open;
    this.container.querySelector('#eqFxPanel')?.classList.toggle('is-open', open);
    this.container.querySelector('#eqFxOpenBtn')?.classList.toggle('is-active', open);
    this._afterSectionToggle();
  }

  // The picker is a Pro module: loaded with the first look at the parametric section.
  _loadHeadphones() {
    if (!HEADPHONES_ALLOWED) return Promise.resolve(null);
    if (!this._headphonesPromise) {
      this._headphonesPromise = import("./headphones.js").then(({ Headphones }) => {
        this.headphones = new Headphones(this, this.container.querySelector('#eqHeadphones'));
        this._syncHeadphonesAccess();
        return this.headphones;
      }).catch((e) => {
        this._headphonesPromise = null;
        console.warn("[eq] headphones module not loaded:", e);
        return null;
      });
    }
    return this._headphonesPromise;
  }

  // The choice belongs to the device that plays, so a remote controller has no picker.
  _syncHeadphonesAccess() {
    const remote = isRemoteController();
    if (remote) this.headphones?.endCompare();
    this.container.querySelector('#eqHeadphones')?.classList.toggle('is-hidden', remote);
  }

  _syncHeadphonesChip() {
    this.container.querySelector('#eqPeqOpenBtn')?.classList.toggle('is-set', HEADPHONES_ALLOWED && this.enabled && !this.headphones?.comparing && !!Settings.get("sf_headphones"));
  }

  // The picker opens by itself only while the section is unused: with bands of
  // the user's own it would cover them.
  async _openHeadphones() {
    this._setPeqOpen(true);
    const hp = await this._loadHeadphones();
    if (hp && this.peqOpen && !hp.active && !this._hasPeqBands() && !isRemoteController()) hp.toggle(true);
  }

  _setPeqOpen(open) {
    if (open && this.fxOpen) this._setFxOpen(false);
    if (open) this._loadHeadphones();
    else {
      this.headphones?.endCompare();
      if (this.headphones?.open) this.headphones.toggle(false);
    }
    if (!open) this._closePeqMenus();
    this.peqOpen = open;
    this.container.querySelector('#eqPeqPanel')?.classList.toggle('is-open', open);
    this.container.querySelector('#eqPeqOpenBtn')?.classList.toggle('is-active', open);
    this._afterSectionToggle();
  }

  // Phones hide the sliders while a section is open; the curve needs the
  // real geometry back before it can be drawn again.
  _afterSectionToggle() {
    const open = this.fxOpen || this.peqOpen;
    this.container.classList.toggle('fx-only', open);
    if (!open) this.updateCurve();
  }

  _wirePeq() {
    const panel = this.container.querySelector('#eqPeqPanel');
    const openBtn = this.container.querySelector('#eqPeqOpenBtn');
    if (!panel || !openBtn) return;
    openBtn.addEventListener('click', () => (this.peqOpen ? this._setPeqOpen(false) : this._openHeadphones()));
    const locked = panel.querySelector('#eqHeadphonesLocked');
    locked?.addEventListener('click', () => _upsell("headphones"));
    locked?.addEventListener('keydown', (e) => { if (e.key === "Enter") _upsell("headphones"); });
    const helpBtn = panel.querySelector('#eqPeqHelpBtn');
    const help = panel.querySelector('#eqPeqHelp');
    if (helpBtn && help) {
      helpBtn.addEventListener('click', () => {
        const open = !help.classList.contains('is-open');
        help.classList.toggle('is-open', open);
        helpBtn.classList.toggle('is-active', open);
      });
    }
    panel.querySelectorAll('.eq-fx-param-slider[data-peq-field]').forEach(slider => this._updateFxParamFill(slider));
    panel.addEventListener('click', (e) => {
      const pick = e.target.closest('[data-peq-pick]');
      if (pick) {
        this.pickPeqType(Number(pick.dataset.peqPick), Number(pick.dataset.peqKind));
        this._closePeqMenus();
        return;
      }
      const type = e.target.closest('[data-peq-type]');
      if (type) { this._togglePeqMenu(Number(type.dataset.peqType)); return; }
      this._closePeqMenus();
      const toggle = e.target.closest('[data-peq-toggle]');
      if (toggle) this.togglePeqBand(Number(toggle.dataset.peqToggle));
    });
    // Sliders: the sound follows the finger on input, the saving waits for
    // change — the same rule as the FX sliders. Value boxes apply on change.
    panel.addEventListener('input', (e) => {
      const el = e.target;
      if (!el.classList.contains('eq-fx-param-slider')) return;
      const band = Number(el.dataset.peqBand);
      const field = el.dataset.peqField;
      if (!Number.isInteger(band) || !field) return;
      this.ensureEnabled();
      this.setPeqBand(band, { [field]: this._peqSliderValue(field, el.value) }, { persist: false });
      // The row sync leaves the focused slider alone, so paint it here.
      this._updateFxParamFill(el);
    });
    panel.addEventListener('change', (e) => {
      const el = e.target;
      const band = Number(el.dataset.peqBand);
      const field = el.dataset.peqField;
      if (!Number.isInteger(band) || !field) return;
      const value = el.classList.contains('eq-fx-param-slider')
        ? this._peqSliderValue(field, el.value)
        : parseFloat(el.value);
      this.ensureEnabled();
      this.setPeqBand(band, { [field]: value });
    });
    panel.querySelector('#eqPeqImport').addEventListener('click', () => panel.querySelector('#eqPeqFile').click());
    panel.querySelector('#eqPeqFile').addEventListener('change', async (e) => {
      const file = e.target.files && e.target.files[0];
      e.target.value = '';
      if (!file) return;
      try {
        this.importPeqText(await file.text());
      } catch {
        this._peqStatus(L("eq.peq_import_failed"));
      }
    });
    panel.querySelector('#eqPeqExport').addEventListener('click', () => this.exportPeq());
    panel.querySelector('#eqPeqClear').addEventListener('click', () => {
      this.setPeqBands([]);
      this.headphones?.forget();
      this._peqStatus('');
    });
  }

  _hasPeqBands() {
    return this.peqBands.some((b) => b.type !== BAND_TYPE.OFF);
  }

  // Like the FX setters: a remote controller forwards the change to the
  // playing device instead of touching its own chain or storage.
  setPeqBands(bands, { persist = true, applyAudio = true } = {}) {
    this.headphones?.endCompare();
    this.peqBands = normalizeBands(bands);
    this._syncPeqRows();
    if (persist && applyAudio && isRemoteController()) {
      sendRemoteEq("eq_peq_bands", { bands: this.peqBands });
      return;
    }
    if (persist) Settings.set("sf_peq_bands", JSON.stringify(this.peqBands));
    if (applyAudio) audioEngine.setPeqBands(this.peqBands);
    this._refreshAutoPreamp();
    this.updateCurve();
  }

  setPeqBand(index, patch, { persist = true, applyAudio = true } = {}) {
    if (!Number.isInteger(index) || index < 0 || index >= PEQ_BANDS) return;
    this.headphones?.endCompare();
    const band = normalizeBand({ ...this.peqBands[index], ...patch });
    this.peqBands[index] = band;
    this._syncPeqRows(index);
    if (persist && applyAudio && isRemoteController()) {
      sendRemoteEq("eq_peq_band", { index, band });
      return;
    }
    if (persist) Settings.set("sf_peq_bands", JSON.stringify(this.peqBands));
    if (applyAudio) audioEngine.setPeqBand(index, band);
    this._refreshAutoPreamp();
    this.updateCurve();
  }

  _syncPeqRows(only = null) {
    const list = this.container?.querySelector('#eqPeqBands');
    if (!list) return;
    this.peqBands.forEach((band, i) => {
      if (only !== null && only !== i) return;
      const row = list.querySelector(`[data-peq-row="${i}"]`);
      if (!row) return;
      const off = band.type === BAND_TYPE.OFF;
      row.classList.toggle('is-off', off);
      row.classList.toggle('is-pass', band.type === BAND_TYPE.LP || band.type === BAND_TYPE.HP);
      row.querySelector('[data-peq-toggle]')?.classList.toggle('is-active', !off);
      const typeBtn = row.querySelector('[data-peq-type]');
      const label = this._peqTypeLabel(i, band);
      if (typeBtn) typeBtn.textContent = `${label} ▾`;
      row.querySelectorAll('[data-peq-pick]').forEach((opt) => {
        opt.classList.toggle('is-active', PEQ_TYPE_LABELS[Number(opt.dataset.peqKind)] === label);
      });
      const desc = row.querySelector('[data-peq-desc]');
      if (desc) desc.textContent = this._peqDescText(i, band);
      for (const field of ['freq', 'q', 'gain']) {
        const slider = row.querySelector(`.eq-fx-param-slider[data-peq-field="${field}"]`);
        if (slider && document.activeElement !== slider) {
          slider.value = this._peqSliderPos(field, band[field]);
          this._updateFxParamFill(slider);
        }
        const input = row.querySelector(`.eq-peq-input[data-peq-field="${field}"]`);
        if (input && document.activeElement !== input) input.value = this._fmtPeq(field, band[field]);
      }
    });
  }

  _peqStatus(text) {
    const el = this.container?.querySelector('#eqPeqStatus');
    if (el) el.textContent = text || '';
  }

  importPeqText(text) {
    const parsed = parseApo(text);
    const loaded = parsed.bands.filter(b => b.type !== BAND_TYPE.OFF).length;
    if (!loaded) {
      this._peqStatus(L("eq.peq_import_failed"));
      return;
    }
    this.setPeqBands(parsed.bands);
    this.headphones?.forget();
    this.ensureEnabled();
    // AutoEQ presets carry the preamp that keeps their boosts out of clipping.
    if (Number.isFinite(parsed.preampDb)) this.setPreamp(Math.pow(10, parsed.preampDb / 20));
    const skipped = parsed.warnings.length;
    this._peqStatus(
      L("eq.peq_imported", { n: loaded }) + (skipped ? `, ${L("eq.peq_skipped", { n: skipped })}` : ''),
    );
  }

  async exportPeq() {
    const preampDb = this.preamp > 0 ? 20 * Math.log10(this.preamp) : null;
    const text = serializeApo({ preampDb, bands: this.peqBands }) || "\n";
    const blob = new Blob([text], { type: "text/plain" });
    const name = "sonaflow-parametric-eq.txt";
    try {
      const { saveBlob } = await import("./offline-render.js");
      saveBlob(blob, name);
    } catch {
      // Editions without the export renderer: the same anchor trick, inline.
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1500);
    }
  }

  _updatePreampFill(input, val) {
    const pct = (val / 2) * 100;
    input.style.background = `linear-gradient(to right, var(--accent) ${pct}%, rgba(255,255,255,0.1) ${pct}%)`;
  }

  // Balance fills from the centre outwards, so the neutral position reads as empty.
  _updateBalanceFill(input, val) {
    const pct = ((val + 1) / 2) * 100;
    const from = Math.min(50, pct);
    const to = Math.max(50, pct);
    const track = "rgba(255,255,255,0.1)";
    input.style.background =
      `linear-gradient(to right, ${track} ${from}%, var(--accent) ${from}%, var(--accent) ${to}%, ${track} ${to}%)`;
  }

  _updateFxFill(input, val) {
    const pct = val * 100;
    input.style.background = `linear-gradient(to right, var(--accent) ${pct}%, rgba(255,255,255,0.1) ${pct}%)`;
  }

  _updateFxParamFill(input) {
    const min = parseFloat(input.min);
    const max = parseFloat(input.max);
    const pct = ((parseFloat(input.value) - min) / (max - min)) * 100;
    input.style.background = `linear-gradient(to right, var(--accent) ${pct}%, rgba(255,255,255,0.1) ${pct}%)`;
  }

  // A control moved by hand must be heard: it switches the equalizer on.
  ensureEnabled() {
    if (!this.enabled) this.toggleEnabled();
  }

  toggleEnabled() {
    this.headphones?.endCompare();
    this.enabled = !this.enabled;
    this.syncUI();
    if (isRemoteController()) {
      sendRemoteEq("eq_enabled", { enabled: this.enabled });
      this.updateCurve();
      return;
    }
    audioEngine.setEqEnabled(this.enabled);
    Settings.set("sf_eq_enabled", this.enabled);
    this.updateCurve();
    this._refreshAutoPreamp();
  }

  reset() {
    this.frequencies.forEach(f => { this.gains[f] = 0; });
    if (!isRemoteController()) audioEngine.setEqBands(this.gains);
    this.preamp = 1.0;
    this.setPreamp(1.0, { persist: false });
    this.setBalance(0);
    if (isRemoteController()) {
      sendRemoteEq("eq_reset");
      this.container.querySelectorAll('.eq-preset-btn').forEach(b => b.classList.remove('is-active'));
      this.renderSliders();
      this.updateCurve();
      return;
    }
    Settings.set("sf_eq_bands", JSON.stringify(this.gains));
    Settings.set("sf_eq_preamp", 1.0);
    this.container.querySelectorAll('.eq-preset-btn').forEach(b => b.classList.remove('is-active'));
    this.renderSliders();
    this.updateCurve();
    this._refreshAutoPreamp();
  }

  getVisibleFrequencies() {
    if (this.bandMode === 10) {
      return [31.5, 63, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
    } else if (this.bandMode === 15) {
      return [25, 40, 63, 100, 160, 250, 400, 630, 1000, 1600, 2500, 4000, 6300, 10000, 16000];
    }
    return this.frequencies; // 31
  }

  renderSliders() {
    this._dragCurveGeom = null;
    const visibleFreqs = this.getVisibleFrequencies();
    const slidersContainer = document.getElementById('eqSliders');

    const svg = slidersContainer.querySelector('.eq-curve-svg');
    slidersContainer.innerHTML = '';
    slidersContainer.appendChild(svg);

    let curveRafId = null;
    const scheduleCurve = () => {
      if (curveRafId) return;
      curveRafId = requestAnimationFrame(() => { curveRafId = null; this.updateCurve(); });
    };

    visibleFreqs.forEach(freq => {
      const gain = this.gains[freq] || 0;
      const pct = ((gain + 12) / 24) * 100;
      const fillBottom = Math.min(pct, 50);
      const fillHeight = Math.abs(pct - 50);

      const col = document.createElement('div');
      col.className = 'eq-slider-col';
      col.innerHTML = `
        <span class="eq-gain-label">${gain > 0 ? '+' : ''}${gain.toFixed(1)}</span>
        <div class="eq-slider-wrap" data-freq="${freq}">
          <div class="eq-slider-fill" style="bottom:${fillBottom}%;height:${fillHeight}%"></div>
          <div class="eq-slider-thumb" style="bottom:${pct}%"></div>
        </div>
        <span class="eq-freq-label">${this.formatFreq(freq)}</span>
      `;

      const thumb = col.querySelector('.eq-slider-thumb');
      const wrap = col.querySelector('.eq-slider-wrap');
      const fill = col.querySelector('.eq-slider-fill');
      const gainLabel = col.querySelector('.eq-gain-label');

      let cachedRect = null;
      let dragStartY = null;
      let dragStartGain = null;
      let dragMoved = false;

      const applyGain = (newGain) => {
        const clamped = Math.max(-12, Math.min(12, +(newGain).toFixed(2)));
        this.ensureEnabled();

        this.gains[freq] = clamped;
        if (this.bandMode !== 31) spreadSlider(this.gains, visibleFreqs, this.frequencies, freq);
        if (!isRemoteController()) audioEngine.setEqBands(this.gains);

        const p = (clamped + 12) / 24;
        const fp = p * 100;
        thumb.style.bottom = fp + '%';
        fill.style.bottom = Math.min(fp, 50) + '%';
        fill.style.height = Math.abs(fp - 50) + '%';
        gainLabel.textContent = (clamped > 0 ? '+' : '') + clamped.toFixed(1);

        scheduleCurve();
        this._refreshAutoPreamp();
        if (isRemoteController()) {
          sendRemoteEq("eq_bands", { gains: this.gains }, { throttleMs: 80, key: "eq_bands_live" });
        }
      };

      wrap.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        wrap.setPointerCapture(e.pointerId);
        cachedRect = wrap.getBoundingClientRect();
        this._dragCurveGeom = this._computeCurveGeom();
        dragStartY = e.clientY;
        dragStartGain = this.gains[freq] || 0;
        dragMoved = false;
      });

      wrap.addEventListener('pointermove', (e) => {
        if (!wrap.hasPointerCapture(e.pointerId) || dragStartY === null) return;
        const dy = dragStartY - e.clientY;
        if (!dragMoved && Math.abs(dy) < 2) return;
        dragMoved = true;
        const dbPerPx = 24 / cachedRect.height;
        applyGain(dragStartGain + dy * dbPerPx);
      });

      const finishDrag = () => {
        dragStartY = null;
        dragStartGain = null;
        dragMoved = false;
        this._dragCurveGeom = null;
        if (isRemoteController()) {
          sendRemoteEq("eq_bands", { gains: this.gains });
          return;
        }
        Settings.set("sf_eq_bands", JSON.stringify(this.gains));
      };

      wrap.addEventListener('pointerup', (e) => {
        if (dragStartY !== null && !dragMoved) {
          cachedRect = cachedRect || wrap.getBoundingClientRect();
          let p = 1 - (e.clientY - cachedRect.top) / cachedRect.height;
          p = Math.max(0, Math.min(1, p));
          applyGain(p * 24 - 12);
        }
        finishDrag();
      });

      wrap.addEventListener('pointercancel', finishDrag);

      slidersContainer.appendChild(col);
    });
  }

  formatFreq(f) {
    if (f >= 1000) return (f / 1000).toFixed(f % 1000 === 0 ? 0 : 1) + 'k';
    return f.toString();
  }

  // layout reads batched here; cached in _dragCurveGeom during slider drag
  _computeCurveGeom() {
    const container = document.getElementById('eqSliders');
    if (!container) return null;

    const sliderCols = container.querySelectorAll('.eq-slider-col');
    if (sliderCols.length < 2) return null;

    const sliderWrap = container.querySelector('.eq-slider-wrap');
    const height = sliderWrap ? sliderWrap.offsetHeight : 160;

    const cols = [];
    sliderCols.forEach(col => {
      const wrap = col.querySelector('.eq-slider-wrap');
      if (!wrap) return;
      cols.push({
        freq: parseFloat(wrap.dataset.freq),
        x: col.offsetLeft + col.offsetWidth / 2,
      });
    });

    return { height, top: sliderWrap ? sliderWrap.offsetTop : 0, cols };
  }

  // The strip a phone shows while a section is open and the big curve is
  // hidden: the same data, drawn in a fixed 320x56 box on a log axis from
  // 20 Hz to 20 kHz, +-12 dB. No geometry to measure, so it never goes stale.
  _updateMiniCurve() {
    const path = this.container?.querySelector('.eq-mini-path');
    if (!path) return;
    const n = 96;
    const freqs = Array.from({ length: n }, (_, i) => 20 * Math.pow(1000, i / (n - 1)));
    const gains = this._graphicResponseDb(freqs);
    if (this.enabled && this._hasPeqBands()) {
      const peq = peqResponseDb(this.peqBands, freqs, 48000);
      for (let i = 0; i < n; i++) gains[i] += peq[i];
    }
    const d = gains.map((g, i) => {
      const x = (320 * i) / (n - 1);
      const y = Math.max(1, Math.min(55, 28 - (g / 12) * 27));
      return `${i ? 'L' : 'M'} ${x.toFixed(1)} ${y.toFixed(1)}`;
    }).join(' ');
    path.setAttribute('d', d);
  }

  // What the graphic EQ does at the given frequencies, dB: the summed
  // response of the filters the engine runs, not the slider positions.
  _graphicResponseDb(freqs) {
    if (!this.enabled) return freqs.map(() => 0);
    const rate = audioEngine.getEqSampleRate();
    const filters = solveEqBands(this.gains, this.frequencies, rate);
    return eqResponseDb(filters, this.frequencies, freqs, rate);
  }

  updateCurve() {
    this._updateMiniCurve();
    const path = this.container.querySelector('.eq-curve-path');
    const container = document.getElementById('eqSliders');
    if (!path || !container) return;

    let geom = this._dragCurveGeom;
    if (!geom) {
      geom = this._computeCurveGeom();
      if (!geom) return;
      const svg = container.querySelector('.eq-curve-svg');
      if (svg) {
        svg.style.width = '0px';
        svg.style.height = geom.height + 'px';
        svg.style.top = geom.top + 'px';
        svg.style.width = container.scrollWidth + 'px';
      }
    }

    // The real response, sampled several times between two columns on the
    // log-frequency axis the columns are laid out on; the parametric bands'
    // dB add to it.
    const cols = geom.cols;
    const peqOn = this.enabled && this._hasPeqBands();
    const perInterval = CURVE_POINTS[this.bandMode] || 4;
    const samples = [];
    for (let i = 0; i < cols.length; i++) {
      const c0 = cols[i];
      const c1 = cols[i + 1];
      const n = c1 ? perInterval : 1;
      for (let k = 0; k < n; k++) {
        const t = k / n;
        samples.push({
          x: c1 ? c0.x + (c1.x - c0.x) * t : c0.x,
          freq: c1 ? c0.freq * Math.pow(c1.freq / c0.freq, t) : c0.freq,
          gain: 0,
        });
      }
    }
    const graphic = this._graphicResponseDb(samples.map((p) => p.freq));
    samples.forEach((p, i) => { p.gain = graphic[i]; });
    if (peqOn) {
      // Display only: the rate only matters near Nyquist.
      const peq = peqResponseDb(this.peqBands, samples.map((p) => p.freq), 48000);
      samples.forEach((p, i) => { p.gain += peq[i]; });
    }
    const points = samples.map((p) => ({
      x: p.x,
      y: Math.max(0, Math.min(geom.height, geom.height - ((p.gain + 12) / 24) * geom.height)),
    }));

    if (points.length < 2) return;

    // Dense samples of a smooth response: straight segments read as a curve.
    const d = points.map((p, i) => `${i ? 'L' : 'M'} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(' ');

    path.setAttribute('d', d);
  }

  applyPreset(name) {
    const preset = PRESETS[name];
    if (!preset) return;
    this.ensureEnabled();

    const interpolated = interpolatePreset(preset, this.frequencies);
    this.frequencies.forEach(f => { this.gains[f] = interpolated[f] ?? 0; });
    if (!isRemoteController()) audioEngine.setEqBands(this.gains);

    this.container.querySelectorAll('.eq-preset-btn').forEach(btn => {
      btn.classList.toggle('is-active', btn.dataset.preset === name);
    });

    if (isRemoteController()) {
      sendRemoteEq("eq_bands", { gains: this.gains });
    } else {
      Settings.set("sf_eq_bands", JSON.stringify(this.gains));
    }
    this.renderSliders();
    this.updateCurve();
    this._refreshAutoPreamp();
  }

  applyRemoteBands(gains, { persist = true } = {}) {
    if (!gains || typeof gains !== "object") return;
    this.gains = { ...this.gains, ...gains };
    if (this.enabled) audioEngine.setEqBands(this.gains);
    if (persist) Settings.set("sf_eq_bands", JSON.stringify(this.gains));
    this.renderSliders();
    this.updateCurve();
  }

  toggle() {
    if (!isEqualizerAvailable()) {
      this.hide();
      this.syncUI();
      return;
    }
    if (this.isVisible) this.hide();
    else this.show();
  }

  show() {
    if (!isEqualizerAvailable()) return;
    this.isVisible = true;
    this.container.classList.add('is-visible');
    this.updateCurve();
    // The engine may have changed the auto-preamp while the panel was closed.
    this._refreshAutoPreamp();
    this._startLimiterMeter();
  }

  hide() {
    this.isVisible = false;
    this.headphones?.endCompare();
    this.container.classList.remove('is-visible');
    this._stopLimiterMeter();
  }

  // The limiter light runs only while the panel is open.
  _startLimiterMeter() {
    if (this._limiterTimer) return;
    this._limiterPeak = 0;
    this._limiterPeakAt = 0;
    this._limiterTimer = setInterval(() => this._pollLimiter(), LIMITER_POLL_MS);
  }

  _stopLimiterMeter() {
    if (this._limiterTimer) clearInterval(this._limiterTimer);
    this._limiterTimer = null;
    this._limiterBusy = false;
    this._showLimiter(0);
  }

  async _pollLimiter() {
    if (this._limiterBusy) return;
    let db = 0;
    if (!document.hidden && !isRemoteController()) {
      this._limiterBusy = true;
      try { db = await audioEngine.getLimiterReductionDb(); } catch { db = 0; }
      this._limiterBusy = false;
    }
    if (!this._limiterTimer) return;
    const now = performance.now();
    const value = Number.isFinite(db) && db > 0 ? db : 0;
    if (value >= this._limiterPeak || now - this._limiterPeakAt > LIMITER_HOLD_MS) {
      this._limiterPeak = value;
      this._limiterPeakAt = now;
    }
    this._showLimiter(this._limiterPeak);
  }

  _showLimiter(db) {
    const led = this.container?.querySelector('#eqLimiterLed');
    if (!led) return;
    const level = db >= LIMITER_HOT_DB ? 'hot' : db >= LIMITER_WARM_DB ? 'warm' : '';
    if (led.dataset.level !== level) {
      led.dataset.level = level;
      this.container.dataset.limiter = level;
    }
    const text = level ? `−${db.toFixed(1)} dB` : '';
    const box = led.querySelector('.eq-limiter-value');
    if (box.textContent !== text && text) box.textContent = text;
  }
}

let _instance = null;
export function init() {
  if (!_instance) _instance = new Equalizer();
  return _instance;
}
