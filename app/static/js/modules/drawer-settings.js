/**
 * Settings a plugin adds to the drawer (burger menu). The core keeps an empty
 * slot per section ([data-drawer-plugin-slot]); a plugin fills it:
 *
 *   api.registerDrawerSetting({
 *     id: "my_toggle", section: "playback", icon: "<svg…>",
 *     label: () => api.L("my.label"), key: "sf_my_toggle", default: true,
 *     onChange: (value) => { … },
 *   });
 *
 * On/off toggles; the value lives in Settings under key. A change fires
 * sf:drawer_setting_change so the core can react without knowing the key.
 */
import { Settings } from "./storage-sync.js";

const _items = new Map();

function _row(item) {
  const row = document.createElement("div");
  row.className = "drawer-menu-item drawer-menu-item--inline";
  row.dataset.pluginSetting = item.id;
  if (item.icon) {
    const wrap = document.createElement("span");
    wrap.innerHTML = item.icon;
    const svg = wrap.querySelector("svg");
    if (svg) {
      svg.classList.add("drawer-menu-icon");
      row.append(svg);
    }
  }
  const label = document.createElement("span");
  label.className = "drawer-menu-label";
  label.textContent = item.label();
  const toggle = document.createElement("div");
  toggle.className = "drawer-toggle";
  toggle.title = item.label();
  const sync = () => toggle.classList.toggle("on", Settings.get(item.key, item.default ?? false) === true);
  sync();
  toggle.addEventListener("click", () => {
    const next = !toggle.classList.contains("on");
    Settings.set(item.key, next);
    sync();
    try { item.onChange?.(next); } catch (e) { console.warn(`[drawer] ${item.id} onChange failed`, e); }
    window.dispatchEvent(new CustomEvent("sf:drawer_setting_change", { detail: { id: item.id, value: next } }));
  });
  row.append(label, toggle);
  return row;
}

export function renderDrawerSettings() {
  for (const slot of document.querySelectorAll("[data-drawer-plugin-slot]")) {
    const section = slot.dataset.drawerPluginSlot;
    slot.replaceChildren(...[..._items.values()].filter((i) => (i.section || "playback") === section).map(_row));
  }
}

export function registerDrawerSetting(item) {
  if (!item?.id || !item.key || typeof item.label !== "function") {
    console.warn("[drawer] ignoring a setting without id/key/label", item);
    return;
  }
  _items.set(item.id, item);
  renderDrawerSettings();
}

// The drawer is built lazily; registrations made before it exists wait here.
window.addEventListener("sf:burger_ready", renderDrawerSettings);
window.addEventListener("sf:lang_change", renderDrawerSettings);
