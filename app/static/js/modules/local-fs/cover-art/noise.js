// Scalar fields in [0, 1] (Float32Array, row-major size*size), after
// app/covers/noise.py. The expensive ones work at a reduced size and upscale.

function cubic(p0, p1, p2, p3, t) {
  return p1 + 0.5 * t * (p2 - p0 + t * (2 * p0 - 5 * p1 + 4 * p2 - p3 + t * (3 * (p1 - p2) + p3 - p0)));
}

// Bicubic resample of an n*n field to size*size (pixel centres, edges clamped).
export function resize(field, n, size) {
  if (n === size) return field;
  const out = new Float32Array(size * size);
  const scale = n / size;
  const at = (x, y) => field[Math.min(n - 1, Math.max(0, y)) * n + Math.min(n - 1, Math.max(0, x))];
  const xs0 = new Int32Array(size);
  const xts = new Float32Array(size);
  for (let x = 0; x < size; x += 1) {
    const u = (x + 0.5) * scale - 0.5;
    xs0[x] = Math.floor(u);
    xts[x] = u - xs0[x];
  }
  for (let y = 0; y < size; y += 1) {
    const v = (y + 0.5) * scale - 0.5;
    const y0 = Math.floor(v);
    const ty = v - y0;
    for (let x = 0; x < size; x += 1) {
      const x0 = xs0[x];
      const tx = xts[x];
      const rows = [];
      for (let j = -1; j <= 2; j += 1) {
        rows.push(cubic(at(x0 - 1, y0 + j), at(x0, y0 + j), at(x0 + 1, y0 + j), at(x0 + 2, y0 + j), tx));
      }
      out[y * size + x] = cubic(rows[0], rows[1], rows[2], rows[3], ty);
    }
  }
  return out;
}

export function normalize(field) {
  let lo = Infinity;
  let hi = -Infinity;
  for (const v of field) {
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  const out = new Float32Array(field.length);
  if (hi - lo < 1e-6) return out;
  const k = 1 / (hi - lo);
  for (let i = 0; i < field.length; i += 1) out[i] = (field[i] - lo) * k;
  return out;
}

export function boxBlur(field, n, radius) {
  if (radius < 1) return field;
  let cur = Float32Array.from(field);
  const tmp = new Float32Array(field.length);
  const pass = (src, dst, horizontal) => {
    const span = 2 * radius;
    for (let line = 0; line < n; line += 1) {
      let sum = 0;
      const idx = (k) => {
        const w = ((k % n) + n) % n;
        return horizontal ? line * n + w : w * n + line;
      };
      for (let k = -radius; k < radius; k += 1) sum += src[idx(k)];
      for (let k = 0; k < n; k += 1) {
        dst[idx(k)] = sum / span;
        sum += src[idx(k + radius)] - src[idx(k - radius)];
      }
    }
  };
  for (let i = 0; i < 2; i += 1) {
    pass(cur, tmp, false);
    pass(tmp, cur, true);
  }
  return cur;
}

export function valueNoise(size, cells, rng) {
  const c = Math.max(2, Math.floor(cells));
  const n = c + 1;
  const lattice = new Float32Array(n * n);
  for (let i = 0; i < lattice.length; i += 1) lattice[i] = rng.random();
  for (let x = 0; x < n; x += 1) lattice[(n - 1) * n + x] = lattice[x];
  for (let y = 0; y < n; y += 1) lattice[y * n + n - 1] = lattice[y * n];
  return resize(lattice, n, size);
}

export function fbm(size, rng, octaves = 4, baseCells = 4, gain = 0.5) {
  const total = new Float32Array(size * size);
  let amplitude = 1;
  let cells = baseCells;
  let weight = 0;
  for (let o = 0; o < Math.max(1, octaves); o += 1) {
    const layer = valueNoise(size, cells, rng);
    for (let i = 0; i < total.length; i += 1) total[i] += layer[i] * amplitude;
    weight += amplitude;
    amplitude *= gain;
    cells *= 2;
  }
  for (let i = 0; i < total.length; i += 1) total[i] /= Math.max(weight, 1e-6);
  return total;
}

function warp(src, n, qx, qy, amount) {
  const out = new Float32Array(n * n);
  for (let y = 0; y < n; y += 1) {
    for (let x = 0; x < n; x += 1) {
      const i = y * n + x;
      const sx = Math.min(n - 1, Math.max(0, Math.trunc(x + (qx[i] - 0.5) * amount)));
      const sy = Math.min(n - 1, Math.max(0, Math.trunc(y + (qy[i] - 0.5) * amount)));
      out[i] = src[sy * n + sx];
    }
  }
  return out;
}

export function domainWarp(size, rng, strength = 0.35, octaves = 4) {
  const work = Math.max(160, Math.floor(size / 3));
  const base = fbm(work, rng, octaves, 3);
  const qx = fbm(work, rng, octaves, 3);
  const qy = fbm(work, rng, octaves, 3);
  const amount = strength * work;
  let warped = warp(base, work, qx, qy, amount);
  const rx = fbm(work, rng, octaves, 5);
  const ry = fbm(work, rng, octaves, 5);
  warped = warp(warped, work, rx, ry, amount * 0.6);
  return resize(normalize(warped), work, size);
}

// Gray-Scott pairs that settle into something worth looking at.
const RD_PRESETS = [[0.0545, 0.062], [0.03, 0.0625], [0.014, 0.047], [0.062, 0.0609], [0.025, 0.06]];

export function reactionDiffusion(size, rng, steps = 1600) {
  // A smaller grid than the server's 224: the same patterns, a phone-sized bill.
  const work = 160;
  const runs = steps;
  const [feed, kill] = RD_PRESETS[rng.integers(0, RD_PRESETS.length)];
  let a = new Float32Array(work * work).fill(1);
  let b = new Float32Array(work * work);
  const seeds = rng.integers(3, 9);
  for (let s = 0; s < seeds; s += 1) {
    const cx = rng.integers(8, work - 8);
    const cy = rng.integers(8, work - 8);
    const r = rng.integers(3, 9);
    for (let y = Math.max(0, cy - r); y < Math.min(work, cy + r); y += 1) {
      for (let x = Math.max(0, cx - r); x < Math.min(work, cx + r); x += 1) b[y * work + x] = 1;
    }
  }
  for (let i = 0; i < b.length; i += 1) if (rng.random() < 0.0006) b[i] += 1;
  let na = new Float32Array(work * work);
  let nb = new Float32Array(work * work);
  for (let step = 0; step < runs; step += 1) {
    for (let y = 0; y < work; y += 1) {
      const up = ((y + work - 1) % work) * work;
      const dn = ((y + 1) % work) * work;
      const row = y * work;
      for (let x = 0; x < work; x += 1) {
        const l = row + ((x + work - 1) % work);
        const r = row + ((x + 1) % work);
        const i = row + x;
        const av = a[i];
        const bv = b[i];
        const lapA = a[up + x] + a[dn + x] + a[l] + a[r] - 4 * av;
        const lapB = b[up + x] + b[dn + x] + b[l] + b[r] - 4 * bv;
        const reaction = av * bv * bv;
        na[i] = Math.min(1, Math.max(0, av + lapA - reaction + feed * (1 - av)));
        nb[i] = Math.min(1, Math.max(0, bv + 0.5 * lapB + reaction - (kill + feed) * bv));
      }
    }
    [a, na] = [na, a];
    [b, nb] = [nb, b];
  }
  return resize(normalize(b), work, size);
}

export function flowField(size, rng, particles = 42000, steps = 70) {
  const work = Math.min(size, 512);
  const angles = fbm(work, rng, 3, 3);
  for (let i = 0; i < angles.length; i += 1) angles[i] *= Math.PI * 4;
  const density = new Float32Array(work * work);
  const px = new Float32Array(particles);
  const py = new Float32Array(particles);
  for (let i = 0; i < particles; i += 1) {
    px[i] = rng.random() * (work - 1);
    py[i] = rng.random() * (work - 1);
  }
  const len = rng.uniform(0.7, 1.6);
  const max = work - 1;
  for (let s = 0; s < steps; s += 1) {
    for (let i = 0; i < particles; i += 1) {
      const theta = angles[(py[i] | 0) * work + (px[i] | 0)];
      px[i] = Math.min(max, Math.max(0, px[i] + Math.cos(theta) * len));
      py[i] = Math.min(max, Math.max(0, py[i] + Math.sin(theta) * len));
      density[(py[i] | 0) * work + (px[i] | 0)] += 1;
    }
  }
  for (let i = 0; i < density.length; i += 1) density[i] = Math.log1p(density[i] * 2);
  return resize(normalize(boxBlur(density, work, 1)), work, size);
}

export function grain(size, rng) {
  const c = Math.max(1, Math.floor(size / 4));
  const coarseSrc = new Float32Array(c * c);
  for (let i = 0; i < coarseSrc.length; i += 1) coarseSrc[i] = rng.random();
  const coarse = resize(coarseSrc, c, size);
  const out = new Float32Array(size * size);
  for (let i = 0; i < out.length; i += 1) out[i] = rng.random() * 0.65 + coarse[i] * 0.35;
  return normalize(out);
}
