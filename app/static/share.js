import { 
  initStorageSync, 
  Settings, 
  setPlayerHandlers,
  loadUserStorage
} from "./js/modules/storage-sync.js";
import { 
  getPlayerSessionState, 
  getPlayerPositionState, 
  restorePlayerSessionState, 
  clearQueue,
  addToQueue
} from "./js/player.js";
import { applyActiveVisualizerStyle } from "./js/player/visualizer-bridge.js";
import { initPlayerLayout } from "./js/player/player-layout.js";
import * as equalizer from "./js/player/equalizer.js";
import { initPlaylistView } from "./js/modules/playlist.js";
import { init as initBrowserTrackCache, enableGuestCache } from "./js/modules/browser-track-cache.js";
import { init as initBrowserImageCache } from "./js/modules/browser-image-cache.js";
import { translatePage, getCurrentLang, L } from "./js/modules/i18n.js";
import { markTrackLoading, setDownloadFormat } from "./js/modules/track-ui.js";

const token = (location.pathname.match(/^\/share\/([A-Za-z0-9]+)/) || [])[1] || "";

function fmtExpiry(iso) {
  if (!iso) return L("share.no_expiry");
  const d = new Date(iso.replace(" ", "T") + "Z");
  if (isNaN(d.getTime())) return iso;
  if (d.getTime() <= Date.now()) return L("share.status_expired");
  return `${L("share.expires_at")} ${d.toLocaleString(getCurrentLang() === "ua" ? "uk" : getCurrentLang(), { dateStyle: "medium", timeStyle: "short" })}`;
}

function showMessage(msg) {
  const content = document.getElementById("playlistContent");
  if (content) {
    content.innerHTML = `<div class="hint" style="text-align:center;margin-top:40px;">${msg}</div>`;
  }
}

function applyManifest(manifest) {
  if (!manifest.tracks || !manifest.tracks.length) {
    showMessage(L("share.guest_empty"));
    return;
  }

  window.isGuestShare = true;
  window.shareToken = token;
  window.guestAllowDownload = !!manifest.allow_download;
  enableGuestCache(!!manifest.allow_download);

  document.title = manifest.title ? `${manifest.title} — SonaFlow` : "SonaFlow — Shared";

  const sgTitle = document.getElementById("sgTitle");
  if (sgTitle) sgTitle.textContent = manifest.title || "Shared Playlist";

  const sgExpiry = document.getElementById("sgExpiry");
  if (sgExpiry) sgExpiry.textContent = fmtExpiry(manifest.expires_at);

  const cacheBtn = document.getElementById("playlistCacheBtn");
  if (cacheBtn) cacheBtn.hidden = !manifest.allow_download;

  const shareTracks = manifest.tracks.map(t => {
    const coverUrl = t.has_cover ? `/api/share/${token}/cover/${t.idx}` : null;
    return {
      provider: "local",
      source_id: `share_${token}_${t.idx}`,
      rel_path: `share_${token}_${t.idx}`,
      file_url: `/api/share/${token}/stream/${t.idx}${t.ext ? `?ext=${encodeURIComponent(t.ext)}` : ""}`,
      title: t.title || "Unknown Track",
      artist: t.artist || "Unknown Artist",
      album: t.album || "",
      duration: t.duration || 0,
      filename: t.ext ? `${t.title || "track"}${t.ext}` : null,
      cover_url: coverUrl,
      key: `share:${token}:${t.idx}`
    };
  });

  if (manifest.settings) applyShareSettings(manifest.settings);

  clearQueue();
  addToQueue(shareTracks);
  initPlaylistView();
}

async function loadManifest() {
  const CACHE_KEY = `sf_share_manifest_${token}`;
  try {
    const r = await fetch(`/api/share/${token}/manifest`);
    if (r.status === 410) {
      showMessage(L("share.guest_expired"));
      localStorage.removeItem(CACHE_KEY);
      return;
    }
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const manifest = await r.json();
    try { localStorage.setItem(CACHE_KEY, JSON.stringify(manifest)); } catch {}
    applyManifest(manifest);
  } catch (e) {
    const cached = localStorage.getItem(CACHE_KEY);
    if (cached) {
      try {
        applyManifest(JSON.parse(cached));
        return;
      } catch {}
    }
    console.error(e);
    showMessage(L("share.guest_failed"));
  }
}

function applyShareSettings(s) {
  if (!s) return;
  const FX_KEYS = ["loud","comp","wide","bass","crystal","slow_smooth","warm","reverb"];
  if (s.eq_bands) Settings.set("sf_eq_bands", JSON.stringify(s.eq_bands), { sync: false, emit: true });
  if (s.eq_preamp !== undefined) Settings.set("sf_eq_preamp", s.eq_preamp, { sync: false, emit: true });
  if (s.eq_enabled !== undefined) Settings.set("sf_eq_enabled", s.eq_enabled, { sync: false, emit: true });
  if (Array.isArray(s.peq_bands)) Settings.set("sf_peq_bands", JSON.stringify(s.peq_bands), { sync: false, emit: true });
  if (s.peq_enabled !== undefined) Settings.set("sf_peq_enabled", s.peq_enabled === true, { sync: false, emit: true });
  if (s.auto_preamp !== undefined) Settings.set("sf_eq_auto_preamp", s.auto_preamp === true, { sync: false, emit: true });
  if (s.fx) {
    FX_KEYS.forEach(k => {
      if (s.fx[k] !== undefined) Settings.set(`sf_fx_${k}`, s.fx[k], { sync: false, emit: true });
      if (s.fx[`${k}_amount`] !== undefined) Settings.set(`sf_fx_${k}_amount`, s.fx[`${k}_amount`], { sync: false, emit: true });
    });
  }
  if (s.speed && s.speed !== 1.0) {
    import("./js/player/controls.js").then(m => m.setSpeed(s.speed)).catch(() => {});
  }
  if (s.tape_pitch) {
    import("./js/player/controls.js").then(m => m.setTapePitch(true)).catch(() => {});
  }
}

window.addEventListener("player:loading", (e) => {
  if (e.detail?.track) markTrackLoading(e.detail.track, e.detail.isLoading);
});

(async () => {
  window.isGuestShare = true;

  setPlayerHandlers(
    getPlayerSessionState, 
    restorePlayerSessionState, 
    applyActiveVisualizerStyle,
    getPlayerPositionState
  );

  initPlayerLayout({ own: false });
  initStorageSync();
  // Transparent controls + animations for share guests
  document.body.classList.add("share-page", "ps-glass_controls");
  document.body.classList.remove("ps-animations");
  // Mobile guests: initUI() never runs here, so power-save classes are never
  // seeded — add them manually to kill backdrop-filter glass and glow (GPU
  // heat), while keeping animations and the visualizer (no ps-visualizers).
  if (navigator.maxTouchPoints > 0 || window.matchMedia?.("(pointer: coarse)")?.matches) {
    document.body.classList.add("power-save", "ps-blur", "ps-glow");
  }
  equalizer.init();

  Settings.set("sf_visualizer_style", "bars96-visualizer");

  initBrowserTrackCache().catch(() => {});
  initBrowserImageCache().catch(() => {});
  
  document.documentElement.lang = getCurrentLang();
  translatePage();

  if (!token) {
    showMessage(L("share.guest_invalid"));
  } else {
    loadManifest();
  }
})();
