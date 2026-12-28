/**
 * Management of folders (labels) and their UI
 */

import { libState } from "./state.js";
import { showToast, showLabelInput, confirmAction, toggleDropdown, removeCustomDropdown } from "./ui-utils.js";
import { toastWithUndo } from "./undo-toast.js";
import { escapeHtml, fetchWithCsrf, postJsonSmart, userCan } from "../utils.js";
import { labelsFetch, labelsPostJson, labelKey, parseLabelKey, localLabelsOn } from "./labels-local.js";
import { L } from "./i18n.js";
import { Settings } from "./storage-sync.js";
import { storages } from "./storages.js";
import { menuNodes, ICONS } from "./menu-items.js";
import { normalizeLocal } from "../player/state.js";
import { registerContextTarget, ctxAnchor } from "./context-menu.js";
import {
  isLocalFolder, localFolderLabel, localFolderTracks, localFolderPos, setLocalFolderPos, setLocalFolderName,
} from "./local-folder.js";

// Functions to be set by library.js
let _refreshLibraryFn, _renderLibraryListFn, _warmTracksCacheFn;
export function setLibraryFns(ref, ren, warm) {
  _refreshLibraryFn = ref;
  _renderLibraryListFn = ren;
  _warmTracksCacheFn = warm;
}

/** Tracks of a folder in the order saved with it; those added later follow. */
export function inFolderOrder(labelId, tracks) {
  const order = libState.labelOrders[labelId];
  if (!order?.length) return tracks;
  const place = new Map(order.map((id, i) => [String(id), i]));
  const at = (t) => place.get(String(labelKey(t))) ?? Infinity;
  return tracks.map((t) => [at(t), t]).sort((a, b) => (a[0] === b[0] ? 0 : a[0] - b[0])).map(([, t]) => t);
}

// The server appends to a folder that is ordered or was empty; the page follows it.
function _markOrder(labelId, keys, adding) {
  const gone = new Set(keys.map(String));
  const order = (libState.labelOrders[labelId] || []).filter((id) => !gone.has(String(id)));
  const wasEmpty = !libState.labels.find((l) => l.id === labelId)?.track_count;
  if (adding && (order.length || wasEmpty)) order.push(...keys);
  libState.labelOrders[labelId] = order;
}

function _markFolder(labelId, keys, adding) {
  _markOrder(labelId, keys, adding);
  let changed = 0;
  for (const key of keys) {
    const has = (libState.trackLabels[key] || []).includes(labelId);
    if (has === adding) continue;
    libState.trackLabels[key] = adding
      ? [...(libState.trackLabels[key] || []), labelId]
      : libState.trackLabels[key].filter((id) => id !== labelId);
    if (libState.activeLabel === labelId) libState.activeLabelTrackIds?.[adding ? "add" : "delete"](parseLabelKey(key));
    changed++;
  }
  const label = libState.labels.find((l) => l.id === labelId);
  if (label) label.track_count = Math.max(0, label.track_count + (adding ? changed : -changed));
  renderFolderTabs();
}

/** Put tracks into a folder or take them out; shown at once, put back when the server refuses. */
export async function setFolderTracks(labelId, keys, adding) {
  const changing = keys.filter((k) => (libState.trackLabels[k] || []).includes(labelId) !== adding);
  if (!changing.length) return true;
  _markFolder(labelId, changing, adding);
  const res = await labelsPostJson(`/api/labels/${labelId}/tracks/batch`, { download_ids: changing }, { method: adding ? "POST" : "DELETE" })
    .catch(() => null);
  if (res?.ok) return true;
  _markFolder(labelId, changing, !adding);
  return false;
}

/** The same with a word about it and a way back; `after` redraws what shows the folder. */
export async function changeFolderTracks(labelId, keys, adding, after = () => {}) {
  const changing = keys.filter((k) => (libState.trackLabels[k] || []).includes(labelId) !== adding);
  if (!changing.length) return true;
  const label = libState.labels.find((l) => l.id === labelId);
  const order = (libState.labelOrders[labelId] || []).slice();
  const wasOrdered = order.length > 0 && order.length === label?.track_count;
  const done = setFolderTracks(labelId, changing, adding);
  after();
  if (!await done) {
    after();
    showToast(L(adding ? "library.batch_add_error" : "library.batch_remove_error"), "error");
    return false;
  }
  const name = label?.name || "";
  toastWithUndo(L(adding ? "curate.folder_added" : "curate.folder_removed", { name, count: changing.length }), async () => {
    const back = !adding && wasOrdered
      ? await replaceFolderTracks(labelId, order).catch(() => false)
      : await setFolderTracks(labelId, changing, !adding);
    after();
    if (!back) showToast(L("library.batch_add_error"), "error");
  });
  return true;
}

/** New order of the tracks on screen; those the folder holds unseen (18+, not loaded) stay behind them. */
export async function reorderFolder(labelId, shown) {
  const seen = new Set(shown.map(String));
  const hidden = Object.keys(libState.trackLabels)
    .filter((k) => libState.trackLabels[k].includes(labelId) && !seen.has(k)).map(parseLabelKey);
  const before = libState.labelOrders[labelId];
  const keys = [...shown, ...hidden];
  libState.labelOrders[labelId] = keys;
  _renderLibraryListFn?.();
  if (await replaceFolderTracks(labelId, keys).catch(() => false)) return;
  libState.labelOrders[labelId] = before;
  _renderLibraryListFn?.();
  showToast(L("library.batch_add_error"), "error");
}

/** A name for a new folder: what was searched for, else the artist all the tracks share. */
function _suggestedName(tracks, query) {
  const words = /^[\p{L}\p{N}\s'&]*\p{L}[\p{L}\p{N}\s'&]*$/u.test(query) ? query.trim() : "";
  if (words) return words.replace(/\S+/g, (w) => w[0].toUpperCase() + w.slice(1));
  const artist = (tracks[0]?.artist || "").trim();
  return artist && tracks.every((t) => (t.artist || "").trim().toLowerCase() === artist.toLowerCase()) ? artist : "";
}

function _clearLibrarySearch() {
  libState.query = "";
  const input = document.getElementById("libSearchInput");
  if (input) input.value = "";
  const clear = document.getElementById("libSearchClear");
  if (clear) clear.hidden = true;
}

export async function createFolder(name) {
  const res = await labelsFetch("/api/labels", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name }),
  });
  if (!res.ok) return null;
  const label = await res.json();
  libState.labels.push(label);
  return label;
}

/** The folder holds exactly these tracks afterwards, in this order. */
export async function replaceFolderTracks(labelId, keys) {
  const res = await labelsPostJson(`/api/labels/${labelId}/tracks`, { download_ids: keys }, { method: "PUT" });
  if (res.status === 404 || res.status === 405) {
    // A server without orders (the Android app's own): the same tracks, in the library's order.
    const wanted = new Set(keys.map(String));
    const extra = Object.keys(libState.trackLabels)
      .filter((k) => libState.trackLabels[k].includes(labelId) && !wanted.has(k)).map(parseLabelKey);
    if (!await setFolderTracks(labelId, extra, false) || !await setFolderTracks(labelId, keys, true)) return false;
  } else if (!res.ok) return false;
  await loadLabels();
  _renderLibraryListFn?.();
  return true;
}

function _labelTracks(labelId) {
  if (isLocalFolder(labelId)) return localFolderTracks();
  const pool = localLabelsOn() ? [...(libState.cache.all || []), ...localFolderTracks()] : (libState.cache.all || []);
  return inFolderOrder(labelId, pool.filter(
    (t) => labelKey(t) && (libState.trackLabels[labelKey(t)] || []).includes(labelId)
  ));
}

export function initLabelsListeners() {
  registerContextTarget(".lib-folder-tab", (tab, e) => {
    const label = _tabLabels().find((l) => String(l.id) === tab.dataset.labelId);
    if (!label) return false;
    openFolderCtxMenu(ctxAnchor(e), label);
  });

  // Synced values land after boot: repaint the tab row when they do.
  window.addEventListener("sf:local_folder_name_change", () => renderFolderTabs());
  window.addEventListener("sf:local_folder_pos_change", () => renderFolderTabs());

  window.addEventListener("sf:task", async (e) => {
    const task = e.detail;
    if (task?.track?.provider === "upload" && task.status === "done") {
      // Assignments must land before the list renders, else a track uploaded
      // into a hidden folder shows up until the next refresh.
      await loadLabels();
      if (_refreshLibraryFn) _refreshLibraryFn();
      else if (_renderLibraryListFn) _renderLibraryListFn();
    }
  });

  document.getElementById("libNewFolderBtn")?.addEventListener("click", (e) => {
    showLabelInput({
      anchor: e.currentTarget,
      placeholder: L("library.folder_name_placeholder"),
      onConfirm: async (name) => {
        const res = await labelsFetch("/api/labels", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name }),
        });
        if (res.ok) {
          const label = await res.json();
          libState.labels.push(label);
          renderFolderTabs();
        } else {
          const err = await res.json().catch(() => ({}));
          showToast(err.detail || L("library.folder_create_error"), "error");
        }
      },
    });
  });
}

export async function loadLabels({ cacheFirst = false } = {}) {
  const _t0 = performance.now();
  const opts = cacheFirst ? { headers: { "X-SF-Cache-First": "1" } } : {};
  try {
    const [labels, assignments, orders] = await Promise.all([
      labelsFetch("/api/labels", opts).then((r) => r.json()),
      labelsFetch("/api/labels/assignments", opts).then((r) => r.json()),
      // An older server has no orders: its folders keep the library's order.
      labelsFetch("/api/labels/orders", opts).then((r) => (r.ok ? r.json() : {})).catch(() => ({})),
    ]);
    libState.labelOrders = orders;
    const _tFetch = performance.now();
    libState.labels = labels;
    libState.trackLabels = assignments;

    if (libState.activeLabel !== null && !isLocalFolder(libState.activeLabel)) {
      libState.activeLabelTrackIds = new Set(
        Object.entries(assignments)
          .filter(([, lids]) => lids.includes(libState.activeLabel))
          .map(([did]) => parseLabelKey(did))
      );
    }

    renderFolderTabs();
    console.log(`[LibPerf] loadLabels fetch=${(_tFetch - _t0).toFixed(0)}ms tabs=${(performance.now() - _tFetch).toFixed(0)}ms labels=${labels.length} assignments=${Object.keys(assignments).length}`);
  } catch (e) {
    console.error("loadLabels error", e);
  }
}

/** Real folders with the virtual Local one at its saved position. */
function _tabLabels() {
  const tabs = [...libState.labels];
  const local = localFolderLabel();
  if (local) tabs.splice(localFolderPos(tabs.length), 0, local);
  return tabs;
}

let _localTabCount = 0;

/** Repaints the tab row when the device's track count changed; leaves an emptied Local. */
export function syncLocalFolderTab() {
  const count = localFolderTracks().length;
  if (count === _localTabCount) return;
  _localTabCount = count;
  if (!count && isLocalFolder(libState.activeLabel)) {
    libState.activeLabel = null;
    libState.activeLabelTrackIds = null;
  }
  renderFolderTabs();
}

async function _moveTab(srcId, dstId) {
  const tabs = _tabLabels();
  const srcIdx = tabs.findIndex((l) => l.id === srcId);
  const dstIdx = tabs.findIndex((l) => l.id === dstId);
  if (srcIdx === -1 || dstIdx === -1) return;
  const [moved] = tabs.splice(srcIdx, 1);
  tabs.splice(dstIdx, 0, moved);

  const real = tabs.filter((l) => !l.virtual);
  const realChanged = real.some((l, i) => l.id !== libState.labels[i]?.id);
  libState.labels = real;
  const localIdx = tabs.findIndex((l) => l.virtual);
  if (localIdx !== -1) setLocalFolderPos(localIdx, real.length);
  renderFolderTabs();

  if (!realChanged) return;
  await labelsFetch("/api/labels/reorder", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ order: real.map((l) => l.id) }),
  });
}

export function renderFolderTabs() {
  for (const el of document.querySelectorAll(".lib-folder-tab")) el.remove();

  const refNode = document.getElementById("libNewFolderBtn");
  if (!refNode) return;

  const allTab = document.getElementById("libTabAll");
  if (allTab) allTab.classList.toggle("active", libState.activeLabel === null);

  for (const label of _tabLabels()) {
    const tab = document.createElement("div");
    tab.className = "lib-tab lib-folder-tab" + (libState.activeLabel === label.id ? " active" : "");
    tab.dataset.labelId = String(label.id);
    tab.role = "tab";

    const nameSpan = document.createElement("span");
    nameSpan.className = "lib-folder-tab-name";
    nameSpan.textContent = label.name;

    const countSpan = document.createElement("span");
    countSpan.className = "count lib-folder-tab-count";
    countSpan.textContent = label.track_count;

    const menuBtn = document.createElement("button");
    menuBtn.className = "lib-folder-tab-menu";
    menuBtn.title = L("library.folder_menu");
    menuBtn.setAttribute("aria-label", L("library.folder_menu"));
    menuBtn.innerHTML = `<svg viewBox="0 0 24 24" width="12" height="12" fill="none" aria-hidden="true"><circle cx="12" cy="5" r="1.3" fill="currentColor"/><circle cx="12" cy="12" r="1.3" fill="currentColor"/><circle cx="12" cy="19" r="1.3" fill="currentColor"/></svg>`;

    tab.appendChild(nameSpan);
    tab.appendChild(countSpan);
    tab.appendChild(menuBtn);

    tab.draggable = true;
    tab.addEventListener("dragstart", (e) => {
      libState.dragSrc = label.id;
      tab.classList.add("lib-folder-tab--dragging");
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("text/plain", String(label.id));
    });

    tab.addEventListener("dragend", () => {
      tab.classList.remove("lib-folder-tab--dragging");
      for (const el of document.querySelectorAll(".lib-folder-tab--drag-over")) {
        el.classList.remove("lib-folder-tab--drag-over");
      }
      libState.dragSrc = null;
    });

    tab.addEventListener("dragover", (e) => {
      e.preventDefault();
      if (e.dataTransfer.types.includes("Files")) {
        e.dataTransfer.dropEffect = "copy";
        tab.classList.add("lib-folder-tab--upload-hover");
        return;
      }
      e.dataTransfer.dropEffect = "move";
      if (libState.dragSrc !== null && libState.dragSrc !== label.id) {
        tab.classList.add("lib-folder-tab--drag-over");
      }
    });

    tab.addEventListener("dragleave", () => {
      tab.classList.remove("lib-folder-tab--drag-over");
      tab.classList.remove("lib-folder-tab--upload-hover");
    });

    tab.addEventListener("drop", async (e) => {
      e.preventDefault();
      tab.classList.remove("lib-folder-tab--drag-over");
      tab.classList.remove("lib-folder-tab--upload-hover");

      if (e.dataTransfer.files.length > 0) {
        if (label.virtual || !userCan("can_upload")) return;
        const files = await collectUploadFiles(e.dataTransfer.items);
        if (files.length > 0) {
          openUploadPanel(label, files);
        } else {
          showToast("No supported audio files found", "info");
        }
        return;
      }

      const srcId = libState.dragSrc;
      if (srcId === null || srcId === label.id) return;
      await _moveTab(srcId, label.id);
    });

    tab.addEventListener("click", (e) => {
      if (e.target.closest(".lib-folder-tab-menu")) {
        e.stopPropagation();
        openFolderCtxMenu(menuBtn, label);
        return;
      }
      if (libState.activeLabel !== label.id) _clearLibrarySearch();
      libState.activeLabel = label.id;
      libState.activeLabelTrackIds = label.virtual ? null : new Set(
        Object.entries(libState.trackLabels)
          .filter(([, lids]) => lids.includes(label.id))
          .map(([did]) => parseLabelKey(did))
      );
      libState.page = 1;
      renderFolderTabs();
      if (_renderLibraryListFn) _renderLibraryListFn();
      window.dispatchEvent(new CustomEvent("sf:folder_tab", { detail: { labelId: label.id } }));
    });

    refNode.parentNode.insertBefore(tab, refNode);
  }

  _updateTabsToggle();
}

// Session-only, no persistence; add Settings.get if users complain
let _tabsExpanded = false;

function _updateTabsToggle() {
  const row = document.getElementById("libTabsRow");
  if (!row) return;
  let btn = document.getElementById("libTabsToggle");
  if (!btn) {
    btn = document.createElement("button");
    btn.id = "libTabsToggle";
    btn.className = "lib-tabs-toggle";
    btn.innerHTML = `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9"/></svg>`;
    btn.addEventListener("click", () => {
      _tabsExpanded = !_tabsExpanded;
      _updateTabsToggle();
    });
    row.appendChild(btn);
    // fires on window resize AND when the hidden downloads view becomes visible (0 -> real size)
    new ResizeObserver(_updateTabsToggle).observe(row);
  }
  if (row.clientWidth === 0) return;
  row.classList.remove("lib-tabs--collapsed");
  const fullH = row.scrollHeight;
  const needsToggle = fullH > 40;
  btn.hidden = !needsToggle;
  if (needsToggle) {
    row.classList.toggle("lib-tabs--collapsed", !_tabsExpanded);
  }
  btn.classList.toggle("lib-tabs-toggle--open", _tabsExpanded);
  const label = L(_tabsExpanded ? "library.tabs_collapse" : "library.tabs_expand");
  btn.title = label;
  btn.setAttribute("aria-label", label);
}

export function openFolderCtxMenu(anchor, label) {
  toggleDropdown(anchor, () => {
    const menu = document.createElement("div");
    menu.className = "lib-ctx-menu";

    const uploadBtn = document.createElement("button");
    uploadBtn.className = "lib-ctx-menu-item upload";
    uploadBtn.innerHTML = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="margin-right:8px; opacity:0.8;"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg> ${L("library.folder_upload")}`;

    const ctxDivider = document.createElement("div");
    ctxDivider.className = "lib-ctx-menu-divider";

    const massDownloadBtn = document.createElement("button");
    massDownloadBtn.className = "lib-ctx-menu-item";
    massDownloadBtn.innerHTML = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="margin-right:8px; opacity:0.8;"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg> ${L("library.mass_download")}`;

    const cacheBtn = document.createElement("button");
    cacheBtn.className = "lib-ctx-menu-item";
    cacheBtn.innerHTML = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="margin-right:8px; opacity:0.8;"><path d="M12 2v4m0 12v4M4.93 4.93l2.83 2.83m8.48 8.48l2.83 2.83M2 12h4m12 0h4M4.93 19.07l2.83-2.83m8.48-8.48l2.83-2.83"/></svg> ${L("library.cache_tracks")}`;

    const playBtn = document.createElement("button");
    playBtn.className = "lib-ctx-menu-item";
    playBtn.innerHTML = `<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" stroke="none" style="margin-right:8px; opacity:0.8;"><path d="M8 5v14l11-7z"/></svg> ${L("lab.play_all")}`;

    const withTracks = (fnName) => () => {
      const tracks = _labelTracks(label.id).map(normalizeLocal);
      if (tracks.length) import("./queue-actions.js").then((m) => m[fnName](tracks));
    };
    const queueItems = menuNodes([
      { label: L("playlist.play_next"), icon: ICONS.next, run: withTracks("playTracksNext") },
      { label: L("curate.to_playlist_end"), icon: ICONS.last, run: withTracks("playTracksLast") },
      !label.virtual && {
        label: L("curate.collect_here"), icon: ICONS.collect,
        run: () => import("./collect-mode.js").then((m) => m.startCollecting({ kind: "folder", id: label.id })),
      },
    ]);

    const playDivider = document.createElement("div");
    playDivider.className = "lib-ctx-menu-divider";

    const isHidden = libState.excludedLabelIds.has(label.id);
    const hideBtn = document.createElement("button");
    hideBtn.className = "lib-ctx-menu-item";
    if (isHidden) {
      hideBtn.innerHTML = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="margin-right:8px; opacity:0.8;"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg> ${L("library.show_folder_tracks")}`;
    } else {
      hideBtn.innerHTML = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="margin-right:8px; opacity:0.8;"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/></svg> ${L("library.hide_folder_tracks_short")}`;
    }

    const renameBtn = document.createElement("button");
    renameBtn.className = "lib-ctx-menu-item";
    renameBtn.innerHTML = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="margin-right:8px; opacity:0.8;"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg> ${L("action.rename")}`;

    const deleteBtn = document.createElement("button");
    deleteBtn.className = "lib-ctx-menu-item danger";
    deleteBtn.innerHTML = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="margin-right:8px; opacity:0.8;"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><line x1="10" y1="11" x2="10" y2="17"/><line x1="14" y1="11" x2="14" y2="17"/></svg> ${L("library.delete_folder")}`;

    hideBtn.addEventListener("click", () => {
      removeCustomDropdown();
      if (isHidden) {
        libState.excludedLabelIds.delete(label.id);
      } else {
        libState.excludedLabelIds.add(label.id);
      }
      Settings.set("sf_library_excluded_folders", JSON.stringify([...libState.excludedLabelIds]));
      libState.page = 1;
      if (_renderLibraryListFn) _renderLibraryListFn();
    });

    menu.appendChild(playBtn);
    menu.append(...queueItems);
    menu.appendChild(playDivider);
    // The device folder is virtual: no server upload, download or delete.
    if (!label.virtual) {
      if (userCan("can_upload")) menu.appendChild(uploadBtn);
      menu.appendChild(ctxDivider);
      menu.appendChild(massDownloadBtn);
      menu.appendChild(cacheBtn);
    }
    menu.appendChild(hideBtn);
    menu.appendChild(renameBtn);
    if (!label.virtual) menu.appendChild(deleteBtn);

    renameBtn.addEventListener("click", () => {
      removeCustomDropdown();
    showLabelInput({
      anchor,
      defaultValue: label.name,
      placeholder: L("library.folder_new_name_placeholder"),
      onConfirm: async (name) => {
        if (name === label.name) return;
        if (label.virtual) {
          setLocalFolderName(name);
          return;
        }
        const res = await labelsFetch(`/api/labels/${label.id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name }),
        });
        if (res.ok) {
          const lbl = libState.labels.find((l) => l.id === label.id);
          if (lbl) lbl.name = name;
          renderFolderTabs();
        } else {
          const err = await res.json().catch(() => ({}));
          showToast(err.detail || L("library.folder_rename_error"), "error");
        }
      },
    });
  });

    deleteBtn.addEventListener("click", () => {
      removeCustomDropdown();
    confirmAction({
      title: L("library.delete_folder_confirm_title"),
      text: L("library.delete_folder_confirm_text", { name: label.name }),
      okText: L("action.delete"),
      onOk: async () => {
        const res = await labelsFetch(`/api/labels/${label.id}`, { method: "DELETE" });
        if (res.ok) {
          libState.labels = libState.labels.filter((l) => l.id !== label.id);
          for (const did in libState.trackLabels) {
            libState.trackLabels[did] = libState.trackLabels[did].filter((id) => id !== label.id);
          }
          if (libState.activeLabel === label.id) {
            libState.activeLabel = null;
            libState.activeLabelTrackIds = null;
          }
          renderFolderTabs();
          if (_renderLibraryListFn) _renderLibraryListFn();
        }
      },
    });
  });

    playBtn.addEventListener("click", () => {
      removeCustomDropdown();
      const tracks = _labelTracks(label.id);
      if (!tracks.length) return;
      // forcePlay: without it a click while the folder's first track is already
      // current degrades to play/pause and the folder queue never lands.
      import("../player.js").then((m) => m.playLocal(tracks[0], tracks, { forcePlay: true }));
    });

    uploadBtn.addEventListener("click", () => {
      removeCustomDropdown();
      openUploadPanel(label);
    });

    massDownloadBtn.addEventListener("click", async () => {
      removeCustomDropdown();
      await startMassDownload(label);
    });

    cacheBtn.addEventListener("click", () => {
      removeCustomDropdown();
      if (_warmTracksCacheFn) {
        const tracks = libState.cache.all.filter((t) => 
          labelKey(t) && (libState.trackLabels[labelKey(t)] || []).includes(label.id)
        );
        _warmTracksCacheFn(tracks, label.name);
      }
    });

    return menu;
  });
}

export async function startMassDownload(label) {
  const tracks = libState.cache.all.filter((t) => 
    labelKey(t) && (libState.trackLabels[labelKey(t)] || []).includes(label.id)
  );
  return runMassDownload(tracks);
}

export async function runMassDownload(tracks) {
  if (!window.showDirectoryPicker) {
    showToast(L("library.mass_download_not_supported"), "error");
    return;
  }

  if (!tracks || !tracks.length) {
    showToast(L("library.empty_folder"), "info");
    return;
  }

  try {
    const dirHandle = await window.showDirectoryPicker({
      mode: "readwrite"
    });

    const toast = showToast(L("library.mass_download_starting"), "info", 0);

    let done = 0;
    const total = tracks.length;

    for (const t of tracks) {
      try {
        const url = `/files-dl/${t.rel_path.split("/").map(encodeURIComponent).join("/")}`;
        const res = await fetch(url);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        
        const blob = await res.blob();
        const fileName = t.filename || `${t.artist ? t.artist + " - " : ""}${t.title || "track"}.mp3`;
        
        const fileHandle = await dirHandle.getFileHandle(fileName, { create: true });
        const writable = await fileHandle.createWritable();
        await writable.write(blob);
        await writable.close();
        
        done++;
        toast.textContent = L("library.mass_download_progress", { done, total });
      } catch (err) {
        console.error(`Failed to download ${t.rel_path}:`, err);
      }
    }

    toast.classList.remove("lib-toast--visible");
    setTimeout(() => {
      toast.remove();
      showToast(L("library.mass_download_done", { count: done }), "info", 5000);
    }, 200);
  } catch (err) {
    if (err.name !== "AbortError") {
      console.error("Mass download error:", err);
      showToast(L("library.mass_download_error"), "error");
    }
  }
}

function _attachFolderSearch(dropdown, onCreateLabel, prefill = "") {
  const searchWrap = document.createElement("div");
  searchWrap.className = "lib-folder-search-wrap";
  const searchInput = document.createElement("input");
  searchInput.type = "search";
  searchInput.className = "lib-folder-search";
  searchInput.placeholder = L("library.search_folders");
  searchInput.autocomplete = "off";
  const createBtn = document.createElement("button");
  createBtn.type = "button";
  createBtn.className = "lib-folder-create-inline-btn";
  createBtn.textContent = L("library.folder_create");
  createBtn.disabled = true;
  searchWrap.appendChild(searchInput);
  searchWrap.appendChild(createBtn);
  dropdown.appendChild(searchWrap);

  const syncCreateBtn = () => {
    const q = searchInput.value.trim().toLowerCase();
    createBtn.disabled = !q || libState.labels.some((l) => l.name.toLowerCase() === q);
  };

  searchInput.addEventListener("input", () => {
    const q = searchInput.value.trim().toLowerCase();
    dropdown.querySelectorAll(".lib-folder-dropdown-item").forEach((el) => {
      el.style.display = !q || el.dataset.name?.toLowerCase().includes(q) ? "" : "none";
    });
    syncCreateBtn();
  });
  searchInput.addEventListener("click", (e) => e.stopPropagation());
  searchInput.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Enter" && !createBtn.disabled) createBtn.click();
  });

  createBtn.addEventListener("click", async (e) => {
    e.stopPropagation();
    const name = searchInput.value.trim();
    if (!name) return;
    createBtn.disabled = true;
    const res = await labelsFetch("/api/labels", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
    });
    if (!res.ok) {
      createBtn.disabled = false;
      showToast(L("library.folder_create_error"), "error");
      return;
    }
    const label = await res.json();
    libState.labels.push(label);
    await onCreateLabel(label, name);
  });

  setTimeout(() => {
    // Prefill only arms "Create": filtering by it would hide the folders to uncheck.
    if (prefill) {
      searchInput.value = prefill;
      syncCreateBtn();
    }
    searchInput.focus();
    if (prefill) searchInput.select();
  }, 50);
}

export function openFolderDropdown(anchor, target, { topItems = [], prefill = "", query = "" } = {}) {
  const isBatch = Array.isArray(target);
  const tracks = isBatch ? target : [target];
  const downloadIds = tracks.map((t) => labelKey(t)).filter(Boolean);
  prefill = prefill || _suggestedName(tracks, query);

  toggleDropdown(anchor, () => {
    const dropdown = document.createElement("div");
    dropdown.className = "lib-folder-dropdown";

    for (const item of topItems) dropdown.appendChild(item);

    if (isBatch) {
      const header = document.createElement("div");
      header.className = "lib-folder-dropdown-header";
      header.textContent = L("library.batch_add_to", { count: downloadIds.length });
      dropdown.appendChild(header);
      const hint = document.createElement("div");
      hint.className = "lib-folder-dropdown-hint";
      hint.textContent = L("library.batch_folders_hint");
      dropdown.appendChild(hint);
    }

    _attachFolderSearch(dropdown, async (label, name) => {
      if (isBatch) {
        if (downloadIds.length) {
          const res = await labelsPostJson(`/api/labels/${label.id}/tracks/batch`, { download_ids: downloadIds });
          if (res.ok) {
            const data = await res.json();
            for (const did of downloadIds) {
              if (!libState.trackLabels[did]) libState.trackLabels[did] = [];
              if (!libState.trackLabels[did].includes(label.id)) libState.trackLabels[did].push(label.id);
            }
            showToast(L("library.batch_added", { count: data.added, name }));
          } else {
            showToast(L("library.folder_create_error"), "error");
          }
        }
      } else {
        const t = target;
        if (labelKey(t)) {
          await labelsFetch(`/api/labels/${label.id}/tracks`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ download_id: labelKey(t) }),
          });
          if (!libState.trackLabels[labelKey(t)]) libState.trackLabels[labelKey(t)] = [];
          if (!libState.trackLabels[labelKey(t)].includes(label.id)) libState.trackLabels[labelKey(t)].push(label.id);
          showToast(`«${name}»`);
        }
      }
      await loadLabels();
      removeCustomDropdown();
    }, prefill);

    if (!libState.labels.length) {
      const empty = document.createElement("div");
      empty.className = "lib-folder-dropdown-empty";
      empty.textContent = L("library.no_folders");
      dropdown.appendChild(empty);
    } else {
      for (const label of libState.labels) {
        const item = document.createElement("label");
        item.className = "lib-folder-dropdown-item";
        item.dataset.name = label.name;

        const cb = document.createElement("input");
        cb.type = "checkbox";
        const countSpan = document.createElement("span");
        countSpan.className = "lib-folder-dropdown-count";

        // The row mirrors libState, so a failed call rolls back by re-reading it.
        const syncRow = () => {
          if (isBatch) {
            const inCount = downloadIds.filter(
              (did) => (libState.trackLabels[did] || []).includes(label.id)
            ).length;
            cb.checked = inCount > 0 && inCount === downloadIds.length;
            cb.indeterminate = inCount > 0 && !cb.checked;
            countSpan.textContent = inCount ? `${inCount}/${downloadIds.length}` : "";
          } else {
            cb.checked = (libState.trackLabels[labelKey(target)] || []).includes(label.id);
          }
        };
        syncRow();

        const nameSpan = document.createElement("span");
        nameSpan.textContent = label.name;
        item.appendChild(cb);
        item.appendChild(nameSpan);
        if (isBatch) item.appendChild(countSpan);

        cb.addEventListener("change", async (e) => {
          e.stopPropagation();
          if (!downloadIds.length) return;
          await changeFolderTracks(label.id, downloadIds, cb.checked, () => {
            syncRow();
            if (libState.activeLabel === label.id && _renderLibraryListFn) {
              removeCustomDropdown(); // its anchor row is about to be replaced
              _renderLibraryListFn();
            }
          });
          // Membership of a hidden folder changes what the general list must show.
          // The folder-groups view is server-built and ignores the hidden set.
          if (libState.excludedLabelIds.has(label.id) && _renderLibraryListFn
              && libState.smartFilter !== "folders") {
            removeCustomDropdown(); // its anchor row is about to be replaced
            _renderLibraryListFn();
          }
        });

        dropdown.appendChild(item);
      }
    }

    dropdown.dataset.align = "end";
    return dropdown;
  });
}

// ---------- Upload helpers ----------

async function collectUploadFiles(items) {
  const files = [];

  async function readEntry(entry) {
    if (entry.isFile) {
      return new Promise((resolve) => entry.file((f) => resolve(f), () => resolve(null)));
    }
    if (entry.isDirectory) {
      const reader = entry.createReader();
      const all = [];
      while (true) {
        const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
        if (!batch.length) break;
        all.push(...batch);
      }
      const nested = await Promise.all(all.map(readEntry));
      return nested.flat().filter(Boolean);
    }
    return null;
  }

  for (const item of (items || [])) {
    if (item.kind !== "file") continue;
    const entry = item.webkitGetAsEntry?.();
    if (entry) {
      const result = await readEntry(entry);
      if (Array.isArray(result)) files.push(...result);
      else if (result) files.push(result);
    } else {
      const f = item.getAsFile?.();
      if (f) files.push(f);
    }
  }

  const AUDIO_RE = /\.(mp3|flac|m4a|ogg|wav|aac|opus)$/i;
  return files.filter((f) => f && AUDIO_RE.test(f.name));
}

export function openUploadPanel(label, preloadedFiles = []) {
  document.querySelector(".upload-overlay")?.remove();

  const overlay = document.createElement("div");
  overlay.className = "upload-overlay";

  const panel = document.createElement("div");
  panel.className = "upload-panel";

  const header = document.createElement("div");
  header.className = "upload-panel-header";
  header.innerHTML = `
    <span class="upload-panel-title">Upload to <strong>${escapeHtml(label.name)}</strong></span>
    <button class="upload-panel-close" title="Close">
      <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
    </button>
  `;

  const fileInput = document.createElement("input");
  fileInput.type = "file";
  fileInput.multiple = true;
  fileInput.accept = "audio/*,.mp3,.flac,.m4a,.ogg,.wav,.aac,.opus";
  fileInput.style.display = "none";

  const dirInput = document.createElement("input");
  dirInput.type = "file";
  dirInput.multiple = true;
  dirInput.setAttribute("webkitdirectory", "");
  dirInput.style.display = "none";

  const dropzone = document.createElement("div");
  dropzone.className = "upload-dropzone";
  dropzone.innerHTML = `
    <svg class="upload-dropzone-icon" viewBox="0 0 24 24" width="36" height="36" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>
      <polyline points="17 8 12 3 7 8"/>
      <line x1="12" y1="3" x2="12" y2="15"/>
    </svg>
    <p class="upload-dropzone-text">Drop files or folders here</p>
    <div class="upload-dropzone-actions">
      <button class="upload-action-btn" type="button">Add Files</button>
      <button class="upload-action-btn" type="button">Add Folder</button>
    </div>
  `;

  const fileList = document.createElement("div");
  fileList.className = "upload-file-list";
  fileList.style.display = "none";

  // One toggle per storage a plugin registered; none registered, no rows.
  const targetRows = storages().map((s) => {
    const id = `uploadTarget_${s.id}_${Date.now()}`;
    const row = document.createElement("div");
    row.className = "upload-target-row";
    row.dataset.storage = s.id;
    row.innerHTML = `
      <label class="upload-target-toggle" for="${id}">
        <input type="checkbox" id="${id}" checked>
        <span class="upload-target-track"><span class="upload-target-thumb"></span></span>
        <span class="upload-target-label"></span>
      </label>
    `;
    row.querySelector(".upload-target-label").textContent = s.label();
    return row;
  });

  const submitBtn = document.createElement("button");
  submitBtn.className = "upload-submit-btn";
  submitBtn.type = "button";
  submitBtn.disabled = true;
  submitBtn.textContent = "Select files to upload";

  panel.appendChild(header);
  panel.appendChild(fileInput);
  panel.appendChild(dirInput);
  panel.appendChild(dropzone);
  panel.appendChild(fileList);
  for (const row of targetRows) panel.appendChild(row);
  panel.appendChild(submitBtn);
  overlay.appendChild(panel);
  document.body.appendChild(overlay);

  const selectedFiles = [];

  function updateUI() {
    fileList.innerHTML = "";
    if (!selectedFiles.length) {
      fileList.style.display = "none";
      submitBtn.disabled = true;
      submitBtn.textContent = "Select files to upload";
      return;
    }
    fileList.style.display = "block";
    let toUpload = 0;
    for (const f of selectedFiles) {
      const item = document.createElement("div");
      item.className = "upload-file-item" + (f._dup ? " is-duplicate" : "");
      const sizeMB = (f.size / 1048576).toFixed(1);
      item.innerHTML = `
        <span class="upload-file-name" title="${escapeHtml(f.name)}">${escapeHtml(f.name)}</span>
        ${f._dup
          ? '<span class="upload-file-badge">already uploaded</span>'
          : `<span class="upload-file-size">${sizeMB} MB</span>`}
        <button class="upload-file-remove" type="button" title="Remove">×</button>
      `;
      item.querySelector(".upload-file-remove").addEventListener("click", () => {
        const idx = selectedFiles.indexOf(f);
        if (idx !== -1) selectedFiles.splice(idx, 1);
        updateUI();
      });
      fileList.appendChild(item);
      if (!f._dup) toUpload++;
    }
    const linked = selectedFiles.length - toUpload;
    submitBtn.disabled = false;
    if (toUpload > 0 && linked > 0) {
      submitBtn.textContent = `Upload ${toUpload} file${toUpload !== 1 ? "s" : ""} (+${linked} linked)`;
    } else if (toUpload > 0) {
      submitBtn.textContent = `Upload ${toUpload} file${toUpload !== 1 ? "s" : ""}`;
    } else {
      submitBtn.textContent = `Link ${linked} file${linked !== 1 ? "s" : ""} (already uploaded)`;
    }
  }

  const AUDIO_RE = /\.(mp3|flac|m4a|ogg|wav|aac|opus)$/i;

  function addFiles(list) {
    let added = 0;
    for (const f of list) {
      if (!AUDIO_RE.test(f.name)) continue;
      if (selectedFiles.some((x) => x.name === f.name && x.size === f.size)) continue;
      selectedFiles.push(f);
      added++;
    }
    if (!added && list.length) showToast("No supported audio files found", "info");
    updateUI();
  }

  if (preloadedFiles.length) addFiles(preloadedFiles);

  // Close
  header.querySelector(".upload-panel-close").addEventListener("click", () => overlay.remove());
  overlay.addEventListener("click", (e) => { if (e.target === overlay) overlay.remove(); });
  const onKey = (e) => { if (e.key === "Escape") { overlay.remove(); document.removeEventListener("keydown", onKey); } };
  document.addEventListener("keydown", onKey);

  // File picker buttons
  const [addFilesBtn, addFolderBtn] = dropzone.querySelectorAll(".upload-action-btn");
  addFilesBtn.addEventListener("click", () => fileInput.click());
  addFolderBtn.addEventListener("click", () => dirInput.click());
  fileInput.addEventListener("change", () => { addFiles(Array.from(fileInput.files)); fileInput.value = ""; });
  dirInput.addEventListener("change", () => { addFiles(Array.from(dirInput.files)); dirInput.value = ""; });

  // Internal drag-and-drop on dropzone
  dropzone.addEventListener("dragover", (e) => { e.preventDefault(); e.stopPropagation(); dropzone.classList.add("is-drag-over"); });
  dropzone.addEventListener("dragleave", (e) => { if (!dropzone.contains(e.relatedTarget)) dropzone.classList.remove("is-drag-over"); });
  dropzone.addEventListener("drop", async (e) => {
    e.preventDefault();
    e.stopPropagation();
    dropzone.classList.remove("is-drag-over");
    const files = await collectUploadFiles(e.dataTransfer.items);
    addFiles(files);
  });

  // Submit
  submitBtn.addEventListener("click", async () => {
    if (!selectedFiles.length) return;
    const storeTo = targetRows.filter((r) => r.querySelector("input[type=checkbox]").checked).map((r) => r.dataset.storage);
    submitBtn.disabled = true;
    const origText = submitBtn.textContent;
    submitBtn.textContent = "Uploading…";

    const fd = new FormData();
    for (const f of selectedFiles) fd.append("files", f);
    if (label.id != null) fd.append("label_id", String(label.id));
    if (storeTo.length) fd.append("store_to", storeTo.join(","));

    try {
      const res = await fetchWithCsrf("/api/upload", { method: "POST", body: fd });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        showToast(err.detail || "Upload failed", "error");
        submitBtn.disabled = false;
        submitBtn.textContent = origText;
        return;
      }
      const results = await res.json();
      const queued = results.filter((r) => r.status === "queued").length;
      const linked = results.filter((r) => r.status === "linked").length;
      const skipped = results.filter((r) => r.status === "skipped");
      const parts = [];
      if (queued) parts.push(`${queued} uploading`);
      if (linked) parts.push(`${linked} linked`);
      if (skipped.length) {
        parts.push(`${skipped.length} rejected: ${skipped.map((r) => `${r.filename} (${r.reason})`).join(", ")}`);
      }
      if (!queued && !linked) {
        showToast(parts.join(", ") || "Nothing uploaded", "error");
        submitBtn.disabled = false;
        submitBtn.textContent = origText;
        return;
      }
      showToast(parts.join(", "), skipped.length ? "warning" : "info");
      overlay.remove();
      await loadLabels();
      if (_refreshLibraryFn) _refreshLibraryFn();
      else if (_renderLibraryListFn) _renderLibraryListFn();
    } catch {
      showToast("Upload error", "error");
      submitBtn.disabled = false;
      submitBtn.textContent = origText;
    }
  });
}
