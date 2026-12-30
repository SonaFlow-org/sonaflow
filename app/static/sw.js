const VERSION = "sf-pwa-v86";
const APP_CACHE = `${VERSION}:app`;
const API_CACHE = `${VERSION}:api`;
const AUDIO_CACHE = "sf_audio_v1"; // versioned separately — survives SW updates
const SW_BUILD = VERSION.replace(/^sf-pwa-/, "");

self.__SF_SHELL__ = [];
// Content hash of every shell file, same order as the list above; injected with it. Left
// empty (no injection) every file is fetched on each update, as before.
self.__SF_HASHES__ = [];
// Set to true by builds whose "/" may change app under the same address (play + the
// demo behind one nginx): the page is then asked of the network first, the cache only offline.
self.__SF_NAV_NETWORK__ = false;
// Shell list is injected at serve time from a filesystem scan (main.py /sw.js).
const APP_SHELL = ["/", "/manifest.json"].concat(self.__SF_SHELL__);

// A worker that streams audio cannot be replaced: the new one waits, for as long as
// the music plays. The page asks this one to serve the new build's precached files
// meanwhile, so an update never depends on the takeover.
const HANDED_TO = "/__sf_handed_to__";
let _shellBuild = null;

function shellBuild() {
  _shellBuild ||= caches.open(APP_CACHE)
    .then((cache) => cache.match(HANDED_TO))
    .then((mark) => (mark ? mark.text() : SW_BUILD))
    .catch(() => SW_BUILD);
  return _shellBuild;
}

async function handOver(build) {
  if (!await caches.has(`sf-pwa-${build}:app`)) return;
  // Kept in the cache too: the browser stops and restarts workers at will.
  await (await caches.open(APP_CACHE)).put(HANDED_TO, new Response(build));
  _shellBuild = Promise.resolve(build);
}

const openShell = async () => caches.open(`sf-pwa-${await shellBuild()}:app`);

const API_SNAPSHOT_PREFIXES = [
  "/api/user/settings",
  "/api/user/storage",
  "/api/library",
  "/api/providers",
  "/api/labels",
  "/api/charts/sources",
  "/api/charts/countries",
  "/api/charts",
  "/api/system/visualizers",
  "/auth/me",
];

// --- Track audio cache (Cache API) ---
// SW is read-only: main thread is the writer (via cachePut in browser-track-cache.js).
// On intercept: try cache.match → serve full or sliced (Range) Response, else fall through to network.
let _trackCacheEnabled = false;

self.addEventListener("message", (event) => {
  const { data, ports } = event;
  if (data?.type === "sf:track_cache_config") _trackCacheEnabled = !!data.enabled;
  else if (data?.type === "SKIP_WAITING") self.skipWaiting();
  else if (data?.type === "sf:get_version" && ports && ports[0]) {
    // Reply with the build being served so the UI can show the cached PWA version.
    event.waitUntil(shellBuild().then((build) => ports[0].postMessage({ version: `sf-pwa-${build}` })));
  } else if (data?.type === "sf:hand_over" && ports && ports[0]) {
    event.waitUntil(handOver(data.build).catch(() => {}).then(() => ports[0].postMessage({ done: true })));
  }
});

// Memoize last 2 blobs — audio files are immutable, avoids re-reading
// the whole file from Cache Storage on every Range request
const _blobMemo = new Map();
function _memoBlob(url, cached) {
  let p = _blobMemo.get(url);
  if (!p) {
    p = cached.blob();
    p.catch(() => _blobMemo.delete(url));
    _blobMemo.set(url, p);
    if (_blobMemo.size > 2) _blobMemo.delete(_blobMemo.keys().next().value);
  }
  return p;
}

async function _rangedFromCache(cached, request) {
  const range = request.headers.get("range");
  const contentType = cached.headers.get("content-type") || "audio/mpeg";
  if (!range) {
    const blob = await _memoBlob(request.url, cached);
    return new Response(blob, {
      status: 200,
      headers: {
        "Content-Type": contentType,
        "Content-Length": String(blob.size),
        "Accept-Ranges": "bytes",
        "X-Cache-Status": "HIT",
      },
    });
  }
  const m = /bytes=(\d+)-(\d*)/.exec(range);
  if (!m) return cached;
  const blob = await _memoBlob(request.url, cached);
  const size = blob.size;
  const start = parseInt(m[1], 10);
  const end = m[2] ? Math.min(parseInt(m[2], 10), size - 1) : size - 1;
  if (start > end || start >= size) {
    return new Response(null, {
      status: 416,
      headers: { "Content-Range": `bytes */${size}` },
    });
  }
  return new Response(blob.slice(start, end + 1, contentType), {
    status: 206,
    statusText: "Partial Content",
    headers: {
      "Content-Type": contentType,
      "Content-Range": `bytes ${start}-${end}/${size}`,
      "Content-Length": String(end - start + 1),
      "Accept-Ranges": "bytes",
      "X-Cache-Status": "HIT",
    },
  });
}

async function handleAudioFile(request, url) {
  // A seek restart (?start=) is a mid-track stream: caching it would fill the
  // audio cache with fragments no lookup ever asks for.
  if (url.searchParams.has("start")) return fetch(request);
  let cache = null;
  try {
    cache = await caches.open(AUDIO_CACHE);
    const cached = await cache.match(request.url, { ignoreVary: true });
    if (cached) return _rangedFromCache(cached, request);
  } catch (e) {
    console.warn("[SW] cache lookup failed:", e);
  }
  return _fetchTeeCache(request, cache);
}

// Live-stream tee: the media element consumes the network stream, and when it
// reads the body to the very end (track fully streamed) the exact same bytes
// are stored in the audio cache — no second download. Cancelling the client
// stream (track switch) aborts the underlying fetch immediately, so a switch
// never leaves an orphaned background transfer saturating a narrow link.
const _TEE_MAX_BYTES = 256 * 1024 * 1024;

async function _fetchTeeCache(request, cache) {
  const range = request.headers.get("range");
  const m = range ? /^bytes=(\d+)-(\d*)$/.exec(range) : null;
  const fromStart = !range || (m && m[1] === "0" && !m[2]);
  if (!_trackCacheEnabled || !cache || !fromStart) return fetch(request);

  const ctl = new AbortController();
  // Passing our own signal to fetch() DROPS the request's native abort signal.
  // Without re-linking it, a track switch while response headers are still in
  // flight (mobile RTT + transcode start = seconds) leaves an orphaned fetch:
  // the server streams the whole file into a dead socket, starving the narrow
  // link and the 6-connections-per-origin pool → next track stalls 5-10s.
  const reqSignal = request.signal;
  if (reqSignal) {
    if (reqSignal.aborted) throw new DOMException("client aborted", "AbortError");
    reqSignal.addEventListener("abort", () => { try { ctl.abort(); } catch {} });
  }
  const res = await fetch(request, { signal: ctl.signal });
  if (!res.ok || !res.body) return res;
  const contentType = res.headers.get("content-type") || "";
  const looksLikeMedia = /^(audio|video|application\/(octet-stream|ogg|mp4))/i.test(contentType);
  const expectedBytes = parseInt(res.headers.get("content-length") || "0", 10);

  const reader = res.body.getReader();
  let chunks = [];
  let teeBytes = 0;
  const stream = new ReadableStream({
    async pull(controller) {
      let step;
      try {
        step = await reader.read();
      } catch (e) {
        controller.error(e);
        return;
      }
      if (step.done) {
        controller.close();
        // Truncated body (transcode died mid-stream) must not be cached as a full track
        if (chunks && expectedBytes && teeBytes !== expectedBytes) chunks = null;
        if (chunks && (looksLikeMedia || teeBytes >= 30 * 1024)) {
          const type = contentType || "audio/mpeg";
          try {
            await cache.put(request.url, new Response(new Blob(chunks, { type }), {
              headers: { "Content-Type": type, "Content-Length": String(teeBytes) },
            }));
            const clients = await self.clients.matchAll({ includeUncontrolled: true });
            clients.forEach((c) => c.postMessage({ type: "sf:sw_track_cached", url: request.url, size: teeBytes }));
          } catch (e) {
            console.warn("[SW] tee cache.put failed:", e);
          }
        }
        chunks = null;
        return;
      }
      if (chunks) {
        teeBytes += step.value.byteLength;
        if (teeBytes > _TEE_MAX_BYTES) chunks = null;
        else chunks.push(step.value);
      }
      controller.enqueue(step.value);
    },
    cancel() {
      chunks = null;
      try { ctl.abort(); } catch {}
    },
  });
  return new Response(stream, { status: res.status, statusText: res.statusText, headers: res.headers });
}
// --- end track audio cache ---

// Fail fast on a half-dead connection (network switch) instead of hanging
// until the OS TCP timeout. On abort, callers fall back to the cached snapshot.
function fetchWithTimeout(request, ms = 15000) {
  const timeout = AbortSignal.timeout(ms);
  // Keep the request's native abort alive alongside the timeout (see the
  // orphaned-fetch note in _fetchTeeCache).
  const signal = typeof AbortSignal.any === "function" && request.signal
    ? AbortSignal.any([request.signal, timeout])
    : timeout;
  return fetch(request, { signal });
}

function isSameOrigin(url) {
  return url.origin === self.location.origin;
}

function withoutSearch(url) {
  const copy = new URL(url.href);
  copy.search = "";
  return copy.href;
}

function isStaticRequest(url) {
  return url.pathname.startsWith("/static/");
}

// A ?limit= response is a slice of the resource, not the resource. Cached, it
// comes back through the ignoreSearch lookup below as if it were the whole list,
// and the library silently shrinks to one page.
function isPartialPage(url) {
  return url.searchParams.has("limit");
}

function isApiSnapshotRequest(url) {
  // Exclude audio files so SW does not attempt to clone them in memory
  if (url.pathname.startsWith("/api/library/roots/")) return false;
  // The NDJSON snapshot lands in IndexedDB chunk by chunk; buffering it here
  // would hold the whole library in the worker.
  if (url.pathname === "/api/library/stream") return false;
  // Cache share manifest for offline; skip binary share endpoints
  if (/^\/api\/share\/[^/]+\/manifest$/.test(url.pathname)) return true;

  return API_SNAPSHOT_PREFIXES.some((prefix) => (
    url.pathname === prefix || url.pathname.startsWith(`${prefix}/`)
  ));
}

// What each shell cache holds, url -> content hash, written when its precache ends. The
// next build copies every file whose hash did not change instead of downloading it again.
const SHELL_MANIFEST = "/__sf_shell_manifest__";

async function previousShells() {
  const out = [];
  for (const key of await caches.keys()) {
    if (key === APP_CACHE || !key.endsWith(":app")) continue;
    try {
      const cache = await caches.open(key);
      const manifest = await cache.match(SHELL_MANIFEST);
      if (manifest) out.push({ cache, hashes: await manifest.json() });
    } catch {}
  }
  return out;
}

async function unchangedCopy(previous, url, hash) {
  for (const { cache, hashes } of previous) {
    if (hashes[url] !== hash) continue;
    const resp = await cache.match(url).catch(() => null);
    if (resp && resp.ok && !resp.redirected) return resp;
  }
  return null;
}

function shellHashes() {
  const list = self.__SF_HASHES__ || [];
  const out = {};
  if (list.length === self.__SF_SHELL__.length) self.__SF_SHELL__.forEach((url, i) => { out[url] = list[i]; });
  return out;
}

async function cacheAppShell() {
  const cache = await caches.open(APP_CACHE);
  const hashes = shellHashes();
  const hashed = Object.keys(hashes).length > 0;
  const previous = hashed ? await previousShells() : [];
  const stored = {};
  // allSettled + per-fetch timeout: precache is best-effort. One hung/broken
  // asset must never keep install() pending, which would block skipWaiting()
  // and leave the new SW stuck installing while the old worker keeps serving.
  await Promise.allSettled(APP_SHELL.map(async (url) => {
    const hash = hashes[url];
    if (await cache.match(url)) {
      if (hash) stored[url] = hash;
      return;
    }
    const copy = hash ? await unchangedCopy(previous, url, hash) : null;
    if (copy) {
      let ok = true;
      await cache.put(url, copy).catch(() => { ok = false; });
      if (ok) { stored[url] = hash; return; }
    }
    // cache: "reload" bypasses the browser HTTP cache so an update always
    // pulls the FRESH file from the server — never a stale immutable copy.
    const resp = await fetch(url, {
      credentials: "same-origin",
      cache: "reload",
      signal: AbortSignal.timeout(15000),
    });
    if (!resp.ok || resp.redirected) return;
    let ok = true;
    await cache.put(url, resp).catch(() => { ok = false; });
    if (ok && hash) stored[url] = hash;
  }));
  if (hashed) {
    await cache.put(SHELL_MANIFEST, new Response(JSON.stringify(stored), {
      headers: { "content-type": "application/json" },
    })).catch(() => {});
  }
}

self.addEventListener("install", (event) => {
  // skipWaiting in finally so activation never depends on precache succeeding.
  event.waitUntil(cacheAppShell().finally(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys
      .filter((key) => !key.startsWith(VERSION) && key !== AUDIO_CACHE)
      .map((key) => caches.delete(key)));
    await self.clients.claim();
  })());
});

async function staticCacheFirst(request, url) {
  const cache = await openShell();
  // Keep ?v= in the key so a bumped app.js?v=NEW resolves to fresh bytes;
  // fall back to the unversioned precache entry.
  const cacheKey = url.href;
  const cached = await cache.match(cacheKey)
    || await cache.match(withoutSearch(url))
    || await cache.match(request, { ignoreSearch: true });
  // Cache hit: serve straight from cache, NO background network fetch — a
  // per-request revalidation fetch competes with SW-served audio Range
  // requests on the single SW event loop and stutters screen-off playback.
  if (cached) return cached;
  try {
    const resp = await fetch(request);
    if (resp.ok) await cache.put(cacheKey, resp.clone()).catch(() => {});
    return resp;
  } catch {
    return Response.error();
  }
}

// Pages that came from the network with another build than this worker's: their
// modules must come from the network too, or a new app.js meets an old module from
// this worker's cache and the app fails to start.
const _otherBuildClients = new Set();

async function _noteOtherBuild(resp, clientId) {
  if (!clientId || !resp.ok || !(resp.headers.get("content-type") || "").includes("text/html")) return;
  try {
    const build = /window\.APP_BUILD = "([^"]+)"/.exec(await resp.clone().text())?.[1];
    if (build && build !== await shellBuild()) _otherBuildClients.add(clientId);
  } catch {}
}

async function navigationNetworkFirst(request, event) {
  const cache = await openShell();
  const url = new URL(request.url);
  const isShare = url.pathname.startsWith("/share/") || url.pathname === "/pair";
  const cacheKey = isShare ? request : "/";
  try {
    const resp = await fetchWithTimeout(request);
    await _noteOtherBuild(resp, event?.resultingClientId);
    // Only the app page itself may become "/": login, setup and shell pages must not.
    const cacheable = resp.ok && !resp.redirected && (isShare || url.pathname === "/");
    if (cacheable) await cache.put(cacheKey, resp.clone()).catch(() => {});
    if (resp.status >= 500) {
      const fallback = isShare
        ? await cache.match(request) || await cache.match("/")
        : await cache.match("/") || await cache.match("/static/index.html");
      return fallback || resp;
    }
    return resp;
  } catch {
    const fallback = isShare
      ? await cache.match(request) || await cache.match("/")
      : await cache.match("/") || await cache.match("/static/index.html");
    return fallback || Response.error();
  }
}

// The app page comes from cache: a refresh must not wait a network round trip, and
// a new build arrives only through the update button (new worker). The same-build
// copy is refreshed in the background; a login redirect is never stored.
async function navigationCacheFirst(request, event) {
  const cache = await openShell();
  let cached = await cache.match("/");
  // A navigation answered with a redirected response fails with ERR_FAILED.
  if (cached?.redirected) {
    await cache.delete("/").catch(() => {});
    cached = null;
  }
  if (!cached) return navigationNetworkFirst(request, event);
  event.waitUntil(_refreshAppPage(cache));
  return cached;
}

async function _refreshAppPage(cache) {
  try {
    const resp = await fetch("/", { credentials: "same-origin", cache: "no-store", signal: AbortSignal.timeout(15000) });
    if (!resp.ok || resp.redirected) return;
    const html = await resp.clone().text();
    if (!html.includes(`window.APP_BUILD = "${await shellBuild()}"`)) return;
    await cache.put("/", resp);
  } catch {}
}

async function cachedApiSnapshot(cache, request, cacheKey) {
  const cached = await cache.match(cacheKey) || await cache.match(request, { ignoreSearch: true });
  if (cached) {
    const headers = new Headers(cached.headers);
    headers.set("X-sf-Offline-Snapshot", "1");
    return new Response(await cached.clone().blob(), {
      status: cached.status,
      statusText: cached.statusText,
      headers,
    });
  }
  return null;
}

async function apiSnapshotNetworkFirst(request) {
  const cache = await caches.open(API_CACHE);
  const url = new URL(request.url);
  const cacheKey = url.href;
  try {
    const resp = await fetchWithTimeout(request);
    const contentType = resp.headers.get("content-type") || "";
    // The APK answered without its server: keep the last full copy instead.
    if (resp.headers.get("X-SF-Degraded")) {
      return await cachedApiSnapshot(cache, request, cacheKey) || resp;
    }
    if (resp.ok && !isPartialPage(url) && (contentType.includes("application/json") || contentType.startsWith("image/"))) {
      // Fire-and-forget: cache.put should not block returning the response.
      cache.put(cacheKey, resp.clone()).catch(() => {});
    }
    if (resp.status >= 500) {
      return await cachedApiSnapshot(cache, request, cacheKey) || resp;
    }
    return resp;
  } catch {
    const cached = await cachedApiSnapshot(cache, request, cacheKey);
    if (cached) return cached;
    // If image, do not return JSON fallback
    if (request.destination === 'image' || request.url.match(/\.(jpg|jpeg|png|gif|webp|svg)$/)) {
      return Response.error();
    }
    return Response.json({ detail: "Offline and no cached snapshot" }, { status: 503 });
  }
}

// Boot-time reads marked by the page (X-SF-Cache-First): answer from the last
// snapshot at once, then refresh it; the page re-reads when the server copy differed.
async function apiSnapshotCacheFirst(request, event) {
  const cache = await caches.open(API_CACHE);
  const url = new URL(request.url);
  const cached = await cache.match(url.href);
  if (!cached) return apiSnapshotNetworkFirst(request);
  const previous = cached.clone();
  event.waitUntil((async () => {
    try {
      const resp = await fetch(url.href, { credentials: "same-origin", signal: AbortSignal.timeout(15000) });
      if (!resp.ok || resp.headers.get("X-SF-Degraded") || !(resp.headers.get("content-type") || "").includes("application/json")) return;
      const fresh = await resp.clone().text();
      await cache.put(url.href, resp);
      if (fresh === await previous.text()) return;
      const clients = await self.clients.matchAll({ type: "window" });
      clients.forEach((c) => c.postMessage({ type: "sf:api_refreshed", path: url.pathname }));
    } catch {}
  })());
  return cached;
}

// Library covers by content hash or generated file: the stored copy is served
// without a round trip (a redrawn generated cover shows up with the next build's
// cache). A 204 (art still being built) is never stored.
function isStableCover(url) {
  return url.pathname.startsWith("/api/library/cover-by-hash/") || url.pathname === "/api/library/cover-gen";
}

async function stableCoverCacheFirst(request) {
  const cache = await caches.open(API_CACHE);
  const cached = await cache.match(request.url);
  return cached || apiSnapshotNetworkFirst(request);
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;

  const url = new URL(request.url);

  const isLocalRootFile = url.pathname.includes("/api/library/roots/") && (url.pathname.includes("/file/") || url.pathname.endsWith("/file"));
  const isImage = request.destination === 'image' || url.pathname.match(/\.(jpg|jpeg|png|gif|webp|svg)$/) || url.pathname.includes('api/library/cover') || url.pathname.includes('api/images/cover');

  // If external origin and not image — ignore
  if (!isSameOrigin(url) && !isImage) return;

  if (request.mode === "navigate") {
    // The APK's ?sf= hand-off must reach the server, or its cookie is never set.
    if (url.pathname === "/" && url.searchParams.has("sf")) return;
    // Refetched here a navigation reads as a script's request, and the captcha before the demo's sign-in refuses those.
    if (self.__SF_NAV_NETWORK__ && /^\/(login$|auth\/)/.test(url.pathname)) return;
    event.respondWith(url.pathname === "/" && !self.__SF_NAV_NETWORK__ ? navigationCacheFirst(request, event) : navigationNetworkFirst(request, event));
    return;
  }

  if (isSameOrigin(url) && (url.pathname === "/files" || url.pathname.startsWith("/files/") || isLocalRootFile)) {
    // Cache-populating fetches from the page own their abort: skip respondWith
    // entirely so cancellation is native and never leaves an orphaned SW fetch.
    if (request.headers.get("X-SF-Cache-Bypass")) return;
    event.respondWith(handleAudioFile(request, url).catch(() => fetch(request)));
    return;
  }

  // The headphone list is picked online only and must not take cache space.
  if (url.pathname.endsWith("/headphones.bin")) return;

  if (isStaticRequest(url)) {
    if (_otherBuildClients.has(event.clientId)) {
      event.respondWith(fetch(request.url, { credentials: "same-origin", cache: "no-cache" }));
      return;
    }
    event.respondWith(staticCacheFirst(request, url));
    return;
  }

  if (isSameOrigin(url) && isStableCover(url)) {
    event.respondWith(stableCoverCacheFirst(request));
    return;
  }

  if (isApiSnapshotRequest(url) || isImage) {
    if (request.headers.get("X-SF-Cache-First") && !isPartialPage(url)) {
      event.respondWith(apiSnapshotCacheFirst(request, event));
      return;
    }
    event.respondWith(apiSnapshotNetworkFirst(request));
  }
});
