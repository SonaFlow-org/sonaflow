/**
 * Right-click menus.
 *
 * One delegated `contextmenu` listener on the document; feature modules register
 * the nodes they own with registerContextTarget() and open the very menu their
 * "…" button already builds, so the two can never drift apart.
 *
 * Init order: registration happens inside each module's init*Listeners(); the
 * anchor node is created lazily on the first right-click, so the module has no
 * top-level DOM side effects.
 */

import { removeCustomDropdown } from "./ui-utils.js";

const DEBUG = false;
const dlog = (...a) => { if (DEBUG) console.log("[ctxmenu]", ...a); };

// Where the native menu is the only way to copy, save, open or edit — leave it.
const NATIVE_SELECTOR = "input, textarea, select, a[href], [contenteditable]";
// Inside an open menu of ours the native one must not stack on top.
const OWN_MENU_SELECTOR = ".lib-ctx-menu, .lib-folder-dropdown";

const _targets = [];
let _anchorEl = null;
let _bound = false;

/**
 * A zero-sized node parked at the click point, so every menu is placed by the
 * same placeDropdown() that serves the anchored ones. It lives in document
 * coordinates: the menu then travels with the page and closes itself once the
 * point scrolls off screen.
 */
export function ctxAnchor(e) {
  removeCustomDropdown(); // a second right-click must reopen, not toggle shut
  if (!_anchorEl) {
    _anchorEl = document.createElement("div");
    _anchorEl.className = "sf-ctx-anchor";
    _anchorEl.style.cssText = "position:absolute; width:0; height:0; pointer-events:none;";
    document.body.appendChild(_anchorEl);
  }
  // html carries zoom (--ui-scale), so px written into style are not px read
  // from a client rect: measure the mapping instead of assuming it.
  _anchorEl.style.left = "0px";
  _anchorEl.style.top = "0px";
  const base = _anchorEl.getBoundingClientRect();
  _anchorEl.style.left = "100px";
  const unit = (_anchorEl.getBoundingClientRect().left - base.left) / 100 || 1;
  _anchorEl.style.left = `${(e.clientX - base.left) / unit}px`;
  _anchorEl.style.top = `${(e.clientY - base.top) / unit}px`;
  _anchorEl.dataset.selectOpen = "false";
  return _anchorEl;
}

/**
 * @param {string} selector matched with closest() against the event target
 * @param {(el: Element, e: MouseEvent) => boolean|void} open returns false to
 *        decline, which leaves the native menu (or a later target) its turn
 */
export function registerContextTarget(selector, open) {
  _targets.push({ selector, open });
  if (_bound) return;
  document.addEventListener("contextmenu", _onContextMenu);
  _bound = true;
}

function _onContextMenu(e) {
  if (e.target?.closest?.(NATIVE_SELECTOR)) return;
  if (e.target?.closest?.(OWN_MENU_SELECTOR)) { e.preventDefault(); return; }
  const sel = window.getSelection?.();
  if (sel && !sel.isCollapsed && e.target && sel.containsNode(e.target, true)) return;

  for (const { selector, open } of _targets) {
    const el = e.target?.closest?.(selector);
    if (!el || open(el, e) === false) continue;
    e.preventDefault();
    dlog("open", selector);
    return;
  }
}
