// One cover, composed like app/covers/render.py: background, archetype, grain,
// print slop, vignette, scrim, type. Runs in the local-fs worker.

import { makeRng, seedOf } from "./rng.js";
import { paletteFor, luma } from "./palettes.js";
import { grain } from "./noise.js";
import { ARCHETYPES, ARCHETYPE_IDS, OPAQUE, makeCanvas, rgba } from "./archetypes.js";
import { cleanText, drawText, fitFont, font, loadRoles, regionLuma, trackedText, wrapToLines } from "./typography.js";

const BRAND = "SonaFlow.org";

// Three imaginary labels (app/covers/styles.py): the label decides type and print.
const STYLES = {
  modern: { id: "modern", titleRole: "sans", labelRole: "sans_bold", titleScale: 0.052, grain: 0.05, vignette: 0.26, innerBorder: true, misregister: 0, scrim: 0.5 },
  jazz: { id: "jazz", titleRole: "display", labelRole: "sans_bold", titleScale: 0.098, grain: 0.075, vignette: 0.3, innerBorder: false, misregister: 0, scrim: 0.82 },
  riso: { id: "riso", titleRole: "display_alt", labelRole: "sans_bold", titleScale: 0.082, grain: 0.16, vignette: 0.2, innerBorder: false, misregister: 3.5, scrim: 0 },
};
const STYLE_IDS = Object.keys(STYLES);

// No CLAP embedding in the browser: the traits come from the hash, as on a
// server without the model.
function traitsFromHash(seed) {
  const r = makeRng(seed ^ 0x9e3779b97f4a7c15n);
  return { mood: r.random(), energy: r.random(), density: r.random(), warmth: r.random() };
}

function meshBackground(size, rng, palette) {
  const buf = new Float32Array(size * size * 3);
  for (let i = 0; i < size * size; i += 1) {
    buf[i * 3] = palette.ground[0];
    buf[i * 3 + 1] = palette.ground[1];
    buf[i * 3 + 2] = palette.ground[2];
  }
  const blobs = rng.integers(4, 7);
  for (let k = 0; k < blobs; k += 1) {
    const tone = palette.tone(rng.integers(0, 4));
    const color = tone.map((v, i) => v * 0.55 + palette.ground[i] * 0.45);
    const cx = rng.uniform(-0.1, 1.1) * size;
    const cy = rng.uniform(-0.1, 1.1) * size;
    const r2 = (rng.uniform(0.32, 0.72) * size) ** 2;
    for (let y = 0; y < size; y += 1) {
      const dy = (y - cy) ** 2;
      for (let x = 0; x < size; x += 1) {
        const a = Math.exp(-(((x - cx) ** 2 + dy) / r2)) * 0.92;
        const i = (y * size + x) * 3;
        buf[i] = buf[i] * (1 - a) + color[0] * a;
        buf[i + 1] = buf[i + 1] * (1 - a) + color[1] * a;
        buf[i + 2] = buf[i + 2] * (1 - a) + color[2] * a;
      }
    }
  }
  const canvas = makeCanvas(size);
  const ctx = canvas.getContext("2d");
  const img = ctx.createImageData(size, size);
  for (let i = 0; i < size * size; i += 1) {
    img.data[i * 4] = buf[i * 3];
    img.data[i * 4 + 1] = buf[i * 3 + 1];
    img.data[i * 4 + 2] = buf[i * 3 + 2];
    img.data[i * 4 + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  return canvas;
}

// Grain, plate offset and vignette in one pass over the pixels.
function printPass(ctx, size, rng, style) {
  const img = ctx.getImageData(0, 0, size, size);
  const src = img.data;
  const field = style.grain > 0.001 ? grain(size, rng) : null;
  const amount = style.grain * 255;
  const base = new Uint8ClampedArray(src);
  if (field) {
    for (let i = 0; i < size * size; i += 1) {
      const add = (field[i] - 0.5) * amount;
      base[i * 4] += add;
      base[i * 4 + 1] += add;
      base[i * 4 + 2] += add;
    }
  }
  const shift = style.misregister >= 0.5 ? Math.max(1, Math.round((style.misregister * size) / 1024)) : 0;
  for (let y = 0; y < size; y += 1) {
    const vy = (y / (size - 1)) * 2 - 1 + 0.1;
    for (let x = 0; x < size; x += 1) {
      const vx = (x / (size - 1)) * 2 - 1;
      const dist = Math.sqrt(vx * vx + vy * vy) / 1.45;
      const shade = Math.min(1, Math.max(0, 1 - dist ** 2.2 * style.vignette));
      const i = (y * size + x) * 4;
      const rIdx = shift ? (y * size + ((x - shift + size) % size)) * 4 : i;
      const bIdx = shift ? ((((y + shift) % size) * size + x) * 4) : i;
      src[i] = base[rIdx] * shade;
      src[i + 1] = base[i + 1] * shade;
      src[i + 2] = base[bIdx + 2] * shade;
      src[i + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
}

function scrim(ctx, size, style, palette) {
  if (style.scrim <= 0.01) return;
  const top = Math.floor(size * 0.55);
  const rows = size - top;
  const dark = palette.darkGround || style.id === "jazz";
  for (let row = 0; row < rows; row += 1) {
    const t = row / Math.max(1, rows - 1);
    const a = t ** 1.7 * 255 * style.scrim;
    ctx.fillStyle = rgba(dark ? [8, 9, 11] : [250, 250, 252], a);
    ctx.fillRect(0, top + row, size, 1);
  }
}

function drawType(ctx, size, meta, style, palette, seed) {
  const pad = size * 0.075;
  const artist = cleanText(meta.artist, 34).toUpperCase();
  const headline = cleanText(meta.headline, 44);
  if (!headline && !artist) return;
  const catalogue = "SF-" + String(Number(seed % 9000n) + 1000).padStart(4, "0");

  if (style.id === "riso") {
    const baseline = size - pad * 1.05;
    const dark = regionLuma(ctx, size, [0, baseline - size * 0.12, size, baseline + size * 0.02]) < 0.5;
    const tones = [...palette.tones].sort((a, b) => luma(a) - luma(b));
    const main = dark ? tones[tones.length - 1] : tones[0];
    const ghost = dark ? tones[1] : tones[tones.length - 2];
    const stroke = dark ? [248, 249, 252] : [10, 10, 12];
    const upper = headline.toUpperCase();
    const titleFont = fitFont(ctx, upper, style.titleRole, size - pad * 2, size * style.titleScale, size * 0.034);
    const offset = size * 0.006;
    drawText(ctx, pad + offset, baseline + offset * 0.7, upper, titleFont, rgba(ghost, 205));
    drawText(ctx, pad, baseline, upper, titleFont, rgba(main, 250), "ls", { width: Math.max(1, size * 0.0035), color: rgba(stroke, 210) });
    if (artist) {
      const bandW = Math.round(size * 0.6);
      const bandH = Math.round(size * 0.05);
      const strip = makeCanvas(bandW);
      const sctx = strip.getContext("2d");
      trackedText(sctx, 0, bandH * 0.76, [...artist].slice(0, 26).join(""), font(style.labelRole, Math.max(9, size * 0.023)), rgba(main), size * 0.005);
      const x0 = Math.round(size - pad * 0.95 - bandH);
      const y0 = Math.round(pad * 1.1);
      ctx.save();
      ctx.translate(x0, y0 + bandW);
      ctx.rotate(-Math.PI / 2);
      ctx.drawImage(strip, 0, 0, bandW, bandH, 0, 0, bandW, bandH);
      ctx.restore();
    }
    const badge = size * 0.042;
    ctx.fillStyle = rgba(palette.tone(2));
    ctx.beginPath();
    ctx.arc(pad + badge, pad + badge, badge, 0, Math.PI * 2);
    ctx.fill();
    drawText(ctx, pad + badge, pad + badge, catalogue.split("-")[1], font("mono", Math.max(8, size * 0.022)), "rgba(255,255,255,0.94)", "mm");
    return;
  }

  if (style.id === "jazz") {
    const block = Math.round(size * 0.3);
    ctx.fillStyle = "rgba(9,10,12,0.84)";
    ctx.fillRect(0, size - block, size, block);
    const accent = palette.tone(3);
    ctx.fillStyle = rgba(accent);
    ctx.fillRect(0, size - block, size, Math.max(2, size * 0.006));
    const top = size - block + size * 0.062;
    if (artist) trackedText(ctx, pad, top, artist, font(style.labelRole, Math.max(9, size * 0.027)), rgba(accent), size * 0.0065);
    const upper = headline.toUpperCase();
    const lines = wrapToLines(ctx, upper, style.titleRole, size * style.titleScale, size - pad * 2, 2);
    const longest = lines.reduce((a, b) => (b.length > a.length ? b : a), "");
    const titleFont = fitFont(ctx, longest, style.titleRole, size - pad * 2, size * style.titleScale, size * 0.042);
    let y = top + titleFont.size * 1.02;
    for (const line of lines) {
      drawText(ctx, pad, y, line, titleFont, "rgb(246,247,249)");
      y += titleFont.size * 1.04;
    }
    drawText(ctx, size - pad, top, catalogue, font("mono", Math.max(8, size * 0.02)), "rgba(246,247,249,0.51)", "rs");
    return;
  }

  const dark = regionLuma(ctx, size, [0, size * 0.62, size, size]) < 0.48;
  const ink = dark ? [248, 249, 251] : [14, 15, 18];
  const inkA = dark ? 245 : 232;
  if (artist) trackedText(ctx, pad, size - pad - size * 0.088, artist, font(style.labelRole, Math.max(9, size * 0.025)), rgba(ink, inkA), size * 0.0055);
  const ruleY = size - pad - size * 0.066;
  ctx.strokeStyle = rgba(ink, 90);
  ctx.lineWidth = Math.max(1, size * 0.0015);
  ctx.beginPath();
  ctx.moveTo(pad, ruleY);
  ctx.lineTo(size - pad, ruleY);
  ctx.stroke();
  const titleFont = fitFont(ctx, headline, style.titleRole, size - pad * 2, size * style.titleScale, size * 0.03);
  drawText(ctx, pad, size - pad + size * 0.004, headline, titleFont, rgba(ink, inkA));
  drawText(ctx, size - pad, size - pad - size * 0.088, catalogue, font("mono", Math.max(8, size * 0.02)), rgba(ink, 140), "rs");
}

// meta: { key, artist, headline } with key = the server's album_key.
export async function renderCover(meta, size = 512) {
  const seed = seedOf(meta.key);
  const rng = makeRng(seed);
  const style = STYLES[STYLE_IDS[rng.integers(0, STYLE_IDS.length)]];
  const archetypeId = ARCHETYPE_IDS[Number(seed % BigInt(ARCHETYPE_IDS.length))];
  const traits = traitsFromHash(seed);
  const palette = paletteFor(traits, rng);
  await loadRoles([style.titleRole, style.labelRole, "mono", "sans_bold"]);
  const context = { artist: cleanText(meta.artist, 26), title: cleanText(meta.headline, 26), brand: BRAND };

  const canvas = makeCanvas(size);
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  const draw = ARCHETYPES[archetypeId];
  if (OPAQUE.has(archetypeId)) {
    ctx.drawImage(draw(size, rng, palette, traits, context), 0, 0);
  } else {
    ctx.drawImage(meshBackground(size, rng, palette), 0, 0);
    ctx.drawImage(draw(size, rng, palette, traits, context), 0, 0);
  }
  printPass(ctx, size, rng, style);
  scrim(ctx, size, style, palette);
  drawType(ctx, size, meta, style, palette, seed);
  if (style.innerBorder) {
    const inset = size * 0.028;
    ctx.strokeStyle = "rgba(255,255,255,0.1)";
    ctx.lineWidth = Math.max(1, size * 0.002);
    ctx.strokeRect(inset, inset, size - inset * 2, size - inset * 2);
  }
  const blob = canvas.convertToBlob
    ? await canvas.convertToBlob({ type: "image/webp", quality: 0.88 })
    : await new Promise((resolve) => canvas.toBlob(resolve, "image/webp", 0.88));
  return { blob, recipe: { archetype: archetypeId, style: style.id, palette: palette.id } };
}
