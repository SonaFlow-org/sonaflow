import { L } from "../i18n.js";
import { showToast, toggleDropdown, removeCustomDropdown } from "../ui-utils.js";
import { Settings } from "../storage-sync.js";
import { LPH_ICONS, lphBreadcrumbs, lphIconBtn, renderLabHeader } from "./header.js";
import { EXPLORER_VIEWS, MORE_ICON, folderHtml, resultsHtml } from "./explorer-items.js";
import { dropPick, initExplorerActions, markPicked, openTracksMenu } from "./explorer-actions.js";
import { openPickMenu } from "../track-select.js";
import { compareNodes, nodeAt, searchTerms, searchTree } from "./explorer-search.js";
import { escapeAttr, escapeHtml, labPlayTracks, labState, renderLabRoot, saveLabSession } from "./state.js";
import { setCachedImage, rememberCovers } from "../browser-image-cache.js";

const EXPLORER_GO_ICON = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12V8a2 2 0 0 0-2-2h-8L9 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h7"/><path d="M15 18h7M19 15l3 3-3 3"/></svg>';
const CLEAR_ICON = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>';

const _MAX_PATH_HISTORY = 20;
let _forwardPaths = [];
let _forwardEventWired = false;

function _clonePath(path = labState.fs.currentPath) {
  return Array.isArray(path) ? path.slice() : [];
}

function _samePath(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  return a.every((part, idx) => part === b[idx]);
}

function _pathExists(path) {
  let current = labState.fs.tree;
  for (const part of path || []) {
    current = current?.children?.[part];
    if (!current || current.type !== "dir") return false;
  }
  return !!current;
}

function _isExplorerVisible() {
  const labView = document.querySelector('[data-view="lab"]');
  return !!labView && !labView.hidden && labState.activeView === "explorer";
}

function _pushForwardPath(path) {
  const next = _clonePath(path);
  if (!next.length) return;
  if (_samePath(_forwardPaths[_forwardPaths.length - 1], next)) return;
  _forwardPaths.push(next);
  if (_forwardPaths.length > _MAX_PATH_HISTORY) {
    _forwardPaths = _forwardPaths.slice(-_MAX_PATH_HISTORY);
  }
}

function _clearForwardPaths() {
  _forwardPaths = [];
}

function _setExplorerPath(path, { clearForward = false } = {}) {
  labState.fs.currentPath = _clonePath(path);
  _resetSearch();
  dropPick();
  if (clearForward) _clearForwardPaths();
  saveLabSession();
  // The sidebar is the same for every folder: only the content is drawn again.
  renderLabRoot({ listOnly: true });
  window.dispatchEvent(new CustomEvent("sf:lab_path", { detail: { path: _clonePath() } }));
}

// Entry point for remote control (target-role.js) — same effect as a local
// folder/breadcrumb/back click, just driven by a ui_lab_path command.
export function setExplorerPathRemote(path) {
  _setExplorerPath(Array.isArray(path) ? path : [], { clearForward: true });
}

function _goExplorerBack() {
  if (labState.activeView !== "explorer" || labState.fs.currentPath.length === 0) return false;
  const currentPath = _clonePath();
  const parentPath = currentPath.slice(0, -1);
  _pushForwardPath(currentPath);
  _setExplorerPath(parentPath);
  return true;
}

function _goExplorerForward() {
  if (!_isExplorerVisible()) return false;
  while (_forwardPaths.length) {
    const nextPath = _forwardPaths.pop();
    if (!_samePath(nextPath, labState.fs.currentPath) && _pathExists(nextPath)) {
      _setExplorerPath(nextPath);
      return true;
    }
  }
  return false;
}

function _wireExplorerForwardEvent() {
  if (_forwardEventWired) return;
  _forwardEventWired = true;
  window.addEventListener("sf:in_page_forward", (e) => {
    if (_goExplorerForward()) e.preventDefault();
  });
}

function _collectFolderTracks(node) {
  const out = [];
  const walk = (n) => {
    for (const child of Object.values(n.children || {}).sort(compareNodes)) {
      if (child.type === "file" && child.track) out.push(child.track);
      else if (child.type === "dir") walk(child);
    }
  };
  walk(node);
  return out;
}

function _syncCurrentExplorerTrack(container) {
  import("../../player.js").then(m => {
    const track = m.getCurrentTrack?.();
    if (!track) return;
    const sourceId = track.source_id || track.rel_path || "";
    if (!track.provider || !sourceId) return;
    const sel = `.explorer-item.track[data-provider="${CSS.escape(track.provider)}"][data-source-id="${CSS.escape(sourceId)}"]`;
    container.querySelectorAll(sel).forEach(el => {
      el.classList.add("is-playing");
      el.classList.toggle("is-paused", !!m.isCurrentPaused?.());
    });
  }).catch(() => {});
}

/** Tracks under the folder the explorer is currently showing, recursively. */
export function currentFolderTracks() {
  let node = labState.fs.tree;
  for (const part of labState.fs.currentPath) {
    node = node?.children?.[part];
    if (!node) return [];
  }
  return node ? _collectFolderTracks(node) : [];
}

export const folderHasItems = () => !!Object.keys(nodeAt(labState.fs.tree, labState.fs.currentPath)?.children || {}).length;

export function playCurrentFolder() {
  const tracks = currentFolderTracks();
  // forcePlay: without it the click degrades to play/pause whenever the first
  // track of the folder already is the current one — the folder queue never lands.
  if (tracks.length) labPlayTracks(tracks[0], tracks, { forcePlay: true });
}

export function addCurrentFolderToPlaylist() {
  const tracks = currentFolderTracks();
  if (!tracks.length) return;
  import("../../player.js").then(async (m) => {
    await m.whenQueueReady();
    const n = m.addToQueue(tracks);
    showToast(n ? L("library.batch_added", { count: n, name: L("nav.playlist") }) : L("library.batch_add_error"), n ? "success" : "info");
  });
}

let _viewStyleSyncWired = false;
function _wireViewStyleSync() {
  if (_viewStyleSyncWired) return;
  _viewStyleSyncWired = true;
  window.addEventListener("sf:explorer_view_style_change", () => {
    if (!_isExplorerVisible()) return;
    renderLabRoot();
  });
}

// What is typed into the search box; it outlives a redraw of the Lab, but not a
// step into another folder.
const RESULTS_STEP = 200;
const _search = { query: "", everywhere: false, focused: false, limit: RESULTS_STEP };
let _spotlight = null; // the track to show after "go to folder"

function _resetSearch() {
  Object.assign(_search, { query: "", everywhere: false, focused: false, limit: RESULTS_STEP });
}

function _currentView() {
  const view = Settings.get("sf_explorer_view_style", "small");
  return EXPLORER_VIEWS[view] ? view : "small";
}

function _openViewMenu(anchor) {
  toggleDropdown(anchor, () => {
    const menu = document.createElement("div");
    menu.className = "lib-ctx-menu explorer-view-menu";
    menu.dataset.align = "end";
    menu.innerHTML = Object.entries(EXPLORER_VIEWS).map(([view, icon]) =>
      `<button type="button" class="lib-ctx-menu-item${view === _currentView() ? " is-active" : ""}" data-view-style="${view}">${icon}<span>${L(`lab.view_${view}`)}</span></button>`).join("");
    menu.addEventListener("click", (e) => {
      const view = e.target.closest("[data-view-style]")?.dataset.viewStyle;
      if (!view) return;
      removeCustomDropdown();
      Settings.set("sf_explorer_view_style", view);
    });
    return menu;
  });
}

function _loadCovers(body) {
  const thumbs = [...body.querySelectorAll("img.explorer-thumb[data-cover-url]")];
  thumbs.forEach(img => {
    const url = img.dataset.coverUrl;
    if (url) setCachedImage(img, url, () => { img.style.display = "none"; img.nextElementSibling?.style && (img.nextElementSibling.style.display = "block"); }, { priority: "low", size: "thumb" });
  });
  return thumbs.map((img) => img.dataset.coverUrl);
}

let _body = null;

/** The tracks behind an element of the list; for a folder everything in it, with its name. */
function _itemTracks(el) {
  const item = _body?._items[Number(el.dataset.i)];
  if (!item) return null;
  if (item.track) return { tracks: [item.track], name: "" };
  const node = nodeAt(labState.fs.tree, [...(item.path || labState.fs.currentPath), item.name]);
  return { tracks: node ? _collectFolderTracks(node) : [], name: item.name };
}

/** Fills the scroll area: the open folder, or what the search found. */
function _renderBody(body) {
  const base = labState.fs.currentPath;
  const terms = searchTerms(_search.query);
  let shown;

  if (terms.length) {
    const found = searchTree(labState.fs.tree, _search.everywhere ? [] : base, terms);
    const dirs = found.filter((e) => e.type === "dir").length;
    shown = found.slice(0, _search.limit);
    const widen = base.length && !_search.everywhere
      ? `<button type="button" class="btn" data-everywhere>${L("lab.search_everywhere")}</button>` : "";
    body.innerHTML = `
      <div class="explorer-found-bar">
        <span>${found.length ? L("lab.search_found", { dirs, files: found.length - dirs }) : L("search.no_results")}</span>${widen}
      </div>
      <div class="explorer-grid view-results">${resultsHtml(shown, terms, EXPLORER_GO_ICON)}</div>
      ${found.length > shown.length ? `<div class="explorer-found-more"><button type="button" class="btn" data-more>${L("lab.search_more")}</button></div>` : ""}`;
    _loadCovers(body);
  } else {
    const node = nodeAt(labState.fs.tree, base);
    shown = node ? Object.values(node.children).sort(compareNodes) : [];
    body.innerHTML = shown.length ? folderHtml(shown, _currentView()) : `
      <div class="lab-placeholder"><p>${L("library.empty")}</p></div>`;
    rememberCovers("lab-explorer", _loadCovers(body));
  }
  body._items = shown;
  markPicked(body, shown);
  _syncCurrentExplorerTrack(body);
}

function _onBodyClick(e, body) {
  if (e.defaultPrevented) return; // the tap picked the track
  if (e.target.closest("[data-everywhere]")) { _search.everywhere = true; _renderBody(body); return; }
  if (e.target.closest("[data-more]")) { _search.limit += RESULTS_STEP; _renderBody(body); return; }
  const el = e.target.closest(".explorer-item");
  const item = el && body._items[Number(el.dataset.i)];
  if (!item) return;
  const parent = item.path || labState.fs.currentPath;
  const more = e.target.closest("[data-more-menu]");
  if (more) {
    e.stopPropagation();
    const { tracks, name } = _itemTracks(el);
    if (!openPickMenu(el, () => more)) openTracksMenu(more, tracks, name);
    return;
  }
  if (e.target.closest("[data-go]")) {
    _spotlight = item.name;
    _setExplorerPath(parent, { clearForward: true });
  } else if (item.type === "dir") {
    _setExplorerPath([...parent, item.name], { clearForward: true });
  } else if (item.track) {
    labPlayTracks(item.track, body._items.map((i) => i.track).filter(Boolean));
  }
}

function _wireSearch(container, body) {
  const input = container.querySelector("#explorerSearch");
  const clear = container.querySelector("#explorerSearchClear");
  let timer = 0;
  const apply = () => {
    clearTimeout(timer);
    clear.hidden = !input.value;
    if (_search.query === input.value) return;
    _search.query = input.value;
    _search.limit = RESULTS_STEP;
    if (!input.value) _search.everywhere = false;
    _renderBody(body);
    body.scrollTop = 0;
  };
  const reset = () => { input.value = ""; apply(); };
  input.addEventListener("input", () => {
    clear.hidden = !input.value;
    clearTimeout(timer);
    timer = setTimeout(apply, 180);
  });
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") apply();
    if (e.key === "Escape" && input.value) { e.stopPropagation(); reset(); }
  });
  clear.addEventListener("click", () => { reset(); input.focus(); });
  // A library update redraws the whole Lab: the field that was being typed in
  // gets its focus back. A blur caused by that redraw does not count.
  input.addEventListener("focus", () => { _search.focused = true; });
  input.addEventListener("blur", () => setTimeout(() => { if (input.isConnected) _search.focused = false; }, 0));
  if (_search.focused) {
    input.focus({ preventScroll: true });
    input.setSelectionRange(input.value.length, input.value.length);
  }
}

function _showSpotlight(body) {
  const name = _spotlight;
  _spotlight = null;
  const i = name === null ? -1 : body._items.findIndex((item) => item.name === name);
  const el = i < 0 ? null : body.querySelector(`.explorer-item[data-i="${i}"]`);
  if (!el) return;
  el.scrollIntoView({ block: "center", behavior: "instant" });
  el.classList.add("is-spotlight");
  setTimeout(() => el.classList.remove("is-spotlight"), 1800);
}

export function renderExplorer(container) {
  _wireExplorerForwardEvent();
  _wireViewStyleSync();

  const path = labState.fs.currentPath;
  const inFolder = path.length > 0;
  const folderName = inFolder ? path[path.length - 1] : L("lab.library");
  const placeholder = L("lab.search_in", { name: folderName });

  container.innerHTML = `
    <div class="explorer-view">
      ${renderLabHeader({
        back: inFolder,
        backLabel: false,
        title: escapeHtml(folderName),
        subtitle: path.length > 1 ? `<div class="lph-crumbs">${lphBreadcrumbs(path.slice(0, -1))}</div>` : "",
        middle: `<div class="lph-search explorer-search">${LPH_ICONS.search}<input id="explorerSearch" type="text" value="${escapeAttr(_search.query)}" placeholder="${escapeAttr(placeholder)}" aria-label="${escapeAttr(placeholder)}" autocomplete="off" spellcheck="false" enterkeyhint="search" /><button type="button" id="explorerSearchClear" title="${escapeAttr(L("action.clear"))}" aria-label="${escapeAttr(L("action.clear"))}"${_search.query ? "" : " hidden"}>${CLEAR_ICON}</button></div>`,
        actions: lphIconBtn("explorerViewBtn", EXPLORER_VIEWS[_currentView()], L("lab.view")) + lphIconBtn("explorerMoreBtn", MORE_ICON, L("playlist.more_actions")),
      })}
      <div class="explorer-scroll"></div>
    </div>
  `;

  const body = container.querySelector(".explorer-scroll");
  _body = body;
  initExplorerActions(() => (_body?._items || []).map((item) => item.track).filter(Boolean), _itemTracks);
  body.addEventListener("click", (e) => _onBodyClick(e, body));
  _renderBody(body);
  _wireSearch(container, body);
  _wireLabHeaderBack(container);
  _wireLabHeaderCrumbs(container);
  container.querySelector("#explorerViewBtn").addEventListener("click", (e) => {
    e.stopPropagation();
    _openViewMenu(e.currentTarget);
  });
  container.querySelector("#explorerMoreBtn").addEventListener("click", (e) => {
    e.stopPropagation();
    openTracksMenu(e.currentTarget, currentFolderTracks(), inFolder ? folderName : "");
  });
  _showSpotlight(body);
}

// Header back button — pops one path segment for explorer, otherwise re-renders lab.
function _wireLabHeaderBack(container) {
  container.querySelector("[data-lph-back]")?.addEventListener("click", () => {
    if (_goExplorerBack()) {
      return;
    } else {
      // Album-detail / artist-detail flow
      renderLabRoot();
    }
  });
}

function _wireLabHeaderCrumbs(container) {
  container.querySelectorAll(".lph-crumb").forEach(el => {
    el.addEventListener("click", () => {
      const idx = parseInt(el.dataset.idx, 10);
      _setExplorerPath(labState.fs.currentPath.slice(0, idx + 1), { clearForward: true });
    });
  });
}
