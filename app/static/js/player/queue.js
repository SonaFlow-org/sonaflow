// Playback queue and modes.

import {
  state,
  normalize,
  normalizeLocal,
  unplayableKeys,
  MODE_CYCLE,
  emit,
  tracePlayback,
  trackRef,
  captureQueueSource,
  queueGapAt,
} from "./state.js";
import {
  audio,
  btnMode,
  btnPrev,
  btnNext,
  subEl,
  updateNavButtons,
  setPlayIcon,
  showBar,
  getActiveMedia,
} from "./ui.js";
import { L } from "../modules/i18n.js";
import { refreshStandby, standbyKey, startPlay, togglePlayPause } from "./media.js";
import { setMediaSessionPlaybackState, isQueuePending } from "./session.js";
import { showToast, placeDropdown } from "../modules/ui-utils.js";
import { isAutonomousMode } from "../modules/network-gate.js";
import { isTrackPlayableNow, refreshPlaybackAvailability } from "../modules/playback-availability.js";
import { getMirror } from "../modules/remote/mirror.js";

// Real play-history stack (track keys, in play order). Used so "Previous" in
// shuffle steps back through the tracks that ACTUALLY played, not the queue
// order. Client-only: stored in localStorage, never synced to the server DB.
const HISTORY_KEY = "sf_play_history";
const HISTORY_MAX = 500;
let _playHistory = [];
try {
  const raw = JSON.parse(localStorage.getItem(HISTORY_KEY) || "[]");
  if (Array.isArray(raw)) _playHistory = raw.filter(k => typeof k === "string");
} catch { _playHistory = []; }
function _saveHistory() {
  try { localStorage.setItem(HISTORY_KEY, JSON.stringify(_playHistory)); } catch { /* storage full/blocked */ }
}
function _pushHistory(key) {
  if (!key) return;
  if (_playHistory[_playHistory.length - 1] === key) return; // no consecutive dupes
  _playHistory.push(key);
  if (_playHistory.length > HISTORY_MAX) _playHistory = _playHistory.slice(-HISTORY_MAX);
  _saveHistory();
}

function _scheduleQueueSave() {
  import("../modules/storage-sync.js").then(m => m.scheduleStorageSave()).catch(() => {});
}

function _markQueueDirty() {
  state.queueRevision++;
  _scheduleQueueSave();
}

function _notifyQueueChanged() {
  emit("queue", { queue: state.queue, queuePos: state.queuePos });
}

// Put together by hand: replacing such a queue is worth a "bring it back".
const EDITED_KEY = "__sf_queue_edited";
let _edited = false;
try { _edited = localStorage.getItem(EDITED_KEY) === "1"; } catch { /* storage blocked */ }
function _setEdited(on) {
  if (_edited === on) return;
  _edited = on;
  try { localStorage.setItem(EDITED_KEY, on ? "1" : "0"); } catch { /* storage blocked */ }
}

// The queue before each of its last edits and replacements, until the page closes.
const UNDO_STEPS = 10;
const _undo = [];
function _rememberQueue() {
  // A restored window is not the queue yet, bringing it back would lose the rest.
  if (!state.queue.length || isQueuePending()) return false;
  _undo.push({
    queue: state.queue.slice(), pos: state.queuePos, gap: state.queueGap,
    sourceHash: state.queueSourceHash, sourceCtx: state.queueSourceCtx,
  });
  if (_undo.length > UNDO_STEPS) _undo.shift();
  return true;
}

/** The playing track loses its row: it plays on, then the row at `at` follows. */
function _openGap(at) {
  state.queueGap = state.currentTrack ? { key: state.currentTrack.key, at } : null;
  state.queuePos = state.queue.length ? Math.max(0, at - 1) : -1;
}

/** Before another list takes the queue's place. */
function _beforeReplace() {
  const kept = _rememberQueue();
  _upNext = [];
  state.queueGap = null;
  const wasEdited = _edited;
  _setEdited(false);
  if (wasEdited && kept) emit("queue_replaced", { count: state.queue.length });
}

// Keys to play before anything else. Shuffle has no order that could hold them.
let _upNext = [];
function _upNextPos() {
  while (_upNext.length) {
    const key = _upNext[0];
    const pos = key === state.currentTrack?.key ? -1 : state.queue.findIndex((t) => t.key === key);
    if (pos >= 0 && _isSelectableTrack(state.queue[pos])) return pos;
    _upNext.shift();
  }
  return -1;
}

// Shuffle draws once: "next" is the track already prepared, not another draw.
function _preparedPos() {
  const key = standbyKey();
  if (!key || key === state.currentTrack?.key) return -1;
  const pos = state.queue.findIndex((t) => t.key === key);
  return pos >= 0 && _isSelectableTrack(state.queue[pos]) ? pos : -1;
}

/** Place of the track that follows the current one, whatever the play mode. */
function _nextPos() {
  const asked = _upNextPos();
  if (asked >= 0) return asked;
  switch (state.playMode) {
    case "shuffle": {
      const ready = _preparedPos();
      return ready >= 0 ? ready : _findNextSelectablePos({ shuffle: true });
    }
    case "repeat":
    case "repeat-one": return _findNextSelectablePos({ direction: 1, wrap: true });
    case "reverse": return _findNextSelectablePos({ direction: -1, wrap: true });
    default: return _findNextSelectablePos({ direction: 1, wrap: false });
  }
}

function _notifyAutonomousUnavailable() {
  showToast(L("autonomy.track_unavailable"), "error");
}

function _isSelectableTrack(track) {
  return track && !unplayableKeys.has(track.key) && isTrackPlayableNow(track);
}

/** The place to count steps from; a gap lies between two rows. */
function _stepBase(direction) {
  const gap = queueGapAt();
  if (gap < 0) return state.queuePos;
  return direction > 0 ? gap - 1 : gap;
}

function _findNextSelectablePos({ direction = 1, wrap = false, shuffle = false } = {}) {
  const { queue } = state;
  if (!queue.length || state.queuePos < 0) return -1;
  const gap = queueGapAt();
  const own = gap >= 0 ? -1 : state.queuePos;

  if (shuffle) {
    // Two passes, no arrays: count the selectable tracks, then walk to the
    // chosen one. A queue can be the whole library.
    let count = 0;
    for (let pos = 0; pos < queue.length; pos++) {
      if (pos !== own && _isSelectableTrack(queue[pos])) count++;
    }
    if (!count) return _isSelectableTrack(queue[own]) ? own : -1;
    let pick = Math.floor(Math.random() * count);
    for (let pos = 0; pos < queue.length; pos++) {
      if (pos === own || !_isSelectableTrack(queue[pos])) continue;
      if (pick-- === 0) return pos;
    }
    return -1;
  }

  const from = _stepBase(direction);
  for (let step = 1; step <= queue.length; step++) {
    const nextPos = from + (direction * step);
    if (!wrap && (nextPos < 0 || nextPos >= queue.length)) return -1;
    const pos = (nextPos + queue.length) % queue.length;
    if (_isSelectableTrack(queue[pos])) return pos;
  }
  return -1;
}

function _startQueuePos(pos, options = {}) {
  if (pos < 0 || pos >= state.queue.length) return false;
  // Forward moves (next / auto-advance) record the track we're leaving so
  // Previous can step back through the real play order (esp. in shuffle).
  if (options.recordHistory) {
    const leaving = state.currentTrack || state.queue[state.queuePos];
    if (leaving && leaving.key) _pushHistory(leaving.key);
  }
  state.queueGap = null;
  state.queuePos = pos;
  _scheduleQueueSave();
  _notifyQueueChanged();
  startPlay(state.queue[state.queuePos], options);
  return true;
}

export function isPlaying(track) {
  if (!state.currentTrack) return false;
  const n = normalize(track);
  return (
    state.currentTrack.provider === n.provider &&
    state.currentTrack.source_id === n.source_id
  );
}

// Bound the queue shipped to a remote target. The local list can be the whole
// library (thousands of tracks); sending it verbatim overruns the WS message
// and the command never lands. A window around the selected track keeps
// next/prev working with a small payload.
const REMOTE_LIST_MAX = 300;

// Rows of the mirrored playlist are the target's own queue: it needs no list back.
function _remotePlayPayload(list, normalized, normFn, options) {
  const own = list === getMirror().queue;
  return {
    track: normalized,
    list: own ? undefined : _remoteListWindow(list, normalized, normFn),
    list_total: own || !Array.isArray(list) ? 0 : list.length,
    options,
  };
}

function _remoteListWindow(list, normalized, normFn) {
  if (!Array.isArray(list) || !list.length) return undefined;
  const mapped = list.map(normFn);
  if (mapped.length <= REMOTE_LIST_MAX) return mapped;
  let idx = mapped.findIndex((t) => t.key === normalized.key);
  if (idx < 0) {
    idx = mapped.findIndex(
      (t) => t.provider === normalized.provider && t.source_id === normalized.source_id
    );
  }
  if (idx < 0) idx = 0;
  let start = Math.max(0, idx - Math.floor(REMOTE_LIST_MAX / 2));
  const end = Math.min(mapped.length, start + REMOTE_LIST_MAX);
  start = Math.max(0, end - REMOTE_LIST_MAX);
  return mapped.slice(start, end);
}

export function playTrack(track, list = null, options = {}) {
  tracePlayback("queue.playTrack.entry", {
    track: trackRef(track),
    listLen: Array.isArray(list) ? list.length : 0,
    options,
  });
  if (window.__REMOTE_CONTROL_ACTIVE__) {
    const remoteOptions = { forcePlay: true, ...options };
    const normalized = normalize(track);
    const payload = _remotePlayPayload(list, normalized, normalize, remoteOptions);
    import("../modules/remote/controller-role.js")
      .then(m => {
        tracePlayback("queue.playTrack.remoteCommand", {
          target: window.__REMOTE_CONTROL_ACTIVE__,
          track: trackRef(payload.track),
          listLen: Array.isArray(payload.list) ? payload.list.length : 0,
        });
        return m.remoteCommand("play_track", payload).catch((err) => {
          tracePlayback("queue.playTrack.remoteCommand.error", { error: String(err?.message || err) });
        });
      })
      .catch((err) => tracePlayback("queue.playTrack.remoteImport.error", { error: String(err?.message || err) }));
    return;
  }
  // Playlist rows pass the live queue back in; it is already normalized and
  // re-mapping thousands of tracks blocks the main thread at click time.
  _play(normalize(track), list ? (list === state.queue ? list : list.map(normalize)) : null, options);
}

// Cheap key compare against the live queue: re-mapping thousands of local
// tracks via normalizeLocal blocks the click task (visualizer freeze on
// mobile). Membership/order is still validated against the fresh list
// computed at click time.
function _localListMatchesQueue(list) {
  const q = state.queue;
  if (!Array.isArray(q) || !q.length || q.length !== list.length) return false;
  for (let i = 0; i < list.length; i++) {
    const t = list[i];
    if ((t.cache_key || `local:${t.rel_path}`) !== q[i].key) return false;
  }
  return true;
}

export function playLocal(libTrack, list = null, options = {}) {
  tracePlayback("queue.playLocal.entry", {
    track: trackRef(libTrack),
    listLen: Array.isArray(list) ? list.length : 0,
  });
  if (window.__REMOTE_CONTROL_ACTIVE__) {
    const normalized = normalizeLocal(libTrack);
    const payload = _remotePlayPayload(list, normalized, normalizeLocal, { forcePlay: true });
    import("../modules/remote/controller-role.js")
      .then(m => {
        tracePlayback("queue.playLocal.remoteCommand", {
          target: window.__REMOTE_CONTROL_ACTIVE__,
          track: trackRef(payload.track),
          listLen: Array.isArray(payload.list) ? payload.list.length : 0,
        });
        return m.remoteCommand("play_track", payload).catch((err) => {
          tracePlayback("queue.playLocal.remoteCommand.error", { error: String(err?.message || err) });
        });
      })
      .catch((err) => tracePlayback("queue.playLocal.remoteImport.error", { error: String(err?.message || err) }));
    return;
  }
  _play(normalizeLocal(libTrack), list ? (_localListMatchesQueue(list) ? state.queue : list.map(normalizeLocal)) : null, options);
}

function _play(normalized, list, { forcePlay = false, labBg = false } = {}) {
  tracePlayback("queue._play.entry", {
    track: trackRef(normalized),
    listLen: Array.isArray(list) ? list.length : 0,
    forcePlay,
    current: trackRef(state.currentTrack),
  });
  // Eligibility for the LAB cover backdrop follows the playback origin: set by
  // LAB local plays, cleared by any other entry point.
  state.labLocalBg = labBg === true;
  const cur = state.currentTrack;
  const sameTrack =
    !!cur &&
    cur.key === normalized.key &&
    cur.provider === normalized.provider &&
    cur.source_id === normalized.source_id &&
    (cur.rel_path || "") === (normalized.rel_path || "") &&
    (cur.title || "") === (normalized.title || "") &&
    (cur.artist || "") === (normalized.artist || "");

  if (cur && cur.key === normalized.key && !sameTrack) {
    console.warn("[Player] key collision, forcing track switch", {
      current: {
        key: cur.key,
        provider: cur.provider,
        source_id: cur.source_id,
        title: cur.title,
        artist: cur.artist,
        rel_path: cur.rel_path,
      },
      next: {
        key: normalized.key,
        provider: normalized.provider,
        source_id: normalized.source_id,
        title: normalized.title,
        artist: normalized.artist,
        rel_path: normalized.rel_path,
      },
    });
  }

  if (sameTrack && !forcePlay) {
    // The toggle must still honour the click's list context: a search-result
    // click on the already-current track re-anchors the queue to the results,
    // otherwise `ended` keeps walking the OLD queue (the library) while the
    // playlist view shows the new one. Same content = pure toggle, no churn.
    if (list && list.length && list !== state.queue) {
      const pos = list.findIndex((x) => x.key === normalized.key);
      const sameContent = pos >= 0 && list.length === state.queue.length &&
        list.every((x, i) => x.key === state.queue[i].key);
      if (pos >= 0 && !sameContent) {
        _beforeReplace();
        state.queue = list;
        state.queuePos = pos;
        captureQueueSource();
        state.preloadedKey = null;
        _markQueueDirty();
        _notifyQueueChanged();
        // The standby element may already hold the OLD queue's next track;
        // re-arm it against the new queue or the overlap swap plays a ghost.
        refreshStandby();
      }
    }
    tracePlayback("queue._play.sameTrack.toggle", { track: trackRef(normalized) });
    togglePlayPause();
    return;
  }

  if (isAutonomousMode() && !isTrackPlayableNow(normalized)) {
    refreshPlaybackAvailability();
    _notifyAutonomousUnavailable();
    return;
  }

  if (list && list.length) {
    if (list !== state.queue) _beforeReplace();
    state.queue = list;
    state.queuePos = state.queue.findIndex((x) => x.key === normalized.key);
    if (state.queuePos < 0) {
      state.queue = [normalized, ...list];
      state.queuePos = 0;
    }
    captureQueueSource();
  } else if (!sameTrack) {
    _beforeReplace();
    state.queue = [normalized];
    state.queuePos = 0;
    captureQueueSource();
  }

  state.queueGap = null;
  // Record the track we're leaving so Previous can step back to it too.
  if (cur && cur.key && cur.key !== normalized.key) _pushHistory(cur.key);
  state.preloadedKey = null;
  _markQueueDirty();
  _notifyQueueChanged();
  tracePlayback("queue._play.startPlay", {
    track: trackRef(normalized),
    queuePos: state.queuePos,
    queueLen: state.queue.length,
  });
  startPlay(normalized);
}

/** Hear a track without touching the queue; the queue goes on after it. */
export function previewTrack(track) {
  const t = normalize(track);
  if (state.currentTrack?.key === t.key) { togglePlayPause(); return; }
  const at = state.queue.findIndex((x) => x.key === t.key);
  const gap = queueGapAt();
  if (at >= 0) {
    state.queueGap = null;
    state.queuePos = at;
  } else {
    state.queueGap = { key: t.key, at: gap >= 0 ? gap : state.queuePos + 1 };
  }
  state.preloadedKey = null;
  _markQueueDirty();
  startPlay(t);
  _notifyQueueChanged();
}

export function playNext() {
  if (window.__REMOTE_CONTROL_ACTIVE__) {
    import("../modules/remote/controller-role.js")
      .then(m => m.remoteCommand("next").catch(() => {}))
      .catch(() => {});
    return true;
  }
  const { queue } = state;
  if (!queue.length || state.queuePos < 0) return false;

  refreshPlaybackAvailability();
  const nextPos = _nextPos();

  if (_startQueuePos(nextPos, { recordHistory: true })) return true;
  if (isAutonomousMode()) _notifyAutonomousUnavailable();
  return false;
}

export function playPrev() {
  if (window.__REMOTE_CONTROL_ACTIVE__) {
    import("../modules/remote/controller-role.js")
      .then(m => m.remoteCommand("prev").catch(() => {}))
      .catch(() => {});
    return true;
  }
  const active = getActiveMedia();
  if (active.currentTime > 3) {
    active.currentTime = 0;
    return true;
  }
  const { queue } = state;
  if (!queue.length || state.queuePos < 0) {
    active.currentTime = 0;
    return false;
  }

  refreshPlaybackAvailability();

  // Only shuffle needs real play history: its queue position is unrelated to
  // what actually played before. Ordered/repeat/reverse modes must navigate
  // relative to queuePos, otherwise stale history can jump to an arbitrary
  // track even though the user explicitly selected an ordered mode.
  if (state.playMode === "shuffle") {
    while (_playHistory.length) {
      const key = _playHistory.pop();
      _saveHistory();
      const pos = state.queue.findIndex(t => t && t.key === key && _isSelectableTrack(t));
      if (pos >= 0 && _startQueuePos(pos)) return true;
    }
  }

  // No usable shuffle history, or a positional playback mode.
  const nextPos = state.playMode === "reverse"
    ? _findNextSelectablePos({ direction: 1, wrap: true })
    : _findNextSelectablePos({ direction: -1, wrap: false });
  if (_startQueuePos(nextPos)) return true;
  active.currentTime = 0;
  if (isAutonomousMode()) _notifyAutonomousUnavailable();
  return false;
}

export function autoNext(fromError = false) {
  if (fromError) {
    state.failCount++;
    if (state.failCount >= 4) {
      console.warn("Too many autoNext failures, stopping playback.");
      subEl.textContent = L("player.error_stop_mass");
      showBar();
      setPlayIcon(true);
      setMediaSessionPlaybackState("none", { force: true });
      return false;
    }
  }

  if (state.playMode === "stop-one" && !fromError) return false;
  if (state.playMode === "repeat-one" && !fromError) {
    // Whatever is actually playing — the element, the video, or the native
    // player's facade. Asking for the audio element stopped playback dead on
    // the native path, where those elements hold nothing.
    const active = getActiveMedia();
    active.currentTime = 0;
    active.play().catch(() => {});
    return true;
  }

  const { queue } = state;
  const maxAttempts = Math.min(queue.length, 20);

  setMediaSessionPlaybackState("playing", { force: true });

  for (let i = 0; i < maxAttempts; i++) {
    const nextPos = _nextPos();
    if (nextPos < 0 || nextPos >= queue.length) return false;
    if (_startQueuePos(nextPos, { autoAdvance: true, recordHistory: true })) return true;
  }
  return false;
}

export function getNextTrackForPreload() {
  const { queue, queuePos, playMode } = state;
  if (playMode === "stop-one" || playMode === "repeat-one") return null;
  if (!queue.length || queuePos < 0) return null;
  const pos = _nextPos();
  return pos >= 0 ? queue[pos] : null;
}

/** Tracks that follow the current one in play order, for a player that runs without the page. */
export function upcomingTracks(limit) {
  const { queue, queuePos, playMode } = state;
  if (!queue.length || queuePos < 0 || playMode === "stop-one" || playMode === "repeat-one") return [];
  const out = [];
  const taken = new Set(queueGapAt() >= 0 ? [] : [queuePos]);
  const take = (pos) => {
    if (pos < 0 || taken.has(pos)) return;
    taken.add(pos);
    if (_isSelectableTrack(queue[pos])) out.push(queue[pos]);
  };
  for (const key of _upNext) {
    if (out.length < limit) take(queue.findIndex((t) => t.key === key));
  }
  if (playMode === "shuffle") {
    for (let tries = 0; tries < limit * 4 && out.length < limit && taken.size < queue.length; tries++) {
      take(Math.floor(Math.random() * queue.length));
    }
    return out;
  }
  const step = playMode === "reverse" ? -1 : 1;
  const wrap = playMode === "repeat" || playMode === "reverse";
  const from = _stepBase(step);
  for (let i = 1; i <= queue.length && out.length < limit; i++) {
    const raw = from + step * i;
    if (!wrap && raw >= queue.length) break;
    take((raw + queue.length) % queue.length);
  }
  return out;
}

export function getQueue() {
  return state.queue || [];
}

const _nextKey = () => (state.playMode === "shuffle" ? null : getNextTrackForPreload()?.key);

/** Run an edit of the queue; what plays goes on, the prepared next track is picked again if it changed. */
function _editQueue(change) {
  const before = _nextKey();
  change();
  _setEdited(true);
  _markQueueDirty();
  _notifyQueueChanged();
  updateNavButtons();
  const prepared = [state.preloadedKey, standbyKey()].filter(Boolean);
  const stale = state.playMode === "shuffle"
    ? _upNext.length > 0 || prepared.some((key) => !state.queue.some((t) => t.key === key))
    : _nextKey() !== before;
  if (!stale) return;
  state.preloadedKey = null;
  refreshStandby();
}

function _uniqueByKey(tracks) {
  const seen = new Set();
  return tracks.filter((t) => t?.key && !seen.has(t.key) && seen.add(t.key));
}

/**
 * Put tracks right after the current one ("next"), at the end ("last") or before the
 * row with the given number. Those already in the queue move there. Returns how many were placed.
 */
export function placeInQueue(tracks, where) {
  // Emptied while a track plays: the gap is what the new rows go behind.
  if (!state.queue.length && state.currentTrack && queueGapAt() < 0) _openGap(0);
  const gap = queueGapAt();
  const current = gap >= 0 ? null : state.queue[state.queuePos];
  const list = _uniqueByKey(tracks.filter(Boolean).map(normalize)).filter((t) => t.key !== current?.key);
  if (!list.length) return 0;
  if (!state.queue.length && gap < 0) return addToQueue(list);

  _rememberQueue();
  _editQueue(() => {
    const keys = new Set(list.map((t) => t.key));
    const stays = (t) => t === current || !keys.has(t.key);
    const rest = state.queue.filter(stays);
    const backwards = where === "next" && state.playMode === "reverse";
    const newGap = gap < 0 ? -1 : state.queue.slice(0, gap).filter(stays).length;
    const next = gap >= 0 ? newGap : rest.indexOf(current) + (backwards ? 0 : 1);
    const at = where === "next" ? next
      : where === "last" ? rest.length
        : state.queue.slice(0, where).filter(stays).length;
    state.queue = rest.slice(0, at).concat(backwards ? list.slice().reverse() : list, rest.slice(at));
    if (gap < 0) {
      if (current) state.queuePos = state.queue.indexOf(current);
    } else if (keys.has(state.currentTrack.key)) {
      state.queueGap = null; // it has a row again
      state.queuePos = state.queue.findIndex((t) => t.key === state.currentTrack.key);
    } else {
      _openGap(backwards || at < newGap ? newGap + list.length : newGap);
    }
    if (where === "next" && state.playMode === "shuffle") {
      _upNext = [...keys, ..._upNext.filter((k) => !keys.has(k))];
    } else {
      _upNext = _upNext.filter((k) => !keys.has(k));
    }
  });
  return list.length;
}

/** Take tracks out by key. The one that plays goes on to its end. Returns how many went. */
export function removeFromQueue(keys) {
  const gone = keys instanceof Set ? keys : new Set(keys);
  const { queue, queuePos } = state;
  const kept = queue.filter((t) => !gone.has(t.key));
  const removed = queue.length - kept.length;
  if (!removed) return 0;

  _rememberQueue();
  _editQueue(() => {
    const gap = queueGapAt();
    const keptBefore = queue.slice(0, gap >= 0 ? gap : queuePos).filter((t) => !gone.has(t.key)).length;
    const hasRow = gap < 0 && queue[queuePos] && !gone.has(queue[queuePos].key);
    state.queue = kept;
    _upNext = _upNext.filter((k) => !gone.has(k));
    if (hasRow) state.queuePos = keptBefore;
    else _openGap(keptBefore);
  });
  return removed;
}

export const canRestoreQueue = () => _undo.length > 0;

/**
 * One step back: the queue exactly as it was. A track started from another list
 * meanwhile plays to its end, then the queue goes on from its own track.
 */
export function restorePreviousQueue() {
  const last = _undo.pop();
  if (!last) return false;
  const { queue, pos, gap } = last;
  _editQueue(() => {
    const playing = state.currentTrack;
    const at = playing ? queue.findIndex((t) => t.key === playing.key) : pos;
    state.queue = queue;
    state.queueGap = null;
    if (at >= 0) state.queuePos = at;
    else _openGap(gap ? gap.at : Math.max(0, pos));
    state.queueSourceHash = last.sourceHash;
    state.queueSourceCtx = last.sourceCtx;
    _upNext = [];
  });
  return true;
}

/** Move one entry; what is playing keeps playing, the prepared next track is picked again. */
export function moveInQueue(from, to) {
  const { queue } = state;
  if (from === to || !queue[from] || !queue[to]) return false;
  _rememberQueue();
  _editQueue(() => {
    const gap = queueGapAt();
    queue.splice(to, 0, queue.splice(from, 1)[0]);
    if (gap >= 0) _openGap(gap + (from >= gap && to < gap ? 1 : from < gap && to >= gap ? -1 : 0));
    else if (state.queuePos === from) state.queuePos = to;
    else if (from < state.queuePos && to >= state.queuePos) state.queuePos--;
    else if (from > state.queuePos && to <= state.queuePos) state.queuePos++;
  });
  return true;
}

// Drop queue entries a predicate condemns. A restored queue can be older than
// the sources that filled it — uninstall a plugin, rebuild the server, and the
// rows still look normal while every one of them 404s.
export function pruneQueue(isDead, { keepKey = null } = {}) {
  const queue = state.queue || [];
  if (!queue.length) return 0;

  const survivorKey = keepKey || null;
  const kept = queue.filter(t => (survivorKey && t.key === survivorKey) || !isDead(t));
  if (kept.length === queue.length) return 0;

  const gap = queueGapAt();
  const currentKey = queue[state.queuePos]?.key || null;
  state.queue = kept;
  if (gap >= 0) {
    const alive = new Set(kept);
    _openGap(queue.slice(0, gap).filter((t) => alive.has(t)).length);
    _markQueueDirty();
    _notifyQueueChanged();
    return queue.length - kept.length;
  }
  const pos = currentKey ? kept.findIndex(t => t.key === currentKey) : -1;
  state.queuePos = pos >= 0 ? pos : Math.min(state.queuePos, kept.length - 1);
  _markQueueDirty();
  _notifyQueueChanged();
  return queue.length - kept.length;
}

// Append tracks to the existing queue without disturbing the currently
// playing track. If the queue is empty, behaves like playTrack(first, list).
// Returns the number of tracks actually added (duplicates by `key` are skipped).
export function addToQueue(tracks) {
  const list = (Array.isArray(tracks) ? tracks : [tracks]).filter(Boolean).map(normalize);
  if (!list.length) return 0;

  const existing = new Set(state.queue.map(t => t.key));
  const fresh = list.filter(t => !existing.has(t.key));
  if (!fresh.length) return 0;

  if (isQueuePending()) {
    // The rebuild after a refresh knows its queue by the array: grow it in place.
    for (const t of fresh) state.queue.push(t);
    _setEdited(true);
    _markQueueDirty();
    _notifyQueueChanged();
  } else if (state.queue.length || state.currentTrack) {
    return placeInQueue(fresh, "last");
  } else {
    state.queue = fresh;
    state.queuePos = 0;
    captureQueueSource();
    _markQueueDirty();
    _notifyQueueChanged();
    startPlay(fresh[0]);
  }
  return fresh.length;
}

// Replace queue while keeping current playback running.
// Does not call startPlay(); only rewires queue and position.
export function replaceQueueKeepingCurrent(tracks, currentTrack = null) {
  const list = (Array.isArray(tracks) ? tracks : [tracks]).filter(Boolean).map(normalize);
  const cur = normalize(currentTrack || state.currentTrack || null);
  if (!cur || !list.length) return false;

  const seen = new Set();
  const deduped = [];
  for (const t of [cur, ...list]) {
    if (!t?.key || seen.has(t.key)) continue;
    seen.add(t.key);
    deduped.push(t);
  }
  if (!deduped.length) return false;

  _beforeReplace();
  state.queue = deduped;
  state.queuePos = state.queue.findIndex((x) => x.key === cur.key);
  if (state.queuePos < 0) {
    state.queue.unshift(cur);
    state.queuePos = 0;
  }
  _markQueueDirty();
  _notifyQueueChanged();
  updateNavButtons();
  return true;
}

/** Empty the queue; what plays goes on to its end. */
export function clearQueue() {
  _rememberQueue();
  _editQueue(() => {
    _upNext = [];
    state.queue = [];
    _openGap(0);
  });
  _setEdited(false);
}

// ---------- Play mode menu ----------

const modeWrap = document.getElementById("playerModeWrap");
const modePopup = document.getElementById("playerModePopup");

function _placeModeMenu() {
  if (btnMode && modePopup) placeDropdown(modePopup, btnMode, { align: "center", prefer: "above", gap: 14 });
}

function _syncModeMenu() {
  const cur = btnMode?.dataset.mode || state.playMode || "next";
  modePopup?.querySelectorAll("[data-play-mode]").forEach((item) => {
    item.classList.toggle("is-active", item.dataset.playMode === cur);
  });
}

function _setModeMenuOpen(open) {
  if (!modeWrap) return;
  const isOpen = open === true;
  modeWrap.classList.toggle("is-open", isOpen);
  // Same class the search menu uses — it lifts the whole bar above the EQ panel
  document.querySelector(".player-bar")?.classList.toggle("has-open-search-menu", isOpen);
  if (isOpen) {
    _syncModeMenu();
    _placeModeMenu();
  }
}

function _setPlayMode(mode) {
  if (!MODE_CYCLE.includes(mode)) return;
  if (btnMode) {
    btnMode.dataset.mode = mode;
    btnMode.title = L(`player.mode_${mode.replace("-", "_")}`);
  }
  if (window.__REMOTE_CONTROL_ACTIVE__) {
    import("../modules/remote/controller-role.js")
      .then(m => m.remoteCommand("set_mode", { mode }).catch(() => {}))
      .catch(() => {});
    return;
  }
  state.playMode = mode;
  updateNavButtons();
  import("./media.js").then(m => m.refreshStandby()).catch(() => {});
  _scheduleQueueSave();
  emit("mode", { mode: state.playMode });
}

btnMode?.addEventListener("click", (e) => {
  e.stopPropagation();
  _setModeMenuOpen(!modeWrap?.classList.contains("is-open"));
});

modePopup?.addEventListener("click", (e) => {
  const item = e.target.closest?.("[data-play-mode]");
  if (!item) return;
  e.stopPropagation();
  _setModeMenuOpen(false);
  _setPlayMode(item.dataset.playMode);
});

document.addEventListener("mousedown", (e) => {
  if (!e.target.closest("#playerModeWrap")) _setModeMenuOpen(false);
});
document.addEventListener("touchstart", (e) => {
  if (!e.target.closest("#playerModeWrap")) _setModeMenuOpen(false);
}, { passive: true });
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") _setModeMenuOpen(false);
});
window.addEventListener("resize", () => {
  if (modeWrap?.classList.contains("is-open")) _placeModeMenu();
});

btnPrev?.addEventListener("click", playPrev);
btnNext?.addEventListener("click", playNext);
