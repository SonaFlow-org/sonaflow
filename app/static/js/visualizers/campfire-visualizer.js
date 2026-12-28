// SonaFlow - Campfire visualizer v7
// Continuous layered flame wall driven by the spectrum, organic value-noise
// flicker, glowing ember bed, turbulent sparks, bass-hit bursts and a cheap
// two-tap downsample bloom. Draws in device pixels, additive compositing
// (canvas is shown with mix-blend-mode: screen).

const BANDS = 96;
const CREST = 160;
const LOG_MIN_HZ = 40;
const LOG_MAX_HZ = 15000;

const ATTACK = 22;            // 1/s
const RELEASE = 5.0;          // 1/s
const TILT = 0.8;             // treble lift so the right side stays alive
const IDLE = 0.05;            // pilot-flame floor
const BASS_PUMP = 0.35;       // whole-fire swell on bass

const SPARK_MAX = 90;
const BURST_COOLDOWN = 0.28;  // s

// Flame silhouettes, drawn back to front with 'lighter'.
// Dark variant of the app palette (--accent #19e3b1, --accent-2 #3aa8ff):
// deep navy halo -> dark azure body -> dark teal -> muted mint core. No whites.
const LAYERS = [
  { scale: 1.28, pow: 1.15, flick: 0.34, speed: 1.05, xf: 0.055, seed: 11.3,
    stops: [[0, "rgba(8,20,105,0)"], [0.5, "rgba(10,26,125,0.35)"], [1, "rgba(9,22,110,0.85)"]] },
  { scale: 1.04, pow: 1.00, flick: 0.28, speed: 1.4, xf: 0.075, seed: 37.7,
    stops: [[0, "rgba(14,55,150,0)"], [0.35, "rgba(16,62,165,0.5)"], [1, "rgba(13,50,140,0.92)"]] },
  { scale: 0.76, pow: 0.95, flick: 0.24, speed: 1.7, xf: 0.09, seed: 59.1,
    stops: [[0, "rgba(10,105,85,0)"], [0.4, "rgba(12,118,95,0.72)"], [1, "rgba(10,100,82,0.95)"]] },
  { scale: 0.48, pow: 0.90, flick: 0.18, speed: 2.0, xf: 0.11, seed: 83.9,
    stops: [[0, "rgba(16,150,118,0)"], [0.45, "rgba(18,165,130,0.85)"], [1, "rgba(20,180,142,0.95)"]] },
];

// --- Deterministic value noise ---
const PERM = (() => {
  const arr = new Uint8Array(256);
  for (let i = 0; i < 256; i++) arr[i] = i;
  let s = 1234567;
  for (let i = 255; i > 0; i--) {
    s = (s * 16807) % 2147483647;
    const j = s % (i + 1);
    const t = arr[i]; arr[i] = arr[j]; arr[j] = t;
  }
  const p = new Uint8Array(512);
  for (let i = 0; i < 512; i++) p[i] = arr[i & 255];
  return p;
})();

function hash2(xi, yi) {
  return PERM[(PERM[xi & 255] + (yi & 255)) & 511] * (1 / 255);
}

function vnoise(x, y) {
  const xi = Math.floor(x), yi = Math.floor(y);
  const xf = x - xi, yf = y - yi;
  const u = xf * xf * (3 - 2 * xf);
  const v = yf * yf * (3 - 2 * yf);
  const a = hash2(xi, yi), b = hash2(xi + 1, yi);
  const c = hash2(xi, yi + 1), d = hash2(xi + 1, yi + 1);
  return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
}

function fbm(x, y) {
  return vnoise(x, y) * 0.62
       + vnoise(x * 2.13 + 17.3, y * 2.31 + 9.1) * 0.26
       + vnoise(x * 4.71 + 31.7, y * 5.03 + 47.9) * 0.12;
}

function makeGlowSprite(size, r, g, b) {
  const c = document.createElement("canvas");
  c.width = c.height = size;
  const ctx = c.getContext("2d");
  const half = size / 2;
  const grd = ctx.createRadialGradient(half, half, 0, half, half, half);
  grd.addColorStop(0, `rgba(${r},${g},${b},1)`);
  grd.addColorStop(0.35, `rgba(${r},${g},${b},0.45)`);
  grd.addColorStop(1, `rgba(${r},${g},${b},0)`);
  ctx.fillStyle = grd;
  ctx.fillRect(0, 0, size, size);
  return c;
}

export class CampfireVisualizer {
  static label = 'Campfire';
  static type = 'bar';

  constructor(canvas, analyser) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d", { alpha: true });
    this.analyser = analyser;

    this.freq = new Uint8Array(analyser.frequencyBinCount);
    this.binRanges = null;

    this.levels = new Float32Array(BANDS);
    this.raw = new Float32Array(BANDS);
    this.env = new Float32Array(CREST);
    this.envTmp = new Float32Array(CREST);
    this.crestY = new Float32Array(CREST);
    this.xs = null;

    this.sparks = [];
    this.bass = 0;
    this.bassSlow = 0;
    this.flux = 0;
    this.burstAt = -10;

    this._t = 0;
    this._lastNow = 0;

    this._w = 0;
    this._h = 0;
    this._grads = null;
    this._bedGrad = null;
    this._coals = null;
    this._bloomA = null;
    this._bloomB = null;

    this._sparkSprite = makeGlowSprite(32, 255, 200, 120);
    this._puffSprite = makeGlowSprite(48, 255, 140, 40);
    this._coalSprite = makeGlowSprite(64, 14, 130, 105);
  }

  _computeBinRanges() {
    const sr = (this.analyser.context && this.analyser.context.sampleRate) || 44100;
    const binCount = this.analyser.frequencyBinCount;
    const hzPerBin = sr / this.analyser.fftSize;
    const logMin = Math.log(LOG_MIN_HZ);
    const logSpan = Math.log(LOG_MAX_HZ) - logMin;

    const ranges = new Array(BANDS);
    for (let i = 0; i < BANDS; i++) {
      const hzA = Math.exp(logMin + logSpan * (i / BANDS));
      const hzB = Math.exp(logMin + logSpan * ((i + 1) / BANDS));
      let a = Math.max(1, Math.floor(hzA / hzPerBin));
      let b = Math.min(binCount, Math.ceil(hzB / hzPerBin));
      if (b <= a) b = Math.min(binCount, a + 1);
      ranges[i] = [a, b];
    }
    return ranges;
  }

  _rebuildCaches(w, h) {
    if (w === this._w && h === this._h && this._grads) return;
    this._w = w;
    this._h = h;

    this._grads = LAYERS.map(layer => {
      const g = this.ctx.createLinearGradient(0, 0, 0, h);
      for (const [pos, color] of layer.stops) g.addColorStop(pos, color);
      return g;
    });

    const bed = this.ctx.createLinearGradient(0, h - h * 0.12, 0, h);
    bed.addColorStop(0, "rgba(12,45,130,0)");
    bed.addColorStop(0.6, "rgba(12,48,135,0.45)");
    bed.addColorStop(1, "rgba(16,150,118,0.9)");
    this._bedGrad = bed;

    this.xs = new Float32Array(CREST);
    for (let p = 0; p < CREST; p++) this.xs[p] = (p / (CREST - 1)) * w;

    let s = 424242;
    const rnd = () => (s = (s * 16807) % 2147483647) / 2147483647;
    const count = Math.max(8, Math.min(40, Math.round(w / (h * 0.8))));
    this._coals = [];
    for (let i = 0; i < count; i++) {
      this._coals.push({ x: rnd() * w, r: h * (0.10 + rnd() * 0.16), ph: rnd() * 10 });
    }

    const mk = (dw, dh) => {
      const c = document.createElement("canvas");
      c.width = Math.max(1, dw);
      c.height = Math.max(1, dh);
      return c;
    };
    this._bloomA = mk(w >> 1, h >> 1);
    this._bloomB = mk(w >> 2, h >> 2);
  }

  start() {}

  stop() {
    this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    this.levels.fill(0);
    this.raw.fill(0);
    this.sparks.length = 0;
    this.bass = 0;
    this.bassSlow = 0;
    this._lastNow = 0;
  }

  dispose() {
    this.stop();
    this._grads = null;
    this._bloomA = null;
    this._bloomB = null;
    this._coals = null;
  }

  render() {
    const now = performance.now() / 1000;
    let dt = this._lastNow ? now - this._lastNow : 1 / 60;
    if (dt > 0.1) dt = 0.1;
    if (dt <= 0) dt = 1 / 240;
    this._lastNow = now;
    this._t += dt;

    this._update(dt);
    this._draw(dt);
  }

  _update(dt) {
    const an = this.analyser;
    if (this.freq.length !== an.frequencyBinCount) {
      this.freq = new Uint8Array(an.frequencyBinCount);
      this.binRanges = null;
    }
    if (!this.binRanges) this.binRanges = this._computeBinRanges();
    an.getByteFrequencyData(this.freq);

    const freq = this.freq;
    const kUp = 1 - Math.exp(-ATTACK * dt);
    const kDn = 1 - Math.exp(-RELEASE * dt);

    let bassSum = 0, flux = 0;
    const bassBands = Math.max(1, (BANDS * 0.16) | 0);
    const fluxFrom = (BANDS * 0.5) | 0;

    for (let i = 0; i < BANDS; i++) {
      const [a, b] = this.binRanges[i];
      let max = 0, sum = 0;
      for (let j = a; j < b; j++) {
        const q = freq[j];
        if (q > max) max = q;
        sum += q;
      }
      const avg = sum / (b - a);
      let v = (max * 0.7 + avg * 0.3) / 255;
      v = Math.min(1, v * (1 + (i / BANDS) * TILT));

      if (i < bassBands) bassSum += v;
      if (i >= fluxFrom) {
        const d = v - this.raw[i];
        if (d > 0) flux += d;
      }
      this.raw[i] = v;

      const cur = this.levels[i];
      this.levels[i] = cur + (v - cur) * (v > cur ? kUp : kDn);
    }

    const bass = bassSum / bassBands;
    this.bass += (bass - this.bass) * (1 - Math.exp(-14 * dt));
    this.bassSlow += (bass - this.bassSlow) * (1 - Math.exp(-2.2 * dt));
    this.flux = flux / (BANDS - fluxFrom);

    // Envelope: cosine-interp bands onto crest points, then two smoothing passes.
    const env = this.env, tmp = this.envTmp, lev = this.levels;
    for (let p = 0; p < CREST; p++) {
      const fi = (p / (CREST - 1)) * (BANDS - 1);
      const i0 = fi | 0;
      const f = fi - i0;
      const cf = (1 - Math.cos(f * Math.PI)) * 0.5;
      env[p] = lev[i0] * (1 - cf) + lev[Math.min(BANDS - 1, i0 + 1)] * cf;
    }
    for (let pass = 0; pass < 2; pass++) {
      for (let p = 0; p < CREST; p++) {
        const a = env[p > 0 ? p - 1 : 0];
        const c = env[p < CREST - 1 ? p + 1 : CREST - 1];
        tmp[p] = (a + 2 * env[p] + c) * 0.25;
      }
      env.set(tmp);
    }
  }

  _spawnSpark(x, y, kick = 1) {
    if (this.sparks.length >= SPARK_MAX) return;
    this.sparks.push({
      x, y,
      vx: (Math.random() - 0.5) * this._h * 0.6,
      vy: -(0.8 + Math.random() * 1.6) * this._h * kick,
      size: this._h * (0.012 + Math.random() * 0.02),
      age: 0,
      life: 0.7 + Math.random() * 1.1,
      tw: Math.random() * 10,
      puff: false,
    });
  }

  _spawnPuff(x, y) {
    if (this.sparks.length >= SPARK_MAX) return;
    this.sparks.push({
      x, y,
      vx: (Math.random() - 0.5) * this._h * 0.25,
      vy: -(0.5 + Math.random() * 0.5) * this._h,
      size: this._h * (0.08 + Math.random() * 0.07),
      age: 0,
      life: 0.5 + Math.random() * 0.5,
      tw: Math.random() * 10,
      puff: true,
    });
  }

  _draw(dt) {
    const ctx = this.ctx;
    const w = this.canvas.width;
    const h = this.canvas.height;
    if (!w || !h) return;

    this._rebuildCaches(w, h);
    ctx.clearRect(0, 0, w, h);

    const t = this._t;
    const bass = this.bass;
    const pump = 1 + bass * BASS_PUMP;

    // Ember bed
    ctx.globalAlpha = Math.min(1, 0.45 + bass * 0.55);
    ctx.fillStyle = this._bedGrad;
    ctx.fillRect(0, h - h * 0.12, w, h * 0.12);
    ctx.globalAlpha = 1;

    ctx.globalCompositeOperation = "lighter";

    // Coals
    const coal = this._coalSprite;
    for (const c of this._coals) {
      const n = fbm(c.ph, t * 0.7);
      const a = 0.10 + n * 0.30 + bass * 0.35;
      if (a <= 0.02) continue;
      ctx.globalAlpha = Math.min(0.8, a);
      const d = c.r * 3.2;
      ctx.drawImage(coal, c.x - d / 2, h - c.r * 0.3 - d / 2, d, d);
    }
    ctx.globalAlpha = 1;

    // Flame layers
    const env = this.env, xs = this.xs, crestY = this.crestY;
    for (let li = 0; li < LAYERS.length; li++) {
      const L = LAYERS[li];
      const tt = t * L.speed + L.seed;
      const maxH = h * 0.94;

      for (let p = 0; p < CREST; p++) {
        const idle = IDLE * (0.55 + 0.45 * fbm(p * 0.11 + L.seed, t * 0.6));
        const e = Math.max(env[p], idle);
        const n = fbm(p * L.xf + L.seed, tt);
        let hgt = Math.pow(e, L.pow) * L.scale * pump * (0.72 + 0.5 * n) * h;
        // flicker cuts into the tip, never the base
        hgt *= 1 + (fbm(p * L.xf * 1.9 + 7.7 + L.seed, tt * 1.35) - 0.5) * L.flick;
        if (hgt > maxH) hgt = maxH;
        crestY[p] = h - hgt;
      }

      ctx.fillStyle = this._grads[li];
      ctx.beginPath();
      ctx.moveTo(-4, h + 4);
      ctx.lineTo(-4, crestY[0]);
      for (let p = 1; p < CREST; p++) {
        const mx = (xs[p - 1] + xs[p]) * 0.5;
        const my = (crestY[p - 1] + crestY[p]) * 0.5;
        ctx.quadraticCurveTo(xs[p - 1], crestY[p - 1], mx, my);
      }
      ctx.lineTo(w + 4, crestY[CREST - 1]);
      ctx.lineTo(w + 4, h + 4);
      ctx.closePath();
      ctx.fill();
    }

    this._emitParticles(w, h);
    this._drawParticles(dt, t);

    ctx.globalCompositeOperation = "source-over";
    this._bloom(w, h);
  }

  _emitParticles(w, h) {
    // Treble transients feed the spark budget
    let budget = this.flux * 26;
    while (budget > 0) {
      if (budget < 1 && Math.random() > budget) break;
      budget -= 1;
      const p = (Math.random() * CREST) | 0;
      if (this.env[p] > 0.3) {
        this._spawnSpark(this.xs[p], h - this.env[p] * h * 0.7);
      }
    }
    if (Math.random() < 0.35 && this.sparks.length < SPARK_MAX * 0.5) {
      const p = (Math.random() * CREST) | 0;
      this._spawnSpark(this.xs[p], h - Math.max(this.env[p], IDLE) * h * 0.6);
    }

    // Bass hit -> burst of sparks + fire puffs
    if (this.bass - this.bassSlow > 0.14 && this._t - this.burstAt > BURST_COOLDOWN) {
      this.burstAt = this._t;
      const n = 5 + (Math.random() * 5) | 0;
      for (let i = 0; i < n; i++) {
        this._spawnSpark(Math.random() * w, h - Math.random() * h * 0.3, 1.4);
      }
      for (let i = 0; i < 3; i++) {
        const p = (Math.random() * CREST) | 0;
        this._spawnPuff(this.xs[p], h - this.env[p] * h * 0.8);
      }
    }
  }

  _drawParticles(dt, t) {
    const ctx = this.ctx;
    const sparks = this.sparks;
    if (!sparks.length) return;
    const h = this._h;

    for (let i = sparks.length - 1; i >= 0; i--) {
      const s = sparks[i];
      s.age += dt;
      if (s.age >= s.life || s.y < -h * 0.2) {
        sparks[i] = sparks[sparks.length - 1];
        sparks.pop();
        continue;
      }
      const turb = fbm(s.x * 0.01 + s.tw, t * 1.8) - 0.5;
      s.vx += turb * h * 4 * dt;
      s.vy -= h * 0.35 * dt; // buoyancy
      s.x += s.vx * dt;
      s.y += s.vy * dt;

      const lifeT = s.age / s.life;
      const fade = 1 - lifeT;

      if (s.puff) {
        const sz = s.size * (1.2 - lifeT * 0.7);
        ctx.globalAlpha = fade * 0.4;
        ctx.drawImage(this._puffSprite, s.x - sz * 2, s.y - sz * 2, sz * 4, sz * 4);
      } else {
        const twinkle = 0.55 + 0.45 * Math.sin(s.age * 24 + s.tw);
        ctx.globalAlpha = Math.min(1, fade * twinkle * 1.2);
        const g = s.size * 5;
        ctx.drawImage(this._sparkSprite, s.x - g / 2, s.y - g / 2, g, g);
        ctx.fillStyle = "rgba(255,190,110,0.95)";
        ctx.fillRect(s.x - s.size / 2, s.y - s.size / 2, s.size, s.size);
      }
    }
    ctx.globalAlpha = 1;
  }

  _bloom(w, h) {
    const a = this._bloomA, b = this._bloomB;
    if (!a || !b) return;
    const actx = a.getContext("2d");
    const bctx = b.getContext("2d");
    actx.clearRect(0, 0, a.width, a.height);
    actx.drawImage(this.canvas, 0, 0, a.width, a.height);
    bctx.clearRect(0, 0, b.width, b.height);
    bctx.drawImage(a, 0, 0, b.width, b.height);

    const ctx = this.ctx;
    ctx.globalCompositeOperation = "lighter";
    ctx.globalAlpha = 0.20;
    ctx.drawImage(a, 0, 0, w, h);
    ctx.globalAlpha = 0.40 + this.bass * 0.2;
    ctx.drawImage(b, 0, 0, w, h);
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = "source-over";
  }
}
