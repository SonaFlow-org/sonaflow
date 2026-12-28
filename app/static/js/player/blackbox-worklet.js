// DIAG only: keeps the last SECONDS of two graph points in a ring, entirely on
// the audio thread (no messages while recording). Input 0 = what the media
// elements feed in, input 1 = what leaves the graph. "dump" returns the ring as
// interleaved 16-bit frames [in L, in R, out L, out R], oldest first.
const SECONDS = 90;
const CH = 4;

class Blackbox extends AudioWorkletProcessor {
  constructor() {
    super();
    this.frames = Math.round(SECONDS * sampleRate);
    this.ring = new Int16Array(this.frames * CH);
    this.pos = 0;
    this.filled = 0;
    this.port.onmessage = (e) => { if (e.data === "dump") this.dump(); };
  }

  dump() {
    const n = this.filled;
    const out = new Int16Array(n * CH);
    const start = (this.pos - n + this.frames) % this.frames;
    const first = Math.min(n, this.frames - start);
    out.set(this.ring.subarray(start * CH, (start + first) * CH), 0);
    if (first < n) out.set(this.ring.subarray(0, (n - first) * CH), first * CH);
    this.port.postMessage({ pcm: out, frames: n, endFrame: currentFrame, sampleRate }, [out.buffer]);
  }

  process(inputs) {
    const a = inputs[0];
    const b = inputs[1];
    const len = (a && a[0] && a[0].length) || (b && b[0] && b[0].length) || 128;
    const ring = this.ring;
    let pos = this.pos;
    for (let i = 0; i < len; i++) {
      const o = pos * CH;
      ring[o] = pcm(a, 0, i);
      ring[o + 1] = pcm(a, 1, i);
      ring[o + 2] = pcm(b, 0, i);
      ring[o + 3] = pcm(b, 1, i);
      pos = pos + 1 === this.frames ? 0 : pos + 1;
    }
    this.pos = pos;
    this.filled = Math.min(this.frames, this.filled + len);
    return true;
  }
}

function pcm(input, ch, i) {
  const data = input && (input[ch] || input[0]);
  if (!data) return 0;
  const v = data[i];
  return v >= 1 ? 32767 : (v <= -1 ? -32768 : Math.round(v * 32767));
}

registerProcessor("sf-blackbox", Blackbox);
