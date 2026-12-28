/**
 * Interface scale.
 *
 * The stylesheet sizes everything in px, so a font-size knob would move the text
 * and leave paddings, controls and the player bar at their old size. Zoom on the
 * root element scales the whole layout, which is what "make it smaller" means on a
 * phone where nothing fits.
 *
 * Device-scoped by default (storage-sync key registry): it describes the screen being
 * looked at, not the account.
 */
import { Settings } from "../modules/storage-sync.js";

export const UI_SCALE_KEY = "sf_ui_scale";

/** Large is the historical look, so it stays the default. */
export const UI_SCALES = [
  { value: "1", label: "100%" },
  { value: "0.9", label: "90%" },
  { value: "0.8", label: "80%" },
  { value: "0.7", label: "70%" },
  { value: "0.6", label: "60%" },
  { value: "0.5", label: "50%" },
];

const DEFAULT_SCALE = "1";

function normalise(raw) {
  const value = String(raw ?? "");
  return UI_SCALES.some((s) => s.value === value) ? value : DEFAULT_SCALE;
}

export function currentUiScale() {
  // localStorage directly: this runs before the sync layer has finished loading.
  let stored = null;
  try {
    stored = localStorage.getItem(UI_SCALE_KEY);
  } catch {}
  return normalise(stored ?? Settings.get(UI_SCALE_KEY, DEFAULT_SCALE));
}

export function applyUiScale(raw) {
  const value = normalise(raw);
  document.documentElement.style.setProperty("--ui-scale", value);
  return value;
}

/** Wires the picker in the drawer's System section. */
export function initUiScale() {
  const value = applyUiScale(currentUiScale());
  const select = document.getElementById("uiScaleSelect");
  if (!select) return;
  select.value = value;
  select.addEventListener("change", () => {
    const next = applyUiScale(select.value);
    select.value = next;
    Settings.set(UI_SCALE_KEY, next);
  });
}
