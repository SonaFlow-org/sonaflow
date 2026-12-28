// Plays decoded tracks for the iOS engine path (pcm-player.js). Speed and tape are
// done here, ahead of the DSP chain: WebKit tears the sound when a media element
// that feeds Web Audio plays below rate 1. Needs pcm-worklet-shim.js and
// vendor/soundtouch.js loaded into the same scope first.

const ST = globalThis.soundtouch;
const FEED_FRAMES = 1024;
const FADE_FRAMES = 128;
const REPORT_FRAMES = 4096;
const RATE_EPS = 1e-4;
const MODE_DIRECT = 0;
const MODE_TAPE = 1;
const MODE_STRETCH = 2;

function makeTrack(msg) {
  const l = new Float32Array(msg.left);
  const r = msg.right ? new Float32Array(msg.right) : l;
  // partial: a decoded prefix; its end waits for more samples instead of ending the track.
  // base: the frame the arrays start at (a window of a long file); positions stay absolute.
  const base = Math.max(0, Math.floor(Number(msg.base) || 0));
  return { id: msg.id, l, r, base, length: base + l.length, partial: msg.partial === true };
}

function modeFor(rate, tape) {
  if (Math.abs(rate - 1) < RATE_EPS) return MODE_DIRECT;
  return tape ? MODE_TAPE : MODE_STRETCH;
}

function makeStretcher(rate) {
  const st = new ST.SoundTouch();
  st.stretch.setParameters(sampleRate, 0, 0, 8);
  st.pitch = 1;
  st.rate = 1;
  st.tempo = rate;
  return st;
}

// 4-point Hermite: the tape path resamples with it.
function hermite(a, x, f, len) {
  const last = len - 1;
  const xm1 = a[x > 0 ? x - 1 : 0];
  const x0 = a[x];
  const x1 = a[x + 1 <= last ? x + 1 : last];
  const x2 = a[x + 2 <= last ? x + 2 : last];
  const c = (x1 - xm1) * 0.5;
  const v = x0 - x1;
  const w = c + v;
  const k = w + v + (x2 - x0) * 0.5;
  const b = w + k;
  return ((k * f - b) * f + c) * f + x0;
}

class PcmPlayer extends AudioWorkletProcessor {
  constructor() {
    super();
    this.cur = null;
    this.next = null;
    this.spare = null;
    this.starved = false;
    this.sinceEnd = FADE_FRAMES;
    this.lastL = 0;
    this.lastR = 0;
    this.endL = 0;
    this.endR = 0;
    this.pos = 0;
    this.feed = 0;
    this.st = null;
    this.playing = false;
    this.rate = 1;
    this.tape = true;
    this.gain = 0;
    this.dir = 0;
    this.jumpTo = null;
    this.pendingRate = null;
    this.stopAfterFade = false;
    this.sinceReport = 0;
    this.inter = new Float32Array(FEED_FRAMES * 2);
    this.buf = new Float32Array(256 * 2);
    this.port.onmessage = (e) => this.onMessage(e.data || {});
  }

  mode() {
    return modeFor(this.rate, this.tape);
  }

  // Direct and tape keep the playhead in `pos`; the stretcher holds audio in its
  // queues, so there the playhead is what was fed minus what still waits.
  playhead() {
    if (this.mode() !== MODE_STRETCH || !this.st) return this.pos;
    const st = this.st;
    const queued = st.inputBuffer.frameCount + st._intermediateBuffer.frameCount +
      st.outputBuffer.frameCount * this.rate;
    return Math.max(0, this.feed - queued);
  }

  jump(frame) {
    this.pos = frame;
    this.feed = Math.floor(frame);
    this.st = null;
  }

  report() {
    this.sinceReport = 0;
    if (!this.cur) return;
    this.port.postMessage({ type: "time", id: this.cur.id, pos: this.playhead() / sampleRate });
  }

  onMessage(m) {
    switch (m.cmd) {
      case "load":
      case "promote":
        if (m.cmd === "promote") {
          const ready = [this.spare, this.next].find((t) => t && t.id === m.id);
          if (!ready) {
            this.port.postMessage({ type: "promoteFailed", id: m.id });
            break;
          }
          this.cur = ready;
          this.spare = null;
        } else {
          this.cur = makeTrack(m);
        }
        this.starved = false;
        // A window of the track playing (a seek): the queued next one stays.
        if (!m.sameTrack) this.next = null;
        this.jumpTo = null;
        this.pendingRate = null;
        this.stopAfterFade = false;
        this.playing = false;
        this.gain = 0;
        this.dir = 0;
        this.jump(Math.max(0, (Number(m.pos) || 0) * sampleRate));
        this.report();
        break;
      case "extend": {
        // Same samples up to the old end: swapping the arrays is seamless.
        const t = this.cur;
        if (!t || t.id !== m.id) break;
        const more = makeTrack(m);
        // Silent at its end, with no seek or speed change under way: the sound fades back in.
        const dry = this.starved && this.sinceEnd > 0 && this.jumpTo === null && this.pendingRate === null;
        t.l = more.l;
        t.r = more.r;
        t.base = more.base;
        t.length = more.length;
        t.partial = more.partial;
        // A window's samples sit this many frames off in the whole decode.
        const shift = Number(m.shift) || 0;
        if (shift) {
          this.pos = Math.max(0, this.pos + shift);
          this.feed = Math.max(0, this.feed + shift);
          if (this.jumpTo !== null) this.jumpTo = Math.max(0, this.jumpTo + shift);
        }
        if (this.starved) {
          this.starved = false;
          if (dry && this.playing && !this.stopAfterFade) { this.gain = 0; this.dir = 1; }
          this.port.postMessage({ type: "fed", id: t.id, pos: this.playhead() / sampleRate });
        }
        break;
      }
      case "queue":
        this.next = makeTrack(m);
        break;
      case "clearNext":
        this.next = null;
        break;
      case "park":
        this.spare = this.next;
        this.next = null;
        break;
      case "unpark":
        if (this.spare) this.next = this.spare;
        this.spare = null;
        break;
      case "dropSpare":
        this.spare = null;
        break;
      case "play":
        if (!this.cur) break;
        this.stopAfterFade = false;
        if (!this.playing) {
          this.playing = true;
          this.gain = 0;
        }
        if (this.jumpTo === null && this.pendingRate === null) this.dir = 1;
        break;
      case "pause":
        if (!this.playing) break;
        this.stopAfterFade = true;
        this.settle();
        break;
      case "seek":
        this.jumpTo = Math.max(0, (Number(m.pos) || 0) * sampleRate);
        this.settle();
        break;
      case "rate": {
        const rate = Number(m.rate) > 0 ? Number(m.rate) : 1;
        const tape = m.tape !== false;
        if (modeFor(rate, tape) === this.mode() && this.pendingRate === null) {
          this.rate = rate;
          this.tape = tape;
          if (this.st) this.st.tempo = rate;
          break;
        }
        this.pendingRate = { rate, tape };
        this.settle();
        break;
      }
      case "stop": {
        const keep = m.keep ? [this.next, this.spare].find((t) => t && t.id === m.keep) : null;
        this.spare = keep || null;
        this.starved = false;
        this.cur = null;
        this.next = null;
        this.st = null;
        this.playing = false;
        this.jumpTo = null;
        this.pendingRate = null;
        this.stopAfterFade = false;
        break;
      }
      default:
        break;
    }
  }

  // Out of samples: let the last ones die away, a stop at full level is a click.
  dieAway(L, R, from, n) {
    if (this.sinceEnd >= FADE_FRAMES) return;
    if (this.sinceEnd === 0) {
      this.endL = from > 0 ? L[from - 1] : this.lastL;
      this.endR = from > 0 ? R[from - 1] : this.lastR;
    }
    for (let i = from; i < n && this.sinceEnd < FADE_FRAMES; i += 1) {
      this.sinceEnd += 1;
      const g = 1 - this.sinceEnd / FADE_FRAMES;
      L[i] = this.endL * g;
      R[i] = this.endR * g;
    }
  }

  starve() {
    if (this.starved || !this.cur) return;
    this.starved = true;
    this.port.postMessage({ type: "starved", id: this.cur.id });
  }

  // A jump in the signal is a click: fade out first when something is audible.
  settle() {
    if (!this.playing || this.gain <= 0) this.applyPending();
    else this.dir = -1;
  }

  applyPending() {
    if (this.pendingRate) {
      const at = this.playhead();
      this.rate = this.pendingRate.rate;
      this.tape = this.pendingRate.tape;
      this.pendingRate = null;
      if (this.jumpTo === null) this.jump(at);
    }
    if (this.jumpTo !== null) {
      this.jump(this.jumpTo);
      this.jumpTo = null;
      if (this.starved && this.cur && this.pos < this.cur.length) {
        this.starved = false;
        this.port.postMessage({ type: "fed", id: this.cur.id, pos: this.playhead() / sampleRate });
      }
    }
    if (this.stopAfterFade) {
      this.stopAfterFade = false;
      this.playing = false;
      this.gain = 0;
      this.dir = 0;
      if (this.cur) {
        this.port.postMessage({ type: "paused", id: this.cur.id, pos: this.playhead() / sampleRate });
      }
    }
    this.report();
    if (this.playing) this.dir = 1;
  }

  // The current track ran out: the queued one takes over without a gap, or
  // playback ends.
  advance() {
    const done = this.cur;
    if (this.next) {
      this.cur = this.next;
      this.next = null;
      this.pos = Math.max(0, this.pos - done.length);
      this.feed = 0;
      this.port.postMessage({ type: "transition", id: this.cur.id, dur: this.cur.length / sampleRate });
      this.sinceReport = 0;
      return true;
    }
    this.playing = false;
    this.gain = 0;
    this.dir = 0;
    this.pos = done.length;
    this.st = null;
    this.port.postMessage({ type: "ended", id: done.id });
    return false;
  }

  renderPlain(L, R, n) {
    const tape = this.mode() === MODE_TAPE;
    let i = 0;
    while (i < n) {
      const t = this.cur;
      if (!t) break;
      if (tape) {
        const rate = this.rate;
        const len = t.length;
        const b = t.base;
        let p = Math.max(this.pos, b);
        while (i < n && p < len) {
          const x = p | 0;
          const f = p - x;
          L[i] = hermite(t.l, x - b, f, len - b);
          R[i] = hermite(t.r, x - b, f, len - b);
          p += rate;
          i += 1;
        }
        this.pos = p;
      } else {
        const at = Math.max(Math.floor(this.pos), t.base);
        const k = Math.min(n - i, t.length - at);
        if (k > 0) {
          L.set(t.l.subarray(at - t.base, at - t.base + k), i);
          R.set(t.r.subarray(at - t.base, at - t.base + k), i);
          i += k;
          this.pos = at + k;
        }
      }
      if (this.pos >= t.length) {
        if (t.partial) { this.starve(); break; }
        if (!this.advance()) break;
      }
    }
    const end = i;
    for (; i < n; i += 1) { L[i] = 0; R[i] = 0; }
    if (end > 0) this.sinceEnd = 0;
    if (this.starved && end < n) this.dieAway(L, R, end, n);
  }

  renderStretch(L, R, n) {
    if (!this.st) this.st = makeStretcher(this.rate);
    const st = this.st;
    const inter = this.inter;
    while (st.outputBuffer.frameCount < n) {
      const t = this.cur;
      if (!t) break;
      if (this.feed >= t.length) {
        if (t.partial) { this.starve(); break; }
        if (this.next) {
          // The next track goes through the same stretcher: no gap at the seam.
          this.advance();
          continue;
        }
        if (this.playhead() >= t.length) {
          this.advance();
          break;
        }
        // Flush the tail with silence until the playhead passes the end.
        inter.fill(0);
        st.inputBuffer.putSamples(inter, 0, FEED_FRAMES);
        this.feed += FEED_FRAMES;
        st.process();
        continue;
      }
      if (this.feed < t.base) this.feed = t.base;
      const k = Math.min(FEED_FRAMES, t.length - this.feed);
      const l = t.l;
      const r = t.r;
      for (let j = 0, s = this.feed - t.base; j < k; j += 1, s += 1) {
        inter[2 * j] = l[s];
        inter[2 * j + 1] = r[s];
      }
      st.inputBuffer.putSamples(inter, 0, k);
      this.feed += k;
      st.process();
    }
    if (this.buf.length < n * 2) this.buf = new Float32Array(n * 2);
    const have = Math.min(n, st.outputBuffer.frameCount);
    const buf = this.buf;
    if (have > 0) st.outputBuffer.receiveSamples(buf, have);
    for (let j = 0; j < have; j += 1) {
      L[j] = buf[2 * j];
      R[j] = buf[2 * j + 1];
    }
    for (let j = have; j < n; j += 1) { L[j] = 0; R[j] = 0; }
    if (have > 0) this.sinceEnd = 0;
    if (this.starved && have < n) this.dieAway(L, R, have, n);
  }

  process(inputs, outputs) {
    const out = outputs[0];
    const L = out[0];
    const R = out[1] || out[0];
    const n = L.length;
    if (!this.cur || !this.playing) {
      L.fill(0);
      if (R !== L) R.fill(0);
      return true;
    }
    if (this.mode() === MODE_STRETCH) this.renderStretch(L, R, n);
    else this.renderPlain(L, R, n);
    this.lastL = L[n - 1];
    this.lastR = R[n - 1];

    for (let i = 0; i < n; i += 1) {
      if (this.dir !== 0) {
        this.gain += this.dir / FADE_FRAMES;
        if (this.gain >= 1) {
          this.gain = 1;
          this.dir = 0;
        } else if (this.gain <= 0) {
          this.gain = 0;
          this.dir = 0;
          for (let j = i; j < n; j += 1) { L[j] = 0; R[j] = 0; }
          this.applyPending();
          break;
        }
      }
      if (this.gain !== 1) {
        L[i] *= this.gain;
        R[i] *= this.gain;
      }
    }

    this.sinceReport += n;
    if (this.sinceReport >= REPORT_FRAMES) this.report();
    return true;
  }
}

registerProcessor("sf-pcm-player", PcmPlayer);
