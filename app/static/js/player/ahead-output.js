// Output side of the ahead path: ahead-worker.js renders the track
// through the player's processors and the Rust chain ~LOOKAHEAD_S ahead; this
// module schedules the chunks as AudioBufferSourceNodes, which Chrome plays on its
// own output thread with no AudioWorklet in the graph.
//
// The worker is driven with the same messages as the pcm-worklet node (port) and
// the dsp-worklet node (dspPort), so pcm-player.js and wasm-engine.js talk to it as
// to those nodes. Anything that must be heard at once (play, pause, seek, speed, a
// new track, an effect change) cuts the scheduled future and re-renders from there.
//
// A silent looping element keeps Chrome's media session: the foreground service
// that stops Android from freezing the browser (it needs a media longer than 5 s),
// and the audio-focus pauses of calls and the camera, reported through hooks.
// Debug log: localStorage sf_debug_ahead = "1".

import { Settings } from "../modules/storage-sync.js";
import { aheadByDefault } from "./share-page.js";

const LOOKAHEAD_S = 1.5;
const CHUNK = 2048;
// The cut lands this far ahead of now, past what the output has already taken.
const CUT_S = 0.04;
const XFADE_S = 0.008;
const START_S = 0.03;
const HOLDER_SECONDS = 30;

// Heard at once: one cut per command.
const CUT_CMDS = new Set(["load", "promote", "play", "pause", "seek", "stop"]);
// A slider sends tens of these a second, and speed sends one to each side: re-render
// at most every CUT_GAP_MS, with the latest values (each cut restarts the schedule).
const DRAG_CMDS = new Set(["rate"]);
const DSP_CUT_TYPES = new Set(["param", "snapshot"]);
const CUT_GAP_MS = 100;
// A rendered block this close to a seek target means the seek is in the output.
const SEEK_HEARD_S = 0.3;

function dlog(...args) {
  let on = false;
  try { on = localStorage.getItem("sf_debug_ahead") === "1"; } catch {}
  if (on) console.log("[Ahead]", ...args);
}

/** Decided once at import, like the other path choices; changing it needs a reload. */
const _wanted = (() => {
  try {
    return typeof window !== "undefined" &&
      typeof window.SonaFlowPlayer === "undefined" &&
      window.isSecureContext === true &&
      typeof Worker !== "undefined" &&
      typeof WebAssembly === "object" &&
      Settings.get("sf_ahead_engine", aheadByDefault) === true &&
      Settings.get("sf_dsp_engine", null) !== "webaudio" &&
      Settings.get("sf_direct_audio", false) !== true;
  } catch {
    return false;
  }
})();

export function usesAheadPath() {
  return _wanted;
}

function silentWavUrl(seconds) {
  const rate = 8000;
  const n = rate * seconds;
  const buf = new ArrayBuffer(44 + n * 2);
  const v = new DataView(buf);
  const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  w(0, "RIFF"); v.setUint32(4, 36 + n * 2, true); w(8, "WAVEfmt ");
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true);
  v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  w(36, "data"); v.setUint32(40, n * 2, true);
  return URL.createObjectURL(new Blob([buf], { type: "audio/wav" }));
}

class AheadOutput {
  constructor(ctx) {
    this.ctx = ctx;
    this.sr = ctx.sampleRate;
    this.out = ctx.createGain();
    this.hooks = {};
    this.gen = 0;
    this.requested = 0;
    this.next = null;
    this.recs = [];
    this.timers = [];
    this.fadeIn = false;
    this.active = false;
    this.lateStarts = 0;
    this.receivedThisGen = 0;
    // A seek sent but not yet heard, and whether play or pause was asked last: a cut
    // that lands inside the seek's fade-out rewinds to the old place.
    this.pendingSeek = null;
    this.wantPlaying = false;
    // The player ran out of decoded audio: what is scheduled ahead is silence.
    this.starved = false;
    this.cutTimer = 0;
    this.lastCutAt = -Infinity;
    this.port = { onmessage: null, postMessage: (m, t) => this.toPcm(m, t) };
    this.dspPort = { onmessage: null, postMessage: (m, t) => this.toDsp(m, t) };
    this.worker = new Worker(new URL("./ahead-worker.js", import.meta.url), { type: "module" });
    this.worker.onmessage = (e) => this.onWorker(e.data || {});
    this.worker.onerror = (e) => console.warn("[Ahead] worker error", e?.message || e);
    this.worker.postMessage({ type: "init", sampleRate: this.sr });
    this.holder = new Audio(silentWavUrl(HOLDER_SECONDS));
    this.holder.loop = true;
    this.holderBusy = 0;
    this.holder.addEventListener("pause", () => this.onHolder("pause"));
    this.holder.addEventListener("play", () => this.onHolder("play"));
  }

  connect(node) { this.out.connect(node); }
  disconnect() { try { this.out.disconnect(); } catch {} }

  // ---------- commands in ----------

  toPcm(m, transfer) {
    const cmd = m?.cmd;
    if (cmd === "play") this.wantPlaying = true;
    if (cmd === "pause" || cmd === "stop") this.wantPlaying = false;
    if (cmd === "load" || cmd === "promote" || cmd === "stop") this.pendingSeek = null;
    if (CUT_CMDS.has(cmd)) this.cut();
    else if (DRAG_CMDS.has(cmd)) this.cutSoon();
    if (cmd === "seek") this.pendingSeek = Number(m.pos) || 0;
    if (m?.cmd === "play" || m?.cmd === "load" || m?.cmd === "promote") this.active = true;
    if (m?.cmd === "play") this.holderSet(true);
    // Only a real pause releases the holder: a track switch sends "stop" too, and a
    // paused holder in the background loses Chrome's foreground service for good.
    if (m?.cmd === "pause") this.holderSet(false);
    // More audio for a starved track: drop the silence queued meanwhile. Cut first,
    // so the "fed" it answers with carries the new generation.
    if (cmd === "extend" && (this.starved || m.shift)) { this.starved = false; this.cut(); }
    this.worker.postMessage({ type: "pcm", m }, transfer || []);
    if (cmd === "load" || cmd === "promote" || cmd === "stop") this.starved = false;
    this.grant();
  }

  toDsp(m, transfer) {
    this.worker.postMessage({ type: "dsp", m }, transfer || []);
    if (DSP_CUT_TYPES.has(m?.type)) this.cutSoon();
  }

  // Trailing throttle: the values already went to the worker, the cut makes them heard.
  cutSoon() {
    if (this.cutTimer) return;
    const wait = Math.max(0, CUT_GAP_MS - (performance.now() - this.lastCutAt));
    this.cutTimer = setTimeout(() => {
      this.cutTimer = 0;
      this.cut();
      this.grant();
    }, wait);
  }

  // ---------- media session holder ----------

  holderSet(play) {
    const h = this.holder;
    if (play === !h.paused) return;
    this.holderBusy++;
    if (play) h.play().catch(() => {}).finally(() => { this.holderBusy--; });
    else { h.pause(); this.holderBusy--; }
  }

  // A pause or play we did not ask for is the system's: a call, the camera, Chrome
  // resuming after a transient focus loss.
  onHolder(type) {
    if (this.holderBusy > 0) return;
    dlog("holder", type, "by the system");
    if (type === "pause") this.hooks.onSystemPause?.();
    else this.hooks.onSystemPlay?.();
  }

  // ---------- schedule ----------

  // Where the track is at context time t, from the blocks the worker reported.
  // Only blocks of the current generation: an older one is what a load or seek just
  // replaced, and rewinding to it undid them.
  playheadAt(t) {
    for (const r of this.recs) {
      if (r.gen !== this.gen || t < r.start || t >= r.end) continue;
      const frames = (t - r.start) * this.sr;
      const b = Math.min(r.ids.length - 1, Math.floor(frames / 128));
      const id = r.ids[b];
      const within = (frames - b * 128) / this.sr;
      return { id, playing: !!r.playing[b], pos: r.pos[b] + (r.playing[b] ? within * r.rates[b] : 0) };
    }
    return null;
  }

  cut() {
    if (this.cutTimer) { clearTimeout(this.cutTimer); this.cutTimer = 0; }
    this.lastCutAt = performance.now();
    const ctx = this.ctx;
    const at = ctx.currentTime + CUT_S;
    const head = this.playheadAt(at);
    this.gen += 1;
    this.requested = 0;
    this.receivedThisGen = 0;
    for (const r of this.recs) {
      if (r.start >= at) {
        try { r.src.stop(); } catch {}
      } else if (r.end > at) {
        try {
          r.gain.gain.setValueAtTime(1, at);
          r.gain.gain.linearRampToValueAtTime(0, at + XFADE_S);
          r.src.stop(at + XFADE_S);
        } catch {}
      }
    }
    this.recs = this.recs.filter((r) => r.start < at);
    this.timers = this.timers.filter((t) => {
      if (t.at >= at) { clearTimeout(t.id); return false; }
      return true;
    });
    const scheduled = this.next !== null && this.next > ctx.currentTime;
    this.next = scheduled ? at : null;
    this.fadeIn = scheduled;
    this.worker.postMessage({ type: "rewind", gen: this.gen, id: head ? head.id : null, pos: head ? head.pos : 0, playing: !!head && head.playing && this.wantPlaying });
    // The rewind went back to before a seek the output has not played yet: ask again.
    if (this.pendingSeek !== null) this.worker.postMessage({ type: "pcm", m: { cmd: "seek", pos: this.pendingSeek } });
    dlog("cut", head ? `${head.id} @${head.pos.toFixed(2)}` : "(idle)");
  }

  grant() {
    if (!this.active) return;
    const now = this.ctx.currentTime;
    const ahead = this.next === null ? 0 : Math.max(0, this.next - now);
    const need = LOOKAHEAD_S - ahead - (this.requested - this.receivedThisGen) / this.sr;
    if (need <= 0) return;
    this.requested += Math.ceil((need * this.sr) / CHUNK) * CHUNK;
    this.worker.postMessage({ type: "credit", gen: this.gen, upTo: this.requested });
  }

  onWorker(msg) {
    if (msg.type === "dsp") { this.dspPort.onmessage?.({ data: msg.m }); return; }
    if (msg.type === "fatal") { console.warn("[Ahead] worker failed", msg.error); return; }
    if (msg.type === "events") {
      if (msg.gen === this.gen) for (const ev of msg.events) this.port.onmessage?.({ data: ev.m });
      return;
    }
    if (msg.type !== "chunk") return;
    if (msg.gen !== this.gen) return;
    this.receivedThisGen += msg.L.length;
    if (this.pendingSeek !== null && msg.playing.some((on, b) => on && Math.abs(msg.pos[b] - this.pendingSeek) < SEEK_HEARD_S)) {
      this.pendingSeek = null;
    }
    this.schedule(msg);
    // Nothing plays and nothing fades: stop rendering silence.
    if (!msg.playing[msg.playing.length - 1] && !this.wantsMore()) this.active = false;
    this.grant();
  }

  wantsMore() {
    return !this.holder.paused;
  }

  schedule(msg) {
    const ctx = this.ctx;
    const now = ctx.currentTime;
    const len = msg.L.length;
    if (this.next === null || this.next < now + 0.005) {
      if (this.next !== null) { this.lateStarts += 1; dlog("late chunk, restarting the schedule"); }
      this.next = now + START_S;
    }
    const buf = new AudioBuffer({ length: len, numberOfChannels: 2, sampleRate: this.sr });
    buf.copyToChannel(msg.L, 0);
    buf.copyToChannel(msg.R, 1);
    const src = ctx.createBufferSource();
    src.buffer = buf;
    const gain = ctx.createGain();
    src.connect(gain);
    gain.connect(this.out);
    const start = this.next;
    if (this.fadeIn) {
      gain.gain.setValueAtTime(0, start);
      gain.gain.linearRampToValueAtTime(1, start + XFADE_S);
      this.fadeIn = false;
    }
    src.start(start);
    const rec = { gen: msg.gen, src, gain, start, end: start + len / this.sr, ids: msg.ids, pos: msg.pos, playing: msg.playing, rates: msg.rates };
    this.recs.push(rec);
    this.next = rec.end;
    src.onended = () => {
      this.recs = this.recs.filter((r) => r !== rec);
      try { gain.disconnect(); } catch {}
      this.grant();
    };
    // The player's messages (time, ended, transition, paused) are heard, not rendered:
    // deliver each when its sample plays.
    for (const ev of msg.events) {
      if (ev.m?.type === "starved") this.starved = true;
      else if (ev.m?.type === "fed") this.starved = false;
      const at = start + ev.at / this.sr;
      const t = { at, id: 0 };
      t.id = setTimeout(() => {
        this.timers = this.timers.filter((x) => x !== t);
        this.port.onmessage?.({ data: ev.m });
      }, Math.max(0, (at - now) * 1000));
      this.timers.push(t);
    }
  }
}

const _outputs = new WeakMap();

/** The ahead output of a context, created on first use (the chain may ask first). */
export function aheadOutput(ctx) {
  let o = _outputs.get(ctx);
  if (!o) {
    o = new AheadOutput(ctx);
    _outputs.set(ctx, o);
  }
  return o;
}
