/** The "..." menu of a queue row: where the track goes, and out of the queue. */
import { getQueue, getCurrentTrack, moveInQueue, whenQueueReady } from "../player.js";
import { L } from "./i18n.js";
import { openItemsMenu, ICONS } from "./menu-items.js";
import { playTracksNext, removeTracks, putInFolder } from "./queue-actions.js";
import { selectTracks } from "./track-select.js";

const same = (a, b) => a?.provider === b?.provider && a?.source_id === b?.source_id;

// Right after a refresh only a window of the queue is here.
async function _move(track, index, to) {
  await whenQueueReady();
  const live = getQueue();
  const from = same(live[index], track) ? index : live.findIndex((t) => same(t, track));
  if (from >= 0) moveInQueue(from, to());
}

export function openQueueRowMenu(anchor, track, index) {
  openItemsMenu(anchor, [
    !same(track, getCurrentTrack()) && { label: L("playlist.play_next"), icon: ICONS.next, run: () => playTracksNext([track]) },
    { label: L("playlist.move_first"), icon: ICONS.first, run: () => _move(track, index, () => 0) },
    { label: L("playlist.move_last"), icon: ICONS.last, run: () => _move(track, index, () => getQueue().length - 1) },
    "divider",
    { label: L("curate.to_folder_menu"), icon: ICONS.folder, run: () => putInFolder(anchor, [track]) },
    { label: L("curate.select"), icon: ICONS.select, run: () => selectTracks("playlist", [track]) },
    "divider",
    { label: L("playlist.remove"), icon: ICONS.remove, danger: true, run: () => removeTracks([track]) },
  ]);
}
