import {
  getQueue, playTrack, getCurrentTrack, isCurrentPaused, canRestoreQueue,
  getPendingQueueView, movePendingWindowTo, isQueuePending, moveInQueue,
} from "../player.js";
import { normalize, tracePlayback, trackRef, libraryMetaFor } from "../player/state.js";
import { renderTrackBase, adoptCoverImg } from "./track-ui.js";
import { warmImageUrls, fetchCoversAhead } from "./browser-image-cache.js";
import { L, translatePage } from "./i18n.js";
import { getCachedKeys, isEnabled as cacheEnabled, put as cachePut } from "./browser-track-cache.js";
import { showToast, toggleDropdown, removeCustomDropdown, showCacheModal, renderPagination, createRowMenuButton, formatDuration } from "./ui-utils.js";
import { buildStorageIndicators, SYSTEM_ICONS } from "./providers.js";
import { isAutonomousMode } from "./network-gate.js";
import { isTrackPlayableNow, refreshPlaybackAvailability, hasAnyCachedKey, getTrackCacheKeys } from "./playback-availability.js";
import { Settings } from "./storage-sync.js";
import { pageOfRemoteRow, formatBytes, escapeHtml, runIdle } from "../utils.js";
import { resolveLocalSrc, localFileUrl } from "../player/source-resolver.js";
import { attachPagedSwipe } from "./gestures.js";
import { attachRowDrag } from "./playlist-drag.js";
import { openQueueRowMenu } from "./playlist-row-menu.js";
import { registerContextTarget, ctxAnchor } from "./context-menu.js";
import { filterByQuery, searchTextOf } from "./track-query.js";
import { attachSearchHelp } from "./search-help.js";
import { openItemsMenu, ICONS } from "./menu-items.js";
import { registerSelectable, bindSelectable, refreshSelection, selectTracks, titleTapPlays, openPickMenu } from "./track-select.js";
import { startCollecting } from "./collect-mode.js";
import {
  playTracksNext, playTracksLast, removeTracks, keepOnly, clearPlaylist, undoQueue, putInFolder, saveAsFolder,
} from "./queue-actions.js";
import { isRemoteControllerActive } from "./remote/mirror.js";
import { listView, scrollListBy } from "./list-scroller.js";

let $Content = null;
let $ClearBtn = null;
let $CacheBtn = null;
let $EmptyHint = null;
let $Pagination = null;
let _lastQueueSignature = "";
let _lastRowsSignature = "";
let _playlistCacheRun = 0;
let _playlistCacheBusy = false;
const PLAYLIST_CACHE_CONCURRENCY = 4;
const PLAYLIST_INFINITE_PAGE_SIZE = "infinite";
const PLAYLIST_PAGE_SIZE_OPTIONS = [10, 20, 50, 100, 200, PLAYLIST_INFINITE_PAGE_SIZE];
const PLAYLIST_VIRTUAL_OVERSCAN = 20;
const PLAYLIST_CACHE_KEYS_TTL = 5000;

let _page = 1;
let _pageSize = _readPageSize();
let _query = "";
let _virtualStart = 0;
let _virtualEnd = 0;
let _virtualFilteredCount = 0;
let _virtualItemHeight = 56;
let _virtualScrollRaf = 0;
let _cachedKeysPromise = null;
let _cachedKeysAt = 0;

function _playlistCoverKey(track) {
  if (!track?.cover_url) return "";
  return `${track.provider || ""}:${track.source_id || ""}:${track.cover_url}`;
}

function _readPageSize() {
  const value = localStorage.getItem("sf_playlist_page_size") || "20";
  if (value === PLAYLIST_INFINITE_PAGE_SIZE) return PLAYLIST_INFINITE_PAGE_SIZE;
  const parsed = parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 20;
}

function _pageSizeLabel(size = _pageSize) {
  return size === PLAYLIST_INFINITE_PAGE_SIZE ? "∞" : String(size);
}

function _isInfinitePageSize() {
  return _pageSize === PLAYLIST_INFINITE_PAGE_SIZE;
}

function _setVirtualContentHeight(total) {
  if (!$Content) return;
  if (!_isInfinitePageSize() || !total) {
    $Content.style.minHeight = "";
    return;
  }
  $Content.style.minHeight = `${Math.max(0, Math.round(total * Math.max(1, _virtualItemHeight)))}px`;
}

function _getCachedKeysPromise() {
  if (!cacheEnabled()) return Promise.resolve(null);
  const now = Date.now();
  if (!_cachedKeysPromise || now - _cachedKeysAt > PLAYLIST_CACHE_KEYS_TTL) {
    _cachedKeysAt = now;
    _cachedKeysPromise = getCachedKeys().catch(() => new Set());
  }
  return _cachedKeysPromise;
}

function _detachPlaylistCoverPool(container) {
  const pool = new Map();
  if (!container) return pool;
  for (const img of container.querySelectorAll("img[data-playlist-cover]")) {
    const key = img.dataset.playlistCover;
    if (key) pool.set(key, img);
  }
  return pool;
}

function initDOM() {
  if ($Content) return;
  $Content = document.getElementById("playlistContent");
  $ClearBtn = document.getElementById("playlistClearBtn");
  $CacheBtn = document.getElementById("playlistCacheBtn");
  $EmptyHint = document.getElementById("playlistEmptyHint");
  $Pagination = document.getElementById("playlistPagination");

  $CacheBtn?.addEventListener("click", cacheCurrentPlaylist);

  const $ShareBtn = document.getElementById("playlistShareBtn");
  $ShareBtn?.addEventListener("click", async () => {
    const tracks = _foundTracks();
    if (!tracks.length) return;
    const { openShareModal } = await import("./share-modal.js");
    openShareModal({ tracks });
  });

  $ClearBtn?.addEventListener("click", clearPlaylist);

  const $GearBtn = document.getElementById("playlistGearBtn");
  // A guest cannot edit: on a wide screen the menu would be empty.
  $GearBtn?.classList.toggle("phone-only", !!window.isGuestShare);
  $GearBtn?.addEventListener("click", (e) => {
    e.stopPropagation();
    _openGearMenu($GearBtn);
  });

  const $PageSizeBtn = document.getElementById("playlistPageSizeBtn");
  if ($PageSizeBtn) {
    $PageSizeBtn.textContent = _pageSizeLabel();
    $PageSizeBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      _openPageSizeDropdown($PageSizeBtn);
    });
  }

  const $SearchInput = document.getElementById("playlistSearchInput");
  const $SearchClear = document.getElementById("playlistSearchClear");
  attachSearchHelp(document.getElementById("playlistSearchHelp"), $SearchInput);
  let _searchDebounce = null;
  if ($SearchInput) {
    $SearchInput.addEventListener("input", () => {
      if ($SearchClear) $SearchClear.hidden = !$SearchInput.value;
      clearTimeout(_searchDebounce);
      _searchDebounce = setTimeout(() => {
        _query = $SearchInput.value.trim().toLowerCase();
        _page = 1;
        renderPlaylist();
      }, 300);
    });
  }
  if ($SearchClear) {
    $SearchClear.addEventListener("click", () => {
      if ($SearchInput) $SearchInput.value = "";
      $SearchClear.hidden = true;
      _query = "";
      _page = 1;
      renderPlaylist();
    });
  }
}

function _proxyStreamUrl(track) {
  return `/api/stream/${encodeURIComponent(track.provider)}/${encodeURIComponent(track.source_id)}`;
}

function _setCacheButtonLabel(text) {
  const label = $CacheBtn?.querySelector("span");
  if (label) label.textContent = text;
}

function _setCacheButtonBusy(busy) {
  _playlistCacheBusy = busy;
  if (!$CacheBtn) return;
  $CacheBtn.disabled = isRemoteControllerActive() || busy || !getQueue().length || isAutonomousMode();
  $CacheBtn.classList.toggle("is-loading", busy);
  if (!busy) _setCacheButtonLabel(L("playlist.cache"));
}

function _playlistCacheKeys(track, node) {
  const keys = getTrackCacheKeys(track);
  const nodeKey = node?.dataset?.cacheKey;
  if (nodeKey && !keys.includes(nodeKey)) keys.push(nodeKey);
  return keys;
}

function _updatePlaylistStorageIndicators(node, track) {
  const cache = buildStorageIndicators(node, {
    hdd: track.provider === "local" || !!track.rel_path,
    refs: track.storage_refs,
  });
  if (!cache) return;

  const keys = _playlistCacheKeys(track, node);
  cache.classList.toggle("active", hasAnyCachedKey(keys));
  _syncPlaylistTrackAvailability(node, track);
}

function _syncPlaylistTrackAvailability(node, track) {
  const unavailable = isAutonomousMode() && !isTrackPlayableNow(track);
  node.classList.toggle("track-unavailable-offline", unavailable);
  if (unavailable) {
    node.title = L("autonomy.track_unavailable");
    node.setAttribute("aria-disabled", "true");
  } else {
    node.removeAttribute("title");
    node.removeAttribute("aria-disabled");
  }
}

async function _resolvePlaylistCacheSource(track) {
  const normalized = normalize(track);
  // A device file is already on this device — caching it would store a second
  // copy of bytes we can read directly, and /api/stream-info knows no "device".
  if (normalized.provider === "device") return null;
  if (normalized.rel_path) {
    const url = resolveLocalSrc(normalized) || normalized.file_url || localFileUrl(normalized.rel_path);
    return {
      key: normalized.cache_key || normalized.key || `local:${normalized.rel_path}`,
      url,
    };
  }

  if (!normalized.provider || !normalized.source_id) return null;

  const infoUrl = `/api/stream-info/${encodeURIComponent(normalized.provider)}/${encodeURIComponent(normalized.source_id)}`;
  const resp = await fetch(infoUrl, { priority: "low" });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  const info = await resp.json();
  if (info?.mode === "hls") return null;

  let url = info?.url || _proxyStreamUrl(normalized);
  try {
    const u = new URL(url, window.location.origin);
    if (u.origin !== window.location.origin) url = _proxyStreamUrl(normalized);
  } catch {
    url = _proxyStreamUrl(normalized);
  }

  if (!url || url.startsWith("blob:")) return null;
  return { key: normalized.key, url };
}

async function runCacheQueue(tracksToCache) {
  const run = ++_playlistCacheRun;
  const total = tracksToCache.length;
  let done = 0;
  let cached = 0;
  let nextIndex = 0;
  _setCacheButtonBusy(true);
  _setCacheButtonLabel(L("playlist.cache_progress", { done, total }));

  const toastBody = document.createElement("div");
  toastBody.style.cssText = "display:inline-flex;align-items:center;gap:12px;";
  const toastText = document.createElement("span");
  toastText.textContent = L("playlist.cache_starting");
  toastBody.appendChild(toastText);
  const cancelBtn = document.createElement("button");
  cancelBtn.type = "button";
  cancelBtn.dataset.i18n = "cache.cancel";
  cancelBtn.textContent = L("cache.cancel");
  cancelBtn.style.cssText = "font-size:11px;background:none;border:none;color:var(--fg-dim);cursor:pointer;padding:0;text-decoration:underline;opacity:0.75;pointer-events:auto;";
  cancelBtn.addEventListener("click", () => {
    if (run !== _playlistCacheRun) return;
    _playlistCacheRun++;
    _setCacheButtonBusy(false);
    toast.classList.remove("lib-toast--visible");
    toast.addEventListener("transitionend", () => toast.remove(), { once: true });
  });
  toastBody.appendChild(cancelBtn);
  const toast = showToast(toastBody, "info", 0);

  try {
    const cachedKeys = await getCachedKeys();
    const seenKeys = new Set();
    const worker = async () => {
      while (run === _playlistCacheRun) {
        const i = nextIndex++;
        if (i >= tracksToCache.length) return;

        const source = await _resolvePlaylistCacheSource(tracksToCache[i]).catch((err) => {
          console.warn("playlist cache resolve failed:", err);
          return null;
        });

        if (source?.key && source?.url && !seenKeys.has(source.key)) {
          seenKeys.add(source.key);
          const ok = cachedKeys.has(source.key) || await cachePut(source.key, source.url, { evict: true, priority: "low" });
          if (ok) cached++;
        }

        done++;
        const progressText = L("playlist.cache_progress", { done, total });
        _setCacheButtonLabel(progressText);
        toastText.textContent = progressText;
      }
    };

    const workers = Array.from(
      { length: Math.min(PLAYLIST_CACHE_CONCURRENCY, tracksToCache.length) },
      () => worker()
    );
    await Promise.all(workers);
    if (run !== _playlistCacheRun) return;

    cancelBtn.remove();
    toastText.textContent = L("playlist.cache_done", { count: cached });
    setTimeout(() => {
      toast.classList.remove("lib-toast--visible");
      toast.addEventListener("transitionend", () => toast.remove(), { once: true });
    }, 3500);
  } catch (err) {
    console.warn("playlist cache failed:", err);
    toast.remove();
    showToast(L("playlist.cache_error"), "error");
  } finally {
    if (run === _playlistCacheRun) _setCacheButtonBusy(false);
  }
}

async function cacheCurrentPlaylist() {
  initDOM();
  if (isRemoteControllerActive()) return;

  const tracksToProcess = _foundTracks();

  if (!tracksToProcess.length) return;

  if (!cacheEnabled()) {
    showToast(L("playlist.cache_disabled"), "error");
    return;
  }

  showCacheModal({
    title: L("playlist.cache_modal_title"),
    hint: L("playlist.cache_modal_hint"),
    tracks: tracksToProcess,
    limitAllText: L("playlist.cache_limit_all"),
    onConfirm: (count) => {
      const tracksToCache = tracksToProcess.slice(0, count);
      runCacheQueue(tracksToCache);
    }
  });
}

/** Tracks in the whole queue, also while only a part of it is restored. */
export const queueLength = () => getPendingQueueView()?.total ?? getQueue().length;

export function initPlaylistView() {
  initDOM();
  const coversWarm = _warmRememberedPageCovers();
  if ($Content && !$Content.dataset.swipeAttached) {
    const swipe = attachPagedSwipe($Content, {
      moveElement: null,
      getPage: () => _page,
      getTotalPages: _totalPages,
      buildPage: (page) => _takeSwipePage(page),
      goToPage: (page) => { _page = page; renderPlaylist(); _sharePage(); },
    });
    $Content.dataset.swipeAttached = "true";
    _attachReorder(swipe);
    _attachSelection();
  }
  // The first rows wait briefly for their covers rather than drawing empty images
  if (coversWarm) return Promise.race([coversWarm, new Promise((r) => setTimeout(r, 150))]).then(() => renderPlaylist());
  renderPlaylist();
  return Promise.resolve();
}

function _totalPages() {
  return _isInfinitePageSize() ? 1 : Math.max(1, Math.ceil(_filterIndexedQueue(getQueue() || []).length / _pageSize));
}

const _canReorder = () => !isRemoteControllerActive() && !window.isGuestShare;

// While a row is held, only the drag itself redraws the list; what others ask
// for in the meantime is drawn once at the end.
let _drag = null;
let _renderHeld = false;

function _renderForDrag() {
  _drawPlaylist();
  _drag.refresh();
}

function _attachReorder(swipe) {
  let lifted = null;
  _drag = attachRowDrag($Content, {
    canStart: () => _canReorder() && !_query && !isQueuePending() && getQueue().length > 1,
    isEndless: _isInfinitePageSize,
    canFlip: (delta) => !_isInfinitePageSize() && _page + delta >= 1 && _page + delta <= _totalPages(),
    flip: (delta) => { _page += delta; _renderForDrag(); },
    onLift: (from) => {
      swipe.suspend();
      removeCustomDropdown();
      const queue = getQueue();
      lifted = { queue, length: queue.length, track: queue[from] };
    },
    drop: (from, to) => {
      const queue = getQueue();
      // The queue was replaced or trimmed under the finger: the rows meant another one.
      if (queue !== lifted.queue || queue.length !== lifted.length || queue[from] !== lifted.track) return;
      _renderHeld = moveInQueue(from, to) || _renderHeld;
    },
    onEnd: () => {
      swipe.resume();
      lifted = null;
      if (_renderHeld) renderPlaylist();
    },
  });

  registerContextTarget("#playlistContent .track", (row, e) => {
    const index = Number(row.dataset.index);
    const track = _queueTrackAt(getQueue(), index);
    if (!track || !_canReorder()) return false;
    if (!openPickMenu(row, () => ctxAnchor(e))) openQueueRowMenu(ctxAnchor(e), track, index);
  });
}

function _attachSelection() {
  registerSelectable("playlist", {
    root: $Content,
    section: _places(),
    list: _foundTracks,
    keyOf: (t) => t.key,
    // Tracks may have left the queue since they were picked.
    ordered: (picked) => getQueue().filter((t) => picked.has(t.key)),
    canSelect: () => _canReorder() && !isQueuePending(),
    actions: () => [
      { label: L("curate.play_next"), icon: ICONS.next, run: playTracksNext },
      { label: L("curate.play_last"), icon: ICONS.last, run: playTracksLast },
      { label: L("curate.to_folder"), icon: ICONS.folder, keep: true, run: (tracks, btn) => putInFolder(btn, tracks) },
      { label: L("curate.keep"), icon: ICONS.keep, run: keepOnly },
      { label: L("curate.remove"), icon: ICONS.remove, danger: true, run: removeTracks },
    ],
    onDelete: removeTracks,
  });
}

// Set while the queue on hand is only the restored window of a longer one.
function _pendingViewOf(queue) {
  const view = getPendingQueueView();
  return view && view.queue === queue ? view : null;
}

// [{ track, index }] in queue order. Rows of a pending queue not known yet stay
// holes, so paging and numbering are already those of the whole queue.
function _indexedQueue(queue) {
  const view = _pendingViewOf(queue);
  if (!view) return queue.map((track, index) => ({ track, index }));
  const pairs = new Array(view.total);
  view.head.forEach((track, index) => { pairs[index] = { track, index }; });
  queue.slice(0, view.size).forEach((track, i) => { pairs[view.start + i] = { track, index: view.start + i }; });
  return pairs;
}

function _queueTrackAt(queue, index) {
  const view = _pendingViewOf(queue);
  return view ? (queue[index - view.start] || view.head[index]) : queue[index];
}

function _filterIndexedQueue(queue) {
  const offlineHide = isAutonomousMode() && Settings.get("sf_offline_only") === true;
  const pairs = _indexedQueue(queue);
  if (!offlineHide && !_query) return pairs;
  const playable = offlineHide ? pairs.filter(({ track }) => isTrackPlayableNow(track)) : pairs;
  return _query ? filterByQuery(playable, _query, _searchText, _searchedTrack) : playable;
}

/** What the search leaves of the queue, all of it without a search. */
function _foundTracks() {
  return _filterIndexedQueue(getQueue() || []).map(({ track }) => track).filter(Boolean);
}

function _buildPlaylistPage(page) {
  if (_isInfinitePageSize()) return null;
  const queue = getQueue();
  if (!queue || !queue.length) return null;
  const filtered = _filterIndexedQueue(queue);
  const totalPages = Math.max(1, Math.ceil(filtered.length / _pageSize));
  if (page < 1 || page > totalPages) return null;
  const pageStart = (page - 1) * _pageSize;
  const pagePairs = filtered.slice(pageStart, pageStart + _pageSize);
  const ctx = {
    coverPool: null,
    cur: getCurrentTrack(),
    currentPaused: isCurrentPaused(),
    queue,
    remoteController: isRemoteControllerActive(),
    isGuest: !!window.isGuestShare,
    cachedKeysPromise: _getCachedKeysPromise(),
  };
  // Clone the content shell so id-scoped styles (#playlistContent .track)
  // apply to the incoming swipe page; the clone lives only during the gesture.
  const container = $Content.cloneNode(false);
  pagePairs.forEach(({ track, index }) => container.appendChild(_buildQueueRow(track, index, ctx)));
  return container;
}

// Covers of the rows on screen, read back at the next start in one IndexedDB
// transaction, so the restored queue draws with its art (as in the library).
const PLAYLIST_PAGE_COVERS_KEY = "__sf_playlist_page_covers";
function _rememberPageCovers(pairs) {
  const value = JSON.stringify(pairs.map(({ track }) => track?.cover_url).filter(Boolean));
  runIdle(() => {
    try { if (localStorage.getItem(PLAYLIST_PAGE_COVERS_KEY) !== value) localStorage.setItem(PLAYLIST_PAGE_COVERS_KEY, value); } catch {}
  });
}

function _warmRememberedPageCovers() {
  try {
    const urls = JSON.parse(localStorage.getItem(PLAYLIST_PAGE_COVERS_KEY) || "[]");
    if (Array.isArray(urls) && urls.length) return warmImageUrls(urls);
  } catch {}
  return null;
}

// Which rows the current state puts on screen; an event that leaves it unchanged
// updates rows in place (a rebuild re-creates every cover).
function _visibleRowsSignature() {
  const filtered = _filterIndexedQueue(getQueue() || []);
  let pairs;
  if (_isInfinitePageSize()) {
    pairs = filtered.slice(_virtualStart, _virtualEnd);
  } else {
    const page = Math.min(_page, Math.max(1, Math.ceil(filtered.length / _pageSize)));
    pairs = filtered.slice((page - 1) * _pageSize, page * _pageSize);
  }
  // Paged rows do not depend on the queue length (the pager is updated in place);
  // the virtual list's spacer heights do.
  const lengthPart = _isInfinitePageSize() ? `${filtered.length}|` : "";
  // What a row shows (title, artist, cover) is part of it: an enriched stub must redraw.
  return lengthPart + pairs.map(({ track: t, index }) =>
    `${index}:${t?.cache_key || t?.source_id || ""}:${t?.title || ""}:${t?.artist || ""}:${t?.cover_url || ""}`).join(",");
}

function _syncHeaderButtons() {
  const remoteController = isRemoteControllerActive();
  if ($ClearBtn) $ClearBtn.disabled = remoteController;
  if ($CacheBtn) $CacheBtn.disabled = remoteController || _playlistCacheBusy || isAutonomousMode();
}

function _renderIfRowsChanged() {
  if (!_lastRowsSignature || _visibleRowsSignature() !== _lastRowsSignature) {
    renderPlaylist();
    return;
  }
  _updateWithoutRebuild();
}

// Same rows on screen, different queue around them (after a refresh the restored
// 60-track window grows to the whole set): counts, pager and row state change,
// the rows and their covers stay (a rebuild was a 68 ms task during playback).
function _updateWithoutRebuild() {
  const queue = getQueue() || [];
  _lastQueueSignature = _queueSignature(queue);
  _refreshAvailabilityInPlace();
  _syncHeaderButtons();
  if (_isInfinitePageSize()) return;
  const totalPages = Math.max(1, Math.ceil(_filterIndexedQueue(queue).length / _pageSize));
  refreshSelection("playlist");
  _renderPagination(totalPages);
  _dropSwipePages();
  _scheduleSwipePrefetch(totalPages);
}

export function renderPlaylist() {
  if (_drag?.active()) { _renderHeld = true; return; }
  _renderHeld = false;
  _drawPlaylist();
  refreshSelection("playlist");
}

function _drawPlaylist() {
  if (!$Content) return;
  _dropSwipePages(); // stale pages must not survive an early return below

  const queue = getQueue();
  _lastQueueSignature = _queueSignature(queue);
  const coverPool = _detachPlaylistCoverPool($Content);

  if (!queue || queue.length === 0) {
    _setVirtualContentHeight(0);
    $Content.innerHTML = "";
    _virtualFilteredCount = 0;
    _virtualStart = 0;
    _virtualEnd = 0;
    if ($EmptyHint) $EmptyHint.hidden = false;
    if ($ClearBtn) $ClearBtn.disabled = true;
    if ($CacheBtn) $CacheBtn.disabled = true;
    if ($Pagination) $Pagination.hidden = true;
    return;
  }

  if ($EmptyHint) $EmptyHint.hidden = true;
  const remoteController = isRemoteControllerActive();
  _syncHeaderButtons();

  const filtered = _filterIndexedQueue(queue);

  if (filtered.length === 0) {
    _setVirtualContentHeight(0);
    $Content.innerHTML = "";
    _virtualFilteredCount = 0;
    _virtualStart = 0;
    _virtualEnd = 0;
    const el = document.createElement("div");
    el.className = "empty";
    el.textContent = L("search.no_results");
    $Content.appendChild(el);
    if ($Pagination) $Pagination.hidden = true;
    return;
  }

  _virtualFilteredCount = filtered.length;
  let pagePairs = null;
  let totalPages = 1;
  let virtualRange = null;
  if (_isInfinitePageSize()) {
    virtualRange = _computeVirtualRange(filtered.length);
    _virtualStart = virtualRange.start;
    _virtualEnd = virtualRange.end;
    pagePairs = filtered.slice(_virtualStart, _virtualEnd);
  } else {
    totalPages = Math.max(1, Math.ceil(filtered.length / _pageSize));
    if (_page > totalPages) _page = totalPages;
    const pageStart = (_page - 1) * _pageSize;
    pagePairs = filtered.slice(pageStart, pageStart + _pageSize);
    _virtualStart = 0;
    _virtualEnd = 0;
  }

  const cur = getCurrentTrack();
  const currentPaused = isCurrentPaused();
  const fragment = document.createDocumentFragment();
  const cachedKeysPromise = _getCachedKeysPromise();

  _setVirtualContentHeight(virtualRange ? filtered.length : 0);
  $Content.innerHTML = "";

  if (virtualRange) fragment.appendChild(_createVirtualSpacer(virtualRange.top));

  const rowCtx = {
    coverPool, cur, currentPaused, queue, remoteController,
    isGuest: !!window.isGuestShare, cachedKeysPromise,
  };
  pagePairs.forEach(({ track, index }) => fragment.appendChild(_buildQueueRow(track, index, rowCtx)));
  _rememberPageCovers(pagePairs);
  _lastRowsSignature = _visibleRowsSignature();

  if (virtualRange) fragment.appendChild(_createVirtualSpacer(virtualRange.bottom));
  $Content.appendChild(fragment);
  if (virtualRange) {
    if ($Pagination) $Pagination.hidden = true;
    _syncVirtualItemHeight();
    _setVirtualContentHeight(filtered.length);
  } else {
    _renderPagination(totalPages);
  }
  translatePage();
  _scheduleSwipePrefetch(totalPages);
}

// Neighbouring swipe pages are built when the thread is free, not inside
// touchmove — see the same note in library.js.
const _swipePages = new Map();
let _cancelSwipePrefetch = null;
// Startup window kept free for the restoring audio element.
const STARTUP_QUIET_MS = 3000;

/** A prefetched node is consumed by the gesture, so it leaves the cache. */
function _takeSwipePage(page) {
  const ready = _swipePages.get(page);
  if (!ready) return _buildPlaylistPage(page);
  _swipePages.delete(page);
  return ready;
}

function _pageCoverUrls(page) {
  if (page < 1) return [];
  return _filterIndexedQueue(getQueue() || [])
    .slice((page - 1) * _pageSize, page * _pageSize)
    .map(({ track }) => track?.cover_url);
}

function _dropSwipePages() {
  _cancelSwipePrefetch?.();
  _cancelSwipePrefetch = null;
  _swipePages.clear();
}

// One neighbour page per idle slot, none in the first seconds after load.
function _scheduleSwipePrefetch(totalPages) {
  _dropSwipePages();
  if (_isInfinitePageSize()) return;
  const pages = [_page + 1, _page - 1].filter((page) => page >= 1 && page <= totalPages);
  let timer = 0, idleId = 0, cancelled = false;
  _cancelSwipePrefetch = () => {
    cancelled = true;
    clearTimeout(timer);
    if (idleId && window.cancelIdleCallback) window.cancelIdleCallback(idleId);
  };
  const next = () => {
    const page = pages.shift();
    if (cancelled) return;
    if (page === undefined) {
      fetchCoversAhead([2, 3, -2].flatMap((step) => _pageCoverUrls(_page + step)));
      return;
    }
    const build = () => {
      if (cancelled) return;
      const node = _buildPlaylistPage(page);
      if (node) _swipePages.set(page, node);
      next();
    };
    if (window.requestIdleCallback) idleId = window.requestIdleCallback(build, { timeout: 2000 });
    else timer = setTimeout(build, 300);
  };
  timer = setTimeout(next, Math.max(0, STARTUP_QUIET_MS - performance.now()));
}

// Builds one queue row. Shared by the main render and the swipe page preview.
function _buildQueueRow(track, index, ctx) {
  const { coverPool, cur, currentPaused, queue, remoteController, isGuest, cachedKeysPromise } = ctx;
  const el = renderTrackBase(track);
  el.dataset.index = index;
  if (!isGuest && track.key) bindSelectable("playlist", el, track.key);
  if (track.cache_key) el.dataset.cacheKey = track.cache_key;
  const coverKey = _playlistCoverKey(track);
  const cover = el.querySelector(".track-cover");
  if (coverKey && cover) {
    const pooledImg = coverPool?.get(coverKey);
    if (pooledImg) {
      pooledImg.dataset.playlistCover = coverKey;
      adoptCoverImg(cover, pooledImg);
    } else {
      const newImg = cover.querySelector("img");
      if (newImg) newImg.dataset.playlistCover = coverKey;
    }
  }

  // Hide template buttons not used in the playlist.
  el.querySelectorAll(".btn-download, .lib-download-link, .lib-18plus, .lib-folder-btn, .lib-find, .lib-delete").forEach(btn => {
    if (isGuest && btn.classList.contains("lib-download-link") && window.guestAllowDownload) {
      btn.hidden = false;
      btn.href = `/api/share/${window.shareToken}/download/${index}`;
    } else {
      btn.hidden = true;
    }
  });

  const isCur = cur && el.dataset.provider === cur.provider && el.dataset.sourceId === cur.source_id;
  if (isCur) {
    el.classList.add("is-playing");
    if (currentPaused) el.classList.add("is-paused");
  }

  el.querySelectorAll('[data-action="play"]').forEach(trigger => {
    trigger.addEventListener("click", (e) => {
      if (e.defaultPrevented) return; // the tap picked the row
      if (trigger !== cover && _canReorder() && !titleTapPlays()) return;
      if (isAutonomousMode() && !isTrackPlayableNow(track)) {
        e.preventDefault();
        e.stopPropagation();
        refreshPlaybackAvailability();
        showToast(L("autonomy.track_unavailable"), "error");
        return;
      }
      tracePlayback("click.playlist.track", {
        track: trackRef(track),
        target: e.currentTarget?.className || e.currentTarget?.dataset?.action || "",
        queueLen: Array.isArray(queue) ? queue.length : 0,
      });
      // The live queue: this row may have been drawn before the queue was whole.
      movePendingWindowTo(index);
      playTrack(track, getQueue());
    });
  });

  _updatePlaylistStorageIndicators(el, track);
  _syncPlaylistTrackAvailability(el, track);

  const actions = el.querySelector(".track-actions");
  if (actions && !remoteController && !isGuest) {
    const btnMenu = createRowMenuButton(L("playlist.more_actions"));
    btnMenu.addEventListener("click", (e) => {
      e.stopPropagation();
      if (!openPickMenu(el, () => btnMenu)) openQueueRowMenu(btnMenu, track, index);
    });
    actions.append(btnMenu);
  }

  return el;
}

function _computeVirtualRange(total) {
  if (!total) return { start: 0, end: 0, top: 0, bottom: 0 };
  const view = listView($Content);
  const itemHeight = Math.max(1, _virtualItemHeight);
  const viewportHeight = Math.max(200, view.bottom - view.top);
  const scrollTop = Math.max(0, view.top - $Content.getBoundingClientRect().top);
  const visibleStart = Math.floor(scrollTop / itemHeight);
  const visibleCount = Math.ceil(viewportHeight / itemHeight);
  const buffer = Math.max(PLAYLIST_VIRTUAL_OVERSCAN, visibleCount);
  const start = Math.max(0, Math.min(total - 1, visibleStart - buffer));
  const end = Math.min(total, Math.max(start + 1, visibleStart + visibleCount + buffer));
  return {
    start,
    end,
    top: start * itemHeight,
    bottom: Math.max(0, total - end) * itemHeight,
  };
}

function _createVirtualSpacer(height) {
  const spacer = document.createElement("div");
  spacer.className = "playlist-virtual-spacer";
  spacer.style.height = `${Math.max(0, Math.round(height))}px`;
  spacer.setAttribute("aria-hidden", "true");
  return spacer;
}

function _syncVirtualItemHeight() {
  const row = $Content?.querySelector(".track");
  if (!row) return;
  const height = row.getBoundingClientRect().height;
  if (height > 0) _virtualItemHeight = Math.max(1, height);
}

function _renderPagination(totalPages) {
  renderPagination($Pagination, totalPages, _page, (p) => {
    _page = p;
    renderPlaylist();
    _sharePage();
  });
}

// Pages have different sizes on different screens: a remote sends the first track, not the number.
function _sharePage() {
  if (!isRemoteControllerActive()) return;
  const index = (_page - 1) * _pageSize;
  const key = _filterIndexedQueue(getQueue() || [])[index]?.track?.key || "";
  window.dispatchEvent(new CustomEvent("sf:list_page", { detail: { view: "playlist", index, key } }));
}

export function showPlaylistPageRemote(key, index) {
  if (_isInfinitePageSize()) return;
  const keys = _filterIndexedQueue(getQueue() || []).map((p) => p?.track?.key);
  _page = pageOfRemoteRow(keys, key, index, _pageSize);
  renderPlaylist();
}

function _openGearMenu(anchor) {
  // The gate hides the source button; its menu twin must go with it.
  const viaButton = (id, item) => {
    const source = document.getElementById(id);
    if (!source || source.style.display === "none" || source.offsetParent) return null; // gone, or in plain sight
    return { ...item, run: () => source.click() };
  };
  const total = getQueue().length;
  // Until the whole queue is back after a refresh, "found" would mean a part of it.
  const editable = _canReorder() && total > 0 && !isQueuePending();
  const found = _query && editable ? _foundTracks() : [];
  openItemsMenu(anchor, [
    ...(found.length ? [
      { heading: L("curate.found", { count: found.length }) },
      { label: L("playlist.play_next"), icon: ICONS.next, run: () => playTracksNext(found) },
      { label: L("curate.to_playlist_end"), icon: ICONS.last, run: () => playTracksLast(found) },
      { label: L("curate.to_folder_menu"), icon: ICONS.folder, run: () => putInFolder(anchor, found) },
      { label: L("curate.select_found"), icon: ICONS.select, run: () => selectTracks("playlist", found) },
      { label: L("curate.keep_found"), icon: ICONS.keep, run: () => keepOnly(found) },
      { label: L("curate.remove_found"), icon: ICONS.remove, danger: true, run: () => removeTracks(found) },
    ] : []),
    "divider",
    viaButton("playlistCacheBtn", { label: L("playlist.cache"), icon: SYSTEM_ICONS["cache"] }),
    viaButton("playlistShareBtn", { label: L("share.menu_item"), icon: ICONS.share }),
    "divider",
    editable && { label: L("curate.save_as_folder"), icon: ICONS.folder, run: () => saveAsFolder(anchor) },
    _canReorder() && { label: L("curate.collect_playlist"), icon: ICONS.collect, run: () => startCollecting({ kind: "queue" }) },
    _canReorder() && canRestoreQueue() && { label: L("curate.restore"), icon: ICONS.undo, run: undoQueue },
    "divider",
    editable && viaButton("playlistClearBtn", { label: L("curate.clear_all", { count: total }), icon: ICONS.trash, danger: true }),
  ]);
}

function _openPageSizeDropdown(anchor) {
  toggleDropdown(anchor, () => {
    const dropdown = document.createElement("div");
    dropdown.className = "lib-page-size-dropdown";

    for (const size of PLAYLIST_PAGE_SIZE_OPTIONS) {
      const item = document.createElement("button");
      item.type = "button";
      item.className = "lib-page-size-dropdown-item";
      item.textContent = _pageSizeLabel(size);
      if (size === _pageSize) item.classList.add("active");
      item.addEventListener("click", () => {
        _pageSize = size;
        _page = 1;
        try { Settings.set("sf_playlist_page_size", String(size), { sync: true, emit: false }); } catch {}
        anchor.textContent = _pageSizeLabel(size);
        removeCustomDropdown();
        renderPlaylist();
      });
      dropdown.appendChild(item);
    }

    dropdown.style.minWidth = `${anchor.offsetWidth}px`;
    return dropdown;
  });
}

// Rows saved before a refresh may lack what only the library knows.
const _searchedTrack = ({ track }) => (track.year || !/:/.test(_query) ? track : libraryMetaFor(track) || track);

const _searchTexts = new WeakMap();
function _searchText(track) {
  let hit = _searchTexts.get(track);
  if (!hit || hit.title !== track.title || hit.artist !== track.artist) {
    const extra = `${formatDuration(track.duration)} ${track.size ? formatBytes(track.size) : ""} ${track.ext || ""}`;
    hit = { title: track.title, artist: track.artist, text: searchTextOf(track, extra) };
    _searchTexts.set(track, hit);
  }
  return hit.text;
}

function _queueSignature(queue) {
  if (!Array.isArray(queue) || !queue.length) return "";
  return queue.map((t) => `${t.provider}:${t.source_id}`).join("|");
}

/** The list is in the tab or in the queue panel; a share page has no panel. */
const _places = () => [document.querySelector('[data-view="playlist"]'), document.getElementById("queuePanel")].filter(Boolean);
const isPlaylistVisible = () => _places().some((el) => !el.hidden);

function _scheduleVirtualRender() {
  if (!_isInfinitePageSize() || !isPlaylistVisible() || !_virtualFilteredCount) return;
  if (_virtualScrollRaf) return;
  _virtualScrollRaf = requestAnimationFrame(() => {
    _virtualScrollRaf = 0;
    if (!_isInfinitePageSize() || !isPlaylistVisible() || !_virtualFilteredCount) return;
    const range = _computeVirtualRange(_virtualFilteredCount);
    if (range.start === _virtualStart && range.end === _virtualEnd) return;
    if (_drag?.active()) _renderForDrag();
    else renderPlaylist();
  });
}

// Captured: the scroll of the panel's own box does not bubble.
window.addEventListener("scroll", _scheduleVirtualRender, { passive: true, capture: true });
window.addEventListener("resize", _scheduleVirtualRender);

// Full rebuild is deferred off the click task; pending flag coalesces
// player:queue + player:play firing back-to-back. renderPlaylist reads live
// state, so the latest queue wins on rapid consecutive clicks.
let _fullRenderRaf = 0;
// A queue that finishes restoring right after a refresh redraws once the audio has a buffer.
function _scheduleFullRender() {
  if (_fullRenderRaf) return;
  const wait = STARTUP_QUIET_MS - performance.now();
  if (wait > 0 && _lastQueueSignature) {
    _fullRenderRaf = -1;
    setTimeout(() => { _fullRenderRaf = 0; _scheduleFullRender(); }, wait);
    return;
  }
  _fullRenderRaf = requestAnimationFrame(() => {
    _fullRenderRaf = 0;
    if (isPlaylistVisible()) _renderIfRowsChanged();
  });
}

window.addEventListener("player:play", () => {
  if (!isPlaylistVisible()) return;
  const sig = _queueSignature(getQueue());
  if (sig !== _lastQueueSignature) {
    _scheduleFullRender();
    return;
  }
  _updateHighlighting();
});

window.addEventListener("player:remote_state", () => {
  if (!isPlaylistVisible()) return;
  const sig = _queueSignature(getQueue());
  if (sig !== _lastQueueSignature) {
    _scheduleFullRender();
    return;
  }
  _updateHighlighting();
});

window.addEventListener("player:pause", () => {
  if (!isPlaylistVisible()) return;
  _updateHighlighting();
});

// An offline/online flip re-rendered the queue inside the network event: a 256 ms
// main-thread task on the phone. Coalesce it into the next frame (none while hidden).
let _serverStateFrame = 0;
window.addEventListener("sf:server_state", () => {
  if (!isPlaylistVisible() || _serverStateFrame) return;
  _serverStateFrame = requestAnimationFrame(() => {
    _serverStateFrame = 0;
    if (isPlaylistVisible()) _renderIfRowsChanged();
  });
});

// Queue may be populated later than the view's first render (session restore
// after F5, queue replacement from other sources) - those change the signature
// and trigger a full render. Same-queue events (clicking a row, next/prev)
// only move the highlight; a full rebuild here janks the visualizer.
window.addEventListener("player:queue", () => {
  if (!isPlaylistVisible()) return;
  const sig = _queueSignature(getQueue());
  if (sig !== _lastQueueSignature) {
    _scheduleFullRender();
    return;
  }
  _updateHighlighting();
});

window.addEventListener("sf:playback_availability", () => {
  if (!isPlaylistVisible()) return;
  if (Settings.get("sf_offline_only") === true) _renderIfRowsChanged();
  else _refreshAvailabilityInPlace();
});

window.addEventListener("sf:offline_only_change", () => {
  if (isAutonomousMode()) renderPlaylist();
});

function _updateHighlighting() {
  initDOM();
  const cur = getCurrentTrack();
  const currentPaused = isCurrentPaused();
  $Content?.querySelectorAll(".track").forEach(el => {
    const isCur = cur && el.dataset.provider === cur.provider && el.dataset.sourceId === cur.source_id;
    el.classList.toggle("is-playing", isCur);
    el.classList.toggle("is-paused", isCur && currentPaused);
  });
}

function _refreshAvailabilityInPlace() {
  initDOM();
  const queue = getQueue();
  const cur = getCurrentTrack();
  const currentPaused = isCurrentPaused();

  $Content?.querySelectorAll(".track").forEach((el) => {
    const idx = Number(el.dataset.index);
    if (!Number.isFinite(idx) || idx < 0) return;
    const track = _queueTrackAt(queue, idx);
    if (!track) return;

    _syncPlaylistTrackAvailability(el, track);
    const cacheIcon = el.querySelector(".storage-icon-cache");
    if (cacheIcon) {
      const keys = _playlistCacheKeys(track, el);
      cacheIcon.classList.toggle("active", hasAnyCachedKey(keys));
    }

    const isCur = cur && el.dataset.provider === cur.provider && el.dataset.sourceId === cur.source_id;
    el.classList.toggle("is-playing", isCur);
    el.classList.toggle("is-paused", isCur && currentPaused);
  });
}

window.addEventListener("sf:jump_to_track", (e) => {
  if (e.detail.track && e.detail.hash.replace(/^#\/?/, "") === "playlist") revealInQueue(e.detail.track);
});

/** Brings the row of a track into view, on its page. */
export function revealInQueue(track) {
  if (!track) return;
  initDOM();
  const queue = getQueue();
  const trackIdx = queue.findIndex(
    (t) => t.provider === track.provider && t.source_id === track.source_id
  );
  if (trackIdx < 0) return;

  // The search is dropped if it hides the track.
  const placeOf = () => _filterIndexedQueue(queue).findIndex((pair) => pair?.track === queue[trackIdx]);
  let visibleIdx = placeOf();
  if (visibleIdx < 0 && _query) {
    _query = "";
    const $si = document.getElementById("playlistSearchInput");
    const $sc = document.getElementById("playlistSearchClear");
    if ($si) $si.value = "";
    if ($sc) $sc.hidden = true;
    visibleIdx = placeOf();
  }
  if (visibleIdx < 0) return;

  const view = listView($Content);
  const middle = (view.bottom - view.top) / 3;
  if (_isInfinitePageSize()) {
    scrollListBy($Content, $Content.getBoundingClientRect().top + visibleIdx * _virtualItemHeight - view.top - middle);
    renderPlaylist();
    return;
  }

  // Navigate to the page containing the track
  const targetPage = Math.floor(visibleIdx / _pageSize) + 1;
  if (_page !== targetPage) {
    _page = targetPage;
    renderPlaylist();
  }
  const row = $Content.querySelector(`.track[data-index="${visibleIdx}"]`);
  if (row) scrollListBy($Content, row.getBoundingClientRect().top - view.top - middle);
}
