// Interactive playback controls: seek bar, volume, keyboard.

import {
  state,
  formatTime,
  applyRate,
  ICON_VOL_BASE,
  ICON_VOL_MUTE,
} from "./state.js";
import {
  audio,
  audioA,
  audioB,
  video,
  timeCur,
  timeDur,
  progressBar,
  setProgressVisual,
  volBar,
  volFill,
  btnMute,
  muteIcon,
  volTip,
  muteWrap,
  volSlider,
  volSliderValue,
  btnVolMute,
  volMuteIcon,
  seekTip,
  seekThumb,
  btnSpeed,
  sliderSpeed,
  getActiveMedia,
  titleEl,
  coverEl,
} from "./ui.js";

import { Settings } from "../modules/storage-sync.js";
import { L } from "../modules/i18n.js";
import { getDur, setAudioVolume,
  _shouldShowMilliseconds,
} from "./visualizer-bridge.js";
import { playNext, playPrev } from "./queue.js";
import { seekToPct, togglePlayPause } from "./media.js";
import { strategyFor } from "./playback-strategies.js";
import { getMirror, holdRemoteSeek, isRemoteControllerActive } from "../modules/remote/mirror.js";
import { placeDropdown } from "../modules/ui-utils.js";

// ---------- Helpers ----------
let _progressDragPct = null;

function _getProgressDuration() {
  if (isRemoteControllerActive()) {
    const dur = Number(getMirror()?.dur);
    return Number.isFinite(dur) && dur > 0 ? dur : 0;
  }
  return getDur();
}

function pctFromEvent(el, evt) {
  const rect = el.getBoundingClientRect();
  const x = ("touches" in evt && evt.touches[0]) ? evt.touches[0].clientX
          : ("changedTouches" in evt && evt.changedTouches[0]) ? evt.changedTouches[0].clientX
          : evt.clientX;
  return { pct: Math.max(0, Math.min(1, (x - rect.left) / rect.width)), x, rect };
}

function applyProgressPct(pct, seeking = false) {
  if (seeking) {
    setProgressVisual(pct, { force: true, instant: true });
    const dur = _getProgressDuration();
    if (dur > 0 && timeCur) {
      timeCur.textContent = formatTime(dur * pct, _shouldShowMilliseconds());
    }
    return;
  }
  commitSeekPct(pct);
}

function commitSeekPct(pct) {
  const mel = getActiveMedia();
  const dur = getDur();
  if (dur > 0) {
    seekToPct(pct);
    return;
  }
  try {
    const ranges = mel.seekable;
    if (ranges && ranges.length > 0) {
      const start = ranges.start(0);
      const end = ranges.end(ranges.length - 1);
      if (isFinite(end) && end > start) {
        mel.currentTime = start + (end - start) * pct;
        return;
      }
    }
  } catch {}
  state.pendingSeekPct = pct;
  state.pendingSeekSeconds = null;
  state.pendingSeekKey = state.currentTrack?.key || null;
}

function commitProgressSeek(pct) {
  const clamped = Math.max(0, Math.min(1, Number(pct) || 0));
  if (isRemoteControllerActive()) {
    const m = getMirror();
    const dur = Number(m?.dur) || Number(m?.trk?.duration) || 0;
    if (dur <= 0) return;
    const pos_sec = dur * clamped;
    holdRemoteSeek(pos_sec);
    import("../modules/remote/controller-role.js")
      .then(m => m.remoteCommand("seek", { pos_sec }).catch(() => {}))
      .catch(() => {});
    return;
  }
  commitSeekPct(clamped);
}

function updateSeekTip(pct, x, rect) {
  if (!seekTip) return;
  const dur = _getProgressDuration();
  if (!dur) { seekTip.style.opacity = "0"; return; }
  const sec = dur * pct;
  seekTip.textContent = formatTime(sec);
  const left = x - rect.left;
  seekTip.style.left = left + "px";

  if (!seekThumb) return;
  // Seek-bar thumbnails exist only for sources whose strategy provides them.
  const strategy = strategyFor(state.currentTrack);
  const tile = strategy?.seekTile?.(sec);
  if (!tile) {
    seekThumb.hidden = true;
    seekThumb.style.backgroundImage = "";
    return;
  }
  const thumbW = seekThumb.offsetWidth || 160;
  const thumbH = seekThumb.offsetHeight || 90;
  const clampedLeft = Math.max(thumbW / 2, Math.min(rect.width - thumbW / 2, left));
  seekThumb.style.left = clampedLeft + "px";
  if (strategy.applyTile?.(seekThumb, tile, thumbW, thumbH)) {
    seekThumb.hidden = false;
  }
}

function updateMuteIcon(isMuted) {
  if (muteIcon) muteIcon.innerHTML = isMuted ? ICON_VOL_MUTE : ICON_VOL_BASE;
  if (volMuteIcon) volMuteIcon.innerHTML = isMuted ? ICON_VOL_MUTE : ICON_VOL_BASE;
  if (btnVolMute) btnVolMute.classList.toggle("is-muted", isMuted);
}

// Keep the vertical popup slider/label in sync with the current volume.
function syncVolPopup(pct) {
  if (volSlider && document.activeElement !== volSlider) volSlider.value = String(pct);
  if (volSliderValue) volSliderValue.textContent = Math.round(pct * 100) + "%";
}

let _volSendTimer = 0;
let _volLastSent = -1;
function _remoteVolSend(pct) {
  // Throttle: not more than once per 50ms.
  const now = Date.now();
  if (_volSendTimer) { clearTimeout(_volSendTimer); _volSendTimer = 0; }
  const elapsed = now - _volLastSent;
  const fire = () => {
    _volLastSent = Date.now();
    import("../modules/remote/controller-role.js")
      .then(m => m.remoteCommand("set_volume", { vol: pct }).catch(() => {}))
      .catch(() => {});
  };
  if (_volLastSent < 0 || elapsed >= 50) fire();
  else _volSendTimer = setTimeout(fire, 50 - elapsed);
}

export function applyVolPct(pct) {
  if (window.__REMOTE_CONTROL_ACTIVE__) {

    if (volFill) volFill.style.width = (pct * 100) + "%";
    updateMuteIcon(pct === 0);
    syncVolPopup(pct);
    _remoteVolSend(pct);
    return;
  }
  audioA.volume = pct;
  audioB.volume = pct;
  getActiveMedia().volume = pct;
  setAudioVolume(pct);
  volFill.style.width = (pct * 100) + "%";
  if (pct > 0) {
    state.lastVolume = pct;
    // Through Settings so the value mirrors to the device profile; a direct
    // localStorage write never leaves this browser.
    try { Settings.set("sf_volume", String(pct), { sync: true, emit: false }); } catch {}
  }
  state.muted = (pct === 0);
  updateMuteIcon(pct === 0);
  syncVolPopup(pct);
}

function updateVolTip(pct, x, rect) {
  if (!volTip) return;
  volTip.textContent = Math.round(pct * 100) + "%";
  volTip.style.left = (x - rect.left) + "px";
}

// ---------- Seek Bar ----------
if (progressBar) {
  progressBar.addEventListener("mousedown", (e) => {
    if (e.button !== 0) return;
    // The tip shows from the press: its time and place first, or it flashes the last drag's.
    const { pct, x, rect } = pctFromEvent(progressBar, e);
    updateSeekTip(pct, x, rect);
    state.progressDrag = true;
    progressBar.classList.add("dragging");
    _progressDragPct = pct;
    applyProgressPct(pct, true);
  });

  progressBar.addEventListener("touchstart", (e) => {
    const { pct, x, rect } = pctFromEvent(progressBar, e);
    updateSeekTip(pct, x, rect);
    state.progressDrag = true;
    progressBar.classList.add("dragging");
    _progressDragPct = pct;
    applyProgressPct(pct, true);
  }, { passive: true });

  progressBar.addEventListener("touchmove", (e) => {
    if (!state.progressDrag) return;
    const { pct, x, rect } = pctFromEvent(progressBar, e);
    _progressDragPct = pct;
    applyProgressPct(pct, true);
    updateSeekTip(pct, x, rect);
  }, { passive: true });

  progressBar.addEventListener("touchend", (e) => {
    if (!state.progressDrag) return;
    progressBar.classList.remove("dragging");
    const pct = Number.isFinite(_progressDragPct) ? _progressDragPct : pctFromEvent(progressBar, e).pct;
    state.progressDrag = false;
    _progressDragPct = null;
    commitProgressSeek(pct);
    import("../modules/storage-sync.js").then(m => m.scheduleStorageSave({ serverDelayMs: m.SEEK_SAVE_DEBOUNCE_MS })).catch(() => {});
  }, { passive: true });
}

// ---------- Mute and Volume ----------

// Mobile/remote: the horizontal volume bar is hidden by CSS when it does not fit.
function _isVolBarHidden() {
  if (!volBar) return false;
  return getComputedStyle(volBar).display === "none";
}

function _setVolPopupOpen(open) {
  if (!muteWrap) return;
  if (open === true) {
    // Seed the popup from the current volume (covers both local and remote/mirror state).
    const pct = volFill ? (parseFloat(volFill.style.width) || 0) / 100 : (state.lastVolume || 0.7);
    syncVolPopup(pct);
    updateMuteIcon(pct === 0);
  }
  muteWrap.classList.toggle("is-open", open === true);
  // Layout is fixed-height inside, so no resize: only keep it on screen.
  if (open === true) _placePlayerPopup(muteWrap, ".player-vol-popup", { resize: false });
}

/**
 * Player popups open upwards from a bar pinned to the bottom edge; centring one
 * on a button near the screen edge used to push half of it out of view.
 */
function _placePlayerPopup(wrap, popupSelector, options = {}) {
  const popup = wrap?.querySelector(popupSelector);
  const button = wrap?.querySelector(".player-btn");
  if (!popup || !button) return;
  placeDropdown(popup, button, { align: "center", prefer: "above", gap: 14, ...options });
}

function _replacePlayerPopups() {
  for (const [wrapId, sel, opts] of [
    ["playerMuteWrap", ".player-vol-popup", { resize: false }],
    ["playerSpeedWrap", ".player-speed-popup", { resize: false }],
  ]) {
    const wrap = document.getElementById(wrapId);
    if (wrap?.classList.contains("is-open")) _placePlayerPopup(wrap, sel, opts);
  }
}

window.addEventListener("resize", _replacePlayerPopups);

export function toggleMute() {
  if (window.__REMOTE_CONTROL_ACTIVE__) {
    import("../modules/remote/mirror.js").then(mm => {
      const m = mm.getMirror();
      const next = !(m.mute || m.vol === 0);

      if (next) {
        if (volFill) volFill.style.width = "0%";
        updateMuteIcon(true);
        syncVolPopup(0);
      } else {
        const v = m.vol || 0.7;
        if (volFill) volFill.style.width = (v * 100) + "%";
        updateMuteIcon(false);
        syncVolPopup(v);
      }
      import("../modules/remote/controller-role.js")
        .then(c => c.remoteCommand("set_mute", { on: next }).catch(() => {}))
        .catch(() => {});
    }).catch(() => {});
    return;
  }
  const mel = getActiveMedia();
  if (!state.muted) {
    state.muted = true;
    audioA.volume = 0;
    audioB.volume = 0;
    mel.volume = 0;
    setAudioVolume(0);
    if (volFill) volFill.style.width = "0%";
    updateMuteIcon(true);
    syncVolPopup(0);
  } else {
    state.muted = false;
    const v = state.lastVolume || 0.7;
    audioA.volume = v;
    audioB.volume = v;
    mel.volume = v;
    setAudioVolume(v);
    if (volFill) volFill.style.width = (v * 100) + "%";
    updateMuteIcon(false);
    syncVolPopup(v);
  }
  import("../modules/storage-sync.js").then(m => m.scheduleStorageSave()).catch(() => {});
}

if (btnMute) {
  btnMute.addEventListener("click", () => {
    // When the horizontal bar does not fit, the icon opens a vertical popup instead of toggling.
    if (_isVolBarHidden() && muteWrap) {
      _setVolPopupOpen(!muteWrap.classList.contains("is-open"));
      return;
    }
    toggleMute();
  });
}

if (btnVolMute) {
  btnVolMute.addEventListener("click", (e) => {
    e.stopPropagation();
    toggleMute();
  });
}

if (volSlider) {
  volSlider.addEventListener("input", (e) => {
    const val = Math.max(0, Math.min(1, parseFloat(e.target.value) || 0));
    applyVolPct(val);
  });
  volSlider.addEventListener("change", () => {
    import("../modules/storage-sync.js").then(m => m.scheduleStorageSave()).catch(() => {});
  });
}

// Close the popup on any interaction outside of it.
document.addEventListener("mousedown", (e) => {
  if (!e.target.closest("#playerMuteWrap")) _setVolPopupOpen(false);
});
document.addEventListener("touchstart", (e) => {
  if (!e.target.closest("#playerMuteWrap")) _setVolPopupOpen(false);
}, { passive: true });

if (volBar) {
  volBar.addEventListener("mousedown", (e) => {
    if (e.button !== 0) return;
    state.volDrag = true;
    volBar.classList.add("dragging");
    const { pct, x, rect } = pctFromEvent(volBar, e);
    applyVolPct(pct);
    // The dragging class shows the tip instantly; without seeding it here the
    // very first click of a fresh profile flashed an empty chip at left:auto.
    updateVolTip(pct, x, rect);
  });

  volBar.addEventListener("touchstart", (e) => {
    state.volDrag = true;
    volBar.classList.add("dragging");
    const { pct, x, rect } = pctFromEvent(volBar, e);
    applyVolPct(pct);
    updateVolTip(pct, x, rect);
  }, { passive: true });

  volBar.addEventListener("touchmove", (e) => {
    if (!state.volDrag) return;
    const { pct, x, rect } = pctFromEvent(volBar, e);
    applyVolPct(pct);
    updateVolTip(pct, x, rect);
  }, { passive: true });

  volBar.addEventListener("touchend", () => {
    if (!state.volDrag) return;
    state.volDrag = false;
    volBar.classList.remove("dragging");
    import("../modules/storage-sync.js").then(m => m.scheduleStorageSave()).catch(() => {});
  }, { passive: true });
}

// ---------- Global mouse events for dragging out of bounds ----------

window.addEventListener("mousemove", (e) => {
  if (state.progressDrag) {
    const { pct, x, rect } = pctFromEvent(progressBar, e);
    _progressDragPct = pct;
    applyProgressPct(pct, true);
    updateSeekTip(pct, x, rect);
  } else {
    const pRect = progressBar.getBoundingClientRect();
    const pOver = e.clientX >= pRect.left && e.clientX <= pRect.right &&
                  e.clientY >= pRect.top - 14 && e.clientY <= pRect.bottom + 14;
    if (pOver) {
      const { pct } = pctFromEvent(progressBar, e);
      updateSeekTip(pct, e.clientX, pRect);
    }
  }

  if (state.volDrag) {
    const { pct, x, rect } = pctFromEvent(volBar, e);
    applyVolPct(pct);
    updateVolTip(pct, x, rect);
  }
});

window.addEventListener("mouseup", (e) => {
  if (state.progressDrag) {
    progressBar.classList.remove("dragging");
    const pct = Number.isFinite(_progressDragPct) ? _progressDragPct : pctFromEvent(progressBar, e).pct;
    state.progressDrag = false;
    _progressDragPct = null;
    commitProgressSeek(pct);
    import("../modules/storage-sync.js").then(m => m.scheduleStorageSave({ serverDelayMs: m.SEEK_SAVE_DEBOUNCE_MS })).catch(() => {});
  }
  if (state.volDrag) {
    state.volDrag = false;
    volBar.classList.remove("dragging");
    import("../modules/storage-sync.js").then(m => m.scheduleStorageSave()).catch(() => {});
  }
});

// ---------- Hotkeys ----------

window.addEventListener("keydown", (e) => {
  const t = e.target;
  if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA")) return;

  if (e.code === "Space") {
    e.preventDefault();
    togglePlayPause();
  } else if (e.code === "ArrowRight" && e.shiftKey) {
    e.preventDefault();
    playNext();
  } else if (e.code === "ArrowLeft" && e.shiftKey) {
    e.preventDefault();
    playPrev();
  }
});

// ---------- Hardware Volume Keys (remote controller mode) ----------

window.addEventListener("keydown", (e) => {
  if (!window.__REMOTE_CONTROL_ACTIVE__) return;
  const isUp = e.code === "AudioVolumeUp" || e.key === "VolumeUp";
  const isDown = e.code === "AudioVolumeDown" || e.key === "VolumeDown";
  if (!isUp && !isDown) return;

  e.preventDefault();
  import("../modules/remote/mirror.js").then(({ getMirror }) => {
    const m = getMirror();
    const current = Number.isFinite(m.vol) ? m.vol : 0.7;
    const next = Math.max(0, Math.min(1, current + (isUp ? 0.05 : -0.05)));
    if (volFill) volFill.style.width = (next * 100) + "%";
    _remoteVolSend(next);
  }).catch(() => {});
}, { capture: true });

// ---------- Playback Speed ----------

// Default ON for fresh installs; explicit false wins
let _tapePitch = Settings.get("sf_tape_pitch") !== false;

// While controlling another device the speed UI shows that device's values
function _remoteSpeedView() {
  if (!isRemoteControllerActive()) return null;
  const m = getMirror();
  return m && Number.isFinite(m.speed) ? m : null;
}

function _shownTapePitch() {
  const r = _remoteSpeedView();
  return r && typeof r.tape === "boolean" ? r.tape : _tapePitch;
}

function _renderTapePitchUi() {
  const on = _shownTapePitch();
  document.querySelectorAll("[data-tape-pitch]").forEach(btn => {
    btn.classList.toggle("is-active", on);
    btn.title = on ? "Tape pitch: ON" : "Tape pitch: OFF";
  });
}

function _applyTapePitch() {
  for (const el of new Set([audioA, audioB, video, getActiveMedia()])) applyRate(el);
  _renderTapePitchUi();
}

function _setSpeedPopupOpen(open) {
  const wrap = document.getElementById("playerSpeedWrap");
  if (!wrap) return;
  wrap.classList.toggle("is-open", open === true);
  // The slider and its buttons are absolutely placed, so height must not be cut.
  if (open === true) _placePlayerPopup(wrap, ".player-speed-popup", { resize: false });
}

export function syncSpeedUi(s = getCurrentSpeed()) {
  // Panels built after boot (the equalizer) ask for the speed only; the tape
  // buttons ride along so theirs is not blank until the next toggle.
  _renderTapePitchUi();
  const formatted = s.toFixed(2).replace(/\.00$/, '.0').replace(/50$/, '5');
  if (btnSpeed) {
    btnSpeed.textContent = formatted + "x";
    btnSpeed.title = L("player.speed", { val: formatted });
    if (s === 1.0) {
      btnSpeed.style.color = "var(--fg-mute)";
      btnSpeed.style.borderColor = "transparent";
    } else {
      btnSpeed.style.color = "var(--accent)";
      btnSpeed.style.borderColor = "rgba(25, 227, 177, 0.3)";
    }
  }
  document.querySelectorAll('[data-speed-control]').forEach(slider => {
    if (parseFloat(slider.value) !== s) slider.value = s;
  });
  document.querySelectorAll('[data-speed-value]').forEach(el => {
    el.textContent = formatted + "x";
  });
  document.querySelectorAll('[data-speed-value-live]').forEach(el => {
    el.textContent = formatted + "x";
  });

  const isOne = s === 1.0;
  const resetBtn = document.getElementById("playerSpeedReset");
  if (resetBtn) {
    resetBtn.classList.toggle("is-active", isOne);
  }
  document.querySelectorAll('[data-eq-speed-reset]').forEach(btn => {
    btn.classList.toggle("is-active", isOne);
  });

  window.dispatchEvent(new CustomEvent("sf:playback_rate_change", { detail: s }));
}

export function getCurrentSpeed() {
  const remote = _remoteSpeedView();
  if (remote) return remote.speed;
  // The read-back is only valid without a trim: with one active the element
  // carries state.playbackRate * trim, and syncSpeedUi would render 1.002x and
  // start fighting the slider on every correction.
  if (state.syncTrim === 1) {
    const activeRate = Number(getActiveMedia()?.playbackRate);
    if (Number.isFinite(activeRate) && activeRate > 0) return activeRate;
  }
  return Number(state.playbackRate) || 1.0;
}

const _SPEED_ALLOWED = (window.SF_EDITION?.features?.speed) !== false;

window.addEventListener("player:remote_speed", () => syncSpeedUi());

// Audio sync is a second, multiplicative writer of playbackRate on top of the
// user's speed. It must never reach syncSpeedUi or the account storage — the
// whole point of keeping it out of setSpeed.
const _TRIM_LIMIT = 0.05;

function _applyEffectiveRate() {
  for (const el of new Set([audioA, audioB, getActiveMedia()])) applyRate(el);
}

export function getSyncTrim() {
  return state.syncTrim;
}

// Watchdog for the sync follower: any source swap that assigns playbackRate
// without going through effectiveRate() drops the trim silently.
export function reassertEffectiveRate() {
  _applyEffectiveRate();
}

export function setSyncTrim(trim) {
  const t = Number(trim);
  if (!Number.isFinite(t) || t <= 0) return;
  const clamped = Math.min(1 + _TRIM_LIMIT, Math.max(1 - _TRIM_LIMIT, t));
  if (clamped === state.syncTrim) return;
  state.syncTrim = clamped;
  _applyEffectiveRate();
}

const _RATE_SEND_MS = 100;
let _rateTimer = 0;
let _rateSentAt = -Infinity;
let _rateNext = 1;
function _remoteRateSend(rate) {
  _rateNext = rate;
  if (_rateTimer) return;
  _rateTimer = setTimeout(() => {
    _rateTimer = 0;
    _rateSentAt = performance.now();
    if (!window.__REMOTE_CONTROL_ACTIVE__) return;
    import("../modules/remote/controller-role.js")
      .then(m => m.remoteCommand("set_rate", { rate: _rateNext }).catch(() => {}))
      .catch(() => {});
  }, Math.max(0, _RATE_SEND_MS - (performance.now() - _rateSentAt)));
}

export function setSpeed(s) {
  if (!_SPEED_ALLOWED && s !== 1.0) {
    window.dispatchEvent(new CustomEvent("sf:upsell", { detail: { feature: "speed" } }));
    return;
  }
  if (window.__REMOTE_CONTROL_ACTIVE__) {
    const m = getMirror();
    if (m && m.speed != null) m.speed = s;
    syncSpeedUi(s);
    _remoteRateSend(s);
    return;
  }
  state.playbackRate = s;
  _applyEffectiveRate();
  // syncSpeedUi gets the USER speed, never the trimmed one.
  syncSpeedUi(s);
  import("../modules/storage-sync.js").then(m => m.scheduleStorageSave()).catch(() => {});
}

export function setTapePitch(enabled) {
  if (!_SPEED_ALLOWED) {
    window.dispatchEvent(new CustomEvent("sf:upsell", { detail: { feature: "speed" } }));
    return;
  }
  if (window.__REMOTE_CONTROL_ACTIVE__) {
    // The target's switch, not ours: this device keeps its own setting
    const next = enabled === true;
    const m = getMirror();
    if (m) m.tape = next;
    _renderTapePitchUi();
    import("../modules/remote/controller-role.js")
      .then(mod => mod.remoteCommand("set_tape_pitch", { enabled: next }).catch(() => {}))
      .catch(() => {});
    return;
  }
  _tapePitch = enabled === true;
  Settings.set("sf_tape_pitch", _tapePitch);
  _applyTapePitch();
}

// _tapePitch is read once at load; a restore or the device's server row may set
// sf_tape_pitch later, and the button kept the old value while playback used the new.
window.addEventListener("sf:tape_pitch_change", (e) => {
  const next = e.detail !== false;
  if (next === _tapePitch) return;
  _tapePitch = next;
  _applyTapePitch();
});

if (btnSpeed) {
  _applyTapePitch();
  
  btnSpeed.addEventListener("click", (e) => {
    e.stopPropagation();
    const wrap = document.getElementById("playerSpeedWrap");
    _setSpeedPopupOpen(!wrap?.classList.contains("is-open"));
  });

  if (sliderSpeed) {
    sliderSpeed.dataset.speedControl = "true";
    sliderSpeed.step = "0.01";
    sliderSpeed.addEventListener("input", (e) => {
      const val = parseFloat(e.target.value);
      setSpeed(val);
    });
  }

  const btnSpeedReset = document.getElementById("playerSpeedReset");
  if (btnSpeedReset) {
    btnSpeedReset.addEventListener("click", () => {
      setSpeed(1.0);
    });
  }

  const btnTape = document.getElementById("playerTapePitch");
  if (btnTape) {
    btnTape.addEventListener("click", () => {
      setTapePitch(!_shownTapePitch());
    });
  }

  const fxBtns = document.querySelectorAll("[data-speed-fx]");
  // The mirror carries the target's settings as raw strings.
  const _fxOn = (key) => (isRemoteControllerActive()
    ? getMirror().eq?.[`sf_fx_${key}`] === "true"
    : Settings.get(`sf_fx_${key}`) === true);
  const _renderSpeedFxUi = () => {
    fxBtns.forEach(btn => btn.classList.toggle("is-active", _fxOn(btn.dataset.speedFx)));
  };
  window.addEventListener("player:remote_eq", _renderSpeedFxUi);
  fxBtns.forEach(btn => {
    const key = btn.dataset.speedFx;
    btn.addEventListener("click", () => {
      const enabled = !_fxOn(key);
      if (window.__REMOTE_CONTROL_ACTIVE__) {
        const m = getMirror();
        m.eq = { ...m.eq, [`sf_fx_${key}`]: String(enabled) };
        btn.classList.toggle("is-active", enabled);
        import("../modules/remote/controller-role.js")
          .then(m => m.remoteCommand("eq_fx_enabled", { fx: key, enabled }).catch(() => {}))
          .catch(() => {});
        return;
      }
      Settings.set(`sf_fx_${key}`, enabled);
      _renderSpeedFxUi();
    });
    // Settings.set emits this on any change source (EQ panel, server sync, share)
    window.addEventListener(`sf:fx_${key}_change`, _renderSpeedFxUi);
  });
  _renderSpeedFxUi();

  document.addEventListener("mousedown", (e) => {
    if (!e.target.closest("#playerSpeedWrap")) _setSpeedPopupOpen(false);
  });
}

// Volume set outside this tab: the device profile arriving at boot, or a
// "become device" switch. Own writes pass emit:false, so this cannot loop.
window.addEventListener("sf:volume_change", (e) => {
  if (window.__REMOTE_CONTROL_ACTIVE__ || state.muted) return;
  const v = parseFloat(e.detail);
  if (!Number.isFinite(v) || v <= 0 || v > 1) return;
  if (Math.abs(v - getActiveMedia().volume) < 0.0005) return;
  applyVolPct(v);
});

window.addEventListener("sf:tape_pitch_change", (e) => {
  _tapePitch = e.detail === true;
  _applyTapePitch();
});

window.addEventListener("sf:lang_change", () => {
  if (state.playbackRate) {
    setSpeed(state.playbackRate);
  }
});





// ---------- Jump to track in UI ----------

function jumpToSourceTrack() {
  if (!state.currentTrack) return;
  const hash = state.queueSourceHash;
  if (hash) {
    // A view that knows the exact spot (chart source, search query) sets handled.
    const detail = { track: state.currentTrack, hash, ctx: state.queueSourceCtx || null, handled: false };
    window.dispatchEvent(new CustomEvent("sf:jump_to_track", { detail }));

    if (window.location.hash !== hash) {
      window.__sf_user_navigating = true;
      window.location.hash = hash;
    }
    if (detail.handled) return;

    const selector = `.track[data-provider="${CSS.escape(state.currentTrack.provider)}"][data-source-id="${CSS.escape(state.currentTrack.source_id)}"]`;
    let attempts = 0;
    
    function tryFindAndScroll() {
      attempts++;
      // The playlist view holds a row for the same track too (hidden, earlier in the DOM).
      const el = [...document.querySelectorAll(selector)].find((row) => row.offsetParent !== null);

      if (el) {

        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        

        el.style.transition = "background-color 0.3s ease";
        const oldBg = el.style.backgroundColor;
        el.style.backgroundColor = "rgba(25, 227, 177, 0.2)";
        setTimeout(() => {
          el.style.backgroundColor = oldBg;
          setTimeout(() => el.style.transition = "", 300);
        }, 1500);
        return;
      }
      


      if (attempts < 40) {
        setTimeout(tryFindAndScroll, 50);
      }
    }
    

    setTimeout(tryFindAndScroll, 50);
  }
}

// The title is as wide as its row: the empty place after the text is not the title.
function isOnText(el, { clientX, clientY }) {
  const slack = 8;
  const range = document.createRange();
  range.selectNodeContents(el);
  return [...range.getClientRects()].some((r) => clientX >= r.left - slack && clientX <= r.right + slack
    && clientY >= r.top - slack && clientY <= r.bottom + slack);
}

if (titleEl) {
  titleEl.style.cursor = "pointer";
  titleEl.addEventListener("click", (e) => { if (!e.detail || isOnText(titleEl, e)) jumpToSourceTrack(e); });
}
if (coverEl) {
  coverEl.style.cursor = "pointer";
  coverEl.addEventListener("click", jumpToSourceTrack);
}
