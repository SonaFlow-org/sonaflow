/** Menus and picking in the explorer: the same actions a track or a folder has in the library. */
import { L } from "../i18n.js";
import { normalizeLocal } from "../../player/state.js";
import { registerContextTarget, ctxAnchor } from "../context-menu.js";
import { openItemsMenu, ICONS } from "../menu-items.js";
import { playOnly, playTracksNext, playTracksLast, putInFolder } from "../queue-actions.js";
import { registerSelectable, bindSelectable, refreshSelection, selectTracks, clearSelection, openPickMenu } from "../track-select.js";
import { registerCarrySource } from "../track-carry.js";
import { labState } from "./state.js";

const VIEW = "explorer";
let _shown = () => [];
let _bound = false;

const keyOf = (t) => t.cache_key || (t.device_id ? `device:${t.device_id}` : `local:${t.rel_path}`);
const forPlayer = (act) => (tracks) => act(tracks.map(normalizeLocal));

/** `name` is the folder the tracks come from: a good name for a folder in the library. */
export function openTracksMenu(anchor, tracks, name = "") {
  if (!tracks.length) return;
  const shown = new Set(_shown());
  openItemsMenu(anchor, [
    (tracks.length > 1 || name) && { heading: name ? `${name}: ${tracks.length}` : L("curate.found", { count: tracks.length }) },
    { label: L("curate.play"), icon: ICONS.play, run: () => forPlayer(playOnly)(tracks) },
    { label: L("playlist.play_next"), icon: ICONS.next, run: () => forPlayer(playTracksNext)(tracks) },
    { label: L("curate.to_playlist_end"), icon: ICONS.last, run: () => forPlayer(playTracksLast)(tracks) },
    "divider",
    { label: L("curate.to_folder_menu"), icon: ICONS.folder, run: () => putInFolder(anchor, tracks, name) },
    // Only what is on screen: a pick nobody sees is a trap.
    tracks.every((t) => shown.has(t)) && { label: L("curate.select"), icon: ICONS.select, run: () => selectTracks(VIEW, tracks) },
  ]);
}

/** `shown` gives the tracks on screen, `itemOf` the tracks and the folder name behind an element. */
export function initExplorerActions(shown, itemOf) {
  _shown = shown;
  if (_bound) return;
  _bound = true;
  const section = document.querySelector('section[data-view="lab"]');
  const open = () => labState.activeView === "explorer";
  registerSelectable(VIEW, {
    root: section,
    section,
    list: () => (open() ? _shown() : []),
    keyOf,
    ordered: (picked) => [...picked.values()],
    numbered: true,
    byMark: true,
    canSelect: open,
    actions: () => [
      { label: L("curate.play"), icon: ICONS.play, run: forPlayer(playOnly) },
      { label: L("curate.play_next"), icon: ICONS.next, run: forPlayer(playTracksNext) },
      { label: L("curate.play_last"), icon: ICONS.last, run: forPlayer(playTracksLast) },
      { label: L("curate.to_folder"), icon: ICONS.folder, keep: true, run: (tracks, btn) => putInFolder(btn, tracks) },
    ],
  });
  registerContextTarget(".explorer-item", (el, e) => {
    const item = itemOf(el);
    if (!item?.tracks.length) return false;
    if (!openPickMenu(el, () => ctxAnchor(e))) openTracksMenu(ctxAnchor(e), item.tracks, item.name);
  });
  registerCarrySource(".explorer-item", (el) => {
    const { tracks = [], name = "" } = itemOf(el) || {};
    return { tracks: tracks.map(normalizeLocal), name };
  });
  // Another view of the Lab has no rows to pick from.
  window.addEventListener("sf:lab_nav", () => { if (!open()) clearSelection(VIEW); });
}

/** Another folder starts with nothing picked. */
export const dropPick = () => clearSelection(VIEW);

/** After a redraw: the picked tracks keep their marks. */
export function markPicked(body, items) {
  for (const el of body.querySelectorAll(".explorer-item.track")) {
    const track = items[Number(el.dataset.i)]?.track;
    if (track) bindSelectable(VIEW, el, keyOf(track));
  }
  refreshSelection(VIEW);
}
