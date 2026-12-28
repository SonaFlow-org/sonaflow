/**
 * Unified track rendering logic
 */
import { isPlaying, isCurrentPaused } from "../player.js";
import { formatDuration } from "./ui-utils.js";
import { setCachedImage, serverImageUrl, setDirectCoverSrc, isMetaCoverUrl } from "./browser-image-cache.js";

// The track behind every drawn row, for features that work on any list.
const _rowTracks = new WeakMap();
const _rowHooks = [];
export const trackOfRow = (node) => _rowTracks.get(node)?.() || null;
export const onTrackRow = (hook) => _rowHooks.push(hook);
/** `get` returns the track in the player's form; called only when someone asks. */
export function bindRowTrack(node, get) {
  _rowTracks.set(node, get);
  for (const hook of _rowHooks) hook(node);
}

let _tplTrack = null;
let _downloadFmt = "mp3";

function initTpl() {
  if (_tplTrack) return;
  _tplTrack = document.querySelector("#tplTrack");
}

export function setDownloadFormat(fmt) {
  _downloadFmt = fmt || "mp3";
  const label = _downloadFmt.toUpperCase();
  const title = `Download ${label}`;

  function _applyBtn(btn) {
    btn.dataset.fmt = _downloadFmt;
    btn.removeAttribute("data-i18n-title");
    btn.title = title;
    const lbl = btn.querySelector(".label");
    if (lbl) lbl.textContent = label;
  }

  // Update template so all future clones use the new format
  const tpl = document.querySelector("#tplTrack");
  if (tpl) {
    const btn = tpl.content.querySelector(".btn-download");
    if (btn) _applyBtn(btn);
  }
  // Update already-rendered idle buttons
  for (const btn of document.querySelectorAll(".btn-download:not([data-state]), .btn-download[data-state='']")) {
    _applyBtn(btn);
  }
}

// An <img> outlives its row: a redraw moves it into the new one instead of loading
// the picture again.
const _coverBox = (img) => img.closest(".track-cover");

function _coverShown(img) {
  const box = _coverBox(img);
  img.style.visibility = "";
  box?.classList.remove("cover-loading");
  box?.querySelectorAll(".cover-placeholder").forEach((el) => el.remove());
}

function _coverFailed(img) {
  _coverBox(img)?.classList.remove("cover-loading");
  img.remove();
}

/** Put an image of an earlier draw into a new row; the placeholder stays until it has loaded. */
export function adoptCoverImg(cover, img) {
  cover.querySelectorAll("img").forEach((el) => el.remove());
  cover.insertBefore(img, cover.firstChild);
  if (img.complete && img.naturalWidth > 0) _coverShown(img);
}

const _coverKey = (t) => `${t.provider || ""}:${t.source_id || ""}:${t.cover_url}`;

/** Cover images of an earlier draw, for renderTrackBase({ coverPool }). */
export function coverPoolFrom(root) {
  const pool = new Map();
  for (const img of root?.querySelectorAll("img[data-cover-key]") || []) {
    // One that never got an address would keep its row empty.
    if (img.hasAttribute("src") || img.dataset.imageCacheToken) pool.set(img.dataset.coverKey, img);
  }
  return pool;
}

/**
 * Common track renderer
 */
export function renderTrackBase(t, opts = {}) {
  initTpl();
  const node = _tplTrack.content.firstElementChild.cloneNode(true);
  
  node.dataset.provider  = t.provider;
  node.dataset.sourceId  = t.source_id;
  node.dataset.dlTitle   = t.title  || "";
  node.dataset.dlArtist  = t.artist || "";

  // Title & Artist
  node.querySelector(".track-title").textContent = t.title || "Unknown";
  node.querySelector(".track-sub").textContent = [t.artist, t.album].filter(Boolean).join(" — ");
  node.querySelector(".track-duration").textContent = formatDuration(t.duration);
  if (t.size_text) {
    node.querySelector(".track-size").textContent = t.size_text;
  }
  if (t.year) {
    node.querySelector(".track-date").textContent = t.year;
  }

  // Cover
  const pooled = t.cover_url && opts.coverPool?.get(_coverKey(t));
  if (pooled) {
    opts.coverPool.delete(_coverKey(t));
    adoptCoverImg(node.querySelector(".track-cover"), pooled);
  } else if (t.cover_url) {
    const cover = node.querySelector(".track-cover");
    const img = document.createElement("img");
    img.dataset.coverKey = _coverKey(t);
    img.alt = "";
    img.decoding = "async";
    img.style.visibility = "hidden";
    img.addEventListener("load", () => _coverShown(img));
    if (opts.directCover && !isMetaCoverUrl(t.cover_url)) {
      // Ephemeral search/chart covers: load directly via the same-origin proxy
      // URL, letting the browser parallelize + HTTP-cache instead of the
      // IndexedDB queue. No redirect-to-origin: direct CDN loads are blocked
      // or hang on HTTPS deployments (mixed content, CSP, hotlink protection).
      img.loading = "lazy";
      img.onerror = () => _coverFailed(img);
      setDirectCoverSrc(img, serverImageUrl(t.cover_url, "thumb"));
    } else {
      // Metadata-resolved covers land here too: the server answers 204 until it
      // has built one, so they need the queue's warm retries, not a single shot.
      // Not lazy: a lazy image in a prepared swipe page starts only once it is on
      // screen, which shows the placeholder for a moment.
      img.setAttribute("fetchpriority", "low");
      setCachedImage(img, t.cover_url, () => _coverFailed(img));
    }
    cover.insertBefore(img, cover.firstChild);
  }

  // A source that already said it will not serve this track (protected/region).
  const block = t.extra?.playback_block;
  if (block) {
    node.classList.add("is-blocked");
    const sub = node.querySelector(".track-sub");
    if (sub) {
      const badge = document.createElement("span");
      badge.className = "track-block-badge";
      badge.textContent = block === "drm" ? "DRM" : "N/A";
      badge.dataset.i18nTitle = block === "drm" ? "player.error_drm" : "player.error_unavailable";
      sub.insertBefore(badge, sub.firstChild);
    }
  }

  // Active States (Playing/Paused/Loading)
  if (isPlaying(t)) {
    node.classList.add("is-playing");
    if (isCurrentPaused()) {
      node.classList.add("is-paused");
    }
  }

  bindRowTrack(node, () => t);
  return node;
}

/** The rows of the track being loaded; one track loads at a time. */
export function markTrackLoading(track, isLoading) {
  if (isLoading) {
    document.querySelectorAll(".track.is-loading").forEach(t => {
      if (t.dataset.provider !== track.provider || t.dataset.sourceId !== track.source_id)
        t.classList.remove("is-loading");
    });
  }
  const selector = `.track[data-provider="${CSS.escape(track.provider)}"][data-source-id="${CSS.escape(track.source_id)}"]`;
  document.querySelectorAll(selector).forEach(el => el.classList.toggle("is-loading", !!isLoading));
}
