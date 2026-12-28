// Client-side tag reading. jsmediatags covers mp3 / m4a / flac; anything else
// falls back to the filename, the same rule the server uses for uploads.

import { loadVendor } from "./vendor-loader.js";
import { dwarn } from "./debug.js";
import { callWorker, workerAvailable } from "./worker-client.js";
import { usableTag } from "./text-heal.js";

const VENDOR_URL = "/static/js/vendor/jsmediatags.min.js";

// Mirrors _AUDIO_EXTS in app/routes/upload.py so anything indexed here can also
// be sent to the server later.
export const AUDIO_EXTS = new Set(["mp3", "flac", "m4a", "ogg", "wav", "aac", "opus"]);
const TAGGED_EXTS = new Set(["mp3", "flac", "m4a", "aac"]);

// Fetched once, ahead of the first scan. Without this the fallback path pulls
// it over the network in the middle of walking a folder, which on a phone looks
// exactly like "the scan is stuck".
export function warmTagReader() {
  loadVendor(VENDOR_URL, "jsmediatags").catch(() => {});
}

export function extOf(name) {
  const dot = String(name || "").lastIndexOf(".");
  return dot < 0 ? "" : name.slice(dot + 1).toLowerCase();
}

export function isAudioName(name) {
  return AUDIO_EXTS.has(extOf(name));
}

export function fromFilename(name) {
  const stem = String(name || "").replace(/\.[^.]+$/, "");
  const dash = stem.indexOf(" - ");
  if (dash > 0) {
    return { artist: stem.slice(0, dash).trim(), title: stem.slice(dash + 3).trim() };
  }
  return { artist: "", title: stem.trim() };
}

function readWithVendor(reader, file) {
  return new Promise((resolve) => {
    reader.read(file, {
      onSuccess: (result) => resolve(result?.tags || null),
      onError: () => resolve(null),
    });
  });
}

function pictureToBlob(picture) {
  if (!picture?.data?.length) return null;
  try {
    return new Blob([new Uint8Array(picture.data)], { type: picture.format || "image/jpeg" });
  } catch (err) {
    dwarn("cover decode failed", err);
    return null;
  }
}

function year(raw) {
  const digits = String(raw ?? "").match(/\d{4}/);
  return digits ? Number(digits[0]) : null;
}

export async function readTags(file, { withPicture = false } = {}) {
  // Parsing on the main thread competes with playback, so the worker gets it
  // first; the local path stays as the fallback when there is no worker.
  if (workerAvailable()) {
    try {
      return await callWorker("tags", { file, withPicture });
    } catch (err) {
      dwarn("worker tags failed, reading here", err?.message || err);
    }
  }
  return readTagsHere(file, withPicture);
}

async function readTagsHere(file, withPicture) {
  const base = fromFilename(file?.name);
  const meta = { artist: base.artist, title: base.title, album: "", year: null, picture: null };
  if (!TAGGED_EXTS.has(extOf(file?.name))) return meta;

  let reader = null;
  try {
    reader = await loadVendor(VENDOR_URL, "jsmediatags");
  } catch (err) {
    dwarn("tag reader unavailable", err);
    return meta;
  }

  const tags = await readWithVendor(reader, file);
  if (!tags) return meta;

  meta.artist = usableTag(tags.artist) || base.artist || "";
  meta.title = usableTag(tags.title) || base.title || "";
  meta.album = usableTag(tags.album);
  meta.year = year(tags.year);
  meta.hasPicture = !!tags.picture?.data?.length;
  if (withPicture) meta.picture = pictureToBlob(tags.picture);
  return meta;
}
