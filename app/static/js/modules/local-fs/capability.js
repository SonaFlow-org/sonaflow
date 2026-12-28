// What this browser can actually do with device folders.

import { dlog } from "./debug.js";
import { canImportCopy } from "./import-copy.js";

export function hasDirectoryPicker() {
  return typeof window !== "undefined" && typeof window.showDirectoryPicker === "function";
}

export function isNativeShell() {
  return !!window.__sfNative;
}

// An installed PWA keeps folder permissions across restarts without re-asking
// (Chrome 122+); a plain tab may get "allow this time" instead.
export function isInstalledPwa() {
  try {
    return window.matchMedia?.("(display-mode: standalone)")?.matches === true
      || window.navigator?.standalone === true;
  } catch {
    return false;
  }
}

export function capability() {
  const state = {
    native: isNativeShell(),
    supported: hasDirectoryPicker(),
    // No folder picker: the picked files get copied into the browser instead.
    importCopy: !hasDirectoryPicker() && canImportCopy(),
    installed: isInstalledPwa(),
    secure: window.isSecureContext !== false,
  };
  dlog("capability", state);
  return state;
}
