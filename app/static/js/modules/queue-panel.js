/**
 * The queue panel, beside the Playlist tab. On a wide window it is docked at the right
 * edge and stays open across tabs and reloads. On a narrow one it lies over the page as
 * the route #/queue, so "back" closes it. On the Playlist tab it steps aside: the list
 * (playlist.js) is one, sfPlaceQueueList() in index.html moves it.
 */
import { getCurrentTrack } from "../player.js";
import { isQueuePending, whenQueueReady } from "../player/session.js";
import { setPlayerExpanded } from "../player/ui.js";
import { L } from "./i18n.js";
import { initPlaylistView, revealInQueue, queueLength } from "./playlist.js";

const DEBUG = false;
const dlog = (...a) => { if (DEBUG) console.log("[queue-panel]", ...a); };

const HASH = "#/queue";
const OPEN_KEY = "sf_queue_open";
const WIDE = window.matchMedia("(min-width: 1100px)");
const CLOSE_SWIPE = 70;
const root = document.documentElement;
const el = (id) => document.getElementById(id);

let _route = () => "downloads"; // the tab under the panel
let _entered = false; // the overlay has a history entry of its own

export const isQueueOpen = () => el("queuePanel")?.hidden === false;
const onPlaylistTab = () => document.querySelector('.view[data-view="playlist"]')?.hidden === false;
const onQueueRoute = () => location.hash.replace(/^#\/?/, "") === "queue";

function remember(open) {
  try { localStorage.setItem(OPEN_KEY, open ? "1" : "0"); } catch { /* storage blocked */ }
}
const remembered = () => { try { return localStorage.getItem(OPEN_KEY) === "1"; } catch { return false; } };

function syncButtons() {
  const open = isQueueOpen();
  const count = queueLength();
  for (const btn of document.querySelectorAll("[data-queue-toggle]")) {
    btn.classList.toggle("is-active", open);
    btn.setAttribute("aria-pressed", String(open));
  }
  el("queueTopBtn").hidden = !count && !open;
  el("queueCount").textContent = count || "";
}

function placeList(inPanel) {
  if (!!el("playlistContent").closest("#queuePanel") === inPanel) return;
  window.sfPlaceQueueList(inPanel);
  const input = el("playlistSearchInput");
  const hint = el("playlistEmptyHint");
  input.placeholder = L(input.dataset.i18nPlaceholder);
  hint.textContent = L(hint.dataset.i18n);
}

function reveal() {
  (isQueuePending() ? whenQueueReady() : Promise.resolve()).then(() => revealInQueue(getCurrentTrack()));
}

function show(wanted, { byUser = false } = {}) {
  const open = wanted && !onPlaylistTab();
  const panel = el("queuePanel");
  const wasOpen = isQueueOpen();
  if (open || onPlaylistTab()) placeList(open);
  panel.hidden = !open;
  panel.style.transform = "";
  root.classList.toggle("queue-docked", open && WIDE.matches);
  root.classList.toggle("queue-over", open && !WIDE.matches);
  el("queueScrim").hidden = !open || WIDE.matches;
  panel.classList.toggle("is-entering", open && byUser && !wasOpen);
  syncButtons();
  dlog(open ? "open" : "closed", WIDE.matches ? "docked" : "over");
  if (!open || (wasOpen && byUser)) return;
  const drawn = initPlaylistView();
  // Until the whole queue is back, the restored window is the place itself.
  if (byUser) Promise.all([drawn, isQueuePending() ? whenQueueReady() : null]).then(() => {
    if (isQueueOpen()) revealInQueue(getCurrentTrack());
  });
}

export function openQueue() {
  if (document.body.classList.contains("player-expanded")) setPlayerExpanded(false);
  if (onPlaylistTab()) { reveal(); return; }
  if (WIDE.matches) {
    remember(true);
    show(true, { byUser: true });
  } else if (!onQueueRoute()) {
    _entered = true;
    location.hash = HASH;
  }
}

export function closeQueue() {
  if (WIDE.matches) {
    remember(false);
    show(false);
  } else if (_entered) {
    history.back();
  } else {
    location.replace(`#/${_route()}`);
  }
}

/** First in the hashchange of app.js. True: only the panel opened or closed, the tab under it stays. */
export function handleQueueRoute(activeView, nextView) {
  if (onQueueRoute()) {
    if (WIDE.matches) {
      history.replaceState(null, "", `#/${_route()}`);
      remember(true);
    }
    show(true, { byUser: true });
    return true;
  }
  if (WIDE.matches || !isQueueOpen()) return false;
  _entered = false;
  show(false);
  return nextView === activeView;
}

// Runs inside activateView(), before the playlist draws itself.
function onViewChange() {
  if (onPlaylistTab()) show(false);
  else if (WIDE.matches && remembered() && !isQueueOpen()) show(true);
}

function onWidthChange() {
  if (WIDE.matches && onQueueRoute()) {
    history.replaceState(null, "", `#/${_route()}`);
    remember(true);
  }
  _entered = false;
  show(WIDE.matches ? remembered() : onQueueRoute());
}

function attachSwipeDown(head) {
  let from = null;
  const panel = el("queuePanel");
  head.addEventListener("touchstart", (e) => {
    from = WIDE.matches || e.touches.length !== 1 ? null : { x: e.touches[0].clientX, y: e.touches[0].clientY };
  }, { passive: true });
  head.addEventListener("touchmove", (e) => {
    if (!from) return;
    const dy = e.touches[0].clientY - from.y;
    if (Math.abs(e.touches[0].clientX - from.x) > Math.abs(dy)) return;
    if (e.cancelable) e.preventDefault();
    panel.style.transform = dy > 0 ? `translateY(${dy}px)` : "";
  }, { passive: false });
  const end = (e) => {
    if (!from) return;
    const dy = (e.changedTouches[0]?.clientY ?? from.y) - from.y;
    const dx = Math.abs((e.changedTouches[0]?.clientX ?? from.x) - from.x);
    from = null;
    if (e.type === "touchend" && dy > CLOSE_SWIPE && dy > dx) closeQueue();
    else panel.style.transform = "";
  };
  head.addEventListener("touchend", end);
  head.addEventListener("touchcancel", end);
}

function onEscape(e) {
  if (e.key !== "Escape" || e.defaultPrevented || !root.classList.contains("queue-over")) return;
  if (e.target?.closest?.("input, textarea") || document.body.classList.contains("has-action-bar")) return;
  if (document.querySelector(".modal:not([hidden]), .lib-ctx-menu, .lib-folder-dropdown")) return;
  closeQueue();
}

/** currentTab(): the tab to be under the panel. Runs after the first activateView(). */
export function initQueuePanel(currentTab) {
  if (!el("queuePanel")) return;
  _route = currentTab;
  document.addEventListener("click", (e) => {
    if (e.target.closest("[data-queue-toggle]")) (isQueueOpen() ? closeQueue : openQueue)();
  });
  el("queueClose").addEventListener("click", closeQueue);
  el("queueScrim").addEventListener("click", closeQueue);
  document.addEventListener("keydown", onEscape, true);
  attachSwipeDown(el("queueHead"));
  WIDE.addEventListener("change", onWidthChange);
  window.addEventListener("sf:view_change", onViewChange);
  window.addEventListener("player:queue", syncButtons);
  onWidthChange();
}
