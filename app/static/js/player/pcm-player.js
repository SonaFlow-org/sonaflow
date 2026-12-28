/**
 * iOS engine path: the page decodes the track itself and plays it through an
 * AudioWorklet (pcm-worklet.js) that feeds the usual EQ/FX chain.
 *
 * Why: a media element routed into Web Audio on WebKit tears the sound at any
 * rate below 1 — stutter, then a click every ~0.2 s. Here speed and tape happen
 * in the worklet, before the chain, the way Media3 does it on the APK.
 *
 * The rest of the app sees a media-element facade (native-player.js), the same
 * one the APK uses; this module is its backend. Tracks the page cannot decode or
 * that are too big to hold decoded fall back to a hidden element on the old route.
 *
 * Debug log: localStorage.setItem("sf_debug_pcm", "1").
 * Kill switch (per device, no reload of code): localStorage "dev_ios_pcm_off" = "true".
 */

import { NativeMediaFacade } from "./native-player.js";
import { Settings } from "../modules/storage-sync.js";
import { isIosWebKit } from "./ios-platform.js";
import { iosEngineByDefault } from "./share-page.js";
import { preservesPitchFor, state } from "./state.js";
import { usesAheadPath, aheadOutput } from "./ahead-output.js";
import { TrackBytes, decodeWindow, originalMp3Url, startOf } from "./track-stream.js";

const MODULES = [
  "/static/js/player/pcm-worklet-shim.js",
  "/static/js/vendor/soundtouch.js",
  "/static/js/player/pcm-worklet.js",
];
const PROCESSOR = "sf-pcm-player";
// Decoded audio is ~23 MB a minute; past this the track stays on the element.
const MAX_BYTES = 60 * 1024 * 1024;
const MAX_SECONDS = 30 * 60;
// How long play() waits for the context to start before calling it blocked.
const START_WAIT_MS = 400;
// A download that sends no header or no byte for this long is dead: drop it and ask again.
const FIRST_BYTE_MS = 10000;
const STALL_MS = 8000;
const RETRY_PAUSE_MS = [400, 1500];
const FULL_SPEED = { "X-SF-Cache-Bypass": "1" };
const AUDIO_CACHE = "sf_audio_v1";
// After a seek, a position report this far from where the seek should be by now is
// one sent before it. Held for a while, not to the first good report: a stale one
// can arrive right after it in the same timer tick.
const SEEK_FENCE_S = 1;
const SEEK_FENCE_MS = 800;
const ELEMENT_RETRIES = 3;
// An MP3 or Ogg plays from windows decoded where they are needed (track-stream.js), the
// way a video player streams: the start, a seek and the next track are one window
// of work (~0.01 s per second of audio), never the whole file.
const WINDOW_SECONDS = 20;
// A start or a seek decodes a short window first (its cost is what the ear waits
// for); the long one follows at once.
const FIRST_WINDOW_SECONDS = 4;
// From the network the first window is what the ear waits for on a slow link; the
// next ones grow, so each needs only a little more than what is already in.
const FIRST_NET_SECONDS = 2.5;
// The least a window adds to the playing one; more when the player already ran dry.
const MIN_GROW_S = 1.5;
const MIN_GROW_DRY_S = 2.5;
const WINDOW_LEAD_S = 0.3;
// The next window is decoded when the playing one has this much left.
const AHEAD_S = 6;
// The next track's first window is prepared once this track has played this long.
const NEXT_AFTER_S = 5;
// The download runs this far ahead of the playhead and further the longer the track
// plays: a skipped track costs little, one listened to is soon in whole.
const LEAD_S = 40;
const LEAD_GROWTH = 3;
const LEAD_GROWS_FROM_S = 10;
const LEAD_STEP_BYTES = 512 * 1024;
// The next track is downloaded whole once this one is about to end.
const NEXT_WHOLE_S = 15;
const NEXT_TRIES = 3;
const NEXT_RETRY_MS = 5000;
const SEEK_FENCE_MAX_MS = 3000;

function dlog(...args) {
  let on = false;
  try { on = localStorage.getItem("sf_debug_pcm") === "1"; } catch {}
  if (on) console.log("[PCM]", ...args);
}

// Decided at import, the same boot moment visualizer-bridge.js reads these keys:
// a lazy first call could land after a storage restore flipped them and leave the
// two modules on different paths (element in the graph, the WebKit rate tear).
// Changing either key reloads the page.
const _path = (() => {
  let off = false;
  try { off = localStorage.getItem("dev_ios_pcm_off") === "true"; } catch {}
  return !off &&
    typeof window !== "undefined" &&
    typeof window.SonaFlowPlayer === "undefined" &&
    window.isSecureContext === true &&
    typeof AudioWorkletNode !== "undefined" &&
    isIosWebKit() &&
    Settings.get("sf_ios_audio_engine", iosEngineByDefault) === true &&
    Settings.get("sf_direct_audio", false) !== true;
})() || usesAheadPath();

/** True when the iOS engine path plays through this module. */
export function usesPcmPlayerPath() {
  return _path;
}

class FallbackError extends Error {}

function netError(message, permanent = false) {
  return Object.assign(new Error(message), { network: true, permanent });
}

function pause(ms, signal) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => { clearTimeout(t); reject(new DOMException("aborted", "AbortError")); }, { once: true });
  });
}

// One attempt: whole body in memory, aborted when the link goes silent.
function isMp3(head, type) {
  if (/audio\/(mpeg|mp3)/i.test(type || "")) return true;
  if (!head || head.length < 3) return false;
  if (head[0] === 0x49 && head[1] === 0x44 && head[2] === 0x33) return true;
  return head[0] === 0xff && (head[1] & 0xe0) === 0xe0;
}

function joinChunks(chunks, total) {
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    if (at >= total) break;
    bytes.set(c.length > total - at ? c.subarray(0, total - at) : c, at);
    at += c.length;
  }
  return bytes;
}

async function downloadOnce(url, signal, onData) {
  const ctl = new AbortController();
  const onAbort = () => ctl.abort();
  signal.addEventListener("abort", onAbort, { once: true });
  let timer = 0;
  let stalled = false;
  const arm = (ms) => {
    clearTimeout(timer);
    timer = setTimeout(() => { stalled = true; ctl.abort(); }, ms);
  };
  try {
    arm(FIRST_BYTE_MS);
    // A track already in the audio cache is read from it: the network answer took
    // 0.1-0.5 s before the first byte, a switch between cached tracks felt slow.
    const cached = await cachedAudio(url);
    if (cached) {
      const head = new Uint8Array(cached, 0, Math.min(16, cached.byteLength));
      const res = new Response(null, { headers: { "content-length": String(cached.byteLength), "content-type": isMp3(head, "") ? "audio/mpeg" : "" } });
      onData?.([new Uint8Array(cached)], cached.byteLength, res);
      // The decode detaches what it gets; the window still reads the chunks.
      return cached.slice(0);
    }
    let res;
    try {
      // The whole file is needed before a note plays: skip the server's 2x pacing and the SW.
      res = await fetch(url, { signal: ctl.signal, credentials: "same-origin", headers: FULL_SPEED });
    } catch (err) {
      if (signal.aborted) throw err;
      throw netError(stalled ? "stalled" : "network");
    }
    if (!res.ok) {
      const gone = res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429;
      throw netError(`http ${res.status}`, gone);
    }
    if ((Number(res.headers.get("content-length")) || 0) > MAX_BYTES) throw new FallbackError("size");
    if (!res.body?.getReader) {
      arm(FIRST_BYTE_MS);
      let buf;
      try { buf = await res.arrayBuffer(); } catch (err) {
        if (signal.aborted) throw err;
        throw netError(stalled ? "stalled" : "network");
      }
      if (buf.byteLength > MAX_BYTES) throw new FallbackError("size");
      return buf;
    }
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    for (;;) {
      arm(STALL_MS);
      let part;
      try { part = await reader.read(); } catch (err) {
        if (signal.aborted) throw err;
        throw netError(stalled ? "stalled" : "network");
      }
      if (part.done) break;
      chunks.push(part.value);
      total += part.value.length;
      if (total > MAX_BYTES) { ctl.abort(); throw new FallbackError("size"); }
      onData?.(chunks, total, res);
    }
    return joinChunks(chunks, total).buffer;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
    // A refused body (too big, bad status) must not keep downloading in the background.
    ctl.abort();
  }
}

async function cachedAudio(url) {
  try {
    const hit = await (await caches.open(AUDIO_CACHE)).match(url, { ignoreVary: true });
    if (!hit) return null;
    if ((Number(hit.headers.get("content-length")) || 0) > MAX_BYTES) return null;
    const buf = await hit.arrayBuffer();
    return buf.byteLength > 0 && buf.byteLength <= MAX_BYTES ? buf : null;
  } catch {
    return null;
  }
}

async function download(url, signal, onData) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await downloadOnce(url, signal, onData);
    } catch (err) {
      if (signal.aborted || !err.network || err.permanent || attempt >= RETRY_PAUSE_MS.length) throw err;
      dlog("download retry", attempt + 1, err.message);
      await pause(RETRY_PAUSE_MS[attempt], signal);
    }
  }
}

// The length the library knows, less what the server cut off the front.
function secondsOf(url, id) {
  const track = state.currentTrack?.key === id ? state.currentTrack : state.queue?.find((t) => t.key === id);
  return Math.max(0, (Number(track?.duration) || 0) - startOf(url));
}

class PcmBackend {
  constructor() {
    this.facade = null;
    this.ctx = null;
    this.out = null;
    this.node = null;
    this.failed = false;
    this.queue = [];
    this.ctxWaiters = [];
    this.token = 0;
    this.abort = null;
    this.cur = null;
    this.next = null;
    // A decoded next track that media.js cleared; a manual skip to it starts at once.
    this.spare = null;
    this.mode = "idle";
    this.complete = false;
    this.loadArgs = null;
    this.starving = null;
    this.wantPlay = false;
    this.loaded = false;
    this.pos = 0;
    this.rate = 1;
    this.tape = true;
    this.el = null;
    this.elSource = null;
    this.seekFence = null;
  }

  available() { return true; }

  /** The graph input for this path; the bridge connects it like an element source. */
  outputNode(ctx) {
    if (this.ctx === ctx && this.out) return this.out;
    this.ctx = ctx;
    this.out = ctx.createGain();
    this.node = null;
    const waiters = this.ctxWaiters.splice(0);
    waiters.forEach((resolve) => resolve(ctx));
    if (usesAheadPath()) {
      const node = aheadOutput(ctx);
      node.hooks = { onSystemPause: () => this.onSystemPause(), onSystemPlay: () => this.onSystemPlay() };
      node.port.onmessage = (e) => this.onWorklet(e.data || {});
      node.connect(this.out);
      this.node = node;
      const pending = this.queue.splice(0);
      pending.forEach(([msg, transfer]) => node.port.postMessage(msg, transfer));
      return this.out;
    }
    (async () => {
      for (const url of MODULES) await ctx.audioWorklet.addModule(url);
      const node = new AudioWorkletNode(ctx, PROCESSOR, {
        numberOfInputs: 0,
        numberOfOutputs: 1,
        outputChannelCount: [2],
      });
      node.port.onmessage = (e) => this.onWorklet(e.data || {});
      node.connect(this.out);
      this.node = node;
      const pending = this.queue.splice(0);
      pending.forEach(([msg, transfer]) => node.port.postMessage(msg, transfer));
      dlog("worklet ready", ctx.sampleRate);
    })().catch((err) => {
      this.failed = true;
      console.warn("[PCM] worklet unavailable, tracks play through the element", err);
    });
    return this.out;
  }

  whenContext() {
    if (this.ctx) return Promise.resolve(this.ctx);
    return new Promise((resolve) => this.ctxWaiters.push(resolve));
  }

  post(msg, transfer = []) {
    if (this.node) this.node.port.postMessage(msg, transfer);
    else this.queue.push([msg, transfer]);
  }

  emit(e) {
    this.facade?._onNativeEvent(e);
  }

  async fetchDecode(url, signal) {
    if (this.failed) throw new FallbackError("worklet");
    const bytes = await download(url, signal);
    const ctx = await this.whenContext();
    let audio;
    try {
      audio = await ctx.decodeAudioData(bytes);
    } catch (err) {
      throw new FallbackError(`decode: ${err?.message || err}`);
    }
    if (audio.duration > MAX_SECONDS) throw new FallbackError("length");
    const left = new Float32Array(audio.length);
    audio.copyFromChannel(left, 0);
    let right = null;
    if (audio.numberOfChannels > 1) {
      right = new Float32Array(audio.length);
      audio.copyFromChannel(right, 1);
    }
    return { left, right, duration: audio.duration };
  }

  // ---------- windowed playback (track-stream.js) ----------

  // The bytes and stream layout of url: the original MP3 when its header gives the
  // frame count (and a TOC when the bitrate varies), the server's remux, which
  // writes that header, otherwise.
  async openBytes(bytes) {
    await bytes.open();
    let head = await bytes.head(bytes.signal);
    if (!head || (head.exact && !head.vbrNoToc) || bytes.cached || bytes.netUrl === bytes.url) return { bytes, head };
    dlog("no exact mp3 header, remuxed copy", bytes.url);
    bytes.abort();
    const again = new TrackBytes(bytes.url, bytes.url, bytes.seconds, bytes.key);
    await again.open();
    head = await again.head(again.signal);
    return { bytes: again, head };
  }

  // Plays from t out of a window decoded at that place; the next window is
  // decoded ahead while this one plays (maintain), so no file is decoded whole.
  async streamStart(token, url, id, at, first) {
    const started = performance.now();
    const opened = await this.openBytes(this.bytes);
    const tOpen = performance.now();
    const tHead = tOpen;
    if (token !== this.token) { opened.bytes.abort(); return; }
    const bytes = opened.bytes;
    const head = opened.head;
    this.bytes = bytes;
    const sig = bytes.signal;
    this.abort?.signal.addEventListener("abort", () => bytes.abort(), { once: true });
    if (!head) {
      bytes.abort();
      this.bytes = null;
      this.loadFull(token, url, id);
      return;
    }
    const ctx = await this.whenContext();
    const seq = (this.windowSeq += 1);
    // A seek while the head was read moved the start.
    at = this.pos;
    const tCtx = performance.now();
    let win;
    try {
      if (at > FIRST_NET_SECONDS) bytes.skipHead();
      win = await decodeWindow(ctx, bytes, head, Math.max(0, at - WINDOW_LEAD_S), bytes.done ? FIRST_WINDOW_SECONDS : FIRST_NET_SECONDS, null, sig);
    } catch (err) {
      // A cut-out window this browser will not decode: the whole file, as before.
      if (!head.cut || err?.name === "AbortError" || token !== this.token || seq !== this.windowSeq) throw err;
      dlog("cut window failed, decoding whole", err?.message || err);
      bytes.abort();
      this.bytes = null;
      this.loadFull(token, url, id);
      return;
    }
    if (token !== this.token || seq !== this.windowSeq) return;
    dlog("start steps", Math.round(tOpen - started), Math.round(tHead - tOpen), Math.round(tCtx - tHead), Math.round(performance.now() - tCtx), "open", JSON.stringify(bytes.times), "win", JSON.stringify(win.times));
    this.stream = { bytes, head, win, busy: false };
    this.mode = "pcm";
    this.loaded = true;
    this.cur.dur = head.duration;
    const pos = Math.min(Math.max(at, win.start), win.end);
    dlog(first ? "started" : "window", id, `@${pos.toFixed(2)}`, `${(win.n / win.sr).toFixed(1)} s`, `${Math.round(performance.now() - started)} ms`, bytes.cached ? "cache" : "");
    this.post({ cmd: "rate", rate: this.rate, tape: this.tape });
    this.postWindow("load", id, win, pos);
    if (first) this.emit({ type: "ready", pos, dur: head.duration });
    if (this.wantPlay) this.startPcm();
    if (bytes.done) bytes.download();
    else this.fill(pos);
  }

  postWindow(cmd, id, win, pos) {
    const transfer = win.right ? [win.left.buffer, win.right.buffer] : [win.left.buffer];
    const msg = { cmd, id, left: win.left.buffer, right: win.right?.buffer || null, base: win.base, partial: !win.last };
    if (pos !== undefined) msg.pos = pos;
    if (cmd === "load" && this.next?.sent) msg.sameTrack = true;
    this.post(msg, transfer);
    win.left = null;
    win.right = null;
  }

  // Called with every position report: the next window before this one runs out,
  // the next track's first window once this track's bytes are in.
  maintain(pos) {
    const s = this.stream;
    // Near the end the next track comes in whole, unless this one still uses the link.
    const nb = this.next?.stream?.bytes;
    if (nb && !s?.bytes.downloading && pos > this.cur.dur - NEXT_WHOLE_S) {
      if (nb.parked) nb.unpark();
      else nb.download();
    }
    if (!s) return;
    if (!s.busy && !s.win.last && pos >= s.win.end - AHEAD_S) this.nextWindow(Math.max(s.win.start, pos - 1));
    this.fill(pos);
    // One download at a time: the next track takes the link while this one rests.
    if (pos > NEXT_AFTER_S && !s.bytes.downloading) this.prefetchNext();
  }

  fill(pos) {
    const { bytes, head } = this.stream;
    if (bytes.parked) { bytes.unpark(); return; }
    if (bytes.done || bytes.live) return;
    // A blob URL may be revoked by a later track: taken whole at once, it costs no traffic.
    if (bytes.url.startsWith("blob:")) { bytes.download(); return; }
    // A window after a seek is being fetched: the link is for it.
    if (this.stream.busy && bytes.secondsIn(head, pos) <= 0) return;
    const lead = LEAD_S + LEAD_GROWTH * Math.max(0, pos - LEAD_GROWS_FROM_S);
    const goal = head.dataStart + ((pos + lead) * head.streamBytes) / head.duration;
    if (goal >= bytes.size) bytes.download();
    else if (goal - bytes.got >= LEAD_STEP_BYTES) bytes.download(goal);
  }

  async nextWindow(start) {
    const s = this.stream;
    const token = this.token;
    const seq = this.windowSeq;
    const id = this.cur.id;
    s.busy = true;
    try {
      const ctx = await this.whenContext();
      // What is already in, not a fixed length: waiting for more left the player dry
      // when the link broke for a moment.
      const least = s.win.end - start + (this.starving ? MIN_GROW_DRY_S : MIN_GROW_S);
      // Nothing in at this place (after a seek): each window is a request of its own, so they grow.
      const inNow = s.bytes.secondsIn(s.head, start);
      const seconds = s.bytes.done ? WINDOW_SECONDS
        : Math.min(WINDOW_SECONDS, inNow > 0 ? Math.max(least, inNow) : 2 * (s.win.end - s.win.start) + 1);
      const win = await decodeWindow(ctx, s.bytes, s.head, start, seconds, s.win, s.bytes.signal);
      if (token !== this.token || seq !== this.windowSeq || this.stream !== s) return;
      s.win = win;
      dlog("next window", `${win.start.toFixed(2)}-${win.end.toFixed(2)}`, "lag", win.lag, JSON.stringify(win.times));
      this.postWindow("extend", id, win);
    } catch (err) {
      if (err?.name !== "AbortError") dlog("window failed", err?.message || err);
      // Several Ogg streams in one file, found out behind the first window: decoded whole.
      if (err?.whole && token === this.token && this.stream === s) {
        this.stream = null;
        this.bytes = null;
        s.bytes.abort();
        this.loadFull(token, this.cur.url, id);
      }
    } finally {
      s.busy = false;
    }
  }

  // A seek outside the window playing: a window at the target.
  seekWindow(target) {
    const token = this.token;
    const s = this.stream;
    this.streamStartAt(token, s, target).catch((err) => {
      if (err?.name !== "AbortError") dlog("seek window failed", err?.message || err);
    });
  }

  async streamStartAt(token, s, target) {
    target = Math.min(target, Math.max(0, s.head.duration - 1));
    const seq = (this.windowSeq += 1);
    const ctx = await this.whenContext();
    const win = await decodeWindow(ctx, s.bytes, s.head, Math.max(0, target - WINDOW_LEAD_S), FIRST_WINDOW_SECONDS, null, s.bytes.signal);
    if (token !== this.token || seq !== this.windowSeq || this.stream !== s) return;
    s.win = win;
    const pos = Math.min(Math.max(this.pos, win.start), win.end);
    this.postWindow("load", this.cur.id, win, pos);
    this.seekFence = { pos, at: performance.now() };
    if (this.wantPlay) this.startPcm();
  }

  // Formats the window code does not read (not MP3, not Ogg): decoded whole, as before.
  loadFull(token, url, id) {
    const abort = this.abort;
    const started = performance.now();
    this.fetchDecode(url, abort.signal).then((pcm) => {
      if (token !== this.token) return;
      dlog("decoded", id, `${pcm.duration.toFixed(1)} s`, `${Math.round(performance.now() - started)} ms`);
      this.complete = true;
      this.mode = "pcm";
      this.loaded = true;
      this.cur.dur = pcm.duration;
      this.post({ cmd: "rate", rate: this.rate, tape: this.tape });
      const transfer = pcm.right ? [pcm.left.buffer, pcm.right.buffer] : [pcm.left.buffer];
      this.post({ cmd: "load", id, left: pcm.left.buffer, right: pcm.right?.buffer || null, pos: this.pos }, transfer);
      this.emit({ type: "ready", pos: this.pos, dur: pcm.duration });
      if (this.wantPlay) this.startPcm();
      this.prefetchNext();
    }).catch((err) => this.loadFailed(token, url, id, err, abort));
  }

  loadFailed(token, url, id, err, abort) {
    if (token !== this.token || abort?.signal.aborted || err?.name === "AbortError") return;
    if (err instanceof FallbackError) {
      dlog("fallback to element:", err.message, id);
      this.startElement(url, this.pos);
      return;
    }
    console.warn("[PCM] load failed", err);
    // The element streams with Range and recovers on its own: a better last resort than a dead button.
    if (err?.status >= 400 && err.status < 500 && err.status !== 408 && err.status !== 429) {
      this.emit({ type: "error", code: "network" });
      return;
    }
    this.startElement(url, this.pos);
  }


  // ---------- facade backend surface (mirrors window.SonaFlowPlayer) ----------

  load(url, id, pos, autoplay, rate, tape) {
    const ready = [this.next, this.spare].find((t) => t && t.sent && t.id === id) || null;
    this.reset(ready ? id : "");
    const token = this.token;
    this.loadArgs = [url, id, pos, autoplay, rate, tape];
    this.cur = { url, id, dur: NaN };
    this.rate = rate;
    this.tape = tape;
    this.pos = pos || 0;
    this.wantPlay = autoplay === true;
    this.emit({ type: "waiting" });
    if (ready) {
      this.promote(ready);
      return;
    }
    if (this.failed) {
      this.startElement(url, this.pos);
      return;
    }
    const abort = new AbortController();
    this.abort = abort;
    this.bytes = new TrackBytes(url, originalMp3Url(url), secondsOf(url, id), id);
    const bytes = this.bytes;
    abort.signal.addEventListener("abort", () => bytes.abort(), { once: true });
    this.streamStart(token, url, id, this.pos, true).catch((err) => {
      if (this.bytes === bytes && token === this.token) this.bytes = null;
      this.loadFailed(token, url, id, err, abort);
    });
  }


  // "play" goes out only once the context runs: before that the facade clock
  // would move over silence.
  startPcm() {
    this.post({ cmd: "play" });
    const ctx = this.ctx;
    if (!ctx || ctx.state === "running") {
      this.emit({ type: "play", pos: this.pos });
      return;
    }
    const onState = () => {
      if (ctx.state !== "running") return;
      ctx.removeEventListener("statechange", onState);
      if (this.wantPlay && this.mode === "pcm") this.emit({ type: "play", pos: this.pos });
    };
    ctx.addEventListener("statechange", onState);
  }

  /**
   * Whether play() may start without a tap. A context that never ran and no tap
   * to start it means a refusal up front, like an element that never fires
   * "play" — otherwise the button flips to pause and back on every retry.
   * One that ran and was put to sleep by our own pause resumes without a tap:
   * a remote command, a timer or a media key has none.
   */
  canStartNow() {
    const ctx = this.ctx;
    if (ctx && ctx.state === "running") return true;
    const activation = typeof navigator !== "undefined" ? navigator.userActivation : null;
    if (!activation || activation.isActive === true) return true;
    if (ctx && ctx.state === "interrupted") return false;
    return (ctx && ctx.currentTime > 0) || activation.hasBeenActive === true;
  }

  /**
   * Resolves once the context runs; rejects with NotAllowedError, as an element
   * does, when it will not start without a tap (iOS autoplay, a context iOS
   * interrupted). media.js then shows Play and resumes in place on the next tap.
   */
  play() {
    this.wantPlay = true;
    const ctx = this.ctx;
    const started = () => {
      if (this.mode === "pcm" && this.loaded) this.startPcm();
      else if (this.mode === "element") this.playElement();
    };
    if (!ctx || ctx.state === "running") {
      started();
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      let done = false;
      const finish = (ok) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        ctx.removeEventListener("statechange", onState);
        if (ok) {
          started();
          resolve();
          return;
        }
        this.wantPlay = false;
        dlog("play blocked, context", ctx.state);
        reject(new DOMException("The audio context needs a user gesture to start", "NotAllowedError"));
      };
      const onState = () => { if (ctx.state === "running") finish(true); };
      const timer = setTimeout(() => finish(ctx.state === "running"), START_WAIT_MS);
      ctx.addEventListener("statechange", onState);
      ctx.resume().then(() => { if (ctx.state === "running") finish(true); }).catch(() => {});
    });
  }

  pause() {
    this.wantPlay = false;
    if (this.mode === "pcm") this.post({ cmd: "pause" });
    else if (this.mode === "element") this.el?.pause();
  }

  seek(sec) {
    const target = Math.max(0, Number(sec) || 0);
    this.pos = target;
    if (this.mode === "element") {
      this.elTarget = target;
      if (this.el) this.el.currentTime = target;
      return;
    }
    const s = this.stream;
    if (s && this.loaded && !(target >= s.win.start && (s.win.last ? target < s.win.end : target < s.win.end - AHEAD_S))) {
      // waits: the clock of the expected place starts with the window, not with the tap.
      this.seekFence = { pos: target, at: performance.now(), waits: true };
      this.seekWindow(target);
      this.emit({ type: "seeked", pos: target });
      return;
    }
    if (this.mode === "pcm" && this.loaded) {
      // Reports already in flight still carry the old position: the bar jumped back
      // to it for a frame or two (worse with the ahead output's scheduled events).
      this.seekFence = { pos: target, at: performance.now() };
      this.starving = null;
      this.post({ cmd: "seek", pos: target });
      this.emit({ type: "seeked", pos: target });
    }
  }

  setRate(rate, tape) {
    this.rate = Number(rate) > 0 ? Number(rate) : 1;
    this.tape = tape !== false;
    if (this.mode === "element" && this.el) {
      this.el.preservesPitch = preservesPitchFor(this.tape, this.rate);
      this.el.playbackRate = this.rate;
      return;
    }
    this.post({ cmd: "rate", rate: this.rate, tape: this.tape });
  }

  // Ahead path: the media session holder was paused by the system (a call, the
  // camera). Stop like an element would, and say so: media.js treats it as a system pause.
  onSystemPause() {
    if (!this.wantPlay) return;
    this.wantPlay = false;
    if (this.mode === "pcm") this.post({ cmd: "pause" });
    this.emit({ type: "pause", pos: this.pos });
  }

  // Chrome resumed the holder after a transient focus loss.
  onSystemPlay() {
    if (this.wantPlay || this.mode !== "pcm" || !this.loaded) return;
    this.wantPlay = true;
    this.startPcm();
  }

  // Volume lives in the graph's master gain on this path, as on the element one.
  setVolume() {}

  stop() {
    this.reset();
    this.cur = null;
  }

  // The queued track is already in the worklet: play it from there, no download.
  promote(ready) {
    this.mode = "pcm";
    this.loaded = true;
    this.stream = ready.stream || null;
    this.bytes = ready.stream?.bytes || null;
    this.abort = ready.abort || null;
    this.complete = !ready.stream;
    this.cur.dur = ready.dur;
    this.post({ cmd: "rate", rate: this.rate, tape: this.tape });
    this.post({ cmd: "promote", id: ready.id, pos: this.pos });
    this.emit({ type: "ready", pos: this.pos, dur: ready.dur });
    if (this.wantPlay) this.startPcm();
    dlog("promoted", ready.id);
  }

  setNextTrack(url, id) {
    if (this.next && this.next.url === url && this.next.id === id) return;
    this.dropNext();
    if (this.spare && this.spare.id === id) {
      this.next = this.spare;
      this.spare = null;
      this.post({ cmd: "unpark" });
      return;
    }
    this.dropSpare();
    this.next = { url, id, abort: null, sent: false };
    this.prefetchNext();
  }

  // media.js clears the next track before every switch; a decoded one is kept
  // aside so a skip to it does not download and decode it again.
  clearNext() {
    const next = this.next;
    if (!next) return;
    if (!next.sent) {
      this.dropNext();
      return;
    }
    this.next = null;
    this.spare = next;
    this.post({ cmd: "park" });
  }

  dropNext() {
    if (this.next?.abort) this.next.abort.abort();
    if (this.next?.sent) this.post({ cmd: "clearNext" });
    this.next = null;
  }

  dropSpare() {
    if (!this.spare) return;
    this.spare.abort?.abort();
    this.spare = null;
    this.post({ cmd: "dropSpare" });
  }

  // Started once the current track's bytes are in, so two downloads never share
  // the link: the next track's first window goes to the worklet (a gapless seam,
  // an instant skip) and its download, cached at the end, runs behind it.
  prefetchNext() {
    const next = this.next;
    if (!next || next.abort || this.mode !== "pcm" || !this.loaded) return;
    // A blob URL may be revoked: its bytes are taken at once.
    if (!this.complete && !next.url.startsWith("blob:") && !(this.stream && !this.stream.bytes.downloading)) return;
    if (performance.now() < (next.retryAt || 0)) return;
    next.abort = new AbortController();
    const first = new TrackBytes(next.url, originalMp3Url(next.url), secondsOf(next.url, next.id), next.id);
    next.abort.signal.addEventListener("abort", () => first.abort(), { once: true });
    const live = () => this.next === next && this.mode === "pcm" && !next.abort.signal.aborted;
    (async () => {
      const { bytes, head } = await this.openBytes(first);
      next.abort.signal.addEventListener("abort", () => bytes.abort(), { once: true });
      if (!live()) return;
      if (!head) {
        bytes.abort();
        const pcm = await this.fetchDecode(next.url, next.abort.signal);
        if (!live()) return;
        const transfer = pcm.right ? [pcm.left.buffer, pcm.right.buffer] : [pcm.left.buffer];
        this.post({ cmd: "queue", id: next.id, left: pcm.left.buffer, right: pcm.right?.buffer || null }, transfer);
        next.dur = pcm.duration;
      } else {
        const ctx = await this.whenContext();
        const win = await decodeWindow(ctx, bytes, head, 0, FIRST_WINDOW_SECONDS, null, bytes.signal);
        if (!live()) return;
        next.stream = { bytes, head, win, busy: false };
        next.dur = head.duration;
        this.postWindow("queue", next.id, win);
        if (next.url.startsWith("blob:")) bytes.download();
        else bytes.park();
      }
      next.sent = true;
      dlog("queued next", next.id);
    })().catch((err) => {
      if (!live()) return;
      dlog("next not queued:", err?.message || err);
      next.tries = (next.tries || 0) + 1;
      // Out of tries: the normal load at the end of the track takes it from here.
      if (next.tries >= NEXT_TRIES) return;
      next.abort.abort();
      next.abort = null;
      next.retryAt = performance.now() + NEXT_RETRY_MS;
    });
  }

  // keep: id of a decoded track the worklet holds on to for promote().
  reset(keep = "") {
    this.token += 1;
    this.seekFence = null;
    this.windowSeq = (this.windowSeq || 0) + 1;
    this.stream = null;
    this.bytes = null;
    if (this.abort) this.abort.abort();
    this.abort = null;
    // Downloads of a next or spare track nobody will promote stop here.
    for (const t of [this.next, this.spare]) if (t && t.id !== keep) t.abort?.abort();
    this.next = null;
    this.spare = null;
    this.starving = null;
    this.post({ cmd: "stop", keep: keep || null });
    this.stopElement();
    this.mode = "idle";
    this.loaded = false;
    this.complete = false;
    this.wantPlay = false;
  }

  // Where a seek should have the track by now.
  fenceExpect() {
    const f = this.seekFence;
    return f.pos + (this.wantPlay && !f.waits ? ((performance.now() - f.at) / 1000) * this.rate : 0);
  }

  onWorklet(m) {
    if (this.mode !== "pcm" || !this.cur) return;
    switch (m.type) {
      case "time":
        if (m.id !== this.cur.id) return;
        if (this.seekFence !== null) {
          const off = Math.abs(m.pos - this.fenceExpect()) > SEEK_FENCE_S;
          // A report that never fits must not stop the loading of windows for good.
          if (off && (this.seekFence.waits || performance.now() - this.seekFence.at < SEEK_FENCE_MAX_MS)) return;
          if (off || performance.now() - this.seekFence.at > SEEK_FENCE_MS) this.seekFence = null;
        }
        this.pos = m.pos;
        this.emit({ type: "time", pos: m.pos, dur: this.cur.dur });
        this.maintain(m.pos);
        break;
      case "paused":
        if (m.id !== this.cur.id) return;
        this.pos = this.seekFence !== null && Math.abs(m.pos - this.fenceExpect()) > SEEK_FENCE_S ? this.fenceExpect() : m.pos;
        this.emit({ type: "pause", pos: m.pos });
        break;
      case "ended":
        if (m.id !== this.cur.id) return;
        this.emit({ type: "ended" });
        break;
      case "starved":
        if (m.id !== this.cur.id) return;
        this.starving = m.id;
        // Played to the end of a window before the next one came (a slow link).
        if (this.stream && !this.stream.busy && !this.stream.win.last) this.nextWindow(Math.max(this.stream.win.start, this.stream.win.end - 1));
        this.emit({ type: "waiting" });
        break;
      case "fed":
        if (m.id !== this.cur.id) return;
        this.starving = null;
        if (this.wantPlay) this.emit({ type: "play", pos: m.pos });
        break;
      case "promoteFailed":
        // The worklet lost the track: fetch it the ordinary way.
        if (m.id === this.cur.id && this.loadArgs?.[1] === m.id) {
          const [url, id, , , rate, tape] = this.loadArgs;
          const play = this.wantPlay;
          this.load(url, id, this.pos, play, rate, tape);
        }
        break;
      case "transition": {
        const next = this.next;
        this.cur = { url: next?.url || "", id: m.id, dur: next?.dur || m.dur };
        this.stream = next?.stream || null;
        this.bytes = next?.stream?.bytes || null;
        this.complete = !next?.stream;
        this.abort = next?.abort || null;
        this.next = null;
        this.pos = 0;
        this.seekFence = null;
        this.emit({ type: "transition", id: m.id, pos: 0, dur: this.cur.dur });
        break;
      }
      default:
        break;
    }
  }

  // ---------- fallback: the element route this path replaces ----------

  ensureElement() {
    if (this.el) return this.el;
    const el = new Audio();
    el.preload = "auto";
    el.setAttribute("playsinline", "");
    const own = (fn) => () => { if (this.mode === "element") fn(); };
    el.addEventListener("loadedmetadata", own(() => this.emit({ type: "ready", pos: el.currentTime, dur: el.duration })));
    el.addEventListener("playing", own(() => this.emit({ type: "play", pos: el.currentTime })));
    el.addEventListener("pause", own(() => { if (!el.ended) this.emit({ type: "pause", pos: el.currentTime }); }));
    el.addEventListener("timeupdate", own(() => this.emit({ type: "time", pos: el.currentTime, dur: el.duration })));
    el.addEventListener("seeked", own(() => this.emit({ type: "seeked", pos: el.currentTime })));
    el.addEventListener("waiting", own(() => this.emit({ type: "waiting" })));
    el.addEventListener("ended", own(() => this.emit({ type: "ended" })));
    // A file the element cannot decode is not a network problem: no retries for it.
    // A read error (a range read after a seek fails now and then on a long file) is
    // retried at the place it was asked for, as the plain element path does.
    el.addEventListener("error", own(() => {
      const code = el.error?.code;
      if (code === 2 && this.elRetries < ELEMENT_RETRIES && this.elUrl) {
        this.elRetries += 1;
        const at = this.elTarget ?? (el.currentTime || this.pos || 0);
        dlog("element read error, again at", at.toFixed(1), this.elRetries);
        this.startElement(this.elUrl, at, true);
        return;
      }
      this.emit({ type: "error", code: code >= 3 ? "decode" : "element" });
    }));
    // A read that played again ends the retry budget's count.
    el.addEventListener("playing", own(() => { this.elRetries = 0; this.elTarget = null; }));
    this.el = el;
    return el;
  }

  startElement(url, pos, retry = false) {
    const el = this.ensureElement();
    this.elUrl = url;
    if (!retry) { this.elRetries = 0; this.elTarget = null; }
    if (this.ctx && !this.elSource) {
      try {
        this.elSource = this.ctx.createMediaElementSource(el);
        this.elSource.connect(this.out);
      } catch (err) {
        console.warn("[PCM] element source failed", err);
      }
    }
    this.mode = "element";
    el.preservesPitch = preservesPitchFor(this.tape, this.rate);
    el.playbackRate = this.rate;
    // A seek set at loadedmetadata on a paused WebKit element never completes (no byte
    // is loaded, play() aborts); a media fragment starts the load at the position.
    el.src = pos > 0 ? `${url}#t=${pos.toFixed(3)}` : url;
    if (this.wantPlay) this.playElement();
  }

  // A fresh element may be refused outside a tap; report a pause, the next tap plays it.
  playElement() {
    this.el?.play().catch((err) => {
      if (err?.name === "NotAllowedError" && this.mode === "element") {
        this.emit({ type: "pause", pos: this.el.currentTime });
      }
    });
  }

  stopElement() {
    const el = this.el;
    if (!el || !el.getAttribute("src")) return;
    el.pause();
    el.removeAttribute("src");
    el.load();
  }
}

const backend = new PcmBackend();

export const pcmFacade = new NativeMediaFacade(() => backend, "SF-PCM-AUDIO", { clockWaitsForPlay: true });
backend.facade = pcmFacade;

export function pcmOutputNode(ctx) {
  return backend.outputNode(ctx);
}
