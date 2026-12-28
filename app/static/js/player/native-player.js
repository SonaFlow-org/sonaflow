/**
 * Native playback path for the Android APK (window.SonaFlowPlayer).
 *
 * The shell's Media3 player produces the sound; this module gives the rest of
 * the app a media-element-shaped facade over it, so media.js, the progress UI
 * and sf-native.js keep working against their usual surface. The page stays
 * the playlist brain: it decides what to load, the native side reports
 * position/state/ended back through window.__sfNativePlayerEvent.
 *
 * Engine selection: sf_dsp_engine (same per-device key as the wasm/webaudio
 * choice, storage-sync.js). "native" runs the Rust chain, "native-dry" runs the
 * same player with the chain switched off, and only an explicit "webaudio"
 * sends the sound back into the page.
 */

import { Settings } from "../modules/storage-sync.js";

const ENGINE_KEY = "sf_dsp_engine";
export const ENGINE_NATIVE_DRY = "native-dry";

// available() is a bridge round trip and constant per page load: ask once.
let _shellPlayer;

function shellPlayer() {
  if (_shellPlayer !== undefined) return _shellPlayer;
  const p = typeof window !== "undefined" ? window.SonaFlowPlayer : null;
  try {
    _shellPlayer = p && p.available() ? p : null;
  } catch {
    _shellPlayer = null;
  }
  return _shellPlayer;
}

export function nativePlayerAvailable() {
  return shellPlayer() !== null;
}

/**
 * True when playback should go through the shell's Media3 player. On an APK
 * everything except an explicit "webaudio" means native: "wasm" is the same
 * Rust chain in its best host, and no choice at all is the shell's default.
 * Read-time mapping only — a stored value is never rewritten, so the
 * storage-snapshot restore on boot cannot race it.
 */
export function usesNativePlayerPath() {
  if (!nativePlayerAvailable()) return false;
  let value = null;
  try { value = Settings.get(ENGINE_KEY, null); } catch {}
  return value !== "webaudio";
}

// The shell freezes the WebView with the screen off, but only while this player is
// the one making the sound — on the WebAudio path a frozen page is a stopped song.
// Told once at import: the setting cannot change without a reload anyway.
try { shellPlayer()?.setNativePathActive(usesNativePlayerPath()); } catch {}

/** Native player, chain switched off: the cheap path for listening without effects. */
export function nativeChainDisabled() {
  let value = null;
  try { value = Settings.get(ENGINE_KEY, null); } catch {}
  return value === ENGINE_NATIVE_DRY;
}

/**
 * A media-element-shaped facade over the native player. Only the surface the
 * player code actually consumes is implemented (media.js handlers, rafSync,
 * getDur, sf-native.js snapshot).
 */
export class NativeMediaFacade extends EventTarget {
  /**
   * backend: getter for the player behind the facade (the shell's, or pcm-player.js).
   * clockWaitsForPlay: the clock runs only after the backend reports "play" — a
   * backend that downloads the whole track first would otherwise creep forward.
   */
  constructor(backend = shellPlayer, tagName = "SF-NATIVE-AUDIO", { clockWaitsForPlay = false } = {}) {
    super();
    this._backend = backend;
    this._clockWaitsForPlay = clockWaitsForPlay;
    this._clockRunning = false;
    this._pos = 0;
    this._ts = 0;
    this._playing = false;
    this._dur = NaN;
    this._rate = 1.0;
    this._volume = 1.0;
    this._muted = false;
    this._src = "";
    this._ended = false;
    this._preservesPitch = true;
    this.error = null;
    this.tagName = tagName;
  }

  // ---------- element surface ----------

  get currentTime() {
    if (!this._playing || (this._clockWaitsForPlay && !this._clockRunning)) return this._pos;
    return this._pos + ((performance.now() - this._ts) / 1000) * this._rate;
  }

  set currentTime(value) {
    const target = Math.max(0, Number(value) || 0);
    this._pos = target;
    this._ts = performance.now();
    this._backend()?.seek(target);
  }

  get duration() { return this._dur; }
  get paused() { return !this._playing; }
  get ended() { return this._ended; }
  get seeking() { return false; }

  get playbackRate() { return this._rate; }
  set playbackRate(value) {
    const rate = Number(value) > 0 ? Number(value) : 1.0;
    if (rate === this._rate) return;
    this._syncBaseNow();
    this._rate = rate;
    this._backend()?.setRate(rate, !this._preservesPitch);
  }

  get preservesPitch() { return this._preservesPitch; }
  set preservesPitch(value) {
    const next = value !== false;
    if (next === this._preservesPitch) return;
    this._preservesPitch = next;
    this._backend()?.setRate(this._rate, !this._preservesPitch);
  }

  get volume() { return this._volume; }
  set volume(value) {
    this._volume = Math.min(1, Math.max(0, Number(value) || 0));
    this._backend()?.setVolume(this._muted ? 0 : this._volume);
  }

  get muted() { return this._muted; }
  set muted(value) {
    this._muted = value === true;
    this._backend()?.setVolume(this._muted ? 0 : this._volume);
  }

  get src() { return this._src; }
  set src(value) {
    if (!value) {
      this._unload();
      return;
    }
    // Assigning src alone mirrors the element contract: load happens explicitly
    // through loadTrack (media.js native branch) or play().
    this._src = String(value);
  }

  get currentSrc() { return this._src; }
  get readyState() { return Number.isFinite(this._dur) ? 4 : 0; }
  get networkState() { return this._src ? 2 : 0; }

  get seekable() {
    const dur = this._dur;
    return Number.isFinite(dur) && dur > 0
      ? { length: 1, start: () => 0, end: () => dur }
      : { length: 0, start: () => 0, end: () => 0 };
  }

  get buffered() { return { length: 0, start: () => 0, end: () => 0 }; }

  play() {
    const backend = this._backend();
    if (backend?.canStartNow && !backend.canStartNow()) {
      backend.wantPlay = false;
      return Promise.reject(new DOMException("Playback needs a user gesture", "NotAllowedError"));
    }
    // paused must flip synchronously, like the element does.
    if (!this._playing) {
      this._playing = true;
      this._ts = performance.now();
      this._dispatch("play");
    }
    const started = backend?.play();
    if (!started || typeof started.then !== "function") return Promise.resolve();
    // A backend that can refuse (pcm-player.js): refused means paused, like an element.
    return started.catch((err) => {
      this._playing = false;
      this._clockRunning = false;
      throw err;
    });
  }

  pause() {
    if (this._playing) {
      this._playing = false;
      this._pos = this.currentTime;
      this._clockRunning = false;
      this._dispatch("pause");
    }
    this._backend()?.pause();
  }

  load() { /* element-contract no-op: sources load via loadTrack */ }
  removeAttribute(name) { if (name === "src") this._unload(); }
  setAttribute(name, value) { if (name === "src") this.src = value; }
  getAttribute(name) { return name === "src" ? this._src || null : null; }

  // ---------- native-path control ----------

  /** Starts native playback of an absolute URL at a position. */
  loadTrack(url, startSeconds = 0, autoplay = true, id = "") {
    const abs = new URL(url, window.location.origin).href;
    this._src = abs;
    this._id = id;
    this._ended = false;
    this.error = null;
    this._pos = Math.max(0, startSeconds || 0);
    this._ts = performance.now();
    this._clockRunning = false;
    // Stays "paused" until play() or the shell's own play event flips it —
    // marking it playing here would swallow the play event the player waits
    // for to clear its track-switch state.
    this._playing = false;
    this._backend()?.load(abs, id, this._pos, autoplay, this._rate, !this._preservesPitch);
    this._dispatch("loadstart");
  }

  /** Queues the track that plays after this one, for a gapless seam. */
  queueNext(url, id) {
    this._backend()?.setNextTrack(new URL(url, window.location.origin).href, id);
  }

  clearNext() {
    this._backend()?.clearNext();
  }

  _unload() {
    if (!this._src) return;
    this._src = "";
    this._playing = false;
    this._pos = 0;
    this._dur = NaN;
    this._ended = false;
    this._backend()?.stop();
    this._dispatch("emptied");
  }

  _syncBaseNow() {
    this._pos = this.currentTime;
    this._ts = performance.now();
  }

  _base(pos, dur) {
    if (Number.isFinite(pos)) {
      this._pos = pos;
      this._ts = performance.now();
    }
    if (Number.isFinite(dur) && dur > 0 && dur !== this._dur) {
      this._dur = dur;
      this._dispatch("durationchange");
    }
  }

  _dispatch(type) {
    this.dispatchEvent(new Event(type));
  }

  /** Events pushed by the shell (NativePlayer.emitEvent). */
  _onNativeEvent(e) {
    if (!e || typeof e.type !== "string") return;
    switch (e.type) {
      case "ready": {
        const hadDur = Number.isFinite(this._dur);
        this._base(e.pos, e.dur);
        if (!hadDur) this._dispatch("loadedmetadata");
        this._dispatch("canplaythrough");
        break;
      }
      case "play":
        this._ended = false;
        this._base(e.pos);
        this._clockRunning = true;
        if (!this._playing) {
          this._playing = true;
          this._dispatch("play");
        }
        this._dispatch("playing");
        break;
      case "pause":
        this._base(e.pos);
        this._clockRunning = false;
        if (this._playing) {
          this._playing = false;
          this._dispatch("pause");
        }
        break;
      case "time":
        this._base(e.pos, e.dur);
        this._dispatch("timeupdate");
        break;
      case "seeked":
        this._base(e.pos);
        this._dispatch("seeked");
        break;
      case "transition": {
        // The queued track took over inside the player: no gap, no reload, and
        // no ended/play pair. The duration belongs to the new track — carrying
        // the old one over would leave the progress bar lying until the next
        // position report.
        this._id = e.id || "";
        this._ended = false;
        this._pos = Number.isFinite(e.pos) ? e.pos : 0;
        this._ts = performance.now();
        this._dur = Number.isFinite(e.dur) && e.dur > 0 ? e.dur : NaN;
        this._playing = true;
        this._clockRunning = true;
        const event = new Event("sf:native-transition");
        event.trackId = this._id;
        this.dispatchEvent(event);
        this._dispatch("durationchange");
        break;
      }
      case "ended":
        this._playing = false;
        this._clockRunning = false;
        this._ended = true;
        if (Number.isFinite(this._dur)) this._pos = this._dur;
        this._dispatch("ended");
        break;
      case "waiting":
        if (this._clockWaitsForPlay) this._syncBaseNow();
        this._clockRunning = false;
        // Media3 buffers after a paused seek too; an element fires "waiting" only
        // while playing, and nothing paused would ever clear the spinner it raises.
        if (this._playing) this._dispatch("waiting");
        break;
      case "error":
        // MEDIA_ERR_NETWORK keeps media.js on its retry path instead of
        // burning the track as unplayable.
        this.error = { code: e.code === "decode" ? 3 : 2, message: String(e.code || "native") };
        this._playing = false;
        this._clockRunning = false;
        this._dispatch("error");
        break;
      default:
        break;
    }
  }
}

export const nativeFacade = new NativeMediaFacade();

// The shell pushes events here; sf-native.js subscribes on the ready signal.
if (typeof window !== "undefined") {
  window.__sfNativePlayerEvent = (e) => nativeFacade._onNativeEvent(e);
  window.__sfNativeMediaFacade = nativeFacade;
  try { window.dispatchEvent(new Event("sf:native-facade-ready")); } catch {}
}

/**
 * Analyser-shaped source fed by native spectrum frames (pull model: rafTick
 * asks, we fetch the newest frame from the bridge — visibility gating for
 * free, no traffic while the screen is off).
 */
/**
 * AnalyserNode's default. Chrome runs its FFT at read time, so the browser
 * smooths once per drawn frame — which is what makes the bars glide instead of
 * stepping. The native engine emits raw frames and the same smoothing happens
 * here, per read, so this path looks like the Web Audio one.
 */
const SMOOTHING = 0.8;
const SILENCE_AFTER_MS = 120;

class NativeSpectrumSource {
  constructor() {
    this.fftSize = 2048;
    this.frequencyBinCount = 1024;
    this.smoothingTimeConstant = SMOOTHING;
    this.minDecibels = -85;
    this.maxDecibels = -30;
    this.context = { sampleRate: 48000, currentTime: 0 };
    this._latest = new Uint8Array(this.frequencyBinCount);
    this._smooth = new Float32Array(this.frequencyBinCount);
    this._out = new Uint8Array(this.frequencyBinCount);
    this._frameAt = 0;
  }

  getByteFrequencyData(target) {
    const player = shellPlayer();
    // Paused, the frames still queued were processed ahead and will never be heard:
    // drop to silence now, as an AnalyserNode does when its element pauses.
    if (nativeFacade.paused) {
      this._frameAt = 0;
    } else if (player) {
      const frame = player.spectrumFrame();
      if (frame && frame.length) {
        const n = Math.min(frame.length, this._latest.length);
        for (let i = 0; i < n; i += 1) this._latest[i] = frame.charCodeAt(i) & 0xff;
        this._frameAt = performance.now();
      }
    }
    // No frames (pause, seek): fade to silence like an AnalyserNode instead of freezing.
    if (performance.now() - this._frameAt > SILENCE_AFTER_MS) this._latest.fill(0);
    const keep = SMOOTHING;
    const take = 1 - keep;
    for (let i = 0; i < this._smooth.length; i += 1) {
      const value = this._smooth[i] * keep + this._latest[i] * take;
      this._smooth[i] = value;
      this._out[i] = value < 0.5 ? 0 : value > 255 ? 255 : value;
    }
    this.context.currentTime = performance.now() / 1000;
    target.set(this._out.subarray(0, Math.min(target.length, this._out.length)));
  }

  // For a second reader: every full read smooths once more and would speed up the visualizer.
  readShared(target) {
    if (performance.now() / 1000 - this.context.currentTime > 0.05) this.getByteFrequencyData(target);
    else target.set(this._out.subarray(0, Math.min(target.length, this._out.length)));
  }

  getByteTimeDomainData(target) {
    target.fill(128);
  }
}

let _spectrumSource = null;

export function nativeSpectrumSource() {
  if (!_spectrumSource) _spectrumSource = new NativeSpectrumSource();
  return _spectrumSource;
}
