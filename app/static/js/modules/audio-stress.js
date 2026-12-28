// Audio stress test, started from the Logs modal (STRESS). While music plays it
// fires each suspected main-thread load every few seconds, phase by phase, and
// counts the audio actually lost at the output (glitch-sentinel) plus the long
// tasks it caused. A load that makes the sound stick shows up as lost ms in its
// phase and not in the idle ones. Results land in the log as [STRESS] lines.

import { getActiveMedia } from "../player/ui.js";
import { armGlitchSentinel, getAudioCtxInfo, getAudioPlaybackStats } from "../player/visualizer-bridge.js";
import { refreshLibrary, renderLibraryList, checkLibraryVersionNow } from "./library.js";
import { saveUserStorage } from "./storage-sync.js";
import { requestSync } from "./network-gate.js";

const PHASE_MS = 25000;
const TICK_MS = 2500;
const SENTINEL_STEP_MS = 5;
const SENTINEL_SETTLE_MS = 1500;

const PHASES = [
  { name: "idle", run: null },
  { name: "library-version", run: () => checkLibraryVersionNow() },
  { name: "library-full-refresh", run: () => refreshLibrary({ force: true }) },
  {
    name: "page-return",
    run: () => {
      document.dispatchEvent(new Event("visibilitychange"));
      window.dispatchEvent(new Event("focus"));
    },
  },
  { name: "storage-heartbeat", run: () => { saveUserStorage(); requestSync(); } },
  { name: "list-render", run: () => renderLibraryList() },
  { name: "idle-again", run: null },
];

let _running = false;

function log(msg) {
  console.warn(`[STRESS] ${msg}`);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function statsDelta(a, b) {
  if (!a || !b) return "";
  const parts = [];
  for (const key in b) {
    const d = b[key] - (a[key] ?? 0);
    if (d) parts.push(`${key}+${Math.round(d * 1000) / 1000}`);
  }
  return parts.length ? ` chrome=[${parts.join(" ")}]` : "";
}

// The sentinel reports cumulative loss inside a one-minute epoch; a smaller
// value than the last one means a new epoch started.
function createLossMeter() {
  let prev = 0;
  let lost = 0;
  let events = 0;
  const onLoss = (e) => {
    const v = Number(e.detail?.lost) || 0;
    lost += v >= prev ? v - prev : v;
    prev = v;
    events++;
  };
  window.addEventListener("sf:audio_underrun", onLoss);
  return {
    take() {
      const out = { lost, events };
      lost = 0;
      events = 0;
      return out;
    },
    stop() { window.removeEventListener("sf:audio_underrun", onLoss); },
  };
}

function createLongTaskMeter() {
  let count = 0;
  let total = 0;
  let max = 0;
  let obs = null;
  try {
    if ((PerformanceObserver.supportedEntryTypes || []).includes("longtask")) {
      obs = new PerformanceObserver((list) => {
        for (const e of list.getEntries()) {
          count++;
          total += e.duration;
          if (e.duration > max) max = e.duration;
        }
      });
      obs.observe({ type: "longtask", buffered: false });
    }
  } catch { obs = null; }
  return {
    take() {
      const out = { count, total: Math.round(total), max: Math.round(max) };
      count = 0;
      total = 0;
      max = 0;
      return out;
    },
    stop() { obs?.disconnect(); },
  };
}

async function runPhase(phase, meters) {
  const el = getActiveMedia();
  const ctx0 = getAudioCtxInfo();
  const stats0 = getAudioPlaybackStats();
  const t0 = performance.now();
  const media0 = el?.currentTime ?? 0;
  meters.loss.take();
  meters.tasks.take();

  const end = t0 + PHASE_MS;
  while (performance.now() < end) {
    if (phase.run) {
      try { await Promise.resolve(phase.run()); } catch (e) { log(`${phase.name} step failed: ${e?.message || e}`); }
    }
    await sleep(Math.max(0, Math.min(TICK_MS, end - performance.now())));
  }

  const wall = (performance.now() - t0) / 1000;
  const ctx1 = getAudioCtxInfo();
  const ctxLostMs = ctx0 && ctx1 ? Math.max(0, Math.round((wall - (ctx1.currentTime - ctx0.currentTime)) * 1000)) : -1;
  const rate = el?.playbackRate || 1;
  const mediaAdv = (el?.currentTime ?? 0) - media0;
  const mediaLostMs = el && !el.paused ? Math.round((wall * rate - mediaAdv) * 1000) : -1;
  const loss = meters.loss.take();
  const tasks = meters.tasks.take();
  const row = {
    phase: phase.name,
    lostMs: loss.lost,
    lossEvents: loss.events,
    ctxLagMs: ctxLostMs,
    mediaLagMs: mediaLostMs,
    longTasks: tasks.count,
    longTaskMs: tasks.total,
    longTaskMax: tasks.max,
    paused: !!el?.paused,
  };
  log(`phase=${row.phase} lost=${row.lostMs}ms events=${row.lossEvents} ctxLag=${row.ctxLagMs}ms mediaLag=${row.mediaLagMs}ms longtasks=${row.longTasks} (${row.longTaskMs}ms, max ${row.longTaskMax}ms)${row.paused ? " PAUSED" : ""}${statsDelta(stats0, getAudioPlaybackStats())}`);
  return row;
}

export async function runAudioStress({ onPhase } = {}) {
  if (_running) return null;
  const el = getActiveMedia();
  if (!el || el.paused) {
    log("start music first: the test measures what the playing track loses");
    return null;
  }
  const info = getAudioCtxInfo();
  if (!info) {
    log("no AudioContext (direct output): the sentinel has nothing to sit in");
    return null;
  }
  _running = true;
  const meters = { loss: createLossMeter(), tasks: createLongTaskMeter() };
  const rows = [];
  try {
    const armed = await armGlitchSentinel({ stepMs: SENTINEL_STEP_MS });
    if (!armed) log("glitch-sentinel could not be armed: lostMs will stay 0, rely on ctxLag");
    await sleep(SENTINEL_SETTLE_MS);
    let hint = "default";
    try { hint = localStorage.getItem("sf_exp_latency") || "default"; } catch {}
    let engine = "?";
    try { engine = localStorage.getItem("sf_dsp_engine") || "default"; } catch {}
    log(`start: ${PHASES.length} phases x ${PHASE_MS / 1000}s, action every ${TICK_MS / 1000}s; ctx=${info.state} sr=${info.sampleRate} base=${(info.baseLatency * 1000).toFixed(1)}ms out=${(info.outputLatency * 1000).toFixed(1)}ms hint=${hint} engine=${engine} hidden=${document.visibilityState === "hidden"}`);
    for (let i = 0; i < PHASES.length; i++) {
      onPhase?.(i + 1, PHASES.length, PHASES[i].name);
      rows.push(await runPhase(PHASES[i], meters));
    }
    log("summary (lost = audio missing at the output; compare each phase with idle):");
    for (const r of rows) {
      log(`  ${r.phase.padEnd(22)} lost=${String(r.lostMs).padStart(5)}ms  longtasks=${r.longTasks} max=${r.longTaskMax}ms`);
    }
    return rows;
  } finally {
    meters.loss.stop();
    meters.tasks.stop();
    _running = false;
  }
}
