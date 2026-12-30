/**
 * Unified Settings & Storage Synchronization Module
 * Root Cause Fix: April 2026
 * Refactored to avoid circular dependencies with player modules.
 */

import { getCookie, fetchWithCsrf, compressJsonIfWorthwhile } from "../utils.js";
import { encodeQueueSet } from "./queue-codec.js";
import { syncCustomSelectButton } from "./ui-utils.js";
import { ACTIVE_USER_KEY, IDENTITY_UNVERIFIED_KEY, PLAY_USER_KEY } from "./active-user.js";
import { clearApiSnapshots } from "./api-cache.js";
import { openDb as _openDb, dbGet as _dbGet, dbPut as _dbPut, STORE_NAME } from "./snapshot-db.js";

const STORAGE_MODE_KEY = "sf_storage_mode";
const DEVICE_ID_KEY = "sf_device_id";
const POWER_SAVE_KEY = "sf_power_save";
const SYNC_MODE = "sync";
const LOCAL_MODE = "local";
const LOCAL_SNAPSHOT_KEY = "__sf_local_storage_snapshot";
const LOCAL_SNAPSHOT_PREFIX = "__sf_local_storage_snapshot:";
const LOCAL_POSITION_KEY = "__sf_local_session_position";
const LOCAL_POSITION_PREFIX = "__sf_local_session_position:";
// "Become device" profile switch: when set to another of the user's devices,
// per-device server calls carry ?device_id=<override> so this app reads/writes
// that device's session + per-device settings. Empty / own id => act as self.
const ACTIVE_DEVICE_ID_KEY = "sf_active_device_id";
// One-shot repair for overrides that already spread to other devices before the
// key became per-device. The flag itself must NOT start with "sf_", or it would
// travel in the very payload this is undoing. Every device goes back to acting
// as itself; "become device" can be re-entered deliberately where it is wanted.
const ACTIVE_DEVICE_RESET_KEY = "__sf_active_device_override_reset_v1";
try {
  if (!localStorage.getItem(ACTIVE_DEVICE_RESET_KEY)) {
    localStorage.removeItem(ACTIVE_DEVICE_ID_KEY);
    localStorage.setItem(ACTIVE_DEVICE_RESET_KEY, "1");
  }
} catch {}

// Settings registry is dynamic (all keys starting with sf_), and a key belongs
// to the DEVICE unless listed as account-wide below. Devices under one account
// are independent: the account shares the music, not the hardware-shaped
// choices (EQ, FX, volume, visualizer, layout). Reverses the old default, where
// every new key silently broadcast itself to every device.
const DEPRECATED_SETTINGS = new Set(["sf_orientation_lock", "sf_force_ios_audio"]);

// Account-wide: about the person and their music, identical on any screen.
const ACCOUNT_KEYS = new Set([
  "sf_lang",
  "sf_storage_mode",
  "sf_chart_country",
  "sf_enabled_charts",
  "sf_library_own_tracks_only",
  "sf_library_excluded_folders",
  "sf_library_search_everywhere",
  "sf_lib_hide_duplicates",
  "sf_play_history",
  "sf_help_tour_done",
  "sf_share_include_eq",
  "sf_share_last_ttl",
]);

// Device-scoped AND never mirrored to the server: identity (the server learns it
// from the session row), and timers that only mean something while this device
// is awake. Everything else device-scoped is mirrored, so a cache wipe or a PWA
// reinstall does not reset the device.
const LOCAL_ONLY_KEYS = new Set([
  "sf_device_id",
  "sf_device_name",
  "sf_device_kind",
  "sf_active_device_id",
  "sf_remote_control_allowed",
  "sf_timer_start_at",
  "sf_timer_stop_at",
  "sf_csrf",
  // Legacy library blob: nothing writes it any more, but old devices still
  // carry hundreds of KB of it. A cache never belongs on the server.
  "sf_library_cache_v1",
  // Transient or derived state: a stale mirrored copy would be applied over the
  // live value on every boot.
  "sf_remote_target",
  "sf_last_route",
  "sf_queue_open",
  "sf_browser_track_cache_settings",
  "sf_lib_badge",
  "sf_debug_localfs",
  "sf_sync_diag",
  "sf_audio_v1_legacy_cleaned", "sf_audio_v1_orphans_found",
  // Burger accordion state: per-browser UI, written raw by burger-menu.js. A
  // mirrored copy reopened whatever section was open at the last sync.
  "sf_remote_panel_collapsed",
  "sf_shares_panel_collapsed",
  "sf_viz_collapsed",
  "sf_playback_collapsed",
  "sf_system_collapsed",
  "sf_license_collapsed",
]);

const LOGOUT_PERSISTENT_DEVICE_KEYS = new Set([
  "sf_device_id",
  "sf_device_name",
  "sf_device_kind",
  "sf_remote_control_allowed",
]);

// sf_store_to_<storage>: where downloads are copied, a choice about the music.
function isAccountKey(key) {
  return ACCOUNT_KEYS.has(key) || (typeof key === "string" && key.startsWith("sf_store_to_"));
}

// Mirrored to user_device_settings under this device_id.
function isMirroredDeviceKey(key) {
  return typeof key === "string"
    && key.startsWith("sf_")
    && !ACCOUNT_KEYS.has(key)
    && !LOCAL_ONLY_KEYS.has(key)
    && !DEPRECATED_SETTINGS.has(key);
}

const UI_MAP = {
  "sf_power_save": ["powerSaveToggle", "powerSaveMasterPanel"],
  "sf_storage_mode": ["storageSyncToggle", "storageSyncBtn"],
  "sf_visualizer_style": ["visualizerSelect"],
  "sf_player_layout": ["playerLayoutSelect"],
  "sf_player_swipe_expand": ["playerSwipeExpandToggle"],
  "sf_cover_new": [], "sf_cover_motion": [],
  "sf_title_tap_plays": ["titleTapPlaysToggle"],
  "sf_waveform": ["waveformToggle"],
  "sf_waveform_sync": ["waveformSyncToggle"],
  "sf_player_refresh_rate": ["refreshRateInput"],
  "sf_playback_source": ["playbackSourceSelect", "settingPlaybackSource"],
  "sf_search_limit": ["searchLimitSelect", "limitSelectAdmin"],
  "sf_autoplay": ["autoplayToggle"],
  "sf_lock_orientation": ["lockOrientationToggle"],
  "sf_ps_milliseconds": [],
  "sf_ps_ui_fidelity": [],
  "sf_ps_audio_analysis": [],
  "sf_lang": ["langSelect"],
  "sf_library_own_tracks_only": [],
  "sf_video_auto_hide": ["videoAutoHideToggle"],
  "sf_video_auto_hide_delay": ["videoAutoHideDelayInput"],
  "sf_chart_country": [],
  "sf_enabled_charts": [],
  "sf_bg_ambient": [],
  "sf_ps_bg_ambient": [],
  "sf_ps_glass_controls": [],
  "sf_eq_enabled": [], "sf_eq_preamp": [],
  "sf_eq_bands": [],
  "sf_eq_band_count": [],
  "sf_peq_enabled": [], "sf_peq_bands": [], "sf_headphones": [],
  "sf_eq_auto_preamp": [],
  "sf_transcoding": ["settingTranscoding", "burgerTranscodingToggle"],
  "sf_explorer_view_style": [],
  "sf_lab_deduplicate": ["labDedupToggle"],
  "sf_lab_allow_streaming": ["labStreamToggle"],
  "sf_lab_bg_cover": ["labBgCoverToggle"],
  "sf_offline_only": ["offlineOnlyToggle"],
  "sf_force_desktop": ["forceDesktopToggle"],
  "sf_ui_scale": ["uiScaleSelect"],
  "sf_mobile_controls_top": ["mobileControlsTopToggle"],
  "sf_mobile_keep_navigation": ["mobileKeepNavigationToggle"],
  "sf_mobile_keep_statusbar": ["mobileKeepStatusbarToggle"],
  "sf_ios_visualizer": ["iosVisualizerToggle"],
};

const SAVE_DEBOUNCE_MS = 400;
// A run of seeks reaches the server once: each save is a request competing with the audio.
export const SEEK_SAVE_DEBOUNCE_MS = 3000;
const LOCAL_SNAPSHOT_DEBOUNCE_MS = 1000;
// The local snapshot keeps this many full track objects around the position;
// the rest of the queue travels as a queue set (ids over the library).
const LOCAL_QUEUE_LIMIT = 60;
const LOCAL_QUEUE_HEAD_MAX = 100;
const POSITION_SAVE_INTERVAL_MS = 5000;
const REMOTE_RETRY_DELAY_MS = 60 * 1000;
const CONFLICT_RETRY_DELAY_MS = 30 * 1000;
const AUDIO_BUSY_RETRY_MS = 5 * 1000;
const AUDIO_BUSY_MAX_DEFER_MS = 60 * 1000;
// Long enough that dragging a volume/EQ slider lands as one write, short enough
// that a toggle feels saved before the tab can be closed.
const DEVICE_SAVE_DEBOUNCE_MS = 700;
const DEVICE_PREFS_CACHE_PREFIX = "__sf_device_prefs:";
const DEVICE_SCOPE_MIGRATION_KEY = "__sf_device_scoped_prefs_v1";
// Server refuses more than this in one PUT; only the migration ever gets close.
const DEVICE_BATCH_LIMIT = 100;
// Matches the server's per-value cap. A setting never comes near it; a stray
// cache blob would, and would make every retry fail the whole batch.
const DEVICE_VALUE_MAX = 32 * 1024;

// What the server is known to hold for the active device profile, and the keys
// waiting to be sent. Both are per profile: a "become device" switch replaces
// them wholesale.
let _deviceServerState = new Map();
const _devicePending = new Map();
let _deviceSaveTimer = 0;
let _deviceSaveInFlight = null;

let _audioFetchBusySince = 0;
let _audioBusyRetryTimer = 0;
// Track fetch in progress (media.js) — bulk sync must yield the narrow link
export function setAudioFetchBusy(busy) {
  _audioFetchBusySince = busy ? (_audioFetchBusySince || Date.now()) : 0;
}
// Full queue is stored compactly as refs; rich track snapshots are kept only
// around the current position for instant restore.
// Window of FULL track objects around the queue position sent to the server;
// the rest travels as compact queueRefs and is rebuilt client-side. 100 full
// objects gzip to hundreds of KB — deadly for narrow uplinks.
const SERVER_QUEUE_LIMIT = 30;
// Refs sent to the server are compact string keys, not track objects: play on
// a 20k-track library used to upload the WHOLE queue as rich refs (~20MB JSON)
// on every autosave, saturating the mobile uplink and growing the stored blob
// to ~28MB (re-downloaded on every app start). Library tracks are rebuilt
// client-side from the key ("local:<rel_path>" / "local-root:<id>:<path>");
// only non-library tracks (search/charts) keep object refs.
let _saveTimer = null;
let _localSnapshotTimer = null;
let _localSnapshotGeneration = 0;
let _saveInFlight = null;
let _serverStorageUpdatedAt = 0;
// Split baselines: preferences go to the shared user row, session to the
// per-device row. Separate hashes so a session change never re-POSTs prefs
// (and vice versa) — the whole point of killing cross-device 409s.
let _lastSavedPrefsHash = "";
let _lastSavedSessionHash = "";
let _lastLocalSnapshotHash = "";
let _lastPositionSnapshotHash = "";
let _currentUserId = null;
let _storageDisabled = false;

// Another tab signed in as someone else (e.g. the demo opened from its mail link next
// to play): this tab no longer owns the shared localStorage, so it stops writing, or
// its next snapshot stores the other user's wiped settings as its own.
window.addEventListener("storage", (e) => {
  if (e.key !== ACTIVE_USER_KEY || !_currentUserId || e.newValue === _currentUserId) return;
  _storageDisabled = true;
});
// Never persist the session until boot restore has run, otherwise a
// pagehide/visibilitychange during slow (remote/Docker) boot saves an empty queue
// over the good snapshot. Flips true once loadUserStorage finishes restoring.
let _sessionRestored = false;
let _remoteStorageBlockedUntil = 0;
let _remoteStorageWarned = false;
// Cache for latest server payload (JSON string) — used by flushBeacon
let _cachedServerPayload = null;
let _lastSavedQueueRevision = -1;

// Dynamic references to player functions (prevents circular dependencies)
let _getPlayerSessionState = null;
let _getPlayerPositionState = null;
let _restorePlayerSessionState = null;
let _applyVisualizerStyle = null;

/**
 * Register external handlers to break circular dependencies
 */
export function setPlayerHandlers(getSess, restoreSess, applyVis, getPos = null) {
  _getPlayerSessionState = getSess;
  _restorePlayerSessionState = restoreSess;
  _applyVisualizerStyle = applyVis;
  _getPlayerPositionState = getPos;
}

function runWhenIdle(fn, timeout = 5000) {
  if (typeof window.requestIdleCallback === "function") {
    window.requestIdleCallback(() => fn(), { timeout });
  } else {
    setTimeout(fn, 0);
  }
}

const _settingsCache = new Map();

// key -> "<value>|<1 if all its UI targets existed when applied>"
const _lastInitUiStamp = new Map();

function _uiTargetsPresent(key) {
  const ids = UI_MAP[key] || [];
  return ids.every((id) => !!document.getElementById(id));
}

// screen.orientation.lock() is absent on desktop Chrome and most iOS builds:
// the first NotSupportedError means it will never work this session, so stop
// asking (every initUI pass used to fire — and log — another rejected lock).
let _orientationLockUnsupported = false;

export function applyOrientationLock(shouldLock) {
  const so = window.screen && window.screen.orientation;
  if (!so || _orientationLockUnsupported) return;
  try {
    if (shouldLock) {
      if (typeof so.lock !== "function") {
        _orientationLockUnsupported = true;
        return;
      }
      so.lock("portrait-primary").catch((err) => {
        if (err?.name === "NotSupportedError") _orientationLockUnsupported = true;
        console.debug("Orientation lock failed:", err);
      });
    } else if (typeof so.unlock === "function") {
      so.unlock();
    }
  } catch (err) {
    if (err?.name === "NotSupportedError") _orientationLockUnsupported = true;
    console.debug("Orientation lock/unlock failed:", err);
  }
}

/**
 * Unified Settings Manager
 */
export const Settings = {
  get(key, defaultValue = null) {
    if (_settingsCache.has(key)) {
      const cached = _settingsCache.get(key);
      return cached !== null ? cached : defaultValue;
    }
    const val = localStorage.getItem(key);
    let finalVal = val;
    if (val === null) {
      finalVal = defaultValue;
    } else if (val === "true") {
      finalVal = true;
    } else if (val === "false") {
      finalVal = false;
    }
    _settingsCache.set(key, finalVal);
    return finalVal;
  },

  set(key, value, options = { sync: true, emit: true }) {
    if (DEPRECATED_SETTINGS.has(key)) {
      localStorage.removeItem(key);
      _settingsCache.delete(key);
      return;
    }

    const oldVal = localStorage.getItem(key);
    
    // Normalization for storage mode (prevents mixed boolean/"sync" values)
    let finalValue = value;
    if (key === STORAGE_MODE_KEY) {
      finalValue = (value === true || value === "true" || value === SYNC_MODE) ? SYNC_MODE : LOCAL_MODE;
    }
    
    const newVal = String(finalValue);
    
    // Update cache
    let cachedVal = finalValue;
    if (newVal === "true") cachedVal = true;
    else if (newVal === "false") cachedVal = false;
    _settingsCache.set(key, cachedVal);
    
    if (oldVal !== newVal) {
      localStorage.setItem(key, newVal);
      
      this.syncUI(key, finalValue);

      if (options.emit) {
        const baseName = key.replace("sf_", "");
        window.dispatchEvent(new CustomEvent(`sf:${baseName}_change`, { 
          detail: (finalValue === "true" || finalValue === true) ? true : (finalValue === "false" || finalValue === false ? false : finalValue)
        }));
      }

      // Visualizer themes
      if (key === "sf_visualizer_style" && typeof _applyVisualizerStyle === "function") {
          _applyVisualizerStyle(finalValue);
      }
      
      if (options.sync) {
        scheduleLocalSnapshot();
        if (isAccountKey(key)) {
          if (key === STORAGE_MODE_KEY && finalValue === SYNC_MODE) {
            saveUserStorage(true);
          } else {
            scheduleStorageSave();
          }
        } else if (isMirroredDeviceKey(key)) {
          queueDeviceSetting(key, newVal);
        }
      }
    }
  },

  syncUI(key, value) {
    const isActive = (value === true || value === "true" || value === SYNC_MODE);

    // 1. Process system body classes first (always, even if omitted from UI_MAP)
    if (key === "sf_power_save") {
      document.body.classList.toggle("power-save", isActive);
    }

    if (key === "sf_lock_orientation") {
      // iOS Safari has screen.orientation but NO lock() — calling it throws
      // synchronously and kills the whole initUI/prefs-apply loop
      applyOrientationLock(isActive);
    }

    if (key === "sf_force_desktop") {
      const meta = document.querySelector('meta[name="viewport"]');
      if (meta) {
        if (isActive) {
          meta.setAttribute("content", "width=980");
        } else {
          meta.setAttribute("content", "width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no, viewport-fit=cover");
        }
      }
    }

    if (key === "sf_mobile_controls_top") {
      document.body.classList.toggle("mobile-controls-top", isActive);
    }

    if (key === "sf_cover_new") document.body.classList.toggle("covers-classic", String(value) === "false");
    if (key === "sf_cover_motion") document.body.classList.toggle("covers-still", String(value) === "false");
    // Power-save granular classes (ps-*)
    if (key.startsWith("sf_ps_")) {
      const effectName = key.replace("sf_ps_", "");
      // Setting true = "allowed", so remove ps-* blocking class
      document.body.classList.toggle(`ps-${effectName}`, !isActive);
    }

    // 2. Then update specific UI elements
    const ids = UI_MAP[key];
    if (!ids) return;

    const updateCustomSelectButton = (select) => {
      syncCustomSelectButton(select);
    };

    for (const id of ids) {
      const elements = document.querySelectorAll(`#${id}, .${id}`);
      elements.forEach(el => {
        if (el.tagName === "SELECT" || el.tagName === "INPUT") {
          if (value == null) {
            if (el.tagName === "SELECT") updateCustomSelectButton(el);
            return;
          }
          if (el.value !== String(value)) el.value = String(value);
          if (el.tagName === "SELECT") updateCustomSelectButton(el);
        } else {
          el.classList.toggle("on", isActive);
          el.dataset.active = isActive ? "true" : "false";
        }
      });
    }
  },

  initUI() {
    for (const key of DEPRECATED_SETTINGS) {
      localStorage.removeItem(key);
    }

    // Default baseline (supplemented from server in loadUserStorage)
    const defaults = {
      "sf_autoplay": "true",
      "sf_bg_ambient": "true",
      "sf_lock_orientation": "true",
      "sf_ps_glass_controls": "false",
      "sf_ps_animations": "true",
      "sf_ps_milliseconds": "false",
      "sf_visualizer_style": "bars96-visualizer",
      "sf_waveform": "true",
      "sf_waveform_sync": "true",
      "sf_search_limit": "10",
      "sf_transcoding": "true",
      "sf_lab_deduplicate": "true",
      "sf_player_refresh_rate": "60",
      "sf_player_swipe_expand": "true",
      "sf_playback_source": "local",
      "sf_storage_mode": "sync",
      "sf_mobile_controls_top": "false",
      "sf_mobile_keep_navigation": "false",
      "sf_mobile_keep_statusbar": "false"
    };
    for (const key of Object.keys(UI_MAP)) {
      if (localStorage.getItem(key) === null && defaults[key] !== undefined) {
        localStorage.setItem(key, defaults[key]);
      }
      const value = this.get(key);
      // initUI runs 3x per boot (snapshot apply, background prefs chain, settings
      // panel). Re-applying an unchanged key costs DOM lookups, body classes, a
      // viewport rewrite and a real screen.orientation.lock() call each time.
      // The "targets found" half of the stamp keeps the skip honest: a key whose
      // elements were missing is re-applied once they exist.
      const found = _uiTargetsPresent(key);
      const stamp = `${String(value)}|${found ? 1 : 0}`;
      if (found && _lastInitUiStamp.get(key) === stamp) continue;
      // one bad key must not abort seeding of the rest
      try {
        this.syncUI(key, value);
        _lastInitUiStamp.set(key, stamp);
      } catch (e) { console.warn("[Settings] syncUI failed:", key, e); }
    }
    if (this.get("sf_player_minimized") === true) {
      document.body.classList.add("player-minimized");
    }

    // Initialize granular power-save classes
    ["blur", "animations", "glow", "visualizers", "bg_ambient", "milliseconds", "ui_fidelity", "audio_analysis", "glass_controls"].forEach(eff => {
      if (this.get(`sf_ps_${eff}`, false) === false) {
        document.body.classList.add(`ps-${eff}`);
      } else {
        document.body.classList.remove(`ps-${eff}`);
      }
    });
  }
};

export function syncFeatureOn() {
  // Server sync is a Pro feature — off in the free tier. Single source of truth
  // so an expired license drops session sync to LOCAL on the next boot.
  return (window.SF_EDITION?.features?.sync) !== false;
}

export function getStorageMode() {
  if (!syncFeatureOn()) return LOCAL_MODE;
  const val = Settings.get(STORAGE_MODE_KEY, LOCAL_MODE);
  return (val === SYNC_MODE || val === true) ? SYNC_MODE : LOCAL_MODE;
}
export function setStorageMode(mode) { 
  const normalized = (mode === SYNC_MODE || mode === true) ? SYNC_MODE : LOCAL_MODE;
  Settings.set(STORAGE_MODE_KEY, normalized);
}

function fastHash(obj) {
  try {
    const s = obj.session || {};
    const pos = Math.floor((Number(s.position) || 0) / 15) * 15;
    const trackKey = getSessionTrackKey(s);
    const queueIdentity = Array.isArray(s.queueRefs) ? s.queueRefs : (Array.isArray(s.queue) ? s.queue : []);
    // Player mutations advance queueRevision, so normal saves never need to
    // allocate a second queue-sized identity array merely to compare payloads.
    const queueSig = Number.isFinite(s.queueRevision)
      ? `rev:${s.queueRevision}`
      : (queueIdentity.length
          ? queueIdentity.map((t) => (typeof t === "string" ? t : t?.cache_key || t?.key || `${t?.provider || ""}:${t?.source_id || ""}:${t?.rel_path || ""}`)).join("|")
          : "");
    const lightSession = `${trackKey}_${s.queuePos}_${s.queuePosFull}_${s.playMode}_${s.volume}_${s.isMuted}_${s.paused}_${pos}_${queueSig}`;
    return JSON.stringify(obj.preferences) + lightSession + obj.ui?.route;
  } catch (e) { return String(Date.now()); }
}

function getSessionTrackKey(session) {
  const track = session?.currentTrack;
  if (!track) return "";
  if (track.key) return track.key;
  if (track.cache_key) return track.cache_key;
  if (track.library_root_id != null && (track.library_rel_path || track.rel_path)) {
    return `local-root:${track.library_root_id}:${track.library_rel_path || track.rel_path}`;
  }
  if (track.rel_path) return `local:${track.rel_path}`;
  return `${track.provider || ""}:${track.source_id || ""}`;
}

function getLightPlayerSessionState() {
  if (typeof _getPlayerPositionState === "function") return _getPlayerPositionState() || {};
  if (typeof _getPlayerSessionState === "function") return _getPlayerSessionState() || {};
  return {};
}

function buildUiState() {
  return {
    // The queue panel is no tab: another device should not open it.
    route: window.location.hash === "#/queue" ? `#/${localStorage.getItem("sf_last_route") || "downloads"}` : window.location.hash || "#/downloads",
    playerVisible: document.getElementById("playerBar")?.classList.contains("is-visible"),
    playerMinimized: document.body.classList.contains("player-minimized"),
  };
}

function buildPositionSnapshot(sessionState) {
  const session = sessionState !== undefined ? (sessionState || {}) : getLightPlayerSessionState();
  if (!session) return null;
  const trackKey = getSessionTrackKey(session);
  if (!trackKey) return null;
  return {
    trackKey,
    dbId: session.currentTrack?.db_id || null,
    // Which queue this position belongs to: the revision moves with every
    // queue mutation, so it tells two same-shaped queues apart.
    queueRevision: Number.isFinite(session.queueRevision) ? session.queueRevision : -1,
    // The track itself, so a reload after a track change restores it even when
    // the queue payload (rewritten only on queue changes) still names the old one.
    currentTrack: session.currentTrack || null,
    queuePos: Number.isFinite(session.queuePos) ? session.queuePos : -1,
    queueSourceHash: session.queueSourceHash || "",
    queueSourceCtx: session.queueSourceCtx || null,
    position: Math.max(0, Number(session.position) || 0),
    paused: Boolean(session.paused),
    client_ts: Date.now(),
  };
}

// Library tracks -> string key, rebuilt client-side on restore (session.js
// expandQueueRefKey + library index). Others -> compact object ref.
function compactQueueRefKey(t) {
  if (!t) return null;
  if (t.provider === "local" || t.rel_path) {
    return t.cache_key || (t.rel_path ? `local:${t.rel_path}` : null) || compactQueueRef(t);
  }
  return compactQueueRef(t);
}

function compactQueueRef(t) {
  if (!t) return null;
  return {
    provider: t.provider || null,
    source_id: t.source_id || null,
    device_id: t.device_id || null,
    rel_path: t.rel_path || null,
    cache_key: t.cache_key || null,
    source_kind: t.source_kind || null,
    library_root_id: t.library_root_id || null,
    library_rel_path: t.library_rel_path || null,
    file_url: t.file_url || null,
    real_provider: t.real_provider || null,
    title: t.title || "",
    artist: t.artist || "",
    album: t.album || "",
    duration: t.duration || 0,
    cover_url: t.cover_url || null,
    storage_refs: t.storage_refs || null,
    extra: t.extra || null,
  };
}

function buildStoragePayload(includeSession, { maxQueue = Infinity, includePerDevice = false, includeQueueRefs = true, queueHead = 0, positionOnly = false, includePreferences = true, sessionState } = {}) {
  const preferences = {};
  if (includePreferences) {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      // includePerDevice: the local snapshot keeps the whole device state; the
      // server payload carries account-wide keys only.
      if (key && key.startsWith("sf_") && !DEPRECATED_SETTINGS.has(key) && (includePerDevice || isAccountKey(key))) {
        const val = localStorage.getItem(key);
        if (val !== null) preferences[key] = val;
      }
    }
  }

  const payload = includePreferences ? { preferences } : {};

  if (includeSession) {
    if (positionOnly) {
      const sess = sessionState !== undefined ? (sessionState || {}) : getLightPlayerSessionState();
      payload.session = {
        currentTrack: sess.currentTrack || null,
        queuePos: Number.isFinite(sess.queuePos) ? sess.queuePos : -1,
        queueRevision: Number.isFinite(sess.queueRevision) ? sess.queueRevision : -1,
        queueSourceHash: sess.queueSourceHash || "",
        queueSourceCtx: sess.queueSourceCtx || null,
        position: Math.max(0, Number(sess.position) || 0),
        paused: Boolean(sess.paused),
        volume: Number.isFinite(sess.volume) ? sess.volume : undefined,
        playbackRate: Number.isFinite(sess.playbackRate) ? sess.playbackRate : undefined,
        playMode: sess.playMode || undefined,
      };
      payload.ui = buildUiState();
      return payload;
    }

    const rawSession = sessionState !== undefined
      ? (sessionState || {})
      : ((typeof _getPlayerSessionState === "function") ? _getPlayerSessionState() : {});
    if (rawSession.queueSet) {
      // Still standing on the restored window: the saved set goes back as it was.
      payload.session = { ...rawSession };
      if (!queueHead) delete payload.session.queueHead;
    } else if (Number.isFinite(maxQueue) && Array.isArray(rawSession.queue) && rawSession.queue.length > maxQueue) {
      const pos = Math.max(0, rawSession.queuePos ?? 0);
      const half = Math.floor(maxQueue / 2);
      const start = Math.max(0, Math.min(pos - half, rawSession.queue.length - maxQueue));
      payload.session = {
        ...rawSession,
        queue: rawSession.queue.slice(start, start + maxQueue),
        queuePos: pos - start,
        queueWindowStart: start,
        queuePosFull: pos,
        queueTrimmed: true,
        queueTotalLength: rawSession.queue.length,
      };
      // The list opens on page one, the window sits around the current track.
      if (queueHead && (start > 0 || queueHead > maxQueue)) payload.session.queueHead = rawSession.queue.slice(0, queueHead);
      if (includeQueueRefs) {
        // Ids over the shared library instead of a ref per track: a whole
        // library in the queue is a few ranges (modules/queue-codec.js).
        payload.session.queueSet = encodeQueueSet(rawSession.queue, {
          idOf: (t) => (t && t.provider === "local" ? t.db_id : null),
          refOf: compactQueueRef,
        });
      }
    } else {
      payload.session = rawSession;
    }
    payload.ui = buildUiState();
  }

  return payload;
}

function getCurrentDeviceId() {
  try {
    const deviceId = localStorage.getItem(DEVICE_ID_KEY);
    return deviceId && deviceId.length >= 8 ? deviceId : null;
  } catch {
    return null;
  }
}

// null => acting as self (per-device calls stay token-resolved, zero regression);
// a device_id => acting as that profile.
function _activeDeviceOverride() {
  try {
    const v = localStorage.getItem(ACTIVE_DEVICE_ID_KEY);
    const own = getCurrentDeviceId();
    return (v && v.length >= 8 && v !== own) ? v : null;
  } catch { return null; }
}

function _deviceQuery() {
  const o = _activeDeviceOverride();
  return o ? `?device_id=${encodeURIComponent(o)}` : "";
}

export function getActiveDeviceProfileId() {
  return _activeDeviceOverride() || getCurrentDeviceId();
}

function getSnapshotKey(userId = _currentUserId, deviceId = getCurrentDeviceId()) {
  if (userId && deviceId) return `${LOCAL_SNAPSHOT_PREFIX}${userId}:${deviceId}`;
  return userId ? `${LOCAL_SNAPSHOT_PREFIX}${userId}` : LOCAL_SNAPSHOT_KEY;
}

function getPositionKey(userId = _currentUserId, deviceId = getCurrentDeviceId()) {
  if (userId && deviceId) return `${LOCAL_POSITION_PREFIX}${userId}:${deviceId}`;
  return userId ? `${LOCAL_POSITION_PREFIX}${userId}` : LOCAL_POSITION_KEY;
}

// Local mirror of the device profile, tagged with account + device, so a
// profile switch and back costs nothing when nothing actually changed.
function deviceCacheKey(deviceId = getActiveDeviceProfileId()) {
  return _currentUserId && deviceId ? `${DEVICE_PREFS_CACHE_PREFIX}${_currentUserId}:${deviceId}` : null;
}

function readDeviceCache(deviceId) {
  const key = deviceCacheKey(deviceId);
  if (!key) return null;
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch { return null; }
}

function writeDeviceCache(prefs, deviceId) {
  const key = deviceCacheKey(deviceId);
  if (!key) return;
  try { localStorage.setItem(key, JSON.stringify(prefs || {})); } catch {}
}

function applyDevicePrefs(prefs) {
  for (const [key, val] of Object.entries(prefs || {})) {
    if (isMirroredDeviceKey(key)) Settings.set(key, val, { sync: false, emit: true });
  }
}

async function loadDeviceSettings() {
  const profileId = getActiveDeviceProfileId();
  try {
    const res = await fetch("/api/user/device-settings" + _deviceQuery());
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const payload = await res.json();
    const prefs = payload?.preferences || {};
    applyDevicePrefs(prefs);
    _deviceServerState = new Map(Object.entries(prefs).filter(([k]) => isMirroredDeviceKey(k)));
    writeDeviceCache(Object.fromEntries(_deviceServerState), profileId);
    return payload;
  } catch (e) {
    // Offline / server down: the local mirror keeps this device on its own
    // profile instead of falling back to whatever localStorage happens to hold.
    const cached = readDeviceCache(profileId);
    if (cached) {
      applyDevicePrefs(cached);
      _deviceServerState = new Map(Object.entries(cached));
      return { device_id: profileId, preferences: cached, from_cache: true };
    }
    console.warn("Load device settings failed", e);
    return null;
  }
}

// One-shot: keys that used to live in the account-wide blob become this
// device's own. Every device inherits what it currently shows, so nothing
// changes for the user on the day of the switch — the values simply stop
// travelling. The flag must NOT start with "sf_", or it would ride in the very
// payload this cleans up.
async function migrateDeviceScopedPrefs(serverPrefs) {
  try {
    if (localStorage.getItem(DEVICE_SCOPE_MIGRATION_KEY)) return false;
  } catch { return false; }

  const own = {};
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!isMirroredDeviceKey(key)) continue;
      const val = localStorage.getItem(key);
      if (val !== null && val.length <= DEVICE_VALUE_MAX) own[key] = val;
    }
  } catch { return false; }

  // Anything the account blob still holds and this device never set locally:
  // adopt it, otherwise the device would boot on defaults after the switch.
  for (const [key, val] of Object.entries(serverPrefs || {})) {
    if (!isMirroredDeviceKey(key) || key in own) continue;
    if (String(val).length > DEVICE_VALUE_MAX) continue;
    own[key] = String(val);
    Settings.set(key, val, { sync: false, emit: true });
  }

  const entries = Object.entries(own).filter(([k, v]) => _deviceServerState.get(k) !== v);
  if (entries.length && getCookie("sf_csrf")) {
    // The one legitimate batch: a whole profile at once, chunked to the
    // server's per-request cap.
    for (let i = 0; i < entries.length; i += DEVICE_BATCH_LIMIT) {
      const chunk = entries.slice(i, i + DEVICE_BATCH_LIMIT);
      try {
        const res = await fetchWithCsrf("/api/user/device-settings" + _deviceQuery(), {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ preferences: Object.fromEntries(chunk) }),
          priority: "low",
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        for (const [k, v] of chunk) _deviceServerState.set(k, v);
      } catch (e) {
        console.warn("[STORAGE] device-scope migration failed, will retry next boot", e);
        return false;
      }
    }
    writeDeviceCache(Object.fromEntries(_deviceServerState));
  }

  try { localStorage.setItem(DEVICE_SCOPE_MIGRATION_KEY, "1"); } catch {}
  console.log(`[STORAGE] device-scoped prefs migrated: ${entries.length} keys`);
  return true;
}

function _detectDeviceKindForPowerSave() {
  const ua = (navigator.userAgent || "").toLowerCase();
  if (/smart-tv|smarttv|googletv|tizen|webos/.test(ua)) return "tv";
  if (/ipad|tablet/.test(ua)) return "tablet";
  if (/android|iphone|mobile/.test(ua)) return "phone";
  return "desktop";
}

function _isCoarseTouchDevice() {
  try {
    return Boolean(
      navigator.maxTouchPoints > 0 ||
      window.matchMedia?.("(pointer: coarse)")?.matches ||
      window.matchMedia?.("(any-pointer: coarse)")?.matches
    );
  } catch {
    return false;
  }
}

async function _getBatteryProfile() {
  if (typeof navigator.getBattery !== "function") {
    return { available: false };
  }
  try {
    const battery = await Promise.race([
      navigator.getBattery(),
      new Promise((resolve) => setTimeout(() => resolve(null), 700)),
    ]);
    if (!battery) return { available: false };
    return {
      available: true,
      charging: Boolean(battery.charging),
      level: Number.isFinite(battery.level) ? battery.level : null,
      chargingTime: Number.isFinite(battery.chargingTime) ? battery.chargingTime : null,
      dischargingTime: Number.isFinite(battery.dischargingTime) ? battery.dischargingTime : null,
    };
  } catch {
    return { available: false };
  }
}

async function _shouldDefaultPowerSaveOn() {
  const kind = _detectDeviceKindForPowerSave();
  if (kind === "phone" || kind === "tablet") return true;
  if (kind === "tv") return false;

  const screenMin = Math.min(Number(screen.width) || 0, Number(screen.height) || 0);
  const screenMax = Math.max(Number(screen.width) || 0, Number(screen.height) || 0);
  const deviceMemory = Number(navigator.deviceMemory) || 0;
  const confidentStationaryDesktop = kind === "desktop"
    && !_isCoarseTouchDevice()
    && screenMin >= 900
    && screenMax >= 1200
    && (!deviceMemory || deviceMemory >= 8);

  // Trust the desktop signal first: Battery API on Windows desktops can
  // misreport (UPS/Bluetooth peripherals expose a fake battery), and a
  // confident stationary desktop should not auto-enable power-save.
  if (confidentStationaryDesktop) return false;

  const battery = await _getBatteryProfile();
  if (battery.available) {
    const isPluggedInDesktop = battery.charging && battery.dischargingTime === Infinity;
    if (!isPluggedInDesktop) return true;
  }

  return true;
}

async function initializePowerSaveDefault(deviceSettingsPayload = null) {
  if (!deviceSettingsPayload || typeof deviceSettingsPayload !== "object") return;
  const serverPrefs = deviceSettingsPayload?.preferences || {};

  // Visualizer stays allowed in power save by default: measurements showed the
  // real GPU/heat cost was backdrop-filter glass (killed by power save below),
  // not the visualizer (30 Hz + FFT 512 in power save). Allowing it also
  // implicitly allows FFT via _canRunSelectedVisualizer() in the audio gate.
  // Must run BEFORE the power-save early returns: a device row that already
  // has sf_power_save (auto_link reuses device_id across reinstalls) but no
  // sf_ps_visualizers would otherwise never get the default and boot with the
  // selected visualizer silently blocked.
  let hasVisPref = Object.prototype.hasOwnProperty.call(serverPrefs, "sf_ps_visualizers");
  try {
    hasVisPref = hasVisPref || localStorage.getItem("sf_ps_visualizers") !== null;
  } catch {
    hasVisPref = true;
  }
  if (!hasVisPref) Settings.set("sf_ps_visualizers", true, { sync: true, emit: true });

  if (Object.prototype.hasOwnProperty.call(serverPrefs, POWER_SAVE_KEY)) return;
  try {
    if (localStorage.getItem(POWER_SAVE_KEY) !== null) return;
  } catch {
    return;
  }

  const enabled = await _shouldDefaultPowerSaveOn();
  Settings.set(POWER_SAVE_KEY, enabled, { sync: true, emit: true });
}

// Only what actually changed travels: one volume tick is one key, not the whole
// profile. Several keys changing inside the debounce window share one request.
function queueDeviceSetting(key, value) {
  if (!isMirroredDeviceKey(key)) return;
  const text = String(value);
  if (text.length > DEVICE_VALUE_MAX) {
    console.warn(`[STORAGE] ${key} is too large to mirror (${text.length}B); kept locally only`);
    return;
  }
  if (_deviceServerState.get(key) === text) {
    _devicePending.delete(key);
    return;
  }
  _devicePending.set(key, text);
  clearTimeout(_deviceSaveTimer);
  _deviceSaveTimer = setTimeout(() => { flushDeviceSettings(); }, DEVICE_SAVE_DEBOUNCE_MS);
}

async function flushDeviceSettings() {
  clearTimeout(_deviceSaveTimer);
  _deviceSaveTimer = 0;
  if (!_devicePending.size || !getCookie("sf_csrf")) return;
  if (_deviceSaveInFlight) {
    await _deviceSaveInFlight.catch(() => {});
    if (!_devicePending.size) return;
  }
  const batch = new Map(_devicePending);
  _devicePending.clear();
  const entries = [...batch.entries()];
  // One key: send it as {key,value} — a fraction of the bytes of a batch body.
  const body = entries.length === 1
    ? { key: entries[0][0], value: entries[0][1] }
    : { preferences: Object.fromEntries(entries) };
  const profileId = getActiveDeviceProfileId();
  const bodyText = JSON.stringify(body);
  const run = fetchWithCsrf("/api/user/device-settings" + _deviceQuery(), {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: bodyText,
    // The close-time beacon calls this too; keepalive lets the request outlive
    // the tab, within the browser's small keepalive body cap.
    keepalive: bodyText.length < 60 * 1024,
    priority: "low",
  }).then((res) => {
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    for (const [k, v] of batch) _deviceServerState.set(k, v);
    writeDeviceCache(Object.fromEntries(_deviceServerState), profileId);
  }).catch((e) => {
    // Put the change back so the next flush retries it; the local snapshot
    // already holds the value, nothing is lost meanwhile.
    for (const [k, v] of batch) if (!_devicePending.has(k)) _devicePending.set(k, v);
    console.warn("Save device settings failed", e);
  });
  _deviceSaveInFlight = run;
  try { await run; } finally { if (_deviceSaveInFlight === run) _deviceSaveInFlight = null; }
}

function _verifyLastUser(expectedId) {
  window._mePromise?.then((me) => {
    if (!me?.id || String(me.id) === expectedId) return;
    localStorage.setItem(IDENTITY_UNVERIFIED_KEY, "1");
    location.reload();
  }).catch(() => {});
}

async function getCurrentUser() {
  if (window.isGuestShare) return null;
  if (window._me?.id) {
    _currentUserId = String(window._me.id);
    return window._me;
  }
  if (window._mePromise) {
    const me = await window._mePromise.catch(() => null);
    if (me?.id) {
      _currentUserId = String(me.id);
      return me;
    }
  }
  try {
    const res = await fetch("/auth/me");
    if (!res.ok) return null;
    const me = await res.json();
    window._me = me;
    _currentUserId = me?.id ? String(me.id) : null;
    return me;
  } catch {
    return null;
  }
}

function clearActiveUserLocalState() {
  const keys = [];
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (!key) continue;
    if ((key.startsWith("sf_") && !LOGOUT_PERSISTENT_DEVICE_KEYS.has(key)) || key === LOCAL_SNAPSHOT_KEY || key === LOCAL_POSITION_KEY) keys.push(key);
  }
  for (const key of keys) { localStorage.removeItem(key); _settingsCache.delete(key); }
  _lastSavedPrefsHash = "";
  _lastSavedSessionHash = "";
  _lastLocalSnapshotHash = "";
  _lastPositionSnapshotHash = "";
  _lastSavedQueueRevision = -1;
  _serverStorageUpdatedAt = 0;
  _devicePending.clear();
  _deviceServerState = new Map();
}

function readPositionSnapshot(userId = _currentUserId) {
  try {
    const raw = localStorage.getItem(getPositionKey(userId));
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function mergePositionSnapshot(snapshot, userId = _currentUserId) {
  const position = readPositionSnapshot(userId);
  const data = snapshot?.data;
  const session = data?.session;
  if (!position || !session) return snapshot;
  if (Number(position.client_ts || 0) + 1000 < Number(snapshot.client_ts || 0)) return snapshot;
  if (position.trackKey !== getSessionTrackKey(session)) {
    // Same queue, another track: the queue payload is only rewritten when the
    // queue changes, so the record is newer than the session. Identity is the
    // queue revision — a route hash is empty for every root-route queue, and
    // two plays of the whole library put the same track at the same index.
    if (Number.isFinite(position.queueRevision) && Number.isFinite(session.queueRevision)
        && position.queueRevision === session.queueRevision
        && Number.isFinite(position.queuePos)) {
      return {
        ...snapshot,
        data: { ...data, session: { ...session, positionOverride: {
          trackKey: position.trackKey, queuePos: position.queuePos, dbId: position.dbId || null,
          currentTrack: position.currentTrack || null,
          position: Math.max(0, Number(position.position) || 0), paused: Boolean(position.paused),
        } } },
      };
    }
    return snapshot;
  }
  const sessionQueuePos = Number.isFinite(session.queuePosFull) ? session.queuePosFull : session.queuePos;
  if (Number.isFinite(position.queuePos) && Number.isFinite(sessionQueuePos) && position.queuePos !== sessionQueuePos) return snapshot;
  const next = {
    ...snapshot,
    data: {
      ...data,
      session: {
        ...session,
        position: Math.max(0, Number(position.position) || 0),
        paused: Boolean(position.paused),
      },
    },
  };
  return next;
}

/**
 * Returns total size of all snapshots in IndexedDB
 */
export async function getSnapshotStorageSize() {
  try {
    const db = await _openDb();
    return new Promise((resolve) => {
      const tx = db.transaction(STORE_NAME, "readonly");
      const store = tx.objectStore(STORE_NAME);
      const req = store.getAll();
      req.onsuccess = () => {
        const all = req.result || [];
        let total = 0;
        for (const item of all) {
          total += JSON.stringify(item).length * 2; // Rough estimate for UTF-16
        }
        resolve(total);
      };
      req.onerror = () => resolve(0);
    });
  } catch { return 0; }
}

async function readSnapshotOf(userId, deviceId) {
  const key = getSnapshotKey(userId, deviceId);
  const legacyKey = `${LOCAL_SNAPSHOT_PREFIX}${userId}`;
  const stored = await _dbGet(key) || (legacyKey !== key ? await _dbGet(legacyKey) : null);
  if (stored) return stored;
  const raw = localStorage.getItem(key) || (legacyKey !== key ? localStorage.getItem(legacyKey) : null);
  return raw ? JSON.parse(raw) : null;
}

// Player <-> Pro in the browser: the session follows the visitor,
// preferences stay per mode and seed from the other side only when this side has none.
async function carrySessionAcross(fromId, toId) {
  try {
    const deviceId = getCurrentDeviceId();
    const from = await readSnapshotOf(fromId, deviceId);
    if (!from?.data?.session) return false;
    const own = await readSnapshotOf(toId, deviceId).catch(() => null);
    const next = own?.data
      ? { ...own, client_ts: from.client_ts, data: { ...own.data, session: from.data.session, ...(from.data.ui ? { ui: from.data.ui } : {}) } }
      : from;
    const toKey = getSnapshotKey(toId, deviceId);
    await _dbPut(toKey, next);
    localStorage.removeItem(toKey);
    const position = localStorage.getItem(getPositionKey(fromId, deviceId));
    if (position) localStorage.setItem(getPositionKey(toId, deviceId), position);
    else localStorage.removeItem(getPositionKey(toId, deviceId));
    console.log("[STORAGE] session carried", fromId, "->", toId, "| queue:", from.data.session.queue?.length ?? "none", "| own prefs kept:", !!own?.data);
    return true;
  } catch (e) {
    console.warn("[STORAGE] session carry failed", e);
    return false;
  }
}

async function readLocalSnapshot() {
  const key = getSnapshotKey();
  const legacyKey = _currentUserId ? `${LOCAL_SNAPSHOT_PREFIX}${_currentUserId}` : LOCAL_SNAPSHOT_KEY;
  try {
    // 1. Try IndexedDB
    const idbData = await _dbGet(key) || ((legacyKey !== key) ? await _dbGet(legacyKey) : null);
    if (idbData) return mergePositionSnapshot(idbData);

    // 2. Fallback to localStorage (migration path)
    const raw = localStorage.getItem(key) || ((legacyKey !== key) ? localStorage.getItem(legacyKey) : null);
    if (raw) {
      const parsed = JSON.parse(raw);
      // Immediately migrate to IDB to lighten localStorage load
      await _dbPut(key, parsed).catch(() => {});
      localStorage.removeItem(key);
      if (legacyKey !== key) localStorage.removeItem(legacyKey);
      return mergePositionSnapshot(parsed);
    }
  } catch (e) {
    console.debug("Snapshot read failed", e);
  }
  return null;
}

function saveLocalPositionSnapshot({ force = false, sessionState } = {}) {
  if (_storageDisabled) return;
  if (!_sessionRestored) return; // don't overwrite the restore source pre-boot
  try {
    const data = buildPositionSnapshot(sessionState);
    if (!data) return;
    const dataHash = `${data.trackKey}_${data.queuePos}_${data.queueRevision}_${data.paused}_${Math.floor(data.position)}`;
    if (!force && dataHash === _lastPositionSnapshotHash) return;
    localStorage.setItem(getPositionKey(), JSON.stringify(data));
    _lastPositionSnapshotHash = dataHash;
  } catch (e) {
    console.debug("Position snapshot failed", e);
  }
}

function buildLocalSnapshotSignature(includeSession, sessionState) {
  const preferences = buildStoragePayload(false, { includePerDevice: true }).preferences || {};
  if (!includeSession) return JSON.stringify({ preferences });

  const session = sessionState !== undefined ? (sessionState || {}) : getLightPlayerSessionState();
  const ui = buildUiState();
  // No track key or position here: those live in the light position record,
  // so a plain track change never rebuilds the queue payload.
  return JSON.stringify({
    preferences,
    session: {
      queueRevision: Number.isFinite(session.queueRevision) ? session.queueRevision : -1,
      queueSourceHash: session.queueSourceHash || "",
      queueSourceCtx: session.queueSourceCtx || null,
      volume: Number.isFinite(session.volume) ? session.volume : null,
      playbackRate: Number.isFinite(session.playbackRate) ? session.playbackRate : null,
      playMode: session.playMode || "",
    },
    ui,
  });
}

// One page of the playlist; the endless list gets enough rows for the first screens.
function _queueHeadRows() {
  const size = parseInt(localStorage.getItem("sf_playlist_page_size") || "20", 10);
  return Math.min(LOCAL_QUEUE_HEAD_MAX, size > 0 ? size : 50);
}

async function saveLocalSnapshot({ force = false, includeSession = false, sessionState } = {}) {
  if (_storageDisabled) return;
  // Full no-op before boot restore: this writes the SAME key readLocalSnapshot
  // reads on F5, so any pre-restore write would clobber the session we are about
  // to restore.
  if (!_sessionRestored) return;
  try {
    // Check the cheap state first. Position/paused live in their own tiny
    // localStorage record, so steady playback never rebuilds the full queue.
    const dataHash = buildLocalSnapshotSignature(includeSession, sessionState);
    if (!force && dataHash === _lastLocalSnapshotHash) return;
    const data = buildStoragePayload(includeSession, { includePerDevice: true, sessionState, maxQueue: LOCAL_QUEUE_LIMIT, queueHead: _queueHeadRows() });
    const key = getSnapshotKey();
    const payload = { data, client_ts: Date.now() };
    
    // Save to IndexedDB
    await _dbPut(key, payload);
    _lastLocalSnapshotHash = dataHash;
    
    // Clean legacy localStorage entries if present
    if (localStorage.getItem(key)) localStorage.removeItem(key);
  } catch (e) {
    console.debug("IndexedDB snapshot failed", e);
    // LAST resort: attempt localStorage if payload is small
    try {
      const data = buildStoragePayload(false, { includePerDevice: true }); // Preferences only, no session
      const dataHash = buildLocalSnapshotSignature(false);
      if (!force && dataHash === _lastLocalSnapshotHash) return;
      const key = getSnapshotKey();
      localStorage.setItem(key, JSON.stringify({ data, client_ts: Date.now() }));
      _lastLocalSnapshotHash = dataHash;
    } catch {}
  }
}

function scheduleLocalSnapshot() {
  if (_storageDisabled || !_sessionRestored) return;
  const generation = ++_localSnapshotGeneration;
  if (_localSnapshotTimer) clearTimeout(_localSnapshotTimer);
  _localSnapshotTimer = setTimeout(() => {
    _localSnapshotTimer = null;
    runWhenIdle(() => {
      if (generation !== _localSnapshotGeneration) return;
      saveLocalSnapshot({ includeSession: true }).catch(() => {});
    });
  }, LOCAL_SNAPSHOT_DEBOUNCE_MS);
}

async function applyStorageData(data, { applySession, applyPreferences, applyPerDevice } = { applySession: false, applyPreferences: true, applyPerDevice: false }) {
  if (!data || typeof data !== "object") return;
  const prefs = data.preferences || {};
  const localModeBefore = localStorage.getItem(STORAGE_MODE_KEY);

  if (applyPreferences !== false) {
    for (const key in prefs) {
      if (!key.startsWith("sf_")) continue;
      if (DEPRECATED_SETTINGS.has(key)) {
        localStorage.removeItem(key);
        continue;
      }
      // Never restore the "become device" override from a payload, not even the
      // device's own local snapshot (which is applied with applyPerDevice). It
      // lives in localStorage on the device that chose it and is only ever set
      // by switchActiveDevice; anything else lets one device's choice hijack
      // another device's per-device settings.
      if (key === ACTIVE_DEVICE_ID_KEY) continue;
      // From the server blob only account-wide keys apply; the local snapshot
      // (applyPerDevice) carries this device's own full state.
      if (!isAccountKey(key) && applyPerDevice !== true) continue;
      if (key === STORAGE_MODE_KEY && localModeBefore !== null) continue;
      Settings.set(key, prefs[key], { sync: false, emit: true });
    }
  }

  if (!applySession) return;

  if (data.session && typeof _restorePlayerSessionState === "function") {
    const _t0 = performance.now();
    const _q = Array.isArray(data.session.queueRefs) ? data.session.queueRefs.length : (Array.isArray(data.session.queue) ? data.session.queue.length : 0);
    await _restorePlayerSessionState(data.session).catch(e => console.warn("Session restore failed", e));
    console.log(`[LibPerf] applyStorageData _restorePlayerSessionState total=${(performance.now() - _t0).toFixed(0)}ms (session.queue size=${_q})`);
  }

  if (data.ui?.route && ![window.location.hash, "#/queue"].includes(data.ui.route) && window.location.hash !== "#/queue") {
    window.location.hash = data.ui.route;
  }

  // Session has been applied (or there was none to apply) — saves may now persist it.
  _sessionRestored = true;
}

async function applyGlobalDefaults() {
  if (window.isGuestShare) return;
  try {
    window._sfUserSettingsPromise = window._sfUserSettingsPromise || fetch("/api/user/settings")
      .then((r) => r.ok ? r.json() : null)
      .catch(() => null);
    const globalDefaults = await window._sfUserSettingsPromise;
    if (globalDefaults) {
      const mapping = {
        "ps_milliseconds": "sf_ps_milliseconds",
        "visualizer_style": "sf_visualizer_style",
        "autoplay": "sf_autoplay",
        "bg_ambient": "sf_bg_ambient",
        "search_limit": "sf_search_limit",
        "transcoding": "sf_transcoding",
        "waveform": "sf_waveform"
      };
      for (const [sKey, lsKey] of Object.entries(mapping)) {
        if (localStorage.getItem(lsKey) === null && globalDefaults[sKey] !== undefined) {
          Settings.set(lsKey, globalDefaults[sKey], { sync: false, emit: true });
        }
      }
    }
  } catch (e) { console.warn("Load global defaults failed", e); }
}

// Cloud Sync off means off: the shared blob is neither read nor written. The
// only exception is a device that has never made the choice — it still reads
// once, so the account's own answer (and language, charts, filters) arrives
// instead of factory defaults.
function accountSyncAllowed() {
  if (getStorageMode() === SYNC_MODE) return true;
  try { return localStorage.getItem(STORAGE_MODE_KEY) === null; } catch { return false; }
}

async function loadRemoteStoragePreferences() {
  if (!accountSyncAllowed()) return null;
  try {
    const res = await fetch("/api/user/storage");
    if (!res.ok) return null;
    const payload = await res.json();
    if (payload?.data) {
      _remoteStorageBlockedUntil = 0;
      _remoteStorageWarned = false;
      if (payload.updated_at) _serverStorageUpdatedAt = payload.updated_at;
      await applyStorageData(payload.data, { applySession: false });
      return payload.data;
    }
  } catch (e) { console.warn("Load storage failed", e); }
  return null;
}

function getCurrentPositionTrackKey() {
  const session = typeof _getPlayerPositionState === "function"
    ? _getPlayerPositionState()
    : (typeof _getPlayerSessionState === "function" ? _getPlayerSessionState() : null);
  return getSessionTrackKey(session);
}

function markCurrentStoragePayloadSaved() {
  const isSync = getStorageMode() === SYNC_MODE;
  _lastSavedPrefsHash = fastHash(buildStoragePayload(false, { includePerDevice: false }));
  _lastSavedSessionHash = isSync
    ? fastHash(buildStoragePayload(true, {
        maxQueue: SERVER_QUEUE_LIMIT,
        includePerDevice: false,
        includePreferences: false,
      }))
    : "";
}

export async function loadUserStorage() {
  _storageDisabled = false;
  // Re-arm the guard for every (re)load so saves can't clobber the session while
  // this load is still restoring it. Flips back true once applied.
  _sessionRestored = false;
  const previousUserId = localStorage.getItem(ACTIVE_USER_KEY);
  // The local restore needs no round trip: unless the login page ran, this device's
  // last user is still the one signed in. /auth/me confirms it in the background.
  // The browser player answers /auth/me itself, at once: nothing to save by trusting,
  // and the last user here may be a Pro session that has ended.
  const isPlay = !!window.SF_EDITION?.play;
  const trustLastUser = !isPlay && !window._me?.id && previousUserId && !window.isGuestShare
    && !localStorage.getItem(IDENTITY_UNVERIFIED_KEY);
  const me = trustLastUser ? { id: previousUserId } : await getCurrentUser();
  const userId = me?.id ? String(me.id) : null;
  if (trustLastUser) _verifyLastUser(previousUserId);
  else if (userId) localStorage.removeItem(IDENTITY_UNVERIFIED_KEY);

  console.group("%c[STORAGE] loadUserStorage", "color:#19e3b1;font-weight:bold;font-size:14px");
  console.log("userId:", userId, "| previousUserId:", previousUserId);

  if (isPlay && userId) localStorage.setItem(PLAY_USER_KEY, userId);
  if (userId && previousUserId && previousUserId !== userId) {
    const playId = localStorage.getItem(PLAY_USER_KEY);
    const sameVisitor = !!playId && (isPlay || (!!window.SF_EDITION?.demo && previousUserId === playId));
    if (sameVisitor) await carrySessionAcross(previousUserId, userId);
    // The previous user's snapshot was already written during their session;
    // the player is not restored yet here, so saving now would store an empty queue.
    console.log("%c[STORAGE] User changed — clearing localStorage of previous user", "color:orange", "| same visitor:", sameVisitor);
    clearActiveUserLocalState();
    await clearApiSnapshots();
  }
  if (userId) {
    _currentUserId = userId;
    localStorage.setItem(ACTIVE_USER_KEY, userId);
  }

  const snapshotKey = getSnapshotKey();
  console.log("IDB snapshot key:", snapshotKey);
  const localSnapshot = await readLocalSnapshot();
  console.log("localSnapshot found:", !!localSnapshot?.data,
    "| queue:", localSnapshot?.data?.session?.queue?.length ?? "none",
    "| track:", localSnapshot?.data?.session?.currentTrack?.title ?? "none",
    "| storageMode in snapshot:", localSnapshot?.data?.preferences?.[STORAGE_MODE_KEY] ?? "none"
  );

  if (localSnapshot?.data) {
    console.log("%c[STORAGE] ✅ Restoring from local IDB snapshot (applySession=true)", "color:#19e3b1;font-weight:bold");
    await applyStorageData(localSnapshot.data, { applySession: true, applyPerDevice: true });
    Settings.initUI();
    markCurrentStoragePayloadSaved();
    console.groupEnd();
    setTimeout(() => {
      let remotePrefs = null;
      loadRemoteStoragePreferences()
        .then((data) => { remotePrefs = data?.preferences || null; })
        .then(() => applyGlobalDefaults())
        .then(() => loadDeviceSettings())
        .then((deviceSettings) => initializePowerSaveDefault(deviceSettings))
        .then(() => migrateDeviceScopedPrefs(remotePrefs))
        .then((migrated) => { if (migrated) saveUserStorage(true).catch(() => {}); })
        .then(() => Settings.initUI())
        .catch((e) => console.warn("Background storage refresh failed", e));
    }, 0);
    return getStorageMode();
  }

  console.log("%c[STORAGE] Local snapshot not found — requesting from server", "color:orange");
  let serverData = null;
  let remotePrefs = null;
  try {
    const res = await fetch("/api/user/storage");
    console.log("[STORAGE] /api/user/storage HTTP:", res.status);
    if (!res.ok) {
      console.warn("%c[STORAGE] ❌ Server returned non-OK status, session NOT restored", "color:red;font-weight:bold");
      const deviceSettings = await loadDeviceSettings();
      await initializePowerSaveDefault(deviceSettings);
      Settings.initUI();
      // No session to restore (server unavailable) — let saves resume so a new
      // session can still be persisted this run.
      _sessionRestored = true;
      console.groupEnd();
      return getStorageMode();
    }
    const payload = await res.json();
    if (payload?.data) {
      _remoteStorageBlockedUntil = 0;
      _remoteStorageWarned = false;
      serverData = payload.data;
      remotePrefs = payload.data.preferences || null;
      if (payload.updated_at) _serverStorageUpdatedAt = payload.updated_at;
      console.log("[STORAGE] Server data:",
        "| queue:", payload.data?.session?.queue?.length ?? "none",
        "| track:", payload.data?.session?.currentTrack?.title ?? "none",
        "| storageMode:", payload.data?.preferences?.[STORAGE_MODE_KEY] ?? "none"
      );
      await applyStorageData(payload.data, { applySession: false });
    } else {
      console.warn("%c[STORAGE] ❌ Server returned empty payload.data", "color:red;font-weight:bold");
    }
  } catch (e) { console.warn("%c[STORAGE] ❌ Storage fetch error", "color:red", e); }

  // Session lives per-device now. Pull THIS device's session and let it win over
  // any legacy session still embedded in the shared row. Empty per-device row =>
  // keep the shared row's session as a one-time migration source.
  try {
    const devRes = await fetch("/api/user/device-storage" + _deviceQuery());
    if (devRes.ok) {
      const devPayload = await devRes.json();
      const devSession = devPayload?.data?.session;
      if (devSession) {
        serverData = serverData || {};
        serverData.session = devSession;
        if (devPayload.data.ui) serverData.ui = devPayload.data.ui;
        console.log("[STORAGE] Per-device session:",
          "| queue:", devSession.queue?.length ?? devSession.queueRefs?.length ?? "none",
          "| track:", devSession.currentTrack?.title ?? "none");
      } else {
        console.log("[STORAGE] Per-device session empty — using legacy shared session if any (migration)");
      }
    }
  } catch (e) { console.warn("[STORAGE] device-storage fetch failed", e); }

  // The device profile must be in place before the session restores anything
  // that reads it (volume, EQ): on a fresh device nothing else holds those values.
  await applyGlobalDefaults();
  const deviceSettings = await loadDeviceSettings();

  if (serverData) {
    const effectiveMode = getStorageMode();
    console.log("[STORAGE] effectiveMode after applying settings:", effectiveMode);
    if (effectiveMode === SYNC_MODE) {
      console.log("%c[STORAGE] ✅ Applying server session (applySession=true)", "color:#19e3b1;font-weight:bold");
      await applyStorageData(serverData, { applySession: true, applyPreferences: false });
    } else {
      console.warn("%c[STORAGE] ⚠️ storageMode != sync — server session NOT applied", "color:orange;font-weight:bold");
    }
  }
  await initializePowerSaveDefault(deviceSettings);
  if (await migrateDeviceScopedPrefs(remotePrefs)) {
    saveUserStorage(true).catch(() => {});
  }

  Settings.initUI();
  markCurrentStoragePayloadSaved();
  // Guarantee the guard flips even if there was no session/data to apply above,
  // so autosave/flushBeacon resume after boot completes.
  _sessionRestored = true;
  console.groupEnd();
  return getStorageMode();
}

async function _fetchDeviceSession(deviceId) {
  try {
    const q = deviceId ? `?device_id=${encodeURIComponent(deviceId)}` : "";
    const res = await fetch("/api/user/device-storage" + q);
    if (!res.ok) return null;
    const payload = await res.json();
    return payload?.data || null;
  } catch { return null; }
}

// "Become device" profile switch: adopt another of the user's devices — load
// its session (queue/track/position) + its per-device settings here, then act
// as that profile (saves target its row) until switched back. Pass own id (or
// null) to return to self.
export async function switchActiveDevice(deviceId) {
  const own = getCurrentDeviceId();
  const target = (deviceId && deviceId !== own) ? deviceId : null;
  if (target === _activeDeviceOverride()) return getActiveDeviceProfileId();

  // Persist the profile we are leaving to its own row first (uses old override):
  // its session, and any settings still sitting in the debounce window.
  try { await flushDeviceSettings(); } catch {}
  try { await saveUserStorage(true); } catch {}
  // Keep a local copy of the profile we leave, tagged account+device, so coming
  // back works offline and costs nothing when nothing changed meanwhile.
  writeDeviceCache(Object.fromEntries(_deviceServerState), getActiveDeviceProfileId());

  // Block autosave/beacon while identity swaps and the new profile restores.
  _sessionRestored = false;
  if (target) localStorage.setItem(ACTIVE_DEVICE_ID_KEY, target);
  else localStorage.removeItem(ACTIVE_DEVICE_ID_KEY);
  _lastSavedSessionHash = "";
  _lastSavedPrefsHash = "";
  _lastSavedQueueRevision = -1;
  // The incoming profile owns these; anything still queued belongs to the one
  // just flushed above.
  _devicePending.clear();
  _deviceServerState = new Map();

  // Adopt the target profile: its per-device settings + its session. The guard
  // must re-flip on every path, including a failed restore, or
  // autosave stays blocked for the rest of the run.
  try {
    await loadDeviceSettings();
    const data = await _fetchDeviceSession(target);
    if (data?.session) {
      await applyStorageData(
        { session: data.session, ui: data.ui },
        { applySession: true, applyPreferences: false, applyPerDevice: true },
      );
    }
  } catch (e) {
    console.warn("[storage] switchActiveDevice restore failed", e);
  } finally {
    _sessionRestored = true;
  }
  markCurrentStoragePayloadSaved();
  // The force save above wrote the profile we LEFT into this device's local
  // snapshot (its key ignores the override). Replace it with what is active
  // now, or the next reload restores the wrong profile.
  _lastLocalSnapshotHash = "";
  _lastPositionSnapshotHash = "";
  saveLocalPositionSnapshot({ force: true });
  await saveLocalSnapshot({ force: true, includeSession: true }).catch(() => {});
  try { Settings.initUI(); } catch {}
  return getActiveDeviceProfileId();
}

export function switchToSelf() {
  return switchActiveDevice(getCurrentDeviceId());
}

function _screenOff() {
  return typeof document !== "undefined" && document.visibilityState === "hidden";
}

// A playing media element keeps the page alive in the background, so a deferred
// flush is safe there; with nothing playing the tab can be frozen or discarded
// and the flush has to happen right away.
function _playbackKeepsPageAlive() {
  try {
    for (const id of ["audio", "audioB", "videoPlayer"]) {
      const el = document.getElementById(id);
      if (el && !el.paused && !el.ended && el.currentTime > 0) return true;
    }
  } catch {}
  return false;
}

export async function saveUserStorage(force = false) {
  if (_storageDisabled) return;
  if (_saveInFlight) {
    if (!force) return;
    // Forced saves (logout, profile switch) must land: wait for the running one
    // instead of silently skipping.
    await _saveInFlight.catch(() => {});
  }
  const run = _saveUserStorageNow(force);
  _saveInFlight = run;
  try {
    await run;
  } finally {
    if (_saveInFlight === run) _saveInFlight = null;
  }
}

async function _saveUserStorageNow(force) {
  // Full no-op before boot restore. The server REPLACES the whole storage blob
  // unless the payload carries a session WITHOUT a queue (delta-merge path in
  // user_storage.save_user_storage). A pre-restore save has no queue yet, so it
  // would wipe the saved session server-side.
  if (!_sessionRestored) return;
  // The target row is decided here, before any await: a profile switch landing
  // mid-save must not redirect this payload into the new profile's row.
  const deviceQuery = _deviceQuery();
  const user = await getCurrentUser();
  const isSync = getStorageMode() === SYNC_MODE;
  const includeSession = isSync;
  const lightSessionState = getLightPlayerSessionState();
  saveLocalPositionSnapshot({ force, sessionState: lightSessionState });
  let fullSessionState;
  // Force/teardown paths need a durable full local session in every storage
  // mode. Build it once and reuse it for IDB and remote payloads.
  if (force) {
    fullSessionState = typeof _getPlayerSessionState === "function"
      ? (_getPlayerSessionState() || {})
      : {};
    await saveLocalSnapshot({ force, includeSession: true, sessionState: fullSessionState });
  }
  if (!user) return;
  if (!force && _remoteStorageBlockedUntil > Date.now()) return;
  // Known-offline: skip the payload build entirely (it is the expensive part),
  // don't burn a doomed fetch — force saves included (screen-off in a car fires
  // visibilitychange-hidden force saves repeatedly). Local snapshots above
  // already persisted state, nothing is lost.
  if (navigator.onLine === false) return;
  // Screen off / tab hidden: local snapshots above already persisted state;
  // the server resyncs on return to foreground (network-gate visibilitychange).
  if (!force && _screenOff()) return;
  if (!force && _audioFetchBusySince && Date.now() - _audioFetchBusySince < AUDIO_BUSY_MAX_DEFER_MS) {
    clearTimeout(_audioBusyRetryTimer);
    _audioBusyRetryTimer = setTimeout(() => saveUserStorage(), AUDIO_BUSY_RETRY_MS);
    return;
  }
  // While this device is being remote-controlled by another session, both it
  // and the controller push their own route/session state to the same
  // per-user storage row on every heartbeat — whichever save loses the race
  // gets a 409 (user_storage.py conflict check), repeating every heartbeat.
  // The controller already writes shared session/route state, so skip this
  // device's own routine push during that window (force/beacon saves on
  // teardown still go through).
  if (!force && window.__SF_REMOTE_TARGET_ACTIVE__) return;
  if (!getCookie("sf_csrf")) {
    _remoteStorageBlockedUntil = Date.now() + REMOTE_RETRY_DELAY_MS;
    if (!_remoteStorageWarned) {
      _remoteStorageWarned = true;
      console.warn("Storage sync paused: CSRF cookie is missing. Local snapshot is still saved.");
    }
    return;
  }

  // Session (queue/track/position) → per-device row; preferences → shared row.
  // The split is what stops two devices of the same account from 409-ing each
  // other: the shared row now moves only on a rare preference change, while the
  // constantly-changing session lands in a row only this device writes.
  // First/force save sends the rich window + queue refs; subsequent autosaves
  // send position/paused only (server merges over the last full session, so the
  // full queue isn't serialized on the main thread during pause/fade).
  const sessionForRev = includeSession ? lightSessionState : null;
  const currentQueueRevision = Number(sessionForRev?.queueRevision ?? -1);
  const canSendSessionDelta = includeSession
    && !force
    && !!_lastSavedSessionHash
    && _lastSavedQueueRevision >= 0
    && currentQueueRevision === _lastSavedQueueRevision;

  try {
    // --- Per-device session (no optimistic concurrency → no 409) ---
    if (includeSession) {
      const sessionState = canSendSessionDelta
        ? sessionForRev
        : (fullSessionState ?? ((typeof _getPlayerSessionState === "function") ? _getPlayerSessionState() : {}));
      const sessionData = buildStoragePayload(true, {
        maxQueue: SERVER_QUEUE_LIMIT,
        includePerDevice: false,
        includePreferences: false,
        positionOnly: canSendSessionDelta,
        sessionState,
      });
      const sessionHash = fastHash(sessionData);
      if (force || sessionHash !== _lastSavedSessionHash) {
        const bodyStr = JSON.stringify({ data: sessionData, client_ts: Date.now() });
        const { body: sendBody, headers: compressionHeaders } = await compressJsonIfWorthwhile(bodyStr);
        const res = await fetchWithCsrf("/api/user/device-storage" + deviceQuery, {
          method: "POST",
          headers: { "Content-Type": "application/json", ...compressionHeaders },
          body: sendBody,
          priority: "low",
        });
        if (res.ok) {
          _remoteStorageBlockedUntil = 0;
          _remoteStorageWarned = false;
          _lastSavedSessionHash = sessionHash;
          if (!canSendSessionDelta) _lastSavedQueueRevision = currentQueueRevision;
        } else if (res.status === 401 || res.status === 403) {
          _remoteStorageBlockedUntil = Date.now() + REMOTE_RETRY_DELAY_MS;
          if (!_remoteStorageWarned) {
            _remoteStorageWarned = true;
            console.warn(`Storage sync paused: server rejected device session with HTTP ${res.status}. Local snapshot is still saved.`);
          }
        }
      }
    }

    // --- Account preferences (rare change → rarely reaches the network) ---
    const prefsData = buildStoragePayload(false, { includePerDevice: false });
    const prefsHash = fastHash(prefsData);
    if (accountSyncAllowed() && (force || prefsHash !== _lastSavedPrefsHash)) {
      const body = { data: prefsData, client_ts: Date.now() };
      if (_serverStorageUpdatedAt) body.server_ts = _serverStorageUpdatedAt;
      const { body: sendBody, headers: compressionHeaders } = await compressJsonIfWorthwhile(JSON.stringify(body));
      const res = await fetchWithCsrf("/api/user/storage", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...compressionHeaders },
        body: sendBody,
        // Network-level priority: never compete with the audio stream for the link
        priority: "low",
      });
      if (res.ok) {
        _remoteStorageBlockedUntil = 0;
        _remoteStorageWarned = false;
        _lastSavedPrefsHash = prefsHash;
        const resData = await res.json().catch(() => null);
        if (resData?.updated_at) _serverStorageUpdatedAt = resData.updated_at;
      } else if (res.status === 401 || res.status === 403) {
        _remoteStorageBlockedUntil = Date.now() + REMOTE_RETRY_DELAY_MS;
        if (!_remoteStorageWarned) {
          _remoteStorageWarned = true;
          console.warn(`Storage sync paused: server rejected sync with HTTP ${res.status}. Local snapshot is still saved.`);
        }
      } else if (res.status === 409) {
        // Preferences-only conflict (rare): another session changed a shared
        // pref. Adopt the server timestamp as baseline and back off — a real
        // local change re-sends naturally via the hash check.
        const conflict = await res.json().catch(() => null);
        if (conflict?.updated_at) _serverStorageUpdatedAt = conflict.updated_at;
        _remoteStorageBlockedUntil = Date.now() + CONFLICT_RETRY_DELAY_MS;
      }
    }
  } catch (e) {
    // Network failure must back off like 401/403: with the server unreachable
    // there is no successful save, so every retry rebuilds + gzips the FULL
    // payload (queue refs included) on the main thread — an audible stutter
    // per attempt on Android/Bluetooth.
    _remoteStorageBlockedUntil = Date.now() + REMOTE_RETRY_DELAY_MS;
    if (!_remoteStorageWarned) {
      _remoteStorageWarned = true;
      console.warn("Storage sync paused: network unreachable. Local snapshot is still saved.", e);
    }
  }
}

export function scheduleStorageSave({ serverDelayMs = SAVE_DEBOUNCE_MS } = {}) {
  _cachedServerPayload = null;
  // The tiny record first: it is what a reload after a track change reads.
  saveLocalPositionSnapshot({ force: true });
  scheduleLocalSnapshot();
  if (_saveTimer) clearTimeout(_saveTimer);
  _saveTimer = setTimeout(() => {
    _saveTimer = null;
    saveUserStorage();
  }, serverDelayMs);
}

export function saveStorageSoon(force = false) {
  if (_saveTimer) {
    clearTimeout(_saveTimer);
    _saveTimer = null;
  }
  saveUserStorage(force);
}

function flushBeacon() {
  if (_storageDisabled) return;
  // Before boot restore, flushBeacon is a no-op: the in-memory session is still
  // empty, and writing it to localStorage/IDB/server would erase the saved one
  // we are about to restore.
  if (!_sessionRestored) return;
  const fullSessionState = typeof _getPlayerSessionState === "function"
    ? (_getPlayerSessionState() || {})
    : {};
  saveLocalPositionSnapshot({ force: true, sessionState: fullSessionState });

  // Synchronous localStorage: write trimmed payload quickly (no 13k tracks)
  try {
    const criticalData = buildStoragePayload(true, {
      maxQueue: SERVER_QUEUE_LIMIT,
      includePerDevice: true,
      includeQueueRefs: false,
      sessionState: fullSessionState,
    });
    localStorage.setItem(getSnapshotKey(), JSON.stringify({ data: criticalData, client_ts: Date.now() }));
  } catch {}

  // IDB async — full payload, best-effort
  saveLocalSnapshot({ force: true, includeSession: true, sessionState: fullSessionState });

  // Screen off / backgrounded: keep local persistence, skip the network beacon.
  if (_screenOff()) return;
  if (navigator.onLine === false) return;
  if (_remoteStorageBlockedUntil > Date.now() || !getCookie("sf_csrf")) return;
  if (getStorageMode() !== SYNC_MODE) return;

  // keepalive/sendBeacon have small body limits, so close-time sync sends a
  // fresh rich window built from current state (no stale cache). Session →
  // per-device row, preferences → shared row: same split as the heartbeat, so
  // a tab close never writes the session into the shared row (409 source).
  const sessionBody = JSON.stringify({
    data: buildStoragePayload(true, {
      maxQueue: SERVER_QUEUE_LIMIT,
      includePerDevice: false,
      includeQueueRefs: false,
      includePreferences: false,
      sessionState: fullSessionState,
    }),
    client_ts: Date.now(),
  });
  // server_ts travels here too: a device going to background used to write the
  // shared row unconditionally, silently rolling back what another device had
  // just changed. With the baseline attached, a stale beacon 409s instead.
  const prefsBody = JSON.stringify({
    data: buildStoragePayload(false, { includePerDevice: false }),
    client_ts: Date.now(),
    ...(_serverStorageUpdatedAt ? { server_ts: _serverStorageUpdatedAt } : {}),
  });

  const send = (url, b) => {
    if (typeof fetch === "function") {
      fetchWithCsrf(url, {
        method: "POST",
        body: b,
        headers: { "Content-Type": "application/json" },
        keepalive: true,
        priority: "low",
      }).catch(() => {});
    } else if (typeof navigator.sendBeacon === "function") {
      navigator.sendBeacon(url, new Blob([b], { type: "application/json" }));
    }
  };
  send("/api/user/device-storage" + _deviceQuery(), sessionBody);
  if (accountSyncAllowed()) send("/api/user/storage", prefsBody);
  // Pending device keys must not wait for the debounce the tab may not survive.
  flushDeviceSettings();
}

export function initStorageSync() {
  window.addEventListener("beforeunload", flushBeacon);
  window.addEventListener("pagehide", flushBeacon);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "hidden") return;
    // flushBeacon already persists current state locally AND to the server
    // (POST without server_ts, which can't 409). A second forced saveUserStorage
    // here sends the stale server_ts, bypasses the back-off, and races the beacon
    // into a self-inflicted 409 on every backgrounding.
    if (_playbackKeepsPageAlive()) {
      // The position snapshot is small and must survive even a killed tab; the
      // heavy part (full payload build + sync localStorage write + IDB + POSTs)
      // waits for idle so it stops landing on the audio thread.
      saveLocalPositionSnapshot({ force: true });
      runWhenIdle(flushBeacon, 3000);
    } else {
      flushBeacon();
    }
  });
  // Remote position sync is managed by the network-gate heartbeat. Locally,
  // only the tiny position record is periodic; the full IDB snapshot is
  // event-driven through scheduleStorageSave().
  const _positionSnapshotInterval = setInterval(
    () => saveLocalPositionSnapshot(),
    POSITION_SAVE_INTERVAL_MS,
  );
  // Warm the snapshot path on the first playback (session restore is done by
  // then, so this actually writes): the first run compiles it, opens the IDB
  // connection and fills the hash caches. Left cold, that whole first pass used
  // to land on the first backgrounding — the "clicks only the first time I
  // minimize it" report.
  window.addEventListener("player:play", () => {
    runWhenIdle(() => saveLocalSnapshot({ includeSession: true }), 8000);
  }, { once: true });
  function _clearIntervals() {
    clearInterval(_positionSnapshotInterval);
    if (_localSnapshotTimer) {
      clearTimeout(_localSnapshotTimer);
      _localSnapshotTimer = null;
    }
    _localSnapshotGeneration++;
  }
  window.addEventListener("beforeunload", _clearIntervals);
  window.addEventListener("pagehide", _clearIntervals);
}

export async function prepareUserLogout() {
  if (_saveTimer) {
    clearTimeout(_saveTimer);
    _saveTimer = null;
  }

  console.group("%c[STORAGE] prepareUserLogout", "color:#ff6b6b;font-weight:bold;font-size:14px");
  console.log("userId:", _currentUserId, "| storageMode:", getStorageMode());

  const sessionBefore = typeof _getPlayerSessionState === "function" ? _getPlayerSessionState() : null;
  console.log("Session before logout:",
    "queue:", sessionBefore?.queue?.length ?? "none",
    "| track:", sessionBefore?.currentTrack?.title ?? "none",
    "| position:", sessionBefore?.position
  );

  await flushDeviceSettings().catch((e) => console.warn("[STORAGE] flushDeviceSettings failed", e));
  await saveUserStorage(true).catch((e) => console.warn("[STORAGE] saveUserStorage failed", e));
  saveLocalPositionSnapshot({ force: true });
  const snapshotKey = getSnapshotKey();
  console.log("[STORAGE] Saving IDB snapshot under key:", snapshotKey);
  await saveLocalSnapshot({ force: true, includeSession: true });

  // Verification — confirm snapshot was written
  const verify = await readLocalSnapshot().catch(() => null);
  if (verify?.data?.session?.currentTrack) {
    console.log("%c[STORAGE] ✅ IDB snapshot saved. track:", "color:#19e3b1;font-weight:bold",
      verify.data.session.currentTrack.title,
      "queue:", verify.data.session.queue?.length
    );
  } else {
    console.error("%c[STORAGE] ❌ IDB snapshot NOT saved or empty session!", "color:red;font-weight:bold", verify);
  }

  _storageDisabled = true;
  const keysToRemove = [];
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (!key) continue;
    if ((key.startsWith("sf_") && !LOGOUT_PERSISTENT_DEVICE_KEYS.has(key)) || key === LOCAL_SNAPSHOT_KEY || key === LOCAL_POSITION_KEY) {
      keysToRemove.push(key);
    }
  }
  for (const key of keysToRemove) { localStorage.removeItem(key); _settingsCache.delete(key); }
  console.log("[STORAGE] ACTIVE_USER_KEY after logout:", localStorage.getItem(ACTIVE_USER_KEY), "(should persist)");
  _lastSavedPrefsHash = "";
  _lastSavedSessionHash = "";
  _lastLocalSnapshotHash = "";
  _lastPositionSnapshotHash = "";
  _lastSavedQueueRevision = -1;
  _serverStorageUpdatedAt = 0;
  window._me = null;
  window._mePromise = null;
  console.groupEnd();
}
