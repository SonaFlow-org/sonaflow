/**
 * Hands the APK shell what to play while this page is away (window.SonaFlowPlayer):
 * the current track and what follows. The other way round, nativeResumePoint() tells a
 * booting page where the shell got to on its own.
 */

import { state, normalize } from "./state.js";
import { isLiveTranscodeSrc, resolveLocalSrc } from "./source-resolver.js";
import { nativeFacade, usesNativePlayerPath } from "./native-player.js";

const AHEAD = 50;
const PUSH_DELAY_MS = 1500;

const shell = () => {
  const p = typeof window !== "undefined" ? window.SonaFlowPlayer : null;
  return p && typeof p.setResumeQueue === "function" && usesNativePlayerPath() ? p : null;
};

/** Only what the shell can fetch by itself later: no blobs, no expiring provider links. */
function toItem(track, pickTrack) {
  if (!track?.key || !(track.file_url || track.rel_path || track.library_rel_path)) return null;
  let url = "";
  try { url = resolveLocalSrc(track) || ""; } catch {}
  if (!url.startsWith("/")) return null;
  const cover = track.cover_url || "";
  return {
    key: track.key,
    url,
    title: track.title || track.filename || "",
    artist: track.artist || "",
    album: track.album || "",
    artwork: cover.startsWith("/") || cover.startsWith("http") ? cover : "",
    duration: track.duration || 0,
    live: isLiveTranscodeSrc(track, url),
    track: JSON.stringify(pickTrack(track)),
  };
}

function push(pickTrack, upcomingTracks) {
  const player = shell();
  if (!player || !state.currentTrack || window.__REMOTE_CONTROL_ACTIVE__) return;
  const current = toItem(normalize(state.currentTrack), pickTrack);
  if (!current) return;
  const offset = state.mediaTimeOffset || 0;
  const loaded = !!nativeFacade.currentSrc;
  player.setResumeQueue(JSON.stringify({
    items: [current, ...upcomingTracks(AHEAD).map((t) => toItem(normalize(t), pickTrack)).filter(Boolean)],
    index: 0,
    pos: loaded ? nativeFacade.currentTime + offset : (state.pendingSeekSeconds || state.lastKnownPosition || 0),
    offset,
    rate: nativeFacade.playbackRate || 1,
    pitchLock: !nativeFacade.preservesPitch,
    repeatOne: state.playMode === "repeat-one",
  }));
}

/** The place to continue from instead of the page's own saved one, or null. */
export function nativeResumePoint() {
  try {
    const raw = shell()?.resumePoint();
    const point = raw ? JSON.parse(raw) : null;
    if (!point?.key) return null;
    return { ...point, track: point.track ? JSON.parse(point.track) : null };
  } catch (e) {
    console.debug("[Native] resume point unreadable:", e);
    return null;
  }
}

export function nativeResumeAdopted() {
  try { shell()?.resumeAdopted(); } catch {}
}

let timer = 0;

export function initNativeResume(pickTrack, upcomingTracks) {
  if (!shell()) return;
  const schedule = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      try { push(pickTrack, upcomingTracks); } catch (e) { console.debug("[Native] resume queue failed:", e); }
    }, PUSH_DELAY_MS);
  };
  for (const name of ["play", "queue", "mode"]) window.addEventListener(`player:${name}`, schedule);
  // The shell plays while this page sat frozen or silent: start over from its place.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible" || !state.currentTrack) return;
    if (nativeResumePoint()?.playing) window.location.reload();
  });
}
