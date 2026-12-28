/**
 * SonaFlow - Main Entry Point
 */

import { playTrack, getCurrentTrack, isCurrentPaused } from "./player.js";
import { rememberUserRole } from "./modules/active-user.js";
import { applyUserRights, initUserRights } from "./modules/user-rights.js";
import { state as playerState, tracePlayback, trackRef, libraryMetaFor } from "./player/state.js";
import { libState, authState } from "./modules/state.js";
import { 
  connectWs,
  isWsOpen,
  setRefreshLibraryFn 
} from "./modules/ws.js";
import { wire, initNetworkGate } from "./modules/network-gate.js";
import { connect as connectBus, checkOpen as isBusOpen, wantsConnection as wantsBus } from "./modules/remote/bus.js";
import { 
  initStorageSync, 
  loadUserStorage, 
  Settings,
  setPlayerHandlers,
  scheduleStorageSave,
  saveStorageSoon
} from "./modules/storage-sync.js";
import { 
  getPlayerSessionState, 
  getPlayerPositionState,
  restorePlayerSessionState 
} from "./player.js";
import { applyActiveVisualizerStyle } from "./player/visualizer-bridge.js";
import * as equalizer from "./player/equalizer.js";
import { initPlayerLayout } from "./player/player-layout.js";
import {
  runSearch,
  restoreSearchSession,
  setApplyDownloadedStateFn as setApplySearchFn
} from "./modules/search.js";
import {
  refreshLibrary,
  initLibraryListeners,
  renderLibraryList,
  updateLibBadge,
  _rebuildDownloadedMap,
  _applyDownloadedState,
  confirmTracksCache,
  warmLibrarySearchIndex,
  openTrackDetailsModal
} from "./modules/library.js";
import {
  setLibraryFns,
  initLabelsListeners,
  loadLabels,
  renderFolderTabs
} from "./modules/labels.js";
import { refreshProviders, renderPillsPlaceholder } from "./modules/providers.js";
import { canSearch, canAcquire, canCharts, canStore } from "./modules/capabilities.js";
import { initCustomSelects, makeRelPath } from "./modules/ui-utils.js";import { fetchWithCsrf, getCookie, canMarkAdult } from "./utils.js";
import { initBurgerMenu, openBurger } from "./burger-menu.js";
import { initSettingsPanel } from "./settings-panel.js";
import { initPlaylistView } from "./modules/playlist.js";
import { handleQueueRoute, initQueuePanel } from "./modules/queue-panel.js";
import { initTrackCarry } from "./modules/track-carry.js";
import { initCoverBeat } from "./modules/cover-beat.js";
import { initPlayWaves } from "./player/play-waves.js";
import { init as initBrowserTrackCache } from "./modules/browser-track-cache.js";
import { init as initBrowserImageCache, warmRememberedCovers } from "./modules/browser-image-cache.js";
import { translatePage, getCurrentLang } from "./modules/i18n.js";
import { markTrackLoading, setDownloadFormat } from "./modules/track-ui.js";
import { initHelp } from "./modules/help.js";


const $ = (sel, root = document) => root.querySelector(sel);

// --- Edition gating ---
const ED = window.SF_EDITION || {};
const FEATURES = ED.features || {};
const featureOn = (name) => FEATURES[name] !== false;
// Build manifest vs license: a feature stripped from the build is absent (hide),
// a feature present-but-license-locked is greyed with a PRO badge (upsell).
const BUILD_FEATURES = ED.features_build || FEATURES;
const LOCKED = new Set(ED.locked || []);
const featureAbsent = (name) => BUILD_FEATURES[name] === false;
const featureLocked = (name) => LOCKED.has(name);

function loadFeature(name, path) {
  if (!featureOn(name)) return Promise.resolve(null);
  return import(path).catch((e) => {
    console.warn(`feature ${name} unavailable`, e);
    return null;
  });
}

// Hide/show UI whose edition feature is off or whose provider capability is
// absent. Runs at boot, after the drawer injects, and when providers change
// (so a freshly installed search provider reveals the Search tab live).
// data-lock-mode="disable": instead of a PRO badge overlay, keep the control
// visible/openable but disable its interactive parts (data-lock-keep exempts one,
// e.g. the toggle that opens the popup).
// Returns true when the element is gone rather than merely hidden: display:none
// on an <option> is not honoured everywhere, so a gated one is removed.
function hideGated(el) {
  if (el.tagName === "OPTION") {
    const sel = el.parentElement;
    el.remove();
    if (sel && !sel.value && sel.options.length) sel.selectedIndex = 0;
    return true;
  }
  el.style.display = "none";
  return false;
}

function setLockDisabled(el, on) {
  if (el.dataset.lockMode !== "disable") return;
  el.classList.toggle("lock-disabled", on);
  // Disable the element itself (when it's a control, e.g. the header button) and
  // any inner controls; a custom toggle (plain div) is neutralized by CSS.
  const ctrls = el.matches("input, button, select, textarea") ? [el] : [];
  el.querySelectorAll("input, button, select, textarea").forEach((c) => ctrls.push(c));
  ctrls.forEach((c) => { if (!c.hasAttribute("data-lock-keep")) c.disabled = on; });
}

// What a [data-capability] element waits for. Unknown name = always shown.
const CAPABILITY_CHECKS = { search: canSearch, acquire: canAcquire, storage: canStore, charts: canCharts };

// The demo greys what it cannot run with its own badge instead of PRO.
const LOCK_CLASS = window.SF_EDITION?.demo ? "demo-locked" : "pro-locked";

function applyEditionGates(root = document) {
  // Both attributes share one rule: absent from the build -> hide; present but
  // license-locked -> grey + PRO badge (or disable, see data-lock-mode); else show.
  // Gated elements start hidden in CSS and are revealed only once checked here
  // (data-gate-checked). Without that they render visible first and this pass
  // removes them a moment later — the flash of API keys and server-only controls
  // when the admin panel opens on a native build.
  root.querySelectorAll("[data-edition-feature], [data-pro-lock]").forEach((el) => {
    // Several names = visible when ANY of them is in the build (the Providers
    // tab serves built-in providers and plugin-installed ones alike).
    const names = (el.dataset.editionFeature || el.dataset.proLock).split(/\s+/).filter(Boolean);
    const present = names.filter((n) => !featureAbsent(n));
    el.dataset.gateChecked = "1";
    if (!present.length) {
      if (hideGated(el)) return;
      el.classList.remove(LOCK_CLASS);
      setLockDisabled(el, false);
    } else if (present.every(featureLocked)) {
      el.style.display = "";
      if (el.dataset.lockMode === "disable") {
        el.classList.remove(LOCK_CLASS);
        setLockDisabled(el, true);
      } else {
        el.classList.add(LOCK_CLASS);
      }
    } else {
      el.style.display = "";
      el.classList.remove(LOCK_CLASS);
      setLockDisabled(el, false);
    }
  });
  // Shown in the demo but not usable there: same grey + DEMO badge.
  if (window.SF_EDITION?.demo) {
    root.querySelectorAll("[data-demo-lock]").forEach((el) => el.classList.add("demo-locked"));
  }
  // The pass above reveals by edition and re-runs after setupAdminLogic hid the
  // admin-only tabs, which put Plugins and Charts back for non-admin roles.
  const role = window._me?.role;
  if (role && role !== "admin") {
    root.querySelectorAll('[data-admin-only="true"]').forEach((el) => { el.style.display = "none"; });
  }
  // Only meaningful with a server behind us: users, API keys, the track cache.
  // A native shell running local-only reports SF_EDITION.sf_server = false.
  const hasServer = window.SF_EDITION?.sf_server !== false;
  root.querySelectorAll("[data-server-only]").forEach((el) => {
    el.dataset.gateChecked = "1";
    el.style.display = hasServer ? "" : "none";
  });
  root.querySelectorAll("[data-capability]").forEach((el) => {
    el.dataset.gateChecked = "1";
    const check = CAPABILITY_CHECKS[el.dataset.capability];
    const ok = !check || check();
    // This pass only ever hides: an element the edition gate above already hid
    // (it carries data-edition-feature too) must not come back here.
    if (!ok) el.style.display = "none";
    else if (!el.dataset.editionFeature && !el.dataset.proLock) el.style.display = "";
    // Capabilities flip at runtime (a plugin gets installed), so nothing is
    // removed here. An <option> is hidden AND disabled: display:none on one is
    // not honoured everywhere, `hidden` is, and both are reversible. A greyed
    // plugin's source in the audio-source list is not a teaser — it lives in the
    // plugin, and without it the option means nothing.
    if (el.tagName === "OPTION") {
      el.disabled = !ok;
      // Keep a selected-but-unavailable option visible: hiding it would leave
      // the control showing nothing while the server still has that setting.
      el.hidden = !ok && !el.selected;
    }
  });
  if (canSearch()) VALID_ROUTES.add("search");
  if (featureOn("charts_ui") && canCharts()) VALID_ROUTES.add("charts");
  else VALID_ROUTES.delete("charts");
  // The server-rendered marker for the header tabs; a plugin installed since
  // then makes it stale, so keep it in step with what we just decided.
  const off = [];
  if (!canSearch()) off.push("search");
  if (!(featureOn("charts_ui") && canCharts())) off.push("charts");
  if (off.length) document.documentElement.dataset.sfOff = off.join(" ");
  else delete document.documentElement.dataset.sfOff;
}
window.applyEditionGates = applyEditionGates;
window.addEventListener("sf:burger_ready", () => applyEditionGates());
window.addEventListener("sf:providers_names_changed", () => applyEditionGates());
window.addEventListener("sf:capabilities_changed", () => applyEditionGates());
window.addEventListener("sf:admin_rendered", (e) => applyEditionGates(e.detail?.root || document));

// Kick feature imports early; each is awaited/initialized at its original wiring point.
const _chartsFeature = loadFeature("charts_ui", "./features/charts-ui.js");
const _pwaFeature = loadFeature("pwa", "./features/pwa.js");
// With the feature off, skipping the import is not enough: a worker registered by
// an earlier build keeps serving cached responses and keeps offering "new version
// available". Native shells run with pwa off — there the shell is the cache.
if (!featureOn("pwa")) {
  (async () => {
    try {
      const regs = (await navigator.serviceWorker?.getRegistrations?.()) ?? [];
      await Promise.all(regs.map((reg) => reg.unregister().catch(() => false)));
      // Caches only after the worker is gone, or it may repopulate them.
      const keys = (await caches?.keys?.()) ?? [];
      await Promise.all(keys.map((key) => caches.delete(key).catch(() => false)));
    } catch {}
  })();
}
const _downloadsFeature = loadFeature("downloads_ui", "./features/downloads-actions.js");
let _chartsApi = null;
// Upsell is opt-in (demo/free mode): FEATURES.upsell defaults to false in full builds
if (FEATURES.upsell === true) {
  import("./features/upsell.js").then((m) => m.init()).catch(() => {});
}
if (ED.demo) {
  import("./modules/demo-client.js").then((m) => m.init()).catch(() => {});
}
if (ED.play) {
  import("./modules/demo-handoff.js").then((m) => m.init()).catch(() => {});
}
// License panel only exists in editions that use licensing
if (ED.license) {
  import("./modules/license.js").then((m) => m.init()).catch(() => {});
}
// Settings of features this edition does not have stay off.
import("./features/free-guard.js").then((m) => m.initFreeGuard()).catch(() => {});

// --- Cross-module wiring (Solving circular dependencies) ---
setLibraryFns(refreshLibrary, renderLibraryList, confirmTracksCache);
setRefreshLibraryFn(refreshLibrary);
setApplySearchFn(_applyDownloadedState);
_downloadsFeature.then((m) => m?.init());

// Safe wiring between the player and sync
setPlayerHandlers(
  getPlayerSessionState, 
  restorePlayerSessionState, 
  applyActiveVisualizerStyle,
  getPlayerPositionState
);

fetchWithCsrf("/api/download-format").then(r => r.json()).then(d => setDownloadFormat(d.format)).catch(() => {});

// Off the library tab the snapshot read used a fixed 3 s; on a slow start (5G,
// restore seek) sound began at ~2.9 s and the read landed in its first second,
// followed by an output underrun every time. Wait for the sound, then settle.
const AUDIO_SETTLE_MS = 2000;
const WARM_FALLBACK_MS = 3000;
const WARM_MAX_MS = 8000;
function _afterRestoredAudioSettles(fn) {
  let done = false;
  const run = () => {
    if (done) return;
    done = true;
    clearTimeout(cap);
    window.removeEventListener("player:play", onPlay);
    fn();
  };
  const onPlay = () => setTimeout(run, AUDIO_SETTLE_MS);
  const cap = setTimeout(run, Math.max(0, WARM_MAX_MS - performance.now()));
  // A fast start may have played before this subscription
  if (!isCurrentPaused()) onPlay();
  else window.addEventListener("player:play", onPlay, { once: true });
  // A session restored paused never plays on its own: nothing to wait for.
  setTimeout(() => {
    if (playerState.pendingRestart || playerState.pendingPaused === true || !playerState.currentTrack) run();
  }, Math.max(0, WARM_FALLBACK_MS - performance.now()));
}

// Children never mark tracks 18+, so the button is not theirs to see at all.
function _sync18plusButton() {
  const btn = document.getElementById("player18plus");
  if (btn) btn.style.display = authState.user?.role === "children" || !canMarkAdult() ? "none" : "";
}

initUserRights();
window._mePromise = window._mePromise || (async () => {
  try {
    const res = await fetch("/auth/me");
    // The page itself may come from the SW cache, so an expired session is caught here
    if (res.status === 401 && !window.isGuestShare) {
      if (window.SF_EDITION?.demo && !window.SF_EDITION?.play) {
        await (await import("./modules/demo-exit.js")).endDemoSession();
        return null;
      }
      location.replace("/login");
      return null;
    }
    if (!res.ok) return null;
    const me = await res.json();
    authState.user = me;
    window._me = me;
    rememberUserRole(me);
    applyUserRights(me);
    _sync18plusButton();
    return me;
  } catch (e) {
    console.warn("Auth check failed", e);
    return null;
  }
})();

initStorageSync();
equalizer.init();
const storageReady = loadUserStorage().catch((e) => console.warn("storage sync init failed", e));
// Exposed so the first-run help tour can wait for session + route restore before
// auto-starting — otherwise it fights `location.hash`/restore during boot.
window.__sfStorageReady = storageReady;
initBrowserTrackCache().catch((e) => console.warn("browser track cache init failed", e));
initBrowserImageCache().catch((e) => console.warn("browser image cache init failed", e));
initCustomSelects();
document.documentElement.lang = getCurrentLang();
translatePage();
wire({
  connectWs,
  isWsOpen,
  connectBus,
  isBusOpen,
  wantsBus,
  saveStorage: () => saveStorageSoon(),
  refreshProviders,
});
initNetworkGate();

_pwaFeature.then((m) => m?.init());

// --- Scroll Buttons ---
const btnScrollTop = $("#btnScrollTop");
const btnScrollBottom = $("#btnScrollBottom");
const scrollBtnsWrapper = $(".scroll-btns");

window.addEventListener("scroll", () => {
  if (window.scrollY > 300) {
    scrollBtnsWrapper.classList.add("visible");
  } else {
    scrollBtnsWrapper.classList.remove("visible");
  }
}, { passive: true });

btnScrollTop?.addEventListener("click", () => {
  window.scrollTo({ top: 0, behavior: "smooth" });
});

btnScrollBottom?.addEventListener("click", () => {
  window.scrollTo({ top: document.body.scrollHeight, behavior: "smooth" });
});

function cleanSearchQuery(query) {
  if (!query) return "";
  const trimmed = query.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const url = new URL(trimmed);
      // Providers name the parameters that identify an item; the rest is tracking noise.
      const params = window.SF_LINK_PARAMS || [];
      if (!params.length) return trimmed;
      const keep = new URLSearchParams();
      for (const k of params) {
        const val = url.searchParams.get(k);
        if (val) keep.set(k, val);
      }
      const qs = keep.toString();
      return `${url.protocol}//${url.host}${url.pathname}${qs ? `?${qs}` : ""}`;
    } catch (e) {
      return trimmed;
    }
  }
  return trimmed;
}

// --- Search Form ---
const form = $("#searchForm");
const input = $("#searchInput");
const searchInputClear = $("#searchInputClear");

restoreSearchSession();
if (searchInputClear) searchInputClear.hidden = !input?.value;

input?.addEventListener("input", () => {
  if (searchInputClear) searchInputClear.hidden = !input.value;
});

searchInputClear?.addEventListener("click", () => {
  input.value = "";
  searchInputClear.hidden = true;
  input.focus();
});

input?.addEventListener("paste", (e) => {
  const pastedText = (e.clipboardData || window.clipboardData).getData("text");
  const cleaned = cleanSearchQuery(pastedText);
  if (cleaned !== pastedText) {
    e.preventDefault();
    const start = input.selectionStart;
    const end = input.selectionEnd;
    const val = input.value;
    input.value = val.slice(0, start) + cleaned + val.slice(end);
    input.selectionStart = input.selectionEnd = start + cleaned.length;
    input.dispatchEvent(new Event("input"));
  }
});

form?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const q = cleanSearchQuery(input.value);
  if (input) input.value = q;
  if (!q) return;
  await runSearch(q);
});

// --- Tab Routing ---
const views = {
  playlist:  $('.view[data-view="playlist"]'),
  search:    $('[data-view="search"]'),
  charts:    $('[data-view="charts"]'),
  downloads: $('[data-view="downloads"]'),
  admin:     $('[data-view="admin"]'),
  lab:       $('[data-view="lab"]'),
};
const navTabs = document.querySelectorAll(".nav-tab");
const LAST_ROUTE_KEY = "sf_last_route";
const VALID_ROUTES = new Set(["playlist", "downloads", "admin", "lab"]);
if (canSearch()) VALID_ROUTES.add("search");
if (featureOn("charts_ui") && canCharts()) VALID_ROUTES.add("charts");

function getLastRoute() {
  try {
    const v = localStorage.getItem(LAST_ROUTE_KEY) || "";
    return VALID_ROUTES.has(v) ? v : "downloads";
  } catch {
    return "downloads";
  }
}

function setLastRoute(name) {
  if (!VALID_ROUTES.has(name)) return;
  try { localStorage.setItem(LAST_ROUTE_KEY, name); } catch {}
}

function currentRoute() {
  const h = location.hash.replace(/^#\/?/, "");
  return VALID_ROUTES.has(h) ? h : getLastRoute();
}

function activateView(name) {
  for (const [k, el] of Object.entries(views)) {
    if (el) el.hidden = k !== name;
  }
  for (const tab of navTabs) {
    tab.classList.toggle("active", tab.dataset.tab === name);
  }
  // Views are hidden, not unmounted: modules with render loops or pollers
  // (Lab) listen here to stop while another view is up.
  window.dispatchEvent(new CustomEvent("sf:view_change", { detail: { view: name } }));
  if (name === "playlist") {
    initPlaylistView();
  } else if (name === "downloads") {
    refreshLibrary({ tabEntry: true });
  } else if (name === "charts") {
    _chartsApi?.initChartsView();
  } else if (name === "admin") {
    import("./admin-ui.js").then(m => m.initAdminView());
  } else if (name === "lab") {
    import("./modules/lab.js").then(m => m.initLabView());
  }

  // Highlight current track in any view
  const cur = getCurrentTrack();
  if (cur && (name === "search" || name === "downloads" || name === "charts")) {
    const el = document.querySelector(
      `.track[data-provider="${CSS.escape(cur.provider)}"][data-source-id="${CSS.escape(cur.source_id)}"]`
    );
    if (el) {
      el.classList.add("is-playing");
      if (isCurrentPaused()) el.classList.add("is-paused");
    }
  }

  if (name === "search") {
    setTimeout(() => input?.focus(), 30);
  }
  setLastRoute(name);
}

function _activeViewFromDom() {
  for (const [k, el] of Object.entries(views)) {
    if (el && !el.hidden) return k;
  }
  return null;
}

let _routeGuardLock = false;
window.__sf_user_navigating = false;

window.addEventListener("click", (e) => {
  const link = e.target.closest("a");
  if (link) {
    const href = link.getAttribute("href") || "";
    if (href.startsWith("#/") && href !== "#/lab") {
      window.__sf_user_navigating = true;
      setTimeout(() => { window.__sf_user_navigating = false; }, 100);
    }
  }
}, true);

window.addEventListener("hashchange", () => {
  if (handleQueueRoute(_activeViewFromDom(), currentRoute())) {
    window.__sf_user_navigating = false;
    return;
  }
  if (_routeGuardLock) {
    _routeGuardLock = false;
    activateView(currentRoute());
    scheduleStorageSave();
    return;
  }

  const next = currentRoute();
  const active = _activeViewFromDom();
  const isDirectUserNav = window.__sf_user_navigating;
  window.__sf_user_navigating = false;

  if (active === "lab" && next !== "lab" && !isDirectUserNav && _triggerInPageBack()) {
    _routeGuardLock = true;
    window.location.hash = "#/lab";
    return;
  }

  activateView(next);
  scheduleStorageSave();
});

function _isVisibleAndEnabled(el) {
  if (!el) return false;
  if (el.disabled) return false;
  const style = window.getComputedStyle(el);
  if (style.display === "none" || style.visibility === "hidden") return false;
  if (el.offsetParent === null && style.position !== "fixed") return false;
  return true;
}

function _triggerInPageBack() {
  const selectors = [
    "[data-lph-back]",
    "[data-action='back']",
    ".btn-back",
    "#backBtn",
  ];
  for (const sel of selectors) {
    const btn = document.querySelector(sel);
    if (_isVisibleAndEnabled(btn)) {
      btn.click();
      return true;
    }
  }
  return false;
}

function _triggerInPageForward() {
  const event = new CustomEvent("sf:in_page_forward", { cancelable: true });
  window.dispatchEvent(event);
  if (event.defaultPrevented) return true;

  const selectors = [
    "[data-lph-forward]",
    "[data-action='forward']",
    ".btn-forward",
    "#forwardBtn",
  ];
  for (const sel of selectors) {
    const btn = document.querySelector(sel);
    if (_isVisibleAndEnabled(btn)) {
      btn.click();
      return true;
    }
  }
  return false;
}

// Mouse side buttons:
// 3 = Back (XButton1), 4 = Forward (XButton2)
function _suppressMouseSideButtons(e) {
  if (e.button !== 3 && e.button !== 4) return;
  if (e.cancelable) e.preventDefault();
  e.stopPropagation();
  if (typeof e.stopImmediatePropagation === "function") e.stopImmediatePropagation();
}

let _lastSideButtonActionTs = 0;
function _handleMouseSideButtonsAction(e) {
  if (e.button !== 3 && e.button !== 4) return;
  _suppressMouseSideButtons(e);
  const now = Date.now();
  if (now - _lastSideButtonActionTs < 180) {
    console.debug("[NAV][SIDE_BTN] dedup skip", { button: e.button, type: e.type, dt: now - _lastSideButtonActionTs });
    return;
  }
  _lastSideButtonActionTs = now;
  console.debug("[NAV][SIDE_BTN] action", { button: e.button, type: e.type, hash: window.location.hash });
  if (e.button === 3) {
    const consumed = _triggerInPageBack();
    console.debug("[NAV][SIDE_BTN] back", { consumed, hash: window.location.hash });
    if (!consumed) history.back();
  } else {
    const consumed = _triggerInPageForward();
    console.debug("[NAV][SIDE_BTN] forward", { consumed, hash: window.location.hash });
    if (!consumed) history.forward();
  }
}

window.addEventListener("mousedown", _handleMouseSideButtonsAction, true);
window.addEventListener("mouseup", _suppressMouseSideButtons, true);
window.addEventListener("auxclick", _suppressMouseSideButtons, true);

// --- Burger Menu + Settings Panel (eager init) ---
let burgerReady = null;
function ensureBurgerReady() {
  if (!burgerReady) {
    burgerReady = initBurgerMenu()
      .then(() => initSettingsPanel())
      .then(() => window.dispatchEvent(new CustomEvent("sf:burger_ready")))
      .catch((e) => {
        burgerReady = null;
        console.warn("burger menu init failed", e);
      });
  }
  return burgerReady;
}
// Expose for the help tour so it opens a fully-initialized drawer (settings panel
// populates the visualizer select, binds toggles, etc.).
window.__sfEnsureBurgerReady = ensureBurgerReady;

function runWhenIdle(fn, timeout = 1200) {
  if ("requestIdleCallback" in window) {
    window.requestIdleCallback(fn, { timeout });
    return;
  }
  setTimeout(fn, timeout);
}



$("#settingsBtn")?.addEventListener("click", async () => {
  await ensureBurgerReady();
  openBurger();
});

// --- Player Visibility Toggle ---
const playerToggleBtn = $("#playerToggleBtn");
if (playerToggleBtn) {
  const isMinimized = Settings.get("sf_player_minimized") === true;
  if (isMinimized) document.body.classList.add("player-minimized");
  
  playerToggleBtn.addEventListener("click", () => {
    const active = document.body.classList.toggle("player-minimized");
    Settings.set("sf_player_minimized", active);
    if (active) {
      import("./player/ui.js").then(m => {
        if (typeof m.setPlayerExpanded === "function") {
          m.setPlayerExpanded(false);
        }
      }).catch(e => console.warn("failed to collapse player on minimize", e));
    }
  });
}

// --- Storage Sync Button ---
document.addEventListener("click", (e) => {
  const btn = e.target.closest("#storageSyncBtn");
  if (btn) {
    if (ED.features?.sync === false) return;  // Pro feature — inert in free
    const isCurrentSync = Settings.get("sf_storage_mode") === "sync";
    Settings.set("sf_storage_mode", isCurrentSync ? "local" : "sync");
  }
});

// Extra event listener for instant UI updates
window.addEventListener("sf:storage_mode_change", (e) => {
  const isActive = e.detail === "sync";
  document.querySelectorAll("#storageSyncBtn").forEach(btn => {
    btn.classList.toggle("on", isActive);
    btn.dataset.active = isActive ? "true" : "false";
  });
});

// --- Player Integration ---
window.addEventListener("player:play", (e) => {
  const track = e.detail;
  if (!track) return;
  tracePlayback("app.event.player:play", { track: trackRef(track) });

  scheduleStorageSave();
  window.dispatchEvent(new CustomEvent("sf:cache_updated"));

  // Clear stale state from other tracks
  document.querySelectorAll(".track.is-playing, .track.is-paused").forEach(t => {
    t.classList.remove("is-playing", "is-paused");
  });
  // The loading state is managed by a separate player:loading handler, leave it alone here

  const els = document.querySelectorAll(
    `.track[data-provider="${CSS.escape(track.provider)}"][data-source-id="${CSS.escape(track.source_id)}"]`
  );
  els.forEach(el => {
    el.classList.add("is-playing");
    el.classList.remove("is-paused");
  });

  const btn18 = document.getElementById("player18plus");
  if (btn18) {
    const isLocal = track.provider === "local";
    const canMark = authState.user && authState.user.role !== "children" && canMarkAdult();
    btn18.disabled = !(isLocal && canMark);
    _sync18plusButton();
    if (isLocal) {
      const libTrack = libState.cache.all?.find(t => t.rel_path === track.source_id);
      btn18.classList.toggle("is-on", !!libTrack?.is_18plus);
    } else {
      btn18.classList.remove("is-on");
    }
  }
});

window.addEventListener("player:loading", (e) => {
  const { isLoading, track } = e.detail;
  if (!track) return;
  tracePlayback("app.event.player:loading", {
    isLoading: !!isLoading,
    track: trackRef(track),
  });
  markTrackLoading(track, isLoading);
});

window.addEventListener("player:pause", () => {
  // Mark the currently playing track as "paused"
  document.querySelectorAll(".track.is-playing").forEach(t => {
    t.classList.add("is-paused");
  });
});

window.addEventListener("player:remote_state", (e) => {
  const { track, paused, loading } = e.detail || {};
  tracePlayback("app.event.player:remote_state", {
    track: trackRef(track),
    paused: !!paused,
    loading: !!loading,
  });
  document.querySelectorAll(".track.is-playing, .track.is-paused, .track.is-loading").forEach(t => {
    t.classList.remove("is-playing", "is-paused", "is-loading");
  });
  if (!track) return;
  markTrackLoading(track, !!loading);
  if (loading) return;
  const els = document.querySelectorAll(
    `.track[data-provider="${CSS.escape(track.provider)}"][data-source-id="${CSS.escape(track.source_id)}"]`
  );
  els.forEach(el => {
    el.classList.add("is-playing");
    el.classList.toggle("is-paused", !!paused);
  });
});

window.addEventListener("player:ended", () => {
  document.querySelectorAll(".track.is-playing, .track.is-paused, .track.is-loading").forEach(t => {
    t.classList.remove("is-playing", "is-paused", "is-loading");
  });
});

window.addEventListener("player:search", (e) => {
  const { query, providers } = e.detail || {};
  if (!query) return;
  window.__sf_user_navigating = true;
  window.location.hash = "#/search";
  if (input) input.value = query;
  if (searchInputClear) searchInputClear.hidden = !query;
  runSearch(query, providers);
});

$("#player18plus")?.addEventListener("click", async (e) => {
  const btn = e.currentTarget;
  if (btn.style.opacity === "0.5") return;
  const cur = getCurrentTrack();
  if (!cur || cur.provider !== "local") {
     import("./modules/ui-utils.js").then(m => m.showToast("The 18+ tag is only available for local files"));
     return;
  };
  const libTrack = libState.cache.all?.find(t => t.rel_path === cur.source_id);
  if (!libTrack?.db_id) return;

  const newVal = !libTrack.is_18plus;
  btn.style.opacity = "0.5";
  try {
    const csrfToken = getCookie("sf_csrf");
    const headers = { "Content-Type": "application/json" };
    if (csrfToken) headers["X-CSRF-Token"] = csrfToken;

    const res = await fetch("/api/library/18plus", {
      method: "PATCH",
      headers: headers,
      body: JSON.stringify({ id: libTrack.db_id, value: newVal }),
    });
    if (res.ok) {
      libTrack.is_18plus = newVal;
      btn.classList.toggle("is-on", newVal);
      for (const listBtn of document.querySelectorAll(
        `.track[data-source-id="${CSS.escape(cur.source_id)}"] .lib-18plus`
      )) {
        listBtn.classList.toggle("is-on", newVal);
      }
    }
  } catch (err) {
    console.error("18plus error:", err);
  } finally {
    btn.style.opacity = "";
  }
});

window.addEventListener("player:show-track-details", () => {
  const track = getCurrentTrack();
  if (!track) return;
  // A player track may carry no format, length or bitrate: the library row has them.
  const view = { ...track };
  const lib = libraryMetaFor(track);
  for (const k of ["ext", "duration", "bitrate", "size", "year"]) {
    if (!view[k] && lib?.[k]) view[k] = lib[k];
  }
  if (!view.ext) view.ext = /\.([a-z0-9]{2,5})$/i.exec(view.rel_path || view.filename || "")?.[1] || null;
  const playerCover = document.getElementById("playerCover");
  openTrackDetailsModal(view, { querySelector: () => playerCover?.querySelector("img") });
});

window.addEventListener("sf:task", (e) => {
  const task = e.detail;
  if (task.status !== "done") return;

  // Update the player button: hide it if the current track is downloaded
  const cur = getCurrentTrack();
  const taskProvider = task.track?.provider ?? task.provider;
  const taskSourceId = task.track?.source_id ?? task.source_id;
  if (cur && taskProvider && cur.provider === taskProvider && cur.source_id === taskSourceId) {
    cur.is_cached = true;
    const relPath = makeRelPath(task.file_path) || task.rel_path;
    if (relPath) cur.rel_path = relPath;
    import("./player/ui.js").then(m => m.updateActionButtons(cur));
  }

  // The library resync itself is owned by initLibraryListeners (one coalesced refresh).
  if (typeof updateLibBadge === "function") updateLibBadge(libState.cache.all.length + 1);
});

/**
 * Handle incoming shares from Android/PWA (Web Share Target API)
 */
function handleIncomingShare() {
  const params = new URLSearchParams(window.location.search);
  const text = params.get("text");
  const url = params.get("url");
  const title = params.get("title");
  
  // Some apps put the link in 'url', some in 'text'. We try to find a link.
  const query = url || text || title;
  
  if (query) {
    console.log("[PWA] Incoming share detected:", query);
    
    // Cleanup URL to avoid re-triggering search on page refresh
    const cleanUrl = window.location.pathname + window.location.hash;
    window.history.replaceState({}, document.title, cleanUrl);
    
    // Switch to search view
    window.location.hash = "#/search";
    
    // Populate search input and trigger search
    const searchInput = document.getElementById("searchInput");
    if (searchInput) {
      const cleanedQuery = cleanSearchQuery(query);
      searchInput.value = cleanedQuery;
      if (searchInputClear) searchInputClear.hidden = !cleanedQuery;
      runSearch(cleanedQuery);
    }
  }
}

// --- Topbar height tracking (for lab fixed positioning) ---
(function () {
  const topbar = document.querySelector(".topbar");
  if (!topbar) return;
  const update = () => {
    document.documentElement.style.setProperty("--topbar-h", topbar.offsetHeight + "px");
  };
  update();
  new ResizeObserver(update).observe(topbar);
})();

// --- Boot ---
(async () => {
  // 0. Setup Listeners
  initLibraryListeners();
  initLabelsListeners();
  _chartsApi = await _chartsFeature;
  _chartsApi?.init();

  applyEditionGates();

  // 1. Auth & Profile
  window._mePromise.then((me) => {
    if (!me) return;
    const nameEl = document.getElementById("drawerUsername");
    if (nameEl) nameEl.textContent = me.display_name || me.login;
    if (me.role) document.getElementById("drawerAdmin")?.removeAttribute("hidden");
  });

  // 2. Providers Status
  renderPillsPlaceholder();
  // providers refresh and WS are managed by the network-gate heartbeat
  initPlayerLayout();

  // 4. View: show the current route immediately so Downloads can render the
  // IndexedDB library snapshot before slower user-storage/network refreshes.
  activateView(currentRoute());
  initQueuePanel(() => _activeViewFromDom() || getLastRoute());
  initTrackCarry();
  initCoverBeat();
  initPlayWaves();

  // 4b. Help: "?" hint mode + first-run onboarding tour (view is laid out now).
  initHelp();

  // 5. Always warm the library cache in the background — so Downloads and Lab open instantly.
  // Off the library tab it waits out the restore window: the snapshot read landed on the audio start.
  const warmLibrary = () => refreshLibrary().catch((e) => console.warn("Initial library refresh failed", e));
  // Lab draws from the same snapshot: waiting out the window left it empty for 3 s
  if (currentRoute() === "lab") warmRememberedCovers("lab-explorer");
  if (currentRoute() === "downloads" || currentRoute() === "lab") warmLibrary();
  else _afterRestoredAudioSettles(warmLibrary);

  // 6. Handle incoming share (PWA Share Target)
  handleIncomingShare();

  storageReady.finally(() => {
    // Remote Control: initialize roles/panel, but do NOT auto-connect the bus.
    // The bus connects via the gate heartbeat or the refresh button.
    window._mePromise.then((me) => {
      if (!me) return;
      import("./modules/remote/index.js")
        .then(m => featureOn("remote") ? m.initRemote() : m.initDevicesPanelOnly())
        .catch(e => console.warn("remote init failed", e));
      if (featureOn("plugins")) {
        import("./modules/extensions.js").then(m => m.init()).catch(e => console.warn("extensions init failed", e));
      }    });
  });
})();

// Export some functions to window for legacy inline scripts if any
window.refreshProviders = refreshProviders;
window.refreshLibrary = refreshLibrary;
