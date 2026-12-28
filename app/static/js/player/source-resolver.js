import { Settings } from "../modules/storage-sync.js";
import { get as cacheGet, getCachedNetworkUrl, isEnabled as cacheEnabled } from "../modules/browser-track-cache.js";
import { getTrackCacheKeys } from "../modules/playback-availability.js";
import { deviceTwinOf } from "../modules/device-twins.js";
import { storageForPlayback, storageOfUrl, storageRefs } from "../modules/storages.js";

const PRELOADED_BLOB_TTL_MS = 90 * 1000;

export function localFileUrl(relPath) {
  if (!relPath) return null;
  return `/files?path=${encodeURIComponent(relPath)}`;
}

function libraryRootFileUrl(track) {
  const rootId = track?.library_root_id;
  const relPath = track?.library_rel_path || track?.rel_path;
  if (!rootId || !relPath) return null;
  return `/api/library/roots/${encodeURIComponent(rootId)}/file?path=${encodeURIComponent(relPath)}`;
}

function _appendTranscodeParam(url, enabled) {
  if (!url || !enabled || url.includes("transcode=")) return url;
  const sep = url.includes("?") ? "&" : "?";
  return `${url}${sep}transcode=1`;
}

// Routes that restart ffmpeg at an offset (server: stream_transcoded_from).
// Storage copies are seekable by byte ranges.
function _isShareStream(url) {
  return /^\/api\/share\/[^/]+\/stream\/\d+$/.test((url || "").split("?")[0]);
}

function _supportsStartParam(url) {
  if (!url) return false;
  const p = url.split("?")[0];
  if (p === "/files" || p.startsWith("/files/") || _isShareStream(p)) return true;
  return p.includes("/api/library/roots/") && (p.includes("/file/") || p.endsWith("/file"));
}

// The two lists routes/stream.py works from: what the browser decodes itself,
// and what is too cheap to re-encode.
const BROWSER_NATIVE_EXTS = new Set([".mp3", ".flac", ".m4a", ".aac", ".opus", ".ogg", ".wav", ".webm"]);
const LIGHTWEIGHT_EXTS = new Set([".mp3", ".opus", ".ogg"]);

function _trackExt(track) {
  for (const path of [track?.library_rel_path, track?.rel_path, track?.filename]) {
    const dot = path ? path.lastIndexOf(".") : -1;
    if (dot >= 0) return path.slice(dot).toLowerCase();
  }
  return "";
}

/**
 * True when the server answers this src by piping ffmpeg live. Such a body has
 * no ranges, so a position is reachable only by downloading everything before
 * it — no matter how seekable the element claims the stream is (Chrome reports
 * the whole track from the mp3 Xing header).
 */
export function isLiveTranscodeSrc(track, src) {
  if (!src || src.startsWith("blob:")) return false;
  const path = src.replace(/^https?:\/\/[^/]+/, "");
  if (!_supportsStartParam(path)) return false;
  const ext = _trackExt(track);
  if (!ext) return false;
  if (!BROWSER_NATIVE_EXTS.has(ext)) return true;
  return path.includes("transcode=1") && !LIGHTWEIGHT_EXTS.has(ext);
}

// Only the ffmpeg-restart routes honour start=; a plain file is served whole
// from byte 0 and the parameter is dropped, so the element must seek itself.
function _serverCutsAtOffset(track, url) {
  if (!_supportsStartParam(url)) return false;
  // A share track without an extension is proxied from a provider: no start=.
  if (!_trackExt(track)) return !_isShareStream(url);
  return isLiveTranscodeSrc(track, url);
}

function _appendStartParam(url, startSeconds, track) {
  const sec = Number(startSeconds);
  if (!Number.isFinite(sec) || sec <= 0) return url;
  if (!_serverCutsAtOffset(track, url)) return url;
  const sep = url.includes("?") ? "&" : "?";
  return `${url}${sep}start=${encodeURIComponent(sec.toFixed(3))}`;
}

export function resolveLocalSrc(track, { startSeconds = null } = {}) {
  // A server track with a copy on this phone plays the copy, like a cached one.
  const twin = deviceTwinOf(track);
  if (twin && twin !== track) return resolveLocalSrc(twin, { startSeconds });
  const playbackSource = Settings.get("sf_playback_source", "local");
  const isTranscoding = Settings.get("sf_transcoding", true) === true;
  if (track.file_url) return _appendStartParam(_appendTranscodeParam(track.file_url, isTranscoding), startSeconds, track);

  const store = storageForPlayback(playbackSource);
  const ref = store && storageRefs(track)[store.id];
  if (ref) {
    let url = store.streamUrl(ref);
    if (isTranscoding) url += url.includes("?") ? "&transcode=1" : "?transcode=1";
    return url;
  }

  let url = track.library_root_id ? libraryRootFileUrl(track) : localFileUrl(track.rel_path);
  url = _appendTranscodeParam(url, isTranscoding);
  return _appendStartParam(url, startSeconds, track);
}

// URLs the SW intercepts and can serve from the audio cache (must mirror the
// fetch-handler predicate in sw.js).
function _isSwServedAudioUrl(url) {
  if (!url) return false;
  try {
    const u = new URL(url, window.location.origin);
    if (u.origin !== window.location.origin) return false;
    if (u.pathname === "/files" || u.pathname.startsWith("/files/")) return true;
    return u.pathname.includes("/api/library/roots/") &&
      (u.pathname.includes("/file/") || u.pathname.endsWith("/file"));
  } catch { return false; }
}

// URLs handed out as cache playback: the SW answers them from the track cache, so
// to anything reading the element's src they look like plain server file URLs.
const _cacheServedUrls = new Set();
const _absUrl = (url) => { try { return new URL(url, location.href).href; } catch { return url; } };
if (typeof window !== "undefined") window.addEventListener("sf:track_cache_cleared", () => _cacheServedUrls.clear());

/** True for a URL this module handed out as playback from the track cache. */
export function isCacheServedUrl(url) {
  return !!url && _cacheServedUrls.has(_absUrl(url));
}

export async function getCachedTrackUrl(track, timeoutMs = null, getCachedUrlFast = null) {
  if (!cacheEnabled() || !track) return null;
  const keys = getTrackCacheKeys(track);

  // Prefer the entry's own network URL (NOT resolveLocalSrc — the stored URL
  // may differ, e.g. transcode toggled since caching): the SW streams it from
  // the audio cache with Range support, no full-file blob in page heap.
  if (navigator.serviceWorker?.controller) {
    for (const key of keys) {
      const url = await getCachedNetworkUrl(key);
      if (url && _isSwServedAudioUrl(url)) {
        if (_cacheServedUrls.size > 500) _cacheServedUrls.clear();
        _cacheServedUrls.add(_absUrl(url));
        return url;
      }
    }
  }

  // Fallback: no SW control, or entry stored under a non-SW-served URL
  // (provider streams) — materialize a blob object URL.
  for (const key of keys) {
    const url = timeoutMs === null || typeof getCachedUrlFast !== "function"
      ? await cacheGet(key)
      : await getCachedUrlFast(key, timeoutMs);
    if (url) return url;
  }
  return null;
}

export function consumePreloadedBlobInfo(track, { allow = true } = {}) {
  if (!allow) return null;
  const info = track?.preloadedInfo;
  if (!info?.object_url || !info.url?.startsWith("blob:")) return null;
  if (Date.now() - info.ts >= PRELOADED_BLOB_TTL_MS) {
    try { URL.revokeObjectURL(info.url); } catch {}
    track.preloadedInfo = null;
    return null;
  }
  track.preloadedInfo = null;
  track.is_cached = true;
  track.is_browser_cached = true;
  info.immediate_play = true;
  return info;
}

export async function resolveDownloadedAudioInfo(track, {
  allowBrowserCache = true,
  allowPreloadedBlob = true,
  immediatePlay = false,
  signal = null,
  isCurrent = null,
} = {}) {
  const src = resolveLocalSrc(track, { startSeconds: track?._restoreStartSeconds ?? null });
  if (!src) throw new Error(track?.provider === "local" ? "Local track missing rel_path" : "Downloaded track missing rel_path");

  const preloaded = consumePreloadedBlobInfo(track, { allow: allowPreloadedBlob });
  if (preloaded) return preloaded;

  const direct = { url: src, duration: track.duration, is_cached: false, immediate_play: immediatePlay };
  const owner = storageOfUrl(src);
  if (owner) direct.real_provider = owner.id;
  if (!allowBrowserCache) return direct;

  const cachedUrl = await getCachedTrackUrl(track);
  if (signal?.aborted || (typeof isCurrent === "function" && !isCurrent())) return null;
  if (cachedUrl) {
    return { url: cachedUrl, duration: track.duration, is_cached: true };
  }
  return direct;
}

export async function resolveCachedAudioInfo(track, signal, isCurrent) {
  const cachedUrl = await getCachedTrackUrl(track);
  if (signal?.aborted || (typeof isCurrent === "function" && !isCurrent())) return null;
  if (!cachedUrl) return null;
  track.is_cached = true;
  track.is_browser_cached = true;
  return {
    url: cachedUrl,
    duration: track.duration,
    is_cached: true,
  };
}
