// UI layer for playback timers: the two player buttons and their dialog.
// Logic and persistence live in playback-timers.js.

import { L } from "../modules/i18n.js";
import { showToast, placeDropdown } from "../modules/ui-utils.js";
import {
  TIMER_START,
  TIMER_STOP,
  FADE_MAX_S,
  getTimerAt,
  setTimerAt,
  clearTimer,
  getFadeSeconds,
  setFadeSeconds,
} from "./playback-timers.js";

const PRESETS = {
  [TIMER_START]: [5, 10, 15, 30, 60],
  [TIMER_STOP]: [15, 30, 45, 60, 90],
};
const MODAL_ID = "playbackTimerModal";

const _btn = {
  [TIMER_START]: document.getElementById("playerTimerStart"),
  [TIMER_STOP]: document.getElementById("playerTimerStop"),
};

// ---------- formatting ----------

function _fmtLeftShort(ms) {
  const total = Math.max(0, Math.round(ms / 1000));
  if (total >= 3600) {
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    return `${h}:${String(m).padStart(2, "0")}`;
  }
  if (total >= 60) return `${Math.ceil(total / 60)}m`;
  return `${total}s`;
}

function _fmtLeftLong(ms) {
  const total = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  if (h > 0) return `${h}${L("player.timer.h")} ${m}${L("player.timer.m")}`;
  if (m > 0) return `${m}${L("player.timer.m")}`;
  return `${total}${L("player.timer.s")}`;
}

function _fmtClock(at) {
  const d = new Date(at);
  const time = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const sameDay = d.toDateString() === new Date().toDateString();
  return sameDay ? time : `${d.toLocaleDateString([], { day: "2-digit", month: "2-digit" })} ${time}`;
}

// ---------- buttons ----------

function _syncButton(kind) {
  const btn = _btn[kind];
  if (!btn) return;
  const at = getTimerAt(kind);
  const label = btn.querySelector(".ptimer-left");
  const armed = at > 0;
  btn.classList.toggle("is-armed", armed);
  if (label) label.textContent = armed ? _fmtLeftShort(at - Date.now()) : "";
  const base = L(kind === TIMER_START ? "player.timer.start_title" : "player.timer.stop_title");
  const title = armed ? `${base} — ${_fmtClock(at)}` : base;
  btn.title = title;
  btn.setAttribute("aria-label", title);
}

// Collapsed player: one alarm button standing in for both timers. It shows the
// soonest countdown and opens a popup that picks which timer to edit.
function _syncMenuButton() {
  const btn = document.getElementById("playerTimerMenu");
  if (!btn) return;
  const ats = [getTimerAt(TIMER_START), getTimerAt(TIMER_STOP)].filter(Boolean);
  const soonest = ats.length ? Math.min(...ats) : 0;
  const label = btn.querySelector(".ptimer-left");
  btn.classList.toggle("is-armed", !!soonest);
  if (label) label.textContent = soonest ? _fmtLeftShort(soonest - Date.now()) : "";
  btn.title = soonest
    ? `${L("player.timer.menu_title")} — ${_fmtClock(soonest)}`
    : L("player.timer.menu_title");

  for (const kind of [TIMER_START, TIMER_STOP]) {
    const cell = document.querySelector(`[data-when="${kind}"]`);
    if (!cell) continue;
    const at = getTimerAt(kind);
    cell.textContent = at ? _fmtClock(at) : "";
  }
}

function _placeMenu() {
  const btn = document.getElementById("playerTimerMenu");
  const popup = document.getElementById("playerTimerPopup");
  if (btn && popup) placeDropdown(popup, btn, { align: "center", prefer: "above", gap: 10 });
}

function _setMenuOpen(open) {
  const wrap = document.getElementById("playerTimerWrap");
  if (!wrap) return;
  const isOpen = open === true;
  wrap.classList.toggle("is-open", isOpen);
  // Same class the search menu uses — it lifts the whole bar above the EQ panel
  document.querySelector(".player-bar")?.classList.toggle("has-open-search-menu", isOpen);
  if (isOpen) _placeMenu();
}

window.addEventListener("resize", () => {
  if (document.getElementById("playerTimerWrap")?.classList.contains("is-open")) _placeMenu();
});

function _syncButtons() {
  _syncButton(TIMER_START);
  _syncButton(TIMER_STOP);
  _syncMenuButton();
}

window.addEventListener("sf:playback_timer_change", _syncButtons);
window.addEventListener("sf:playback_timer_tick", _syncButtons);
window.addEventListener("sf:lang_change", _syncButtons);

// ---------- dialog ----------

function _presetHtml(kind) {
  return PRESETS[kind]
    .map(m => `<button class="btn btn-sm ptimer-preset" type="button" data-preset="${m}">${m}${L("player.timer.m")}</button>`)
    .join("");
}

function _dialogHtml(kind) {
  const title = L(kind === TIMER_START ? "player.timer.start_title" : "player.timer.stop_title");
  const hint = L(kind === TIMER_START ? "player.timer.start_hint" : "player.timer.stop_hint");
  return `
    <div class="modal-backdrop"></div>
    <div class="modal-dialog ptimer-dialog" role="dialog" aria-modal="true">
      <h3>${title}</h3>
      <p>${hint}</p>

      <div class="ptimer-tabs">
        <button class="btn btn-sm ptimer-tab is-active" type="button" data-tab="in">${L("player.timer.tab_in")}</button>
        <button class="btn btn-sm ptimer-tab" type="button" data-tab="at">${L("player.timer.tab_at")}</button>
      </div>

      <div class="ptimer-pane" data-pane="in">
        <div class="ptimer-presets">${_presetHtml(kind)}</div>
        <div class="ptimer-custom">
          <label>
            <span>${L("player.timer.hours")}</span>
            <input class="form-input ptimer-num" type="number" min="0" max="23" step="1" value="0" data-custom="h">
          </label>
          <label>
            <span>${L("player.timer.minutes")}</span>
            <input class="form-input ptimer-num" type="number" min="0" max="59" step="1" value="0" data-custom="m">
          </label>
        </div>
      </div>

      <div class="ptimer-pane" data-pane="at" hidden>
        <div class="ptimer-custom">
          <label>
            <span>${L("player.timer.time")}</span>
            <input class="form-input ptimer-num" type="time" data-at="time">
          </label>
          <label>
            <span>${L("player.timer.date")}</span>
            <input class="form-input ptimer-num" type="date" data-at="date">
          </label>
        </div>
      </div>

      <div class="ptimer-fade">
        <label>
          <span>${L(kind === TIMER_START ? "player.timer.fade_in" : "player.timer.fade_out")}</span>
          <input class="form-input ptimer-num" type="number" min="0" max="${FADE_MAX_S}" step="1"
                 value="${getFadeSeconds(kind)}" data-fade>
        </label>
        <span class="ptimer-fade-hint">${L("player.timer.fade_hint")}</span>
      </div>

      <div class="ptimer-status" data-status></div>

      <div class="modal-actions ptimer-actions">
        <button class="btn btn-danger btn-sm" type="button" data-act="cancel-timer" hidden>${L("player.timer.cancel_timer")}</button>
        <button class="btn btn-ghost btn-sm" type="button" data-act="close">${L("action.close")}</button>
        <button class="btn btn-primary btn-sm" type="button" data-act="set">${L("player.timer.set")}</button>
      </div>
    </div>
  `;
}

function _computeTarget(modal, kind) {
  const mode = modal.querySelector(".ptimer-tab.is-active")?.dataset.tab || "in";

  if (mode === "in") {
    const preset = modal.querySelector(".ptimer-preset.is-active");
    let mins = preset ? Number(preset.dataset.preset) : 0;
    if (!mins) {
      const h = Number(modal.querySelector('[data-custom="h"]')?.value || 0);
      const m = Number(modal.querySelector('[data-custom="m"]')?.value || 0);
      mins = h * 60 + m;
    }
    return mins > 0 ? Date.now() + mins * 60000 : 0;
  }

  const time = modal.querySelector('[data-at="time"]')?.value || "";
  if (!time) return 0;
  const [hh, mm] = time.split(":").map(Number);
  const dateVal = modal.querySelector('[data-at="date"]')?.value || "";
  const d = dateVal ? new Date(`${dateVal}T00:00:00`) : new Date();
  if (Number.isNaN(d.getTime())) return 0;
  d.setHours(hh, mm, 0, 0);
  // Bare time means "next occurrence"
  if (!dateVal && d.getTime() <= Date.now()) d.setDate(d.getDate() + 1);
  return d.getTime();
}

function _syncStatus(modal, kind) {
  const status = modal.querySelector("[data-status]");
  const cancelBtn = modal.querySelector('[data-act="cancel-timer"]');
  const at = getTimerAt(kind);
  if (cancelBtn) cancelBtn.hidden = !at;

  if (!status) return;
  if (at) {
    const key = kind === TIMER_START ? "player.timer.armed_start" : "player.timer.armed_stop";
    status.textContent = L(key, { time: _fmtClock(at), left: _fmtLeftLong(at - Date.now()) });
    status.classList.add("is-armed");
    return;
  }
  const target = _computeTarget(modal, kind);
  status.classList.remove("is-armed");
  status.textContent = target
    ? L("player.timer.preview", { time: _fmtClock(target), left: _fmtLeftLong(target - Date.now()) })
    : L("player.timer.pick");
}

export function openTimerDialog(kind) {
  document.getElementById(MODAL_ID)?.remove();

  const modal = document.createElement("div");
  modal.id = MODAL_ID;
  modal.className = "modal ptimer-modal";
  modal.dataset.kind = kind;
  modal.innerHTML = _dialogHtml(kind);
  document.body.appendChild(modal);

  const close = () => {
    modal.remove();
    document.removeEventListener("keydown", onKey);
  };
  const onKey = (e) => { if (e.key === "Escape") close(); };
  document.addEventListener("keydown", onKey);

  modal.querySelector(".modal-backdrop").addEventListener("click", close);

  modal.addEventListener("click", (e) => {
    const tab = e.target.closest(".ptimer-tab");
    if (tab) {
      modal.querySelectorAll(".ptimer-tab").forEach(t => t.classList.toggle("is-active", t === tab));
      modal.querySelectorAll(".ptimer-pane").forEach(p => { p.hidden = p.dataset.pane !== tab.dataset.tab; });
      _syncStatus(modal, kind);
      return;
    }

    const preset = e.target.closest(".ptimer-preset");
    if (preset) {
      const wasActive = preset.classList.contains("is-active");
      modal.querySelectorAll(".ptimer-preset").forEach(p => p.classList.remove("is-active"));
      if (!wasActive) {
        preset.classList.add("is-active");
        modal.querySelectorAll("[data-custom]").forEach(i => { i.value = "0"; });
      }
      _syncStatus(modal, kind);
      return;
    }

    const act = e.target.closest("[data-act]")?.dataset.act;
    if (act === "close") { close(); return; }
    if (act === "cancel-timer") {
      clearTimer(kind);
      showToast(L("player.timer.cancelled"));
      close();
      return;
    }
    if (act === "set") {
      const target = _computeTarget(modal, kind);
      if (!target) { showToast(L("player.timer.pick"), "error"); return; }
      if (!setTimerAt(kind, target)) { showToast(L("player.timer.past"), "error"); return; }
      const key = kind === TIMER_START ? "player.timer.armed_start" : "player.timer.armed_stop";
      showToast(L(key, { time: _fmtClock(target), left: _fmtLeftLong(target - Date.now()) }));
      close();
    }
  });

  modal.addEventListener("input", (e) => {
    if (e.target.matches("[data-custom]")) {
      modal.querySelectorAll(".ptimer-preset").forEach(p => p.classList.remove("is-active"));
    }
    // Persist the ramp as it is typed — it belongs to the timer kind, not to
    // this dialog session, and closing without arming must not lose it
    if (e.target.matches("[data-fade]")) setFadeSeconds(kind, e.target.value);
    _syncStatus(modal, kind);
  });

  _syncStatus(modal, kind);
}

// Starting playback later needs the page awake at that moment: the APK shell wakes it,
// a browser tab or an installed PWA has nobody to. The web keeps the stop timer only.
if (!window.__sfNative) {
  clearTimer(TIMER_START);
  _btn[TIMER_START]?.remove();
  delete _btn[TIMER_START];
  document.querySelector('[data-timer-open="start"]')?.remove();
}

_btn[TIMER_START]?.addEventListener("click", () => openTimerDialog(TIMER_START));
_btn[TIMER_STOP]?.addEventListener("click", () => openTimerDialog(TIMER_STOP));

document.getElementById("playerTimerMenu")?.addEventListener("click", (e) => {
  e.stopPropagation();
  const wrap = document.getElementById("playerTimerWrap");
  _syncMenuButton();
  _setMenuOpen(!wrap?.classList.contains("is-open"));
});

document.getElementById("playerTimerPopup")?.addEventListener("click", (e) => {
  const item = e.target.closest?.("[data-timer-open]");
  if (!item) return;
  e.stopPropagation();
  _setMenuOpen(false);
  openTimerDialog(item.dataset.timerOpen === "stop" ? TIMER_STOP : TIMER_START);
});

document.addEventListener("mousedown", (e) => {
  if (!e.target.closest("#playerTimerWrap")) _setMenuOpen(false);
});
document.addEventListener("touchstart", (e) => {
  if (!e.target.closest("#playerTimerWrap")) _setMenuOpen(false);
}, { passive: true });
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") _setMenuOpen(false);
});

_syncButtons();
