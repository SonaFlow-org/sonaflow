// AnalyserNode-compatible shim fed by precomputed spectrum frames.
// On iOS playback stays on the native <audio> element (no live AudioContext —
// Web Audio dies on screen lock there); spectrum-precompute.js computes frames
// offline and this module serves them to visualizers by media currentTime.

import { state } from "./state.js";
import { getActiveMedia } from "./ui.js";

export const SPECTRUM_FPS = 30;
export const SPECTRUM_BINS = 1024;
export const DECODE_SAMPLE_RATE = 22050;

const MAX_TRACK_ENTRIES = 2;
const DECAY_FACTOR = 217; // ~0.85 in 8.8 fixed point

// key -> { fps, bins, sampleRate, numFrames, computedFrames, data: Uint8Array }
const _tracks = new Map();
let _activeKey = null;

function _touch(key) {
  const entry = _tracks.get(key);
  if (!entry) return null;
  _tracks.delete(key);
  _tracks.set(key, entry);
  return entry;
}

export function setSpectrumFrames(key, { numFrames, sampleRate }) {
  if (!key || !Number.isFinite(numFrames) || numFrames <= 0) return;
  _tracks.delete(key);
  while (_tracks.size >= MAX_TRACK_ENTRIES) {
    _tracks.delete(_tracks.keys().next().value);
  }
  _tracks.set(key, {
    fps: SPECTRUM_FPS,
    bins: SPECTRUM_BINS,
    sampleRate: sampleRate || DECODE_SAMPLE_RATE,
    numFrames,
    computedFrames: 0,
    data: new Uint8Array(numFrames * SPECTRUM_BINS),
  });
}

export function appendSpectrumFrames(key, startFrame, bytes) {
  const entry = _tracks.get(key);
  if (!entry || !bytes) return;
  const frames = Math.floor(bytes.length / entry.bins);
  if (frames <= 0 || startFrame < 0 || startFrame >= entry.numFrames) return;
  const usable = Math.min(frames, entry.numFrames - startFrame);
  entry.data.set(bytes.subarray(0, usable * entry.bins), startFrame * entry.bins);
  if (startFrame <= entry.computedFrames) {
    entry.computedFrames = Math.max(entry.computedFrames, startFrame + usable);
  }
}

export function activateTrackFrames(key) {
  _activeKey = key || null;
  if (key) _touch(key);
}

export function hasFramesFor(key) {
  return !!key && _tracks.has(key);
}

export function dropTrackFrames(key) {
  _tracks.delete(key);
  if (_activeKey === key) _activeKey = null;
}

export class FakeAnalyser {
  constructor() {
    this._fftSize = 2048;
    this.smoothingTimeConstant = 0.8; // accepted, inert: smoothing is baked offline
    this.minDecibels = -85;
    this.maxDecibels = -30;
    this._prev = new Uint8Array(SPECTRUM_BINS);
    this.context = {
      sampleRate: DECODE_SAMPLE_RATE,
      get currentTime() { return performance.now() / 1000; },
    };
    // piano88 reads sampleRate off the ctx constructor arg, campfire off analyser.context
    this.sampleRate = DECODE_SAMPLE_RATE;
    this._isFake = true;
  }

  get fftSize() { return this._fftSize; }
  set fftSize(v) {
    if (v >= 32 && v <= 4096 && (v & (v - 1)) === 0) this._fftSize = v;
  }

  get frequencyBinCount() { return this._fftSize / 2; }

  _decayInto(arr, n) {
    const prev = this._prev;
    for (let i = 0; i < n; i++) {
      const v = (prev[i] * DECAY_FACTOR) >> 8;
      prev[i] = v;
      arr[i] = v;
    }
  }

  getByteFrequencyData(arr) {
    const bins = this.frequencyBinCount;
    const n = Math.min(arr.length, bins);
    const entry = _activeKey ? _tracks.get(_activeKey) : null;
    if (!entry || entry.computedFrames <= 0) { this._decayInto(arr, n); return; }

    const mel = getActiveMedia();
    const t = (state.mediaTimeOffset || 0) + (mel?.currentTime || 0);
    const pos = Math.max(0, t * entry.fps);
    const last = entry.computedFrames - 1;
    let i0 = Math.floor(pos);
    if (i0 > last) { this._decayInto(arr, n); return; }
    const i1 = Math.min(i0 + 1, last);
    const frac = Math.min(1, Math.max(0, pos - i0));

    const src0 = i0 * entry.bins;
    const src1 = i1 * entry.bins;
    const data = entry.data;
    const prev = this._prev;
    // group>1 (power-save fftSize): max-aggregate stored bins down to the coarser grid
    const group = Math.max(1, Math.floor(entry.bins / bins));

    for (let i = 0; i < n; i++) {
      let v;
      if (group === 1) {
        v = data[src0 + i] + (data[src1 + i] - data[src0 + i]) * frac;
      } else {
        let m0 = 0, m1 = 0;
        const base = i * group;
        for (let g = 0; g < group; g++) {
          const a = data[src0 + base + g];
          const b = data[src1 + base + g];
          if (a > m0) m0 = a;
          if (b > m1) m1 = b;
        }
        v = m0 + (m1 - m0) * frac;
      }
      const byte = v | 0;
      prev[i] = byte;
      arr[i] = byte;
    }
  }

  getByteTimeDomainData(arr) {
    arr.fill(128); // no time-domain source; neutral waveform
  }
}
