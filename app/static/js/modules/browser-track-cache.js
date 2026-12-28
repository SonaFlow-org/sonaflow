// Track cache backed by Cache API (caches.open) for audio bytes
// plus a tiny IndexedDB store for metadata (LRU + total size + key→url mapping).
// SW intercepts /files/* and /api/library/roots/*/file/* and serves from the same Cache.

const CACHE_NAME = "sf_audio_v1";
const META_DB = "sf_audio_meta_v1";
const META_DB_VERSION = 1;
const META_STORE = "entries";
const SETTINGS_KEY = "sf_browser_track_cache_settings";
// Per-device limit set by the user in Control Panel > System; the server value is the default.
const DEVICE_LIMIT_KEY = "sf_track_cache_limit_gb";

const LEGACY_OPFS_DIR = "sf_tracks";
const LEGACY_IDB_NAME = "sf_track_cache";
const LEGACY_CLEANED_KEY = "sf_audio_v1_legacy_cleaned";
const ORPHANS_KEY = "sf_audio_v1_orphans_found";
// After the start is over: it reads the whole list of stored files.
const ORPHANS_DELAY_MS = 20_000;

let _enabled = false;
let _cacheLimitBytes = 2 * 1024 * 1024 * 1024;
let _db = null;
let _settingsLoad = null;
let _totalCacheBytes = null;
let _lastStorageEstimate = null;
let _lastStorageEstimateTime = 0;
let _persistRequested = false;
const _ESTIMATE_TTL_MS = 15_000;
const _inflightPuts = new Map();

export function isEnabled() { return _enabled; }

// ── IndexedDB metadata ──────────────────────────────────────────────────────

function _openDb() {
  if (_db) return Promise.resolve(_db);
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(META_DB, META_DB_VERSION);
    req.onupgradeneeded = (e) => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains(META_STORE)) {
        const store = db.createObjectStore(META_STORE, { keyPath: "key" });
        store.createIndex("lru", "lru", { unique: false });
        store.createIndex("url", "url", { unique: false });
      }
    };
    req.onsuccess = (e) => {
      _db = e.target.result;
      _db.onversionchange = () => { try { _db.close(); } catch {} _db = null; };
      resolve(_db);
    };
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error("IndexedDB upgrade blocked"));
  });
}

function _tx(mode) { return _db.transaction(META_STORE, mode).objectStore(META_STORE); }

function _idbReq(req) {
  return new Promise((res, rej) => {
    req.onsuccess = () => res(req.result);
    req.onerror = () => rej(req.error);
  });
}

const _metaGet = (key) => _idbReq(_tx("readonly").get(key));
const _metaPut = (rec) => _idbReq(_tx("readwrite").put(rec));
const _metaDelete = (key) => _idbReq(_tx("readwrite").delete(key));
const _metaGetAll = () => _idbReq(_tx("readonly").getAll());
const _metaGetAllByUrl = (url) => _idbReq(_tx("readonly").index("url").getAll(url));

// ── Cache API ───────────────────────────────────────────────────────────────

const _openCache = () => caches.open(CACHE_NAME);

async function _cachePut(url, response) {
  const cache = await _openCache();
  await cache.put(new Request(url), response);
}

async function _cacheHas(url) {
  const cache = await _openCache();
  const r = await cache.match(url, { ignoreVary: true });
  return !!r;
}

async function _cacheDelete(url) {
  const cache = await _openCache();
  await cache.delete(url, { ignoreVary: true });
}

async function _cacheGet(url) {
  const cache = await _openCache();
  return cache.match(url, { ignoreVary: true });
}

// ── Storage helpers ─────────────────────────────────────────────────────────

async function _readStorageEstimate() {
  if (!navigator.storage?.estimate) return null;
  const now = Date.now();
  if (_lastStorageEstimate && now - _lastStorageEstimateTime < _ESTIMATE_TTL_MS) {
    return _lastStorageEstimate;
  }
  try {
    _lastStorageEstimate = await navigator.storage.estimate();
    _lastStorageEstimateTime = now;
    return _lastStorageEstimate;
  } catch { return _lastStorageEstimate; }
}

async function _ensureStoragePersistence() {
  if (_persistRequested || !navigator.storage?.persist) return;
  _persistRequested = true;
  try {
    const granted = await navigator.storage.persist();
    console.info(`[Cache] persistent storage ${granted ? "granted" : "not granted"}`);
  } catch {}
}

function _isQuotaError(err) {
  return err?.name === "QuotaExceededError"
    || err?.name === "NS_ERROR_DOM_QUOTA_REACHED"
    || err?.name === "UnknownError"  // Chrome throws this instead of QuotaExceededError after large writes
    || String(err?.message || "").toLowerCase().includes("quota");
}

async function _effectiveLimit(currentBytes = 0) {
  // Hard-enforce the edition cap even before settings sync sets _cacheLimitBytes.
  const cap = _editionCacheCapGb();
  const appLimit = cap > 0 ? Math.min(_cacheLimitBytes, cap * 1024 * 1024 * 1024) : _cacheLimitBytes;
  const est = await _readStorageEstimate();
  if (!est?.quota || typeof est.usage !== "number") return appLimit;
  const otherOriginBytes = Math.max(0, est.usage - currentBytes);
  const safety = 64 * 1024 * 1024;
  const browserLimit = Math.max(0, est.quota - otherOriginBytes - safety);
  return Math.min(appLimit, browserLimit);
}

function _sumUniqueByUrl(records) {
  const seen = new Set();
  let total = 0;
  for (const r of records) {
    if (!r.url || seen.has(r.url)) continue;
    seen.add(r.url);
    total += r.size || 0;
  }
  return total;
}

async function _initTotalBytes() {
  if (_totalCacheBytes !== null) return;
  _totalCacheBytes = _sumUniqueByUrl(await _metaGetAll());
}

async function _evictForIncoming(incomingBytes, excludeLruMin = 0) {
  await _initTotalBytes();
  const limit = await _effectiveLimit(_totalCacheBytes);
  if (_totalCacheBytes + incomingBytes <= limit) return true;

  const byUrl = new Map();
  for (const rec of await _metaGetAll()) {
    if (!rec.url) continue;
    const lru = rec.lru || 0;
    const g = byUrl.get(rec.url);
    if (!g) byUrl.set(rec.url, { url: rec.url, size: rec.size || 0, lru, keys: [rec.key] });
    else { g.keys.push(rec.key); if (lru > g.lru) g.lru = lru; }
  }
  const groups = [...byUrl.values()].sort((a, b) => a.lru - b.lru);
  let evicted = 0, skippedProtected = 0;
  for (const g of groups) {
    if (_totalCacheBytes + incomingBytes <= limit) break;
    if (excludeLruMin && g.lru >= excludeLruMin) { skippedProtected++; continue; }
    for (const k of g.keys) await _metaDelete(k);
    await _cacheDelete(g.url);
    _totalCacheBytes = Math.max(0, _totalCacheBytes - g.size);
    evicted++;
  }
  const ok = _totalCacheBytes + incomingBytes <= limit;
  console.info(
    `[Cache] evict: removed=${evicted} skippedProtected=${skippedProtected}` +
    ` totalAfter=${(_totalCacheBytes/1e6).toFixed(1)}MB limit=${(limit/1e9).toFixed(2)}GB ok=${ok}`
  );
  return ok;
}

// ── Migration: one-time wipe of legacy OPFS + IDB ───────────────────────────

async function _cleanupLegacy() {
  if (localStorage.getItem(LEGACY_CLEANED_KEY)) return;
  try {
    if (navigator.storage?.getDirectory) {
      const root = await navigator.storage.getDirectory();
      try { await root.removeEntry(LEGACY_OPFS_DIR, { recursive: true }); } catch {}
    }
  } catch {}
  try {
    await new Promise((res) => {
      const r = indexedDB.deleteDatabase(LEGACY_IDB_NAME);
      r.onsuccess = r.onerror = r.onblocked = () => res();
    });
  } catch {}
  try { localStorage.setItem(LEGACY_CLEANED_KEY, "1"); } catch {}
}

// ── Public API ──────────────────────────────────────────────────────────────

export async function get(key) {
  if (!_enabled || !key) return null;
  try {
    await _openDb();
    const rec = await _metaGet(key);
    if (!rec?.url) return null;
    const cached = await _cacheGet(rec.url);
    if (!cached) {
      // Cache evicted externally — drop orphan metadata
      await _metaDelete(key);
      _totalCacheBytes = Math.max(0, (_totalCacheBytes ?? 0) - (rec.size || 0));
      return null;
    }
    _metaPut({ ...rec, lru: Date.now() }).catch(() => {});
    const blob = await cached.blob();
    return URL.createObjectURL(blob);
  } catch { return null; }
}

// URL of the cached entry without materializing a blob: the SW serves the
// same Cache API entry with Range support, so playback needs only the URL.
export async function getCachedNetworkUrl(key) {
  if (!_enabled || !key) return null;
  try {
    await _openDb();
    const rec = await _metaGet(key);
    if (!rec?.url) return null;
    if (!(await _cacheHas(rec.url))) {
      // Cache evicted externally — drop orphan metadata
      await _metaDelete(key);
      _totalCacheBytes = Math.max(0, (_totalCacheBytes ?? 0) - (rec.size || 0));
      return null;
    }
    _metaPut({ ...rec, lru: Date.now() }).catch(() => {});
    return rec.url;
  } catch { return null; }
}

export async function has(key) {
  if (!_enabled || !key) return false;
  const native = await _nativeCache();
  if (native && _nativeKeys(native).includes(key)) return true;
  try {
    await _openDb();
    const rec = await _metaGet(key);
    return !!rec;
  } catch { return false; }
}

// ── Native (APK) disk cache ─────────────────────────────────────────────────
// On the APK's native path the player streams past the service worker and keeps
// its own disk cache under the same settings; keys are the same
// track keys, so the page asks it alongside this cache.
const NATIVE_POLL_MS = 500;

let _nativeHooked = false;

async function _nativeCache() {
  const player = window.SonaFlowPlayer;
  if (!player || typeof player.trackCacheKeys !== "function") return null;
  try {
    const { usesNativePlayerPath, nativeFacade } = await import("../player/native-player.js");
    if (!usesNativePlayerPath()) return null;
    if (!_nativeHooked) {
      _nativeHooked = true;
      // A track the native player finished streaming is cached by now: refresh the marks.
      const changed = () => window.dispatchEvent(new CustomEvent("sf:cache_updated"));
      nativeFacade.addEventListener("ended", changed);
      nativeFacade.addEventListener("sf:native-transition", changed);
    }
    return player;
  } catch { return null; }
}

function _nativeKeys(player) {
  try { return JSON.parse(player.trackCacheKeys() || "[]"); } catch { return []; }
}

async function _nativePut(player, key, src, options) {
  player.cacheTrack(key, src);
  for (;;) {
    if (options?.signal?.aborted) {
      try { player.cancelCacheTrack(key); } catch {}
      return false;
    }
    const state = player.trackCacheState(key);
    if (state === "done") {
      window.dispatchEvent(new CustomEvent("sf:cache_updated"));
      return true;
    }
    if (state === "local" || state === "live") return false;
    if (state === "failed" || state === "") return state === "" && _nativeKeys(player).includes(key);
    await new Promise((r) => setTimeout(r, NATIVE_POLL_MS));
  }
}

export async function put(key, src, options = { evict: true }) {
  if (!_enabled || !src || !key) return false;
  const native = await _nativeCache();
  if (native) return _nativePut(native, key, src, options);
  const tag = `${key}\n${src}`;
  const existing = _inflightPuts.get(tag);
  if (existing) return existing;
  const task = _putUncached(key, src, options).finally(() => {
    if (_inflightPuts.get(tag) === task) _inflightPuts.delete(tag);
  });
  _inflightPuts.set(tag, task);
  return task;
}

async function _putUncached(key, src, options = { evict: true }) {
  let reservedSize = 0;
  try {
    if (_settingsLoad) await _settingsLoad;
    await _openDb();

    // Already cached under this key?
    const existing = await _metaGet(key);
    if (existing) {
      await _metaPut({ ...existing, lru: Date.now() });
      return true;
    }

    // If a different key already cached this URL, just add a metadata alias.
    // Aliases share the on-disk entry — don't bump _totalCacheBytes (size is per-URL not per-key).
    const aliases = await _metaGetAllByUrl(src);
    if (aliases.length && await _cacheHas(src)) {
      const size = aliases[0].size || 0;
      await _metaPut({ key, url: src, size, lru: Date.now() });
      window.dispatchEvent(new CustomEvent("sf:cache_updated"));
      return true;
    }

    // SW live-stream tee may have already stored the bytes (track streamed to
    // the end) without metadata — register it, zero network.
    const teed = await _cacheGet(src);
    if (teed) {
      let size = parseInt(teed.headers.get("content-length") || "0", 10);
      if (!size) { try { size = (await teed.blob()).size; } catch {} }
      await _initTotalBytes();
      await _metaPut({ key, url: src, size: size || 0, lru: Date.now() });
      _totalCacheBytes += size || 0;
      window.dispatchEvent(new CustomEvent("sf:cache_updated"));
      return true;
    }

    await _initTotalBytes();

    // Pre-flight: HEAD or quick GET to estimate size.
    // Bypass header: SW skips respondWith for this request, so abort() owns the
    // network fetch natively and a track switch never orphans the download.
    const fetchInit = { credentials: "same-origin", headers: { "X-SF-Cache-Bypass": "1" } };
    if (options.priority) fetchInit.priority = options.priority;
    // Abortable full-file download: on a slow mobile link an orphaned
    // cache-on-play fetch of a switched-away FLAC hogs the socket pool for
    // minutes, stalling the next track and starving the health probe.
    if (options.signal) fetchInit.signal = options.signal;
    const res = await fetch(src, fetchInit);
    if (!res.ok) {
      if (res.status !== 404) console.warn("[Cache] fetch failed:", res.status, src);
      try { await res.body?.cancel(); } catch {}
      return false;
    }
    const contentLength = parseInt(res.headers.get("content-length") || "0", 10);
    const expectedSize = contentLength || 30 * 1024 * 1024;
    const contentType = res.headers.get("content-type") || "";
    const looksLikeMedia = /^(audio|video|application\/(octet-stream|ogg|mp4))/i.test(contentType);

    // Eviction (only when close to limit to avoid extra IDB scans)
    if (_totalCacheBytes + expectedSize > _cacheLimitBytes * 0.9) {
      const limit = await _effectiveLimit(_totalCacheBytes);
      console.debug(
        `[Cache] pre-flight: total=${(_totalCacheBytes/1e6).toFixed(1)}MB` +
        ` + expected=${(expectedSize/1e6).toFixed(1)}MB` +
        ` > appLimit=${(_cacheLimitBytes/1e9).toFixed(2)}GB*0.9` +
        ` effectiveLimit=${(limit/1e9).toFixed(2)}GB — ${key}`
      );
      if (_totalCacheBytes + expectedSize > limit) {
        if (options.evict === false) {
          try { await res.body?.cancel(); } catch {}
          return false;
        }
        const ok = await _evictForIncoming(expectedSize, options.excludeLruMin || 0);
        if (!ok) {
          console.warn(
            `[Cache] eviction failed — total=${(_totalCacheBytes/1e6).toFixed(1)}MB` +
            ` incoming=${(expectedSize/1e6).toFixed(1)}MB` +
            ` limit=${(limit/1e9).toFixed(2)}GB` +
            ` appLimit=${(_cacheLimitBytes/1e9).toFixed(2)}GB` +
            ` excludeLruMin=${options.excludeLruMin || 0}` +
            ` key=${key}`
          );
          try { await res.body?.cancel(); } catch {}
          return null;
        }
      }
    }

    reservedSize = expectedSize;
    _totalCacheBytes += reservedSize;

    // Read the body manually instead of handing the network stream to
    // cache.put(): once Cache Storage owns the stream, abort() no longer stops
    // the download — an orphaned put keeps saturating a narrow mobile link for
    // the rest of the file. Reader rejects with AbortError immediately.
    const t0 = performance.now();
    let actualSize = 0;
    try {
      const reader = res.body.getReader();
      const chunks = [];
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        actualSize += value.byteLength;
      }
      if (contentLength && actualSize !== contentLength) {
        console.warn(`[Cache] truncated body (${actualSize}/${contentLength}), discarding:`, key);
        _totalCacheBytes = Math.max(0, _totalCacheBytes - reservedSize);
        reservedSize = 0;
        return false;
      }
      const type = contentType || "application/octet-stream";
      await _cachePut(src, new Response(new Blob(chunks, { type }), {
        headers: { "Content-Type": type, "Content-Length": String(actualSize) },
      }));
    } catch (e) {
      _totalCacheBytes = Math.max(0, _totalCacheBytes - reservedSize);
      reservedSize = 0;
      if (_isQuotaError(e)) return null;
      if (e?.name !== "AbortError") console.warn("[Cache] cache.put failed:", e);
      return false;
    }

    // Guard against caching junk 200s (login/error HTML), but keep legitimate
    // short audio: trust the Content-Type, only size-gate non-media responses.
    const MIN_TRACK_SIZE = 30 * 1024; // 30 KB
    if (!looksLikeMedia && actualSize < MIN_TRACK_SIZE) {
      console.warn(`[Cache] Non-media response too small (${(actualSize / 1024).toFixed(1)} KB, type=${contentType}), discarding:`, key);
      try { await _cacheDelete(src); } catch {}
      _totalCacheBytes = Math.max(0, _totalCacheBytes - reservedSize);
      reservedSize = 0;
      return false;
    }

    _totalCacheBytes += (actualSize - reservedSize);
    reservedSize = 0;

    await _metaPut({ key, url: src, size: actualSize, lru: Date.now() });

    const dtMs = performance.now() - t0;
    const mbps = (actualSize / 1024 / 1024) / (dtMs / 1000);
    console.info(`[Cache] ${(actualSize / 1024 / 1024).toFixed(1)} MB in ${dtMs.toFixed(0)} ms → ${mbps.toFixed(1)} MB/s — ${key}`);
    window.dispatchEvent(new CustomEvent("sf:cache_updated"));
    return true;
  } catch (e) {
    if (reservedSize) _totalCacheBytes = Math.max(0, _totalCacheBytes - reservedSize);
    if (e?.name !== "AbortError") console.warn("[Cache] put failed:", e);
    return false;
  }
}

export async function remove(key) {
  try { (await _nativeCache())?.removeCachedTrack(key); } catch {}
  try {
    await _openDb();
    const rec = await _metaGet(key);
    if (!rec) return;
    await _metaDelete(key);
    if (rec.url) {
      const remaining = await _metaGetAllByUrl(rec.url);
      if (!remaining.length) {
        await _cacheDelete(rec.url);
        _totalCacheBytes = Math.max(0, (_totalCacheBytes ?? 0) - (rec.size || 0));
      }
    }
  } catch {}
}

export async function clearAll() {
  try { (await _nativeCache())?.clearTrackCache(); } catch {}
  try {
    _totalCacheBytes = 0;
    // Clear IDB store
    await _openDb();
    await _idbReq(_tx("readwrite").clear());
    // Wipe Cache API bucket
    try { await caches.delete(CACHE_NAME); } catch {}
    await _readStorageEstimate();
    window.dispatchEvent(new CustomEvent("sf:track_cache_cleared"));
    window.dispatchEvent(new CustomEvent("sf:cache_updated"));
  } catch (e) {
    console.error("[Cache] clear failed:", e);
    throw e;
  }
}

export async function getTotalSize() {
  let native = 0;
  try { native = Number((await _nativeCache())?.trackCacheBytes()) || 0; } catch {}
  try {
    await _openDb();
    return native + _sumUniqueByUrl(await _metaGetAll());
  } catch { return native; }
}

export async function getStorageInfo() {
  let cacheBytes = 0, trackCount = 0;
  try {
    await _openDb();
    const all = await _metaGetAll();
    trackCount = all.length;
    cacheBytes = _sumUniqueByUrl(all);
  } catch {}
  const estimate = await _readStorageEstimate();
  return {
    enabled: _enabled,
    cacheBytes,
    trackCount,
    appLimitBytes: _cacheLimitBytes,
    browserUsageBytes: estimate?.usage || 0,
    browserQuotaBytes: estimate?.quota || 0,
    persisted: navigator.storage?.persisted ? await navigator.storage.persisted().catch(() => false) : false,
  };
}

// ── SW tee registration ─────────────────────────────────────────────────────
// The SW stores fully-streamed tracks in the Cache API and notifies the page;
// here we attach the metadata record (key, size, LRU) the read path relies on.

const _absUrl = (url) => new URL(url, window.location.origin).href;

function _keyForUrl(rawUrl) {
  try {
    const u = new URL(rawUrl, window.location.origin);
    const root = /\/api\/library\/roots\/(\d+)\/file(?:\/(.+))?$/.exec(u.pathname);
    const rel = u.searchParams.get("path") || (root?.[2] ? decodeURIComponent(root[2]) : "");
    if (rel) return root ? `local-root:${root[1]}:${rel}` : `local:${rel}`;
  } catch {}
  return null;
}

const _registerSwCached = (url, size) => register(_keyForUrl(url), url, size);

/** Makes room for a file about to be stored; false when it does not fit at all. */
export async function makeRoom(size) {
  try {
    await _openDb();
    await _initTotalBytes();
    if (size > await _effectiveLimit(_totalCacheBytes)) return false;
    return await _evictForIncoming(size);
  } catch { return false; }
}

// One record per key: a second file of the same track (other transcoding) gets its own.
async function _freeKey(key, url) {
  return key && !(await _metaGet(key)) ? key : `orphan:${_absUrl(url)}`;
}

// Files stored without a record (a track skipped before its end, up to 1.0.67) were
// outside the limit for good. Found once, they count and are the first to go.
async function _adoptOrphans() {
  if (localStorage.getItem(ORPHANS_KEY)) return;
  await _openDb();
  const known = new Set((await _metaGetAll()).filter((r) => r.url).map((r) => _absUrl(r.url)));
  const cache = await _openCache();
  let found = 0;
  for (const req of await cache.keys()) {
    if (known.has(req.url)) continue;
    const res = await cache.match(req, { ignoreVary: true });
    if (!res) continue;
    const size = Number(res.headers.get("content-length")) || (await res.blob()).size;
    await _metaPut({ key: await _freeKey(_keyForUrl(req.url), req.url), url: req.url, size, lru: 0 });
    found += 1;
  }
  localStorage.setItem(ORPHANS_KEY, "1");
  if (!found) return;
  console.info(`[Cache] ${found} stored tracks had no record`);
  _totalCacheBytes = null;
  await _evictForIncoming(0);
  window.dispatchEvent(new CustomEvent("sf:cache_updated"));
}

/** Attaches the record of a file already in the cache: it counts, shows and can be evicted. */
export async function register(key, url, size) {
  if (!_enabled || !url || !key) return;
  try {
    await _openDb();
    const own = await _metaGet(key);
    if ((own?.url && _absUrl(own.url) === _absUrl(url)) || (await _metaGetAllByUrl(url)).length) return;
    await _initTotalBytes();
    const lru = Date.now();
    await _metaPut({ key: await _freeKey(key, url), url, size: size || 0, lru });
    _totalCacheBytes += size || 0;
    const limit = await _effectiveLimit(_totalCacheBytes);
    if (_totalCacheBytes > limit) await _evictForIncoming(0, lru);
    console.info(`[Cache] registered stored track (${((size || 0) / 1e6).toFixed(1)} MB) — ${key}`);
    window.dispatchEvent(new CustomEvent("sf:cache_updated"));
  } catch {}
}

export async function getCachedKeys() {
  const native = await _nativeCache();
  const nativeKeys = native ? _nativeKeys(native) : [];
  try {
    await _openDb();
    const all = await _metaGetAll();
    return new Set([...all.map((r) => r.key).filter(Boolean), ...nativeKeys]);
  } catch { return new Set(nativeKeys); }
}

// ── Settings sync ───────────────────────────────────────────────────────────

// Free tier caps the track cache (edition.limits.cache_gb, 0 = unlimited).
function _editionCacheCapGb() {
  const cap = Number(window.SF_EDITION?.limits?.cache_gb);
  return Number.isFinite(cap) && cap > 0 ? cap : 0;
}

function _deviceLimitGb() {
  try {
    const v = parseFloat(localStorage.getItem(DEVICE_LIMIT_KEY));
    return v > 0 ? v : 0;
  } catch { return 0; }
}

function _applySettings(data) {
  if (!data || typeof data !== "object") return;
  _enabled = !!data.browser_track_cache;
  let limitGb = _deviceLimitGb() || Number(data.browser_cache_limit_gb);
  if (Number.isFinite(limitGb) && limitGb > 0) {
    const cap = _editionCacheCapGb();
    if (cap > 0) limitGb = Math.min(limitGb, cap);
    const prev = _cacheLimitBytes;
    _cacheLimitBytes = limitGb * 1024 * 1024 * 1024;
    if (prev !== _cacheLimitBytes)
      console.info(`[Cache] limit: ${(prev/1e9).toFixed(2)}GB → ${limitGb}GB`);
  }
  _syncNativeCache();
}

// The APK's native player streams past the service worker; it keeps its own disk
// cache under the same settings.
function _syncNativeCache() {
  try {
    const player = window.SonaFlowPlayer;
    if (player && typeof player.setTrackCache === "function") player.setTrackCache(_enabled, _cacheLimitBytes);
  } catch {}
}

function _loadStoredSettings() {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (raw) { _applySettings(JSON.parse(raw)); return true; }
  } catch {}
  return false;
}

function _storeSettings(data) {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({
      browser_track_cache: !!data.browser_track_cache,
      browser_cache_limit_gb: Number(data.browser_cache_limit_gb) || 1,
    }));
  } catch {}
}

async function _loadRemoteSettings({ force = false } = {}) {
  if (window.isGuestShare) return;
  try {
    if (force) window._sfUserSettingsPromise = null;
    window._sfUserSettingsPromise = window._sfUserSettingsPromise || fetch("/api/user/settings")
      .then((r) => r.ok ? r.json() : null)
      .catch(() => null);
    const data = await window._sfUserSettingsPromise;
    if (data) {
      _applySettings(data);
      _storeSettings(data);
      const est = await _readStorageEstimate();
      const usedMB = Math.round((est?.usage || 0) / 1048576);
      const quotaMB = Math.round((est?.quota || 0) / 1048576);
      console.info(`[Cache] init: enabled=${_enabled}, used ${usedMB}MB / quota ${quotaMB}MB (app limit ${(_cacheLimitBytes / 1024 / 1024 / 1024).toFixed(2)}GB)`);
    }
  } catch {}
}

function _sendSwConfig() {
  navigator.serviceWorker?.ready.then(reg => {
    reg.active?.postMessage({ type: "sf:track_cache_config", enabled: _enabled });
  }).catch(() => {});
}

export async function init() {
  if (typeof caches === 'undefined') {
    // Cache Storage API requires a secure context (HTTPS or localhost).
    // Accessing via plain HTTP (e.g. local IP) falls here — disable silently.
    console.info('[Cache] Cache Storage API unavailable (non-secure context) — caching disabled');
    window.dispatchEvent(new CustomEvent("sf:cache_ready", { detail: { enabled: false } }));
    return;
  }
  const hasStored = _loadStoredSettings();
  navigator.serviceWorker?.addEventListener("message", ({ data }) => {
    if (data?.type === "sf:sw_track_cached") _registerSwCached(data.url, data.size);
  });
  _settingsLoad = _loadRemoteSettings();
  _ensureStoragePersistence().catch(() => {});
  _cleanupLegacy().catch(() => {});
  if (_enabled) _openDb().catch(() => {});
  if (hasStored) _sendSwConfig();
  window.dispatchEvent(new CustomEvent("sf:cache_ready", { detail: { enabled: _enabled } }));
  _settingsLoad.then(() => {
    if (_enabled) _openDb().catch(() => {});
    if (_enabled) setTimeout(() => _adoptOrphans().catch((err) => console.warn("[Cache] orphans:", err)), ORPHANS_DELAY_MS);
    _sendSwConfig();
    window.dispatchEvent(new CustomEvent("sf:cache_ready", { detail: { enabled: _enabled } }));
  });
}

window.addEventListener("sf:track_cache_limit_gb_change", () => {
  if (_loadStoredSettings()) _sendSwConfig();
});

export function refreshSetting(nextSettings = null) {
  if (nextSettings && typeof nextSettings === "object") {
    _applySettings(nextSettings);
    _storeSettings(nextSettings);
    _sendSwConfig();
    window.dispatchEvent(new CustomEvent("sf:cache_ready", { detail: { enabled: _enabled } }));
  }
  _settingsLoad = _loadRemoteSettings({ force: true }).then(() => {
    _sendSwConfig();
    window.dispatchEvent(new CustomEvent("sf:cache_ready", { detail: { enabled: _enabled } }));
  });
  return _settingsLoad;
}

export function enableGuestCache(allowed) {
  _enabled = !!allowed;
  _sendSwConfig();
  if (_enabled) _openDb().catch(() => {});
  window.dispatchEvent(new CustomEvent("sf:cache_ready", { detail: { enabled: _enabled } }));
}
