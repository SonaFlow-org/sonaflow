// Encodes stereo Float32 PCM to WAV (16-bit) or MP3 (lamejs 320kbps).
// Runs off the main thread; reports progress in [0..1].

const PROGRESS_EVERY = 1 << 20; // samples

function clamp16(v) {
  const x = Math.max(-1, Math.min(1, v));
  return x < 0 ? x * 0x8000 : x * 0x7fff;
}

function encodeWav(left, right, sampleRate) {
  const n = left.length;
  const dataBytes = n * 4; // 2ch × 16-bit
  const buf = new ArrayBuffer(44 + dataBytes);
  const dv = new DataView(buf);
  const wstr = (o, s) => { for (let i = 0; i < s.length; i++) dv.setUint8(o + i, s.charCodeAt(i)); };
  wstr(0, "RIFF");
  dv.setUint32(4, 36 + dataBytes, true);
  wstr(8, "WAVE");
  wstr(12, "fmt ");
  dv.setUint32(16, 16, true);
  dv.setUint16(20, 1, true);        // PCM
  dv.setUint16(22, 2, true);        // stereo
  dv.setUint32(24, sampleRate, true);
  dv.setUint32(28, sampleRate * 4, true);
  dv.setUint16(32, 4, true);
  dv.setUint16(34, 16, true);
  wstr(36, "data");
  dv.setUint32(40, dataBytes, true);
  let o = 44;
  for (let i = 0; i < n; i++) {
    dv.setInt16(o, clamp16(left[i]), true);
    dv.setInt16(o + 2, clamp16(right[i]), true);
    o += 4;
    if ((i & (PROGRESS_EVERY - 1)) === 0) self.postMessage({ type: "progress", value: i / n });
  }
  return new Blob([buf], { type: "audio/wav" });
}

function encodeMp3(left, right, sampleRate) {
  if (typeof lamejs === "undefined") {
    importScripts("/static/js/vendor/lame.min.js");
  }
  const enc = new lamejs.Mp3Encoder(2, sampleRate, 320);
  const n = left.length;
  const BLOCK = 1152;
  const l16 = new Int16Array(BLOCK);
  const r16 = new Int16Array(BLOCK);
  const parts = [];
  for (let i = 0; i < n; i += BLOCK) {
    const m = Math.min(BLOCK, n - i);
    for (let j = 0; j < m; j++) {
      l16[j] = clamp16(left[i + j]);
      r16[j] = clamp16(right[i + j]);
    }
    const chunk = enc.encodeBuffer(l16.subarray(0, m), r16.subarray(0, m));
    if (chunk.length) parts.push(new Uint8Array(chunk));
    if ((i / BLOCK) % 200 === 0) self.postMessage({ type: "progress", value: i / n });
  }
  const tail = enc.flush();
  if (tail.length) parts.push(new Uint8Array(tail));
  return new Blob(parts, { type: "audio/mpeg" });
}

self.onmessage = (e) => {
  const msg = e.data || {};
  if (msg.type !== "encode") return;
  try {
    const left = new Float32Array(msg.left);
    const right = new Float32Array(msg.right);
    const blob = msg.format === "mp3"
      ? encodeMp3(left, right, msg.sampleRate)
      : encodeWav(left, right, msg.sampleRate);
    self.postMessage({ type: "done", blob });
  } catch (err) {
    self.postMessage({ type: "error", message: String(err && err.message || err) });
  }
};
