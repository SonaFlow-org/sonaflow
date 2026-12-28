// Package-wide debug log. Off by default; flip it without touching code:
// localStorage.setItem("sf_debug_localfs", "1") or window.__sfLocalFsDebug = true.

const FLAG_KEY = "sf_debug_localfs";
let _on = null;

export function debugEnabled() {
  if (_on === null) {
    try {
      _on = localStorage.getItem(FLAG_KEY) === "1" || window.__sfLocalFsDebug === true;
    } catch {
      _on = false;
    }
  }
  return _on;
}

export function setDebug(on) {
  _on = !!on;
  try {
    if (_on) localStorage.setItem(FLAG_KEY, "1");
    else localStorage.removeItem(FLAG_KEY);
  } catch {}
}

export function dlog(...args) {
  if (debugEnabled()) console.log("[local-fs]", ...args);
}

export function dwarn(...args) {
  console.warn("[local-fs]", ...args);
}
