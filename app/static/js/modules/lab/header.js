import { L } from "../i18n.js";
import { escapeAttr, escapeHtml } from "./state.js";

export const LPH_ICONS = {
  back:  '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m15 18-6-6 6-6"/></svg>',
  play:  '<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>',
  add:   '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h13M3 12h13M3 18h7"/><path d="M19 15v6M16 18h6"/></svg>',
  search:'<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>',
  fit:   '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 9V5a1 1 0 0 1 1-1h4M20 9V5a1 1 0 0 0-1-1h-4M4 15v4a1 1 0 0 0 1 1h4M20 15v4a1 1 0 0 1-1 1h-4"/></svg>',
  zoomIn:'<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>',
  zoomOut:'<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M5 12h14"/></svg>',
  legend:'<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 6h16M4 12h16M4 18h16"/><circle cx="7" cy="6" r="1" fill="currentColor" stroke="none"/><circle cx="7" cy="12" r="1" fill="currentColor" stroke="none"/><circle cx="7" cy="18" r="1" fill="currentColor" stroke="none"/></svg>',
};

export function lphAvatar(initial, hue) {
  return `<div class="lph-avatar" style="--h:${hue}deg"><span>${escapeHtml(initial)}</span></div>`;
}
export function lphIconBtn(id, icon, title) {
  return `<button type="button" class="btn lph-btn-icon" id="${id}" title="${escapeAttr(title)}">${icon}</button>`;
}
export function lphBtn(id, icon, label, { primary = false } = {}) {
  return `<button type="button" class="btn${primary ? " btn-primary" : ""}" id="${id}">${icon}<span>${escapeHtml(label)}</span></button>`;
}
export function lphSearch(id, placeholder) {
  return `<div class="lph-search">${LPH_ICONS.search}<input id="${id}" type="text" placeholder="${escapeAttr(placeholder)}" autocomplete="off" spellcheck="false" /></div>`;
}
export function lphPills(pills) {
  if (!pills || !pills.length) return "";
  return `<div class="lph-pills">${pills.map(p => `<span class="lph-pill"><b>${escapeHtml(String(p.value))}</b>${p.label ? ` ${escapeHtml(p.label)}` : ""}</span>`).join("")}</div>`;
}
export function lphBreadcrumbs(parts) {
  return parts.map((p, i) =>
    `<span class="lph-crumb" data-idx="${i}">${escapeHtml(p)}</span>`
  ).join('<span class="lph-crumb-sep">/</span>');
}

export function renderLabHeader({ back = false, backLabel = true, leading = "", title = "", subtitle = "", middle = "", actions = "" } = {}) {
  // backLabel:false keeps the button to an icon square, for panes whose header
  // row is tight — the breadcrumbs below already say where "back" leads.
  const backBtn = back
    ? backLabel
      ? `<button type="button" class="btn" data-lph-back>${LPH_ICONS.back}<span>${L("lab.back")}</span></button>`
      : `<button type="button" class="btn lph-btn-icon" data-lph-back title="${escapeAttr(L("lab.back"))}" aria-label="${escapeAttr(L("lab.back"))}">${LPH_ICONS.back}</button>`
    : "";
  const titleBlock = (title || subtitle)
    ? `<div class="lph-titles">
         ${title ? `<div class="lph-title">${title}</div>` : ""}
         ${subtitle ? `<div class="lph-subtitle">${subtitle}</div>` : ""}
       </div>`
    : "";
  return `
    <header class="lab-pane-header">
      <div class="lph-left">
        ${backBtn}
        ${leading || ""}
        ${titleBlock}
      </div>
      ${middle ? `<div class="lph-middle">${middle}</div>` : ""}
      ${actions ? `<div class="lph-actions">${actions}</div>` : ""}
    </header>
  `;
}
