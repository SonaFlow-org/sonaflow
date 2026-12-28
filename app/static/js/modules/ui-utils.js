/**
 * UI Utilities and Helpers
 */

import { escapeHtml, formatBytes } from "../utils.js";
const L = (key, params) => (window.L ? window.L(key, params) : key);

// DOM references for Confirm Modal (lazy initialization)
let _confirmModal, _confirmTitle, _confirmText, _confirmOk, _confirmCancel, _confirmAlt;
let _confirmHandler = null;
let _confirmAltHandler = null;
let _activeDropdown = null;
let _activeDropdownBtn = null;
let _activeDropdownHandler = null;
let _activeScrollHandler = null;

function initConfirm() {
  if (_confirmModal) return;
  _confirmModal = document.querySelector("#confirmModal");
  _confirmTitle = document.querySelector("#confirmTitle");
  _confirmText = document.querySelector("#confirmText");
  _confirmOk = document.querySelector("#confirmOk");
  _confirmCancel = document.querySelector("#confirmCancel");
  _confirmAlt = document.querySelector("#confirmAlt");

  const close = () => {
    _confirmModal.hidden = true;
    _confirmHandler = null;
    _confirmAltHandler = null;
  };

  _confirmOk?.addEventListener("click", async () => {
    const h = _confirmHandler;
    close();
    if (h) await h();
  });
  _confirmAlt?.addEventListener("click", async () => {
    const h = _confirmAltHandler;
    close();
    if (h) await h();
  });
  _confirmCancel?.addEventListener("click", close);
  _confirmModal?.querySelector(".modal-backdrop")?.addEventListener("click", close);
  
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !_confirmModal.hidden) close();
  });
}

// altText/onAlt add a third, non-destructive choice between OK and Cancel —
// e.g. "hide it for me" next to "delete it for everyone".
export function confirmAction({ title, text, okText, onOk, okClass, hideCancel, altText, onAlt, altClass }) {
  initConfirm();
  _confirmTitle.textContent = title || L("confirm.title", "Confirm?");
  _confirmText.textContent = text || "";
  _confirmOk.textContent = okText || "OK";
  _confirmOk.className = `btn ${okClass || "btn-danger"}`;
  _confirmCancel.hidden = !!hideCancel;
  _confirmHandler = onOk;
  _confirmAltHandler = onAlt || null;
  if (_confirmAlt) {
    _confirmAlt.hidden = !onAlt;
    _confirmAlt.textContent = altText || "";
    _confirmAlt.className = `btn ${altClass || "btn-ghost"}`;
  }
  _confirmModal.hidden = false;
}

// Same dialog as #confirmModal (index.html), built on demand: awaitable, and
// available on pages that do not ship that static block.
export function showConfirm({ title, text, okLabel, cancelLabel } = {}) {
  document.getElementById("uiConfirmModal")?.remove();

  const modal = document.createElement("div");
  modal.id = "uiConfirmModal";
  modal.className = "modal";
  modal.innerHTML = `
    <div class="modal-backdrop"></div>
    <div class="modal-dialog" role="dialog" aria-modal="true">
      <h3>${escapeHtml(title || L("action.confirm_title"))}</h3>
      <p>${escapeHtml(text || "")}</p>
      <div class="modal-actions">
        <button class="btn btn-ghost" data-confirm-cancel>${escapeHtml(cancelLabel || L("action.cancel"))}</button>
        <button class="btn btn-danger" data-confirm-ok>${escapeHtml(okLabel || L("action.confirm"))}</button>
      </div>
    </div>`;
  document.body.appendChild(modal);

  const $ok = modal.querySelector("[data-confirm-ok]");

  return new Promise((resolve) => {
    const settle = (result) => {
      document.removeEventListener("keydown", onKey, true);
      modal.remove();
      resolve(result);
    };
    const onKey = (e) => {
      if (e.key === "Escape") { e.preventDefault(); settle(false); }
      else if (e.key === "Enter") { e.preventDefault(); settle(true); }
    };
    document.addEventListener("keydown", onKey, true);
    modal.querySelector(".modal-backdrop").addEventListener("click", () => settle(false));
    modal.querySelector("[data-confirm-cancel]").addEventListener("click", () => settle(false));
    $ok.addEventListener("click", () => settle(true));
    requestAnimationFrame(() => $ok.focus());
  });
}

/// Runs an async action with its button visibly busy: disabled for the duration
/// and filled with a sweep, so a request that takes a second cannot be mistaken
/// for a click that did nothing.
export async function withBusyButton(btn, run, { hold = false } = {}) {
  if (!btn) return run();
  btn.classList.add("is-busy");
  btn.disabled = true;
  try {
    const result = await run();
    // hold: the action ends in a page reload. Releasing the button now would
    // offer a second click on a page that is already going away.
    if (hold) await new Promise(() => {});
    return result;
  } finally {
    btn.classList.remove("is-busy");
    btn.disabled = false;
  }
}

/// Binds a click once, however many times the caller is re-run (admin sections
/// re-wire themselves every time they are opened).
export function bindBusyClick(btn, run, opts = {}) {
  if (!btn || btn.dataset.busyBound === "1") return;
  btn.dataset.busyBound = "1";
  btn.addEventListener("click", () => withBusyButton(btn, run, opts));
}

export function showToast(msg, type = "info", duration = 3000) {
  const t = document.createElement("div");
  t.className = `lib-toast lib-toast--${type}`;
  if (msg instanceof HTMLElement) {
    t.appendChild(msg);
  } else {
    t.textContent = msg;
  }
  document.body.appendChild(t);
  requestAnimationFrame(() => t.classList.add("lib-toast--visible"));
  if (duration > 0) {
    setTimeout(() => {
      t.classList.remove("lib-toast--visible");
      t.addEventListener("transitionend", () => t.remove(), { once: true });
    }, duration);
  }
  return t;
}

export function showLabelInput({ anchor, placeholder = L("label.name_placeholder", "Name…"), defaultValue = "", onConfirm }) {
  document.querySelector(".lib-label-popover")?.remove();

  const pop = document.createElement("div");
  pop.className = "lib-label-popover";
  pop.innerHTML = `
    <input class="lib-label-popover-input" type="text" maxlength="64"
           placeholder="${escapeHtml(placeholder)}" value="${escapeHtml(defaultValue)}">
    <button class="lib-label-popover-ok" title="${escapeHtml(L("action.save", "Save"))}">
      <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>
    </button>
    <button class="lib-label-popover-cancel" title="${escapeHtml(L("action.cancel", "Cancel"))}">
      <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M6 18L18 6"/></svg>
    </button>`;

  document.body.appendChild(pop);

  const input = pop.querySelector(".lib-label-popover-input");

  placeDropdown(pop, anchor);

  requestAnimationFrame(() => {
    input.focus();
    if (defaultValue) input.select();
    pop.classList.add("lib-label-popover--visible");
  });

  const close = () => {
    pop.classList.remove("lib-label-popover--visible");
    pop.addEventListener("transitionend", () => pop.remove(), { once: true });
  };

  const confirm = async () => {
    const val = input.value.trim();
    if (!val) { input.classList.add("lib-label-popover-input--error"); input.focus(); return; }
    close();
    await onConfirm(val);
  };

  pop.querySelector(".lib-label-popover-ok").addEventListener("click", (e) => { e.stopPropagation(); confirm(); });
  pop.querySelector(".lib-label-popover-cancel").addEventListener("click", (e) => { e.stopPropagation(); close(); });
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); confirm(); }
    if (e.key === "Escape") { e.preventDefault(); close(); }
    input.classList.remove("lib-label-popover-input--error");
  });

  setTimeout(() => {
    document.addEventListener("click", function handler(e) {
      if (!pop.contains(e.target) && e.target !== anchor) {
        close();
        document.removeEventListener("click", handler);
      }
    });
  }, 50);
}

export function formatDuration(sec) {
  if (!sec || isNaN(sec)) return "";
  const m = Math.floor(sec / 60);
  const s = String(Math.floor(sec % 60)).padStart(2, "0");
  return `${m}:${s}`;
}

function getSelectLabel(select) {
  const selected = select.options[select.selectedIndex];
  if (!selected) return "";
  const key = selected.dataset.i18n;
  if (key && window.L) return window.L(key);
  return selected.textContent.trim();
}

function getSelectIcon(option) {
  const iconName = option?.dataset?.icon;
  const icons = window.SF_SYSTEM_ICONS || {};
  return iconName ? icons[iconName] || "" : "";
}

export function syncCustomSelectButton(select, button = null) {
  const target = button || select?.parentNode?.querySelector(".custom-select-btn");
  if (!select || !target) return;

  const selected = select.options[select.selectedIndex];
  if (!selected) return;

  target.disabled = select.disabled;
  const icon = getSelectIcon(selected);
  const label = escapeHtml(getSelectLabel(select));
  target.classList.toggle("has-select-icon", !!icon);
  target.innerHTML = icon
    ? `<span class="select-option-icon" aria-hidden="true">${icon}</span><span class="select-option-label">${label}</span>`
    : label;
}

/**
 * html carries `zoom: var(--ui-scale)` (base.css): client rects and touch
 * coordinates come back in visual px, while style px on a fixed element are
 * layout px that get zoomed again. Divide a measured value by this before
 * writing it into a style.
 */
export function uiZoom() {
  const z = parseFloat(getComputedStyle(document.documentElement).zoom);
  return Number.isFinite(z) && z > 0 ? z : 1;
}

/**
 * Places a floating menu at its anchor and keeps it inside the viewport.
 *
 * Two traps this exists to hide from callers: html carries `zoom: var(--ui-scale)`
 * (base.css), so client rects come back in visual px while inline offsets of a
 * fixed element are read as layout px — mixing them drops the menu far from its
 * button; and a menu taller than the room below the anchor has to flip or scroll
 * instead of running off the screen.
 *
 * scrollTarget: the inner list that should scroll, when the menu has a fixed
 * header (search field) that must stay put.
 */
export function placeDropdown(el, anchor, { align = "start", gap = 6, margin = 8, scrollTarget = null, prefer = "below", resize = true } = {}) {
  el.style.position = "fixed";
  el.style.right = "auto";
  el.style.bottom = "auto";
  // Dropping maxHeight to measure also drops scrollTop, so put the reader back
  // where they were once the room is known again.
  const scrolled = scrollTarget || el;
  const keptScroll = scrolled.scrollTop;
  el.style.maxHeight = "";
  if (scrollTarget) scrollTarget.style.maxHeight = "";
  if (!el.parentNode) document.body.appendChild(el);

  // The entry animation (modal-in, fill-mode both) already holds the element at
  // translateY(8px) scale(.97), so a rect measured now is the animated frame and
  // not the resting box. An important inline declaration outranks an animation;
  // it is restored at the end, which leaves a running animation running.
  const hadTransform = el.style.getPropertyValue("transform");
  const hadTransformPriority = el.style.getPropertyPriority("transform");
  el.style.setProperty("transform", "none", "important");

  // px written into style.left are not px read from a client rect: html carries
  // zoom (--ui-scale), and a transformed or filtered ancestor — the player bar —
  // becomes the containing block for its fixed children. So measure the mapping
  // instead of assuming it: park the element at two known offsets, see how far
  // it actually moved, and work in viewport coordinates from there.
  el.style.left = "0px";
  el.style.top = "0px";
  const base = el.getBoundingClientRect();
  el.style.left = "100px";
  const unit = (el.getBoundingClientRect().left - base.left) / 100 || 1;
  const toStyle = (want, zero) => `${(want - zero) / unit}px`;

  const a = anchor.getBoundingClientRect();
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  el.style.maxWidth = toStyle(vw - margin * 2, 0);

  const r = el.getBoundingClientRect();
  const w = r.width;
  const h = r.height;
  const desired = align === "end" ? a.right - w
    : align === "center" ? a.left + a.width / 2 - w / 2
    : a.left;
  el.style.left = toStyle(Math.max(margin, Math.min(desired, vw - w - margin)), base.left);

  const below = vh - margin - (a.bottom + gap);
  const above = a.top - gap - margin;
  const flip = prefer === "above" ? (h <= above || above > below) : (h > below && above > below);
  const room = flip ? above : below;
  const wantTop = flip ? Math.max(margin, a.top - gap - Math.min(h, above)) : a.bottom + gap;
  el.style.top = toStyle(wantTop, base.top);

  if (resize && h > room) {
    el.style.maxHeight = toStyle(Math.max(96, room), 0);
    if (scrollTarget) {
      const chrome = h - scrollTarget.getBoundingClientRect().height;
      scrollTarget.style.maxHeight = toStyle(Math.max(80, room - chrome), 0);
      scrollTarget.style.overflowY = "auto";
    } else {
      el.style.overflowY = "auto";
    }
  }

  if (keptScroll) scrolled.scrollTop = keptScroll;
  el.style.setProperty("transform", hadTransform, hadTransformPriority);
}

/** The "..." button of a list row; the caller opens its menu. */
export function createRowMenuButton(title) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "track-mobile-menu-btn";
  btn.title = title;
  btn.setAttribute("aria-label", title);
  btn.innerHTML = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" aria-hidden="true"><circle cx="12" cy="5" r="1.6" fill="currentColor"/><circle cx="12" cy="12" r="1.6" fill="currentColor"/><circle cx="12" cy="19" r="1.6" fill="currentColor"/></svg>`;
  return btn;
}

export function removeCustomDropdown() {
  if (_activeDropdown) {
    _activeDropdown.remove();
    _activeDropdown = null;
  }
  if (_activeDropdownBtn) {
    _activeDropdownBtn.dataset.selectOpen = "false";
    _activeDropdownBtn = null;
  }
  if (_activeDropdownHandler) {
    document.removeEventListener("click", _activeDropdownHandler);
    _activeDropdownHandler = null;
  }
  if (_activeScrollHandler) {
    window.removeEventListener("scroll", _activeScrollHandler, true);
    window.removeEventListener("resize", _activeScrollHandler);
    _activeScrollHandler = null;
  }
}

/**
 * Universal manager for custom dropdown selects.
 * Handles toggle state, closing existing menus, positioning, and cleanup.
 */
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape" || !_activeDropdown) return;
  e.preventDefault();
  e.stopPropagation();
  const anchor = _activeDropdownBtn;
  removeCustomDropdown();
  if (anchor?.isConnected) anchor.focus?.({ preventScroll: true });
}, true);

export function toggleDropdown(anchor, createFn) {
  const wasOpen = anchor.dataset.selectOpen === "true";
  removeCustomDropdown();
  if (wasOpen) return;

  const dropdown = createFn();
  if (!dropdown) return;

  if (!dropdown.parentNode) {
    document.body.appendChild(dropdown);
  }

  // Callers describe which edge to align to (data-align="end"); where the menu
  // actually lands is decided here, once, for every dropdown in the app.
  const align = dropdown.dataset.align === "end" ? "end" : "start";
  placeDropdown(dropdown, anchor, { align });

  _activeDropdown = dropdown;
  _activeDropdownBtn = anchor;
  anchor.dataset.selectOpen = "true";

  _activeDropdownHandler = (e) => {
    if (!dropdown.contains(e.target) && !anchor.contains(e.target)) {
      removeCustomDropdown();
    }
  };

  setTimeout(() => {
    if (_activeDropdownHandler) {
      document.addEventListener("click", _activeDropdownHandler);
    }
  }, 0);

  _activeScrollHandler = (e) => {
    // A wheel inside the menu is not the page moving under it. Re-placing clears
    // maxHeight for a frame, the content stops overflowing, and the browser resets
    // scrollTop to 0 — which reads as a menu that refuses to scroll.
    if (e?.target && dropdown.contains(e.target)) return;
    if (!dropdown.isConnected || !anchor.isConnected) { removeCustomDropdown(); return; }
    const r = anchor.getBoundingClientRect();
    if (r.bottom < 0 || r.top > window.innerHeight) { removeCustomDropdown(); return; }
    placeDropdown(dropdown, anchor, { align });
  };
  window.addEventListener("scroll", _activeScrollHandler, true);
  window.addEventListener("resize", _activeScrollHandler);
}

function openCustomSelectDropdown(select, button) {
  if (select.disabled) return;

  toggleDropdown(button, () => {
    const dropdown = document.createElement("div");
    dropdown.className = "custom-select-dropdown";

    dropdown.style.minWidth = `${button.offsetWidth}px`;

    for (const option of select.options) {
      // Gated away (a capability this install does not have): the native select
      // honours `hidden`, and so must the list that replaces it.
      if (option.hidden) continue;
      const item = document.createElement("button");
      item.type = "button";
      item.className = "custom-select-dropdown-item";
      
      const key = option.dataset.i18n;
      if (key) item.dataset.i18n = key;
      
      const icon = getSelectIcon(option);
      const label = escapeHtml((key && window.L) ? window.L(key) : option.textContent);
      item.classList.toggle("has-select-icon", !!icon);
      item.innerHTML = icon
        ? `<span class="select-option-icon" aria-hidden="true">${icon}</span><span class="select-option-label">${label}</span>`
        : label;
      item.disabled = option.disabled;
      if (option.disabled) item.classList.add("disabled");
      if (option.selected) item.classList.add("active");
      item.addEventListener("click", () => {
        if (option.disabled) return;
        select.value = option.value;
        select.dispatchEvent(new Event("change", { bubbles: true }));
        syncCustomSelectButton(select, button);
        removeCustomDropdown();
      });
      dropdown.appendChild(item);
    }
    return dropdown;
  });
}

export function initCustomSelects(root = document) {
  const selects = root.querySelectorAll("select:not([data-custom-native='true'])");
  for (const select of selects) {
    if (select.dataset.customSelectInitialized) continue;

    const wrapper = document.createElement("div");
    wrapper.className = "custom-select-wrapper";
    select.parentNode.insertBefore(wrapper, select);
    wrapper.appendChild(select);

    const button = document.createElement("button");
    button.type = "button";
    button.className = `${select.className} custom-select-btn`;
    syncCustomSelectButton(select, button);
    button.disabled = select.disabled;

    button.addEventListener("click", (e) => {
      e.stopPropagation();
      openCustomSelectDropdown(select, button);
    });

    select.style.display = "none";
    select.dataset.customSelectInitialized = "true";

    select.addEventListener("change", () => {
      syncCustomSelectButton(select, button);
    });

    wrapper.appendChild(button);
  }
}

export function makeRelPath(absPath) {
  if (!absPath) return "";
  // The server sends it relative to the downloads folder already.
  if (!/^([a-z]:)?[\\/]/i.test(absPath)) return absPath;
  const markers = ["/data/downloads/", "/downloads/"];
  for (const m of markers) {
    const idx = absPath.indexOf(m);
    if (idx !== -1) return absPath.slice(idx + m.length);
  }
  const parts = absPath.split("/").filter(Boolean);
  return parts.slice(-3).join("/");
}

export function encodeFilePath(p) {
  return p.split("/").map(encodeURIComponent).join("/");
}

export function setBtnLabel(btn, text) {
  const label = btn.querySelector(".label");
  if (label) label.textContent = text;
}

export function setBtnProgress(btn, frac) {
  const fill = btn.querySelector(".progress-fill");
  if (fill) fill.style.width = `${Math.max(0, Math.min(1, frac)) * 100}%`;
}

/**
 * Animates container content changes (e.g. during pagination).
 * Creates a 3D cube transition effect.
 */
export async function animateTransition(container, renderFn, direction = "next") {
  if (!container || !container.children.length) { await renderFn(); return; }

  // Create temporary copy of current content for exit animation
  const oldContent = document.createElement("div");
  oldContent.className = "view-transition-wrapper out";
  oldContent.replaceChildren(...container.childNodes);

  // Render new content. renderFn may be async (e.g. loadChartSource does a
  // network fetch) — must await it before snapshotting below, otherwise for an
  // async renderFn this runs right after its first `await` yields, capturing
  // an empty container as "new content". That empty snapshot is what finish()
  // restores later (see below), wiping out whatever renderFn eventually renders.
  await renderFn();

  // Wrap new content for entrance animation
  const newContent = document.createElement("div");
  newContent.className = "view-transition-wrapper in";
  newContent.replaceChildren(...container.childNodes);

  container.replaceChildren(oldContent, newContent);

  const slideClass = direction === "next" ? "slide-left" : "slide-right";
  container.classList.add("view-transition-container", slideClass);

  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    container.classList.remove("view-transition-container", "slide-left", "slide-right");
    container.replaceChildren(...newContent.childNodes);
  };
  newContent.addEventListener("animationend", finish, { once: true });

  // power-save (ps-animations) sets `animation: none !important` globally,
  // so animationend never fires — finish synchronously; the timeout covers
  // other lost-event cases (hidden tab, interrupted animation)
  const cs = getComputedStyle(newContent);
  if (cs.animationName === "none" || parseFloat(cs.animationDuration) === 0) {
    finish();
  } else {
    setTimeout(finish, 400);
  }
}

export function showCacheModal({ title, hint, tracks, limitAllText, onConfirm }) {
  if (!tracks || !tracks.length) return;

  const modalId = "cacheLimitModal";
  document.getElementById(modalId)?.remove();

  const modal = document.createElement("div");
  modal.id = modalId;
  modal.className = "modal";
  modal.innerHTML = `
    <div class="modal-backdrop"></div>
    <div class="modal-dialog" style="max-width: 400px;">
      <h3 style="margin-bottom: 12px; font-weight: 600; display: flex; align-items: center; gap: 8px;">
        <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="var(--accent)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
          <polyline points="7 10 12 15 17 10" />
          <line x1="12" y1="15" x2="12" y2="3" />
        </svg>
        ${escapeHtml(title)}
      </h3>
      <p style="margin-bottom: 18px; line-height: 1.5; font-size: 13.5px; color: var(--fg-dim);">
        ${escapeHtml(hint)}
      </p>

      <div style="margin-bottom: 20px;">
        <span class="field-label">${escapeHtml(L("playlist.cache_limit_label"))}</span>
        <div class="custom-select-wrapper" style="width: 100%;">
          <select id="cacheLimitSelect" class="popover-select" style="width: 100%; height: 40px; font-size: 14px; font-weight: 600;">
            <option value="10">10</option>
            <option value="50">50</option>
            <option value="100" selected>100</option>
            <option value="200">200</option>
            <option value="500">500</option>
            <option value="all">${escapeHtml(limitAllText)}</option>
          </select>
        </div>
      </div>

      <div style="background: rgba(255,255,255,0.03); border: 1px solid var(--border-hi); border-radius: 10px; padding: 12px 16px; margin-bottom: 20px; font-size: 13px;">
        <div style="display: flex; justify-content: space-between; margin-bottom: 8px;">
          <span style="color: var(--fg-dim);">${escapeHtml(L("playlist.cache_modal_tracks"))}</span>
          <strong id="cacheModalCount" style="color: var(--accent); font-family: var(--font-mono);">0</strong>
        </div>
        <div style="display: flex; justify-content: space-between;">
          <span style="color: var(--fg-dim);">${escapeHtml(L("playlist.cache_modal_size"))}</span>
          <strong id="cacheModalSize" style="color: var(--fg); font-family: var(--font-mono);">0 B</strong>
        </div>
      </div>

      <div class="modal-actions">
        <button class="btn btn-ghost" id="cacheModalCancel" style="height: 38px; border-radius: 10px;">
          ${escapeHtml(L("action.cancel"))}
        </button>
        <button class="btn btn-primary" id="cacheModalOk" style="height: 38px; border-radius: 10px; font-weight: 700;">
          ${escapeHtml(L("playlist.cache_modal_start"))}
        </button>
      </div>
    </div>
  `;

  document.body.appendChild(modal);
  initCustomSelects(modal);

  const $select = modal.querySelector("#cacheLimitSelect");
  const $count = modal.querySelector("#cacheModalCount");
  const $size = modal.querySelector("#cacheModalSize");

  function updateEstimates() {
    const val = $select.value;
    const count = val === "all" ? tracks.length : Math.min(parseInt(val, 10), tracks.length);

    let totalBytes = 0;
    for (let i = 0; i < count; i++) {
      const t = tracks[i];
      if (t.size) {
        totalBytes += t.size;
      } else if (t.duration) {
        totalBytes += t.duration * 40000; // 320kbps estimate
      } else {
        totalBytes += 8 * 1024 * 1024; // 8MB default
      }
    }

    $count.textContent = count;
    $size.textContent = formatBytes(totalBytes);
  }

  $select.addEventListener("change", updateEstimates);
  updateEstimates();

  const close = () => modal.remove();
  modal.querySelector(".modal-backdrop").addEventListener("click", close);
  modal.querySelector("#cacheModalCancel").addEventListener("click", close);

  modal.querySelector("#cacheModalOk").addEventListener("click", () => {
    const val = $select.value;
    const count = val === "all" ? tracks.length : Math.min(parseInt(val, 10), tracks.length);
    close();
    onConfirm(count);
  });
}

// Shared page-number strip (library, playlist). Returns true when buttons were rendered.
export function renderPagination(container, totalPages, currentPage, onPage) {
  if (!container) return false;
  if (totalPages <= 1) { container.hidden = true; return false; }
  container.hidden = false;

  const btn = (label, p) => {
    const b = document.createElement("button");
    b.className = "lib-page-btn";
    b.textContent = label;
    if (p === null) { b.disabled = true; return b; }
    if (p === currentPage) { b.classList.add("active"); return b; }
    b.addEventListener("click", () => {
      onPage(p);
      (container.closest("[data-scroller]") || window).scrollTo({ top: 0, behavior: "smooth" });
    });
    return b;
  };

  const items = [btn("←", currentPage > 1 ? currentPage - 1 : null)];
  const pages = new Set([1, totalPages]);
  for (let p = Math.max(1, currentPage - 2); p <= Math.min(totalPages, currentPage + 2); p++) pages.add(p);
  const sorted = [...pages].sort((a, b) => a - b);
  let prev = 0;
  for (const p of sorted) {
    if (p - prev > 1) {
      const e = document.createElement("button");
      e.className = "lib-page-btn ellipsis"; e.textContent = "…"; e.disabled = true;
      items.push(e);
    }
    items.push(btn(String(p), p));
    prev = p;
  }
  items.push(btn("→", currentPage < totalPages ? currentPage + 1 : null));
  container.replaceChildren(...items);
  return true;
}
