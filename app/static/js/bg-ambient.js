/**
 * Ambient Background Canvas
 * Animated ambient music background: orbs, waves, particles, grid.
 *
 * Settings:
 *   sf_bg_ambient       — on/off (default: true)
 *   sf_ps_bg_ambient    — exempt from power save (default: false)
 *
 * Controlled via Settings + system events.
 */

import { Settings } from "./modules/storage-sync.js";
import { runWhenVisibleStaggered } from "./utils.js";

const ACCENT  = [25, 227, 177];
const ACCENT2 = [56, 130, 220];
const BG_COLOR = '#07090b';
const CANVAS_ID = 'bgAmbientCanvas';
const NOTES = ['♪', '♫', '♩', '♬'];

function rgba(c, a) { return `rgba(${c[0]},${c[1]},${c[2]},${a})`; }

// Every drawn frame invalidates the backdrop-filter cache of every glass surface
// above this canvas, so the draw rate is the price of the whole page: 30 fps
// halves it (quarters it on 120 Hz panels) and slow-drifting particles do not
// show the difference. Particle motion is scaled by real elapsed time.
const FRAME_MS = 1000 / 30;
const BASE_FRAME_MS = 1000 / 60;

let canvas, ctx;
let W = 0, H = 0;
let raf = null;
let t0  = null;
let _lastDrawTs = 0;
let _running = false;
let _audioPlaying = false;
let _playbackStarted = false;
let _bgStatic = null;

function showStatic() {
  if (canvas) canvas.style.display = 'none';
  if (_bgStatic) { _bgStatic.hidden = false; return; }
  _bgStatic = document.createElement('div');
  _bgStatic.className = 'bg-static';
  document.body.insertAdjacentElement('afterbegin', _bgStatic);
}

function hideStatic() {
  if (_bgStatic) _bgStatic.hidden = true;
  if (canvas) canvas.style.display = 'block';
}

// ── orbs ──────────────────────────────────────────────────────────
let orbs = [];
function rebuildOrbs() {
  orbs = [
    { x: W * 0.10, y: H * 0.20, r: 260, phase: 0,   spd: 0.55, c: ACCENT  },
    { x: W * 0.88, y: H * 0.72, r: 310, phase: 2.1, spd: 0.75, c: ACCENT2 },
    { x: W * 0.55, y: H * 0.48, r: 200, phase: 4.2, spd: 0.45, c: ACCENT  },
  ];
}

// ── particles ─────────────────────────────────────────────────────
let particles = [];
function mkParticle(fresh) {
  return {
    x:        fresh ? Math.random() * W : Math.random() * W,
    y:        fresh ? Math.random() * H : H + 12,
    vy:       -(0.15 + Math.random() * 0.45),
    vx:       (Math.random() - 0.5) * 0.22,
    size:     0.8 + Math.random() * 1.8,
    alpha:    0.06 + Math.random() * 0.26,
    isNote:   Math.random() < 0.08,
    note:     NOTES[Math.floor(Math.random() * NOTES.length)],
    noteSize: 11 + Math.random() * 9,
  };
}
function initParticles() {
  particles = Array.from({ length: 65 }, () => mkParticle(true));
}

// ── draw helpers ───────────────────────────────────────────────────
function drawGrid() {
  const cols = 22, rows = 13;
  ctx.strokeStyle = rgba(ACCENT, 0.022);
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let c = 0; c <= cols; c++) {
    const x = c * (W / cols);
    ctx.moveTo(x, 0); ctx.lineTo(x, H);
  }
  for (let r = 0; r <= rows; r++) {
    const y = r * (H / rows);
    ctx.moveTo(0, y); ctx.lineTo(W, y);
  }
  ctx.stroke();
}

function drawOrbs(t) {
  orbs.forEach(o => {
    const pulse = Math.sin(t * o.spd + o.phase) * 0.38 + 0.72;
    const r = o.r * pulse;
    const grd = ctx.createRadialGradient(o.x, o.y, 0, o.x, o.y, r);
    grd.addColorStop(0,   rgba(o.c, 0.09));
    grd.addColorStop(0.45, rgba(o.c, 0.035));
    grd.addColorStop(1,   rgba(o.c, 0));
    ctx.globalAlpha = 1;
    ctx.fillStyle = grd;
    ctx.beginPath();
    ctx.arc(o.x, o.y, r, 0, Math.PI * 2);
    ctx.fill();
  });
}

function drawWaves(t) {
  const layers = [
    { amp: 18, freq: 0.0055, spd: 0.40, alpha: 0.09, lw: 1.2, c: ACCENT  },
    { amp: 12, freq: 0.0080, spd: 0.60, alpha: 0.06, lw: 1.0, c: ACCENT2 },
    { amp: 26, freq: 0.0035, spd: 0.25, alpha: 0.05, lw: 1.5, c: ACCENT  },
  ];
  layers.forEach(({ amp, freq, spd, alpha, lw, c }, i) => {
    const baseY = H * (0.38 + i * 0.07);
    ctx.beginPath();
    ctx.lineWidth = lw;
    ctx.strokeStyle = rgba(c, alpha);
    for (let x = 0; x <= W; x += 4) {
      const y = baseY
        + Math.sin(x * freq + t * spd) * amp
        + Math.cos(x * 0.0025 + t * spd * 0.7) * amp * 0.45;
      x === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
    }
    ctx.stroke();
  });
}

function drawParticles(step) {
  ctx.save();
  particles.forEach(p => {
    p.x += p.vx * step;
    p.y += p.vy * step;
    if (p.y < -20) Object.assign(p, mkParticle(false));
    ctx.globalAlpha = p.alpha;
    ctx.fillStyle = rgba(ACCENT, 1);
    if (p.isNote) {
      ctx.font = `${p.noteSize}px serif`;
      ctx.fillText(p.note, p.x, p.y);
    } else {
      ctx.beginPath();
      ctx.arc(p.x, p.y, p.size, 0, Math.PI * 2);
      ctx.fill();
    }
  });
  ctx.restore();
}

function drawVignette() {
  const grd = ctx.createRadialGradient(W / 2, H / 2, H * 0.28, W / 2, H / 2, H * 0.88);
  grd.addColorStop(0, 'rgba(0,0,0,0)');
  grd.addColorStop(1, 'rgba(0,0,0,0.52)');
  ctx.globalAlpha = 1;
  ctx.fillStyle = grd;
  ctx.fillRect(0, 0, W, H);
}

// ── animation loop ─────────────────────────────────────────────────
function drawFrame(ts = performance.now()) {
  if (!t0) t0 = ts;
  const t = (ts - t0) / 1000;
  // Velocities are per 60 Hz frame; keep the same on-screen speed at any rate.
  const step = _lastDrawTs ? Math.min(4, (ts - _lastDrawTs) / BASE_FRAME_MS) : 1;
  _lastDrawTs = ts;

  ctx.fillStyle = BG_COLOR;
  ctx.fillRect(0, 0, W, H);

  drawGrid();
  drawOrbs(t);
  drawWaves(t);
  drawParticles(step);
  drawVignette();
}

function frame(ts) {
  if (!_running) return;
  raf = requestAnimationFrame(frame);
  if (ts - _lastDrawTs < FRAME_MS - 1) return;
  drawFrame(ts);
}

function start() {
  if (_running) return;
  hideStatic();
  _running = true;
  t0 = null;
  _lastDrawTs = 0;
  raf = requestAnimationFrame(frame);
}

function stop() {
  if (_running) {
    _running = false;
    if (raf) { cancelAnimationFrame(raf); raf = null; }
  }
  showStatic();
}

// ── state check ────────────────────────────────────────────────────
function shouldRun() {
  const enabled   = Settings.get('sf_bg_ambient', true);
  const powerSave = Settings.get('sf_power_save', false);
  const exempted  = Settings.get('sf_ps_bg_ambient', false);
  return enabled && document.visibilityState === 'visible' && !(powerSave && !exempted);
}

function shouldShow() {
  return Settings.get('sf_bg_ambient', true);
}

function sync() {
  if (shouldRun()) {
    start();
  } else {
    stop();
  }
}

// ── resize ─────────────────────────────────────────────────────────
function onResize() {
  W = canvas.width  = window.innerWidth;
  H = canvas.height = window.innerHeight;
  rebuildOrbs();
}

// ── public API ─────────────────────────────────────────────────────
export function init() {
  if (document.getElementById(CANVAS_ID)) return; // already inited

  canvas = document.createElement('canvas');
  canvas.id = CANVAS_ID;
  canvas.style.cssText = [
    'position:fixed',
    'inset:0',
    'width:100%',
    'height:100%',
    'z-index:-5',
    'pointer-events:none',
    'display:block',
  ].join(';');

  // Insert as the first child of body
  document.body.insertAdjacentElement('afterbegin', canvas);

  // Opaque: every frame starts with a full BG_COLOR fill, and an opaque layer
  // lets the compositor skip whatever lies beneath it.
  ctx = canvas.getContext('2d', { alpha: false });
  W = canvas.width  = window.innerWidth;
  H = canvas.height = window.innerHeight;

  rebuildOrbs();
  initParticles();

  window.addEventListener('resize', onResize);
  window.addEventListener('sf:bg_ambient_change',    sync);
  window.addEventListener('sf:power_save_change',    sync);
  window.addEventListener('sf:ps_bg_ambient_change', sync);
  window.addEventListener('player:play', () => {
    _playbackStarted = true;
    _audioPlaying = true;
    sync();
  });
  window.addEventListener('player:pause', () => {
    _audioPlaying = false;
    sync();
  });
  window.addEventListener('player:ended', () => {
    _audioPlaying = false;
    sync();
  });
  // Stopping stays immediate; the restart waits its turn.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') runWhenVisibleStaggered('bg-ambient.sync', sync);
    else sync();
  });

  sync();
}
