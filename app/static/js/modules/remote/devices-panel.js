import { busEvents, isOpen, send, sendHello, connect, getSelfTokenShort } from "./bus.js";
import { getControlAllowed, setControlAllowed, setDeviceName } from "./device-name.js";
import { fetchWithCsrf } from "../../utils.js";
import { L } from "../i18n.js";
// The target itself comes from a core module; activate/deactivate live in the Pro
// controller role and are imported at the moment the user drives a device, so an
// edition without remote control can ship this panel with that file removed.
import { getRemoteTarget } from "./controller-target.js";
import { confirmAction, showToast, bindBusyClick, toggleDropdown, removeCustomDropdown } from "../ui-utils.js";
import { Settings, switchActiveDevice, getActiveDeviceProfileId } from "../storage-sync.js";

let _devices = [];
let _currentTokenShort = null;
let _detachGraceTimer = null;
let _fetchInitialPromise = null;
// Mirrored from sf:sync_status so the row can render without pulling the whole
// sync stack into this module's import graph.
let _syncLeader = null;
const _DETACH_GRACE_MS = 45000; // a server restart takes both sides down
const _LS_COLLAPSED = "sf_remote_panel_collapsed";
let _lastListHtml = "";

const ICONS = {
  phone: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="7" y="2" width="10" height="20" rx="2"/><circle cx="12" cy="18" r="1"/></svg>',
  tablet: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="12" cy="18" r="0.8"/></svg>',
  tv: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="5" width="20" height="13" rx="2"/><path d="M8 22h8M12 18v4"/></svg>',
  desktop: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="4" width="20" height="13" rx="2"/><path d="M8 21h8M12 17v4"/></svg>',
};

const ICON_PENCIL = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 1 1 3 3L7 19l-4 1 1-4 12.5-12.5z"/></svg>';
const ICON_SYNC = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 9a8 8 0 0 1 13.5-3.5L21 9"/><path d="M20 15a8 8 0 0 1-13.5 3.5L3 15"/><path d="M21 4v5h-5"/><path d="M3 20v-5h5"/></svg>';
const ICON_LOGOUT = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/></svg>';

const ICON_CONTROL = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="7" y="2" width="10" height="20" rx="3"/><circle cx="12" cy="8" r="2"/><path d="M12 14v4"/></svg>';
const ICON_BECOME = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4"/><polyline points="10 17 15 12 10 7"/><line x1="15" y1="12" x2="3" y2="12"/></svg>';
const ICON_DETACH = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 3H3v5"/><path d="M16 3h5v5"/><path d="M12 22v-8L3 3"/><path d="M12 14l9-11"/></svg>';
const ICON_REMOVE = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M9 6V4h6v2"/></svg>';
const ICON_DOTS = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" aria-hidden="true"><circle cx="12" cy="5" r="1.6" fill="currentColor"/><circle cx="12" cy="12" r="1.6" fill="currentColor"/><circle cx="12" cy="19" r="1.6" fill="currentColor"/></svg>';

export function loadDevices() { return _fetchInitial(); }

export function deviceNameOf(tokenShort) {
  return _devices.find(d => d.token_short === tokenShort)?.device_name || "";
}

function _escape(s) {
  return String(s ?? "").replace(/[&<>"']/g, c => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]
  ));
}

function _isControllable(d) {
  return !!d && d.online && !d.is_self && Array.isArray(d.caps) && d.caps.includes("play");
}

// Any online device can lead an audio-sync group: leading only publishes where
// its own playback already is. Deliberately NOT gated on caps — "play" tracks
// the remote-control toggle, which has nothing to do with syncing, and gating
// on "sync" would hide the button until every device has reloaded.
// Edition gate stays: the server drops sync frames without a license.
function _isSyncable(d) {
  if (window.SF_EDITION?.features?.remote === false) return false;
  return !!d && d.online && !d.is_self;
}

// Status and address wrap as one piece.
function _stateHtml(d) {
  const state = d.online ? L("devices.online") : L("devices.offline");
  return `<span class="drawer-device-state"><span class="drawer-device-dot"></span>${state}${d.ip_label ? ` · ${_escape(d.ip_label)}` : ""}</span>`;
}

function _canBecome(d) {
  return !!d.device_id && d.device_id !== getActiveDeviceProfileId();
}

function _hasMenu(d) {
  return d.is_self || !d.online || _isControllable(d) || _isSyncable(d) || _canBecome(d);
}

function _menuButtonHtml(d) {
  if (!_hasMenu(d)) return "";
  const title = _escape(L("devices.menu") || "Device actions");
  return `<button class="track-mobile-menu-btn" data-device-menu type="button" title="${title}" aria-label="${title}">${ICON_DOTS}</button>`;
}

// Everything a device can do, in menu order.
function _deviceActions(d) {
  const ts = d.token_short;
  const actions = [];
  const add = (icon, label, run, cls = "") => actions.push({ icon, label, run, cls });
  if (_isControllable(d)) {
    const on = getRemoteTarget() === ts;
    add(ICON_CONTROL, on ? (L("devices.disconnect") || "Disconnect") : (L("devices.control") || "Control"),
      () => (on ? _detachController() : _attachController(ts)), on ? "is-active" : "");
  }
  if (_isSyncable(d)) {
    const on = _syncLeader === ts;
    add(ICON_SYNC, on ? (L("sync.stop") || "Stop audio sync") : (L("sync.btn") || "Sync"), () => _toggleSync(ts), on ? "is-active" : "");
  }
  if (_canBecome(d)) {
    add(ICON_BECOME, L("devices.become") || "Become this device", () => _promptBecome(d.device_id, d.device_name));
  }
  if (d.is_self) {
    add(ICON_PENCIL, L("devices.rename") || "Rename", () => {
      const name = document.querySelector("#drawerDevicesList .is-self [data-rename-target]");
      if (name && !name.hasAttribute("contenteditable")) _beginInlineRename(name);
    });
    if (_isMerged(d)) add(ICON_DETACH, L("devices.detach_hint") || "Separate this device", _promptDetach);
    add(ICON_LOGOUT, L("admin.logout") || "Logout", () => window.dispatchEvent(new CustomEvent("sf:logout_requested")), "danger");
  } else if (!d.online) {
    add(ICON_REMOVE, L("devices.remove") || "Remove", () => _promptRemove(L("devices.remove") || "Remove device", [d], () => _revokeDevice(ts)), "danger");
  }
  return actions;
}

function _openDeviceMenu(row) {
  const d = _devices.find(x => x.token_short === row.dataset.token);
  const anchor = row.querySelector("[data-device-menu]");
  if (!d || !anchor) return;
  toggleDropdown(anchor, () => {
    const menu = document.createElement("div");
    menu.className = "lib-ctx-menu";
    menu.dataset.align = "end";
    for (const { icon, label, run, cls } of _deviceActions(d)) {
      const item = document.createElement("button");
      item.type = "button";
      item.className = `lib-ctx-menu-item ${cls}`.trim();
      item.innerHTML = `<span style="display:inline-flex; margin-right:8px;">${icon}</span>${_escape(label)}`;
      item.addEventListener("click", () => { removeCustomDropdown(); run(); });
      menu.appendChild(item);
    }
    return menu;
  });
}

function _renderSelfRow(d) {
  const icon = ICONS[d.device_kind] || ICONS.desktop;
  const isActiveProfile = d.device_id && d.device_id === getActiveDeviceProfileId();
  const cls = [isActiveProfile ? "is-active-profile" : "", _hasMenu(d) ? "has-menu" : ""].join(" ");
  return `
    <div class="drawer-device-row is-online is-self ${cls}" data-token="${_escape(d.token_short)}" data-device-id="${_escape(d.device_id || "")}" data-self="1">
      <div class="drawer-device-icon">${icon}</div>
      <div class="drawer-device-info">
        <div class="drawer-device-name" data-rename-target title="${_escape(d.device_name)}" data-val="${_escape(d.device_name)}">${_escape(d.device_name)}</div>
        <div class="drawer-device-sub">
          <span class="drawer-device-self-badge">${L("devices.this_device") || "this"}</span>
          ${_stateHtml(d)}
        </div>
        ${_isMerged(d) ? `<div class="drawer-device-sub">${_escape((L("devices.merged") || "shares settings with {n} more").replace("{n}", String(Math.max(1, (d.shared_agents || 2) - 1))))}</div>` : ""}
      </div>
      ${_menuButtonHtml(d)}
    </div>
  `;
}

// Two different machines answering to one device_id: they overwrite each
// other's settings and queue. Happens when the login chooser is used to claim
// an existing device instead of naming a new one.
function _isMerged(d) {
  return !!d && (Number(d.shared_agents) > 1 || Number(d.shared_online) > 1);
}

function _renderRow(d) {
  const icon = ICONS[d.device_kind] || ICONS.desktop;
  const cur = getRemoteTarget();
  const isCurrentTarget = !!(cur && cur === d.token_short);
  const targetCls = isCurrentTarget ? "is-target" : "";
  const isActiveProfile = d.device_id && d.device_id === getActiveDeviceProfileId();
  const switchCls = [isActiveProfile ? "is-active-profile" : "", _hasMenu(d) ? "has-menu" : ""].join(" ");
  const isSyncLeader = !!(_syncLeader && _syncLeader === d.token_short);

  return `
    <div class="drawer-device-row ${d.online ? "is-online" : "is-offline"} ${targetCls} ${switchCls} ${isSyncLeader ? "is-syncing" : ""}" data-token="${_escape(d.token_short)}" data-device-id="${_escape(d.device_id || "")}">
      <div class="drawer-device-icon">${icon}</div>
      <div class="drawer-device-info">
        <div class="drawer-device-name" title="${_escape(d.device_name)}">${_escape(d.device_name)}</div>
        <div class="drawer-device-sub">
          ${isActiveProfile ? `<span class="drawer-device-active-badge">${L("devices.active_profile") || "ACTIVE"}</span>` : ""}
          ${_stateHtml(d)}
        </div>
      </div>
      ${_menuButtonHtml(d)}
    </div>
  `;
}

function _render() {
  const list = document.getElementById("drawerDevicesList");
  if (!list) return;
  const self = _devices.find(d => d.is_self);
  const others = _devices.filter(d => !d.is_self);
  others.sort((a, b) => {
    if (!!a.online !== !!b.online) return a.online ? -1 : 1;
    return (b.last_seen_at || "").localeCompare(a.last_seen_at || "");
  });

  let html = "";
  if (self) html += _renderSelfRow(self);
  if (others.length === 0) {
    html += `<div class="drawer-devices-empty">${L("devices.empty") || "—"}</div>`;
  } else {
    html += others.map(_renderRow).join("");
  }
  const cleanup = document.getElementById("drawerDevicesCleanupBtn");
  if (cleanup) cleanup.hidden = !others.some(d => !d.online);
  if (html !== _lastListHtml) {
    if (list.querySelector('[data-select-open="true"]')) removeCustomDropdown();
    list.innerHTML = html;
    _lastListHtml = html;
  }
  _refreshActiveDot();
}

function _refreshActiveDot() {
  const dot = document.getElementById("drawerDevicesActiveDot");
  if (!dot) return;
  const active = !!getRemoteTarget() || getControlAllowed();
  dot.hidden = !active;
}

async function _fetchInitial() {
  if (_fetchInitialPromise) return _fetchInitialPromise;
  _fetchInitialPromise = (async () => {
    try {
      const resp = await fetchWithCsrf("/api/devices/me");
      if (!resp.ok) return;
      _devices = await resp.json();
      const self = _devices.find(d => d.is_self);
      if (self) _currentTokenShort = self.token_short;
      _render();
    } catch (e) {
      console.warn("[devices-panel] fetch failed", e);
    } finally {
      _fetchInitialPromise = null;
    }
  })();
  return _fetchInitialPromise;
}

function _onDeviceList(e) {
  const msg = e.detail;
  if (!msg || !Array.isArray(msg.devices)) return;
  const prevSelfRow = _devices.find(d => d.is_self);
  // Authoritative self id from the server "welcome" frame; fall back to the
  // fragile guesses only when the frame hasn't arrived yet.
  const prevSelf = getSelfTokenShort() || prevSelfRow?.token_short || _currentTokenShort;
  const incoming = msg.devices.map(d => ({
    ...d,
    is_self: d.is_self || (prevSelf && d.token_short === prevSelf),
  }));
  let self = incoming.find(d => d.is_self);
  if (!self && prevSelfRow) {
    // Broadcasts carry no is_self (current_token=None) and dedup may surface a
    // sibling token of our own device, so our row is missing here. Keep the
    // known self row and reconcile in the background instead of dropping the
    // whole update — otherwise other devices' caps/online flicker until F5.
    incoming.unshift({ ...prevSelfRow });
    self = prevSelfRow;
    _fetchInitial();
  }
  _devices = incoming;
  if (self) _currentTokenShort = self.token_short;
  const cur = getRemoteTarget();
  if (cur) {
    const tgt = _devices.find(d => d.token_short === cur);
    if (tgt?.online) {
      _clearDetachGrace();
      if (!_isControllable(tgt)) _detachController();
    } else if (tgt) {
      _armDetachGrace(cur);
    }
  }
  _render();
}

function _clearDetachGrace() {
  if (_detachGraceTimer) { clearTimeout(_detachGraceTimer); _detachGraceTimer = null; }
}

function _armDetachGrace(ts) {
  if (_detachGraceTimer) return;
  _detachGraceTimer = setTimeout(() => {
    _detachGraceTimer = null;
    const stillOffline = !_devices.find(d => d.token_short === ts && d.online);
    if (stillOffline && getRemoteTarget() === ts) _detachController();
  }, _DETACH_GRACE_MS);
}

function _onDeviceOnline(e) {
  const ts = e.detail?.token_short;
  if (!ts) return;
  if (getRemoteTarget() === ts) {
    _clearDetachGrace();
    if (isOpen()) {
      send({ type: "take_control", target_token: ts });
      send({ type: "request_state", target_token: ts });
    }
  }
  const dev = _devices.find(d => d.token_short === ts);
  if (dev) { dev.online = true; dev.caps = ["play", "control"]; _render(); }
  else _fetchInitial();
}

function _onDeviceOffline(e) {
  const ts = e.detail?.token_short;
  if (!ts) return;
  const dev = _devices.find(d => d.token_short === ts);
  if (dev) { dev.online = false; _render(); }
  if (getRemoteTarget() === ts) _armDetachGrace(ts);
}

function _onDeviceUpdated(e) {
  const { token_short, device_name } = e.detail || {};
  if (!token_short) return;
  const dev = _devices.find(d => d.token_short === token_short);
  if (dev) {
    if (device_name) dev.device_name = device_name;
    _render();
  }
}

function _onDeviceRevoked(e) {
  const ts = e.detail?.token_short;
  if (!ts) return;
  _devices = _devices.filter(d => d.token_short !== ts);
  if (getRemoteTarget() === ts) _detachController();
  _render();
}

// Loaded on demand: the sync stack pulls in the player and the calibration
// code, and a device that never syncs should not pay for it.
async function _toggleSync(tokenShort) {
  let mod;
  try {
    mod = await import("./sync/index.js");
  } catch (e) {
    showToast(L("sync.err_unavailable") || "Audio sync unavailable", "error");
    return;
  }
  if (mod.getLeaderToken() === tokenShort) {
    mod.unfollow();
    _render();
    return;
  }
  showToast(L("sync.arming") || "Syncing audio…");
  const res = await mod.followDevice(tokenShort);
  if (!res.ok) {
    showToast(L(`sync.err_${res.reason}`) || res.reason, "error");
    return;
  }
  const ui = await import("./sync/sync-ui.js");
  ui.openSyncPanel(tokenShort);
}

function _onSyncStatus(e) {
  const next = e.detail?.follower?.leader || null;
  if (next === _syncLeader) return;
  _syncLeader = next;
  _render();
}

// Absent in editions without remote control; every caller re-renders either way.
function _controllerRole() {
  return import("./controller-role.js").catch((e) => {
    console.warn("[devices-panel] controller role unavailable", e);
    return null;
  });
}

function _attachController(tokenShort) {
  // Never a silent no-op: if the bus is down, connect — controller-role's
  // "open" listener re-sends take_control/request_state once it opens.
  if (!isOpen()) connect();
  _controllerRole().then((m) => {
    m?.activateController(tokenShort);
    _render();
    if (!m) return;
    // Get the drawer out of the way — the user is about to drive the target.
    import("../../burger-menu.js").then(b => b.closeBurger?.()).catch(() => {});
  });
}

function _detachController() {
  if (_detachGraceTimer) { clearTimeout(_detachGraceTimer); _detachGraceTimer = null; }
  _controllerRole().then((m) => {
    m?.deactivateController();
    _render();
  });
}

function _forceRemoteOffNow() {
  _detachController();
  window.dispatchEvent(new CustomEvent("sf:remote_control_disabled"));
}

// "Become device": confirm, then adopt that profile's session + settings here.
// Independent of remote-control — works for online or offline devices.
function _promptBecome(deviceId, name) {
  if (!deviceId || deviceId === getActiveDeviceProfileId()) return;
  confirmAction({
    title: L("devices.become_title") || "Switch profile",
    text: (L("devices.become_text") || 'Become “{name}”? This device will load its queue and settings.').replace("{name}", name),
    okText: L("devices.become_ok") || "Become",
    okClass: "btn-primary",
    onOk: async () => {
      try {
        await switchActiveDevice(deviceId);
      } catch (e) {
        console.warn("[devices-panel] become failed", e);
      }
      _render();
      import("../../burger-menu.js").then(m => m.closeBurger?.()).catch(() => {});
    },
  });
}

// Give this machine its own device_id again, carrying the shared profile over
// so nothing is lost — the two simply stop overwriting each other.
function _promptDetach() {
  confirmAction({
    title: L("devices.detach_title") || "Separate this device",
    text: L("devices.detach_text") || "This device shares one profile with another machine, so settings and the queue overwrite each other. Separate it? Current settings stay here.",
    okText: L("devices.detach_ok") || "Separate",
    okClass: "btn-primary",
    onOk: async () => {
      try {
        const resp = await fetchWithCsrf("/api/devices/me/detach", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({}),
        });
        if (!resp.ok) throw new Error(await resp.text());
        const data = await resp.json();
        if (data?.device_id) {
          try {
            localStorage.setItem("sf_device_id", data.device_id);
            localStorage.removeItem("sf_active_device_id");
          } catch {}
        }
        showToast(L("devices.detach_done") || "Device separated");
        window.location.reload();
      } catch (e) {
        console.warn("[devices-panel] detach failed", e);
        showToast(L("devices.detach_failed") || "Could not separate the device");
      }
    },
  });
}

function _setCollapsed(collapsed) {
  const body = document.getElementById("drawerDevicesBody");
  const header = document.getElementById("drawerDevicesHeader");
  if (!body || !header) return;
  body.hidden = collapsed;
  header.setAttribute("aria-expanded", collapsed ? "false" : "true");
  try { Settings.set(_LS_COLLAPSED, collapsed ? "1" : "0", { sync: true, emit: false }); } catch {}
}

function _getCollapsed() {
  try {
    const v = localStorage.getItem(_LS_COLLAPSED);
    if (v === "0") return false;
    return true;
  } catch { return true; }
}

function _beginInlineRename(span) {
  const original = span.dataset.val || span.textContent || "";
  span.setAttribute("contenteditable", "plaintext-only");
  span.focus();
  const range = document.createRange();
  range.selectNodeContents(span);
  const sel = window.getSelection();
  sel.removeAllRanges();
  sel.addRange(range);

  let finished = false;
  const finish = async (save) => {
    if (finished) return;
    finished = true;
    span.removeAttribute("contenteditable");
    const v = (span.textContent || "").trim().slice(0, 64);
    if (!save || v === original || !v) {
      span.textContent = original;
      return;
    }
    const ts = span.closest("[data-token]")?.dataset.token;
    if (!ts) { span.textContent = original; return; }
    try {
      const resp = await fetchWithCsrf(`/api/devices/me/${encodeURIComponent(ts)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ device_name: v }),
      });
      if (!resp.ok) throw new Error(await resp.text());
      setDeviceName(v);
      span.dataset.val = v;
      span.textContent = v;
      span.title = v;
      const dev = _devices.find(d => d.token_short === ts);
      if (dev) dev.device_name = v;
      if (isOpen()) sendHello(); else connect(); // onopen re-sends hello
    } catch (e) {
      console.warn("[devices-panel] rename failed", e);
      span.textContent = original;
    }
  };

  span.addEventListener("keydown", function onKey(ev) {
    if (ev.key === "Enter") { ev.preventDefault(); span.removeEventListener("keydown", onKey); finish(true); }
    else if (ev.key === "Escape") { ev.preventDefault(); span.removeEventListener("keydown", onKey); finish(false); }
  });
  span.addEventListener("blur", () => finish(true), { once: true });
}

let _wired = false;
export function initDevicesPanel() {
  if (_wired) return;
  _wired = true;

  busEvents.addEventListener("device_list", _onDeviceList);
  busEvents.addEventListener("device_online", _onDeviceOnline);
  busEvents.addEventListener("device_offline", _onDeviceOffline);
  busEvents.addEventListener("device_updated", _onDeviceUpdated);
  busEvents.addEventListener("device_revoked", _onDeviceRevoked);
  window.addEventListener("sf:sync_status", _onSyncStatus);
  busEvents.addEventListener("open", () => {
    _fetchInitial();
  });
  busEvents.addEventListener("close", () => {
    _devices = _devices.map(d => d.is_self ? d : { ...d, online: false });
    _render();
  });

  const header = document.getElementById("drawerDevicesHeader");
  if (header) {
    _setCollapsed(_getCollapsed());
    header.addEventListener("click", () => {
      const body = document.getElementById("drawerDevicesBody");
      _setCollapsed(!body.hidden ? true : false);
    });
  }

  const list = document.getElementById("drawerDevicesList");
  if (list) {
    list.addEventListener("click", (e) => {
      const row = e.target.closest(".drawer-device-row");
      if (row && !e.target.closest("[contenteditable]")) _openDeviceMenu(row);
    });
  }

  const reflectCtrlToggle = () => {
    const el = document.getElementById("drawerControlToggle");
    if (!el) return;
    const on = getControlAllowed();
    el.classList.toggle("on", on);
    el.setAttribute("aria-checked", on ? "true" : "false");
    _refreshActiveDot();
  };
  reflectCtrlToggle();
  const flipCtrl = () => {
    // Remote control is a Pro feature — the toggle is inert in the free tier.
    if (window.SF_EDITION?.features?.remote === false) return;
    const next = !getControlAllowed();
    setControlAllowed(next);
    if (!next) _forceRemoteOffNow();
    reflectCtrlToggle();
    if (isOpen()) sendHello(); else connect(); // onopen re-sends hello with fresh caps
  };
  document.addEventListener("click", (e) => {
    const row = e.target.closest(".drawer-control-toggle");
    if (!row) return;
    e.preventDefault();
    flipCtrl();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key !== " " && e.key !== "Enter") return;
    if (!e.target?.closest?.("#drawerControlToggle")) return;
    e.preventDefault();
    flipCtrl();
  });

  document.getElementById("drawerDevicesCleanupBtn")?.addEventListener("click", _promptRemoveOffline);
  bindBusyClick(document.getElementById("drawerDevicesRefreshBtn"), async () => {
    if (!isOpen()) {
      const { connect } = await import("./bus.js");
      connect();
      await new Promise(r => setTimeout(r, 1500));
    }
    _fetchInitialPromise = null;
    await _fetchInitial();
  });

  _fetchInitial();
}

// Removing signs the device out, so the dialog names every one of them.
function _promptRemove(title, devices, onOk) {
  const names = devices.map(d => `• ${d.device_name}${d.ip_label ? ` (${d.ip_label})` : ""}`).join("\n");
  confirmAction({
    title,
    text: `${names}\n\n${L("devices.remove_text") || "Removed devices will have to sign in again."}`,
    okText: L("action.delete") || "Delete",
    onOk,
  });
}

function _promptRemoveOffline() {
  const offline = _devices.filter(d => !d.is_self && !d.online);
  if (offline.length) _promptRemove(L("devices.cleanup_offline") || "Remove offline", offline, _revokeOfflineDevices);
}

async function _revokeDevice(tokenShort) {
  try {
    const resp = await fetchWithCsrf(`/api/devices/me/${encodeURIComponent(tokenShort)}`, { method: "DELETE" });
    if (!resp.ok) throw new Error(await resp.text());
    _devices = _devices.filter(d => d.token_short !== tokenShort);
    _render();
  } catch (e) {
    console.warn("[devices-panel] revoke failed", e);
  }
}

async function _revokeOfflineDevices() {
  try {
    const resp = await fetchWithCsrf("/api/devices/me/offline", { method: "DELETE" });
    if (!resp.ok) throw new Error(await resp.text());
    _fetchInitialPromise = null;
    await _fetchInitial();
  } catch (e) {
    console.warn("[devices-panel] cleanup failed", e);
  }
}

export function getActiveTarget() {
  return getRemoteTarget();
}

export function detachActiveController() {
  if (getRemoteTarget()) _detachController();
}
