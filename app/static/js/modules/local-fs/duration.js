// Duration is not in the tags of every format, and reading it means decoding
// the file header — too slow to do inside a scan. So the scan stays fast and
// this fills the gaps afterwards, one file at a time, in the background.

import { listTracks, setDuration } from "./store.js";
import { fileForTrackId } from "./playback.js";
import { dlog } from "./debug.js";

const PAUSE_MS = 120;
const DEFAULT_LIMIT = 400;
const RETRY_MS = 60000;
const MAX_RETRIES = 10;
// Not during start-up: a page load (F5) must not share the main thread with it.
const STARTUP_GRACE_MS = 20000;

let _running = false;
let _retryTimer = 0;

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Decoding a header is cheap, but hundreds of them next to a playing track are
// not. Asked of the DOM rather than the player module: no import, no coupling,
// and it is true for whatever element is actually making sound.
function audioBusy() {
  for (const el of document.querySelectorAll("audio, video")) {
    if (!el.paused && !el.ended && el.readyState > 0) return true;
  }
  return false;
}

function shouldWait() {
  return audioBusy() || document.hidden;
}

function retryLater(options, attempt) {
  if (attempt >= MAX_RETRIES) {
    dlog("duration backfill given up after", attempt, "attempts");
    return;
  }
  clearTimeout(_retryTimer);
  _retryTimer = setTimeout(() => {
    backfillDurations({ ...options, attempt: attempt + 1 });
  }, RETRY_MS);
}

function readDuration(audio, url) {
  return new Promise((resolve) => {
    const done = () => {
      audio.onloadedmetadata = null;
      audio.onerror = null;
      resolve(Number.isFinite(audio.duration) ? audio.duration : 0);
    };
    audio.onloadedmetadata = done;
    audio.onerror = done;
    audio.src = url;
  });
}

export async function backfillDurations(options = {}) {
  const { limit = DEFAULT_LIMIT, folderId = null, attempt = 0 } = options;
  if (_running) return 0;
  const sinceLoad = performance.now();
  if (sinceLoad < STARTUP_GRACE_MS) {
    clearTimeout(_retryTimer);
    _retryTimer = setTimeout(() => backfillDurations(options), STARTUP_GRACE_MS - sinceLoad);
    return 0;
  }
  if (shouldWait()) {
    dlog("duration backfill deferred: playback or hidden tab");
    retryLater({ limit, folderId }, attempt);
    return 0;
  }
  _running = true;
  const audio = new Audio();
  audio.preload = "metadata";
  audio.muted = true;
  let filled = 0;

  try {
    const pending = (await listTracks(folderId)).filter((record) => !record.duration).slice(0, limit);
    dlog("duration backfill", pending.length);
    for (const record of pending) {
      if (shouldWait()) {
        dlog("duration backfill paused: playback started");
        retryLater({ limit, folderId }, attempt);
        break;
      }
      const found = await fileForTrackId(record.id);
      if (!found?.file) continue;
      const url = URL.createObjectURL(found.file);
      const seconds = await readDuration(audio, url);
      try { URL.revokeObjectURL(url); } catch {}
      if (seconds > 0) {
        await setDuration(record.id, seconds);
        filled += 1;
      }
      await wait(PAUSE_MS);
    }
  } finally {
    audio.src = "";
    _running = false;
  }

  if (filled) window.dispatchEvent(new CustomEvent("sf:localfs-changed"));
  dlog("duration backfill done", filled);
  return filled;
}
