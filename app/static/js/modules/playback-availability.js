import { isAutonomousMode, getServerState } from "./network-gate.js";
import { getCachedKeys, isEnabled as cacheEnabled } from "./browser-track-cache.js";
import { isDeviceTrack } from "./track-record.js";
import { deviceTwinOf } from "./device-twins.js";

let _cachedKeys = new Set();
let _lastAutonomous = null;
let _refreshPromise = null;

export function getTrackCacheKeys(track) {
  const keys = [];
  if (!track) return keys;

  if (track.key) keys.push(track.key);
  if (track.provider && track.source_id) keys.push(`${track.provider}:${track.source_id}`);
  if (track.cache_key) keys.push(track.cache_key);
  if (track.rel_path) keys.push(`local:${track.rel_path}`);
  if (track.provider === "local" && track.source_id) keys.push(`local:${track.source_id}`);

  return [...new Set(keys.filter(Boolean))];
}

// On this phone: a device file, or a server track whose copy is here.
function _onDevice(track) {
  return track?.provider === "device" || isDeviceTrack(track) || !!deviceTwinOf(track);
}

export function hasCachedPlayableSource(track) {
  if (_onDevice(track)) return true;
  if (!cacheEnabled()) return false;
  return getTrackCacheKeys(track).some((key) => _cachedKeys.has(key));
}

export function hasAnyCachedKey(keys) {
  if (!cacheEnabled()) return false;
  return keys.some((key) => _cachedKeys.has(key));
}

export function isTrackPlayableNow(track) {
  // A device file is on this phone: the network has no say in it.
  if (_onDevice(track)) return true;
  // "Unavailable" is a heuristic here too: a health
  // probe starved of sockets under transfer load, not server death.
  // Blocking play on it locked users to cached-only tracks during a transient
  // mobile-network stall. Only the authoritative OS offline signal gates
  // playback; on "unavailable" the attempt proceeds and normal error handling
  // covers a genuinely dead server.
  if (getServerState() !== "offline") return true;
  return hasCachedPlayableSource(track);
}

export async function refreshPlaybackAvailability() {
  if (_refreshPromise) return _refreshPromise;
  _refreshPromise = (async () => {
    const next = cacheEnabled() ? await getCachedKeys() : new Set();
    const autonomous = isAutonomousMode();
    // Dispatch only on real change: every event triggers a full library
    // re-render (indicator flicker on offline track switch)
    const changed = autonomous !== _lastAutonomous ||
      next.size !== _cachedKeys.size ||
      [...next].some((k) => !_cachedKeys.has(k));
    _cachedKeys = next;
    _lastAutonomous = autonomous;
    if (changed) {
      window.dispatchEvent(new CustomEvent("sf:playback_availability", {
        detail: { autonomous },
      }));
    }
    return _cachedKeys;
  })().catch(() => new Set()).finally(() => {
    _refreshPromise = null;
  });
  return _refreshPromise;
}

window.addEventListener("sf:server_state", () => {
  refreshPlaybackAvailability();
});
window.addEventListener("sf:cache_ready", () => {
  refreshPlaybackAvailability();
});
window.addEventListener("sf:cache_updated", () => {
  refreshPlaybackAvailability();
});
window.addEventListener("sf:track_cache_cleared", () => {
  _cachedKeys = new Set();
  window.dispatchEvent(new CustomEvent("sf:playback_availability", {
    detail: { autonomous: isAutonomousMode() },
  }));
});

refreshPlaybackAvailability();
