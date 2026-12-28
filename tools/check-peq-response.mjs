// node tools/check-peq-response.mjs — the display response matches the filters.
import { test } from "node:test";
import assert from "node:assert/strict";
import { peqResponseDb, bellEdges } from "../app/static/js/player/peq-response.js";
import { BAND_TYPE } from "../app/static/js/player/eq-presets-apo.js";

const near = (a, b, tol, what) => assert.ok(Math.abs(a - b) <= tol, `${what}: ${a} vs ${b}`);

test("a bell peaks at its centre and is half its gain at the edges", () => {
  const band = { type: BAND_TYPE.PK, freq: 1000, q: 1, gain: 6 };
  const { lo, hi } = bellEdges(1000, 1);
  const [centre, atLo, atHi, far] = peqResponseDb([band], [1000, lo, hi, 20000]);
  near(centre, 6, 0.05, "centre");
  near(atLo, 3, 0.1, "low edge");
  near(atHi, 3, 0.1, "high edge");
  near(far, 0, 0.3, "far away");
});

test("the documented example: 60 Hz at Q 1 spans about 37-97 Hz", () => {
  const { lo, hi } = bellEdges(60, 1);
  near(lo, 37, 1, "low edge");
  near(hi, 97, 1, "high edge");
});

test("a low shelf lifts the lows and leaves the highs", () => {
  const band = { type: BAND_TYPE.LS, freq: 100, q: 1, gain: 6 };
  const [low, high] = peqResponseDb([band], [10, 10000]);
  near(low, 6, 0.1, "lows");
  near(high, 0, 0.1, "highs");
});

test("a high shelf lifts the highs and leaves the lows", () => {
  const band = { type: BAND_TYPE.HS, freq: 3000, q: 1, gain: -4 };
  const [low, high] = peqResponseDb([band], [30, 20000]);
  near(low, 0, 0.1, "lows");
  near(high, -4, 0.2, "highs");
});

test("the cuts are -3 dB at the corner at Butterworth Q", () => {
  const lp = { type: BAND_TYPE.LP, freq: 1000, q: Math.SQRT1_2, gain: 0 };
  const hp = { type: BAND_TYPE.HP, freq: 1000, q: Math.SQRT1_2, gain: 0 };
  near(peqResponseDb([lp], [1000])[0], -3.01, 0.05, "low-pass corner");
  near(peqResponseDb([hp], [1000])[0], -3.01, 0.05, "high-pass corner");
  assert.ok(peqResponseDb([lp], [10000])[0] < -35, "low-pass stops the highs");
  assert.ok(peqResponseDb([hp], [100])[0] < -35, "high-pass stops the lows");
});

test("bands add up and an off band adds nothing", () => {
  const a = { type: BAND_TYPE.PK, freq: 500, q: 1, gain: 3 };
  const b = { type: BAND_TYPE.PK, freq: 500, q: 1, gain: 2 };
  const off = { type: BAND_TYPE.OFF, freq: 500, q: 1, gain: 20 };
  near(peqResponseDb([a, b, off], [500])[0], 5, 0.05, "sum at the shared centre");
  assert.deepEqual(peqResponseDb([], [100, 1000]), [0, 0]);
});
