/**
 * Library (Downloads) view and logic
 */

import { api } from "../api.js";
import { libState, authState, chartsState, labelFor, providerMeta } from "./state.js";
import { canSearch } from "./capabilities.js";
import { pageOfRemoteRow, escapeHtml, formatBytes, cssEscape, fetchWithCsrf, isDemo, canMarkAdult, hasAdultMarks, postJsonSmart, runIdle, runWhenVisibleStaggered } from "../utils.js";
import { formatDuration, confirmAction, setBtnLabel, setBtnProgress, showToast, toggleDropdown, removeCustomDropdown, showCacheModal, renderPagination, initCustomSelects, createRowMenuButton } from "./ui-utils.js";
import { isPlaying, getCurrentTrack, playLocal, isCurrentPaused } from "../player.js";
import { tracePlayback, trackRef, normalizeLocal } from "../player/state.js";
import { scheduleStorageSave, Settings } from "./storage-sync.js";
import { attachFolderReorder } from "./folder-reorder.js";
import { renderTrackBase, adoptCoverImg, bindRowTrack } from "./track-ui.js";
import {
  loadLabels, renderFolderTabs, syncLocalFolderTab, openFolderDropdown, runMassDownload, openUploadPanel,
  inFolderOrder, changeFolderTracks,
} from "./labels.js";
import { LOCAL_FOLDER_ID, isLocalFolder, localFolderName, setLocalFolderSource } from "./local-folder.js";
import { labelKey as trackLabelKey, parseLabelKey, localLabelsOn } from "./labels-local.js";
import { setDeviceTwinSource, isShadowedByServer } from "./device-twins.js";
import { attachPagedSwipe } from "./gestures.js";
import { put as cachePut, has as cacheHas, getCachedKeys, isEnabled as cacheEnabled } from "./browser-track-cache.js";
import { hasCachedPlayableSource, hasAnyCachedKey, refreshPlaybackAvailability, getTrackCacheKeys } from "./playback-availability.js";
import { isAutonomousMode, getServerState } from "./network-gate.js";
import { isNativeShell } from "./local-fs/capability.js";
import { setCachedImage, warmImageUrls, fetchCoversAhead } from "./browser-image-cache.js";
import { getLibrarySnapshot, saveLibrarySnapshot, readLibraryTracks } from "./browser-library-cache.js";
import { Track, setRootNames, rootNamesSig, compareLibraryOrder, isDeviceTrack } from "./track-record.js";
import { fetchLibraryStream } from "./library-warmup.js";
import { SYSTEM_ICONS, PROVIDER_ICONS, buildStorageIndicators } from "./providers.js";
import { storages, storageName, storageRefs } from "./storages.js";
import { L, translatePage } from "./i18n.js";
import { resolveLocalSrc, localFileUrl } from "../player/source-resolver.js";
import { filterByQuery, matchesName, searchTextOf } from "./track-query.js";
import { attachSearchHelp } from "./search-help.js";
import { svgNode } from "./svg-cache.js";
import { menuNodes, openItemsMenu, ICONS } from "./menu-items.js";
import { registerSelectable, bindSelectable, refreshSelection, selectTracks, titleTapPlays, openPickMenu } from "./track-select.js";
import { startCollecting, isCollecting } from "./collect-mode.js";
import { playTracksNext, playTracksLast } from "./queue-actions.js";
import { openLibraryBrowser } from "./library-browse.js";
import { busEvents } from "./remote/bus.js";
import { registerContextTarget, ctxAnchor } from "./context-menu.js";
import { trustedUserId, knownUser, roleSignature } from "./active-user.js";

// DOM references

const OWN_TRACKS_ONLY_KEY = "sf_library_own_tracks_only";
const SEARCH_EVERYWHERE_KEY = "sf_library_search_everywhere";


function _trackCoverUrl(t) {
  // Device tracks carry their own resolver URL; there is no server copy.
  if (t.provider === "device") return t.cover_url || null;
  if (!t.has_cover) return null;
  // Content-addressed URLs: identical artwork shares one URL, so an album of
  // 50 tracks fetches its picture once and every row paints from cache.
  if (t.cover_hash) {
    return `/api/library/cover-by-hash/${encodeURIComponent(t.cover_hash)}?size=thumb`;
  }
  if (t.cover_file) {
    return `/api/library/cover-gen?f=${encodeURIComponent(t.cover_file)}&size=thumb`;
  }
  // Legacy per-track URLs: rows indexed before cover_hash existed (until rescan).
  const version = encodeURIComponent(t.file_hash || Math.round((Number(t.mtime) || 0) * 1000) || t.size || "");
  // Generated art is keyed by seed, not by file hash: redrawing an album leaves
  // the audio file untouched, so without this the old picture stays cached.
  const seed = t.cover_seed ? `&g=${encodeURIComponent(t.cover_seed)}` : "";
  if (t.source_kind === "local_root" && t.library_root_id) {
    return `/api/library/roots/${t.library_root_id}/cover?path=${encodeURIComponent(t.library_rel_path || t.rel_path)}&size=thumb${version ? `&v=${version}` : ""}${seed}`;
  }
  return `/api/library/cover?path=${encodeURIComponent(t.rel_path)}&size=thumb${version ? `&v=${version}` : ""}${seed}`;
}

function _resolvedTrackCoverUrl(t) {
  const raw = t.cover_url || "";
  if (t.has_cover && (!raw || raw.startsWith("/api/library/"))) {
    return _trackCoverUrl(t);
  }
  return raw || _trackCoverUrl(t);
}

function _compareLibraryTrackOrder(a, b) {
  return compareLibraryOrder(a, b);
}

const SIMILAR_MODES = ["semantic", "genre", "mood"];
const _featureOn = (name) => (window.SF_EDITION?.features?.[name]) !== false;

const TOOL_ICONS = {
  semantic: `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l1.9 5.4L19 10.3l-5.1 1.9L12 18l-1.9-5.8L5 10.3l5.1-1.9z"/></svg>`,
  genre: `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20.6 13.4 12 22l-9-9V3h10z"/><circle cx="7.5" cy="7.5" r="1.5"/></svg>`,
  mood: `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M8 14.5s1.5 2 4 2 4-2 4-2"/><path d="M9 9h.01M15 9h.01"/></svg>`,
  optable: `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M20 4 8.12 15.88"/><path d="M14.47 14.48 20 20"/><path d="M8.12 8.12 12 12"/></svg>`,
};

function _trackToolsHtml(t) {
  // Both tools need an indexed local file — a chart/search hit has none.
  const isLocalFile = !!(t.rel_path || t.library_rel_path);
  const canOptable = isLocalFile && _featureOn("lab_advanced");
  const canSimilar = isLocalFile && _featureOn("lab_advanced");
  if (!canOptable && !canSimilar) return "";

  const tile = (attrs, icon, label) =>
    `<button type="button" class="tdi-tool" ${attrs}>${icon}<span>${escapeHtml(label)}</span></button>`;

  const tools = canSimilar ? SIMILAR_MODES.map(mode => tile(
    `data-similar="${mode}" title="${escapeHtml(L(`lab.vectors.${mode}_desc`))}"`,
    TOOL_ICONS[mode],
    L(`lab.vectors.${mode}`),
  )) : [];
  if (canOptable) tools.push(tile('id="tdiOptableBtn"', TOOL_ICONS.optable, L("lab.optable.send_to")));

  return `
      <div class="tdi-section">
        <div class="tdi-label">${escapeHtml(L("track_details.tools"))}</div>
        <div class="tdi-tools">${tools.join("")}</div>
      </div>`;
}

// Add one track to the Lab operating table and jump there — shared by the track
// context menu and the details modal.
export async function sendTrackToOptable(t) {
  try {
    const core = await import("./lab/optable-host.js");
    if (core.totalSeconds() + (Number(t?.duration) || 0) > core.MAX_TOTAL_SEC) {
      showToast(L("lab.optable.limit").replace("{min}", String(Math.round(core.MAX_TOTAL_SEC / 60))), "warning");
      return;
    }
    core.addClip(t);
    window.location.hash = "#/lab";
    const lab = await import("./lab.js");
    lab.setLabViewRemote("optable");
  } catch (err) {
    showToast(L("search.error", { msg: err.message }), "error");
  }
}

export function openTrackDetailsModal(t, node) {
  document.getElementById("trackDetailsModal")?.remove();

  const modal = document.createElement("div");
  modal.id = "trackDetailsModal";
  modal.className = "modal track-details-modal";

  const title = t.title || t.filename || L("track_details.unknown");
  const coverSrc = node.querySelector(".track-cover img")?.currentSrc
    || node.querySelector(".track-cover img")?.src
    || _resolvedTrackCoverUrl(t)
    || "";
  // A device file has no absolute path to show (the browser hides it): the folder that was
  // picked, then the path inside it.
  const filePath = t.provider === "device"
    ? [t.device_folder_name, t.device_rel_path].filter(Boolean).join("/")
    : (t.library_root_name ? `${t.library_root_name}/${t.rel_path}` : (t.rel_path || ""));

  const sourceUrl = _providerSourceUrl(t);
  let providerLabel = t.provider && t.provider !== "local" ? labelFor(t.provider) : null;
  if (t.provider === "top_charts") {
    let sourceName = L("charts.title") || "Chart";
    if (t.source_id) {
      const prefix = t.source_id.split("_")[0];
      const src = (chartsState.sources || []).find(s => s.slug === prefix || s.id === prefix);
      if (src?.name) {
        sourceName = src.name;
      } else if (prefix && prefix.length > 2) {
        sourceName = prefix.charAt(0).toUpperCase() + prefix.slice(1);
      }
    }
    providerLabel = sourceName;
  }

  const fact = (key, val) => val
    ? `<div class="tdi-fact"><b>${escapeHtml(String(val))}</b><span>${escapeHtml(L(`track_details.${key}`))}</span></div>`
    : "";

  const facts = [
    fact("duration", t.duration ? formatDuration(t.duration) : ""),
    fact("format", t.ext ? t.ext.toUpperCase() : ""),
    fact("bitrate", t.bitrate ? `${t.bitrate}k` : ""),
    fact("size", t.size ? formatBytes(t.size) : ""),
    fact("year", t.year || ""),
  ].join("");

  modal.innerHTML = `
    <div class="modal-backdrop"></div>
    <div class="modal-dialog tdi-dialog" role="dialog" aria-modal="true">
      <button class="tdi-close" type="button" aria-label="${escapeHtml(L("action.close"))}">
        <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>
      </button>

      <div class="tdi-hero">
        ${coverSrc ? `<div class="tdi-hero-bg" style="background-image:url('${escapeHtml(coverSrc)}')"></div>` : ""}
        <div class="tdi-cover">
          ${coverSrc
            ? `<img src="${escapeHtml(coverSrc)}" alt="">`
            : `<svg viewBox="0 0 24 24" width="32" height="32" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>`}
        </div>
        <div class="tdi-hero-info">
          <div class="tdi-title">${escapeHtml(title)}${t.is_18plus ? `<span class="tdi-18plus">18+</span>` : ""}</div>
          ${t.artist ? `<div class="tdi-artist">${escapeHtml(t.artist)}</div>` : ""}
          ${t.album  ? `<div class="tdi-album">${escapeHtml(t.album)}</div>`  : ""}
        </div>
      </div>

      <div class="tdi-body">
      ${facts ? `<div class="tdi-facts">${facts}</div>` : ""}

      <div class="tdi-section">
      <div class="tdi-label">${escapeHtml(L("track_details.storage"))}</div>
      <div class="tdi-storage">
        <div class="tdi-storage-badge is-active">
          ${SYSTEM_ICONS["internal_storage"]}
          <span>${escapeHtml(L("track_details.storage_hdd"))}</span>
        </div>
        ${storages().map((s) => `
        <div class="tdi-storage-badge${storageRefs(t)[s.id] ? " is-active" : ""}" data-storage="${escapeHtml(s.id)}">
          ${s.icon || ""}
          <span>${escapeHtml(storageName(s))}</span>
        </div>`).join("")}
        <div class="tdi-storage-badge" id="tdiCacheBadge">
          ${SYSTEM_ICONS["cache"]}
          <span>${escapeHtml(L("track_details.browser_cache"))}</span>
        </div>
      </div>
      </div>

      ${providerLabel ? `
      <div class="tdi-provider">
        ${PROVIDER_ICONS[t.provider] ? `<span class="tdi-provider-icon">${PROVIDER_ICONS[t.provider]}</span>` : ""}
        <span class="tdi-provider-name">${escapeHtml(providerLabel)}</span>
        ${sourceUrl ? `<a class="tdi-provider-link" href="${escapeHtml(sourceUrl)}" target="_blank" rel="noopener noreferrer"><svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>${escapeHtml(t.source_id || "")}</a>` : ""}
      </div>` : ""}

      ${_featureOn("lab_advanced") ? `
      <div class="tdi-section">
        <div class="tdi-label">${escapeHtml(L("track_details.ai_processing"))}</div>
        <div class="tdi-storage">
          <div id="tdiClapBadge" class="tdi-storage-badge${t.has_embeddings_clap ? " is-active" : ""}">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" style="width: 18px; height: 18px; opacity: ${t.has_embeddings_clap ? 1 : 0.4};"><path d="M12 2v20M17 5v14M22 9v6M7 8v8M2 10v4"/></svg>
            <span>${escapeHtml(L("track_details.ai_clap"))}</span>
          </div>
          <div id="tdiEmbedBadge" class="tdi-storage-badge${t.has_embeddings_embed ? " is-active" : ""}">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" style="width: 18px; height: 18px; opacity: ${t.has_embeddings_embed ? 1 : 0.4};"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>
            <span>${escapeHtml(L("track_details.ai_embed"))}</span>
          </div>
        </div>
      </div>` : ""}

      ${_trackToolsHtml(t)}

      <div class="tdi-section" data-owner-row hidden>
        <div class="tdi-label">${escapeHtml(L("track_details.owner"))}</div>
        <div class="tdi-owner" data-owner-value></div>
      </div>

      ${filePath ? `
      <div class="tdi-section">
        <div class="tdi-label">${escapeHtml(L("track_details.path"))}</div>
        <div class="tdi-path-value">${escapeHtml(filePath)}</div>
      </div>` : ""}
      </div>
    </div>
  `;

  const close = () => modal.remove();
  modal.querySelector(".modal-backdrop").addEventListener("click", close);
  modal.querySelector(".tdi-close").addEventListener("click", close);
  document.body.appendChild(modal);

  modal.querySelectorAll("[data-similar]").forEach((tile) => {
    tile.addEventListener("click", async () => {
      const mode = tile.dataset.similar;
      close();
      try {
        const player = await import("../player.js");
        await player.buildSimilarPlaylist(mode, t);
      } catch (e) {
        showToast(L("search.error", { msg: e.message }), "error");
      }
    });
  });

  modal.querySelector("#tdiOptableBtn")?.addEventListener("click", () => {
    close();
    void sendTrackToOptable(t);
  });

  // Owners are fetched per dialog — see the endpoint comment for why they are
  // not part of the track payload. A scanned file nobody downloaded has none,
  // and the row simply stays hidden.
  if (t.rel_path) {
    api.libTrackOwners(t.rel_path).then((owners) => {
      if (!owners.length || !modal.isConnected) return;
      const row = modal.querySelector("[data-owner-row]");
      const value = modal.querySelector("[data-owner-value]");
      if (!row || !value) return;
      value.textContent = owners
        .map(o => o.is_self ? L("track_details.owner_you") : o.login)
        .join(", ");
      row.hidden = false;
    }).catch(() => {});
  }

  const detailImg = modal.querySelector(".tdi-cover img");
  if (detailImg && _resolvedTrackCoverUrl(t)) {
    setCachedImage(detailImg, _resolvedTrackCoverUrl(t), null, { priority: "high", size: "medium" });
  }

  if (t.rel_path && cacheEnabled()) {
    const cacheKey = t.cache_key || `local:${t.rel_path}`;
    const cacheBadge = modal.querySelector("#tdiCacheBadge");
    cacheHas(cacheKey).then((exists) => {
      if (!modal.isConnected) return;
      if (exists) cacheBadge?.classList.add("is-active");
    });
    if (cacheBadge) {
      cacheBadge.classList.add("is-clickable");
      cacheBadge.addEventListener("click", async () => {
        if (cacheBadge.dataset.loading) return;
        cacheBadge.dataset.loading = "1";
        showToast(L("library.track_caching"));
        try {
          await cachePut(cacheKey, _trackFileUrl(t));
          const coverUrl = _trackCoverUrl(t);
          if (coverUrl) await fetch(coverUrl).catch(() => null);
          cacheBadge.classList.add("is-active");
          showToast(L("library.track_cached"));
        } catch {
          showToast(L("library.track_cache_error"), "error");
        } finally {
          delete cacheBadge.dataset.loading;
        }
      });
    }
  }

  for (const badge of modal.querySelectorAll(".tdi-storage-badge[data-storage]")) {
    const s = storages().find((x) => x.id === badge.dataset.storage);
    if (!s || !t.rel_path || storageRefs(t)[s.id]) continue;
    badge.classList.add("is-clickable");
    badge.addEventListener("click", async () => {
      if (badge.dataset.loading) return;
      badge.dataset.loading = "1";
      try {
        await _storeTrack(t, s.id);
        badge.classList.add("is-active");
        badge.classList.remove("is-clickable");
        showToast(L("library.stored", { name: storageName(s) }));
      } catch {
        showToast(L("library.store_failed", { name: storageName(s) }), "error");
      } finally {
        delete badge.dataset.loading;
      }
    });
  }


  if (t.rel_path) {
    if (_featureOn("lab_advanced")) _wireAiBadges(modal, t);
  }
}

function _setAiBadgeState(badge, active) {
  if (!badge) return;
  badge.classList.toggle("is-active", !!active);
  const svg = badge.querySelector("svg");
  if (svg) svg.style.opacity = active ? "1" : "0.4";
}

async function _wireAiBadges(modal, t) {
  const clapBadge = modal.querySelector("#tdiClapBadge");
  const embedBadge = modal.querySelector("#tdiEmbedBadge");

  // The track object may come from the player, where the embedding flags were
  // dropped by normalizeLocal — ask the server about this exact track instead.
  const relPath = t.library_rel_path || t.rel_path || "";
  let hasClapModel = false;
  let hasEmbedModel = false;
  try {
    const params = new URLSearchParams({ rel_path: relPath });
    if (t.library_root_id) params.set("root_id", String(t.library_root_id));
    const [clapResp, embedResp, statusResp] = await Promise.all([
      fetch("/api/embeddings/audio-model/status"),
      fetch("/api/embeddings/config"),
      relPath ? fetch(`/api/embeddings/track-status?${params}`) : Promise.resolve(null),
    ]);
    if (clapResp.ok) {
      const d = await clapResp.json();
      hasClapModel = d?.ok === true && d?.ready === true;
    }
    if (embedResp.ok) {
      const d = await embedResp.json();
      hasEmbedModel = !!(d?.url && d?.model);
    }
    if (statusResp?.ok && modal.isConnected) {
      const d = await statusResp.json();
      _setAiBadgeState(clapBadge, d?.clap);
      _setAiBadgeState(embedBadge, d?.embed);
    }
  } catch { /* AI not available */ }

  async function _generateEmbedding(badge, source) {
    if (!modal.isConnected || badge.dataset.loading) return;
    badge.dataset.loading = "1";
    badge.classList.add("is-clickable");
    const span = badge.querySelector("span");
    const origText = span?.textContent;
    if (span) span.textContent = "…";
    try {
      const res = await fetchWithCsrf("/api/embeddings/generate-track", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ rel_path: t.rel_path, source }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err?.detail || `HTTP ${res.status}`);
      }
      const data = await res.json().catch(() => ({}));
      badge.classList.add("is-active");
      const svg = badge.querySelector("svg");
      if (svg) svg.style.opacity = "1";
      if (span) span.textContent = origText;
      // Server skips re-embedding when a vector already exists — say so instead
      // of implying fresh work was done.
      if (data?.already) showToast(L("track_details.ai_already"));
      else showToast(source === "clap" ? L("track_details.ai_clap_done") : L("track_details.ai_embed_done"));
    } catch (e) {
      if (span) span.textContent = origText;
      showToast(e.message || L("track_details.ai_failed"), "error");
    } finally {
      delete badge.dataset.loading;
    }
  }

  if (clapBadge && hasClapModel) {
    clapBadge.classList.add("is-clickable");
    clapBadge.addEventListener("click", () => _generateEmbedding(clapBadge, "clap"));
  }

  if (embedBadge && hasEmbedModel) {
    embedBadge.classList.add("is-clickable");
    embedBadge.addEventListener("click", () => _generateEmbedding(embedBadge, "embed"));
  }
}

function _providerSourceUrl(t) {
  const id = t.source_id;
  if (!id) return null;
  if (/^https?:\/\//.test(id)) return id;
  const tpl = providerMeta[t.provider]?.trackUrlTemplate;
  return tpl ? tpl.replace("{id}", id) : null;
}

function _makeDivider() {
  const d = document.createElement("div");
  d.className = "lib-ctx-menu-divider";
  return d;
}


const _SVG_18PLUS = `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="flex-shrink:0; opacity:0.7;"><circle cx="12" cy="12" r="9"/><path d="M9.5 8.75c0-1.1.87-2 1.95-2h1.1c1.08 0 1.95.9 1.95 2 0 .73-.37 1.4-.98 1.76l-1.18.7c-.58.34-.94.96-.94 1.63v.16"/><path d="M12 17h.01"/></svg>`;

function _make18PlusItem(label, onClick) {
  const item = document.createElement("button");
  item.type = "button";
  item.className = "lib-folder-dropdown-item--btn";
  item.style.cssText = "display:flex; align-items:center; gap:8px;";
  item.innerHTML = `${_SVG_18PLUS}<span style="flex:1">${L("player.18plus")}</span><span style="font-size:11px; opacity:0.55;">${label}</span>`;
  item.addEventListener("click", (e) => { e.stopPropagation(); removeCustomDropdown(); onClick(); });
  const div = document.createElement("div");
  div.className = "lib-folder-dropdown-divider";
  return [item, div];
}

function _makeFolderTopItems(t, node) {
  const btn18 = node.querySelector(".lib-18plus");
  if (!btn18 || btn18.hidden || !t.db_id) return [];
  if (authState.user?.role === "children" || !canMarkAdult()) return [];
  return _make18PlusItem(t.is_18plus ? L("track_details.yes") : L("track_details.no"), () => btn18.click());
}

function _makeBatchFolderTopItems(tracks) {
  if (authState.user?.role === "children" || !canMarkAdult()) return [];
  const eligible = tracks.filter((t) => t.rel_path);
  if (!eligible.length) return [];

  const allOn = eligible.every((t) => t.is_18plus);
  const anyOn = eligible.some((t) => t.is_18plus);
  const stateLabel = allOn ? L("track_details.yes") : anyOn ? "±" : L("track_details.no");

  return _make18PlusItem(stateLabel, async () => {
    const newVal = !allOn;
    const ids = eligible.map((t) => t.db_id).filter(Boolean);
    if (!ids.length) return;
    const res = await postJsonSmart("/api/library/18plus/batch", { ids, value: newVal }, { method: "PATCH" });
    if (res.ok) {
      for (const t of eligible) {
        t.is_18plus = newVal;
        for (const btn of document.querySelectorAll(`.track[data-source-id="${cssEscape(t.rel_path)}"] .lib-18plus`)) {
          btn.classList.toggle("is-on", newVal);
        }
      }
      _updateSmartFilterCounts();
      const cur = getCurrentTrack();
      if (cur?.provider === "local") {
        const lt = libState.cache.all?.find(t => t.rel_path === cur.source_id);
        if (lt !== undefined) {
          document.getElementById("player18plus")?.classList.toggle("is-on", !!lt.is_18plus);
        }
      }
    }
  });
}

/** The key of a library row, the same one its track has in the queue. */
const _libKey = (t) => t.cache_key || (t.device_id ? `device:${t.device_id}` : `local:${t.rel_path}`);

/** The real folder on screen, or null in "All tracks", the device folder and a search everywhere. */
function _openedFolder() {
  const id = libState.activeLabel;
  return id === null || isLocalFolder(id) || _searchEverywhereActive() ? null : id;
}

async function _removeFromFolder(tracks) {
  const id = _openedFolder();
  if (id === null) return;
  await changeFolderTracks(id, tracks.map(trackLabelKey).filter((k) => k != null), false, () => renderLibraryList());
}

/** Tracks the list shows now over all its pages. */
function _listedTracks() {
  if (libState.smartFilter !== "folders") return _getFilteredTracks();
  return libState.query ? [] : _buildFolderTree(_getScopedTracks()).get(_folderViewPath)?.tracks || [];
}

function _attachLibrarySelection() {
  const asQueue = (act) => (tracks) => act(tracks.map(normalizeLocal));
  registerSelectable("library", {
    root: _libList,
    section: document.querySelector('[data-view="downloads"]'),
    list: _listedTracks,
    keyOf: _libKey,
    ordered: (picked) => [...picked.values()],
    numbered: true,
    canSelect: () => true,
    actions: () => [
      { label: L("curate.play"), icon: ICONS.play, run: (tracks) => playLocal(tracks[0], tracks, { forcePlay: true }) },
      { label: L("curate.play_next"), icon: ICONS.next, run: asQueue(playTracksNext) },
      { label: L("curate.play_last"), icon: ICONS.last, run: asQueue(playTracksLast) },
      { label: L("curate.to_folder"), icon: ICONS.folder, keep: true, run: (tracks, btn) => openFolderDropdown(btn, tracks, { topItems: _makeBatchFolderTopItems(tracks), query: libState.query }) },
      ...(_openedFolder() === null ? [] : [{ label: L("curate.remove_from_folder"), icon: ICONS.folderOut, danger: true, run: _removeFromFolder }]),
    ],
  });
}

// What can be done to everything the list shows: into a folder, into the playlist.
function _syncBatchButtons(head, tracks) {
  let folderBtn = head.querySelector(".lib-batch-btn");
  let menuBtn = head.querySelector(".lib-batch-menu");
  if (!folderBtn) {
    folderBtn = document.createElement("button");
    folderBtn.className = "btn btn-ghost lib-batch-btn";
    folderBtn.title = L("library.batch_add_title");
    menuBtn = createRowMenuButton(L("playlist.more_actions"));
    menuBtn.classList.add("lib-batch-menu");
    head.append(folderBtn, menuBtn);
  }
  const count = tracks.reduce((n, t) => n + (trackLabelKey(t) != null ? 1 : 0), 0);
  folderBtn.hidden = count === 0;
  folderBtn.replaceChildren(svgNode(ICONS.folder), ` ${L("library.batch_add", { count })}`);
  const chooseFolder = (anchor) => openFolderDropdown(anchor, tracks, {
    topItems: _makeBatchFolderTopItems(tracks),
    query: libState.query,
  });
  folderBtn.onclick = (e) => {
    e.stopPropagation();
    chooseFolder(folderBtn);
  };
  menuBtn.hidden = !tracks.length;
  menuBtn.onclick = (e) => {
    e.stopPropagation();
    openItemsMenu(menuBtn, [
      { heading: L("curate.found", { count: tracks.length }) },
      { label: L("lab.play_all"), icon: ICONS.play, run: () => playLocal(tracks[0], tracks, { forcePlay: true }) },
      { label: L("playlist.play_next"), icon: ICONS.next, run: () => playTracksNext(tracks.map(normalizeLocal)) },
      { label: L("curate.to_playlist_end"), icon: ICONS.last, run: () => playTracksLast(tracks.map(normalizeLocal)) },
      count > 0 && { label: L("curate.to_folder_menu"), icon: ICONS.folder, run: () => chooseFolder(menuBtn) },
      { label: L("curate.select_found"), icon: ICONS.select, run: () => selectTracks("library", tracks) },
    ]);
  };
}

function openMobileTrackActions(anchor, t, node) {
  toggleDropdown(anchor, () => {
    const menu = document.createElement("div");
    menu.className = "lib-ctx-menu";
    menu.append(...menuNodes([
      { label: L("playlist.play_next"), icon: ICONS.next, run: () => playTracksNext([normalizeLocal(t)]) },
      { label: L("curate.to_playlist_end"), icon: ICONS.last, run: () => playTracksLast([normalizeLocal(t)]) },
      { label: L("curate.select"), icon: ICONS.select, run: () => selectTracks("library", [t]) },
      _openedFolder() !== null && { label: L("curate.remove_from_folder_menu"), icon: ICONS.folderOut, run: () => _removeFromFolder([t]) },
    ]), _makeDivider());

    const btnFolder = node.querySelector(".lib-folder-btn");
    if (btnFolder && !btnFolder.hidden) {
      const folderItem = document.createElement("button");
      folderItem.type = "button";
      folderItem.className = "lib-ctx-menu-item";
      folderItem.innerHTML = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="margin-right:8px; opacity:0.8;"><path d="M3 6h14M3 12h9M3 18h7"/><path d="M18 12v6m-3-3h6"/></svg> ${L("action.move_to_folder")}`;
      folderItem.addEventListener("click", (e) => {
        e.stopPropagation();
        removeCustomDropdown();
        openFolderDropdown(anchor, t, { topItems: _makeFolderTopItems(t, node) });
      });
      menu.appendChild(folderItem);
    }

    if (t.rel_path && cacheEnabled()) {
      const cacheKey = _trackCacheKey(t);
      const svgCache = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="margin-right:8px; opacity:0.8;"><path d="M12 2v4m0 12v4M4.93 4.93l2.83 2.83m8.48 8.48l2.83 2.83M2 12h4m12 0h4M4.93 19.07l2.83-2.83m8.48-8.48l2.83-2.83"/></svg>`;
      const svgRefresh = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="margin-right:8px; opacity:0.8;"><path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/></svg>`;
      const cacheItem = document.createElement("button");
      cacheItem.type = "button";
      cacheItem.className = "lib-ctx-menu-item";
      cacheItem.innerHTML = `${svgCache} ${L("library.cache_tracks")}`;
      cacheHas(cacheKey).then((already) => {
        if (already) cacheItem.innerHTML = `${svgRefresh} ${L("library.cache_refresh")}`;
      });
      cacheItem.addEventListener("click", async (e) => {
        e.stopPropagation();
        removeCustomDropdown();
        showToast(L("library.track_caching"));
        try {
          const ok = await cachePut(cacheKey, _trackFileUrl(t));
          const coverUrl = _trackCoverUrl(t);
          if (ok && coverUrl) await fetch(coverUrl).catch(() => null);
          // cachePut dispatched sf:cache_updated; wait for the key set refresh
          // so the indicator below sees the new key
          await refreshPlaybackAvailability();
          await _updateCacheIndicator(node, t.rel_path);
          if (ok) showToast(L("library.track_cached"));
          else showToast(L("library.track_cache_error"), "error");
        } catch {
          showToast(L("library.track_cache_error"), "error");
        }
      });
      menu.appendChild(cacheItem);
    }

    for (const s of t.rel_path ? storages() : []) {
      if (storageRefs(t)[s.id]) continue;
      const item = document.createElement("button");
      item.type = "button";
      item.className = "lib-ctx-menu-item";
      item.innerHTML = `<span style="display:inline-flex; width:16px; height:16px; margin-right:8px; opacity:0.8;">${s.icon || ""}</span>`;
      item.append(s.label());
      item.addEventListener("click", async (e) => {
        e.stopPropagation();
        removeCustomDropdown();
        item.disabled = true;
        item.textContent = L("library.storing");
        try {
          await _storeTrack(t, s.id);
          _updateStorageIndicators(node, t);
          showToast(L("library.stored", { name: storageName(s) }));
        } catch {
          showToast(L("library.store_failed", { name: storageName(s) }), "error");
        }
      });
      menu.appendChild(item);
    }

    const dlLink = node.querySelector(".lib-download-link");
    if (dlLink?.href) {
      const downloadItem = document.createElement("a");
      downloadItem.className = "lib-ctx-menu-item";
      downloadItem.href = dlLink.href;
      downloadItem.setAttribute("download", t.filename || "");
      downloadItem.innerHTML = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="margin-right:8px; opacity:0.8;"><path d="M12 3v12m0 0 4-4m-4 4-4-4M5 21h14"/></svg> ${L("action.download")}`;
      downloadItem.addEventListener("click", (e) => e.stopPropagation());
      menu.appendChild(downloadItem);
    }

    if (_featureOn("lab_advanced")) {
      const opItem = document.createElement("button");
      opItem.type = "button";
      opItem.className = "lib-ctx-menu-item";
      opItem.innerHTML = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="margin-right:8px; opacity:0.8;"><circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M20 4 8.12 15.88"/><path d="M14.47 14.48 20 20"/><path d="M8.12 8.12 12 12"/></svg> ${L("lab.optable.send_to")}`;
      opItem.addEventListener("click", async (e) => {
        e.stopPropagation();
        removeCustomDropdown();
        await sendTrackToOptable(t);
      });
      menu.appendChild(opItem);
    }

    if ((window.SF_EDITION?.features?.sharing) !== false || isDemo()) {
      const shareItem = document.createElement("button");
      shareItem.type = "button";
      shareItem.className = "lib-ctx-menu-item" + (isDemo() ? " demo-locked" : "");
      shareItem.innerHTML = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="margin-right:8px; opacity:0.8;"><circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><line x1="8.59" y1="13.51" x2="15.42" y2="17.49"/><line x1="15.41" y1="6.51" x2="8.59" y2="10.49"/></svg> ${L("share.menu_item") || "Share"}`;
      shareItem.addEventListener("click", (e) => {
        e.stopPropagation();
        removeCustomDropdown();
        import("./share-modal.js").then((m) => m.openShareModal({ tracks: [t] }));
      });
      menu.appendChild(shareItem);
    }

    menu.appendChild(_makeDivider());

    const _btnFind = node.querySelector(".lib-find");
    // Search actions require an installed search provider — omit them entirely otherwise.
    const _hasSearchItems = canSearch() && (t.artist || t.title || t.album || (_btnFind && !_btnFind.hidden));
    if (_hasSearchItems) {
      const searchGroupBtn = document.createElement("button");
      searchGroupBtn.type = "button";
      searchGroupBtn.className = "lib-ctx-menu-item";
      searchGroupBtn.innerHTML = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="margin-right:8px; opacity:0.8;"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg><span style="flex:1">${L("action.search")}</span><svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lib-ctx-submenu-arrow" style="opacity:0.5; transition:transform .15s;"><path d="m9 18 6-6-6-6"/></svg>`;
      const subItems = document.createElement("div");
      subItems.hidden = true;

      if (t.artist) {
        const i = document.createElement("button");
        i.type = "button";
        i.className = "lib-ctx-menu-item lib-ctx-menu-item--sub";
        i.innerHTML = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="margin-right:8px; opacity:0.8;"><circle cx="12" cy="8" r="4"/><path d="M4 20c0-4 3.6-7 8-7s8 3 8 7"/></svg> ${L("player.search_artist")}`;
        i.addEventListener("click", (e) => { e.stopPropagation(); removeCustomDropdown(); _triggerSearch(t.artist); });
        subItems.appendChild(i);
      }
      if (t.title) {
        const i = document.createElement("button");
        i.type = "button";
        i.className = "lib-ctx-menu-item lib-ctx-menu-item--sub";
        i.innerHTML = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="margin-right:8px; opacity:0.8;"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg> ${L("player.search_title")}`;
        i.addEventListener("click", (e) => { e.stopPropagation(); removeCustomDropdown(); _triggerSearch(t.title); });
        subItems.appendChild(i);
      }
      if (t.album) {
        const i = document.createElement("button");
        i.type = "button";
        i.className = "lib-ctx-menu-item lib-ctx-menu-item--sub";
        i.innerHTML = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="margin-right:8px; opacity:0.8;"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="3"/></svg> ${L("player.search_album")}`;
        i.addEventListener("click", (e) => { e.stopPropagation(); removeCustomDropdown(); _triggerSearch(t.album); });
        subItems.appendChild(i);
      }
      if (_btnFind && !_btnFind.hidden) {
        const i = document.createElement("button");
        i.type = "button";
        i.className = "lib-ctx-menu-item lib-ctx-menu-item--sub";
        i.innerHTML = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="margin-right:8px; opacity:0.8;"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg> ${L("action.find_again")}`;
        i.addEventListener("click", (e) => { e.stopPropagation(); removeCustomDropdown(); _btnFind.click(); });
        subItems.appendChild(i);
      }

      searchGroupBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        subItems.hidden = !subItems.hidden;
        const arrow = searchGroupBtn.querySelector(".lib-ctx-submenu-arrow");
        if (arrow) arrow.style.transform = subItems.hidden ? "" : "rotate(90deg)";
      });
      menu.appendChild(searchGroupBtn);
      menu.appendChild(subItems);
    }

    if (t.rel_path && t.source_kind !== "local_root") {
      menu.appendChild(_makeDivider());
      const deleteItem = document.createElement("button");
      deleteItem.type = "button";
      deleteItem.className = "lib-ctx-menu-item danger";
      deleteItem.innerHTML = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="margin-right:8px; opacity:0.8;"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4h6v2"/></svg> ${L("action.delete")}`;
      deleteItem.addEventListener("click", (e) => { e.stopPropagation(); removeCustomDropdown(); _confirmLibraryDelete(t); });
      menu.appendChild(deleteItem);
    }

    menu.appendChild(_makeDivider());

    const detailsItem = document.createElement("button");
    detailsItem.type = "button";
    detailsItem.className = "lib-ctx-menu-item";
    detailsItem.innerHTML = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="margin-right:8px; opacity:0.8;"><circle cx="12" cy="12" r="9"/><path d="M12 11v5"/><path d="M12 8h.01"/></svg> ${L("track_details.menu")}`;
    detailsItem.addEventListener("click", (e) => { e.stopPropagation(); removeCustomDropdown(); openTrackDetailsModal(t, node); });
    menu.appendChild(detailsItem);


    return menu;
  });
}

const createMobileTrackMenuButton = () => createRowMenuButton(L("playlist.more_actions"));
let _libList, _libSubtitle, _libCountAll, _libCountBadge, _libPagination;
let _libRootsPanel, _libRootsSummary, _libRootsList, _libRootAddRow;
let _libraryCacheWarmupRun = 0;
let _librarySearchIndexRun = 0;
let _libraryRootBusyToast = null;
let _libraryDelegatedClicksBound = false;
const _libraryTrackRows = new WeakMap();

// The snapshot key is per user; the device's last user is known locally, so the
// read waits for /auth/me only after a fresh login (a round trip on a slow link).
async function _awaitSnapshotUser() {
  if (window._mePromise && !window._me?.id && !trustedUserId()) {
    await window._mePromise.catch(() => null);
  }
}

async function _readLibrarySnapshotTracks() {
  try {
    await _awaitSnapshotUser();
    const snapshot = await getLibrarySnapshot();
    const tracks = snapshot ? await readLibraryTracks(snapshot) : null;
    Track.hydrateAll(tracks);
    return { snapshot, tracks };
  } catch { return null; }
}

async function _readLibrarySnapshotMeta() {
  try {
    await _awaitSnapshotUser();
    return await getLibrarySnapshot();
  } catch { return null; }
}

async function _readSnapshotTracks(snapshot) {
  const tracks = await readLibraryTracks(snapshot).catch(() => null);
  if (Array.isArray(tracks)) Track.hydrateAll(tracks);
  return tracks;
}

let _earlyIdbPromise = null;

function _getEarlyIdbPromise() {
  if (!_earlyIdbPromise) _earlyIdbPromise = _readLibrarySnapshotTracks();
  return _earlyIdbPromise;
}
// 4 leaves headroom under the browser's ~6 conns/host cap so the
// health probe and playback don't starve during bulk caching.
const CACHE_WARMUP_CONCURRENCY = 4;

// A cached track keeps its waveform beside it, so the shape is drawn offline
// even if the track was never played. Skipped entirely when neither the seek
// bar nor the visualizer wants a wave: then nothing is fetched or stored.
function _waveWanted() {
  return Settings.get("sf_waveform", true) !== false
    || Settings.get("sf_visualizer_style") === "waveform-visualizer";
}

function _cacheWaveform(track) {
  if (!_waveWanted()) return;
  import("../player/waveform-store.js")
    .then((store) => store.fetchAndStore(track))
    .catch(() => null);
}
const LIB_SEARCH_DEBOUNCE_MS = 420;
const LIB_BACKGROUND_RENDER_DELAY_MS = 520;
let _librarySearchDebounce = null;
let _libraryDeferredRenderTimer = null;

function _renderLibraryListWhenSettled() {
  const input = document.querySelector("#libSearchInput");
  const isTypingSearch = input && document.activeElement === input;
  clearTimeout(_libraryDeferredRenderTimer);
  if (!isTypingSearch) {
    renderLibraryList();
    return;
  }
  _libraryDeferredRenderTimer = setTimeout(() => {
    renderLibraryList();
  }, LIB_BACKGROUND_RENDER_DELAY_MS);
}

// Server /delta tombstones: tracks removed from the index (moved/deleted on
// disk, UI-deleted). Keyed by root_id + rel_path so a same-named file in
// another root is never dropped by mistake.
function _deltaDeletedSet(delta) {
  return new Set((delta.deleted || []).map((d) => `${d.root_id}:${d.rel_path}`));
}

function _trackRootKey(t) {
  return `${t.library_root_id}:${t.library_rel_path || t.rel_path}`;
}

// The snapshot was built under the dedup flags in its key; a delta against a
// base deduped differently would keep or miss copies, so that needs a full sync.
function _deltaBaseMatches(snapshot) {
  return String(snapshot?.version || "").endsWith(_dedupKeySuffix());
}

const DELTA_INSERT_MAX = 64;

function _sortedIndex(list, t) {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (_compareLibraryTrackOrder(list[mid], t) <= 0) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

// Delta applied without a resort: one filter pass, new rows inserted where
// they belong. null = the result disagrees with the server's count, full sync.
function _mergeLibraryDelta(base, delta) {
  const hiddenSet = new Set(delta.hidden_paths || []);
  const deletedSet = _deltaDeletedSet(delta);
  const fresh = (delta.new_tracks || []).map(Track.fromFull);
  const freshKeys = new Set(fresh.map(_trackRootKey));
  let out = base.filter((t) => {
    if (hiddenSet.has(t.rel_path)) return false;
    if (!deletedSet.size && !freshKeys.size) return true;
    const key = _trackRootKey(t);
    return !deletedSet.has(key) && !freshKeys.has(key);
  });
  if (fresh.length > DELTA_INSERT_MAX) {
    out = out.concat(fresh);
    out.sort(_compareLibraryTrackOrder);
  } else {
    for (const t of fresh) out.splice(_sortedIndex(out, t), 0, t);
  }
  if (Number.isInteger(delta.expected_count) && out.length !== delta.expected_count) {
    console.warn(`[Library] delta merge count ${out.length} != server ${delta.expected_count}, full sync`);
    return null;
  }
  return out;
}

// Server-side dedup is per-flag-combo: fold the two toggles into the snapshot key
// so toggling forces a fresh (deduped) fetch and each combo caches separately.
function _dedupActive() {
  return Settings.get("sf_lib_dedup_hash") === true || Settings.get("sf_lib_dedup_meta") === true;
}

function _dedupKeySuffix() {
  const h = Settings.get("sf_lib_dedup_hash") === true ? 1 : 0;
  const m = Settings.get("sf_lib_dedup_meta") === true ? 1 : 0;
  return `:dh${h}dm${m}`;
}

function _libraryRevisionKey(versionPayload) {
  if (!versionPayload || typeof versionPayload !== "object") return "";
  const base = String(versionPayload.revision || versionPayload.library_revision || versionPayload.version || "");
  const uid = authState.user?.id ?? trustedUserId() ?? "";
  return (uid ? `${base}:u${uid}` : base) + _dedupKeySuffix();
}

function _libraryCountFromVersion(versionPayload) {
  if (!versionPayload || typeof versionPayload !== "object") return 0;
  const rootsEnabled = Number(versionPayload.roots_count || 0) > 0;
  const count = rootsEnabled
    ? Math.max(Number(versionPayload.roots_track_count || 0), Number(versionPayload.root_tracks_count || 0))
    : Number(versionPayload.downloads_count || 0);
  const hidden = Math.max(0, Number(versionPayload.hidden_count || 0));
  return Math.max(0, count - hidden);
}

// Device tracks (PWA local folders) live outside the server snapshot on
// purpose: mixing them into libState.cache.all would save them into the
// library snapshot and poison the delta sync.
let _deviceTracks = [];

export function getDeviceTracks() {
  return _deviceTracks;
}

let _deviceTracksJob = null;
let _deviceTracksAgain = false;
let _deviceTracksDirty = false;

function _libraryViewVisible() {
  const view = document.querySelector('[data-view="downloads"]');
  return !!view && !view.hidden;
}

// The list is redrawn for device rows only when their content changed: a scan, the
// tag pass and the duration backfill each ask for a refresh and mostly get the same rows.
let _deviceTracksSig = "";
let _deviceGen = 0;
let _renderedDeviceGen = -1;

function _hashRows(rows) {
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  const mix = (s) => {
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 2654435761);
      h2 = Math.imul(h2 ^ c, 1597334677);
    }
  };
  for (const t of rows) mix(`${t.device_id}|${t.title}|${t.artist}|${t.album}|${t.year}|${t.duration}|${t.size}|${t.cover_url}\n`);
  return `${rows.length}:${(h1 >>> 0).toString(36)}${(h2 >>> 0).toString(36)}`;
}

function _setDeviceTracks(next) {
  const sig = _hashRows(next);
  if (sig === _deviceTracksSig) return;
  _deviceTracks = next;
  _deviceTracksSig = sig;
  _deviceGen++;
}

// One owner per operation: a scan and its duration backfill both fire
// sf:localfs-changed, and two concurrent reads would race to assign the array.
export function refreshDeviceTracks({ render = true, force = false } = {}) {
  // Rereading every stored row and rebuilding the merged list is not free: with
  // a few thousand device tracks it is a visible freeze, and the background tag
  // pass asks for it every few seconds. Off-screen it is deferred until the
  // library is actually looked at.
  if (!force && !_libraryViewVisible()) {
    _deviceTracksDirty = true;
    return Promise.resolve(_deviceTracks);
  }
  _deviceTracksDirty = false;
  if (_deviceTracksJob) {
    _deviceTracksAgain = true;
    return _deviceTracksJob;
  }
  _deviceTracksJob = (async () => {
    try {
      do {
        _deviceTracksAgain = false;
        const mod = await import("./local-fs/adapter.js");
        _setDeviceTracks(await mod.loadDeviceTracks());
      } while (_deviceTracksAgain);
    } catch (err) {
      _setDeviceTracks([]);
      console.warn("[Library] device tracks unavailable:", err);
    } finally {
      _deviceTracksJob = null;
    }
    if (render && _renderedDeviceGen !== _deviceGen) {
      const view = document.querySelector('[data-view="downloads"]');
      if (view && !view.hidden) renderLibraryList();
    }
    return _deviceTracks;
  })();
  return _deviceTracksJob;
}

function _knownLibraryTotal(fallback = 0) {
  const known = Number(libState.knownTotal || 0);
  return (known > 0 ? known : fallback) + _deviceTracks.length;
}

// Last known "All tracks" count, shown at startup instead of 0 until the library loads.
const LIB_COUNT_KEY = "__sf_lib_count";
function _setLibCountAll(n) {
  // 0 while the library is still loading means "not known yet", not "empty".
  if (Number(n) === 0 && (_libLoading || !_libSettled)) return;
  // Hidden playlists are known only with the labels and the whole list loaded.
  if (libState.excludedLabelIds.size > 0) {
    if (!_libSettled || libState.isPartial) return;
    n = _getScopedTracks({ label: null, everywhere: false }).length;
  }
  const text = String(n);
  if (_libCountAll) _libCountAll.textContent = text;
  if (Number(n) > 0) { try { localStorage.setItem(LIB_COUNT_KEY, text); } catch {} }
}
try {
  const saved = localStorage.getItem(LIB_COUNT_KEY);
  const el = document.getElementById("libCountAll");
  if (saved && el && el.textContent === "0") el.textContent = saved;
} catch {}

function initDOM() {
  if (_libList) return;
  _libList = document.querySelector("#libList");
  _libSubtitle = document.querySelector("#libSubtitle");
  _libCountAll = document.querySelector("#libCountAll");
  _libCountBadge = document.querySelector("#libCount");
  _libPagination = document.querySelector("#libPagination");
  _libRootsPanel = document.querySelector("#libRootsPanel");
  _libRootsSummary = document.querySelector("#libRootsSummary");
  _libRootsList = document.querySelector("#libRootsList");
  _libRootAddRow = document.querySelector("#libRootAddRow");
}

function bindLibraryDelegatedClicks() {
  initDOM();
  if (!_libList || _libraryDelegatedClicksBound) return;
  _libraryDelegatedClicksBound = true;
  _libList.addEventListener("click", handleLibraryDelegatedClick);
}

function _libraryRowFromTarget(target) {
  const row = target?.closest?.(".track");
  if (!row || !_libList?.contains(row)) return null;
  return row;
}

function _libraryRowData(row) {
  return row ? _libraryTrackRows.get(row) : null;
}

function _triggerSearch(query, providers = null) {
  if (!query) return;
  window.location.hash = "#/search";
  const inp = document.querySelector("#searchInput");
  if (inp) inp.value = query;
  window.dispatchEvent(new CustomEvent("player:search", { detail: { query, providers } }));
}

async function _refreshTrackCover(t, btn) {
  btn.style.opacity = "0.5";
  btn.style.pointerEvents = "none";
  try {
    const res = await fetchWithCsrf("/api/library/refresh-cover", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: t.rel_path }),
    });
    if (res.ok) {
      t.has_cover = true;
      await refreshLibrary();
    } else {
      _triggerLibrarySearch(t);
    }
  } catch {
    _triggerLibrarySearch(t);
  } finally {
    btn.style.opacity = "";
    btn.style.pointerEvents = "";
  }
}

function _triggerLibrarySearch(t) {
  const sourceUrl = _providerSourceUrl(t);
  const providers = t.provider && t.provider !== "local" ? [t.provider] : null;
  if (sourceUrl) {
    _triggerSearch(sourceUrl, providers);
  } else {
    _triggerSearch([t.artist, t.title || t.filename].filter(Boolean).join(" ").trim(), providers);
  }
}

// Drop the row from the visible list right away, restore it if the call fails.
function _optimisticRemove(t) {
  const snapshot = libState.cache.all ? [...libState.cache.all] : null;
  if (libState.cache.all) {
    libState.cache.all = libState.cache.all.filter(x => x.rel_path !== t.rel_path);
    libState.knownTotal = libState.cache.all.length;
    _rebuildDownloadedMap();
    renderLibraryList();
  }
  return () => {
    if (!snapshot) return;
    libState.cache.all = snapshot;
    libState.knownTotal = libState.cache.all.length;
    _rebuildDownloadedMap();
    renderLibraryList();
  };
}

async function _runLibraryRemoval(t, fn) {
  const revert = _optimisticRemove(t);
  try {
    await fn();
    await refreshLibrary();
  } catch (err) {
    revert();
    alert(`${L("search.error", { msg: err.message })}`);
  }
}

// Ownership decides what the dialog offers, so it is resolved before opening it
// — no delete attempt that comes back as a conflict and stacks a second dialog.
async function _confirmLibraryDelete(t) {
  const rootId = t.library_root_id ?? null;
  const label = `${t.artist ? t.artist + " — " : ""}${t.title || t.filename}`;
  const owners = t.rel_path ? await api.libTrackOwners(t.rel_path).catch(() => []) : [];
  const foreign = owners.length > 0 && !owners.some(o => o.is_self);
  const isAdmin = authState.user?.role === "admin" || authState.user?.is_admin === true;

  const hide = () => _runLibraryRemoval(t, () => api.libHide(t.rel_path, rootId));

  if (!foreign) {
    confirmAction({
      title: L("library.delete_confirm_title"),
      text: label,
      okText: L("action.delete"),
      onOk: () => _runLibraryRemoval(t, () => api.libDelete(t.rel_path, false, rootId)),
    });
    return;
  }

  const who = owners.map(o => o.login).join(", ");

  // Someone else's download. A non-admin cannot delete it at all — the server
  // would silently turn that into a hide, so offer the honest wording instead.
  if (!isAdmin) {
    confirmAction({
      title: L("library.hide_confirm_title"),
      text: `${label}\n${L("library.owned_by", { users: who })}`,
      okText: L("library.delete_hide"),
      okClass: "btn-primary",
      onOk: hide,
    });
    return;
  }

  // Admin: delete takes the file away from its owner, so say so and keep the
  // harmless option one click away. force=true — the conflict is already known.
  confirmAction({
    title: L("library.delete_confirm_title"),
    text: `${label}\n${L("library.owned_by", { users: who })}`,
    okText: L("library.delete_force"),
    altText: L("library.delete_hide"),
    onAlt: hide,
    onOk: () => _runLibraryRemoval(t, () => api.libDelete(t.rel_path, true, rootId)),
  });
}

async function _toggleLibraryAdultFlag(t, btn18) {
  if (!btn18 || btn18.hidden) return;
  if (!authState.user || authState.user.role === "children" || !canMarkAdult()) return;
  if (!t.db_id) return;
  if (btn18.style.opacity === "0.5") return;

  const newVal = !t.is_18plus;
  btn18.style.opacity = "0.5";

  try {
    const res = await fetchWithCsrf("/api/library/18plus", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: t.db_id, value: newVal }),
    });
    if (res.ok) {
      t.is_18plus = newVal;
      for (const otherBtn of document.querySelectorAll(
        `.track[data-source-id="${cssEscape(t.rel_path)}"] .lib-18plus`
      )) {
        otherBtn.classList.toggle("is-on", newVal);
      }
      const cur = getCurrentTrack();
      if (cur?.provider === "local" && cur?.source_id === t.rel_path) {
        document.getElementById("player18plus")?.classList.toggle("is-on", newVal);
      }
    } else {
      const err = await res.json();
      console.warn("lib-18plus toggle failed:", err);
    }
  } catch (err) {
    console.error("lib-18plus error:", err);
  } finally {
    btn18.style.opacity = "";
  }
}

function handleLibraryDelegatedClick(e) {
  if (e.defaultPrevented) return; // the tap picked the row or put it into a folder
  const target = e.target;
  if (target.closest?.(".lib-download-link")) {
    e.stopPropagation();
    return;
  }

  const row = _libraryRowFromTarget(target);
  if (!row) return;
  const data = _libraryRowData(row);
  if (!data?.track) return;
  const { track: t } = data;

  const mobileBtn = target.closest?.(".track-mobile-menu-btn");
  if (mobileBtn) {
    e.stopPropagation();
    if (!openPickMenu(row, () => mobileBtn)) openMobileTrackActions(mobileBtn, t, row);
    return;
  }

  const playTrigger = target.closest?.('[data-action="play"]');
  if (playTrigger) {
    if (!target.closest?.(".track-cover") && !titleTapPlays()) return;
    e.stopPropagation();
    // Rebuild from live cache, not the row's snapshot closure
    // (data.queueList), which can predate a background sync while this
    // row's view was hidden.
    const freshQueueList = _getFilteredTracks();
    tracePlayback("click.library.track", {
      track: trackRef(t),
      target: playTrigger.className || playTrigger.dataset?.action || "",
      queueLen: freshQueueList.length,
    });
    playLocal(t, freshQueueList);
    return;
  }

  const btnFind = target.closest?.(".lib-find");
  if (btnFind && !btnFind.hidden) {
    e.stopPropagation();
    _triggerLibrarySearch(t);
    return;
  }

  const btnDel = target.closest?.(".lib-delete");
  if (btnDel && !btnDel.hidden) {
    e.stopPropagation();
    _confirmLibraryDelete(t);
    return;
  }

  const btn18 = target.closest?.(".lib-18plus");
  if (btn18 && !btn18.hidden) {
    e.stopPropagation();
    void _toggleLibraryAdultFlag(t, btn18);
    return;
  }

  const btnFolder = target.closest?.(".lib-folder-btn");
  if (btnFolder && !btnFolder.hidden) {
    e.stopPropagation();
    openFolderDropdown(btnFolder, t, { topItems: _makeFolderTopItems(t, row) });
  }
}

export function updateLibBadge(n) {
  initDOM();
  if (_libCountBadge) _libCountBadge.textContent = n > 0 ? String(n) : "";
  if (n > 0) try { localStorage.setItem("sf_lib_badge", String(n)); } catch {}
}

export function _dlKey(artist, title) {
  const a = (artist || "").toLowerCase().trim().replace(/\s+/g, " ");
  const t = (title  || "").toLowerCase().trim().replace(/\s+/g, " ");
  return `${a}:${t}`;
}

function _trackFileUrl(t) {
  if (!t) return "";
  const src = resolveLocalSrc(t);
  return src || (t.rel_path ? localFileUrl(t.rel_path) : "");
}

function _trackCacheKey(t) {
  return t?.cache_key || (t?.rel_path ? `local:${t.rel_path}` : "");
}

function _isOwnTracksOnly() {
  return Settings.get(OWN_TRACKS_ONLY_KEY, false) === true;
}

// Opt-in: while a query is typed, drop the folder tab and the hidden-folder set.
// Client scoping only — 18+ and per-role visibility stay server-side.
function _searchEverywhereActive() {
  return !!libState.query && Settings.get(SEARCH_EVERYWHERE_KEY, false) === true;
}

function _syncSearchEverywhereToggle() {
  const btn = document.getElementById("libSearchEverywhere");
  if (!btn) return;
  const on = Settings.get(SEARCH_EVERYWHERE_KEY, false) === true;
  btn.classList.toggle("is-on", on);
  btn.setAttribute("aria-pressed", String(on));
}

function _isTrackOwnedByCurrentUser(track) {
  if (track.provider === "device") return true;
  const userId = authState.user?.id ?? window._me?.id ?? trustedUserId();
  if (!userId) return false;
  const normalizedUserId = Number(userId);
  if (Array.isArray(track.user_ids)) {
    return track.user_ids.some((id) => Number(id) === normalizedUserId);
  }
  return track.user_id !== null && track.user_id !== undefined && Number(track.user_id) === normalizedUserId;
}

function _updateOwnTracksButton(btn) {
  if (!btn) return;
  const active = _isOwnTracksOnly();
  btn.classList.toggle("is-active", active);
  btn.setAttribute("aria-pressed", active ? "true" : "false");
  btn.textContent = L("library.own_tracks_only");
}

export function warmTracksCache(tracks) {
  // Device tracks have no rel_path by design; say it out loud — their bytes
  // are on the device already and a second copy here is waste.
  const localTracks = (tracks || []).filter((t) => t?.rel_path && t.provider !== "device");
  if (!localTracks.length) {
    window.dispatchEvent(new CustomEvent('sf:cache_warmup_progress', { detail: { done: 0, total: 0, cancelled: true } }));
    return;
  }

  const run = ++_libraryCacheWarmupRun;
  const total = localTracks.length;
  const sessionStartTime = Date.now();

  const start = async (attempt = 0) => {
    if (run !== _libraryCacheWarmupRun) return;
    if (!cacheEnabled()) {
      if (attempt < 20) {
        setTimeout(() => start(attempt + 1), 250);
      } else {
        window.dispatchEvent(new CustomEvent('sf:cache_warmup_progress', { detail: { done: 0, total, cancelled: true } }));
      }
      return;
    }

    let done = 0;
    const cachedKeys = await getCachedKeys();
    const pendingTracks = localTracks.filter((t) => !cachedKeys.has(_trackCacheKey(t)));
    done = localTracks.length - pendingTracks.length;
    if (done > 0) {
      window.dispatchEvent(new CustomEvent('sf:cache_warmup_progress', { detail: { done, total, cancelled: false } }));
    }

    let nextIndex = 0;
    const worker = async () => {
      if (run !== _libraryCacheWarmupRun) {
        return;
      }

      while (run === _libraryCacheWarmupRun) {
        const i = nextIndex++;
        if (i >= pendingTracks.length) return;

        const key = _trackCacheKey(pendingTracks[i]);
        // Cache the audio first
        try {
          // Evict old cache (from past sessions), protect what was added this session
          let success = await cachePut(key, _trackFileUrl(pendingTracks[i]), {
            evict: true,
            excludeLruMin: sessionStartTime,
            priority: "low",
          });

          if (success === null) {
            // Real quota exhaustion — no point caching more tracks
            console.warn("[Cache] Storage limit reached for current session, stopping.");
            _libraryCacheWarmupRun++;
            showToast(L("library.cache_limit_reached"), "warning", 5000);
            return;
          }

          if (success) {
            done++;
            const coverUrl = _trackCoverUrl(pendingTracks[i]);
            if (coverUrl) fetch(coverUrl, { priority: "low" }).catch(() => null);
            _cacheWaveform(pendingTracks[i]);
          }
        } catch (e) {
          console.warn("[Cache] Failed to cache track:", key, e);
        }
        window.dispatchEvent(new CustomEvent('sf:cache_warmup_progress', { detail: { done, total, cancelled: run !== _libraryCacheWarmupRun } }));
      }
    };


    const workers = Array.from(
      { length: Math.min(CACHE_WARMUP_CONCURRENCY, pendingTracks.length) },
      () => worker()
    );
    await Promise.all(workers);

    if (run !== _libraryCacheWarmupRun) {
      window.dispatchEvent(new CustomEvent('sf:cache_warmup_progress', { detail: { done, total, cancelled: true } }));
    }
  };

  window.dispatchEvent(new CustomEvent('sf:cache_warmup_progress', { detail: { done: 0, total, cancelled: false } }));
  setTimeout(() => start(), 0);
}

/** Asks how many of these tracks to cache (count and size shown) before caching any. */
export function confirmTracksCache(tracks, scope = "") {
  // Only what warmTracksCache will store, so the count and size are honest.
  tracks = (tracks || []).filter((t) => t?.rel_path && t.provider !== "device");
  if (!tracks.length) return;
  if (!cacheEnabled()) {
    showToast(L("playlist.cache_disabled"), "error");
    return;
  }
  const title = L("library.cache_modal_title");
  showCacheModal({
    title: scope ? `${title}: ${scope}` : title,
    hint: L("library.cache_modal_hint"),
    tracks,
    limitAllText: L("library.cache_limit_all"),
    onConfirm: (count) => warmTracksCache(tracks.slice(0, count)),
  });
}

export function warmLibraryCache() {
  const tracks = libState.cache.all || [];
  if (!tracks.length) return;

  if (!cacheEnabled()) {
    showToast(L("playlist.cache_disabled"), "error");
    return;
  }

  showCacheModal({
    title: L("library.cache_modal_title"),
    hint: L("library.cache_modal_hint"),
    tracks,
    limitAllText: L("library.cache_limit_all"),
    onConfirm: (count) => {
      const tracksToCache = tracks.slice(0, count);
      warmTracksCache(tracksToCache);
    }
  });
}

export function cancelLibraryCache() {
  _libraryCacheWarmupRun++;
  window.dispatchEvent(new CustomEvent('sf:cache_warmup_progress', { detail: { done: 0, total: 0, cancelled: true } }));
}

window.addEventListener("sf:track_cache_cleared", cancelLibraryCache);

export function _applyDownloadedState(node) {
  if (node.closest("#playlistContent, #libList")) return;

  const key = _dlKey(node.dataset.dlArtist, node.dataset.dlTitle);
  const entry = (key && key !== ":") ? libState.downloadedMap.get(key) : null;

  if (entry) {
    for (const btn of node.querySelectorAll(".btn-download")) {
      const fmt = btn.dataset.fmt;
      const relPath = entry[fmt];
      if (relPath === null || relPath === undefined) continue;
      if (btn.dataset.state === "queued" || btn.dataset.state === "downloading") continue;
      btn.dataset.state = "done";
      btn.dataset.filePath = relPath;
      setBtnLabel(btn, "✓");
      setBtnProgress(btn, 1);
    }
  }

  // Always update the indicators (even non-downloaded tracks can be cached)
  _updateStorageIndicators(node, entry ? entry.libTrack : null);
}

export function _applyDownloadedStates() {
  for (const node of document.querySelectorAll(".track[data-dl-title]")) {
    _applyDownloadedState(node);
  }
}

export function _rebuildDownloadedMap() {
  libState.downloadedMap.clear();
  for (const t of libState.cache.all) {
    if (t.source_kind === "local_root") continue;
    const key = _dlKey(t.artist, t.title);
    if (!key || key === ":") continue;
    const entry = libState.downloadedMap.get(key) || { mp3: null, libTrack: t };
    if (t.ext) entry[t.ext] = t.rel_path || "";
    entry.libTrack = t;
    libState.downloadedMap.set(key, entry);
  }
  _applyDownloadedStates();
}

// Finished downloads resync the library while music plays: a burst of them
// becomes one refresh in an idle slot, and a task that lands
// during a running refresh gets its own pass after it instead of joining it.
const TASK_REFRESH_DEBOUNCE_MS = 300;
// A bulk run finishes a track every few seconds; the list follows at this pace.
const TASK_REFRESH_GAP_MS = 5000;
let _lastTaskRefreshAt = -TASK_REFRESH_GAP_MS;
let _taskRefreshTimer = 0;

function _scheduleTaskRefresh() {
  clearTimeout(_taskRefreshTimer);
  const delay = Math.max(TASK_REFRESH_DEBOUNCE_MS, _lastTaskRefreshAt + TASK_REFRESH_GAP_MS - performance.now());
  _taskRefreshTimer = setTimeout(() => runIdle(_runTaskRefresh), delay);
}

// Stress test hook (audio-stress.js): the same check a finished download runs.
export function checkLibraryVersionNow() {
  return _bgVersionCheck({ afterTask: true });
}

function _runTaskRefresh() {
  const busy = _refreshLibraryInProgress || _bgVersionCheckInProgress;
  if (busy) {
    busy.finally(_scheduleTaskRefresh).catch(() => {});
    return;
  }
  _lastTaskRefreshAt = performance.now();
  if (!_libInitialized) {
    refreshLibrary({ force: true }).catch((err) => console.warn("Failed to refresh library on task change:", err));
    return;
  }
  _bgVersionCheck({ afterTask: true });
}

export function initLibraryListeners() {
  registerContextTarget("#libList .track", (row, e) => {
    if (openPickMenu(row, () => ctxAnchor(e))) return;
    if (e.target?.closest?.(".track-cover")) return false; // the cover keeps "save image"
    const t = _libraryRowData(row)?.track;
    if (!t) return false;
    openMobileTrackActions(ctxAnchor(e), t, row);
  });

  registerContextTarget("#libTabAll", (tab, e) => {
    openAllTabFilterDropdown(ctxAnchor(e));
  });

  registerContextTarget(".lib-fgr", (row, e) => {
    // Rebuilt from live state, never from the closure the row was rendered with.
    const folderPath = row.dataset.folderPath ?? "";
    const nodes = _buildFolderTree(_getScopedTracks());
    if (!nodes.has(folderPath)) return false;
    const parts = folderPath.split("/").filter(Boolean);
    openFolderGroupMenu(ctxAnchor(e), {
      nodes,
      folderPath,
      leaf: parts[parts.length - 1] || "(root)",
      canSee18: authState.user?.role !== "children" && canMarkAdult(),
      btn18: row.querySelector(".lib-fgr-18plus"),
    }, "start");
  });

  // A finished scan or a removed folder is the user's own action: read the rows even
  // when the Library is not on screen (Settings), so the list is ready on arrival.
  window.addEventListener("sf:localfs-changed", (e) => { refreshDeviceTracks({ force: !!e.detail?.final }); });
  // F5 on the Library tab: the first render ran before the device rows were read,
  // so it gets one more once they land (only when there are any).
  refreshDeviceTracks({ render: false }).then((tracks) => {
    if (tracks.length && _libraryViewVisible() && _renderedDeviceGen !== _deviceGen) renderLibraryList();
    // Covers the tag pass has not stored yet are built in the background, once per load.
    if (tracks.length) setTimeout(() => import("./local-fs/covers.js").then((m) => m.warmCovers()).catch(() => {}), 6000);
  });

  initDOM();
  bindLibraryDelegatedClicks();
  if (_libList) _attachLibrarySelection();

  const refreshedTasks = new Set();
  window.addEventListener("sf:task", (e) => {
    const task = e.detail;
    if (task) {
      const key = `${task.task_id}:${task.status}`;
      if (refreshedTasks.has(key)) return;

      if (task.status === "done" || task.status === "uploading") {
        refreshedTasks.add(key);
        if (refreshedTasks.size > 200) {
          refreshedTasks.clear();
        }
        _scheduleTaskRefresh();
      }
    }
  });
  const libSearchInput = document.querySelector("#libSearchInput");
  const libSearchClear = document.querySelector("#libSearchClear");
  attachSearchHelp(document.querySelector("#libSearchHelp"), libSearchInput);
  const libPageSizeBtn  = document.querySelector("#libPageSizeBtn");
  const libRootPathInput = document.querySelector("#libRootPathInput");
  const libRootNameInput = document.querySelector("#libRootNameInput");
  const libRootAddBtn = document.querySelector("#libRootAddBtn");
  const libRootsRescanAllBtn = document.querySelector("#libRootsRescanAllBtn");
  const smartFilters = document.querySelector("#libSmartFilters");

  // Dedup is now server-side (server never sends the hidden copies). Two
  // independent toggles: byte-identical (file_hash) and artist+title. Migrate the
  // legacy single "hide_duplicates" flag → both on.
  if (Settings.get("sf_lib_dedup_hash", null) === null
      && Settings.get("sf_lib_dedup_meta", null) === null
      && Settings.get("sf_lib_hide_duplicates") === true) {
    Settings.set("sf_lib_dedup_hash", true, { sync: false, emit: false });
    Settings.set("sf_lib_dedup_meta", true, { sync: false, emit: false });
  }

  // Toggling a dedup flag changes the snapshot revision key (_dedupKeySuffix), so
  // the next version check re-fetches the (server-deduped) set. Force it now.
  const _resyncAfterDedupChange = () => {
    libState.page = 1;
    _lastSyncedRevision = "";
    _bgVersionCheck();
  };

  const _wireDedupToggle = (selector, settingKey, eventName) => {
    const toggle = document.querySelector(selector);
    if (!toggle) return;
    toggle.checked = Settings.get(settingKey) === true;
    toggle.addEventListener("change", () => {
      Settings.set(settingKey, toggle.checked);
      _resyncAfterDedupChange();
    });
    // Runs before loadUserStorage() applies synced server prefs —
    // resync when the real value lands and on later cross-device changes.
    window.addEventListener(eventName, (e) => {
      toggle.checked = e.detail === true;
      _resyncAfterDedupChange();
    });
  };
  _wireDedupToggle("#libDedupHashToggle", "sf_lib_dedup_hash", "sf:lib_dedup_hash_change");
  _wireDedupToggle("#libDedupMetaToggle", "sf_lib_dedup_meta", "sf:lib_dedup_meta_change");

  if (libPageSizeBtn) {
    libPageSizeBtn.textContent = String(libState.pageSize);
    libPageSizeBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      openPageSizeDropdown(libPageSizeBtn);
    });
  }

  libSearchInput?.addEventListener("input", () => {
    if (libSearchClear) libSearchClear.hidden = !libSearchInput.value;
    clearTimeout(_librarySearchDebounce);
    _librarySearchDebounce = setTimeout(() => {
      libState.query = libSearchInput.value.trim().toLowerCase();
      libState.page = 1;
      renderLibraryList();
    }, LIB_SEARCH_DEBOUNCE_MS);
  });

  libSearchClear?.addEventListener("click", () => {
    clearTimeout(_librarySearchDebounce);
    clearTimeout(_libraryDeferredRenderTimer);
    libSearchInput.value = "";
    libSearchClear.hidden = true;
    libState.query = "";
    libState.page = 1;
    renderLibraryList();
  });

  let _cacheToast = null;
  let _cacheToastText = null;
  window.addEventListener("sf:cache_warmup_progress", (e) => {
    const { done, total, cancelled } = e.detail;
    const isDrawerOpen = document.body.classList.contains("drawer-open");

    if (cancelled || done >= total) {
      if (_cacheToast) {
        const t = _cacheToast;
        _cacheToast = null;
        _cacheToastText = null;
        t.classList.remove("lib-toast--visible");
        setTimeout(() => {
          t.remove();
          if (!cancelled && done > 0 && !isDrawerOpen) {
            showToast(L("library.cache_done", { count: done }), "info", 5000);
          }
        }, 200);
      }
      return;
    }

    // Only show the toast if the burger menu is closed (it has its own progress bar)
    if (isDrawerOpen) {
        if (_cacheToast) { _cacheToast.remove(); _cacheToast = null; _cacheToastText = null; }
        return;
    }

    if (!_cacheToast) {
      const body = document.createElement("div");
      body.style.cssText = "display:inline-flex;align-items:center;gap:12px;";
      _cacheToastText = document.createElement("span");
      _cacheToastText.textContent = L("library.cache_starting");
      body.appendChild(_cacheToastText);
      const cancelBtn = document.createElement("button");
      cancelBtn.type = "button";
      cancelBtn.dataset.i18n = "cache.cancel";
      cancelBtn.textContent = L("cache.cancel");
      cancelBtn.style.cssText = "font-size:11px;background:none;border:none;color:var(--fg-dim);cursor:pointer;padding:0;text-decoration:underline;opacity:0.75;pointer-events:auto;";
      cancelBtn.addEventListener("click", () => cancelLibraryCache());
      body.appendChild(cancelBtn);
      _cacheToast = showToast(body, "info", 0);
    }
    if (_cacheToastText) _cacheToastText.textContent = L("library.cache_progress", { done, total });
  });

  document.getElementById("libTabAll")?.addEventListener("click", () => {
    libState.activeLabel = null;
    libState.activeLabelTrackIds = null;
    libState.page = 1;
    renderFolderTabs();
    renderLibraryList();
    window.dispatchEvent(new CustomEvent("sf:folder_tab", { detail: { labelId: null } }));
  });

  document.getElementById("libTabAllMenu")?.addEventListener("click", (e) => {
    e.stopPropagation();
    openAllTabFilterDropdown(e.currentTarget);
  });

  libSettingsBtn?.addEventListener("click", (e) => {
    e.stopPropagation();
    const panel = document.getElementById("libSmartFilters");
    if (!panel) return;
    const isHidden = panel.hidden;
    panel.hidden = !isHidden;
    libSettingsBtn.classList.toggle("is-active", !panel.hidden);
    if (!panel.hidden) _updateSmartFilterCounts();
  });


  if (_libList && !_libList.dataset.swipeAttached) {
    const swipe = attachPagedSwipe(_libList, {
      moveElement: ".tracks",
      getPage: () => libState.page,
      getTotalPages: () => Math.ceil(_getFilteredTracks().length / libState.pageSize),
      buildPage: (page) => getLibrarySwipeContent(page),
      goToPage: (page) => { libState.page = page; renderLibraryList(); _sharePage(); },
    });
    _folderDrag = attachFolderReorder(_libList, swipe, {
      folder: _openedFolder,
      canStart: () => !libState.query && !libState.isPartial && !_isOwnTracksOnly()
        && (libState.smartFilter || "all") === "all" && !isCollecting(),
      tracks: () => _getFilteredTracks(),
      pages: () => Math.ceil(_getFilteredTracks().length / libState.pageSize),
      draw: () => renderLibraryList({ duringDrag: true }),
      redraw: () => renderLibraryList(),
      keyOf: trackLabelKey,
    });
    _libList.dataset.swipeAttached = "true";
  }

  window.addEventListener("sf:page_size_change", (e) => {
    const newSize = parseInt(e.detail, 10);
    if (!isNaN(newSize) && libState.pageSize !== newSize) {
      libState.pageSize = newSize;
      libState.page = 1;
      const pageSizeBtn = document.querySelector("#libPageSizeBtn");
      if (pageSizeBtn) pageSizeBtn.textContent = String(newSize);
      renderLibraryList();
    }
  });

  window.addEventListener("sf:jump_to_track", (e) => {
    const { track, hash } = e.detail;
    if (!track || (track.provider !== "local" && track.provider !== "device")) return;
    const targetHash = hash.replace(/^#\/?/, "");
    if (targetHash !== "downloads") return;

    const isDev = track.provider === "device";
    const same = isDev
      ? (t) => t.provider === "device" && t.device_id === track.source_id
      : (t) => t.provider !== "device" && t.rel_path === track.source_id;
    const libTrack = isDev ? _deviceTracks.find(same) : libState.cache.all?.find(same);
    if (!libTrack) return;

    // First check whether the track is in the currently filtered list
    let filtered = _getFilteredTracks();
    let idx = filtered.findIndex(same);
    let needsRender = false;

    if (idx === -1) {
      // The track isn't visible in the current view (a different folder or a filter is hiding it)
      const trackLabelIds = libState.trackLabels[trackLabelKey(libTrack)] || [];
      const targetLid = trackLabelIds.length > 0 ? trackLabelIds[0] : null;

      libState.activeLabel = targetLid;
      if (targetLid !== null) {
        libState.activeLabelTrackIds = new Set(
          Object.entries(libState.trackLabels)
            .filter(([, lids]) => lids.includes(targetLid))
            .map(([did]) => parseLabelKey(did))
        );
      } else {
        libState.activeLabelTrackIds = null;
      }
      
      // Force-reset filters and search to make sure the track is visible
      libState.query = "";
      libState.smartFilter = "all";
      libState.page = 1;

      const inp = document.querySelector("#libSearchInput");
      if (inp) inp.value = "";
      const clr = document.querySelector("#libSearchClear");
      if (clr) clr.hidden = true;

      renderFolderTabs();
      _syncSmartFilterActive();
      
      // Recompute the list after the reset
      filtered = _getFilteredTracks();
      idx = filtered.findIndex(same);
      needsRender = true;
    }

    if (idx >= 0) {
      const targetPage = Math.floor(idx / libState.pageSize) + 1;
      if (libState.page !== targetPage) {
        libState.page = targetPage;
        needsRender = true;
      }
    }

    if (needsRender) {
      renderLibraryList();
    }

    if (idx >= 0) {
      const doScroll = () => {
        const node = document.querySelector(`.track[data-provider="${isDev ? "device" : "local"}"][data-source-id="${cssEscape(track.source_id)}"]`);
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


  window.addEventListener("sf:library_own_tracks_only_change", () => {
    libState.page = 1;
    _updateAllTabMenuIndicator();
    renderLibraryList();
  });

  window.addEventListener("sf:offline_only_change", () => {
    if (isAutonomousMode()) {
      libState.page = 1;
      renderLibraryList();
    }
  });

  let lastAutonomous = isAutonomousMode();
  window.addEventListener("sf:playback_availability", (e) => {
    const autonomous = !!e.detail?.autonomous;
    const flipped = autonomous !== lastAutonomous;
    lastAutonomous = autonomous;
    if (isNativeShell() ? flipped : (Settings.get("sf_offline_only") === true && autonomous)) renderLibraryList();
  });

  window.addEventListener("sf:lang_change", () => {
    if (window.location.hash.includes("downloads")) {
      renderLibraryList();
      // Update the title since it's dynamic and translatePage() won't pick it up
      const _libSubtitle = document.querySelector("#libSubtitle");
      if (_libSubtitle && libState.cache.all) {
          const all = libState.cache.all;
          const count = _knownLibraryTotal(all.length);
          _libSubtitle.textContent = count ? L("library.tracks_in_folder", { count }) : L("library.empty");
      }
    }
  });

  document.querySelector("#libRootsCloseBtn")?.addEventListener("click", () => {
    const panel = document.getElementById("libRootsPanel");
    if (panel) panel.hidden = true;
    _sourcesDismissed = true;
  });

  document.querySelector("#libSourceTabs")?.addEventListener("click", (e) => {
    const tab = e.target.closest(".lib-tab[data-source-tab]");
    if (tab) selectSourceTab(tab.dataset.sourceTab);
  });

  document.querySelector("#libRootBrowseBtn")?.addEventListener("click", () => {
    openLibraryBrowser({
      start: libRootPathInput?.value.trim() || "",
      onPick: (path, name) => {
        if (libRootPathInput) libRootPathInput.value = path;
        if (libRootNameInput && !libRootNameInput.value.trim()) libRootNameInput.value = name;
      },
    });
  });

  libRootAddBtn?.addEventListener("click", async () => {
    const path = libRootPathInput?.value.trim();
    if (!path) return;
    const oldLabel = libRootAddBtn.textContent;
    libRootAddBtn.textContent = L("library.root_scanning");
    _setRootBusy(true, L("library.root_scanning_path", { path }));
    try {
      const res = await api.addLibraryRoot(path, libRootNameInput?.value.trim() || "", false);
      const rootId = res.id;
      const rootName = libRootNameInput?.value.trim() || path;
      const baseMsg = L("library.root_scanning_path", { path: rootName });
      
      _setRootBusy(true, baseMsg);
      let scannedCount = 0;
      await api.scanLibraryRootStream(rootId, {
        onStart: (evt) => _setRootBusy(true, `${baseMsg} (0/${evt.total})`),
        onProgress: (evt) => _setRootBusy(true, `${baseMsg} (${evt.done}/${evt.total})`),
        onDone: (evt) => { scannedCount = evt.track_count || 0; }
      });

      if (libRootPathInput) libRootPathInput.value = "";
      if (libRootNameInput) libRootNameInput.value = "";
      await refreshLibrary();
      showToast(L("library.root_added_count", { count: scannedCount }), "info");
    } catch (err) {
      showToast(L("search.error", { msg: err.message }), "error");
    } finally {
      _setRootBusy(false);
      libRootAddBtn.textContent = oldLabel || L("library.add_root");
    }
  });

  libRootsRescanAllBtn?.addEventListener("click", async () => {
    const roots = await api.libraryRoots();
    _setRootBusy(true, L("library.roots_scanning", { done: 0, total: roots.length }));
    try {
      let done = 0;
      let scanned = 0;
      for (const root of roots) {
        const baseMsg = `${L("library.roots_scanning", { done, total: roots.length })}: ${root.name}`;
        _setRootBusy(true, baseMsg);
        
        await api.scanLibraryRootStream(root.id, {
          onStart: (evt) => {
            _setRootBusy(true, `${baseMsg} (0/${evt.total})`);
          },
          onProgress: (evt) => {
            _setRootBusy(true, `${baseMsg} (${evt.done}/${evt.total})`);
          },
          onDone: (evt) => {
            scanned += Number(evt.track_count || 0);
          },
          onError: (evt) => {
             console.error("Scan error:", evt.message);
          }
        });
        done++;
      }
      await refreshLibrary();
      showToast(L("library.roots_scanned_count", { count: scanned }), "info");
    } catch (err) {
      showToast(L("search.error", { msg: err.message }), "error");
    } finally {
      _setRootBusy(false);
    }
  });

  smartFilters?.addEventListener("click", (e) => {
    const btn = e.target.closest(".lib-smart-filter");
    if (!btn) return;
    libState.smartFilter = btn.dataset.filter || "all";
    libState.page = 1;
    _updateSmartFilterCounts();
    renderLibraryList();
  });

  document.getElementById("libSearchEverywhere")?.addEventListener("click", (e) => {
    e.stopPropagation();
    Settings.set(SEARCH_EVERYWHERE_KEY, Settings.get(SEARCH_EVERYWHERE_KEY, false) !== true);
  });

  // One repaint path for both the local click and a value synced from another
  // device.
  window.addEventListener("sf:library_search_everywhere_change", () => {
    libState.page = 1;
    renderLibraryList();
  });
 
  let cacheUpdateTimeout = null;
  const _refreshAllCacheIcons = () => {
    if (cacheUpdateTimeout) clearTimeout(cacheUpdateTimeout);
    cacheUpdateTimeout = setTimeout(() => {
      document.querySelectorAll(".track").forEach(node => {
        _updateCacheIndicator(node);
      });
    }, 300);
  };
  window.addEventListener("sf:cache_updated", _refreshAllCacheIcons);
  window.addEventListener("sf:cache_ready", _refreshAllCacheIcons);

  window.addEventListener("sf:library_excluded_folders_change", (e) => {
    try {
      const ids = JSON.parse(String(e.detail) || "[]");
      if (!Array.isArray(ids)) return;
      const current = [...libState.excludedLabelIds].sort();
      const next = [...ids].sort();
      if (JSON.stringify(current) === JSON.stringify(next)) return;
      libState.excludedLabelIds.clear();
      ids.forEach(id => libState.excludedLabelIds.add(id));
      _updateAllTabMenuIndicator();
      libState.page = 1;
      renderLibraryList();
    } catch (err) {
      console.warn("Failed to apply excluded folders sync:", err);
    }
  });
}

function _saveExcludedFolders() {
  Settings.set("sf_library_excluded_folders", JSON.stringify([...libState.excludedLabelIds]));
}

function openPageSizeDropdown(anchor) {
  toggleDropdown(anchor, () => {
    const dropdown = document.createElement("div");
    dropdown.className = "lib-page-size-dropdown";

    const sizes = [10, 20, 50, 100, 200, 500, 1000];
    for (const size of sizes) {
      const item = document.createElement("button");
      item.type = "button";
      item.className = "lib-page-size-dropdown-item";
      item.textContent = size;
      if (size === libState.pageSize) {
        item.classList.add("active");
      }
      item.addEventListener("click", () => {
        libState.pageSize = size;
        Settings.set("sf_page_size", String(size));
        libState.page = 1;
        const pageSizeBtn = document.querySelector("#libPageSizeBtn");
        if (pageSizeBtn) pageSizeBtn.textContent = String(size);
        removeCustomDropdown();
        renderLibraryList();
      });
      dropdown.appendChild(item);
    }

    dropdown.style.minWidth = `${anchor.offsetWidth}px`;

    return dropdown;
  });
}

function openAllTabFilterDropdown(anchor) {
  toggleDropdown(anchor, () => {
    const dropdown = document.createElement("div");
    dropdown.className = "lib-folder-dropdown";

    const actions = document.createElement("div");
    actions.className = "lib-folder-dropdown-actions";
    actions.style.flexDirection = "column";
    actions.style.gap = "6px";
    actions.style.padding = "6px 6px 10px";

    const btnSources = document.createElement("button");
    btnSources.className = "lib-folder-dropdown-action-btn";
    btnSources.style.flex = "1";
    btnSources.style.padding = "7px";
    btnSources.innerHTML = `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="margin-right:6px; opacity:0.9;"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg> ${L("library.sources")}`;
    btnSources.addEventListener("click", (e) => {
      e.stopPropagation();
      removeCustomDropdown();
      // The panel may currently live in the admin System tab — bring it home.
      restoreLibRootsPanelHome();
      const panel = document.getElementById("libRootsPanel");
      if (panel) {
        panel.hidden = !panel.hidden;
        _sourcesDismissed = panel.hidden;
        if (!panel.hidden) _renderLibraryRoots();
      }
    });

    const subActionsTop = document.createElement("div");
    subActionsTop.style.display = "flex";
    subActionsTop.style.gap = "4px";

    actions.appendChild(btnSources);
    actions.appendChild(subActionsTop);


    const btnMass = document.createElement("button");
    btnMass.className = "lib-folder-dropdown-action-btn";
    btnMass.style.flex = "1";
    btnMass.style.padding = "7px";
    btnMass.innerHTML = `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" style="margin-right:6px; opacity:0.9;"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg> ${L("library.mass_download")}`;
    btnMass.addEventListener("click", (e) => {
      e.stopPropagation();
      removeCustomDropdown();
      const filtered = _getFilteredTracks();
      runMassDownload(filtered);
    });

    const btnUpload = document.createElement("button");
    btnUpload.className = "lib-folder-dropdown-action-btn";
    btnUpload.style.flex = "1";
    btnUpload.style.padding = "7px";
    btnUpload.innerHTML = `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="margin-right:6px; opacity:0.9;"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg> ${L("library.folder_upload")}`;
    btnUpload.addEventListener("click", (e) => {
      e.stopPropagation();
      removeCustomDropdown();
      openUploadPanel({ id: null, name: "All tracks" });
    });

    subActionsTop.appendChild(btnMass);
    subActionsTop.appendChild(btnUpload);

    const btnCache = document.createElement("button");
    btnCache.className = "lib-folder-dropdown-action-btn";
    btnCache.innerHTML = `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="margin-right:6px; opacity:0.9;"><path d="M12 2v4m0 12v4M4.93 4.93l2.83 2.83m8.48 8.48l2.83 2.83M2 12h4m12 0h4M4.93 19.07l2.83-2.83m8.48-8.48l2.83-2.83"/></svg> ${L("library.cache_tracks")}`;
    btnCache.addEventListener("click", (e) => {
      e.stopPropagation();
      removeCustomDropdown();
      confirmTracksCache(_getFilteredTracks());
    });
    actions.appendChild(btnCache);

    const btnOwnOnly = document.createElement("button");
    btnOwnOnly.type = "button";
    btnOwnOnly.className = "lib-folder-dropdown-action-btn lib-own-tracks-toggle";
    _updateOwnTracksButton(btnOwnOnly);
    actions.appendChild(btnOwnOnly);

    dropdown.appendChild(actions);

    btnOwnOnly.addEventListener("click", (e) => {
      e.stopPropagation();
      Settings.set(OWN_TRACKS_ONLY_KEY, !_isOwnTracksOnly());
      _updateOwnTracksButton(btnOwnOnly);
      _updateAllTabMenuIndicator();
      libState.page = 1;
      renderLibraryList();
    });

    return dropdown;
  });
}

function _updateAllTabMenuIndicator() {
  const btn = document.getElementById("libTabAllMenu");
  if (!btn) return;
  btn.classList.toggle("lib-folder-tab-menu--active", libState.excludedLabelIds.size > 0 || _isOwnTracksOnly());
}

function _closeRootBusyToast() {
  if (!_libraryRootBusyToast) return;
  const toast = _libraryRootBusyToast;
  _libraryRootBusyToast = null;
  toast.classList.remove("lib-toast--visible");
  setTimeout(() => toast.remove(), 220);
}

function _setRootBusy(busy, text = "") {
  initDOM();
  _libRootsPanel?.classList.toggle("is-scanning", busy);
  for (const el of document.querySelectorAll("#libRootsPanel button:not([data-locked]), #libRootsPanel input, #libRootsPanel select")) {
    el.disabled = busy;
  }
  if (_libRootsSummary && text) {
    _libRootsSummary.textContent = text;
    _libRootsSummary.removeAttribute("data-i18n");
  }
  if (busy) {
    const msg = text || L("library.root_scanning");
    // Update the existing toast in place — recreating it on every progress
    // event (528/13951 → 529 → 530 …) made it flicker.
    if (_libraryRootBusyToast && _libraryRootBusyToast.isConnected) {
      const span = _libraryRootBusyToast.querySelector(".lib-scan-msg");
      if (span) { span.textContent = msg; return; }
    }
    _closeRootBusyToast();
    const content = `
      <div style="display:flex; align-items:center; gap:12px; padding: 4px 0;">
        <svg viewBox="0 0 24 24" width="18" height="18" stroke="currentColor" stroke-width="3" fill="none"
             style="animation: spin 1s linear infinite; color: var(--accent); opacity: 0.9;">
          <circle cx="12" cy="12" r="10" stroke-opacity="0.2"/>
          <path d="M12 2a10 10 0 0 1 10 10" stroke-linecap="round"/>
        </svg>
        <span class="lib-scan-msg" style="font-weight: 500;">${escapeHtml(msg)}</span>
      </div>
    `;
    _libraryRootBusyToast = showToast(content, "info", 0);
  } else {
    _closeRootBusyToast();
  }
}

const COVERS_POLL_MS = 5000;
const COVERS_IDLE_STOP = 2;

let _coversStatusTimer = null;
let _coversLastMissing = null;
let _coversIdleTicks = 0;

// Rebuild the row only when the branch changes; a poll tick just swaps the text.
function _coversStatusRow(shape) {
  let row = document.getElementById("libCoversStatusRow");
  if (!row) {
    row = document.createElement("div");
    row.id = "libCoversStatusRow";
    row.className = "lib-roots-subtitle";
    _libRootsSummary.insertAdjacentElement("afterend", row);
  }
  if (row.dataset.shape !== shape) {
    row.dataset.shape = shape;
    row.replaceChildren(document.createElement("span"));
  }
  return row;
}

async function _updateCoversStatus(poll = false) {
  // APK: the shell extracts covers per request and device tracks draw their
  // own art lazily — the server's warm-status row is noise there.
  if (window.__sfNative) return;
  if (!_libRootsSummary) return;
  if (_coversStatusTimer) {
    clearTimeout(_coversStatusTimer);
    _coversStatusTimer = null;
  }
  // The row lives in the Sources panel; the server count reads every track and
  // cache row, so it runs only while the panel is open (opening re-renders it).
  if (_libRootsPanel?.hidden) return;
  if (!poll) {
    _coversLastMissing = null;
    _coversIdleTicks = 0;
  }
  if (poll && document.hidden) {
    _coversStatusTimer = setTimeout(() => _updateCoversStatus(true), COVERS_POLL_MS);
    return;
  }
  let st;
  try {
    st = await api.libraryCoversStatus();
  } catch {
    return;
  }

  if (st.job?.status === "running") {
    _coversStatusRow("running").firstChild.textContent =
      L("library.covers_warming", { done: st.job.done, total: st.job.total });
    _coversStatusTimer = setTimeout(() => _updateCoversStatus(true), 2000);
    return;
  }
  if (st.missing > 0) {
    const user = knownUser(authState.user);
    const canManage = user?.role === "admin" || user?.is_admin === true;
    const row = _coversStatusRow(canManage ? "missing-admin" : "missing");
    row.firstChild.textContent =
      L("library.covers_missing", { cached: st.cached, total: st.total, count: st.missing });
    if (canManage && !row.querySelector("button")) {
      const btn = document.createElement("button");
      btn.className = "btn btn-ghost btn-sm";
      btn.textContent = L("library.covers_warm");
      btn.style.marginLeft = "8px";
      btn.addEventListener("click", async () => {
        btn.disabled = true;
        try {
          await api.libraryCoversWarm();
        } catch (err) {
          showToast(L("search.error", { msg: err.message }), "error");
        }
        _updateCoversStatus();
      });
      row.appendChild(btn);
    }
    // The post-scan warmup converts without a job record, so follow the count
    // itself: keep polling while it drops, stop once it stalls.
    _coversIdleTicks = st.missing === _coversLastMissing ? _coversIdleTicks + 1 : 0;
    _coversLastMissing = st.missing;
    if (_coversIdleTicks < COVERS_IDLE_STOP) {
      _coversStatusTimer = setTimeout(() => _updateCoversStatus(true), COVERS_POLL_MS);
    }
    return;
  }
  _coversStatusRow("ok").firstChild.textContent = L("library.covers_ok", { total: st.total });
}

// The Library Sources panel is a single DOM node reused in two places: its
// Library home (#libRootsPanelHome, toggled from the All-tracks menu) and the
// admin System tab (#adminLibRootsMount). Moving the node — not cloning it —
// keeps all its listeners intact and avoids duplicating the code.
export function restoreLibRootsPanelHome() {
  const panel = document.getElementById("libRootsPanel");
  const home = document.getElementById("libRootsPanelHome");
  if (panel && home && panel.parentElement !== home) home.appendChild(panel);
}

// Play: the sources panel stays open while no device folder is connected, until
// the user closes it (Sources button or the cross) — then not again this session.
let _sourcesDismissed = false;
let _sourcesChecking = false;
const _panelAtHome = (panel) => !!panel && panel.parentElement === document.getElementById("libRootsPanelHome");

async function _openDeviceSourcesIfEmpty() {
  const panel = document.getElementById("libRootsPanel");
  if (_sourcesDismissed || _sourcesChecking || !panel?.hidden || !_panelAtHome(panel)) return;
  _sourcesChecking = true;
  try {
    const { listFolders } = await import("./local-fs/handles.js");
    if ((await listFolders()).length) return;
    if (_sourcesDismissed || !panel.hidden || !_panelAtHome(panel)) return;
    panel.hidden = false;
    _renderLibraryRoots();
  } finally {
    _sourcesChecking = false;
  }
}

// Tour: show the panel on the device tab and wait for its Add button.
export async function openSourcesForTour() {
  restoreLibRootsPanelHome();
  const panel = document.getElementById("libRootsPanel");
  if (!panel) return null;
  const wasHidden = panel.hidden;
  panel.hidden = false;
  _renderLibraryRoots();
  await selectSourceTab("device");
  for (let i = 0; i < 30 && !document.getElementById("lfsAddBtn"); i++) await new Promise((r) => setTimeout(r, 100));
  return wasHidden;
}

export function setSourcesHidden(hidden) {
  const panel = document.getElementById("libRootsPanel");
  if (panel && _panelAtHome(panel)) panel.hidden = hidden;
}

// Runs inside the click: the picker needs the user's gesture, which survives the
// short await while the device tab mounts.
async function _addMusicFromEmpty() {
  restoreLibRootsPanelHome();
  const panel = document.getElementById("libRootsPanel");
  if (panel) panel.hidden = false;
  await selectSourceTab("device");
  document.getElementById("lfsAddBtn")?.click();
}

// Device folders are lazy-loaded: a browser that never opens the tab never
// downloads the tag parser or touches the File System Access API.
export async function selectSourceTab(name) {
  const panel = document.getElementById("libRootsPanel");
  if (!panel) return;
  for (const tab of panel.querySelectorAll("#libSourceTabs .lib-tab")) {
    tab.classList.toggle("active", tab.dataset.sourceTab === name);
  }
  for (const pane of panel.querySelectorAll(".lib-source-pane")) {
    pane.hidden = pane.dataset.sourcePane !== name;
  }
  const mount = document.getElementById("libLocalFsMount");
  if (name !== "device" || !mount || mount.dataset.mounted === "1") return;
  mount.dataset.mounted = "1";
  try {
    const mod = await import("./local-fs/ui.js");
    await mod.mountLocalSources(mount);
  } catch (err) {
    mount.dataset.mounted = "";
    console.warn("[local-fs] panel failed to load:", err);
  }
}

export function mountLibRootsPanel(container) {
  const panel = document.getElementById("libRootsPanel");
  if (!panel || !container) return;
  if (panel.parentElement !== container) container.appendChild(panel);
  panel.hidden = false;
  _renderLibraryRoots();
}

// Personal-folder modes, mirrors library_visibility.VIS_MODES on the server.
const LIB_VIS_MODES = ["private", "admin", "shared"];

const COVER_STYLES = ["random", "modern", "jazz", "riso"];
const COVERS_POLL_INTERVAL = 700;
const MAIN_RGB = "25, 227, 177";   // the wave accent, as in player/waveform.js

// Progress toast shared by every cover run: the job lives on the server, so the
// toast only follows it and may be dismissed without stopping anything.
function _coversProgressToast(root, initial) {
  const body = document.createElement("div");
  body.style.cssText = "display:flex;flex-direction:column;gap:6px;min-width:250px;";
  const top = document.createElement("div");
  top.style.cssText = "display:inline-flex;align-items:center;gap:12px;";
  const label = document.createElement("span");
  label.textContent = L("covers.running");
  const stopBtn = document.createElement("button");
  stopBtn.type = "button";
  stopBtn.textContent = L("cache.cancel");
  stopBtn.style.cssText = "font-size:11px;background:none;border:none;color:var(--fg-dim);cursor:pointer;padding:0;text-decoration:underline;opacity:0.75;pointer-events:auto;";
  top.append(label, stopBtn);
  const barWrap = document.createElement("div");
  barWrap.style.cssText = "height:3px;border-radius:2px;background:rgba(255,255,255,0.12);overflow:hidden;";
  const barFill = document.createElement("div");
  barFill.style.cssText = "height:100%;width:0%;background:var(--accent);border-radius:2px;transition:width .4s ease;";
  barWrap.appendChild(barFill);
  body.append(top, barWrap);
  const toast = showToast(body, "info", 0);

  const closeToast = () => {
    toast.classList.remove("lib-toast--visible");
    toast.addEventListener("transitionend", () => toast.remove(), { once: true });
  };

  let timer = null;
  stopBtn.addEventListener("click", async () => {
    stopBtn.disabled = true;
    try { await api.coversGenerateStop(root.id); } catch { /* already finished */ }
  });

  const paint = (state) => {
    const total = Number(state.total) || 0;
    const done = Number(state.done) || 0;
    label.textContent = `${L("covers.running")} ${done} / ${total}`;
    barFill.style.width = total > 0 ? `${Math.round((done / total) * 100)}%` : "0%";
  };
  paint(initial || { done: 0, total: 0 });

  timer = setInterval(async () => {
    let state;
    try {
      state = await api.coversGenerateStatus(root.id);
    } catch (err) {
      clearInterval(timer);
      closeToast();
      showToast(L("search.error", { msg: err.message }), "error");
      return;
    }
    paint(state);
    if (["done", "cancelled", "error", "idle"].includes(state.status)) {
      clearInterval(timer);
      closeToast();
      if (state.status === "error") {
        showToast(L("search.error", { msg: state.error || "job failed" }), "error");
      } else if (state.done > 0) {
        showToast(L("covers.done", { count: state.done }), "info");
        await refreshLibrary({ force: true });
      }
    }
  }, COVERS_POLL_INTERVAL);
}

// The decoding runs on the server whether or not this modal is open; it shows
// how much of the root already has peaks and starts the rest.
function _wavesProgressToast(root, initial) {
  const body = document.createElement("div");
  body.style.cssText = "display:flex;flex-direction:column;gap:6px;min-width:250px;";
  const top = document.createElement("div");
  top.style.cssText = "display:inline-flex;align-items:center;gap:12px;";
  const label = document.createElement("span");
  label.textContent = L("waves.running");
  const stopBtn = document.createElement("button");
  stopBtn.type = "button";
  stopBtn.textContent = L("cache.cancel");
  stopBtn.style.cssText = "font-size:11px;background:none;border:none;color:var(--fg-dim);cursor:pointer;padding:0;text-decoration:underline;opacity:0.75;pointer-events:auto;";
  top.append(label, stopBtn);
  const barWrap = document.createElement("div");
  barWrap.style.cssText = "height:3px;border-radius:2px;background:rgba(255,255,255,0.12);overflow:hidden;";
  const barFill = document.createElement("div");
  barFill.style.cssText = "height:100%;width:0%;background:var(--accent);border-radius:2px;transition:width .4s ease;";
  barWrap.appendChild(barFill);
  body.append(top, barWrap);
  const toast = showToast(body, "info", 0);

  const closeToast = () => {
    toast.classList.remove("lib-toast--visible");
    toast.addEventListener("transitionend", () => toast.remove(), { once: true });
  };

  stopBtn.addEventListener("click", async () => {
    stopBtn.disabled = true;
    try { await api.wavesStop(root.id); } catch { /* already finished */ }
  });

  // Named on purpose: a run started for one folder kept ticking while the
  // modal of another was open, and the two sets of numbers read as a bug.
  const paint = (state) => {
    const total = Number(state.total) || 0;
    const done = Number(state.done) || 0;
    label.textContent = `${root.name}: ${L("waves.running")} ${done} / ${total}`;
    barFill.style.width = total > 0 ? `${Math.round((done / total) * 100)}%` : "0%";
  };
  paint(initial || { done: 0, total: 0 });

  const timer = setInterval(async () => {
    let state;
    try {
      state = await api.wavesStatus(root.id);
    } catch (err) {
      clearInterval(timer);
      closeToast();
      showToast(L("search.error", { msg: err.message }), "error");
      return;
    }
    paint(state);
    if (["done", "cancelled", "error", "idle"].includes(state.status)) {
      clearInterval(timer);
      closeToast();
      if (state.status === "error") {
        showToast(L("search.error", { msg: state.error || "job failed" }), "error");
      } else if (state.done > 0) {
        showToast(L("waves.done", { count: state.done }), "info");
      }
    }
  }, COVERS_POLL_INTERVAL);
}

// A sample of the real thing: same lobes, same accent, same played/ahead
// split as the seek bar. Bars come from a fixed pattern, so the picture is
// the same every time the modal opens.
function _wavesPreviewSvg(width = 470, height = 54) {
  const barW = 2;
  const gap = 1;
  const topShare = 0.64;
  const midGap = 1;
  const played = 0.42;
  const count = Math.floor(width / (barW + gap));
  const top = Math.round(height * topShare) - midGap;
  const bottom = height - top - midGap * 2;
  let seed = 20260916;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  const bars = [];
  for (let i = 0; i < count; i += 1) {
    const t = i / count;
    // a slow swell with grain on top, so it reads as music rather than noise
    const envelope = 0.35 + 0.45 * Math.sin(Math.PI * t) + 0.18 * Math.sin(t * 17);
    const level = Math.max(0.08, Math.min(1, envelope * (0.72 + rnd() * 0.5)));
    const x = i * (barW + gap);
    const on = t <= played;
    const up = Math.max(1, Math.round(top * level));
    const down = Math.max(1, Math.round(bottom * level));
    const fill = on ? `rgba(${MAIN_RGB},0.95)` : `rgba(${MAIN_RGB},0.28)`;
    bars.push(`<rect x="${x}" y="${top - up}" width="${barW}" height="${up}" fill="${fill}"/>`);
    bars.push(`<rect x="${x}" y="${top + midGap * 2}" width="${barW}" height="${down}" fill="${fill}"/>`);
  }
  const handleX = Math.round(count * played) * (barW + gap);
  return `<svg class="waves-preview" viewBox="0 0 ${width} ${height}" width="100%" height="${height}"
    preserveAspectRatio="none" aria-hidden="true">${bars.join("")}
    <rect x="${handleX}" y="0" width="1" height="${height}" fill="rgba(${MAIN_RGB},0.85)"/></svg>`;
}

async function openWavesModal(root) {
  document.querySelector(".waves-modal")?.remove();

  const modal = document.createElement("div");
  modal.className = "modal waves-modal";
  modal.innerHTML = `
    <div class="modal-backdrop"></div>
    <div class="modal-dialog vectors-run-mode-dialog" role="dialog" aria-modal="true" aria-labelledby="wavesModalTitle">
      <div class="vectors-run-mode-kicker">${escapeHtml(root.name)}</div>
      <h3 id="wavesModalTitle">${escapeHtml(L("waves.generate_title"))}</h3>
      <div class="vectors-run-mode-scope">
        <span>${escapeHtml(L("covers.scope_folder"))}</span>
        <code>${escapeHtml(root.path || root.name)}</code>
      </div>
      <div class="waves-preview-wrap">${_wavesPreviewSvg()}</div>
      <p data-waves-lead>${escapeHtml(L("covers.loading"))}</p>
      <div class="vectors-run-mode-note">${escapeHtml(L("waves.note"))}</div>
      <div class="vectors-run-mode-options" data-waves-actions hidden></div>
      <div class="vectors-run-mode-actions">
        <button type="button" class="btn btn-ghost" data-waves-close>${escapeHtml(L("action.close"))}</button>
      </div>
    </div>`;
  document.body.appendChild(modal);

  const close = () => modal.remove();
  modal.querySelector(".modal-backdrop").addEventListener("click", close);
  modal.querySelector("[data-waves-close]").addEventListener("click", close);

  let state;
  try {
    state = await api.wavesStatus(root.id);
  } catch (err) {
    modal.querySelector("[data-waves-lead]").textContent = L("search.error", { msg: err.message });
    return;
  }

  if (["starting", "running"].includes(state.status)) {
    close();
    _wavesProgressToast(root, state);
    return;
  }

  const missing = Math.max(0, (state.tracks || 0) - (state.stored || 0));
  modal.querySelector("[data-waves-lead]").textContent = L("waves.modal_lead", {
    tracks: state.tracks || 0, stored: state.stored || 0, missing,
  });

  const actions = modal.querySelector("[data-waves-actions]");
  actions.hidden = false;
  const run = document.createElement("button");
  run.type = "button";
  run.className = "btn btn-primary";
  run.textContent = L("waves.run", { count: missing });
  run.disabled = missing === 0;
  run.addEventListener("click", async () => {
    run.disabled = true;
    try {
      const job = await api.wavesGenerate(root.id);
      close();
      _wavesProgressToast(root, job);
    } catch (err) {
      showToast(L("search.error", { msg: err.message }), "error");
      run.disabled = false;
    }
  });
  actions.appendChild(run);
}


async function openCoversModal(root) {
  document.querySelector(".covers-modal")?.remove();

  const modal = document.createElement("div");
  modal.className = "modal covers-modal";
  modal.innerHTML = `
    <div class="modal-backdrop"></div>
    <div class="modal-dialog vectors-run-mode-dialog" role="dialog" aria-modal="true" aria-labelledby="coversModalTitle">
      <div class="vectors-run-mode-kicker">${escapeHtml(root.name)}</div>
      <h3 id="coversModalTitle">${escapeHtml(L("covers.generate_title"))}</h3>
      <div class="vectors-run-mode-scope">
        <span>${escapeHtml(L("covers.scope_folder"))}</span>
        <code>${escapeHtml(root.path || root.name)}</code>
      </div>
      <p data-covers-lead>${escapeHtml(L("covers.loading"))}</p>
      <div class="covers-style-grid" data-covers-styles></div>
      <div class="vectors-run-mode-note" data-covers-note></div>
      <div class="vectors-run-mode-options" data-covers-actions hidden></div>
      <div class="vectors-run-mode-actions">
        <button type="button" class="btn btn-ghost" data-covers-close>${escapeHtml(L("action.close"))}</button>
      </div>
    </div>`;
  document.body.appendChild(modal);

  const close = () => modal.remove();
  modal.querySelector(".modal-backdrop").addEventListener("click", close);
  modal.querySelector("[data-covers-close]").addEventListener("click", close);

  let style = "random";
  let stats;
  try {
    stats = await api.coversStats(root.id);
  } catch (err) {
    modal.querySelector("[data-covers-lead]").textContent = L("search.error", { msg: err.message });
    return;
  }

  if (stats.job && ["starting", "running"].includes(stats.job.status)) {
    close();
    _coversProgressToast(root, stats.job);
    return;
  }

  const missing = Math.max(0, stats.albums - stats.generated);
  modal.querySelector("[data-covers-lead]").textContent = L("covers.modal_lead", {
    tracks: stats.without_cover, albums: stats.albums, generated: stats.generated,
  });

  const withVector = stats.clap?.tracks_with_vector || 0;
  modal.querySelector("[data-covers-note]").textContent = withVector > 0
    ? L("covers.clap_on", { done: withVector, total: stats.without_cover })
    : L("covers.clap_off");

  // Style cards. Shots are baked example renders shipped as static assets:
  // instant, and still shown when the folder has nothing left to draw.
  const grid = modal.querySelector("[data-covers-styles]");
  const cards = new Map();
  for (const id of COVER_STYLES) {
    const card = document.createElement("button");
    card.type = "button";
    card.className = "covers-style" + (id === style ? " is-active" : "");
    card.dataset.style = id;
    const shots = id === "random"
      ? COVER_STYLES.slice(1).map((s) => `/static/img/cover-style-${s}-1.webp`)
      : [1, 2].map((n) => `/static/img/cover-style-${id}-${n}.webp`);
    card.innerHTML = `
      <span class="covers-style-shots">${shots.map((src) => `<img src="${src}" alt="">`).join("")}</span>
      <span class="covers-style-name">${escapeHtml(L(`covers.style_${id}`))}</span>`;
    card.addEventListener("click", () => {
      style = id;
      cards.forEach((el, key) => el.classList.toggle("is-active", key === id));
    });
    cards.set(id, card);
    grid.appendChild(card);
  }

  const actions = modal.querySelector("[data-covers-actions]");
  actions.hidden = false;
  const run = (mode, count) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "vectors-run-mode-option" + (mode === "incremental" ? " is-primary" : "");
    btn.innerHTML = `
      <span class="vectors-run-mode-option-title">${escapeHtml(L(`covers.run_${mode}`, { count }))}</span>
      <span class="vectors-run-mode-option-desc">${escapeHtml(L(`covers.run_${mode}_desc`))}</span>`;
    btn.disabled = count <= 0;
    btn.addEventListener("click", async () => {
      close();
      try {
        const state = await api.coversGenerate(root.id, style, mode);
        _coversProgressToast(root, state);
      } catch (err) {
        showToast(L("search.error", { msg: err.message }), "error");
      }
    });
    return btn;
  };
  actions.append(run("incremental", missing), run("full", stats.albums));
  if (missing <= 0 && stats.albums > 0) {
    modal.querySelector("[data-covers-note]").textContent = L("covers.nothing");
  }
}

// Boot reads of roots and labels come from the SW snapshot; it tells us when the
// server copy differed, and the plain (network-first) read picks it up.
navigator.serviceWorker?.addEventListener("message", ({ data }) => {
  if (data?.type !== "sf:api_refreshed") return;
  if (data.path === "/api/library/roots") _renderLibraryRoots();
  else if (data.path.startsWith("/api/labels")) loadLabels();
});

// Pro only: greyed without a licence, absent where the build does not carry it.
function _autoScanButton(root) {
  const locked = (window.SF_EDITION?.locked || []).includes("auto_scan");
  if (window.__sfNative || (!locked && !_featureOn("auto_scan"))) return "";
  const on = !locked && !!root.auto_scan;
  const title = locked ? "library.auto_folder_pro" : "library.auto_folder";
  return `<button class="btn btn-ghost btn-sm lib-root-auto ${on ? "lib-root-auto--active" : ""}" data-id="${root.id}" aria-pressed="${on}" ${locked ? "disabled data-locked" : ""} data-i18n-title="${title}" title="${escapeHtml(L(title))}">
          <svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>
        </button>`;
}

async function _renderLibraryRoots({ cacheFirst = false } = {}) {
  const _perfStart = performance.now();
  initDOM();
  if (!_libRootsPanel || !_libRootsList) return;
  _redrawWhenUserKnown();
  const user = knownUser(authState.user);
  const canManage = user?.role === "admin" || user?.is_admin === true;
  if (_libRootAddRow) _libRootAddRow.hidden = !canManage;
  // APK: rescan-all duplicates the per-root rescan (phones have one root),
  // and visibility modes are meaningless with a single owner.
  const rescanBtn = document.getElementById("libRootsRescanAllBtn");
  if (rescanBtn) rescanBtn.hidden = !canManage || !!window.__sfNative;

  let roots = [];
  // The demo has no server library: its tab carries the DEMO badge and the
  // visitor starts on "This device".
  if (isDemo()) {
    _libRootsSummary.textContent = "";
    selectSourceTab("device");
    return;
  }
  const _perfBeforeFetch = performance.now();
  try {
    roots = await api.libraryRoots({ cacheFirst });
    setRootNames(roots);
  } catch (err) {
    _libRootsSummary.textContent = L("library.roots_load_error");
    return;
  }
  const _perfAfterFetch = performance.now();
  console.log(`[LibPerf] _renderLibraryRoots api.libraryRoots fetch=${(_perfAfterFetch - _perfBeforeFetch).toFixed(0)}ms count=${roots.length}`);

  const total = roots.reduce((sum, root) => sum + Number(root.track_count || 0), 0);
  _libRootsSummary.textContent = roots.length
    ? L("library.local_roots_summary", { roots: roots.length, tracks: total })
    : L("library.local_roots_empty");
  _libRootsSummary.removeAttribute("data-i18n");
  _updateCoversStatus();

  _libRootsList.replaceChildren(...roots.map((root) => {
    const item = document.createElement("div");
    item.className = "lib-root-chip";
    if (root.is_upload_target) item.classList.add("lib-root-chip--download-target");
    const scanned = root.last_scanned_at ? new Date(root.last_scanned_at).toLocaleString() : L("library.never_scanned");
    const owners = (root.owner_names || []).join(", ");
    item.innerHTML = `
      <div class="lib-root-chip-main">
        <div class="lib-root-chip-name">${escapeHtml(root.name)}</div>
        <div class="lib-root-chip-path">${escapeHtml(root.path || L("library.local_root"))}</div>
        ${root.is_upload_target ? `<div class="lib-root-chip-badge">${L("library.download_target_badge")}</div>` : ""}
      </div>
      ${canManage && root.visibility && !window.__sfNative ? `<div class="lib-root-chip-vis">
        <select class="popover-select lib-root-vis" data-i18n-title="libvis.mode_hint" title="${escapeHtml(L("libvis.mode_hint"))}">
          ${LIB_VIS_MODES.map((mode) => `<option value="${mode}"${root.visibility === mode ? " selected" : ""}>${escapeHtml(L(`libvis.mode_${mode}`))}</option>`).join("")}
        </select>
        ${owners ? `<div class="lib-root-chip-owner" title="${escapeHtml(owners)}">${escapeHtml(owners)}</div>` : ""}
      </div>` : ""}
      <div class="lib-root-chip-meta">
        <span>${L("library.root_tracks", { count: root.track_count || 0 })}</span>
        <span>${escapeHtml(scanned)}</span>
      </div>
      ${canManage ? `<div class="lib-root-chip-actions">
        <button class="btn btn-ghost btn-sm lib-root-edit" data-id="${root.id}" data-i18n-title="action.edit" title="${escapeHtml(L("action.edit"))}">
          <svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>
        </button>
        <button class="btn btn-ghost btn-sm lib-root-scan" data-id="${root.id}" data-i18n-title="library.rescan_root" title="${escapeHtml(L("library.rescan_root"))}">
          <svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-3-6.7M21 3v6h-6"/></svg>
        </button>
        ${_autoScanButton(root)}
        <button class="btn btn-ghost btn-sm lib-root-waves" data-id="${root.id}" data-i18n-title="waves.generate_title" title="${escapeHtml(L("waves.generate_title"))}">
          <svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M3 12h2m3-5v10m3-7v4m3-8v12m3-8v4m3-6v8m3-5h2"/></svg>
        </button>
        <button class="btn btn-ghost btn-sm lib-root-covers" data-id="${root.id}" data-i18n-title="covers.generate_title" title="${escapeHtml(L("covers.generate_title"))}">
          <svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="3"/><path d="M12 3a9 9 0 0 1 0 18"/></svg>
        </button>
        <button class="btn btn-ghost btn-sm lib-root-download-target ${root.is_upload_target ? "lib-root-download-target--active" : ""}" data-id="${root.id}" data-i18n-title="library.set_download_target" title="${escapeHtml(L("library.set_download_target"))}">
          <svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true" fill="${root.is_upload_target ? "currentColor" : "none"}" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
        </button>
        <button class="btn btn-danger btn-sm lib-root-delete" data-id="${root.id}" data-i18n-title="action.delete" title="${escapeHtml(L("action.delete"))}">
          <svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2m3 0-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/></svg>
        </button>
      </div>` : ""}
      <div class="lib-root-chip-edit-form" hidden>
        <div class="lib-root-chip-edit-row">
          <input type="text" class="lib-root-edit-name" value="${escapeHtml(root.name)}" placeholder="${escapeHtml(L("library.root_name_placeholder"))}" />
          <input type="text" class="lib-root-edit-path" value="${escapeHtml(root.path || "")}" placeholder="${escapeHtml(L("library.root_path_placeholder"))}" />
          <button class="btn btn-ghost btn-sm lib-root-edit-browse" type="button">${escapeHtml(L("library.browse"))}</button>
        </div>
        <div class="lib-root-chip-edit-actions">
          <button class="btn btn-sm lib-root-edit-save" data-id="${root.id}">${escapeHtml(L("action.save"))}</button>
          <button class="btn btn-ghost btn-sm lib-root-edit-cancel">${escapeHtml(L("action.cancel"))}</button>
        </div>
      </div>
    `;

    const editForm = item.querySelector(".lib-root-chip-edit-form");
    const editNameInput = item.querySelector(".lib-root-edit-name");
    const editPathInput = item.querySelector(".lib-root-edit-path");

    item.querySelector(".lib-root-edit")?.addEventListener("click", (e) => {
      e.stopPropagation();
      const isOpen = !editForm.hidden;
      editForm.hidden = isOpen;
      item.classList.toggle("lib-root-chip--editing", !isOpen);
      if (!isOpen) editNameInput.focus();
    });

    item.querySelector(".lib-root-edit-browse")?.addEventListener("click", (e) => {
      e.stopPropagation();
      openLibraryBrowser({
        start: editPathInput.value.trim() || "",
        onPick: (path) => { editPathInput.value = path; },
      });
    });

    item.querySelector(".lib-root-edit-cancel")?.addEventListener("click", (e) => {
      e.stopPropagation();
      editForm.hidden = true;
      item.classList.remove("lib-root-chip--editing");
      editNameInput.value = root.name;
      editPathInput.value = root.path || "";
    });

    item.querySelector(".lib-root-edit-save")?.addEventListener("click", async (e) => {
      e.stopPropagation();
      const newName = editNameInput.value.trim();
      const newPath = editPathInput.value.trim();
      if (!newName && !newPath) return;
      try {
        _setRootBusy(true, L("library.root_saving"));
        const payload = {};
        if (newName && newName !== root.name) payload.name = newName;
        if (newPath && newPath !== root.path) payload.path = newPath;
        if (Object.keys(payload).length === 0) {
          editForm.hidden = true;
          item.classList.remove("lib-root-chip--editing");
          return;
        }
        await api.updateLibraryRoot(root.id, payload);
        editForm.hidden = true;
        item.classList.remove("lib-root-chip--editing");
        await _renderLibraryRoots();
        if (newPath && newPath !== root.path) await refreshLibrary({ force: true });
        showToast(L("library.root_saved"), "info");
      } catch (err) {
        showToast(L("search.error", { msg: err.message }), "error");
      } finally {
        _setRootBusy(false);
      }
    });

    item.querySelector(".lib-root-vis")?.addEventListener("change", async (e) => {
      const select = e.currentTarget;
      const next = select.value;
      if (next === root.visibility) return;
      try {
        _setRootBusy(true, L("library.root_saving"));
        await api.updateLibraryRoot(root.id, { visibility: next });
        root.visibility = next;
        await _renderLibraryRoots();
        await refreshLibrary({ force: true });
        showToast(L("libvis.mode_saved"), "info");
      } catch (err) {
        select.value = root.visibility;
        // The custom-select button mirrors the select on "change" only, so a
        // silent rollback would leave it showing the mode that failed to save.
        select.dispatchEvent(new Event("change", { bubbles: true }));
        showToast(L("search.error", { msg: err.message }), "error");
      } finally {
        _setRootBusy(false);
      }
    });

    item.querySelector(".lib-root-download-target")?.addEventListener("click", async (e) => {
      e.stopPropagation();
      const isTarget = root.is_upload_target;
      try {
        _setRootBusy(true, L("library.root_saving"));
        await api.updateLibraryRoot(root.id, { is_upload_target: !isTarget });
        await _renderLibraryRoots();
        showToast(!isTarget ? L("library.download_target_set") : L("library.download_target_cleared"), "info");
      } catch (err) {
        showToast(L("search.error", { msg: err.message }), "error");
      } finally {
        _setRootBusy(false);
      }
    });

    item.querySelector(".lib-root-auto")?.addEventListener("click", async (e) => {
      e.stopPropagation();
      try {
        _setRootBusy(true, L("library.root_saving"));
        await api.updateLibraryRoot(root.id, { auto_scan: !root.auto_scan });
        await _renderLibraryRoots();
        showToast(L(root.auto_scan ? "library.auto_folder_off" : "library.auto_folder_on"), "info");
      } catch (err) {
        showToast(L("search.error", { msg: err.message }), "error");
      } finally {
        _setRootBusy(false);
      }
    });

    item.querySelector(".lib-root-scan")?.addEventListener("click", async (e) => {
      e.stopPropagation();
      const baseMsg = L("library.root_scanning_path", { path: root.name });
      _setRootBusy(true, baseMsg);
      try {
        let scannedCount = 0;
        await api.scanLibraryRootStream(root.id, {
          onStart: (evt) => _setRootBusy(true, `${baseMsg} (0/${evt.total})`),
          onProgress: (evt) => _setRootBusy(true, `${baseMsg} (${evt.done}/${evt.total})`),
          onDone: (evt) => { scannedCount = evt.track_count || 0; }
        });
        await refreshLibrary();
        showToast(L("library.root_added_count", { count: scannedCount }), "info");
      } catch (err) {
        showToast(L("search.error", { msg: err.message }), "error");
      } finally {
        _setRootBusy(false);
      }
    });

    item.querySelector(".lib-root-covers")?.addEventListener("click", (e) => {
      e.stopPropagation();
      openCoversModal(root);
    });

    item.querySelector(".lib-root-waves")?.addEventListener("click", (e) => {
      e.stopPropagation();
      openWavesModal(root);
    });

    item.querySelector(".lib-root-delete")?.addEventListener("click", (e) => {
      e.stopPropagation();
      confirmAction({
        title: L("library.delete_root_title"),
        text: root.path || root.name,
        okText: L("action.delete"),
        onOk: async () => {
          await api.deleteLibraryRoot(root.id);
          await _renderLibraryRoots();
          await refreshLibrary({ force: true });
        },
      });
    });
    return item;
  }));
  // Rows are built after the app-wide pass in app.js, so their <select> would
  // stay native (system-drawn option list) without this.
  initCustomSelects(_libRootsList);
  const _perfAfterDom = performance.now();
  translatePage();
  const _perfEnd = performance.now();
  console.log(`[LibPerf] _renderLibraryRoots dom=${(_perfAfterDom - _perfAfterFetch).toFixed(0)}ms translate=${(_perfEnd - _perfAfterDom).toFixed(0)}ms total=${(_perfEnd - _perfStart).toFixed(0)}ms (canManage=${canManage}, rootsCount=${roots.length})`);
}

let _refreshLibraryInProgress = null;
let _libLoading = false;
let _meRedrawArmed = false;
let _drawnRoleSig = "";
// Drawn before /auth/me answers with the trusted user's remembered role; a
// redraw follows only if the confirmed role differs (it re-creates every row).
function _redrawWhenUserKnown() {
  if (authState.user || !window._mePromise) return;
  _drawnRoleSig = roleSignature(knownUser(null));
  if (_meRedrawArmed) return;
  _meRedrawArmed = true;
  window._mePromise.then((me) => {
    if (!me || roleSignature(me) === _drawnRoleSig) return;
    renderLibraryList();
    _renderLibraryRoots({ cacheFirst: true });
  }).catch(() => {});
}
// Set once the first load ends (data, offline snapshot or error). Before that an
// empty cache means "not read yet", not "empty library".
let _libSettled = false;
const LIB_SPINNER_DELAY_MS = 1000;
let _libAwaitStart = 0;
let _libSpinnerTimer = 0;
let _libInitialized = false;
let _lastSyncedRevision = "";
let _bgVersionCheckInProgress = null;

// The library arrives as one snapshot; its waves follow the same way, a page
// of peaks at a time, after the list is on screen. A kilobyte a track, so this
// waits for the library itself and yields to everything the listener does.
const WAVE_SYNC_DELAY_MS = 4000;
let _waveSyncStarted = false;

function _waveSyncWanted() {
  if (Settings.get("sf_waveform_sync", true) === false) return false;
  return _waveWanted();
}

async function _syncWaveforms() {
  if (_waveSyncStarted || !_waveSyncWanted()) return;
  _waveSyncStarted = true;
  try {
    const [store, roots] = await Promise.all([
      import("../player/waveform-store.js"),
      api.libraryRoots(),
    ]);
    for (const root of roots || []) {
      if (!_waveSyncWanted()) return;
      const stored = await store.syncRoot(root.id);
      if (stored) console.log(`[Waveform] ${root.name}: ${stored} wave(s) kept on this device`);
    }
  } catch {
    _waveSyncStarted = false;          // a failed pass may be retried next load
  }
}

export async function refreshLibrary({ force = false, tabEntry = false } = {}) {
  if (_libInitialized && !force) {
    const dv = document.querySelector('[data-view="downloads"]');
    if (dv && !dv.hidden) {
      // On a tab entry the sf:view_change listener redraws only if something changed while hidden.
      if (!tabEntry) renderLibraryList();
      if (_libraryChromeStale) {
        _libraryChromeStale = false;
        _renderLibraryRoots().catch((e) => console.warn("[Library] roots refresh failed", e));
      }
    }
    _bgVersionCheck();
    return;
  }
  if (_refreshLibraryInProgress) return _refreshLibraryInProgress;
  _refreshLibraryInProgress = _runRefreshLibrary();
  _refreshLibraryInProgress.finally(() => {
    _refreshLibraryInProgress = null;
    _libInitialized = true;
    setTimeout(_syncWaveforms, WAVE_SYNC_DELAY_MS);
  });
  return _refreshLibraryInProgress;
}

async function _bgVersionCheck({ afterTask = false } = {}) {
  if (_bgVersionCheckInProgress) return _bgVersionCheckInProgress;
  _bgVersionCheckInProgress = (async () => {
    try {
      const version = await api.libraryVersion();
      const revisionKey = _libraryRevisionKey(version);
      // A finished download may land before the revision it produced was seen
      // here, so that path compares against the stored snapshot instead.
      if (!afterTask && revisionKey && revisionKey === _lastSyncedRevision) return;
      // Meta record only: the tracks are read from IndexedDB just when memory
      // cannot serve as the delta base.
      const snapshot = await _readLibrarySnapshotMeta();
      if (snapshot?.version === revisionKey) {
        // Snapshot already up-to-date in IDB; sync libState from it so the in-memory
        // copy doesn't lag behind background warmup that may have refreshed the snapshot.
        const snapshotLen = Array.isArray(snapshot.tracks) ? snapshot.tracks.length : -1;
        const memoryLen = Array.isArray(libState.cache.all) ? libState.cache.all.length : -1;
        if (snapshotLen >= 0 && snapshotLen !== memoryLen) {
          const tracks = await _readSnapshotTracks(snapshot);
          if (Array.isArray(tracks)) {
            libState.cache.all = tracks;
            libState.knownTotal = tracks.length;
            warmLibrarySearchIndex(tracks);
            _setLibCountAll(tracks.length);
            updateLibBadge(tracks.length);
            _rebuildDownloadedMap();
            const dv = document.querySelector('[data-view="downloads"]');
            if (dv && !dv.hidden) _renderLibraryListWhenSettled();
          }
        }
        _lastSyncedRevision = revisionKey;
        if (afterTask) _refreshLibraryChromeIdle();
        return;
      }
      if (snapshot?.versionPayload && _deltaBaseMatches(snapshot)) try {
        const delta = await api.libraryDelta(snapshot.versionPayload);
        if (!delta.full_sync_required) {
          // Memory is a valid base only while it holds exactly the stored revision;
          // a partial cold-fetch page never is.
          const memoryIsBase = !libState.isPartial && libState.cache.all?.length
            && _lastSyncedRevision === snapshot.version;
          const base = memoryIsBase ? libState.cache.all : await _readSnapshotTracks(snapshot);
          const merged = Array.isArray(base) ? _mergeLibraryDelta(base, delta) : null;
          if (merged) {
            _applyMergedLibrary(merged, revisionKey, version, { afterTask });
            return;
          }
        }
      } catch (e) {
        console.warn("[Library] bg delta failed, full reload", e);
      }
      const fresh = (await fetchLibraryStream({ revisionKeyOf: _libraryRevisionKey })).tracks;
      libState.cache.all = fresh;
      libState.isPartial = false;
      libState.knownTotal = fresh.length;
      warmLibrarySearchIndex(fresh);
      _setLibCountAll(fresh.length);
      updateLibBadge(fresh.length);
      _rebuildDownloadedMap();
      const dv = document.querySelector('[data-view="downloads"]');
      if (dv && !dv.hidden) _renderLibraryListWhenSettled();
      _lastSyncedRevision = revisionKey;
      if (afterTask) {
        _refreshLibraryChromeIdle();
        runIdle(() => window.dispatchEvent(new CustomEvent("sf:library_cache_ready", { detail: { count: fresh.length } })));
      }
    } catch (e) {
      console.warn("[Library] bg version check failed", e);
    }
  })();
  _bgVersionCheckInProgress.finally(() => { _bgVersionCheckInProgress = null; });
  return _bgVersionCheckInProgress;
}

// Everything after the merge that is not the list itself waits for idle: the
// snapshot write, the downloaded-map rebuild, listeners of the cache event.
function _applyMergedLibrary(merged, revisionKey, version, { afterTask = false } = {}) {
  libState.cache.all = merged;
  libState.isPartial = false;
  libState.knownTotal = merged.length;
  _lastSyncedRevision = revisionKey;
  _setLibCountAll(merged.length);
  updateLibBadge(merged.length);
  warmLibrarySearchIndex(merged);
  const dv = document.querySelector('[data-view="downloads"]');
  if (dv && !dv.hidden) _renderLibraryListWhenSettled();
  runIdle(() => {
    if (libState.cache.all !== merged) return;
    saveLibrarySnapshot(revisionKey, merged, version.versionPayload || version).catch(() => {});
  });
  runIdle(() => { if (libState.cache.all === merged) _rebuildDownloadedMap(); });
  if (afterTask) {
    _refreshLibraryChromeIdle();
    runIdle(() => window.dispatchEvent(new CustomEvent("sf:library_cache_ready", { detail: { count: merged.length } })));
  }
}

// A finished download used to redraw roots and reload labels through the full
// refresh; the light path does it in idle, and only for a visible library.
let _libraryChromeStale = false;

function _refreshLibraryChromeIdle() {
  runIdle(async () => {
    try {
      await loadLabels();
      const dv = document.querySelector('[data-view="downloads"]');
      if (!dv || dv.hidden) { _libraryChromeStale = true; return; }
      _libraryChromeStale = false;
      await _renderLibraryRoots();
      _renderLibraryListWhenSettled();
    } catch (e) {
      console.warn("[Library] chrome refresh failed", e);
    }
  });
}

// Changes made on other devices (new downloads, 18+ flags hiding tracks from
// children) only surface via a version check, which otherwise runs just on
// view switches. Re-check on tab return; no-op until the first
// refreshLibrary completed (auth + initial sync done).
document.addEventListener("visibilitychange", () => {
  if (!_libInitialized || document.hidden) return;
  // Returning to the app is the same audible pinch point as leaving it: let the
  // version check wait for idle instead of racing the audio thread.
  runWhenVisibleStaggered("library.version", () => _bgVersionCheck());
});

// The admin changed what this user may see — resync right away instead of
// waiting for a view switch, a tab return or a re-login.
busEvents.addEventListener("library_access_changed", () => {
  _lastSyncedRevision = null;
  if (!_libInitialized) return;
  runIdle(() => _bgVersionCheck());
});

// True once a list was drawn after the last library data landed; the chrome pass
// (roots, labels) then redraws only if it changed something the list shows.
let _listFresh = false;

function _chromeSig() {
  let assigned = 0;
  for (const id in libState.trackLabels) assigned += libState.trackLabels[id].length + 1;
  return `${rootNamesSig()}#${JSON.stringify(libState.labels)}#${assigned}#${[...libState.excludedLabelIds].join(",")}`;
}

async function _runRefreshLibrary() {
  _libLoading = true;
  initDOM();
  // LibPerf: phase tracker
  const _perfT0 = performance.now();
  const _perfMark = (name) => console.log(`[LibPerf] _runRefreshLibrary +${(performance.now() - _perfT0).toFixed(0)}ms ${name}`);
  _perfMark("start");
  if (!libState.cache.all?.length) {
    _warmRememberedPageCovers();
    renderLibraryList();
  }

  async function applyLibraryTracks(all, { subtitle = true } = {}) {
    const _t0 = performance.now();
    _libLoading = false;
    _libSettled = true;
    libState.loadFailed = false;
    libState.cache.all = all;
    _listFresh = false;
    libState.isPartial = false;
    libState.knownTotal = all.length;
    const _tAfterState = performance.now();
    warmLibrarySearchIndex(all);
    const _tAfterWarm = performance.now();
    _setLibCountAll(all.length);
    updateLibBadge(all.length);
    const _tAfterBadge = performance.now();
    window.dispatchEvent(new CustomEvent('sf:library_cache_ready', { detail: { count: all.length } }));
    const _tAfterEvent = performance.now();
    if (subtitle && _libSubtitle) {
      _libSubtitle.textContent = all.length ? L("library.tracks_in_folder", { count: all.length }) : L("library.empty");
      _libSubtitle.removeAttribute("data-i18n");
    }
    const _tAfterSubtitle = performance.now();
    _rebuildDownloadedMap();
    const _tAfterRebuild = performance.now();
    console.log(`[LibPerf] applyLibraryTracks count=${all.length} state=${(_tAfterState - _t0).toFixed(0)}ms warm=${(_tAfterWarm - _tAfterState).toFixed(0)}ms badge=${(_tAfterBadge - _tAfterWarm).toFixed(0)}ms event=${(_tAfterEvent - _tAfterBadge).toFixed(0)}ms subtitle=${(_tAfterSubtitle - _tAfterEvent).toFixed(0)}ms rebuild=${(_tAfterRebuild - _tAfterSubtitle).toFixed(0)}ms total=${(_tAfterRebuild - _t0).toFixed(0)}ms`);
  }

  async function syncLibraryDelta(snapshot, version) {
    const revisionKey = _libraryRevisionKey(version);
    if (snapshot && snapshot.versionPayload && _deltaBaseMatches(snapshot)) {
      try {
        const delta = await api.libraryDelta(snapshot.versionPayload);
        // Same guard as _bgVersionCheck: a partial cold-fetch page is not a
        // valid delta base — fall through to a full fetch.
        const all = (!libState.isPartial && libState.cache.all?.length)
          ? libState.cache.all
          : await readLibraryTracks(snapshot).catch(() => null);
        const updated = (!delta.full_sync_required && Array.isArray(all))
          ? _mergeLibraryDelta(all, delta)
          : null;
        if (updated) {
          saveLibrarySnapshot(revisionKey, updated, version.versionPayload || version).catch(() => {});
          try { localStorage.removeItem("sf_library_cache_v1"); } catch {}
          return updated;
        }
      } catch (e) {
        console.warn("Delta sync failed, falling back to full sync", e);
      }
    }
    return (await fetchLibraryStream({ revisionKeyOf: _libraryRevisionKey })).tracks;
  }

  async function finishLibraryChrome({ settledRender = false } = {}) {
    const _t0 = performance.now();
    const _sigBefore = _chromeSig();
    await _renderLibraryRoots({ cacheFirst: true });
    const _tRoots = performance.now();
    await loadLabels({ cacheFirst: true });
    const _tLabels = performance.now();
    if (settledRender && _listFresh && _chromeSig() === _sigBefore) {
      console.log("[LibPerf] finishLibraryChrome: nothing the list shows changed, no redraw");
    } else if (settledRender) _renderLibraryListWhenSettled();
    else renderLibraryList();
    console.log(`[LibPerf] finishLibraryChrome roots=${(_tRoots - _t0).toFixed(0)}ms labels=${(_tLabels - _tRoots).toFixed(0)}ms render=${(performance.now() - _tLabels).toFixed(0)}ms settled=${settledRender}`);
  }

  // If the background warmup already filled the cache, render instantly, then quietly check the version
  if (libState.cache.all?.length > 0) {
    _perfMark(`warmCache hit count=${libState.cache.all.length}`);
    _libSubtitle.textContent = L("library.scanning");
    renderLibraryList();
    // Check for staleness asynchronously — don't block the UI
    api.libraryVersion().then(async (version) => {
      const revisionKey = _libraryRevisionKey(version);
      const idb = await _readLibrarySnapshotTracks();
      const snapshot = idb?.snapshot || null;
      if (snapshot?.version !== revisionKey) {
        const all = await syncLibraryDelta(snapshot, version);
        await applyLibraryTracks(all);
        await finishLibraryChrome({ settledRender: true });
      } else {
        await finishLibraryChrome({ settledRender: true });
      }
      _lastSyncedRevision = revisionKey;
    }).catch((e) => console.warn("refreshLibrary background version check failed", e));
    return;
  }

  _libSubtitle.textContent = L("library.scanning");

  try {
    let snapshot, cachedTracks;
    const _tIdb = performance.now();
    if (_earlyIdbPromise || window._mePromise) {
      const idb = await _getEarlyIdbPromise().catch(() => null);
      _earlyIdbPromise = null;
      snapshot = idb?.snapshot || null;
      cachedTracks = idb?.tracks || null;
    } else {
      const idb = await _readLibrarySnapshotTracks();
      snapshot = idb?.snapshot || null;
      cachedTracks = idb?.tracks || null;
    }
    _perfMark(`IDB snapshot read ${(performance.now() - _tIdb).toFixed(0)}ms hit=${Array.isArray(cachedTracks)} count=${cachedTracks?.length ?? 0}`);

    // Show cached snapshot immediately; background revision check reconciles
    // stale data via delta sync. Never null cachedTracks on count mismatch —
    // expectedCount from /version doesn't account for downloads+roots dedup,
    // so a mismatch is common and would hide the list until the full fetch lands.
    // The /version roundtrip runs strictly AFTER the cached render: on a slow
    // link it takes seconds and must never gate the snapshot.
    // snapshot.versionPayload stays the delta base as stored — patching it
    // with the fresh version would diff current-vs-current and persist the
    // stale list under the new revision.
    if (Array.isArray(cachedTracks)) {
      _perfMark("path=cachedSnapshot → apply + bg sync");
      await applyLibraryTracks(cachedTracks);
      // The snapshot is local and complete — draw it before roots and labels,
      // which are round-trips. A label
      // scope narrows the list, so that one case still waits for them.
      const labelScoped = libState.activeLabel !== null || libState.excludedLabelIds.size > 0;
      if (!labelScoped) {
        renderLibraryList();
        _perfMark("cachedSnapshot list rendered (UI visible)");
        finishLibraryChrome({ settledRender: true })
          .catch((e) => console.warn("library chrome failed", e));
      } else {
        await finishLibraryChrome();
        _perfMark("cachedSnapshot chrome done (UI visible)");
      }

      api.libraryVersion().then(async (version) => {
        const revisionKey = _libraryRevisionKey(version);
        if (snapshot?.version !== revisionKey) {
          const _tDelta = performance.now();
          const fresh = await syncLibraryDelta(snapshot, version);
          console.log(`[LibPerf] background syncLibraryDelta ${(performance.now() - _tDelta).toFixed(0)}ms count=${fresh.length}`);
          await applyLibraryTracks(fresh);
          await finishLibraryChrome({ settledRender: true });
        } else {
          console.log("[LibPerf] background revision matches snapshot — no resync");
        }
        _lastSyncedRevision = revisionKey;
      }).catch((e) => console.warn("refreshLibrary background version check failed", e));
      return;
    }

    _perfMark("path=coldFetch → version + library(limit=100)");
    const [version, firstPage] = await Promise.all([
      api.libraryVersion(),
      api.library(null, { limit: 100 }),
    ]);
    _perfMark(`firstPage arrived count=${firstPage.length}`);

    const totalFromVersion = _libraryCountFromVersion(version);
    const knownTotal = totalFromVersion || parseInt(localStorage.getItem("sf_lib_badge") || "0", 10) || firstPage.length;
    libState.loadFailed = false;
    _libSettled = true;
    libState.cache.all = firstPage.map(Track.fromFull);
    libState.isPartial = knownTotal > firstPage.length;
    libState.knownTotal = knownTotal;
    const _tColdWarmStart = performance.now();
    warmLibrarySearchIndex(firstPage);
    const _tColdAfterWarm = performance.now();
    updateLibBadge(knownTotal);
    _setLibCountAll(knownTotal);
    window.dispatchEvent(new CustomEvent("sf:library_cache_ready", { detail: { count: knownTotal } }));
    const _tColdAfterEvent = performance.now();
    _rebuildDownloadedMap();
    console.log(`[LibPerf] coldFetch firstPage apply warm=${(_tColdAfterWarm - _tColdWarmStart).toFixed(0)}ms event=${(_tColdAfterEvent - _tColdAfterWarm).toFixed(0)}ms rebuild=${(performance.now() - _tColdAfterEvent).toFixed(0)}ms`);
    await finishLibraryChrome();
    _perfMark(`coldFetch firstPage UI visible (partial=${libState.isPartial})`);

    (async () => {
      const _tFull = performance.now();
      try {
        const streamed = await fetchLibraryStream({ revisionKeyOf: _libraryRevisionKey });
        const fresh = streamed.tracks;
        console.log(`[LibPerf] background full library streamed ${(performance.now() - _tFull).toFixed(0)}ms count=${fresh.length}`);
        const revisionKey = streamed.revisionKey || _libraryRevisionKey(version);
        await applyLibraryTracks(fresh);
        const dv = document.querySelector('[data-view="downloads"]');
        if (dv && !dv.hidden) _renderLibraryListWhenSettled();
        _lastSyncedRevision = revisionKey;
        console.log(`[LibPerf] background full library DONE total=${(performance.now() - _tFull).toFixed(0)}ms`);
      } catch (e) {
        console.warn("Background full library load failed", e);
      }
    })();
  } catch (e) {
    // Try loading from IndexedDB if the network failed
    try {
      const idb = await _readLibrarySnapshotTracks();
      const all = idb?.tracks || null;
      if (all) {
        _libLoading = false;
        _libSettled = true;
        libState.cache.all = all;
        libState.isPartial = false;
        libState.knownTotal = all.length;
        warmLibrarySearchIndex(all);
        libState.loadFailed = false;
        console.log("[Library] Offline mode: loaded from IndexedDB snapshot");
        _setLibCountAll(all.length);
        updateLibBadge(all.length);
        _libSubtitle.textContent = L("library.offline_mode") || "Offline Mode";
        _rebuildDownloadedMap();
        await _renderLibraryRoots();
        await loadLabels();
        renderLibraryList();
        return;
      }
    } catch (cacheErr) { console.error("Cache recovery failed:", cacheErr); }

    _libLoading = false;
    _libSettled = true;
    libState.loadFailed = true;
    _libSubtitle.textContent = L("library.load_error");
    if (_libList) {
        _libList.innerHTML = `<div class="error-msg">${L("search.error", { msg: e.message })}</div>`;
    }
  }
}

// Sorting the merged list keeps device files in date order with the rest
// instead of dumping them after the last page. Memoised, because the scoped
// list is rebuilt on every render.
let _mergedDeviceCache = { server: null, device: null, out: null };

// Most files on a phone are copies of what the server already holds, and the
// server's artwork is usually sitting in the image cache already. Borrowing it
// costs no traffic, no /api/covers/render and no canvas: the row lights up from
// cache instead of being drawn a second time.
function _adoptServerCovers(serverTracks) {
  if (!_deviceTracks.length) return;
  const byMeta = new Map();
  for (const track of serverTracks) {
    if (!track.has_cover) continue;
    const key = _trackMetaKey(track);
    if (key && key !== ":" && !byMeta.has(key)) byMeta.set(key, track);
  }
  if (!byMeta.size) return;
  let adopted = 0;
  for (const device of _deviceTracks) {
    const twin = byMeta.get(_trackMetaKey(device));
    if (!twin) continue;
    const url = _trackCoverUrl(twin);
    if (!url) continue;
    device.cover_url = url;
    device.cover_hash = twin.cover_hash || null;
    device.cover_from_server = true;
    adopted += 1;
  }
  if (adopted) console.debug(`[Library] ${adopted} device track(s) reuse server artwork`);
}

function _mergeDeviceTracks(serverTracks) {
  if (_mergedDeviceCache.server === serverTracks && _mergedDeviceCache.device === _deviceTracks) {
    return _mergedDeviceCache.out;
  }
  _adoptServerCovers(serverTracks);
  const out = serverTracks.concat(_deviceTracks).sort(_compareLibraryTrackOrder);
  _mergedDeviceCache = { server: serverTracks, device: _deviceTracks, out };
  return out;
}

let _localFolderCache = { all: null, device: null, out: [] };

// The shell lists the phone's tracks inside the library; a browser keeps them apart.
function _libraryDeviceTracks() {
  const all = libState.cache.all || [];
  if (_localFolderCache.all === all && _localFolderCache.device === _deviceTracks) return _localFolderCache.out;
  let out = all.filter(isDeviceTrack);
  if (_deviceTracks.length) out = out.concat(_deviceTracks).sort(_compareLibraryTrackOrder);
  _localFolderCache = { all, device: _deviceTracks, out };
  return out;
}

setLocalFolderSource(_libraryDeviceTracks);
setDeviceTwinSource(() => ({ server: libState.cache.all || [], device: _libraryDeviceTracks() }));

function _inExcludedFolder(t) {
  const k = trackLabelKey(t);
  if (k == null) return false;
  return (libState.trackLabels[k] || []).some((lid) => libState.excludedLabelIds.has(lid));
}

function _getScopedTracks({ label = libState.activeLabel, everywhere = _searchEverywhereActive() } = {}) {
  if (!libState.cache.all) return _deviceTracks.length ? [..._deviceTracks] : [];
  const searchEverywhere = everywhere;
  const localActive = !searchEverywhere && isLocalFolder(label);
  const localHidden = !searchEverywhere && label === null && libState.excludedLabelIds.has(LOCAL_FOLDER_ID);
  let allTracks;
  if (localActive) {
    allTracks = _libraryDeviceTracks();
  } else if (!searchEverywhere && label !== null && libState.activeLabelTrackIds !== null) {
    allTracks = libState.cache.all.filter((t) => { const k = trackLabelKey(t); return k != null && libState.activeLabelTrackIds.has(k); });
    // Device tracks are not in cache.all; where folders are local they belong to them too.
    if (localLabelsOn()) allTracks = allTracks.concat(_libraryDeviceTracks().filter((t) => libState.activeLabelTrackIds.has(trackLabelKey(t))));
    allTracks = inFolderOrder(label, allTracks);
  } else {
    allTracks = libState.cache.all;
    if (!searchEverywhere && libState.excludedLabelIds.size > 0) {
      allTracks = allTracks.filter((t) => !_inExcludedFolder(t));
    }
    if (localHidden) allTracks = allTracks.filter((t) => !isDeviceTrack(t));
  }
  if (_isOwnTracksOnly()) {
    allTracks = allTracks.filter(_isTrackOwnedByCurrentUser);
  }
  // A label filter is a server-side notion; device tracks have no labels, so
  // they only join the unfiltered listing.
  if (_deviceTracks.length && !localHidden && (searchEverywhere || label === null)) {
    allTracks = _mergeDeviceTracks(allTracks);
    // Folders hidden from "All tracks" hide the device rows put in them too.
    if (!searchEverywhere && libState.excludedLabelIds.size > 0) {
      allTracks = allTracks.filter((t) => !isDeviceTrack(t) || !_inExcludedFolder(t));
    }
  }
  // A track on both sides is listed once, as the server's row (it plays the phone's file).
  if ((searchEverywhere || label === null) && _libraryDeviceTracks().length) {
    allTracks = allTracks.filter((t) => !isShadowedByServer(t));
  }
  return allTracks;
}

function _trackMetaKey(t) {
  return _dlKey(t.artist, t.title || t.filename);
}

function _duplicateKeyCounts(tracks) {
  const counts = new Map();
  const hashCounts = new Map();
  for (const t of tracks) {
    if (t.file_hash) {
      hashCounts.set(t.file_hash, (hashCounts.get(t.file_hash) || 0) + 1);
    }
    const key = _trackMetaKey(t);
    if (!key || key === ":") continue;
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return { counts, hashCounts };
}

function _isBadMeta(t) {
  const title = (t.title || "").trim();
  const artist = (t.artist || "").trim();
  return !title || !artist || title === t.filename;
}

function _isRecentTrack(t) {
  const ts = Number(t.mtime || 0) * 1000;
  if (!ts) return false;
  return Date.now() - ts <= 7 * 24 * 60 * 60 * 1000;
}

function _trackFolderPath(t) {
  if (t.folder_path !== undefined && t.folder_path !== null) return t.folder_path;
  const p = t.library_rel_path || t.rel_path || "";
  const idx = p.lastIndexOf("/");
  return idx > 0 ? p.slice(0, idx) : "";
}

function _applySmartFilter(tracks) {
  const filter = libState.smartFilter || "all";
  if (filter === "all" || filter === "folders") return tracks;
  if (filter === "18plus") return tracks.filter((t) => t.is_18plus);
  if (filter === "no_cover") return tracks.filter((t) => !t.has_cover);
  if (filter === "bad_meta") return tracks.filter(_isBadMeta);
  if (filter === "recent") return tracks.filter(_isRecentTrack);
  if (filter === "duplicates") {
    const { counts, hashCounts } = _duplicateKeyCounts(tracks);
    return tracks.filter((t) => {
      if (t.file_hash && hashCounts.get(t.file_hash) > 1) return true;
      const key = _trackMetaKey(t);
      return key && key !== ":" && counts.get(key) > 1;
    });
  }
  return tracks;
}

function _syncSmartFilterActive() {
  const box = document.querySelector("#libSmartFilters");
  if (!box) return;
  for (const btn of box.querySelectorAll(".lib-smart-filter")) {
    const filter = btn.dataset.filter || "all";
    btn.classList.toggle("active", filter === (libState.smartFilter || "all"));
  }
}

function _updateSmartFilterCounts() {
  const box = document.querySelector("#libSmartFilters");
  if (!box) return;
  // These badges cost ~8 full passes over the whole in-memory library and this
  // runs on every render, including every page turn. The panel starts hidden and
  // recomputes the moment it is opened (libSettingsBtn), so while it is closed
  // only the cheap active-state sync is owed.
  if (box.hidden) { _syncSmartFilterActive(); return; }
  const tracks = _getScopedTracks();
  const { counts: nameCounts, hashCounts } = _duplicateKeyCounts(tracks);
  const counts = {
    all: tracks.length,
    no_cover: tracks.filter((t) => !t.has_cover).length,
    bad_meta: tracks.filter(_isBadMeta).length,
    duplicates: tracks.filter((t) => {
      if (t.file_hash && hashCounts.get(t.file_hash) > 1) return true;
      const key = _trackMetaKey(t);
      return key && key !== ":" && nameCounts.get(key) > 1;
    }).length,
    recent: tracks.filter(_isRecentTrack).length,
    "18plus": tracks.filter((t) => t.is_18plus).length,
  };
  const dedupOn = _dedupActive();
  for (const btn of box.querySelectorAll(".lib-smart-filter")) {
    const filter = btn.dataset.filter || "all";
    // With server dedup the client no longer holds the hidden copies, so the
    // "Duplicates" viewer is meaningless — hide the chip while dedup is active.
    if (filter === "duplicates") btn.hidden = dedupOn;
    if (filter === "18plus") btn.hidden = !hasAdultMarks();
    btn.classList.toggle("active", filter === (libState.smartFilter || "all"));
    const badge = btn.querySelector("b");
    if (badge) badge.textContent = String(counts[filter] ?? 0);
  }
}


function _getFilteredTracks(scopedTracks = null) {
  const allTracks = scopedTracks || _getScopedTracks();
  let tracks = _applySmartFilter(allTracks);
  // Duplicate collapse is now server-side (api.library sends dedup_hash/dedup_meta;
  // the server never returns the hidden copies), so no client-side pass here.
  // Collapse to cached-only only on genuine OS-offline, never on the heuristic
  // "unavailable" — a health-probe timeout under socket pressure isn't server death.
  if (getServerState() === "offline" && Settings.get("sf_offline_only") === true) {
    tracks = tracks.filter(hasCachedPlayableSource);
  } else if (isNativeShell() && isAutonomousMode()) {
    // The APK's shell reaches the server itself, so "unavailable" there is a real
    // refusal: list only what plays — phone files, their server twins, cached tracks.
    tracks = tracks.filter(hasCachedPlayableSource);
  }
  return _filterLibTracks(tracks);
}

function _trackSearchText(t) {
  if (t._libSearchText) return t._libSearchText;
  const text = searchTextOf(t, `${formatDuration(t.duration)} ${formatBytes(t.size)} ${t.ext || ""}`);
  // Records are replaced, never edited in place, so no stamp; non-enumerable
  // keeps the index out of the IndexedDB snapshot and of JSON copies.
  Object.defineProperty(t, "_libSearchText", { value: text, writable: true, configurable: true, enumerable: false });
  return text;
}

function _runIdle(fn, timeout = 1000) {
  if ("requestIdleCallback" in window) {
    window.requestIdleCallback(fn, { timeout });
    return;
  }
  setTimeout(fn, 0);
}

export function warmLibrarySearchIndex(tracks = libState.cache.all) {
  const list = Array.isArray(tracks) ? tracks : [];
  const run = ++_librarySearchIndexRun;
  let index = 0;

  // Slices bounded by time, not count, and none in the first seconds of a restore.
  const step = (deadline) => {
    if (run !== _librarySearchIndexRun) return;
    const until = performance.now() + Math.min(8, deadline?.timeRemaining?.() ?? 8);
    while (index < list.length && performance.now() < until) _trackSearchText(list[index++]);
    if (index < list.length) _runIdle(step);
  };

  setTimeout(() => _runIdle(step), Math.max(0, 3000 - performance.now()));
}

export function _filterLibTracks(tracks) {
  return libState.query ? filterByQuery(tracks, libState.query, _trackSearchText) : tracks;
}

function _getMatchingLabels() {
  if (!libState.query) return [];
  if (libState.activeLabel !== null && !_searchEverywhereActive()) return [];

  return libState.labels
    .filter((l) => matchesName(l.name, libState.query))
    .sort((a, b) => {
      const q = libState.query.toLowerCase();
      const an = a.name.toLowerCase();
      const bn = b.name.toLowerCase();
      if (an === q && bn !== q) return -1;
      if (bn === q && an !== q) return 1;
      if (an.startsWith(q) && !bn.startsWith(q)) return -1;
      if (bn.startsWith(q) && !an.startsWith(q)) return 1;
      return an.localeCompare(bn);
    });
}

function renderFolderResult(label) {
  const el = document.createElement("div");
  el.className = "lib-folder-result";
  el.innerHTML = `
    <div class="lib-folder-result-icon">
      <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <path d="M3 6h18M3 12h12M3 18h8"/><circle cx="17" cy="17" r="3"/><path d="M20 17v-7"/>
      </svg>
    </div>
    <div class="lib-folder-result-name">${escapeHtml(label.name)}</div>
    <div class="lib-folder-result-count">${label.track_count}</div>
  `;
  el.addEventListener("click", () => {
    libState.activeLabel = label.id;
    libState.activeLabelTrackIds = new Set(
      Object.entries(libState.trackLabels)
        .filter(([, lids]) => lids.includes(label.id))
        .map(([did]) => parseLabelKey(did))
    );
    libState.page = 1;
    libState.query = "";
    const inp = document.querySelector("#libSearchInput");
    if (inp) inp.value = "";
    renderFolderTabs();
    renderLibraryList();
  });
  return el;
}

export function _detachLibCoverPoolFrom(tracksBox) {
  const pool = new Map();
  if (!tracksBox) return pool;
  for (const img of tracksBox.querySelectorAll("img[data-lib-cover]")) {
    const k = img.dataset.libCover;
    if (k) {
      pool.set(k, img);
    }
  }
  return pool;
}

// ---- Folders view -----------------------------------------------------------
// The tree is derived from the same in-memory set the flat list renders, the way
// the Lab explorer does it: no /api/library/folders round-trip per keystroke,
// and the counts match the list by construction (server dedup included).

let _folderTree = { src: null, key: "", nodes: null };
let _folderViewPath = "";

// _getScopedTracks() hands back a fresh array whenever a filter is on, so array
// identity alone would rebuild the tree on every keystroke. Key the cache on
// what actually shapes that array instead.
function _folderScopeKey() {
  const everywhere = _searchEverywhereActive();
  const label = everywhere ? "all" : String(libState.activeLabel ?? "all");
  const excluded = everywhere ? "" : [...libState.excludedLabelIds].sort().join(",");
  return `${label}:${libState.activeLabelTrackIds?.size ?? -1}|${excluded}|${_isOwnTracksOnly() ? 1 : 0}|${_deviceTracks.length}`;
}

function _normFolderPath(p) {
  return String(p || "").replace(/\\/g, "/").replace(/\/{2,}/g, "/").replace(/^\/+|\/+$/g, "");
}

function _buildFolderTree(tracks) {
  const key = _folderScopeKey();
  if (_folderTree.nodes && _folderTree.src === libState.cache.all && _folderTree.key === key) {
    return _folderTree.nodes;
  }
  const nodes = new Map();
  const node = (path) => {
    let n = nodes.get(path);
    if (!n) nodes.set(path, (n = { path, count: 0, plus: 0, children: new Set(), tracks: [] }));
    return n;
  };
  const root = node("");
  for (const t of tracks) {
    const fp = _normFolderPath(_trackFolderPath(t));
    const plus = t.is_18plus ? 1 : 0;
    node(fp).tracks.push(t);
    root.count += 1;
    root.plus += plus;
    let prefix = "";
    for (const part of (fp ? fp.split("/") : [])) {
      const parent = prefix;
      prefix = prefix ? `${prefix}/${part}` : part;
      const child = node(prefix);
      child.count += 1;
      child.plus += plus;
      node(parent).children.add(prefix);
    }
  }
  _folderTree = { src: libState.cache.all, key, nodes };
  return nodes;
}

// is_18plus is flipped in place on the cached track objects, so array identity
// alone cannot tell the memoized tree that its counts went stale.
function _invalidateFolderTree() {
  _folderTree = { src: null, key: "", nodes: null };
}

function _compareFolderPaths(a, b) {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
}

function _folderDescendantPaths(nodes, path) {
  const prefix = path ? `${path}/` : "";
  const out = [];
  for (const p of nodes.keys()) {
    if (!p || (path && !p.startsWith(prefix))) continue;
    out.push(p);
  }
  return out.sort(_compareFolderPaths);
}

function _folderSubtreeTracks(nodes, path) {
  const byPath = (a, b) => _compareFolderPaths(a.rel_path || a.filename || "", b.rel_path || b.filename || "");
  const out = [...(nodes.get(path)?.tracks || [])].sort(byPath);
  for (const p of _folderDescendantPaths(nodes, path)) {
    if (p !== path) out.push(...[...(nodes.get(p)?.tracks || [])].sort(byPath));
  }
  return out;
}

function _openFolderPath(path) {
  _folderViewPath = _normFolderPath(path);
  libState.page = 1;
  renderLibraryList();
  window.scrollTo({ top: 0, behavior: "smooth" });
}

function _renderFolderCrumbs(rootCount) {
  const bar = document.createElement("div");
  bar.className = "lib-fgr-crumbs";

  if (_folderViewPath) {
    const back = document.createElement("button");
    back.type = "button";
    back.className = "btn btn-ghost lib-fgr-btn lib-fgr-back";
    back.setAttribute("aria-label", L("lab.back"));
    back.innerHTML = `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 18l-6-6 6-6"/></svg>`;
    back.addEventListener("click", () => _openFolderPath(_folderViewPath.split("/").slice(0, -1).join("/")));
    bar.appendChild(back);
  }

  const crumbs = document.createElement("div");
  crumbs.className = "lph-crumbs";
  const parts = _folderViewPath ? _folderViewPath.split("/") : [];
  const crumb = (label, path, isLast) => {
    const el = document.createElement("span");
    el.className = "lph-crumb";
    el.textContent = label;
    if (!isLast) el.addEventListener("click", () => _openFolderPath(path));
    return el;
  };
  crumbs.appendChild(crumb(L("library.all_folders"), "", parts.length === 0));
  let acc = "";
  parts.forEach((part, i) => {
    acc = acc ? `${acc}/${part}` : part;
    const sep = document.createElement("span");
    sep.className = "lph-crumb-sep";
    sep.textContent = "/";
    crumbs.appendChild(sep);
    crumbs.appendChild(crumb(part, acc, i === parts.length - 1));
  });
  bar.appendChild(crumbs);

  const count = document.createElement("span");
  count.className = "lib-fgr-count";
  count.textContent = rootCount;
  bar.appendChild(count);
  return bar;
}

// Shared by the row's "…" button and by the right-click menu, so the two sets
// of items can never drift apart.
function openFolderGroupMenu(anchor, { nodes, folderPath, leaf, canSee18, btn18 }, align = "end") {
  const tracks = _folderSubtreeTracks(nodes, folderPath);
  toggleDropdown(anchor, () => {
    const menu = document.createElement("div");
    menu.className = "lib-ctx-menu";

    const playItem = document.createElement("button");
    playItem.type = "button";
    playItem.className = "lib-ctx-menu-item";
    playItem.innerHTML = `<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" stroke="none" style="margin-right:8px; opacity:0.8;"><path d="M8 5v14l11-7z"/></svg> ${L("lab.play_all")}`;
    playItem.addEventListener("click", (ev) => {
      ev.stopPropagation();
      removeCustomDropdown();
      if (!tracks.length) return;
      // forcePlay: without it a click on the folder whose first track is already
      // current degrades to play/pause and the folder queue never lands.
      playLocal(tracks[0], tracks, { forcePlay: true });
    });
    menu.appendChild(playItem);

    menu.append(...menuNodes([
      { label: L("playlist.play_next"), icon: ICONS.next, run: () => playTracksNext(tracks.map(normalizeLocal)) },
      { label: L("curate.to_playlist_end"), icon: ICONS.last, run: () => playTracksLast(tracks.map(normalizeLocal)) },
    ]));

    menu.appendChild(_makeDivider());

    const folderItem = document.createElement("button");
    folderItem.type = "button";
    folderItem.className = "lib-ctx-menu-item";
    folderItem.innerHTML = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="margin-right:8px; opacity:0.8;"><path d="M3 6h14M3 12h9M3 18h7"/><path d="M18 12v6m-3-3h6"/></svg> ${L("action.move_to_folder")}`;
    folderItem.addEventListener("click", (ev) => {
      ev.stopPropagation();
      removeCustomDropdown();
      openFolderDropdown(btnMore, tracks, {
        topItems: _makeBatchFolderTopItems(tracks),
        prefill: leaf,
      });
    });
    menu.appendChild(folderItem);

    if (canSee18) {
      const allOn = tracks.every((t) => t.is_18plus);
      const item18 = document.createElement("button");
      item18.type = "button";
      item18.className = "lib-ctx-menu-item";
      item18.innerHTML = `${_SVG_18PLUS}<span style="margin-left:8px; flex:1">18+</span><span style="font-size:11px; opacity:0.55;">${allOn ? L("track_details.yes") : L("track_details.no")}</span>`;
      item18.addEventListener("click", (ev) => {
        ev.stopPropagation();
        removeCustomDropdown();
        btn18?.click();
      });
      menu.appendChild(item18);
    }

    menu.appendChild(_makeDivider());

    const hideItem = document.createElement("button");
    hideItem.type = "button";
    hideItem.className = "lib-ctx-menu-item";
    hideItem.innerHTML = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="margin-right:8px; opacity:0.8;"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/></svg> ${L("library.hide_folder_tracks")}`;
    hideItem.addEventListener("click", async (ev) => {
      ev.stopPropagation();
      removeCustomDropdown();
      const ids = tracks.filter((t) => t.db_id).map((t) => t.db_id);
      const createRes = await fetchWithCsrf("/api/labels", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: leaf }),
      });
      let labelId;
      if (createRes.ok) {
        labelId = (await createRes.json()).id;
      } else if (createRes.status === 409) {
        labelId = libState.labels.find((l) => l.name === leaf)?.id;
      }
      if (!labelId) return;
      if (ids.length > 0) {
        await postJsonSmart(`/api/labels/${labelId}/tracks/batch`, { download_ids: ids });
      }
      libState.excludedLabelIds.add(labelId);
      _saveExcludedFolders();
      _updateAllTabMenuIndicator();
      await loadLabels();
      libState.page = 1;
      renderLibraryList();
    });
    menu.appendChild(hideItem);

    menu.dataset.align = align;
    return menu;
  });
}

function _renderFolderRow(nodes, folderPath, depth, canSee18) {
  const node = nodes.get(folderPath);
  const trackCount = node?.count || 0;
  const plusCount = node?.plus || 0;
  const parts = folderPath ? folderPath.split("/").filter(Boolean) : [];
  const leaf = parts[parts.length - 1] || "(root)";
  const parentPath = parts.slice(0, -1).join("/");

  const row = document.createElement("div");
  row.className = "lib-fgr is-clickable";
  row.dataset.folderPath = folderPath;
  row.style.paddingLeft = `${12 + depth * 16}px`;
  row.addEventListener("click", () => _openFolderPath(folderPath));

  const pathHtml = (depth === 0 || !parentPath)
    ? `<strong class="lib-fgr-leaf">${escapeHtml(leaf)}</strong>`
    : `<span class="lib-fgr-parent">${escapeHtml(parentPath)}/</span><strong class="lib-fgr-leaf">${escapeHtml(leaf)}</strong>`;

  const info = document.createElement("div");
  info.className = "lib-fgr-info";
  info.innerHTML = `<svg class="lib-fgr-icon" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg><span class="lib-fgr-fullpath">${pathHtml}</span>`;

  const right = document.createElement("div");
  right.className = "lib-fgr-right";

  const countBadge = document.createElement("span");
  countBadge.className = "lib-fgr-count";
  countBadge.textContent = trackCount;
  right.appendChild(countBadge);

  let btn18 = null;
  if (canSee18) {
    btn18 = document.createElement("button");
    btn18.className = "btn btn-ghost lib-fgr-btn lib-fgr-18plus";
    btn18.textContent = "18+";
    if (plusCount > 0) btn18.classList.add("is-on");
    if (plusCount > 0 && plusCount < trackCount) btn18.classList.add("is-partial");
    btn18.addEventListener("click", async (e) => {
      e.stopPropagation();
      const isOn = btn18.classList.contains("is-on");
      btn18.disabled = true;
      const res = await fetchWithCsrf("/api/library/18plus/folder", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ folder_path: folderPath, value: !isOn }),
      });
      btn18.disabled = false;
      if (res.ok) {
        const newVal = !isOn;
        btn18.classList.toggle("is-on", newVal);
        btn18.classList.remove("is-partial");
        // Update in-memory cache directly — delta sync won't pick up is_18plus changes
        const prefix = folderPath ? folderPath + "/" : "";
        for (const t of (libState.cache.all || [])) {
          const fp = _trackFolderPath(t);
          if (fp === folderPath || (prefix && fp.startsWith(prefix))) {
            t.is_18plus = newVal;
            for (const b of document.querySelectorAll(
              `.track[data-source-id="${cssEscape(t.rel_path)}"] .lib-18plus`
            )) b.classList.toggle("is-on", newVal);
          }
        }
        _invalidateFolderTree();
        _updateSmartFilterCounts();
        const cur = getCurrentTrack();
        if (cur?.provider === "local") {
          const lt = libState.cache.all?.find(t => t.rel_path === cur.source_id);
          if (lt !== undefined) {
            document.getElementById("player18plus")?.classList.toggle("is-on", !!lt.is_18plus);
          }
        }
        renderFolderGroupsView();
      }
    });
    right.appendChild(btn18);
  }

  const btnMore = document.createElement("button");
  btnMore.className = "btn btn-ghost lib-fgr-btn lib-fgr-more";
  btnMore.innerHTML = `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="5" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="12" cy="19" r="1"/></svg>`;
  btnMore.addEventListener("click", (e) => {
    e.stopPropagation();
    openFolderGroupMenu(btnMore, { nodes, folderPath, leaf, canSee18, btn18 });
  });
  right.appendChild(btnMore);

  row.appendChild(info);
  row.appendChild(right);
  return row;
}

function renderFolderGroupsView() {
  const canSee18 = knownUser(authState.user)?.role !== "children" && canMarkAdult();
  const scoped = _getScopedTracks();
  const nodes = _buildFolderTree(scoped);
  if (!nodes.has(_folderViewPath)) _folderViewPath = "";
  const current = nodes.get(_folderViewPath);

  // With a query the view stays flat — every matching folder below the current
  // one, at any depth. Empty query = plain explorer: child folders, then the
  // tracks sitting in this very folder.
  const q = (libState.query || "").toLowerCase();
  const folderPaths = q
    ? _folderDescendantPaths(nodes, _folderViewPath).filter((p) => p.toLowerCase().includes(q))
    : [...current.children].sort(_compareFolderPaths);
  const folderTracks = q ? [] : current.tracks;

  // One pager over everything this view shows: the matches while searching;
  // otherwise the child folders first, then the folder's own tracks, so a
  // folder with thousands of children is paged like a track list.
  const pagedLength = q ? folderPaths.length : folderPaths.length + folderTracks.length;
  const totalPages = Math.max(1, Math.ceil(pagedLength / libState.pageSize));
  if (libState.page > totalPages) libState.page = totalPages;
  const pageStart = (libState.page - 1) * libState.pageSize;
  const pageEnd = pageStart + libState.pageSize;
  const pageFolders = folderPaths.slice(pageStart, pageEnd);
  const pageTracks = q ? [] : folderTracks.slice(
    Math.max(0, pageStart - folderPaths.length), Math.max(0, pageEnd - folderPaths.length));

  const wrap = document.createElement("div");
  wrap.className = "lib-fgr-wrap";
  wrap.appendChild(_renderFolderCrumbs(current.count));

  const baseDepth = _folderViewPath ? _folderViewPath.split("/").length : 0;
  for (const p of pageFolders) {
    wrap.appendChild(_renderFolderRow(nodes, p, q ? p.split("/").length - baseDepth - 1 : 0, canSee18));
  }

  if (!pageFolders.length && !pageTracks.length) {
    const empty = document.createElement("div");
    empty.className = "lib-empty";
    empty.textContent = q ? L("search.no_results") : L("library.empty_folder");
    wrap.appendChild(empty);
  }

  if (pageTracks.length) {
    const tracksBox = document.createElement("div");
    tracksBox.className = "tracks";
    for (const t of pageTracks) tracksBox.appendChild(renderLibTrack(t, folderTracks));
    wrap.appendChild(tracksBox);
  }

  _libList.replaceChildren(wrap);
  restorePlayingState();
  _renderPagination(totalPages);
  translatePage();
}

let _libRenderDeferred = false;
window.addEventListener("sf:view_change", (e) => {
  if (e.detail?.view === "downloads" && (_libRenderDeferred || _renderedDeviceGen !== _deviceGen)) renderLibraryList();
});

let _folderDrag = null;

export function renderLibraryList({ duringDrag = false } = {}) {
  if (!duringDrag && _folderDrag?.active()) { _folderDrag.hold(); return; }
  initDOM();
  // A hidden library is drawn when its tab opens: thousands of rows at startup starved the audio element.
  if (document.querySelector('[data-view="downloads"]')?.hidden) { _libRenderDeferred = true; return; }
  _libRenderDeferred = false;
  _renderedDeviceGen = _deviceGen;
  _listFresh = _libSettled && !_libLoading;
  syncLocalFolderTab();
  _redrawWhenUserKnown();
  if (window.SF_EDITION?.play) _openDeviceSourcesIfEmpty();
  // Before the first data: keep the remembered count, draw nothing, and show a
  // spinner only if the wait outlasts LIB_SPINNER_DELAY_MS.
  if (!_libSettled && !libState.cache.all?.length) {
    if (!_libAwaitStart) _libAwaitStart = performance.now();
    const waited = performance.now() - _libAwaitStart;
    clearTimeout(_libSpinnerTimer);
    if (waited < LIB_SPINNER_DELAY_MS) {
      _libSpinnerTimer = setTimeout(renderLibraryList, LIB_SPINNER_DELAY_MS - waited);
      return;
    }
    if (_libPagination) _libPagination.hidden = true;
    const el = document.createElement("div");
    el.className = "lib-empty lib-loading-spinner";
    el.innerHTML = `<div class="loading-spinner" style="display:block;width:36px;height:36px;"></div>`;
    _libList?.replaceChildren(el);
    return;
  }
  clearTimeout(_libSpinnerTimer);
  if (_deviceTracksDirty) refreshDeviceTracks({ force: true });
  _dropSwipePages(); // stale pages must not survive an early return below
  _updateAllTabMenuIndicator();
  if (libState.query) _syncSmartFilterActive();
  else _updateSmartFilterCounts();
  _syncSearchEverywhereToggle();
  const scopedTracks = _getScopedTracks();
  const filtered = _getFilteredTracks(scopedTracks);

  if (libState.smartFilter === "folders") {
    renderFolderGroupsView();
    return;
  }

  const matchingLabels = _getMatchingLabels();

  const _activeSmartFilter = libState.smartFilter && libState.smartFilter !== "all" && libState.smartFilter !== "folders"
    ? libState.smartFilter : null;
  const scopedLabel = _searchEverywhereActive() ? null : libState.activeLabel;
  const groupTitle = isLocalFolder(scopedLabel)
    ? localFolderName()
    : scopedLabel !== null
    ? (libState.labels.find((l) => l.id === scopedLabel)?.name || L("library.folder"))
    : _activeSmartFilter
      ? L(`library.filter_${_activeSmartFilter}`)
      : L("library.all_tracks");
  const labelKey = String(scopedLabel ?? "all");
  const allTracksCount = _activeSmartFilter
    ? filtered.length
    : (libState.activeLabel === null && !libState.query && !_isOwnTracksOnly() && !libState.excludedLabelIds.size)
      // scopedTracks already holds the device tracks that _knownLibraryTotal adds.
      ? _knownLibraryTotal(Math.max(0, scopedTracks.length - _deviceTracks.length))
      : scopedTracks.length;
  _setLibCountAll(
    _isOwnTracksOnly()
      ? (libState.cache.all || []).filter(_isTrackOwnedByCurrentUser).length
      : _knownLibraryTotal(libState.cache.all?.length ?? 0)
  );

  if (allTracksCount === 0 && matchingLabels.length === 0) {
    if (_libPagination) _libPagination.hidden = true;
    if (_libLoading) {
      const el = document.createElement("div");
      el.className = "lib-empty lib-loading-spinner";
      el.innerHTML = `<div class="loading-spinner" style="display:block;width:36px;height:36px;"></div>`;
      _libList.replaceChildren(el);
      return;
    }
    const play = !!window.SF_EDITION?.play;
    const el = document.createElement("div");
    el.className = "lib-empty";
    el.innerHTML = `
      <svg viewBox="0 0 24 24" width="40" height="40" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.6">
        <path d="M12 3v12m0 0 4-4m-4 4-4-4M5 21h14" stroke-linecap="round" stroke-linejoin="round"/>
      </svg>
      <h4>${L("library.empty_title")}</h4>
      <p>${play ? L("library.empty_play") : libState.activeLabel !== null ? L("library.empty_folder") : L("library.empty_downloads")}</p>`;
    const emptyFolder = libState.cache.all?.length ? _openedFolder() : null;
    if (emptyFolder !== null) {
      const btn = document.createElement("button");
      btn.className = "btn btn-primary";
      btn.append(svgNode(ICONS.collect), ` ${L("curate.collect_here")}`);
      btn.addEventListener("click", () => startCollecting({ kind: "folder", id: emptyFolder }));
      el.appendChild(btn);
    } else if (play) {
      // The whole empty area adds music: one click opens the folder picker.
      el.classList.add("lib-empty--action");
      el.tabIndex = 0;
      el.setAttribute("role", "button");
      el.addEventListener("click", _addMusicFromEmpty);
      el.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); _addMusicFromEmpty(); } });
    }
    _libList.replaceChildren(el);
    return;
  }

  if (!filtered.length && !matchingLabels.length) {
    if (_libPagination) _libPagination.hidden = true;
    const el = document.createElement("div");
    el.className = "empty";
    el.textContent = libState.query
      ? L("search.no_results_for", { query: libState.query })
      : (_isOwnTracksOnly() ? L("library.empty_own_tracks") : L("search.no_results"));
    _libList.replaceChildren(el);
    return;
  }

  const isPartialAllView = libState.isPartial && libState.activeLabel === null && !libState.query && !_isOwnTracksOnly() && !_activeSmartFilter;
  const totalPages = Math.ceil(filtered.length / libState.pageSize);
  const displayTotalPages = isPartialAllView
    ? Math.max(1, Math.ceil(allTracksCount / libState.pageSize))
    : totalPages;
  if (libState.page > totalPages) libState.page = totalPages;
  const pageStart = (libState.page - 1) * libState.pageSize;
  const pageTracks = filtered.slice(pageStart, pageStart + libState.pageSize);

  const countLabel = libState.query
    ? L("library.files_found", { count: filtered.length, total: allTracksCount })
    : L("library.files_page", { total: allTracksCount, page: libState.page, pages: displayTotalPages });

  const prevGroup = _libList.querySelector(":scope > .result-group");
  const prevTracks = prevGroup?.querySelector(":scope > .tracks");
  const coverPool = _detachLibCoverPoolFrom(prevTracks);
  const reuseShell = prevGroup && prevTracks && prevGroup.dataset.labelId === labelKey && !matchingLabels.length;

  if (reuseShell) {
    const titleEl = prevGroup.querySelector(".result-group-title");
    const metaEl = prevGroup.querySelector(".result-group-meta");
    if (titleEl) titleEl.textContent = groupTitle;
    if (metaEl) metaEl.textContent = countLabel;
    
    const prevHead = prevGroup.querySelector(".result-group-head");
    if (prevHead) {
      _syncBatchButtons(prevHead, filtered);
    }
    prevTracks.replaceChildren(
      ...pageTracks.map((t, i) => _indexed(renderLibTrack(t, filtered, coverPool), pageStart + i))
    );
  } else {
    const group = document.createElement("div");
    group.className = "result-group";
    group.dataset.labelId = labelKey;
    const head = document.createElement("header");
    head.className = "result-group-head";
    head.innerHTML = `
    <span class="dot"></span>
    <h3 class="result-group-title">${escapeHtml(groupTitle)}</h3>
    <div class="result-group-pager">
      <button type="button" class="lib-page-btn result-group-page-btn" data-dir="-1" aria-label="Previous page" hidden>
        <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 18l-6-6 6-6"/></svg>
      </button>
      <span class="result-group-meta">${escapeHtml(countLabel)}</span>
      <button type="button" class="lib-page-btn result-group-page-btn" data-dir="1" aria-label="Next page" hidden>
        <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg>
      </button>
    </div>`;
    for (const b of head.querySelectorAll(".result-group-page-btn")) {
      b.addEventListener("click", () => {
        libState.page += Number(b.dataset.dir);
        renderLibraryList();
        window.scrollTo({ top: 0, behavior: "smooth" });
      });
    }
    _syncBatchButtons(head, filtered);
    group.appendChild(head);

    const tracksBox = document.createElement("div");
    tracksBox.className = "tracks";

    // 1. Folders first (priority)
    for (const l of matchingLabels) {
      tracksBox.appendChild(renderFolderResult(l));
    }
    // 2. Then tracks
    pageTracks.forEach((t, i) => tracksBox.appendChild(_indexed(renderLibTrack(t, filtered, coverPool), pageStart + i)));
    
    group.appendChild(tracksBox);
    _libList.replaceChildren(group);
  }

  _rememberPageCovers(pageTracks);
  restorePlayingState();
  _syncHeadPager(isPartialAllView ? 1 : totalPages, allTracksCount);
  _renderPagination(isPartialAllView ? 1 : totalPages);
  translatePage();
  _scheduleSwipePrefetch(filtered);
  refreshSelection("library");
}

// Covers of the page on screen, read back at the next start (one IndexedDB
// transaction alongside the snapshot) so the first rows draw with their art.
const LIB_PAGE_COVERS_KEY = "__sf_lib_page_covers";
function _rememberPageCovers(tracks) {
  // The exact URL the row sets (renderLibTrack), or the warm-up reads other keys
  const value = JSON.stringify(tracks.map((t) => _resolvedTrackCoverUrl(t)).filter(Boolean));
  runIdle(() => {
    try { if (localStorage.getItem(LIB_PAGE_COVERS_KEY) !== value) localStorage.setItem(LIB_PAGE_COVERS_KEY, value); } catch {}
  });
}

function _warmRememberedPageCovers() {
  try {
    const urls = JSON.parse(localStorage.getItem(LIB_PAGE_COVERS_KEY) || "[]");
    if (Array.isArray(urls) && urls.length) warmImageUrls(urls);
  } catch {}
}

// Pages have different sizes on different screens: a remote sends the first track, not the number.
function _sharePage() {
  if (!window.__REMOTE_CONTROL_ACTIVE__) return;
  const index = (libState.page - 1) * libState.pageSize;
  window.dispatchEvent(new CustomEvent("sf:list_page", {
    detail: { view: "downloads", index, key: trackLabelKey(_getFilteredTracks()[index] || {}) },
  }));
}

export function showLibraryPageRemote(key, index) {
  libState.page = pageOfRemoteRow(_getFilteredTracks().map(trackLabelKey), key, index, libState.pageSize);
  renderLibraryList();
}

function _goToPage(page) {
  libState.page = Math.max(1, page);
  renderLibraryList();
  _sharePage();
  window.scrollTo({ top: 0, behavior: "smooth" });
}

// x10 jump buttons and the page scrubber are attached here, not in the head
// template: the reuseShell path keeps old heads alive across renders and this
// runs on both paths, so one idempotent ensure covers them.
function _ensurePagerExtras(group, head) {
  const pager = head.querySelector(".result-group-pager");
  if (pager && !pager.querySelector('[data-dir="-10"]')) {
    const mk = (dir) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "lib-page-btn result-group-page-btn";
      b.dataset.dir = String(dir);
      b.setAttribute("aria-label", dir < 0 ? "Back 10 pages" : "Forward 10 pages");
      b.hidden = true;
      b.innerHTML = dir < 0
        ? '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11 18l-6-6 6-6"/><path d="M18 18l-6-6 6-6"/></svg>'
        : '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 6l6 6-6 6"/><path d="M13 6l6 6-6 6"/></svg>';
      b.addEventListener("click", () => _goToPage(libState.page + dir));
      return b;
    };
    pager.prepend(mk(-10));
    pager.appendChild(mk(10));
  }
  if (!group.querySelector(":scope > .lib-page-scrub")) {
    const scrub = document.createElement("div");
    scrub.className = "lib-page-scrub";
    scrub.hidden = true;
    const input = document.createElement("input");
    input.type = "range";
    input.min = "1";
    input.step = "1";
    input.setAttribute("aria-label", "Page");
    scrub.appendChild(input);
    input.addEventListener("input", () => {
      const meta = head.querySelector(".result-group-meta");
      if (meta) meta.textContent = L("library.files_page", {
        total: input.dataset.total || "", page: input.value, pages: input.max,
      });
    });
    input.addEventListener("change", () => _goToPage(Number(input.value) || 1));
    head.insertAdjacentElement("afterend", scrub);
  }
}

function _syncHeadPager(totalPages, totalCount) {
  const group = _libList?.querySelector(":scope > .result-group");
  const head = group?.querySelector(":scope > .result-group-head");
  if (!head) return;
  _ensurePagerExtras(group, head);
  for (const b of head.querySelectorAll(".result-group-page-btn")) {
    b.hidden = totalPages <= 1;
    b.disabled = Number(b.dataset.dir) < 0 ? libState.page <= 1 : libState.page >= totalPages;
  }
  const input = group.querySelector(":scope > .lib-page-scrub > input");
  if (input) {
    input.parentElement.hidden = totalPages <= 1;
    input.max = String(totalPages);
    input.value = String(libState.page);
    input.dataset.total = String(totalCount ?? "");
  }
}

// Swipe pages, built off the gesture. Filtering 14k tracks and rendering the
// rows used to happen inside touchmove — measured at ~230ms of blocked main
// thread on device, which is the finger moving and the list not following.
const _swipePages = new Map();
let _swipePrefetchHandle = 0;

function _dropSwipePages() {
  if (_swipePrefetchHandle) (window.cancelIdleCallback || window.clearTimeout)(_swipePrefetchHandle);
  _swipePrefetchHandle = 0;
  _swipePages.clear();
}

function _buildLibraryPageNode(tracks, page) {
  const pageStart = (page - 1) * libState.pageSize;
  const container = document.createElement('div');
  container.className = 'tracks';
  for (const t of tracks.slice(pageStart, pageStart + libState.pageSize)) {
    container.appendChild(renderLibTrack(t, tracks));
  }
  return container;
}

/** Called at the end of a render, when `filtered` is already computed. */
function _scheduleSwipePrefetch(filtered) {
  _dropSwipePages();
  const idle = window.requestIdleCallback || ((fn) => setTimeout(fn, 300));
  _swipePrefetchHandle = idle(() => {
    _swipePrefetchHandle = 0;
    const totalPages = Math.ceil(filtered.length / libState.pageSize);
    for (const page of [libState.page + 1, libState.page - 1]) {
      if (page < 1 || page > totalPages) continue;
      _swipePages.set(page, _buildLibraryPageNode(filtered, page));
    }
    const size = libState.pageSize;
    const coversOf = (page) => (page < 1 ? [] : filtered.slice((page - 1) * size, page * size)).map(_resolvedTrackCoverUrl);
    fetchCoversAhead([2, 3, -2].flatMap((step) => coversOf(libState.page + step)));
  }, { timeout: 2000 });
}

/**
 * Generates the DOM node for a "side" page during a swipe.
 */
export function getLibrarySwipeContent(page) {
    // A prefetched node is consumed by the gesture, so it leaves the cache.
    const ready = _swipePages.get(page);
    if (ready) {
      _swipePages.delete(page);
      return ready;
    }

    const tracks = _getFilteredTracks();
    const totalPages = Math.ceil(tracks.length / libState.pageSize);
    if (page < 1 || page > totalPages) return null;

    return _buildLibraryPageNode(tracks, page);
}

export function restorePlayingState() {
  const cur = getCurrentTrack();
  if (!cur) return;
  const els = document.querySelectorAll(
    `.track[data-provider="${cssEscape(cur.provider)}"][data-source-id="${cssEscape(cur.source_id)}"]`
  );
  els.forEach((el) => {
    el.classList.add("is-playing");

    if (isCurrentPaused()) el.classList.add("is-paused");
  });
}

export function _renderPagination(totalPages) {
  initDOM();
  const rendered = renderPagination(_libPagination, totalPages, libState.page, (p) => {
    libState.page = p;
    renderLibraryList();
    _sharePage();
  });
  if (rendered) translatePage();
}

function _indexed(row, index) {
  row.dataset.index = index;
  return row;
}

export function renderLibTrack(t, queueList = null, coverPool = null) {
  // Normalize the object for the base renderer, since in the library
  // the provider and some fields can be named differently
  const isDevice = t.provider === "device";
  const trackData = {
    provider: isDevice ? "device" : "local",
    source_id: isDevice ? t.device_id : t.rel_path,
    title: t.title || t.filename,
    artist: t.artist,
    album: t.album,
    duration: t.duration,
    year: t.year,
    size_text: formatBytes(t.size),
    cover_url: _resolvedTrackCoverUrl(t)
  };

  const node = renderTrackBase(trackData);
  _libraryTrackRows.set(node, { track: t, queueList });
  bindRowTrack(node, () => normalizeLocal(t));
  bindSelectable("library", node, _libKey(t));
  if (t.cache_key) node.dataset.cacheKey = t.cache_key;
  // The cover URL is part of the key: a new cover (device artwork found later) is not
  // swapped for the pooled old image.
  const coverKey = (t.cache_key || t.rel_path) ? `${t.cache_key || t.rel_path}|${trackData.cover_url || ""}` : "";
  const cover = node.querySelector(".track-cover");
  if (coverKey && cover) {
    const pooledImg = coverPool?.get(coverKey);
    if (pooledImg) {
      pooledImg.dataset.libCover = coverKey;
      adoptCoverImg(cover, pooledImg);
    } else {
      const newImg = cover.querySelector("img");
      if (newImg) newImg.dataset.libCover = coverKey;
    }
  }
  
  // Show library buttons, hide search buttons
  const libBtns = [".lib-download-link", ".lib-18plus", ".lib-folder-btn", ".lib-find", ".lib-delete"];
  libBtns.forEach(sel => { const el = node.querySelector(sel); if (el) el.hidden = false; });
  node.querySelectorAll(".btn-download").forEach(el => { el.style.display = "none"; });

  const subEl = node.querySelector(".track-sub");

  if (t.ext) {
    const badge = document.createElement("span");
    badge.className = "track-fmt-badge";
    badge.textContent = t.ext.toUpperCase();
    subEl.appendChild(badge);
  }
  // Root/folder badge. Downloads-root tracks (incl. imported ones) arrive with
  // library_root_name = "Downloads"; show their real subfolder (e.g. "Imported")
  // from rel_path instead of the root name. Connected local folders keep theirs.
  {
    let rootLabel = isDevice ? (t.device_folder_name || L("localfs.device_badge")) : (t.library_root_name || "");
    if (t.source_kind === "download") {
      const rp = (t.rel_path || "").replace(/\\/g, "/");
      const idx = rp.indexOf("/");
      if (idx > 0) rootLabel = rp.slice(0, idx);
    }
    if (rootLabel) {
      const badge = document.createElement("span");
      badge.className = "track-fmt-badge track-root-badge";
      badge.textContent = rootLabel;
      subEl.appendChild(badge);
    }
  }

  if (!isDevice) _updateStorageIndicators(node, t);

  const dlLink = node.querySelector(".lib-download-link");
  if (isDevice) {
    // Folders are local in play, so a device track can be filed there too.
    for (const sel of [".lib-download-link", ".lib-delete", ".lib-find", ...(localLabelsOn() ? [] : [".lib-folder-btn"])]) {
      const el = node.querySelector(sel);
      if (el) el.hidden = true;
    }
    if (isPlaying(t)) node.classList.add("is-playing");
    node.classList.add("track--mobile-menu");
    const deviceActions = node.querySelector(".track-actions");
    if (deviceActions) {
      deviceActions.appendChild(createMobileTrackMenuButton());
      deviceActions.hidden = false;
    }
    return node;
  }
  // Download with the detected "Artist - Title.ext" name instead of the raw
  // on-disk filename. The name is passed to the server (?name=) because a
  // Content-Disposition from the server overrides the HTML download attribute.
  const dlExt = (t.ext || (t.filename || "").split(".").pop() || "mp3").toString().toLowerCase().replace(/[^a-z0-9]/g, "") || "mp3";
  const dlArtist = (t.artist || "").trim();
  const dlTitle = (t.title || "").trim();
  let dlBase = (dlArtist && dlTitle) ? `${dlArtist} - ${dlTitle}` : (dlTitle || dlArtist || (t.filename || "track").replace(/\.[^.]+$/, ""));
  dlBase = dlBase.replace(/[\\/:*?"<>|]+/g, "").replace(/\s+/g, " ").trim().slice(0, 150) || "track";
  const dlName = `${dlBase}.${dlExt}`;
  dlLink.href = t.download_url || `/files-dl/${t.rel_path.split("/").map(encodeURIComponent).join("/")}?name=${encodeURIComponent(dlName)}`;
  dlLink.setAttribute("download", dlName);

  const btnDel = node.querySelector(".lib-delete");
  if (btnDel && t.source_kind === "local_root") {
    btnDel.hidden = true;
  }

  // A device track has no server row (rel_path) to carry the mark.
  const btn18 = node.querySelector(".lib-18plus");
  const user18 = knownUser(authState.user);
  if (btn18 && user18 && user18.role !== "children" && t.rel_path && canMarkAdult()) {
    btn18.hidden = false;
    if (t.is_18plus) btn18.classList.add("is-on");
  }

  const btnFolder = node.querySelector(".lib-folder-btn");
  if (btnFolder) {
    // Shown whenever the track can be filed at all: the dropdown searches the
    // existing folders and creates one from what you type, so having none yet
    // is not a reason to hide the way to make the first.
    btnFolder.hidden = trackLabelKey(t) == null;
  }

  node.classList.add("track--mobile-menu");
  const actions = node.querySelector(".track-actions");
  if (actions) {
    actions.appendChild(createMobileTrackMenuButton());
    actions.hidden = false;
  }

  if (isPlaying(t)) node.classList.add("is-playing");
  return node;
}
 
// Copy a library file into a plugin storage; the ref lands on the track.
async function _storeTrack(t, storageId) {
  const res = await fetchWithCsrf(`/api/library/store/${encodeURIComponent(storageId)}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path: t.rel_path, library_root_id: t.library_root_id ?? null, title: t.title, artist: t.artist, album: t.album }),
  });
  if (!res.ok) throw new Error(await res.text());
  const data = await res.json();
  t.storage_refs = { ...storageRefs(t), [storageId]: data.ref };
  return data.ref;
}

function _updateStorageIndicators(node, t = null) {
  const cache = buildStorageIndicators(node, {
    hdd: !!(t || node.querySelector(".btn-download[data-state='done']")),
    refs: t ? t.storage_refs : null,
  });
  if (cache) _updateCacheIndicator(node, t ? t.rel_path : null);
}
 
function _updateCacheIndicator(node, relPath = null) {
  const icon = node.querySelector(".storage-icon-cache");
  if (!icon) return;
  if (!cacheEnabled()) {
    icon.classList.remove("active");
    return;
  }
 
  const provider = node.dataset.provider;
  const sourceId = node.dataset.sourceId;

  if (!relPath && provider !== "local") {
    const key = _dlKey(node.dataset.dlArtist, node.dataset.dlTitle);
    const entry = libState.downloadedMap.get(key);
    if (entry && entry.mp3) relPath = entry.mp3;
  }

  const keys = getTrackCacheKeys({
    provider,
    source_id: sourceId,
    cache_key: node.dataset.cacheKey || null,
    rel_path: relPath || null,
  });

  if (keys.length === 0) {
    icon.classList.remove("active");
    return;
  }
 
  icon.classList.toggle("active", hasAnyCachedKey(keys));
}

