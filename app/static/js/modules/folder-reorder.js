/**
 * The rows of an open folder can be put in another order, like the playlist's.
 * The gesture is playlist-drag.js, the list itself stays with library.js:
 *   folder() id or null, canStart(), tracks(), pages(), draw(), redraw(), keyOf(track)
 * While a row is held draw() is for page flips only; redraw() waits for the drop.
 */
import { attachRowDrag } from "./playlist-drag.js";
import { reorderFolder } from "./labels.js";
import { removeCustomDropdown } from "./ui-utils.js";
import { libState } from "./state.js";

export function attachFolderReorder(root, swipe, list) {
  let lifted = null;
  let held = false;
  const drag = attachRowDrag(root, {
    canStart: () => list.folder() !== null && list.canStart() && list.tracks().length > 1,
    isEndless: () => false,
    canFlip: (delta) => libState.page + delta >= 1 && libState.page + delta <= list.pages(),
    flip: (delta) => {
      libState.page += delta;
      list.draw();
      drag.refresh();
    },
    onLift: (from) => {
      swipe?.suspend();
      removeCustomDropdown();
      lifted = { id: list.folder(), track: list.tracks()[from] };
    },
    drop: (from, to) => {
      const tracks = list.tracks().slice();
      if (lifted.id !== list.folder() || list.keyOf(tracks[from]) !== list.keyOf(lifted.track)) return;
      tracks.splice(to, 0, tracks.splice(from, 1)[0]);
      held = false;
      reorderFolder(lifted.id, tracks.map(list.keyOf).filter((k) => k != null));
    },
    onEnd: () => {
      swipe?.resume();
      if (held) list.redraw();
      held = false;
    },
  });
  return { active: drag.active, hold: () => { held = true; } };
}
