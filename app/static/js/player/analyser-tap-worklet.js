// Passive tap for timed-analyser.js: forwards every rendered sample, stamped with
// its context frame, so the page can analyse what is audible now even when Chrome
// renders a large buffer in one burst. Output stays silent.
const BATCH = 1024;

class AnalyserTap extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buf = new Float32Array(BATCH);
    this.n = 0;
    this.start = 0;
    this.active = true;
    this.port.onmessage = (e) => { this.active = e.data.active !== false; this.n = 0; };
  }

  process(inputs) {
    if (!this.active) return true;
    const input = inputs[0];
    if (this.n === 0) this.start = currentFrame;
    const b = this.buf;
    const n = this.n;
    const len = input && input[0] ? input[0].length : 128;
    if (!input || input.length === 0) {
      b.fill(0, n, n + len);
    } else if (input.length === 1) {
      b.set(input[0], n);
    } else {
      const l = input[0];
      const r = input[1];
      for (let i = 0; i < len; i++) b[n + i] = (l[i] + r[i]) * 0.5;
    }
    this.n += len;
    if (this.n >= BATCH) {
      this.port.postMessage({ frame: this.start, samples: b }, [b.buffer]);
      this.buf = new Float32Array(BATCH);
      this.n = 0;
    }
    return true;
  }
}

registerProcessor("sf-analyser-tap", AnalyserTap);
