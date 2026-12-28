/**
 * What the menus and the action bar do to the playlist, with a word about the
 * result and a way back. The queue itself is player/queue.js; tracks passed here
 * are in the player's form (normalize / normalizeLocal).
 */
import {
  getQueue, placeInQueue, removeFromQueue, clearQueue, restorePreviousQueue, whenQueueReady, playTrack,
} from "../player.js";
import { libraryMetaFor } from "../player/state.js";
import { isRemoteControllerActive } from "./remote/mirror.js";
import { labelKey } from "./labels-local.js";
import { loadLabels, openFolderDropdown, replaceFolderTracks, createFolder, changeFolderTracks } from "./labels.js";
import { libState } from "./state.js";
import { showToast, showConfirm, showLabelInput } from "./ui-utils.js";
import { toastWithUndo, closeUndoToast } from "./undo-toast.js";
import { L } from "./i18n.js";

const withUndo = (text) => toastWithUndo(text, undoQueue);

// The queue of another device is not here to be edited.
async function queueReady() {
  if (isRemoteControllerActive()) {
    showToast(L("curate.remote_off"), "error");
    return false;
  }
  await whenQueueReady();
  return true;
}

async function place(tracks, where, doneKey) {
  if (!await queueReady()) return;
  const wasEmpty = !getQueue().length;
  const count = placeInQueue(tracks, where);
  if (!count) showToast(L("curate.already_playing"));
  else if (wasEmpty) showToast(L(doneKey, { count }));
  else withUndo(L(doneKey, { count }));
}

export const playTracksNext = (tracks) => place(tracks, "next", "curate.done_next");
export const playTracksLast = (tracks) => place(tracks, "last", "curate.done_last");

/** `index`: the row to stand before; none means the end. */
export const dropInQueue = (tracks, index = null) => place(tracks, index ?? "last", "curate.done_queued");

export function playOnly(tracks) {
  if (tracks.length) playTrack(tracks[0], tracks, { forcePlay: true });
}

export async function removeTracks(tracks) {
  if (!await queueReady()) return;
  const count = removeFromQueue(tracks.map((t) => t.key));
  if (count) withUndo(L("curate.done_removed", { count }));
}

export async function keepOnly(tracks) {
  if (!await queueReady()) return;
  const keep = new Set(tracks.map((t) => t.key));
  const count = removeFromQueue(getQueue().filter((t) => !keep.has(t.key)).map((t) => t.key));
  if (count) withUndo(L("curate.done_removed", { count }));
}

export async function clearPlaylist() {
  if (!await queueReady() || !getQueue().length) return;
  const ok = await showConfirm({
    title: L("action.confirm_title"),
    text: L("curate.clear_confirm", { count: getQueue().length }),
    okLabel: L("action.clear"),
    cancelLabel: L("action.cancel"),
  });
  if (!ok) return;
  clearQueue();
  withUndo(L("curate.cleared"));
}

export async function undoQueue() {
  closeUndoToast();
  if (!await queueReady()) return;
  if (restorePreviousQueue()) showToast(L("curate.restored"));
}

window.addEventListener("player:queue_replaced", () => withUndo(L("curate.replaced")));

/** The library rows behind player tracks: only those can lie in a folder. */
function folderRows(tracks) {
  return tracks.map((t) => (labelKey(t) != null ? t : libraryMetaFor(t))).filter((t) => labelKey(t) != null);
}

export async function putInFolder(anchor, tracks, prefill = "") {
  const rows = folderRows(tracks);
  if (!rows.length) { showToast(L("curate.no_library_tracks"), "error"); return; }
  if (!libState.labels.length) await loadLabels();
  openFolderDropdown(anchor, rows, { prefill });
}

export async function dropInFolder(labelId, tracks) {
  const keys = [...new Set(folderRows(tracks).map(labelKey))];
  if (!keys.length) showToast(L("curate.no_library_tracks"), "error");
  else await changeFolderTracks(labelId, keys, true);
}

export function saveAsFolder(anchor) {
  showLabelInput({
    anchor,
    placeholder: L("library.folder_name_placeholder"),
    onConfirm: async (name) => {
      if (!await queueReady()) return;
      try { await savePlaylist(name); }
      catch { showToast(L("library.folder_create_error"), "error"); }
    },
  });
}

async function savePlaylist(name) {
  const queue = getQueue();
  const keys = [...new Set(folderRows(queue).map(labelKey))];
  if (!keys.length) { showToast(L("curate.no_library_tracks"), "error"); return; }
  await loadLabels();
  let folder = libState.labels.find((l) => l.name.toLowerCase() === name.toLowerCase());
  if (folder) {
    const ok = await showConfirm({
      title: L("curate.folder_exists_title"),
      text: L("curate.folder_exists_text", { name: folder.name, count: folder.track_count }),
      okLabel: L("curate.replace"),
      cancelLabel: L("action.cancel"),
    });
    if (!ok) return;
  } else {
    folder = await createFolder(name);
  }
  if (!folder || !await replaceFolderTracks(folder.id, keys)) {
    showToast(L("library.folder_create_error"), "error");
    return;
  }
  const skipped = queue.length - keys.length;
  const text = L("curate.folder_saved", { name: folder.name, count: keys.length });
  showToast(skipped > 0 ? `${text}. ${L("curate.folder_skipped", { count: skipped })}` : text, "info", 5000);
}
