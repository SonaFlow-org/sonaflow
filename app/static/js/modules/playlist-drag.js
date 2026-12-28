/**
 * Reordering of the queue rows: a long press on touch screens, a plain drag with the mouse.
 *
 * Owns only the gesture and its picture: a floating copy of the row, the gap,
 * scrolling at the top/bottom edge and page flips at the sides. The list itself
 * (which rows, which page, the move) belongs to playlist.js, passed in as `list`:
 *   canStart(), isEndless(), canFlip(delta), flip(delta),
 *   onLift(from), drop(from, to), onEnd()
 * playlist.js calls refresh() after it has drawn rows during a drag.
 *
 * Touch coordinates and rects are visual px, styles are layout px: see uiZoom().
 */
import { uiZoom } from "./ui-utils.js";
import { listView, scrollListBy } from "./list-scroller.js";

const DEBUG = false;
const dlog = (...a) => { if (DEBUG) console.log("[pl-drag]", ...a); };

const HOLD_MS = 400;
const SLOP = 10;
const MOUSE_SLOP = 6;
const SIDE_ZONE = 36;
const SIDE_ZONE_MOUSE = 12;
const SIDE_REACH = 60; // farther out the row is on its way to another list
const FLIP_MS = 600;
const SCROLL_ZONE = 70;
const SCROLL_MAX = 13;
const LAND_MS = 170;

const rowIndex = (row) => Number(row.dataset.index);

let _cancel = null;
/** Puts a held row back: the pointer went to a target outside the list. */
export const cancelRowDrag = () => _cancel?.();

export function attachRowDrag(content, list) {
  let press = null;
  let drag = null;

  const visibleRows = () => [...content.querySelectorAll(".track")];
  const onSourceSheet = (rows) => list.isEndless() || rows.some((r) => rowIndex(r) === drag.from);

  function clearPress() {
    clearTimeout(press?.timer);
    press = null;
  }

  function findTouch(touches, id) {
    for (const t of touches) if (t.identifier === id) return t;
    return null;
  }

  function onTouchStart(e) {
    if (drag) return;
    if (press || e.touches.length > 1) { clearPress(); return; }
    const row = e.target.closest?.(".track");
    if (!row || e.target.closest("button, a, input") || !list.canStart()) return;
    const t = e.changedTouches[0];
    press = { id: t.identifier, x: t.clientX, y: t.clientY, row, target: e.target };
    press.timer = setTimeout(lift, HOLD_MS);
  }

  // ---- mouse: the row goes with the pointer once it has moved a little
  const asTouch = (e) => ({ touches: [e], changedTouches: [e], preventDefault: () => e.preventDefault() });

  function onMouseDown(e) {
    if (e.button !== 0 || e.shiftKey || e.ctrlKey || drag || press) return;
    const row = e.target.closest?.(".track");
    if (!row || e.target.closest("button, a, input") || !list.canStart()) return;
    press = { id: undefined, mouse: true, x: e.clientX, y: e.clientY, row, target: document };
    document.addEventListener("mousemove", onMouseMove);
    document.addEventListener("mouseup", onMouseUp);
    document.addEventListener("keydown", onMouseKey, true);
  }

  function onMouseMove(e) {
    if (!(e.buttons & 1)) { onMouseUp(e); return; }
    if (press?.mouse && Math.hypot(e.clientX - press.x, e.clientY - press.y) > MOUSE_SLOP) lift();
    if (drag) onDragMove(asTouch(e));
  }

  function onMouseUp(e) {
    releaseMouse();
    if (!drag) { clearPress(); return; }
    // The click that ends a drag is not a click on a row.
    const swallow = (c) => { c.preventDefault(); c.stopPropagation(); };
    document.addEventListener("click", swallow, { capture: true, once: true });
    setTimeout(() => document.removeEventListener("click", swallow, true), 0);
    onDragEnd(asTouch(e));
  }

  function onMouseKey(e) {
    if (e.key !== "Escape" || !drag) return;
    e.preventDefault();
    e.stopPropagation();
    releaseMouse();
    finish(false);
  }

  function releaseMouse() {
    document.removeEventListener("mousemove", onMouseMove);
    document.removeEventListener("mouseup", onMouseUp);
    document.removeEventListener("keydown", onMouseKey, true);
  }

  function onPressMove(e) {
    if (!press) return;
    const t = findTouch(e.touches, press.id);
    if (!t || Math.hypot(t.clientX - press.x, t.clientY - press.y) > SLOP) clearPress();
  }

  function lift() {
    const { id, x, y, row, target } = press;
    clearPress();
    if (!row.isConnected || !list.canStart()) return;
    const rect = row.getBoundingClientRect();
    const zoom = uiZoom();
    const spacer = content.querySelector(".playlist-virtual-spacer")?.getBoundingClientRect().height || 0;
    const first = content.querySelector(".track").getBoundingClientRect().top;
    drag = {
      id, target, zoom,
      from: rowIndex(row),
      startX: x, startY: y, x, y,
      top: rect.top, height: rect.height,
      inset: first - spacer - content.getBoundingClientRect().top,
      slot: -1, frame: 0, flipTimer: 0, flipSide: 0, landing: false,
      sideZone: target === document ? SIDE_ZONE_MOUSE : SIDE_ZONE,
    };
    _cancel = () => finish(false);

    const shell = content.cloneNode(false);
    // The id stays: row styles are scoped to it.
    shell.className = "pl-drag-ghost";
    shell.style.cssText = `left:${rect.left / zoom}px;top:${rect.top / zoom}px;width:${rect.width / zoom}px;`;
    shell.appendChild(row.cloneNode(true));
    document.body.appendChild(shell);
    drag.ghost = shell;
    drag.edges = [-1, 1].map((side) => {
      const el = document.createElement("div");
      el.className = `pl-drag-edge ${side < 0 ? "is-left" : "is-right"}`;
      const view = listView(content);
      if (side < 0) el.style.left = `${view.left / zoom}px`;
      else el.style.right = `${(window.innerWidth - view.right) / zoom}px`;
      document.body.appendChild(el);
      return { side, el };
    });
    syncEdges();

    // The list is redrawn on a flip and takes the touched node away; events of
    // this touch still go to that node, so listen there and not on the list.
    target.addEventListener("touchmove", onDragMove, { passive: false });
    target.addEventListener("touchend", onDragEnd);
    target.addEventListener("touchcancel", onDragCancel);
    document.addEventListener("visibilitychange", onHidden);

    content.classList.add("is-reordering");
    try { navigator.vibrate?.(12); } catch { /* not allowed here */ }
    list.onLift(drag.from);
    dlog("lift", drag.from);
    place();
  }

  function syncEdges() {
    for (const { side, el } of drag.edges) el.classList.toggle("is-available", list.canFlip(side));
  }

  function onDragMove(e) {
    e.preventDefault();
    const t = findTouch(e.touches, drag?.id);
    if (!t || drag.landing) return;
    drag.x = t.clientX;
    drag.y = t.clientY;
    schedule();
  }

  function schedule() {
    if (drag && !drag.frame) drag.frame = requestAnimationFrame(tick);
  }

  function tick() {
    if (!drag || drag.landing) return;
    drag.frame = 0;
    watchSides();
    const step = drag.flipSide ? 0 : scrollStep();
    if (step && scrollListBy(content, step)) schedule();
    place();
  }

  function scrollStep() {
    const { top, bottom } = listView(content);
    const up = top + SCROLL_ZONE - drag.y;
    const down = drag.y - (bottom - SCROLL_ZONE);
    if (up > 0) return -Math.ceil(SCROLL_MAX * Math.min(1, up / SCROLL_ZONE));
    if (down > 0) return Math.ceil(SCROLL_MAX * Math.min(1, down / SCROLL_ZONE));
    return 0;
  }

  function watchSides() {
    const { left, right } = listView(content);
    const near = drag.x > left - SIDE_REACH && drag.x < right + SIDE_REACH;
    const side = !near ? 0 : drag.x < left + drag.sideZone ? -1 : drag.x > right - drag.sideZone ? 1 : 0;
    const next = side && list.canFlip(side) ? side : 0;
    if (next === drag.flipSide) return;
    drag.flipSide = next;
    clearTimeout(drag.flipTimer);
    for (const { side: s, el } of drag.edges) el.classList.toggle("is-hot", s === next);
    if (next) drag.flipTimer = setTimeout(flip, FLIP_MS);
  }

  function flip() {
    if (!drag || drag.landing || !drag.flipSide) return;
    list.flip(drag.flipSide);
    syncEdges();
    const side = drag.flipSide;
    drag.flipSide = 0;
    for (const { el } of drag.edges) el.classList.remove("is-hot");
    void drag.edges[0].el.offsetWidth; // restart the progress of the edge
    watchSides();
    dlog("flip", side);
  }

  function rowsTop() {
    const spacer = content.querySelector(".playlist-virtual-spacer")?.getBoundingClientRect().height || 0;
    return content.getBoundingClientRect().top + drag.inset + spacer;
  }

  /** Follow the finger and open the gap where the row would land. */
  function place() {
    const dy = drag.y - drag.startY;
    const dx = (drag.x - drag.startX) * 0.3;
    drag.ghost.style.transform = `translate3d(${dx / drag.zoom}px, ${dy / drag.zoom}px, 0) scale(1.02)`;
    const rows = visibleRows();
    if (!rows.length) return;
    const same = onSourceSheet(rows);
    const middle = drag.top + dy + drag.height / 2;
    const max = same || drag.from > rowIndex(rows[0]) ? rows.length - 1 : rows.length;
    const slot = Math.max(0, Math.min(max, Math.floor((middle - rowsTop()) / drag.height)));
    if (slot === drag.slot) return;
    drag.slot = slot;
    shift(rows, same);
  }

  function shift(rows, same) {
    const { from, slot } = drag;
    const to = same ? rowIndex(rows[slot]) : -1;
    drag.to = same ? to : rowIndex(rows[drag.from < rowIndex(rows[0]) ? Math.max(0, slot - 1) : slot]);
    const px = drag.height / drag.zoom;
    rows.forEach((row, k) => {
      const i = rowIndex(row);
      let by = 0;
      if (same) by = i > from && i <= to ? -1 : i < from && i >= to ? 1 : 0;
      else if (k >= slot) by = 1;
      row.classList.toggle("is-lifted", i === from);
      row.style.transform = by ? `translateY(${by * px}px)` : "";
    });
    content.style.paddingBottom = same ? "" : `${px}px`;
  }

  function onDragEnd(e) {
    if (!drag || !findTouch(e.changedTouches, drag.id)) return;
    e.preventDefault(); // no click on whatever is under the finger
    if (!drag.landing) land(true);
  }

  function onDragCancel(e) {
    if (drag && !drag.landing && findTouch(e.changedTouches, drag.id)) land(false);
  }

  function onHidden() {
    if (document.hidden && drag) finish(false);
  }

  function land(commit) {
    const rows = visibleRows();
    const same = onSourceSheet(rows);
    drag.landing = true;
    cancelAnimationFrame(drag.frame);
    clearTimeout(drag.flipTimer);
    if (!commit || !rows.length) { finish(false); return; }

    // On another page the rows close up behind the source: from an earlier page
    // everything above the gap goes one up, from a later one the last goes out.
    const px = drag.height / drag.zoom;
    let slot = drag.slot;
    if (!same && drag.from < rowIndex(rows[0]) && slot > 0) {
      rows.forEach((row, k) => { row.style.transform = k < slot ? `translateY(${-px}px)` : ""; });
      rows[0].style.opacity = "0";
      slot -= 1;
    }
    const y = rowsTop() + slot * drag.height - drag.top;
    drag.ghost.classList.add("is-landing");
    drag.ghost.style.transform = `translate3d(0, ${y / drag.zoom}px, 0)`;
    drag.landTimer = setTimeout(() => finish(true), LAND_MS);
  }

  function finish(commit) {
    const d = drag;
    if (!d) return;
    drag = null;
    _cancel = null;
    clearTimeout(d.landTimer);
    clearTimeout(d.flipTimer);
    cancelAnimationFrame(d.frame);
    d.target.removeEventListener("touchmove", onDragMove);
    d.target.removeEventListener("touchend", onDragEnd);
    d.target.removeEventListener("touchcancel", onDragCancel);
    document.removeEventListener("visibilitychange", onHidden);
    content.classList.remove("is-reordering");
    content.style.paddingBottom = "";
    for (const row of visibleRows()) {
      row.classList.remove("is-lifted");
      row.style.transform = "";
      row.style.opacity = "";
    }
    dlog("finish", commit, d.from, d.to);
    if (commit && d.to !== d.from) list.drop(d.from, d.to);
    list.onEnd();
    d.ghost.remove();
    for (const { el } of d.edges) el.remove();
  }

  content.addEventListener("mousedown", onMouseDown);
  content.addEventListener("selectstart", (e) => { if (press?.mouse || drag) e.preventDefault(); });
  content.addEventListener("dragstart", (e) => { if (press?.mouse || drag) e.preventDefault(); });
  content.addEventListener("touchstart", onTouchStart, { passive: true });
  content.addEventListener("touchmove", onPressMove, { passive: true });
  // Chrome decides at touchstart whether a touch may still be taken from the
  // scroller; without a non-passive listener here the lifted row would lose it.
  content.addEventListener("touchmove", (e) => { if (drag && e.cancelable) e.preventDefault(); }, { passive: false });
  content.addEventListener("touchend", clearPress, { passive: true });
  content.addEventListener("touchcancel", clearPress, { passive: true });
  // The long press is ours: the system menu would cancel the touch.
  content.addEventListener("contextmenu", (e) => { if (press || drag) e.preventDefault(); });

  return {
    active: () => !!drag,
    /** Rows were redrawn during the drag: put the gap back at once, unanimated. */
    refresh() {
      if (!drag || drag.landing) return;
      content.classList.remove("is-reordering");
      drag.slot = -1;
      place();
      void content.offsetWidth;
      content.classList.add("is-reordering");
    },
  };
}
