/** Markup of the explorer's rows and tiles, for every view and for search results. */
import { L } from "../i18n.js";
import { formatDuration } from "../ui-utils.js";
import { formatBytes } from "../../utils.js";
import { matchRanges } from "./explorer-search.js";
import { escapeAttr, escapeHtml, labCoverUrl } from "./state.js";

const viewIcon = (body) => `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;

export const EXPLORER_VIEWS = {
  list: viewIcon('<path d="M9 6h11M9 12h11M9 18h11"/><path d="M4 6h.01M4 12h.01M4 18h.01"/>'),
  table: viewIcon('<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 10h18M10 10v10"/>'),
  small: viewIcon('<path d="M4 4h4v4H4zM10 4h4v4h-4zM16 4h4v4h-4zM4 10h4v4H4zM10 10h4v4h-4zM16 10h4v4h-4zM4 16h4v4H4zM10 16h4v4h-4zM16 16h4v4h-4z"/>'),
  medium: viewIcon('<rect x="4" y="4" width="7" height="7" rx="1"/><rect x="13" y="4" width="7" height="7" rx="1"/><rect x="4" y="13" width="7" height="7" rx="1"/><rect x="13" y="13" width="7" height="7" rx="1"/>'),
  large: viewIcon('<rect x="4" y="4" width="16" height="16" rx="2"/><path d="m4 16 5-5 4 4 3-3 4 4"/>'),
};

export const MORE_ICON = '<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true"><circle cx="12" cy="5" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="12" cy="19" r="1.8"/></svg>';
const _more = () => `<button type="button" class="explorer-more" data-more-menu title="${escapeAttr(L("playlist.more_actions"))}" aria-label="${escapeAttr(L("playlist.more_actions"))}">${MORE_ICON}</button>`;

const _pick = (item) => (item.track ? `<button type="button" class="explorer-pick" data-pick title="${escapeAttr(L("curate.select"))}" aria-label="${escapeAttr(L("curate.select"))}"></button>` : "");

const FOLDER_SVG = '<svg viewBox="0 0 24 24" width="40" height="40" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>';
const OVERLAY = `
  <div class="play-overlay">
    <div class="loading-spinner"></div>
    <div class="eq-bars"><span></span><span></span><span></span></div>
    <svg class="icon-play" viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"><path d="M8 5v14l11-7-11-7z" fill="currentColor" /></svg>
    <svg class="icon-pause" viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"><path d="M6 5h4v14H6zm8 0h4v14h-4z" fill="currentColor" /></svg>
  </div>`;

function _identityAttrs(track) {
  if (!track) return "";
  // As the player names it (normalizeLocal): the row lights up by these two.
  const device = track.provider === "device";
  const provider = device ? "device" : "local";
  const sourceId = device ? track.device_id : track.rel_path;
  if (!sourceId) return "";
  return ` data-provider="${escapeAttr(provider)}" data-source-id="${escapeAttr(sourceId)}"`;
}

function _icon({ type, track }) {
  if (type === "dir") return FOLDER_SVG;
  const cover = !!track?.has_cover;
  return `${cover ? `<img class="explorer-thumb" data-cover-url="${escapeAttr(labCoverUrl(track) || "")}" loading="lazy" decoding="async">` : ""}
    <svg viewBox="0 0 24 24" width="40" height="40" fill="none" stroke="currentColor" stroke-width="1.5"${cover ? ' style="display:none"' : ""}><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>
    ${track ? OVERLAY : ""}`;
}

function _marked(name, terms) {
  let html = "", at = 0;
  for (const [start, end] of matchRanges(name, terms)) {
    html += `${escapeHtml(name.slice(at, start))}<mark>${escapeHtml(name.slice(start, end))}</mark>`;
    at = end;
  }
  return html + escapeHtml(name.slice(at));
}

const _open = (item, i) =>
  `<div class="explorer-item ${item.type}${item.track ? " track" : ""}" data-i="${i}" title="${escapeAttr(item.name)}"${_identityAttrs(item.track)}>${_pick(item)}<div class="icon">${_icon(item)}</div>`;

const _tile = (item, i) => `${_open(item, i)}<div class="name">${escapeHtml(item.name)}</div>${_more()}</div>`;

const _tableRow = (item, i) => `${_open(item, i)}
  <div class="name">${escapeHtml(item.name)}</div>
  <div class="cell cell-artist">${escapeHtml(item.track?.artist || "")}</div>
  <div class="cell cell-num">${formatDuration(item.track?.duration)}</div>
  <div class="cell cell-num cell-size">${item.track?.size ? formatBytes(item.track.size) : ""}</div>${_more()}</div>`;

const _tableHead = () => `<div class="explorer-table-head"><span></span><span>${L("lab.col_name")}</span><span class="cell-artist">${L("lab.col_artist")}</span><span class="cell-num">${L("lab.col_duration")}</span><span class="cell-num cell-size">${L("lab.col_size")}</span><span></span></div>`;

/** The open folder in the chosen view. */
export function folderHtml(items, view) {
  const table = view === "table";
  return `<div class="explorer-grid view-${escapeAttr(view)}">${table ? _tableHead() : ""}${items.map(table ? _tableRow : _tile).join("")}</div>`;
}

/** Search results: each one says where it lies and leads there. */
export function resultsHtml(items, terms, folderIcon) {
  return items.map((item, i) => `${_open(item, i)}
    <div class="found">
      <div class="name">${_marked(item.name, terms)}</div>
      <div class="where">${escapeHtml(item.path.join(" / "))}</div>
    </div>
    <button type="button" class="btn lph-btn-icon" data-go title="${escapeAttr(L("lab.open_folder"))}" aria-label="${escapeAttr(L("lab.open_folder"))}">${folderIcon}</button>${_more()}</div>`).join("");
}
