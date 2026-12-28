/**
 * Carrying tracks with the mouse: from any list into the queue, to the place shown
 * by the line, or onto a playlist's tab. A picked row takes the whole pick along.
 *
 * Reordering inside a list is playlist-drag.js; it keeps the row until the pointer
 * reaches one of the targets here, then the row is handed over.
 */
import { normalize } from "../player/state.js";
import { L } from "./i18n.js";
import { uiZoom } from "./ui-utils.js";
import { trackOfRow } from "./track-ui.js";
import { pickOfRow, clearSelection } from "./track-select.js";
import { cancelRowDrag } from "./playlist-drag.js";
import { listView, scrollListBy } from "./list-scroller.js";
import { dropInQueue, dropInFolder } from "./queue-actions.js";
import { isQueueOpen, openQueue } from "./queue-panel.js";
import { libState } from "./state.js";

const DEBUG = false;
const dlog = (...a) => { if (DEBUG) console.log("[carry]", ...a); };

const SLOP = 6;
const SCROLL_ZONE = 50;
const SCROLL_STEP = 9;
const OPEN_MS = 450;

const _sources = [];
/** `get(el)` returns { tracks, name } in the player's form for rows that are not track rows. */
export const registerCarrySource = (selector, get) => _sources.push({ selector, get });

let press = null; // { x, y, row }
let carry = null; // { tracks, ghost, line, target, x, y, frame, openTimer }

function rowAt(el) {
  return el.closest?.(_sources.map((s) => s.selector).concat(".track").join(","));
}

function loadOf(row) {
  const picked = pickOfRow(row);
  if (picked) return { tracks: picked.map(normalize), name: "" };
  const source = _sources.find((s) => row.matches(s.selector));
  if (source) return source.get(row);
  const track = trackOfRow(row);
  return { tracks: track ? [normalize(track)] : [], name: "" };
}

/** What lies under the pointer: { kind: "queue", index } | { kind: "folder", id } | null. */
function targetAt(x, y) {
  const el = document.elementFromPoint(x, y);
  const button = el?.closest("[data-queue-toggle]");
  if (button) return { kind: "queue", index: null, el: button, button: true };
  const tab = el?.closest(".lib-folder-tab");
  if (tab) {
    const label = libState.labels.find((l) => String(l.id) === tab.dataset.labelId);
    return label && !label.virtual ? { kind: "folder", id: label.id, el: tab } : null;
  }
  const panel = el?.closest("#queuePanel");
  // A row of the queue itself is only put in another order: that is playlist-drag.js.
  if (!panel || carry.fromQueue) return null;
  const row = el.closest("#playlistContent .track");
  if (!row) return { kind: "queue", index: null, el: panel };
  const r = row.getBoundingClientRect();
  const below = y > r.top + r.height / 2;
  return { kind: "queue", index: Number(row.dataset.index) + (below ? 1 : 0), el: panel, at: below ? r.bottom : r.top, row: r };
}

function start(row) {
  const { tracks, name } = loadOf(row);
  if (!tracks.length) return;
  const ghost = document.createElement("div");
  ghost.className = "carry-ghost";
  const cover = row.querySelector("img")?.cloneNode();
  if (cover) {
    cover.removeAttribute("id");
    cover.className = "";
    ghost.append(cover);
  }
  const text = document.createElement("span");
  text.textContent = tracks.length > 1 ? `${name ? `${name}: ` : ""}${name ? tracks.length : L("library.tracks_in_folder", { count: tracks.length })}` : tracks[0].title;
  ghost.append(text);
  const line = document.createElement("div");
  line.className = "carry-line";
  line.hidden = true;
  carry = { tracks, ghost, line, target: null, frame: 0, openTimer: 0, shown: false, fromQueue: !!row.closest("#playlistContent") };
  dlog("start", tracks.length);
}

// Inside a list that reorders its rows the picture is the lifted row, until a target takes over.
function reveal() {
  if (carry.shown) return;
  carry.shown = true;
  cancelRowDrag();
  document.body.append(carry.ghost, carry.line);
  document.body.classList.add("is-carrying");
  window.getSelection()?.removeAllRanges();
}

function setTarget(next) {
  const { target, line } = carry;
  if (target?.el !== next?.el) {
    target?.el.classList.remove("is-drop-target");
    next?.el.classList.add("is-drop-target");
    clearTimeout(carry.openTimer);
    if (next?.button && !isQueueOpen() && window.matchMedia("(min-width: 1100px)").matches) {
      carry.openTimer = setTimeout(() => { openQueue(); schedule(); }, OPEN_MS);
    }
  }
  carry.target = next;
  line.hidden = next?.at === undefined;
  if (line.hidden) return;
  const zoom = uiZoom();
  line.style.cssText = `left:${next.row.left / zoom}px;width:${next.row.width / zoom}px;top:${next.at / zoom - 1}px;`;
}

function schedule() {
  if (carry && !carry.frame) carry.frame = requestAnimationFrame(tick);
}

function tick() {
  if (!carry) return;
  carry.frame = 0;
  const next = targetAt(carry.x, carry.y);
  if (!carry.shown) {
    if (!next && document.querySelector(".is-reordering")) return;
    reveal();
  }
  const zoom = uiZoom();
  carry.ghost.style.transform = `translate3d(${(carry.x + 14) / zoom}px, ${(carry.y + 10) / zoom}px, 0)`;
  setTarget(next);
  // The playlists' tabs are above a long list: the page goes up to them.
  if (!next && carry.y < listView(document.body).top + SCROLL_ZONE && scrollListBy(null, -2 * SCROLL_STEP)) schedule();
  if (next?.kind !== "queue" || next.button) return;
  const list = document.getElementById("playlistContent");
  const { top, bottom } = listView(list);
  const step = carry.y < top + SCROLL_ZONE ? -SCROLL_STEP : carry.y > bottom - SCROLL_ZONE ? SCROLL_STEP : 0;
  if (step && scrollListBy(list, step)) schedule();
}

function release() {
  press = null;
  window.removeEventListener("mousemove", onMove, true);
  window.removeEventListener("mouseup", onUp, true);
  window.removeEventListener("keydown", onKey, true);
}

function finish() {
  const done = carry;
  carry = null;
  cancelAnimationFrame(done.frame);
  clearTimeout(done.openTimer);
  done.target?.el.classList.remove("is-drop-target");
  done.ghost.remove();
  done.line.remove();
  document.body.classList.remove("is-carrying");
  return done;
}

function onDown(e) {
  if (e.button !== 0 || e.shiftKey || e.ctrlKey || e.metaKey || carry || window.isGuestShare) return;
  const row = rowAt(e.target);
  if (!row || e.target.closest("button, a, input")) return;
  press = { x: e.clientX, y: e.clientY, row };
  window.addEventListener("mousemove", onMove, true);
  window.addEventListener("mouseup", onUp, true);
  window.addEventListener("keydown", onKey, true);
}

function onMove(e) {
  if (!(e.buttons & 1)) { release(); if (carry) finish(); return; }
  if (press?.row && Math.hypot(e.clientX - press.x, e.clientY - press.y) > SLOP) {
    start(press.row);
    press.row = null;
  }
  if (!carry) return;
  carry.x = e.clientX;
  carry.y = e.clientY;
  schedule();
}

function onUp(e) {
  release();
  if (!carry) return;
  carry.x = e.clientX;
  carry.y = e.clientY;
  tick();
  const { shown, target, tracks } = finish();
  if (!shown) return;
  const swallow = (c) => { c.preventDefault(); c.stopPropagation(); };
  document.addEventListener("click", swallow, { capture: true, once: true });
  setTimeout(() => document.removeEventListener("click", swallow, true), 0);
  dlog("drop", target?.kind, target?.index);
  if (!target) return;
  if (target.kind === "queue") dropInQueue(tracks, target.index);
  else dropInFolder(target.id, tracks);
  clearSelection();
}

function onKey(e) {
  if (e.key !== "Escape" || !carry?.shown) return;
  e.preventDefault();
  e.stopPropagation();
  release();
  finish();
}

/** Mouse only: on a touch screen the same is done from the row's menu. */
export function initTrackCarry() {
  document.addEventListener("mousedown", onDown, true);
  const hold = (e) => { if (press && rowAt(e.target)) e.preventDefault(); };
  document.addEventListener("selectstart", hold);
  document.addEventListener("dragstart", hold);
}
