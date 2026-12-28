/**
 * WebSocket client for /api/ws/devices.
 * network-gate.js owns the connection; a dropped socket also retries a few times by itself.
 *
 * Public API:
 *   busEvents — EventTarget
 *   send(msg) / sendCommand() / sendHello()
 *   isOpen() / connect() / disconnect()
 */

import { getUserDeviceName, getDeviceKind, getDeviceId, getCaps } from "./device-name.js";
import { tracePlayback, trackRef } from "../../player/state.js";
import { demoRefused } from "../../utils.js";

let _ws = null;
let _connectedOnce = false;
// false by default: network-gate's heartbeat gates reconnects on
// wantsConnection(), so starting "explicitly disconnected" meant the bus
// NEVER connected on a fresh page until some UI action called connect()
// manually — devices looked offline, "Control" clicks were silent no-ops.
let _explicitDisconnect = false;
let _selfTokenShort = "";
// One id per page load: two tabs share the session cookie but not the connection.
const TAB_ID = Math.random().toString(36).slice(2, 12) + Date.now().toString(36);
const RETRY_MS = [2000, 5000, 10000, 20000, 30000];
const STABLE_MS = 30000;
// The server pings every 25 s.
const SILENT_MS = 35000;
const PROBE_MS = 4000;
let _retry = 0;
let _retryTimer = 0;
let _openedAt = 0;
let _lastRx = 0;
let _probeTimer = 0;

const _pendingAcks = new Map();

export const busEvents = new EventTarget();

function _emit(type, detail) {
  busEvents.dispatchEvent(new CustomEvent(type, { detail }));
}

export function isOpen() {
  return _ws && _ws.readyState === WebSocket.OPEN;
}

// isOpen() for the heartbeat: also questions a socket that has been silent too long.
export function checkOpen() {
  if (isOpen() && performance.now() - _lastRx > SILENT_MS) _probe();
  return isOpen();
}

function _probe() {
  if (_probeTimer || !isOpen()) return;
  const ws = _ws;
  const asked = performance.now();
  send({ type: "time_req", id: "probe", t0: 0 });
  _probeTimer = setTimeout(() => {
    _probeTimer = 0;
    if (ws !== _ws || !isOpen() || _lastRx > asked) return;
    // Dead without a close frame: its own onclose may take minutes.
    ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
    try { ws.close(); } catch {}
    _onClosed();
    connect();
  }, PROBE_MS);
}

function _onClosed() {
  _ws = null;
  _emit("close", null);
  for (const [, h] of _pendingAcks) {
    clearTimeout(h.timer);
    h.reject(new Error("bus_closed"));
  }
  _pendingAcks.clear();
  if (_explicitDisconnect || !_openedAt) return;
  if (performance.now() - _openedAt > STABLE_MS) _retry = 0;
  if (_retry >= RETRY_MS.length) return;
  clearTimeout(_retryTimer);
  _retryTimer = setTimeout(() => {
    if (!_explicitDisconnect && navigator.onLine) connect();
  }, RETRY_MS[_retry++]);
}

// Server-issued identity from the "welcome" frame; survives ws close
// (token is per-session, not per-connection).
export function getSelfTokenShort() {
  return _selfTokenShort;
}

export function sendHello() {
  return send({
    type: "hello",
    device_id: getDeviceId(),
    device_name: getUserDeviceName(),
    device_kind: getDeviceKind(),
    caps: getCaps(),
  });
}

export function send(msg) {
  if (!isOpen()) return false;
  try {
    _ws.send(JSON.stringify(msg));
    return true;
  } catch (e) {
    console.warn("[remote/bus] send failed", e);
    return false;
  }
}

let _cmdIdCounter = 0;
function _newCmdId() {
  _cmdIdCounter = (_cmdIdCounter + 1) & 0x7fffffff;
  return `c${Date.now().toString(36)}.${_cmdIdCounter.toString(36)}`;
}

export function sendCommand(targetShort, action, payload = {}, { timeoutMs = 3000 } = {}) {
  return new Promise((resolve, reject) => {
    if (!isOpen()) {
      reject(new Error("bus_offline"));
      return;
    }
    const cmd_id = _newCmdId();
    tracePlayback("remote.bus.sendCommand", {
      cmd_id,
      action,
      target: targetShort,
      track: trackRef(payload.track),
      listLen: Array.isArray(payload.list) ? payload.list.length : 0,
    });
    const timer = setTimeout(() => {
      _pendingAcks.delete(cmd_id);
      tracePlayback("remote.bus.ack.timeout", { cmd_id, action, target: targetShort });
      _probe();
      reject(new Error("ack_timeout"));
    }, timeoutMs);
    _pendingAcks.set(cmd_id, { resolve, reject, timer });
    const ok = send({
      type: "command",
      target_token: targetShort,
      action,
      payload,
      cmd_id,
    });
    if (!ok) {
      clearTimeout(timer);
      _pendingAcks.delete(cmd_id);
      reject(new Error("send_failed"));
    }
  });
}

export function connect() {
  if (_ws && (_ws.readyState === WebSocket.OPEN || _ws.readyState === WebSocket.CONNECTING)) return;
  if (demoRefused("GET", "/api/ws/devices")) return;
  _explicitDisconnect = false;
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const url = `${proto}//${location.host}/api/ws/devices?tab=${TAB_ID}`;
  try {
    _ws = new WebSocket(url);
  } catch (e) {
    _ws = null;
    return;
  }

  _ws.onopen = () => {
    _connectedOnce = true;
    _openedAt = _lastRx = performance.now();
    sendHello();
    _emit("open", null);
  };

  _ws.onmessage = (evt) => {
    _lastRx = performance.now();
    let msg;
    try { msg = JSON.parse(evt.data); }
    catch { return; }
    const t = msg.type;
    if (t === "ping") {
      send({ type: "pong" });
      return;
    }
    if (t === "welcome") {
      _selfTokenShort = msg.token_short || "";
      _emit("welcome", msg);
      return;
    }
    if (t === "ack") {
      const handler = _pendingAcks.get(msg.cmd_id);
      if (handler) {
        clearTimeout(handler.timer);
        _pendingAcks.delete(msg.cmd_id);
        tracePlayback("remote.bus.ack", {
          cmd_id: msg.cmd_id,
          ok: !!msg.ok,
          error: msg.error || null,
        });
        if (msg.ok) handler.resolve(msg);
        else handler.reject(new Error(msg.error || "command_failed"));
      }
      _emit("ack", msg);
      return;
    }
    if (t) _emit(t, msg);
  };

  _ws.onclose = _onClosed;

  _ws.onerror = () => { /* onclose will follow */ };
}

export function disconnect() {
  _explicitDisconnect = true;
  clearTimeout(_retryTimer);
  if (_ws) {
    try { _ws.close(1000, "client disconnect"); } catch {}
    _ws = null;
  }
  _connectedOnce = false;
}

export function wantsConnection() {
  return !_explicitDisconnect;
}
