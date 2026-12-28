/**
 * Virtual "Local" folder: every track that lives on this device, in library order.
 * It is never stored on the server; its name and tab position are device settings.
 */

import { Settings } from "./storage-sync.js";

export const LOCAL_FOLDER_ID = "local";

const NAME_KEY = "sf_local_folder_name";
const POS_KEY = "sf_local_folder_pos";
const DEFAULT_NAME = "Local";

let _tracksFn = () => [];

export function setLocalFolderSource(fn) {
  _tracksFn = fn;
}

export function isLocalFolder(id) {
  return id === LOCAL_FOLDER_ID;
}

export function localFolderTracks() {
  return _tracksFn();
}

export function localFolderName() {
  const name = String(Settings.get(NAME_KEY) || "").trim();
  return name || DEFAULT_NAME;
}

export function setLocalFolderName(name) {
  const value = String(name || "").trim();
  Settings.set(NAME_KEY, value === DEFAULT_NAME ? "" : value);
}

/** @returns the tab index among `count` real folders; default is after all of them. */
export function localFolderPos(count) {
  const pos = parseInt(Settings.get(POS_KEY, ""), 10);
  return Number.isFinite(pos) && pos >= 0 && pos < count ? pos : count;
}

export function setLocalFolderPos(pos, count) {
  Settings.set(POS_KEY, pos >= count ? "" : String(pos));
}

/** The folder as a label-shaped object, or null when the device has no tracks. */
export function localFolderLabel() {
  // Without a server every track is on this device: the tab would repeat "All tracks".
  if (window.SF_EDITION?.sf_server === false) return null;
  const count = _tracksFn().length;
  if (!count) return null;
  return { id: LOCAL_FOLDER_ID, name: localFolderName(), track_count: count, virtual: true };
}
