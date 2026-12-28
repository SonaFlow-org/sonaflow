import { api } from "../api.js";
import { beginLibrarySnapshot, getLibrarySnapshot, readLibraryTracks } from "./browser-library-cache.js";
import { Track, setRootNames } from "./track-record.js";

export function libraryRevisionKey(versionPayload, userId = "") {
  if (!versionPayload || typeof versionPayload !== "object") return "";
  const base = String(versionPayload.revision || versionPayload.library_revision || versionPayload.version || "");
  return userId ? `${base}:u${userId}` : base;
}

/**
 * The whole library through /api/library/stream: each batch becomes light Track
 * records, lands in the IndexedDB snapshot as it arrives, and the snapshot is
 * published under the revision the server sent in the header. Resolves
 * { tracks, version, revisionKey }.
 */
export async function fetchLibraryStream({ signal = null, userId = "", fmt = null, revisionKeyOf = null } = {}) {
  const tracks = [];
  let version = null;
  let writer = null;
  let revisionKey = "";
  try {
    await api.libraryStream(fmt, {
      signal,
      onHeader: (header) => {
        version = header.version;
        setRootNames(header.roots);
        // The caller's key function: library.js folds the dedup toggles into it.
        revisionKey = revisionKeyOf ? revisionKeyOf(version) : libraryRevisionKey(version, userId);
        writer = beginLibrarySnapshot(revisionKey, version);
      },
      onBatch: async (rows) => {
        Track.hydrateAll(rows);
        for (const t of rows) tracks.push(t);
        if (writer) {
          try {
            await writer.add(rows);
          } catch (e) {
            // Out of quota, or the store went away: stop writing and clean up,
            // the tracks still reach the caller.
            const dying = writer;
            writer = null;
            dying.abort().catch(() => {});
          }
        }
      },
    });
  } catch (e) {
    // Aborted or cut short: the chunks written so far belong to no snapshot.
    if (writer) await writer.abort().catch(() => {});
    throw e;
  }
  if (writer) {
    try {
      await writer.commit();
    } catch (e) {
      console.warn("[Library] snapshot commit failed", e);
      await writer.abort().catch(() => {});
    }
  }
  try { localStorage.removeItem("sf_library_cache_v1"); } catch {}
  return { tracks, version, revisionKey };
}

export function estimateLibraryCount(version) {
  const rootsEnabled = Number(version?.roots_count || 0) > 0;
  const count = rootsEnabled
    ? Math.max(Number(version?.roots_track_count || 0), Number(version?.root_tracks_count || 0))
    : Number(version?.downloads_count || 0);
  const hidden = Math.max(0, Number(version?.hidden_count || 0));
  return Math.max(0, count - hidden);
}

function _abortError() {
  return new DOMException("Aborted", "AbortError");
}

function _sleep(ms, signal) {
  if (!ms) return Promise.resolve();
  if (signal?.aborted) return Promise.reject(_abortError());
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(_abortError());
    }, { once: true });
  });
}

export async function warmLibrarySnapshot({ fetchFull = false, signal = null, fullFetchDelayMs = 0, userId = "" } = {}) {
  const version = await api.libraryVersion({ signal });
  const revisionKey = libraryRevisionKey(version, userId);
  if (signal?.aborted) throw _abortError();
  const snapshot = await getLibrarySnapshot().catch(() => null);
  let tracks = null;
  let source = "none";

  if (snapshot?.version === revisionKey) {
    tracks = await readLibraryTracks(snapshot).catch(() => null);
    if (tracks) { Track.hydrateAll(tracks); source = "snapshot"; }
  }

  if (!tracks && fetchFull) {
    await _sleep(fullFetchDelayMs, signal);
    if (signal?.aborted) throw _abortError();
    const streamed = await fetchLibraryStream({ signal, userId });
    tracks = streamed.tracks;
    source = "network";
  }

  if (Array.isArray(tracks)) {
    try { localStorage.setItem("sf_lib_badge", String(tracks.length)); } catch {}
  }

  return { version, revisionKey, tracks, source };
}
