/**
 * Search logic and rendering of results
 */

import { api, getSearchLimit } from "../api.js";
import { searchState, libState, authState, labelFor, btnIndex, hasProvider, knownProviderCount } from "./state.js";
import { escapeHtml, cssEscape } from "../utils.js";
import { formatDuration, animateTransition, toggleDropdown } from "./ui-utils.js";

import { startDownload } from "./tasks.js";
import { isPlaying, playTrack } from "../player.js";
import { tracePlayback, trackRef, registerQueueSourceContext } from "../player/state.js";
import { renderTrackBase, coverPoolFrom } from "./track-ui.js";
import { attachSwipe } from "./gestures.js";
import { L, translatePage } from "./i18n.js";
import { Settings } from "./storage-sync.js";
import { hasCachedPlayableSource } from "./playback-availability.js";
import { isAutonomousMode } from "./network-gate.js";
import { buildStorageIndicators } from "./providers.js";
import { canAcquire } from "./capabilities.js";
import { storages, storeOptionKey } from "./storages.js";
import { createSearchActionButtons } from "./search-actions.js";

// DOM references
let _results, _resultTabs, _hint, _tplGroup;
let _searchAbortController = null;

function initDOM() {
  if (_results) return;
  _results = document.querySelector("#results");
  _resultTabs = document.querySelector("#resultTabs");
  _hint = document.querySelector("#searchHint");
  _tplGroup = document.querySelector("#tplResultGroup");
}

// Session persistence: survive F5 in the same tab, restored synchronously (no fetch/race)
const SEARCH_SESSION_KEY = "sf_search_session";

function _saveSearchSession(activeProvider) {
  if (!searchState.lastSearchData) {
    try { sessionStorage.removeItem(SEARCH_SESSION_KEY); } catch { /* storage unavailable */ }
    return;
  }
  try {
    sessionStorage.setItem(SEARCH_SESSION_KEY, JSON.stringify({
      query: searchState.lastQuery,
      inputValue: document.querySelector("#searchInput")?.value ?? searchState.lastQuery,
      results: searchState.lastSearchData.results.filter(r => !r.loading),
      providerLoadState: [...searchState.providerLoadState],
      activeProvider: activeProvider || null,
    }));
  } catch (e) {
    console.warn("[search] failed to persist session:", e);
  }
}

export function restoreSearchSession() {
  let raw;
  try { raw = sessionStorage.getItem(SEARCH_SESSION_KEY); } catch { return; }
  if (!raw) return;

  let parsed;
  try { parsed = JSON.parse(raw); } catch { return; }
  if (!parsed?.query || !parsed?.results?.length) return;

  initDOM();
  searchState.lastQuery = parsed.query;
  searchState.lastSearchData = { query: parsed.query, results: parsed.results };
  searchState.providerLoadState = new Map(parsed.providerLoadState || []);

  const input = document.querySelector("#searchInput");
  if (input) input.value = parsed.inputValue ?? parsed.query;

  renderResultTabs(searchState.lastSearchData);
  _updateSearchHint(parsed.query);

  if (parsed.activeProvider) {
    const tab = _resultTabs?.querySelector(`[data-provider="${cssEscape(parsed.activeProvider)}"]`);
    if (tab && !tab.classList.contains("active")) {
      _resultTabs.querySelectorAll(".result-tab").forEach(t => t.classList.remove("active"));
      tab.classList.add("active");
      updateSearchContent(parsed.activeProvider);
    }
  }
}

// A restored session can be older than the providers: uninstall a plugin (or
// open the app against a rebuilt server) and its results are still on screen,
// looking normal and failing on every click. Once the provider list is in,
// drop what no longer has a source behind it.
function _pruneRestoredResults() {
  const data = searchState.lastSearchData;
  if (!data?.results?.length || !knownProviderCount()) return;
  const kept = data.results.filter(r => hasProvider(r.provider));
  if (kept.length === data.results.length) return;

  if (!kept.length) {
    searchState.lastSearchData = null;
    searchState.lastQuery = "";
    searchState.providerLoadState = new Map();
    try { sessionStorage.removeItem(SEARCH_SESSION_KEY); } catch { /* storage unavailable */ }
    initDOM();
    if (_resultTabs) { _resultTabs.innerHTML = ""; _resultTabs.hidden = true; }
    if (_results) _results.innerHTML = "";
    return;
  }
  data.results = kept;
  renderResultTabs(data);
  updateSearchContent(kept[0].provider);
  _saveSearchSession(kept[0].provider);
}
window.addEventListener("sf:providers_names_changed", _pruneRestoredResults);

// Global function registry for library integration
let _applyDownloadedStateFn = null;
export function setApplyDownloadedStateFn(fn) { _applyDownloadedStateFn = fn; }

export async function runSearch(rawQuery, providers = null, { force = false } = {}) {
  // Search tab must send exactly what the user typed — no layout/translit conversion.
  const query = rawQuery;

  // Searching the same thing again means "actually go and look": the server
  // keeps answers for two days, which is right until a provider is installed,
  // updated or fixed and the old answer is the thing in the way. The refresh
  // button says the same thing explicitly, for a first run too.
  const isRepeat = !!searchState.lastSearchData && searchState.lastQuery === query;
  searchState.lastProviders = providers;

  window.dispatchEvent(new CustomEvent("sf:search_run", { detail: { query, rawQuery, providers } }));
  initDOM();
  // Invalidate the persisted session now: a new search is running and old results
  // must not be restored under a stale query if F5 happens before it resolves.
  try { sessionStorage.removeItem(SEARCH_SESSION_KEY); } catch { /* storage unavailable */ }
  searchState.lastQuery = query;
  _hint.textContent = L("search.searching_for", { query });
  _results.innerHTML = renderSkeleton();
  _resultTabs.hidden = true;
  _resultTabs.innerHTML = "";
  searchState.providerLoadState.clear();

  if (_searchAbortController) _searchAbortController.abort();
  _searchAbortController = new AbortController();
  const signal = _searchAbortController.signal;

  if (_results && !_results.dataset.swipeAttached) {
    attachSwipe(_results, {
      getSideContent: (direction) => getSearchSwipeContent(direction),
      onLeft: (isSwipe) => {
        const tabs = [..._resultTabs.querySelectorAll(".result-tab")];
        const activeIdx = tabs.findIndex(t => t.classList.contains("active"));
        if (activeIdx >= 0 && activeIdx < tabs.length - 1) {
          const nextTab = tabs[activeIdx + 1];
          const provider = nextTab.dataset.provider;
          for (const t of tabs) t.classList.remove("active");
          nextTab.classList.add("active");
          if (isSwipe) updateSearchContent(provider);
          else {
            animateTransition(_results, () => updateSearchContent(provider), "next");
          }
        }
      },
      onRight: (isSwipe) => {
        const tabs = [..._resultTabs.querySelectorAll(".result-tab")];
        const activeIdx = tabs.findIndex(t => t.classList.contains("active"));
        if (activeIdx > 0) {
          const prevTab = tabs[activeIdx - 1];
          const provider = prevTab.dataset.provider;
          for (const t of tabs) t.classList.remove("active");
          prevTab.classList.add("active");
          if (isSwipe) updateSearchContent(provider);
          else {
            animateTransition(_results, () => updateSearchContent(provider), "prev");
          }
        }
      }
    });
    _results.dataset.swipeAttached = "true";
  }

  try {
    const initialLimit = getSearchLimit();

    await api.searchStream(query, {
      providers,
      refresh: isRepeat || force,
      onStart: (evt) => {
        if (signal.aborted) return;
        const providers = evt.providers || [];
        // Initialize the data — all providers start in a loading state
        searchState.lastSearchData = {
          query,
          results: providers.map(p => ({ provider: p, ok: null, tracks: [], loading: true })),
        };
        _renderStreamTabs(searchState.lastSearchData, providers);
      },
      onResult: (evt) => {
        if (signal.aborted) return;
        if (!searchState.lastSearchData) return;
        const result = evt; // { type, provider, ok, tracks, error, elapsed_ms }

        // Update the provider's entry
        const idx = searchState.lastSearchData.results.findIndex(r => r.provider === result.provider);
        const entry = { provider: result.provider, ok: result.ok, tracks: result.tracks || [], loading: false, error: result.error };
        if (idx >= 0) {
          searchState.lastSearchData.results[idx] = entry;
        } else {
          searchState.lastSearchData.results.push(entry);
        }

        if (result.ok) {
          searchState.providerLoadState.set(result.provider, {
            limit: initialLimit,
            count: result.tracks?.length || 0,
          });
        }

        _onProviderResult(result.provider, entry, query);
      },
      onDone: () => {
        if (signal.aborted) return;
        _updateSearchHint(query);
        _saveSearchSession(_resultTabs?.querySelector(".result-tab.active")?.dataset.provider);
      },
    }, signal);
  } catch (e) {
    if (e?.name === "AbortError") return;
    _results.innerHTML = `<div class="error-msg">${L("search.error", { msg: e.message })}</div>`;
    _hint.textContent = L("search.error_hint");
  }
}

function _updateSearchHint(query) {
  if (!searchState.lastSearchData) return;
  const total = searchState.lastSearchData.results.reduce((s, g) => s + (g.tracks?.length || 0), 0);
  const stillLoading = searchState.lastSearchData.results.some(g => g.loading);
  if (stillLoading) return;
  _hint.textContent = total
    ? L("search.hint_found", { total, query })
    : L("search.no_results_for", { query });
}

// Ask again, ignoring the two-day server cache. Deliberately not a .result-tab:
// swipe navigation walks that class as the provider list.
function _refreshTabButton(query) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "search-refresh-tab";
  btn.dataset.i18nTitle = "search.refresh_title";
  btn.title = L("search.refresh_title");
  btn.innerHTML = `<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true">
      <path d="M21 12a9 9 0 1 1-3-6.7M21 3v6h-6" fill="none" stroke="currentColor" stroke-width="2"
        stroke-linecap="round" stroke-linejoin="round" /></svg>`;
  btn.addEventListener("click", () => {
    const q = query || searchState.lastQuery;
    if (q) runSearch(q, searchState.lastProviders, { force: true });
  });
  return btn;
}

function _tabActionButtons(query) {
  return [...createSearchActionButtons(), _refreshTabButton(query)];
}

// Plugins register actions after boot; a toolbar already on screen (restored
// session) gets the new buttons in place, before the refresh button.
window.addEventListener("sf:search_actions_changed", () => {
  const refresh = _resultTabs?.querySelector(".search-refresh-tab");
  if (!refresh) return;
  _resultTabs.querySelectorAll("[data-search-action]").forEach((el) => el.remove());
  refresh.before(...createSearchActionButtons());
});

// Draws tabs immediately with spinners for all providers
function _renderStreamTabs(data, providerNames) {
  initDOM();
  _resultTabs.innerHTML = "";
  if (!providerNames.length) {
    _resultTabs.hidden = true;
    _results.innerHTML = `<div class="empty">${L("search.no_results")}</div>`;
    return;
  }

  for (const pName of providerNames) {
    const label = labelFor(pName);
    const tab = document.createElement("button");
    tab.className = "result-tab";
    tab.dataset.provider = pName;
    tab.dataset.state = "loading";
    tab.innerHTML = `${escapeHtml(label)} <span class="tab-count tab-count-loading">…</span>`;
    tab.addEventListener("click", () => {
      if (tab.classList.contains("active")) return;
      const tabs = [..._resultTabs.querySelectorAll(".result-tab")];
      const oldIdx = tabs.findIndex(t => t.classList.contains("active"));
      const newIdx = tabs.indexOf(tab);
      const direction = newIdx > oldIdx ? "next" : "prev";
      for (const t of tabs) t.classList.remove("active");
      tab.classList.add("active");
      if (searchState.lastSearchData) {
        animateTransition(_results, () => updateSearchContent(pName), direction);
      }
    });
    _resultTabs.appendChild(tab);
  }

  _resultTabs.append(..._tabActionButtons(data?.query));

  // First tab is active, show the skeleton
  const firstTab = _resultTabs.querySelector(".result-tab");
  if (firstTab) {
    firstTab.classList.add("active");
    _results.innerHTML = renderSkeleton();
  }
  _resultTabs.hidden = false;
}

// Called when a provider returns a result: updates the tab and content
function _onProviderResult(providerName, entry, query) {
  initDOM();

  // Update the tab
  const tab = _resultTabs.querySelector(`[data-provider="${cssEscape(providerName)}"]`);
  if (tab) {
    const count = entry.ok ? (entry.tracks?.length || 0) : 0;
    tab.dataset.state = entry.ok ? (count === 0 ? "empty" : "") : "error";
    const countEl = tab.querySelector(".tab-count");
    if (countEl) {
      countEl.className = "tab-count";
      countEl.textContent = entry.ok ? count : "!";
    }
  }

  // If this is the first provider with results, make it active
  const activeTab = _resultTabs.querySelector(".result-tab.active");
  const activeHasData = activeTab && !searchState.lastSearchData?.results
    .find(r => r.provider === activeTab.dataset.provider)?.loading;
  const activeHasTracks = activeTab && (searchState.lastSearchData?.results
    .find(r => r.provider === activeTab.dataset.provider)?.tracks?.length || 0) > 0;

  if (!activeHasTracks && entry.ok && entry.tracks?.length > 0) {
    // Switch the active tab to this provider
    const tabs = [..._resultTabs.querySelectorAll(".result-tab")];
    for (const t of tabs) t.classList.remove("active");
    if (tab) tab.classList.add("active");
    updateSearchContent(providerName);
  } else if (activeTab?.dataset.provider === providerName) {
    // This provider is already active — just update the content
    updateSearchContent(providerName);
  }

  _updateSearchHint(query);
  _saveSearchSession(_resultTabs.querySelector(".result-tab.active")?.dataset.provider);
}

export function renderSkeleton() {
  return `
    <article class="result-group" style="opacity:.5">
      <div class="tracks">
        ${Array.from({ length: 5 }).map(() => `
          <div class="track" style="opacity:.5">
            <div class="track-cover"></div>
            <div class="track-meta">
              <div class="track-title">&nbsp;</div>
              <div class="track-sub">&nbsp;</div>
            </div>
          </div>`).join("")}
      </div>
    </article>`;
}

export function renderResultTabs(data) {
  initDOM();
  _resultTabs.innerHTML = "";
  if (!data.results.length) {
    _resultTabs.hidden = true;
    return;
  }

  const defaultProvider =
    data.results.find(r => r.ok && r.tracks?.length)?.provider ||
    data.results[0]?.provider ||
    null;

  for (const group of data.results) {
    const tab = document.createElement("button");
    tab.className = "result-tab";
    tab.dataset.provider = group.provider;

    const count = group.ok ? (group.tracks?.length || 0) : 0;
    const label = labelFor(group.provider);

    if (!group.ok) tab.dataset.state = "error";
    else if (count === 0) tab.dataset.state = "empty";

    tab.innerHTML = `${escapeHtml(label)} <span class="tab-count">${group.ok ? count : "!"}</span>`;

    if (group.provider === defaultProvider) tab.classList.add("active");

    tab.addEventListener("click", () => {
      if (tab.classList.contains("active")) return;
      const tabs = [..._resultTabs.querySelectorAll(".result-tab")];
      const oldIdx = tabs.findIndex(t => t.classList.contains("active"));
      const newIdx = tabs.indexOf(tab);
      const direction = newIdx > oldIdx ? "next" : "prev";

      for (const t of tabs) t.classList.remove("active");
      tab.classList.add("active");
      if (searchState.lastSearchData) {
        animateTransition(_results, () => updateSearchContent(group.provider), direction);
      }
    });

    _resultTabs.appendChild(tab);
  }
  _resultTabs.append(..._tabActionButtons(data?.query));
  _resultTabs.hidden = false;

  if (defaultProvider) updateSearchContent(defaultProvider);
}

export function updateSearchContent(provider) {
    window.dispatchEvent(new CustomEvent("sf:provider_tab", { detail: { provider } }));
    const node = renderProviderContent(searchState.lastSearchData, provider);
    if (node) {
      _results.replaceChildren(node);
      translatePage();
    }
    _saveSearchSession(provider);
}

export function getSearchSwipeContent(direction) {
    const tabs = [..._resultTabs.querySelectorAll(".result-tab")];
    const activeIdx = tabs.findIndex(t => t.classList.contains("active"));
    const targetIdx = activeIdx + (direction === 'next' ? 1 : -1);
    
    if (targetIdx < 0 || targetIdx >= tabs.length) return null;
    const provider = tabs[targetIdx].dataset.provider;
    
    const node = renderProviderContent(searchState.lastSearchData, provider);
    if (!node) return null;

    // The swipe moves the children of what it gets, so the group needs a box around it.
    const box = document.createElement("div");
    box.appendChild(node);
    return box;
}

const _drawnGroups = new WeakMap();
export function renderProviderContent(data, activeProvider) {
  initDOM();
  if (!activeProvider) {
    activeProvider =
      data.results.find(r => r.ok && r.tracks?.length)?.provider ||
      data.results[0]?.provider ||
      null;
  }

  const group = data.results.find(r => r.provider === activeProvider);
  if (!group) return null;

  const flatQueue = [];
  for (const g of data.results) {
    if (g.ok && g.tracks?.length) flatQueue.push(...g.tracks);
  }

  const node = _tplGroup.content.firstElementChild.cloneNode(true);
  const headEl = node.querySelector(".result-group-head");
  if (headEl) headEl.remove();

  const tracksBox = node.querySelector(".tracks");
  if (group.loading) {
    tracksBox.innerHTML = Array.from({ length: 5 }).map(() => `
      <div class="track" style="opacity:.4">
        <div class="track-cover"></div>
        <div class="track-meta">
          <div class="track-title">&nbsp;</div>
          <div class="track-sub">&nbsp;</div>
        </div>
      </div>`).join("");
    return node;
  } else if (!group.ok) {
    node.dataset.error = "1";
    const err = document.createElement("div");
    err.className = "error-msg";
    err.textContent = group.error || L("search.unknown_error");
    tracksBox.appendChild(err);
  } else if (group.tracks.length === 0) {
    node.dataset.empty = "1";
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = L("search.no_results");
    tracksBox.appendChild(empty);
  } else {
    const visibleTracks = (isAutonomousMode() && Settings.get("sf_offline_only") === true)
      ? group.tracks.filter(hasCachedPlayableSource)
      : group.tracks;

    if (visibleTracks.length === 0) {
      const empty = document.createElement("div");
      empty.className = "empty";
      empty.textContent = L("search.no_cached_results") || L("search.no_results");
      tracksBox.appendChild(empty);
      return node;
    }

    // The images of the last draw move over: a swipe draws the page twice.
    const coverPool = coverPoolFrom(_drawnGroups.get(group));
    _drawnGroups.set(group, node);
    for (const tr of visibleTracks) tracksBox.appendChild(renderTrack(tr, flatQueue, { coverPool }));

    const state = searchState.providerLoadState.get(activeProvider);
    if (state && group.tracks.length >= state.limit) {
      const loadMoreBtn = document.createElement("button");
      loadMoreBtn.className = "load-more-btn";
      loadMoreBtn.textContent = L("search.load_more");
      loadMoreBtn.addEventListener("click", () => {
        loadMoreTracks(activeProvider, tracksBox, loadMoreBtn);
      });
      node.appendChild(loadMoreBtn);
    }
  }
  return node;
}

export async function loadMoreTracks(provider, tracksBox, btn) {
  const state = searchState.providerLoadState.get(provider);
  if (!state) return;

  btn.disabled = true;
  btn.textContent = L("search.loading");

  const step = getSearchLimit();
  const newLimit = state.limit + step;

  try {
    const data = await api.searchMore(searchState.lastQuery, provider, newLimit);
    const group = data.results.find((r) => r.provider === provider);
    if (!group || !group.ok || !group.tracks?.length) {
      btn.remove();
      return;
    }

    // Providers reshuffle order between requests (measured: 3-6 first-page ids
    // reappear in the tail of a limit=20 response), so "everything after the
    // Nth item" re-renders tracks already on screen. Filter by id instead.
    const existingGroup = searchState.lastSearchData.results.find((r) => r.provider === provider);
    const seen = new Set((existingGroup?.tracks || []).map((t) => `${t.provider}:${t.source_id}`));
    const newTracks = group.tracks.filter((t) => !seen.has(`${t.provider}:${t.source_id}`));
    searchState.providerLoadState.set(provider, { limit: newLimit, count: group.tracks.length });

    if (existingGroup) existingGroup.tracks = group.tracks;

    const flatQueue = [];
    for (const g of searchState.lastSearchData.results) {
      if (g.ok && g.tracks?.length) flatQueue.push(...g.tracks);
    }

    for (const tr of newTracks) tracksBox.appendChild(renderTrack(tr, flatQueue));
    translatePage();

    const tab = _resultTabs.querySelector(`[data-provider="${cssEscape(provider)}"]`);
    if (tab) {
      const countEl = tab.querySelector(".tab-count");
      if (countEl) countEl.textContent = group.tracks.length;
    }

    if (newTracks.length < step) {
      btn.remove();
    } else {
      btn.disabled = false;
      btn.textContent = L("search.load_more");
    }
    _saveSearchSession(provider);
  } catch (e) {
    console.error("loadMore:", e);
    btn.disabled = false;
    btn.textContent = L("search.error_retry");
  }
}

function openDownloadSettingsDropdown(anchor, track) {
  toggleDropdown(anchor, () => {
    const dropdown = document.createElement("div");
    dropdown.className = "lib-folder-dropdown"; 
    dropdown.style.width = "180px";
    
    const header = document.createElement("div");
    header.className = "lib-folder-dropdown-header";
    header.textContent = "Download Settings";
    dropdown.appendChild(header);

    const options = [
      { id: "sf_save_to_disk", label: "Save to Disk", default: true },
      ...storages().map((s) => ({ id: storeOptionKey(s.id), label: s.label(), default: true })),
    ];

    options.forEach(opt => {
      const item = document.createElement("label");
      item.className = "lib-folder-dropdown-item";
      
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.checked = localStorage.getItem(opt.id) !== "false";
      
      cb.addEventListener("change", () => {
        localStorage.setItem(opt.id, cb.checked ? "true" : "false");
      });
      
      const span = document.createElement("span");
      span.textContent = opt.label;
      
      item.appendChild(cb);
      item.appendChild(span);
      dropdown.appendChild(item);
    });

    return dropdown;
  });
}

function _updateSearchTrackStorageIndicators(node, t) {
  const cache = buildStorageIndicators(node, {
    hdd: t.provider === "local" || !!t.rel_path,
    refs: t.storage_refs,
  });
  if (cache && hasCachedPlayableSource(t)) cache.classList.add("active");
}

export function renderTrack(t, queueList = null, opts = {}) {
  const node = renderTrackBase(t, { directCover: true, coverPool: opts.coverPool });
  // acquire = a provider can fetch/resolve audio for this foreign track.
  // Without it (clean Pro, chart rows), the row is display-only.
  const acquire = opts.acquire ?? canAcquire();

  if (t.cache_key) node.dataset.cacheKey = t.cache_key;
  if (t.rel_path) node.dataset.relPath = t.rel_path;

  _updateSearchTrackStorageIndicators(node, t);

  if (acquire) {
    const btnDl = node.querySelector(".btn-download");
    if (btnDl) btnDl.hidden = false;

    const btnSettings = node.querySelector(".btn-dl-settings");
    if (btnSettings) {
      btnSettings.hidden = false;
      btnSettings.addEventListener("click", (e) => {
        e.stopPropagation();
        openDownloadSettingsDropdown(e.currentTarget, t);
      });
    }
  } else {
    node.classList.add("track-readonly");
  }

  // Explicitly hide library buttons — they're not needed in search
  for (const sel of [".lib-download-link", ".lib-18plus", ".lib-folder-btn", ".lib-find", ".lib-delete"]) {
    const el = node.querySelector(sel);
    if (el) el.hidden = true;
  }

  if (acquire) {
    for (const el of node.querySelectorAll('[data-action="play"]')) {
      el.addEventListener("click", (e) => {
        if (e.defaultPrevented) return; // taken by collect mode
        e.stopPropagation();
        tracePlayback("click.search.track", {
          track: trackRef(t),
          target: e.currentTarget?.className || e.currentTarget?.dataset?.action || "",
          queueLen: Array.isArray(queueList) ? queueList.length : 0,
        });
        // No forcePlay: clicking the playing row toggles pause, like library
        // rows — the sameTrack branch in queue._play owns that logic.
        playTrack(t, queueList);
      });
    }

    for (const btn of node.querySelectorAll(".btn-download")) {
      const fmt = btn.dataset.fmt;
      const key = `${t.provider}|${t.source_id}|${fmt}`;
      btnIndex.set(key, new WeakRef(btn));

      btn.addEventListener("click", async (e) => {
        e.stopPropagation();
        await startDownload(btn, t, fmt);
      });
    }
  } else {
    // Read-only chart row: remove the play affordance from the cover
    node.querySelectorAll('[data-action="play"]').forEach((el) => {
      el.removeAttribute("data-action");
      el.style.cursor = "default";
    });
    const overlay = node.querySelector(".play-overlay");
    if (overlay) overlay.style.display = "none";
  }

  if (_applyDownloadedStateFn) _applyDownloadedStateFn(node);

  return node;
}


// Global jump to track listener for Search tab
function _refreshSearchIfNeeded() {
  if (!searchState.lastSearchData) return;
  const activeTab = document.querySelector("#resultTabs .result-tab.active");
  if (activeTab) updateSearchContent(activeTab.dataset.provider);
}

window.addEventListener("sf:offline_only_change", () => {
  if (isAutonomousMode()) _refreshSearchIfNeeded();
});
window.addEventListener("sf:playback_availability", (e) => {
  if (Settings.get("sf_offline_only") === true && e.detail?.autonomous) _refreshSearchIfNeeded();

  document.querySelectorAll("#results .track").forEach((node) => {
    const cacheIcon = node.querySelector(".storage-icon-cache");
    if (!cacheIcon) return;

    const t = {
      provider: node.dataset.provider,
      source_id: node.dataset.sourceId,
      cache_key: node.dataset.cacheKey,
      rel_path: node.dataset.relPath
    };
    cacheIcon.classList.toggle("active", hasCachedPlayableSource(t));
  });
});

registerQueueSourceContext("search", () => (
  searchState.lastQuery ? { query: searchState.lastQuery, providers: searchState.lastProviders || null } : null
));

window.addEventListener("sf:jump_to_track", async (e) => {
  const { track, hash, ctx } = e.detail;
  if (!track || track.provider === "local") return;
  const targetHash = hash.replace(/^#\/?/, "");
  if (targetHash !== "search") return;

  // Searched for something else since: bring back the results the queue came from.
  if (ctx?.query && (ctx.query !== searchState.lastQuery || !searchState.lastSearchData)) {
    e.detail.handled = true;
    const inp = document.querySelector("#searchInput");
    if (inp) inp.value = ctx.query;
    const clr = document.querySelector("#searchInputClear");
    if (clr) clr.hidden = false;
    await runSearch(ctx.query, ctx.providers || null);
    if (searchState.lastQuery !== ctx.query) return;
  }

  if (!searchState.lastSearchData) return;
  e.detail.handled = true;

  const provider = track.provider;
  const tabs = [...document.querySelectorAll("#resultTabs .result-tab")];
  const targetTab = tabs.find(t => t.dataset.provider === provider);
  
  if (targetTab) {
    if (!targetTab.classList.contains("active")) {
      const oldActive = document.querySelector("#resultTabs .result-tab.active");
      const tabsArr = [...document.querySelectorAll("#resultTabs .result-tab")];
      const oldIdx = tabsArr.indexOf(oldActive);
      const newIdx = tabsArr.indexOf(targetTab);
      const direction = newIdx > oldIdx ? "next" : "prev";

      for (const t of tabs) t.classList.remove("active");
      targetTab.classList.add("active");
      
      animateTransition(_results, () => updateSearchContent(provider), direction);
    }
    
    const doScroll = () => {
      const node = document.querySelector(`#results .track[data-provider="${cssEscape(provider)}"][data-source-id="${cssEscape(track.source_id)}"]`);
      if (node) {
        node.scrollIntoView({ block: "center", behavior: "smooth" });
        node.classList.add("jump-highlight");
        setTimeout(() => node.classList.remove("jump-highlight"), 2000);
        return true;
      }
      return false;
    };

    if (!doScroll()) {
      let attempts = 0;
      const interval = setInterval(() => {
        attempts++;
        if (doScroll() || attempts > 10) clearInterval(interval);
      }, 100);
    } else {
      setTimeout(doScroll, 400);
    }
  }
});
