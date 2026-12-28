// Offline spectrum computation for the iOS FakeAnalyser path.
// Input: mono PCM. Output: byte frequency frames matching AnalyserNode
// (Blackman window, |X|/N, baked smoothing, dB -> byte with -85/-30 range).

const FFT_SIZE = 2048;
const BINS = FFT_SIZE / 2;
const FPS = 30;
const CHUNK_FRAMES = 150;
// AnalyserNode smooths at render rate (~60Hz) with tau=0.8; at 30fps the
// per-frame equivalent decay is 0.8^2.
const SMOOTHING = 0.64;
const MIN_DB = -85;
const MAX_DB = -30;

const _cancelled = new Set();
let _win = null, _rev = null, _cos = null, _sin = null;

function _initTables() {
  if (_win) return;
  _win = new Float32Array(FFT_SIZE);
  for (let n = 0; n < FFT_SIZE; n++) {
    const a = (2 * Math.PI * n) / FFT_SIZE;
    _win[n] = 0.42 - 0.5 * Math.cos(a) + 0.08 * Math.cos(2 * a);
  }
  _rev = new Uint16Array(FFT_SIZE);
  const bits = Math.log2(FFT_SIZE);
  for (let i = 0; i < FFT_SIZE; i++) {
    let r = 0;
    for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b);
    _rev[i] = r;
  }
  _cos = new Float32Array(FFT_SIZE / 2);
  _sin = new Float32Array(FFT_SIZE / 2);
  for (let i = 0; i < FFT_SIZE / 2; i++) {
    const a = (-2 * Math.PI * i) / FFT_SIZE;
    _cos[i] = Math.cos(a);
    _sin[i] = Math.sin(a);
  }
}

// In-place iterative radix-2 FFT over re/im (length FFT_SIZE)
function _fft(re, im) {
  for (let i = 0; i < FFT_SIZE; i++) {
    const j = _rev[i];
    if (j > i) {
      let t = re[i]; re[i] = re[j]; re[j] = t;
      t = im[i]; im[i] = im[j]; im[j] = t;
    }
  }
  for (let size = 2; size <= FFT_SIZE; size <<= 1) {
    const half = size >> 1;
    const step = FFT_SIZE / size;
    for (let start = 0; start < FFT_SIZE; start += size) {
      for (let k = 0; k < half; k++) {
        const tw = k * step;
        const c = _cos[tw], s = _sin[tw];
        const i = start + k, j = i + half;
        const tre = re[j] * c - im[j] * s;
        const tim = re[j] * s + im[j] * c;
        re[j] = re[i] - tre;
        im[j] = im[i] - tim;
        re[i] += tre;
        im[i] += tim;
      }
    }
  }
}

function _dbToByte(db) {
  const v = Math.round((255 * (db - MIN_DB)) / (MAX_DB - MIN_DB));
  return v < 0 ? 0 : v > 255 ? 255 : v;
}

async function _runJob(jobId, pcm, sampleRate) {
  _initTables();
  const hop = sampleRate / FPS;
  const numFrames = Math.max(1, Math.ceil(pcm.length / hop));
  const re = new Float32Array(FFT_SIZE);
  const im = new Float32Array(FFT_SIZE);
  const smooth = new Float32Array(BINS);

  for (let start = 0; start < numFrames; start += CHUNK_FRAMES) {
    if (_cancelled.has(jobId)) { _cancelled.delete(jobId); return; }
    const end = Math.min(start + CHUNK_FRAMES, numFrames);
    const bytes = new Uint8Array((end - start) * BINS);

    for (let f = start; f < end; f++) {
      const off = Math.floor(f * hop);
      for (let n = 0; n < FFT_SIZE; n++) {
        const idx = off + n;
        re[n] = idx < pcm.length ? pcm[idx] * _win[n] : 0;
        im[n] = 0;
      }
      _fft(re, im);
      const out = bytes.subarray((f - start) * BINS, (f - start + 1) * BINS);
      for (let k = 0; k < BINS; k++) {
        const mag = Math.sqrt(re[k] * re[k] + im[k] * im[k]) / FFT_SIZE;
        const s = SMOOTHING * smooth[k] + (1 - SMOOTHING) * mag;
        smooth[k] = s;
        out[k] = _dbToByte(20 * Math.log10(Math.max(s, 1e-12)));
      }
    }

    postMessage({ type: "frames", jobId, startFrame: start, bytes }, [bytes.buffer]);
    // yield so cancel messages can interleave with long jobs
    await new Promise((r) => setTimeout(r, 0));
  }
  postMessage({ type: "done", jobId });
}

onmessage = (e) => {
  const msg = e.data || {};
  if (msg.type === "cancel") {
    _cancelled.add(msg.jobId);
    return;
  }
  if (msg.type === "job") {
    const pcm = new Float32Array(msg.pcm);
    _runJob(msg.jobId, pcm, msg.sampleRate).catch((err) => {
      postMessage({ type: "error", jobId: msg.jobId, message: String(err?.message || err) });
    });
  }
};
