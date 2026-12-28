// Cover art for device tracks, in the order the APK uses:
// embedded artwork -> the server's deterministic render -> our own canvas.
// Whatever wins is stored, so the second time it is offline-ready.

import { COVERS, get, put, store as dbStore, idbReq } from "./db.js";
import { paintCover } from "./painter.js";
import { folderOf, coverKeyFor } from "./cover-key.js";
import { callWorker, workerAvailable } from "./worker-client.js";
import { readTags } from "./tags.js";
import { getTrack, listTracks } from "./store.js";
import { fileForTrackId } from "./playback.js";
import { dlog, dwarn } from "./debug.js";
import { demoRefused } from "../../utils.js";
import { listFolders, liveFolder, ensureAccess } from "./handles.js";
import { healText } from "./text-heal.js";
import { tagsPending, whenTagged, audioBusy } from "./enrich.js";

// Blobs are cached, object URLs are not: the image layer revokes the URL it
// was handed once the <img> is gone, so every caller gets its own.
const LIVE_BLOBS = 60;
// Bumped when the canvas painter changes: covers it drew before are redrawn.
const PAINTER = 2;
const _checked = new Set();
const _blobs = new Map();
const _pending = new Map();
const _upgraded = new Set();

export { folderOf, coverKeyFor };

// A cover is built by a few at a time (all rows of a folder asking at once froze the
// page for a minute). What is built next is the row nearest the screen: a page
// flipped past keeps its requests waiting, but behind the page you are looking at.
// Rank: 3 near the viewport, 2 in the DOM elsewhere (a neighbour swipe page),
// 1 no row any more, 0 the background warm-up. Ties go to the newest request.
const BUILD_SLOTS = 3;
let _building = 0;
let _seq = 0;
const _buildWaiting = [];
const _rowsByKey = new Map();

function noteRow(key, el) {
  if (!el) return;
  let set = _rowsByKey.get(key);
  if (!set) _rowsByKey.set(key, (set = new Set()));
  set.add(el);
}

function rankOf(job) {
  const rows = _rowsByKey.get(job.key);
  let best = job.warm ? 0 : 1;
  if (rows) {
    for (const el of rows) {
      if (!el.isConnected) continue;
      const r = el.getBoundingClientRect();
      if (!r.width && !r.height) { best = Math.max(best, 2); continue; }
      const near = r.bottom > -innerHeight * 0.5 && r.top < innerHeight * 1.5
        && r.right > -innerWidth * 0.5 && r.left < innerWidth * 1.5;
      if (near) return 3;
      best = Math.max(best, 2);
    }
  }
  return best;
}

function buildQueued(record, key, warm = false) {
  return new Promise((resolve, reject) => {
    _buildWaiting.push({ record, key, warm, seq: ++_seq, resolve, reject });
    pumpBuilds();
  });
}

function nextJob() {
  let pick = -1;
  let pickRank = -1;
  for (let i = 0; i < _buildWaiting.length; i++) {
    const job = _buildWaiting[i];
    const rank = rankOf(job);
    if (rank > pickRank || (rank === pickRank && job.seq > _buildWaiting[pick].seq)) {
      pick = i;
      pickRank = rank;
    }
  }
  return pick < 0 ? null : _buildWaiting.splice(pick, 1)[0];
}

function pumpBuilds() {
  while (_building < BUILD_SLOTS && _buildWaiting.length) {
    const job = nextJob();
    if (!job) return;
    _building += 1;
    build(job.record).then(job.resolve, job.reject).finally(() => {
      _building -= 1;
      setTimeout(pumpBuilds, 0);
    });
  }
}

function remember(key, blob) {
  _blobs.set(key, blob);
  while (_blobs.size > LIVE_BLOBS) {
    _blobs.delete(_blobs.keys().next().value);
  }
}

async function embedded(record) {
  if (!record.hasArt) return null;
  const found = await fileForTrackId(record.id, { request: false });
  if (!found?.file) return null;
  const meta = await readTags(found.file, { withPicture: true });
  return meta.picture || null;
}

// The demo caps cover renders per minute (429 + Retry-After): stop asking until then
// instead of sending every album of a large folder into the limit; canvas meanwhile.
let _serverPausedUntil = 0;

// Folder art next to the audio, found the way the server finds it (app/library.py
// find_dir_cover): these names in priority order, then one level of art subfolders.
const FOLDER_ART_STEMS = ["cover", "folder", "front", "album", "orig"];
const FOLDER_ART_EXTS = [".jpg", ".jpeg", ".png", ".webp"];
const FOLDER_ART_SUBDIRS = new Set(["covers", "artwork", "artworks", "scans", "scan", "art", "images"]);
const FOLDER_ART_MAX_BYTES = 400 * 1024;
const _folderArt = new Map();

async function _artIn(dir, withSubdirs) {
  const files = new Map();
  const subdirs = [];
  for await (const [name, handle] of dir.entries()) {
    const low = name.toLowerCase();
    if (handle.kind === "file") files.set(low, handle);
    else if (withSubdirs && FOLDER_ART_SUBDIRS.has(low)) subdirs.push(handle);
  }
  for (const stem of FOLDER_ART_STEMS) {
    for (const ext of FOLDER_ART_EXTS) {
      const hit = files.get(stem + ext);
      if (hit) return hit;
    }
  }
  for (const sub of subdirs) {
    const hit = await _artIn(sub, false);
    if (hit) return hit;
  }
  return null;
}

// A scan of a whole booklet can be megabytes: the list only needs a thumbnail.
async function _shrink(file) {
  if (file.size <= FOLDER_ART_MAX_BYTES || typeof OffscreenCanvas === "undefined") return file;
  try {
    const bitmap = await createImageBitmap(file, { resizeWidth: 512, resizeQuality: "high" });
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    canvas.getContext("2d").drawImage(bitmap, 0, 0);
    bitmap.close?.();
    return await canvas.convertToBlob({ type: "image/webp", quality: 0.85 });
  } catch (err) {
    dwarn("folder art resize failed", err?.message || err);
    return file;
  }
}

// Walking a folder through the Android file API costs 0.2-1.2 s, so "this folder has no
// art" is remembered between sessions (until the folder is scanned again).
const ART_FLAG_PREFIX = "folderart:";
const ART_FLAG_TTL_MS = 14 * 24 * 3600 * 1000;
const _artFlags = new Map();
const _artChecks = new Map();
let _artChain = Promise.resolve();

function artFlagKey(record) {
  return `${ART_FLAG_PREFIX}${record.folderId}|${folderOf(record.relPath)}`;
}

// "found" | "missing" | "unknown", from memory or the stored flag: it never walks the folder.
async function artStatus(record) {
  const key = artFlagKey(record);
  if (_artFlags.has(key)) return _artFlags.get(key);
  const saved = await get(COVERS, key).catch(() => null);
  const fresh = !!saved && Date.now() - saved.at < ART_FLAG_TTL_MS;
  const status = !fresh ? "unknown" : saved.found ? "found" : "missing";
  if (status !== "unknown") _artFlags.set(key, status);
  return status;
}

function rememberArt(record, found) {
  const key = artFlagKey(record);
  _artFlags.set(key, found ? "found" : "missing");
  put(COVERS, { key, found, at: Date.now() }).catch(() => {});
}

export async function forgetFolderArtFlags(folderId) {
  const lead = `${ART_FLAG_PREFIX}${folderId}|`;
  for (const key of [..._artFlags.keys()]) if (key.startsWith(lead)) _artFlags.delete(key);
  for (const key of [..._folderArt.keys()]) if (key.startsWith(`${folderId}|`)) _folderArt.delete(key);
  for (const key of [..._artChecks.keys()]) if (key.startsWith(`${folderId}|`)) _artChecks.delete(key);
  try {
    const range = IDBKeyRange.bound(lead, lead + String.fromCharCode(65535));
    const s = await dbStore(COVERS, "readwrite");
    await idbReq(s.delete(range));
  } catch (err) {
    dwarn("folder art flags not cleared", err?.message || err);
  }
}

function folderArt(record) {
  const dirPath = folderOf(record.relPath);
  const key = `${record.folderId}|${dirPath}`;
  if (!_folderArt.has(key)) {
    _folderArt.set(key, (async () => {
      const folder = liveFolder(record.folderId) || (await listFolders()).find((f) => f.id === record.folderId);
      if (!folder?.handle || (await ensureAccess(folder)) !== "granted") return null;
      let dir = folder.handle;
      for (const part of dirPath.split("/").filter(Boolean)) dir = await dir.getDirectoryHandle(part);
      const handle = await _artIn(dir, true);
      const file = handle ? await handle.getFile() : null;
      const art = file && file.size ? await _shrink(file) : null;
      rememberArt(record, !!art);
      return art;
    })().catch((err) => {
      dwarn("folder art lookup failed", dirPath, err?.message || err);
      return null;
    }));
  }
  return _folderArt.get(key);
}

// A walk of a folder costs 0.2-1.2 s on a phone, so it never holds a row up: the stand-in
// is shown at once and the folder is looked at here, one at a time, when nothing else is
// going on. Art that turns up replaces the stand-in of this record; the other albums of the
// folder follow when their own row asks (the flag then says "found").
function checkFolderArtLater(record) {
  const folderKey = `${record.folderId}|${folderOf(record.relPath)}`;
  if (_artChecks.has(folderKey)) return _artChecks.get(folderKey);
  const task = _artChain.then(async () => {
    if ((await artStatus(record)) !== "unknown") return;
    await warmTurn();
    const art = await folderArt(record);
    if (!art) return;
    const key = coverKeyFor(record);
    const stored = await get(COVERS, key).catch(() => null);
    if (stored?.source === "canvas") {
      await put(COVERS, { key, blob: art, source: "folder", at: Date.now() }).catch(() => {});
      _blobs.delete(key);
    }
  }).catch((err) => dwarn("folder art check failed", err?.message || err));
  _artChain = task;
  _artChecks.set(folderKey, task);
  return task;
}

async function fromServer(record) {
  if (navigator.onLine === false) return null;
  if (Date.now() < _serverPausedUntil) return null;
  // The demo and play editions never render covers on the server: the browser draws them.
  if (demoRefused("GET", "/api/covers/render")) return null;
  const params = new URLSearchParams({
    artist: healText(record.artist) || "",
    album: healText(record.album) || "",
    title: healText(record.title) || "",
    filename: record.name || "",
    folder: folderOf(record.relPath),
    size: "medium",
  });
  try {
    const res = await fetch(`/api/covers/render?${params}`, { credentials: "same-origin", priority: "low" });
    if (res.status === 429) {
      const wait = Number(res.headers.get("Retry-After")) || 60;
      _serverPausedUntil = Date.now() + wait * 1000;
      dlog("cover renders paused", wait);
      return null;
    }
    if (!res.ok) return null;
    const blob = await res.blob();
    return blob.size ? blob : null;
  } catch (err) {
    dlog("server render unavailable", err?.message || err);
    return null;
  }
}

// A 512px canvas plus a webp encode is the most expensive thing a scrolling
// list can trigger, so it runs in the worker whenever there is one.
async function paint(meta) {
  if (workerAvailable()) {
    try {
      return await callWorker("paint", { meta, edge: 512 });
    } catch (err) {
      dwarn("worker paint failed, drawing here", err?.message || err);
    }
  }
  return paintCover(meta);
}

// Only a picture the browser can actually decode is kept: a broken or empty one
// would sit in the row as a blank square for good.
async function decodable(blob) {
  if (!blob?.size) return false;
  if (typeof createImageBitmap !== "function") return true;
  try {
    const bitmap = await createImageBitmap(blob);
    bitmap.close?.();
    return true;
  } catch {
    return false;
  }
}

async function build(record) {
  const own = await embedded(record).catch((err) => { dwarn("embedded art failed", err); return null; });
  // Embedded art can be a multi-megabyte scan too: stored and drawn as a thumbnail.
  const ownThumb = own ? await _shrink(own) : null;
  if (await decodable(ownThumb)) return { blob: ownThumb, source: "tags" };
  if (own) dwarn("embedded art does not decode", record.relPath);

  const status = await artStatus(record);
  const folderCover = status === "found" ? await folderArt(record) : null;
  if (status === "unknown") checkFolderArtLater(record);
  if (await decodable(folderCover)) return { blob: folderCover, source: "folder" };

  const rendered = await fromServer(record);
  if (await decodable(rendered)) return { blob: rendered, source: "server" };

  const meta = {
    artist: healText(record.artist),
    album: healText(record.album),
    title: healText(record.title),
    filename: record.name,
    folder: folderOf(record.relPath),
  };
  return { blob: await paint(meta), source: "canvas", painter: PAINTER };
}

// Whatever fails on the way, the row gets a drawn cover rather than nothing.
async function lastResort(record) {
  try {
    return await paintCover({
      artist: healText(record.artist),
      album: healText(record.album),
      title: healText(record.title),
      filename: record.name,
      folder: folderOf(record.relPath),
    });
  } catch (err) {
    dwarn("cover paint failed", record.relPath, err?.message || err);
    return null;
  }
}

async function usable(stored, record) {
  if (!stored?.blob?.size) return false;
  if (stored.source === "canvas") {
    // A stand-in gives way to folder art, and a cover of an older painter is redrawn.
    if (stored.painter !== PAINTER) return false;
    const status = await artStatus(record);
    if (status === "found") return false;
    if (status === "unknown") checkFolderArtLater(record);
    return true;
  }
  if (_checked.has(stored.key)) return true;
  const ok = await decodable(stored.blob);
  if (ok) _checked.add(stored.key);
  else dwarn("stored cover does not decode, rebuilding", stored.key);
  return ok;
}

// A cover drawn while offline is replaced by the server's richer one the next
// time the app runs online — once per key per session, in the background.
function upgradeLater(record, key, stored) {
  if (stored.source !== "canvas" || _upgraded.has(key) || navigator.onLine === false) return;
  _upgraded.add(key);
  fromServer(record).then((blob) => {
    if (!blob) return;
    put(COVERS, { key, blob, source: "server", at: Date.now() });
    dlog("cover upgraded from server", key);
  }).catch(() => {});
}

// While the tag pass runs a row waits for its own tags: a canvas drawn from the
// file name is replaced seconds later by the embedded art, and costs ~0.2 s each.
async function afterTags(record) {
  if (record.tagged || !tagsPending()) return record;
  await whenTagged(record.id);
  return (await getTrack(record.id).catch(() => null)) || record;
}

export async function coverBlob(record, { el = null, warm = false } = {}) {
  if (!record) return null;
  const pendKey = coverKeyFor(record);
  const early = _blobs.get(pendKey);
  if (early) return early;
  noteRow(pendKey, el);
  if (_pending.has(pendKey)) return _pending.get(pendKey);

  let finalKey = pendKey;
  const job = (async () => {
    let key = pendKey;
    try {
      record = await afterTags(record);
      key = coverKeyFor(record);
      // The tag pass can change the key (art found): rows asking under the old one follow.
      finalKey = key;
      if (key !== pendKey) for (const row of _rowsByKey.get(pendKey) || []) noteRow(key, row);
      const live = _blobs.get(key);
      if (live) return live;
      let stored = await get(COVERS, key).catch(() => null);
      if (!(await usable(stored, record))) {
        stored = { key, ...(await buildQueued(record, key, warm && !el)), at: Date.now() };
        if (!stored.blob?.size) throw new Error("no cover could be built");
        await put(COVERS, stored).catch((err) => dwarn("cover not stored", key, err?.message || err));
      }
      upgradeLater(record, key, stored);
      remember(key, stored.blob);
      return stored.blob;
    } catch (err) {
      dwarn("cover failed, drawing a stand-in", record.relPath, err?.message || err);
      const blob = await lastResort(record);
      if (blob) remember(key, blob);
      return blob;
    }
  })();

  _pending.set(pendKey, job);
  try {
    return await job;
  } finally {
    _pending.delete(pendKey);
    _rowsByKey.delete(pendKey);
    _rowsByKey.delete(finalKey);
  }
}

// The tag pass already holds the file: the picture it found is stored right then, so a row
// never has to read the audio again. One per album key; the rest of the album is dropped.
const _embedWaiting = [];
const _embedSeen = new Set();
let _embedding = false;

export function storeEmbedded(record, picture) {
  if (!picture?.size || !record?.hasArt) return;
  const key = coverKeyFor(record);
  if (_embedSeen.has(key)) return;
  _embedSeen.add(key);
  _embedWaiting.push({ record, key, picture });
  if (!_embedding) drainEmbedded();
}

async function drainEmbedded() {
  _embedding = true;
  try {
    while (_embedWaiting.length) {
      const { key, picture } = _embedWaiting.shift();
      try {
        if (_blobs.has(key) || _pending.has(key)) continue;
        const stored = await get(COVERS, key).catch(() => null);
        if (stored?.blob?.size && stored.source !== "canvas") continue;
        const thumb = await _shrink(picture);
        if (!(await decodable(thumb))) continue;
        await put(COVERS, { key, blob: thumb, source: "tags", at: Date.now() });
      } catch (err) {
        dwarn("embedded cover not stored", key, err?.message || err);
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  } finally {
    _embedding = false;
  }
}

// Covers of a library scanned before the tag pass stored them: built one at a time behind
// whatever a row on screen asks for, slower while a track plays, paused in a hidden tab.
let _warming = false;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function warmTurn() {
  for (;;) {
    if (document.hidden) { await sleep(2000); continue; }
    if (_buildWaiting.some((job) => !job.warm)) { await sleep(300); continue; }
    await sleep(audioBusy() ? 1000 : 120);
    return;
  }
}

export async function warmCovers() {
  if (_warming || typeof document === "undefined") return;
  _warming = true;
  try {
    const records = (await listTracks()).filter((record) => record.tagged);
    const seen = new Set();
    // Pictures inside the audio first (the slow read), stand-ins after.
    for (const withArt of [true, false]) {
      for (const record of records) {
        if (!!record.hasArt !== withArt) continue;
        const key = coverKeyFor(record);
        if (seen.has(key) || _blobs.has(key)) continue;
        seen.add(key);
        await warmTurn();
        const stored = await get(COVERS, key).catch(() => null);
        if (stored?.blob?.size) {
          // A stand-in gives way to folder art: looked for once, the answer is remembered.
          if (stored.source === "canvas") await checkFolderArtLater(record);
          continue;
        }
        await coverBlob(record, { warm: true }).catch(() => null);
      }
    }
    dlog("cover warm-up done", seen.size);
  } finally {
    _warming = false;
  }
}

export async function coverUrl(record) {
  const blob = await coverBlob(record);
  return blob ? URL.createObjectURL(blob) : null;
}

export function forgetCovers() {
  _blobs.clear();
  _embedSeen.clear();
  _folderArt.clear();
  _upgraded.clear();
}

// MediaSession will not take a blob: URL, so the lock-screen artwork for a
// device track has to be inlined.
// Chrome refuses a MediaImage URL over ~2 MB, and refusing it there paused playback.
const MEDIA_SESSION_MAX_BYTES = 1400 * 1024;

export async function coverDataUrlForTrackId(id) {
  const record = await getTrack(id);
  const stored = record ? await coverBlob(record) : null;
  const blob = stored ? await _shrink(stored) : null;
  if (!blob || blob.size > MEDIA_SESSION_MAX_BYTES) return null;
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => resolve(null);
    reader.readAsDataURL(blob);
  });
}
