// Offline cover painter: the server's generator (app/covers) ported to the browser
// (cover-art/). Same album identity -> same seed -> same picture, so a track keeps
// its cover across rescans and reinstalls, with no server and no network.

import { renderCover } from "./cover-art/render.js";
import { cleanText } from "./cover-art/typography.js";
import { albumKey, splitFilename } from "./cover-key.js";

export { splitFilename, identityKey, albumKey } from "./cover-key.js";

function firstClean(maxLen, ...candidates) {
  for (const candidate of candidates) {
    const cleaned = cleanText(candidate, maxLen);
    if (cleaned) return cleaned;
  }
  return "";
}

// Mirrors app/covers/meta.py: the best printable source for each line.
export async function paintCover(meta, edge = 512) {
  const fromFile = splitFilename(meta.filename);
  const folderName = String(meta.folder || "").split("/").filter(Boolean).pop() || "";
  const artist = firstClean(34, meta.artist, fromFile.artist, folderName);
  const headline = firstClean(44, meta.album, meta.title, fromFile.title, folderName);
  const { blob } = await renderCover({ key: albumKey(meta), artist, headline }, edge);
  return blob;
}
