/**
 * Help module: a "?" hint mode + a short first-run onboarding tour.
 *
 * Hint mode reuses existing title / aria-label attributes already present on
 * the UI, so it stays in sync with the app automatically — no separate FAQ to
 * maintain. On touch devices native title tooltips never show (no hover); this
 * mode revives them via tap.
 *
 * The tour highlights a handful of key elements once on first launch.
 */

import { L } from "./i18n.js";
import { uiZoom } from "./ui-utils.js";
import { initBurgerMenu, openBurger, closeBurger } from "../burger-menu.js";
import { canPrompt, promptInstall } from "./pwa-install.js";

const TOUR_DONE_KEY = "sf_help_tour_done";

// Collapsible sections inside the burger drawer: [header, body].
const BURGER_SECTIONS = [
  ["#drawerDevicesHeader", "#drawerDevicesBody"],
  ["#drawerSharesHeader", "#drawerSharesBody"],
  ["#drawerVizHeader", "#drawerVizBody"],
  ["#drawerPlaybackHeader", "#drawerPlaybackBody"],
  ["#drawerSystemHeader", "#drawerSystemBody"],
];

// Tour steps, content-first: welcome → nav tabs → player → playlist →
// settings drawer → hint mode → PWA. Keep this list as the single source of
// truth — if the UI moves, only the selectors here change. Flags: `intro` is a
// centered welcome bubble (no spotlight), `burger` opens the drawer, `section`
// expands that drawer body (others collapse), `route` switches view first,
// `player` temporarily reveals the (possibly hidden) player bar, `pwa` is the
// special install step.
const TOUR_STEPS = [
  { intro: true, key: "help.tour.intro" },
  { intro: true, demo: true, key: window.SF_EDITION?.play ? "help.tour.play" : "help.tour.demo" },
  { sel: "#navTabs", key: "help.tour.nav" },
  { sel: '[data-tab="playlist"]', key: "help.tour.playlisttab", anchor: "#navTabs" },
  { sel: '[data-tab="search"]', key: "help.tour.search", anchor: "#navTabs" },
  { sel: '[data-tab="charts"]', key: "help.tour.charts", anchor: "#navTabs" },
  { sel: '[data-tab="downloads"]', key: "help.tour.downloads", anchor: "#navTabs" },
  // Player group: when nothing plays the bar is translated offscreen — the
  // `player` flag slides it in for the duration of the tour.
  { sel: "#playerBar", key: "help.tour.player", player: true },
  { sel: "#playerMode", key: "help.tour.mode", player: true },
  { sel: "#playerQueue", key: "help.tour.queue", player: true },
  { sel: "#playerSpeed", key: "help.tour.speed", player: true },
  { sel: "#playerSearchTitle", key: "help.tour.playersearch", player: true },
  { sel: "#playerEqualizer", key: "help.tour.eq", player: true },
  { sel: "#player18plus", key: "help.tour.18plus", player: true },
  // Cache button lives in the playlist view — navigate there first.
  { sel: "#playlistCacheBtn", key: "help.tour.cache", route: "playlist" },
  { sel: "#settingsBtn", key: window.SF_EDITION?.play ? "help.tour.burger_play" : "help.tour.burger" },
  { sel: "#drawerDevicesHeader", key: "help.tour.devices", burger: true, section: "#drawerDevicesBody" },
  { sel: "#drawerSharesHeader", key: "help.tour.shares", burger: true, section: "#drawerSharesBody" },
  { sel: "#visualizerSelect", key: "help.tour.viz", burger: true, section: "#drawerVizBody" },
  { sel: "#powerSaveToggle", key: "help.tour.powersave", burger: true, section: "#drawerVizBody" },
  { sel: "#drawerPlaybackHeader", key: "help.tour.playback", burger: true, section: "#drawerPlaybackBody" },
  { sel: "#langSelect", key: "help.tour.language", burger: true, section: "#drawerSystemBody" },
  { sel: "#cacheSection", key: "help.tour.burgercache", burger: true },
  { sel: "#drawerHelpItem", key: "help.tour.help", burger: true },
  { sel: "#helpModeBtn", key: "help.tour.hintbtn" },
  // Play: how music gets in. The panel is opened for the step, like a click on Sources.
  { sel: "#lfsAddBtn", key: "help.tour.sources", route: "downloads", sources: true },
  // Offer to install the PWA (only if the browser provided an install prompt).
  { pwa: true, key: "help.tour.pwa" },
];

let _hintMode = false;
let _tourSourcesWasHidden = null; // panel state before the tour opened it
let _root = null; // overlay container, lazily created

function _ensureRoot() {
  if (_root) return _root;
  _root = document.createElement("div");
  _root.className = "help-overlay";
  _root.hidden = true;
  _root.innerHTML = `
    <div class="help-dim"></div>
    <div class="help-spotlight" hidden></div>
    <div class="help-bubble" hidden role="dialog" aria-live="polite"></div>
  `;
  document.body.appendChild(_root);
  return _root;
}

function _tourDone() {
  try {
    return localStorage.getItem(TOUR_DONE_KEY) === "1";
  } catch {
    return false;
  }
}

function _markTourDone() {
  try {
    localStorage.setItem(TOUR_DONE_KEY, "1");
  } catch {}
}

function _isVisible(el) {
  if (!el) return false;
  const style = window.getComputedStyle(el);
  if (style.display === "none" || style.visibility === "hidden") return false;
  const rect = el.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

// Visual viewport when available — on Android the layout viewport can differ
// (URL bar, gesture nav), and a bubble placed against innerHeight may land
// under the browser chrome.
function _vw() {
  return window.visualViewport?.width || window.innerWidth;
}

function _vh() {
  return window.visualViewport?.height || window.innerHeight;
}

// True when the element's rect intersects the viewport. A fixed element
// translated offscreen (e.g. the hidden player bar) passes _isVisible but
// fails this — spotlighting it would paint the bubble around empty space.
function _isOnScreen(el) {
  const r = el.getBoundingClientRect();
  return r.bottom > 0 && r.right > 0 && r.top < _vh() && r.left < _vw();
}

function _layoutRect(el, zoom) {
  const r = el.getBoundingClientRect();
  return {
    top: r.top / zoom, bottom: r.bottom / zoom, left: r.left / zoom,
    width: r.width / zoom, height: r.height / zoom,
  };
}

// Place spotlight box + bubble around the given element.
// anchor: centre the bubble on this element instead (one row of tabs keeps the
// bubble still while only the spotlight walks along it).
function _positionAround(el, bubble, spotlight, anchor = null) {
  // Rects are visual px, styles are layout px zoomed again.
  const zoom = uiZoom();
  const r = _layoutRect(el, zoom);
  const a = anchor ? _layoutRect(anchor, zoom) : r;
  const pad = 6;
  // Spotlight's own box-shadow casts the backdrop, so flatten the dim layer
  // to avoid double-darkening the highlighted element.
  _root?.classList.add("help-overlay--spot");
  spotlight.hidden = false;
  spotlight.style.top = `${r.top - pad}px`;
  spotlight.style.left = `${r.left - pad}px`;
  spotlight.style.width = `${r.width + pad * 2}px`;
  spotlight.style.height = `${r.height + pad * 2}px`;

  // Show bubble first to measure it, then clamp into the viewport.
  bubble.hidden = false;
  const bw = bubble.offsetWidth;
  const bh = bubble.offsetHeight;
  const gap = 12;
  const vw = _vw() / zoom;
  const vh = _vh() / zoom;

  let top = r.bottom + gap;
  if (top + bh > vh - 8) top = r.top - gap - bh; // flip above if no room below
  // Hard clamp: the bubble must stay fully on screen no matter what.
  top = Math.max(8, Math.min(top, vh - bh - 8));

  let left = a.left + a.width / 2 - bw / 2;
  left = Math.max(8, Math.min(left, vw - bw - 8));

  bubble.style.top = `${top}px`;
  bubble.style.left = `${left}px`;
}

function _hideSpotlight(spotlight) {
  spotlight.hidden = true;
  _root?.classList.remove("help-overlay--spot");
}

/* ---------------- Hint mode ---------------- */

function _hintText(el) {
  const withHint = el.closest("[title], [aria-label], [data-i18n-title]");
  if (!withHint) return null;
  // title is already localized by i18n.translatePage(); prefer it, then aria-label.
  const title = withHint.getAttribute("title");
  if (title && title.trim()) return title.trim();
  const aria = withHint.getAttribute("aria-label");
  if (aria && aria.trim()) return aria.trim();
  return null;
}

function _onHintClick(e) {
  const root = _ensureRoot();
  const bubble = root.querySelector(".help-bubble");
  const spotlight = root.querySelector(".help-spotlight");

  // Let clicks inside the bubble (e.g. the restart-tour link) act normally.
  if (e.target.closest(".help-bubble")) return;

  // Clicking the "?" button itself or the dim layer exits the mode.
  if (e.target.closest("#helpModeBtn") || e.target.classList.contains("help-dim")) {
    e.preventDefault();
    e.stopPropagation();
    exitHintMode();
    return;
  }

  // Swallow the click so the underlying control does not act.
  e.preventDefault();
  e.stopPropagation();
  if (typeof e.stopImmediatePropagation === "function") e.stopImmediatePropagation();

  const target = e.target.closest("[title], [aria-label], [data-i18n-title]");
  if (!target || target.closest(".help-overlay")) {
    bubble.hidden = true;
    _hideSpotlight(spotlight);
    return;
  }
  const text = _hintText(target) || L("help.no_hint");
  bubble.className = "help-bubble help-bubble--hint";
  bubble.textContent = text;
  _positionAround(target, bubble, spotlight);
}

// Controls that act on press (sliders, drag handles, the EQ outside-click) must
// not fire either — but touchstart keeps its default, or the synthetic click
// that shows the hint never happens.
function _swallowInteraction(e) {
  if (e.target.closest(".help-bubble")) return;
  e.stopPropagation();
  if (typeof e.stopImmediatePropagation === "function") e.stopImmediatePropagation();
  if (e.type !== "touchstart") e.preventDefault();
}

function _onHintKey(e) {
  if (e.key === "Escape") exitHintMode();
}

function enterHintMode() {
  if (_hintMode) return;
  _hintMode = true;
  const root = _ensureRoot();
  root.hidden = false;
  root.classList.add("help-overlay--hint");
  const bubble = root.querySelector(".help-bubble");
  const spotlight = root.querySelector(".help-spotlight");
  _hideSpotlight(spotlight);
  bubble.className = "help-bubble help-bubble--hint help-bubble--center";
  bubble.innerHTML = `
    <div class="help-bubble-text"></div>
    <button type="button" class="help-link help-restart-tour"></button>
  `;
  bubble.querySelector(".help-bubble-text").textContent = L("help.mode_hint");
  const restart = bubble.querySelector(".help-restart-tour");
  restart.textContent = L("help.restart_tour");
  restart.onclick = (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    exitHintMode();
    startTour();
  };
  bubble.hidden = false;
  bubble.style.top = "";
  bubble.style.left = "";

  document.getElementById("helpModeBtn")?.classList.add("active");
  // Capture-phase listener intercepts taps before the real controls.
  document.addEventListener("click", _onHintClick, true);
  document.addEventListener("mousedown", _swallowInteraction, true);
  document.addEventListener("pointerdown", _swallowInteraction, true);
  document.addEventListener("touchstart", _swallowInteraction, { capture: true, passive: true });
  document.addEventListener("keydown", _onHintKey, true);
}

function exitHintMode() {
  if (!_hintMode) return;
  _hintMode = false;
  document.removeEventListener("click", _onHintClick, true);
  document.removeEventListener("mousedown", _swallowInteraction, true);
  document.removeEventListener("pointerdown", _swallowInteraction, true);
  document.removeEventListener("touchstart", _swallowInteraction, { capture: true });
  document.removeEventListener("keydown", _onHintKey, true);
  document.getElementById("helpModeBtn")?.classList.remove("active");
  const root = _ensureRoot();
  root.classList.remove("help-overlay--hint");
  root.hidden = true;
  const bubble = root.querySelector(".help-bubble");
  const spotlight = root.querySelector(".help-spotlight");
  bubble.hidden = true;
  bubble.classList.remove("help-bubble--center");
  _hideSpotlight(spotlight);
}

function toggleHintMode() {
  if (_hintMode) exitHintMode();
  else {
    if (_tourActive) endTour();
    enterHintMode();
  }
}

/* ---------------- Onboarding tour ---------------- */

let _tourActive = false;
let _tourIdx = 0;
let _tourSteps = [];
let _tourReturnHash = null;
let _curStep = null;

function _raf2() {
  return new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
}

function _wait(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function _ensureBurgerReady() {
  try {
    // Prefer app.js's full init (burger + settings panel: populates the
    // visualizer select, binds toggles). Fall back to bare DOM insertion.
    if (typeof window.__sfEnsureBurgerReady === "function") {
      await window.__sfEnsureBurgerReady();
    } else {
      await initBurgerMenu();
    }
  } catch {}
}

function _isBurgerOpen() {
  return document.body.classList.contains("drawer-open");
}

async function _ensureBurgerOpen() {
  await _ensureBurgerReady();
  if (!_isBurgerOpen()) {
    openBurger();
    await _wait(380); // let the drawer slide-in animation (.35s) finish
  } else {
    await _raf2();
  }
}

function _closeBurgerIfOpen() {
  if (!_isBurgerOpen()) return false;
  closeBurger();
  return true;
}

// The player bar is translated offscreen while nothing plays. For the player
// steps we slide it in temporarily and put it back at the end of the tour
// (unless real playback made it visible meanwhile).
let _playerRevealed = false;

async function _ensurePlayerShown() {
  const bar = document.getElementById("playerBar");
  if (!bar || bar.classList.contains("is-visible")) return;
  bar.classList.add("is-visible");
  _playerRevealed = true;
  await _wait(350); // slide-up transition is .3s
}

function _unrevealPlayer() {
  if (!_playerRevealed) return;
  _playerRevealed = false;
  // Real playback started during the tour — the bar is legitimately visible now.
  if (document.body.classList.contains("player-active")) return;
  document.getElementById("playerBar")?.classList.remove("is-visible");
}

// Expand one drawer section, collapse the rest, so the content fits on screen.
function _openBurgerSection(bodyId) {
  for (const [h, b] of BURGER_SECTIONS) {
    const body = document.querySelector(b);
    if (!body) continue;
    const open = b === bodyId;
    body.hidden = !open;
    document.querySelector(h)?.setAttribute("aria-expanded", String(open));
  }
}

function _gotoRoute(route) {
  return new Promise((res) => {
    if (location.hash.includes(route)) return res();
    const onChange = () => {
      window.removeEventListener("hashchange", onChange);
      requestAnimationFrame(res);
    };
    window.addEventListener("hashchange", onChange);
    location.hash = "#/" + route;
  });
}

function _advance() {
  _tourIdx++;
  if (_tourIdx >= _tourSteps.length) return endTour();
  _showStep();
}

async function _showStep() {
  const step = _tourSteps[_tourIdx];
  if (!step) return endTour();
  if (step.pwa) return _renderPwaStep();
  if (step.intro) return _renderIntroStep();

  // Prepare the surrounding UI for this step.
  if (step.burger) {
    await _ensureBurgerOpen();
    _openBurgerSection(step.section || null);
  } else if (_closeBurgerIfOpen()) {
    await _wait(380); // let the drawer slide-out finish before measuring
  }
  if (step.player) await _ensurePlayerShown();
  if (step.route) await _gotoRoute(step.route);
  if (step.sources) {
    const lib = await import("./library.js");
    const was = await lib.openSourcesForTour();
    if (_tourSourcesWasHidden === null) _tourSourcesWasHidden = was;
  }
  await _raf2();

  if (!_tourActive) return; // cancelled while awaiting

  const el = document.querySelector(step.sel);
  if (!_isVisible(el)) return _advance();

  // Instant scroll so the element's final position is settled before measuring.
  el.scrollIntoView({ block: "center", behavior: "auto" });
  await _raf2();
  if (!_tourActive) return;
  // Fixed offscreen elements can't be scrolled into view — skip, never paint
  // a spotlight (and bubble) around something the user cannot see.
  if (!_isOnScreen(el)) return _advance();
  _curStep = step;
  _paintStep(step, el);
}

function _paintStep(step, el) {
  const root = _ensureRoot();
  const bubble = root.querySelector(".help-bubble");
  const spotlight = root.querySelector(".help-spotlight");
  const isLast = _tourIdx === _tourSteps.length - 1;

  bubble.className = "help-bubble help-bubble--tour";
  bubble.innerHTML = `
    <div class="help-bubble-text"></div>
    <div class="help-bubble-foot">
      <span class="help-bubble-count"></span>
      <div class="help-bubble-actions">
        <button type="button" class="btn btn-ghost help-btn-skip"></button>
        <button type="button" class="btn btn-primary help-btn-next"></button>
      </div>
    </div>
  `;
  bubble.querySelector(".help-bubble-text").textContent = L(step.key);
  bubble.querySelector(".help-bubble-count").textContent = L("help.step_of", {
    cur: _tourIdx + 1,
    total: _tourSteps.length,
  });
  bubble.querySelector(".help-btn-skip").textContent = L("help.skip");
  bubble.querySelector(".help-btn-next").textContent = isLast ? L("help.done") : L("help.next");
  bubble.querySelector(".help-btn-skip").onclick = () => endTour();
  bubble.querySelector(".help-btn-next").onclick = () => _advance();

  _positionAround(el, bubble, spotlight, step.anchor ? document.querySelector(step.anchor) : null);
}

// First step: centered welcome bubble, no spotlight.
function _renderIntroStep() {
  const root = _ensureRoot();
  const bubble = root.querySelector(".help-bubble");
  const spotlight = root.querySelector(".help-spotlight");
  _hideSpotlight(spotlight);
  _curStep = null;

  bubble.className = "help-bubble help-bubble--tour help-bubble--center";
  bubble.innerHTML = `
    <div class="help-bubble-text"></div>
    <div class="help-bubble-foot">
      <span class="help-bubble-count"></span>
      <div class="help-bubble-actions">
        <button type="button" class="btn btn-ghost help-btn-skip"></button>
        <button type="button" class="btn btn-primary help-btn-next"></button>
      </div>
    </div>
  `;
  bubble.querySelector(".help-bubble-text").textContent = L(_tourSteps[_tourIdx].key);
  bubble.querySelector(".help-bubble-count").textContent = L("help.step_of", {
    cur: _tourIdx + 1,
    total: _tourSteps.length,
  });
  bubble.querySelector(".help-btn-skip").textContent = L("help.skip");
  bubble.querySelector(".help-btn-next").textContent = L("help.next");
  bubble.querySelector(".help-btn-skip").onclick = () => endTour();
  bubble.querySelector(".help-btn-next").onclick = () => _advance();
  bubble.hidden = false;
  bubble.style.top = "";
  bubble.style.left = "";
}

// Final step: offer PWA install via the captured browser prompt.
function _renderPwaStep() {
  const root = _ensureRoot();
  const bubble = root.querySelector(".help-bubble");
  const spotlight = root.querySelector(".help-spotlight");
  _closeBurgerIfOpen();
  _hideSpotlight(spotlight);
  _curStep = null;

  bubble.className = "help-bubble help-bubble--tour help-bubble--center";
  bubble.innerHTML = `
    <div class="help-bubble-text"></div>
    <div class="help-bubble-foot">
      <span class="help-bubble-count"></span>
      <div class="help-bubble-actions">
        <button type="button" class="btn btn-ghost help-btn-skip"></button>
        <button type="button" class="btn btn-primary help-btn-install"></button>
      </div>
    </div>
  `;
  bubble.querySelector(".help-bubble-text").textContent = L("help.tour.pwa");
  bubble.querySelector(".help-bubble-count").textContent = L("help.step_of", {
    cur: _tourIdx + 1,
    total: _tourSteps.length,
  });
  bubble.querySelector(".help-btn-skip").textContent = L("help.done");
  bubble.querySelector(".help-btn-install").textContent = L("help.install");
  bubble.querySelector(".help-btn-skip").onclick = () => endTour();
  bubble.querySelector(".help-btn-install").onclick = async () => {
    await promptInstall();
    endTour();
  };
  bubble.hidden = false;
  bubble.style.top = "";
  bubble.style.left = "";
}

function _gatedOff(el) {
  for (let n = el; n && n !== document.body; n = n.parentElement) {
    if (n.style?.display === "none") return true;
  }
  return false;
}

async function startTour() {
  if (_tourActive) return;
  if (_hintMode) exitHintMode();
  await _ensureBurgerReady(); // make burger selectors resolvable before filtering
  const demo = !!window.SF_EDITION?.demo;
  _tourSteps = TOUR_STEPS.filter((s) => {
    if (s.demo) return demo;
    if (s.pwa) return canPrompt();
    if (s.intro) return true;
    if (s.sources) return !!window.SF_EDITION?.play;
    const el = document.querySelector(s.sel);
    // Tabs hidden in this install (search and charts without plugins, the demo)
    // drop out of the count too, so the tour never points at nothing or skips numbers.
    if (el && !s.burger && !s.player && !s.route && !el.getClientRects().length) return false;
    // A player or drawer control switched off for this install (18+ and server-only
    // sections in play) is not toured either: the gates hide it with display:none.
    if (el && (s.player || s.burger) && _gatedOff(el)) return false;
    return !!el;
  });
  if (!_tourSteps.length) return;
  _tourActive = true;
  _tourIdx = 0;
  _tourReturnHash = location.hash; // restore the route the user was on
  const root = _ensureRoot();
  root.hidden = false;
  root.classList.add("help-overlay--tour");
  _showStep();
}

function endTour() {
  if (!_tourActive) return;
  _tourActive = false;
  _curStep = null;
  _markTourDone();
  _closeBurgerIfOpen();
  _unrevealPlayer();
  if (_tourSourcesWasHidden !== null) {
    const was = _tourSourcesWasHidden;
    _tourSourcesWasHidden = null;
    import("./library.js").then((lib) => lib.setSourcesHidden(was));
  }
  const root = _ensureRoot();
  root.classList.remove("help-overlay--tour");
  root.hidden = true;
  const bubble = root.querySelector(".help-bubble");
  const spotlight = root.querySelector(".help-spotlight");
  bubble.hidden = true;
  bubble.classList.remove("help-bubble--center");
  _hideSpotlight(spotlight);
  // An empty playlist is a dead end after the tour: the library is where music gets added.
  let target = _tourReturnHash;
  const queueEmpty = document.getElementById("playlistEmptyHint")?.hidden === false;
  if (queueEmpty && (!target || target === "#/" || target.includes("playlist"))) target = "#/downloads";
  if (target != null && location.hash !== target) location.hash = target;
  _tourReturnHash = null;
}

/* ---------------- Init ---------------- */

export function initHelp() {
  document.getElementById("helpModeBtn")?.addEventListener("click", (e) => {
    e.stopPropagation();
    toggleHintMode();
  });

  // The "Help" item inside the burger restarts the tour (burger is lazy → delegate).
  document.addEventListener("click", (e) => {
    if (e.target.closest("#drawerHelpItem")) {
      e.preventDefault();
      closeBurger();
      startTour();
    }
  });

  window.addEventListener("sf:help_start_tour", () => startTour());

  // Reposition the current step on resize (re-measure only, no re-prep).
  // On Android the visual viewport changes independently (URL bar collapse,
  // gesture nav) without a window resize — listen to both.
  const _reposition = () => {
    if (_tourActive && _curStep) {
      const el = document.querySelector(_curStep.sel);
      if (_isVisible(el)) _paintStep(_curStep, el);
    }
  };
  window.addEventListener("resize", _reposition, { passive: true });
  window.visualViewport?.addEventListener("resize", _reposition, { passive: true });

  // First-run tour. Wait until session + route restore finished (storageReady),
  // so the tour does not fight `location.hash`/restore during boot — otherwise
  // the restored track/route gets stomped and the visualizer never starts. Cap
  // the wait so a slow/hung storage fetch still lets the tour appear.
  if (!_tourDone()) {
    const ready = window.__sfStorageReady || Promise.resolve();
    const guard = new Promise((r) => setTimeout(r, 8000));
    Promise.race([ready, guard]).then(() => {
      if (_tourDone()) return; // tour may have been started/finished meanwhile
      requestAnimationFrame(() => requestAnimationFrame(() => startTour()));
    });
  }
}

export { startTour, toggleHintMode };
