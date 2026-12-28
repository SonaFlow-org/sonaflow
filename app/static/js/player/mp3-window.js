// MP3 seeking without decoding from the start: where a time sits in the file
// (Xing TOC or constant bitrate) and where a separately decoded window lines up
// with another decode of the same samples.

const BITRATES_V1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const BITRATES_V2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
const RATES_V1 = [44100, 48000, 32000];

function id3Size(b) {
  if (b.length < 10 || b[0] !== 0x49 || b[1] !== 0x44 || b[2] !== 0x33) return 0;
  const size = ((b[6] & 0x7f) << 21) | ((b[7] & 0x7f) << 14) | ((b[8] & 0x7f) << 7) | (b[9] & 0x7f);
  return 10 + size + (b[5] & 0x10 ? 10 : 0);
}

function frameAt(b, i) {
  if (i + 4 > b.length || b[i] !== 0xff || (b[i + 1] & 0xe0) !== 0xe0) return null;
  const ver = (b[i + 1] >> 3) & 3;
  const layer = (b[i + 1] >> 1) & 3;
  const bi = b[i + 2] >> 4;
  const si = (b[i + 2] >> 2) & 3;
  if (ver === 1 || layer !== 1 || bi === 0 || bi === 15 || si === 3) return null;
  const v1 = ver === 3;
  const kbps = (v1 ? BITRATES_V1 : BITRATES_V2)[bi];
  const sr = RATES_V1[si] / (v1 ? 1 : ver === 2 ? 2 : 4);
  const mono = (b[i + 3] >> 6) === 3;
  return { kbps, sr, spf: v1 ? 1152 : 576, side: v1 ? (mono ? 17 : 32) : (mono ? 9 : 17) };
}

function bitrateVaries(b, i) {
  const first = frameAt(b, i);
  for (let k = 0; k < 40 && first; k += 1) {
    const n = frameLength(b, i);
    if (!n) return false;
    i += n;
    const f = frameAt(b, i);
    if (!f) return false;
    if (f.kbps !== first.kbps) return true;
  }
  return false;
}

function frameLength(b, i) {
  const f = frameAt(b, i);
  if (!f) return 0;
  const pad = (b[i + 2] >> 1) & 1;
  return Math.floor(((f.spf / 8) * f.kbps * 1000) / f.sr) + pad;
}

// The first frame boundary in bytes cut out of a stream: a header whose next
// frame starts where its length says (a lone 0xFFE pattern inside audio data is not).
export function syncOffset(b) {
  for (let i = 0; i + 4 < b.length && i < 64 * 1024; i += 1) {
    const n = frameLength(b, i);
    if (n > 0 && frameLength(b, i + n) > 0) return i;
  }
  return -1;
}

// The stream layout from the file's first bytes; null when they do not reach the
// first frame yet or it is not MPEG layer III.
// base: where b starts in the file (bytes read after a big ID3 tag).
export function parseMp3Head(b, size, base = 0) {
  const tag = base ? 0 : id3Size(b);
  let i = tag;
  const stop = Math.min(b.length - 4, tag + 8192);
  while (i < stop && !frameAt(b, i)) i += 1;
  const f = frameAt(b, i);
  if (!f || i + 4 + f.side + 120 > b.length) return null;
  const x = i + 4 + f.side;
  const tagName = String.fromCharCode(b[x], b[x + 1], b[x + 2], b[x + 3]);
  let frames = 0;
  let toc = null;
  let streamBytes = size - base - i;
  if (tagName === "Xing" || tagName === "Info") {
    const flags = (b[x + 4] << 24) | (b[x + 5] << 16) | (b[x + 6] << 8) | b[x + 7];
    let p = x + 8;
    const u32 = () => { const v = ((b[p] << 24) >>> 0) + (b[p + 1] << 16) + (b[p + 2] << 8) + b[p + 3]; p += 4; return v; };
    if (flags & 1) frames = u32();
    if (flags & 2) { const n = u32(); if (n > 0 && n <= size - base - i) streamBytes = n; }
    if ((flags & 4) && tagName === "Xing") toc = b.slice(p, p + 100);
  }
  const duration = frames ? (frames * f.spf) / f.sr : (streamBytes * 8) / (f.kbps * 1000);
  if (!(duration > 0)) return null;
  // No Xing TOC and the bitrate changes between frames: a time cannot be mapped to
  // a byte. The server's remux writes the header such a file lacks.
  const vbrNoToc = !toc && bitrateVaries(b, i);
  // exact: the frame count is in the header, so the length is the encoder's, not
  // a guess from the file size (off by seconds on a long set with trailing data).
  // The header frame may have a bitrate of its own: the next one is the audio's.
  const kbps = (frameAt(b, i + frameLength(b, i)) || f).kbps;
  return { dataStart: base + i, streamBytes, duration, toc, cbr: !toc, vbrNoToc, exact: frames > 0, kbps };
}

// Byte where time t starts.
export function byteAt(head, t) {
  const pct = Math.min(99.999, Math.max(0, (t / head.duration) * 100));
  if (!head.toc) return Math.floor(head.dataStart + (pct / 100) * head.streamBytes);
  const k = Math.floor(pct);
  const a = head.toc[k];
  const z = k < 99 ? head.toc[k + 1] : 256;
  return Math.floor(head.dataStart + ((a + (z - a) * (pct - k)) / 256) * head.streamBytes);
}

// How far an estimate of where a window starts can be off.
export function windowSlack(head) {
  if (head.cut) return 0.03;
  return head.cbr ? 0.5 : 3;
}

function decimate(sig, from, n, step) {
  const out = new Float32Array(Math.max(0, Math.floor(n / step)));
  for (let k = 0; k < out.length; k += 1) {
    let s = 0;
    const o = from + k * step;
    for (let j = 0; j < step; j += 1) s += sig[o + j] || 0;
    out[k] = s;
  }
  return out;
}

function score(sig, at, ref) {
  let xy = 0, xx = 0, yy = 0;
  for (let j = 0; j < ref.length; j += 1) {
    const x = sig[at + j] || 0;
    const y = ref[j];
    xy += x * y; xx += x * x; yy += y * y;
  }
  return xx > 0 && yy > 0 ? xy / Math.sqrt(xx * yy) : 0;
}

// Where ref (samples expected at frame "at" of sig) really is: the lag in frames,
// or null when the match is not clear (silence, a different decode).
export function alignLag(sig, ref, at, radius) {
  const STEP = 8;
  const lo = Math.max(0, at - radius);
  const hi = Math.min(sig.length - ref.length, at + radius);
  if (hi <= lo) return null;
  const refD = decimate(ref, 0, ref.length, STEP);
  const sigD = decimate(sig, lo, hi - lo + ref.length, STEP);
  let best = -1, bestK = 0;
  for (let k = 0; k + refD.length <= sigD.length; k += 1) {
    const s = score(sigD, k, refD);
    if (s > best) { best = s; bestK = k; }
  }
  const coarse = lo + bestK * STEP;
  let fine = -1, fineAt = coarse;
  for (let p = Math.max(lo, coarse - 2 * STEP); p <= Math.min(hi, coarse + 2 * STEP); p += 1) {
    const s = score(sig, p, ref);
    if (s > fine) { fine = s; fineAt = p; }
  }
  return fine > 0.95 ? fineAt - at : null;
}
