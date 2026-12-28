// A track's bytes for windowed playback (pcm-player.js): from the audio cache,
// from a background download at full speed, or by a Range request for a place
// not downloaded yet. The finished download goes into the audio cache, as the
// service worker's tee does for the element route.

import { parseMp3Head, byteAt, windowSlack, alignLag, syncOffset } from "./mp3-window.js";
import { readOggHead } from "./ogg-window.js";
import { readFragHead } from "./frag-window.js";
import { isEnabled as cacheEnabled, makeRoom, register } from "../modules/browser-track-cache.js";

const AUDIO_CACHE = "sf_audio_v1";
// Every request goes past the HTTP cache (no-store): it lets one reader of a URL in at a
// time, and a seek waited for the running download.
const FULL_SPEED = { "X-SF-Cache-Bypass": "1" };
// Same ceiling as the service worker's tee: a bigger file is played by Range only.
const DOWNLOAD_MAX_BYTES = 256 * 1024 * 1024;
// Waiting for the running download beats a Range request when it is this close.
const WAIT_AHEAD_BYTES = 512 * 1024;
// The first request: the head and, from the start, the first window.
const HEAD_BYTES = 256 * 1024;
// Enough to read an MP3 layout, and about the audio the first window needs anyway.
const PROBE_BYTES = 48 * 1024;
const AFTER_TAG_BYTES = 128 * 1024;
const MAX_REVIVES = 3;
const RESUME_MS = [1000, 4000, 15000];
// The background download comes in parts: between them the link is free for a switch.
const PART_BYTES = 512 * 1024;
const STALL_MS = 8000;
// The first MP3 frames after a cut into the stream decode wrong (bit reservoir).
const WARM_S = 0.06;
const TAIL_FRAMES = 4096;
const ALIGN_FRAMES = 4096;
// Where in a window the next one lines up: inside the overlap of both.
const REF_FROM_END_S = 3;
// The shortest first window worth starting on.
const MIN_WINDOW_S = 1.2;

function id3Size(b) {
  if (b.length < 10 || b[0] !== 0x49 || b[1] !== 0x44 || b[2] !== 0x33) return 0;
  return 10 + (((b[6] & 0x7f) << 21) | ((b[7] & 0x7f) << 14) | ((b[8] & 0x7f) << 7) | (b[9] & 0x7f)) + (b[5] & 0x10 ? 10 : 0);
}

// An MP3 is fetched as the original file: the remux behind transcode=1 only drops
// embedded pictures and costs the first request of a track a whole ffmpeg pass.
// The cache keeps the URL the rest of the app knows the track by.
export function originalMp3Url(url) {
  try {
    const u = new URL(url, location.href);
    // A share link names no file: its page adds ?ext= (share.js).
    const path = u.searchParams.get("path") || u.searchParams.get("ext") || decodeURIComponent(u.pathname);
    if (u.searchParams.get("transcode") !== "1" || !/\.mp3$/i.test(path)) return url;
    u.searchParams.delete("transcode");
    return u.pathname + u.search;
  } catch {
    return url;
  }
}

// Where a stream cut by the server (start=) begins in the track.
export function startOf(url) {
  const m = /[?&]start=([\d.]+)/.exec(url || "");
  return m ? Number(m[1]) || 0 : 0;
}

export class TrackBytes {
  // seconds: the track's length, needed to place times in a stream of unknown size.
  constructor(url, netUrl = url, seconds = 0, key = "") {
    this.url = url;
    this.key = key;
    this.netUrl = netUrl;
    this.seconds = seconds;
    this.ctl = new AbortController();
    this.blob = null;
    this.size = 0;
    // The bytes from 0 to got, and where the running request ends.
    this.chunks = [];
    this.got = 0;
    this.end = 0;
    this.pumping = false;
    this.reader = null;
    // The last Range answer: the head after a big cover also holds the first window.
    this.side = null;
    // Where the bytes in chunks begin: past the tag when the server skipped it.
    this.base = 0;
    this.live = false;
    this.revives = 0;
    this.resumes = 0;
    this.done = false;
    this.failed = false;
    this.waiters = [];
    this.opened = null;
    this.cached = false;
    this.downloading = false;
    // How far the background download may go; parked: a live stream let go after its first window.
    this.goal = 0;
    this.parked = false;
    // The restart of a live stream is on its way.
    this.asking = false;
    this.unstorable = false;
  }

  get signal() { return this.ctl.signal; }

  abort() {
    this.ctl.abort();
    this.chunks = [];
    this.wake();
  }

  wake() {
    for (const w of this.waiters.splice(0)) w();
  }

  changed() {
    return new Promise((r) => this.waiters.push(r));
  }

  // Resolves once the size is known, or the answer turns out to be a live stream.
  open() {
    if (!this.opened) this.opened = this.start();
    return this.opened;
  }

  async start() {
    const t0 = performance.now();
    this.times = [];
    try {
      const hit = await (await caches.open(AUDIO_CACHE)).match(this.url, { ignoreVary: true });
      this.times.push(Math.round(performance.now() - t0));
      if (hit) {
        this.blob = await hit.blob();
        this.times.push(Math.round(performance.now() - t0));
        this.size = this.blob.size;
        this.done = true;
        this.cached = true;
        if (this.size > 0) return;
        this.blob = null;
        this.done = false;
        this.cached = false;
      }
    } catch {}
    await this.request();
    this.times.push(Math.round(performance.now() - t0));
    // No length to place times with: wait for the whole stream.
    if (this.live && !(this.seconds > 0)) await this.finished();
  }

  // The head by Range: the server answers it in ~50 ms, a whole-file GET of a long
  // set only after ~1 s. A live transcode ignores Range and streams the whole track.
  async request() {
    const res = await fetch(this.netUrl, { signal: this.signal, credentials: "same-origin", cache: "no-store", headers: { ...FULL_SPEED, "X-SF-Skip-Tag": "1", Range: `bytes=0-${HEAD_BYTES - 1}` } });
    if (!res.ok) {
      res.body?.cancel?.().catch(() => {});
      throw Object.assign(new Error(`http ${res.status}`), { status: res.status });
    }
    this.type = res.headers.get("content-type") || "";
    const m = /(\d+)-\d+\/(\d+)/.exec(res.headers.get("content-range") || "");
    this.base = 0;
    this.live = false;
    if (res.status === 206) {
      this.size = m ? Number(m[2]) : 0;
      if (!this.size) throw new Error("size unknown");
      this.base = this.got = Number(m[1]);
      this.end = Math.min(this.size, this.base + HEAD_BYTES);
    } else {
      this.size = Number(res.headers.get("content-length")) || Infinity;
      this.live = this.size === Infinity;
      this.end = this.size;
      this.downloading = true;
    }
    this.pump(res, this.downloading);
  }

  async finished() {
    while (!this.done && !this.failed && !this.signal.aborted) await this.changed();
    if (!this.done) throw this.signal.aborted ? new DOMException("aborted", "AbortError") : new Error("stream broke");
  }

  // The file behind the playing window, from where the head stopped up to goal.
  async download(goal = Infinity) {
    if (this.blob) { this.store(); return; }
    this.goal = Math.max(this.goal, goal);
    if (this.live || this.downloading || this.failed || this.size > DOWNLOAD_MAX_BYTES || this.signal.aborted) return;
    if (this.got < this.size && this.got >= this.goal) return;
    this.downloading = true;
    try {
      while (this.pumping) await this.changed();
      while (!this.blob && !this.signal.aborted && this.got < Math.min(this.goal, this.size)) {
        if (!(await this.part())) return;
        this.resumes = 0;
      }
      if (!this.blob && this.got === this.size && !(await this.complete())) return;
      if (this.blob) this.store();
    } finally {
      this.downloading = false;
      this.wake();
    }
  }

  // The last byte is in: with the skipped tag, if any, the file is whole.
  async complete() {
    try {
      let tag = null;
      if (this.base) {
        tag = await this.piece(0, this.base);
      }
      if (this.signal.aborted) return false;
      this.blob = new Blob(tag ? [tag, ...this.chunks] : this.chunks, { type: this.type || "audio/mpeg" });
      this.chunks = [];
      this.done = true;
      this.settleHead();
      return true;
    } catch {
      this.failed = true;
      this.resumeLater();
      return false;
    }
  }

  // One whole piece by Range; a silent link ends it, or it would hold the download for good.
  async piece(from, to) {
    const ctl = new AbortController();
    const stop = () => ctl.abort();
    this.signal.addEventListener("abort", stop, { once: true });
    let timer = setTimeout(stop, STALL_MS);
    try {
      const res = await fetch(this.netUrl, { signal: ctl.signal, credentials: "same-origin", cache: "no-store", headers: { ...FULL_SPEED, Range: `bytes=${from}-${to - 1}` }, priority: "low" });
      if (res.status !== 206) { stop(); throw new Error(`range ${res.status}`); }
      const reader = res.body.getReader();
      const out = new Uint8Array(to - from);
      let at = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        out.set(value, at);
        at += value.length;
        clearTimeout(timer);
        timer = setTimeout(stop, STALL_MS);
      }
      if (at !== out.length) throw new Error("short body");
      return out;
    } finally {
      clearTimeout(timer);
      this.signal.removeEventListener("abort", stop);
    }
  }

  async part() {
    this.end = Math.min(this.size, this.got + PART_BYTES);
    try {
      // Low priority: a window's Range request for a seek goes first on the link.
      const res = await fetch(this.netUrl, { signal: this.signal, credentials: "same-origin", cache: "no-store", headers: { ...FULL_SPEED, Range: `bytes=${this.got}-${this.end - 1}` }, priority: "low" });
      if (res.status !== 206) { res.body?.cancel?.().catch(() => {}); throw new Error(`range ${res.status}`); }
      return await this.pump(res, "part");
    } catch {
      this.failed = true;
      this.resumeLater();
      return false;
    }
  }

  // The next track keeps its first window only: a live transcode would come in whole.
  park() {
    if (!this.live || this.done || !this.pumping) return;
    this.parked = true;
    this.reader?.cancel().catch(() => {});
  }

  unpark() {
    if (!this.parked || this.reviving) return;
    this.revive().catch(() => {});
  }

  // A dropped download goes on from the byte it reached; windows read by Range meanwhile.
  resumeLater() {
    if (this.resumes >= RESUME_MS.length || this.signal.aborted) return;
    setTimeout(() => {
      this.failed = false;
      this.download(0);
    }, RESUME_MS[this.resumes]);
    this.resumes += 1;
  }

  // whole: true when this request brings the whole file, "part" for a piece of the download.
  async pump(res, whole) {
    this.pumping = true;
    let timer = 0;
    let stalled = false;
    try {
      const reader = this.reader = res.body.getReader();
      for (;;) {
        clearTimeout(timer);
        // Only this request dies on a silent link: what is in stays playable.
        timer = setTimeout(() => { stalled = true; reader.cancel().catch(() => {}); }, STALL_MS);
        const part = await reader.read();
        if (part.done) break;
        this.chunks.push(part.value);
        this.got += part.value.length;
        this.wake();
      }
      if (stalled && whole) throw new Error("stalled");
      if (this.parked) throw new Error("parked");
      if (this.live) this.size = this.got;
      if (whole && this.got !== (whole === "part" ? this.end : this.size)) throw new Error("short body");
      if (this.got === this.size && this.size > 0) {
        // The tag is taken by download(), behind the sound.
        if (!this.base && (await this.complete()) && whole) this.store();
      }
      return true;
    } catch {
      if (whole) this.failed = true;
      if (whole && !this.live) this.resumeLater();
      return false;
    } finally {
      clearTimeout(timer);
      this.reader = null;
      this.pumping = false;
      if (whole && whole !== "part") this.downloading = false;
      this.wake();
    }
  }

  // A live stream that broke starts over; the server may have the finished copy by now.
  revive() {
    if (!this.reviving) {
      this.reviving = (async () => {
        this.revives = this.parked ? 0 : this.revives + 1;
        this.parked = false;
        if (this.revives > MAX_REVIVES) throw new Error("stream broke");
        const live = this.live;
        this.chunks = [];
        this.got = 0;
        this.failed = false;
        this.asking = true;
        try {
          await this.request();
        } catch (err) {
          this.live = live;
          this.failed = true;
          throw err;
        } finally {
          this.asking = false;
          this.wake();
        }
        const old = this.headInfo;
        this.headInfo = undefined;
        const fresh = await this.head(this.signal);
        if (old && fresh) this.headInfo = Object.assign(old, fresh);
        if (!this.live) this.download(0);
      })().finally(() => { this.reviving = null; });
    }
    return this.reviving;
  }

  // The head request is of no use once playback starts elsewhere in the file.
  skipHead() {
    if (!this.live && !this.downloading) this.reader?.cancel().catch(() => {});
  }

  // A window that needs a little more than the head request brings ends with it:
  // a second request costs a round trip before the first sound.
  clip(from, to, least) {
    if (this.blob || this.live || this.downloading || !this.pumping && this.got < this.end) return to;
    return to > this.end && this.end - from >= least ? this.end : to;
  }

  // The bitrate places times until the stream has ended; then the size is known.
  settleHead() {
    const h = this.headInfo;
    if (!this.live || !h || h.ogg) return;
    h.streamBytes = this.size - h.dataStart;
    h.duration = (h.streamBytes * 8) / (h.kbps * 1000);
  }

  // Into the audio cache under the URL the element route and the cache module use,
  // with its record at once: a track skipped before its end counts in the limit too.
  async store() {
    if (this.cached || this.unstorable || !cacheEnabled() || this.signal.aborted || startOf(this.url) > 0) return;
    // The cache takes http addresses only.
    if (this.url.startsWith("blob:")) return;
    this.cached = true;
    try {
      const type = this.blob.type || "audio/mpeg";
      if (!(await makeRoom(this.blob.size))) return;
      await (await caches.open(AUDIO_CACHE)).put(this.url, new Response(this.blob, {
        headers: { "Content-Type": type, "Content-Length": String(this.blob.size) },
      }));
      await register(this.key, this.url, this.blob.size);
    } catch {
      this.cached = false;
      this.unstorable = true;
    }
  }

  // Seconds of audio in without a gap from start on.
  secondsIn(head, start) {
    const from = byteAt(head, start);
    return from < this.base ? 0 : Math.max(0, ((this.got - from) * head.duration) / head.streamBytes);
  }

  copy(from, to) {
    const out = new Uint8Array(to - from);
    let at = this.base;
    for (const c of this.chunks) {
      const a = Math.max(from, at), b = Math.min(to, at + c.length);
      if (b > a) out.set(c.subarray(a - at, b - at), a - from);
      at += c.length;
      if (at >= to) break;
    }
    return out;
  }

  async read(from, to, signal) {
    for (;;) {
      if (signal?.aborted || this.signal.aborted) throw new DOMException("aborted", "AbortError");
      to = Math.min(to, this.size);
      if (this.blob) return new Uint8Array(await this.blob.slice(from, to).arrayBuffer());
      if (this.got >= to && from >= this.base) return this.copy(from, to);
      const s = this.side;
      if (s && from >= s.at && to <= s.at + s.bytes.length) return s.bytes.slice(from - s.at, to - s.at);
      if (this.asking) { await this.changed(); continue; }
      if (this.live && this.failed) { await this.revive(); continue; }
      // A piece next to what is in comes with the download, not beside it.
      if (!this.live && !this.failed && !this.pumping && !this.downloading && from <= this.got && this.goal > 0) this.download(to);
      const coming = (this.pumping || this.downloading) && from < Math.max(this.end, Math.min(this.goal, this.size));
      if (!coming || (!this.live && from > this.got && to - this.got > WAIT_AHEAD_BYTES)) break;
      await this.changed();
    }
    // Only what is missing: the start of the piece may be in already.
    const at = from < this.got && from >= this.base ? this.got : from;
    const have = at > from ? this.copy(from, at) : null;
    const res = await fetch(this.netUrl, { signal: signal || this.signal, credentials: "same-origin", cache: "no-store", priority: "high", headers: { ...FULL_SPEED, Range: `bytes=${at}-${to - 1}` } });
    if (res.status !== 206) {
      res.body?.cancel?.().catch(() => {});
      throw new Error(`range ${res.status}`);
    }
    const tail = new Uint8Array(await res.arrayBuffer());
    if (!have) {
      this.side = { at, bytes: tail };
      return tail.slice();
    }
    const out = new Uint8Array(have.length + tail.length);
    out.set(have, 0);
    out.set(tail, have.length);
    return out;
  }

  // The stream layout, or null when it is not MPEG layer III, Ogg, WebM/Opus or indexed MP4/AAC.
  async head(signal) {
    if (this.headInfo !== undefined) return this.headInfo;
    if (this.base) {
      this.headInfo = parseMp3Head(await this.read(this.base, this.base + PROBE_BYTES, signal), this.size, this.base);
      return this.headInfo;
    }
    let b = await this.read(0, PROBE_BYTES, signal);
    if (b[0] === 0x4f && b[1] === 0x67 && b[2] === 0x67 && b[3] === 0x53) {
      if (this.live) await this.finished();
      this.headInfo = await readOggHead(this, b, signal).catch((err) => {
        if (err?.name === "AbortError") throw err;
        return null;
      });
      return this.headInfo;
    }
    if (!this.live) {
      const frag = await readFragHead(this, b, signal).catch((err) => {
        if (err?.name === "AbortError") throw err;
        return null;
      });
      if (frag) return (this.headInfo = frag);
    }
    const tag = id3Size(b);
    let info;
    if (tag + PROBE_BYTES > HEAD_BYTES && tag < this.size && !this.live) {
      // A big cover fills the first request: read after it, not through it.
      this.skipHead();
      info = parseMp3Head(await this.read(tag, tag + AFTER_TAG_BYTES, signal), this.size, tag);
    } else {
      if (tag) b = await this.read(0, tag + PROBE_BYTES, signal);
      info = parseMp3Head(b, this.size);
    }
    // A stream still being encoded: constant bitrate, the length is the library's.
    if (info && this.live) {
      Object.assign(info, { toc: null, cbr: true, vbrNoToc: false, exact: true, duration: this.seconds, streamBytes: (this.seconds * info.kbps * 1000) / 8 });
    }
    this.headInfo = info;
    if (this.done) this.settleHead();
    return this.headInfo;
  }
}

// Decodes the window starting near "start" seconds. prev (the window playing now)
// lines the new one up on the samples both hold. Returns { left, right, base, n,
// start, end, last, ref, refAt } with base and ref positions in frames of the track.
export async function decodeWindow(ctx, bytes, head, start, seconds, prev, signal) {
  if (head.cut) return decodeCutWindow(ctx, bytes, head, start, seconds, prev, signal);
  const from = byteAt(head, start);
  const rate = head.streamBytes / head.duration;
  let to = Math.min(bytes.size, from + Math.ceil(seconds * rate) + 4096);
  to = bytes.clip(from, to, Math.ceil(MIN_WINDOW_S * rate));
  // The length asked for is in: the few spare bytes are not worth a wait.
  if (!bytes.done && to > bytes.got && bytes.got - from >= Math.floor(seconds * rate)) to = bytes.got;
  const t0 = performance.now();
  let raw = await bytes.read(from, to, signal);
  const tRead = performance.now();
  // Known only now for a stream that was still coming in.
  const last = to >= bytes.size;
  if (from > head.dataStart) {
    const at = syncOffset(raw);
    if (at < 0) throw new Error("no frame in window");
    if (at > 0) raw = raw.slice(at);
  }
  const audio = await ctx.decodeAudioData(raw.buffer);
  const tDec = performance.now();
  const sr = audio.sampleRate;
  const warm = from > head.dataStart ? Math.round(sr * WARM_S) : 0;
  return trimWindow(audio, head, {
    warm, last, prev, base: from > head.dataStart ? Math.round(start * sr) + warm : 0,
    times: [Math.round(tRead - t0), Math.round(tDec - tRead), raw.length], tDec,
  });
}

// The container gives the place of every sample: nothing is estimated, the line-up with
// the window before it only settles rounding.
async function decodeCutWindow(ctx, bytes, head, start, seconds, prev, signal) {
  const t0 = performance.now();
  if (start > 0 || prev) await head.settle();
  const cut = await head.cut(bytes, head, start, seconds, signal);
  const tRead = performance.now();
  const size = cut.raw.length;
  const audio = await ctx.decodeAudioData(cut.raw.buffer);
  const tDec = performance.now();
  const sr = audio.sampleRate;
  // What the decoder itself dropped at the start; the rest of the warm-up goes here.
  const dropped = Math.max(0, cut.span - audio.length / sr);
  const warm = Math.round(Math.max(0, cut.warm - dropped) * sr);
  return trimWindow(audio, head, {
    warm, last: cut.last, prev, base: Math.max(0, Math.round((cut.from + dropped) * sr) + warm),
    times: [Math.round(tRead - t0), Math.round(tDec - tRead), size], tDec,
  });
}

function trimWindow(audio, head, { warm, last, prev, base, times, tDec }) {
  const sr = audio.sampleRate;
  const n = audio.length - warm - (last ? 0 : TAIL_FRAMES);
  if (n <= sr / 2) throw new Error("window too short");
  const left = new Float32Array(n);
  audio.copyFromChannel(left, 0, warm);
  let right = null;
  if (audio.numberOfChannels > 1) {
    right = new Float32Array(n);
    audio.copyFromChannel(right, 1, warm);
  }
  let lag = null;
  if (prev?.ref) {
    lag = alignLag(left, prev.ref, prev.refAt - base, Math.round(sr * windowSlack(head)));
    if (lag !== null) base -= lag;
  }
  const refAt = base + Math.max(0, n - Math.round(sr * REF_FROM_END_S));
  const ref = left.slice(refAt - base, refAt - base + ALIGN_FRAMES);
  times.splice(2, 0, Math.round(performance.now() - tDec));
  return { left, right, base, n, start: base / sr, end: (base + n) / sr, last, ref, refAt, sr, times, lag };
}
