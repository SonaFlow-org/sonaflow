// Walks a device folder and turns it into track records.
//
// Bounded batches with a yield between them on purpose: Chromium is known to
// lock up when a directory with thousands of entries is enumerated in one go,
// and a phone has to keep painting the progress line while this runs.

import { isAudioName, extOf, fromFilename } from "./tags.js";
import { dlog, dwarn } from "./debug.js";

const BATCH_SIZE = 40;
const SAVE_EVERY = 150;
const READ_CONCURRENCY = 6;

const yieldToUi = () => new Promise((resolve) => setTimeout(resolve, 0));

export function trackId(folderId, relPath) {
  return `${folderId}\n${relPath}`;
}

async function* walk(dir, prefix, signal) {
  let entries;
  try {
    entries = dir.entries();
  } catch (err) {
    dwarn("cannot enumerate", prefix, err);
    return;
  }
  for await (const [name, entry] of entries) {
    if (signal?.aborted) return;
    const path = prefix ? `${prefix}/${name}` : name;
    if (entry.kind === "directory") {
      yield* walk(entry, path, signal);
    } else if (isAudioName(name)) {
      yield { relPath: path, name, handle: entry };
    }
  }
}

function baseRecord(folderId, found, file) {
  return {
    id: trackId(folderId, found.relPath),
    folderId,
    relPath: found.relPath,
    name: found.name,
    ext: extOf(found.name),
    handle: found.handle,
    size: file.size,
    mtime: file.lastModified || 0,
    duration: null,
    fastHash: "",
    uploadedAt: 0,
    addedAt: Date.now(),
  };
}

/**
 * @param folder   folder record with a live, permitted handle
 * @param previous Map relPath -> stored record, used to skip unchanged files
 * @returns {records, missing} — missing are stored paths the folder no longer has
 */
/**
 * Pass 1 counts, pass 2 reads what the filesystem already knows.
 *
 * Tags are deliberately NOT read here: parsing them is the expensive part, and
 * doing it inline is what made a 2000-track folder take minutes to appear. The
 * rows land with artist/title from the filename and are enriched afterwards by
 * enrichTags(), so the library is usable immediately.
 */
export async function scanFolder(folder, { previous = new Map(), onProgress = null, onBatch = null, signal = null } = {}) {
  const found = [];
  for await (const entry of walk(folder.handle, "", signal)) {
    found.push(entry);
    if (found.length % BATCH_SIZE === 0) {
      onProgress?.({ phase: "collect", found: found.length });
      await yieldToUi();
    }
  }
  const total = found.length;
  onProgress?.({ phase: "collect", found: total, collected: true });

  const records = [];
  const seen = new Set();
  let handed = 0;
  let done = 0;
  let next = 0;

  // Reads are I/O against the platform file layer, not CPU: running a handful
  // at once is what turns minutes into seconds on a phone.
  const reader = async () => {
    while (!signal?.aborted) {
      const index = next++;
      if (index >= total) return;
      const entry = found[index];
      seen.add(entry.relPath);

      try {
        const file = await entry.handle.getFile();
        const old = previous.get(entry.relPath);
        if (old && old.size === file.size && old.mtime === (file.lastModified || 0)) {
          records.push({ ...old, handle: entry.handle, name: entry.name });
        } else {
          const named = fromFilename(entry.name);
          records.push({
            ...baseRecord(folder.id, entry, file),
            artist: named.artist,
            title: named.title,
            album: "",
            year: null,
            hasArt: false,
            tagged: false,
          });
        }
      } catch (err) {
        dwarn("skipped", entry.relPath, err);
      }

      done += 1;
      if (done % BATCH_SIZE === 0 || done === total) {
        onProgress?.({ phase: "read", done, total, path: entry.relPath });
        await yieldToUi();
      }
      if (onBatch && records.length - handed >= SAVE_EVERY) {
        const batch = records.slice(handed);
        handed = records.length;
        await onBatch(batch);
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(READ_CONCURRENCY, total) }, reader));

  if (onBatch && records.length > handed) await onBatch(records.slice(handed));

  const missing = [...previous.keys()].filter((relPath) => !seen.has(relPath));
  dlog("scan done", folder.id, { total, kept: records.length, missing: missing.length, aborted: !!signal?.aborted });
  onProgress?.({ phase: "read", done: records.length, total, finished: true });
  return { records, missing, aborted: !!signal?.aborted };
}
