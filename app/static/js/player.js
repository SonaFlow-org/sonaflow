// SonaFlow — audio player with queue management.
// Facade: aggregates submodules from ./player/ and exposes a stable public API.
// Submodules:
//   state.js             — shared state + constants + pure helpers
//   ui.js                — DOM elements and rendering functions
//   visualizer-bridge.js — AudioContext, analyser, RAF, visualizer controls
//   media.js             — HTMLAudioElement, HLS, stream-info, audio-events, _startPlay
//   queue.js             — playback queue, repeat modes, playNext/playPrev, _autoNext
//   controls.js          — seek bar, volume, keyboard shortcuts
//   session.js           — MediaSession, wake lock, visibility, preload, persist-session
//   playback-timers.js   — delayed start / sleep timers (state, persistence, firing)
//   playback-timers-ui.js— timer buttons + dialog (depends on playback-timers.js)

// Import order matters: each module registers its DOM/window listeners upon loading.
// Ensure DOM and state dependencies are ready at registration time.

import "./player/state.js";
import "./player/ui.js";
import "./player/visualizer-bridge.js"; // starts _loadVisualizers() and sf:* event subscriptions
import "./player/media.js";              // audio.addEventListener(...) and btnPlay click binding
import "./player/queue.js";              // btnMode/btnPrev/btnNext click-handlers
import "./player/controls.js";           // seek/volume/keyboard + default volume
import { initMediaSessionHandlers } from "./player/session.js"; // visibility, action-buttons
import "./player/bg-cover.js";            // LAB local-playback cover backdrop
import "./player/playback-timers.js";     // restores armed timers from localStorage
import "./player/playback-timers-ui.js";  // timer buttons + dialog
import "./modules/diag.js";               // screen-off diagnostics, off until the Logs modal arms it

import { updateNavButtons, setRemoteNav } from "./player/ui.js";
import { getActiveMedia } from "./player/ui.js";
import { getMirror, isRemoteControllerActive } from "./modules/remote/mirror.js";
import {
  playTrack,
  playLocal,
  playNext,
  playPrev,
  isPlaying as isLocalPlaying,
  getQueue as getLocalQueue,
  addToQueue,
  clearQueue,
  removeFromQueue,
  moveInQueue,
  placeInQueue,
  previewTrack,
  canRestoreQueue,
  restorePreviousQueue,
} from "./player/queue.js";
import { togglePlayPause, getCurrentTrack as getLocalCurrentTrack } from "./player/media.js";

function sameTrack(a, b) {
  return !!a && !!b && a.provider === b.provider && a.source_id === b.source_id;
}

// ---------- Public API ----------

export { playTrack, playLocal, playNext, playPrev, addToQueue, clearQueue, removeFromQueue, moveInQueue, placeInQueue, previewTrack, canRestoreQueue, restorePreviousQueue, togglePlayPause };
export function getCurrentTrack() {
  if (isRemoteControllerActive()) return getMirror().trk || null;
  return getLocalCurrentTrack();
}

export function getQueue() {
  if (isRemoteControllerActive()) {
    const mirror = getMirror();
    if (Array.isArray(mirror.queue) && mirror.queue.length) return mirror.queue;
    return mirror.trk ? [mirror.trk] : [];
  }
  return getLocalQueue();
}

export function isPlaying(track) {
  if (isRemoteControllerActive()) return sameTrack(getMirror().trk, track);
  return isLocalPlaying(track);
}

export function isCurrentPaused() {
  if (isRemoteControllerActive()) return !!getMirror().paused;
  const media = getActiveMedia();
  return media ? !!media.paused : true;
}

/** URL of what is loaded right now, whichever element or engine plays it. */
export function getPlayingSrc() {
  const media = getActiveMedia();
  return media ? (media.currentSrc || media.src || "") : "";
}

export {
  getPlayerSessionState, getPlayerPositionState, restorePlayerSessionState, buildSimilarPlaylist,
  getPendingQueueView, movePendingWindowTo, whenQueueReady, isQueuePending,
} from "./player/session.js";

// ---------- Final Initialization ----------

initMediaSessionHandlers();
// While controlling, the buttons follow the target's queue, not this device's own.
setRemoteNav(() => {
  const { q, mode, trk } = getMirror();
  const loops = mode === "repeat" || mode === "repeat-one" || mode === "shuffle";
  return { prev: !!trk, next: !!trk && (!!q?.next || (loops && q?.len > 0)) };
});
window.addEventListener("player:remote_state", updateNavButtons);

updateNavButtons();
