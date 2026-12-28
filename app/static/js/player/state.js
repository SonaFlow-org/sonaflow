// Shared player state, constants and helper functions.

import { libState } from "../modules/state.js";
import { usableTag } from "../modules/local-fs/text-heal.js";

export function getDownloadKey(artist, title) {
  const a = (artist || "").toLowerCase().trim().replace(/\s+/g, " ");
  const t = (title || "").toLowerCase().trim().replace(/\s+/g, " ");
  return `${a}:${t}`;
}

let _libraryMetaIndexSource = null;
let _libraryMetaIndexLength = -1;
let _libraryMetaIndex = null;

function _emptyLibraryIndex() {
  return { byCacheKey: new Map(), byRelPath: new Map(), byDownloadKey: new Map(), byDbId: new Map() };
}

function _indexLibraryTrack({ byCacheKey, byRelPath, byDownloadKey, byDbId }, lib) {
  if (!lib) return;
  if (lib.db_id && !byDbId.has(lib.db_id)) byDbId.set(lib.db_id, lib);
  const cacheKey = lib.cache_key || (lib.rel_path ? `local:${lib.rel_path}` : "");
  if (cacheKey && !byCacheKey.has(cacheKey)) byCacheKey.set(cacheKey, lib);
  if (lib.key && !byCacheKey.has(lib.key)) byCacheKey.set(lib.key, lib);
  if (lib.rel_path && !byRelPath.has(lib.rel_path)) byRelPath.set(lib.rel_path, lib);
  if (lib.library_rel_path && !byRelPath.has(lib.library_rel_path)) byRelPath.set(lib.library_rel_path, lib);
  const dlKey = getDownloadKey(lib.artist, lib.title);
  if (dlKey && dlKey !== ":" && !byDownloadKey.has(dlKey)) byDownloadKey.set(dlKey, lib);
}

function _getLibraryMetaIndex() {
  const all = libState.cache?.all || [];
  if (_libraryMetaIndex && _libraryMetaIndexSource === all && _libraryMetaIndexLength === all.length) {
    return _libraryMetaIndex;
  }
  const index = _emptyLibraryIndex();
  for (const lib of all) _indexLibraryTrack(index, lib);
  _libraryMetaIndex = index;
  _libraryMetaIndexSource = all;
  _libraryMetaIndexLength = all.length;
  return _libraryMetaIndex;
}

/** Builds the library index in ~1500-track slices with yields; the one-shot build was ~20 ms. */
export async function warmLibraryMetaIndex() {
  const all = libState.cache?.all || [];
  if (_libraryMetaIndex && _libraryMetaIndexSource === all && _libraryMetaIndexLength === all.length) return;
  const index = _emptyLibraryIndex();
  for (let i = 0; i < all.length; i += 1500) {
    for (const lib of all.slice(i, i + 1500)) _indexLibraryTrack(index, lib);
    await new Promise((resolve) => setTimeout(resolve, 0));
    if ((libState.cache?.all || []) !== all) return;
  }
  _libraryMetaIndex = index;
  _libraryMetaIndexSource = all;
  _libraryMetaIndexLength = all.length;
}

/** Library track by its downloads row id (queue sets restore through this). */
export function findLibraryTrackByDbId(id) {
  if (!id) return null;
  return _getLibraryMetaIndex().byDbId.get(id) || null;
}

/** The library row behind a player track, or null. */
export function libraryMetaFor(track) {
  return _findLibraryMeta(track);
}

function _findLibraryMeta(track) {
  if (!track) return null;
  const idx = _getLibraryMetaIndex();
  if (track.db_id) {
    const found = idx.byDbId.get(track.db_id);
    if (found) return found;
  }
  const cacheKeys = [
    track.cache_key,
    track.key,
    track.rel_path ? `local:${track.rel_path}` : null,
  ].filter(Boolean);
  for (const key of cacheKeys) {
    const found = idx.byCacheKey.get(key);
    if (found) return found;
  }

  const relPaths = [track.rel_path, track.source_id, track.library_rel_path].filter(Boolean);
  for (const relPath of relPaths) {
    const found = idx.byRelPath.get(relPath);
    if (found) return found;
  }

  const dlKey = getDownloadKey(track.artist, track.title);
  return dlKey && dlKey !== ":" ? idx.byDownloadKey.get(dlKey) || null : null;
}

function _localCoverUrl(t) {
  if (!t?.has_cover) return null;
  if (t.cover_hash) {
    return `/api/library/cover-by-hash/${encodeURIComponent(t.cover_hash)}?size=thumb`;
  }
  if (t.cover_file) {
    return `/api/library/cover-gen?f=${encodeURIComponent(t.cover_file)}&size=thumb`;
  }
  const version = encodeURIComponent(t.file_hash || Math.round((Number(t.mtime) || 0) * 1000) || t.size || "");
  const seed = t.cover_seed ? `&g=${encodeURIComponent(t.cover_seed)}` : "";
  if (t.source_kind === "local_root" && t.library_root_id) {
    const relPath = t.library_rel_path || t.rel_path;
    return `/api/library/roots/${t.library_root_id}/cover?path=${encodeURIComponent(relPath)}&size=thumb${version ? `&v=${version}` : ""}${seed}`;
  }
  return t.rel_path
    ? `/api/library/cover?path=${encodeURIComponent(t.rel_path)}&size=thumb${version ? `&v=${version}` : ""}${seed}`
    : null;
}

function _isLibraryCoverUrl(url) {
  return typeof url === "string" && url.startsWith("/api/library/");
}

function _mergeLibraryMeta(track, lib) {
  if (!track || !lib) return track;
  // Key-ref stubs (restored from server queueRefs) carry no display metadata.
  if (!track.title && lib.title) track.title = lib.title;
  if (!track.artist && lib.artist) track.artist = lib.artist;
  if (!track.db_id && lib.db_id) track.db_id = lib.db_id;
  if (!track.bitrate && lib.bitrate) track.bitrate = lib.bitrate;
  if (!track.duration && lib.duration) track.duration = lib.duration;
  if (!track.size && lib.size) track.size = lib.size;
  if (!track.rel_path && lib.rel_path) track.rel_path = lib.rel_path;
  if (!track.file_url && lib.file_url) track.file_url = lib.file_url;
  if (!track.cache_key && lib.cache_key) track.cache_key = lib.cache_key;
  if (!track.source_kind && lib.source_kind) track.source_kind = lib.source_kind;
  if (!track.library_root_id && lib.library_root_id) track.library_root_id = lib.library_root_id;
  if (!track.library_root_name && lib.library_root_name) track.library_root_name = lib.library_root_name;
  if (!track.library_rel_path && lib.library_rel_path) track.library_rel_path = lib.library_rel_path;
  if (!track.storage_refs && lib.storage_refs) track.storage_refs = lib.storage_refs;
  if (!track.filename && lib.filename) track.filename = lib.filename;
  if (!track.album && lib.album) track.album = lib.album;
  // Cover identity is mutable: a full redraw replaces file_rel/seed while the
  // queue may still hold the previous URL. Always prefer current library
  // metadata and upgrade legacy per-track URLs to content-addressed ones.
  for (const field of ["has_cover", "has_generated_cover", "cover_seed", "cover_hash", "cover_file", "file_hash", "mtime"]) {
    if (Object.prototype.hasOwnProperty.call(lib, field)) track[field] = lib[field];
  }
  const preferredCover = _localCoverUrl(track);
  if (preferredCover && (!track.cover_url || _isLibraryCoverUrl(track.cover_url))) {
    track.cover_url = preferredCover;
  } else if (!track.cover_url && lib.cover_url) {
    track.cover_url = lib.cover_url;
  }
  return track;
}

export const state = {
  // Queue
  queue: [],
  queuePos: -1,
  queueGap: null, // { key, at }: the playing track has no row, it stood before row `at`
  queueSourceHash: "",
  queueSourceCtx: null,
  queueRevision: 0,
  currentTrack: null,
  playMode: "next",

  // Playback
  failCount: 0,
  lastVolume: 1,
  muted: false,
  playbackRate: 1.0,
  // Audio sync's correction, multiplicative on top of playbackRate. Owned by
  // controls.js (setSyncTrim); lives here so the seek paths can re-apply the
  // effective rate without importing controls.js back (cycle).
  syncTrim: 1.0,
  playStartTime: 0,

  // RAF / progress bar
  rafId: null,
  rafTs: 0,
  rafT: 0,
  rafDur: 0,
  mediaTimeOffset: 0,
  rafDisplaySec: -1,
  lastProgressTime: 0,
  lastRafTime: 0,
  pauseFadeTime: 0,

  // Drag
  progressDrag: false,
  volDrag: false,
  pendingSeekPct: null,
  pendingSeekKey: null,
  pendingSeekSeconds: null,
  pendingSeekStartedAt: 0,

  // Preload
  preloading: false,
  preloadedKey: null,

  pendingRestart: false,
  pendingPaused: null,
  lastKnownPosition: 0,
  lastKnownPaused: true,
  videoMode: false,
  // True when playback originated from a LAB local play (streaming off); gates
  // the fullscreen cover backdrop in bg-cover.js.
  labLocalBg: false,
  fakeFullscreen: false,
};

export const unplayableKeys = new Set();

export const preloadAudio = new Audio();
preloadAudio.preload = "auto";

export const MODE_CYCLE = ["next", "reverse", "shuffle", "repeat", "repeat-one", "stop-one"];

export const MODE_TITLES = {
  "next":       "In order",
  "shuffle":    "Shuffle",
  "repeat":     "Repeat all",
  "repeat-one": "Repeat one",
  "reverse":    "Reverse",
  "stop-one":   "Stop after track",
};

export const ICON_PLAY = `<path d="M8 5v14l11-7-11-7z" fill="currentColor"/>`;
export const ICON_PAUSE = `<path d="M6 5h4v14H6zM14 5h4v14h-4z" fill="currentColor"/>`;
export const ICON_VOL_BASE = `<path d="M3 9v6h4l5 4V5L7 9H3zm13.5 3c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02z" fill="currentColor"/>`;
export const ICON_VOL_MUTE = `<path d="M16.5 12c0-1.77-1.02-3.29-2.5-4.03v2.21l2.45 2.45c.03-.2.05-.41.05-.63zm2.5 0c0 .94-.2 1.82-.54 2.64l1.51 1.51C20.63 14.91 21 13.5 21 12c0-4.28-2.99-7.86-7-8.77v2.06c2.89.86 5 3.54 5 6.71zM4.27 3L3 4.27 7.73 9H3v6h4l5 4v-6.73l4.25 4.25c-.67.52-1.42.93-2.25 1.18v2.06c1.38-.31 2.63-.95 3.69-1.81L19.73 21 21 19.73l-9-9L4.27 3zM12 5L9.91 7.09 12 9.18V5z" fill="currentColor"/>`;

export const FADE_OUT_MS = 1000;

export function emit(name, detail) {
  window.dispatchEvent(new CustomEvent(`player:${name}`, { detail }));
}

export function formatTime(sec, withMs = false) {
  const safeSec = Number.isFinite(sec) ? Math.max(0, sec) : 0;
  if (withMs) {
    const totalTenths = Math.floor((safeSec * 10) + 1e-6);
    const m = Math.floor(totalTenths / 600);
    const s = Math.floor((totalTenths % 600) / 10);
    const deci = totalTenths % 10;
    return `${m}:${String(s).padStart(2, "0")}.${deci}`;
  }
  const m = Math.floor(safeSec / 60);
  const s = Math.floor(safeSec % 60);
  const time = `${m}:${String(s).padStart(2, "0")}`;
  return time;
}

// The rate an element must actually carry: the user's speed with the audio-sync
// trim on top. Every site that (re)assigns playbackRate has to go through this,
// or it silently drops the trim on the next source swap.
export function effectiveRate() {
  return (Number(state.playbackRate) || 1.0) * (Number(state.syncTrim) || 1.0);
}

// Rate and pitch mode go onto an element together: preservesPitch depends on the
// rate, so a writer that set only the rate (session restore, seek, standby) left
// tape off at 0.8x while the button showed it on. Pitch first: the native facade
// caches both.
export function tapePitchOn() {
  try { return localStorage.getItem("sf_tape_pitch") !== "false"; } catch { return true; }
}

export function applyRate(el, rate = effectiveRate()) {
  if (!el) return;
  if ("preservesPitch" in el) el.preservesPitch = preservesPitchFor(tapePitchOn(), rate);
  // load() resets playbackRate to the default: without this a reloaded element
  // sat at 1x with tape's preservesPitch=false: a gap and a click.
  if ("defaultPlaybackRate" in el) el.defaultPlaybackRate = rate;
  el.playbackRate = rate;
}

// preservesPitch=false routes Chrome through its resampler even at 1x: a gap at start, dulled highs.
export function preservesPitchFor(tape, rate = effectiveRate()) {
  return !(tape && Number(rate) !== 1);
}

export function trackRef(t) {
  if (!t) return null;
  return {
    key: t.key || t.cache_key || `${t.provider || ""}:${t.source_id || t.rel_path || ""}`,
    provider: t.provider || null,
    source_id: t.source_id || t.rel_path || null,
    title: t.title || t.filename || "",
    artist: t.artist || "",
  };
}

export function tracePlayback(label, detail = {}) {
  try {
    const enabled = window.__PLAYTRACE__ === true || localStorage.getItem("sf_playtrace") === "true";
    if (!enabled) return;
    console.log("[PLAYTRACE]", label, {
      at: Math.round(performance.now()),
      remote: window.__REMOTE_CONTROL_ACTIVE__ || null,
      ...detail,
    });
  } catch {}
}

// Device tracks (PWA local folders) are already in their final shape: they have
// no rel_path and no server URL, and normalizeLocal would strip what identifies
// them. Keep the fields, only make sure the queue keys are there.
export function normalizeDevice(t) {
  const key = t.cache_key || `device:${t.device_id}`;
  return {
    provider: "device",
    source_id: t.device_id,
    device_id: t.device_id,
    device_folder_id: t.device_folder_id || null,
    device_folder_name: t.device_folder_name || "",
    device_rel_path: t.device_rel_path || "",
    // A queue saved before the tag repair still holds mojibake or "???": healed here too.
    title: usableTag(t.title) || String(t.filename || "").replace(/\.[^.]+$/, "") || t.title || "",
    artist: usableTag(t.artist),
    album: usableTag(t.album),
    year: t.year || null,
    cover_url: t.cover_url || null,
    has_cover: true,
    duration: t.duration || 0,
    filename: t.filename || null,
    bitrate: t.bitrate || null,
    size: t.size || 0,
    ext: t.ext || "",
    folder_path: t.folder_path || "",
    file_hash: t.file_hash || null,
    mtime: Number(t.mtime) || 0,
    rel_path: null,
    file_url: null,
    src: null,
    source_kind: "device",
    cache_key: key,
    key,
  };
}

// A device track's id is its source_id; a queue restored from storage may carry only that.
function _deviceTrack(t) {
  if (t?.provider !== "device") return null;
  const id = t.device_id || t.source_id;
  return id ? normalizeDevice(t.device_id ? t : { ...t, device_id: id }) : null;
}

export function normalize(t) {
  const device = _deviceTrack(t);
  if (device) return device;
  if (t.rel_path && (t.provider === "local" || !t.provider)) return normalizeLocal(t);

  const track = {
    provider: t.provider,
    source_id: t.source_id,
    title: t.title || "",
    artist: t.artist || "",
    album: t.album || "",
    year: t.year || null,
    cover_url: t.cover_url || null,
    duration: t.duration || 0,
    filename: t.filename || null,
    bitrate: t.bitrate || null,
    size: t.size || 0,
    rel_path: t.rel_path || null,
    file_url: t.file_url || null,
    cache_key: t.cache_key || null,
    source_kind: t.source_kind || null,
    library_root_id: t.library_root_id || null,
    library_root_name: t.library_root_name || null,
    library_rel_path: t.library_rel_path || null,
    storage_refs: t.storage_refs || null,
    has_cover: !!t.has_cover,
    has_generated_cover: !!t.has_generated_cover,
    cover_seed: t.cover_seed || null,
    cover_hash: t.cover_hash || null,
    cover_file: t.cover_file || null,
    file_hash: t.file_hash || null,
    mtime: Number(t.mtime) || 0,
    real_provider: t.real_provider || null,
    extra: t.extra || null,
    src: t.src || null,
    key: t.cache_key || `${t.provider}:${t.source_id}`,
  };

  if (track.artist && track.title) {
    const downloaded = libState.downloadedMap.get(getDownloadKey(track.artist, track.title));
    if (downloaded) {
      const lib = downloaded.libTrack || null;
      const relPath = downloaded.mp3 || downloaded.flac || downloaded.opus || downloaded.ogg
        || downloaded.aac || downloaded.m4a || downloaded.wav
        || lib?.rel_path || null;
      if (relPath && !track.rel_path) track.rel_path = relPath;
      if (lib) {
        if (!track.bitrate && lib.bitrate) track.bitrate = lib.bitrate;
        if (!track.duration && lib.duration) track.duration = lib.duration;
        if (!track.size && lib.size) track.size = lib.size;
        if (!track.storage_refs && lib.storage_refs) track.storage_refs = lib.storage_refs;
      }
    }
  }

  _mergeLibraryMeta(track, _findLibraryMeta(track));
  return track;
}

export function normalizeLocal(t) {
  const device = _deviceTrack(t);
  if (device) return device;
  const key = t.cache_key || `local:${t.rel_path}`;
  const fileUrl = t.file_url || (
    t.source_kind === "local_root" && t.library_root_id && t.rel_path
      ? `/api/library/roots/${t.library_root_id}/file?path=${encodeURIComponent(t.rel_path)}`
      : null
  );
  const rawCoverUrl = t.cover_url || "";
  const localCoverUrl = _localCoverUrl(t);
  const coverUrl = t.has_cover && (!rawCoverUrl || rawCoverUrl.startsWith("/api/library/"))
    ? localCoverUrl
    : (rawCoverUrl || localCoverUrl);
  const track = {
    provider: "local",
    source_id: t.rel_path,
    title: t.title || t.filename || "",
    artist: t.artist || "",
    album: t.album || "",
    year: t.year || null,
    cover_url: coverUrl,
    duration: t.duration || 0,
    filename: t.filename || null,
    bitrate: t.bitrate || null,
    size: t.size || 0,
    rel_path: t.rel_path,
    file_url: fileUrl,
    cache_key: key,
    source_kind: t.source_kind || "download",
    library_root_id: t.library_root_id || null,
    library_root_name: t.library_root_name || null,
    library_rel_path: t.library_rel_path || null,
    storage_refs: t.storage_refs || null,
    has_cover: !!t.has_cover,
    has_generated_cover: !!t.has_generated_cover,
    cover_seed: t.cover_seed || null,
    cover_hash: t.cover_hash || null,
    cover_file: t.cover_file || null,
    file_hash: t.file_hash || null,
    mtime: Number(t.mtime) || 0,
    db_id: t.db_id || null,
    real_provider: t.real_provider || null,
    extra: t.extra || null,
    src: fileUrl,
    key,
  };
  return _mergeLibraryMeta(track, _findLibraryMeta(track));
}

export function needsCorsProxy(url) {
  if (!url) return false;
  return (window.SF_CORS_DOMAINS || []).some((d) => url.includes(d));
}

/** Row that follows the playing track when it has none of its own, else -1. */
export function queueGapAt() {
  const gap = state.queueGap;
  return gap && gap.key === state.currentTrack?.key ? gap.at : -1;
}

// Views that know more than their route (chart source, search query) describe
// where a queue was started, so the player cover can jump back to that spot.
const _queueSourceCtxProviders = new Map();
export function registerQueueSourceContext(route, fn) {
  _queueSourceCtxProviders.set(route, fn);
}
export function queueSourceRoute(hash) {
  return String(hash || "").replace(/^#\/?/, "").split(/[/?]/)[0];
}
export function captureQueueSource() {
  const hash = window.location.hash;
  state.queueSourceHash = hash;
  let ctx = null;
  try { ctx = _queueSourceCtxProviders.get(queueSourceRoute(hash))?.() || null; } catch { ctx = null; }
  state.queueSourceCtx = ctx;
}
