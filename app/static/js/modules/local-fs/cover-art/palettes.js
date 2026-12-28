// Colour: the 21 curated sets of app/covers/palettes.py, picked by traits and drifted.

// [id, mood, warmth, ground HSL, tones HSL]
const SETS = [
  ["night-drone", 0.10, 0.25, [224, 18, 9], [[214, 42, 34], [198, 54, 48], [176, 30, 62], [236, 26, 22]]],
  ["iron-blue", 0.18, 0.20, [212, 14, 14], [[206, 38, 40], [194, 44, 56], [24, 52, 58], [210, 20, 26]]],
  ["violet-dusk", 0.22, 0.45, [268, 24, 14], [[280, 44, 42], [318, 48, 52], [230, 46, 44], [300, 26, 72]]],
  ["obsidian", 0.08, 0.50, [12, 12, 10], [[8, 44, 34], [26, 56, 46], [0, 30, 22], [18, 36, 66]]],
  ["ember", 0.45, 0.90, [16, 26, 12], [[12, 72, 48], [30, 84, 56], [352, 58, 44], [38, 64, 66]]],
  ["blue-note", 0.50, 0.70, [220, 30, 12], [[196, 72, 52], [38, 88, 58], [8, 68, 50], [210, 24, 80]]],
  ["oxide", 0.40, 0.95, [22, 34, 26], [[16, 64, 44], [36, 70, 54], [6, 48, 36], [42, 36, 72]]],
  ["moss-tape", 0.48, 0.55, [96, 16, 20], [[92, 32, 42], [72, 38, 56], [40, 44, 62], [140, 18, 74]]],
  ["sea-glass", 0.72, 0.35, [186, 16, 88], [[188, 38, 52], [168, 32, 64], [204, 24, 38], [152, 26, 74]]],
  ["paper-clay", 0.78, 0.80, [34, 20, 90], [[18, 42, 58], [10, 36, 44], [186, 22, 46], [32, 30, 74]]],
  ["mono-flag", 0.60, 0.40, [220, 8, 16], [[220, 6, 72], [220, 5, 44], [4, 72, 50], [220, 7, 90]]],
  ["acid-riso", 0.92, 0.75, [52, 90, 62], [[338, 82, 58], [196, 84, 50], [268, 58, 48], [20, 88, 60]]],
  ["chlorine", 0.88, 0.30, [168, 64, 58], [[196, 72, 44], [86, 58, 56], [214, 44, 32], [46, 80, 66]]],
  ["solar-print", 0.85, 0.95, [44, 84, 66], [[14, 86, 54], [348, 72, 50], [206, 60, 40], [32, 92, 72]]],
  ["ultramarine", 0.30, 0.15, [228, 52, 22], [[222, 64, 46], [206, 48, 66], [16, 44, 60], [232, 30, 84]]],
  ["cherry-ink", 0.28, 0.78, [344, 44, 18], [[350, 62, 42], [12, 70, 52], [322, 40, 62], [28, 40, 78]]],
  ["graphite-mint", 0.35, 0.35, [200, 10, 24], [[166, 40, 54], [188, 22, 70], [206, 14, 40], [150, 30, 78]]],
  ["sunbaked", 0.62, 0.88, [28, 46, 40], [[22, 72, 56], [38, 78, 64], [8, 56, 44], [46, 50, 80]]],
  ["cobalt-pop", 0.68, 0.62, [216, 58, 34], [[210, 74, 52], [28, 86, 58], [192, 50, 70], [240, 34, 82]]],
  ["peach-dust", 0.80, 0.62, [18, 44, 82], [[10, 62, 62], [200, 34, 52], [34, 56, 70], [348, 38, 74]]],
  ["tangerine", 0.95, 0.55, [26, 92, 60], [[188, 72, 46], [14, 84, 52], [44, 90, 68], [204, 40, 32]]],
];

export function hslToRgb(h, s, l) {
  const hh = (((h % 360) + 360) % 360) / 360;
  const ss = Math.min(1, Math.max(0, s / 100));
  const ll = Math.min(1, Math.max(0, l / 100));
  if (ss === 0) {
    const v = Math.round(ll * 255);
    return [v, v, v];
  }
  const q = ll < 0.5 ? ll * (1 + ss) : ll + ss - ll * ss;
  const p = 2 * ll - q;
  const ch = (t) => {
    let x = t;
    if (x < 0) x += 1;
    if (x > 1) x -= 1;
    if (x < 1 / 6) return p + (q - p) * 6 * x;
    if (x < 1 / 2) return q;
    if (x < 2 / 3) return p + (q - p) * (2 / 3 - x) * 6;
    return p;
  };
  return [ch(hh + 1 / 3), ch(hh), ch(hh - 1 / 3)].map((v) => Math.round(v * 255));
}

export function luma([r, g, b]) {
  return 0.2126 * (r / 255) + 0.7152 * (g / 255) + 0.0722 * (b / 255);
}

function makePalette(id, ground, tones) {
  const lg = luma(ground);
  return {
    id,
    ground,
    tones,
    darkGround: lg < 0.45,
    tone: (i) => tones[((i % tones.length) + tones.length) % tones.length],
    contrastTones: () => [...tones].sort((a, b) => Math.abs(luma(b) - lg) - Math.abs(luma(a) - lg)),
  };
}

export function paletteFor(traits, rng) {
  const scores = SETS.map(([, mood, warm], i) => [Math.abs(mood - traits.mood) * 1.6 + Math.abs(warm - traits.warmth) * 0.9, i]);
  scores.sort((a, b) => a[0] - b[0]);
  const candidates = scores.slice(0, 5);
  const pick = candidates[rng.weighted([0.32, 0.24, 0.19, 0.14, 0.11].slice(0, candidates.length))][1];
  const [id, , , ground, tones] = SETS[pick];
  const hueDrift = rng.uniform(-26, 26);
  const satScale = 0.86 + traits.energy * 0.42;
  const lightShift = (traits.mood - 0.5) * 8;
  const conv = ([h, s, l]) => hslToRgb(h + hueDrift, Math.min(96, s * satScale), l + lightShift);
  return makePalette(id, conv(ground), tones.map(conv));
}
