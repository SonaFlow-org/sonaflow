/**
 * Providers management (topbar pills and status)
 */

import { api } from "../api.js";
import { demoRefused, escapeHtml, runWhenVisibleStaggered } from "../utils.js";
import { getCurrentTrack, getPlayingSrc } from "../player.js";
import { taskRegistry, updateProviderLabels } from "./state.js";
import { L } from "./i18n.js";
import { storages, storageName, storageOfUrl } from "./storages.js";
import { svgNode } from "./svg-cache.js";
import { strategyFor } from "../player/playback-strategies.js";
import { isCacheServedUrl } from "../player/source-resolver.js";

// A file the server reads off its disk: /files?path=… or a library root's /file.
function _isServerFileUrl(src) {
  try {
    const p = new URL(src, location.href).pathname;
    return p === "/files" || p.startsWith("/files/") || /^\/api\/library\/roots\/[^/]+\/file$/.test(p);
  } catch { return false; }
}

// DOM references
let _providersBar;
let _preloadingProvider = null;
// True once the bar holds real provider data, so nothing paints over it blindly.
let _pillsLoaded = false;

function getProvidersBar() {
  if (!_providersBar) _providersBar = document.querySelector("#providersBar");
  return _providersBar;
}

export function providerState(p) {
  if (!p.enabled) return "disabled";
  if (p.requires_auth && !p.has_auth) return "auth";
  if (!p.healthy) return "error";
  return "ok";
}

export function providerLabel(p) {
  const state = providerState(p);
  if (state === "auth")  return L("providers.status_auth");
  if (state === "error") return L("providers.status_error");
  if (state === "disabled") return L("providers.status_disabled");
  return p.can_download ? L("providers.status_ready") : L("providers.status_search_only");
}

export const SYSTEM_ICONS = {
  "library": `<svg viewBox="0 0 28 28" fill="none"><rect width="28" height="28" rx="6" fill="#444"/><path d="M9 19V8l10-2v11" fill="none" stroke="white" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/><circle cx="7" cy="19" r="2.5" stroke="white" stroke-width="1.5"/><circle cx="17" cy="17" r="2.5" stroke="white" stroke-width="1.5"/></svg>`,
  "internal_storage": `<svg viewBox="0 0 24 24" fill="none"><rect x="2" y="3" width="20" height="8" rx="2.5" fill="#3aa8ff"/><rect x="2" y="13" width="20" height="8" rx="2.5" fill="#3aa8ff"/><circle cx="17.5" cy="7" r="1.7" fill="#07090b"/><circle cx="17.5" cy="17" r="1.7" fill="#07090b"/></svg>`,
  "cache": `<svg viewBox="0 0 24 24" fill="none"><path d="M14.5 1 4 13.5h6.5L8.5 23 20 9.5h-7z" fill="#19e3b1"/></svg>`
};

window.SF_SYSTEM_ICONS = SYSTEM_ICONS;

function _storageIcon(iconKey, i18nKey, active) {
  const el = document.createElement("div");
  el.className = "track-storage-icon";
  if (active) el.classList.add("active");
  el.title = L(i18nKey);
  el.dataset.i18nTitle = i18nKey;
  el.appendChild(svgNode(SYSTEM_ICONS[iconKey]));
  return el;
}

function _pluginStorageIcon(storage, active) {
  const el = document.createElement("div");
  el.className = "track-storage-icon";
  if (active) el.classList.add("active");
  el.title = storageName(storage);
  if (storage.icon) el.appendChild(svgNode(storage.icon));
  return el;
}

// Build the HDD / plugin storages / Cache traffic-light into .track-storage-indicators.
// refs is the track's storage_refs; the cache icon is returned so the caller can
// toggle it via its own (async) cache-key check.
export function buildStorageIndicators(node, { hdd = false, refs = null } = {}) {
  const container = node.querySelector(".track-storage-indicators");
  if (!container) return null;
  container.innerHTML = "";
  container.appendChild(_storageIcon("internal_storage", "library.storage_hdd", hdd));
  // The row is rebuilt on every render, so a storage without its plugin simply
  // shortens it — no gap, and the icon appears once the plugin registers.
  for (const s of storages()) {
    container.appendChild(_pluginStorageIcon(s, !!(refs && refs[s.id])));
  }
  const cache = _storageIcon("cache", "library.storage_cache", false);
  cache.classList.add("storage-icon-cache");
  container.appendChild(cache);
  return cache;
}

export const PROVIDER_ICONS = {
  top_charts: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M3 20h18M8 20V10m4 10V4m4 16v-6"/></svg>`
};

export function renderPills(list) {
  updateProviderLabels(list);
  const container = getProvidersBar();
  if (!container) return;
  container.innerHTML = "";
  _pillsLoaded = false;
  if (!list || !Array.isArray(list)) return;

  // Show providers if they have an icon (from the API or a system one)
  const providersToShow = list.filter(p => p.icon || SYSTEM_ICONS[p.name]);
  _pillsLoaded = providersToShow.length > 0;
  providersToShow.forEach((p, idx) => {
    const icon = p.icon || SYSTEM_ICONS[p.name];
    if (icon) PROVIDER_ICONS[p.name] = icon;

    const state = providerState(p);
    const btn = document.createElement("div");
    btn.className = "provider-btn";
    btn.dataset.state = state;
    btn.dataset.name = p.name;
    btn.title = p.error ? `${p.display_name}: ${p.error}` : `${p.display_name} — ${providerLabel(p)}`;

    btn.innerHTML = icon;
    
    container.appendChild(btn);

    // Add a divider
    const divider = document.createElement("div");
    divider.className = "provider-divider";
    container.appendChild(divider);
  });

  // System indicators (server disk, track cache): the play edition has neither.
  if (!window.SF_EDITION?.play) {
    const divider = document.createElement("div");
    divider.className = "provider-divider";
    container.appendChild(divider);

    const diskBtn = document.createElement("div");
    diskBtn.className = "provider-btn";
    diskBtn.dataset.name = "internal_storage";
    diskBtn.dataset.state = "ok";
    diskBtn.title = L("providers.disk_activity_title");
    diskBtn.innerHTML = SYSTEM_ICONS["internal_storage"];
    container.appendChild(diskBtn);

    const cacheBtn = document.createElement("div");
    cacheBtn.className = "provider-btn";
    cacheBtn.dataset.name = "cache";
    cacheBtn.dataset.state = "ok";
    cacheBtn.title = L("providers.cache_playback_title");
    cacheBtn.innerHTML = SYSTEM_ICONS["cache"];
    container.appendChild(cacheBtn);
  }

  setActiveProvider(getCurrentTrack?.()?.provider || null);
}

export function renderPillsPlaceholder() {
  if (_pillsLoaded) return;
  renderPills([]);
}

let _isRefreshingProviders = false;
// Resolves true only when the bar really got fresh data — the network gate
// schedules the next refresh from that answer.
export async function refreshProviders() {
  if (_isRefreshingProviders) return false;
  if (document.visibilityState === "hidden") return false;
  if (demoRefused("GET", "/api/providers")) { renderPillsPlaceholder(); return true; }
  _isRefreshingProviders = true;
  try {
    renderPills(await api.providers());
    return true;
  } catch (e) {
    console.error("providers:", e);
    renderPillsPlaceholder();
    return false;
  } finally {
    _isRefreshingProviders = false;
  }
}

export function setActiveProvider(name) {
  const container = getProvidersBar();
  if (!container) return;

  const video = document.getElementById("videoPlayer");
  const track = (typeof getCurrentTrack === "function") ? getCurrentTrack() : null;
  const videoSrc = video ? (video.currentSrc || video.src || "") : "";
  const audioSrc = getPlayingSrc();
  // A source a playback strategy resolved may be playing in the video element.
  const strategyTrack = !!strategyFor(track);
  const currentSrc = strategyTrack && videoSrc ? videoSrc : audioSrc;
  const currentKind = strategyTrack && videoSrc ? "video" : "audio";
  
  // 1. Detect what's CURRENTLY active in the player (even if still loading)
  const trackRealProvider = track?.real_provider || null;
  const explicitProvider = (name === "top_charts" && trackRealProvider) ? trackRealProvider : name;
  let currentlyPlayingProvider = explicitProvider;
  if (!currentlyPlayingProvider && track) {
      currentlyPlayingProvider = track.real_provider || track.provider;
  }
  const logicalProvider = track?.real_provider || (name && name !== "top_charts" ? name : null) || track?.provider || currentlyPlayingProvider || null;
  
  // Extra URL-based check: indicators show the actual playback source,
  // not the provider the track was originally downloaded from.
  const cacheServed = isCacheServedUrl(currentSrc);
  if (currentSrc) {
    if (currentSrc.startsWith("blob:") || cacheServed) {
      currentlyPlayingProvider = "cache";
    } else if (_isServerFileUrl(currentSrc)) {
      currentlyPlayingProvider = "library";
    } else if (storageOfUrl(currentSrc)) {
      currentlyPlayingProvider = storageOfUrl(currentSrc).id;
    } else if (currentSrc.includes("/api/stream/")) {
      const proxyMatch = currentSrc.match(/\/api\/stream\/([^/]+)\//);
      if (proxyMatch && proxyMatch[1]) {
        currentlyPlayingProvider = (proxyMatch[1] === "top_charts" && logicalProvider) ? logicalProvider : proxyMatch[1];
      }
    } else if (strategyFor(track)?.sourceKind?.(currentSrc)) {
      currentlyPlayingProvider = track.provider;
    } else {
      // Provider-declared CDN/site domains (longest match first)
      const cdnMap = window.SF_PROVIDER_CDN || {};
      const hit = Object.keys(cdnMap)
        .sort((a, b) => b.length - a.length)
        .find((d) => currentSrc.includes(d));
      if (hit) currentlyPlayingProvider = cdnMap[hit];
    }
  }

  // 2. Detect Disk and Cache activity
  const isBrowserCacheSrc = currentSrc.startsWith("blob:") || cacheServed;
  const isFromDisk = !cacheServed && _isServerFileUrl(currentSrc);

  // Active downloads
  const activeDownloadProviders = new Set();
  taskRegistry.forEach(entry => {
    const status = entry.btn.dataset.state;
    if (["queued", "downloading", "tagging"].includes(status)) {
        activeDownloadProviders.add(entry.track.provider);
    }
  });

  const activeSet = new Set();
  if (currentlyPlayingProvider) activeSet.add(currentlyPlayingProvider);
  if (_preloadingProvider) activeSet.add(_preloadingProvider);
  activeDownloadProviders.forEach(p => activeSet.add(p));

  const isFromServerCache = currentSrc.includes("/api/stream/") && track?.is_cached === true;
  const isDiskActive = isFromDisk || isFromServerCache || activeDownloadProviders.size > 0 || _preloadingProvider !== null;
  
  const isCacheActive = currentKind === "audio" && isBrowserCacheSrc;

  // 4. Iterate over all buttons
  container.querySelectorAll(".provider-btn").forEach(btn => {
    const bName = btn.dataset.name;
    let active = false;

    if (bName === "internal_storage") {
      active = isDiskActive;
    } else if (bName === "cache") {
      active = isCacheActive;
    } else if (bName === "library") {
      active = track?.provider === "local" || (currentlyPlayingProvider === "library");
    } else {
      active = activeSet.has(bName);
    }

    const nextActive = active ? "true" : "false";
    if (btn.dataset.active !== nextActive) {
      btn.dataset.active = nextActive;
    }
  });

}

// Subscribe to events when the module initializes
if (typeof window !== "undefined") {
  const audio = document.getElementById("audio");
  
  // Generic refresh handler
  const refresh = (name = null) => {
    // A small delay so DOM/Audio have time to update their state
    setTimeout(() => {
      const track = (typeof getCurrentTrack === "function") ? getCurrentTrack() : null;
      setActiveProvider(name || track?.provider || null);
    }, 50);
  };

  if (audio) {
    audio.addEventListener("loadstart", () => refresh());
    audio.addEventListener("loadedmetadata", () => refresh());
    audio.addEventListener("play", () => refresh());
    audio.addEventListener("pause", () => refresh());
    audio.addEventListener("ended", () => refresh());
    audio.addEventListener("playing", () => refresh());
    audio.addEventListener("error", () => refresh());
  }

  const video = document.getElementById("videoPlayer");
  if (video) {
    video.addEventListener("loadstart", () => refresh());
    video.addEventListener("loadedmetadata", () => refresh());
    video.addEventListener("play", () => refresh());
    video.addEventListener("pause", () => refresh());
    video.addEventListener("ended", () => refresh());
    video.addEventListener("playing", () => refresh());
    video.addEventListener("error", () => refresh());
  }

  window.addEventListener("player:play", (e) => refresh(e.detail?.provider));
  window.addEventListener("player:loading", (e) => refresh(e.detail?.track?.provider));
  window.addEventListener("player:pause", () => refresh());
  window.addEventListener("player:source", (e) => refresh(e.detail?.provider));
  window.addEventListener("hashchange", () => refresh());
  // Nothing to repaint while hidden — and the burst at that moment is audible.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") runWhenVisibleStaggered("providers.refresh", () => refresh());
  });
  
  window.addEventListener("sf:task", () => refresh());
  
  window.addEventListener("player:preload", (e) => {
    _preloadingProvider = e.detail ? e.detail.provider : null;
    refresh();
  });

  window.addEventListener("sf:effective_provider", (e) => {
    refresh(e.detail);
  });

  window.addEventListener("sf:lang_change", () => {
    refreshProviders();
  });
}
