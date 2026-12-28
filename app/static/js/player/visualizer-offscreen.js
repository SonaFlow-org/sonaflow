/**
 * Main-thread side of the offscreen visualizer.
 *
 * Owns one worker and both canvases. The bridge keeps driving the clock from rAF
 * and still reads the analyser here (that part is cheap); only the drawing moves
 * off the main thread, which is where the cost was.
 *
 * Every visualizer in the menu is represented by a proxy — the bridge's model is
 * "a dictionary of instances, the active one has render()" — but the proxies all
 * talk to this single renderer. Constructing a real visualizer per menu entry is
 * exactly what cannot be done here: a canvas is transferable once.
 */

let renderer = null;

export function initOffscreen(mainCanvas, overlayCanvas, analyser) {
  if (renderer) return renderer;
  if (typeof OffscreenCanvas === "undefined" || typeof Worker === "undefined") return null;
  if (typeof mainCanvas?.transferControlToOffscreen !== "function") return null;
  try {
    renderer = new OffscreenRenderer(mainCanvas, overlayCanvas, analyser);
    return renderer;
  } catch (error) {
    console.warn("[visualizer] offscreen unavailable, drawing on the main thread:", error?.message || error);
    renderer = null;
    return null;
  }
}

export function offscreenRenderer() {
  return renderer && !renderer.failed ? renderer : null;
}

class OffscreenRenderer {
  constructor(mainCanvas, overlayCanvas, analyser) {
    this.failed = false;
    this.analyser = analyser;
    this.canvases = { main: mainCanvas, overlay: overlayCanvas };
    this._freq = new Uint8Array(analyser?.frequencyBinCount || 1024);
    this._wanted = null;
    // One frame in flight at a time: when the worker falls behind, frames are
    // dropped here instead of piling up in its message queue.
    this._pending = false;
    this._pendingSince = 0;
    this._sentPeaks = undefined;

    const main = mainCanvas.transferControlToOffscreen();
    const overlay = overlayCanvas?.transferControlToOffscreen?.() ?? null;
    mainCanvas.dataset.sfOffscreen = "1";
    if (overlayCanvas) overlayCanvas.dataset.sfOffscreen = "1";

    this.worker = new Worker("/static/js/player/visualizer-worker.js", { type: "module" });
    this.worker.onmessage = (event) => {
      const type = event.data?.type;
      if (type === "frameDone") {
        this._pending = false;
      } else if (type === "error") {
        console.warn("[visualizer] worker:", event.data.message);
        this._pending = false;
        this._loaded = null;
      }
    };
    this.worker.onerror = (event) => {
      console.warn("[visualizer] worker crashed:", event.message);
      this.failed = true;
    };

    const transfer = overlay ? [main, overlay] : [main];
    this.worker.postMessage(
      {
        type: "init",
        main,
        overlay,
        fftSize: analyser?.fftSize ?? 2048,
        frequencyBinCount: analyser?.frequencyBinCount ?? 1024,
        sampleRate: analyser?.context?.sampleRate ?? 48000,
        dpr: Math.min(globalThis.devicePixelRatio || 1, 2),
        width: mainCanvas.width,
        height: mainCanvas.height,
        powerSave: globalThis.__SF_PS_VISUALIZERS__ ?? localStorage.getItem("sf_ps_visualizers") === "true",
      },
      transfer,
    );
  }

  owns(canvas) {
    return canvas === this.canvases.main || canvas === this.canvases.overlay;
  }

  /** Switches the worker to another visualizer module; a no-op if unchanged. */
  select(file, target) {
    if (this.failed) return;
    const url = new URL(`/static/js/visualizers/${file}`, location.origin).href;
    if (this._wanted === url) return;
    this._wanted = url;
    this._pending = false;
    this.worker.postMessage({ type: "load", url, target });
  }

  frame() {
    if (this.failed || !this._wanted || !this.analyser) return;
    const now = performance.now();
    // A lost frameDone (worker reloading a module) must not freeze the picture.
    if (this._pending && now - this._pendingSince < 500) return;
    this._pending = true;
    this._pendingSince = now;
    this.analyser.getByteFrequencyData(this._freq);
    // Copied, not transferred: the buffer is reused each frame, and a couple of
    // kilobytes per frame is far cheaper than drawing here.
    const message = {
      type: "frame",
      freq: this._freq,
      currentTime: this.analyser.context?.currentTime ?? 0,
    };
    // Track waveform for the Waveform visualizer (player/waveform.js owns it):
    // position every frame, the peaks only when the track changes.
    const wave = globalThis.__SF_WAVE__;
    if (wave) {
      message.pct = wave.pct;
      message.x0 = wave.x0;
      message.x1 = wave.x1;
      if (wave.peaks !== this._sentPeaks) {
        this._sentPeaks = wave.peaks;
        message.waveKey = wave.key;
        message.wavePeaks = wave.peaks;
        message.waveChanged = true;
      }
    }
    this.worker.postMessage(message);
  }

  resize(target, width, height, cssWidth, cssHeight) {
    if (this.failed) return;
    this.worker.postMessage({ type: "resize", target, width, height, cssWidth, cssHeight });
  }

  setPowerSave(value) {
    if (this.failed) return;
    this.worker.postMessage({ type: "powerSave", value });
  }

  stop() {
    if (this.failed || !this._wanted) return;
    this._wanted = null;
    this._pending = false;
    this.worker.postMessage({ type: "stop" });
  }

  /** Stops only if this file is the one running: the bridge calls stop() on
   *  every non-target entry, which used to kill the active instance and force
   *  a reload on each track start. */
  stopIf(file) {
    const url = new URL(`/static/js/visualizers/${file}`, location.origin).href;
    if (this._wanted === url) this.stop();
  }

  /** Re-points at a live analyser once the audio graph exists. */
  setAnalyser(analyser) {
    if (!analyser || analyser === this.analyser) return;
    this.analyser = analyser;
    this._freq = new Uint8Array(analyser.frequencyBinCount);
  }
}

/**
 * Menu entry that renders through the shared worker. Mirrors just enough of a
 * visualizer for the bridge: label, type, render(), stop().
 */
export function makeOffscreenProxy(file, label, type, opaque = false, holdOnPause = false) {
  return {
    _sf_label: label,
    _sf_file: file,
    type,
    opaque,
    holdOnPause,
    isActive: false,
    canvas: null,
    render() {
      const active = offscreenRenderer();
      if (!active) return;
      active.select(file, type === "overlay" ? "overlay" : "main");
      active.frame();
    },
    stop() {
      offscreenRenderer()?.stopIf(file);
    },
  };
}
