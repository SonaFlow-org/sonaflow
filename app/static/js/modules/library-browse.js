// Server folder picker for the library roots form: a modal that walks the
// server's directories through /api/library/browse (admin only, folders only)
// and hands the chosen path back. Built once, on first open; nothing runs at
// import time. One request token guards navigation.

import { api } from "../api.js";
import { escapeHtml } from "../utils.js";
import { L } from "./i18n.js";
import { showToast } from "./ui-utils.js";

const DEBUG = false;
const log = (...a) => { if (DEBUG) console.log("[library-browse]", ...a); };

let _modal = null;
let _els = null;
let _onPick = null;
let _current = { path: "", parent: null };
let _seq = 0;

function _build() {
  if (_modal) return;
  _modal = document.createElement("div");
  _modal.className = "modal";
  _modal.id = "libBrowseModal";
  _modal.hidden = true;
  _modal.innerHTML = `
    <div class="modal-backdrop"></div>
    <div class="modal-dialog lib-browse-dialog" role="dialog" aria-modal="true" aria-labelledby="libBrowseTitle">
      <div class="lib-browse-head">
        <h3 id="libBrowseTitle">${escapeHtml(L("library.browse_title"))}</h3>
        <button class="modal-close-btn" type="button" data-act="close" aria-label="${escapeHtml(L("action.cancel"))}">×</button>
      </div>
      <p class="lib-browse-hint">${escapeHtml(L("library.browse_hint"))}</p>
      <div class="lib-browse-path">
        <button class="btn btn-ghost btn-sm" type="button" data-act="up">${escapeHtml(L("library.browse_up"))}</button>
        <input class="lib-root-input lib-browse-input" type="text" spellcheck="false" autocomplete="off">
        <button class="btn btn-ghost btn-sm" type="button" data-act="go">${escapeHtml(L("library.browse_go"))}</button>
      </div>
      <div class="lib-browse-crumbs"></div>
      <div class="lib-browse-roots"></div>
      <div class="lib-browse-list" role="listbox"></div>
      <div class="lib-browse-status"></div>
      <div class="modal-actions">
        <button class="btn btn-ghost" type="button" data-act="close">${escapeHtml(L("action.cancel"))}</button>
        <button class="btn btn-primary" type="button" data-act="pick">${escapeHtml(L("library.browse_select"))}</button>
      </div>
    </div>`;
  document.body.appendChild(_modal);
  _els = {
    input: _modal.querySelector(".lib-browse-input"),
    crumbs: _modal.querySelector(".lib-browse-crumbs"),
    roots: _modal.querySelector(".lib-browse-roots"),
    list: _modal.querySelector(".lib-browse-list"),
    status: _modal.querySelector(".lib-browse-status"),
    pick: _modal.querySelector('[data-act="pick"]'),
    up: _modal.querySelector('[data-act="up"]'),
  };

  _modal.querySelector(".modal-backdrop").addEventListener("click", close);
  _modal.addEventListener("click", (e) => {
    const act = e.target.closest("[data-act]")?.dataset.act;
    if (act === "close") close();
    else if (act === "up") { if (_current.parent !== null) navigate(_current.parent); }
    else if (act === "go") navigate(_els.input.value.trim());
    else if (act === "pick") pick();
    else if (act === "open") navigate(e.target.closest("[data-act]").dataset.path);
  });
  _els.input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); navigate(_els.input.value.trim()); }
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && _modal && !_modal.hidden) close();
  });
}

function _segments(path) {
  // "C:\Music\Rock" -> ["C:\", "Music", "Rock"]; "/music/rock" -> ["/", "music", "rock"]
  if (!path) return [];
  const win = /^[A-Za-z]:[\\/]/.test(path);
  const parts = path.split(/[\\/]+/).filter(Boolean);
  const out = [];
  if (win) {
    out.push({ label: parts[0] + "\\", path: parts[0] + "\\" });
    let acc = parts[0];
    for (const part of parts.slice(1)) { acc += "\\" + part; out.push({ label: part, path: acc }); }
  } else {
    out.push({ label: "/", path: "/" });
    let acc = "";
    for (const part of parts) { acc += "/" + part; out.push({ label: part, path: acc }); }
  }
  return out;
}

function _render(data) {
  _current = { path: data.path || "", parent: data.parent ?? null };
  _els.input.value = _current.path;
  _els.up.disabled = _current.parent === null;
  _els.pick.disabled = !_current.path;

  _els.crumbs.innerHTML = _segments(_current.path).map((seg, i, all) =>
    i === all.length - 1
      ? `<span class="lib-browse-crumb is-current">${escapeHtml(seg.label)}</span>`
      : `<button class="lib-browse-crumb" type="button" data-act="open" data-path="${escapeHtml(seg.path)}">${escapeHtml(seg.label)}</button>`
  ).join('<span class="lib-browse-sep">›</span>');

  const roots = Array.isArray(data.roots) ? data.roots : [];
  _els.roots.innerHTML = roots.map((r) =>
    `<button class="lib-browse-root${r.path === _current.path ? " is-current" : ""}" type="button" data-act="open" data-path="${escapeHtml(r.path)}">${escapeHtml(r.name)}</button>`
  ).join("");

  const entries = Array.isArray(data.entries) ? data.entries : [];
  const listed = _current.path ? entries : [];
  _els.list.innerHTML = listed.map((e) =>
    `<button class="lib-browse-item" type="button" role="option" data-act="open" data-path="${escapeHtml(e.path)}">
      <span class="lib-browse-item-name">${escapeHtml(e.name)}</span>
      ${e.has_audio ? `<span class="lib-browse-item-tag">${escapeHtml(L("library.browse_has_audio"))}</span>` : ""}
    </button>`
  ).join("");

  let status = "";
  if (data.denied) status = L("library.browse_denied");
  else if (_current.path && !listed.length) status = L("library.browse_empty");
  if (data.truncated) status = L("library.browse_truncated", { count: listed.length });
  _els.status.textContent = status;
  _els.status.hidden = !status;
}

async function navigate(path) {
  const seq = ++_seq;
  _els.list.setAttribute("aria-busy", "true");
  log("navigate", path);
  try {
    const data = await api.browseLibraryPath(path);
    if (seq !== _seq) { log("stale", path); return; }
    _render(data);
  } catch (err) {
    if (seq !== _seq) return;
    showToast(`${L("library.browse_error")}: ${err.message}`, "error");
  } finally {
    if (seq === _seq) _els.list.removeAttribute("aria-busy");
  }
}

function pick() {
  if (!_current.path) return;
  const name = _segments(_current.path).pop()?.label?.replace(/[\\/]+$/, "") || "";
  const fn = _onPick;
  close();
  fn?.(_current.path, name);
}

function close() {
  if (!_modal) return;
  _modal.hidden = true;
  _seq++;                                  // whatever is in flight is stale now
  _onPick = null;
}

// Opens the picker at `start` (a path, or "" for the entry points); `onPick`
// receives the chosen absolute path and its last segment as a suggested name.
export function openLibraryBrowser({ start = "", onPick = null } = {}) {
  _build();
  _onPick = onPick;
  _modal.hidden = false;
  navigate(start || "");
  setTimeout(() => _els.input?.focus(), 0);
}
