// version-info.js — collects the three meaningful version strings and renders
// them, so the UI can show (and compare) backend vs cached PWA vs this tab.
// Shared by the admin Status card and the About modal — one source of truth.

import { L } from "./i18n.js";
import { escapeHtml } from "../utils.js";
import { bindBusyClick } from "./ui-utils.js";

export function getBrowserVersion() {
  // APP_BUILD (app_version.<sha>) shares the backend `build` format so all three
  // rows are comparable; fall back to the plain app_version if it is absent.
  return window.APP_BUILD || window.APP_VERSION || null;
}

export async function fetchBackendVersion() {
  try {
    const res = await fetch("/api/version", { cache: "no-store", credentials: "same-origin" });
    if (!res.ok) return null;
    return await res.json(); // { app_version, build }
  } catch { return null; }
}

// The build a service worker belongs to, or null when it does not answer.
export function askWorkerBuild(worker, timeoutMs = 1500) {
  return new Promise((resolve) => {
    if (!worker || typeof MessageChannel !== "function") return resolve(null);
    const ch = new MessageChannel();
    const t = setTimeout(() => resolve(null), timeoutMs);
    ch.port1.onmessage = (e) => { clearTimeout(t); resolve(normalizeSwVersion(e.data?.version)); };
    try { worker.postMessage({ type: "sf:get_version" }, [ch.port2]); }
    catch { clearTimeout(t); resolve(null); }
  });
}

// The installed build (the cached PWA shell).
async function getInstalledBuild() {
  const sw = navigator.serviceWorker;
  if (!sw) return null;
  // Prefer the worker controlling this page; fall back to the registration's
  // active worker — a hard/force reload (Ctrl+Shift+R) loads the page
  // uncontrolled (controller = null) even though the PWA is installed.
  const reg = sw.controller ? null : await sw.getRegistration().catch(() => null);
  return askWorkerBuild(sw.controller || reg?.active);
}

function normalizeSwVersion(v) {
  return v ? String(v).replace(/^sf-pwa-/, "") : null;
}

export async function collectVersions() {
  const [backend, sw] = await Promise.all([fetchBackendVersion(), getInstalledBuild()]);
  return {
    backend: backend ? { app: backend.app_version, build: backend.build } : null,
    frontend: sw,                     // cached PWA build
    browser: getBrowserVersion(),     // this tab's loaded app version
  };
}

export function buildVersionRowsHtml(v) {
  const unknown = L("version.unknown");
  const backend = v.backend ? (v.backend.build || v.backend.app) : unknown;
  // No service worker controls this page (hard reload / incognito / not
  // installed) => calm "inactive", never a scary "unknown" or false update hint.
  const frontend = v.frontend || L("version.sw_inactive");
  const browser = v.browser || unknown;
  // A worker can update while this tab still runs the previous shell. Compare
  // both clients with the backend; worker equality alone cannot hide reload.
  // Older shells may report only the app version, without a build suffix.
  const live = v.backend?.build || v.backend?.app;
  const stale = !!(live && (
    (v.frontend && v.frontend !== live) ||
    (v.browser && v.browser !== live && v.browser !== v.backend?.app)
  ));
  const row = (labelKey, val) =>
    `<div class="ver-row">
      <span class="ver-label">${escapeHtml(L(labelKey))}</span>
      <span class="ver-value">${escapeHtml(String(val))}</span>
    </div>`;
  return (
    (window.SF_EDITION?.sf_server === false ? "" : row("version.backend", backend)) +
    row("version.frontend", frontend) +
    row("version.in_browser", browser) +
    (stale ? `<div class="ver-update">
      <span>${escapeHtml(L("version.update_available"))}</span>
      ${window.__sfNative ? "" : `<button type="button" class="btn btn-sm ver-update-btn">${escapeHtml(L("pwa.update_reload"))}</button>`}
    </div>` : "")
  );
}

// The update toast only exists while the tab that saw the new worker is open,
// so the modal keeps its own way to apply the update.
async function applyPwaUpdate() {
  try {
    const pwa = await import("../features/pwa.js");
    if (typeof pwa.applyUpdate === "function") return pwa.applyUpdate();
  } catch { /* edition without the PWA feature */ }
  window.location.reload();
}

// Convenience: fetch + render into a container element.
export async function renderVersionsInto(el) {
  if (!el) return;
  el.innerHTML = `<div class="ver-row"><span class="ver-label">${escapeHtml(L("version.loading"))}</span></div>`;
  const v = await collectVersions();
  el.innerHTML = buildVersionRowsHtml(v);
  bindBusyClick(el.querySelector(".ver-update-btn"), applyPwaUpdate, { hold: true });
}
