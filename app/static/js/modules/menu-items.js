/** Builds the app's context menu (lib-ctx-menu) from a list of items. */
import { toggleDropdown, removeCustomDropdown } from "./ui-utils.js";
import { svgNode } from "./svg-cache.js";

const stroke = (body) => `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;

export const ICONS = {
  play: '<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>',
  next: stroke('<path d="M3 6h11M3 12h7M3 18h7"/><path d="m15 11 6 4-6 4z"/>'),
  first: stroke('<path d="M5 4h14"/><path d="M12 20V9"/><path d="m7 13 5-5 5 5"/>'),
  last: stroke('<path d="M3 6h18M3 12h18M3 18h8"/><path d="M18 15v6M15 18h6"/>'),
  folder: stroke('<path d="M3 6h14M3 12h9M3 18h7"/><path d="M18 12v6m-3-3h6"/>'),
  folderOut: stroke('<path d="M3 6h14M3 12h9M3 18h7"/><path d="M15 15h6"/>'),
  remove: stroke('<path d="M18 6 6 18M6 6l12 12"/>'),
  select: stroke('<rect x="3" y="3" width="18" height="18" rx="4"/><path d="m8 12 3 3 5-6"/>'),
  keep: stroke('<path d="M4 5h16l-6 8v5l-4 2v-7z"/>'),
  undo: stroke('<path d="M9 14 4 9l5-5"/><path d="M4 9h10a6 6 0 0 1 0 12h-3"/>'),
  collect: stroke('<path d="M4 6h10M4 12h6M4 18h6"/><path d="M17 11v8M13 15h8"/>'),
  share: stroke('<circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><path d="m8.6 13.5 6.8 4M15.4 6.5l-6.8 4"/>'),
  trash: stroke('<path d="M3 6h18"/><path d="m19 6-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6M9 6V4h6v2"/>'),
  plus: stroke('<path d="M12 5v14M5 12h14"/>'),
  check: stroke('<path d="m5 12 5 5 9-11"/>'),
};

function itemButton({ label, icon, danger, run }) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = `lib-ctx-menu-item${danger ? " danger" : ""}`;
  if (icon) {
    const box = document.createElement("span");
    box.className = "lib-ctx-menu-icon";
    box.append(svgNode(icon));
    btn.append(box);
  }
  btn.append(label);
  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    removeCustomDropdown();
    run();
  });
  return btn;
}

/**
 * Items: { label, icon, danger, run }, { heading } or "divider"; falsy ones are
 * skipped, so a caller can write `condition && item`.
 */
export function menuNodes(items) {
  const nodes = [];
  for (const item of items.filter(Boolean)) {
    if (item === "divider") {
      if (!nodes.length || nodes.at(-1).className === "lib-ctx-menu-divider") continue;
      nodes.push(Object.assign(document.createElement("div"), { className: "lib-ctx-menu-divider" }));
    } else if (item.heading) {
      nodes.push(Object.assign(document.createElement("div"), { className: "lib-ctx-menu-heading", textContent: item.heading }));
    } else {
      nodes.push(itemButton(item));
    }
  }
  if (nodes.at(-1)?.className === "lib-ctx-menu-divider") nodes.pop();
  return nodes;
}

export function openItemsMenu(anchor, items, { align = "end" } = {}) {
  if (!items.some((item) => item && item !== "divider")) return;
  toggleDropdown(anchor, () => {
    const menu = document.createElement("div");
    menu.className = "lib-ctx-menu";
    menu.dataset.align = align;
    menu.append(...menuNodes(items));
    return menu;
  });
}
