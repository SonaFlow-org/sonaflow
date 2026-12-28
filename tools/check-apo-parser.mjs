// Unit tests for the Equalizer APO preset parser and serialiser.
//
//   node tools/check-apo-parser.mjs
//
// Plain node:test, no runner to install: the module under test is pure.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  BAND_TYPE,
  PEQ_BANDS,
  hasActiveBand,
  normalizeBands,
  parseApo,
  serializeApo,
} from "../app/static/js/player/eq-presets-apo.js";

const AUTOEQ_SAMPLE = `Preamp: -6.4 dB
Filter 1: ON PK Fc 21 Hz Gain 6.4 dB Q 0.75
Filter 2: ON LSC Fc 105 Hz Gain 4.0 dB Q 0.70
Filter 3: ON PK Fc 1590 Hz Gain -3.2 dB Q 1.44
Filter 4: ON HSC Fc 10000 Hz Gain -3.0 dB Q 0.70
Filter 5: ON HPQ Fc 30 Hz Q 0.71
Filter 6: ON LP Fc 18000 Hz
`;

test("an AutoEQ preset parses into bands with the wire's type codes", () => {
  const r = parseApo(AUTOEQ_SAMPLE);
  assert.equal(r.preampDb, -6.4);
  assert.equal(r.bands.length, PEQ_BANDS);
  assert.deepEqual(r.bands[0], { type: BAND_TYPE.PK, freq: 21, q: 0.75, gain: 6.4 });
  assert.deepEqual(r.bands[1], { type: BAND_TYPE.LS, freq: 105, q: 0.7, gain: 4 });
  assert.deepEqual(r.bands[2], { type: BAND_TYPE.PK, freq: 1590, q: 1.44, gain: -3.2 });
  assert.deepEqual(r.bands[3], { type: BAND_TYPE.HS, freq: 10000, q: 0.7, gain: -3 });
  assert.deepEqual(r.bands[4], { type: BAND_TYPE.HP, freq: 30, q: 0.71, gain: 0 });
  // A pass filter without a Q is Butterworth.
  assert.deepEqual(r.bands[5], { type: BAND_TYPE.LP, freq: 18000, q: 0.7071, gain: 0 });
  assert.equal(r.bands[6].type, BAND_TYPE.OFF);
  assert.deepEqual(r.warnings, []);
});

test("case, spacing, comments, kHz and unnumbered filters are tolerated", () => {
  const r = parseApo(`
# a comment
preamp:  -2 db
filter: on pk fc 1.5 khz gain +2.5 db q 1
Filter 9:ON   PEQ   Fc 200Hz Gain -1.0dB Q 3
Device: any
`);
  assert.equal(r.preampDb, -2);
  assert.deepEqual(r.bands[0], { type: BAND_TYPE.PK, freq: 1500, q: 1, gain: 2.5 });
  assert.deepEqual(r.bands[1], { type: BAND_TYPE.PK, freq: 200, q: 3, gain: -1 });
  assert.deepEqual(r.warnings, []);
});

test("off filters are skipped and unsupported types are reported, not fatal", () => {
  const r = parseApo(`Filter 1: OFF PK Fc 100 Hz Gain 3 dB Q 1
Filter 2: ON NO Fc 60 Hz Q 5
Filter 3: ON PK Fc 300 Hz Gain 1 dB Q 1
`);
  assert.equal(r.bands[0].type, BAND_TYPE.PK);
  assert.equal(r.bands[0].freq, 300);
  assert.equal(r.bands[1].type, BAND_TYPE.OFF);
  assert.equal(r.warnings.length, 1);
  assert.match(r.warnings[0], /unsupported filter type NO/);
});

test("values are clamped to the engine's limits", () => {
  const r = parseApo(`Filter 1: ON PK Fc 1 Hz Gain 60 dB Q 100
Filter 2: ON PK Fc 90000 Hz Gain -60 dB Q 0
`);
  assert.deepEqual(r.bands[0], { type: BAND_TYPE.PK, freq: 10, q: 30, gain: 24 });
  assert.deepEqual(r.bands[1], { type: BAND_TYPE.PK, freq: 22000, q: 0.1, gain: -24 });
});

test("more than sixteen filters keeps the first sixteen and says so", () => {
  const lines = [];
  for (let i = 1; i <= 20; i += 1) lines.push(`Filter ${i}: ON PK Fc ${100 * i} Hz Gain 1 dB Q 1`);
  const r = parseApo(lines.join("\n"));
  assert.equal(r.bands.filter((b) => b.type !== BAND_TYPE.OFF).length, PEQ_BANDS);
  assert.equal(r.bands[15].freq, 1600);
  assert.ok(r.warnings.some((w) => /first 16/.test(w)));
});

test("garbage in gives an empty preset and a warning, never a throw", () => {
  const r = parseApo("hello world\n\n");
  assert.equal(r.preampDb, null);
  assert.ok(r.bands.every((b) => b.type === BAND_TYPE.OFF));
  assert.deepEqual(r.warnings, ["no filters found"]);
  assert.equal(parseApo(null).bands.length, PEQ_BANDS);
  assert.equal(parseApo(undefined).bands.length, PEQ_BANDS);
});

test("serialising and parsing again gives the same bands", () => {
  const original = parseApo(AUTOEQ_SAMPLE);
  const text = serializeApo({ preampDb: original.preampDb, bands: original.bands });
  assert.match(text, /^Preamp: -6\.4 dB\n/);
  assert.match(text, /Filter 5: ON HPQ Fc 30 Hz Q 0\.71\n/);
  const again = parseApo(text);
  assert.equal(again.preampDb, original.preampDb);
  assert.deepEqual(again.bands, original.bands);
  assert.deepEqual(again.warnings, []);
});

test("normalizeBands accepts storage text, arrays and junk alike", () => {
  const fromText = normalizeBands('[{"type":1,"freq":63,"q":2,"gain":-6}]');
  assert.equal(fromText.length, PEQ_BANDS);
  assert.deepEqual(fromText[0], { type: 1, freq: 63, q: 2, gain: -6 });
  assert.equal(fromText[1].type, 0);
  assert.equal(normalizeBands("not json").length, PEQ_BANDS);
  assert.equal(normalizeBands(42).length, PEQ_BANDS);
  assert.equal(normalizeBands([{ type: 9 }])[0].type, BAND_TYPE.OFF);
  assert.equal(hasActiveBand([]), false);
  assert.equal(hasActiveBand([{ type: 4, freq: 100 }]), true);
});

test("serialising an empty preset writes nothing", () => {
  assert.equal(serializeApo({ preampDb: null, bands: [] }), "");
});
