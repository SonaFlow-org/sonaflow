// Equalizer APO text presets: the format REW exports and the AutoEQ database
// ships for thousands of headphones. Pure functions, no DOM, no storage — so
// the parser can be unit-tested under plain node (tools/check-apo-parser.mjs).
//
//   Preamp: -6.4 dB
//   Filter 1: ON PK Fc 63 Hz Gain -6.0 dB Q 2.00
//   Filter 2: ON LSC Fc 105 Hz Gain 4.0 dB Q 0.70
//   Filter 3: ON HPQ Fc 30 Hz Q 0.71
//
// A band is { type, freq, q, gain } with the wire's type codes (dsp/src/nodes/peq.rs):
// 0 off, 1 peaking, 2 low shelf, 3 high shelf, 4 low-pass, 5 high-pass.

export const PEQ_BANDS = 16;

export const BAND_TYPE = Object.freeze({ OFF: 0, PK: 1, LS: 2, HS: 3, LP: 4, HP: 5 });

// The same bounds the engine clamps to.
export const PEQ_LIMITS = Object.freeze({
  minFreq: 10,
  maxFreq: 22000,
  minQ: 0.1,
  maxQ: 30,
  maxGainDb: 24,
});

// APO spells several filters that map onto one of ours. Shelves take a slope
// or a Q in APO; both engines run the standard 12 dB/oct shelf and ignore it.
const TYPE_ALIASES = {
  PK: BAND_TYPE.PK, PEQ: BAND_TYPE.PK, MODAL: BAND_TYPE.PK,
  LS: BAND_TYPE.LS, LSC: BAND_TYPE.LS, LSQ: BAND_TYPE.LS,
  HS: BAND_TYPE.HS, HSC: BAND_TYPE.HS, HSQ: BAND_TYPE.HS,
  LP: BAND_TYPE.LP, LPQ: BAND_TYPE.LP,
  HP: BAND_TYPE.HP, HPQ: BAND_TYPE.HP,
};

const TYPE_NAMES = { 1: "PK", 2: "LSC", 3: "HSC", 4: "LPQ", 5: "HPQ" };

const BUTTERWORTH_Q = 0.7071;

export function emptyBand() {
  return { type: BAND_TYPE.OFF, freq: 1000, q: 1, gain: 0 };
}

function num(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

/// One band with every field in range and of the right type; anything unusable
/// comes back off. Storage, the UI and the engines all pass bands through here.
export function normalizeBand(band) {
  const b = band && typeof band === "object" ? band : {};
  const type = Math.round(num(b.type, 0));
  return {
    type: type >= 1 && type <= 5 ? type : BAND_TYPE.OFF,
    freq: clamp(num(b.freq, 1000), PEQ_LIMITS.minFreq, PEQ_LIMITS.maxFreq),
    q: clamp(num(b.q, 1), PEQ_LIMITS.minQ, PEQ_LIMITS.maxQ),
    gain: clamp(num(b.gain, 0), -PEQ_LIMITS.maxGainDb, PEQ_LIMITS.maxGainDb),
  };
}

/// Exactly PEQ_BANDS normalised bands, padded with off bands. Accepts an array
/// or the JSON text storage keeps.
export function normalizeBands(bands) {
  let list = bands;
  if (typeof list === "string") {
    try { list = JSON.parse(list); } catch { list = []; }
  }
  if (!Array.isArray(list)) list = [];
  const out = [];
  for (let i = 0; i < PEQ_BANDS; i += 1) out.push(normalizeBand(list[i]));
  return out;
}

/// Whether any band would change the signal.
export function hasActiveBand(bands) {
  return normalizeBands(bands).some((b) => b.type !== BAND_TYPE.OFF);
}

const PREAMP_RE = /^preamp\s*:\s*([-+]?\d+(?:\.\d+)?)\s*db\b/i;
const FILTER_RE = /^filter\s*\d*\s*:\s*(on|off)\s+([a-z]+)\b(.*)$/i;
const FC_RE = /\bfc\s+([-+]?\d+(?:\.\d+)?)\s*(?:k?hz)?/i;
const FC_KHZ_RE = /\bfc\s+([-+]?\d+(?:\.\d+)?)\s*khz/i;
const GAIN_RE = /\bgain\s+([-+]?\d+(?:\.\d+)?)\s*db\b/i;
const Q_RE = /\bq\s+([-+]?\d+(?:\.\d+)?)/i;

/// Parses APO text. Never throws: what cannot be read is reported in
/// `warnings` and skipped, so a preset with one exotic line still loads.
export function parseApo(text) {
  const result = { preampDb: null, bands: [], warnings: [] };
  const lines = String(text || "").split(/\r?\n/);
  let filters = 0;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith("//")) continue;
    const preamp = PREAMP_RE.exec(line);
    if (preamp) {
      result.preampDb = num(preamp[1], null);
      continue;
    }
    const filter = FILTER_RE.exec(line);
    if (!filter) {
      // Device: / Channel: / Copy: and other APO commands are not filters.
      if (/^(filter|preamp)/i.test(line)) result.warnings.push(`unreadable line: ${line}`);
      continue;
    }
    filters += 1;
    const on = filter[1].toUpperCase() === "ON";
    const name = filter[2].toUpperCase();
    const rest = filter[3];
    const type = TYPE_ALIASES[name];
    if (type === undefined) {
      result.warnings.push(`unsupported filter type ${name}: ${line}`);
      continue;
    }
    if (!on) continue;
    if (result.bands.length >= PEQ_BANDS) {
      result.warnings.push(`only the first ${PEQ_BANDS} filters are used`);
      break;
    }
    const fcKhz = FC_KHZ_RE.exec(rest);
    const fc = FC_RE.exec(rest);
    const gain = GAIN_RE.exec(rest);
    const q = Q_RE.exec(rest);
    let freq = fcKhz ? num(fcKhz[1], NaN) * 1000 : fc ? num(fc[1], NaN) : NaN;
    if (!Number.isFinite(freq)) {
      result.warnings.push(`filter without a frequency: ${line}`);
      continue;
    }
    const isPass = type === BAND_TYPE.LP || type === BAND_TYPE.HP;
    const band = normalizeBand({
      type,
      freq,
      q: q ? num(q[1], 1) : isPass ? BUTTERWORTH_Q : 1,
      gain: gain ? num(gain[1], 0) : 0,
    });
    result.bands.push(band);
  }
  if (filters === 0 && result.preampDb === null) {
    result.warnings.push("no filters found");
  }
  result.bands = normalizeBands(result.bands);
  return result;
}

function fmtFreq(freq) {
  const rounded = Math.round(freq * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

// Enough digits that a Butterworth 0.7071 survives a round trip; APO reads any.
function fmtQ(q) {
  return String(Math.round(q * 10000) / 10000);
}

/// Writes the bands back as APO text. Only bands that are on are written;
/// pass filters carry their Q as LPQ / HPQ so the file round-trips.
export function serializeApo({ preampDb = null, bands = [] } = {}) {
  const lines = [];
  if (Number.isFinite(preampDb)) lines.push(`Preamp: ${preampDb.toFixed(1)} dB`);
  let n = 0;
  for (const band of normalizeBands(bands)) {
    if (band.type === BAND_TYPE.OFF) continue;
    n += 1;
    const name = TYPE_NAMES[band.type];
    const isPass = band.type === BAND_TYPE.LP || band.type === BAND_TYPE.HP;
    const gain = isPass ? "" : ` Gain ${band.gain.toFixed(1)} dB`;
    lines.push(`Filter ${n}: ON ${name} Fc ${fmtFreq(band.freq)} Hz${gain} Q ${fmtQ(band.q)}`);
  }
  return lines.join("\n") + (lines.length ? "\n" : "");
}
