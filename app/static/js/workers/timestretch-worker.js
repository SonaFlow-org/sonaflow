// Pitch-preserving time-stretch via vendored soundtouchjs (WSOLA).
// tempo > 1 = faster/shorter, tempo < 1 = slower/longer; pitch unchanged —
// matches HTMLMediaElement playbackRate with preservesPitch=true.

importScripts("/static/js/vendor/soundtouch.js");

const BUF_FRAMES = 4096;

self.onmessage = (e) => {
  const msg = e.data || {};
  if (msg.type !== "stretch") return;
  try {
    const left = new Float32Array(msg.left);
    const right = new Float32Array(msg.right);
    const tempo = Number(msg.tempo) || 1;
    const n = left.length;

    const st = new self.soundtouch.SoundTouch();
    st.tempo = tempo;
    st.pitch = 1;

    // SimpleFilter never flushes: fillOutputBuffer stops once the input FIFO
    // holds < 16384 frames, dropping the tail. Feed virtual silence past the
    // end and trim the output to the exact expected length instead.
    const PAD = 32768;
    const virt = n + PAD;
    let pos = 0;
    const source = {
      extract(target, numFrames, position) {
        const p = position !== undefined ? position : pos;
        const m = Math.max(0, Math.min(numFrames, virt - p));
        for (let i = 0; i < m; i++) {
          const idx = p + i;
          target[i * 2] = idx < n ? left[idx] : 0;
          target[i * 2 + 1] = idx < n ? right[idx] : 0;
        }
        pos = p + m;
        return m;
      },
    };

    const filter = new self.soundtouch.SimpleFilter(source, st);
    const buf = new Float32Array(BUF_FRAMES * 2);
    const parts = [];
    const expected = Math.max(1, Math.ceil(n / tempo));
    let total = 0;
    let extracted;
    let iter = 0;
    while (total < expected && (extracted = filter.extract(buf, BUF_FRAMES)) > 0) {
      parts.push(buf.slice(0, extracted * 2));
      total += extracted;
      if ((++iter & 31) === 0) self.postMessage({ type: "progress", value: Math.min(1, total / expected) });
    }

    const outLen = Math.min(total, expected);
    const outL = new Float32Array(outLen);
    const outR = new Float32Array(outLen);
    let off = 0;
    for (const part of parts) {
      const frames = part.length / 2;
      const m = Math.min(frames, outLen - off);
      for (let i = 0; i < m; i++) {
        outL[off + i] = part[i * 2];
        outR[off + i] = part[i * 2 + 1];
      }
      off += m;
      if (off >= outLen) break;
    }
    self.postMessage(
      { type: "done", left: outL.buffer, right: outR.buffer, length: outLen },
      [outL.buffer, outR.buffer]
    );
  } catch (err) {
    self.postMessage({ type: "error", message: String(err && err.message || err) });
  }
};
