/**
 * Collect mode: choose a folder or the playlist once, then tap tracks anywhere
 * (library, search, charts) to put them in or take them out.
 *
 * Rows come from track-ui.js: every row knows its track (trackOfRow) and calls
 * the hook below when it is drawn. Clicks are taken in the capture phase of the
 * document, before any list's own handler; those skip prevented clicks.
 */
import { getQueue, placeInQueue, removeFromQueue, previewTrack, whenQueueReady } from "../player.js";
import { normalize, libraryMetaFor } from "../player/state.js";
import { isRemoteControllerActive } from "./remote/mirror.js";
import { labelKey } from "./labels-local.js";
import { libState } from "./state.js";
import { setFolderTracks } from "./labels.js";
import { trackOfRow, onTrackRow } from "./track-ui.js";
import { showActionBar, hideActionBar } from "./action-bar.js";
import { clearSelection } from "./track-select.js";
import { svgNode } from "./svg-cache.js";
import { ICONS } from "./menu-items.js";
import { showToast } from "./ui-utils.js";
import { L } from "./i18n.js";

const OWNER = "collect";
let _target = null; // { kind: "queue" } or { kind: "folder", id }
let _queueKeys = new Set();
let _bound = false;

const folder = () => libState.labels.find((l) => l.id === _target.id);
const folderKey = (t) => labelKey(t) ?? labelKey(libraryMetaFor(t));

function isIn(track) {
  if (_target.kind === "queue") return _queueKeys.has(normalize(track).key);
  const key = folderKey(track);
  return key != null && (libState.trackLabels[key] || []).includes(_target.id);
}

function paintRow(node) {
  if (!_target) return;
  const track = trackOfRow(node);
  const actions = node.querySelector(".track-actions");
  if (!track || !actions) return;
  let btn = actions.querySelector(".collect-btn");
  if (!btn) {
    btn = document.createElement("button");
    btn.type = "button";
    btn.className = "track-mobile-menu-btn collect-btn";
    actions.append(btn);
  }
  actions.hidden = false;
  const on = isIn(track);
  btn.classList.toggle("is-on", on);
  btn.replaceChildren(svgNode(on ? ICONS.check : ICONS.plus));
  btn.setAttribute("aria-pressed", String(on));
  const barred = _target.kind === "folder" && folderKey(track) == null;
  btn.classList.toggle("is-off", barred);
  btn.title = barred ? L("curate.no_library_tracks") : "";
  btn.setAttribute("aria-label", L(on ? "curate.remove" : "curate.collect_add"));
}

const paintAll = () => document.querySelectorAll(".track").forEach(paintRow);

function updateBar() {
  const queue = _target.kind === "queue";
  showActionBar(OWNER, {
    title: L("curate.collecting", { name: queue ? L("nav.playlist") : folder().name }),
    hint: L("curate.collect_hint", { count: queue ? getQueue().length : folder().track_count }),
    actions: [],
    closeLabel: L("curate.collect_done"),
    onClose: stopCollecting,
  });
}

function sync() {
  if (!_target) return;
  if (_target.kind === "folder" && !folder()) { stopCollecting(); return; }
  if (_target.kind === "queue") _queueKeys = new Set(getQueue().map((t) => t.key));
  paintAll();
  updateBar();
}

async function toggle(track) {
  if (_target.kind === "queue") {
    await whenQueueReady();
    const t = normalize(track);
    if (_queueKeys.has(t.key)) removeFromQueue([t.key]);
    else placeInQueue([t], "last");
    sync();
    return;
  }
  const key = folderKey(track);
  if (key == null) { showToast(L("curate.no_library_tracks"), "error"); return; }
  const done = setFolderTracks(_target.id, [key], !isIn(track));
  sync(); // shown at once; a refused change is put back below
  if (!await done) {
    showToast(L("library.batch_add_error"), "error");
    sync();
  }
}

function onClick(e) {
  if (!_target) return;
  const row = e.target.closest?.(".track");
  const track = row && trackOfRow(row);
  if (!track || e.target.closest("a, input, button:not(.collect-btn)")) return;
  if (e.target.closest(".track-cover")) {
    if (isRemoteControllerActive()) return;
    e.preventDefault();
    whenQueueReady().then(() => previewTrack(track));
    return;
  }
  e.preventDefault();
  toggle(track);
}

export function startCollecting(target) {
  if (target.kind === "queue" && isRemoteControllerActive()) {
    showToast(L("curate.remote_off"), "error");
    return;
  }
  clearSelection();
  _target = target;
  if (!_bound) {
    _bound = true;
    onTrackRow(paintRow);
    document.addEventListener("click", onClick, true);
    window.addEventListener("player:queue", () => { if (_target?.kind === "queue") sync(); });
  }
  document.body.classList.add("is-collecting");
  // Tracks are picked from everything there is, not from the folder being filled.
  document.getElementById("libTabAll")?.click();
  location.hash = "#/downloads";
  sync();
}

export function stopCollecting() {
  if (!_target) return;
  _target = null;
  document.body.classList.remove("is-collecting");
  document.querySelectorAll(".collect-btn").forEach((btn) => btn.remove());
  hideActionBar(OWNER);
}

export const isCollecting = () => !!_target;
