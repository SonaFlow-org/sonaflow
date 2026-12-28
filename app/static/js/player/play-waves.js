/**
 * Water on the Play button: a tap drops a stone into its centre, the waves bend the
 * icon on their way out. While a track loads the stones follow by themselves, in place
 * of the loading circle. sf_play_waves off or reduced motion: no water, the circle.
 */
import { btnPlay } from "./ui.js";
import { Settings } from "../modules/storage-sync.js";

const LIFE_MS = 1300;
const NEXT_MS = 850;
const REACH = 1.9; // of the half side
const WAVES = 15;
const BEND = 0.07; // of the side
const SHINE = 130;
const CALM = window.matchMedia("(prefers-reduced-motion: reduce)");

let _wasLoading = false;
let _loading = false; // and the water stands in for the circle
let _drops = []; // when each stone fell
let _water = null; // { canvas, ctx, side, scale, field, frame, icon, look }
let _frame = 0;

/** Distance and direction from the centre, per pixel. */
function fieldOf(side) {
  const n = side * side;
  const field = { d: new Float32Array(n), x: new Float32Array(n), y: new Float32Array(n) };
  const half = (side - 1) / 2;
  for (let i = 0; i < n; i++) {
    const dx = (i % side) - half;
    const dy = Math.floor(i / side) - half;
    const len = Math.hypot(dx, dy) || 1;
    field.d[i] = len / half;
    field.x[i] = dx / len;
    field.y[i] = dy / len;
  }
  return field;
}

/** The height of the water this far behind the front of a wave, in half sides. */
function waterAt(behind) {
  return behind > 0 ? Math.cos(behind * WAVES) * Math.exp(-behind * 2.6) * Math.min(1, behind * 7) : 0;
}

/** Lit from the upper left, with a little light on every crest. */
function lightAt(wave, x, y) {
  return wave * (0.35 - 0.65 * (x + y)) * SHINE;
}

/** The icon alone: the face of the button stays its own, water only lights it. */
function iconPixels(svg, side, scale) {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = side;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  const size = parseFloat(getComputedStyle(svg).width) * scale;
  const box = svg.viewBox.baseVal;
  ctx.translate((side - size) / 2, (side - size) / 2);
  ctx.scale(size / box.width, size / box.height);
  ctx.fillStyle = getComputedStyle(svg).color;
  for (const path of svg.querySelectorAll("path")) ctx.fill(new Path2D(path.getAttribute("d")));
  return ctx.getImageData(0, 0, side, side).data;
}

function pour() {
  const canvas = document.createElement("canvas");
  canvas.className = "play-water";
  btnPlay.append(canvas);
  const scale = Math.min(2, window.devicePixelRatio || 1);
  const side = Math.round(canvas.clientWidth * scale);
  if (!side) { canvas.remove(); return null; }
  canvas.width = canvas.height = side;
  const ctx = canvas.getContext("2d");
  btnPlay.classList.add("has-water");
  return { canvas, ctx, side, scale, field: fieldOf(side), frame: ctx.createImageData(side, side), icon: null, look: "" };
}

function dry() {
  cancelAnimationFrame(_frame);
  _frame = 0;
  _water?.canvas.remove();
  _water = null;
  _drops = [];
  btnPlay.classList.remove("has-water");
}

function draw(waves) {
  const { ctx, side, field, frame, icon } = _water;
  const out = frame.data;
  const { d, x, y } = field;
  const last = side - 1;
  for (let py = 0, i = 0, o = 0; py < side; py++) {
    for (let px = 0; px < side; px++, i++, o += 4) {
      if (d[i] > 1.02) continue; // outside the round
      let wave = 0;
      for (const { front, power } of waves) wave += waterAt(front - d[i]) * power;
      const light = lightAt(wave, x[i], y[i]);
      const sx = Math.max(0, Math.min(last, px + x[i] * wave * BEND * side));
      const sy = Math.max(0, Math.min(last, py + y[i] * wave * BEND * side));
      const x0 = sx | 0;
      const y0 = sy | 0;
      const fx = sx - x0;
      const fy = sy - y0;
      const a = (y0 * side + x0) * 4 + 3;
      const b = x0 < last ? a + 4 : a;
      const down = y0 < last ? side * 4 : 0;
      const ink = ((icon.data[a] * (1 - fx) + icon.data[b] * fx) * (1 - fy)
        + (icon.data[a + down] * (1 - fx) + icon.data[b + down] * fx) * fy) / 255;
      // Light over the icon over a clear ground.
      const glare = Math.min(1, Math.abs(light) / 255);
      const alpha = glare + ink * (1 - glare);
      const lit = light > 0 ? 255 * glare : 0;
      for (let c = 0; c < 3; c++) out[o + c] = alpha ? (lit + icon.color[c] * ink * (1 - glare)) / alpha : 0;
      out[o + 3] = alpha * 255;
    }
  }
  ctx.putImageData(frame, 0, 0);
}

/** A tap turns Play into Pause under the running waves. */
function refreshIcon() {
  const svg = btnPlay.querySelector("svg");
  const look = svg.innerHTML;
  if (look === _water.look) return;
  _water.look = look;
  const color = getComputedStyle(svg).color;
  _water.icon = {
    data: iconPixels(svg, _water.side, _water.scale),
    color: (color.match(/[\d.]+/g) || [255, 255, 255]).slice(0, 3).map(Number),
  };
}

function dropStone(at) {
  _drops.push(at);
  if (_water) _water.look = ""; // the button may have changed its colours meanwhile
}

function tick(now) {
  _drops = _drops.filter((at) => now - at < LIFE_MS);
  if (_loading && now - (_drops.at(-1) ?? -Infinity) > NEXT_MS) dropStone(now);
  if (!_drops.length) { dry(); return; }
  _water ||= pour();
  if (!_water) { dry(); return; }
  refreshIcon();
  draw(_drops.map((at) => {
    const age = Math.max(0, now - at) / LIFE_MS;
    return { front: age * REACH, power: 1 - age ** 2 };
  }));
  _frame = requestAnimationFrame(tick);
}

function run() {
  if (!_frame) _frame = requestAnimationFrame(tick);
}

function still() {
  return CALM.matches || Settings.get("sf_play_waves", true) === false;
}

function onState() {
  const loading = btnPlay.classList.contains("is-loading");
  if (loading === _wasLoading) return;
  _wasLoading = loading;
  const circle = still();
  btnPlay.classList.toggle("has-circle", loading && circle);
  _loading = loading && !circle;
  if (_loading) run();
}

function onTap() {
  if (still()) return;
  dropStone(performance.now());
  run();
}

export function initPlayWaves() {
  if (!btnPlay) return;
  // The class is the one state both the local player and a mirrored device set.
  new MutationObserver(onState).observe(btnPlay, { attributes: true, attributeFilter: ["class"] });
  btnPlay.addEventListener("click", onTap);
  onState();
}
