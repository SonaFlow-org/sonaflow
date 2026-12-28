// Player UI layer: DOM references and rendering functions.
// All getElementById live only here - other modules import references from here.

import {
  state,
  emit,
  formatTime,
  getDownloadKey,
  ICON_PLAY,
  ICON_PAUSE,
  tracePlayback,
  trackRef,
  queueGapAt,
} from "./state.js";
import { libState } from "../modules/state.js";
import { setCachedImage } from "../modules/browser-image-cache.js";
import { L } from "../modules/i18n.js";
import { Settings } from "../modules/storage-sync.js";
import { uiZoom } from "../modules/ui-utils.js";
import { strategyFor } from "./playback-strategies.js";
import { onProgress as waveformProgress } from "./waveform.js";
import { updateProgressMotion, setProgressMotionTargets, setProgressHandleShown, freezeProgressMotion } from "./progress-motion.js";

export const audioA = document.getElementById("audio");
export const audioB = document.getElementById("audioB");
export const audio = audioA;
export const video = document.getElementById("videoPlayer");

let _activeAudio = audioA;
let _standbyAudio = audioB;
let _activeMedia = audioA;
export function getActiveMedia() { return _activeMedia; }
export function setActiveMedia(el) { _activeMedia = el; }
export function getActiveAudio() { return _activeAudio; }
export function getStandbyAudio() { return _standbyAudio; }
export function swapAudioElements() {
  const tmp = _activeAudio;
  _activeAudio = _standbyAudio;
  _standbyAudio = tmp;
  if (_activeMedia === tmp) _activeMedia = _activeAudio;
  return _activeAudio;
}
export const bar = document.getElementById("playerBar");
export const coverEl = document.getElementById("playerCover");
export const titleEl = document.getElementById("playerTitle");
export const subEl = document.getElementById("playerSub");
export const albumEl = document.getElementById("playerAlbum");
export const btnPlay = document.getElementById("playerPlay");
export const btnPrev = document.getElementById("playerPrev");
export const btnNext = document.getElementById("playerNext");
export const btnExpand = document.getElementById("playerExpandToggle");
export const btnExpandDesktop = document.getElementById("playerExpandToggleDesktop");
export const btnPlayIcon = document.getElementById("playerPlayIcon");
export const timeCur = document.getElementById("playerTimeCur");
export const timeDur = document.getElementById("playerTimeDur");
export const progressBar = document.getElementById("playerBar_bar");
export const progressBuffered = document.getElementById("playerBar_buffered");
export const progressFill = document.getElementById("playerBar_fill");
export const progressHandle = document.getElementById("playerBar_handle");
export const volBar = document.getElementById("volBar");
export const volFill = document.getElementById("volFill");
export const btnMute = document.getElementById("btnMute");
export const muteIcon = document.getElementById("playerMuteIcon");
export const volTip = document.getElementById("volTip");
export const muteWrap = document.getElementById("playerMuteWrap");
export const volSlider = document.getElementById("playerVolSlider");
export const volSliderValue = document.getElementById("playerVolValue");
export const btnVolMute = document.getElementById("playerVolMute");
export const volMuteIcon = document.getElementById("playerVolMuteIcon");
export const seekTip = document.getElementById("seekTip");
export const seekThumb = document.getElementById("seekThumb");
export const btnMode = document.getElementById("playerMode");
export const btnSpeed = document.getElementById("playerSpeed");
export const sliderSpeed = document.getElementById("playerSpeedSlider");
export const btnSpeedReset = document.getElementById("playerSpeedReset");
export const btnVideoQuality = document.getElementById("playerVideoQuality");
export const btnVideoFullscreen = document.getElementById("playerVideoFullscreen");
export const bitrateEl = document.getElementById("playerBitrate");

export function setPlayIcon(isPaused) {
  if (btnPlayIcon) btnPlayIcon.innerHTML = isPaused ? ICON_PLAY : ICON_PAUSE;
}

export function updatePlaybackIdleState() {
  const idle = !_activeMedia || _activeMedia.paused;
  document.body.classList.toggle("player-idle", idle);
  // Ticks stop with playback; the compositor would carry the bar on alone.
  if (idle) freezeProgressMotion();
}

// The handle's dot shows only under a hovering pointer or during a drag. Moving
// its full-width layer while it is invisible made WebKit rebuild the layer tree
// every frame (~8% of a core on iPhone), so it follows the playhead only then.
const _progressWrap = progressBar?.closest(".player-progress") || null;

function _handleShown() {
  return !!(progressBar?.classList.contains("dragging") || _progressWrap?.matches(":hover"));
}

setProgressMotionTargets({ fill: progressFill, handle: progressHandle });
_progressWrap?.addEventListener("pointerenter", () => setProgressHandleShown(true));
_progressWrap?.addEventListener("pointerleave", () => setProgressHandleShown(_handleShown()));

// Where the bar is, and whether the compositor may carry it on by itself: only
// while the media really advances (not paused, dragged, seeking or buffering).
function _progressMotionState() {
  const media = _activeMedia;
  const dur = state.rafDur > 0 ? state.rafDur : Number(media?.duration);
  const playing = !!media && !media.paused && !state.progressDrag &&
    state.pendingSeekPct === null && (media.readyState ?? 4) >= 3;
  return { dur, rate: Number(media?.playbackRate) || 1, playing };
}
let _progressInstantRaf = 0;

// Called on every progress tick (10 Hz): skip the DOM unless the ranges moved.
let _bufferedKey = null;

function _clearBufferedVisual() {
  if (_bufferedKey === "") return;
  _bufferedKey = "";
  progressBuffered.innerHTML = "";
}

export function updateBufferedVisual() {
  if (!progressBuffered) return;
  // Remote controller doesn't play the track locally — its media element's
  // buffered ranges/duration belong to a stale local track, not the target's.
  // No buffered info for the remote stream, so keep the layer empty.
  if (window.__REMOTE_CONTROL_ACTIVE__) {
    _clearBufferedVisual();
    return;
  }
  const media = getActiveMedia();
  if (!media) {
    _clearBufferedVisual();
    return;
  }
  // Fully cached source: buffered only shows the decoder's read window — show full bar.
  if (state.currentTrack?.is_cached) {
    if (_bufferedKey === "cached") return;
    _bufferedKey = "cached";
    progressBuffered.innerHTML = "";
    const div = document.createElement("div");
    div.style.left = "0%";
    div.style.width = "100%";
    progressBuffered.appendChild(div);
    return;
  }
  const dur = media.duration || state.currentTrack?.duration || 0;
  if (dur <= 0) {
    _clearBufferedVisual();
    return;
  }
  const buffered = media.buffered;
  if (!buffered || buffered.length === 0) {
    _clearBufferedVisual();
    return;
  }

  let key = "";
  for (let i = 0; i < buffered.length; i++) {
    key += ((buffered.start(i) / dur) * 100).toFixed(1) + ":" + ((buffered.end(i) / dur) * 100).toFixed(1) + ";";
  }
  if (key === _bufferedKey) return;
  _bufferedKey = key;

  while (progressBuffered.children.length < buffered.length) {
    const div = document.createElement("div");
    progressBuffered.appendChild(div);
  }
  while (progressBuffered.children.length > buffered.length) {
    progressBuffered.removeChild(progressBuffered.lastChild);
  }

  for (let i = 0; i < buffered.length; i++) {
    const startPct = (buffered.start(i) / dur) * 100;
    const endPct = (buffered.end(i) / dur) * 100;
    const div = progressBuffered.children[i];
    div.style.left = `${startPct}%`;
    div.style.width = `${Math.max(0, endPct - startPct)}%`;
  }
}

export function setProgressVisual(pct, { force = false, updateHandle = true, minDelta = 0, instant = false } = {}) {
  updateBufferedVisual();
  const safe = Math.max(0, Math.min(1, Number(pct) || 0));
  waveformProgress(safe);
  if (instant && progressBar) {
    progressBar.classList.add("is-seek-jump");
    if (progressFill) progressFill.offsetWidth;
  }
  if (progressFill && progressFill.style.width !== "100%") progressFill.style.width = "100%";
  setProgressHandleShown(updateHandle && _handleShown());
  updateProgressMotion(safe, { ..._progressMotionState(), force: force || instant });
  if (instant && progressBar) {
    if (_progressInstantRaf) cancelAnimationFrame(_progressInstantRaf);
    _progressInstantRaf = requestAnimationFrame(() => {
      _progressInstantRaf = requestAnimationFrame(() => {
        progressBar.classList.remove("is-seek-jump");
        _progressInstantRaf = 0;
      });
    });
  }
}

let _loadingSince = 0;

/** How long the player has been in the loading state, 0 when it is not. */
export function loadingForMs() {
  return _loadingSince ? Date.now() - _loadingSince : 0;
}

/** A new load attempt counts its own time, not the time of the one it replaced. */
export function restartLoadingClock() {
  if (_loadingSince) _loadingSince = Date.now();
}

export function setLoading(isLoading) {
  if (!isLoading) _loadingSince = 0;
  else if (!_loadingSince) _loadingSince = Date.now();
  tracePlayback("ui.setLoading", {
    isLoading: !!isLoading,
    track: trackRef(state.currentTrack),
    caller: new Error().stack?.split("\n").slice(2, 5).map(s => s.trim()),
  });
  if (isLoading) {
    bar.classList.add("is-loading");
    btnPlay.classList.add("is-loading");
  } else {
    bar.classList.remove("is-loading");
    btnPlay.classList.remove("is-loading");
  }
  emit("loading", { isLoading, track: state.currentTrack });
}

export function showBar() {
  bar.classList.add("is-visible");
  document.body.classList.add("player-active");
}

const btnCoverToggle = document.getElementById("playerCoverToggle");

// The expanded bar is fixed and starts where the topbar ends. The rect is in
// visual px; `top:` is layout px under html zoom, so convert or the bar climbs
// over the topbar at any interface scale below 100%.
function _applyExpandedTop() {
  const topbar = document.querySelector(".topbar");
  // On a phone the tabs are the last row of the topbar: start right under them, not under its padding.
  const edge = (window.innerWidth <= 620 && topbar?.querySelector(".nav-tabs")) || topbar;
  const top = edge?.offsetHeight ? Math.floor(edge.getBoundingClientRect().bottom / uiZoom()) : 118;
  bar.style.setProperty("--player-expanded-top", `${top}px`);
}

export function setPlayerExpanded(isExpanded) {
  if (isExpanded) {
    _applyExpandedTop();
  } else {
    bar.classList.remove("cover-hidden");
    if (btnCoverToggle) {
      btnCoverToggle.title = L("player.hide_cover");
      btnCoverToggle.setAttribute("aria-label", L("player.hide_cover"));
    }
  }
  const fsBtn = document.getElementById("playerVideoFullscreen");
  // Home first, beside the volume row and not in it: player-layout.js takes both in the event below.
  if (!isExpanded && fsBtn && window.innerWidth > 620) bar.querySelector(".vol-row")?.after(fsBtn);
  bar.classList.toggle("is-expanded", isExpanded);
  // player-layout.js shows the classic arrangement while expanded
  window.dispatchEvent(new CustomEvent("sf:player_expanded", { detail: !!isExpanded }));
  document.documentElement.classList.toggle("player-expanded", isExpanded);
  document.body.classList.toggle("player-expanded", isExpanded);
  // Mobile: expanded view restores the full desktop action set, collapsed re-packs the grids
  _applyMobileLayout();
  // Fullscreen btn joins the actions grid when expanded (after _applyMobileLayout so it sticks);
  // on mobile collapse _applyMobileLayout has already packed it into the ctrl grid
  const actionsEl = bar.querySelector(".player-actions");
  if (isExpanded && fsBtn && actionsEl) actionsEl.appendChild(fsBtn);
  const shownTrack = _renderedTrack || state.currentTrack;
  if (isExpanded && shownTrack?.cover_url && coverEl) {
    const img = coverEl.querySelector("img");
    if (img) {
      setCachedImage(img, shownTrack.cover_url, null, { priority: "high", size: "medium" });
    }
  }
  const label = isExpanded ? L("player.collapse") : L("player.expand");
  if (btnExpand) {
    btnExpand.setAttribute("aria-expanded", isExpanded ? "true" : "false");
    btnExpand.title = label;
    btnExpand.setAttribute("aria-label", label);
  }
  if (btnExpandDesktop) {
    btnExpandDesktop.setAttribute("aria-expanded", isExpanded ? "true" : "false");
    btnExpandDesktop.title = label;
    btnExpandDesktop.setAttribute("aria-label", label);
  }
}

export function defaultCoverSvg() {
  return `<svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true" style="color:var(--fg-mute)">
    <path d="M9 18V5l12-2v13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>
    <circle cx="6" cy="18" r="3" fill="none" stroke="currentColor" stroke-width="1.8"/>
    <circle cx="18" cy="16" r="3" fill="none" stroke="currentColor" stroke-width="1.8"/>
  </svg>`;
}

function _fallbackBitrateDisplay(t, fallback = null) {
  const text = fallback?.text || t?.bitrate_text || null;
  if (!text || text === "---") return null;
  return {
    text,
    title: fallback?.title || t?.bitrate_title || "Bitrate",
  };
}

export function getBitrateDisplay(t) {
  return getBitrateDisplayWithFallback(t);
}

export function getBitrateDisplayWithFallback(t, fallback = null) {
  if (!t) return _fallbackBitrateDisplay(t, fallback) || { text: "---", title: "Bitrate unknown" };
  const isTranscoding = Settings.get("sf_transcoding", true) === true;
  const ext = (t.rel_path || t.filename || "").split(".").pop().toLowerCase();
  const isLightweight = ["mp3", "opus", "ogg"].includes(ext);
  const isUnsupported = !["mp3", "flac", "m4a", "aac", "opus", "ogg", "wav", "webm"].includes(ext);
  if (isUnsupported || (isTranscoding && !isLightweight)) {
    const targetFormat = Settings.get("default_download_format", "mp3");
    const targetBitrate = targetFormat === "mp3" ? "320" : "128";
    return {
      text: `${targetBitrate}k`,
      title: `Transcoding to ${targetFormat.toUpperCase()} ${targetBitrate}kbps`,
    };
  }
  if (t.bitrate) {
    return { text: `${t.bitrate}k`, title: `Source Bitrate: ${t.bitrate}kbps` };
  }
  if (t.size && t.duration) {
    const estimated = Math.round((Number(t.size) * 8) / (Number(t.duration) * 1000));
    if (Number.isFinite(estimated) && estimated > 0) {
      return { text: `${estimated}k`, title: `Estimated bitrate: ${estimated}kbps` };
    }
  }
  return _fallbackBitrateDisplay(t, fallback) || { text: "---", title: "Bitrate unknown" };
}

// Last track actually painted into the bar (local or remote mirror) — the
// single source of truth for "what the bar shows right now".
let _renderedTrack = null;
export function getRenderedTrack() { return _renderedTrack; }

export function renderTrackMetadata(t) {
  _renderedTrack = t || null;
  if (!t) {
    if (titleEl) titleEl.textContent = "—";
    // Idle line stays translatable; a track's artist must not be overwritten by a language switch.
    if (subEl) {
      subEl.setAttribute("data-i18n", "player.nothing_plays");
      subEl.textContent = L("player.nothing_plays");
    }
    if (albumEl) {
      albumEl.textContent = "";
      albumEl.hidden = true;
      albumEl.style.display = "none";
    }
    if (coverEl) coverEl.innerHTML = defaultCoverSvg();
    return;
  }

  if (titleEl) titleEl.textContent = t.title || "—";
  if (subEl) {
    subEl.removeAttribute("data-i18n");
    subEl.textContent = t.artist || (t.provider === "local" ? "local" : t.provider || "");
  }

  if (albumEl) {
    if (t.album) {
      albumEl.textContent = t.album;
      albumEl.hidden = false;
      albumEl.style.display = "";
    } else {
      albumEl.textContent = "";
      albumEl.hidden = true;
      albumEl.style.display = "none";
    }
  }

  if (coverEl) {
    coverEl.innerHTML = "";
    if (t.cover_url) {
      const img = document.createElement("img");
      img.alt = "";
      img.setAttribute("fetchpriority", "low");
      setCachedImage(img, t.cover_url, () => { coverEl.innerHTML = defaultCoverSvg(); }, { priority: "low", size: "thumb" });
      coverEl.appendChild(img);
      if (bar?.classList.contains("is-expanded")) {
        setCachedImage(img, t.cover_url, null, { priority: "high", size: "medium" });
      }
    } else {
      coverEl.innerHTML = defaultCoverSvg();
    }
  }
}

export function updateNowPlaying(t, preserveProgress = false) {
  renderTrackMetadata(t);

  if (!preserveProgress) {
    timeCur.textContent = "0:00";
    setProgressVisual(0, { force: true, instant: true });
  }
  timeDur.textContent = formatTime(t.duration || 0);

  if (bitrateEl) {
    const d = getBitrateDisplayWithFallback(t);
    bitrateEl.textContent = d.text;
    bitrateEl.title = d.title;
  }

  updateActionButtons(t);
}

// Installing or removing a plugin changes what the search menu can offer, and
// the gates are re-applied on this event — the button has to follow.
window.addEventListener("sf:providers_names_changed", () => updateActionButtons(state.currentTrack));

export function updateActionButtons(t) {
  const hasTrack = !!t;
  const btnTitle  = document.getElementById("playerSearchTitle");
  const btnDl     = document.getElementById("playerDownloadMp3");

  if (btnTitle) {
    btnTitle.disabled = !hasTrack;
    const searchWrap = document.getElementById("playerSearchWrap");
    if (searchWrap) {
      searchWrap.querySelector('[data-player-search="artist"]')?.toggleAttribute("hidden", !t?.artist);
      searchWrap.querySelector('[data-player-search="title"]')?.toggleAttribute("hidden", !t?.title);
      searchWrap.querySelector('[data-player-search="album"]')?.toggleAttribute("hidden", !t?.album);
      searchWrap.querySelector('[data-player-search="find"]')?.toggleAttribute("hidden", !(t?.artist || t?.title || t?.filename));
      searchWrap.querySelector("[data-player-search-divider]")?.toggleAttribute("hidden", !(t?.artist || t?.title || t?.album || t?.filename));
      searchWrap.querySelectorAll("[data-player-semantic]").forEach((btn) => {
        btn.hidden = !hasTrack;
      });
      // Text search needs a music plugin (data-capability="search" hides those
      // items without one) and the AI modes need lab_advanced. With neither, the
      // magnifier would open an empty menu, so the button itself goes away.
      const offered = [...searchWrap.querySelectorAll("[data-player-search], [data-player-semantic]")]
        .some((el) => !el.hidden && el.style.display !== "none");
      searchWrap.hidden = !offered;
      if (!hasTrack || !offered) searchWrap.classList.remove("is-open");
    }
  }

  if (btnVideoQuality) {
    // Only a strategy that resolved a video source offers qualities to pick.
    const hasQualities = !!strategyFor(t);
    btnVideoQuality.hidden = !(hasQualities && state.videoMode);
    btnVideoQuality.disabled = !state.videoMode;
  }
  if (btnVideoFullscreen) {
    // The native shell has no onShowCustomView, so the Fullscreen API never fires there
    const unavailable = !hasTrack || !!window.__sfNative;
    btnVideoFullscreen.hidden = unavailable;
    btnVideoFullscreen.disabled = unavailable;
  }
  
  if (btnDl) {
    const activeState = btnDl.dataset.state;
    if (activeState === "queued" || activeState === "downloading") return;
    
    let isDownloaded = !!t?.rel_path;
    if (!isDownloaded && hasTrack && t.artist && t.title) {
      const entry = libState.downloadedMap.get(getDownloadKey(t.artist, t.title));
      if (entry && entry.mp3) isDownloaded = true;
    }
    // A device track is already a file on this device: nothing to download.
    const isLocal = t?.provider === "local" || t?.provider === "device";
    const shouldHide = !t || isLocal || isDownloaded;
    
    if (shouldHide) {
      btnDl.disabled = true;
      btnDl.style.display = "none";
      if (activeState === "done") return;
      btnDl.removeAttribute("data-state");
      btnDl.removeAttribute("data-task-id");
      btnDl.removeAttribute("data-file-path");
    } else {
      btnDl.disabled = false;
      btnDl.style.display = "";
    }
  }
}

let _remoteNav = null;
export function setRemoteNav(fn) { _remoteNav = fn; }

function _applyNav(canPrev, canNext) {
  btnPrev.disabled = !canPrev;
  btnNext.disabled = !canNext;
  btnPrev.style.opacity = btnPrev.disabled ? "0.4" : "";
  btnNext.style.opacity = btnNext.disabled ? "0.4" : "";
}

export function updateNavButtons() {
  if (window.__REMOTE_CONTROL_ACTIVE__ && _remoteNav) {
    const nav = _remoteNav();
    _applyNav(nav.prev, nav.next);
    return;
  }
  const { queue, queuePos, playMode } = state;
  const hasQueue = queue.length > 0 && queuePos >= 0;
  const loops = playMode === "repeat" || playMode === "repeat-one" || playMode === "shuffle";
  const gap = queueGapAt();
  const canNext = hasQueue && (loops || (gap >= 0 ? gap : queuePos + 1) < queue.length);
  const canPrev = hasQueue && ((gap >= 0 ? gap : queuePos) > 0 || _activeMedia.currentTime > 3);
  _applyNav(canPrev, canNext);
}

updatePlaybackIdleState();

btnExpand?.addEventListener("click", () => {
  setPlayerExpanded(!bar.classList.contains("is-expanded"));
});

btnExpandDesktop?.addEventListener("click", () => {
  setPlayerExpanded(!bar.classList.contains("is-expanded"));
});

btnCoverToggle?.addEventListener("click", () => {
  const hidden = bar.classList.toggle("cover-hidden");
  const label = hidden ? L("player.show_cover") : L("player.hide_cover");
  btnCoverToggle.title = label;
  btnCoverToggle.setAttribute("aria-label", label);
});

bitrateEl?.addEventListener("click", () => {
  window.dispatchEvent(new CustomEvent("player:show-track-details"));
});

window.addEventListener("resize", () => {
  if (bar.classList.contains("is-expanded")) _applyExpandedTop();
  _applyMobileLayout();
});

const _mobileRefs = new Map();

function _saveRef(el) {
  if (!el || _mobileRefs.has(el)) return;
  _mobileRefs.set(el, {
    parent: el.parentNode,
    next: el.nextSibling,
    idx: Array.prototype.indexOf.call(el.parentNode.children, el),
  });
}

function _restore(el) {
  const ref = _mobileRefs.get(el);
  if (!ref?.parent) return;
  // ref.next may itself be a moved sibling that is not back in ref.parent yet
  // (adjacent controls saved as each other's nextSibling) — insertBefore would
  // throw NotFoundError. Fall back to appending; reverse restore order below
  // keeps the original sequence.
  const before = ref.next && ref.next.parentNode === ref.parent ? ref.next : null;
  ref.parent.insertBefore(el, before);
}

let _mobileActive = null;

// player-layout.js owns the buttons while a layout other than "classic" is chosen.
let _customLayout = false;

export function setCustomPlayerLayout(on) {
  _customLayout = !!on;
  if (_customLayout && bar.classList.contains("is-expanded")) setPlayerExpanded(false);
  _applyMobileLayout();
}

function _applyMobileLayout() {
  const isMobile = window.innerWidth <= 620;
  // Expanded mobile player uses the desktop arrangement (full action set)
  const wantCompact = isMobile && !bar.classList.contains("is-expanded") && !_customLayout;
  if (_mobileActive === wantCompact) return;
  _mobileActive = wantCompact;

  const ctrlLeft  = bar.querySelector(".player-ctrl-left");
  const ctrlRight = bar.querySelector(".player-ctrl-right");
  const actionsEl = bar.querySelector(".player-actions");

  const modeEl    = document.getElementById("playerModeWrap")
                    ?? document.getElementById("playerMode");
  const searchEl  = document.getElementById("playerSearchWrap")?.closest(".player-search-wrap")
                    ?? document.getElementById("playerSearchWrap");
  const bitrateE  = document.getElementById("playerBitrate");
  const plus18El  = document.getElementById("player18plus");
  const speedEl   = document.getElementById("playerSpeedWrap")?.closest(".player-speed-wrap")
                    ?? document.getElementById("playerSpeedWrap");
  const eqEl      = document.getElementById("playerEqualizer");
  const muteEl    = document.getElementById("playerMuteWrap")
                    ?? document.getElementById("btnMute");
  const fsEl      = document.getElementById("playerVideoFullscreen");
  const timerEl   = document.getElementById("playerTimerWrap");

  const leftEls  = [searchEl, modeEl, bitrateE, plus18El];
  // Native shell cannot go fullscreen, so that slot carries the alarm instead
  const rightEls = [speedEl, eqEl, muteEl, window.__sfNative ? timerEl : fsEl];

  if (wantCompact) {
    [...leftEls, ...rightEls].forEach(_saveRef);
    leftEls.forEach(el  => el && ctrlLeft?.appendChild(el));
    rightEls.forEach(el => el && ctrlRight?.appendChild(el));
  } else {
    // Restore by descending original DOM index, not reversed array order: the
    // arrays are packing order (search before mode), while each saved ref.next
    // is a DOM sibling — restoring tail-of-DOM first guarantees the sibling is
    // already home. Reversed array order appended the mode button to the end.
    [...leftEls, ...rightEls]
      .filter(el => el && _mobileRefs.has(el))
      .sort((a, b) => _mobileRefs.get(b).idx - _mobileRefs.get(a).idx)
      .forEach(_restore);
  }
}

_applyMobileLayout();

// Mobile only: clear vertical swipe on the bar expands (up) / collapses (down).
// Ignored when the gesture starts on seek/volume/speed drag zones; it may end anywhere,
// the collapsed bar is shorter than a natural swipe.
let _swipeStart = null;

bar.addEventListener("touchstart", (e) => {
  _swipeStart = null;
  if (window.innerWidth > 620 || e.touches.length !== 1) return;
  if (Settings.get("sf_player_swipe_expand", true) === false) return;
  if (e.target.closest(".player-progress, .vol-bar, input, .player-speed-popup, .player-vol-popup, .player-search-popup")) return;
  const t = e.touches[0];
  _swipeStart = { x: t.clientX, y: t.clientY, time: Date.now() };
}, { passive: true });

// Block page scroll while a vertical swipe on the bar is in progress
bar.addEventListener("touchmove", (e) => {
  if (!_swipeStart || !e.cancelable) return;
  const t = e.touches[0];
  const dx = t.clientX - _swipeStart.x;
  const dy = t.clientY - _swipeStart.y;
  if (Math.abs(dy) > Math.abs(dx)) e.preventDefault();
}, { passive: false });

bar.addEventListener("touchend", (e) => {
  const start = _swipeStart;
  _swipeStart = null;
  if (!start || Date.now() - start.time > 700) return;
  const t = e.changedTouches[0];
  const dx = t.clientX - start.x;
  const dy = t.clientY - start.y;
  if (Math.abs(dy) < 44 || Math.abs(dx) > Math.abs(dy) * 0.7) return;
  const expanded = bar.classList.contains("is-expanded");
  if (dy < 0 && !expanded) setPlayerExpanded(true);
  else if (dy > 0 && expanded) setPlayerExpanded(false);
}, { passive: true });

// Auto-collapse player on section navigation
window.addEventListener("hashchange", () => {
  if (bar && bar.classList.contains("is-expanded")) {
    setPlayerExpanded(false);
  }
});

// Buffer loading tracking
audioA?.addEventListener("progress", updateBufferedVisual);
audioB?.addEventListener("progress", updateBufferedVisual);
video?.addEventListener("progress", updateBufferedVisual);
