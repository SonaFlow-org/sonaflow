/**
 * Shared Application State
 * Centralized store for variables used across different modules.
 */

// --- Provider labels/meta (populated from /api/providers) ---
export const providerLabels = {};
export const providerMeta = {};
export const providerNames = new Set();
let _hasSearchProvider = false;
let _hasAcquireProvider = false;

// True once any installed provider contributes search (live, from /api/providers).
export function hasSearchProvider() {
  return _hasSearchProvider;
}
// True once any installed provider can fetch audio (download/resolve).
export function hasAcquireProvider() {
  return _hasAcquireProvider;
}

export function labelFor(name) {
  if (!name) return "";
  if (providerLabels[name]) return providerLabels[name];
  return name.split("_").map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
}

/** True when a provider with exactly this name is installed. */
export function hasProvider(name) {
  return !!name && providerNames.has(name);
}

/** How many providers are known — zero means the list has not loaded yet. */
export function knownProviderCount() {
  return providerNames.size;
}

// True when an installed provider's name starts with the prefix.
export function hasProviderPrefix(prefix) {
  for (const n of providerNames) if (n.startsWith(prefix)) return true;
  return false;
}
// Exposed globally so non-importing scripts (admin-ui) can gate provider-tied UI.
if (typeof window !== "undefined") window.__sfHasProviderPrefix = hasProviderPrefix;

// Client modules providers bring along (BaseProvider.client_script), loaded by extensions.js.
const providerClients = new Map();
export function providerClientEntries() {
  return [...providerClients.values()];
}

export function updateProviderLabels(list) {
  providerNames.clear();
  providerClients.clear();
  _hasSearchProvider = false;
  _hasAcquireProvider = false;
  for (const p of list || []) {
    if (!p || !p.name) continue;
    providerNames.add(p.name);
    if (p.client_entry) providerClients.set(p.name, p.client_entry);
    if (p.provides_search) _hasSearchProvider = true;
    if (p.can_download || p.can_resolve) _hasAcquireProvider = true;
    if (p.display_name) providerLabels[p.name] = p.display_name;
    providerMeta[p.name] = { trackUrlTemplate: p.track_url_template || "" };
  }
  window.dispatchEvent(new CustomEvent("sf:providers_names_changed"));
}

// --- Tasks & Downloads ---
export const taskRegistry = new Map(); // task_id -> { btn: HTMLButtonElement, track, fmt }
// btnIndex: Map<string, WeakRef<HTMLButtonElement>> 
// Store weak references so buttons are garbage-collected along with DOM nodes
export const btnIndex = new Map(); 


// --- Search ---
export const searchState = {
  lastQuery: "",
  lastProviders: null,
  lastSearchData: null,
  providerLoadState: new Map(), // provider -> { limit, count }
};

// --- Library (Downloads) ---
export const libState = {
  allTracks: [],
  cache: { all: [] },
  knownTotal: 0,
  isPartial: false,
  loadFailed: false,
  downloadedMap: new Map(), // normalized "artist:title" -> { mp3: relPath }
  
  // View states
  activeLabel: null,
  activeLabelTrackIds: null, // Set<number> | null
  excludedLabelIds: (() => {
    try {
      const saved = localStorage.getItem("sf_library_excluded_folders");
      return new Set(saved ? JSON.parse(saved) : []);
    } catch (e) {
      console.warn("Failed to load excludedLabelIds:", e);
      return new Set();
    }
  })(), // hide tracks from these folders in "All tracks" view
  labels: [],
  trackLabels: {}, // {download_id: [label_id, ...]}
  labelOrders: {}, // {label_id: [download_id, ...]}, only folders saved with an order
  dragSrc: null,
  
  // Pagination & Search
  page: 1,
  pageSize: parseInt(localStorage.getItem("sf_page_size") || "50", 10),
  query: "",
  smartFilter: "all",
};

// --- Charts ---
export const chartsState = {
  initialized: false,
  sources: [],
  cache: {}, // `${slug}:${country}` -> { tracks, loaded }
  activeSlug: null,
  country: localStorage.getItem("sf_chart_country") || "WW",
  dropdown: null, // component instance
};

// --- Auth ---
export const authState = {
  user: null, // window._me
};

// --- Admin ---
export const adminState = {
  initialized: false,
  loading: false,
  currentSection: null,
};
