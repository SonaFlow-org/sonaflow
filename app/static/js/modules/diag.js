// Opt-in lightweight screen-off diagnostics.
// Writes [DIAG] lines into the shared console buffer (window.__sfDebugLog) so the
// in-app Logs viewer can export them AFTER a screen-off glitch — the bug vanishes
// the moment the screen turns on, so live DevTools can't see it; this must be
// passive and cheap enough that it never adds to the load it measures.
//
// Off until switched on (no code edit): the DIAG button in the Logs modal, which
// stores sf_diag per device and mirrors it to that device's server row.
//
// Reads (Logs modal -> filter "DIAG" -> Download):
//   loop-lag +Nms       -> main-thread jam / CPU throttle window (correlate with
//                          surrounding heartbeat/storage/preload lines for the culprit)
//   audio:* waiting/...  -> real buffer starvation / media-element stall
//   audioctx-fast        -> audio clock ahead of wallclock: degraded output pulls media too fast
//   chrome-underrun +N   -> Chrome itself failed to feed the device (playbackStats);
//                          a heard glitch without this line happened after the browser
//   net <type> Nms NKB     -> request made while hidden (or >1 s / >1 MB any time)
//   battery / visibility -> confirms "only on battery + screen off"

import { audio, audioB, video, getActiveMedia } from "../player/ui.js";
import { getAudioCtxDiag, getAudioPlaybackStats } from "../player/visualizer-bridge.js";
import { pcmFacade } from "../player/pcm-player.js";

function _enabled() {
  try {
    const mode = localStorage.getItem("sf_diag");
    return mode === "on" || mode === "full";
  } catch { return false; }
}

let _sampler = 0;

const LAG_SAMPLE_MS = 1000;
const LAG_WARN_MS = 150;

function hidden() { return document.visibilityState === "hidden"; }

function bufAhead(el) {
  try {
    const b = el.buffered;
    for (let i = 0; i < b.length; i++) {
      if (el.currentTime >= b.start(i) && el.currentTime <= b.end(i)) return b.end(i) - el.currentTime;
    }
  } catch {}
  return 0;
}

function log(msg) {
  // console.warn so it survives the "debug" filter and stands out in Logs.
  console.warn(`[DIAG] ${msg}`);
}

// iOS audio session: "interrupted" that never clears is the silent-play-after-unlock suspect.
function sess() {
  const s = navigator.audioSession;
  return s ? `${s.type || "?"}/${s.state || "?"}` : "-";
}

function snap(el, name, ev) {
  const ctx = getAudioCtxDiag?.();
  const ms = navigator.mediaSession?.playbackState || "-";
  // md=n while playing means the platform dropped the session — that is what
  // takes the player card off the lock screen and the audio focus with it.
  const md = navigator.mediaSession?.metadata ? "y" : "n";
  log(`audio:${name} ${ev} rs=${el.readyState} ns=${el.networkState} ct=${el.currentTime.toFixed(1)} buf=${bufAhead(el).toFixed(1)}s vol=${el.volume.toFixed(2)} muted=${el.muted} ctx=${ctx?.state || "-"} as=${sess()} ms=${ms} md=${md} hidden=${hidden()}`);
}

// Who stopped the audio? A pause the page asked for goes through this wrapper
// and prints its caller; a pause with no matching line came from the browser
// or the OS (background suspension, audio-focus loss) and nothing else can
// tell the two apart after the fact.
function instrumentPause(el, name) {
  if (!el || el.__diagPausePatched) return;
  el.__diagPausePatched = true;
  const orig = el.pause.bind(el);
  el.pause = function patchedPause() {
    if (_enabled()) {
      const frames = (new Error().stack || "").split("\n").slice(2, 5)
        .map(s => s.trim().replace(/^at\s+/, "").replace(/\s*\(.*?\/static\//, " @"))
        .join(" <- ");
      log(`pause():${name} by=${frames || "?"} hidden=${hidden()}`);
    }
    return orig();
  };
}

// Main-thread blocks that make the Web Audio render miss its deadline.
// longtask gives the duration; long-animation-frame (Chrome 123+) names the script.
const LONG_TASK_MS = 50;
const LOAF_SCRIPTS_MAX = 3;
let _longTaskObservers = [];

function _shortSrc(url) {
  return String(url || "").replace(/^.*\/static\//, "").replace(/\?.*$/, "") || "?";
}

function _onLongTasks(list) {
  for (const e of list.getEntries()) {
    if (e.duration < LONG_TASK_MS) continue;
    if (e.entryType === "long-animation-frame") {
      const scripts = (e.scripts || [])
        .slice()
        .sort((a, b) => b.duration - a.duration)
        .slice(0, LOAF_SCRIPTS_MAX)
        .map(s => `${s.invokerType || "?"}:${s.invoker || "?"} ${s.sourceFunctionName || "anon"}@${_shortSrc(s.sourceURL)}:${s.sourceCharPosition ?? "?"} ${s.duration | 0}ms`)
        .join(" | ");
      log(`loaf ${e.duration | 0}ms block=${(e.blockingDuration ?? 0) | 0}ms scripts=[${scripts || "-"}] hidden=${hidden()}`);
    } else {
      const who = (e.attribution || []).map(a => a.containerSrc || a.containerName || a.name).filter(Boolean).join(",");
      log(`longtask ${e.duration | 0}ms at=${e.startTime | 0} by=${who || "self"} hidden=${hidden()}`);
    }
  }
}

// Every request made while hidden, plus big/slow ones any time: a background
// stutter with an idle main thread leaves the network as the open suspect.
function _onResources(list) {
  for (const e of list.getEntries()) {
    const big = e.duration > 1000 || e.transferSize > 1048576;
    if (!hidden() && !big) continue;
    const kb = Math.round((e.transferSize || e.encodedBodySize || 0) / 1024);
    log(`net ${e.initiatorType} ${Math.round(e.duration)}ms ${kb}KB ${String(e.name).replace(location.origin, "").slice(0, 140)} hidden=${hidden()}`);
  }
}

function startLongTasks() {
  if (_longTaskObservers.length || typeof PerformanceObserver === "undefined") return;
  const supported = PerformanceObserver.supportedEntryTypes || [];
  if (supported.includes("resource")) {
    try {
      const obs = new PerformanceObserver(_onResources);
      obs.observe({ type: "resource", buffered: false });
      _longTaskObservers.push(obs);
    } catch {}
  }
  for (const type of ["longtask", "long-animation-frame"]) {
    if (!supported.includes(type)) continue;
    try {
      const obs = new PerformanceObserver(_onLongTasks);
      obs.observe({ type, buffered: false });
      _longTaskObservers.push(obs);
    } catch {}
  }
}

function stopLongTasks() {
  _longTaskObservers.forEach(o => o.disconnect());
  _longTaskObservers = [];
}

function init() {
  // 1) Event-loop lag + AudioContext clock, sampled together every second.
  //  - loop-lag: fires late when the main thread is jammed / CPU throttled.
  //  - audioctx-stall: the AudioContext clock advancing slower than wallclock
  //    while playing = Web Audio render starvation (invisible to element/main
  //    thread probes — the render runs on its own thread/output).
  let last = performance.now();
  let lastCtx = null;
  // Chrome's own output counters (AudioContext.playbackStats): the only record of
  // audio the browser failed to hand the device. Cumulative, so a throttled tick
  // still catches every underrun, just with a later timestamp.
  let lastUnderrun = null;

  const startSampler = () => {
    if (_sampler) return;
    last = performance.now();
    lastCtx = null;
    _sampler = setInterval(_sample, LAG_SAMPLE_MS);
  };

  const stopSampler = () => {
    if (!_sampler) return;
    clearInterval(_sampler);
    _sampler = 0;
  };

  // Toggled live from the Logs modal — the whole point is stopping the wakeups
  // without a reload (each tick wakes the main thread the audio render shares).
  window.addEventListener("sf:diag_change", () => {
    if (_enabled()) { startSampler(); startLongTasks(); log("diag on"); }
    else { log("diag off"); stopSampler(); stopLongTasks(); }
  });

  function _sample() {
    const now = performance.now();
    const drift = now - last - LAG_SAMPLE_MS;
    last = now;
    if (drift > LAG_WARN_MS) log(`loop-lag +${drift | 0}ms hidden=${hidden()}`);

    const el = getActiveMedia?.();
    const info = getAudioCtxDiag?.();
    if (info && el && !el.paused) {
      if (lastCtx && info.state === "running") {
        const real = (now - lastCtx.at) / 1000;
        const adv = info.t - lastCtx.t;
        if (real > 0.7 && adv < real - 0.25) {
          log(`audioctx-stall adv=${adv.toFixed(2)}s real=${real.toFixed(2)}s state=${info.state} hidden=${hidden()}`);
        } else if (real > 0.7 && adv > real * 1.2 + 0.15) {
          log(`audioctx-fast adv=${adv.toFixed(2)}s real=${real.toFixed(2)}s state=${info.state} hidden=${hidden()}`);
        }
      }
      lastCtx = { t: info.t, at: now };
    } else {
      lastCtx = null;
    }

    const stats = getAudioPlaybackStats?.();
    if (stats && Number.isFinite(stats.underrunEvents)) {
      const cur = { events: stats.underrunEvents, ms: (stats.underrunDuration || 0) * 1000 };
      if (lastUnderrun && cur.events > lastUnderrun.events) {
        log(`chrome-underrun +${cur.events - lastUnderrun.events} (${Math.round(cur.ms - lastUnderrun.ms)}ms) total=${cur.events} hidden=${hidden()}`);
      }
      lastUnderrun = cur;
    }
  }

  if (_enabled()) { startSampler(); startLongTasks(); }

  // 2) Media-element stalls: the direct signature of audio starvation.
  const attach = (el, name) => {
    if (!el) return;
    // pause/play/playing capture the audio-focus fight (resume-retry vs another
    // app / OS ducking); volumechange catches app-level ducking.
    ["waiting", "stalled", "suspend", "error", "emptied",
     "pause", "play", "playing", "ratechange", "volumechange"].forEach((ev) => {
      el.addEventListener(ev, () => { if (_enabled()) snap(el, name, ev); });
    });
  };
  attach(audio, "A");
  attach(audioB, "B");
  attach(video, "V");
  attach(pcmFacade, "P");
  instrumentPause(audio, "A");
  instrumentPause(audioB, "B");
  instrumentPause(video, "V");

  // 3) Visibility + battery: confirm the "screen off + on battery" correlation.
  document.addEventListener("visibilitychange", () => {
    if (!_enabled()) return;
    const el = getActiveMedia?.();
    log(`visibility=${document.visibilityState} paused=${el ? el.paused : "?"} ct=${el ? el.currentTime.toFixed(1) : "?"} ctx=${getAudioCtxDiag?.()?.state || "-"} as=${sess()}`);
  });
  navigator.audioSession?.addEventListener?.("statechange", () => {
    if (_enabled()) log(`audiosession ${sess()} ctx=${getAudioCtxDiag?.()?.state || "-"} hidden=${hidden()}`);
  });

  if (navigator.getBattery) {
    navigator.getBattery().then((b) => {
      const emit = () => { if (_enabled()) log(`battery charging=${b.charging} level=${Math.round(b.level * 100)}%`); };
      emit();
      b.addEventListener("chargingchange", emit);
    }).catch(() => {});
  }

  if (_enabled()) log(`diag armed (hidden=${hidden()}) chrome-underrun-counter=${getAudioPlaybackStats?.() ? "yes" : "not yet"}`);
}

init();
