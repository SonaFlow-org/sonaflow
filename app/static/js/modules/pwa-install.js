/**
 * The browser's install prompt: one owner for the one event.
 * Imported statically by help.js, so the listener is up before the event can fire;
 * later importers (upsell.js) share this instance. State changes: "sf:pwa_install_change".
 */
export const PWA_INSTALL_CHANGE = "sf:pwa_install_change";

let _event = null;
let _installed = false;

function emit(why) {
  console.debug(`[PWA] ${why}: prompt=${!!_event} installed=${isInstalled()}`);
  window.dispatchEvent(new Event(PWA_INSTALL_CHANGE));
}

window.addEventListener("beforeinstallprompt", (e) => {
  e.preventDefault();
  _event = e;
  emit("prompt captured");
});

window.addEventListener("appinstalled", () => {
  _event = null;
  _installed = true;
  emit("installed");
});

export function isInstalled() {
  if (_installed || navigator.standalone === true) return true;
  return ["standalone", "minimal-ui", "window-controls-overlay"]
    .some((mode) => window.matchMedia(`(display-mode: ${mode})`).matches);
}

export function canPrompt() {
  return !!_event;
}

/** "accepted" | "dismissed" | "unavailable" (no prompt to show: the caller explains the menu path). */
export async function promptInstall() {
  const e = _event;
  if (!e) return "unavailable";
  _event = null;
  let outcome = "dismissed";
  try {
    e.prompt();
    outcome = (await e.userChoice)?.outcome || "dismissed";
  } catch (err) {
    console.debug("[PWA] prompt failed", err);
  }
  emit(`prompt ${outcome}`);
  return outcome;
}
