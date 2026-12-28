// Turns local-fs records into the track shape the rest of the app speaks.
// Device tracks deliberately carry no rel_path: that field means "the server
// has this file", and it would route playback to /files.

import { deviceCoverUrl } from "../browser-image-cache.js";
import { folderOf, coverKeyFor } from "./cover-key.js";
import { listFolders } from "./handles.js";
import { listTracks, rememberHandles } from "./store.js";
import { usableTag } from "./text-heal.js";

export function toLibraryTrack(record, folderName = "") {
  const key = `device:${record.id}`;
  return {
    provider: "device",
    source_id: record.id,
    device_id: record.id,
    device_folder_id: record.folderId,
    device_folder_name: folderName,
    device_rel_path: record.relPath,
    key,
    cache_key: key,
    source_kind: "device",
    // Rows indexed before the repair existed are healed on the way out; a tag
    // destroyed on write ("???") gives way to the file name, as on the server.
    title: usableTag(record.title) || String(record.name || "").replace(/\.[^.]+$/, ""),
    artist: usableTag(record.artist),
    album: usableTag(record.album),
    year: record.year || null,
    duration: record.duration || 0,
    size: record.size || 0,
    ext: record.ext || "",
    filename: record.name,
    folder_path: folderOf(record.relPath),
    has_cover: true,
    cover_url: deviceCoverUrl(record.id, coverKeyFor(record)),
    file_hash: record.fastHash || null,
    mtime: record.mtime ? Math.round(record.mtime / 1000) : 0,
    uploaded_at: record.uploadedAt || 0,
  };
}

export async function loadDeviceTracks() {
  const folders = await listFolders();
  if (!folders.length) return [];
  const names = new Map(folders.map((f) => [f.id, f.name]));
  const records = await listTracks();
  rememberHandles(records);
  return records.map((record) => toLibraryTrack(record, names.get(record.folderId) || ""));
}
