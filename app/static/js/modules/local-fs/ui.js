// The "This device" tab of the library sources panel.
// Markup mirrors the server root chips so both tabs look like one panel.

import { L } from "../i18n.js";
import { showToast, confirmAction } from "../ui-utils.js";
import { escapeHtml, cssEscape, demoRefused, userCan } from "../../utils.js";
import { capability } from "./capability.js";
import { listFolders, pickFolder, removeFolder, ensureAccess, permissionState, saveFolder, addImportedFolder } from "./handles.js";
import { pickFiles, copyIntoBrowser, canImportCopy } from "./import-copy.js";
import { previousByPath, saveScan, listTracks, appendScanned } from "./store.js";
import { scanFolder } from "./scanner.js";
import { warmWorker } from "./worker-client.js";
import { warmTagReader } from "./tags.js";
import { expectTags } from "./enrich.js";
import { dlog, dwarn } from "./debug.js";

const CHANGED_EVENT = "sf:localfs-changed";
const LIST_REFRESH_MS = 8000;

let _lastNotify = 0;

let _root = null;
let _busy = false;

export function notifyChanged(final = false) {
  _lastNotify = Date.now();
  window.dispatchEvent(new CustomEvent(CHANGED_EVENT, { detail: { final } }));
}

// Redrawing the whole library list per batch would cost more than the scan.
function notifyThrottled() {
  if (Date.now() - _lastNotify < LIST_REFRESH_MS) return;
  notifyChanged();
}

function icon(path) {
  return `<svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${path}</svg>`;
}

const ICON_RESCAN = icon('<path d="M21 12a9 9 0 1 1-3-6.7M21 3v6h-6"/>');
const ICON_DELETE = icon('<path d="M3 6h18M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2m3 0-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/>');
const ICON_SEND = icon('<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/>');

function shell(inner) {
  return `<div class="lfs-panel">${inner}</div>`;
}

function unsupportedView(cap) {
  if (cap.native) {
    return shell(`
      <div class="lib-roots-subtitle">${escapeHtml(L("localfs.native_hint"))}</div>
      <div class="lib-root-add">
        <a class="btn btn-primary" href="/shell/settings">${escapeHtml(L("localfs.native_open"))}</a>
      </div>`);
  }
  return shell(`<div class="lib-roots-subtitle">${escapeHtml(L("localfs.unsupported"))}</div>`);
}

// "Send to server" needs a server that takes uploads: not play (none), not the demo (refused).
function canSend() {
  return window.SF_EDITION?.sf_server !== false && !demoRefused("POST", "/api/upload")
    && userCan("can_upload");
}

function folderChip(folder, granted, tracks) {
  const scanned = folder.lastScanAt ? new Date(folder.lastScanAt).toLocaleString() : "—";
  return `
    <div class="lib-root-chip" data-folder="${escapeHtml(folder.id)}">
      <div class="lib-root-chip-main">
        <div class="lib-root-chip-name">${escapeHtml(folder.name)}</div>
        <div class="lib-root-chip-path">${escapeHtml(L("library.root_tracks", { count: tracks }))}</div>
        <div class="lfs-progress" hidden>
          <div class="lfs-progress-track"><div class="lfs-progress-fill"></div></div>
          <div class="lfs-progress-text"></div>
        </div>
        ${granted ? "" : `<div class="lib-root-chip-badge">${escapeHtml(L("localfs.permission_needed"))}</div>`}
        ${folder.scanIncomplete ? `<div class="lib-root-chip-badge">${escapeHtml(L("localfs.scan_unfinished"))}</div>` : ""}
      </div>
      <div class="lib-root-chip-meta"><span>${escapeHtml(scanned)}</span></div>
      <div class="lib-root-chip-actions">
        ${granted ? "" : `<button class="btn btn-primary btn-sm lfs-grant">${escapeHtml(L("localfs.grant"))}</button>`}
        ${granted && folder.scanIncomplete ? `<button class="btn btn-primary btn-sm lfs-rescan">${escapeHtml(L("localfs.continue_scan"))}</button>` : ""}
        ${canSend() ? `<button class="btn btn-ghost btn-sm lfs-send" title="${escapeHtml(L("localfs.send"))}">${ICON_SEND}</button>` : ""}
        <button class="btn btn-ghost btn-sm lfs-rescan" title="${escapeHtml(L("localfs.rescan"))}">${ICON_RESCAN}</button>
        <button class="btn btn-danger btn-sm lfs-remove" title="${escapeHtml(L("localfs.remove"))}">${ICON_DELETE}</button>
      </div>
    </div>`;
}

async function render() {
  if (!_root) return;
  const cap = capability();
  if (!cap.supported && !cap.importCopy) {
    _root.innerHTML = unsupportedView(cap);
    return;
  }

  const folders = await listFolders();
  const tracks = await listTracks();
  const perFolder = new Map();
  for (const track of tracks) {
    perFolder.set(track.folderId, (perFolder.get(track.folderId) || 0) + 1);
  }

  const chips = [];
  for (const folder of folders) {
    const granted = (await permissionState(folder)) === "granted";
    chips.push(folderChip(folder, granted, perFolder.get(folder.id) || 0));
  }

  // Compact: summary and the add button on one line, the folders, one hint line.
  // The install hint is about folder permissions, which only a picked folder has.
  const hints = [L(cap.importCopy ? "localfs.copy_hint" : "localfs.hint")];
  if (folders.length && cap.supported && !cap.installed) hints.push(L("localfs.install_hint"));
  _root.innerHTML = shell(`
    <div class="lib-roots-subtitle lfs-summary" id="lfsSummary">${escapeHtml(folders.length
      ? L("localfs.summary", { folders: folders.length, tracks: tracks.length })
      : L("localfs.empty"))}</div>
    <div class="lib-roots-list">${chips.join("")}</div>
    <div class="lib-roots-subtitle lfs-hint">${hints.map(escapeHtml).join(" ")}</div>
    <div class="lfs-foot">
      <button class="btn btn-primary" id="lfsAddBtn">${escapeHtml(L("localfs.add_folder"))}</button>
    </div>`);
}

function setStatus(text) {
  const summary = _root?.querySelector("#lfsSummary");
  if (summary && text) summary.textContent = text;
}

function chipOf(folderId) {
  return _root?.querySelector(`[data-folder="${cssEscape(folderId)}"]`) || null;
}

function setFolderProgress(folderId, { text = "", ratio = null, done = false } = {}) {
  const chip = chipOf(folderId);
  const box = chip?.querySelector(".lfs-progress");
  if (!box) return;
  box.hidden = done;
  const fill = box.querySelector(".lfs-progress-fill");
  const label = box.querySelector(".lfs-progress-text");
  if (label) label.textContent = text;
  if (fill) fill.style.width = ratio === null ? "0%" : `${Math.round(Math.min(1, ratio) * 100)}%`;
}

async function runScan(folder) {
  if (_busy) return;
  _busy = true;
  try {
    const granted = await ensureAccess(folder, { request: true });
    if (granted !== "granted") {
      showToast(L("localfs.denied"), "error");
      return;
    }
    const previous = await previousByPath(folder.id);
    expectTags(true);
    // Set before the walk, cleared only when it ends properly: a refresh in the
    // middle leaves the mark, and the card offers to carry on.
    await saveFolder({ ...folder, scanIncomplete: true });
    let stored = 0;
    const result = await scanFolder(folder, {
      previous,
      onProgress: (evt) => {
        if (evt.phase === "collect") {
          const text = L("localfs.collecting", { found: evt.found });
          setStatus(text);
          setFolderProgress(folder.id, { text });
          return;
        }
        const text = L("localfs.progress", { done: evt.done, total: evt.total });
        setStatus(text);
        setFolderProgress(folder.id, {
          text,
          ratio: evt.total ? evt.done / evt.total : null,
          done: !!evt.finished,
        });
      },
      onBatch: async (batch) => {
        await appendScanned(batch);
        stored += batch.length;
        const line = chipOf(folder.id)?.querySelector(".lib-root-chip-path");
        if (line) line.textContent = L("library.root_tracks", { count: stored });
        notifyThrottled();
      },
    });
    const updated = await saveScan(folder, result);
    if (!result.aborted) await saveFolder({ ...updated, scanIncomplete: false });
    showToast(L("localfs.scan_done", { count: result.records.length }), "info");
    // A rescan may bring folder art the last answer did not know about.
    import("./covers.js").then((m) => m.forgetFolderArtFlags(folder.id)).catch(() => {});
    notifyChanged(true);
    startEnrich(folder.id);
  } catch (err) {
    dwarn("scan failed", err);
    expectTags(false);
    showToast(String(err?.message || err), "error");
  } finally {
    _busy = false;
    await render();
  }
}

// Tags first (they change what the list says), durations after.
function startEnrich(folderId = null) {
  import("./enrich.js")
    .then((mod) => mod.enrichTags(folderId, {
      onProgress: ({ done, total }) => {
        if (!folderId) return;
        setFolderProgress(folderId, {
          text: L("localfs.reading_tags", { done, total }),
          ratio: total ? done / total : null,
        });
      },
    }))
    .then(() => {
      if (folderId) setFolderProgress(folderId, { done: true });
      return import("./duration.js").then((mod) => mod.backfillDurations({ folderId }));
    })
    .catch((err) => dwarn("background enrich failed", err));
}

async function onAddCopy() {
  const files = await pickFiles();
  if (!files.length) return;
  await addCopied(files);
}

async function addCopied(files, name = "") {
  const result = await copyIntoBrowser(files, (done, total) => {
    setStatus(L("localfs.copying", { done, total }));
  }, name);
  if (!result.count) {
    showToast(L("localfs.copy_none"), "warning");
    await render();
    return;
  }
  const folder = await addImportedFolder(result);
  await render();
  await runScan(folder);
}

async function onAdd() {
  if (capability().importCopy) {
    try {
      await onAddCopy();
    } catch (err) {
      dwarn("copy into browser failed", err);
      showToast(String(err?.message || err), "error");
    }
    return;
  }
  try {
    const { folder, existing } = await pickFolder();
    if (existing) {
      showToast(L("localfs.scan_done", { count: folder.trackCount || 0 }), "info");
    }
    await render();
    await runScan(folder);
  } catch (err) {
    if (err?.name === "AbortError") return;
    dwarn("pick failed", err);
    showToast(String(err?.message || err), "error");
  }
}

async function folderFromEvent(target) {
  const chip = target.closest("[data-folder]");
  if (!chip) return null;
  const folders = await listFolders();
  return folders.find((f) => f.id === chip.dataset.folder) || null;
}

async function onClick(event) {
  try {
    await handleClick(event);
  } catch (err) {
    dwarn("click failed", err);
    showToast(String(err?.message || err), "error");
  }
}

async function handleClick(event) {
  const target = event.target;
  if (target.closest("#lfsAddBtn")) return onAdd();

  const folder = await folderFromEvent(target);
  if (!folder) return;

  if (target.closest(".lfs-grant") || target.closest(".lfs-rescan")) {
    return runScan(folder);
  }
  if (target.closest(".lfs-remove")) {
    confirmAction({
      title: folder.name,
      text: L(folder.opfsId ? "localfs.remove_copy_confirm" : "localfs.remove_confirm"),
      okText: L("localfs.remove"),
      onOk: async () => {
        await removeFolder(folder.id);
        notifyChanged(true);
        await render();
      },
    });
    return;
  }
  if (target.closest(".lfs-send")) {
    const mod = await import("./upload.js");
    return mod.openSendModal(folder);
  }
}

export async function mountLocalSources(container) {
  _root = container;
  container.addEventListener("click", onClick);
  warmWorker();
  warmTagReader();
  startEnrich(null);
  dlog("device tab mounted");
  try {
    await render();
  } catch (err) {
    dwarn("render failed", err);
    container.innerHTML = shell(`<div class="lib-roots-subtitle">${escapeHtml(String(err?.message || err))}</div>`);
  }
}

export { render as renderLocalSources };
