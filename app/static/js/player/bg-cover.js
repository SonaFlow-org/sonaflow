// Fullscreen cover backdrop shown during LAB local playback (streaming off).
// Replaces the video clip with a large, high-quality cover image while keeping
// the player chrome visible (unlike video focus mode, which hides everything).

import { Settings } from "../modules/storage-sync.js";
import { setCachedImage } from "../modules/browser-image-cache.js";
import { state } from "./state.js";

let _el = null;
let _img = null;
let _blur = null;
let _shownKey = "";

function _ensure() {
  if (_el) return _el;
  _el = document.getElementById("bgCover");
  if (!_el) return null;
  _blur = _el.querySelector(".bgcover-blur");
  _img = _el.querySelector(".bgcover-img");
  return _el;
}

export function updateBgCover() {
  const el = _ensure();
  if (!el) return;
  const track = state.currentTrack;
  const enabled = Settings.get("sf_lab_bg_cover", true) !== false;
  const show = enabled && state.labLocalBg === true && !state.videoMode && !!track?.cover_url;

  if (!show) {
    el.classList.remove("is-active");
    _shownKey = "";
    return;
  }

  const key = track.key || track.cover_url;
  if (key !== _shownKey && _img) {
    _shownKey = key;
    _img.onload = () => {
      if (_blur && _img.currentSrc) _blur.style.backgroundImage = `url("${_img.currentSrc}")`;
    };
    setCachedImage(_img, track.cover_url, () => { el.classList.remove("is-active"); }, { priority: "high", size: "source" });
  }
  el.classList.add("is-active");
}

window.addEventListener("player:play", updateBgCover);
window.addEventListener("player:pause", updateBgCover);
window.addEventListener("player:source", updateBgCover);
window.addEventListener("sf:lab_bg_cover_change", updateBgCover);
