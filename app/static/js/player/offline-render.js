// Offline export pipeline: assemble kept segments into an edit master,
// apply playback speed (tape = source playbackRate; pitch-preserve = worker
// time-stretch), run the shared EQ/FX chain in an OfflineAudioContext and
// encode in a worker. Fully client-side; cancel by abandoning the context
// (never resume a suspended OfflineAudioContext — that is the only way to
// stop startRendering()).

import { buildProcessingChain, chainNeeded } from "./audio-graph.js";

const EDGE_FADE_SEC = 0.005;
const CHECKPOINT_SEC = 5;

export class RenderCancelled extends Error {
  constructor() { super("cancelled"); this.cancelled = true; }
}

function _throwIfCancelled(shouldCancel) {
  if (shouldCancel?.()) throw new RenderCancelled();
}

// segments: [{buffer: AudioBuffer, start, end}] (samples, uniform sampleRate)
function _assemble(segments, sampleRate, onProgress, shouldCancel) {
  const fadeN = Math.round(EDGE_FADE_SEC * sampleRate);
  const total = segments.reduce((s, g) => s + (g.end - g.start), 0);
  const outL = new Float32Array(total);
  const outR = new Float32Array(total);
  let off = 0;
  for (let gi = 0; gi < segments.length; gi++) {
    _throwIfCancelled(shouldCancel);
    const g = segments[gi];
    const chL = g.buffer.getChannelData(0);
    const chR = g.buffer.numberOfChannels > 1 ? g.buffer.getChannelData(1) : chL;
    const n = g.end - g.start;
    const fade = Math.min(fadeN, Math.floor(n / 3));
    for (let i = 0; i < n; i++) {
      let k = 1;
      if (i < fade) k = i / fade;
      else if (i >= n - fade) k = (n - 1 - i) / fade;
      outL[off + i] = chL[g.start + i] * k;
      outR[off + i] = chR[g.start + i] * k;
    }
    off += n;
    onProgress?.((gi + 1) / segments.length);
  }
  return { left: outL, right: outR, length: total };
}

async function _timestretch(master, sampleRate, rate, onProgress, shouldCancel) {
  return await new Promise((resolve, reject) => {
    const w = new Worker("/static/js/workers/timestretch-worker.js");
    const watchdog = setInterval(() => {
      if (shouldCancel?.()) {
        clearInterval(watchdog);
        w.terminate();
        reject(new RenderCancelled());
      }
    }, 250);
    const cleanup = () => { clearInterval(watchdog); w.terminate(); };
    w.onmessage = (e) => {
      const msg = e.data || {};
      if (msg.type === "progress") onProgress?.(msg.value);
      else if (msg.type === "done") {
        cleanup();
        resolve({ left: new Float32Array(msg.left), right: new Float32Array(msg.right), length: msg.length });
      } else if (msg.type === "error") {
        cleanup();
        reject(new Error(msg.message || "timestretch failed"));
      }
    };
    w.onerror = (err) => { cleanup(); reject(new Error(err?.message || "timestretch worker error")); };
    const left = master.left.buffer;
    const right = master.right.buffer;
    w.postMessage({ type: "stretch", sampleRate, tempo: rate, left, right }, [left, right]);
  });
}

async function _renderChain(master, sampleRate, settings, tapeRate, onProgress, shouldCancel) {
  const outLen = Math.max(1, Math.ceil(master.length / tapeRate));
  const off = new OfflineAudioContext(2, outLen, sampleRate);
  const srcBuf = off.createBuffer(2, master.length, sampleRate);
  srcBuf.copyToChannel(master.left, 0);
  srcBuf.copyToChannel(master.right, 1);
  master.left = master.right = null; // release before render doubles memory

  const src = off.createBufferSource();
  src.buffer = srcBuf;
  src.playbackRate.value = tapeRate;
  if (chainNeeded(settings)) {
    const chain = buildProcessingChain(off, settings);
    src.connect(chain.input);
    chain.output.connect(off.destination);
  } else {
    src.connect(off.destination);
  }
  src.start(0);

  let cancelReject = null;
  const cancelP = new Promise((_, rej) => { cancelReject = rej; });
  const durSec = outLen / sampleRate;
  for (let t = CHECKPOINT_SEC; t < durSec; t += CHECKPOINT_SEC) {
    const at = t;
    off.suspend(at).then(() => {
      if (shouldCancel?.()) {
        cancelReject(new RenderCancelled()); // never resume: context is abandoned
        return;
      }
      onProgress?.(at / durSec);
      off.resume();
    }).catch(() => {});
  }
  const rendered = await Promise.race([off.startRendering(), cancelP]);
  onProgress?.(1);
  return rendered;
}

async function _encode(left, right, sampleRate, format, onProgress, shouldCancel) {
  return await new Promise((resolve, reject) => {
    const w = new Worker("/static/js/workers/encoder-worker.js");
    const watchdog = setInterval(() => {
      if (shouldCancel?.()) {
        clearInterval(watchdog);
        w.terminate();
        reject(new RenderCancelled());
      }
    }, 250);
    const cleanup = () => { clearInterval(watchdog); w.terminate(); };
    w.onmessage = (e) => {
      const msg = e.data || {};
      if (msg.type === "progress") onProgress?.(msg.value);
      else if (msg.type === "done") { cleanup(); resolve(msg.blob); }
      else if (msg.type === "error") { cleanup(); reject(new Error(msg.message || "encode failed")); }
    };
    w.onerror = (err) => { cleanup(); reject(new Error(err?.message || "encoder worker error")); };
    w.postMessage(
      { type: "encode", format, sampleRate, left: left.buffer, right: right.buffer },
      [left.buffer, right.buffer]
    );
  });
}

// ---------- ID3v2.3 tag (MP3 only): title/artist + APIC cover ----------

function _syncsafe(n) {
  return [(n >>> 21) & 0x7f, (n >>> 14) & 0x7f, (n >>> 7) & 0x7f, n & 0x7f];
}

function _ascii(s) {
  const b = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i) & 0xff;
  return b;
}

// UTF-16LE with BOM — the safe v2.3 encoding for non-latin text
function _utf16(s) {
  const b = new Uint8Array(2 + s.length * 2);
  b[0] = 0xff; b[1] = 0xfe;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    b[2 + i * 2] = c & 0xff;
    b[3 + i * 2] = c >> 8;
  }
  return b;
}

function _frame(id, body) {
  const head = new Uint8Array(10);
  head.set(_ascii(id), 0);
  const n = body.length;
  head[4] = (n >>> 24) & 0xff; head[5] = (n >>> 16) & 0xff;
  head[6] = (n >>> 8) & 0xff; head[7] = n & 0xff;
  const out = new Uint8Array(10 + n);
  out.set(head, 0);
  out.set(body, 10);
  return out;
}

function _textFrame(id, text) {
  const enc = _utf16(String(text));
  const body = new Uint8Array(1 + enc.length);
  body[0] = 0x01; // UTF-16
  body.set(enc, 1);
  return _frame(id, body);
}

function _apicFrame(mime, bytes) {
  const mimeB = _ascii(mime);
  const body = new Uint8Array(1 + mimeB.length + 1 + 1 + 1 + bytes.length);
  let o = 0;
  body[o++] = 0x00;            // desc encoding: ISO-8859-1
  body.set(mimeB, o); o += mimeB.length;
  body[o++] = 0x00;            // mime terminator
  body[o++] = 0x03;            // picture type: front cover
  body[o++] = 0x00;            // empty description terminator
  body.set(bytes, o);
  return _frame("APIC", body);
}

const MARK = "SonaFlow.org";

function _buildId3(tags, cover) {
  const frames = [];
  if (tags.title) frames.push(_textFrame("TIT2", tags.title));
  if (tags.artist) frames.push(_textFrame("TPE1", tags.artist));
  if (cover) frames.push(_apicFrame(cover.mime, cover.bytes));
  frames.push(_textFrame("TSSE", MARK), _textFrame("TENC", MARK));
  const total = frames.reduce((s, f) => s + f.length, 0);
  const out = new Uint8Array(10 + total);
  out.set(_ascii("ID3"), 0);
  out[3] = 3; out[4] = 0; out[5] = 0;
  out.set(_syncsafe(total), 6);
  let o = 10;
  for (const f of frames) { out.set(f, o); o += f.length; }
  return out;
}

async function _fetchCover(url) {
  if (!url) return null;
  try {
    const resp = await fetch(url);
    if (!resp.ok) return null;
    const bytes = new Uint8Array(await resp.arrayBuffer());
    if (!bytes.length) return null;
    const mime = (resp.headers.get("content-type") || "image/jpeg").split(";")[0].trim();
    return { bytes, mime };
  } catch {
    return null;
  }
}

// Main entry. settings = audio-graph readChainSettings() snapshot (incl.
// playbackRate + tapePitch). tags = {title, artist, coverUrl} embedded into
// MP3 as ID3v2.3 (WAV stays tagless). Returns { blob, ext }.
export async function renderEdit({ segments, sampleRate, settings, format = "wav", tags = null, onProgress, shouldCancel }) {
  const phase = (name, frac) => onProgress?.(name, Math.max(0, Math.min(1, frac)));

  phase("assembling", 0);
  let master = _assemble(segments, sampleRate, (f) => phase("assembling", f), shouldCancel);
  _throwIfCancelled(shouldCancel);

  const rate = Number(settings.playbackRate) || 1;
  let tapeRate = 1;
  if (rate !== 1) {
    if (settings.tapePitch) {
      tapeRate = rate;
    } else {
      phase("stretching", 0);
      master = await _timestretch(master, sampleRate, rate, (f) => phase("stretching", f), shouldCancel);
      _throwIfCancelled(shouldCancel);
    }
  }

  let left, right;
  if (chainNeeded(settings) || tapeRate !== 1) {
    phase("applying", 0);
    const rendered = await _renderChain(master, sampleRate, settings, tapeRate, (f) => phase("applying", f), shouldCancel);
    _throwIfCancelled(shouldCancel);
    left = new Float32Array(rendered.getChannelData(0));
    right = new Float32Array(rendered.numberOfChannels > 1 ? rendered.getChannelData(1) : rendered.getChannelData(0));
  } else {
    left = master.left;
    right = master.right;
  }
  master = null;

  phase("encoding", 0);
  let blob = await _encode(left, right, sampleRate, format, (f) => phase("encoding", f), shouldCancel);
  if (format === "mp3") {
    const cover = await _fetchCover(tags?.coverUrl);
    blob = new Blob([_buildId3(tags || {}, cover), blob], { type: "audio/mpeg" });
  } else {
    blob = await _markWav(blob);
  }
  phase("encoding", 1);
  return { blob, ext: format === "mp3" ? "mp3" : "wav" };
}

// WAV carries the mark as a LIST/INFO "ISFT" (software) chunk after the data;
// only the RIFF size in the header changes, the samples are not copied.
async function _markWav(blob) {
  const text = _ascii(MARK + "\0");
  const pad = text.length & 1;
  const sub = 8 + text.length + pad;
  const list = new Uint8Array(12 + sub);
  const dv = new DataView(list.buffer);
  list.set(_ascii("LIST"), 0);
  dv.setUint32(4, 4 + sub, true);
  list.set(_ascii("INFO"), 8);
  list.set(_ascii("ISFT"), 12);
  dv.setUint32(16, text.length, true);
  list.set(text, 20);
  const head = new Uint8Array(await blob.slice(0, 12).arrayBuffer());
  if (String.fromCharCode(...head.slice(0, 4)) !== "RIFF") return blob;
  new DataView(head.buffer).setUint32(4, blob.size + list.length - 8, true);
  return new Blob([head, blob.slice(12), list], { type: blob.type || "audio/wav" });
}

// blob anchor download (same pattern as debug-console saveFile)
export function saveBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}
