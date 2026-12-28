// Cover identity for device tracks: pure string helpers, no cover-art/ and no canvas.
// The device track list needs these keys on the critical path (adapter.js), the
// painter and the cover builder do not: keeping them here keeps that chain short.
// Init: none. Used by adapter.js, covers.js, painter.js.

import { healText } from "./text-heal.js";

const TRIM_CHARS = "-_.,;:!()[]{}#*/\|";

function norm(text) {
  if (!text) return "";
  let value = String(text).normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
  while (value && TRIM_CHARS.includes(value[0])) value = value.slice(1);
  while (value && TRIM_CHARS.includes(value[value.length - 1])) value = value.slice(0, -1);
  return value.trim();
}

export function splitFilename(filename) {
  if (!filename) return { artist: "", title: "" };
  const stem = String(filename).replace(/\.[^.]+$/, "").replace(/^\s*\d{1,3}[.\-_) ]+/, "");
  const idx = stem.indexOf(" - ");
  if (idx <= 0) return { artist: "", title: stem.trim() };
  const artist = stem.slice(0, idx).trim();
  const title = stem.slice(idx + 3).trim();
  return artist && title ? { artist, title } : { artist: "", title: stem.trim() };
}

// Mirrors covers.seed.album_key and CoverPainter.identityKey: one cover per
// release, not per file.
export function identityKey({ artist, album, folder, filename }) {
  let a = norm(artist);
  if (!a) a = norm(splitFilename(filename).artist);
  const al = norm(album);
  if (al) return `a:${a}${al}`;
  const f = norm(folder);
  if (f && a) return `f:${a}${f}`;
  return `t:${norm(filename)}`;
}

// The server's album_key (app/covers/seed.py), which seeds the picture; identityKey
// above stays the storage key of the cover cache.
const SERVER_TRIM = /^[\s\-_.,;:!\[\](){}#*/\\|]+|[\s\-_.,;:!\[\](){}#*/\\|]+$/g;

function serverNorm(text) {
  if (!text) return "";
  return String(text).normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim().replace(SERVER_TRIM, "");
}

export function albumKey({ artist, album, folder, filename }) {
  let a = serverNorm(artist);
  if (!a) a = serverNorm(splitFilename(filename).artist);
  const al = serverNorm(album);
  if (al) return `a:${a}\x1f${al}`;
  const f = serverNorm(folder);
  if (f && a) return `f:${a}\x1f${f}`;
  return `t:${serverNorm(folder ? `${folder}/${filename || ""}` : filename)}`;
}

export function folderOf(relPath) {
  const idx = String(relPath || "").lastIndexOf("/");
  return idx < 0 ? "" : relPath.slice(0, idx);
}

export function coverKeyFor(record) {
  // Embedded art is found by the background tag pass, after the first paint: a
  // record that has it gets its own key, so the canvas stand-in is not kept.
  const base = identityKey({
    artist: healText(record.artist),
    album: healText(record.album),
    folder: folderOf(record.relPath),
    filename: record.name,
  });
  return record.hasArt ? `${base}:art` : base;
}
