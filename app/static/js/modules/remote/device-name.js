/**
 * Device display name for the device list.
 * Stored locally; can be renamed via REST PATCH /api/devices/me/{token_short}.
 */

const LS_KEY = "sf_device_name";
const LS_KIND_KEY = "sf_device_kind";
const LS_ID_KEY = "sf_device_id";
const LS_CTRL_KEY = "sf_remote_control_allowed";

function _genId() {
  try {
    // randomUUID needs a secure context; plain http on a LAN address has none.
    if (crypto?.randomUUID) return crypto.randomUUID();
  } catch {}
  // Fallback: 128-bit hex. getRandomValues must keep its receiver — calling it
  // detached from crypto throws "Illegal invocation".
  const bytes = new Uint8Array(16);
  try {
    crypto.getRandomValues(bytes);
  } catch {
    for (let i = 0; i < bytes.length; i++) bytes[i] = (Math.random() * 256) | 0;
  }
  return Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
}

export function getDeviceId() {
  try {
    const v = localStorage.getItem(LS_ID_KEY);
    if (v && v.length >= 8) return v;
  } catch {}
  const id = _genId();
  try { localStorage.setItem(LS_ID_KEY, id); } catch {}
  return id;
}

function _detectKind() {
  const ua = (navigator.userAgent || "").toLowerCase();
  if (/smart-tv|smarttv|googletv|tizen|webos/.test(ua)) return "tv";
  if (/ipad|tablet/.test(ua)) return "tablet";
  if (/android|iphone|mobile/.test(ua)) return "phone";
  return "desktop";
}

function _detectBrowser() {
  const ua = (navigator.userAgent || "").toLowerCase();
  if (/firefox/.test(ua)) return "Firefox";
  if (/edg\//.test(ua)) return "Edge";
  if (/opr\/|opera/.test(ua)) return "Opera";
  if (/chrome/.test(ua)) return "Chrome";
  if (/safari/.test(ua)) return "Safari";
  return "Browser";
}

function _detectPlatform() {
  const p = (navigator.userAgentData?.platform || navigator.platform || "").toLowerCase();
  if (p.includes("win")) return "Windows";
  if (p.includes("mac")) return "Mac";
  if (p.includes("linux")) return "Linux";
  if (p.includes("android")) return "Android";
  if (p.includes("iphone") || p.includes("ipad")) return "iOS";
  return "";
}

function _defaultName() {
  const browser = _detectBrowser();
  const platform = _detectPlatform();
  return platform ? `${browser} • ${platform}` : browser;
}

export function getDeviceKind() {
  // Always detect anew based on current User-Agent. LocalStorage cache is omitted
  // so clearing history/changing device doesn't leave stale values
  // (e.g. "phone" on PC due to prior DevTools emulation).
  return _detectKind();
}

export function getDeviceName() {
  try {
    const v = localStorage.getItem(LS_KEY);
    if (v && v.trim()) return v.trim();
  } catch {}
  return _defaultName();
}

/**
 * Name explicitly set by user (via rename). Returns null if not
 * renamed — in this case hello should NOT overwrite the DB name.
 */
export function getUserDeviceName() {
  try {
    const v = localStorage.getItem(LS_KEY);
    if (v && v.trim()) return v.trim();
  } catch {}
  return null;
}

export function setDeviceName(name) {
  const v = (name || "").toString().trim().slice(0, 64);
  try {
    if (v) localStorage.setItem(LS_KEY, v);
    else localStorage.removeItem(LS_KEY);
  } catch {}
}

export function getControlAllowed() {
  try {
    return localStorage.getItem(LS_CTRL_KEY) === "1";
  } catch {
    return false;
  }
}

export function setControlAllowed(on) {
  try {
    if (on) localStorage.setItem(LS_CTRL_KEY, "1");
    else localStorage.removeItem(LS_CTRL_KEY);
  } catch {}
  window.dispatchEvent(new CustomEvent(on ? "sf:remote_control_enabled" : "sf:remote_control_disabled"));
}

export function getCaps() {
  // "sync" is unconditional: leading an audio-sync group only publishes where
  // this device's own playback is, it never hands control of it to anyone.
  return getControlAllowed() ? ["play", "control", "sync"] : ["control", "sync"];
}
