/**
 * Draws the active visualizer on a worker thread.
 *
 * Canvas work is what stalls the main thread at track start — profiling on a
 * phone put `render` and its fillRect/gradient calls at the top of self time, and
 * disabling the visualizer took the worst stall from 171 ms to 46 ms. The audio
 * renderer shares that thread, so those stalls are what a listener hears.
 *
 * One worker for the whole app. Both canvases (the bar strip and the overlay) are
 * transferred once at startup; switching visualizer is a message, not a new
 * worker — a canvas can only be transferred once, and a worker per visualizer was
 * what broke the menu the first time round.
 *
 * The visualizer modules are reused unchanged: they get the OffscreenCanvas as
 * their canvas, an analyser stand-in fed from the main thread, and small
 * document/window/localStorage shims for the few that reach for them.
 */

const canvases = { main: null, overlay: null };
let instance = null;
let currentUrl = null;
let freqData = new Uint8Array(0);
let analyser = null;

/** Enough of the AnalyserNode surface for the bundled visualizers. */
function makeAnalyser({ fftSize, frequencyBinCount, sampleRate }) {
  freqData = new Uint8Array(frequencyBinCount);
  return {
    fftSize,
    frequencyBinCount,
    context: { sampleRate, currentTime: 0 },
    getByteFrequencyData(target) {
      target.set(freqData.subarray(0, Math.min(target.length, freqData.length)));
    },
  };
}

function installShims({ width, height, dpr, powerSave }) {
  globalThis.__SF_PS_VISUALIZERS__ = powerSave;
  // Track waveform mirror of player/waveform.js, fed by the frame messages.
  globalThis.__SF_WAVE__ = { key: null, peaks: null, pct: 0, x0: 0, x1: 1 };

  if (typeof globalThis.document === "undefined") {
    globalThis.document = {
      // Visualizers allocate offscreen buffers this way; OffscreenCanvas is the
      // worker-side equivalent with the same 2d context.
      createElement: (tag) =>
        tag === "canvas"
          ? new OffscreenCanvas(1, 1)
          : { style: {}, appendChild() {}, addEventListener() {} },
      documentElement: { style: {} },
      addEventListener() {},
      removeEventListener() {},
    };
  }
  if (typeof globalThis.window === "undefined") globalThis.window = globalThis;
  globalThis.window.devicePixelRatio = dpr;
  globalThis.window.innerWidth = width;
  globalThis.window.innerHeight = height;
  if (typeof globalThis.window.addEventListener !== "function") {
    globalThis.window.addEventListener = () => {};
    globalThis.window.removeEventListener = () => {};
  }
  if (typeof globalThis.localStorage === "undefined") {
    globalThis.localStorage = {
      getItem: (key) => (key === "sf_ps_visualizers" ? String(!!globalThis.__SF_PS_VISUALIZERS__) : null),
      setItem() {},
      removeItem() {},
    };
  }
}

// The page fades a stopped canvas out over .4s (player.css); wiping it after that
// keeps the last picture from flashing back when playback resumes.
const CLEAR_AFTER_STOP_MS = 450;
let clearTimer = 0;

function clearCanvases() {
  clearTimeout(clearTimer);
  clearTimer = 0;
  // Re-assigning the width wipes the bitmap for any context type and creates none.
  for (const canvas of Object.values(canvases)) {
    if (canvas) canvas.width = canvas.width;
  }
}

function disposeInstance() {
  try {
    instance?.stop?.();
    instance?.dispose?.();
  } catch {}
  instance = null;
  currentUrl = null;
}

/// The modules are written against a DOM canvas and some of them read style or
/// hidden on it; an OffscreenCanvas has neither, and the read throws before the
/// first frame. A plain object is the whole fix — nothing here is on screen, and
/// the main thread owns visibility and blending anyway.
function shimCanvas(canvas) {
  if (canvas && !canvas.style) {
    try { canvas.style = {}; } catch { /* not extensible: nothing to do */ }
  }
  if (canvas && canvas.hidden === undefined) {
    try { canvas.hidden = false; } catch { /* as above */ }
  }
  return canvas;
}

async function load({ url, target }) {
  if (url === currentUrl && instance) return;
  disposeInstance();
  clearCanvases();
  const canvas = shimCanvas(canvases[target] ?? canvases.main);
  if (!canvas) throw new Error(`no canvas for ${target}`);

  const module = await import(url);
  const VisClass = Object.values(module).find((v) => typeof v === "function");
  if (!VisClass) throw new Error(`no visualizer class in ${url}`);

  instance = new VisClass(canvas, analyser, analyser.context);
  instance.start?.();
  currentUrl = url;
  postMessage({ type: "loaded", url });
}

onmessage = async (event) => {
  const message = event.data;
  try {
    switch (message.type) {
      case "init":
        canvases.main = message.main ?? null;
        canvases.overlay = message.overlay ?? null;
        installShims(message);
        analyser = makeAnalyser(message);
        postMessage({ type: "ready" });
        break;

      case "load":
        await load(message);
        break;

      case "frame":
        if (message.waveChanged) {
          globalThis.__SF_WAVE__ = { key: message.waveKey ?? null, peaks: message.wavePeaks ?? null, pct: message.pct || 0, x0: message.x0 ?? 0, x1: message.x1 ?? 1 };
        } else if (globalThis.__SF_WAVE__) {
          const wv = globalThis.__SF_WAVE__;
          wv.pct = message.pct || 0;
          wv.x0 = message.x0 ?? 0;
          wv.x1 = message.x1 ?? 1;
        }
        if (!instance) { postMessage({ type: "frameDone" }); return; }
        freqData.set(message.freq.subarray(0, Math.min(message.freq.length, freqData.length)));
        analyser.context.currentTime = message.currentTime;
        instance.render();
        postMessage({ type: "frameDone" });
        break;

      case "resize": {
        const canvas = canvases[message.target] ?? canvases.main;
        if (!canvas) return;
        globalThis.window.innerWidth = message.cssWidth;
        globalThis.window.innerHeight = message.cssHeight;
        // Same size: assigning width/height would still wipe the bitmap, and a
        // paused still picture (holdOnPause) has no frame coming to paint it back.
        if (canvas.width === message.width && canvas.height === message.height) return;
        canvas.width = message.width;
        canvas.height = message.height;
        instance?.resize?.(message.width, message.height);
        if (instance?.constructor?.holdOnPause === true) instance.render();
        break;
      }

      case "powerSave":
        globalThis.__SF_PS_VISUALIZERS__ = message.value;
        break;

      case "stop":
        disposeInstance();
        clearTimeout(clearTimer);
        clearTimer = setTimeout(clearCanvases, CLEAR_AFTER_STOP_MS);
        break;

      default:
        break;
    }
  } catch (error) {
    // A broken visualizer must not take playback with it: report once and go
    // quiet. The page keeps playing, just without the animation.
    postMessage({ type: "error", message: String(error?.message ?? error) });
    disposeInstance();
  }
};
