// Playback layer: HTMLAudioElement, HLS, stream-info, fallback.

import {
  state,
  emit,
  formatTime,
  applyRate,
  unplayableKeys,
  tracePlayback,
  trackRef,
} from "./state.js";
import { Settings, applyOrientationLock } from "../modules/storage-sync.js";
import { L } from "../modules/i18n.js";
import {
  audio,
  audioA,
  audioB,
  video,
  btnPlay,
  btnVideoFullscreen,
  subEl,
  timeCur,
  timeDur,
  setProgressVisual,
  updateNowPlaying,
  updateActionButtons,
  updateNavButtons,
  setPlayIcon,
  setLoading,
  loadingForMs,
  restartLoadingClock,
  showBar,
  updatePlaybackIdleState,
  getActiveMedia,
  setActiveMedia,
  getActiveAudio,
  getStandbyAudio,
  swapAudioElements,
} from "./ui.js";
import {
  initAudioCtx,
  resumeAudioCtx,
  applyActiveVisualizerStyle,
  applyVisualizerWhenReady,
  refreshAudioRouting,
  resetFadeOpacity,
  beginPauseFade,
  stopActiveVisualizer,
  startActiveVisualizer,
  clearVisualizerCanvasActive,
  startRaf,
  stopRaf,
  rafSync,
  getDur,
  isAudioCtxReady,
  getAudioCtxState,
  isAudioOutputRecovering,
  restartAudioOutput,
  applyAudioFadeIn,
  applyAudioFadeOut,
  duckForSeek,
  restoreAfterSeek,
  scheduleAudioCtxIdleSuspend,
  usesIosNativePath,
} from "./visualizer-bridge.js";
import { usesNativePlayerPath, nativeFacade } from "./native-player.js";
import { usesPcmPlayerPath, pcmFacade } from "./pcm-player.js";
import { watchLoad } from "./load-watchdog.js";

// The element-shaped facade that stands in for <audio> on this device, if any:
// Media3 on the APK, the page's own PCM player on the iOS engine path.
function _facade() {
  if (usesNativePlayerPath()) return nativeFacade;
  if (usesPcmPlayerPath()) return pcmFacade;
  return null;
}
import {
  autoNext,
  getNextTrackForPreload,
} from "./queue.js";
import { pruneDeadSource } from "./queue-sources.js";
import {
  requestWakeLock,
  releaseWakeLock,
  updateMediaSession,
  updateMediaSessionPosition,
  syncMediaSessionPositionIfDrifted,
  setMediaSessionPlaybackState,
  initMediaSessionHandlers,
  preloadNext,
  cancelPreCache,
} from "./session.js";
import { isEnabled as cacheEnabled } from "../modules/browser-track-cache.js";
import {
  getCachedTrackUrl,
  consumePreloadedBlobInfo,
  resolveLocalSrc,
  resolveCachedAudioInfo,
  resolveDownloadedAudioInfo,
  isLiveTranscodeSrc,
  isCacheServedUrl,
} from "./source-resolver.js";
import { resolvePlaybackInfo } from "./playback-routing.js";
import { setPlaybackHooks, strategyFor } from "./playback-strategies.js";
import {
  startMsePlayback,
  destroyMse,
  attachMseErrorHandler,
  isMseSupported,
  isMseActive,
} from "./mse-player.js";

let _hlsInstance = null;
let _mseSessionAbort = null;
let _playAbortController = null;
let _playToken = 0;
let _fallbackTimer = null;
let _playRetryTimer = null;
// BT/audio-focus recovery after an abrupt reload rejects or
// spuriously pauses restore autoplay for 1-3s — retry with backoff instead
// of giving up on the first failure.
const RESTORE_RETRY_DELAYS_MS = [800, 2000, 4000];
let _restoreRetryCount = 0;
let _restoreResumeRetryTimer = null;
// Generalized: a pause we didn't request ourselves via
// togglePlayPause() (or armIntentionalPause()) is treated as an Android
// BT/audio-focus glitch at any point in the session, not just right after
// reload. Armed right before a deliberate-pause call site; consumed (and
// cleared) by _onAudioPause.
let _intentionalPauseArmed = false;
let _intentionalPauseArmedAt = 0;
let _pauseResumeRetryCount = 0;
// The retry budget re-arms only after sustained playback, not on
// every play() — otherwise two app instances fighting for audio focus
// (incognito tab + PWA) ping-pong pause/play forever.
const RETRY_BUDGET_RESET_MS = 30000;
let _lastSystemPauseAt = 0;
// Any unrequested system pause may have moved the audio route: a call, the camera
//. A pause right after a play tap is a BT handover: only a long one counts.
const OUTPUT_RESTART_AFTER_HANDOVER_MS = 3000;
let _systemPauseStartedAt = 0;
let _systemPauseMinMs = 0;
// Android takes Chrome's media foreground service away on a system pause and refuses
// it back while the page is in the background; a resume there plays CPU-starved,
// slow and drifting until the page is shown. Hold it until then.
const _isAndroidChrome = /Android/i.test(navigator.userAgent) && /(?:Chrome|Chromium)\//i.test(navigator.userAgent);
let _resumeOnVisible = null;
function _holdBackgroundResume(el) {
  // The APK keeps its own foreground service; the page's players (element, ahead path) do not.
  if (!_isAndroidChrome || _facade() === nativeFacade || state.videoMode) return false;
  if (document.visibilityState !== "hidden" || !_systemPauseStartedAt || _systemPauseMinMs !== 0) return false;
  if (_userPlayIntentAt > 0 && performance.now() - _userPlayIntentAt < USER_PLAY_INTENT_MS) return false;
  console.warn("[Player] Holding a background resume after a system pause until the page is shown");
  armIntentionalPause();
  _resumeOnVisible = el;
  try { el.pause(); } catch {}
  return true;
}
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState !== "visible" || !_resumeOnVisible) return;
  const el = _resumeOnVisible;
  _resumeOnVisible = null;
  if (!_isActiveEl(el) || !el.paused) return;
  console.warn("[Player] Resuming the held playback");
  el.play().catch((e) => console.warn("[Player] Held resume failed", e));
});
function _restartOutputAfterSystemPause() {
  if (_systemPauseStartedAt && performance.now() - _systemPauseStartedAt >= _systemPauseMinMs) {
    console.warn("[Player] Restarting audio output after a system pause");
    restartAudioOutput("after system pause");
  }
  _systemPauseStartedAt = 0;
}
// A system pause landing right after an explicit play request is
// the BT/audio-focus handover rejecting it, not another app taking focus:
// "never resume" applies to unrequested pauses only.
const USER_PLAY_INTENT_MS = 5000;
// 0 = never asked. performance.now() also starts at 0, so the stamp must be
// tested for truthiness — otherwise every page load looks like a fresh tap.
let _userPlayIntentAt = 0;
let _expectedSrc = "";
let _expectedTrackKey = "";
let _lastPlayEmit = { key: "", ts: 0 };

// HTMLMediaElement.src always reads back absolute; compare URLs in that form.
function _absUrl(u) {
  if (!u) return "";
  try { return new URL(u, window.location.origin).href; } catch { return u; }
}
let _seekCommitSeq = 0;
let _restoreSeekOwner = null; // element whose restore seek is placed by playAfterRestoreSeek
const _localCacheFallbackKeys = new Set();
const _blobFallbackKeys = new Set();
// Device track key -> last re-read: one retry per track per window, a really missing file still errors.
const _deviceRereadAt = new Map();
const DEVICE_REREAD_MS = 10000;
let _videoFocusTimer = null;
const _videoFocusRetryMs = 500;
let _lastVideoActivityTs = 0;
// Tap that wakes hidden UI (player-video-focus) must not click through
// the just-revealed list: touchstart removes pointer-events:none from .main
// BEFORE the click event fires, so the click lands on a still-invisible row.
let _swallowClickUntil = 0;
let _activeVideoPlayback = null;
let _qualitySeekSeconds = 0;
let _activeAudioObjectUrl = "";
let _pageUnloading = false;
const _restoreDirectFallbackKeys = new Set();
// Prevents mediaSession.playbackState update to "paused"/"none" during track change to keep Android lock-screen notification active.
let _isSwitchingTrack = false;
export function isSwitchingTrack() { return _isSwitchingTrack; }

// === OVERLAP (dual-audio) state ===
let _overlapDone = false;
let _standbyTrackKey = "";
// The track whose follower was looked for early (once per track).
let _earlyNextFor = "";
let _standbyObjectUrl = "";
const OVERLAP_SECONDS = 0.5;
const EARLY_NEXT_S = 5;
// The sb.play() promise for the in-flight overlap attempt. sb.paused goes
// false synchronously on the play() call, before audio actually starts, so
// it cannot tell a real start apart from one still buffering — this promise
// is the one source of truth both _onAudioTimeupdate and _onAudioEnded swap
// on, instead of racing on sb.paused independently.
let _standbyPlayPromise = null;
// Chunked streams (live transcode, no Content-Length) report the buffered end
// as duration — swap only when it matches library metadata or stopped growing.
let _durGrewAt = 0;
let _durLastSeen = 0;

function _isDurTrusted(dur) {
  const md = state.currentTrack?.duration;
  if (typeof md === "number" && isFinite(md) && md > 0) return Math.abs(dur - md) <= 10;
  return performance.now() - _durGrewAt > 3000;
}

window.addEventListener("beforeunload", () => { _pageUnloading = true; });
window.addEventListener("pagehide", () => { _pageUnloading = true; });
window.addEventListener("pageshow", () => { _pageUnloading = false; });
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") _pageUnloading = false;
});

function _isFullscreen() {
  return !!(document.fullscreenElement || document.webkitFullscreenElement || state.fakeFullscreen);
}

function _isIosVideoFullscreen() {
  return !!(video && video.webkitDisplayingFullscreen);
}

function _isVideoAutoHideEnabled() {
  return Settings.get("sf_video_auto_hide", true) === true;
}

function _syncFullscreenVideoUiMode() {
  const useOverlayUi = state.videoMode && _isFullscreen() && _isVideoAutoHideEnabled() && !_isPlayerExpanded();
  document.body.classList.toggle("player-video-overlay-ui", useOverlayUi);
}

// sf_lock_orientation holds portrait-primary app-wide; fullscreen video must
// still rotate with the device, so the lock is lifted for its duration.
function _syncOrientationLock() {
  if (Settings.get("sf_lock_orientation", true) !== true) return;
  // Shared sticky guard: one NotSupportedError disables the attempts app-wide
  applyOrientationLock(!(state.videoMode && _isFullscreen()));
}

function _updateVideoFullscreenButton() {
  if (!btnVideoFullscreen) return;
  const active = _isFullscreen();
  btnVideoFullscreen.classList.toggle("is-fullscreen", active);
  document.body.classList.toggle("is-fullscreen", active);
  _syncFullscreenVideoUiMode();
  _syncOrientationLock();
  const label = active ? L("player.video_exit_fullscreen") : L("player.video_fullscreen");
  btnVideoFullscreen.title = label;
  btnVideoFullscreen.setAttribute("aria-label", label);
  if (!state.videoMode) return;
  if (!_isVideoAutoHideEnabled()) {
    _setVideoFocused(false);
    _clearVideoFocusTimer();
    return;
  }
  _handleVideoActivity();
}

async function toggleVideoFullscreen() {
  if (!state.currentTrack) return;
  try {
    if (_isFullscreen() || _isIosVideoFullscreen()) {
      if (state.fakeFullscreen) {
        state.fakeFullscreen = false;
      } else if (document.exitFullscreen) {
        await document.exitFullscreen();
      } else if (document.webkitExitFullscreen) {
        document.webkitExitFullscreen();
      } else if (video.webkitExitFullscreen) {
        video.webkitExitFullscreen();
      }
    } else {
      const keepStatusBar = Settings.get("sf_mobile_keep_statusbar", false) === true;
      const keepNav = Settings.get("sf_mobile_keep_navigation", false) === true;
      if (keepStatusBar) {
        state.fakeFullscreen = true;
      } else if (document.fullscreenEnabled) {
        if (keepNav) {
          await document.documentElement.requestFullscreen({ navigationUI: "show" });
        } else {
          await document.documentElement.requestFullscreen();
        }
      } else if (state.videoMode && video.webkitEnterFullscreen) {
        video.webkitEnterFullscreen();
        return;
      } else if (document.documentElement.webkitRequestFullscreen) {
        document.documentElement.webkitRequestFullscreen();
      }
    }
  } catch (err) {
    console.warn("Fullscreen toggle failed:", err);
  } finally {
    _updateVideoFullscreenButton();
  }
}

function rememberVideoPositionForRestart() {
  if (state.videoMode && strategyFor(state.currentTrack)) {
    const absoluteTime = state.rafT > 0
      ? state.rafT
      : (state.mediaTimeOffset || 0) + (video.currentTime || 0);
    if (absoluteTime > 0) {
      _qualitySeekSeconds = absoluteTime;
      const d = getDur() || state.rafDur;
      if (d > 0) {
        state.pendingSeekPct = Math.min(0.999, absoluteTime / d);
        state.pendingSeekKey = state.currentTrack.key;
      }
    }
  }
}

export function isVideoMode() { return state.videoMode; }

function _clearVideoFocusTimer() {
  if (_videoFocusTimer) {
    clearTimeout(_videoFocusTimer);
    _videoFocusTimer = null;
  }
}

function _isPlayerExpanded() {
  return document.getElementById("playerBar")?.classList.contains("is-expanded") === true;
}

function _isVideoReadyForFocus() {
  return state.videoMode && !video.paused && !video.ended && video.readyState >= 3;
}

function _setVideoFocused(isFocused) {
  document.body.classList.toggle("player-video-focus", isFocused && _isVideoReadyForFocus() && !_isPlayerExpanded());
}

function _scheduleVideoFocus() {
  _clearVideoFocusTimer();
  _syncFullscreenVideoUiMode();
  if (!_isVideoReadyForFocus() || _isPlayerExpanded()) {
    _setVideoFocused(false);
    return;
  }
  if (!_isVideoAutoHideEnabled()) {
    _setVideoFocused(false);
    return;
  }
  const delay = parseInt(Settings.get("sf_video_auto_hide_delay", "3")) || 3;
  _videoFocusTimer = setTimeout(() => {
    _videoFocusTimer = null;
    if (_isVideoReadyForFocus()) {
      _setVideoFocused(true);
      return;
    }
    if (state.videoMode && !video.paused && !video.ended && !_isPlayerExpanded() && _isVideoAutoHideEnabled()) {
      _videoFocusTimer = setTimeout(() => {
        _videoFocusTimer = null;
        _scheduleVideoFocus();
      }, _videoFocusRetryMs);
    }
  }, delay * 1000);
}

function _handleVideoActivity(e) {
  if (!state.videoMode) return;
  const now = performance.now();
  if (now - _lastVideoActivityTs < 80) return;
  _lastVideoActivityTs = now;
  if ((e?.type === "pointerdown" || e?.type === "touchstart")
      && document.body.classList.contains("player-video-focus")) {
    _swallowClickUntil = now + 700;
  }
  _setVideoFocused(false);
  _scheduleVideoFocus();
}

function _syncVideoPlaybackUi() {
  if (!state.videoMode) return;
  if (video.paused || video.ended) return;
  if (video.readyState < 2) return;
  setLoading(false);
}

function _enterVideoMode() {
  state.videoMode = true;
  _cancelOverlap();
  setActiveMedia(video);
  video.classList.add("is-active");
  document.body.classList.add("player-video-mode");
  _syncFullscreenVideoUiMode();
  _syncOrientationLock();
  updateActionButtons(state.currentTrack);
  audioA.pause();
  audioB.pause();
  revokeActiveAudioObjectUrl();
  audioA.src = "";
  audioB.src = "";
  emitSourceChange("audio", "");
}

function _exitVideoMode() {
  if (!state.videoMode && !document.body.classList.contains("player-video-mode")) return;
  state.videoMode = false;
  _activeVideoPlayback = null;
  setActiveMedia(getActiveAudio());
  video.classList.remove("is-active");
  document.body.classList.remove("player-video-mode");
  document.body.classList.remove("player-video-overlay-ui");
  updateActionButtons(state.currentTrack);
  document.body.classList.remove("player-video-focus");
  _clearVideoFocusTimer();
  _syncOrientationLock();
  _teardownMseSession();
  video.pause();
  video.removeAttribute("src");
  video.load();
  emitSourceChange("video", "");
}

// A strategy's own setting changed how its track plays (video on/off): replay
// the current track through it from the same spot.
function _restartKeepingPosition() {
  if (!state.currentTrack || !strategyFor(state.currentTrack)) return;
  const curTime = state.videoMode ? video.currentTime : getActiveAudio().currentTime;
  if (Number.isFinite(curTime) && curTime > 0.5) {
    const dur = (state.videoMode ? video.duration : null) || state.currentTrack.duration || state.rafDur;
    const pct = dur > 0 ? Math.min(0.999, curTime / dur) : null;
    _setPendingSeekState(pct, curTime, state.currentTrack.key);
  }
  startPlay(state.currentTrack);
}

window.addEventListener("sf:video_auto_hide_change", () => {
  _syncFullscreenVideoUiMode();
  if (!_isVideoAutoHideEnabled()) {
    _setVideoFocused(false);
    _clearVideoFocusTimer();
  } else if (_isVideoReadyForFocus() && !_isPlayerExpanded()) {
    _handleVideoActivity();
  }
});

window.addEventListener("sf:video_auto_hide_delay_change", () => {
  if (_isVideoReadyForFocus() && !_isPlayerExpanded() && _isVideoAutoHideEnabled()) {
    _handleVideoActivity();
  }
});

function destroyHls() {
  if (_hlsInstance) {
    _hlsInstance.destroy();
    _hlsInstance = null;
  }
}

// Tear down the live MSE session. The session runs on its own abort signal
// (not the per-load _playAbortController), so it survives pause; only an
// explicit teardown (track switch / quality switch / exit) may dispose it.
function _teardownMseSession() {
  if (_mseSessionAbort) {
    try { _mseSessionAbort.abort(); } catch {}
    _mseSessionAbort = null;
  }
  destroyMse();
}

function _setupVideoMse(playback, normalized, signal, token) {
  _activeVideoPlayback = playback;
  if (!isMseSupported(playback)) {
    return false;
  }
  video.crossOrigin = "anonymous";
  _expectedSrc = playback.video?.url || "";
  _expectedTrackKey = normalized.key;
  emitSourceChange("video", _expectedSrc);

  // The session lives on a dedicated abort signal, NOT the per-load signal.
  // Pause aborts _playAbortController; if the session shared it, its fetch loop
  // and "seeking" handler would be disposed and seeks past the buffered window
  // would hang. Teardown happens explicitly via _teardownMseSession().
  if (_mseSessionAbort) { try { _mseSessionAbort.abort(); } catch {} }
  _mseSessionAbort = new AbortController();
  const sessionSignal = _mseSessionAbort.signal;

  startMsePlayback(video, playback, sessionSignal).then((session) => {
    if (signal.aborted || !isCurrentAttempt(normalized, token)) return;
    session.onError((err) => {
      if (signal.aborted || !isCurrentAttempt(normalized, token)) return;
      console.warn("MSE session error, falling back to HLS:", err);
      _retryAsHls(normalized, token);
    });
    const targetSeek = Number(playback.start) || 0;
    if (targetSeek > 0) {
      try { video.currentTime = targetSeek; } catch {}
    }
    doPlay(normalized, token);
  }).catch((err) => {
    if (signal.aborted || !isCurrentAttempt(normalized, token)) return;
    console.warn("MSE startup failed, falling back to HLS:", err);
    _retryAsHls(normalized, token);
  });
  return true;
}

let _mseFallbackInProgress = false;

function _retryAsHls(normalized, token) {
  if (!isCurrentAttempt(normalized, token)) return;
  if (_mseFallbackInProgress) return;
  _mseFallbackInProgress = true;
  // Preserve seek position so HLS resumes near where MSE left off, instead of
  // restarting from byte 0 (which the user perceives as "skipped to next").
  const targetTime = Number(video.currentTime) || 0;
  const dur = Number(normalized.duration) || 0;
  if (targetTime > 0.5 && dur > 0) {
    state.pendingSeekSeconds = targetTime;
    state.pendingSeekKey = normalized.key;
    state.pendingSeekPct = Math.min(0.999, targetTime / dur);
  }
  _teardownMseSession();
  Promise.resolve()
    .then(() => startPlay(normalized, { forceHls: true }))
    .finally(() => { _mseFallbackInProgress = false; });
}

function revokeActiveAudioObjectUrl(nextSrc = "") {
  if (!_activeAudioObjectUrl) return;
  if (nextSrc && nextSrc === _activeAudioObjectUrl) return;
  try {
    URL.revokeObjectURL(_activeAudioObjectUrl);
  } catch {}
  _activeAudioObjectUrl = "";
}

function emitSourceChange(kind = state.videoMode ? "video" : "audio", src = "") {
  const media = kind === "video" ? video : audio;
  const currentSrc = src || media?.currentSrc || media?.src || "";
  const track = state.currentTrack || null;
  emit("source", {
    kind,
    src: currentSrc,
    provider: track?.real_provider || track?.provider || null,
    track,
    playback_source: currentSrc.startsWith("blob:") ? "browser-cache" : (
      currentSrc.includes("/files/") ? "disk" : (
        currentSrc.includes("/api/stream/") ? "server-stream" : (
          strategyFor(state.currentTrack)?.sourceKind?.(currentSrc) || "remote"
        )
      )
    ),
  });
}

function clearFallbackTimer() {
  if (_fallbackTimer) {
    clearTimeout(_fallbackTimer);
    _fallbackTimer = null;
  }
}

function clearPlayRetryTimer() {
  if (_playRetryTimer) {
    clearTimeout(_playRetryTimer);
    _playRetryTimer = null;
  }
}

function isCurrentAttempt(normalized, token) {
  return token === _playToken && state.currentTrack?.key === normalized?.key;
}

// Invalidate any in-flight startPlay() attempt (stream resolution,
// loadedmetadata handlers, provider-indicator/MediaSession updates) without
// touching the audio element or state.currentTrack. Every one of those async
// checkpoints already guards on isCurrentAttempt(), so bumping the token here
// makes them silently no-op instead of landing later and clobbering whatever
// runs next — used when remote control confirms this device just became a
// controller (mirrors another device), so a boot-time local restore that was
// already resolving in the background can't stomp the mirror's render.
export function cancelPendingPlayAttempt() {
  _playToken++;
  if (_playAbortController) {
    _playAbortController.abort();
    _playAbortController = null;
  }
}

// True once the user really touched/typed on this page. When the API is
// missing, assume activation so guards degrade to the old behavior.
function _hasUserActivation() {
  return navigator.userActivation ? navigator.userActivation.hasBeenActive === true : true;
}

function emitPlayOnce(track, source) {
  if (!track) return;
  const key = track.key || `${track.provider}:${track.source_id}`;
  const now = performance.now();
  if (_lastPlayEmit.key === key && now - _lastPlayEmit.ts < 750) {
    tracePlayback("media.emitPlay.skipDuplicate", { source, track: trackRef(track) });
    return;
  }
  _lastPlayEmit = { key, ts: now };
  tracePlayback("media.emitPlay", { source, track: trackRef(track) });
  emit("play", track);
}

function setAudioSrc(src, normalized = null) {
  revokeActiveAudioObjectUrl(src);
  const active = getActiveAudio();
  
  if (active.src && active.src !== src) {
    active.pause();
    active.removeAttribute("src");
    active.load();
  }
  
  active.src = src;
  _activeAudioObjectUrl = src?.startsWith("blob:") ? src : "";
  _expectedSrc = active.src || "";
  _expectedTrackKey = normalized?.key || state.currentTrack?.key || "";
  if (normalized) {
    normalized.playback_source = _expectedSrc.startsWith("blob:") ? "browser-cache" : (
      _expectedSrc.includes("/files/") ? "disk" : (
        _expectedSrc.includes("/api/stream/") ? "server-stream" : "remote"
      )
    );
    normalized.is_browser_cached = normalized.playback_source === "browser-cache";
  }
  emitSourceChange("audio", _expectedSrc);
  try { updateMediaSessionPosition(0); } catch {}
}

function _setInstantProgressPct(pct) {
  setProgressVisual(pct, { force: true, instant: true });
}

function _setPendingSeekState(safePct, target, trackKey = state.currentTrack?.key) {
  state.pendingSeekPct = safePct;
  state.pendingSeekKey = trackKey || null;
  state.pendingSeekSeconds = target;
  state.pendingSeekStartedAt = performance.now();
  state.rafT = target;
  state.rafTs = state.pendingSeekStartedAt;
}

function _clearPendingSeekState() {
  state.pendingSeekPct = null;
  state.pendingSeekKey = null;
  state.pendingSeekSeconds = null;
  state.pendingSeekStartedAt = 0;
}

function _setPendingVideoSeek(safePct, target, trackKey = state.currentTrack?.key) {
  _setPendingSeekState(safePct, target, trackKey);
  timeCur.textContent = formatTime(target);
  _setInstantProgressPct(safePct);
}

function _restartSeekThroughMseIfAvailable(safePct, target) {
  const strategy = strategyFor(state.currentTrack);
  if (!strategy) return false;
  if (isMseActive()) return false;
  if (strategy.useMse?.() === false) return false;
  _setPendingVideoSeek(safePct, target, state.currentTrack.key);
  startPlay(state.currentTrack, { forceHls: false });
  return true;
}

// Native HLS (no hls.js instance, e.g. iOS Safari) can only reach an
// unbuffered position by re-muxing from that point. Restart playback with
// start=target so the ffmpeg HLS session is rebuilt at the seek position.
function _restartHlsAtPosition(safePct, target) {
  if (!state.currentTrack || !strategyFor(state.currentTrack)) return false;
  _setPendingVideoSeek(safePct, target, state.currentTrack.key);
  setLoading(true);
  startPlay(state.currentTrack, { allowHlsStart: true });
  return true;
}

// A URL carrying start= is answered by a stream that begins there, so the
// element's clock runs `start` seconds behind the track's.
function _startSecondsFromUrl(url) {
  const m = /[?&]start=([\d.]+)/.exec(url || "");
  return m ? (parseFloat(m[1]) || 0) : 0;
}

// What the element has actually downloaded — the only region of a live
// transcode it can really jump into.
function _isTimeBuffered(mel, target) {
  try {
    const ranges = mel.buffered;
    for (let i = 0; ranges && i < ranges.length; i += 1) {
      if (target >= ranges.start(i) && target <= ranges.end(i) - 0.25) return true;
    }
  } catch {}
  return false;
}

// A live transcode (uncached local FLAC/etc via /api/library/roots/.../file)
// is served with Accept-Ranges: none — the browser can't jump ahead into
// unbuffered territory, it can only keep downloading from where it is.
// `seekable` reflects what the browser actually believes it can reach.
function _isTimeNativelySeekable(mel, target) {
  try {
    const ranges = mel.seekable;
    for (let i = 0; ranges && i < ranges.length; i += 1) {
      if (target >= ranges.start(i) && target <= ranges.end(i) - 0.25) return true;
    }
  } catch {}
  return false;
}

// Mirrors _restartHlsAtPosition for the local-transcode audio case: instead
// of waiting for a non-seekable stream to catch up, restart ffmpeg exactly
// at the target position (server: stream_transcoded_from) and track the
// gap via mediaTimeOffset (same field the HLS path already uses).
function _restartLocalStreamAtPosition(mel, track, target, safePct) {
  // The native player seeks its own source; restarting the stream would drop
  // the buffer and re-download the track.
  if (_facade()) return false;
  // Before metadata there is nothing to judge: `seekable` is empty for a plain
  // file too, and restarting a source the element can seek by itself would
  // stamp start= on a route that ignores it. The pending-seek path applies the
  // position once the element is ready. A file the element CAN seek never
  // reaches here — _isTimeNativelySeekable answers first.
  if (mel.readyState < 1) return false;
  const restartUrl = resolveLocalSrc(track, { startSeconds: target });
  if (!restartUrl || !restartUrl.includes("start=")) return false;

  // The fresh stream knows only what follows the offset, and a track whose
  // length never reached the library (a tagless file) has nothing else to fall
  // back on — learn it here or the progress bar and the next seek lose scale.
  if (!(Number.isFinite(track.duration) && track.duration > 0)) {
    const known = getDur();
    if (known > 0) track.duration = known;
  }

  const wasPaused = mel.paused;
  state.mediaTimeOffset = target;
  _setPendingVideoSeek(safePct, target, track.key);
  setAudioSrc(restartUrl, track);
  _clearPendingSeekState();
  const active = getActiveMedia();
  applyRate(active);
  if (!wasPaused) active.play().catch(() => {});
  return true;
}

// Seek the audio element itself: jump inside the current stream when the
// browser can reach the spot, restart the stream at it when it cannot. On a
// live transcode `seekable` is worthless — measured in Chrome it spans the
// whole track while the body carries no ranges at all, so only the downloaded
// window counts and everything past it needs ffmpeg restarted at the target.
function _seekActiveAudio(mel, target, safePct) {
  const local = target - (state.mediaTimeOffset || 0);
  const src = mel.currentSrc || mel.src || "";
  const reachable = local >= 0 && (
    _isTimeBuffered(mel, local)
    || (!isLiveTranscodeSrc(state.currentTrack, src) && _isTimeNativelySeekable(mel, local))
  );
  if (reachable || !_restartLocalStreamAtPosition(mel, state.currentTrack, target, safePct)) {
    mel.currentTime = Math.max(0, local);
  }
}

export function getCurrentTrack() {
  return state.currentTrack;
}

// The audio-sync stack reads the element through this and never touches it
// directly: HTMLAudioElement handling stays inside the player
// layer. mediaTime is track seconds: the element's clock starts at zero again
// after a live transcode restarts at an offset.
export function getMediaClock() {
  const el = getActiveMedia();
  if (!el) return null;
  const offset = state.mediaTimeOffset || 0;
  const ct = Number(el.currentTime);
  return {
    mediaTime: Number.isFinite(ct) ? offset + ct : NaN,
    rate: Number(el.playbackRate) || 1,
    paused: !!el.paused,
    seeking: !!el.seeking || state.pendingSeekPct !== null,
    readyState: el.readyState || 0,
    dur: getDur(),
    offset,
    key: state.currentTrack?.key || null,
    // Identity of the element in play: an A/B overlap swap rebases the clock
    // just as hard as a seek does.
    slot: el === audioA ? "A" : (el === audioB ? "B" : (el === video ? "V" : "N")),
  };
}

export function seekToPct(pct) {
  const seekSeq = ++_seekCommitSeq;
  // Under silence: the output dips before the break and returns on "seeked".
  duckForSeek();
  const safePct = Math.max(0, Math.min(0.999, Number(pct) || 0));
  const dur = getDur();
  const target = dur > 0 ? dur * safePct : 0;
  const mel = getActiveMedia();
  const trackKey = state.currentTrack?.key || null;

  // MSE mode uses native browser seek; only HLS path needs soft-seek/restart logic.
  const isHlsVideoSeek = state.videoMode
    && strategyFor(state.currentTrack)
    && target > 0
    && (_hlsInstance || (state.mediaTimeOffset || 0) > 0 || _activeVideoPlayback?.mode === "hls");
  if (isHlsVideoSeek) {
    const localTarget = target - (state.mediaTimeOffset || 0);
    let canSeekLocal = false;
    let nearestEnd = -Infinity;
    try {
      const ranges = video.seekable;
      for (let i = 0; ranges && i < ranges.length; i += 1) {
        const end = ranges.end(i);
        if (end > nearestEnd) nearestEnd = end;
        if (localTarget >= ranges.start(i) && localTarget <= end - 0.25) {
          canSeekLocal = true;
          break;
        }
      }
    } catch {}

    if (canSeekLocal) {
      _setPendingSeekState(safePct, target, state.currentTrack.key);
      video.currentTime = Math.max(0, localTarget);
      _setInstantProgressPct(safePct);
      return;
    }

    // Native HLS (no hls.js): soft-seek/startLoad don't apply — the playlist is
    // a growing ffmpeg mux. Reaching an unbuffered position requires re-muxing
    // from there, so restart at the target instead of stalling on currentTime.
    if (!_hlsInstance) {
      if (_restartSeekThroughMseIfAvailable(safePct, target)) return;
      _restartHlsAtPosition(safePct, target);
      return;
    }

    // Soft seek: target is just past what ffmpeg has produced. Wait for buffer
    // to catch up instead of restarting the whole pipeline.
    const SOFT_SEEK_WINDOW_SEC = 15;
    const SOFT_SEEK_TIMEOUT_MS = 3000;
    if (
      Number.isFinite(nearestEnd) &&
      nearestEnd > 0 &&
      localTarget > nearestEnd &&
      localTarget - nearestEnd <= SOFT_SEEK_WINDOW_SEC
    ) {
      setLoading(true);
      _setPendingSeekState(safePct, target, state.currentTrack.key);
      try { video.currentTime = Math.max(0, localTarget); } catch {}
      _setInstantProgressPct(safePct);

      const trackKey = state.currentTrack.key;
      const start = performance.now();
      const checkBuffered = () => {
        if (state.currentTrack?.key !== trackKey) return;
        try {
          const ranges = video.seekable;
          for (let i = 0; ranges && i < ranges.length; i += 1) {
            if (localTarget >= ranges.start(i) && localTarget <= ranges.end(i) - 0.25) {
              setLoading(false);
              return;
            }
          }
        } catch {}
        if (performance.now() - start > SOFT_SEEK_TIMEOUT_MS) {
          if (_restartSeekThroughMseIfAvailable(safePct, target)) return;
          reportPlaybackError(_activeVideoPlayback?.session_id);
          return;
        }
        setTimeout(checkBuffered, 250);
      };
      setTimeout(checkBuffered, 250);
      return;
    }

    setLoading(true);
    if (_restartSeekThroughMseIfAvailable(safePct, target)) return;
    _setPendingVideoSeek(safePct, target, state.currentTrack.key);
    try { video.currentTime = Math.max(0, localTarget); } catch {}
    try { _hlsInstance?.startLoad?.(Math.max(0, localTarget)); } catch {}
    reportPlaybackError(_activeVideoPlayback?.session_id);
    return;
  }

  if (dur > 0) {
    _setPendingSeekState(safePct, target, trackKey);
    _setInstantProgressPct(safePct);

    if (cacheEnabled() && mel.src && !mel.src.startsWith("blob:")) {
      getCachedTrackUrl(state.currentTrack).then(cachedUrl => {
        if (seekSeq !== _seekCommitSeq || (state.currentTrack?.key || null) !== trackKey) return;
        // SW-served cache URL may be what's already playing — plain seek then
        const cachedAbs = cachedUrl ? new URL(cachedUrl, window.location.origin).href : null;
        if (cachedAbs && cachedAbs !== mel.src && state.currentTrack) {
          console.log("[Player] Seamlessly switching to cache on seek:", state.currentTrack.title);
          const wasPaused = mel.paused;
          // The cache holds the whole track, so the element's clock is the track's.
          state.mediaTimeOffset = 0;
          setAudioSrc(cachedUrl, state.currentTrack);
          const active = getActiveMedia();
          active.currentTime = target;
          applyRate(active);
          if (!wasPaused) {
            active.play().catch(() => {});
          }
        } else {
          _seekActiveAudio(mel, target, safePct);
        }
      }).catch(() => {
        if (seekSeq !== _seekCommitSeq || (state.currentTrack?.key || null) !== trackKey) return;
        _seekActiveAudio(mel, target, safePct);
      });
      // Visual state is already committed; actual media seek waits for the selected source.
      return;
    }

    _seekActiveAudio(mel, target, safePct);
  }
}

export function seekToSeconds(seconds) {
  const dur = getDur();
  if (!Number.isFinite(dur) || dur <= 0) return;
  const target = Math.max(0, Math.min(dur - 0.25, Number(seconds) || 0));
  seekToPct(target / dur);
}

export function seekBySeconds(delta) {
  const dur = getDur();
  if (!Number.isFinite(dur) || dur <= 0) return;
  const media = getActiveMedia();
  // Element seconds are track seconds only when the stream started at 0.
  const current = media.currentTime
    ? (state.mediaTimeOffset || 0) + media.currentTime
    : (state.rafT || 0);
  seekToSeconds(current + (Number(delta) || 0));
}

// When restore autoplay is blocked, resume on the user's FIRST interaction
// anywhere — not only the play button — so F5 feels like it "just resumes".
// One-shot, self-disarming, and yields the play button to togglePlayPause.
let _restoreResumeArmed = false;
function _armRestoreResumeGesture() {
  if (_restoreResumeArmed) return;
  _restoreResumeArmed = true;
  const disarm = () => {
    _restoreResumeArmed = false;
    window.removeEventListener("pointerdown", handler, true);
    window.removeEventListener("keydown", handler, true);
  };
  function handler(e) {
    // Let the play button resume through its own handler (no double-toggle).
    // NB: the real DOM id is "playerPlay" (ui.js btnPlay), not "btnPlay".
    if (e.type === "pointerdown" && e.target?.closest?.("#playerPlay")) { disarm(); return; }
    // Space goes to the global hotkey -> togglePlayPause (no double-toggle).
    if (e.type === "keydown" && e.code === "Space") { disarm(); return; }
    const mel = getActiveMedia();
    if (!mel || !mel.src || !mel.paused) { disarm(); return; }
    disarm();
    // Resume the already-loaded, already-seeked element from its restored
    // position. We're inside a user gesture now, so play() is allowed.
    if (!state.videoMode) {
      if (!isAudioCtxReady()) { try { initAudioCtx(); } catch {} }
      resumeAudioCtx();
    }
    _userPlayIntentAt = performance.now();
    mel.play().catch(() => {});
  }
  window.addEventListener("pointerdown", handler, true);
  window.addEventListener("keydown", handler, true);
}

// For call sites outside media.js that deliberately pause an audio element
// directly (e.g. remote/controller-role.js muting local audio while this
// device controls a target) — same arming togglePlayPause() does, so
// _onAudioPause treats it as a real pause (clean fade to a stopped
// visualizer/RAF) instead of a system glitch worth auto-resume-retrying.
export function armIntentionalPause() {
  _resumeOnVisible = null;
  _intentionalPauseArmed = true;
  _intentionalPauseArmedAt = performance.now();
  _userPlayIntentAt = 0;
  _cancelResumeRetry();
}

// A load that long is not "loading" any more: the button must not stay dead.
const LOAD_STUCK_MS = 7000;
const NET_RETRY_MS = [1500, 5000];
const _netRetries = new Map();
// Key of the track that actually reached "playing": until then lastKnownPosition is the previous track's clock.
let _playedKey = "";

// Where a failed track stood: the element may already have lost its own clock.
function _positionToResume(t, position = 0) {
  if (position > 1) return position;
  // startPlay zeroes lastKnownPosition, so a second retry reads the pending seek.
  const pending = state.pendingSeekKey === t.key && Number.isFinite(state.pendingSeekSeconds)
    ? state.pendingSeekSeconds : 0;
  const played = _playedKey === t.key && loadingForMs() === 0;
  return (played && state.lastKnownPosition) || pending;
}

// Same track again from where it stood; never lets a failed load end the session.
function _restartCurrent(position = 0) {
  const t = state.currentTrack;
  if (!t) return;
  const at = _positionToResume(t, position);
  if (at > 1) {
    state.pendingSeekKey = t.key;
    state.pendingSeekSeconds = at;
  }
  state.pendingRestart = false;
  _userPlayIntentAt = performance.now();
  startPlay(t, { reason: "retry", resume: at > 1 }).catch(() => {});
}

// Only the button restarts a stuck load; media keys, timers and remote keep togglePlayPause.
function _onPlayButtonClick() {
  if (!window.__REMOTE_CONTROL_ACTIVE__ && !state.pendingRestart && state.currentTrack) {
    const loadingMs = loadingForMs();
    if (loadingMs > 0) {
      if (loadingMs >= LOAD_STUCK_MS) _restartCurrent();
      return;
    }
    // An error left nothing loaded: the button starts the track again.
    if (!getActiveMedia().src && !state.videoMode) {
      _restartCurrent();
      return;
    }
  }
  togglePlayPause();
}

export function togglePlayPause() {
  if (window.__REMOTE_CONTROL_ACTIVE__) {
    import("../modules/remote/controller-role.js")
      .then(m => m.remoteCommand("toggle_play").catch(() => {}))
      .catch(() => {});
    return;
  }
  if (state.pendingRestart && state.currentTrack) {
    state.pendingRestart = false;
    _userPlayIntentAt = performance.now();
    startPlay(state.currentTrack, { reason: "restore", restoreAutoplay: true });
    return;
  }
  const mel = getActiveMedia();
  if (!mel.src) return;
  // A playing element over a suspended context is silent: the button wakes the graph, not pauses.
  const ctxBlocked = !state.videoMode && !isAudioOutputRecovering() &&
    ["suspended", "interrupted"].includes(getAudioCtxState());
  if (mel.paused || ctxBlocked) {
    if (!state.videoMode) {
      if (!isAudioCtxReady()) {
        try { initAudioCtx(); } catch {}
      }
      resumeAudioCtx();
    }

    const trace = {
      action: "togglePlayPause",
      track: state.currentTrack?.key,
      src: mel.currentSrc || mel.src,
      readyState: mel.readyState,
      networkState: mel.networkState,
      visibility: document.visibilityState,
      hasAudioCtx: isAudioCtxReady(),
      time: new Date().toISOString()
    };
    console.debug("[Autoplay Trace] Manual play():", trace);

    _userPlayIntentAt = performance.now();
    mel.play().catch(err => {
      if (err.name === "NotAllowedError" && mel.paused) setPlayIcon(true);
      if (err.name !== "NotAllowedError" && err.name !== "AbortError") {
        console.warn("Toggle play failed:", err);
      }
    });
  } else {
    armIntentionalPause();
    if (_playAbortController) {
      _playAbortController.abort();
      _playAbortController = null;
    }
    if (!state.videoMode) {
      applyAudioFadeOut();
      setTimeout(() => {
        if (!state.lastKnownPaused) mel.pause();
      }, 100);
    } else {
      mel.pause();
    }
    import("../modules/storage-sync.js").then(m => m.scheduleStorageSave()).catch(() => {});
  }
}

// A device file goes to the element as is. A codec the browser lacks (typically ALAC in .m4a)
// ends in this error, and the raw text says nothing a listener can act on.
function _unsupportedFormatMessage(track, err) {
  if (err?.name !== "NotSupportedError" || track?.provider !== "device") return "";
  const name = String(track.filename || track.device_rel_path || "");
  const ext = ((name.match(/\.([A-Za-z0-9]+)$/) || [])[1] || String(track.ext || "")).toLowerCase();
  if (ext === "m4a") return L("player.error_format_alac");
  return L("player.error_format", { ext: ext ? "." + ext : "" });
}

function doPlay(normalized, token, retryCount = 0, delayMs = 100) {
  if (!isCurrentAttempt(normalized, token)) return;

  const run = () => {
    if (!isCurrentAttempt(normalized, token)) return;

    const mel = getActiveMedia();
    const trace = {
      action: "doPlay",
      track: normalized.key,
      src: mel.currentSrc || mel.src,
      readyState: mel.readyState,
      networkState: mel.networkState,
      visibility: document.visibilityState,
      hasAudioCtx: isAudioCtxReady(),
      time: new Date().toISOString()
    };
    console.debug("[Autoplay Trace] Firing play():", trace);

    const hasStrategy = !!strategyFor(normalized);

    // A fresh facade (session restore, video-mode exit) has never seen either
    applyRate(mel);

    if (hasStrategy && state.videoMode) {
        audioA.pause();
        audioA.src = "";
        if (audioB) {
            audioB.pause();
            audioB.src = "";
        }
    }

    mel.play().then(() => {
      if (!isCurrentAttempt(normalized, token)) return;
      clearPlayRetryTimer();
      if (normalized._restoreAutoplay === true) {
        _restoreRetryCount = 0;
      }
      showBar();
      resumeAudioCtx();
      applyVisualizerWhenReady();

      if (hasStrategy && state.videoMode) {
        const onPlaying = () => {
          mel.removeEventListener("playing", onPlaying);
          if (!isCurrentAttempt(normalized, token)) return;
          setLoading(false);
        };
        mel.addEventListener("playing", onPlaying);
      } else {
        emitPlayOnce(normalized, "doPlay.then");
      }
    }).catch((err) => {
      if (!isCurrentAttempt(normalized, token)) return;
      setLoading(false);

      if (err.name === "NotSupportedError") {
        console.warn("audio.play() unsupported:", err);
        
        const src = mel.currentSrc || mel.src || "";
        // Covers blob object URLs and SW-served cached URLs alike: the cached
        // bytes may hold a codec this device can't play — retry via a fresh
        // resolveLocalSrc (server can transcode), unless it's the same URL.
        if ((src.startsWith("blob:") || normalized.is_cached) && normalized.rel_path && !_blobFallbackKeys.has(normalized.key)) {
            const directSrc = resolveLocalSrc(normalized);
            const directAbs = directSrc ? new URL(directSrc, window.location.origin).href : null;
            if (directAbs && directAbs !== src) {
              console.log("[Player] Cached source failed (likely incompatible codec), falling back to server stream...");
              _blobFallbackKeys.add(normalized.key);
              normalized.is_cached = false;
              normalized.is_browser_cached = false;
              setAudioSrc(directSrc, normalized);
              normalized.src = directSrc;
              doPlay(normalized, token, retryCount, 0);
              return;
            }
        }

        unplayableKeys.add(normalized.key);
        const skipped = autoNext(true);
        if (skipped) return;
        _isSwitchingTrack = false;
      }

      if (err.name === "AbortError" && retryCount < 2) {
        // A user pause rejects the pending play() with AbortError too:
        // togglePlayPause aborted the load controller, so this attempt is over.
        if (state.lastKnownPaused || !_playAbortController || _playAbortController.signal.aborted) {
          _isSwitchingTrack = false;
          return;
        }
        console.warn("audio.play() aborted, retrying:", {
          track: normalized.key,
          retryCount: retryCount + 1,
          ...trace
        });
        setLoading(true);
        clearPlayRetryTimer();
        _playRetryTimer = setTimeout(() => {
          _playRetryTimer = null;
          if (isCurrentAttempt(normalized, token)) doPlay(normalized, token, retryCount + 1);
        }, 250 * (retryCount + 1));
        return;
      }

      if (err.name === "NotAllowedError" || err.name === "AbortError") {
        const src = mel.currentSrc || mel.src || "";
        if (
          err.name === "NotAllowedError" &&
          normalized._restoreAutoplay === true &&
          src.startsWith("blob:") &&
          normalized.rel_path &&
          !_restoreDirectFallbackKeys.has(normalized.key)
        ) {
          const directSrc = resolveLocalSrc(normalized);
          if (directSrc) {
            _restoreDirectFallbackKeys.add(normalized.key);
            normalized.is_cached = false;
            normalized.is_browser_cached = false;
            setAudioSrc(directSrc, normalized);
            normalized.src = directSrc;
            doPlay(normalized, token, retryCount, 0);
            return;
          }
        }
        // Autoplay blocked by the browser (no user activation yet). The element
        // is already loaded and seeked to the restored position (currentTime was
        // set before play()). Resume it IN PLACE on the first user gesture — do
        // NOT route through startPlay/pendingRestart, which reloads from 0 and
        // loses the position.
        if (err.name === "NotAllowedError" && normalized._restoreAutoplay === true) {
          _armRestoreResumeGesture();
        }
        // With BT headphones the Android audio stack needs 1-3s to
        // recover after a reload killed the stream mid-play; retry with backoff.
        // Skipped once the user interacts (gesture paths take over from there).
        if (
          normalized._restoreAutoplay === true &&
          !_hasUserActivation() &&
          _restoreRetryCount < RESTORE_RETRY_DELAYS_MS.length
        ) {
          const retryDelay = RESTORE_RETRY_DELAYS_MS[_restoreRetryCount++];
          clearPlayRetryTimer();
          _playRetryTimer = setTimeout(() => {
            _playRetryTimer = null;
            if (isCurrentAttempt(normalized, token) && !_hasUserActivation()) {
              doPlay(normalized, token, retryCount, 0);
            }
          }, retryDelay);
        }
        console.warn("audio.play() blocked/interrupted:", err.name, {
          hasBeenActive: _hasUserActivation(),
          restoreRetry: _restoreRetryCount,
          ...trace,
        });
        _isSwitchingTrack = false;
        setPlayIcon(true);
        showBar();
        return;
      }

      console.warn("audio.play() failed:", err);
      _isSwitchingTrack = false;
      subEl.textContent = _unsupportedFormatMessage(normalized, err)
        || L("player.error_playback").replace("{msg}", err.message || err.name);
      showBar();
      setPlayIcon(true);
    });
  };
  if (delayMs > 0) setTimeout(run, delayMs);
  else run();
}

// ---------- _startPlay and helpers ----------

// hls.js is ~160 KB: fetched the first time a stream needs it, not at boot.
let _hlsLoading = null;
function loadHls() {
  if (typeof Hls !== "undefined") return Promise.resolve(true);
  if (!_hlsLoading) {
    _hlsLoading = new Promise((resolve) => {
      const s = document.createElement("script");
      s.src = `/static/js/hls.min.js?v=${encodeURIComponent(window.APP_BUILD || "")}`;
      s.onload = () => resolve(true);
      s.onerror = () => { _hlsLoading = null; resolve(false); };
      document.head.appendChild(s);
    });
  }
  return _hlsLoading;
}

function _setupHls(info, normalized, signal, token) {
  if (typeof Hls === "undefined") {
    console.warn("Hls is not defined, falling back to direct stream");
    _setupDirectWithFallback(info, normalized, signal, token);
    return;
  }
  _hlsInstance = new Hls({ maxBufferLength: 30, maxMaxBufferLength: 60 });
  _expectedSrc = "";
  _expectedTrackKey = normalized.key;
  _hlsInstance.loadSource(info.url);
  _hlsInstance.attachMedia(audio);
  try { updateMediaSessionPosition(0); } catch {}
  _hlsInstance.on(Hls.Events.MANIFEST_PARSED, () => {
    if (signal.aborted || !isCurrentAttempt(normalized, token)) return;
    doPlay(normalized, token);
  });
  _hlsInstance.on(Hls.Events.ERROR, (_event, data) => {
    if (signal.aborted || !isCurrentAttempt(normalized, token)) return;
    if (!data.fatal) return;
    console.warn("HLS fatal error:", data);
    if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
      _hlsInstance.startLoad();
    } else {
      destroyHls();
      setLoading(false);
      const skipped = autoNext(true);
      if (!skipped) { _isSwitchingTrack = false; subEl.textContent = L("player.error_hls"); showBar(); }
    }
  });
}

function _setupVideoHls(info, normalized, signal, token) {
  _activeVideoPlayback = info;
  
  if (typeof Hls === "undefined" || !Hls.isSupported()) {
    video.src = info.url;
    _expectedSrc = info.url;
    _expectedTrackKey = normalized.key;
    emitSourceChange("video", _expectedSrc);
    doPlay(normalized, token);
    return;
  }

  _hlsInstance = new Hls({
    maxBufferLength: 300,
    maxMaxBufferLength: 600,
    maxBufferSize: 250 * 1000 * 1000,
    backBufferLength: 60,
    liveSyncDurationCount: 0,
    liveSyncDuration: 0,
    manifestLoadingMaxRetry: 10,
    manifestLoadingRetryDelay: 500,
    levelLoadingMaxRetry: 10,
    levelLoadingRetryDelay: 500,
    fragLoadingMaxRetry: 10,
    fragLoadingRetryDelay: 500
  });
  _expectedSrc = info.url;
  _expectedTrackKey = normalized.key;
  _hlsInstance.loadSource(info.url);
  video.crossOrigin = "anonymous";
  _hlsInstance.attachMedia(video);
  emitSourceChange("video", info.url);
  _hlsInstance.on(Hls.Events.MANIFEST_PARSED, () => {
    if (signal.aborted || !isCurrentAttempt(normalized, token)) return;
    doPlay(normalized, token);
  });
  
  let _networkRetries = 0;
  _hlsInstance.on(Hls.Events.ERROR, (_event, data) => {
    if (signal.aborted || !isCurrentAttempt(normalized, token)) return;
    console.warn("HLS error:", { session_id: info.session_id, ...data });
    if (!data.fatal) return;
    reportPlaybackError(info.session_id, data);
    if (data.type === Hls.ErrorTypes.NETWORK_ERROR && _networkRetries < 3) {
      _networkRetries++;
      _hlsInstance.startLoad();
      return;
    }
    destroyHls();
    setLoading(false);
    _isSwitchingTrack = false;
    subEl.textContent = L("player.error_hls");
    showBar();
  });
}

// The strategy that produced this source knows how to ask about it; the core
// only reports that playback went wrong.
function reportPlaybackError(sessionId, extra = {}) {
  if (!sessionId) return;
  strategyFor(state.currentTrack)?.onError?.({ session_id: sessionId, ...extra });
}

function _setupDirectWithFallback(info, normalized, signal, token, options = {}) {
  if (signal.aborted || !isCurrentAttempt(normalized, token)) return;

  if (_facade()) {
    _setupNativePlayback(info, normalized, signal, token, options);
    return;
  }

  const mel = swapAudioElements(normalized);

  // The outgoing element (now standby) still holds the previous track's src;
  // paused or not, the browser keeps buffering it and competes with the new
  // track for the ~6-socket pool on narrow links — unload it now. Blob srcs
  // carry no network cost and their revocation is owned elsewhere.
  const prev = getStandbyAudio();
  if (prev !== mel && prev.src && !prev.src.startsWith("blob:")) {
    if (!prev.paused) prev.pause();
    prev.removeAttribute("src");
    prev.load();
  }

  // el.src reads back absolute while info.url is usually relative, so a raw
  // compare never matched and the standby's prefetched bytes were thrown away
  // and re-downloaded every seam. Re-assigning an identical src restarts the
  // fetch too — assign only on a real change.
  let targetSrc = info.url;
  try { targetSrc = new URL(info.url, window.location.origin).href; } catch {}
  if (mel.src && mel.src !== targetSrc) {
    mel.pause();
    mel.removeAttribute("src");
    mel.load();
  }

  _expectedSrc = targetSrc;
  _expectedTrackKey = normalized.key;
  if (mel.src !== targetSrc) mel.src = info.url;
  else if (mel.error) mel.load();
  normalized.src = info.url;

  // Restore hands the server start= AND asks for a seek to the same second:
  // the stream already begins there, so only the remainder is seeked here and
  // the page clock tracks the gap through mediaTimeOffset.
  let startFromUrl = _startSecondsFromUrl(info.url);
  state.mediaTimeOffset = startFromUrl;

  const restoreSeekSeconds = options.restoreStart === true
    && Number.isFinite(state.pendingSeekSeconds)
    && state.pendingSeekKey === normalized.key
    ? state.pendingSeekSeconds
    : null;
  const localRestoreSeconds = () => restoreSeekSeconds === null
    ? null
    : Math.max(0, restoreSeekSeconds - startFromUrl);
  let restoreSeekStarted = false;
  const playAfterRestoreSeek = () => {
    if (restoreSeekStarted || signal.aborted || !isCurrentAttempt(normalized, token)) return;
    restoreSeekStarted = true;
    if (_restoreSeekOwner === mel) _restoreSeekOwner = null;
    const d = getDur();
    const target = d > 0 ? Math.min(restoreSeekSeconds, Math.max(0, d - 0.25)) : restoreSeekSeconds;
    try {
      mel.currentTime = Math.max(0, target - startFromUrl);
    } catch {}
    // play() before the seek lands makes Chrome render from 0:00 and then cut to the target.
    if (!mel.seeking) { doPlay(normalized, token, 0, 0); return; }
    let started = false;
    const start = () => {
      if (started) return;
      started = true;
      mel.removeEventListener("seeked", start);
      clearTimeout(timer);
      if (!signal.aborted && isCurrentAttempt(normalized, token)) doPlay(normalized, token, 0, 0);
    };
    const timer = setTimeout(start, 1000);
    mel.addEventListener("seeked", start, { once: true });
  };
  const beginDirectPlayback = () => {
    const pending = localRestoreSeconds();
    if (pending !== null && pending > 0) {
      restoreSeekStarted = false;
      _restoreSeekOwner = mel;
      if (mel.readyState >= 1) {
        playAfterRestoreSeek();
      } else {
        mel.addEventListener("loadedmetadata", playAfterRestoreSeek, { once: true });
        mel.load();
      }
    } else {
      doPlay(normalized, token, 0, 0);
    }
  };
  beginDirectPlayback();

  if (normalized.provider !== "local" && !info.url.includes("/api/stream/")) {
    clearFallbackTimer();
    _fallbackTimer = setTimeout(() => {
      _fallbackTimer = null;
      if (!signal.aborted &&
          isCurrentAttempt(normalized, token) &&
          (mel.paused || state.failCount > 0) &&
          btnPlay.classList.contains("is-loading")) {
        console.log("Direct stream too slow, racing to proxy...");
        const proxyUrl = `/api/stream/${encodeURIComponent(normalized.provider)}/${encodeURIComponent(normalized.source_id)}`;
        mel.src = proxyUrl;
        _expectedSrc = _absUrl(proxyUrl);
        // The proxy plays from the top — the start= gap is gone with the old src.
        startFromUrl = 0;
        state.mediaTimeOffset = 0;
        beginDirectPlayback();
      }
    }, 1500);
  }
}

/**
 * Native (Media3) playback: the shell's player produces the sound, the facade
 * stands in for the media element. Both DOM elements are unloaded so nothing
 * competes for the link or the audio focus.
 */
function _setupNativePlayback(info, normalized, signal, token, options = {}) {
  for (const el of [audioA, audioB]) {
    if (!el) continue;
    if (!el.paused) el.pause();
    if (el.src && !el.src.startsWith("blob:")) {
      el.removeAttribute("src");
      el.load();
    }
  }

  // start= restarts the server's ffmpeg at an offset — the workaround for
  // streams the element cannot seek. ExoPlayer seeks by itself, and the server
  // answers 500 for start= on a format it serves as a plain file, so the
  // parameter is dropped here and its value becomes the seek target.
  let url = info.url;
  const startFromUrl = _startSecondsFromUrl(url);
  if (startFromUrl > 0) {
    url = url.replace(/([?&])start=[\d.]+&?/, "$1").replace(/[?&]$/, "");
  }

  const restoreSeekSeconds = options.restoreStart === true
    && Number.isFinite(state.pendingSeekSeconds)
    && state.pendingSeekKey === normalized.key
    ? state.pendingSeekSeconds
    : startFromUrl;

  // The offset lived in the URL, so the page's clock must not add it again.
  state.mediaTimeOffset = 0;

  _expectedSrc = _absUrl(url);
  _expectedTrackKey = normalized.key;
  normalized.src = url;
  const facade = _facade();
  setActiveMedia(facade);
  facade.loadTrack(url, restoreSeekSeconds, true, normalized.key);
  doPlay(normalized, token, 0, 0);
}

async function _fetchStreamInfo(normalized, signal) {
  const CACHE_TTL = 5 * 60 * 1000;
  if (normalized.preloadedInfo && (Date.now() - normalized.preloadedInfo.ts < CACHE_TTL)) {
    if (normalized.preloadedInfo.object_url && normalized.preloadedInfo.url?.startsWith("blob:")) {
      if (Date.now() - normalized.preloadedInfo.ts < 90 * 1000) {
        console.debug(`[Player] Using preloaded Blob for: ${normalized.title}`);
        return normalized.preloadedInfo;
      }
      try { URL.revokeObjectURL(normalized.preloadedInfo.url); } catch {}
      normalized.preloadedInfo = null;
    } else if (normalized.preloadedInfo.url?.startsWith("blob:")) {
      normalized.preloadedInfo = null;
    } else {
      console.debug(`[Player] Using preloaded info for: ${normalized.title}`);
      return normalized.preloadedInfo;
    }
  }
  const playbackSource = Settings.get("sf_playback_source", "local");
  const isTranscoding = Settings.get("sf_transcoding", true) === true;
  let infoUrl = `/api/stream-info/${encodeURIComponent(normalized.provider)}/${encodeURIComponent(normalized.source_id)}?playback_source=${encodeURIComponent(playbackSource)}`;
  if (isTranscoding) infoUrl += "&transcode=1";
  const resp = await fetch(infoUrl, { signal });
  if (!resp.ok) {
    const err = new Error(`HTTP ${resp.status}`);
    err.status = resp.status;
    // 451 carries why the source refuses to serve this track (drm / unavailable).
    if (resp.status === 451) {
      err.reason = await resp.json().then((d) => d?.detail?.reason).catch(() => null);
    }
    throw err;
  }
  return resp.json();
}

function _proxyStreamInfo(normalized) {
  const playbackSource = Settings.get("sf_playback_source", "local");
  const isTranscoding = Settings.get("sf_transcoding", true) === true;
  let url = `/api/stream/${encodeURIComponent(normalized.provider)}/${encodeURIComponent(normalized.source_id)}?playback_source=${encodeURIComponent(playbackSource)}`;
  if (isTranscoding) url += "&transcode=1";
  return {
    url,
    duration: normalized.duration,
    is_cached: false,
  };
}

export async function switchQualitySmooth() {
  const strategy = strategyFor(state.currentTrack);
  if (!state.videoMode || !strategy) return;
  const normalized = state.currentTrack;
  const token = ++_playToken;

  const seekPosition = state.rafT > 0
    ? state.rafT
    : (state.mediaTimeOffset || 0) + (video.currentTime || 0);
  if (seekPosition > 0 && normalized.duration) {
    state.pendingSeekPct = Math.min(0.999, seekPosition / normalized.duration);
    state.pendingSeekKey = normalized.key;
  }

  if (_playAbortController) _playAbortController.abort();
  _playAbortController = new AbortController();
  const signal = _playAbortController.signal;

  // Capture the old session before loading the new one: resolve() replaces it.
  const oldSessionId = strategy.captureSession?.() || null;

  setLoading(true);
  let playback;
  try {
    playback = await strategy.resolve(normalized, signal, seekPosition, { allowHlsStart: true });
  } catch (err) {
    if (signal.aborted || !isCurrentAttempt(normalized, token)) return;
    setLoading(false);
    subEl.textContent = L("player.error_video_load").replace("{msg}", err.message || err.name);
    return;
  }
  if (signal.aborted || !isCurrentAttempt(normalized, token)) return;

  // New stream is ready - switch to it
  if (!video.paused) video.pause();
  if (_hlsInstance) destroyHls();
  _teardownMseSession();
  // Remove the OLD session (not the new one) — the strategy owns its sessions.
  if (oldSessionId) strategy.stopSession?.(oldSessionId);
  if (signal.aborted || !isCurrentAttempt(normalized, token)) return;

  if (playback.duration && !normalized.duration) {
    normalized.duration = playback.duration;
    timeDur.textContent = formatTime(playback.duration);
  }
  const playbackStart = Number(playback.start);
  state.mediaTimeOffset = playback.mode === "hls" && Number.isFinite(playbackStart) ? Math.max(0, playbackStart) : 0;
  if (state.mediaTimeOffset > 0 && normalized.duration) {
    const pct = Math.min(0.999, state.mediaTimeOffset / normalized.duration);
    timeCur.textContent = formatTime(state.mediaTimeOffset);
    _setInstantProgressPct(pct);
    state.rafT = state.mediaTimeOffset;
    state.rafTs = performance.now();
  }
  const qualityLabel = playback.quality?.label;
  if (qualityLabel) subEl.textContent = `${normalized.artist || strategy.label || ""} — ${qualityLabel}`;

  video.volume = audioA.volume;
  video.muted = audioA.muted;
  applyRate(video);
  if (playback.mode === "mse" && _setupVideoMse(playback, normalized, signal, token)) {
    // MSE path engaged
  } else if (playback.mode === "hls") {
    loadHls().then(() => {
      if (signal.aborted || !isCurrentAttempt(normalized, token)) return;
      _setupVideoHls(playback, normalized, signal, token);
    });
  } else {
    video.crossOrigin = "anonymous";
    video.src = playback.url;
    _expectedSrc = playback.url;
    _expectedTrackKey = normalized.key;
    emitSourceChange("video", _expectedSrc);
    if (Number.isFinite(playbackStart) && playbackStart > 0) {
      video.addEventListener("loadedmetadata", () => {
        if (signal.aborted || !isCurrentAttempt(normalized, token)) return;
        try { video.currentTime = playbackStart; } catch {}
      }, { once: true });
    }
    doPlay(normalized, token);
  }
  refreshAudioRouting();
  updateNavButtons();
}

// === OVERLAP: dual-audio management ===

function _revokeStandbyObjectUrl() {
  if (_standbyObjectUrl) {
    try { URL.revokeObjectURL(_standbyObjectUrl); } catch {}
    _standbyObjectUrl = "";
  }
}

function _cancelOverlap() {
  _facade()?.clearNext();
  const sb = getStandbyAudio();
  if (!sb.paused) sb.pause();
  sb.removeAttribute("src");
  sb.load();
  _overlapDone = false;
  _standbyTrackKey = "";
  _standbyPlayPromise = null;
  _revokeStandbyObjectUrl();
}

async function _preloadStandby(nextTrack) {
  if (!nextTrack || state.videoMode) return;
  const facade = _facade();
  if (!facade && usesIosNativePath(getActiveAudio())) return;
  const native = !!facade;
  const sb = native ? null : getStandbyAudio();
  if (_standbyTrackKey === nextTrack.key) return;

  _cancelOverlap();
  _standbyTrackKey = nextTrack.key;
  const preloadToken = _playToken;

  try {
    const info = await resolvePlaybackInfo(nextTrack, {
      autoAdvance: true,
      signal: _playAbortController?.signal,
      isCurrent: () => state.currentTrack?.key === _expectedTrackKey,
      cacheEnabled,
      getCachedTrackUrl,
      resolveCachedAudioInfo,
      resolveDownloadedAudioInfo,
      consumePreloadedBlobInfo,
      resolveLocalSrc,
      fetchStreamInfo: _fetchStreamInfo,
      proxyStreamInfo: _proxyStreamInfo,
    });
    if (!info?.url || _standbyTrackKey !== nextTrack.key) return;
    // startPlay may have swapped the elements during the await: the captured
    // standby can now be the one playing the new track.
    if (preloadToken !== _playToken || (sb && sb !== getStandbyAudio())) {
      _standbyTrackKey = "";
      return;
    }
    // Overlap swap bypasses startPlay — stamp cache-on-listened here too, and the
    // cached flags startPlay would set (the progress bar reads them).
    nextTrack._cacheOnListenUrl = (info.is_cached || info.url.startsWith("blob:")) ? null : info.url;
    nextTrack.is_cached = !!info.is_cached;
    nextTrack.is_browser_cached = !!info.is_cached && info.url.startsWith("blob:");
    if (native) {
      // The native player owns the seam: it prepares this track while the
      // current one plays and joins them inside one AudioTrack. A blob URL is
      // the page's own object and means nothing to the shell, so those tracks
      // fall back to the normal load at the end.
      // The PCM player fetches a blob right away, before anything can revoke it.
      if (facade === pcmFacade || !info.url.startsWith("blob:")) facade.queueNext(info.url, nextTrack.key);
      console.debug("[Native] queued next:", nextTrack.title);
      return;
    }
    _revokeStandbyObjectUrl();
    if (info.url.startsWith("blob:")) _standbyObjectUrl = info.url;
    sb.src = info.url;
    sb.load();
    sb.volume = getActiveAudio().volume;
    applyRate(sb, getActiveAudio().playbackRate);
    console.debug("[Overlap] Standby preloaded:", nextTrack.title);
  } catch (err) {
    // Keep _standbyTrackKey set to this key on failure. Resetting it to "" let
    // the ~4Hz timeupdate trigger (`!_standbyTrackKey`) re-fire _preloadStandby
    // every ~250ms for the track's last 15s — a network/IDB storm that glitches
    // audio (routed through AudioContext) when the next track can't be preloaded
    // offline. A real track switch resets the key (startPlay / _overlapSwap).
    console.debug("[Overlap] Preload failed:", err);
  }
}

/** Key of the track already handed to the standby element or the native player. */
export const standbyKey = () => _standbyTrackKey;

export function refreshStandby() {
  _cancelOverlap();
  const nextTrack = getNextTrackForPreload();
  if (nextTrack) {
    _preloadStandby(nextTrack);
  }
}

function _overlapSwap(nextTrack) {
  if (!nextTrack) return;
  if (state.currentTrack?.key === nextTrack.key) return;

  const oldActive = getActiveAudio();

  swapAudioElements();
  setActiveMedia(getActiveAudio());

  const _oldBlobUrl = _activeAudioObjectUrl;
  setTimeout(() => {
    try {
      if (!oldActive.paused) oldActive.pause();
    } catch {}
    if (_oldBlobUrl) {
      try { URL.revokeObjectURL(_oldBlobUrl); } catch {}
    }
  }, OVERLAP_SECONDS * 1000);

  state.lastKnownPaused = false;
  resetFadeOpacity();
  applyAudioFadeIn();
  setPlayIcon(false);
  startRaf();
  initAudioCtx();
  resumeAudioCtx();
  refreshAudioRouting();
  applyVisualizerWhenReady();

  _overlapDone = false;
  _activeAudioObjectUrl = _standbyObjectUrl;
  _standbyObjectUrl = "";

  state.currentTrack = nextTrack;
  const idx = state.queue.findIndex(t => t.key === nextTrack.key);
  if (idx >= 0) state.queuePos = idx;

  _expectedTrackKey = nextTrack.key;
  _expectedSrc = getActiveAudio().src || "";
  state.preloadedKey = null;
  state.mediaTimeOffset = 0;
  state.rafDur = 0;
  state.rafDisplaySec = -1;
  state.playStartTime = Date.now();
  state.rafT = 0;
  state.rafTs = performance.now();

  updateNowPlaying(nextTrack);
  updateMediaSession(nextTrack);
  updateNavButtons();
  showBar();

  _standbyTrackKey = "";
  const next2 = getNextTrackForPreload();
  if (next2) _preloadStandby(next2);
}

/**
 * The native player moved to the track it had queued. Nothing loaded and
 * nothing stopped, so this only tells the rest of the app what is playing now —
 * the same bookkeeping _overlapSwap does after a dual-element swap.
 */
function _nativeTransition(trackKey) {
  const nextTrack = state.queue.find(t => t && t.key === trackKey);
  if (!nextTrack || state.currentTrack?.key === trackKey) return;
  const oldTrack = state.currentTrack;

  state.lastKnownPaused = false;
  resetFadeOpacity();
  setPlayIcon(false);
  startRaf();
  applyVisualizerWhenReady();

  _overlapDone = false;
  state.currentTrack = nextTrack;
  _playedKey = nextTrack.key;
  const idx = state.queue.findIndex(t => t.key === nextTrack.key);
  if (idx >= 0) state.queuePos = idx;

  _expectedTrackKey = nextTrack.key;
  _expectedSrc = _facade()?.currentSrc || "";
  state.preloadedKey = null;
  state.mediaTimeOffset = 0;
  state.rafDur = 0;
  state.rafDisplaySec = -1;
  state.playStartTime = Date.now();
  state.rafT = 0;
  state.rafTs = performance.now();

  updateNowPlaying(nextTrack);
  updateMediaSession(nextTrack);
  updateNavButtons();
  showBar();

  // startPlay is bypassed, so these are the events the rest of the app waits
  // for: history, cache-on-listened, the queue's own bookkeeping.
  emit("ended", oldTrack);
  emit("play", nextTrack);

  _standbyTrackKey = "";
  const next2 = getNextTrackForPreload();
  if (next2) _preloadStandby(next2);
}

for (const facade of [nativeFacade, pcmFacade]) {
  facade.addEventListener("sf:native-transition", (event) => {
    _nativeTransition(event.trackId);
  });
}

export async function startPlay(normalized, options = {}) {
  tracePlayback("media.startPlay.entry", {
    track: trackRef(normalized),
    options,
    current: trackRef(state.currentTrack),
  });
  _cancelOverlap();
  _earlyNextFor = "";
  const token = ++_playToken;
  restartLoadingClock();
  const isRestoreAutoplay = options.reason === "restore" || options.restoreAutoplay === true;
  const resumeAtPending = isRestoreAutoplay || options.resume === true;
  const _capturedSeekPct = state.pendingSeekPct;
  const _capturedSeekKey = state.pendingSeekKey;
  const _capturedSeekSeconds = Number.isFinite(state.pendingSeekSeconds) ? state.pendingSeekSeconds : null;
  const _allowHlsStart = options.allowHlsStart === true || _qualitySeekSeconds > 0;
  _isSwitchingTrack = true;
  const _curAudio = getActiveAudio();
  const keepPreviousAudioUntilResolved =
    !strategyFor(normalized) &&
    normalized.provider !== "local" &&
    !normalized.rel_path &&
    !options.autoAdvance &&
    !state.videoMode &&
    !_hlsInstance &&
    !_curAudio.paused &&
    !!_curAudio.src;

  if (state.videoMode) {
    if (!video.paused) {
      video.pause();
      await new Promise(r => setTimeout(r, 50));
    }
  } else if (!keepPreviousAudioUntilResolved && !_curAudio.paused && _curAudio.src) {
    applyAudioFadeOut();
    await new Promise(r => setTimeout(r, 100));
    _curAudio.pause();
  }
  if (token !== _playToken) return;

  if (_playAbortController) _playAbortController.abort();
  // Free the socket pool: the previous track's background cache-on-play
  // download must not outlive the switch on a narrow mobile link.
  cancelPreCache();
  clearFallbackTimer();
  clearPlayRetryTimer();
  if (_hlsInstance) destroyHls();
  _teardownMseSession();
  strategyFor(state.currentTrack)?.release?.();
  if (token !== _playToken) return;
  if (state.videoMode) {
    video.pause();
    video.removeAttribute("src");
    video.load();
    emitSourceChange("video", "");
  }
  _activeVideoPlayback = null;

  _expectedSrc = "";
  _expectedTrackKey = "";
  state.mediaTimeOffset = 0;
  _localCacheFallbackKeys.delete(normalized.key);
  _blobFallbackKeys.delete(normalized.key);
  if (!isRestoreAutoplay) _restoreDirectFallbackKeys.delete(normalized.key);
  normalized._restoreAutoplay = isRestoreAutoplay;
  if (
    (state.pendingSeekPct !== null || Number.isFinite(state.pendingSeekSeconds)) &&
    state.pendingSeekKey !== normalized.key
  ) {
    _clearPendingSeekState();
  }

  const strategy = strategyFor(normalized);
  if (strategy) {
    const videoEnabled = strategy.videoEnabled?.() !== false;
    if (videoEnabled) {
      _enterVideoMode();
    } else {
      _exitVideoMode();
    }
    state.pendingRestart = false;
    state.pendingPaused = false;
    state.lastKnownPosition = 0;
    state.currentTrack = normalized;
    stopRaf();
    state.rafDur = 0;
    state.rafDisplaySec = -1;
    const _hasSeek = _capturedSeekPct !== null && _capturedSeekKey === normalized.key;
    updateNowPlaying(normalized, _qualitySeekSeconds > 0 || _hasSeek);
    if (_hasSeek && normalized.duration) {
      const _t = normalized.duration * _capturedSeekPct;
      timeCur.textContent = formatTime(_t);
      _setInstantProgressPct(_capturedSeekPct);
      state.rafT = _t;
      state.rafTs = performance.now();
    }
    updateMediaSession(normalized);
    state.preloadedKey = null;
    _playAbortController = new AbortController();
    const signal = _playAbortController.signal;
    setLoading(true);
    try {
      let startSeconds = 0;
      if (_qualitySeekSeconds > 0) {
        startSeconds = _qualitySeekSeconds;
      } else if (_capturedSeekSeconds !== null && _capturedSeekKey === normalized.key) {
        startSeconds = _capturedSeekSeconds;
      } else {
        const _seekDur = normalized.duration || state.rafDur;
        if (_capturedSeekPct !== null && _capturedSeekKey === normalized.key && _seekDur) {
          startSeconds = Math.max(0, Math.min(_seekDur - 1, _seekDur * _capturedSeekPct));
        }
      }
      _qualitySeekSeconds = 0;
      state.currentTrack = normalized;
      setLoading(true);
      updateNowPlaying(normalized, startSeconds > 0 || _hasSeek);
      const playback = await strategy.resolve(normalized, signal, startSeconds, {
        allowHlsStart: _allowHlsStart,
        forceHls: options.forceHls === true,
      });
      if (signal.aborted || !isCurrentAttempt(normalized, token)) return;
      if (playback.mode === "mse" && startSeconds > 0) {
        playback.start = startSeconds;
      }
      if (playback.duration && !normalized.duration) {
        normalized.duration = playback.duration;
        timeDur.textContent = formatTime(playback.duration);
      }
      const playbackStart = Number(playback.start);
      state.mediaTimeOffset = playback.mode === "hls" && Number.isFinite(playbackStart) ? Math.max(0, playbackStart) : 0;
      if (state.mediaTimeOffset > 0 && normalized.duration) {
        const pct = Math.min(0.999, state.mediaTimeOffset / normalized.duration);
        timeCur.textContent = formatTime(state.mediaTimeOffset);
        timeDur.textContent = formatTime(normalized.duration);
        _setInstantProgressPct(pct);
        state.rafT = state.mediaTimeOffset;
        state.rafTs = performance.now();
      }
      const qualityLabel = playback.quality?.label;
      if (qualityLabel) {
        subEl.textContent = `${normalized.artist || strategy.label || ""} — ${qualityLabel}`;
      }
      video.volume = audioA.volume;
      video.muted = audioA.muted;
      applyRate(video);
      if (!videoEnabled) {
        setAudioSrc(playback.url, normalized);
        const playbackStart = Number(playback.start);
        if (Number.isFinite(playbackStart) && playbackStart > 0) {
          const activeAudio = getActiveAudio();
          activeAudio.addEventListener("loadedmetadata", () => {
            if (signal.aborted || !isCurrentAttempt(normalized, token)) return;
            try { activeAudio.currentTime = playbackStart; } catch {}
          }, { once: true });
        }
        doPlay(normalized, token);
      } else if (playback.mode === "mse" && _setupVideoMse(playback, normalized, signal, token)) {
        // MSE path engaged
      } else if (playback.mode === "hls") {
        await loadHls();
        if (signal.aborted || !isCurrentAttempt(normalized, token)) return;
        _setupVideoHls(playback, normalized, signal, token);
      } else {
        video.crossOrigin = "anonymous";
        video.src = playback.url;
        _expectedSrc = playback.url;
        _expectedTrackKey = normalized.key;
        emitSourceChange("video", _expectedSrc);
        const playbackStart = Number(playback.start);
        if (Number.isFinite(playbackStart) && playbackStart > 0) {
          video.addEventListener("loadedmetadata", () => {
            if (signal.aborted || !isCurrentAttempt(normalized, token)) return;
            try { video.currentTime = playbackStart; } catch {}
          }, { once: true });
        }
        doPlay(normalized, token);
      }
      refreshAudioRouting();
      state.pendingSeekSeconds = null;
    } catch (err) {
      if (signal.aborted || !isCurrentAttempt(normalized, token)) return;
      _isSwitchingTrack = false;
      setLoading(false);
      subEl.textContent = L("player.error_video_load").replace("{msg}", err.message || err.name);
      showBar();
    }
    updateNavButtons();
    return;
  }

  // Audio track - exit video mode if active
  _exitVideoMode();

  if (!isAudioCtxReady()) {
    try { initAudioCtx(); } catch {}
  }
  state.pendingRestart = false;
  state.pendingPaused = false;
  state.lastKnownPosition = 0;
  state.currentTrack = normalized;
  // Keep RAF alive while a visualizer is rendering: killing it here freezes
  // the canvas until the new track fires "play" (visible stutter on manual
  // track selection). Progress writes are gated by isSwitchingTrack().
  if (!state.rafId) stopRaf();
  state.rafDur = 0;
  state.rafDisplaySec = -1;
  const hasPendingSeek = state.pendingSeekPct !== null && state.pendingSeekKey === normalized.key;
  updateNowPlaying(normalized, hasPendingSeek);
  if (hasPendingSeek && normalized.duration) {
    const pct = state.pendingSeekPct;
    timeCur.textContent = formatTime(normalized.duration * pct);
    timeDur.textContent = formatTime(normalized.duration);
    _setInstantProgressPct(pct);
    state.rafDur = normalized.duration;
  }
  updateMediaSession(normalized);
  state.preloadedKey = null;

  _playAbortController = new AbortController();
  const signal = _playAbortController.signal;

  // The source already said this track will not play (protected / not served
  // here). No request changes that, and the auto-advance path would otherwise
  // hand the element bytes it cannot decode and skip on in silence.
  const declaredBlock = normalized.extra?.playback_block;
  if (declaredBlock) {
    setLoading(false);
    subEl.textContent = L(declaredBlock === "drm" ? "player.error_drm" : "player.error_unavailable");
    if (normalized.key) unplayableKeys.add(normalized.key);
    showBar();
    updateNavButtons();
    if (!autoNext(true)) _isSwitchingTrack = false;
    return;
  }

  setLoading(true);
  let info = null;
  if (
    resumeAtPending &&
    normalized?.provider === "local" &&
    Number.isFinite(_capturedSeekSeconds) &&
    _capturedSeekSeconds > 0
  ) {
    normalized._restoreStartSeconds = _capturedSeekSeconds;
  }

  try {
    info = await resolvePlaybackInfo(normalized, {
      autoAdvance: !!options.autoAdvance,
      isRestoreAutoplay,
      signal,
      isCurrent: () => isCurrentAttempt(normalized, token),
      cacheEnabled,
      getCachedTrackUrl,
      resolveCachedAudioInfo,
      resolveDownloadedAudioInfo,
      consumePreloadedBlobInfo,
      resolveLocalSrc,
      fetchStreamInfo: _fetchStreamInfo,
      proxyStreamInfo: _proxyStreamInfo,
    });
    delete normalized._restoreStartSeconds;

    if (signal.aborted || !isCurrentAttempt(normalized, token) || !info) {
      if (info?.url?.startsWith("blob:")) {
        try { URL.revokeObjectURL(info.url); } catch {}
      }
      return;
    }
    console.debug("[PlaybackRoute]", {
      route: info._route || "unknown",
      key: normalized.key,
      provider: normalized.provider,
      source_id: normalized.source_id,
      rel_path: normalized.rel_path || null,
      url: info.url || null,
      is_cached: !!info.is_cached,
    });

    normalized.is_cached = info.is_cached;
    normalized.is_browser_cached = !!info.is_cached && !!info.url?.startsWith("blob:");

    if (info.real_provider) {
      normalized.real_provider = info.real_provider;
      window.dispatchEvent(new CustomEvent("sf:effective_provider", { detail: info.real_provider }));
    }

    if (info.duration && !normalized.duration) {
      normalized.duration = info.duration;
      timeDur.textContent = formatTime(info.duration);
    }
    if (info.object_url && normalized.preloadedInfo === info) {
      normalized.preloadedInfo = null;
    }

    if (keepPreviousAudioUntilResolved && !_curAudio.paused && _curAudio.src) {
      applyAudioFadeOut();
      await new Promise(r => setTimeout(r, 100));
      if (signal.aborted || !isCurrentAttempt(normalized, token)) return;
      _curAudio.pause();
    }

    if (info.is_hls) {
      await loadHls();
      if (signal.aborted || !isCurrentAttempt(normalized, token)) return;
    }
    if (info.is_hls && typeof Hls !== "undefined" && Hls.isSupported()) {
      _setupHls(info, normalized, signal, token);
    } else {
      _setupDirectWithFallback(info, normalized, signal, token, { restoreStart: resumeAtPending });
    }

    // Cache after a completed listen (player:ended → session.js), not during
    // playback: a parallel full-file download starves the live stream on
    // narrow mobile links and delays the first byte of the next track.
    normalized._cacheOnListenUrl = info.is_cached ? null : info.url;
  } catch (err) {
    delete normalized._restoreStartSeconds;
    if (signal.aborted || !isCurrentAttempt(normalized, token)) {
      console.debug("Playback aborted by user");
      return;
    }
    setLoading(false);
    // The folder waits for access again after a reload: keep the track and its place for the play button.
    if (isRestoreAutoplay && normalized.provider === "device") {
      console.warn("[Player] Device file not readable yet:", err.message);
      _isSwitchingTrack = false;
      state.pendingRestart = true;
      state.pendingPaused = true;
      setPlayIcon(true);
      showBar();
      updateNavButtons();
      return;
    }
    // A 404 means the server has no such track at all, and /api/stream answers
    // from the same lookup: the fallback can only produce a second 404 and a
    // codec-shaped message for a problem that has nothing to do with codecs.
    const isGone = err?.status === 404;
    // The source itself refuses this track: /api/stream would resolve the same
    // way and hand the element bytes it cannot decode.
    const isBlocked = err?.status === 451;
    if (normalized.provider !== "local" && !isGone && !isBlocked) {
      console.warn("Resolve failed, trying direct stream fallback:", err);
      const streamUrl = `/api/stream/${encodeURIComponent(normalized.provider)}/${encodeURIComponent(normalized.source_id)}`;
      // The native player owns the sound here; an <audio> playing beside it leaves the UI on zeros.
      if (_facade()) {
        _setupDirectWithFallback({ url: streamUrl }, normalized, signal, token, { restoreStart: resumeAtPending });
        return;
      }
      setAudioSrc(streamUrl, normalized);
      doPlay(normalized, token);
      return;
    }
    _isSwitchingTrack = false;
    if (isBlocked) {
      subEl.textContent = L(err.reason === "drm" ? "player.error_drm" : "player.error_unavailable");
      if (normalized.key) unplayableKeys.add(normalized.key);
    } else if (isGone) {
      const isFile = normalized.provider === "local" || !!normalized.rel_path;
      subEl.textContent = L(isFile ? "player.error_file_missing" : "player.error_track_gone");
      if (normalized.key) unplayableKeys.add(normalized.key);
      if (!isFile) pruneDeadSource(normalized);
    } else if (err instanceof TypeError || err.message.includes("HTTP")) {
      subEl.textContent = L("player.error_server_unavailable");
    } else {
      subEl.textContent = L("player.error_generic").replace("{msg}", err.message);
    }
    showBar();
    updateNavButtons();
    autoNext(true);
  }

  updateNavButtons();
}

// ---------- Audio element events (dual-audio) ----------

function _isActiveEl(el) {
  if (state.videoMode) return el === video;
  // On the native path the facade is the only audio source; the DOM elements
  // are unloaded, so comparing against getActiveAudio() would drop every event.
  const facade = _facade();
  if (facade) return el === facade;
  return el === getActiveAudio();
}

function _onAudioPlay(el) {
  if (!_isActiveEl(el)) return;
  if (_holdBackgroundResume(el)) return;
  _resumeOnVisible = null;
  _isSwitchingTrack = false;
  updatePlaybackIdleState();
  state.playStartTime = Date.now();
  state.pendingPaused = null;
  state.lastKnownPaused = false;
  if (performance.now() - _lastSystemPauseAt > RETRY_BUDGET_RESET_MS) _pauseResumeRetryCount = 0;

  initAudioCtx();
  resumeAudioCtx();
  _restartOutputAfterSystemPause();
  refreshAudioRouting();
  applyVisualizerWhenReady();
  applyAudioFadeIn();

  resetFadeOpacity();
  setPlayIcon(false);
  startRaf();
  requestWakeLock();
  initMediaSessionHandlers();
  if (state.currentTrack) updateMediaSession(state.currentTrack);
  setMediaSessionPlaybackState("playing");
  updateMediaSessionPosition();
  emitPlayOnce(state.currentTrack, "audio.play");
}

function _onAudioPlaying(el) {
  _netRetries.clear();
  _deadLoads = 0;
  if (!_isActiveEl(el)) return;
  _playedKey = state.currentTrack?.key || "";
  emitSourceChange("audio");
  setLoading(false);
  requestWakeLock();
  rafSync();
  if (!state.rafId) startRaf();
  refreshAudioRouting();
}

function _onAudioWaiting(el) {
  if (!_isActiveEl(el)) return;
  setLoading(true);
}

function _onAudioStalled(el) {
  if (!_isActiveEl(el)) return;
}

function _cancelResumeRetry() {
  if (!_restoreResumeRetryTimer) return;
  clearTimeout(_restoreResumeRetryTimer);
  _restoreResumeRetryTimer = null;
}

// Backoff resume after a system (BT/AVRCP/audio-focus) pause. Bounded by
// RESTORE_RETRY_DELAYS_MS; a genuine device disconnect (no BT stack to
// recover onto) simply exhausts the budget and stays paused, same as a real
// user pause.
function _scheduleRestoreResumeRetry(el) {
  if (_restoreResumeRetryTimer) return;
  if (_pauseResumeRetryCount >= RESTORE_RETRY_DELAYS_MS.length) return;
  const delay = RESTORE_RETRY_DELAYS_MS[_pauseResumeRetryCount++];
  const token = _playToken;
  const trackKey = _expectedTrackKey;
  _restoreResumeRetryTimer = setTimeout(() => {
    _restoreResumeRetryTimer = null;
    // A deferred play() revalidates the play generation, never the
    // element alone (a track switch reuses it). And it must never undo a
    // pause the user asked for while the timer was pending.
    if (token !== _playToken || trackKey !== _expectedTrackKey || _isSwitchingTrack) return;
    if (state.lastKnownPaused || _intentionalPauseArmed) return;
    const mel = getActiveMedia();
    if (mel !== el || !mel.src || !mel.paused) return;
    mel.play().catch(() => {});
  }, delay);
}

function _onAudioPause(el) {
  if (!_isActiveEl(el)) return;
  updatePlaybackIdleState();
  state.pendingPaused = null;
  const wasIntentional = _intentionalPauseArmed && (performance.now() - _intentionalPauseArmedAt < 1000);
  _intentionalPauseArmed = false;
  // The user paused the track that was still loading: the switch is over,
  // otherwise the spinner and the "switching" gates below outlive the pause.
  if (wasIntentional) _isSwitchingTrack = false;
  if (el.ended) {
    // The track ran out: the browser sends "pause" right before "ended".
  } else if (!wasIntentional && !_pageUnloading && !_isSwitchingTrack) {
    // System pause = another app took audio focus (call/notification)
    // or a transient OS pause. Unless the user just asked to play, do NOT
    // retry play(): stealing focus back cuts the other app and stutters screen-off
    // playback. Chrome auto-resumes background audio when a transient
    // focus loss ends. Stay paused WITHOUT recording user intent (lastKnownPaused
    // untouched) so restore is unaffected.
    const afterUserPlay = _userPlayIntentAt > 0
      && performance.now() - _userPlayIntentAt < USER_PLAY_INTENT_MS;
    console.warn("[Autoplay Trace] system pause:", {
      visibility: document.visibilityState,
      afterUserPlay,
    });
    _lastSystemPauseAt = _systemPauseStartedAt = performance.now();
    _systemPauseMinMs = afterUserPlay ? OUTPUT_RESTART_AFTER_HANDOVER_MS : 0;
    // The user just asked for playback, so the focus is ours to claim: retry
    // on the bounded budget; BT handover is 1-3s.
    if (afterUserPlay) _scheduleRestoreResumeRetry(el);
  } else if (!_pageUnloading && document.visibilityState !== "hidden") {
    state.lastKnownPaused = true;
  }
  rafSync();
  // Pause during a track switch is not a user pause: fading the canvas out
  // here makes the visualizer dip/blink right before the next track starts.
  if (!_isSwitchingTrack) beginPauseFade();
  scheduleAudioCtxIdleSuspend();
  if (!_isSwitchingTrack) setLoading(false);
  setPlayIcon(true);
  releaseWakeLock();
  setMediaSessionPlaybackState("paused");
  emit("pause", state.currentTrack);
}

function _onAudioEnded(el) {
  if (!_isActiveEl(el)) return;

  const sb = getStandbyAudio();
  const nextTrack = _standbyTrackKey ? state.queue.find(t => t.key === _standbyTrackKey) : null;
  if (nextTrack && _standbyPlayPromise) {
    // Don't trust sb.paused here (see _standbyPlayPromise comment above) —
    // wait for the same promise _onAudioTimeupdate is already watching, so
    // there is one real outcome instead of an optimistic swap that might get
    // silently undone if the standby never actually starts.
    const oldTrack = state.currentTrack;
    const overlapToken = _playToken;
    _standbyPlayPromise.then(() => {
      if (overlapToken !== _playToken) return;
      if (state.currentTrack?.key === nextTrack.key) return;
      resumeAudioCtx();
      _overlapSwap(nextTrack);
      refreshAudioRouting();
      emit("ended", oldTrack);
      emit("play", nextTrack);
    }).catch(() => {
      // Standby never actually started (network/audio-focus glitch) — fall
      // back to a normal reload. Do NOT touch _standbyTrackKey/_overlapDone
      // here: that breaks the next track's precache/blob URL.
      const skipped = autoNext(false);
      if (!skipped) releaseWakeLock();
    });
    return;
  }

  updatePlaybackIdleState();
  stopRaf();
  setPlayIcon(true);
  stopActiveVisualizer();
  clearVisualizerCanvasActive();
  scheduleAudioCtxIdleSuspend();
  emit("ended", state.currentTrack);

  if (Date.now() - state.playStartTime < 1000) {
    console.warn("Stream ended suspiciously fast (<1s).");
    if (state.currentTrack) unplayableKeys.add(state.currentTrack.key);
    const skipped = autoNext(true);
    if (!skipped) releaseWakeLock();
  } else {
    if (!sb.paused) sb.pause();
    const skipped = autoNext(false);
    if (!skipped) releaseWakeLock();
  }
}

// A restore seek already in flight or landed must not be redone from the percentage.
function _pendingSeekLanded(el, d) {
  return el === _restoreSeekOwner || el.seeking || Math.abs((el.currentTime || 0) - d * state.pendingSeekPct) < 0.5;
}

function _onAudioLoadedmetadata(el) {
  // Playback events must not populate IndexedDB: that creates a second fetch
  // beside the media element request. Cache writes stay in explicit warmup flows.
  if (!_isActiveEl(el)) return;
 
  emitSourceChange("audio");
  const d = getDur();
  if (d > 0) {
    timeDur.textContent = formatTime(d);
    state.rafDur = d;
  }
  if (state.pendingSeekPct !== null && state.pendingSeekKey === state.currentTrack?.key && d > 0
      && !_pendingSeekLanded(el, d)) {
    el.currentTime = d * state.pendingSeekPct;
  }
}

function _onAudioDurationchange(el) {
  if (!_isActiveEl(el)) return;
  if (isFinite(el.duration) && el.duration > 0 && Math.abs(el.duration - _durLastSeen) > 0.5) {
    _durLastSeen = el.duration;
    _durGrewAt = performance.now();
  }
  const d = getDur();
  if (d > 0) {
    timeDur.textContent = formatTime(d);
    state.rafDur = d;
    updateMediaSessionPosition();
  }
  if (state.pendingSeekPct !== null && state.pendingSeekKey === state.currentTrack?.key && d > 0
      && !_pendingSeekLanded(el, d)) {
    el.currentTime = d * state.pendingSeekPct;
  }
}

function _onAudioTimeupdate(el) {
  if (!_isActiveEl(el)) return;
  if (el.currentTime > 0) state.lastKnownPosition = (state.mediaTimeOffset || 0) + el.currentTime;
  rafSync();
  if (!state.rafId && !el.paused) startRaf();

  if (el.currentTime > 5 && state.failCount > 0) {
    state.failCount = 0;
  }

  const dur = getDur();
  // The outgoing track keeps ticking through the switch fade; it must not
  // re-arm preloads for a queue position that has already moved on.
  // The windowed engine prepares only the start of the next track, so it can do it
  // early: a skip to it then plays at once.
  if (!_isSwitchingTrack && !_standbyTrackKey && el === pcmFacade && el.currentTime > EARLY_NEXT_S
      && _earlyNextFor !== state.currentTrack?.key) {
    _earlyNextFor = state.currentTrack?.key || "";
    const next = getNextTrackForPreload();
    if (next?.provider === "local") _preloadStandby(next);
  }

  if (!_isSwitchingTrack && dur > 20 && el.currentTime >= dur - 15 && !_standbyTrackKey) {
    const next = getNextTrackForPreload();
    if (next) _preloadStandby(next);
  }

  if (!_isSwitchingTrack && !state.preloading && !state.preloadedKey) {
    if (dur > 30 && el.currentTime >= dur - 25) {
      const next = getNextTrackForPreload();
      if (next) preloadNext(next);
    }
  }

  if (!_overlapDone && dur && el.currentTime >= dur - OVERLAP_SECONDS && _isDurTrusted(dur)) {
    const sb = getStandbyAudio();
    const nextTrack = _standbyTrackKey ? state.queue.find(t => t.key === _standbyTrackKey) : null;
    if (nextTrack && sb.src) {
      _overlapDone = true;
      const overlapToken = _playToken;
      const playPromise = sb.play();
      _standbyPlayPromise = playPromise;
      playPromise.then(() => {
        if (_standbyPlayPromise === playPromise) _standbyPlayPromise = null;
        // A manual next (shuffle picks a different random track) or any startPlay
        // bumped _playToken and cancelled the overlap — a stale swap here would put
        // the standby track's metadata over whatever startPlay is now loading.
        if (overlapToken !== _playToken) return;
        if (state.currentTrack?.key === nextTrack.key) return;
        resumeAudioCtx();
        const oldTrack = state.currentTrack;
        _overlapSwap(nextTrack);
        emit("ended", oldTrack);
        emit("play", nextTrack);
      }).catch(() => {
        if (_standbyPlayPromise === playPromise) _standbyPlayPromise = null;
      });
      console.debug("[Overlap] Standby started and swapped:", nextTrack.title);
    }
  }

  syncMediaSessionPositionIfDrifted();
}

function _onAudioSeeked(el) {
  if (!_isActiveEl(el)) return;
  restoreAfterSeek();
  const now = performance.now();
  state.rafT = (state.mediaTimeOffset || 0) + (el.currentTime || 0);
  state.rafTs = now;
  _clearPendingSeekState();
  rafSync();
  updateMediaSessionPosition();
  state.preloadedKey = null;
}

const _goneProbed = new Set();

/**
 * The auto-advance path hands the element /api/stream directly (no resolve, so
 * the seam between tracks does not wait), which means a track the server does
 * not know arrives here as MEDIA_ELEMENT_ERROR: Format error. Ask the server
 * once whether the track exists at all; if it does not, say so and take the
 * rest of its dead source out of the queue.
 */
async function _probeTrackGone(track) {
  if (!track?.provider || !track?.source_id) return;
  try {
    const resp = await fetch(
      `/api/stream/${encodeURIComponent(track.provider)}/${encodeURIComponent(track.source_id)}`,
      { method: "HEAD" }
    );
    // 451: the source refuses this one (protected / not served here). The track
    // exists, so its source stays in the queue — only this row is dropped.
    if (resp.status === 451) {
      unplayableKeys.add(track.key);
      if (!state.currentTrack || state.currentTrack.key === track.key) {
        subEl.textContent = L("player.error_unavailable");
        showBar();
      }
      return;
    }
    if (resp.status !== 404) return;
  } catch {
    return; // a network failure is not an answer about the track
  }
  unplayableKeys.add(track.key);
  pruneDeadSource(track);
  if (!state.currentTrack || state.currentTrack.key === track.key) {
    subEl.textContent = L("player.error_track_gone");
    showBar();
  }
}

function _onAudioError(el) {
  if (!_isActiveEl(el)) return;
  emitSourceChange("audio");
  stopRaf();
  const err = el.error;
  if (!err) return;

  if (_expectedTrackKey && state.currentTrack?.key !== _expectedTrackKey) return;
  if (_expectedSrc && _absUrl(el.src) !== _absUrl(_expectedSrc)) return;
  if (err.code === 4 && (!el.src || el.src === window.location.href)) return;
  // Stale error from old stream while switching — don't remove the loading indicator
  if (_isSwitchingTrack && !_expectedSrc) return;

  setLoading(false);
  console.warn("audio error", err.code, err.message || "");

  if (err.code === 3 || err.code === 4) {
    const ct = state.currentTrack;
    // A device file's object URL can go stale (revoked by the URL ring, the file
    // replaced on disk): read the file again, never ask a server that has none.
    if (ct?.provider === "device" && ct.device_id && el.src?.startsWith("blob:")) {
      const last = _deviceRereadAt.get(ct.key) || 0;
      if (Date.now() - last > DEVICE_REREAD_MS) {
        _deviceRereadAt.set(ct.key, Date.now());
        const at = _positionToResume(ct, el.currentTime);
        setLoading(true);
        import("../modules/local-fs/playback.js").then(async (m) => {
          m.forgetUrl(ct.device_id);
          const info = await m.resolveDeviceAudioInfo(ct);
          if (!info || state.currentTrack?.key !== ct.key) { setLoading(false); return; }
          console.log("[Player] Device file re-read:", ct.title);
          setAudioSrc(info.url, ct);
          try { el.currentTime = at; } catch {}
          doPlay(ct, _playToken);
        }).catch(() => setLoading(false));
        return;
      }
    }
    // Blob URL ran out of memory (ERR_BLOB_OUT_OF_MEMORY) — revoke and retry via stream
    if (ct && el.src?.startsWith("blob:") && !_blobFallbackKeys.has(ct.key)) {
      _blobFallbackKeys.add(ct.key);
      try { URL.revokeObjectURL(el.src); } catch {}
      import("../modules/browser-track-cache.js").then(m => {
        m.remove(ct.key).catch(() => {});
        if (ct.rel_path) m.remove(`local:${ct.rel_path}`).catch(() => {});
        if (ct.cache_key) m.remove(ct.cache_key).catch(() => {});
      }).catch(() => {});
      const fallbackSrc = ct.provider === "local"
        ? resolveLocalSrc(ct)
        : `/api/stream/${encodeURIComponent(ct.provider)}/${encodeURIComponent(ct.source_id)}`;
      if (fallbackSrc) {
        console.log("[Player] Blob failed, falling back to stream:", ct.title);
        setLoading(true);
        setAudioSrc(fallbackSrc, ct);
        doPlay(ct, _playToken);
        return;
      }
    }
    if (ct && cacheEnabled() && el.src && !el.src.startsWith("blob:") && !_localCacheFallbackKeys.has(ct.key)) {
      _localCacheFallbackKeys.add(ct.key);
      setLoading(true);
      getCachedTrackUrl(ct).then((cachedUrl) => {
        if (!cachedUrl || state.currentTrack?.key !== ct.key) { setLoading(false); return; }
        console.log("[Player] Network failed, falling back to browser cache:", ct.title);
        const currentTime = el.currentTime;
        setAudioSrc(cachedUrl, ct);
        el.currentTime = currentTime;
        doPlay(ct, _playToken);
      }).catch(() => { setLoading(false); });
      return;
    }
    if (ct && ct.provider !== "local" && el.src && !el.src.includes("/api/stream/")) {
      console.log("Stream failed, falling back to proxy...");
      setAudioSrc(`/api/stream/${encodeURIComponent(ct.provider)}/${encodeURIComponent(ct.source_id)}`, ct);
      doPlay(ct, _playToken);
      return;
    }
  }

  const dying = state.currentTrack;
  if (dying && el.src && el.src.includes("/api/stream/") && !_goneProbed.has(dying.key)) {
    _goneProbed.add(dying.key);
    _probeTrackGone(dying);
  }

  if (err.code >= 3) {
    if (state.currentTrack) unplayableKeys.add(state.currentTrack.key);
    const skipped = autoNext(true);
    if (!skipped) { subEl.textContent = L("player.error_failed_to_play"); showBar(); }
    return;
  }
  subEl.textContent = L("player.error_stream");
  showBar();
  _retryAfterNetworkError();
}

// A dropped link heals itself: two quiet retries, then the button does it.
function _retryAfterNetworkError() {
  const t = state.currentTrack;
  if (!t) return;
  const n = _netRetries.get(t.key) || 0;
  if (n >= NET_RETRY_MS.length) return;
  _netRetries.set(t.key, n + 1);
  const token = _playToken;
  setTimeout(() => {
    if (token !== _playToken || state.currentTrack?.key !== t.key) return;
    if (_intentionalPauseArmed) return;
    _restartCurrent();
  }, NET_RETRY_MS[n]);
}

// Register event listeners on both audio elements and the native facade,
// which speaks the same event language over the shell's Media3 player.
[audioA, audioB, nativeFacade, pcmFacade].forEach(el => {
  el.addEventListener("play",            () => _onAudioPlay(el));
  el.addEventListener("playing",         () => _onAudioPlaying(el));
  el.addEventListener("waiting",         () => _onAudioWaiting(el));
  el.addEventListener("stalled",         () => _onAudioStalled(el));
  el.addEventListener("pause",           () => _onAudioPause(el));
  el.addEventListener("ended",           () => _onAudioEnded(el));
  el.addEventListener("loadedmetadata",  () => _onAudioLoadedmetadata(el));
  el.addEventListener("durationchange",  () => _onAudioDurationchange(el));
  el.addEventListener("timeupdate",      () => _onAudioTimeupdate(el));
  el.addEventListener("seeked",          () => _onAudioSeeked(el));
  el.addEventListener("error",           () => _onAudioError(el));
  el.addEventListener("loadstart",       () => _setAudioFetchBusy(el, true));
  el.addEventListener("canplaythrough",  () => _setAudioFetchBusy(el, false));
  el.addEventListener("playing",         () => _setCoverHold(false));
  el.addEventListener("ended",           () => _setAudioFetchBusy(el, false));
  el.addEventListener("error",           () => _setAudioFetchBusy(el, false));
});

// A load with no data for this long is dead; each dead load of a track waits longer.
const LOAD_QUIET_MS = [5000, 10000, 20000, 40000];
let _deadLoads = 0;
let _deadLoadKey = "";

function _loadQuietMs() {
  const n = _deadLoadKey === state.currentTrack?.key ? _deadLoads : 0;
  return LOAD_QUIET_MS[Math.min(n, LOAD_QUIET_MS.length - 1)];
}

// The playing element of a network track that the listener is waiting on.
function _loadNeedsData(el) {
  if (state.videoMode || !state.currentTrack || getActiveMedia() !== el) return false;
  if (el.error || el.ended || el.readyState >= 3 || _intentionalPauseArmed) return false;
  const src = el.currentSrc || el.src || "";
  if (!/^https?:/.test(src) || isCacheServedUrl(src)) return false;
  return !el.paused || loadingForMs() > 0;
}

function _onLoadDead(el) {
  const t = state.currentTrack;
  if (!t) return;
  if (_deadLoadKey !== t.key) { _deadLoadKey = t.key; _deadLoads = 0; }
  console.warn(`[Player] no data for ${_loadQuietMs() / 1000} s, loading again`);
  _deadLoads += 1;
  // Past its first "playing" the element's clock is this track's own position.
  _restartCurrent(_playedKey === t.key ? el.currentTime : 0);
}

[audioA, audioB].forEach(el => watchLoad(el, {
  needsData: _loadNeedsData,
  quietMs: _loadQuietMs,
  onDead: _onLoadDead,
}));

function _setAudioFetchBusy(el, busy) {
  if (busy && (!_isActiveEl(el) || !el.src || el.src.startsWith("blob:"))) return;
  import("../modules/storage-sync.js").then(m => m.setAudioFetchBusy(busy)).catch(() => {});
  _setCoverHold(busy);
}

// Artwork yields to the track being fetched: a chart page queues a hundred
// cover requests and the audio must not wait behind them.
function _setCoverHold(on) {
  import("../modules/browser-image-cache.js").then(m => m.setCoverHold(on)).catch(() => {});
}

btnPlay?.addEventListener("click", _onPlayButtonClick);
btnVideoFullscreen?.addEventListener("click", toggleVideoFullscreen);
document.addEventListener("fullscreenchange", _updateVideoFullscreenButton);
document.addEventListener("webkitfullscreenchange", _updateVideoFullscreenButton);
video.addEventListener("webkitbeginfullscreen", _updateVideoFullscreenButton);
video.addEventListener("webkitendfullscreen", _updateVideoFullscreenButton);

async function _applyFullscreenSettings() {
  if (!_isFullscreen()) return;
  const keepStatusBar = Settings.get("sf_mobile_keep_statusbar", false) === true;
  const keepNav = Settings.get("sf_mobile_keep_navigation", false) === true;
  
  if (keepStatusBar) {
    if (!state.fakeFullscreen) {
      state.fakeFullscreen = true;
      if (document.fullscreenElement) {
        if (document.exitFullscreen) {
          await document.exitFullscreen().catch(() => {});
        } else if (document.webkitExitFullscreen) {
          document.webkitExitFullscreen();
        }
      }
      _updateVideoFullscreenButton();
    }
  } else {
    if (state.fakeFullscreen) {
      state.fakeFullscreen = false;
      if (document.fullscreenEnabled) {
        if (keepNav) {
          await document.documentElement.requestFullscreen({ navigationUI: "show" }).catch(() => {});
        } else {
          await document.documentElement.requestFullscreen().catch(() => {});
        }
      } else if (document.documentElement.webkitRequestFullscreen) {
        document.documentElement.webkitRequestFullscreen();
      }
      _updateVideoFullscreenButton();
    } else {
      if (document.fullscreenEnabled && document.fullscreenElement) {
        if (keepNav) {
          await document.documentElement.requestFullscreen({ navigationUI: "show" }).catch(() => {});
        } else {
          await document.documentElement.requestFullscreen().catch(() => {});
        }
      }
    }
  }
}

window.addEventListener("sf:mobile_keep_navigation_change", _applyFullscreenSettings);
window.addEventListener("sf:mobile_keep_statusbar_change", _applyFullscreenSettings);
// Fires after storage-sync's own lock() — re-lifts it if fullscreen video is active
window.addEventListener("sf:lock_orientation_change", _syncOrientationLock);
// Handed to every playback strategy, now and whenever one registers later.
setPlaybackHooks({
  getCurrentTrack: () => state.currentTrack,
  rememberPosition: rememberVideoPositionForRestart,
  restartCurrent: () => {
    if (strategyFor(state.currentTrack)) startPlay(state.currentTrack);
  },
  restartKeepingPosition: _restartKeepingPosition,
  switchQuality: switchQualitySmooth,
});

["pointermove", "pointerdown", "wheel", "keydown", "touchstart", "touchmove"].forEach((eventName) => {
  window.addEventListener(eventName, _handleVideoActivity, { passive: true });
});

document.addEventListener("click", (e) => {
  if (_swallowClickUntil && performance.now() < _swallowClickUntil) {
    _swallowClickUntil = 0;
    // Only the track list needs the swallow (accidental playTrack) —
    // topbar/player-bar ARE the wake target; eating that click there means the tap
    // that reveals them can never also press them, stranding the user in fullscreen.
    if (!e.target.closest(".main")) return;
    e.preventDefault();
    e.stopImmediatePropagation();
  }
}, true);

const _playerBarForVideoFocus = document.getElementById("playerBar");
if (_playerBarForVideoFocus) {
  let _lastExpandedState = _isPlayerExpanded();
  new MutationObserver(() => {
    const isExpanded = _isPlayerExpanded();
    if (isExpanded === _lastExpandedState) return;
    _lastExpandedState = isExpanded;
    _syncFullscreenVideoUiMode();
    if (isExpanded) {
      _setVideoFocused(false);
      _clearVideoFocusTimer();
    } else {
      _handleVideoActivity();
    }
  }).observe(_playerBarForVideoFocus, { attributes: true, attributeFilter: ["class"] });
}

// ---------- Video element events ----------

video.addEventListener("play", () => {
  if (!state.videoMode) return;
  _isSwitchingTrack = false;
  updatePlaybackIdleState();
  state.playStartTime = Date.now();
  state.lastKnownPaused = false;
  if (performance.now() - _lastSystemPauseAt > RETRY_BUDGET_RESET_MS) _pauseResumeRetryCount = 0;

  initAudioCtx();
  resumeAudioCtx();
  _restartOutputAfterSystemPause();
  refreshAudioRouting();
  applyVisualizerWhenReady();
  applyAudioFadeIn();

  setPlayIcon(false);
  startRaf();
  requestWakeLock();
  setMediaSessionPlaybackState("playing");
  updateMediaSessionPosition();
  emit("play", state.currentTrack);
});

video.addEventListener("playing", () => {
  if (!state.videoMode) return;
  emitSourceChange("video");
  _setVideoFocused(true);
  _scheduleVideoFocus();
  _syncVideoPlaybackUi();
  requestWakeLock();
  rafSync();
  if (!state.rafId) startRaf();
  setLoading(false);
});

video.addEventListener("canplay", () => {
  _syncVideoPlaybackUi();
});

video.addEventListener("waiting", () => {
  if (!state.videoMode) return;
  _setVideoFocused(false);
  _clearVideoFocusTimer();
  stopRaf();
  setLoading(true);
  const sessionId = _activeVideoPlayback?.session_id;
  setTimeout(() => {
    if (state.videoMode && !video.paused && video.readyState < 3 && _activeVideoPlayback?.session_id === sessionId) {
      reportPlaybackError(sessionId);
    }
  }, 4000);
});

video.addEventListener("pause", () => {
  if (!state.videoMode) return;
  _setVideoFocused(false);
  _clearVideoFocusTimer();
  updatePlaybackIdleState();
  const wasIntentional = _intentionalPauseArmed && (performance.now() - _intentionalPauseArmedAt < 1000);
  _intentionalPauseArmed = false;
  if (!wasIntentional && !_pageUnloading && !_isSwitchingTrack && document.visibilityState === "hidden") {
    // Android Chrome pauses a backgrounded <video> (screen off / app minimized)
    // — not a user pause; resume so audio keeps playing.
    _lastSystemPauseAt = performance.now();
    _scheduleRestoreResumeRetry(video);
  } else if (!_pageUnloading && document.visibilityState !== "hidden") {
    state.lastKnownPaused = true;
  }
  rafSync();
  stopRaf();
  scheduleAudioCtxIdleSuspend();
  setLoading(false);
  setPlayIcon(true);
  releaseWakeLock();
  setMediaSessionPlaybackState("paused");
  emit("pause", state.currentTrack);
});

video.addEventListener("ended", () => {
  if (!state.videoMode) return;
  _setVideoFocused(false);
  _clearVideoFocusTimer();
  updatePlaybackIdleState();
  stopRaf();
  scheduleAudioCtxIdleSuspend();
  setPlayIcon(true);
  emit("ended", state.currentTrack);
  const skipped = autoNext(false);
  if (!skipped) releaseWakeLock();
});

video.addEventListener("loadedmetadata", () => {
  if (!state.videoMode) return;
  emitSourceChange("video");
  const d = getDur();
  if (d > 0) {
    timeDur.textContent = formatTime(d);
    state.rafDur = d;
  }
  if (state.pendingSeekPct !== null && state.pendingSeekKey === state.currentTrack?.key && d > 0) {
    if (state.mediaTimeOffset > 0) {
      state.rafT = state.mediaTimeOffset;
      state.rafTs = performance.now();
    } else {
      video.currentTime = d * state.pendingSeekPct;
    }
  }
});

video.addEventListener("durationchange", () => {
  if (!state.videoMode) return;
  const d = getDur();
  if (d > 0) {
    timeDur.textContent = formatTime(d);
    state.rafDur = d;
    updateMediaSessionPosition();
  }
});

video.addEventListener("timeupdate", () => {
  if (!state.videoMode) return;
  _syncVideoPlaybackUi();
  const absoluteTime = (state.mediaTimeOffset || 0) + (video.currentTime || 0);
  if (absoluteTime > 0) state.lastKnownPosition = absoluteTime;
  rafSync();
  if (!state.rafId && !video.paused) startRaf();
  if (absoluteTime > 5 && state.failCount > 0) state.failCount = 0;
  if (!state.preloading && !state.preloadedKey) {
    const dur = getDur();
    if (dur > 30 && absoluteTime >= dur - 25) {
      const next = getNextTrackForPreload();
      if (next) preloadNext(next);
    }
  }

  syncMediaSessionPositionIfDrifted();
});

video.addEventListener("seeked", () => {
  if (!state.videoMode) return;
  restoreAfterSeek();
  const now = performance.now();
  state.rafT = (state.mediaTimeOffset || 0) + (video.currentTime || 0);
  state.rafTs = now;
  _clearPendingSeekState();
  rafSync();
  updateMediaSessionPosition();
  state.preloadedKey = null;
  setLoading(false);
});

video.addEventListener("error", () => {
  if (!state.videoMode) return;
  emitSourceChange("video");
  stopRaf();
  setLoading(false);
  const err = video.error;
  if (!err) return;
  if (_expectedTrackKey && state.currentTrack?.key !== _expectedTrackKey) return;
  if (err.code === 4 && (!video.src || video.src === window.location.href)) return;
  // HLS.js manages its own error recovery — don't compete with it
  if (_hlsInstance) {
    console.warn("video error (HLS active, delegating):", err.code, err.message || "");
    return;
  }
  // MSE active → fall back to HLS rather than skipping the track
  if (isMseActive() && strategyFor(state.currentTrack)) {
    console.warn("video error (MSE active, falling back to HLS):", err.code, err.message || "");
    _retryAsHls(state.currentTrack, _playToken);
    return;
  }
  // Already mid-fallback: ignore residual error events from the dying MSE element.
  if (_mseFallbackInProgress) {
    console.warn("video error (during MSE→HLS fallback, ignoring):", err.code);
    return;
  }
  console.warn("video error", err.code, err.message || "");
  if (err.code >= 3) {
    if (state.currentTrack) unplayableKeys.add(state.currentTrack.key);
    const skipped = autoNext(true);
    if (!skipped) {
      subEl.textContent = L("player.error_failed_to_play_video");
      showBar();
    }
    return;
  }
  subEl.textContent = L("player.error_video");
  showBar();
});

// Exports for session.js to allow trigger play during session restore



