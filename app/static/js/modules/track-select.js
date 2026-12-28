/**
 * Picking tracks in a list (library, playlist): holding a row picks it, then
 * taps add more, the bar above the player acts on all of them.
 *
 * A view registers itself with registerSelectable(); its renderer marks every
 * row with bindSelectable(). The pick lives by key, so it outlasts redraws, pages
 * and searches: find one thing, pick it, find another, pick that too.
 * Click order: the listener here runs in the capture phase and calls
 * preventDefault() on a tap it took; the views' own handlers skip such clicks.
 */
import { L } from "./i18n.js";
import { Settings } from "./storage-sync.js";
import { removeCustomDropdown } from "./ui-utils.js";
import { showActionBar, hideActionBar } from "./action-bar.js";
import { openItemsMenu } from "./menu-items.js";

const DEBUG = false;
const dlog = (...a) => { if (DEBUG) console.log("[select]", ...a); };

const HOLD_MS = 400;
const HOLD_SLOP = 10;

/** Off: only the cover plays, a tap on a title does nothing. */
export const titleTapPlays = () => Settings.get("sf_title_tap_plays") === true;

const _views = new Map();
let _touched = null; // two lists can be on screen: the keys go to the one used last

const isAway = (v) => v.homes.every((el) => el.hidden);
// Collect mode uses the same taps and the same bar.
const usable = (v) => v.canSelect() && !document.body.classList.contains("is-collecting");

/**
 * view: {
 *   root, section          the list and the tab that shows it (or several places it moves between)
 *   list()                 tracks found now, in the order on screen
 *   keyOf(track)
 *   ordered(map)           the picked tracks in the order actions should use
 *   numbered               the order of picking matters: rows show their place
 *   byMark                 the cover picks too once a pick is started
 *   canSelect()
 *   actions()              [{ label, icon, danger, keep, run(tracks, button) }]
 *   onDelete(tracks)       optional, the Delete key
 * }
 */
export function registerSelectable(name, view) {
  const v = { ...view, name, homes: [view.section].flat(), picked: new Map(), last: null };
  _views.set(name, v);
  v.root.addEventListener("pointerdown", (e) => { _touched = v; startHold(v, e); }, true);
  v.root.addEventListener("click", (e) => onRowClick(v, e), true);
  // Shift+click means a range here, not a text selection.
  v.root.addEventListener("mousedown", (e) => { if (e.shiftKey && e.target.closest(".track")) e.preventDefault(); });
  const watch = new MutationObserver(() => refresh(v));
  for (const el of v.homes) watch.observe(el, { attributes: true, attributeFilter: ["hidden"] });
}

export function bindSelectable(name, node, key) {
  node.dataset.selKey = key;
  const v = _views.get(name);
  if (v) paintRow(node, v.picked.has(key), v.numbered ? places(v) : null);
}

const places = (v) => v.places || (v.places = new Map([...v.picked.keys()].map((key, i) => [key, i + 1])));

function paintRow(row, on, order) {
  row.classList.toggle("is-selected", on);
  const place = on && order?.get(row.dataset.selKey);
  if (place) {
    row.dataset.selNo = place;
    row.style.setProperty("--sel-no", `"${place}"`);
  } else delete row.dataset.selNo;
}

function paint(v) {
  v.places = null;
  const order = v.numbered ? places(v) : null;
  for (const row of v.root.querySelectorAll(".track[data-sel-key]")) paintRow(row, v.picked.has(row.dataset.selKey), order);
}

let _hold = null; // { v, key, x, y, touch, done, timer }

function endHold() {
  clearTimeout(_hold?.timer);
  _hold = null;
  window.removeEventListener("pointermove", onHoldMove, true);
  window.removeEventListener("pointerup", onHoldUp, true);
  window.removeEventListener("pointercancel", endHold, true);
  window.removeEventListener("contextmenu", onHoldMenu, true);
}

function startHold(v, e) {
  endHold();
  if (!e.isPrimary || e.button !== 0 || e.shiftKey || e.ctrlKey || e.metaKey || !usable(v)) return;
  const row = e.target.closest(".track[data-sel-key]");
  if (!row || e.target.closest("button, a, input") || v.picked.has(row.dataset.selKey)) return;
  const touch = e.pointerType !== "mouse";
  _hold = { v, key: row.dataset.selKey, x: e.clientX, y: e.clientY, touch, done: false, timer: setTimeout(holdDone, HOLD_MS) };
  window.addEventListener("pointermove", onHoldMove, true);
  window.addEventListener("pointerup", onHoldUp, true);
  window.addEventListener("pointercancel", endHold, true);
  window.addEventListener("contextmenu", onHoldMenu, true);
}

function holdDone() {
  const { v, key, touch } = _hold;
  if (!usable(v) || v.picked.has(key)) { endHold(); return; }
  _hold.done = true;
  if (touch) try { navigator.vibrate?.(12); } catch { /* not allowed here */ }
  toggle(v, key);
}

function onHoldMove(e) {
  if (Math.hypot(e.clientX - _hold.x, e.clientY - _hold.y) <= HOLD_SLOP) return;
  const { v, key, done } = _hold;
  endHold();
  // The held row went on to another place in the list: that was no pick.
  if (done && v.root.classList.contains("is-reordering") && v.picked.has(key)) toggle(v, key);
}

function onHoldUp() {
  const { done } = _hold;
  endHold();
  if (!done) return;
  const swallow = (c) => { c.preventDefault(); c.stopPropagation(); };
  window.addEventListener("click", swallow, { capture: true, once: true });
  setTimeout(() => window.removeEventListener("click", swallow, true), 60);
}

// On a touch screen the system reports a long press as a right click.
function onHoldMenu(e) {
  if (!_hold.touch) return;
  e.preventDefault();
  e.stopPropagation();
}

function onRowClick(v, e) {
  if (e.defaultPrevented) return;
  const row = e.target.closest(".track[data-sel-key]");
  const mark = e.target.closest("[data-pick]");
  if (!row || (!mark && e.target.closest(v.byMark ? "button, a, input" : "button, a, input, label, .track-cover, .icon"))) return;
  if (!usable(v)) return;
  if (!mark && !v.picked.size && !e.shiftKey && !e.ctrlKey && !e.metaKey) return;
  if (!e.shiftKey && window.getSelection()?.isCollapsed === false) return;
  e.preventDefault();
  const key = row.dataset.selKey;
  if (e.shiftKey && v.last) pickRange(v, v.last, key);
  else toggle(v, key);
}

function toggle(v, key) {
  if (!v.picked.delete(key)) {
    const track = v.list().find((t) => v.keyOf(t) === key);
    if (track) v.picked.set(key, track);
  }
  v.last = key;
  dlog(v.name, v.picked.size);
  changed(v);
}

function pickRange(v, from, to) {
  const list = v.list();
  const a = list.findIndex((t) => v.keyOf(t) === from);
  const b = list.findIndex((t) => v.keyOf(t) === to);
  if (b < 0) return;
  const start = a < 0 ? b : Math.min(a, b);
  for (const t of list.slice(start, Math.max(a, b) + 1)) v.picked.set(v.keyOf(t), t);
  v.last = to;
  changed(v);
}

function changed(v) {
  removeCustomDropdown();
  // One bar, one pick: a pick in the queue ends the one in the list beside it.
  if (v.picked.size) for (const other of _views.values()) {
    if (other !== v && !isAway(other)) clearSelection(other.name);
  }
  paint(v);
  refresh(v);
}

export function selectTracks(name, tracks) {
  const v = _views.get(name);
  if (!v || !usable(v)) return;
  for (const t of tracks) v.picked.set(v.keyOf(t), t);
  v.last = tracks.length === 1 ? v.keyOf(tracks[0]) : v.last;
  changed(v);
}

/** The whole pick this row belongs to, or null for a row that is not picked. */
export function pickOfRow(row) {
  for (const v of _views.values()) {
    if (v.root.contains(row) && v.picked.has(row.dataset.selKey)) return v.ordered(v.picked);
  }
  return null;
}

/** The menu of a picked row acts on the whole pick; false when the row stands alone. */
export function openPickMenu(row, anchorOf) {
  for (const v of _views.values()) {
    if (!v.root.contains(row) || !v.picked.has(row.dataset.selKey)) continue;
    const tracks = v.ordered(v.picked);
    if (tracks.length < 2) return false;
    const anchor = anchorOf();
    openItemsMenu(anchor, [
      { heading: L("curate.selected", { count: tracks.length }) },
      ...v.actions().map((a) => ({ ...a, run: () => runOnPick(v, a, anchor) })),
    ]);
    return true;
  }
  return false;
}

function runOnPick(v, action, anchor) {
  action.run(v.ordered(v.picked), anchor);
  if (!action.keep) clearSelection(v.name);
}

export function clearSelection(name = null) {
  for (const v of _views.values()) {
    if ((name && v.name !== name) || !v.picked.size) continue;
    v.picked.clear();
    v.last = null;
    paint(v);
    refresh(v);
  }
}

function refresh(v) {
  const owner = `select:${v.name}`;
  if (!v.picked.size || isAway(v)) { hideActionBar(owner); return; }
  const tracks = v.ordered(v.picked);
  if (!tracks.length) { v.picked.clear(); paint(v); hideActionBar(owner); return; }

  const found = v.list();
  const inList = found.reduce((n, t) => n + (v.picked.has(v.keyOf(t)) ? 1 : 0), 0);
  showActionBar(owner, {
    title: L("curate.selected", { count: tracks.length }),
    hint: inList < tracks.length ? L("curate.selected_hidden", { count: tracks.length - inList }) : "",
    extra: { label: L("curate.select_all", { count: found.length }), run: () => selectTracks(v.name, v.list()) },
    actions: v.actions().map((a) => ({
      ...a,
      run: (btn) => runOnPick(v, a, btn),
    })),
    onClose: () => clearSelection(v.name),
  });
}

/** After a redraw: the number of found tracks or the picked ones may differ. */
export function refreshSelection(name) {
  const v = _views.get(name);
  if (v?.picked.size) refresh(v);
}

function typingOrModal(e) {
  return e.target?.closest?.("input, textarea, select, [contenteditable]")
    || document.querySelector(".modal:not([hidden])")
    || document.body.matches(".drawer-open, .player-expanded");
}

document.addEventListener("keydown", (e) => {
  if (e.defaultPrevented || typingOrModal(e)) return;
  const shown = [..._views.values()].filter((x) => !isAway(x) && usable(x));
  const v = shown.find((x) => x.picked.size) || shown.find((x) => x === _touched) || shown.find((x) => x.name !== "playlist") || shown[0];
  if (!v) return;
  if (e.code === "KeyA" && (e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey) {
    e.preventDefault();
    selectTracks(v.name, v.list());
  } else if (e.key === "Escape" && v.picked.size && !document.querySelector(".lib-ctx-menu, .lib-folder-dropdown")) {
    clearSelection(v.name);
  } else if (e.key === "Delete" && v.picked.size && v.onDelete) {
    e.preventDefault();
    v.onDelete(v.ordered(v.picked));
    clearSelection(v.name);
  }
});
