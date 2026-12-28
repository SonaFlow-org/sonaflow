/**
 * PWA feature: service worker registration, update badge, SW messages.
 * Loaded via guarded dynamic import from app.js; absent in non-PWA editions.
 */
import { getCurrentTrack, isCurrentPaused } from "../player.js";
import { L } from "../modules/i18n.js";
import { showToast, bindBusyClick } from "../modules/ui-utils.js";
import { askWorkerBuild } from "../modules/version-info.js";
import { runIdle } from "../utils.js";

let reloading = false;
let registration = null;

// How long a click waits for each step before it goes on without it.
const CHECK_WAIT_MS = 4000;
const INSTALL_WAIT_MS = 20000;
const HANDOVER_WAIT_MS = 2000;

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Module scope, not init scope: the About modal offers the same action for the
// times the update toast is gone or was never shown.
export async function applyUpdate() {
  if (reloading) return;
  reloading = true;
  const worker = await newestWorker();
  if (worker) await handOver(worker);
  window.location.reload();
}

// A worker that still waits is held back by a playing track. The one in control
// serves the new build's files until it can be replaced.
async function handOver(worker) {
  worker.postMessage({ type: "SKIP_WAITING" });
  const build = await askWorkerBuild(worker);
  const current = navigator.serviceWorker.controller;
  if (!build || !current) return;
  const ch = new MessageChannel();
  const done = new Promise((resolve) => { ch.port1.onmessage = resolve; });
  current.postMessage({ type: "sf:hand_over", build }, [ch.port2]);
  await Promise.race([done, wait(HANDOVER_WAIT_MS)]);
}

// The worker to switch to. Asks the server first: a build may have come out after
// the one that is waiting, and taking the older one asks for an update again.
async function newestWorker() {
  if (!registration) return null;
  await Promise.race([registration.update().catch(() => {}), wait(CHECK_WAIT_MS)]);
  const coming = registration.installing;
  if (coming) {
    const settled = new Promise((resolve) => coming.addEventListener("statechange", resolve, { once: true }));
    await Promise.race([settled, wait(INSTALL_WAIT_MS)]);
  }
  return registration.waiting;
}

export function init() {
  if (!("serviceWorker" in navigator)) return;

  const hasControllerOnLoad = !!navigator.serviceWorker.controller;
  let updatePending = false;
  let lastUpdateCheck = 0;

  // Never reload mid-session: on slow mobile links the sw.js update check
  // lands minutes after page load, and an immediate reload here looked like
  // a spontaneous page refresh (often mid-playback). Instead offer a toast
  // and only auto-reload once the tab is hidden and nothing is playing.
  const maybeBackgroundReload = () => {
    if (!updatePending || reloading) return;
    if (document.visibilityState !== "hidden") return;
    if (getCurrentTrack() && !isCurrentPaused()) return;
    applyUpdate();
  };

  const showUpdatePrompt = () => {
    // In the APK the shell is updated by installing the APK; a new worker only
    // means that already happened, and "reload" would reload nothing of note.
    if (window.__sfNative) return;
    if (document.getElementById("swUpdateToast")) return;
    const wrap = document.createElement("span");
    wrap.textContent = L("pwa.update_available");
    const btn = document.createElement("button");
    btn.className = "btn";
    btn.style.marginLeft = "10px";
    btn.textContent = L("pwa.update_reload");
    bindBusyClick(btn, applyUpdate, { hold: true });
    wrap.appendChild(btn);
    // Persistent (duration 0): stays until reload, like the old badge did.
    // .lib-toast has pointer-events:none; the reload button must stay clickable.
    const toast = showToast(wrap, "info", 0);
    toast.id = "swUpdateToast";
    toast.style.pointerEvents = "auto";
  };

  const notifyUpdate = async (worker) => {
    if (updatePending || reloading) return;
    // This page may be of the new build already, only its worker came later.
    const build = await askWorkerBuild(worker);
    if (build && build === window.APP_BUILD) return;
    if (updatePending || reloading) return;
    updatePending = true;
    showUpdatePrompt();
    maybeBackgroundReload();
  };

  // A newly installed/waiting worker means a fresh build is ready. Surfacing it
  // here (not only via controllerchange) catches a worker parked in `waiting`.
  const trackWaiting = (reg) => {
    if (reg.waiting && navigator.serviceWorker.controller) notifyUpdate(reg.waiting);
    reg.addEventListener("updatefound", () => {
      const installing = reg.installing;
      if (!installing) return;
      installing.addEventListener("statechange", () => {
        if (installing.state === "installed" && navigator.serviceWorker.controller) notifyUpdate(installing);
      });
    });
  };

  const checkForUpdate = () => {
    if (!registration) return;
    const now = Date.now();
    if (now - lastUpdateCheck < 60000) return; // throttle to at most 1/min
    lastUpdateCheck = now;
    registration.update().catch(() => {});
  };

  navigator.serviceWorker.addEventListener("controllerchange", () => {
    // If we triggered SKIP_WAITING, finish the reload now that the new SW
    // controls the page; otherwise surface the update prompt (background update).
    if (reloading) { window.location.reload(); return; }
    if (!hasControllerOnLoad || updatePending) return;
    notifyUpdate(navigator.serviceWorker.controller);
  });

  document.addEventListener("visibilitychange", () => {
    // A registration.update() fetch fired inside the visibility transition adds
    // to the pile-up that is audible as a click during playback.
    runIdle(() => {
      maybeBackgroundReload();
      if (document.visibilityState === "visible") checkForUpdate();
    }, 5000);
  });

  navigator.serviceWorker.addEventListener("message", ({ data }) => {
    if (data?.type === "sf:cache_updated") window.dispatchEvent(new CustomEvent("sf:cache_updated"));
  });

  const register = () => {
    navigator.serviceWorker.register("/sw.js").then((reg) => {
      registration = reg;
      lastUpdateCheck = Date.now(); // register() already triggers a load-time check
      trackWaiting(reg);
    }).catch((e) => {
      console.debug("service worker registration failed", e);
    });
  };
  // Dynamic import may resolve after the load event already fired.
  if (document.readyState === "complete") {
    register();
  } else {
    window.addEventListener("load", register, { once: true });
  }
}
