// Device folders: pick one, keep its handle, ask for access again after a restart.
// Handles survive in IndexedDB via structured clone; the permission behind them
// does not always, so every read path goes through ensureAccess() first.

import { dlog, dwarn } from "./debug.js";
import { FOLDERS, TRACKS, get, getAll, put, del, getAllByIndex, deleteMany } from "./db.js";
import { importRoot, removeImported } from "./import-copy.js";
import { isInstalledPwa } from "./capability.js";
import { showToast } from "../ui-utils.js";
import { L } from "../i18n.js";

const PICKER_OPTIONS = { id: "sonaflow-music", mode: "read", startIn: "music" };

// Reading a handle back from IndexedDB deserialises a NEW object every time, and
// a permission granted to one of them is not carried by the next — which is why
// playing a track from a second subfolder asked again. The first instance seen
// in a session becomes the only one anybody uses.
const _live = new Map();

function withLiveHandle(row) {
  if (!row?.handle) return row;
  const live = _live.get(row.id);
  if (live) return { ...row, handle: live };
  _live.set(row.id, row.handle);
  return row;
}

export function liveFolder(id) {
  const handle = _live.get(id);
  return handle ? { id, handle } : null;
}

// A folder copied into the browser (import-copy.js) is stored by its OPFS id:
// not every browser can keep a directory handle in IndexedDB.
async function reviveImported(row) {
  if (!row?.opfsId || row.handle || _live.has(row.id)) return row;
  try {
    const handle = await (await importRoot()).getDirectoryHandle(row.opfsId);
    _live.set(row.id, handle);
    return { ...row, handle };
  } catch (err) {
    dwarn("imported copy missing", row.opfsId, err);
    return row;
  }
}

export async function listFolders() {
  const rows = await getAll(FOLDERS);
  const revived = await Promise.all(rows.map(reviveImported));
  return revived.sort((a, b) => (a.addedAt || 0) - (b.addedAt || 0)).map(withLiveHandle);
}

export async function getFolder(id) {
  return withLiveHandle(await reviveImported(await get(FOLDERS, id)));
}

export async function addImportedFolder({ id, name }) {
  const folder = { id: crypto.randomUUID(), name: name || "Imported", opfsId: id, imported: true,
    addedAt: Date.now(), lastScanAt: 0, trackCount: 0 };
  await saveFolder(folder);
  return getFolder(folder.id);
}

export async function saveFolder(folder) {
  await put(FOLDERS, folder.opfsId ? { ...folder, handle: undefined } : folder);
  return folder;
}

export async function removeFolder(id) {
  _live.delete(id);
  const row = await get(FOLDERS, id);
  if (row?.opfsId) await removeImported(row.opfsId);
  const tracks = await getAllByIndex(TRACKS, "folderId", id);
  await deleteMany(TRACKS, tracks.map((t) => t.id));
  await del(FOLDERS, id);
  dlog("folder removed", id, "tracks", tracks.length);
}

export async function pickFolder() {
  if (typeof window.showDirectoryPicker !== "function") {
    throw new Error("unsupported");
  }
  const handle = await window.showDirectoryPicker(PICKER_OPTIONS);

  for (const existing of await listFolders()) {
    try {
      if (existing.handle && await existing.handle.isSameEntry(handle)) {
        dlog("folder already connected", existing.id);
        _live.set(existing.id, handle);
        return { folder: { ...existing, handle }, existing: true };
      }
    } catch (err) {
      dwarn("isSameEntry failed", err);
    }
  }

  const folder = {
    id: crypto.randomUUID(),
    name: handle.name || "Folder",
    handle,
    addedAt: Date.now(),
    lastScanAt: 0,
    trackCount: 0,
  };
  await saveFolder(folder);
  _live.set(folder.id, handle);
  dlog("folder added", folder.id, folder.name);
  return { folder, existing: false };
}

export async function permissionState(folder) {
  const handle = folder?.handle;
  if (!handle?.queryPermission) return "granted";
  try {
    return await handle.queryPermission({ mode: "read" });
  } catch (err) {
    dwarn("queryPermission failed", err);
    return "prompt";
  }
}

// Must run inside a user gesture when the state is "prompt", otherwise the
// browser rejects the request outright.
export async function ensureAccess(folder, { request = false } = {}) {
  const state = await permissionState(folder);
  if (state === "granted") return "granted";
  if (!request || !folder?.handle?.requestPermission) return state;
  // Shown next to Chrome's prompt: "Allow on every visit" (or an installed app) stops the asking.
  if (!isInstalledPwa()) showToast(L("localfs.install_hint"), "info", 9000);
  try {
    const next = await folder.handle.requestPermission({ mode: "read" });
    dlog("requestPermission", folder.id, next);
    return next;
  } catch (err) {
    dwarn("requestPermission failed", err);
    return "denied";
  }
}

// A track keeps its own file handle, but a handle can go stale (file moved by
// another app); walking the path from the folder handle is the recovery path.
export async function resolveFileHandle(folder, relPath) {
  let dir = folder?.handle;
  if (!dir) return null;
  const parts = String(relPath || "").split("/").filter(Boolean);
  const fileName = parts.pop();
  if (!fileName) return null;
  try {
    for (const part of parts) dir = await dir.getDirectoryHandle(part);
    return await dir.getFileHandle(fileName);
  } catch (err) {
    dwarn("resolveFileHandle failed", relPath, err);
    return null;
  }
}
