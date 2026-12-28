// Offline store for track waveforms: a kilobyte per track in IndexedDB, so a
// track played once draws its shape instantly on every later visit — including
// with the server unreachable. Nothing is written while the feature is off:
// waveform.js only calls put() when the seek bar or the visualizer wants one.
// Every call is best-effort; a browser with storage blocked simply gets misses.

import { serverTwinOf } from "../modules/device-twins.js";

const API = "/api/waveform";
const DB_NAME = "sf_waveforms";
const DB_VERSION = 1;
const STORE = "peaks";
const MAX_ENTRIES = 3000;              // ~3 MB, trimmed oldest-first
const TRIM_EVERY = 200;                // puts between size checks

let _dbPromise = null;
let _putsSinceTrim = 0;

function _open() {
  if (_dbPromise) return _dbPromise;
  _dbPromise = new Promise((resolve, reject) => {
    let req;
    try {
      req = indexedDB.open(DB_NAME, DB_VERSION);
    } catch (e) {
      reject(e);
      return;
    }
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        const store = db.createObjectStore(STORE, { keyPath: "key" });
        store.createIndex("ts", "ts");
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  }).catch((e) => {
    _dbPromise = null;                 // private mode / blocked storage: retry later
    throw e;
  });
  return _dbPromise;
}

function _tx(db, mode) {
  return db.transaction(STORE, mode).objectStore(STORE);
}

// Guest queues can restore as compact refs without file_url, so the link and the
// track number come from the synthetic path; it is never a library file.
export function urlFor(track) {
  if (window.isGuestShare) {
    const m = /^share_([A-Za-z0-9]+)_(\d+)$/.exec(track?.rel_path || "");
    return m ? `/api/share/${m[1]}/peaks/${m[2]}` : null;
  }
  if (!track || track.provider === "device" || track.file_url?.startsWith("/api/share/")) return null;
  // The server already has the wave of a phone file it also holds.
  const twin = serverTwinOf(track);
  if (twin) return urlFor(twin);
  const rel = track.library_rel_path || track.rel_path;
  if (track.library_root_id && rel) {
    return `${API}?root_id=${encodeURIComponent(track.library_root_id)}&path=${encodeURIComponent(rel)}`;
  }
  if (track.rel_path) return `${API}?path=${encodeURIComponent(track.rel_path)}`;
  return null;
}

// Used when a track is cached for offline: a kilobyte next to several megabytes
// of audio. Silent about every failure — the wave is a nicety, not the track.
export async function fetchAndStore(track) {
  const key = urlFor(track);
  if (!key) return false;
  if (await get(key)) return true;
  try {
    const resp = await fetch(key, { credentials: "same-origin", priority: "low" });
    if (!resp.ok) return false;
    const peaks = new Uint8Array(await resp.arrayBuffer());
    if (!peaks.length) return false;
    await put(key, peaks);
    return true;
  } catch {
    return false;
  }
}

export async function get(key) {
  try {
    const db = await _open();
    return await new Promise((resolve) => {
      const req = _tx(db, "readonly").get(key);
      req.onsuccess = () => {
        const row = req.result;
        resolve(row?.peaks instanceof Uint8Array ? row.peaks : null);
      };
      req.onerror = () => resolve(null);
    });
  } catch {
    return null;
  }
}

export async function put(key, peaks) {
  try {
    const db = await _open();
    _tx(db, "readwrite").put({ key, peaks, ts: Date.now() });
    if (++_putsSinceTrim >= TRIM_EVERY) {
      _putsSinceTrim = 0;
      trim();
    }
  } catch {
    /* storage refused: the memory cache still carries this session */
  }
}

// Oldest entries go first; the newest MAX_ENTRIES stay.
export async function trim() {
  try {
    const db = await _open();
    const store = _tx(db, "readwrite");
    const count = await new Promise((resolve) => {
      const req = store.count();
      req.onsuccess = () => resolve(req.result || 0);
      req.onerror = () => resolve(0);
    });
    let over = count - MAX_ENTRIES;
    if (over <= 0) return;
    const cursorReq = _tx(db, "readwrite").index("ts").openCursor();
    cursorReq.onsuccess = () => {
      const cursor = cursorReq.result;
      if (!cursor || over <= 0) return;
      cursor.delete();
      over -= 1;
      cursor.continue();
    };
  } catch {
    /* nothing to trim if the store cannot be opened */
  }
}

export async function clear() {
  try {
    const db = await _open();
    _tx(db, "readwrite").clear();
  } catch {
    /* already gone */
  }
}

// ---- bulk sync -------------------------------------------------------------
// One request per page instead of one per track: the body is 4 bytes of count
// and then, per entry, path length, path, point count, points. Resuming is the
// server's answer, not our bookkeeping.
const BUNDLE_PAGE = 500;
const RESUME_KEY = "sf_wave_sync";     // root id -> last path received

function _resume() {
  try {
    return JSON.parse(localStorage.getItem(RESUME_KEY) || "{}");
  } catch {
    return {};
  }
}

function _saveResume(map) {
  try {
    localStorage.setItem(RESUME_KEY, JSON.stringify(map));
  } catch {
    /* private mode: the sync simply starts over next time */
  }
}

function _parseBundle(buf) {
  const view = new DataView(buf);
  const bytes = new Uint8Array(buf);
  const out = [];
  let off = 0;
  const count = view.getUint32(off); off += 4;
  const decoder = new TextDecoder();
  for (let i = 0; i < count; i += 1) {
    const pathLen = view.getUint16(off); off += 2;
    const path = decoder.decode(bytes.subarray(off, off + pathLen)); off += pathLen;
    const points = view.getUint16(off); off += 2;
    out.push({ path, peaks: bytes.slice(off, off + points) });
    off += points;
  }
  return out;
}

// Pulls what the root has, page by page, from where the last run stopped.
// Returns how many waves were stored. Quiet on every failure: this is a
// background nicety and must never interrupt listening.
export async function syncRoot(rootId, { pages = Infinity, signal } = {}) {
  let stored = 0;
  const resume = _resume();
  let after = resume[rootId] || "";
  for (let page = 0; page < pages; page += 1) {
    if (signal?.aborted) break;
    let buf;
    try {
      const url = `${API}/bundle?root_id=${encodeURIComponent(rootId)}`
        + `&after=${encodeURIComponent(after)}&limit=${BUNDLE_PAGE}`;
      const resp = await fetch(url, { credentials: "same-origin", priority: "low", signal });
      if (!resp.ok) break;
      buf = await resp.arrayBuffer();
    } catch {
      break;
    }
    const items = _parseBundle(buf);
    if (!items.length) break;
    for (const item of items) {
      const key = `${API}?root_id=${encodeURIComponent(rootId)}&path=${encodeURIComponent(item.path)}`;
      await put(key, item.peaks);
      stored += 1;
    }
    after = items[items.length - 1].path;
    resume[rootId] = after;
    _saveResume(resume);
    if (items.length < BUNDLE_PAGE) break;
  }
  return stored;
}

// A rescan can replace files, so a finished sync may need to run again.
export function resetSync(rootId) {
  const resume = _resume();
  delete resume[rootId];
  _saveResume(resume);
}
