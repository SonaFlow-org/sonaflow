/**
 * Network Gate — unified network access gateway.
 *
 * Single module, single heartbeat, unified control.
 * All network requests (WS, remote bus, storage sync, providers) are managed from here.
 *
 * Modes:
 *   OFFLINE            — navigator.onLine === false → no outgoing network activity
 *   ONLINE + sync OFF  — on-demand only (content, search)
 *   ONLINE + sync ON   — single heartbeat every N seconds
 */

import { Settings } from "./storage-sync.js";
import { runWhenVisibleStaggered } from "../utils.js";

const HEALTH_URL = "/api/health";
// 8s, not 2.5s: on a narrow tunnel (mobile via VPN relay) an active track
// download inflates RTT well past 2.5s while the server is perfectly alive.
// A genuinely dead server fails fast with a connection error anyway.
const HEALTH_TIMEOUT_MS = 8000;
const DEFAULT_HEARTBEAT_SEC = 15;
const OFFLINE_PROBE_MIN_SEC = 3;
const OFFLINE_PROBE_MAX_SEC = 60;
// Backgrounded (screen off / tab hidden): a flat long interval, low priority,
// no storage push. A high-priority /api/health every 15s (and the aggressive
// 3→60s offline ramp) preempts the audio stream on a narrow link and stutters
// background playback. The player keeps running from buffer; state resyncs on
// return to foreground.
const BG_HEARTBEAT_SEC = 120;
// The provider pills only change when an admin flips one or a provider dies,
// and playing from the local library touches providers not at all. Polling
// them on every 15s heartbeat was four pointless requests a minute per tab.
const PROVIDERS_REFRESH_MS = 30 * 60 * 1000;
// A skipped or failed attempt retries within a minute — it must not push the
// pills out by the whole window, which leaves the bar empty until a reconnect.
const PROVIDERS_RETRY_MS = 60 * 1000;

let _state = "unknown"; // "online" | "offline" | "unavailable" | "unknown"
// 0 = never loaded: the first heartbeat fills the bar. After that the next
// refresh is due half an hour later, or straight away if the connection
// dropped and came back.
let _providersNextAt = 0;
let _providersStale = false;
let _lastStatus = "";
let _heartbeatTimer = 0;
let _started = false;
let _hidden = typeof document !== "undefined" && document.visibilityState === "hidden";
let _offlineProbeAttempt = 0;
let _heartbeatInFlight = false;
// Don't nuke the library on a single transient timeout. A health probe can lose
// its socket to bulk-cache/seek traffic (browser caps ~6 conns/host) and abort.
// Require N consecutive failures before declaring the server unavailable.
const UNAVAILABLE_STRIKES = 3;
let _probeFailStreak = 0;

let _onHeartbeatFns = [];
let _onStateChangeFns = [];

let _connectWsFn = null;
let _isWsOpenFn = null;
let _connectBusFn = null;
let _isBusOpenFn = null;
let _wantsBusFn = null;
let _saveStorageFn = null;
let _refreshProvidersFn = null;
let _lastProbeTime = 0;

function _getHeartbeatMs() {
  const sec = parseInt(Settings.get("sf_net_heartbeat_sec", String(DEFAULT_HEARTBEAT_SEC))) || DEFAULT_HEARTBEAT_SEC;
  return Math.max(5, Math.min(300, sec)) * 1000;
}

function _getOfflineProbeMs() {
  // Backoff ramp 3→6→12→…→60s so we recover within seconds after a network
  // switch instead of waiting a fixed minute.
  const sec = Math.min(OFFLINE_PROBE_MAX_SEC, OFFLINE_PROBE_MIN_SEC * (2 ** _offlineProbeAttempt));
  return sec * 1000;
}

function _setState(state, status = "") {
  const prev = _state;
  if (_state === state && _lastStatus === status) return;
  // Coming back from a drop is the one moment a provider's health can have
  // changed without us hearing about it.
  if (state === "online" && prev !== "online" && prev !== "unknown") _providersStale = true;
  _state = state;
  _lastStatus = status;

  document.body.classList.toggle("sf-server-online", state === "online");
  document.body.classList.toggle("sf-server-offline", state === "offline");
  document.body.classList.toggle("sf-server-unavailable", state === "unavailable");

  window.dispatchEvent(new CustomEvent("sf:server_state", {
    detail: { state, status, autonomous: isAutonomousMode() },
  }));

  for (const fn of _onStateChangeFns) {
    try { fn(state, prev); } catch {}
  }

  _updateToggleBtn();
}

function _updateToggleBtn() {
  const btn = document.getElementById("playerToggleBtn");
  if (!btn) return;
  btn.dataset.serverState = _state;
  btn.dataset.serverStatus = _lastStatus;
}

export function getServerState() {
  return _state || "unknown";
}

export function isAutonomousMode() {
  return _state === "offline" || _state === "unavailable";
}

export function isOnline() {
  return _state === "online";
}

export function canSync() {
  return _state === "online" && Settings.get("sf_storage_mode") === "sync";
}

/**
 * gate(fetchPromise) wrapper. If offline → reject immediately without DNS lookup.
 */
export function gate(fn) {
  if (_state === "offline") return Promise.reject(new Error("offline"));
  return fn();
}

let _wsAlive = false;
// Open WS = server alive; its socket sits outside the 6-per-origin HTTP pool,
// so it stays responsive while audio transfers saturate the pool.
export function setWsAlive(alive) {
  _wsAlive = !!alive;
}

async function _probeHealth() {
  if (!navigator.onLine) {
    _setState("offline");
    return false;
  }
  if (_wsAlive) {
    _probeFailStreak = 0;
    _setState("online");
    return true;
  }
  const now = Date.now();
  if (now - _lastProbeTime < 5000 && _state !== "unknown") {
    return _state === "online";
  }
  _lastProbeTime = now;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), HEALTH_TIMEOUT_MS);
  try {
    const resp = await fetch(`${HEALTH_URL}?t=${Date.now()}`, {
      cache: "no-store",
      credentials: "same-origin",
      // Never compete with the audio stream for the narrow link — a high-priority
      // health ping preempts audio buffering and stutters playback.
      priority: "low",
      signal: controller.signal,
    });
    if (!resp.ok) {
      _markUnavailable(String(resp.status));
      return false;
    }
    const data = await resp.json().catch(() => null);
    if (data && data.ok === true) {
      _probeFailStreak = 0;
      _setState("online");
      return true;
    }
    _markUnavailable();
    return false;
  } catch {
    if (!navigator.onLine) {
      _probeFailStreak = 0;
      _setState("offline");
    } else {
      _markUnavailable();
    }
    return false;
  } finally {
    clearTimeout(timeout);
  }
}

// Flip to "unavailable" only after repeated failures; a lone timeout under
// connection-pool pressure must not strip the library to cached-only.
function _markUnavailable(status = "") {
  _probeFailStreak++;
  if (_probeFailStreak >= UNAVAILABLE_STRIKES) _setState("unavailable", status);
}

async function _heartbeat() {
  // Single in-flight heartbeat — focus/visibility/online bursts must not fan
  // out into concurrent probes and storage-save spam.
  if (_heartbeatInFlight) return;
  _heartbeatInFlight = true;
  try {
    const ok = await _probeHealth();

    if (!ok) {
      _scheduleNext();
      return;
    }

    // WS reconnect
    if (_connectWsFn && _isWsOpenFn && !_isWsOpenFn()) {
      try { _connectWsFn(); } catch {}
    }

    // Remote bus reconnect
    if (_connectBusFn && _isBusOpenFn && !_isBusOpenFn()) {
      const wants = _wantsBusFn ? _wantsBusFn() : true;
      if (wants) {
        try { _connectBusFn(); } catch {}
      }
    }

    // Storage save (only when sync is enabled). Skipped while backgrounded:
    // a background session push both starves audio on the narrow link and
    // ping-pongs 409s against other devices. Local snapshots still persist
    // state; it resyncs to the server on return to foreground.
    if (!_hidden && canSync() && _saveStorageFn) {
      try { _saveStorageFn(); } catch {}
    }

    // Providers refresh — the first heartbeat fills the bar, then on reconnect
    // or twice an hour. Admin actions call window.refreshProviders() directly,
    // so changes still show up at once. The window only moves once the refresh
    // reports it actually ran (a hidden tab refuses it).
    if (_refreshProvidersFn && !_hidden &&
        (_providersStale || Date.now() >= _providersNextAt)) {
      _providersStale = false;
      _providersNextAt = Date.now() + PROVIDERS_RETRY_MS;
      try {
        Promise.resolve(_refreshProvidersFn()).then(
          (ok) => { if (ok) _providersNextAt = Date.now() + PROVIDERS_REFRESH_MS; },
          () => {},
        );
      } catch {}
    }

    // Custom callbacks
    for (const fn of _onHeartbeatFns) {
      try { fn(); } catch {}
    }

    _scheduleNext();
  } finally {
    _heartbeatInFlight = false;
  }
}

function _scheduleNext() {
  clearTimeout(_heartbeatTimer);
  if (!_started) return;

  let interval;
  if (_hidden) {
    // Flat long interval in background regardless of state — no aggressive
    // 3→60s offline ramp, no 15s online cadence.
    _offlineProbeAttempt = 0;
    interval = BG_HEARTBEAT_SEC * 1000;
  } else if (_state === "online") {
    _offlineProbeAttempt = 0;
    interval = _getHeartbeatMs();
  } else {
    interval = _getOfflineProbeMs();
    _offlineProbeAttempt++;
  }

  _heartbeatTimer = setTimeout(_heartbeat, interval);
}

export function requestSync() {
  if (!_started) return;
  clearTimeout(_heartbeatTimer);
  _heartbeat();
}

export function onHeartbeat(fn) {
  _onHeartbeatFns.push(fn);
}

export function onStateChange(fn) {
  _onStateChangeFns.push(fn);
}

export function wire({
  connectWs, isWsOpen,
  connectBus, isBusOpen, wantsBus,
  saveStorage,
  refreshProviders,
}) {
  if (connectWs) _connectWsFn = connectWs;
  if (isWsOpen) _isWsOpenFn = isWsOpen;
  if (connectBus) _connectBusFn = connectBus;
  if (isBusOpen) _isBusOpenFn = isBusOpen;
  if (wantsBus) _wantsBusFn = wantsBus;
  if (saveStorage) _saveStorageFn = saveStorage;
  if (refreshProviders) _refreshProvidersFn = refreshProviders;
}

export function initNetworkGate() {
  if (_started) return;
  _started = true;

  window.addEventListener("online", () => {
    requestSync();
  });

  // Wi-Fi <-> cellular handover often never flips navigator.onLine (some
  // interface stays "up" the whole time), so the online/offline events above
  // never fire and we'd otherwise sit through 3 failed heartbeats before the
  // fast offline-probe ramp kicks in — close to a minute of dead air on a
  // split-horizon DNS setup. Network Information API's "change" fires on the
  // interface swap itself; not supported on Safari/iOS, feature-detect it.
  // IMPORTANT: on Android Chrome "change" also fires on every downlink/rtt
  // estimate update — constantly during streaming, and our own requests move
  // the estimate, feeding the loop. React only to an actual
  // interface/type swap, never to bandwidth-estimate noise.
  if (navigator.connection?.addEventListener) {
    const connType = () => navigator.connection.type ?? navigator.connection.effectiveType ?? "";
    let lastConnType = connType();
    // effectiveType oscillates with bandwidth estimates while moving (4g<->3g
    // <->4g), and the adjacent-value guard above passes every flip. The swap
    // hint is useful once; the periodic heartbeat covers the rest — rate-limit
    // the out-of-band sync instead of firing per estimate tick.
    let lastConnSync = 0;
    navigator.connection.addEventListener("change", () => {
      const t = connType();
      if (t === lastConnType) return;
      lastConnType = t;
      const now = Date.now();
      if (now - lastConnSync < 15000) return;
      lastConnSync = now;
      requestSync();
    });
  }

  window.addEventListener("offline", () => {
    _setState("offline");
    _offlineProbeAttempt = 0;
    clearTimeout(_heartbeatTimer);
    _heartbeatTimer = setTimeout(_heartbeat, _getOfflineProbeMs());
  });

  // Focus arrives together with visibilitychange when the window comes back.
  window.addEventListener("focus", () => {
    if (_started) runWhenVisibleStaggered("network-gate.sync", requestSync);
  });

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      // Enter background mode: stretch the heartbeat to a flat long interval
      // and stop pushing storage (see _scheduleNext / _heartbeat).
      _hidden = true;
      _scheduleNext();
    } else if (document.visibilityState === "visible") {
      _hidden = false;
      if (_started) runWhenVisibleStaggered("network-gate.sync", requestSync);
    }
  });

  _heartbeat();
}

export function stopNetworkGate() {
  _started = false;
  clearTimeout(_heartbeatTimer);
}
