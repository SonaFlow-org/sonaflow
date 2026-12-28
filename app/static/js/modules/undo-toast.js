/** A toast with a way back; one at a time, the next one replaces it. */
import { showToast } from "./ui-utils.js";
import { svgNode } from "./svg-cache.js";
import { ICONS } from "./menu-items.js";
import { L } from "./i18n.js";

const UNDO_MS = 8000;
let _toast = null;

export function closeUndoToast() {
  const toast = _toast;
  _toast = null;
  if (!toast) return;
  toast.classList.remove("lib-toast--visible");
  setTimeout(() => toast.remove(), 250);
}

export function toastWithUndo(text, undo) {
  closeUndoToast();
  const body = document.createElement("div");
  body.className = "undo-toast";
  const btn = document.createElement("button");
  btn.type = "button";
  btn.textContent = L("curate.undo");
  btn.addEventListener("click", () => { closeUndoToast(); undo(); });
  const close = document.createElement("button");
  close.type = "button";
  close.className = "undo-toast-close";
  close.title = L("action.close");
  close.setAttribute("aria-label", close.title);
  close.append(svgNode(ICONS.remove));
  close.addEventListener("click", closeUndoToast);
  body.append(text, btn, close);
  const toast = showToast(body, "info", 0);
  _toast = toast;
  setTimeout(() => { if (_toast === toast) closeUndoToast(); }, UNDO_MS);
}
