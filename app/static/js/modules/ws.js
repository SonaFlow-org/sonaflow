/**
 * WebSocket connection handler.
 * Reconnect logic removed — managed via network-gate.js.
 */

import { refreshProviders } from "./providers.js";
import { getCurrentTrack } from "../player.js";
import { onTaskUpdate } from "./tasks.js";
import { libState } from "./state.js";
import { L } from "./i18n.js";
import { setWsAlive } from "./network-gate.js";

let ws = null;
let wsConnectedOnce = false;
let _refreshLibraryFn = null;

export function setRefreshLibraryFn(fn) { _refreshLibraryFn = fn; }

export function isWsOpen() {
  return ws && ws.readyState === WebSocket.OPEN;
}

export function connectWs() {
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;

  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const url = `${proto}//${location.host}/api/ws`;
  try {
    ws = new WebSocket(url);
  } catch (e) {
    ws = null;
    return;
  }

  ws.onopen = () => {
    setWsAlive(true);
    const isReconnect = wsConnectedOnce;
    wsConnectedOnce = true;
    if (isReconnect) {
      refreshProviders();
      const hash = location.hash.replace(/^#\/?/, "");
      if (hash === "downloads" || libState.loadFailed) {
         if (_refreshLibraryFn) _refreshLibraryFn();
      }
      
      const cur = getCurrentTrack();
      const playerSub = document.getElementById("playerSub");
      const unavailMsg = L("player.server_unavailable", "Server unavailable — try again later");
      if (cur && playerSub && (playerSub.textContent === unavailMsg || playerSub.textContent.includes("Server unavailable") || playerSub.textContent.includes("Сервер недоступен"))) {
        playerSub.textContent = L("player.server_returned", "Server is back — press play again");
      }
    }
  };

  ws.onmessage = (evt) => {
    try {
      const msg = JSON.parse(evt.data);
      if (msg.type === "ping") return;
      onTaskUpdate(msg);
    } catch (e) {
      console.warn("bad ws payload", e);
    }
  };

  ws.onclose = () => {
    setWsAlive(false);
    ws = null;
    // Do not reconnect — gate will call connectWs during heartbeat
  };

  ws.onerror = () => { /* onclose will follow */ };
}

export function disconnectWs() {
  if (ws) {
    ws.onclose = null;
    ws.onerror = null;
    ws.close(1000, "Client disconnect");
    ws = null;
  }
  setWsAlive(false);
  wsConnectedOnce = false;
}
