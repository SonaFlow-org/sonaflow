import { trustedUserId } from "./active-user.js";

const DB_NAME = "sf_library_cache";
// v3: purge snapshots poisoned by the pre-fix delta stall.
// A stalled second-precision delta saved an incomplete track list under the
// current server revision key, so it never self-healed on reload.
// v4: purge snapshots poisoned by delta merges seeded from a partial
// cold-fetch page (~100 tracks, common on iOS after IDB eviction), see 2.33.
// v5: same shape of poison from the other side — the SW answered a full fetch
// with the cached ?limit=100 page, and the 100 tracks were stored as complete
// under the current revision, see 2.72.
// v6: chunked layout — a meta record plus CHUNK_ROWS-sized track chunks,
// written as the stream arrives. One record holding the whole array (and
// JSON.stringify of it for a size field) meant hundreds of MB cloned on the
// main thread for a big library.
// v7: chunk keys carry the writer's own token (`<key>#<revision>#<token>#<n>`).
// Two writers with the same revision (background stream + delta merge) used to
// overwrite each other's numbered chunks and commit a mixture of both.
const DB_VERSION = 7;
const STORE = "snapshots";
const LEGACY_KEY = "library";
const CHUNK_ROWS = 2000;

let _db = null;

// Per-user snapshot key so that switching users (admin → children) does not
// surface 18+ content cached for a previous account.
function _snapshotKey() {
  const uid = (typeof window !== "undefined" && window._me && window._me.id) || trustedUserId() || "";
  return uid ? `library:u${uid}` : LEGACY_KEY;
}

function _openDb() {
  if (_db) return Promise.resolve(_db);
  if (!("indexedDB" in window)) return Promise.reject(new Error("IndexedDB unavailable"));
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (e) => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains(STORE)) {
        db.createObjectStore(STORE, { keyPath: "key" });
      } else {
        // One-time reset: drop possibly-incomplete snapshots so poisoned tabs
        // fall back to a clean full fetch instead of a matching-revision stale list.
        e.target.transaction.objectStore(STORE).clear();
      }
    };
    req.onsuccess = (e) => { _db = e.target.result; resolve(_db); };
    req.onerror = () => reject(req.error);
  });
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

function _chunkKey(key, revision, token, n) {
  return `${key}#${revision}#${token}#${n}`;
}

function _chunkRange(key, revision = "") {
  const prefix = revision ? `${key}#${revision}#` : `${key}#`;
  return IDBKeyRange.bound(prefix, prefix + "￿", false, false);
}

/**
 * Delete chunks under `key`. `keepPrefix` (the committed writer's prefix) is
 * spared; `onlyPrefix` limits the sweep to one writer's own chunks.
 */
async function _dropChunks(key, { keepPrefix = "", onlyPrefix = "" } = {}) {
  await _openDb();
  const store = _store("readwrite");
  const req = store.openKeyCursor(_chunkRange(key));
  await new Promise((resolve, reject) => {
    req.onsuccess = () => {
      const cur = req.result;
      if (!cur) return resolve();
      const k = String(cur.key);
      const mine = !onlyPrefix || k.startsWith(onlyPrefix);
      const spared = keepPrefix && k.startsWith(keepPrefix);
      if (mine && !spared) store.delete(cur.key);
      cur.continue();
    };
    req.onerror = () => reject(req.error);
  });
}

export async function getLibrarySnapshot() {
  const db = await _openDb();
  const key = _snapshotKey();
  const snap = (await _req(_store("readonly").get(key))) || null;
  // Drop the unscoped legacy entry once — it belonged to whichever user wrote it
  // and would otherwise leak 18+ tracks to a children account.
  if (key !== LEGACY_KEY) {
    try {
      await new Promise((resolve) => {
        const req = _store("readwrite").delete(LEGACY_KEY);
        req.onsuccess = req.onerror = () => resolve();
      });
    } catch {}
  }
  return snap;
}

/**
 * Chunked writer: `add(tracks)` as batches arrive, `commit()` publishes the
 * meta record last, so a snapshot is either complete or absent. Chunks of an
 * abandoned write are swept by the next commit.
 */
/**
 * Size of a stored snapshot, for the status card. New snapshots carry `bytes`;
 * ones written before that field measure a single chunk and scale by the row
 * count, which costs one read instead of loading the whole library.
 */
export async function snapshotBytes(snapshot) {
  if (!snapshot) return 0;
  if (snapshot.bytes) return snapshot.bytes;
  if (snapshot.size) return snapshot.size;
  if (snapshot.tracks) {
    try { return JSON.stringify(snapshot.tracks).length; } catch { return 0; }
  }
  if (!Number.isInteger(snapshot.chunks) || !snapshot.count || !snapshot.token) return 0;
  try {
    await _openDb();
    const rec = await _req(_store("readonly")
      .get(_chunkKey(snapshot.key, snapshot.version, snapshot.token, 0)));
    const rows = rec?.tracks || [];
    if (!rows.length) return 0;
    return Math.round(JSON.stringify(rows).length / rows.length) * snapshot.count;
  } catch {
    return 0;
  }
}


export function beginLibrarySnapshot(version, versionPayload = null) {
  const key = _snapshotKey();
  // Own token: another writer may be filling the same key at the same revision
  // (a background stream and a delta merge race on a cold start), and numbered
  // chunks alone would let them overwrite each other.
  const token = Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
  const prefix = `${key}#${version}#${token}#`;
  let n = 0;
  let count = 0;
  let bytesPerTrack = 0;
  let pending = [];
  const flush = async () => {
    if (!pending.length) return;
    const tracks = pending;
    pending = [];
    await _openDb();
    await _req(_store("readwrite").put({ key: _chunkKey(key, version, token, n++), tracks }));
  };
  return {
    async add(tracks) {
      // One measurement for the whole snapshot: rows are alike, and stringifying
      // every chunk would cost more than the number on the status card is worth.
      if (!bytesPerTrack && tracks.length) {
        try {
          bytesPerTrack = Math.round(JSON.stringify(tracks).length / tracks.length);
        } catch { bytesPerTrack = 0; }
      }
      for (const t of tracks) {
        pending.push(t);
        count++;
        if (pending.length >= CHUNK_ROWS) await flush();
      }
    },
    async commit() {
      await flush();
      await _openDb();
      await _req(_store("readwrite").put({
        key, version, token, versionPayload, chunks: n, count,
        bytes: bytesPerTrack * count, updatedAt: Date.now(),
      }));
      // Everything that is not this snapshot: older revisions and whatever an
      // abandoned writer left behind.
      await _dropChunks(key, { keepPrefix: prefix }).catch(() => {});
      return count;
    },
    /** A stream that never finished: take this writer's chunks with it. */
    async abort() {
      pending = [];
      await _dropChunks(key, { onlyPrefix: prefix }).catch(() => {});
    },
  };
}

export async function saveLibrarySnapshot(version, tracks, versionPayload = null) {
  const w = beginLibrarySnapshot(version, versionPayload);
  await w.add(tracks);
  return w.commit();
}

export async function readLibraryTracks(snapshot) {
  if (!snapshot) return null;
  if (Array.isArray(snapshot.tracks)) return snapshot.tracks;
  if (Number.isInteger(snapshot.chunks)) {
    if (!snapshot.token) return null;  // pre-v7 meta: refetch rather than guess
    await _openDb();
    const out = [];
    const store = _store("readonly");
    for (let i = 0; i < snapshot.chunks; i++) {
      const rec = await _req(store.get(_chunkKey(snapshot.key, snapshot.version, snapshot.token, i)));
      if (!rec || !Array.isArray(rec.tracks)) return null; // torn snapshot: refetch
      for (const t of rec.tracks) out.push(t);
    }
    return out;
  }
  if (snapshot.blob) {
    const text = await snapshot.blob.text();
    const data = JSON.parse(text);
    return Array.isArray(data) ? data : null;
  }
  return null;
}

export async function clearLibrarySnapshot() {
  const db = await _openDb();
  const key = _snapshotKey();
  await _dropChunks(key, {}).catch(() => {});
  return new Promise((resolve, reject) => {
    const req = _store("readwrite").delete(key);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}
