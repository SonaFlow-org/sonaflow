import { hasAcquireProvider, libState } from "../state.js";
import { L } from "../i18n.js";
import { Settings } from "../storage-sync.js";

const _LAB_SESSION_KEY = "sf_lab_session";
const _LAB_DEDUP_KEY = "sf_lab_deduplicate";
const _LAB_STREAM_KEY = "sf_lab_allow_streaming";
const _LAB_BGCOVER_KEY = "sf_lab_bg_cover";

export function saveLabSession() {
  try {
    sessionStorage.setItem(_LAB_SESSION_KEY, JSON.stringify({
      activeView: labState.activeView,
      currentArtist: labState.currentArtist,
      currentPath: labState.fs.currentPath,
      cosmosLayout: labState.cosmosLayout,
      collectionsMode: labState.collectionsMode,
    }));
  } catch {}
}

function restoreLabSession() {
  try {
    const raw = sessionStorage.getItem(_LAB_SESSION_KEY);
    if (!raw) return;
    const s = JSON.parse(raw);
    if (s.activeView) labState.activeView = s.activeView;
    if (s.currentArtist) labState.currentArtist = s.currentArtist;
    if (Array.isArray(s.currentPath)) labState.fs.currentPath = s.currentPath;
    if (s.cosmosLayout) labState.cosmosLayout = s.cosmosLayout;
    if (s.collectionsMode) labState.collectionsMode = s.collectionsMode;
  } catch {}
}

export const labState = {
  activeView: "explorer", // explorer | collections | galaxy | vectors | optable | plugin views
  currentArtist: null,    // artist name when drilled into artist-albums
  cosmosLayout: "phyllotaxis",
  collectionsMode: "artists", // artists | albums
  deduplicate: Settings.get(_LAB_DEDUP_KEY, true) !== false,
  // Off by default: LAB plays the downloaded file like Downloads. When on, tracks
  // stream from their provider.
  allowStreaming: Settings.get(_LAB_STREAM_KEY, false) === true,
  // On by default: show a large high-quality cover backdrop during local playback.
  bgCover: Settings.get(_LAB_BGCOVER_KEY, true) !== false,
  fs: {
    currentPath: [],
    tree: null,
  },
  collections: {
    artists: null,
  },
  vectors: {},
};

restoreLabSession();

export function setLabDeduplicate(value, options = { sync: true, emit: true }) {
  labState.deduplicate = value !== false;
  Settings.set(_LAB_DEDUP_KEY, labState.deduplicate, options);
}

export function setLabAllowStreaming(value, options = { sync: true, emit: true }) {
  labState.allowStreaming = value === true;
  Settings.set(_LAB_STREAM_KEY, labState.allowStreaming, options);
}

export function setLabBgCover(value, options = { sync: true, emit: true }) {
  labState.bgCover = value !== false;
  Settings.set(_LAB_BGCOVER_KEY, labState.bgCover, options);
}

// Play LAB tracks: stream from the provider only when the
// user opted in; otherwise play the downloaded file via the same path as the
// Downloads tab (playLocal -> normalizeLocal -> backend local/storage/cache).
export function labPlayTracks(first, list, options = {}) {
  if (!first) return Promise.resolve();
  const tracks = Array.isArray(list) && list.length ? list : [first];
  return import("../../player.js").then(m => {
    if (labState.allowStreaming && hasAcquireProvider()) {
      m.playTrack(first, tracks, options);
    } else {
      m.playLocal(first, tracks, { labBg: true, ...options });
    }
  });
}

export function normalizeLabText(value) {
  return String(value || "")
    .normalize("NFKC")
    .toLocaleLowerCase()
    .replace(/\s*,\s*/g, ",")
    .replace(/\s*&\s*/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

export function normalizeArtistKey(value) {
  return normalizeLabText(value || "Unknown Artist");
}

function _isShoutyName(value) {
  const letters = String(value || "").replace(/[^\p{L}]/gu, "");
  return letters.length > 1 && letters === letters.toLocaleUpperCase();
}

function _isLowerName(value) {
  const letters = String(value || "").replace(/[^\p{L}]/gu, "");
  return letters.length > 1 && letters === letters.toLocaleLowerCase();
}

function _pickDisplayName(current, candidate) {
  if (!current) return candidate;
  if (!candidate) return current;
  const currentGeneric = current === "Unknown Artist";
  const candidateGeneric = candidate === "Unknown Artist";
  if (currentGeneric && !candidateGeneric) return candidate;
  if (candidateGeneric && !currentGeneric) return current;
  const currentStyled = !_isShoutyName(current) && !_isLowerName(current);
  const candidateStyled = !_isShoutyName(candidate) && !_isLowerName(candidate);
  if (!currentStyled && candidateStyled) return candidate;
  if (candidate.length > current.length && current.length <= 3) return candidate;
  return current;
}

// Device-folder tracks (local-fs) live outside libState.cache.all on purpose
// (see local-fs/MODULES.md); lab.js plugs in the library's list here.
let _deviceSource = () => [];

export function setLabDeviceSource(fn) {
  _deviceSource = typeof fn === "function" ? fn : () => [];
}

function _labSourceTracks() {
  const server = libState.cache.all || [];
  const device = _deviceSource() || [];
  return device.length ? server.concat(device) : server;
}

export function labTrackCount() {
  return _labSourceTracks().length;
}

function _tracksForLabCollections() {
  const rawTracks = _labSourceTracks();
  if (!labState.deduplicate) return rawTracks;

  const seenHashes = new Set();
  return rawTracks.filter(t => {
    if (!t?.file_hash) return true;
    if (seenHashes.has(t.file_hash)) return false;
    seenHashes.add(t.file_hash);
    return true;
  });
}

export function buildVirtualTree() {
  const rawTracks = _labSourceTracks();
  console.log("[LAB] rawTracks length:", rawTracks.length);
  if (rawTracks.length > 0) {
    console.log("[LAB] First 5 tracks rel_path examples:", rawTracks.slice(0, 5).map(t => t.rel_path));
  }
  
  const tracks = _tracksForLabCollections();

  console.log("[LAB] Building virtual tree from tracks:", tracks.length);
  const root = { name: "", type: "dir", children: {} };

  for (const t of tracks) {
    const parts = [];
    if (t.provider === "device") {
      parts.push(t.device_folder_name || L("library.source_device"));
      parts.push(...String(t.device_rel_path || t.filename || "").split(/[\\/]/).filter(p => p.trim() !== ""));
    } else {
      if (t.library_root_name) parts.push(t.library_root_name);
      if (t.rel_path) {
        parts.push(...t.rel_path.split(/[\\/]/).filter(p => p.trim() !== ""));
      }
    }
    
    if (parts.length === 0) continue;
    
    let current = root;
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      const isFile = i === parts.length - 1;
      
      if (isFile) {
        current.children[part] = { name: part, type: "file", track: t };
      } else {
        if (!current.children[part]) {
          current.children[part] = { name: part, type: "dir", children: {} };
        }
        current = current.children[part];
      }
    }
  }
  console.log("[LAB] Tree root children count:", Object.keys(root.children).length);
  labState.fs.tree = root;
  labState.collections.artists = null; // force rebuild on next render
}

export function buildCollections() {
  const tracks = _tracksForLabCollections();
  const artists = new Map();
  const artistNames = new Map();
  const albumNamesByArtist = new Map();

  for (const t of tracks) {
    const artistName = t.artist || "Unknown Artist";
    const albumName = t.album || "Unknown Album";
    const artistKey = labState.deduplicate ? normalizeArtistKey(artistName) : artistName;
    const artistDisplay = labState.deduplicate
      ? _pickDisplayName(artistNames.get(artistKey), artistName)
      : artistName;

    if (artistDisplay !== artistNames.get(artistKey)) {
      const oldDisplay = artistNames.get(artistKey);
      if (oldDisplay && artists.has(oldDisplay)) {
        artists.set(artistDisplay, artists.get(oldDisplay));
        artists.delete(oldDisplay);
      }
      artistNames.set(artistKey, artistDisplay);
    }

    if (!artists.has(artistDisplay)) artists.set(artistDisplay, new Map());
    const artist = artists.get(artistDisplay);
    const albumKeys = albumNamesByArtist.get(artistKey) || new Map();
    albumNamesByArtist.set(artistKey, albumKeys);
    const albumKey = labState.deduplicate ? normalizeLabText(albumName || "Unknown Album") : albumName;
    const albumDisplay = labState.deduplicate
      ? _pickDisplayName(albumKeys.get(albumKey), albumName)
      : albumName;

    if (albumDisplay !== albumKeys.get(albumKey)) {
      const oldAlbumDisplay = albumKeys.get(albumKey);
      if (oldAlbumDisplay && artist.has(oldAlbumDisplay)) {
        artist.set(albumDisplay, artist.get(oldAlbumDisplay));
        artist.delete(oldAlbumDisplay);
      }
      albumKeys.set(albumKey, albumDisplay);
    }

    if (!artist.has(albumDisplay)) artist.set(albumDisplay, []);
    artist.get(albumDisplay).push(t);
  }
  labState.collections.artists = artists;
}

export function resolveLabArtistName(name) {
  if (!name || !labState.collections.artists) return name;
  if (labState.collections.artists.has(name)) return name;
  const wanted = normalizeArtistKey(name);
  for (const candidate of labState.collections.artists.keys()) {
    if (normalizeArtistKey(candidate) === wanted) return candidate;
  }
  return name;
}

window.addEventListener("sf:lab_deduplicate_change", (e) => {
  const next = e.detail !== false;
  if (labState.deduplicate === next) return;
  labState.deduplicate = next;
  buildVirtualTree();
  renderLabRoot();
});

// Keep state in sync when device-settings restore fires the change event after
// this module was already imported (affects future plays / backdrop only).
window.addEventListener("sf:lab_allow_streaming_change", (e) => {
  labState.allowStreaming = e.detail === true;
});

window.addEventListener("sf:lab_bg_cover_change", (e) => {
  labState.bgCover = e.detail !== false;
});


export function labCoverUrl(track) {
  if (!track || !track.has_cover) return null;
  if (track.provider === "device") return track.cover_url || null;
  if (track.cover_url && !track.cover_url.startsWith("/api/library/")) return track.cover_url;
  if (track.cover_hash) {
    return `/api/library/cover-by-hash/${encodeURIComponent(track.cover_hash)}?size=thumb`;
  }
  if (track.cover_file) {
    return `/api/library/cover-gen?f=${encodeURIComponent(track.cover_file)}&size=thumb`;
  }
  const seed = track.cover_seed ? `&g=${encodeURIComponent(track.cover_seed)}` : "";
  if (track.source_kind === "local_root" && track.library_root_id) {
    return `/api/library/roots/${track.library_root_id}/cover?path=${encodeURIComponent(track.library_rel_path || track.rel_path)}${seed}`;
  }
  if (track.rel_path) return `/api/library/cover?path=${encodeURIComponent(track.rel_path)}${seed}`;
  return null;
}

export function hueFor(str) {
  let h = 0;
  for (let i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) | 0;
  return ((h % 360) + 360) % 360;
}

export { escapeHtml, escapeHtml as escapeAttr } from "../../utils.js";


let _renderLabUIFn = null;
export function setLabRenderer(fn) { _renderLabUIFn = fn; }
export function renderLabRoot(options) { if (_renderLabUIFn) _renderLabUIFn(options); }
