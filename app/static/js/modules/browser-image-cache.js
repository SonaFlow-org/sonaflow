const DB_NAME = "sf_image_cache";
const DB_VERSION = 1;
const STORE = "images";
const DEFAULT_LIMIT_BYTES = 250 * 1024 * 1024;
// Per-device limit set by the user in Control Panel > System; the admin value is the default.
const DEVICE_LIMIT_KEY = "sf_image_cache_limit_mb";
// This queue throttles EVERY cover fetch app-wide (search/downloads/charts
// lists, player bar, MediaSession art), not just bulk-scan bursts. Unlike
// the audio bulk-cache (full-file downloads competing for the
// browser's ~6 connections/host), a thumb/medium cover is a few KB — capping
// this at 4 just serializes a page of 50 tiny requests into ~13 sequential
// rounds for no protective benefit. Raised so ordinary list rendering isn't
// throttled by this queue instead of the browser's own connection handling.
// 32 is effectively "let the browser decide": over HTTP/1.1 Chrome caps
// same-origin parallelism at ~6 connections anyway, over HTTP/2 requests
// multiplex on one connection. The app-level cap only guards against queueing
// thousands of DOM-driven jobs at once.
const DEFAULT_MAX_FETCHES = 32;
// External covers (/api/images/cover) hit an origin CDN + Pillow re-encode on
// a cache miss and can take seconds; local covers (/api/library*) are a disk
// read on a cache hit and normally resolve in a few ms. Sharing one queue/cap
// between them means a handful of slow external fetches fill every slot and
// starve the fast local ones behind them -- e.g. opening a folder whose first
// rendered rows include a track with an uncached external cover_url blocks
// every already-converted local thumbnail queued after it. Two independent
// lanes keep local covers flowing regardless of what external fetches are
// doing.
const DEFAULT_MAX_EXTERNAL_FETCHES = 6;

let _db = null;
let _dbPromise = null;
let _limitBytes = DEFAULT_LIMIT_BYTES;
let _maxFetches = DEFAULT_MAX_FETCHES;
let _maxExternalFetches = DEFAULT_MAX_EXTERNAL_FETCHES;
const _lanes = {
  local: { active: 0, queue: [] },
  external: { active: 0, queue: [] },
};
const _memoryUrls = new Map();
const MEMORY_URLS_MAX = 1500;
// In-flight dedup: coalesce concurrent resolveImageUrl() calls for the same
// cache key into a single network request. Prevents double GETs from
// renderTrackMetadata + updateMediaSession (player bar + MediaSession artwork).
const _inflight = new Map();
// The server looked and found no artwork: not asked again until a reload.
const _noCover = new Set();

function _isExternalCoverUrl(url) {
  return url.startsWith("/api/images/cover");
}

// Playback beats artwork: while the player is fetching a track, no new cover
// request is started. Covers resume as soon as the track plays, or after the
// cap below if it never reports that.
const COVER_HOLD_MAX_MS = 6000;
let _holdUntil = 0;
let _holdTimer = 0;
const _directPending = [];

function _coversHeld() {
  return _holdUntil > Date.now();
}

export function setCoverHold(on) {
  clearTimeout(_holdTimer);
  if (on) {
    _holdUntil = Date.now() + COVER_HOLD_MAX_MS;
    _holdTimer = setTimeout(() => setCoverHold(false), COVER_HOLD_MAX_MS);
    return;
  }
  _holdUntil = 0;
  for (const name of Object.keys(_lanes)) _runFetchQueue(name);
  _flushDirectCovers();
}

// Covers loaded straight by the <img> (search/chart rows) bypass the queue, so
// they get the same hold here: the src is parked and assigned on release.
export function setDirectCoverSrc(img, url) {
  if (!img || !url) return;
  if (!_coversHeld()) {
    img.src = url;
    return;
  }
  img.dataset.directCoverSrc = url;
  _directPending.push(img);
}

function _flushDirectCovers() {
  while (_directPending.length) {
    const img = _directPending.shift();
    const url = img.dataset.directCoverSrc;
    delete img.dataset.directCoverSrc;
    // The row may be gone by now (tab switch, re-render).
    if (url && img.isConnected) img.src = url;
  }
}

// Covers of one draw share a number, so a list loads from its top row down.
let _drawNo = 0;
let _drawOpen = false;
let _jobSeq = 0;
function _currentDraw() {
  if (!_drawOpen) {
    _drawOpen = true;
    _drawNo++;
    setTimeout(() => { _drawOpen = false; }, 0);
  }
  return _drawNo;
}

// Player art first, then rows in the document, then rows that left it or wait in a
// prepared page, then pages further ahead. Within a rank the newest draw goes first,
// each from the top.
const _jobRank = ({ want }) => (want.priority === "high" ? 3 : want.priority === "ahead" ? 0 : !want.el || want.el.isConnected ? 2 : 1);

function _takeNextJob(queue) {
  let best = 0;
  let bestRank = _jobRank(queue[0]);
  for (let i = 1; i < queue.length; i++) {
    const a = queue[i], b = queue[best], rank = _jobRank(a);
    if (rank !== bestRank ? rank > bestRank : a.want.draw !== b.want.draw ? a.want.draw > b.want.draw : a.seq < b.seq) {
      best = i;
      bestRank = rank;
    }
  }
  return queue.splice(best, 1)[0];
}

const MAX_OFFSCREEN_FETCHES = 6;
function _runFetchQueue(laneName) {
  if (_coversHeld()) return;
  const lane = _lanes[laneName];
  const max = laneName === "external" ? _maxExternalFetches : _maxFetches;
  while (lane.active < max && lane.queue.length) {
    const job = _takeNextJob(lane.queue);
    // Pages not on screen leave the link free for the one that is.
    if (_jobRank(job) < 2 && lane.active >= MAX_OFFSCREEN_FETCHES) {
      lane.queue.push(job);
      return;
    }
    lane.active++;
    job.fn().then(job.resolve, job.reject).finally(() => {
      lane.active = Math.max(0, lane.active - 1);
      _runFetchQueue(laneName);
    });
  }
}

function _queuedFetch(url, options, want) {
  return new Promise((resolve, reject) => {
    const laneName = _isExternalCoverUrl(url) ? "external" : "local";
    const job = {
      fn: () => fetch(url, options),
      resolve,
      reject,
      want,
      seq: _jobSeq++,
    };
    const lane = _lanes[laneName];
    // Jobs are never cancelled when their <img> leaves the DOM: _takeNextJob puts
    // them behind the page on screen, and they still fill the cache for later.
    lane.queue.push(job);
    _runFetchQueue(laneName);
  });
}

function _openDb() {
  if (_db) return Promise.resolve(_db);
  if (_dbPromise) return _dbPromise;
  if (!("indexedDB" in window)) return Promise.reject(new Error("IndexedDB unavailable"));
  _dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (e) => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains(STORE)) {
        const store = db.createObjectStore(STORE, { keyPath: "key" });
        store.createIndex("lastAccess", "lastAccess", { unique: false });
        store.createIndex("expiresAt", "expiresAt", { unique: false });
      }
    };
    req.onsuccess = (e) => {
      _db = e.target.result;
      _dbPromise = null;
      resolve(_db);
    };
    req.onerror = () => {
      _dbPromise = null;
      reject(req.error);
    };
  });
  return _dbPromise;
}

function _store(mode) {
  return _db.transaction(STORE, mode).objectStore(STORE);
}

function _req(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

// Gets issued in one task share one transaction: a page of rows asks for ~50
// covers at once, and as single-get transactions they queued one behind another.
let _getBatch = null;
function _batchedGet(key) {
  if (!_getBatch) {
    _getBatch = new Map();
    queueMicrotask(_flushGetBatch);
  }
  let job = _getBatch.get(key);
  if (!job) {
    job = {};
    job.promise = new Promise((resolve, reject) => { job.resolve = resolve; job.reject = reject; });
    _getBatch.set(key, job);
  }
  return job.promise;
}

function _flushGetBatch() {
  const batch = _getBatch;
  _getBatch = null;
  let store;
  try {
    store = _store("readonly");
  } catch (e) {
    for (const job of batch.values()) job.reject(e);
    return;
  }
  for (const [key, job] of batch) {
    const req = store.get(key);
    req.onsuccess = () => job.resolve(req.result);
    req.onerror = () => job.reject(req.error);
  }
}

// Covers the page will draw first, read while the library snapshot loads, so
// the rows find their blob URL in memory and get it at creation.
const _warming = new Map();
export async function warmImageUrls(urls, size = "thumb") {
  try {
    await _openDb();
    const jobs = [];
    for (const raw of urls) {
      const url = serverImageUrl(raw, size);
      if (!url || url.startsWith("blob:") || url.startsWith("data:")) continue;
      const key = _cacheKey(url);
      if (_memoryUrls.has(key) || _warming.has(key)) continue;
      const job = _batchedGet(key)
        .then((rec) => (rec && (!rec.expiresAt || rec.expiresAt > Date.now()) ? _blobUrlFromRecord(rec) : null))
        .catch(() => null)
        .finally(() => _warming.delete(key));
      _warming.set(key, job);
      jobs.push(job);
    }
    await Promise.all(jobs);
  } catch {}
}

// Startup belongs to the restoring audio.
const AHEAD_QUIET_MS = 5000;
const AHEAD_MAX_COVERS = 150;
let _aheadTimer = 0;

/** Fetch library covers of pages further ahead, behind everything a row is waiting for. */
export function fetchCoversAhead(urls) {
  clearTimeout(_aheadTimer);
  _aheadTimer = setTimeout(() => {
    const own = [...new Set(urls)].filter((url) => url && _isLocalLibraryCover(url));
    for (const url of own.slice(0, AHEAD_MAX_COVERS)) resolveImageUrl(url, { priority: "ahead" });
  }, Math.max(0, AHEAD_QUIET_MS - performance.now()));
}

// A view's on-screen cover list, written after a draw (when idle, only if
// changed) and warmed at the next start before that view draws.
const _coversKey = (view) => `__sf_covers_${view}`;

export function rememberCovers(view, urls) {
  const storageKey = _coversKey(view);
  const value = JSON.stringify(urls.filter(Boolean).slice(0, 100));
  const write = () => {
    try { if (localStorage.getItem(storageKey) !== value) localStorage.setItem(storageKey, value); } catch {}
  };
  if (typeof requestIdleCallback === "function") requestIdleCallback(write, { timeout: 2000 });
  else setTimeout(write, 0);
}

export function warmRememberedCovers(view, size = "thumb") {
  try {
    const urls = JSON.parse(localStorage.getItem(_coversKey(view)) || "[]");
    if (Array.isArray(urls) && urls.length) return warmImageUrls(urls, size);
  } catch {}
  return null;
}

function _cacheKey(url) {
  try {
    const u = new URL(url, window.location.origin);
    return u.pathname + u.search;
  } catch {
    return url;
  }
}

function _withImageSize(url, size) {
  if (!size || url.startsWith("blob:") || url.startsWith("data:")) return url;
  try {
    const u = new URL(url, window.location.origin);
    if (u.pathname === "/api/images/cover" || u.pathname === "/api/library/cover"
        || u.pathname === "/api/library/cover-gen"
        || u.pathname.startsWith("/api/library/cover-by-hash/")
        || /\/api\/library\/roots\/\d+\/cover$/.test(u.pathname)) {
      u.searchParams.set("size", size);
      return u.origin === window.location.origin ? u.pathname + u.search : u.href;
    }
  } catch {}
  return url;
}

// Artwork resolved from artist/title upstream (chart sources with no covers of
// their own). The server answers 204 while it builds one in the background.
export function isMetaCoverUrl(url) {
  if (!url) return false;
  try {
    return new URL(url, window.location.origin).pathname === "/api/images/cover-meta";
  } catch {
    return false;
  }
}

function _isLocalLibraryCover(url) {
  try {
    const path = new URL(url, window.location.origin).pathname;
    return path === "/api/library/cover"
      || path === "/api/library/cover-gen"
      || path.startsWith("/api/library/cover-by-hash/")
      || /\/api\/library\/roots\/\d+\/cover$/.test(path);
  } catch {
    return false;
  }
}

function _delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// A local cover is a disk read the server may still be extracting; a metadata
// cover is an upstream lookup queued behind up to a hundred others, so it gets
// a longer ladder before the row settles for a placeholder.
const WARM_RETRY_MS = [250, 1000];
const META_WARM_RETRY_MS = [700, 2000, 5000, 11000, 20000];

async function _fetchWithCoverWarmRetry(url, want) {
  let response = await _queuedFetch(url, { credentials: "same-origin", cache: "default" }, want);
  const schedule = _isLocalLibraryCover(url) ? WARM_RETRY_MS
    : isMetaCoverUrl(url) ? META_WARM_RETRY_MS : null;
  if (!schedule) return response;
  for (const delayMs of schedule) {
    if (response.status !== 404 && response.status !== 204) break;
    if (response.headers.get("X-Cover") === "none") break;
    await _delay(delayMs);
    response = await _queuedFetch(url, { credentials: "same-origin", cache: "reload" }, want);
  }
  return response;
}

export function serverImageUrl(url, size = "thumb") {
  if (!url || url.startsWith("blob:") || url.startsWith("data:")) return url;
  try {
    const u = new URL(url, window.location.origin);
    if ((u.protocol === "http:" || u.protocol === "https:") && u.origin !== window.location.origin) {
      return `/api/images/cover?url=${encodeURIComponent(u.href)}&size=${encodeURIComponent(size || "thumb")}`;
    }
  } catch {}
  return _withImageSize(url, size || "thumb");
}

async function _all() {
  await _openDb();
  return _req(_store("readonly").getAll());
}

let _evicting = false;

// Stored bytes as of the last full sweep plus writes since, so startup can skip
// the full-store scan while far under budget (it held the covers' reads ~190 ms).
const STORED_BYTES_KEY = "__sf_image_cache_bytes";
function _knownStoredBytes() {
  try {
    const raw = localStorage.getItem(STORED_BYTES_KEY);
    const n = raw === null ? NaN : Number(raw);
    return Number.isFinite(n) ? n : null;
  } catch { return null; }
}
function _setKnownStoredBytes(n) {
  try { localStorage.setItem(STORED_BYTES_KEY, String(Math.max(0, Math.round(n)))); } catch {}
}

async function _evict() {
  if (_evicting) return;
  _evicting = true;
  try {
    const all = await _all();
    const now = Date.now();
    let total = 0;
    const toDelete = new Set();
    for (const rec of all) {
      if (rec.expiresAt && rec.expiresAt < now) toDelete.add(rec.key);
      else total += rec.size || 0;
    }
    // Only pay the sort when the budget is actually exceeded.
    if (total > _limitBytes) {
      const survivors = all.filter((rec) => !toDelete.has(rec.key));
      survivors.sort((a, b) => (a.lastAccess || 0) - (b.lastAccess || 0));
      for (const rec of survivors) {
        if (total <= _limitBytes) break;
        toDelete.add(rec.key);
        total -= rec.size || 0;
      }
    }
    _setKnownStoredBytes(total);
    if (!toDelete.size) return;
    const store = _store("readwrite");
    await Promise.all([...toDelete].map((key) => _req(store.delete(key)).catch(() => {})));
  } catch {} finally {
    _evicting = false;
  }
}

// _evict() materializes the WHOLE image store (getAll over a 250MB budget), so
// running it after every stored cover turns one page of misses into a train of
// full-store scans on the main thread while audio plays. Amortize it: sweep only
// once a meaningful slice of the budget has been written since the last one.
let _bytesSinceEvict = 0;

function _noteStoredBytes(bytes) {
  const known = _knownStoredBytes();
  if (known !== null) _setKnownStoredBytes(known + (bytes || 0));
  _bytesSinceEvict += bytes || 0;
  if (_bytesSinceEvict < Math.max(4 * 1024 * 1024, _limitBytes * 0.02)) return;
  _bytesSinceEvict = 0;
  _evict();
}

// Access stamps rewrite whole records (blob included): one batched idle write, not one per row.
const _pendingAccess = new Map();
let _accessFlushTimer = 0;

function _flushAccessStamps() {
  _accessFlushTimer = 0;
  if (!_pendingAccess.size) return;
  const recs = [..._pendingAccess.values()];
  _pendingAccess.clear();
  try {
    const store = _store("readwrite");
    for (const rec of recs) store.put(rec);
  } catch {}
}

function _stampAccess(rec, now) {
  rec.lastAccess = now;
  _pendingAccess.set(rec.key || rec.url, rec);
  if (_accessFlushTimer) return;
  const idle = (fn) => (typeof requestIdleCallback === "function" ? requestIdleCallback(fn, { timeout: 10000 }) : fn());
  _accessFlushTimer = setTimeout(() => idle(_flushAccessStamps), 5000);
}

async function _blobUrlFromRecord(rec) {
  const now = Date.now();
  // Only update lastAccess if it's older than 1 hour to avoid excessive DB writes
  if (!rec.lastAccess || now - rec.lastAccess > 3600000) _stampAccess(rec, now);
  const key = rec.key || _cacheKey(rec.url || "");
  const existing = _memoryUrls.get(key);
  if (existing) {
    // Map order is insertion order: re-insert to mark as recently used.
    _memoryUrls.delete(key);
    _memoryUrls.set(key, existing);
    return existing;
  }
  const objectUrl = URL.createObjectURL(rec.blob);
  if (key) {
    _memoryUrls.set(key, objectUrl);
    // Every object URL pins its blob in memory; a big grid would keep
    // thousands alive. The oldest go first, well after they left the screen.
    while (_memoryUrls.size > MEMORY_URLS_MAX) {
      const [oldKey, oldUrl] = _memoryUrls.entries().next().value;
      _memoryUrls.delete(oldKey);
      _revokeMemoUrl(oldUrl);
    }
  }
  return objectUrl;
}

const _blobRegistry = typeof FinalizationRegistry !== "undefined"
  ? new FinalizationRegistry((url) => {
      try { URL.revokeObjectURL(url); } catch (e) {}
    })
  : null;

export const DEVICE_COVER_PREFIX = "device-cover:";

// version (the cover key) changes when the tag pass finds artwork, so a row that
// already shows the stand-in sees a new URL and loads the real cover.
export function deviceCoverUrl(trackId, version = "") {
  return DEVICE_COVER_PREFIX + encodeURIComponent(trackId) + (version ? "#" + encodeURIComponent(version) : "");
}

export async function resolveImageUrl(url, options = {}) {
  // Device tracks (PWA local folders) keep their artwork in the local-fs store;
  // there is no server URL to fetch, so it is resolved to a fresh object URL.
  if (typeof url === "string" && url.startsWith(DEVICE_COVER_PREFIX)) {
    if (options.onlyVerify) return true;
    const id = decodeURIComponent(url.slice(DEVICE_COVER_PREFIX.length).split("#")[0]);
    const [store, covers] = await Promise.all([
      import("./local-fs/store.js"),
      import("./local-fs/covers.js"),
    ]);
    try {
      const record = await store.getTrack(id);
      const blob = record ? await covers.coverBlob(record, { el: options.el }) : null;
      return blob ? URL.createObjectURL(blob) : false;
    } catch (err) {
      console.warn("[local-fs] device cover failed", id, err?.message || err);
      return false;
    }
  }

  url = serverImageUrl(url, options.size || "thumb");
  if (!url || url.startsWith("blob:") || url.startsWith("data:")) return url;

  try {
    await _openDb();
    const key = _cacheKey(url);
    const warming = _warming.get(key);
    if (warming) await warming;
    const memoryUrl = _memoryUrls.get(key);
    if (memoryUrl) return options.onlyVerify ? true : memoryUrl;
    if (_noCover.has(key)) return false;

    const existing = await _batchedGet(key);
    if (existing && (options.allowStale || !existing.expiresAt || existing.expiresAt > Date.now())) {
      return options.onlyVerify ? true : await _blobUrlFromRecord(existing);
    }

    // Dedup concurrent fetches for the same key. Subsequent callers await the
    // same network promise and get an object URL from the shared cached record.
    const inflightKey = options.onlyVerify ? `verify:${key}` : `fetch:${key}`;
    const want = { priority: options.priority, el: options.el, draw: options.draw ?? _currentDraw() };
    let pending = _inflight.get(inflightKey);
    // A row on screen takes over a request made for a page that is not.
    if (pending && _jobRank({ want }) >= _jobRank(pending)) Object.assign(pending.want, want);
    if (!pending) {
      pending = (async () => {
        if (!options.onlyVerify && typeof options.onCacheMiss === "function") {
          try { options.onCacheMiss(url); } catch {}
        }
        const res = await _fetchWithCoverWarmRetry(url, want);
        if (!res.ok || res.status === 204) {
          if (res.headers.get("X-Cover") === "none") _noCover.add(key);
          if (_isLocalLibraryCover(url)) return { fallback: false };
          if (url.startsWith("/api/images/")) return { fallback: false };
          return { fallback: url };
        }
        const contentType = res.headers.get("content-type") || "";
        if (contentType.includes("application/json")) {
          try {
            const json = await res.clone().json();
            if (json === false) return { fallback: false };
          } catch {}
        }
        const blob = await res.blob();
        if (!blob.type.startsWith("image/")) {
          if (url.startsWith("/api/images/")) return { fallback: false };
          return { fallback: url };
        }
        const cc = res.headers.get("cache-control") || "";
        const maxAgeMatch = cc.match(/max-age=(\d+)/i);
        const maxAgeMs = maxAgeMatch ? parseInt(maxAgeMatch[1], 10) * 1000 : 30 * 24 * 60 * 60 * 1000;
        const rec = {
          key,
          url,
          blob,
          mime: blob.type,
          size: blob.size,
          etag: res.headers.get("etag") || "",
          lastAccess: Date.now(),
          expiresAt: Date.now() + maxAgeMs,
        };
        _req(_store("readwrite").put(rec))
          .then(() => _noteStoredBytes(rec.size))
          .catch(() => {});
        return { rec };
      })().finally(() => {
        _inflight.delete(inflightKey);
      });
      pending.want = want;
      _inflight.set(inflightKey, pending);
    }

    const result = await pending;
    if (result.fallback !== undefined) return result.fallback;
    if (options.onlyVerify) return true;
    return await _blobUrlFromRecord(result.rec);
  } catch {
    return url;
  }
}

// WebKit drops every object URL when its networking process restarts; the memo
// then hands out dead URLs until a reload, while the records in IDB are intact.
const _deadUrls = new Set();

// A row may still hold it: marked dead, it is read again instead of losing its picture.
function _revokeMemoUrl(url) {
  _deadUrls.add(url);
  URL.revokeObjectURL(url);
}

function _isMemoOrDeadUrl(src) {
  if (_deadUrls.has(src)) return true;
  for (const u of _memoryUrls.values()) if (u === src) return true;
  return false;
}

// One retry per image and key: the memo is dropped and the record read again.
function _recoverDeadBlob(img, url, onError, options) {
  const src = img.getAttribute("src") || "";
  if (!src.startsWith("blob:")) return false;
  if (img._sfRecoveredSrc === src) return true;
  const key = _cacheKey(url);
  if (img.dataset.blobRetryKey === key || !_isMemoOrDeadUrl(src)) return false;
  img._sfRecoveredSrc = src;
  img.dataset.blobRetryKey = key;
  if (!_deadUrls.has(src)) {
    for (const u of _memoryUrls.values()) _deadUrls.add(u);
    _memoryUrls.clear();
    console.warn("[image-cache] object URLs died, covers re-read from the cache");
  }
  setCachedImage(img, url, onError, options);
  return true;
}

export function setCachedImage(img, url, onError = null, options = {}) {
  url = serverImageUrl(url, options.size || "thumb");
  if (!img || !url) return;
  const key = _cacheKey(url);
  img._sfRecover = () => _recoverDeadBlob(img, url, onError, options);
  if (!img._sfBlobGuard) {
    img._sfBlobGuard = true;
    // One handler per failure: asked twice, the second answer was "no cover" for a picture
    // the first had already put back, and the row threw it away.
    img.addEventListener("error", () => { if (!img._sfRecover?.()) img._sfOnError?.(); });
    img.addEventListener("load", () => {
      img._sfRecoveredSrc = "";
      delete img.dataset.blobRetryKey;
    });
  }
  const memoryUrl = _memoryUrls.get(key);
  if (memoryUrl) {
    img.src = memoryUrl;
    img.dataset.objectUrl = memoryUrl;
  }
  const token = `${Date.now()}:${Math.random()}`;
  img.dataset.imageCacheToken = token;
  img.decoding = "async";
  if (onError) img._sfOnError = onError;
  resolveImageUrl(url, { ...options, el: img, draw: _currentDraw() }).then((resolved) => {
    if (img.dataset.imageCacheToken !== token) return;
    if (resolved === false) {
      if (onError) onError();
      return;
    }
    if (!resolved || resolved === img.src) return;
    const prev = img.dataset.objectUrl;
    img.src = typeof resolved === "string" ? resolved : "";
    
    if (typeof resolved === "string" && resolved.startsWith("blob:")) {
      img.dataset.objectUrl = resolved;
      const isMemoryUrl = _memoryUrls.get(key) === resolved;
      if (_blobRegistry && !isMemoryUrl) {
        try { _blobRegistry.register(img, resolved, img); } catch(e) {}
      }
    }
    
    if (prev && prev.startsWith("blob:") && prev !== resolved && !_memoryUrls.has(_cacheKey(url))) {
      if (_blobRegistry) {
        try { _blobRegistry.unregister(img); } catch(e) {}
      }
      URL.revokeObjectURL(prev);
    }
  }).catch(() => {});
}


export async function getTotalSize() {
  try {
    const all = await _all();
    return all.reduce((sum, rec) => sum + (rec.size || 0), 0);
  } catch {
    return 0;
  }
}

export async function getStorageInfo() {
  try {
    await _openDb();
    const all = await _all();
    return {
      count: all.length,
      totalBytes: all.reduce((s, r) => s + (r.size || 0), 0),
      limitBytes: _limitBytes,
    };
  } catch {
    return { count: 0, totalBytes: 0, limitBytes: _limitBytes };
  }
}

export async function clearAll() {
  try {
    // Pictures on screen keep theirs: the cache is emptied, not the page.
    const onScreen = new Set(Array.from(document.images, (img) => img.src));
    for (const url of _memoryUrls.values()) if (!onScreen.has(url)) _revokeMemoUrl(url);
    _memoryUrls.clear();
    _noCover.clear();
    await _openDb();
    await _req(_store("readwrite").clear());
    _setKnownStoredBytes(0);
  } catch {}
}

// Expired records by the expiresAt index, keys only: no record is read.
async function _sweepExpired() {
  try {
    await _openDb();
    const store = _store("readwrite");
    const req = store.index("expiresAt").openKeyCursor(IDBKeyRange.upperBound(Date.now()));
    await new Promise((resolve) => {
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) return resolve();
        store.delete(cursor.primaryKey);
        cursor.continue();
      };
      req.onerror = () => resolve();
    });
  } catch {}
}

// Maintenance after the startup window, when idle: a full sweep only if the
// stored size is unknown or near the budget.
const BOOT_MAINTENANCE_DELAY_MS = 10000;
function _scheduleBootMaintenance() {
  setTimeout(() => {
    const run = () => {
      const known = _knownStoredBytes();
      if (known === null || known > _limitBytes * 0.9) _evict();
      else _sweepExpired();
    };
    if (typeof requestIdleCallback === "function") requestIdleCallback(run, { timeout: 10000 });
    else run();
  }, BOOT_MAINTENANCE_DELAY_MS);
}

let _serverLimitBytes = 0;
let _explicitLimitBytes = 0;

function _deviceLimitBytes() {
  try {
    const v = parseFloat(localStorage.getItem(DEVICE_LIMIT_KEY));
    return v > 0 ? v * 1024 * 1024 : 0;
  } catch { return 0; }
}

function _applyLimit() {
  const prev = _limitBytes;
  _limitBytes = _deviceLimitBytes() || _explicitLimitBytes || _serverLimitBytes || DEFAULT_LIMIT_BYTES;
  if (_limitBytes < prev && _db) _evict().catch(() => {});
}

// Admin default from /api/user/settings (shared promise with the track cache).
export function setServerLimitMb(mb) {
  const v = Number(mb);
  _serverLimitBytes = v > 0 ? v * 1024 * 1024 : 0;
  _applyLimit();
}

async function _loadServerLimit() {
  if (window.isGuestShare) return;
  try {
    window._sfUserSettingsPromise = window._sfUserSettingsPromise || fetch("/api/user/settings")
      .then((r) => r.ok ? r.json() : null)
      .catch(() => null);
    const data = await window._sfUserSettingsPromise;
    if (data) setServerLimitMb(data.browser_image_cache_limit_mb);
  } catch {}
}

window.addEventListener("sf:image_cache_limit_mb_change", _applyLimit);

export async function init(options = {}) {
  if (options.limitBytes > 0) _explicitLimitBytes = options.limitBytes;
  _applyLimit();
  _loadServerLimit();
  if (options.maxFetches > 0) _maxFetches = Math.max(1, Math.min(32, Number(options.maxFetches) || DEFAULT_MAX_FETCHES));
  if (options.maxExternalFetches > 0) _maxExternalFetches = Math.max(1, Math.min(32, Number(options.maxExternalFetches) || DEFAULT_MAX_EXTERNAL_FETCHES));
  try {
    await _openDb();
    // No full-store scan at boot: it queued the first covers' reads behind a
    // getAll of every record. Sweeping waits out the startup window instead.
    _scheduleBootMaintenance();
  } catch {}
}
