// The local track index: what a scan produced, plus the small updates the rest
// of the app writes back (duration measured at playback, upload marks).

import { TRACKS, FOLDERS, get, put, getAll, getAllByIndex, putMany, deleteMany } from "./db.js";
import { trackId } from "./scanner.js";
import { dlog } from "./debug.js";

// Pressing play must not wait for IndexedDB. The background tag and duration
// passes hold the same database, and a queued read there is exactly the "two
// seconds before it starts" delay. Handles live in memory as well; the store
// stays the source of truth, this is only the fast path.
const _handles = new Map();

export function rememberHandles(records) {
  for (const record of records) {
    if (record?.id && record.handle) _handles.set(record.id, { handle: record.handle, folderId: record.folderId });
  }
}

export function handleFor(id) {
  return _handles.get(id) || null;
}

export function forgetHandles() {
  _handles.clear();
}

export async function listTracks(folderId = null) {
  return folderId ? getAllByIndex(TRACKS, "folderId", folderId) : getAll(TRACKS);
}

export async function getTrack(id) {
  return get(TRACKS, id);
}

export async function previousByPath(folderId) {
  const rows = await listTracks(folderId);
  return new Map(rows.map((row) => [row.relPath, row]));
}

// Mid-scan batch: only the rows, no deletions and no "last scanned" stamp —
// the walk is not finished yet.
export async function appendScanned(records) {
  if (!records.length) return 0;
  rememberHandles(records);
  await putMany(TRACKS, records);
  dlog("scan batch stored", records.length);
  return records.length;
}

export async function saveScan(folder, { records, missing, aborted = false }) {
  rememberHandles(records);
  await putMany(TRACKS, records);
  // A cancelled walk only saw part of the folder: its "missing" list is
  // everything it never reached, and deleting that would gut the index. Same
  // for a walk that returned nothing at all — access revoked mid-scan, drive
  // unplugged — the index is the last good state, not the thing to wipe.
  const lostEverything = !records.length && missing.length > 0;
  if (lostEverything) dlog("scan returned nothing, keeping the existing index", folder.id);
  if (missing.length && !aborted && !lostEverything) {
    await deleteMany(TRACKS, missing.map((relPath) => trackId(folder.id, relPath)));
  }
  const keepOld = aborted || lostEverything;
  const updated = {
    ...folder,
    trackCount: keepOld ? (folder.trackCount || records.length) : records.length,
    lastScanAt: keepOld ? (folder.lastScanAt || 0) : Date.now(),
  };
  await put(FOLDERS, updated);
  dlog("scan stored", folder.id, { kept: records.length, dropped: missing.length });
  return updated;
}

// Background passes write through this: one transaction per batch instead of a
// read plus a write per track, which is what made playback queue behind them.
export async function saveTracks(records) {
  if (!records.length) return 0;
  rememberHandles(records);
  await putMany(TRACKS, records);
  return records.length;
}

export async function patchTrack(id, patch) {
  const row = await getTrack(id);
  if (!row) return null;
  const next = { ...row, ...patch };
  await put(TRACKS, next);
  return next;
}

export async function setDuration(id, seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  return patchTrack(id, { duration: Math.round(seconds) });
}

export async function markUploaded(ids, when = Date.now()) {
  const rows = [];
  for (const id of ids) {
    const row = await getTrack(id);
    if (row) rows.push({ ...row, uploadedAt: when });
  }
  await putMany(TRACKS, rows);
  dlog("marked uploaded", rows.length);
  return rows.length;
}

export async function totals() {
  const rows = await getAll(TRACKS);
  const byFolder = new Map();
  for (const row of rows) {
    byFolder.set(row.folderId, (byFolder.get(row.folderId) || 0) + 1);
  }
  return { tracks: rows.length, byFolder };
}
