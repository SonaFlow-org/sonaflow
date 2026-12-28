// Playing a device file: the stored handle becomes an object URL.
// A small ring of live URLs is kept so switching tracks back and forth does not
// leak one per play, and so the previous track survives a quick "prev".

import { getTrack, setDuration, handleFor } from "./store.js";
import { listFolders, ensureAccess, resolveFileHandle, liveFolder } from "./handles.js";
import { dlog, dwarn } from "./debug.js";

export const DEVICE_PROVIDER = "device";
const LIVE_URLS = 3;

const _live = new Map();

export function isDeviceTrack(track) {
  return track?.provider === DEVICE_PROVIDER && !!track?.device_id;
}

// Revoking the URL a media element is still pointed at kills playback mid-track,
// and the queue may hand the same track back (repeat, prev) after we dropped it.
function inUse(url) {
  for (const el of document.querySelectorAll("audio, video")) {
    if (el.src === url || el.currentSrc === url) return true;
  }
  return false;
}

function remember(id, url) {
  _live.set(id, url);
  if (_live.size <= LIVE_URLS) return;
  for (const [key, stale] of [..._live]) {
    if (_live.size <= LIVE_URLS) break;
    if (key === id || inUse(stale)) continue;
    _live.delete(key);
    try { URL.revokeObjectURL(stale); } catch {}
  }
}

// The URL of one track, dropped so the next resolve reads the file again.
export function forgetUrl(id) {
  const url = _live.get(id);
  if (!url) return;
  _live.delete(id);
  try { URL.revokeObjectURL(url); } catch {}
}

export function releaseAll() {
  for (const url of _live.values()) {
    try { URL.revokeObjectURL(url); } catch {}
  }
  _live.clear();
}

// request: false for background work (covers): asking for the folder outside a click
// shows nothing useful and only spams the "allow on every visit" hint.
export async function fileForTrackId(id, { request = true } = {}) {
  // Fast path: both handles are already in memory, so pressing play does not
  // wait behind whatever the background passes are writing right now.
  const cached = handleFor(id);
  const folderLive = cached ? liveFolder(cached.folderId) : null;
  if (cached && folderLive && (await ensureAccess(folderLive, { request })) === "granted") {
    try {
      return { file: await cached.handle.getFile(), record: null, handle: cached.handle };
    } catch (err) {
      dwarn("cached handle went stale", id, err);
    }
  }

  const record = await getTrack(id);
  if (!record) return null;

  const folders = await listFolders();
  const folder = folders.find((f) => f.id === record.folderId);
  if (!folder) return null;
  if ((await ensureAccess(folder, { request })) !== "granted") {
    dlog("no permission for", folder.id);
    return { needsPermission: true, folder };
  }

  try {
    if (record.handle) return { file: await record.handle.getFile(), record };
  } catch (err) {
    dwarn("stale handle, walking the path", record.relPath, err);
  }

  const handle = await resolveFileHandle(folder, record.relPath);
  if (!handle) return null;
  return { file: await handle.getFile(), record, handle };
}

export async function resolveDeviceAudioInfo(track) {
  const found = await fileForTrackId(track.device_id);
  if (!found?.file) return null;

  const cached = _live.get(track.device_id);
  const url = cached || URL.createObjectURL(found.file);
  if (!cached) remember(track.device_id, url);

  dlog("device play", track.device_id, found.file.size);
  return {
    url,
    duration: track.duration || found.record?.duration || 0,
    is_cached: true,
    immediate_play: true,
  };
}

// Duration is not in the tags for every format, so the first real playback is
// what fills it in for the list.
export async function noteDuration(track, seconds) {
  if (!isDeviceTrack(track) || track.duration) return;
  await setDuration(track.device_id, seconds);
}
