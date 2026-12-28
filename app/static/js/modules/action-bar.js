/**
 * The bar above the player with what can be done to the picked tracks. One bar
 * for the page; its owner is a string: the selection of a view or collect mode.
 */
import { svgNode } from "./svg-cache.js";
import { ICONS } from "./menu-items.js";
import { L } from "./i18n.js";

let _bar = null;
let _owner = null;
let _shape = "";

function build() {
  _bar = document.createElement("div");
  _bar.className = "action-bar";
  _bar.setAttribute("role", "toolbar");
  document.body.appendChild(_bar);
}

function button(className, icon, onClick) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = className;
  if (icon) btn.append(svgNode(icon));
  btn.append(document.createElement("span"));
  btn.addEventListener("click", () => onClick(btn));
  return btn;
}

/**
 * spec: { title, hint, extra: {label, run}, actions: [{label, icon, danger, run(btn)}], closeLabel, onClose }
 * Called again with the same buttons it only changes the texts, so a menu open
 * at one of them keeps its anchor.
 */
export function showActionBar(owner, spec) {
  if (!_bar) build();
  const shape = `${owner}|${!!spec.extra}|${spec.actions.map((a) => a.icon).join("|")}`;
  _bar.spec = spec;
  if (shape !== _shape) {
    _shape = shape;
    const head = document.createElement("div");
    head.className = "action-bar-head";
    const title = document.createElement("div");
    title.className = "action-bar-title";
    title.append(document.createElement("b"), document.createElement("small"));
    head.append(title);
    if (spec.extra) head.append(button("action-bar-extra", null, () => _bar.spec.extra.run()));
    const close = button("action-bar-close", spec.closeLabel ? null : ICONS.remove, () => _bar.spec.onClose());
    head.append(close);

    const row = document.createElement("div");
    row.className = "action-bar-actions";
    spec.actions.forEach((a, i) => {
      row.append(button(`action-bar-btn${a.danger ? " danger" : ""}`, a.icon, (btn) => _bar.spec.actions[i].run(btn)));
    });
    row.hidden = !spec.actions.length;
    _bar.replaceChildren(head, row);
  }
  _bar.querySelector(".action-bar-title b").textContent = spec.title;
  _bar.querySelector(".action-bar-title small").textContent = spec.hint || "";
  if (spec.extra) _bar.querySelector(".action-bar-extra span").textContent = spec.extra.label;
  const close = _bar.querySelector(".action-bar-close");
  close.lastElementChild.textContent = spec.closeLabel || "";
  close.title = spec.closeLabel || L("curate.clear_selection");
  close.setAttribute("aria-label", close.title);
  _bar.querySelectorAll(".action-bar-btn").forEach((btn, i) => { btn.lastElementChild.textContent = spec.actions[i].label; });

  _owner = owner;
  document.body.classList.add("has-action-bar");
}

export function hideActionBar(owner) {
  if (_owner !== owner) return;
  _owner = null;
  document.body.classList.remove("has-action-bar");
}
