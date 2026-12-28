// Player layouts (sf_player_layout, per device). "classic" is the markup as it is;
// the others move the same buttons into rows of their own, so handlers, popups and
// edition gates travel with them, the way ui.js re-packs the bar for phones.
// While the player is expanded it is classic on a wide screen and EXPANDED_PHONE on a phone.
//
// A spec is { rows: [{ items: [part | "spacer"], cls?, groups?, labels? }], chips?, wide? }.
// wide: the same spec shape for a desktop window, where CSS puts the rows side by side in one strip.
// groups: the parts between spacers become boxed groups (the transport stays
// unboxed); labels: captions under each part. "track" is the text of the track (up to three lines) with the
// bitrate and 18+ chips under it unless the spec places those elsewhere.

import { Settings } from "../modules/storage-sync.js";
import { L } from "../modules/i18n.js";
import { setCustomPlayerLayout } from "./ui.js";

const KEY = "sf_player_layout";
export const PLAYER_LAYOUTS = ["classic", "zones", "compact", "groups", "groupsLine"];
const TRANSPORT = new Set(["prev", "play", "next"]);

const q = (sel) => document.querySelector(sel);
const PARTS = {
  progress: () => q("#playerBar > .player-progress"),
  cover: () => q("#playerCover"),
  track: () => q("#playerBar .player-track-info"),
  prev: () => q("#playerPrev"),
  play: () => q("#playerPlay"),
  next: () => q("#playerNext"),
  mode: () => q("#playerModeWrap"),
  search: () => q("#playerSearchWrap"),
  timer: () => q("#playerTimerWrap"),
  speed: () => q("#playerSpeedWrap"),
  queue: () => q("#playerQueue"),
  eq: () => q("#playerEqualizer"),
  volume: () => q("#playerBar .vol-row"),
  bitrate: () => q("#playerBitrate"),
  plus18: () => q("#player18plus"),
  fullscreen: () => q("#playerVideoFullscreen"),
  coverToggle: () => q("#playerCoverToggle"),
  download: () => q("#playerDownloadMp3"),
  videoQuality: () => q("#playerVideoQuality"),
  expand: () => q("#playerExpandToggleDesktop"),
};
function partLabel(name) {
  return name === "spacer" ? L("player.layout.part_spacer") : L(`player.layout.part_${name}`);
}

const RARE = ["coverToggle", "download", "videoQuality"];
const EXTRA_CHIPS = ["videoQuality", "download", "bitrate", "plus18"];
const WIDE = window.matchMedia("(min-width: 1000px)");
const WIDE_SPECS = {
  zones: { chips: EXTRA_CHIPS, rows: [
    { cls: "pw-now", items: ["cover", "track"] },
    { cls: "pw-main", items: ["mode", "prev", "play", "next", "search"] },
    { cls: "pw-seek", items: ["progress"] },
    { cls: "pw-tools", items: ["queue", "speed", "timer", "eq", "volume", "expand", "fullscreen"], labels: "short" },
  ] },
  compact: { rows: [
    { cls: "pw-main", items: ["prev", "play", "next"] },
    { cls: "pw-now", items: ["cover", "track"] },
    { cls: "pw-seek", items: ["progress"] },
    { cls: "pw-tools", items: ["videoQuality", "download", "bitrate", "plus18", "mode", "search", "timer",
      "speed", "eq", "queue", "volume", "expand", "fullscreen"] },
  ] },
  groups: { rows: [
    { cls: "pw-seek", items: ["progress"] },
    { cls: "pw-now", items: ["cover", "track"] },
    { cls: "pw-main", items: ["search", "mode", "timer", "spacer", "prev", "play", "next", "spacer",
      "speed", "eq", "volume"], groups: true },
    { cls: "pw-tools", items: ["videoQuality", "download", "bitrate", "plus18", "queue", "expand", "fullscreen"] },
  ] },
  groupsLine: { chips: EXTRA_CHIPS, rows: [
    { cls: "pw-seek", items: ["progress"] },
    { cls: "pw-main", items: ["prev", "play", "next", "mode"] },
    { cls: "pw-now", items: ["cover", "track"] },
    { cls: "pw-tools", items: ["search", "timer", "speed", "eq", "queue", "volume", "expand", "fullscreen"], groups: true },
  ] },
};
export const BUILTIN = {
  zones: { rows: [
    { items: ["progress"] },
    { items: ["cover", "track", ...RARE, "timer", "queue"] },
    { items: ["mode", "spacer", "prev", "play", "next", "spacer", "search"] },
    { items: ["speed", "eq", "volume", "fullscreen"], labels: true },
  ] },
  compact: { rows: [
    { items: ["progress"] },
    { items: ["cover", "track", "prev", "play", "next"] },
    { items: ["search", "mode", "timer", "spacer", "speed", "eq", "volume", ...RARE, "queue", "fullscreen"], groups: true },
  ] },
  groups: { rows: [
    { items: ["progress"] },
    { items: ["search", "mode", "bitrate", "plus18", "spacer", "speed", "eq", "volume", "fullscreen"], groups: true },
    { items: ["spacer", "prev", "play", "next", "spacer"] },
    { items: ["cover", "track", ...RARE, "timer", "queue"] },
  ] },
  // Groups with both boxes on the transport line: one row less, made for phones.
  groupsLine: { rows: [
    { items: ["progress"] },
    { items: ["search", "mode", "bitrate", "plus18", "spacer", "prev", "play", "next", "spacer",
      "speed", "eq", "volume", "fullscreen"], groups: true },
    { items: ["cover", "track", ...RARE, "timer", "queue"] },
  ] },
};

const PHONE = window.matchMedia("(max-width: 620px)");
const TOUCH = window.matchMedia("(hover: none) and (pointer: coarse)");
/** Until the user picks one: Classic on a computer, Console on a phone or tablet. */
export const defaultPlayerLayout = () => (PHONE.matches || TOUCH.matches ? "groupsLine" : "classic");
const EXPANDED_PHONE = {
  chips: ["videoQuality", "download", "bitrate", "plus18"],
  rows: [
    { cls: "px-art", items: ["cover"] },
    { cls: "px-head", items: ["track"] },
    { cls: "px-seek", items: ["progress"] },
    { cls: "px-main", items: ["mode", "prev", "play", "next", "eq"] },
    { cls: "px-vol", items: ["volume"] },
    { cls: "px-tools", items: ["queue", "speed", "timer", "search", "coverToggle", "fullscreen"], labels: "short" },
  ],
};

function specFor(layout) {
  return (WIDE.matches && WIDE_SPECS[layout]) || BUILTIN[layout] || null;
}

let _chosen = "classic";
let _expanded = false;
let _root = null;
const _moved = [];

function take(name, into) {
  const el = PARTS[name]?.();
  if (!el || _moved.some((m) => m.el === el)) return;
  _moved.push({ el, parent: el.parentNode, next: el.nextSibling });
  into.appendChild(el);
}

function span(cls, text) {
  const s = document.createElement("span");
  s.className = cls;
  s.textContent = text;
  return s;
}

function placeTrack(into, spec) {
  const used = new Set(spec.rows.flatMap((r) => r.items || []));
  const box = document.createElement("div");
  box.className = "pl-meta";
  take("track", box);
  const chips = (spec.chips || ["bitrate", "plus18"]).filter((n) => !used.has(n));
  if (chips.length) {
    const c = document.createElement("div");
    c.className = "pl-chips";
    chips.forEach((n) => take(n, c));
    box.appendChild(c);
  }
  into.appendChild(box);
}

function placePart(name, into, row, spec) {
  if (name === "spacer") { into.appendChild(span("pl-spacer", "")); return; }
  if (name === "track") { placeTrack(into, spec); return; }
  if (row.labels && name !== "progress") {
    if (!PARTS[name]?.()) return; // the share page has no search or video buttons: no lone caption
    const tool = document.createElement("div");
    tool.className = "pl-tool";
    take(name, tool);
    const key = `player.layout.${row.labels === "short" ? "short" : "part"}_${name}`;
    const label = span("pl-tool-label", L(key));
    label.dataset.i18n = key;
    tool.appendChild(label);
    into.appendChild(tool);
    return;
  }
  take(name, into);
}

function buildRow(row, spec) {
  const r = document.createElement("div");
  r.className = row.cls ? `pl-row ${row.cls}` : "pl-row";
  const items = (row.items || []).filter((n) => n === "spacer" || PARTS[n]);
  if (!row.groups) {
    items.forEach((n) => placePart(n, r, row, spec));
    return r;
  }
  // Groups: runs of parts between spacers, each boxed, spacers kept between them.
  let run = [];
  const flush = () => {
    if (!run.length) return;
    if (run.every((n) => TRANSPORT.has(n))) {
      run.forEach((n) => placePart(n, r, row, spec));
    } else {
      const g = document.createElement("div");
      g.className = "pl-group";
      run.forEach((n) => placePart(n, g, row, spec));
      r.appendChild(g);
    }
    run = [];
  };
  for (const n of items) {
    if (n === "spacer") { flush(); r.appendChild(span("pl-spacer", "")); } else run.push(n);
  }
  flush();
  return r;
}

function teardown() {
  // Last moved first: each saved nextSibling is then already back home.
  for (let i = _moved.length - 1; i >= 0; i--) {
    const { el, parent, next } = _moved[i];
    parent.insertBefore(el, next && next.parentNode === parent ? next : null);
  }
  _moved.length = 0;
  _root?.remove();
  _root = null;
}

function build(bar, name, spec) {
  bar.dataset.layout = name;
  _root = document.createElement("div");
  _root.className = "pl-layout";
  bar.appendChild(_root);
  for (const row of spec.rows) _root.appendChild(buildRow(row, spec));
}

function render() {
  const bar = q("#playerBar");
  if (!bar) return;
  const spec = _expanded ? null : specFor(_chosen);
  teardown();
  if (!spec) {
    bar.dataset.layout = "classic";
    document.body.classList.remove("has-player-layout");
    setCustomPlayerLayout(false);
    // ui.js brings the buttons home later in this same call; they move from there, before the next paint.
    if (_expanded && PHONE.matches) queueMicrotask(() => {
      if (_expanded && PHONE.matches && !_root) build(bar, "expanded", EXPANDED_PHONE);
    });
    return;
  }
  // The phone re-pack hands its buttons back first, then they move from home.
  setCustomPlayerLayout(true);
  document.body.classList.add("has-player-layout");
  build(bar, _chosen, spec);
}

// The page keeps room for the bar; the new layouts are taller than the CSS assumes.
function trackHeight() {
  const bar = q("#playerBar");
  if (!bar || typeof ResizeObserver === "undefined") return;
  new ResizeObserver(() => {
    document.documentElement.style.setProperty("--player-layout-h", `${Math.ceil(bar.offsetHeight)}px`);
  }).observe(bar);
}

/** own: false on a page without the layout setting (share links): the default, whatever the visitor chose in the app. */
export function initPlayerLayout({ own = true } = {}) {
  trackHeight();
  // No default passed to get(): it would be cached as if the user had chosen it.
  const current = () => (own && Settings.get(KEY)) || defaultPlayerLayout();
  const refresh = () => {
    const next = current();
    if (next === _chosen) return;
    _chosen = next;
    render();
  };
  _chosen = current();
  render();
  if (own) window.addEventListener("sf:player_layout_change", (e) => { _chosen = String(e.detail || defaultPlayerLayout()); render(); });
  PHONE.addEventListener("change", refresh);
  TOUCH.addEventListener("change", refresh);
  window.addEventListener("sf:player_expanded", (e) => {
    const next = !!e.detail;
    if (next === _expanded) return;
    _expanded = next;
    render();
  });
  PHONE.addEventListener("change", () => { if (_expanded) render(); });
  WIDE.addEventListener("change", () => { if (!_expanded) render(); });
}
