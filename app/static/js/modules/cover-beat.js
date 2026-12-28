/**
 * The cover of the playing track lives with the music: a beat of the bass
 * gives it a small push. Without beats (a quiet passage, a remote device playing) a
 * soft one comes now and then.
 *
 * Off with the classic look (sf_cover_new), without cover motion (sf_cover_motion),
 * with reduced motion and on a phone in power save.
 */
import { readSpectrum } from "../player/visualizer-bridge.js";

const PLAYING = ".track.is-playing:not(.is-paused):not(.is-loading)";
const POLL_MS = 33;
const GAP_MS = 380;
const QUIET_MS = 2600;
const BASS_BINS = 0.008; // the share of the spectrum below ~180 Hz
const RISE = 0.035;
const CALM = window.matchMedia("(prefers-reduced-motion: reduce)");
const DESK = window.matchMedia("(hover: hover) and (pointer: fine)");

const _bins = new Uint8Array(1024);
let _playing = false;
let _timer = 0;
let _average = 0;
let _lastLevel = 0;
let _lastBeat = 0;

function bassLevel() {
  const bins = readSpectrum(_bins);
  if (!bins) return 0;
  const count = Math.max(3, Math.round(bins * BASS_BINS));
  let sum = 0;
  for (let i = 0; i < count; i++) sum += _bins[i];
  return sum / count / 255;
}

function pulse(power) {
  for (const row of document.querySelectorAll(PLAYING)) {
    row.querySelector(".track-cover, .icon")?.animate(
      [{ transform: `scale(${1 + power * 0.14})` }, { transform: "scale(1)" }],
      { duration: 520, easing: "cubic-bezier(.2, .7, .3, 1)" },
    );
  }
}

function poll() {
  const now = performance.now();
  const level = bassLevel();
  const rise = level - _average;
  const beat = level > 0.2 && rise > RISE && level >= _lastLevel;
  _average += (level - _average) * 0.12;
  _lastLevel = level;
  if (now - _lastBeat < (beat ? GAP_MS : QUIET_MS)) return;
  if (!document.querySelector(PLAYING)) return;
  _lastBeat = now;
  pulse(beat ? Math.min(1, 0.65 + rise * 2.5) : 0.45);
}

// No timer while nothing may move: a hidden page must not be woken 30 times a second.
function sync() {
  const body = document.body.classList;
  const still = document.hidden || CALM.matches || body.contains("covers-classic") || body.contains("covers-still")
    || (!DESK.matches && body.contains("power-save"));
  const on = _playing && !still;
  if (on === !!_timer) return;
  clearInterval(_timer);
  _timer = on ? setInterval(poll, POLL_MS) : 0;
}

function setPlaying(on) {
  _playing = on;
  sync();
}

export function initCoverBeat() {
  window.addEventListener("player:play", () => setPlaying(true));
  window.addEventListener("player:pause", () => setPlaying(false));
  window.addEventListener("player:ended", () => setPlaying(false));
  window.addEventListener("player:remote_state", (e) => setPlaying(!!e.detail?.track && !e.detail.paused));
  document.addEventListener("visibilitychange", sync);
  for (const name of ["power_save", "cover_new", "cover_motion"]) {
    window.addEventListener(`sf:${name}_change`, () => setTimeout(sync));
  }
  for (const query of [CALM, DESK]) query.addEventListener?.("change", sync);
}
