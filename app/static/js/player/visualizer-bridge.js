// Bridge between player and visualizers: AudioContext, analyser, RAF loop, style management.
// Video player does not need this module - simply do not import.

import { state, FADE_OUT_MS, formatTime } from "./state.js";
import { audio, audioA, audioB, video, progressBar, timeCur, timeDur, getActiveMedia, setProgressVisual } from "./ui.js";
import { scheduleStorageSave, Settings } from "../modules/storage-sync.js";
import { isSwitchingTrack } from "./media.js";
import { getMirror, isRemoteControllerActive } from "../modules/remote/mirror.js";
import { FakeAnalyser } from "./fake-analyser.js";
import { createTimedAnalyser } from "./timed-analyser.js";
import { armGapProbe } from "./gap-probe.js";
import { armBlackbox } from "./blackbox.js";
import { initOffscreen, offscreenRenderer, makeOffscreenProxy } from "./visualizer-offscreen.js";
// Same names and signatures as audio-graph.js; the router picks the engine per
// device from sf_dsp_engine and defaults to the Web Audio graph.
import {
  EQ_FREQUENCIES, readChainSettings, buildProcessingChain, chainNeeded,
  applyPreamp, applyEqEnabled, applyPeqBand, applyPeqEnabled,
  applyAutoPreamp, readLimiterReductionDb, applyVoicing, applyLoud, applyCompressor,
  applyWidener, applyBass, applyMoreBass, applyCrystal, applySlowSmooth,
  applyWarm, applyReverb, warmUpEngine,
} from "./dsp/engine.js";
import { eqPeakGainDb } from "./audio-graph.js";
import { normalizeBand, normalizeBands } from "./eq-presets-apo.js";
import { solveEqBands } from "./eq-solve.js";
import { usesNativePlayerPath, nativeChainDisabled, nativeSpectrumSource } from "./native-player.js";
import { isIosWebKit } from "./ios-platform.js";
import { iosEngineByDefault, isSharePage } from "./share-page.js";
import { setProgressMotionSmooth } from "./progress-motion.js";
import { pcmFacade, pcmOutputNode, usesPcmPlayerPath } from "./pcm-player.js";
import { strategyFor } from "./playback-strategies.js";
import { anyLiveMedia, armAudioOutputRecovery } from "./audio-output-recovery.js";

const visualizers = {};
let _visCanvas = null;
let _overlayCanvas = null;
let _activeVisualizer = null;
let _visualizerOrder = [];
// Static-picture visualizers (Waveform) stay on screen while paused: no fade,
// no stop; the loop runs a short burst so the last frames land, then rests.
const HOLD_BURST_MS = 800;
let _holdRenderUntil = 0;
const _visHoldsOnPause = (v) => v?.holdOnPause === true || v?.constructor?.holdOnPause === true;
// The native player's spectrum source exists paused or not: ask the player, or
// the pause fade is cancelled on its first tick and the canvas just vanishes.
function _externalPlaying() {
  if (!_externalAnalyser) return false;
  if (usesNativePlayerPath()) return getActiveMedia()?.paused === false;
  return true;
}
function _anyMediaPlaying() {
  return (!audioA.paused) || (audioB && !audioB.paused) || _externalPlaying();
}
// The wave used to live inside the Waves file; now it has its own. Anyone
// holding the old key was looking at the wave, so the choice moves with it.
function _pickedStyle() {
  const saved = Settings.get("sf_visualizer_style") || "off";
  if (saved !== "bars-visualizer" && saved !== "bars") return saved;
  Settings.set("sf_visualizer_style", "waveform-visualizer");
  return "waveform-visualizer";
}

let _visualizerStyle = _pickedStyle();
let _audioCtx = null;
let _audioOutputRecovery = null;
let _analyser = null;
// Set only with a user-chosen buffer size, where the native analyser lags (timed-analyser.js)
let _timedAnalyser = null;
// iOS-only: AnalyserNode shim fed by precomputed frames (see fake-analyser.js).
// Never a live AudioContext on the native audio path — that kills lock-screen playback.
let _fakeAnalyser = null;
let _mixerGainNode = null;
let _masterGainNode = null;
let _fadeGainNode = null;
let _sourceNode = null;
const _sourceNodes = new WeakMap();

// Equalizer/FX chain: nodes and settings live in audio-graph.js handles.
// _chainSettings is the single mutable snapshot shared with the chain handle.
let _chain = null;
const _chainSettings = readChainSettings();

function _liveRate() {
  return Number(getActiveMedia()?.playbackRate) || Number(state.playbackRate) || 1;
}

let _refreshHz = parseFloat(Settings.get("sf_player_refresh_rate") || "60") || 60;
let _prevRefreshHz = _refreshHz;
const POWER_SAVE_HZ = 30; // 30 FPS instead of 1 FPS for smoothness even in power-saving mode
const MAX_MILLISECONDS_UI_HZ = 10;
const DISPLAY_TIME_EPSILON = 1e-6;
const FADE_IN_TIME = 0.1; // 100ms
const FFT_SIZE_NORMAL = 2048;
const FFT_SIZE_POWER_SAVE = 512;

let _lastRoutingState = null;
let _isPowerSaveEnabled = Settings.get("sf_power_save") === true;
let _showMillisecondsInPowerSave = Settings.get("sf_ps_milliseconds", false) === true;
let _isProgressHovered = false;

function _getIsVisBlocked() {
  const ps = Settings.get("sf_power_save") === true;
  return ps && Settings.get("sf_ps_visualizers", false) === false;
}

function _canRunSelectedVisualizer() {
  const style = Settings.get("sf_visualizer_style") || _visualizerStyle || "off";
  return style !== "off" && Settings.get("sf_ps_visualizers", false) === true;
}

// On screen means: the bar has .is-visible and the user has not pushed it away
// with the hide button, which sets body.player-minimized.
function _playerVisible() {
  if (document.body.classList.contains("player-minimized")) return false;
  return !!document.getElementById("playerBar")?.classList.contains("is-visible");
}

function _getIsProgressBlocked() {
  const ps = Settings.get("sf_power_save") === true;
  const progAllowed = Settings.get("sf_ps_ui_fidelity", false) === true;
  return ps && !progAllowed && !_canRunSelectedVisualizer();
}

export function _shouldShowMilliseconds() {
  if (isSharePage) return false;
  return !_isPowerSaveEnabled || _showMillisecondsInPowerSave;
}

// Stricter than isRemoteControllerActive: also requires a mirrored track.
function _isRemoteMirrorPlaying() {
  return isRemoteControllerActive() && !!getMirror()?.trk;
}

function _getIsAudioBlocked() {
  const ps = Settings.get("sf_power_save") === true;
  const audioAllowed = Settings.get("sf_ps_audio_analysis", false) === true;
  return ps && !audioAllowed && !_canRunSelectedVisualizer();
}

// Native path: FFT frames exist only while the Rust chain sits in the Media3
// sink. With the chain off a visualizer would draw zeros at 60 fps. Seed must
// mirror syncChainNeeded (native-engine.js): a selected visualizer keeps the
// chain too, so the sf-native-chain event may never fire a change to replay.
let _nativeChainOn = !nativeChainDisabled() &&
  (chainNeeded(readChainSettings(1)) || _visualizerStyle !== "off");

function _hasSpectrumData() {
  return !usesNativePlayerPath() || _nativeChainOn;
}

window.addEventListener("sf-native-chain", (e) => {
  const on = !!e.detail?.needed;
  if (on === _nativeChainOn) return;
  _nativeChainOn = on;
  if (!usesNativePlayerPath()) return;
  if (on) _bootstrapSelectedVisualizer();
  else setActiveVisualizer(_visualizerStyle);
});

function _targetRefreshHz() {
  const userHz = parseFloat(Settings.get("sf_player_refresh_rate") || "60") || 60;
  const ps = Settings.get("sf_power_save") === true;
  if (!ps) return userHz;
  if (Settings.get("sf_ps_ui_fidelity", false) === true) return userHz;
  // A visualizer allowed in power save draws at the rate the user picked.
  if (_canRunSelectedVisualizer()) return userHz;
  return POWER_SAVE_HZ;
}

/*
 * The visualizer is the only thing that needs the full refresh rate. Progress at
 * 60 Hz moves the bar by a fraction of a pixel per frame — invisible, but every
 * write repaints the page, and on a phone that kept RenderThread and the GPU
 * busy 60 times a second with the visualizer switched off (measured: ~40% of the
 * app's CPU went to compositing while audio itself used 4%). The millisecond
 * readout is already capped at MAX_MILLISECONDS_UI_HZ, so nothing on screen
 * updates more slowly than before.
 */
const PROGRESS_ONLY_HZ = 10;
// With a visualizer drawing, the bar still moves sub-pixel per frame: 30 writes
// a second look the same as 60 and halve the layer re-rasters.
const PROGRESS_WITH_VIS_HZ = 30;

function _isVisualizerDrawing() {
  return !!_activeVisualizer && !_isVisBlocked && document.visibilityState === "visible";
}

function _progressIntervalMs() {
  const hz = _isVisualizerDrawing()
    ? Math.min(_refreshHz, PROGRESS_WITH_VIS_HZ)
    : Math.min(_refreshHz, PROGRESS_ONLY_HZ);
  return 1000 / hz;
}

function _applyAnalyserPerfProfile() {
  const ps = Settings.get("sf_power_save") === true;
  const nextFft = ps ? FFT_SIZE_POWER_SAVE : FFT_SIZE_NORMAL;
  for (const an of [_analyser, _fakeAnalyser]) {
    if (!an) continue;
    if (an.fftSize !== nextFft) an.fftSize = nextFft;
    an.smoothingTimeConstant = ps ? 0.9 : 0.8;
  }
}

let _isVisBlocked = _getIsVisBlocked();
let _isProgressBlocked = _getIsProgressBlocked();
let _isAudioBlocked = _getIsAudioBlocked();
let _audioCtxSuspendTimer = null;

// Progress bar timer for power-save (instead of RAF 60Hz)
let _powerSaveProgressTimer = null;
// Holds the wait between frames when the refresh rate is below the display's.
let _rafTimer = 0;
// Without the millisecond readout there is nothing on screen that moves faster
// than PROGRESS_ONLY_HZ, so ticking at POWER_SAVE_HZ only repainted the page.
const LOW_ACTIVITY_PROGRESS_MS = 1000 / PROGRESS_ONLY_HZ;
const LOW_ACTIVITY_PROGRESS_WITH_MS = 1000 / Math.max(PROGRESS_ONLY_HZ, MAX_MILLISECONDS_UI_HZ);
let _lowActivityProgress = false;
let _lastCurText = "";
let _lastDurText = "";
let _lastCurTenths = -1;
let _lastProgressTextTs = 0;
let _lastRafSyncTs = 0; 

function _syncVisualizerRuntimeFlags() {
  window.__SF_PS_VISUALIZERS__ = Settings.get("sf_ps_visualizers", false) === true;
  // The worker got the flag once at startup; a later toggle has to reach it too.
  offscreenRenderer()?.setPowerSave(window.__SF_PS_VISUALIZERS__);
}
_syncVisualizerRuntimeFlags();

const _isMobile = /iPhone|iPad|iPod|Android/i.test(navigator.userAgent);
// dev flag: deliberately NOT sf_-prefixed — sf_* keys sync across devices
const MAX_BAR_DPR = (() => {
  try {
    const override = parseFloat(localStorage.getItem("dev_bar_dpr"));
    if (Number.isFinite(override) && override > 0) return override;
  } catch {}
  return _isMobile ? 2.0 : 4.0;
})();
// Flat DPR caps still allow a ~1 Mpx canvas for the expanded phone player; the
// bars are soft-edged, so a pixel budget costs nothing visible.
const VIS_PIXEL_BUDGET = _isMobile ? 500_000 : 2_000_000;

const _isIosWebKit = isIosWebKit;

// Declares the page a music player: Web Audio stops obeying the silent switch
// and gets its chance to keep playing with the screen locked.
if (_isIosWebKit()) {
  try { if (navigator.audioSession) navigator.audioSession.type = "playback"; } catch {}
}

function _isAudioElement(mediaEl) {
  return mediaEl === audio || mediaEl === audioA || mediaEl === audioB;
}

// Direct output: the element never enters the Web Audio graph, so a jammed main
// thread cannot make the render thread miss its deadline. Costs
// EQ/FX, the live analyser and the fades. The APK ignores it: the audio-path
// select owns the tract there, and a latched true would kill the WebView mode.
let _directAudio = Settings.get("sf_direct_audio", false) === true &&
  typeof window.SonaFlowPlayer === "undefined";
window.addEventListener("sf:direct_audio_change", (e) => {
  // An element is bound to its AudioContext for good, so once a context exists
  // the real path cannot change until a reload — keep reporting the live one.
  if (_audioCtx) return;
  _directAudio = !!e.detail;
});

// iOS keeps the engine out of the path because a live AudioContext there stops
// with the lock screen. This puts it back for whoever wants EQ/FX more than
// background playback; same reload rule as direct output, same reason.
let _iosAudioEngine = Settings.get("sf_ios_audio_engine", iosEngineByDefault) === true;
window.addEventListener("sf:ios_audio_engine_change", (e) => {
  if (_audioCtx) return;
  _iosAudioEngine = !!e.detail;
});

/// True on iPhone/iPad WebKit, whatever is currently in the audio path.
export function isIosAudioPlatform() {
  return _isIosWebKit();
}

// iOS-only workarounds (no dual-audio standby, reduced Media Session actions).
// Not the same question as "is Web Audio in the path" — Android direct output
// keeps gapless overlap and the full lock-screen controls.
export function usesIosNativePath(mediaEl = getActiveMedia()) {
  return _isIosWebKit() && _isAudioElement(mediaEl);
}

export function usesNativeAudioOutput(mediaEl = getActiveMedia()) {
  // The APK's Media3 path: no Web Audio at all, whatever "element" is active.
  if (usesNativePlayerPath()) return true;
  if (!_isAudioElement(mediaEl)) return false;
  return (_isIosWebKit() && !_iosAudioEngine) || _directAudio;
}

export { usesNativePlayerPath, nativeChainDisabled };

// External override: another audio pipeline (e.g. Operating Table preview)
// feeds the visualizers with its own AnalyserNode while the player is paused.
let _externalAnalyser = null;
let _externalVisCtx = null;

export function setExternalVisSource(analyser, ctx = null) {
  _externalAnalyser = analyser || null;
  _externalVisCtx = analyser ? (ctx || analyser.context || null) : null;
  if (analyser) resetFadeOpacity();
  applyActiveVisualizerStyle();
}

// Analyser visible to visualizers: external override first, then the real
// AnalyserNode on the Web Audio path, FakeAnalyser on the iOS native path.
function _visAnalyser() {
  if (_externalAnalyser) return _externalAnalyser;
  return usesNativeAudioOutput() ? _fakeAnalyser : (_timedAnalyser || _analyser || _fakeAnalyser);
}

/** Fills `target` with the spectrum of what sounds now; the number of its bins, 0 while there is nothing to read. */
export function readSpectrum(target) {
  const source = _visAnalyser();
  if (!source || !_hasSpectrumData()) return 0;
  if (source.readShared) source.readShared(target);
  else source.getByteFrequencyData(target);
  return source.frequencyBinCount;
}

function _visCtx() {
  if (_externalAnalyser) return _externalVisCtx;
  return usesNativeAudioOutput()
    ? (_fakeAnalyser ? _fakeAnalyser.context : null)
    : (_audioCtx || (_fakeAnalyser ? _fakeAnalyser.context : null));
}


// Canvas initialization on module load
let _visibilityWatcher = null;

// Showing or hiding the bar decides whether anything needs drawing at all.
function _watchPlayerVisibility() {
  const bar = document.getElementById("playerBar");
  if (!bar || _visibilityWatcher) return;
  const react = () => (_playerVisible() ? startRaf() : stopRaf());
  _visibilityWatcher = new MutationObserver(react);
  // Two places carry the state: the bar's own class and the hide button's
  // body class, so both are watched.
  _visibilityWatcher.observe(bar, { attributes: true, attributeFilter: ["class"] });
  _visibilityWatcher.observe(document.body, { attributes: true, attributeFilter: ["class"] });
}

function initCanvases() {
  _watchPlayerVisibility();
  _visCanvas = document.getElementById("playerVisualizer");
  _overlayCanvas = document.getElementById("overlayVisualizer");
  progressBar?.addEventListener("pointerenter", () => {
    _isProgressHovered = true;
    if (_isRemoteMirrorPlaying()) return;
    refreshProgressUI({ forceHandle: true });
  }, { passive: true });
  progressBar?.addEventListener("pointerleave", () => {
    _isProgressHovered = false;
  }, { passive: true });
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initCanvases);
} else {
  initCanvases();
}

let _visualizerListCache = null;

async function loadVisualizers(forceRefresh = false) {
  try {
    if (!_visualizerListCache || forceRefresh) {
      const response = await fetch('/api/system/visualizers');
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      _visualizerListCache = await response.json();
    }
    const files = _visualizerListCache;

    const currentKeys = new Set(files.map(f => f.replace('.js', '')));
    
    // Remove only physically removed ones
    for (const key in visualizers) {
      if (!currentKeys.has(key)) {
        if (visualizers[key] === _activeVisualizer) {
          setActiveVisualizer('off');
        }
        delete visualizers[key];
      }
    }

    // Load modules in parallel
    await Promise.all(files.map(async (file) => {
      try {
        const styleKey = file.replace('.js', '');
        const url = `/static/js/visualizers/${file}` + (forceRefresh ? `?t=${Date.now()}` : '');
        const module = await import(url);
        const VisClass = Object.values(module).find(v => typeof v === 'function');
        if (!VisClass) return;

        const existing = visualizers[styleKey];

        // If there is already a live instance with canvas, do not touch
        if (existing && existing.canvas && typeof existing.render === 'function') {
           existing._sf_label = VisClass.label || styleKey;
           return;
        }

        const type = VisClass.type || VisClass.prototype?.type || 'bars';
        const label = VisClass.label || VisClass.prototype?.label || styleKey;

        const analyserForVis = _visAnalyser();
        if (analyserForVis) {
          if (!_visCanvas || !_overlayCanvas) initCanvases();
          const targetCanvas = (type === 'overlay') ? _overlayCanvas : _visCanvas;
          if (!targetCanvas) return;

          const inst = _makeVisualizer(VisClass, file, styleKey, label, type, targetCanvas, analyserForVis);
          inst._sf_label = label;
          visualizers[styleKey] = inst;
        } else {
          // No context - leave placeholder for UI
          visualizers[styleKey] = { _sf_label: label };
        }
      } catch (err) {
        console.warn(`[Visualizers] Skip ${file}:`, err);
      }
    }));

    _visualizerOrder = files.map(f => f.replace('.js', ''));
    window.sf_all_visualizers = visualizers;
    window.sf_visualizer_order = _visualizerOrder;
    window.dispatchEvent(new CustomEvent('sf:visualizers_loaded', { 
      detail: { visualizers, order: _visualizerOrder } 
    }));
    
    // Update current style
    if (_visualizerStyle !== 'off') {
      if (!visualizers[_visualizerStyle] && !visualizers[_visualizerStyle + '-visualizer']) {
        setActiveVisualizer('off');
      } else {
        setActiveVisualizer(_visualizerStyle);
      }
    }
  } catch (err) {
    console.warn('[Visualizers] Load failed, trying in-memory fallback:', err);
    // Offline fallback: if we have any in-memory visualizers (loaded earlier
    // while online, kept by JS module cache + SW static cache), expose them
    // to the settings panel so the menu does not look empty.
    const fallbackKeys = Object.keys(visualizers);
    if (fallbackKeys.length) {
      _visualizerOrder = fallbackKeys;
      window.sf_all_visualizers = visualizers;
      window.sf_visualizer_order = _visualizerOrder;
      window.dispatchEvent(new CustomEvent('sf:visualizers_loaded', {
        detail: { visualizers, order: _visualizerOrder }
      }));
    }
  }
}

async function loadVisualizerByStyle(style, forceRefresh = false) {
  const key = String(style || "off");
  if (key === "off") return false;
  const existing = visualizers[key] || visualizers[key + '-visualizer'];
  if (existing) {
    // A placeholder only counts as loaded while there is no analyser to
    // instantiate against; once one exists, fall through and upgrade it.
    if (typeof existing.render === 'function' || !_visAnalyser()) return true;
  }

  const candidates = key.endsWith("-visualizer")
    ? [`${key}.js`]
    : [`${key}.js`, `${key}-visualizer.js`];

  for (const file of candidates) {
    try {
      const styleKey = file.replace('.js', '');
      const url = `/static/js/visualizers/${file}` + (forceRefresh ? `?t=${Date.now()}` : '');
      const module = await import(url);
      const VisClass = Object.values(module).find(v => typeof v === 'function');
      if (!VisClass) continue;

      const type = VisClass.type || VisClass.prototype?.type || 'bars';
      const label = VisClass.label || VisClass.prototype?.label || styleKey;
      // re-check after await: a parallel loadVisualizers may have upgraded it
      const cur = visualizers[styleKey];
      if (cur && typeof cur.render === 'function') return true;
      const analyserForVis = _visAnalyser();
      if (analyserForVis) {
        if (!_visCanvas || !_overlayCanvas) initCanvases();
        const targetCanvas = (type === 'overlay') ? _overlayCanvas : _visCanvas;
        if (!targetCanvas) continue;
        const inst = _makeVisualizer(VisClass, file, styleKey, label, type, targetCanvas, analyserForVis);
        inst._sf_label = label;
        visualizers[styleKey] = inst;
      } else {
        visualizers[styleKey] = { _sf_label: label };
      }
      return true;
    } catch {}
  }
  return false;
}

let _chainBypassed = false;
let _bypassTimer = null;
// Past the longest ramp in the chain (the auto-preamp's release): cutting the
// chain out earlier turns the fade into a step.
const BYPASS_DELAY_MS = 1600;

// Disconnect the whole EQ/FX chain when nothing is enabled: an idle chain of
// ~45 nodes still costs every render quantum and causes dropouts under CPU load.
function _updateChainBypass(settled = false) {
  if (!_audioCtx || !_mixerGainNode || !_chain || !_analyser) return;
  clearTimeout(_bypassTimer);
  const bypass = !chainNeeded(_chainSettings);
  if (bypass === _chainBypassed) return;
  if (bypass && !settled) {
    _bypassTimer = setTimeout(() => _updateChainBypass(true), BYPASS_DELAY_MS);
    return;
  }
  _chainBypassed = bypass;
  try {
    if (bypass) {
      _mixerGainNode.disconnect(_chain.input);
      _mixerGainNode.connect(_analyser);
    } else {
      _mixerGainNode.disconnect(_analyser);
      _mixerGainNode.connect(_chain.input);
    }
  } catch (e) {
    console.warn("[Player] chain bypass toggle failed", e);
  }
}

// Left/right balance. It affects the whole output, so it sits outside the EQ/FX
// chain, which is disconnected wholesale when nothing is enabled. It only joins
// the graph while it does something: a neutral stage still costs a render quantum.
// Not a StereoPannerNode: with a stereo input that one folds the far channel
// into the near one (a pan), so the near side gets louder. Balance only takes
// gain off the far channel, the formula the native player uses.
const BALANCE_RAMP_TC = 0.02;
let _balance = clampBalance(Settings.get("sf_balance", 0));
let _balanceStage = null;
let _balanceConnected = false;
let _balanceOffTimer = null;

function clampBalance(v) {
  const n = parseFloat(v);
  if (!Number.isFinite(n)) return 0;
  return Math.max(-1, Math.min(1, n));
}

function balanceGains(pan) {
  return { left: Math.min(1, 1 - pan), right: Math.min(1, 1 + pan) };
}

// A splitter hands a mono source one channel and silence; the gain in front
// upmixes it to both sides first.
function _createBalanceStage() {
  const input = _audioCtx.createGain();
  input.channelCount = 2;
  input.channelCountMode = "explicit";
  input.channelInterpretation = "speakers";
  const splitter = _audioCtx.createChannelSplitter(2);
  const left = _audioCtx.createGain();
  const right = _audioCtx.createGain();
  const output = _audioCtx.createChannelMerger(2);
  input.connect(splitter);
  splitter.connect(left, 0);
  splitter.connect(right, 1);
  left.connect(output, 0, 0);
  right.connect(output, 0, 1);
  const g = balanceGains(_balance);
  left.gain.value = g.left;
  right.gain.value = g.right;
  return { input, left, right, output };
}

function _connectBalance(on) {
  if (!_audioCtx || !_masterGainNode || !_fadeGainNode || !_balanceStage) return;
  if (on === _balanceConnected) return;
  try {
    if (on) {
      _masterGainNode.disconnect(_fadeGainNode);
      _masterGainNode.connect(_balanceStage.input);
      _balanceStage.output.connect(_fadeGainNode);
    } else {
      _masterGainNode.disconnect(_balanceStage.input);
      _balanceStage.output.disconnect(_fadeGainNode);
      _masterGainNode.connect(_fadeGainNode);
    }
    _balanceConnected = on;
  } catch (e) {
    console.warn("[Player] balance routing failed", e);
  }
}

function _syncBalanceNode() {
  if (!_audioCtx || !_masterGainNode || !_fadeGainNode) return;
  const active = Math.abs(_balance) > 0.001;
  if (active && !_balanceStage) _balanceStage = _createBalanceStage();
  if (!_balanceStage) return;
  if (_balanceOffTimer) { clearTimeout(_balanceOffTimer); _balanceOffTimer = null; }
  // A stepped gain swaps channel levels between two samples — that is a click.
  const g = balanceGains(active ? _balance : 0);
  const at = _audioCtx.currentTime;
  if (active) {
    _connectBalance(true);
    _balanceStage.left.gain.setTargetAtTime(g.left, at, BALANCE_RAMP_TC);
    _balanceStage.right.gain.setTargetAtTime(g.right, at, BALANCE_RAMP_TC);
  } else if (_balanceConnected) {
    _balanceStage.left.gain.setTargetAtTime(1, at, BALANCE_RAMP_TC);
    _balanceStage.right.gain.setTargetAtTime(1, at, BALANCE_RAMP_TC);
    // Detaching before the ramp lands is the same click, so wait it out.
    _balanceOffTimer = setTimeout(() => {
      _balanceOffTimer = null;
      if (Math.abs(_balance) <= 0.001) _connectBalance(false);
    }, 200);
  }
}

export function setBalance(value) {
  _balance = clampBalance(value);
  if (usesNativePlayerPath()) {
    window.SonaFlowPlayer?.setBalance(_balance);
    return;
  }
  _syncBalanceNode();
}

export function getBalance() {
  return _balance;
}

window.addEventListener("sf:balance_change", (e) => {
  const next = clampBalance(e.detail);
  if (next === _balance) return;
  _balance = next;
  if (usesNativePlayerPath()) {
    window.SonaFlowPlayer?.setBalance(_balance);
    return;
  }
  _syncBalanceNode();
});

// Forced mono: a gain node with an explicit single channel downmixes L+R
// ("speakers" interpretation), the destination upmixes it back to both ears.
// Like balance it only joins the graph while it is actually on.
let _mono = Settings.get("sf_mono") === true;
let _monoNode = null;
let _monoConnected = false;

function _connectMono(on) {
  if (!_audioCtx || !_analyser || !_masterGainNode || !_monoNode) return;
  if (on === _monoConnected) return;
  try {
    if (on) {
      _analyser.disconnect(_masterGainNode);
      _analyser.connect(_monoNode);
      _monoNode.connect(_masterGainNode);
    } else {
      _analyser.disconnect(_monoNode);
      _monoNode.disconnect(_masterGainNode);
      _analyser.connect(_masterGainNode);
    }
    _monoConnected = on;
  } catch (e) {
    console.warn("[Player] mono routing failed", e);
  }
}

function _syncMonoNode() {
  if (!_audioCtx || !_analyser || !_masterGainNode) return;
  if (_mono && !_monoNode) {
    _monoNode = _audioCtx.createGain();
    _monoNode.channelCount = 1;
    _monoNode.channelCountMode = "explicit";
    _monoNode.channelInterpretation = "speakers";
  }
  if (!_monoNode) return;
  _connectMono(_mono);
}

export function setMono(on) {
  const next = on === true;
  if (next === _mono) return;
  _mono = next;
  if (usesNativePlayerPath()) {
    window.SonaFlowPlayer?.setMono(_mono);
    return;
  }
  _syncMonoNode();
}

export function getMono() {
  return _mono;
}

window.addEventListener("sf:mono_change", (e) => {
  const next = e.detail === true;
  if (next === _mono) return;
  _mono = next;
  if (usesNativePlayerPath()) {
    window.SonaFlowPlayer?.setMono(_mono);
    return;
  }
  _syncMonoNode();
});

let _visualRuntimeReady = false;

function _initVisualRuntime() {
  if (_visualRuntimeReady) return;
  _visualRuntimeReady = true;
  _visCanvas = document.getElementById("playerVisualizer");
  _overlayCanvas = document.getElementById("overlayVisualizer");
  _syncVisualizerRuntimeFlags();

  window.addEventListener('resize', resizeCanvases);

  const playerBar = document.getElementById("playerBar");
  if (playerBar) {
    playerBar.addEventListener('transitionend', (e) => {
      if (e.propertyName === 'height' || e.propertyName === 'transform' || e.target === playerBar) {
        resizeCanvases();
      }
    });
  }
}

function _bootstrapSelectedVisualizer() {
  if (_visualizerStyle !== 'off' && !_getIsVisBlocked() && _hasSpectrumData()) {
    loadVisualizerByStyle(_visualizerStyle, false).then(() => {
      applyActiveVisualizerStyle();
      startRaf();
    });
  }
}

function _initFakeAnalyser() {
  if (Settings.get("sf_ios_visualizer", false) !== true) return;
  if (_fakeAnalyser) return;
  _fakeAnalyser = new FakeAnalyser();
  _applyAnalyserPerfProfile();
  _initVisualRuntime();
  // Upgrade placeholder entries in place (loadVisualizers replaces entries
  // without a live canvas). Never delete them: the settings select shares
  // the visualizers object by reference and would go empty.
  loadVisualizers(false).catch(() => {});
  _bootstrapSelectedVisualizer();
  import("./spectrum-precompute.js").catch((err) => {
    console.warn("[Visualizers] spectrum precompute load failed:", err);
  });
}

export function initAudioCtx() {
  if (usesNativePlayerPath()) {
    // Media3 path: no AudioContext at all. The chain handle routes the 26
    // apply* setters to the shell, and native spectrum frames feed the
    // visualizers through the external-source hook.
    if (!_chain) {
      Object.assign(_chainSettings, readChainSettings(_liveRate()));
      _chain = buildProcessingChain(null, _chainSettings);
      window.SonaFlowPlayer?.setMono(_mono);
      window.SonaFlowPlayer?.setBalance(_balance);
    }
    if (!_externalAnalyser) setExternalVisSource(nativeSpectrumSource());
    return;
  }
  if (usesNativeAudioOutput()) {
    _initFakeAnalyser();
    return;
  }
  if (!window.AudioContext && !window.webkitAudioContext) return;
  if (_audioCtx) {
    updateAudioRouting();
    resumeAudioCtx();
    return;
  }
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    // Desktop "playback" ≈20ms multiple-of-hw buffer, survives bg deprioritization
    //; mobile keeps "interactive" — Android "playback" leaves the
    // fast path and underruns. sf_exp_latency: category or seconds.
    let _latHint = _isMobile ? "interactive" : "playback";
    try {
      const _ov = localStorage.getItem("sf_exp_latency");
      if (_ov === "interactive" || _ov === "balanced" || _ov === "playback") {
        _latHint = _ov;
      } else if (_ov) {
        const _sec = parseFloat(_ov);
        if (Number.isFinite(_sec) && _sec > 0 && _sec <= 1) _latHint = _sec;
      }
    } catch {}
    _audioCtx = new Ctx({ latencyHint: _latHint });
    _audioCtx.addEventListener("statechange", () => {
      if (!_ctxAsleep(_audioCtx)) _disarmAudioCtxResumeGesture();
    });
    try {
      const _diag = localStorage.getItem("sf_diag");
      if (_diag === "on" || _diag === "full") {
        console.warn(`[DIAG] audioctx created hint=${_latHint} base=${((_audioCtx.baseLatency || 0) * 1000).toFixed(1)}ms out=${((_audioCtx.outputLatency || 0) * 1000).toFixed(1)}ms sr=${_audioCtx.sampleRate}`);
        _audioCtx.addEventListener("statechange", () => {
          console.warn(`[DIAG] audioctx state=${_audioCtx.state} t=${_audioCtx.currentTime.toFixed(1)} hidden=${document.visibilityState === "hidden"}`);
        });
      }
    } catch {}
    _mixerGainNode = _audioCtx.createGain();
    _mixerGainNode.gain.value = 1.0;

    _analyser = _audioCtx.createAnalyser();
    _analyser.fftSize = FFT_SIZE_NORMAL;
    _analyser.smoothingTimeConstant = 0.8;
    _analyser.minDecibels = -85;
    if (typeof _latHint === "number" && _audioCtx.audioWorklet) {
      _timedAnalyser = createTimedAnalyser(_audioCtx, _analyser);
    }
    
    _masterGainNode = _audioCtx.createGain();
    _masterGainNode.gain.setValueAtTime(audioA.volume, _audioCtx.currentTime);

    _fadeGainNode = _audioCtx.createGain();
    _fadeGainNode.gain.setValueAtTime(0, _audioCtx.currentTime);
    
    // EQ/FX chain: re-read Settings here — UI may have changed them before ctx init
    Object.assign(_chainSettings, readChainSettings(_liveRate(), _audioCtx.sampleRate));
    // Starts fetching the wasm engine if this device is set to use it, so the chain
    // is live well before the first play(). No-op on the default engine.
    warmUpEngine(_audioCtx);
    _chain = buildProcessingChain(_audioCtx, _chainSettings);
    _mixerGainNode.connect(_chain.input);
    _chain.output.connect(_analyser);
    _analyser.connect(_masterGainNode);
    _masterGainNode.connect(_fadeGainNode);
    const outputRecoveryGain = _audioCtx.createGain();
    _fadeGainNode.connect(outputRecoveryGain);
    outputRecoveryGain.connect(_audioCtx.destination);
    _audioOutputRecovery = armAudioOutputRecovery(_audioCtx, {
      wantsPlayback: () => _hasLiveMedia() || _syncToneHold,
      gain: outputRecoveryGain.gain,
      rampSeconds: () => (_maskingEnabled() ? 0.02 : 0),
      onRecovered: _disarmAudioCtxResumeGesture,
      clockWatch: () => !usesNativeAudioOutput(),
      mediaClock: () => {
        const el = getActiveMedia();
        if (!el || el.paused || el.seeking) return null;
        return { el, t: el.currentTime, rate: el.playbackRate || 1 };
      },
    });

    _updateChainBypass();
    _syncBalanceNode();
    _syncMonoNode();

    // Nodes created dynamically in updateAudioRouting to bypass Chrome empty tag bug.

    
    _initVisualRuntime();

    updateAudioRouting();

    _bootstrapSelectedVisualizer();

    _armGlitchSentinel();
    _armGapProbeIfDiag();
  } catch (e) {
    console.warn("[Player] AudioContext init failed", e);
  }
}

export function isAudioCtxReady() {
  return !!(_audioCtx && _analyser);
}

// ---- audio sync hooks ----
// Deliberately narrow: calibration has to schedule its tone and tap the
// microphone on the PLAYER's context, because a second context can be granted a
// different buffer policy — the measurement would then describe an output path
// the music never uses. Only modules/remote/sync may use these.

export function getPlayerAudioContext() {
  return _audioCtx;
}

// Straight to the destination, NOT into the mixer: calibration runs against a
// deliberately paused player, and the pause fade parks _fadeGainNode at 0 — a
// tone routed through the music path is swallowed whole. Every stage skipped
// (mixer, master, balance, fade) is a zero-latency gain, so the timing is the
// same sink timing the music gets; it also makes the tone independent of the
// user's volume, which only helps the peak-to-sidelobe check.
export function connectSyncTone(node) {
  if (!node || !_audioCtx) return false;
  node.connect(_audioCtx.destination);
  return true;
}

// Context clock and local wall clock read back to back, for converting a shared
// timestamp into a scheduling instant.
export function getAudioCtxNowPair() {
  if (!_audioCtx) return null;
  const ctxTime = _audioCtx.currentTime;
  const localMs = performance.timeOrigin + performance.now();
  return { ctxTime, localMs, sampleRate: _audioCtx.sampleRate };
}

// Diagnostics: live AudioContext state + clock, for the screen-off stutter probe.
export function getAudioCtxDiag() {
  return _audioCtx ? { state: _audioCtx.state, t: _audioCtx.currentTime } : null;
}

// Output timing, for audio sync: outputLatency is how far behind the speaker is
// from the decoder, and it is also the strongest observable signal that the sink
// changed under us (A2DP ~150ms vs wired ~20ms). Chrome fills it asynchronously,
// so it can read 0 until the first quantum has rendered — callers sample it.
export function getAudioCtxInfo() {
  if (!_audioCtx) return null;
  const base = Number(_audioCtx.baseLatency);
  const out = Number(_audioCtx.outputLatency);
  return {
    state: _audioCtx.state,
    currentTime: _audioCtx.currentTime,
    sampleRate: _audioCtx.sampleRate,
    baseLatency: Number.isFinite(base) ? base : 0,
    // Safari has no outputLatency at all; twice the base buffer is the usual
    // stand-in and is still better than pretending the speaker is instant.
    outputLatency: Number.isFinite(out) && out > 0
      ? out
      : (Number.isFinite(base) ? base * 2 : 0),
    outputLatencyReported: Number.isFinite(out) && out > 0,
  };
}

// Diagnostics: an AudioWorklet passthrough on the render thread — the only
// vantage that SEES render-thread dropouts (main-thread timers are throttled and
// blind to them). OPT-IN via localStorage sf_diag="full": arming it puts a V8
// isolate on the realtime audio thread for every user, which is a cost the
// player should not pay by default.
//
// It measures DRIFT, not inter-call gaps. `performance` does not exist in
// AudioWorkletGlobalScope (verified on Chrome), and the previous `currentTime`
// fallback made the gap the exact constant 128/sampleRate, so the old >25ms test
// was arithmetically unreachable and this probe never once fired. Wall clock
// minus rendered audio time only ever grows when the device is starved, and it
// is immune to Chrome's bursty render cadence.
let _glitchSentinelArmed = false;
// Both worklets run on the render thread: with them armed the audio thread was
// preempted 6x more often (60/s vs 10/s on the phone), so plain DIAG keeps logs only.
function _armGapProbeIfDiag() {
  try {
    const mode = localStorage.getItem("sf_diag");
    if (mode !== "full") return;
    if (!_audioCtx?.audioWorklet || !_mixerGainNode) return;
    armGapProbe(_audioCtx, _mixerGainNode, getActiveMedia)
      .then(() => console.warn("[DIAG] graph-gap probe armed (element input)"))
      .catch((e) => console.warn(`[DIAG] graph-gap probe unavailable: ${e?.message || e}`));
    if (_fadeGainNode) {
      armBlackbox(_audioCtx, _mixerGainNode, _fadeGainNode)
        .then(() => console.warn("[DIAG] blackbox armed (last 90 s, in + out)"))
        .catch((e) => console.warn(`[DIAG] blackbox unavailable: ${e?.message || e}`));
    }
  } catch {}
}

async function _armGlitchSentinel({ force = false, stepMs = 20 } = {}) {
  try {
    if (_glitchSentinelArmed) return true;
    if (!force && localStorage.getItem("sf_diag") !== "full") return false;
    if (!_audioCtx || !_audioCtx.audioWorklet || !_fadeGainNode || typeof AudioWorkletNode === "undefined") return false;
    _glitchSentinelArmed = true;
    const src = `
class GlitchSentinel extends AudioWorkletProcessor {
  constructor(options){ super(); this._step=(options&&options.processorOptions&&options.processorOptions.step)||20; this._base=null; this._min=0; this._reported=0; this._epoch=0; }
  process(inputs, outputs){
    const i=inputs[0], o=outputs[0];
    if(i && o){ for(let c=0;c<o.length;c++){ if(i[c]) o[c].set(i[c]); } }
    const now=Date.now();
    if(this._base===null){ this._base=now-currentTime*1000; this._epoch=currentTime; return true; }
    const drift=(now-this._base)-currentTime*1000;
    if(drift<this._min) this._min=drift;
    const lost=drift-this._min;
    if(lost-this._reported>this._step){ this._reported=lost; this.port.postMessage(Math.round(lost)); }
    if(currentTime-this._epoch>60){ this._base=now-currentTime*1000; this._min=0; this._reported=0; this._epoch=currentTime; }
    return true;
  }
}
registerProcessor('glitch-sentinel', GlitchSentinel);`;
    const url = URL.createObjectURL(new Blob([src], { type: "application/javascript" }));
    await _audioCtx.audioWorklet.addModule(url);
    try { URL.revokeObjectURL(url); } catch {}
    const node = new AudioWorkletNode(_audioCtx, "glitch-sentinel", { processorOptions: { step: stepMs } });
    _fadeGainNode.disconnect(_audioCtx.destination);
    _fadeGainNode.connect(node);
    node.connect(_audioCtx.destination);
    let worst = 0, flush = 0;
    node.port.onmessage = (e) => {
      const lost = e.data | 0;
      window.dispatchEvent(new CustomEvent("sf:audio_underrun", { detail: { lost } }));
      if (lost > worst) worst = lost;
      if (!flush) {
        flush = setTimeout(() => {
          console.warn(`[DIAG] underrun lost=${worst}ms/min hidden=${document.visibilityState === "hidden"}`);
          worst = 0; flush = 0;
        }, 1000);
      }
    };
    console.warn("[DIAG] glitch-sentinel armed (drift-based, reports audio lost per minute)");
    return true;
  } catch (e) {
    _glitchSentinelArmed = false;
    console.warn("[DIAG] glitch-sentinel failed", e && e.message);
    return false;
  }
}

// Stress test (modules/audio-stress.js): arm on demand, finer step. Stays in the
// path until reload, like the sf_diag=full one.
export function armGlitchSentinel(opts = {}) {
  return _armGlitchSentinel({ force: true, ...opts });
}

// Chrome's own output counters where the browser has them (name differs by version).
export function getAudioPlaybackStats() {
  const stats = _audioCtx && (_audioCtx.playbackStats || _audioCtx.playoutStats);
  if (!stats) return null;
  const out = {};
  for (const key in stats) {
    if (typeof stats[key] === "number") out[key] = stats[key];
  }
  return out;
}

/**
 * One shared worker draws whichever visualizer is active, so every menu entry is
 * a proxy rather than a real instance. That is not a style choice: a canvas can
 * be transferred to a worker exactly once, and the bridge builds an instance for
 * every entry in the list.
 */
function _makeVisualizer(VisClass, file, styleKey, label, type, targetCanvas, analyserForVis) {
  const renderer = _ensureOffscreen(analyserForVis);
  if (renderer && renderer.owns(targetCanvas)) {
    renderer.setAnalyser(analyserForVis);
    return makeOffscreenProxy(file, label, type, VisClass.opaque === true, VisClass.holdOnPause === true);
  }
  return new VisClass(targetCanvas, analyserForVis, _visCtx());
}

// Started before anything asks these canvases for a 2d context — after that they
// can no longer be handed to a worker.
function _ensureOffscreen(analyserForVis) {
  if (!_visCanvas || !_overlayCanvas) initCanvases();
  if (!_visCanvas) return null;
  // dev flag: deliberately NOT sf_-prefixed — sf_* keys sync across devices.
  // Draws on the main thread instead, for A/B measurements against the worker.
  try {
    if (localStorage.getItem("dev_no_offscreen") === "true") return null;
  } catch {}
  // WebKit copies every worker frame through the main thread and composites off
  // the display beat: measured on an iPhone, the worker cost ~13% of a core more.
  if (_isIosWebKit()) return null;
  return offscreenRenderer() ?? initOffscreen(_visCanvas, _overlayCanvas, analyserForVis);
}

function resizeCanvases() {
  if (_visCanvas) {
    const rect = _visCanvas.getBoundingClientRect();
    if (rect.width > 0) {
      const budgetDpr = Math.sqrt(VIS_PIXEL_BUDGET / Math.max(1, rect.width * rect.height));
      const dpr = Math.max(1, Math.min(window.devicePixelRatio || 1, MAX_BAR_DPR, budgetDpr));
      const width = Math.round(rect.width * dpr);
      const height = Math.round(rect.height * dpr);
      const offscreen = offscreenRenderer();
      if (offscreen?.owns(_visCanvas)) {
        // Owned by the worker: it applies the size itself, and asking this
        // canvas for a context here would throw.
        offscreen.resize('main', width, height, rect.width, rect.height);
        return;
      }
      if (_visCanvas.width === width && _visCanvas.height === height) return;
      // No context here: the first 2d context makes the canvas untransferable and
      // the worker loses it for good. Setting width already resets the transform.
      _visCanvas.width = width;
      _visCanvas.height = height;
    }
  }
}

export function resumeAudioCtx() {
  if (usesNativeAudioOutput()) return;
  if (_audioCtxSuspendTimer) {
    clearTimeout(_audioCtxSuspendTimer);
    _audioCtxSuspendTimer = null;
  }
  if (_audioOutputRecovery?.isRecovering()) return;
  if (_audioCtx && _ctxAsleep(_audioCtx)) {
    _armAudioCtxResumeGesture();
    _audioCtx.resume().catch(() => {});
  }
}

// play() can succeed while the context's resume stays blocked after a reload
//: unlock the existing graph on the next gesture, in place.
let _audioCtxResumeGesture = null;
function _disarmAudioCtxResumeGesture() {
  if (!_audioCtxResumeGesture) return;
  window.removeEventListener("pointerdown", _audioCtxResumeGesture, true);
  window.removeEventListener("keydown", _audioCtxResumeGesture, true);
  _audioCtxResumeGesture = null;
}
function _armAudioCtxResumeGesture() {
  if (_audioCtxResumeGesture) return;
  _audioCtxResumeGesture = (e) => {
    if (e.type === "pointerdown" && e.target?.closest?.("#playerPlay")) return;
    if (e.type === "keydown" && e.code === "Space") return;
    if (!_audioCtx || !_ctxAsleep(_audioCtx)) { _disarmAudioCtxResumeGesture(); return; }
    if (!_hasLiveMedia()) return;
    resumeAudioCtx();
  };
  window.addEventListener("pointerdown", _audioCtxResumeGesture, true);
  window.addEventListener("keydown", _audioCtxResumeGesture, true);
}

// iOS parks the context in "interrupted" after the lock screen or another app's
// sound; it needs the same resume() as "suspended", or play runs silent.
function _ctxAsleep(ctx) {
  return ctx.state === "suspended" || ctx.state === "interrupted";
}

// The active player may be a facade (PCM/ahead path) with every element idle.
function _hasLiveMedia() {
  return anyLiveMedia(getActiveMedia(), audioA, audioB, video);
}

// Sync calibration plays scheduled BufferSources into a deliberately silent
// player — no live media, so the idle suspend would kill every scheduled tone.
let _syncToneHold = false;
export function setSyncToneHold(on) {
  _syncToneHold = on === true;
  if (_syncToneHold) resumeAudioCtx();
}

export function scheduleAudioCtxIdleSuspend(delayMs = FADE_OUT_MS + 150) {
  // Android's cached MMAP output can fail on stop/start: short pauses keep the context running.
  if (_audioOutputRecovery?.keepOutputRunning) return;
  if (!_audioCtx || _audioCtx.state !== "running") return;
  if (_audioCtxSuspendTimer) clearTimeout(_audioCtxSuspendTimer);
  _audioCtxSuspendTimer = setTimeout(() => {
    _audioCtxSuspendTimer = null;
    if (!_audioCtx || _audioCtx.state !== "running") return;
    if (_hasLiveMedia() || _syncToneHold) return;
    _audioCtx.suspend().catch(() => {});
  }, delayMs);
}

export function refreshAudioRouting() {
  _lastRoutingState = null;
  updateAudioRouting();
}

export function restartAudioOutput(reason) {
  if (usesNativeAudioOutput()) return;
  void _audioOutputRecovery?.restart?.(reason);
}

export function isAudioOutputRecovering() {
  return _audioOutputRecovery?.isRecovering() || false;
}

export function getAudioCtxState() {
  return _audioCtx ? _audioCtx.state : null;
}

export function setActiveVisualizer(style) {
  _visualizerStyle = style;

  let target = visualizers[style] || visualizers[style + '-visualizer'];
  // In Overlap mode, check both players so the visualizer does not fade out during crossfade
  const isActuallyPlaying = (!audioA.paused) || (audioB && !audioB.paused) || _externalPlaying();
  // During track switch old element is paused but new one hasn't started yet:
  // without isSwitchingTrack() this window kills RAF and freezes the visualizer
  const isPlaying = isActuallyPlaying || !state.lastKnownPaused || isSwitchingTrack();
  const nativeAudioBypass = usesNativeAudioOutput() && !_fakeAnalyser && !_externalAnalyser;
  const holdsOnPause = _visHoldsOnPause(target);
  const canRunVisualizer = !!target && (isPlaying || holdsOnPause) && document.visibilityState === "visible" && !_isVisBlocked && !nativeAudioBypass && _hasSpectrumData();

  // A visualizer that draws objects rather than a glow asks not to be dimmed and
  // screen-blended (Grand Piano). Works for both the direct instance and the
  // offscreen proxy, which carries the flag across.
  const _visIsOpaque = (v) => v?.opaque === true || v?.constructor?.opaque === true;

  // 1. Canvas visibility control (CSS)
  const isOverlay = (target && target.constructor && target.constructor.type === 'overlay') ||
                    (target && target.type === 'overlay') ||
                    style === 'overlay';

  if (!canRunVisualizer || style === 'off' || (!target && style !== 'waves')) {
    if (_visCanvas) _visCanvas.classList.remove('is-active', 'is-hold');
    if (_overlayCanvas) {
      _overlayCanvas.classList.remove('is-active');
      _overlayCanvas.hidden = true;
    }
  } else if (isOverlay) {
    if (_visCanvas) _visCanvas.classList.remove('is-active');
    if (_overlayCanvas) {
      _overlayCanvas.hidden = false;
      _overlayCanvas.classList.add('is-active');
      _overlayCanvas.classList.toggle('is-opaque', _visIsOpaque(target));
    }
  } else {
    if (_visCanvas) {
      _visCanvas.classList.add('is-active');
      _visCanvas.classList.toggle('is-opaque', _visIsOpaque(target));
      _visCanvas.classList.toggle('is-hold', holdsOnPause);
    }
    if (_overlayCanvas) {
      _overlayCanvas.classList.remove('is-active');
      _overlayCanvas.hidden = true;
    }
  }

  // 2. Plugin runtime control (JS)
  _syncVisualizerRuntimeFlags();
  // A hold target that is already active keeps its picture: on the main-thread
  // path the other bar visualizers share its canvas and their stop() wipes it,
  // and the startup grace then leaves it blank for the next 700 ms.
  const keepOthersQuiet = holdsOnPause && canRunVisualizer && target === _activeVisualizer;
  for (const key in visualizers) {
    const vis = visualizers[key];
    if (vis === target && typeof vis.render === 'function') {
      _activeVisualizer = vis;
      vis.isActive = canRunVisualizer;
      if (!canRunVisualizer && typeof vis.stop === 'function') {
        vis.stop();
      }
    } else {
      if (keepOthersQuiet) {
        // already stopped when this target took over
      } else if (typeof vis.dispose === 'function') {
        vis.dispose();
      } else if (typeof vis.stop === 'function') {
        vis.stop();
      }
      vis.isActive = false;
    }
  }

  if (canRunVisualizer && isOverlay && _overlayCanvas) {
    _overlayCanvas.hidden = false;
    _overlayCanvas.classList.add('is-active');
  }

  if (style === 'off' || !target) {
    if (style === 'off') _activeVisualizer = null;
    const isActuallyPlaying = (!audioA.paused) || (audioB && !audioB.paused) || _externalPlaying();
    if (!isActuallyPlaying && state.pauseFadeTime === 0) stopRaf();
    else startRaf();
  } else if (!canRunVisualizer) {
    stopRaf();
  } else {
    startRaf();
    resizeCanvases();
  }

  updateAudioRouting();
}

export function applyActiveVisualizerStyle() {
  const stored = Settings.get("sf_visualizer_style") || "off";
  setActiveVisualizer(stored);
}

// Ensures the visualizer module is loaded before applying — fixes race where
// applyActiveVisualizerStyle is called before the async import resolves.
export function applyVisualizerWhenReady() {
  const style = Settings.get("sf_visualizer_style") || "off";
  if (style === "off" || _getIsVisBlocked()) return;
  if (visualizers[style] || visualizers[style + "-visualizer"]) {
    applyActiveVisualizerStyle();
    startRaf();
    return;
  }
  loadVisualizerByStyle(style, false).then(() => {
    applyActiveVisualizerStyle();
    startRaf();
  });
}

export function stopActiveVisualizer() {
  if (_activeVisualizer && typeof _activeVisualizer.stop === "function") {
    _activeVisualizer.stop();
  }
}

export function startActiveVisualizer() {
  applyActiveVisualizerStyle();
}

export function clearVisualizerCanvasActive() {
  const cvs = document.getElementById("playerVisualizer");
  if (cvs) cvs.classList.remove("is-active");
}

// ---------- RAF / Progress ----------

export function getDur() {
  const mel = getActiveMedia();
  const md = state.currentTrack && state.currentTrack.duration;
  const mdOk = typeof md === "number" && isFinite(md) && md > 0;
  if (strategyFor(state.currentTrack) && mdOk) return md;
  // A stream restarted at `mediaTimeOffset` only carries what follows it, so
  // the element's own numbers are the remainder of the track, not its length.
  const offset = state.mediaTimeOffset || 0;
  if (isFinite(mel.duration) && mel.duration > 0) {
    // Chunked streams report buffered end as duration — metadata wins when far shorter
    const full = offset + mel.duration;
    if (mdOk && full < md - 10) return md;
    return full;
  }
  if (mdOk) return md;
  try {
    const r = mel.seekable;
    if (r && r.length > 0) {
      const e = r.end(r.length - 1);
      if (isFinite(e) && e > 0) return offset + e;
    }
  } catch {}
  return 0;
}



function getSourceNodeForElement(mediaEl) {
  if (!_audioCtx || !mediaEl) return null;
  if (usesNativeAudioOutput(mediaEl)) return null;
  let source = _sourceNodes.get(mediaEl);
  if (!source) {
    // The PCM player hands over its own output instead of an element to wrap.
    source = mediaEl === pcmFacade ? pcmOutputNode(_audioCtx) : _audioCtx.createMediaElementSource(mediaEl);
    _sourceNodes.set(mediaEl, source);
    // Connect to the mixer that sums signals for the analyser
    if (_mixerGainNode) {
      source.connect(_mixerGainNode);
    }
  }
  return source;
}

function getSourceNodeForActiveMedia() {
  try {
    return getSourceNodeForElement(getActiveMedia() || audio);
  } catch (err) {
    console.warn("[Player] MediaElementSource init failed:", err);
    return _sourceNodes.get(audio) || null;
  }
}

let _rafSyncEl = null;
let _rafSyncCur = -1;

export function rafSync() {
  const mel = getActiveMedia();
  const offset = state.mediaTimeOffset || 0;
  const now = performance.now();
  const cur = offset + (mel.currentTime || 0);
  const dur = getDur();

  // If waiting for seek (pendingSeekPct), do not reset rafT until media moves.
  if (state.pendingSeekPct !== null) {
    const pendingTarget = Number.isFinite(state.pendingSeekSeconds)
      ? state.pendingSeekSeconds
      : (dur > 0 ? dur * state.pendingSeekPct : null);
    const tolerance = state.videoMode && strategyFor(state.currentTrack) ? 0.75 : 0.35;
    // Nothing is loaded yet (restored on pause, slow source): the wait has not begun.
    if (state.pendingRestart || (mel.readyState ?? 4) < 1) state.pendingSeekStartedAt = now;
    const seekAge = now - (state.pendingSeekStartedAt || state.rafTs || now);
    if (Number.isFinite(pendingTarget) && Math.abs(cur - pendingTarget) <= tolerance) {
      state.pendingSeekPct = null;
      state.pendingSeekKey = null;
      state.pendingSeekSeconds = null;
      state.pendingSeekStartedAt = 0;
    } else if (Number.isFinite(pendingTarget) && seekAge < 2500) {
      state.rafT = pendingTarget;
      state.rafTs = now;
      state.rafDur = dur;
      return;
    } else {
      state.pendingSeekPct = null;
      state.pendingSeekKey = null;
      state.pendingSeekSeconds = null;
      state.pendingSeekStartedAt = 0;
    }
  }

  // A large output buffer moves currentTime in ~170 ms steps; between steps it is
  // stale, so only a fresh value may correct the synthetic clock.
  if (!mel.paused && state.rafT > 0 && mel === _rafSyncEl && cur === _rafSyncCur) return;
  _rafSyncEl = mel;
  _rafSyncCur = cur;

  const currentSynthetic = state.rafT + (now - state.rafTs) / 1000 * (mel.playbackRate || 1);
  const diff = Math.abs(currentSynthetic - cur);
  if (!mel.paused && diff < 0.08 && state.rafT > 0) {
    return;
  }

  state.rafTs  = now;
  state.rafT   = cur;
  state.rafDur = dur;
}

function setLowActivityProgress(active) {
  if (_lowActivityProgress === active) return;
  _lowActivityProgress = active;
  progressBar?.classList.toggle("is-low-activity", active);
}

function shouldUpdateProgressHandle(forceHandle = false) {
  if (forceHandle || !_lowActivityProgress) return true;
  if (state.progressDrag) return true;
  return _isProgressHovered || progressBar?.classList.contains("dragging");
}

function applyProgressVisual(pct, { forceHandle = false } = {}) {
  const clampedPct = Math.max(0, Math.min(1, Number(pct) || 0));
  // In normal mode (RAF 60Hz), update threshold is minimal to ensure smooth progress per frame.
  const fillMinDelta = _lowActivityProgress ? 0.0002 : 0.00001;
  setProgressVisual(clampedPct, {
    force: forceHandle,
    updateHandle: shouldUpdateProgressHandle(forceHandle),
    minDelta: fillMinDelta,
  });
}

function getDisplayProgressTime(mel, dur, now, preferSynthetic = false) {
  const offset = state.mediaTimeOffset || 0;
  const realTime = offset + (mel.currentTime || 0);
  const realClamped = Math.min(realTime, dur || Infinity);

  const pendingTarget = Number.isFinite(state.pendingSeekSeconds)
    && state.pendingSeekKey === state.currentTrack?.key
    ? state.pendingSeekSeconds
    : (state.pendingSeekPct !== null && dur > 0 ? dur * state.pendingSeekPct : null);

  if (Number.isFinite(pendingTarget)) {
    return Math.max(0, Math.min(pendingTarget, dur || Infinity));
  }

  if (!preferSynthetic || mel.paused || !state.rafTs || state.rafT <= 0) {
    return realClamped;
  }

  const rate = mel.playbackRate || 1;
  const synthetic = state.rafT + (now - state.rafTs) / 1000 * rate;
  if (!Number.isFinite(synthetic)) return realClamped;

  const clamped = Math.min(Math.max(0, synthetic), dur || Infinity);
  // currentTime updates in larger steps on some sources; synthetic fills intermediate steps without drifting.
  if (Math.abs(clamped - realClamped) <= 0.75 || realClamped === 0) {
    return clamped;
  }
  return realClamped;
}

function updateCurrentTimeText(sec, showMs, smoothTenths = false, playbackRate = 1) {
  if (showMs) {
    const targetTenths = Math.floor((sec * 10) + DISPLAY_TIME_EPSILON);
    let displayTenths = targetTenths;
    const isNormalRate = Math.abs((playbackRate || 1) - 1) < 0.05;
    if (
      smoothTenths &&
      isNormalRate &&
      _lastCurTenths >= 0 &&
      targetTenths > _lastCurTenths + 1 &&
      targetTenths - _lastCurTenths <= 3
    ) {
      displayTenths = _lastCurTenths + 1;
    }
    if (displayTenths !== _lastCurTenths) {
      const curText = formatTime(displayTenths / 10, true);
      if (curText !== _lastCurText) {
        timeCur.textContent = curText;
        _lastCurText = curText;
      }
      _lastCurTenths = displayTenths;
    }
    state.rafDisplaySec = -1;
    return;
  }

  _lastCurTenths = -1;
  const secInt = Math.floor(sec);
  if (secInt !== state.rafDisplaySec) {
    state.rafDisplaySec = secInt;
    const curText = formatTime(secInt, false);
    if (curText !== _lastCurText) {
      timeCur.textContent = curText;
      _lastCurText = curText;
    }
  }
}

export function refreshProgressUI(options = {}) {
  if (_isRemoteMirrorPlaying()) return;
  if (state.progressDrag) return;
  const mel = getActiveMedia();
  const dur = getDur();
  const showMs = _shouldShowMilliseconds();
  
  // Always use synthetic smoothing during playback to avoid stuttering from infrequent currentTime updates.
  const preferSynthetic = !mel.paused;
  let now = options.now || performance.now();
  
  if (preferSynthetic) rafSync();
  const cur = getDisplayProgressTime(mel, dur, now, preferSynthetic);
  const pct = dur ? (cur / dur) : 0;
  
  applyProgressVisual(pct, options);
  updateCurrentTimeText(cur, showMs, preferSynthetic, mel.playbackRate || 1);

  if (dur > 0) {
    const durText = formatTime(dur, false);
    if (durText !== _lastDurText) {
      timeDur.textContent = durText;
      _lastDurText = durText;
    }
  }
}

export function startRaf() {
  if (!_playerVisible()) {
    _cancelFrame();
    _stopPowerSaveTimer();
    return;
  }
  const hasVisualizer = _activeVisualizer && typeof _activeVisualizer.render === "function" && !_isVisBlocked && (!usesNativeAudioOutput() || !!_fakeAnalyser || !!_externalAnalyser) && _hasSpectrumData();
  if (_isProgressBlocked || !hasVisualizer) {
    _cancelFrame();
    setLowActivityProgress(true);
    _startPowerSaveTimer();
    return;
  }
  if (_visHoldsOnPause(_activeVisualizer) && !_anyMediaPlaying()) {
    _holdRenderUntil = performance.now() + HOLD_BURST_MS;
  }
  if (state.rafId) return;
  setLowActivityProgress(false);
  _stopPowerSaveTimer();
  rafSync();
  state.lastProgressTime = 0;
  state.lastRafTime = 0;
  state.rafId = requestAnimationFrame(rafTick);
}

export function renderProgressOnce() {
  rafSync();
  refreshProgressUI({ forceHandle: true });
}

export function stopRaf() {
  _cancelFrame();
  _stopPowerSaveTimer();
  setLowActivityProgress(false);
}

function _startPowerSaveTimer() {
  // Screen off: nobody can see the progress bar, so neither the 30 Hz ticker nor
  // its DOM writes may run. Skipping work inside the tick was not enough — the
  // interval still woke the thread the audio render shares, and timeupdate
  // (4 Hz) called startRaf() right back after every stopRaf(). visibilitychange
  // -> startRaf() (session.js) rearms it and refreshes the bar in one go.
  if (document.visibilityState !== "visible") {
    _stopPowerSaveTimer();
    return;
  }
  // Guard first: on the native path every 1 Hz timeupdate lands here via
  // startRaf(), and painting before the guard forced an extra full repaint per
  // tick on top of the interval. Paint only when actually arming.
  if (_powerSaveProgressTimer) return;
  const media = getActiveMedia();
  if (!media || media.paused) return;
  rafSync();
  refreshProgressUI({ forceHandle: true, now: performance.now() });
  _powerSaveProgressTimer = setInterval(() => {
    const curMedia = getActiveMedia();
    if (!curMedia || curMedia.paused || curMedia.ended) {
      _stopPowerSaveTimer();
      return;
    }
    if (document.visibilityState !== "visible") {
      _stopPowerSaveTimer();
      return;
    }
    refreshProgressUI({ now: performance.now() });
  }, _shouldShowMilliseconds() ? LOW_ACTIVITY_PROGRESS_WITH_MS : LOW_ACTIVITY_PROGRESS_MS);
}

function _stopPowerSaveTimer() {
  if (_powerSaveProgressTimer) {
    clearInterval(_powerSaveProgressTimer);
    _powerSaveProgressTimer = null;
  }
}

function _restartPowerSaveTimer() {
  if (!_powerSaveProgressTimer) return;
  _stopPowerSaveTimer();
  if (!getActiveMedia().paused) _startPowerSaveTimer();
}


// Measured on an Android phone: a frame costs the phone ~1% of a core whatever is in
// it, so asking for one per display refresh and then skipping the drawing
// burned the budget anyway (95% of a core at 60 Hz, 84% at 30, 75% at 15).
// The refresh-rate setting now buys real frames instead of skipped ones.
function _cancelFrame() {
  // No visualizer loop, no free redraws: the bar goes back to plain ticks.
  setProgressMotionSmooth(false);
  if (_rafTimer) { clearTimeout(_rafTimer); _rafTimer = 0; }
  if (state.rafId > 0) cancelAnimationFrame(state.rafId);
  state.rafId = null;
}

// Half a refresh: the frame that follows the timer waits that long on average.
const FRAME_WAIT_MS = 8;

function _armNextFrame(from) {
  const interval = 1000 / _refreshHz;
  // At (or near) the display rate there is nothing to wait for: waiting would
  // only push the frame into the next refresh and cost smoothness.
  if (interval <= 20) {
    state.rafId = requestAnimationFrame(rafTick);
    return;
  }
  // The frame still has to wait for a refresh after the timer, so ask for it
  // one refresh early or the loop lands below the rate that was configured.
  const due = interval - FRAME_WAIT_MS - (performance.now() - from);
  if (due <= 4) {
    state.rafId = requestAnimationFrame(rafTick);
    return;
  }
  // Sentinel: startRaf() checks rafId to avoid arming a second loop.
  state.rafId = -1;
  _rafTimer = setTimeout(() => {
    _rafTimer = 0;
    state.rafId = requestAnimationFrame(rafTick);
  }, due);
}

// Below the display rate the animation would double the screen's redraws, and a
// phone's display runs at 90-144 Hz whatever the setting says: ticks only there.
const SMOOTH_PROGRESS_MIN_HZ = 50;
const _touchScreen = window.matchMedia("(pointer: coarse)");

function rafTick() {
  setProgressMotionSmooth(!_touchScreen.matches && _refreshHz >= SMOOTH_PROGRESS_MIN_HZ);
  const now = performance.now();
  const interval = 1000 / _refreshHz;
  const progressInterval = _progressIntervalMs();
  // While switching tracks updateNowPlaying has reset progress to 0; skip
  // progress writes so the old paused element's time does not overwrite it.
  // The visualizer keeps rendering below - that is why RAF stays alive.
  if (!isSwitchingTrack() && now - state.lastProgressTime >= progressInterval - 2) {
    state.lastProgressTime = now;
    const showMs = _shouldShowMilliseconds();

    // Sync with real media time every 500ms to avoid polling currentTime every frame
    if (now - _lastRafSyncTs >= 500) {
      _lastRafSyncTs = now;
      rafSync();
    }

    const textInterval = showMs
      ? Math.max(1000 / MAX_MILLISECONDS_UI_HZ, progressInterval)
      : progressInterval;
    const updateText = !showMs || (now - _lastProgressTextTs >= textInterval - 2);
    if (updateText) _lastProgressTextTs = now;
    
    refreshProgressUI({ now });
  }

  // Pause fade-out
  if (state.pauseFadeTime > 0) {
    // In Overlap mode, one track may fade out while another starts playing.
    // Check both channels to avoid interrupting visualizers for the active track!
    const isPlaying = (!audioA.paused) || (audioB && !audioB.paused) || _externalPlaying();
    // Protection against false fade-outs: cancel fade-out if audio is actively playing
    if (isPlaying) {
      state.pauseFadeTime = 0;
      document.body.classList.remove("player-fading");
      if (_visCanvas) _visCanvas.style.opacity = "";
      if (_overlayCanvas) _overlayCanvas.style.opacity = "";
    } else {
      const elapsed = now - state.pauseFadeTime;
      if (elapsed > FADE_OUT_MS) {
        state.pauseFadeTime = 0;
        document.body.classList.remove("player-fading");
        if (_visCanvas) { _visCanvas.style.opacity = ""; _visCanvas.classList.remove("is-active"); }
        if (_overlayCanvas) { _overlayCanvas.style.opacity = ""; _overlayCanvas.classList.remove("is-active"); }
        stopActiveVisualizer();
        stopRaf();
        return;
      }
      const opacity = 0.25 * (1 - elapsed / FADE_OUT_MS);
      if (_visCanvas) _visCanvas.style.opacity = opacity;
      if (_overlayCanvas) _overlayCanvas.style.opacity = opacity;
    }
  }

  if (now - state.lastRafTime >= interval - 2) {
    state.lastRafTime = now;
    if (document.visibilityState === "visible" && !_inStartupGrace(now)) {
      const renderAnalyser = _visAnalyser();
      if (_activeVisualizer && typeof _activeVisualizer.render === "function" && renderAnalyser) {
        _activeVisualizer.render(renderAnalyser, _visCtx());
      }
    }
  }

  // Paused with a hold visualizer: the burst is over, the picture stays.
  if (_holdRenderUntil && now >= _holdRenderUntil) {
    _holdRenderUntil = 0;
    if (!_anyMediaPlaying() && state.pauseFadeTime === 0) {
      stopRaf();
      return;
    }
  }

  // Last, and measured from the tick's own start: arming first made the loop
  // alternate "wait" and "immediate" frames and kept the display rate.
  _armNextFrame(now);
}

/*
 * Right after a track starts, the main thread is busy decoding, building the
 * audio graph and laying out the player — and the audio renderer shares that
 * thread. Canvas work on top of it produced the audible hiccup at the start of
 * every track: measured on an Android phone, the worst main-thread stall went from
 * 171 ms with the visualiser to 46 ms without it, and the two >100 ms stalls
 * disappeared. Skipping a few hundred milliseconds of drawing costs nothing
 * visible and removes the glitch. Progress keeps updating throughout.
 */
const VIS_STARTUP_GRACE_MS = 700;
let _playbackStartedAt = 0;

function _inStartupGrace(now) {
  // Only needed while drawing happens here. With the worker doing it, holding the
  // visualizer back just makes it look frozen for most of a second on every track
  // change — the stall it guarded against is gone.
  if (offscreenRenderer()) return false;
  return _playbackStartedAt > 0 && now - _playbackStartedAt < VIS_STARTUP_GRACE_MS;
}

// A seek or a stall resumes the same source and pays no startup stall; only a
// new one does. Android fires "playing" after every seek — arming the grace
// there froze the picture for 700 ms while the sound was already back.
let _graceSrc = "";

for (const el of [audioA, audioB, video]) {
  el?.addEventListener("playing", () => {
    const src = el.currentSrc || "";
    if (src === _graceSrc) return;
    _graceSrc = src;
    _playbackStartedAt = performance.now();
  });
}

export function resetFadeOpacity() {
  state.pauseFadeTime = 0;
  document.body.classList.remove("player-fading");
  if (_visCanvas) _visCanvas.style.opacity = "";
  if (_overlayCanvas) _overlayCanvas.style.opacity = "";
}

// Seek duck: a seek breaks the waveform where the old audio stops and the new
// one starts, and that break is a click in any player that does not hide it.
// The output dips to zero for those few milliseconds and comes back on
// "seeked", so the break lands under silence. Only while playing: paused, the
// fade gain is parked at 0 and must stay there.
// Fades and ducks keep pause/play/seek/track switches click-free; sf_audio_masking="false"
// turns them off to hear raw glitches while hunting them.
function _maskingEnabled() {
  try { return localStorage.getItem("sf_audio_masking") !== "false"; } catch { return true; }
}

function _rampGain(gain, value, now, seconds) {
  gain.cancelScheduledValues(now);
  if (!_maskingEnabled()) { gain.setValueAtTime(value, now); return; }
  gain.setValueAtTime(gain.value, now);
  gain.linearRampToValueAtTime(value, now + seconds);
}

const SEEK_DUCK_OUT_S = 0.004;
const SEEK_DUCK_IN_S = 0.010;
const SEEK_DUCK_RESTORE_MS = 300;
let _seekDucked = false;
let _seekDuckTimer = null;

function _dropSeekDuck() {
  if (_seekDuckTimer) { clearTimeout(_seekDuckTimer); _seekDuckTimer = null; }
  _seekDucked = false;
}

export function duckForSeek() {
  if (usesNativeAudioOutput()) return;
  if (!_fadeGainNode || !_audioCtx || _audioCtx.state !== "running") return;
  const gain = _fadeGainNode.gain;
  if (!_seekDucked && gain.value < 0.5) return;
  _rampGain(gain, 0, _audioCtx.currentTime, SEEK_DUCK_OUT_S);
  _seekDucked = true;
  if (_seekDuckTimer) clearTimeout(_seekDuckTimer);
  // A seek that never reports done must not leave the sound off.
  _seekDuckTimer = setTimeout(restoreAfterSeek, SEEK_DUCK_RESTORE_MS);
}

export function restoreAfterSeek() {
  if (!_seekDucked) return;
  _dropSeekDuck();
  if (!_fadeGainNode || !_audioCtx) return;
  _rampGain(_fadeGainNode.gain, 1, _audioCtx.currentTime, SEEK_DUCK_IN_S);
}

export function applyAudioFadeIn() {
  if (usesNativeAudioOutput()) return;
  if (!_fadeGainNode || !_audioCtx) return;
  _dropSeekDuck();
  _rampGain(_fadeGainNode.gain, 1, _audioCtx.currentTime, FADE_IN_TIME);
}

export function applyAudioFadeOut() {
  if (usesNativeAudioOutput()) return;
  if (!_fadeGainNode || !_audioCtx) return;
  // A pause overrides a duck in flight: the fade must park at 0 and stay.
  _dropSeekDuck();
  _rampGain(_fadeGainNode.gain, 0, _audioCtx.currentTime, FADE_IN_TIME);
}

// A refresh cut the stream mid-waveform: with the page now served from the SW
// cache the old one is torn down within milliseconds, so the cut became an
// audible click. Ramp to zero first; a beforeunload that does not unload (a
// download link) brings the sound back.
const UNLOAD_FADE_S = 0.006;
const UNLOAD_RESTORE_MS = 1000;
let _unloadRestoreTimer = 0;
function _fadeForUnload() {
  if (usesNativeAudioOutput() || !_fadeGainNode || !_audioCtx || _audioCtx.state !== "running") return;
  const gain = _fadeGainNode.gain;
  const before = gain.value;
  if (before < 0.01) return;
  const now = _audioCtx.currentTime;
  gain.cancelScheduledValues(now);
  gain.setValueAtTime(before, now);
  gain.linearRampToValueAtTime(0, now + UNLOAD_FADE_S);
  clearTimeout(_unloadRestoreTimer);
  _unloadRestoreTimer = setTimeout(() => {
    if (_audioCtx && _hasLiveMedia()) _rampGain(gain, before, _audioCtx.currentTime, FADE_IN_TIME);
  }, UNLOAD_RESTORE_MS);
}
window.addEventListener("beforeunload", _fadeForUnload);

export function setAudioVolume(vol) {
  if (usesNativePlayerPath()) {
    window.SonaFlowPlayer?.setVolume(Math.min(1, Math.max(0, Number(vol) || 0)));
    return;
  }
  if (usesNativeAudioOutput()) return;
  if (!_masterGainNode || !_audioCtx) return;
  _masterGainNode.gain.setValueAtTime(vol, _audioCtx.currentTime);
}

export function beginPauseFade() {
  if (_visHoldsOnPause(_activeVisualizer)) {
    _holdRenderUntil = performance.now() + HOLD_BURST_MS;
    return;
  }
  document.body.classList.add("player-fading");
  state.pauseFadeTime = performance.now();
}

export function visualizerHoldsOnPause() {
  return _visHoldsOnPause(_activeVisualizer);
}

// ---------- Equalizer Controls ----------

// A slider drag sends the whole curve on every move; the chain takes it at
// most once per gap, the last one always lands.
const EQ_APPLY_GAP_MS = 30;
let _eqApplyTimer = null;
let _eqAppliedAt = 0;

function _applyEqBandsNow() {
  _eqApplyTimer = null;
  _eqAppliedAt = performance.now();
  if (_chain) applyEqEnabled(_chain, _chainSettings.eqEnabled, _chainSettings.eqBands);
}

export function getEqSampleRate() {
  return _audioCtx?.sampleRate || 48000;
}

/// The curve the sliders describe, { freq: dB }. The chain gets the filter
/// gains whose summed response follows it.
export function setEqBands(target) {
  _chainSettings.eqTarget = { ...(target || {}) };
  _chainSettings.eqBands = solveEqBands(_chainSettings.eqTarget, EQ_FREQUENCIES, getEqSampleRate());
  if (!_chain || _eqApplyTimer) return;
  const wait = EQ_APPLY_GAP_MS - (performance.now() - _eqAppliedAt);
  if (wait <= 0) _applyEqBandsNow();
  else _eqApplyTimer = setTimeout(_applyEqBandsNow, wait);
}

export function setEqPreamp(val) {
  const v = Number.isFinite(val) ? val : 1.0;
  _chainSettings.preamp = v;
  if (_chain) applyPreamp(_chain, v);
  _updateChainBypass();
}

/// The power of the whole equalizer: the sliders and the parametric bands.
export function setEqEnabled(enabled) {
  _chainSettings.eqEnabled = enabled;
  _chainSettings.peqEnabled = enabled;
  _chainSettings.peqBands = normalizeBands(_chainSettings.peqBands);
  let target = {};
  try { target = JSON.parse(Settings.get("sf_eq_bands") || "{}") || {}; } catch {}
  _chainSettings.eqTarget = target;
  _chainSettings.eqBands = solveEqBands(target, EQ_FREQUENCIES, getEqSampleRate());
  if (_chain) {
    applyEqEnabled(_chain, enabled, _chainSettings.eqBands);
    applyPeqEnabled(_chain, enabled, _chainSettings.peqBands);
  }
  _updateChainBypass();
}

export function getEqFrequencies() {
  return EQ_FREQUENCIES;
}

// ---------- Auto-preamp ----------

export function setAutoPreamp(enabled) {
  _chainSettings.autoPreamp = enabled === true;
  if (_chain) applyAutoPreamp(_chain, _chainSettings.autoPreamp);
  _updateChainBypass();
}

let _peakProbe = null;

/// What the auto-preamp takes off with the present settings, in dB. Computed
/// here rather than read back from the engine, so the panel never lags it.
export function getAutoPreampDb() {
  if (!_peakProbe) _peakProbe = { ctx: new OfflineAudioContext(1, 1, getEqSampleRate()) };
  _peakProbe.settings = _chainSettings;
  return Math.max(0, eqPeakGainDb(_peakProbe));
}

/// Promise of what the limiter takes off right now, in dB. Zero while nothing
/// plays or the chain is bypassed: the engines keep their last reading then.
export function getLimiterReductionDb() {
  if (!_chain) return Promise.resolve(null);
  const media = getActiveMedia();
  if (!media || media.paused || !chainNeeded(_chainSettings)) return Promise.resolve(0);
  return readLimiterReductionDb(_chain).catch(() => null);
}

// ---------- Voicing ----------

/// "new" or "car" (the chain before 2026-09-07). Applied live, no reload.
export function setVoicing(voicing) {
  _chainSettings.voicing = voicing === "car" ? "car" : "new";
  if (_chain) applyVoicing(_chain, _chainSettings.voicing);
}

window.addEventListener("sf:dsp_voicing_change", (e) => setVoicing(e.detail));

// ---------- Parametric EQ ----------

/// The parametric bands alone, for the headphones' comparison.
export function setPeqEnabled(enabled) {
  _chainSettings.peqEnabled = enabled === true;
  _chainSettings.peqBands = normalizeBands(_chainSettings.peqBands);
  if (_chain) applyPeqEnabled(_chain, _chainSettings.peqEnabled, _chainSettings.peqBands);
  _updateChainBypass();
}

export function setPeqBands(bands) {
  _chainSettings.peqBands = normalizeBands(bands);
  if (_chain) applyPeqEnabled(_chain, _chainSettings.peqEnabled, _chainSettings.peqBands);
  _updateChainBypass();
}

export function setPeqBand(index, band) {
  const list = normalizeBands(_chainSettings.peqBands);
  list[index] = normalizeBand(band);
  _chainSettings.peqBands = list;
  if (_chain) applyPeqBand(_chain, index, list[index]);
  _updateChainBypass();
}

// ---------- FX Controls ----------

export function setFxLoud(enabled) {
  _chainSettings.loudEnabled = enabled;
  if (_chain) applyLoud(_chain, enabled, _chainSettings.loudAmount);
  _updateChainBypass();
}
export function setFxLoudAmount(amount) {
  _chainSettings.loudAmount = amount;
  if (_chain) applyLoud(_chain, _chainSettings.loudEnabled, amount);
}
export function setFxComp(enabled) {
  _chainSettings.compEnabled = enabled;
  if (_chain) applyCompressor(_chain, enabled, _chainSettings.compAmount);
  _updateChainBypass();
}
export function setFxCompAmount(amount) {
  _chainSettings.compAmount = amount;
  if (_chain) applyCompressor(_chain, _chainSettings.compEnabled, amount);
}
export function setFxWide(enabled) {
  _chainSettings.wideEnabled = enabled;
  if (_chain) applyWidener(_chain, enabled, _chainSettings.wideAmount);
  _updateChainBypass();
}
export function setFxWideAmount(amount) {
  _chainSettings.wideAmount = amount;
  if (_chain) applyWidener(_chain, _chainSettings.wideEnabled, amount);
}
export function setFxBass(enabled) {
  _chainSettings.bassEnabled = enabled;
  if (_chain) applyBass(_chain, enabled, _chainSettings.bassAmount);
  _updateChainBypass();
}
export function setFxBassAmount(amount) {
  _chainSettings.bassAmount = amount;
  if (_chain) applyBass(_chain, _chainSettings.bassEnabled, amount);
}
export function setFxMorebass(enabled) {
  _chainSettings.morebassEnabled = enabled;
  if (_chain) applyMoreBass(_chain);
  _updateChainBypass();
}
export function setFxMorebassFreq(v) {
  _chainSettings.morebassFreq = v;
  if (_chain) applyMoreBass(_chain);
}
export function setFxMorebassGain(v) {
  _chainSettings.morebassGain = v;
  if (_chain) applyMoreBass(_chain);
}
export function setFxMorebassVol(v) {
  _chainSettings.morebassVol = v;
  if (_chain) applyMoreBass(_chain);
}
export function setFxCrystal(enabled) {
  _chainSettings.crystalEnabled = enabled;
  if (_chain) applyCrystal(_chain, enabled, _chainSettings.crystalAmount);
  _updateChainBypass();
}
export function setFxCrystalAmount(amount) {
  _chainSettings.crystalAmount = amount;
  if (_chain) applyCrystal(_chain, _chainSettings.crystalEnabled, amount);
}
export function setFxSlowSmooth(enabled) {
  _chainSettings.slowSmoothEnabled = enabled;
  if (_chain) applySlowSmooth(_chain, enabled, _chainSettings.slowSmoothAmount);
  _updateChainBypass();
}
export function setFxSlowSmoothAmount(amount) {
  _chainSettings.slowSmoothAmount = amount;
  if (_chain) applySlowSmooth(_chain, _chainSettings.slowSmoothEnabled, amount);
}
export function setFxWarm(enabled) {
  _chainSettings.warmEnabled = enabled;
  if (_chain) applyWarm(_chain, enabled, _chainSettings.warmAmount);
  _updateChainBypass();
}
export function setFxWarmAmount(amount) {
  _chainSettings.warmAmount = amount;
  if (_chain) applyWarm(_chain, _chainSettings.warmEnabled, amount);
}
export function setFxReverb(enabled) {
  _chainSettings.reverbEnabled = enabled;
  if (_chain) applyReverb(_chain, enabled, _chainSettings.reverbAmount);
  _updateChainBypass();
}
export function setFxReverbAmount(amount) {
  _chainSettings.reverbAmount = amount;
  if (_chain) applyReverb(_chain, _chainSettings.reverbEnabled, amount);
}

// ---------- Global Setting Event Listeners ----------

window.addEventListener("sf:visualizer_style_change", async (e) => {
  await initAudioCtx();
  resumeAudioCtx();
  _visualizerStyle = e.detail;
  await loadVisualizerByStyle(_visualizerStyle, false);
  setActiveVisualizer(_visualizerStyle);
  applyPowerSaveState();
});

// A seek while paused moves the Waveform's playhead: one short burst redraws it.
window.addEventListener("sf:wave_seek", () => {
  if (!_visHoldsOnPause(_activeVisualizer) || document.visibilityState !== "visible") return;
  startRaf();
});

window.addEventListener("sf:ios_visualizer_change", (e) => {
  if (!usesNativeAudioOutput()) return;
  if (e.detail === true) {
    initAudioCtx();
    applyVisualizerWhenReady();
  } else if (_fakeAnalyser) {
    stopActiveVisualizer();
    _fakeAnalyser = null;
    setActiveVisualizer(_visualizerStyle);
  }
});

window.addEventListener("sf:eq_enabled_change", (e) => {
  setEqEnabled(e.detail);
});

window.addEventListener("sf:eq_preamp_change", (e) => {
  const v = parseFloat(e.detail);
  setEqPreamp(isNaN(v) ? 1.0 : v);
});

window.addEventListener("sf:fx_loud_change", (e) => setFxLoud(e.detail === true));
window.addEventListener("sf:fx_loud_amount_change", (e) => setFxLoudAmount(parseFloat(e.detail)));
window.addEventListener("sf:fx_comp_change", (e) => setFxComp(e.detail === true));
window.addEventListener("sf:fx_comp_amount_change", (e) => setFxCompAmount(parseFloat(e.detail)));
window.addEventListener("sf:fx_wide_change", (e) => setFxWide(e.detail === true));
window.addEventListener("sf:fx_wide_amount_change", (e) => setFxWideAmount(parseFloat(e.detail)));
window.addEventListener("sf:fx_bass_change", (e) => setFxBass(e.detail === true));
window.addEventListener("sf:fx_bass_amount_change", (e) => setFxBassAmount(parseFloat(e.detail)));
window.addEventListener("sf:fx_morebass_change", (e) => setFxMorebass(e.detail === true));
window.addEventListener("sf:fx_morebass_freq_change", (e) => setFxMorebassFreq(parseFloat(e.detail)));
window.addEventListener("sf:fx_morebass_gain_change", (e) => setFxMorebassGain(parseFloat(e.detail)));
window.addEventListener("sf:fx_morebass_vol_change", (e) => setFxMorebassVol(parseFloat(e.detail)));
window.addEventListener("sf:fx_crystal_change", (e) => setFxCrystal(e.detail === true));
window.addEventListener("sf:fx_crystal_amount_change", (e) => setFxCrystalAmount(parseFloat(e.detail)));
window.addEventListener("sf:fx_slow_smooth_change", (e) => setFxSlowSmooth(e.detail === true));
window.addEventListener("sf:fx_slow_smooth_amount_change", (e) => setFxSlowSmoothAmount(parseFloat(e.detail)));
window.addEventListener("sf:playback_rate_change", () => {
  _chainSettings.playbackRate = _liveRate();
  if (_chain) applySlowSmooth(_chain, _chainSettings.slowSmoothEnabled, _chainSettings.slowSmoothAmount);
});
window.addEventListener("sf:fx_warm_change", (e) => setFxWarm(e.detail === true));
window.addEventListener("sf:fx_warm_amount_change", (e) => setFxWarmAmount(parseFloat(e.detail)));
window.addEventListener("sf:fx_reverb_change", (e) => setFxReverb(e.detail === true));
window.addEventListener("sf:fx_reverb_amount_change", (e) => setFxReverbAmount(parseFloat(e.detail)));

// Listen for visualizer list refresh requests (from admin panel)
window.addEventListener("sf:refresh_visualizers", () => {
  loadVisualizers(true);
});

window.addEventListener("sf:player_refresh_rate_change", (e) => {
  const hz = parseFloat(e.detail) || 60;
  if (_isVisBlocked) {
    _prevRefreshHz = hz;
  } else {
    _refreshHz = _targetRefreshHz();
    _prevRefreshHz = hz;
  }
});

function applyPowerSaveState() {
  _syncVisualizerRuntimeFlags();
  _isPowerSaveEnabled = Settings.get("sf_power_save") === true;
  _showMillisecondsInPowerSave = Settings.get("sf_ps_milliseconds", false) === true;
  const newVisBlocked = _getIsVisBlocked();
  const newProgBlocked = _getIsProgressBlocked();
  const newAudioBlocked = _getIsAudioBlocked();

  // 1. Progress handling (FPS)
  if (newProgBlocked !== _isProgressBlocked) {
    _isProgressBlocked = newProgBlocked;
    if (_isProgressBlocked) {
      _prevRefreshHz = parseFloat(Settings.get("sf_player_refresh_rate") || "60") || 60;
      _refreshHz = _targetRefreshHz();
      _cancelFrame();
      if (!getActiveMedia().paused) _startPowerSaveTimer();
    } else {
      _refreshHz = _targetRefreshHz();
      _stopPowerSaveTimer();
      if (!getActiveMedia().paused && !state.rafId) {
        rafSync();
        state.rafId = requestAnimationFrame(rafTick);
      }
    }
  }

  // 2. Visualizer handling
  if (newVisBlocked !== _isVisBlocked) {
    _isVisBlocked = newVisBlocked;
    if (_isVisBlocked) {
      stopActiveVisualizer();
      _activeVisualizer = null;
      if (_visCanvas) _visCanvas.classList.remove('is-active');
      if (_overlayCanvas) _overlayCanvas.classList.remove('is-active');
    } else {
      applyActiveVisualizerStyle();
    }
  }

  // 3. Audio handling
  if (newAudioBlocked !== _isAudioBlocked) {
    _isAudioBlocked = newAudioBlocked;
  }

  _refreshHz = _targetRefreshHz();
  _applyAnalyserPerfProfile();
  _restartPowerSaveTimer();
  updateAudioRouting();
}

window.addEventListener("sf:power_save_change", applyPowerSaveState);
window.addEventListener("sf:ps_visualizers_change", applyPowerSaveState);
window.addEventListener("sf:ps_ui_fidelity_change", applyPowerSaveState);
window.addEventListener("sf:ps_milliseconds_change", applyPowerSaveState);
window.addEventListener("sf:ps_audio_analysis_change", applyPowerSaveState);


export function updateAudioRouting() {
  if (!_audioCtx || !_analyser) return;

  const activeMedia = getActiveMedia() || audioA;
  const nativeAudioBypass = usesNativeAudioOutput(activeMedia);

  try {
    // Connect media elements to mixer if source URL exists
    if (audioA && audioA.src && !usesNativeAudioOutput(audioA)) getSourceNodeForElement(audioA);
    if (audioB && audioB.src && !usesNativeAudioOutput(audioB)) getSourceNodeForElement(audioB);
    if (video && video.src) getSourceNodeForElement(video);
    if (usesPcmPlayerPath()) getSourceNodeForElement(pcmFacade);

    if (!nativeAudioBypass && !activeMedia.paused && _ctxAsleep(_audioCtx)) {
      resumeAudioCtx();
    }
  } catch (err) {
    console.warn("Audio routing update failed:", err);
  }
}

window.sf_load_visualizers = () => loadVisualizers(false);
window.sf_refresh_visualizers = () => loadVisualizers(true);
