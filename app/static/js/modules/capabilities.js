/**
 * Provider capabilities, computed server-side from the installed providers
 * and injected into window.SF_EDITION.capabilities.
 *
 * search  — a text-search source exists → Search tab + search menu items.
 * acquire — a provider can produce audio for a foreign/chart track → play +
 *           download affordances on charts and elsewhere.
 * storage — a storage plugin is installed (copies of downloads can live there).
 *
 * In a clean Pro install (no providers) all are false: no Search tab, and
 * chart rows are read-only. Installing a provider extension flips them on.
 */
import { hasSearchProvider, hasAcquireProvider } from "./state.js";

let _caps = (window.SF_EDITION || {}).capabilities || {};

// Installing a plugin changes what the server can do; the boot payload cannot
// know about it, so re-read it after an install.
export async function refreshCapabilities() {
  try {
    const res = await fetch("/api/edition");
    if (!res.ok) return;
    const data = await res.json();
    _caps = data.capabilities || {};
    if (window.SF_EDITION) window.SF_EDITION.capabilities = _caps;
    window.dispatchEvent(new CustomEvent("sf:capabilities_changed"));
  } catch (e) {
    console.debug("capabilities refresh failed", e);
  }
}

// Live: initial page-load capability OR a provider seen since (a freshly
// installed provider flips these without a page reload).
export function canSearch() {
  return _caps.search === true || hasSearchProvider();
}

export function canAcquire() {
  return _caps.acquire === true || hasAcquireProvider();
}

// A storage plugin installed on the server (see storages.js for the client side).
export function canStore() {
  return _caps.storage === true;
}

// The Top tab without a single chart source is an empty room with a door.
export function canCharts() {
  return _caps.charts === true;
}
