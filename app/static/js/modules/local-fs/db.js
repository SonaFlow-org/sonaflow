// IndexedDB for device folders and their scanned tracks.
// Two stores: `folders` keeps the directory handles, `tracks` the index built
// from them. Nothing here touches the network or the server library.

import { dlog } from "./debug.js";

const DB_NAME = "sf_local_fs_v1";
const DB_VERSION = 1;
export const FOLDERS = "folders";
export const TRACKS = "tracks";
export const COVERS = "covers";

let _db = null;

export function openDb() {
  if (_db) return Promise.resolve(_db);
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (e) => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains(FOLDERS)) {
        db.createObjectStore(FOLDERS, { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains(COVERS)) {
        db.createObjectStore(COVERS, { keyPath: "key" });
      }
      if (!db.objectStoreNames.contains(TRACKS)) {
        const store = db.createObjectStore(TRACKS, { keyPath: "id" });
        store.createIndex("folderId", "folderId", { unique: false });
        store.createIndex("fastHash", "fastHash", { unique: false });
      }
    };
    req.onsuccess = (e) => {
      _db = e.target.result;
      _db.onversionchange = () => { try { _db.close(); } catch {} _db = null; };
      dlog("idb open", DB_NAME, DB_VERSION);
      resolve(_db);
    };
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error("local-fs IndexedDB upgrade blocked"));
  });
}

export function idbReq(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function store(name, mode = "readonly") {
  const db = await openDb();
  return db.transaction(name, mode).objectStore(name);
}

export async function put(name, record) {
  return idbReq((await store(name, "readwrite")).put(record));
}

export async function get(name, key) {
  return idbReq((await store(name)).get(key));
}

export async function del(name, key) {
  return idbReq((await store(name, "readwrite")).delete(key));
}

export async function getAll(name) {
  return idbReq((await store(name)).getAll());
}

export async function getAllByIndex(name, index, value) {
  return idbReq((await store(name)).index(index).getAll(value));
}

// One transaction for a whole batch: a per-record transaction on a 5000 track
// folder is what turns a scan into a minute of disk churn.
const WRITE_CHUNK = 500;

function writeChunk(db, name, records) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(name, "readwrite");
    const os = tx.objectStore(name);
    for (const record of records) os.put(record);
    tx.oncomplete = () => resolve(records.length);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

// Chunked on purpose: one transaction over a 10k-track folder holds the store
// for seconds, and every read behind it — covers, playback — waits.
export async function putMany(name, records) {
  if (!records.length) return 0;
  const db = await openDb();
  for (let start = 0; start < records.length; start += WRITE_CHUNK) {
    await writeChunk(db, name, records.slice(start, start + WRITE_CHUNK));
  }
  return records.length;
}

export async function deleteMany(name, keys) {
  if (!keys.length) return 0;
  const db = await openDb();
  // Chunked like putMany: one transaction over a whole root blocks the
  // database for every other reader while it runs.
  for (let i = 0; i < keys.length; i += WRITE_CHUNK) {
    const chunk = keys.slice(i, i + WRITE_CHUNK);
    await new Promise((resolve, reject) => {
      const tx = db.transaction(name, "readwrite");
      const os = tx.objectStore(name);
      for (const key of chunk) os.delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  }
  return keys.length;
}
