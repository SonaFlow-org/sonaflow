// The eleven pictures of app/covers/archetypes.py on a canvas. Geometry draws
// straight at cover size (canvas antialiases, no supersampling needed); fields
// come from noise.js and are coloured through a palette ramp.

import * as nz from "./noise.js";
import { arcText, cleanText, font } from "./typography.js";
import { luma } from "./palettes.js";

export function makeCanvas(size) {
  if (typeof OffscreenCanvas === "function") return new OffscreenCanvas(size, size);
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  return canvas;
}

export const rgba = (c, a = 255) => "rgba(" + c[0] + "," + c[1] + "," + c[2] + "," + (a / 255).toFixed(3) + ")";

function layer(size) {
  const canvas = makeCanvas(size);
  return [canvas, canvas.getContext("2d")];
}

function ellipseStroke(ctx, cx, cy, r, width, color) {
  // PIL draws an outline inward from the box edge.
  const w = Math.max(1, width);
  ctx.strokeStyle = color;
  ctx.lineWidth = w;
  ctx.beginPath();
  ctx.arc(cx, cy, Math.max(0.5, r - w / 2), 0, Math.PI * 2);
  ctx.stroke();
}

function disc(ctx, cx, cy, r, color) {
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.arc(cx, cy, Math.max(0, r), 0, Math.PI * 2);
  ctx.fill();
}

function ramp(palette, rng) {
  let stops = [palette.ground, ...palette.tones];
  if (rng.random() < 0.5) stops = stops.reverse();
  if (rng.random() < 0.35) stops = stops.slice(0, 3);
  const table = new Uint8ClampedArray(256 * 3);
  const last = stops.length - 1;
  for (let i = 0; i < 256; i += 1) {
    const pos = (i / 255) * last;
    const k = Math.min(last - 1, Math.floor(pos));
    const t = pos - k;
    for (let ch = 0; ch < 3; ch += 1) table[i * 3 + ch] = stops[k][ch] + (stops[k + 1][ch] - stops[k][ch]) * t;
  }
  return table;
}

export function colorize(field, size, palette, rng, bands = 0) {
  const table = ramp(palette, rng);
  const [canvas, ctx] = layer(size);
  const img = ctx.createImageData(size, size);
  const d = img.data;
  for (let i = 0; i < field.length; i += 1) {
    let v = Math.min(1, Math.max(0, field[i]));
    if (bands > 1) v = Math.min(1, Math.floor(v * bands) / Math.max(1, bands - 1));
    const idx = Math.floor(v * 255) * 3;
    d[i * 4] = table[idx];
    d[i * 4 + 1] = table[idx + 1];
    d[i * 4 + 2] = table[idx + 2];
    d[i * 4 + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  return canvas;
}

function rings(size, rng, palette, traits) {
  const [canvas, ctx] = layer(size);
  const tones = palette.contrastTones();
  const cx = rng.uniform(0.32, 0.68) * size;
  const cy = rng.uniform(0.32, 0.68) * size;
  let radius = size * rng.uniform(0.6, 0.95);
  while (radius > size * 0.02) {
    const width = size * rng.uniform(0.006, 0.036 + traits.density * 0.02);
    const color = rgba(tones[rng.integers(0, tones.length)], rng.uniform(180, 255));
    if (rng.random() < 0.32) {
      const start = rng.uniform(0, 360);
      const extent = rng.uniform(45, 310);
      ctx.strokeStyle = color;
      ctx.lineWidth = Math.max(1, width);
      ctx.beginPath();
      ctx.arc(cx, cy, Math.max(0.5, radius - width / 2), (start * Math.PI) / 180, ((start + extent) * Math.PI) / 180);
      ctx.stroke();
    } else {
      ellipseStroke(ctx, cx, cy, radius, width, color);
    }
    radius -= width + size * rng.uniform(0.004, 0.026);
  }
  return canvas;
}

function moire(size, rng, palette) {
  const [canvas, ctx] = layer(size);
  const base = rng.uniform(0, Math.PI);
  const delta = rng.uniform(0.03, 0.09);
  const gap = size * rng.uniform(0.017, 0.032);
  const width = Math.max(1, gap * rng.uniform(0.32, 0.5));
  [base, base + delta].forEach((angle, index) => {
    ctx.save();
    ctx.translate(size / 2, size / 2);
    ctx.rotate(angle);
    ctx.strokeStyle = rgba(palette.tone(index * 2), index ? 210 : 245);
    ctx.lineWidth = width;
    ctx.beginPath();
    for (let off = -size * 1.5; off < size * 1.5; off += gap) {
      ctx.moveTo(-size * 2, off);
      ctx.lineTo(size * 2, off);
    }
    ctx.stroke();
    ctx.restore();
  });
  return canvas;
}

function rose(size, rng, palette) {
  const [canvas, ctx] = layer(size);
  const tones = palette.contrastTones();
  const cx = size / 2;
  const cy = size * rng.uniform(0.44, 0.56);
  const count = rng.integers(110, 260);
  const inner = size * rng.uniform(0.08, 0.17);
  const reach = size * rng.uniform(0.3, 0.44);
  const harmonics = [rng.uniform(1, 4), rng.uniform(3, 9), rng.uniform(7, 17)];
  const phases = [rng.uniform(0, 6.28), rng.uniform(0, 6.28), rng.uniform(0, 6.28)];
  ctx.lineCap = "butt";
  for (let i = 0; i < count; i += 1) {
    const angle = (i / count) * Math.PI * 2;
    let amp = 0;
    for (let k = 0; k < 3; k += 1) amp += Math.sin(angle * harmonics[k] + phases[k]) / (k + 1.4);
    amp = Math.max(0.05, (amp + 1.6) / 3.2);
    const length = inner + amp * reach;
    ctx.strokeStyle = rgba(tones[i % tones.length], Math.min(255, 175 + amp * 80));
    ctx.lineWidth = Math.max(1, ((Math.PI * 2 * inner) / count) * rng.uniform(0.6, 1.4));
    ctx.beginPath();
    ctx.moveTo(cx + Math.cos(angle) * inner, cy + Math.sin(angle) * inner);
    ctx.lineTo(cx + Math.cos(angle) * length, cy + Math.sin(angle) * length);
    ctx.stroke();
  }
  return canvas;
}

function bars(size, rng, palette, traits) {
  const [canvas, ctx] = layer(size);
  const tones = palette.contrastTones();
  const count = rng.integers(14, 20 + Math.floor(traits.density * 40));
  const step = size / count;
  const base = size * rng.uniform(0.6, 0.8);
  const h1 = rng.uniform(2, 7);
  const h2 = rng.uniform(5, 15);
  const p1 = rng.uniform(0, 6.28);
  const p2 = rng.uniform(0, 6.28);
  for (let i = 0; i < count; i += 1) {
    const t = i / count;
    const amp = (Math.sin(t * h1 * Math.PI + p1) * 0.6 + Math.sin(t * h2 * Math.PI + p2) * 0.4 + 1) / 2;
    const height = size * 0.08 + amp * size * 0.5;
    const color = tones[i % tones.length];
    const left = i * step + step * 0.09;
    ctx.fillStyle = rgba(color, 210 + amp * 45);
    ctx.fillRect(left, base - height, step * 0.82, height);
    ctx.fillStyle = rgba(color, 42);
    ctx.fillRect(left, base, step * 0.82, height * 0.38);
  }
  ctx.strokeStyle = "rgba(255,255,255,0.275)";
  ctx.lineWidth = Math.max(1, size * 0.002);
  ctx.beginPath();
  ctx.moveTo(0, base);
  ctx.lineTo(size, base);
  ctx.stroke();
  return canvas;
}

function sliced(size, rng, palette) {
  const [discCanvas, dctx] = layer(size);
  const c = size / 2;
  const radius = size * rng.uniform(0.28, 0.4);
  const stepPx = Math.max(1, size * 0.004);
  for (let i = radius; i > 0; i -= stepPx) {
    const t = 1 - i / radius;
    disc(dctx, c, c, i, rgba(palette.tone(Math.floor(t * 3.99))));
  }
  const [canvas, ctx] = layer(size);
  const slabs = rng.integers(7, 16);
  let y = 0;
  for (let s = 0; s < slabs && y < size; s += 1) {
    const height = Math.min(Math.floor((size / slabs) * rng.uniform(0.7, 1.35)), size - y);
    const shift = rng.random() < 0.62 ? Math.floor(rng.uniform(-0.13, 0.13) * size) : 0;
    if (height > 0) ctx.drawImage(discCanvas, 0, y, size, height, shift, y, size, height);
    y += height;
  }
  return canvas;
}

function misregister(size, rng, palette) {
  const kinds = ["circle", "square", "triangle", "cross"];
  const kind = kinds[rng.integers(0, kinds.length)];
  const cx = size / 2;
  const cy = size * rng.uniform(0.42, 0.55);
  const radius = size * rng.uniform(0.23, 0.33);
  const [canvas, ctx] = layer(size);
  for (let index = 0; index < 3; index += 1) {
    const dx = (index - 1) * size * rng.uniform(0.012, 0.032);
    const dy = (index - 1) * size * rng.uniform(0.006, 0.024);
    const x = cx + dx;
    const y = cy + dy;
    ctx.fillStyle = rgba(palette.tone(index), 235);
    ctx.beginPath();
    if (kind === "circle") ctx.arc(x, y, radius, 0, Math.PI * 2);
    else if (kind === "square") ctx.rect(x - radius, y - radius, radius * 2, radius * 2);
    else if (kind === "triangle") {
      ctx.moveTo(x, y - radius);
      ctx.lineTo(x + radius * 0.92, y + radius * 0.7);
      ctx.lineTo(x - radius * 0.92, y + radius * 0.7);
      ctx.closePath();
    } else {
      const thick = radius * 0.34;
      ctx.rect(x - thick, y - radius, thick * 2, radius * 2);
      ctx.rect(x - radius, y - thick, radius * 2, thick * 2);
    }
    ctx.fill();
  }
  const [snap, sctx] = layer(size);
  sctx.drawImage(canvas, 0, 0);
  const tears = rng.integers(3, 8);
  for (let i = 0; i < tears; i += 1) {
    const y = Math.floor(rng.uniform(0, size * 0.92));
    const height = Math.max(2, Math.floor(size * rng.uniform(0.012, 0.055)));
    const shift = Math.floor(rng.uniform(-0.09, 0.09) * size);
    const h = Math.min(height, size - y);
    ctx.clearRect(0, y, size, h);
    ctx.drawImage(snap, 0, y, size, h, shift, y, size, h);
  }
  return canvas;
}

function diecut(size, rng, palette, traits, context) {
  const [canvas, ctx] = layer(size);
  const top = palette.tone(0);
  const bottom = palette.tone(1).map((v, i) => v * 0.72 + top[i] * 0.28);
  const grad = ctx.createLinearGradient(0, 0, 0, size);
  grad.addColorStop(0, rgba(top));
  grad.addColorStop(1, rgba(bottom));
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, size, size);

  const cx = size / 2;
  const cy = size * rng.uniform(0.43, 0.48);
  const hole = size * rng.uniform(0.33, 0.4);
  for (let step = 6; step > 0; step -= 1) disc(ctx, cx, cy + size * 0.006, hole + step * size * 0.004, "rgba(0,0,0,0.047)");
  disc(ctx, cx, cy, hole, "rgb(12,12,14)");
  let r = hole * 0.985;
  while (r > hole * 0.42) {
    ellipseStroke(ctx, cx, cy, r, Math.max(1, size * 0.0015), "rgba(255,255,255,0.086)");
    r -= size * rng.uniform(0.005, 0.011);
  }
  const labelRadius = hole * 0.46;
  const labelColor = palette.tones.reduce((a, b) => (luma(b) > luma(a) ? b : a));
  disc(ctx, cx, cy, labelRadius, rgba(labelColor));
  ellipseStroke(ctx, cx, cy, labelRadius, Math.max(1, size * 0.002), "rgba(0,0,0,0.157)");
  disc(ctx, cx, cy, size * 0.011, "rgb(12,12,14)");

  // sheen across the vinyl
  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, hole, 0, Math.PI * 2);
  ctx.clip();
  ctx.lineWidth = 2;
  for (let i = 0; i < hole * 2; i += 1) {
    const t = i / Math.max(1, hole * 2);
    const alpha = Math.floor(26 * Math.sin(t * Math.PI * 2.2) ** 2);
    if (!alpha) continue;
    ctx.strokeStyle = "rgba(255,255,255," + (alpha / 255).toFixed(3) + ")";
    ctx.beginPath();
    ctx.moveTo(cx - hole + i, cy - hole);
    ctx.lineTo(cx - hole + i + hole, cy + hole);
    ctx.stroke();
  }
  ctx.restore();

  const lightLabel = 0.2126 * labelColor[0] + 0.7152 * labelColor[1] + 0.0722 * labelColor[2] > 140;
  const ink = lightLabel ? [12, 12, 14] : [250, 250, 252];
  const topText = cleanText(context.artist || context.title, 22).toUpperCase();
  if (topText) {
    arcText(ctx, topText, cx, cy, labelRadius * 0.73, font("sans_bold", Math.max(9, size * 0.034)), rgba(ink), { tracking: size * 0.0022 });
  }
  if (context.brand) {
    arcText(ctx, context.brand, cx, cy, labelRadius * 0.72, font("mono", Math.max(9, size * 0.027)), rgba(ink, 205), { bottom: true, tracking: size * 0.0012 });
  }
  return canvas;
}

function contour(size, rng, palette, traits) {
  const field = nz.domainWarp(size, rng, 0.25 + traits.energy * 0.3);
  return colorize(field, size, palette, rng, Math.floor(4 + traits.density * 9));
}

function marble(size, rng, palette, traits) {
  return colorize(nz.domainWarp(size, rng, 0.35 + traits.energy * 0.45, 5), size, palette, rng);
}

function culture(size, rng, palette, traits) {
  const field = nz.reactionDiffusion(size, rng, Math.floor(1200 + traits.density * 1400));
  return colorize(field, size, palette, rng, rng.random() < 0.6 ? 0 : 5);
}

function silk(size, rng, palette, traits) {
  const field = nz.flowField(size, rng, Math.floor(28000 + traits.density * 40000), Math.floor(50 + traits.energy * 60));
  return colorize(field, size, palette, rng);
}

export const ARCHETYPES = { rings, moire, rose, bars, sliced, misregister, diecut, contour, marble, culture, silk };
export const ARCHETYPE_IDS = Object.keys(ARCHETYPES);
export const OPAQUE = new Set(["diecut", "contour", "marble", "culture", "silk"]);
