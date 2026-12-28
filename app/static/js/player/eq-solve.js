// Graphic EQ band gains from the curve the sliders describe.
//
// The engines run 31 peaking filters about an octave wide, a third of an octave
// apart, so neighbours add up: the same number on three adjacent bands is not
// that number in the sound. This module takes the wanted curve (dB at the band
// centres) and finds the 31 filter gains whose summed response follows it, at
// the centres and half way between them. Pure functions, no DOM, no storage
// (tools/check-eq-solve.mjs runs them under plain node).

export const EQ_Q = 1.4;
export const EQ_FILTER_GAIN_LIMIT_DB = 18;
const DEFAULT_RATE = 48000;
const DAMPING = 0.02;
const MAX_ITERATIONS = 10;
const DONE_DB = 0.02;
const FLAT_DB = 1e-4;
// Close to Nyquist a bell narrows and the top bands cannot fill the gaps
// between them; those points count for little so they do not bend the rest.
const TOP_FULL = 0.3;
const TOP_FADE = 0.12;
const TOP_FLOOR = 0.03;
const BETWEEN_WEIGHT = 0.6;

const _solvers = new Map();
// Settings are re-read on hot paths; the same curve is not solved twice.
const _solved = new Map();
const SOLVED_KEEP = 8;

function buildPoints(freqs) {
  const points = [];
  for (let i = 0; i < freqs.length; i += 1) {
    points.push({ freq: freqs[i], lo: i, hi: i, t: 0 });
    if (i + 1 < freqs.length) points.push({ freq: Math.sqrt(freqs[i] * freqs[i + 1]), lo: i, hi: i + 1, t: 0.5 });
  }
  return points;
}

function invert(matrix) {
  const n = matrix.length;
  const a = matrix.map((row, i) => [...row, ...Array.from({ length: n }, (_, j) => (i === j ? 1 : 0))]);
  for (let c = 0; c < n; c += 1) {
    let p = c;
    for (let r = c + 1; r < n; r += 1) if (Math.abs(a[r][c]) > Math.abs(a[p][c])) p = r;
    [a[c], a[p]] = [a[p], a[c]];
    const d = a[c][c];
    for (let j = 0; j < 2 * n; j += 1) a[c][j] /= d;
    for (let r = 0; r < n; r += 1) {
      if (r === c) continue;
      const m = a[r][c];
      if (m) for (let j = 0; j < 2 * n; j += 1) a[r][j] -= m * a[c][j];
    }
  }
  return a.map((row) => row.slice(n));
}

// One solver per (band grid, sample rate): the trigonometry and the step
// matrix are computed once, a solve is then a few thousand multiplies.
function createSolver(freqs, sampleRate) {
  const n = freqs.length;
  const fs = sampleRate > 0 ? sampleRate : DEFAULT_RATE;
  const bands = freqs.map((f) => {
    const w0 = (2 * Math.PI * Math.min(f, fs * 0.499)) / fs;
    return { alpha: Math.sin(w0) / (2 * EQ_Q), cos: Math.cos(w0) };
  });
  const trig = (f) => {
    const w = (2 * Math.PI * Math.min(f, fs * 0.499)) / fs;
    return { c1: Math.cos(w), s1: Math.sin(w), c2: Math.cos(2 * w), s2: Math.sin(2 * w) };
  };
  // dB of one RBJ peaking section (the Web Audio / engine formula) at a point.
  const bandDb = (band, gainDb, p) => {
    if (Math.abs(gainDb) < FLAT_DB) return 0;
    const A = Math.pow(10, gainDb / 40);
    const b1 = -2 * band.cos;
    const up = band.alpha * A;
    const dn = band.alpha / A;
    const nr = (1 + up) + b1 * p.c1 + (1 - up) * p.c2;
    const ni = b1 * p.s1 + (1 - up) * p.s2;
    const dr = (1 + dn) + b1 * p.c1 + (1 - dn) * p.c2;
    const di = b1 * p.s1 + (1 - dn) * p.s2;
    return 10 * Math.log10((nr * nr + ni * ni) / (dr * dr + di * di));
  };
  const responseAt = (gains, p) => {
    let sum = 0;
    for (let i = 0; i < n; i += 1) sum += bandDb(bands[i], gains[i], p);
    return sum;
  };

  const points = buildPoints(freqs).map((pt) => ({
    ...pt,
    ...trig(pt.freq),
    // The centres carry the numbers on the sliders; the points between only
    // keep the line from sagging or bulging.
    weight: (pt.t ? BETWEEN_WEIGHT : 1) * Math.max(TOP_FLOOR, Math.min(1, 1 - (pt.freq / fs - TOP_FULL) / TOP_FADE)),
  }));
  const m = points.length;
  const B = points.map((p) => bands.map((band) => bandDb(band, 1, p)));
  const normal = Array.from({ length: n }, (_, i) => Array.from({ length: n }, (_, j) => {
    let s = i === j ? DAMPING : 0;
    for (let k = 0; k < m; k += 1) s += points[k].weight * B[k][i] * B[k][j];
    return s;
  }));
  const inverse = invert(normal);
  const step = inverse.map((row) => points.map((_, k) => {
    let s = 0;
    for (let j = 0; j < n; j += 1) s += row[j] * B[k][j];
    return s * points[k].weight;
  }));

  const errors = (gains, wanted) => {
    const e = new Array(m);
    let sq = 0;
    for (let k = 0; k < m; k += 1) {
      e[k] = wanted[k] - responseAt(gains, points[k]);
      sq += points[k].weight * e[k] * e[k];
    }
    return { e, sq };
  };

  function solve(target) {
    const wanted = points.map((p) => target[p.lo] + (target[p.hi] - target[p.lo]) * p.t);
    let gains = new Array(n).fill(0);
    if (!wanted.some((v) => Math.abs(v) >= FLAT_DB)) return gains;
    let state = errors(gains, wanted);
    for (let it = 0; it < MAX_ITERATIONS; it += 1) {
      if (Math.sqrt(state.sq / m) < DONE_DB) break;
      const delta = step.map((row) => {
        let s = 0;
        for (let k = 0; k < m; k += 1) s += row[k] * state.e[k];
        return s;
      });
      // A full step can overshoot where the bells stop adding linearly:
      // shorten it until the fit improves.
      let scale = 1;
      let next = null;
      let nextState = null;
      for (let tries = 0; tries < 5; tries += 1) {
        next = gains.map((g, i) => Math.max(-EQ_FILTER_GAIN_LIMIT_DB, Math.min(EQ_FILTER_GAIN_LIMIT_DB, g + delta[i] * scale)));
        nextState = errors(next, wanted);
        if (nextState.sq < state.sq) break;
        scale /= 2;
        next = null;
      }
      if (!next) break;
      gains = next;
      state = nextState;
    }
    return gains.map((g) => Math.round(g * 1000) / 1000);
  }

  function response(gains, atFreqs) {
    return atFreqs.map((f) => responseAt(gains, trig(f)));
  }

  return { solve, response };
}

function solverFor(freqs, sampleRate) {
  const rate = sampleRate > 0 ? sampleRate : DEFAULT_RATE;
  const key = rate + ":" + freqs.join(",");
  let solver = _solvers.get(key);
  if (!solver) {
    solver = createSolver(freqs, rate);
    _solvers.set(key, solver);
  }
  return solver;
}

const _num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

/// Wanted curve { freq: dB } -> filter gains { freq: dB } for the same bands.
export function solveEqBands(targetMap, freqs, sampleRate) {
  const target = freqs.map((f) => _num(targetMap?.[f]));
  const key = (sampleRate > 0 ? sampleRate : DEFAULT_RATE) + ":" + freqs.length + ":" + target.join(",");
  let gains = _solved.get(key);
  if (!gains) {
    gains = solverFor(freqs, sampleRate).solve(target);
    if (_solved.size >= SOLVED_KEEP) _solved.delete(_solved.keys().next().value);
    _solved.set(key, gains);
  }
  const out = {};
  freqs.forEach((f, i) => { out[f] = gains[i]; });
  return out;
}

/// What a set of filter gains { freq: dB } does at the given frequencies, dB.
export function eqResponseDb(gainMap, freqs, atFreqs, sampleRate) {
  const gains = freqs.map((f) => _num(gainMap?.[f]));
  if (!gains.some((g) => Math.abs(g) >= FLAT_DB)) return atFreqs.map(() => 0);
  return solverFor(freqs, sampleRate).response(gains, atFreqs);
}

// Raised cosine: level at both ends, so a lone slider is a rounded bell.
const ease = (t) => (1 - Math.cos(Math.PI * t)) / 2;

/// A slider of the 10- or 15-band view moved: the bands between it and its
/// neighbours follow a smooth line between the two values (log frequency),
/// which makes one slider a bell about an octave wide and equal sliders a
/// flat line. Bands past the outer sliders take the outer slider's value.
export function spreadSlider(gains, visibleFreqs, allFreqs, movedFreq) {
  const at = visibleFreqs.indexOf(movedFreq);
  if (at < 0) return gains;
  const value = (f) => _num(gains[f]);
  const lower = at > 0 ? visibleFreqs[at - 1] : null;
  const upper = at + 1 < visibleFreqs.length ? visibleFreqs[at + 1] : null;
  for (const f of allFreqs) {
    if (f === movedFreq) continue;
    if (f < movedFreq) {
      if (lower === null) gains[f] = value(movedFreq);
      else if (f > lower) {
        const t = ease(Math.log(f / lower) / Math.log(movedFreq / lower));
        gains[f] = +(value(lower) + (value(movedFreq) - value(lower)) * t).toFixed(2);
      }
    } else if (upper === null) gains[f] = value(movedFreq);
    else if (f < upper) {
      const t = ease(Math.log(f / movedFreq) / Math.log(upper / movedFreq));
      gains[f] = +(value(movedFreq) + (value(upper) - value(movedFreq)) * t).toFixed(2);
    }
  }
  return gains;
}
