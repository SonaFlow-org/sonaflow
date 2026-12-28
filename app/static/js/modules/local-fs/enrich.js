// Tags after the fact.
//
// The scan puts rows in as fast as the filesystem can answer, with artist and
// title taken from the filename. This pass reads what the files themselves say
// and upgrades them in place, so a big folder is usable in seconds instead of
// minutes. Parsing happens in the worker; here it is mostly waiting on I/O.

import { listTracks, saveTracks } from "./store.js";
import { fileForTrackId } from "./playback.js";
import { readTags } from "./tags.js";
import { dlog, dwarn } from "./debug.js";

const CONCURRENCY = 4;
const WRITE_EVERY = 40;
const NOTIFY_MS = 12000;
const BUSY_PAUSE_MS = 200;

let _running = false;
let _expected = false;
const _waiters = new Map();

// A scan sets this before it walks: rows ask for covers during that gap, and a
// stand-in drawn now is thrown away a few seconds later when the tags land.
export function expectTags(on = true) {
  _expected = on;
  if (!on && !_running) settle();
}

export function tagsPending() {
  return _running || _expected;
}

// Resolves once the record's tags are stored (or the pass ends without them).
export function whenTagged(id) {
  return new Promise((resolve) => {
    const list = _waiters.get(id);
    if (list) list.push(resolve);
    else _waiters.set(id, [resolve]);
  });
}

function settle(ids = null) {
  for (const id of ids || [..._waiters.keys()]) {
    const list = _waiters.get(id);
    if (!list) continue;
    _waiters.delete(id);
    for (const resolve of list) resolve();
  }
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// covers.js imports this file: loaded on first use, not at module load.
let _covers = null;
const covers = () => (_covers ||= import("./covers.js"));

export function audioBusy() {
  for (const el of document.querySelectorAll("audio, video")) {
    if (!el.paused && !el.ended && el.readyState > 0) return true;
  }
  return false;
}

export function enrichRunning() {
  return _running;
}

export async function enrichTags(folderId = null, { onProgress = null, signal = null } = {}) {
  if (_running) return 0;
  _running = true;
  let done = 0;
  let lastNotify = Date.now();
  const buffer = [];

  const flush = async () => {
    if (!buffer.length) return;
    const batch = buffer.splice(0);
    await saveTracks(batch);
    settle(batch.map((record) => record.id));
  };

  try {
    const pending = (await listTracks(folderId)).filter((record) => !record.tagged);
    const total = pending.length;
    dlog("tag enrich", total);
    if (!total) return 0;

    let next = 0;
    const worker = async () => {
      while (!signal?.aborted) {
        const index = next++;
        if (index >= total) return;
        const record = pending[index];

        try {
          const found = await fileForTrackId(record.id);
          if (found?.file) {
            // The picture comes with the tags: the worker has parsed it already.
            const meta = await readTags(found.file, { withPicture: true });
            const updated = {
              ...record,
              handle: found.handle || record.handle,
              artist: meta.artist || record.artist,
              title: meta.title || record.title,
              album: meta.album || "",
              year: meta.year,
              hasArt: !!meta.hasPicture,
              tagged: true,
            };
            buffer.push(updated);
            if (meta.picture) covers().then((m) => m.storeEmbedded(updated, meta.picture)).catch(() => {});
          } else {
            buffer.push({ ...record, tagged: true });
          }
        } catch (err) {
          dwarn("tag enrich failed", record.relPath, err);
          buffer.push({ ...record, tagged: true });
        }

        if (buffer.length >= WRITE_EVERY) await flush();
        done += 1;
        onProgress?.({ done, total });
        if (Date.now() - lastNotify > NOTIFY_MS) {
          lastNotify = Date.now();
          window.dispatchEvent(new CustomEvent("sf:localfs-changed"));
        }
        // Reading files next to a playing track is what people hear as a stall,
        // so this pass slows itself down instead of competing.
        if (audioBusy()) await wait(BUSY_PAUSE_MS);
      }
    };

    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, total) }, worker));
    await flush();
    dlog("tag enrich done", done);
  } finally {
    _running = false;
    _expected = false;
    settle();
    window.dispatchEvent(new CustomEvent("sf:localfs-changed"));
  }

  return done;
}
