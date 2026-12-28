// Player environment: MediaSession API, wake lock, visibility, preload, persist session.

import {
  state,
  emit,
  preloadAudio,
  unplayableKeys,
  needsCorsProxy,
  normalize,
  formatTime,
  applyRate,
  MODE_CYCLE, findLibraryTrackByDbId, normalizeLocal, warmLibraryMetaIndex } from "./state.js";
import { decodeQueueSet } from "../modules/queue-codec.js";
import { libState } from "../modules/state.js";
import {
  audio,
  audioA,
  audioB,
  btnMode,
  subEl,
  timeCur,
  timeDur,
  setProgressVisual,
  updateNowPlaying,
  updateNavButtons,
  setPlayIcon,
  showBar,
  getActiveMedia,
} from "./ui.js";
import {
  stopRaf,
  startRaf,
  startActiveVisualizer,
  stopActiveVisualizer,
  visualizerHoldsOnPause,
  getDur,
  resumeAudioCtx,
  usesIosNativePath,
} from "./visualizer-bridge.js";
import { seekBySeconds, seekToSeconds, togglePlayPause, startPlay, isSwitchingTrack } from "./media.js";
import { playNext, playPrev, replaceQueueKeepingCurrent, upcomingTracks } from "./queue.js";
import { applyVolPct, syncSpeedUi } from "./controls.js";
import { strategyFor } from "./playback-strategies.js";
import { Settings, scheduleStorageSave } from "../modules/storage-sync.js";
import { isEnabled as cacheEnabled, put as cachePut } from "../modules/browser-track-cache.js";
import { resolveImageUrl, serverImageUrl } from "../modules/browser-image-cache.js";
import { fetchWithCsrf, runIdle, runWhenVisibleStaggered } from "../utils.js";
import { resolveLocalSrc, getCachedTrackUrl } from "./source-resolver.js";
import { initNativeResume, nativeResumeAdopted, nativeResumePoint } from "./native-resume.js";
import { showToast, placeDropdown } from "../modules/ui-utils.js";
import { storageOfUrl } from "../modules/storages.js";
import { usesPcmPlayerPath } from "./pcm-player.js";
import { L } from "../modules/i18n.js";

function _encodeRelPath(relPath) {
  return String(relPath || "").split("/").map(encodeURIComponent).join("/");
}

function _parseLocalRootCacheKey(cacheKey) {
  const match = String(cacheKey || "").match(/^local-root:(\d+):(.+)$/);
  if (!match) return null;
  return { rootId: Number(match[1]), relPath: match[2] };
}

function repairLocalTrackFromSession(track) {
  if (!track?.rel_path) return track;
  const repaired = { ...track };
  const parsedRoot = _parseLocalRootCacheKey(repaired.cache_key || repaired.key);
  const rootId = repaired.library_root_id || parsedRoot?.rootId || null;
  const rootRelPath = repaired.library_rel_path || parsedRoot?.relPath || repaired.rel_path;

  if (parsedRoot && !repaired.source_kind) repaired.source_kind = "local_root";
  if (!repaired.file_url && repaired.source_kind === "local_root" && rootId && rootRelPath) {
    repaired.library_root_id = rootId;
    repaired.library_rel_path = rootRelPath;
    repaired.file_url = `/api/library/roots/${encodeURIComponent(rootId)}/file?path=${encodeURIComponent(rootRelPath)}`;
    if (repaired.has_cover && !repaired.cover_url) {
      repaired.cover_url = `/api/library/roots/${encodeURIComponent(rootId)}/cover?path=${encodeURIComponent(rootRelPath)}`;
    }
    if (!repaired.cache_key) repaired.cache_key = `local-root:${rootId}:${rootRelPath}`;
  }

  return repaired;
}

async function enrichLocalTrackFromSession(track) {
  return normalize(repairLocalTrackFromSession(track));
}

// Server queueRefs are compact string keys for library tracks (built by
// storage-sync compactQueueRefKey); rebuild a stub the library index can
// enrich. Non-library tracks arrive as objects and pass through.
function expandQueueRefKey(k) {
  if (typeof k !== "string") return k;
  if (k.startsWith("local-root:")) {
    const relPath = k.split(":").slice(2).join(":");
    return relPath ? { provider: "local", rel_path: relPath, cache_key: k, source_kind: "local_root" } : null;
  }
  if (k.startsWith("local:")) {
    const relPath = k.slice(6);
    return relPath ? { provider: "local", rel_path: relPath, cache_key: k } : null;
  }
  const i = k.indexOf(":");
  return i > 0 ? { provider: k.slice(0, i), source_id: k.slice(i + 1) } : null;
}

// A queue set restored before the library index was loaded: rebuilt in order
// once the library arrives (sf:library_cache_ready below).
let _pendingQueueSet = null;

// What the list can show meanwhile: the window at its real place plus the saved
// first rows, so the page on screen after a refresh is right at once.
let _pendingView = null;

// The playing track may have no row (taken out while it plays): the row after the
// saved place follows it.
function _restoreGap() {
  const { queue, queuePos, currentTrack } = state;
  const lost = currentTrack && queue.length && !queue.some((t) => t?.key === currentTrack.key);
  state.queueGap = lost ? { key: currentTrack.key, at: queuePos > 0 ? queuePos + 1 : 0 } : null;
}

function _pendingWindow() {
  return _pendingQueueSet && _pendingView?.queue === state.queue ? _pendingView : null;
}

// Null also when the first rows were not saved: the list then shows the window as it is.
export function getPendingQueueView() {
  const v = _pendingWindow();
  return v && (v.start === 0 || v.head.length) ? v : null;
}

// A row outside the window was clicked: the first rows become the window. Same
// array object, or the rebuild would take it for a new queue.
export function movePendingWindowTo(index) {
  const v = getPendingQueueView();
  if (!v || (index >= v.start && index < v.start + v.size) || !v.head[index]) return;
  v.queue.splice(0, v.size, ...v.head);
  v.start = 0;
  v.size = v.head.length;
  state.queuePos = index;
}

export function isQueuePending() {
  return !!_pendingWindow();
}

export function whenQueueReady() {
  if (!_pendingWindow()) return Promise.resolve();
  return new Promise((resolve) => {
    const check = () => {
      if (_pendingWindow()) return;
      window.removeEventListener("player:queue", check);
      resolve();
    };
    window.addEventListener("player:queue", check);
  });
}

function _stubForId(id) {
  return { provider: "local", db_id: id, key: `dbid:${id}`, title: "", source_kind: "local_root" };
}

function _storedTracks(list) {
  return (Array.isArray(list) ? list : []).filter(Boolean).map((t) => normalize(repairLocalTrackFromSession(t)));
}

function _windowQueue(s) {
  return _storedTracks(s.queue);
}

// Library tracks normalized ahead of a set rebuild, so the rebuild itself is short.
const _normalizedIds = new Map();

function _normalizedById(id) {
  const hit = _normalizedIds.get(id);
  if (hit) return hit;
  const lib = findLibraryTrackByDbId(id);
  return lib ? normalizeLocal(lib) : null;
}

// 500 tracks ≈ 5 ms; the gaps between batches let the restoring <audio> get its data.
async function _prepareQueueSet(s) {
  const ids = [];
  decodeQueueSet(s.queueSet, { byId: (id) => { ids.push(id); return null; }, stubOf: () => null, dropMissing: true });
  for (let i = 0; i < ids.length; i += 500) {
    for (const id of ids.slice(i, i + 500)) {
      if (_normalizedIds.has(id)) continue;
      const lib = findLibraryTrackByDbId(id);
      if (lib) _normalizedIds.set(id, normalizeLocal(lib));
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

function _queueFromSet(s, { dropMissing = false } = {}) {
  // A library record goes through normalizeLocal like a click does: its
  // `provider` is the downloads row's ('local_root'), not the player's 'local'.
  const { items, complete } = decodeQueueSet(s.queueSet, {
    byId: _normalizedById,
    stubOf: _stubForId,
    dropMissing,
  });
  // Ids alone carry no order: a library set is ordered by the library, which
  // only the library itself knows. Until it is in, stand on the window (full
  // objects around the saved position) — placing it inside an id-ordered array
  // would put every track at the wrong index.
  if (!complete && !dropMissing) return { queue: _windowQueue(s), complete: false, windowOnly: true };
  // With dropMissing the array is shorter than the saved queue, so absolute
  // window indices no longer address it — and every item came from the
  // library anyway, which is the better copy.
  const start = Number.isFinite(s.queueWindowStart) ? s.queueWindowStart : 0;
  if (!dropMissing && Array.isArray(s.queue)) {
    for (let i = 0; i < s.queue.length; i++) {
      const idx = start + i;
      if (idx < items.length && s.queue[i] && (!items[idx] || !items[idx].title)) items[idx] = s.queue[i];
    }
  }
  const queue = [];
  for (const item of items) {
    if (!item) continue;
    // Normalized already (library hits) or a stored copy to repair.
    queue.push(item.key ? item : normalize(repairLocalTrackFromSession(item)));
  }
  return { queue, complete, windowOnly: false };
}

function _restoreQueueFromSet(s) {
  const _t0 = performance.now();
  const { queue, complete, windowOnly } = _queueFromSet(s);
  state.queue = queue;
  const start = Number.isFinite(s.queueWindowStart) ? s.queueWindowStart : 0;
  const pos = windowOnly
    ? (Number.isFinite(s.queuePos) ? s.queuePos : 0)
    : (Number.isFinite(s.queuePosFull) ? s.queuePosFull : (Number.isFinite(s.queuePos) ? s.queuePos + start : 0));
  state.queuePos = Math.min(Math.max(0, pos ?? 0), state.queue.length - 1);
  _pendingQueueSet = complete ? null : s;
  _pendingView = windowOnly
    ? { queue, start, size: queue.length, total: Math.max(s.queueTotalLength || 0, start + queue.length), head: _storedTracks(s.queueHead) }
    : null;
  console.log(`[LibPerf] restoreQueueFromSet count=${s.queueSet.count} order=${s.queueSet.order} complete=${complete} total=${(performance.now() - _t0).toFixed(0)}ms final=${state.queue.length}`);
}

// The library is in: rebuild a set-restored queue in its real order and with
// real tracks, keeping the current track where it is.
function _rebuildPendingQueueSet() {
  const s = _pendingQueueSet;
  if (!s) return;
  // The whole library is in: ids that still do not resolve name tracks it no
  // longer has, so they leave the queue instead of holding it on the window.
  const settled = !libState.isPartial && (libState.cache.all?.length || 0) > 0;
  const { queue, complete } = _queueFromSet(s, { dropMissing: settled });
  if (!complete && !settled) return;  // a partial first page — wait for the rest
  if (!queue.length) return;
  // Tracks appended while only the window was here.
  const added = _pendingWindow()?.queue.slice(_pendingView.size) || [];
  _pendingQueueSet = null;
  _pendingView = null;
  if (added.length) {
    const known = new Set(queue.map((t) => t.key));
    queue.push(...added.filter((t) => !known.has(t.key)));
    state.queueRevision++;
    scheduleStorageSave();
  }
  const cur = state.currentTrack || state.queue[state.queuePos];
  const curKey = cur?.key, curId = cur?.db_id;
  state.queue = queue;
  let pos = curKey ? queue.findIndex((t) => t?.key === curKey) : -1;
  if (pos < 0 && curId) pos = queue.findIndex((t) => t?.db_id === curId);
  const saved = Number.isFinite(s.queuePosFull) ? s.queuePosFull : state.queuePos;
  state.queuePos = pos >= 0 ? pos : Math.min(Math.max(0, saved), queue.length - 1);
  _restoreGap();
  emit("queue", { queue: state.queue, queuePos: state.queuePos });
}

function restoreQueueFromSession(s) {
  if (s.queueSet && s.queueSet.v === 2) {
    _restoreQueueFromSet(s);
    return;
  }
  const _t0 = performance.now();
  const sourceQueue = Array.isArray(s.queueRefs) && s.queueRefs.length
    ? s.queueRefs
    : (Array.isArray(s.queue) ? s.queue : []);
  const _srcLen = sourceQueue.length;
  const _usingRefs = Array.isArray(s.queueRefs) && s.queueRefs.length > 0;
  const _tMapStart = performance.now();
  state.queue = sourceQueue.map((item) => {
    const track = expandQueueRefKey(item);
    return track ? normalize(repairLocalTrackFromSession(track)) : null;
  }).filter(Boolean);
  const _tMapEnd = performance.now();

  if (Array.isArray(s.queueRefs) && s.queueRefs.length) {
    let pos = Number.isFinite(s.queuePosFull) ? s.queuePosFull : s.queuePos;
    // Windowed refs (SERVER_QUEUE_REFS_LIMIT): queuePosFull indexes the full
    // queue, the restored one starts at queueRefsWindowStart.
    if (Number.isFinite(s.queueRefsWindowStart)) pos -= s.queueRefsWindowStart;
    state.queuePos = Math.min(Math.max(0, pos ?? 0), state.queue.length - 1);
    console.log(`[LibPerf] restoreQueueFromSession src=${_srcLen} (refs=${_usingRefs}) map=${(_tMapEnd - _tMapStart).toFixed(0)}ms total=${(performance.now() - _t0).toFixed(0)}ms final=${state.queue.length}`);
    return;
  }

  if (typeof s.queuePos === "number") {
    state.queuePos = Math.min(Math.max(0, s.queuePos), state.queue.length - 1);
  }
  console.log(`[LibPerf] restoreQueueFromSession src=${_srcLen} (refs=${_usingRefs}) map=${(_tMapEnd - _tMapStart).toFixed(0)}ms total=${(performance.now() - _t0).toFixed(0)}ms final=${state.queue.length}`);
}

// ---------- Wake Lock ----------

let _wakeLock = null;
let _powerSaveActive = (() => {
  try { return localStorage.getItem("sf_power_save") === "true"; } catch { return false; }
})();

export async function requestWakeLock() {
  if (_powerSaveActive) return;
  if (!("wakeLock" in navigator) || _wakeLock) return;
  try {
    _wakeLock = await navigator.wakeLock.request("screen");
    _wakeLock.addEventListener("release", () => { _wakeLock = null; });
    console.debug("[WakeLock] Active");
  } catch (err) {
    console.warn(`[WakeLock] Failed: ${err.name}, ${err.message}`);
  }
}

export function releaseWakeLock() {
  if (_wakeLock) {
    _wakeLock.release();
    _wakeLock = null;
    console.debug("[WakeLock] Released");
  }
}

window.addEventListener("sf:power_save_change", (e) => {
  _powerSaveActive = !!e.detail;
  if (_powerSaveActive) releaseWakeLock();
});

// ---------- Visibility ----------

document.addEventListener("visibilitychange", () => {
  const isHidden = document.visibilityState === "hidden";
  if (isHidden) {
    stopRaf();
    releaseWakeLock();
    // Tearing every visualizer down walks the whole registry and frees its
    // buffers; doing that inline adds to the load the audio render thread is
    // already fighting at this exact moment.
    runIdle(() => { if (document.visibilityState === "hidden") stopActiveVisualizer(); });
  } else {
    // Only the audio resume is urgent; the rest is spread out.
    if (!getActiveMedia().paused) resumeAudioCtx();
    runWhenVisibleStaggered("session.progress", () => {
      if (!getActiveMedia().paused) startRaf();
    });
    runWhenVisibleStaggered("session.wakelock", () => {
      if (!getActiveMedia().paused) requestWakeLock();
    });
    runWhenVisibleStaggered("session.visualizer", () => {
      // Hidden stopped the worker's instance; a hold style brings the still picture back.
      if (!getActiveMedia().paused || visualizerHoldsOnPause()) startActiveVisualizer();
    });
  }
});

// Not urgent: the restored window covers next/prev. Done whole at startup, the index build, track
// enrichment and queue rebuild starved the restoring audio element.
window.addEventListener("sf:library_cache_ready", () => {
  if (!state.currentTrack) return;
  const restoredQueue = state.queue;
  const run = async () => {
    await warmLibraryMetaIndex();
    if (state.currentTrack) _onLibraryReady(restoredQueue);
  };
  if (typeof requestIdleCallback === "function") requestIdleCallback(run, { timeout: 4000 });
  else setTimeout(run, 1500);
});

function _onLibraryReady(restoredQueue) {
  const _t0 = performance.now();
  const before = state.currentTrack;
  const enriched = normalize(before);
  // normalize() rebuilds from library data; how the track is being played is not
  // library data, and losing it dropped the cached progress bar to the read window.
  if (before.is_cached !== undefined) enriched.is_cached = before.is_cached;
  if (before.is_browser_cached !== undefined) enriched.is_browser_cached = before.is_browser_cached;
  state.currentTrack = enriched;
  const _qLen = state.queue.length;
  if (state.queuePos >= 0 && state.queuePos < state.queue.length) {
    state.queue[state.queuePos] = normalize(state.queue[state.queuePos]);
  }
  // Queue restored from key refs before the library index was ready is full
  // of titleless stubs — enrich them now that lookups can succeed. Id stubs
  // (queue set) are replaced by the library's own track.
  const rebuild = async () => {
    if (_pendingQueueSet) await _prepareQueueSet(_pendingQueueSet);
    if (state.queue !== restoredQueue) { _pendingQueueSet = null; _normalizedIds.clear(); return; }
    _rebuildPendingQueueSet();
    _normalizedIds.clear();
    for (let i = 0; i < state.queue.length; i++) {
      const t = state.queue[i];
      if (!t || t.title) continue;
      const lib = t.db_id && !t.rel_path ? findLibraryTrackByDbId(t.db_id) : null;
      state.queue[i] = lib ? normalizeLocal(lib) : normalize(t);
    }
  };
  rebuild();
  // While remote-controlling, the bar mirrors the target — don't paint the
  // local track over it (state stays enriched for when control is released).
  if (!window.__REMOTE_CONTROL_ACTIVE__ &&
      (enriched.bitrate !== before.bitrate || enriched.size !== before.size || enriched.duration !== before.duration)) {
    updateNowPlaying(enriched, true);
    updateMediaSession(enriched);
  }
  console.log(`[LibPerf] listener:session qLen=${_qLen} total=${(performance.now() - _t0).toFixed(0)}ms`);
}

// ---------- MediaSession ----------

const MEDIA_SESSION_SIZES = ["96x96", "128x128", "192x192", "256x256", "384x384", "512x512"];
let _mediaSessionArtworkToken = 0;
let _currentMediaSessionKey = "";
const BLOB_PRELOAD_TTL_MS = 90 * 1000;

export function setMediaSessionPlaybackState(nextState, { force = false } = {}) {
  if (!("mediaSession" in navigator)) return;
  if (!force && (nextState === "paused" || nextState === "none") && isSwitchingTrack()) return;
  try {
    navigator.mediaSession.playbackState = nextState;
  } catch (e) {
    console.debug("MediaSession: playbackState set failed", e);
  }
}

function _coverMimeType(url) {
  const path = url.split("?")[0].toLowerCase();
  if (path.endsWith(".png"))              return "image/png";
  if (path.endsWith(".webp"))             return "image/webp";
  if (path.endsWith(".gif"))              return "image/gif";
  if (path.endsWith(".jpg") || path.endsWith(".jpeg")) return "image/jpeg";
  return "image/jpeg";
}

// force: rebuild the metadata even for the same track — after a background
// suspension the platform may have dropped the session, and reusing the cached
// key would leave the lock screen without a player card.
export function updateMediaSession(t, { force = false } = {}) {
  if (!("mediaSession" in navigator) || !("MediaMetadata" in window)) return;

  const trackKey = t.key;
  if (!force && _currentMediaSessionKey === trackKey && navigator.mediaSession.metadata) {
    updateMediaSessionPosition();
    return;
  }
  _currentMediaSessionKey = trackKey;

  const token = ++_mediaSessionArtworkToken;

  const metadata = {
    title: t.title || "Unknown",
    artist: t.artist || "Unknown",
    album: t.album || "",
    artwork: [],
  };

  try {
    navigator.mediaSession.metadata = new MediaMetadata(metadata);
  } catch (e) {
    console.debug("MediaSession: metadata text update failed", e);
    return;
  }

  if (t.cover_url && !t.cover_url.startsWith("device-cover:")) {
    let fullCover = serverImageUrl(t.cover_url);
    if (fullCover.startsWith("/")) fullCover = window.location.origin + fullCover;
    const type = _coverMimeType(fullCover);
    metadata.artwork = [
      { src: fullCover, sizes: "96x96",   type },
      { src: fullCover, sizes: "128x128", type },
      { src: fullCover, sizes: "192x192", type },
      { src: fullCover, sizes: "256x256", type },
      { src: fullCover, sizes: "384x384", type },
      { src: fullCover, sizes: "512x512", type },
    ];
    try {
      navigator.mediaSession.metadata = new MediaMetadata(metadata);
    } catch (e) {
      console.debug("MediaSession: artwork update failed", e);
    }
  }

  if (t.provider === "device" && t.device_id && t.cover_url?.startsWith("device-cover:")) {
    import("../modules/local-fs/covers.js").then(async (mod) => {
      const dataUrl = await mod.coverDataUrlForTrackId(t.device_id);
      if (!dataUrl || token !== _mediaSessionArtworkToken) return;
      metadata.artwork = MEDIA_SESSION_SIZES.map((sizes) => ({ src: dataUrl, sizes, type: "image/webp" }));
      try {
        navigator.mediaSession.metadata = new MediaMetadata(metadata);
      } catch (e) {
        console.debug("MediaSession: device artwork update failed", e);
      }
    }).catch(() => {});
  } else if (t.cover_url) {
    resolveImageUrl(t.cover_url, { priority: "high", allowStale: true }).then((resolvedCover) => {
      if (token !== _mediaSessionArtworkToken || !resolvedCover) return;
      if (resolvedCover.startsWith("blob:")) return;
      let fullCover = resolvedCover;
      if (fullCover.startsWith("/")) fullCover = window.location.origin + fullCover;
      const type = _coverMimeType(fullCover);
      metadata.artwork = [
        { src: fullCover, sizes: "96x96",   type },
        { src: fullCover, sizes: "128x128", type },
        { src: fullCover, sizes: "192x192", type },
        { src: fullCover, sizes: "256x256", type },
        { src: fullCover, sizes: "384x384", type },
        { src: fullCover, sizes: "512x512", type },
      ];
      try {
        navigator.mediaSession.metadata = new MediaMetadata(metadata);
      } catch (e) {
        console.debug("MediaSession: cached artwork update failed", e);
      }
    }).catch(() => {});
  }

  updateMediaSessionPosition();
}

// A strategy-resolved source may start mid-stream (mediaTimeOffset).
function _mediaSessionPosition(media) {
  return strategyFor(state.currentTrack)
    ? (state.mediaTimeOffset || 0) + (media.currentTime || 0)
    : (media.currentTime || 0);
}

// Every setPositionState makes Chrome re-post its media notification, which wakes
// system_server and every notification listener; the OS extrapolates the position
// from the rate itself.
const POSITION_DRIFT_S = 1;
let _postedPosition = null;

export function syncMediaSessionPositionIfDrifted() {
  const media = getActiveMedia();
  if (!_postedPosition || !media || media.paused) return;
  const rate = media.playbackRate || 1;
  if (rate !== _postedPosition.rate) { updateMediaSessionPosition(); return; }
  const expected = _postedPosition.position + rate * (performance.now() - _postedPosition.at) / 1000;
  if (Math.abs(_mediaSessionPosition(media) - expected) > POSITION_DRIFT_S) updateMediaSessionPosition();
}

export function updateMediaSessionPosition(overridePosition = null) {
  if (!("mediaSession" in navigator) || !("setPositionState" in navigator.mediaSession)) return;
  const dur = getDur();
  const media = getActiveMedia();
  if (isFinite(dur) && dur > 0) {
    const position = overridePosition !== null && isFinite(overridePosition)
      ? overridePosition
      : _mediaSessionPosition(media);
    const playbackRate = media.playbackRate || audioA.playbackRate || 1;
    const clamped = Math.max(0, Math.min(position, dur));
    try {
      navigator.mediaSession.setPositionState({ duration: dur, playbackRate, position: clamped });
      _postedPosition = { position: clamped, rate: playbackRate, at: performance.now() };
    } catch (e) {
      console.debug("MediaSession: setPositionState error", e);
    }
  }
}

export function initMediaSessionHandlers() {
  initNativeResume(_pickTrack, upcomingTracks);
  if (!("mediaSession" in navigator)) return;

  const preferTrackButtons = usesIosNativePath(getActiveMedia());
  const actions = preferTrackButtons ? [
    ["play",          () => togglePlayPause()],
    ["pause",         () => togglePlayPause()],
    ["previoustrack", () => playPrev()],
    ["nexttrack",     () => playNext()],
    ["seekto",        (details) => {
      if (isFinite(details.seekTime)) {
        seekToSeconds(details.seekTime);
        updateMediaSessionPosition(details.seekTime);
      }
    }],
  ] : [
    ["play",          () => togglePlayPause()],
    ["pause",         () => togglePlayPause()],
    ["previoustrack", () => playPrev()],
    ["nexttrack",     () => playNext()],
    ["seekbackward",  (details) => seekBySeconds(-(details.seekOffset || 10))],
    ["seekforward",   (details) => seekBySeconds(details.seekOffset || 10)],
    ["seekto",        (details) => {
      if (isFinite(details.seekTime)) {
        seekToSeconds(details.seekTime);
        updateMediaSessionPosition(details.seekTime);
      }
    }],
  ];

  for (const [action, handler] of actions) {
    try {
      navigator.mediaSession.setActionHandler(action, handler);
    } catch (e) {
      console.debug(`MediaSession action "${action}" not supported.`);
    }
  }
}

// ---------- Next Track Preload ----------

function setBlobPreloadedInfo(track, url) {
  if (!track || !url) return;
  if (track.preloadedInfo?.object_url && track.preloadedInfo.url?.startsWith("blob:")) {
    try { URL.revokeObjectURL(track.preloadedInfo.url); } catch {}
  }
  // getCachedTrackUrl may return a plain SW-served URL — no revoke/TTL needed
  const isBlob = url.startsWith("blob:");
  track.preloadedInfo = {
    url,
    duration: track.duration,
    is_cached: true,
    object_url: isBlob,
    immediate_play: true,
    ts: Date.now(),
  };
  if (!isBlob) return;
  setTimeout(() => {
    const info = track.preloadedInfo;
    if (!info?.object_url || info.url !== url) return;
    if (Date.now() - info.ts < BLOB_PRELOAD_TTL_MS) return;
    try { URL.revokeObjectURL(url); } catch {}
    if (track.preloadedInfo === info) track.preloadedInfo = null;
  }, BLOB_PRELOAD_TTL_MS + 1000);
}

// Track caching is a full-file background download — on a narrow mobile link
// it competes with the live stream, so it never runs during playback of the
// same track (cache-on-listened). One deferred, abortable
// download at a time: flipping tracks within the delay never starts a fetch,
// and a track switch aborts whatever was still downloading.
const PRECACHE_DELAY_MS = 4000;
let _preCacheCtl = null;
let _preCacheTimer = 0;

export function cancelPreCache() {
  if (_preCacheTimer) {
    clearTimeout(_preCacheTimer);
    _preCacheTimer = 0;
  }
  if (_preCacheCtl) {
    _preCacheCtl.abort();
    _preCacheCtl = null;
  }
}

export function preCacheTrack(track, url) {
  if (!track || !url) return;
  // Device files play from a handle on this very device; there is nothing to
  // download and nothing to duplicate.
  if (track.provider === "device") return;
  // Restore playback resolves a start-offset URL (&start=N) — caching it would
  // store a TRUNCATED file under the track key. Always cache the full file.
  if (url.includes("start=")) {
    try {
      const u = new URL(url, window.location.origin);
      u.searchParams.delete("start");
      url = u.pathname + u.search;
    } catch {}
  }
  // A stream a strategy resolved is a live session, not a file to pre-cache.
  const isStrategyStream = !!strategyFor(track) || url.includes(".m3u8");
  const isDownloadable = (
    url.startsWith("/files") ||
    url.includes("/api/library/roots/") ||
    !!storageOfUrl(url) ||
    (url.includes("/api/stream/") && !isStrategyStream)
  );
  if (!isDownloadable) return;

  cancelPreCache();
  const ctl = new AbortController();
  _preCacheCtl = ctl;

  const run = () => {
    if (ctl.signal.aborted || !cacheEnabled()) return;
    cachePut(track.key, url, { priority: "low", signal: ctl.signal })
      .catch(() => {})
      .finally(() => { if (_preCacheCtl === ctl) _preCacheCtl = null; });
  };

  const start = () => {
    if (ctl.signal.aborted) return;
    if (!cacheEnabled()) {
      const onReady = (e) => {
        if (e.detail?.enabled) {
          window.removeEventListener("sf:cache_ready", onReady);
          run();
        }
      };
      window.addEventListener("sf:cache_ready", onReady);
      setTimeout(run, 1500);
    } else {
      run();
    }
  };

  // Hold the download until the current track actually produces sound — a
  // fixed delay alone can fire while the fresh track is still buffering on a
  // narrow link and steal its bandwidth.
  const whenPlaying = (cb) => {
    const mel = getActiveMedia();
    if (ctl.signal.aborted || (mel && !mel.paused && mel.readyState >= 3)) { cb(); return; }
    let timer = 0;
    const done = () => {
      clearTimeout(timer);
      window.removeEventListener("player:play", done);
      cb();
    };
    timer = setTimeout(done, 15000); // failsafe: player paused/stalled — cache anyway
    window.addEventListener("player:play", done);
  };

  _preCacheTimer = setTimeout(() => {
    _preCacheTimer = 0;
    whenPlaying(start);
  }, PRECACHE_DELAY_MS);
}

// Cache-on-listened: a track is cached only after it played to the end
// (media.js stamps _cacheOnListenUrl in startPlay). Never preempts a
// next-track precache already in flight; a manual track switch still aborts
// everything via cancelPreCache.
window.addEventListener("player:ended", (e) => {
  const track = e.detail;
  const url = track?._cacheOnListenUrl;
  if (!url) return;
  track._cacheOnListenUrl = null;
  if (_preCacheTimer || _preCacheCtl) return;
  preCacheTrack(track, url);
});

export async function preloadNext(next) {
  if (!next || state.preloading || next.key === state.preloadedKey) return;

  state.preloading = true;
  state.preloadedKey = next.key;
  const controller = new AbortController();

  try {
    emit("preload", next);
    
    let info = next.preloadedInfo;

    if (!info) {
      if (next.provider === "local") {
        const cachedUrl = await getCachedTrackUrl(next);
        if (cachedUrl) {
          setBlobPreloadedInfo(next, cachedUrl);
          info = next.preloadedInfo;
        } else {
          const src = resolveLocalSrc(next);
          if (src) {
            info = { url: src, ts: Date.now() };
            next.preloadedInfo = info;
            // No direct precache download: /files streams are teed into the
            // cache by the SW when they play (or standby-preload) to the end,
            // so an extra full-file fetch would only fight the live stream.
          }
        }
      } else if (strategyFor(next)?.preload) {
        await strategyFor(next).preload(next, controller.signal);
        info = { url: "strategy:preloaded", ts: Date.now() };
        next.preloadedInfo = info;
      } else {
        const cachedUrl = await getCachedTrackUrl(next);
        if (cachedUrl) {
          setBlobPreloadedInfo(next, cachedUrl);
          info = next.preloadedInfo;
        }
        if (!info) {
          const infoUrl = `/api/stream-info/${encodeURIComponent(next.provider)}/${encodeURIComponent(next.source_id)}?preload=true`;
          const resp = await fetch(infoUrl);
          if (resp.ok) {
            info = await resp.json();
            if (info.real_provider) next.real_provider = info.real_provider;
            if (info.url) {
              next.preloadedInfo = { ...info, ts: Date.now() };
              // The windowed player downloads the next track itself: here it would come in twice.
              if (!usesPcmPlayerPath()) preCacheTrack(next, info.url);
            }
          }
        }
      }
    }

    if (info && info.url) {
      console.debug(`[Preload] Stream URL resolved for: ${next.title} (${next.provider})`);
    }
    emit("preload", next);
  } catch (err) {
    console.debug("[Preload] Fail", err);
  } finally {
    state.preloading = false;
    emit("preload", null);
  }
}

// ---------- Session persistence ----------

function getCurrentSessionPosition() {
  const mel = getActiveMedia();
  const cur = mel.currentTime || 0;
  if (cur > 0) return Math.min((state.mediaTimeOffset || 0) + cur, getDur() || Infinity);
  if (state.pendingSeekPct !== null) {
    const dur = state.rafDur || getDur() || 0;
    if (dur > 0) return state.pendingSeekPct * dur;
  }
  if (Number.isFinite(state.pendingSeekSeconds) && state.pendingSeekKey === state.currentTrack?.key) return state.pendingSeekSeconds;
  if (state.lastKnownPosition > 0 && !mel.ended) return state.lastKnownPosition;
  return 0;
}

function _pickTrack(t) {
  return t ? ({
    provider: t.provider,
    source_id: t.source_id,
    title: t.title,
    artist: t.artist,
    album: t.album,
    cover_url: t.cover_url,
    duration: t.duration,
    filename: t.filename,
    bitrate: t.bitrate,
    rel_path: t.rel_path,
    real_provider: t.real_provider,
    extra: t.extra,
    file_url: t.file_url,
    cache_key: t.cache_key,
    source_kind: t.source_kind,
    library_root_id: t.library_root_id,
    library_root_name: t.library_root_name,
    library_rel_path: t.library_rel_path,
    storage_refs: t.storage_refs,
    has_cover: t.has_cover,
    has_generated_cover: t.has_generated_cover,
    cover_seed: t.cover_seed,
    cover_hash: t.cover_hash,
    cover_file: t.cover_file,
    file_hash: t.file_hash,
    mtime: t.mtime,
    db_id: t.db_id ?? null,
    src: t.provider === "local" ? null : t.src,
  }) : null;
}

function _getSessionVolume() {
  const active = getActiveMedia();
  const liveVolume = Number.isFinite(active?.volume) ? active.volume : audioA.volume;
  return window.__REMOTE_CONTROL_ACTIVE__
    ? (state.lastVolume || 0.7)
    : (liveVolume > 0 ? liveVolume : (state.lastVolume || 0.7));
}

export function getPlayerPositionState() {
  return {
    currentTrack: _pickTrack(state.currentTrack),
    queuePos: state.queuePos,
    queueRevision: state.queueRevision,
    queueSourceHash: state.queueSourceHash,
    queueSourceCtx: state.queueSourceCtx,
    position: getCurrentSessionPosition(),
    volume: _getSessionVolume(),
    playbackRate: getActiveMedia().playbackRate || 1.0,
    playMode: state.playMode,
    paused: state.pendingPaused !== null ? state.pendingPaused : state.lastKnownPaused,
  };
}

// Until the library is in, state.queue is only the window: a save made now must
// carry the whole saved queue, not cut it down to the window.
function _queueForSave() {
  const s = _pendingWindow() && _pendingQueueSet;
  if (!s) return { queue: state.queue.map(_pickTrack), queuePos: state.queuePos };
  const at = s.queue.findIndex((t) => t?.key && t.key === state.currentTrack?.key);
  const start = s.queueWindowStart || 0;
  return {
    queue: s.queue,
    queuePos: at >= 0 ? at : s.queuePos,
    queueWindowStart: start,
    queuePosFull: at >= 0 ? start + at : s.queuePosFull,
    queueTrimmed: true,
    queueTotalLength: s.queueTotalLength,
    queueSet: s.queueSet,
    queueHead: s.queueHead,
  };
}

export function getPlayerSessionState() {
  return {
    currentTrack: _pickTrack(state.currentTrack),
    ..._queueForSave(),
    queueRevision: state.queueRevision,
    queueSourceHash: state.queueSourceHash,
    queueSourceCtx: state.queueSourceCtx,
    position: getCurrentSessionPosition(),
    volume: _getSessionVolume(),
    playbackRate: getActiveMedia().playbackRate || 1.0,
    playMode: state.playMode,
    paused: state.pendingPaused !== null ? state.pendingPaused : state.lastKnownPaused,
  };
}

export async function restorePlayerSessionState(s) {
  if (!s || typeof s !== "object") return;
  const _tEntry = performance.now();

  const deviceVolume = (() => {
    try { const v = parseFloat(localStorage.getItem("sf_volume")); return Number.isFinite(v) ? v : null; } catch { return null; }
  })();
  // The per-device session row travels with keepalive at tab close, so it holds
  // the last volume even when the settings PUT did not make it.
  const sessionVolume = (typeof s.volume === "number" && s.volume > 0 && s.volume <= 1) ? s.volume : null;
  const restoredVolume = deviceVolume !== null ? deviceVolume : (sessionVolume !== null ? sessionVolume : 1.0);
  applyVolPct(restoredVolume);

  if (typeof s.playbackRate === "number" && !Number.isNaN(s.playbackRate)) {
    state.playbackRate = s.playbackRate;
    applyRate(audioA);
    applyRate(audioB);
    syncSpeedUi(s.playbackRate);
  }

  if (typeof s.playMode === "string" && MODE_CYCLE.includes(s.playMode)) {
    state.playMode = s.playMode;
    if (btnMode) {
      btnMode.dataset.mode = state.playMode;
      btnMode.title = L(`player.mode_${state.playMode.replace("-", "_")}`);
    }
  }

  const _tBeforeQueue = performance.now();
  restoreQueueFromSession(s);
  // The light position record moved on after the last full write: same queue,
  // another track. Trust it only if that slot really holds that track.
  // The queue payload is rewritten only when the queue changes, so the light
  // position record can name a later track of the same queue. Take it only if
  // that track is really in the restored queue — its saved slot first, then a
  // search, because a window-only restore is indexed differently.
  const po = s.positionOverride;
  if (po) {
    const hit = (t) => !!t && (t.key === po.trackKey || (!!po.dbId && t.db_id === po.dbId));
    const at = Number.isFinite(po.queuePos) ? po.queuePos : -1;
    const idx = hit(state.queue[at]) ? at : state.queue.findIndex(hit);
    if (idx >= 0) {
      state.queuePos = idx;
      s = { ...s, currentTrack: po.currentTrack || state.queue[idx], position: po.position, paused: po.paused };
    } else if (po.currentTrack) {
      // Not in the restored slice (window-only): the track still plays; the
      // queue rebuild below re-anchors the position once the library is in.
      s = { ...s, currentTrack: po.currentTrack, position: po.position, paused: po.paused };
    }
  }
  // The APK shell played on without this page: its place is newer than any saved one.
  const alone = nativeResumePoint();
  if (alone) {
    const idx = state.queue.findIndex((t) => t?.key === alone.key);
    if (idx >= 0) state.queuePos = idx;
    const currentTrack = alone.track || state.queue[idx];
    if (currentTrack) s = { ...s, currentTrack, position: alone.pos, paused: !alone.playing };
  }
  const _tAfterQueue = performance.now();

  if (typeof s.queueSourceHash === "string") {
    state.queueSourceHash = s.queueSourceHash;
    state.queueSourceCtx = (s.queueSourceCtx && typeof s.queueSourceCtx === "object") ? s.queueSourceCtx : null;
  }

  // Notify queue subscribers (playlist view, remote-control) that the queue
  // was populated by session restore. Without this, views rendered before
  // restore (e.g. #/playlist activated on F5) keep showing the empty state.
  const _tBeforeEmit = performance.now();
  emit("queue", { queue: state.queue, queuePos: state.queuePos });
  const _tAfterEmit = performance.now();
  console.log(`[LibPerf] restorePlayerSessionState prelude=${(_tBeforeQueue - _tEntry).toFixed(0)}ms queue=${(_tAfterQueue - _tBeforeQueue).toFixed(0)}ms emit=${(_tAfterEmit - _tBeforeEmit).toFixed(0)}ms (before currentTrack restore)`);

  if (s.currentTrack && s.currentTrack.provider && s.currentTrack.source_id) {
    const restored = normalize(repairLocalTrackFromSession(s.currentTrack));
    const normalized = await enrichLocalTrackFromSession(restored);
    state.currentTrack = normalized;
    if (state.queuePos >= 0 && state.queuePos < state.queue.length && state.queue[state.queuePos]?.key === restored.key) {
      state.queue[state.queuePos] = normalized;
    }
    _restoreGap();

    const autoplay = Settings.get("sf_autoplay", true);
    const effectivelyPaused = s.paused || (!autoplay && !alone?.playing);

    state.pendingPaused = effectivelyPaused;

    let position = typeof s.position === "number" && s.position >= 0 ? Math.max(0, s.position) : 0;
    const savedDur = (typeof normalized.duration === "number" && normalized.duration > 0) ? normalized.duration : 0;
    if (savedDur && position >= savedDur - 3) {
      position = 0;
    }

    if (position > 0) {
      state.pendingSeekKey = normalized.key;
      state.pendingSeekSeconds = position;
      state.pendingSeekStartedAt = performance.now();
      if (savedDur) {
        state.pendingSeekPct = position / savedDur;
      }
    }

    updateNowPlaying(normalized);
    updateMediaSession(normalized);
    updateNavButtons();
    showBar();
    setPlayIcon(effectivelyPaused);

    if (savedDur) {
      timeDur.textContent = formatTime(savedDur);
      state.rafDur = savedDur;
    }
    if (position > 0) {
      timeCur.textContent = formatTime(position);
      if (savedDur) {
        const pct = Math.max(0, Math.min(1, position / savedDur));
        setProgressVisual(pct, { force: true, instant: true });
      }
    }

    if (effectivelyPaused) {
      state.pendingRestart = true;
      if (alone) nativeResumeAdopted();
    } else {
      try {
        await startPlay(normalized, { reason: "restore" });
      } catch (e) {
        console.warn("Session restore startPlay failed", e);
      }
    }
  }
}

// ---------- Player Actions ----------

function _playerSearchQuery(kind, track = state.currentTrack) {
  if (!track) return "";
  if (kind === "artist") return (track.artist || "").trim();
  if (kind === "title") return (track.title || "").trim();
  if (kind === "album") return (track.album || "").trim();
  if (kind === "find") return [track.artist, track.title || track.filename].filter(Boolean).join(" ").trim();
  return "";
}

function _setPlayerSearchOpen(open) {
  const wrap = document.getElementById("playerSearchWrap");
  if (!wrap) return;
  const isOpen = open === true;
  wrap.classList.toggle("is-open", isOpen);
  document.querySelector(".player-bar")?.classList.toggle("has-open-search-menu", isOpen);
  if (isOpen) _placeSearchMenu();
}

function _placeSearchMenu() {
  const popup = document.getElementById("playerSearchPopup");
  const button = document.getElementById("playerSearchTitle");
  if (popup && button) placeDropdown(popup, button, { align: "center", prefer: "above", gap: 26 });
}

window.addEventListener("resize", () => {
  if (document.getElementById("playerSearchWrap")?.classList.contains("is-open")) _placeSearchMenu();
});

function _syncPlayerSearchMenu() {
  const wrap = document.getElementById("playerSearchWrap");
  if (!wrap) return false;
  let any = false;
  let hasTextSearch = false;
  wrap.querySelectorAll("[data-player-search]").forEach((btn) => {
    const query = _playerSearchQuery(btn.dataset.playerSearch);
    btn.hidden = !query;
    if (query) {
      any = true;
      hasTextSearch = true;
    }
  });
  wrap.querySelector("[data-player-search-divider]")?.toggleAttribute("hidden", !hasTextSearch);
  wrap.querySelectorAll("[data-player-semantic]").forEach((btn) => {
    btn.hidden = !state.currentTrack;
    if (state.currentTrack) any = true;
  });
  if (!any) _setPlayerSearchOpen(false);
  return any;
}

document.getElementById("playerSearchTitle")?.addEventListener("click", (e) => {
  e.stopPropagation();
  if (!_syncPlayerSearchMenu()) return;
  const wrap = document.getElementById("playerSearchWrap");
  if (!wrap?.classList.contains("is-open")) void _loadEmbedStats();
  _setPlayerSearchOpen(!wrap?.classList.contains("is-open"));
});

document.getElementById("playerSearchPopup")?.addEventListener("click", (e) => {
  const semanticItem = e.target.closest?.("[data-player-semantic]");
  if (semanticItem) {
    e.stopPropagation();
    _setPlayerSearchOpen(false);
    void buildSimilarPlaylist(semanticItem.dataset.playerSemantic || "semantic");
    return;
  }
  const item = e.target.closest?.("[data-player-search]");
  if (!item) return;
  e.stopPropagation();
  const type = item.dataset.playerSearch;
  const query = _playerSearchQuery(type);
  if (!query) return;
  _setPlayerSearchOpen(false);
  emit("search", { query, type });
});

document.addEventListener("mousedown", (e) => {
  if (!e.target.closest("#playerSearchWrap")) _setPlayerSearchOpen(false);
});

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") _setPlayerSearchOpen(false);
});

document.getElementById("playerDownloadMp3")?.addEventListener("click", () => {
  if (!state.currentTrack || state.currentTrack.provider === "local") return;
  emit("download-current", { track: state.currentTrack, fmt: "mp3" });
});

// ─── Embed model stats ───────────────────────────────────────────────────────
let _embedModels = [];  // [{model_id, is_audio, valid_count, scope_total}, ...]

let _embedDownloadsOnly = 0;

async function _loadEmbedStats() {
  try {
    const r = await fetch("/api/embeddings/indexed-models");
    if (!r.ok) return;
    const data = await r.json();
    _embedModels = Array.isArray(data?.models) ? data.models : [];
    _embedDownloadsOnly = Number(data?.downloads_only || 0);
    _updateSemanticBtnTitle();
  } catch {}
}
function _updateSemanticBtnTitle() {
  const items = document.querySelectorAll("[data-player-semantic]");
  if (!items.length) return;
  if (!_embedModels.length) {
    items.forEach((item) => { item.title = L("player.ai_no_models"); });
    return;
  }
  const parts = _embedModels.map(m => {
    const kind = m.is_audio ? "CLAP" : "EMBED";
    return `${kind}: ${m.valid_count.toLocaleString()}/${m.scope_total.toLocaleString()}`;
  });
  let title = `AI — ${parts.join(" | ")}`;
  if (_embedDownloadsOnly > 0) {
    title += L("player.ai_downloads_only_hint").replace("{count}", _embedDownloadsOnly);
  }
  items.forEach((item) => { item.title = title; });
}
// ─── Similar playlist ─────────────────────────────────────────────────────────
let _semanticBuildInFlight = false;
// seedTrack lets any track drive the build (track-details modal); without it the
// seed is whatever the player is on.
export async function buildSimilarPlaylist(mode = "", seedTrack = null) {
  if (_semanticBuildInFlight) {
    showToast(L("player.semantic_in_progress"), "info");
    return;
  }
  const current = seedTrack || state.currentTrack;
  if (!current) {
    showToast(L("player.semantic_no_current"), "warning");
    return;
  }
  const seedIsCurrent = !seedTrack
    || (!!state.currentTrack && normalize(seedTrack)?.key === state.currentTrack.key);
  _semanticBuildInFlight = true;
  const btn = document.getElementById("playerSearchTitle");
  btn?.classList.add("is-loading");
  if (btn) btn.disabled = true;
  const modeLabelKeyByMode = {
    semantic: "lab.vectors.semantic",
    genre: "lab.vectors.genre",
    mood: "lab.vectors.mood",
  };
  const modeLabel = L(modeLabelKeyByMode[mode] || modeLabelKeyByMode.semantic);
  const progressToast = showToast(L("player.semantic_building_mode", { mode: modeLabel }), "info", 0);
  try {
    const resp = await fetchWithCsrf("/api/embeddings/similar-playlist", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ current_track: current, limit: 100, mode }),
    });
    if (!resp.ok) {
      let detail = "";
      try { detail = (await resp.json())?.detail || ""; } catch {}
      detail = String(detail);
      if (detail === "track_not_indexed") {
        await _loadEmbedStats();
        const hint = _embedModels.length
          ? L("player.ai_track_not_indexed_models").replace("{models}", _embedModels.map(m => (m.is_audio ? "CLAP" : "EMBED") + ": " + m.valid_count).join(", "))
          : L("player.ai_track_not_indexed_hint");
        showToast(hint, "warning");
        return;
      }
      if (detail === "no_embeddings_at_all") {
        showToast(L("player.ai_no_models_hint"), "warning");
        return;
      }
      throw new Error(detail || `HTTP ${resp.status}`);
    }
    const data = await resp.json();
    const rows = Array.isArray(data?.tracks) ? data.tracks : [];
    if (!rows.length) throw new Error("No similar tracks");

    const usedModel = data.model_id || "";
    const seed = normalize(current);
    const seen = new Set([seed.key]);
    const list = [seed];
    for (const t of rows) {
      const n = normalize(t);
      if (!n?.key || seen.has(n.key)) continue;
      seen.add(n.key);
      list.push(n);
      if (list.length >= 100) break;
    }
    if (list.length <= 1) {
      showToast(L("player.semantic_not_enough"), "warning");
      return;
    }
    if (seedIsCurrent) {
      const replaced = replaceQueueKeepingCurrent(list, current);
      if (!replaced) throw new Error("Queue update failed");
      window.dispatchEvent(new CustomEvent("player:play", {
        detail: { track: state.currentTrack, provider: state.currentTrack?.provider || null },
      }));
    } else {
      const player = await import("../player.js");
      const isLocal = seed.provider === "local" || (!seed.provider && seed.rel_path);
      if (isLocal) player.playLocal(seed, list, { forcePlay: true });
      else player.playTrack(seed, list, { forcePlay: true });
    }
    const modelKind = usedModel === "clap-audio:tracks:v1" ? "CLAP"
      : usedModel === "clap-music:tracks:v1" ? "CLAP music"
      : usedModel ? `EMBED(${usedModel.split(":")[0]})` : "";
    showToast(`${L("player.semantic_done", { count: list.length })}${modelKind ? ` · ${modelKind}` : ""}`);
  } catch (e) {
    console.warn("player semantic playlist failed:", e);
    const msg = e?.message ? `${L("player.semantic_failed")}: ${e.message}` : L("player.semantic_failed");
    showToast(msg, "error");
  } finally {
    if (progressToast?.remove) progressToast.remove();
    btn?.classList.remove("is-loading");
    if (btn) btn.disabled = !state.currentTrack;
    _semanticBuildInFlight = false;
  }
}
