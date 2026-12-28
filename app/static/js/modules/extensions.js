/**
 * Runtime loader for installed extensions' client code.
 *
 * Each plugin may ship a `client_entry` JS under its static/ dir. We
 * dynamic-import it and call its exported init(api). Pure server-side
 * provider plugins ship no client_entry — they need nothing here; their
 * search/download UI appears once the provider is registered server-side.
 *
 * Loaded after storageReady from app.js, only when the plugins feature is on.
 */
import { L, registerI18n, translatePage } from "./i18n.js";
import { showToast, placeDropdown, toggleDropdown } from "./ui-utils.js";
import { fetchWithCsrf } from "../utils.js";
import { Settings } from "./storage-sync.js";
import { loadLabels } from "./labels.js";
import { registerPlaybackStrategy } from "../player/playback-strategies.js";
import { state as playerState } from "../player/state.js";
import { btnVideoQuality } from "../player/ui.js";
import { registerLabView } from "./lab/plugin-views.js";
import { registerApiKeySection } from "./api-sections.js";
import { registerAudioSource } from "./audio-sources.js";
import { registerSearchAction } from "./search-actions.js";
import { registerStorage, storeTargets } from "./storages.js";
import { registerDrawerSetting } from "./drawer-settings.js";
import { providerClientEntries, libState, searchState } from "./state.js";

function _api() {
  return {
    L,
    showToast,
    registerI18n: (dicts) => { registerI18n(dicts); translatePage(); },
    // Adds a tab to the Lab; see lab/plugin-views.js for the shape.
    registerLabView,
    // Adds a section to the admin API tab; see api-sections.js for the shape.
    registerApiKeySection,
    // Adds an entry to Settings -> Audio Source; see audio-sources.js.
    registerAudioSource,
    // Adds a button to the search results toolbar; see search-actions.js.
    registerSearchAction,
    // Picks how tracks of one provider are played; see player/playback-strategies.js.
    registerPlaybackStrategy,
    // A place that keeps copies of downloads; see storages.js.
    registerStorage,
    // A toggle in the drawer; see drawer-settings.js.
    registerDrawerSetting,
    storeTargets,
    fetch: fetchWithCsrf,
    settings: {
      get: (key, fallback) => Settings.get(key, fallback),
      set: (key, value) => Settings.set(key, value),
    },
    ui: { placeDropdown, toggleDropdown },
    player: {
      state: () => playerState,
      videoQualityButton: () => btnVideoQuality,
    },
    library: {
      labels: () => libState.labels,
      loadLabels,
      lastSearchQuery: () => searchState.lastQuery,
    },
    version: window.APP_VERSION || "",
  };
}

const _loaded = new Set();
let _providerClientsOn = false;

// Client modules brought by providers themselves; the list arrives with /api/providers.
async function _loadProviderClients() {
  if (!_providerClientsOn) return;
  for (const url of providerClientEntries()) {
    if (_loaded.has(url)) continue;
    _loaded.add(url);
    try {
      const mod = await import(url);
      if (typeof mod.init === "function") await mod.init(_api());
    } catch (e) {
      _loaded.delete(url);
      console.warn(`provider client ${url} load failed`, e);
    }
  }
}
window.addEventListener("sf:providers_names_changed", _loadProviderClients);

export async function init() {
  let items = [];
  try {
    const res = await fetch("/api/extensions");
    if (!res.ok) return;
    items = await res.json();
  } catch (e) {
    console.debug("extensions list unavailable", e);
    return;
  }

  for (const p of items) {
    if (!p || !p.client_entry || _loaded.has(p.id)) continue;
    const url = `/api/extensions/${encodeURIComponent(p.id)}/static/${p.client_entry}`;
    try {
      const mod = await import(url);
      if (typeof mod.init === "function") await mod.init(_api());
      _loaded.add(p.id);
    } catch (e) {
      console.warn(`extension ${p.id} client load failed`, e);
    }
  }
  _providerClientsOn = true;
  await _loadProviderClients();
  await _loadHiddenProviderClients();
}

// Hidden providers (storage, no search tab) are not in /api/providers but may bring client code.
async function _loadHiddenProviderClients() {
  let urls = [];
  try {
    const res = await fetchWithCsrf("/api/providers/client-entries");
    if (res.ok) urls = await res.json();
  } catch (e) {
    console.debug("hidden provider clients unavailable", e);
  }
  for (const url of urls || []) {
    if (_loaded.has(url)) continue;
    _loaded.add(url);
    try {
      const mod = await import(url);
      if (typeof mod.init === "function") await mod.init(_api());
    } catch (e) {
      _loaded.delete(url);
      console.warn(`provider client ${url} load failed`, e);
    }
  }
}

// Called after an install so a plugin that ships UI appears without a reload.
// Entries already initialised are skipped, so this is safe to call repeatedly.
export const loadNewExtensions = init;
