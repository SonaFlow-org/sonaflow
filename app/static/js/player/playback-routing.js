// Centralized playback source routing logic.

export async function resolvePlaybackInfo(
  normalized,
  {
    autoAdvance = false,
    isRestoreAutoplay = false,
    signal = null,
    isCurrent = null,
    cacheEnabled = null,
    getCachedTrackUrl = null,
    resolveCachedAudioInfo = null,
    resolveDownloadedAudioInfo = null,
    consumePreloadedBlobInfo = null,
    resolveLocalSrc = null,
    fetchStreamInfo = null,
    proxyStreamInfo = null,
  } = {}
) {
  // Device files (PWA local folders) never touch the network: the file handle
  // stored in IndexedDB becomes an object URL right here.
  if (normalized?.provider === "device" && normalized?.device_id) {
    const mod = await import("../modules/local-fs/playback.js");
    const deviceInfo = await mod.resolveDeviceAudioInfo(normalized);
    if (!deviceInfo) throw new Error("Device file is not available");
    deviceInfo._route = "device:file-handle";
    return deviceInfo;
  }

  const isDownloaded = normalized?.provider === "local" || !!normalized?.rel_path;

  // 1) Downloaded tracks: preloaded/blob -> browser-cache -> /files
  if (isDownloaded) {
    if (autoAdvance) {
      let info = consumePreloadedBlobInfo ? consumePreloadedBlobInfo(normalized, { allow: true }) : null;
      if (info) {
        info._route = "downloaded:preloaded-blob";
        return info;
      }
      if (typeof cacheEnabled === "function" && cacheEnabled() && typeof getCachedTrackUrl === "function") {
        const cachedUrl = await getCachedTrackUrl(normalized);
        if (cachedUrl) {
          info = { url: cachedUrl, duration: normalized.duration, is_cached: true };
          info._route = "downloaded:browser-cache";
          return info;
        }
      }
      const src = resolveLocalSrc ? resolveLocalSrc(normalized) : null;
      if (!src) {
        throw new Error(normalized?.provider === "local" ? "Local track missing rel_path" : "Downloaded track missing rel_path");
      }
      info = { url: src, duration: normalized.duration, is_cached: false, immediate_play: true };
      info._route = "downloaded:direct-file";
      return info;
    }

    if (!resolveDownloadedAudioInfo) {
      throw new Error("resolveDownloadedAudioInfo dependency is required");
    }
    const info = await resolveDownloadedAudioInfo(normalized, {
      allowBrowserCache: true,
      allowPreloadedBlob: true,
      immediatePlay: isRestoreAutoplay,
      signal,
      isCurrent,
    });
    if (info) info._route = info.url?.startsWith("blob:") ? "downloaded:browser-cache" : "downloaded:direct-file";
    return info;
  }

  // 2) Remote tracks: blob-cache -> stream-info/proxy
  if (!resolveCachedAudioInfo) {
    throw new Error("resolveCachedAudioInfo dependency is required");
  }
  let info = await resolveCachedAudioInfo(normalized, signal, isCurrent);
  if (info) info._route = "remote:browser-cache";

  if (!info && autoAdvance && !normalized.preloadedInfo) {
    if (!proxyStreamInfo) throw new Error("proxyStreamInfo dependency is required");
    info = proxyStreamInfo(normalized);
    if (info) info._route = "remote:proxy-autoadvance";
  } else if (!info) {
    if (!fetchStreamInfo) throw new Error("fetchStreamInfo dependency is required");
    info = await fetchStreamInfo(normalized, signal);
    if (info) info._route = "remote:stream-info";
  }

  if (!info) return null;

  // 3) Re-check browser cache for race conditions.
  if (
    !info.is_cached &&
    typeof cacheEnabled === "function" &&
    cacheEnabled() &&
    typeof getCachedTrackUrl === "function"
  ) {
    const cachedUrl = await getCachedTrackUrl(normalized);
    if (cachedUrl) {
      info = { url: cachedUrl, duration: info.duration || normalized.duration, is_cached: true };
      info._route = "remote:browser-cache-race";
    }
  }

  return info;
}
