// Magnitude response of the parametric bands, in dB, for the panel's curve and
// the band descriptions: the same RBJ / Web Audio biquads the engines run,
// evaluated at the given frequencies. Display only, pure functions.
import { BAND_TYPE } from "./eq-presets-apo.js";

function coefficients(band, fs) {
  const f = Math.min(Math.max(Number(band.freq) || 0, 1), fs * 0.499);
  const w0 = (2 * Math.PI * f) / fs;
  const cos = Math.cos(w0);
  const sin = Math.sin(w0);
  const q = Math.max(Number(band.q) || 0, 0.01);
  const gain = Number(band.gain) || 0;
  switch (band.type) {
    case BAND_TYPE.PK: {
      const A = Math.pow(10, gain / 40);
      const alpha = sin / (2 * q);
      return [1 + alpha * A, -2 * cos, 1 - alpha * A, 1 + alpha / A, -2 * cos, 1 - alpha / A];
    }
    case BAND_TYPE.LS:
    case BAND_TYPE.HS: {
      // Shelf slope fixed at 1, as in Web Audio: Q is not used.
      const A = Math.pow(10, gain / 40);
      const beta = Math.sqrt(A) * sin * Math.SQRT2;
      const ap = A + 1;
      const am = A - 1;
      if (band.type === BAND_TYPE.LS) {
        return [
          A * (ap - am * cos + beta), 2 * A * (am - ap * cos), A * (ap - am * cos - beta),
          ap + am * cos + beta, -2 * (am + ap * cos), ap + am * cos - beta,
        ];
      }
      return [
        A * (ap + am * cos + beta), -2 * A * (am + ap * cos), A * (ap + am * cos - beta),
        ap - am * cos + beta, 2 * (am - ap * cos), ap - am * cos - beta,
      ];
    }
    case BAND_TYPE.LP: {
      const alpha = sin / (2 * q);
      return [(1 - cos) / 2, 1 - cos, (1 - cos) / 2, 1 + alpha, -2 * cos, 1 - alpha];
    }
    case BAND_TYPE.HP: {
      const alpha = sin / (2 * q);
      return [(1 + cos) / 2, -(1 + cos), (1 + cos) / 2, 1 + alpha, -2 * cos, 1 - alpha];
    }
    default:
      return null;
  }
}

function magnitudeDb([b0, b1, b2, a0, a1, a2], w) {
  const c1 = Math.cos(w);
  const s1 = Math.sin(w);
  const c2 = Math.cos(2 * w);
  const s2 = Math.sin(2 * w);
  const nr = b0 + b1 * c1 + b2 * c2;
  const ni = -(b1 * s1 + b2 * s2);
  const dr = a0 + a1 * c1 + a2 * c2;
  const di = -(a1 * s1 + a2 * s2);
  const mag2 = (nr * nr + ni * ni) / Math.max(dr * dr + di * di, 1e-30);
  return 10 * Math.log10(Math.max(mag2, 1e-30));
}

// Sum of the active bands, in dB, at each frequency.
export function peqResponseDb(bands, freqs, sampleRate = 48000) {
  const out = new Array(freqs.length).fill(0);
  for (const band of bands || []) {
    if (!band || band.type === BAND_TYPE.OFF) continue;
    const c = coefficients(band, sampleRate);
    if (!c) continue;
    for (let i = 0; i < freqs.length; i++) {
      out[i] += magnitudeDb(c, (2 * Math.PI * freqs[i]) / sampleRate);
    }
  }
  return out;
}

// The half-gain points of a bell: where the boost is half its dB value. That
// is how the RBJ peaking filter defines its bandwidth, centre / Q.
export function bellEdges(freq, q) {
  const safeQ = Math.max(Number(q) || 0, 0.01);
  const r = Math.sqrt(1 + 1 / (4 * safeQ * safeQ));
  const h = 1 / (2 * safeQ);
  return { lo: freq * (r - h), hi: freq * (r + h) };
}
