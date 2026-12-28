// AnalyserNode stand-in that analyses the samples audible right now.
// With a large output buffer Chrome renders it in one burst, so the native
// analyser updates once per buffer and sees only its last fftSize samples.
// Here a worklet tap streams every sample with its frame; each read picks the
// window ending at the output timestamp. Same math as Chrome's RealtimeAnalyser.
// Falls back to the native node until the tap delivers, or if it cannot load.

const TAP_URL = "/static/js/player/analyser-tap-worklet.js";
const RING = 1 << 17;
const MASK = RING - 1;
const REUSE_MS = 4;

function diag(msg) {
  try {
    const v = localStorage.getItem("sf_diag");
    if (v === "on" || v === "full") console.warn(`[DIAG] ${msg}`);
  } catch {}
}

const _fftCache = new Map();

function fftTables(n) {
  let t = _fftCache.get(n);
  if (t) return t;
  const bits = Math.log2(n);
  const rev = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    let r = 0;
    for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b);
    rev[i] = r;
  }
  const cos = new Float64Array(n / 2);
  const sin = new Float64Array(n / 2);
  for (let i = 0; i < n / 2; i++) {
    cos[i] = Math.cos((2 * Math.PI * i) / n);
    sin[i] = -Math.sin((2 * Math.PI * i) / n);
  }
  // Blackman, alpha 0.16, as in the Web Audio spec
  const win = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const x = (2 * Math.PI * i) / n;
    win[i] = 0.42 - 0.5 * Math.cos(x) + 0.08 * Math.cos(2 * x);
  }
  t = { rev, cos, sin, win, re: new Float64Array(n), im: new Float64Array(n) };
  _fftCache.set(n, t);
  return t;
}

function fft(re, im, t, n) {
  for (let i = 0; i < n; i++) {
    const j = t.rev[i];
    if (j > i) {
      const a = re[i]; re[i] = re[j]; re[j] = a;
      const b = im[i]; im[i] = im[j]; im[j] = b;
    }
  }
  for (let size = 2; size <= n; size <<= 1) {
    const half = size >> 1;
    const step = n / size;
    for (let start = 0; start < n; start += size) {
      for (let k = 0; k < half; k++) {
        const c = t.cos[k * step];
        const s = t.sin[k * step];
        const i = start + k;
        const j = i + half;
        const xr = re[j] * c - im[j] * s;
        const xi = re[j] * s + im[j] * c;
        re[j] = re[i] - xr; im[j] = im[i] - xi;
        re[i] += xr; im[i] += xi;
      }
    }
  }
}

export function createTimedAnalyser(ctx, node) {
  const ring = new Float32Array(RING);
  let endFrame = 0;
  let ready = false;
  let lastAt = -1;
  let lastEnd = -1;
  let smoothed = null;
  let smoothedSize = 0;
  const timeBuf = { size: 0, data: null };

  function outputEndFrame() {
    let t = 0;
    const ts = ctx.getOutputTimestamp?.();
    if (ts && ts.contextTime > 0 && ts.performanceTime > 0) {
      t = ts.contextTime + (performance.now() - ts.performanceTime) / 1000;
    } else {
      t = ctx.currentTime - (ctx.baseLatency || 0) - (ctx.outputLatency || 0);
    }
    const n = node.fftSize;
    const f = Math.floor(t * ctx.sampleRate);
    return Math.max(endFrame - RING + n, Math.min(endFrame, f));
  }

  function latestWindow(n) {
    if (timeBuf.size !== n) {
      timeBuf.size = n;
      timeBuf.data = new Float32Array(n);
    }
    const end = outputEndFrame();
    const out = timeBuf.data;
    for (let i = 0; i < n; i++) out[i] = ring[(end - n + i) & MASK];
    return { out, end };
  }

  // Recomputed at most once per frame so several readers do not double-smooth.
  function analyse() {
    const now = performance.now();
    const n = node.fftSize;
    if (smoothedSize !== n) {
      smoothedSize = n;
      smoothed = new Float32Array(n / 2);
      lastEnd = -1;
    }
    if (now - lastAt < REUSE_MS) return smoothed;
    lastAt = now;
    const { out, end } = latestWindow(n);
    if (end === lastEnd) return smoothed;
    lastEnd = end;
    const t = fftTables(n);
    const re = t.re;
    const im = t.im;
    for (let i = 0; i < n; i++) { re[i] = out[i] * t.win[i]; im[i] = 0; }
    fft(re, im, t, n);
    const k = Math.max(0, Math.min(1, node.smoothingTimeConstant));
    const scale = 1 / n;
    for (let i = 0; i < n / 2; i++) {
      const mag = Math.hypot(re[i], im[i]) * scale;
      const v = k * smoothed[i] + (1 - k) * mag;
      smoothed[i] = Number.isFinite(v) ? v : 0;
    }
    return smoothed;
  }

  const facade = {
    get context() { return node.context; },
    get fftSize() { return node.fftSize; },
    set fftSize(v) { node.fftSize = v; },
    get frequencyBinCount() { return node.frequencyBinCount; },
    get smoothingTimeConstant() { return node.smoothingTimeConstant; },
    set smoothingTimeConstant(v) { node.smoothingTimeConstant = v; },
    get minDecibels() { return node.minDecibels; },
    set minDecibels(v) { node.minDecibels = v; },
    get maxDecibels() { return node.maxDecibels; },
    set maxDecibels(v) { node.maxDecibels = v; },

    getFloatFrequencyData(target) {
      if (!ready) return node.getFloatFrequencyData(target);
      const mag = analyse();
      const len = Math.min(target.length, mag.length);
      for (let i = 0; i < len; i++) target[i] = 20 * Math.log10(mag[i]);
    },

    getByteFrequencyData(target) {
      if (!ready) return node.getByteFrequencyData(target);
      const mag = analyse();
      const min = node.minDecibels;
      const range = node.maxDecibels - min;
      const len = Math.min(target.length, mag.length);
      for (let i = 0; i < len; i++) {
        const db = 20 * Math.log10(mag[i]);
        const v = (255 * (db - min)) / range;
        target[i] = v > 255 ? 255 : (v > 0 ? v : 0);
      }
    },

    getFloatTimeDomainData(target) {
      if (!ready) return node.getFloatTimeDomainData(target);
      const { out } = latestWindow(node.fftSize);
      target.set(out.subarray(0, Math.min(target.length, out.length)));
    },

    getByteTimeDomainData(target) {
      if (!ready) return node.getByteTimeDomainData(target);
      const { out } = latestWindow(node.fftSize);
      const len = Math.min(target.length, out.length);
      for (let i = 0; i < len; i++) {
        const v = 128 * (out[i] + 1);
        target[i] = v > 255 ? 255 : (v > 0 ? v : 0);
      }
    },
  };

  (async () => {
    try {
      await ctx.audioWorklet.addModule(TAP_URL);
      const tap = new AudioWorkletNode(ctx, "sf-analyser-tap", {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [1],
      });
      tap.port.onmessage = (e) => {
        const { frame, samples } = e.data;
        for (let i = 0; i < samples.length; i++) ring[(frame + i) & MASK] = samples[i];
        endFrame = frame + samples.length;
        ready = true;
      };
      node.connect(tap);
      tap.connect(ctx.destination);
      // Nothing draws while hidden; do not wake the page ~47 times a second for it
      const syncActive = () => tap.port.postMessage({ active: document.visibilityState === "visible" });
      document.addEventListener("visibilitychange", syncActive);
      syncActive();
      diag(`timed analyser armed (base=${((ctx.baseLatency || 0) * 1000).toFixed(1)}ms)`);
    } catch (err) {
      diag(`timed analyser unavailable, native analyser stays: ${err?.message || err}`);
    }
  })();

  return facade;
}
