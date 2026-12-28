// Checks of app/static/js/player/eq-solve.js under plain node.
import { solveEqBands, eqResponseDb, spreadSlider, EQ_FILTER_GAIN_LIMIT_DB } from "../app/static/js/player/eq-solve.js";

const FREQS = [20, 25, 31.5, 40, 50, 63, 80, 100, 125, 160, 200, 250, 315, 400, 500, 630, 800,
  1000, 1250, 1600, 2000, 2500, 3150, 4000, 5000, 6300, 8000, 10000, 12500, 16000, 20000];
const V10 = [31.5, 63, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
const V15 = [25, 40, 63, 100, 160, 250, 400, 630, 1000, 1600, 2500, 4000, 6300, 10000, 16000];
const REPORT = process.argv.includes("--report");
let failed = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failed += 1;
  if (!ok || REPORT) console.log((ok ? "ok   " : "FAIL ") + name + (detail ? "  " + detail : ""));
};
const flat = (v = 0) => Object.fromEntries(FREQS.map((f) => [f, v]));
const sliders = (visible, values) => {
  const g = flat(0);
  visible.forEach((f, i) => { g[f] = values[i]; });
  visible.forEach((f) => spreadSlider(g, visible, FREQS, f));
  return g;
};
// Judged up to 14 kHz: above it the bells are squeezed against Nyquist.
const TOP = 14000;
const dense = [];
for (let f = 20; f <= TOP; f *= Math.pow(2, 1 / 24)) dense.push(f);
const wantedAt = (target, f) => {
  if (f <= FREQS[0]) return target[FREQS[0]];
  for (let i = 0; i < FREQS.length - 1; i += 1) {
    if (f >= FREQS[i] && f <= FREQS[i + 1]) {
      const t = Math.log(f / FREQS[i]) / Math.log(FREQS[i + 1] / FREQS[i]);
      return target[FREQS[i]] + (target[FREQS[i + 1]] - target[FREQS[i]]) * t;
    }
  }
  return target[FREQS[FREQS.length - 1]];
};
function fit(target, rate = 48000) {
  const gains = solveEqBands(target, FREQS, rate);
  const centre = eqResponseDb(gains, FREQS, FREQS, rate);
  const all = eqResponseDb(gains, FREQS, dense, rate);
  let centreErr = 0, denseErr = 0, peak = -Infinity, low = Infinity, maxGain = 0;
  FREQS.forEach((f, i) => { if (f > TOP) { maxGain = Math.max(maxGain, Math.abs(gains[f])); return; } centreErr = Math.max(centreErr, Math.abs(centre[i] - target[f])); maxGain = Math.max(maxGain, Math.abs(gains[f])); });
  dense.forEach((f, i) => { denseErr = Math.max(denseErr, Math.abs(all[i] - wantedAt(target, f))); peak = Math.max(peak, all[i]); low = Math.min(low, all[i]); });
  return { gains, centreErr, denseErr, peak, low, maxGain };
}
const show = (r) => "centre " + r.centreErr.toFixed(2) + " dense " + r.denseErr.toFixed(2) + " peak " + r.peak.toFixed(2) + " low " + r.low.toFixed(2) + " maxGain " + r.maxGain.toFixed(1);

for (const rate of [44100, 48000, 96000]) {
  const one = (i, v) => sliders(V10, V10.map((_, k) => (k === i ? v : 0)));
  for (const [i, v] of [[5, 6], [5, 12], [5, -12], [0, 12], [9, 12], [3, 2.4]]) {
    const r = fit(one(i, v), rate);
    check(rate + " 10-band slider " + V10[i] + " at " + v, r.centreErr < 0.4 && r.denseErr < 0.8 && (V10[i] > TOP || Math.abs((v > 0 ? r.peak : r.low) - v) < 0.5), show(r));
  }
  for (const v of [2.4, 6, 12, -12]) {
    const r = fit(flat(v), rate);
    check(rate + " every slider at " + v + " is a flat line", r.denseErr < 0.6, show(r));
  }
  const rock = sliders(V10, [4.5, 3.5, 3, 1, 0, -1, 2, 3.5, 4.5, 5]);
  const rr = fit(rock, rate);
  check(rate + " rock curve", rr.denseErr < 0.5 && rr.peak < 5.4, show(rr));
  const zig = fit(sliders(V10, V10.map((_, k) => (k % 2 ? -12 : 12))), rate);
  check(rate + " 10-band zigzag +-12", zig.centreErr < 2 && zig.peak < 13.5, show(zig));
  const z15 = fit(sliders(V15, V15.map((_, k) => (k % 2 ? -6 : 6))), rate);
  check(rate + " 15-band zigzag +-6", z15.peak < 7.5 && z15.low > -7.5, show(z15));
  const single = { ...flat(0), 1000: 6 };
  const s = fit(single, rate);
  check(rate + " 31-band single +6", s.peak > 4.5 && s.peak < 6.6, show(s));
  const hard = fit(Object.fromEntries(FREQS.map((f, k) => [f, k % 2 ? 12 : -12])), rate);
  check(rate + " 31-band zigzag stays bounded", hard.maxGain <= EQ_FILTER_GAIN_LIMIT_DB && hard.peak < 14 && hard.low > -14, show(hard));
}

check("flat target is all zeros", Object.values(solveEqBands(flat(0), FREQS, 48000)).every((g) => g === 0));
check("missing and broken values read as zero", Object.values(solveEqBands({ 1000: "x", 50: null }, FREQS, 48000)).every((g) => g === 0));
const sp = spreadSlider(flat(0), V10, FREQS, 1000);
check("an untouched slider changes nothing", Object.values(sp).every((g) => g === 0));
const moved = flat(0); moved[1000] = 6; spreadSlider(moved, V10, FREQS, 1000);
check("a slider reaches zero at its neighbours", moved[500] === 0 && moved[2000] === 0 && moved[800] > 3 && moved[800] < 5 && moved[1250] > 3 && moved[250] === 0);
const low = flat(0); low[31.5] = 6; spreadSlider(low, V10, FREQS, 31.5);
check("the lowest slider carries the bands under it", low[20] === 6 && low[25] === 6 && low[63] === 0);
const keep = flat(0); keep[80] = 9; keep[1000] = 6; spreadSlider(keep, V10, FREQS, 1000);
check("bands outside the moved slider's span are left alone", keep[80] === 9);

if (failed) { console.error(failed + " check(s) failed"); process.exit(1); }
console.log("eq-solve: ok");
