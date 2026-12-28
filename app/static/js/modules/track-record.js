/**
 * Library track record.
 *
 * The server streams only the fields it cannot derive; everything the rest of
 * the client reads — urls, filename, folder, root name, cache key, default
 * flags — is a getter on this prototype, so a track costs its data, not its
 * decorations. Records coming back from IndexedDB or JSON are plain objects:
 * `hydrate()` puts the prototype back. Assigning a derived field stores an
 * override (some flows patch cover_url or file_url on a copy).
 */

const ROOT_FILE = "/api/library/roots/";

// Server _quote_path: percent-encode everything but unreserved characters.
// encodeURIComponent leaves !'()* alone, so the two would disagree on such names.
function quotePath(path) {
  return String(path || "").split("/").map((part) =>
    encodeURIComponent(part).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase())
  ).join("/");
}

const roots = new Map(); // library_root_id -> name

// The APK shell numbers the phone's own folders from here (LocalRoot.PUBLIC_ID_BASE).
export const DEVICE_ROOT_ID_BASE = 1_000_000;

/** A file on this device rather than on the server: a PWA local folder or an APK phone folder. */
export function isDeviceTrack(t) {
  return t?.source_kind === "device" || Number(t?.library_root_id || 0) >= DEVICE_ROOT_ID_BASE;
}

/**
 * The library's own ordering: downloads newest first, then roots by mtime, and
 * the device's files after everything the server has — so a server library reads
 * exactly as it does in the browser.
 */
export function compareLibraryOrder(a, b) {
  const aDevice = isDeviceTrack(a);
  const bDevice = isDeviceTrack(b);
  if (aDevice !== bDevice) return aDevice ? 1 : -1;
  const aRoot = a?.source_kind === "local_root";
  const bRoot = b?.source_kind === "local_root";
  if (aRoot !== bRoot) return aRoot ? 1 : -1;
  if (!aRoot) {
    const aId = Number(a?.db_id || 0);
    const bId = Number(b?.db_id || 0);
    if (aId !== bId) return bId - aId;
  }
  const aMtime = Number(a?.mtime || 0);
  const bMtime = Number(b?.mtime || 0);
  if (aMtime !== bMtime) return bMtime - aMtime;
  return String(a?.rel_path || "").localeCompare(String(b?.rel_path || ""));
}

export function rootNamesSig() {
  return [...roots].map(([id, name]) => id + "=" + name).join("|");
}

export function setRootNames(list) {
  // Accepts {id: name} objects and [{id, name}] arrays; unknown ids keep their old name.
  if (!list) return;
  const entries = Array.isArray(list) ? list.map((r) => [r.id, r.name]) : Object.entries(list);
  for (const [id, name] of entries) if (id != null && name) roots.set(Number(id), name);
}

function _derived(name, compute) {
  const slot = `_${name}`;
  return {
    configurable: true,
    enumerable: false,
    get() { return this[slot] !== undefined ? this[slot] : compute(this); },
    set(v) { Object.defineProperty(this, slot, { value: v, writable: true, configurable: true, enumerable: false }); },
  };
}

function _default(name, value) {
  return { configurable: true, enumerable: false, writable: true, value };
}

export class Track {
  static hydrate(obj) {
    if (obj && Object.getPrototypeOf(obj) !== Track.prototype) Object.setPrototypeOf(obj, Track.prototype);
    return obj;
  }

  static hydrateAll(list) {
    if (Array.isArray(list)) for (const t of list) Track.hydrate(t);
    return list;
  }

  static is(obj) {
    return !!obj && Object.getPrototypeOf(obj) === Track.prototype;
  }

  /** A full server LibraryTrack (delta, roots listing) → light record. */
  static fromFull(obj) {
    if (!obj) return obj;
    const t = {};
    for (const k of KEEP) {
      const v = obj[k];
      if (v === null || v === undefined || v === false || v === "") continue;
      t[k] = v;
    }
    if (obj.source_kind === "local_root") delete t.source_kind;
    // An external cover url (provider artwork) is data; our own cover url is derived.
    if (t.cover_url && String(t.cover_url).startsWith(ROOT_FILE)) delete t.cover_url;
    return Track.hydrate(t);
  }

  /** Plain object with every field materialised (JSON, structured clone). */
  toJSON() {
    const out = {};
    for (const k of Object.keys(this)) if (!k.startsWith("_")) out[k] = this[k];
    for (const k of DERIVED) out[k] = this[k];
    for (const k of Object.keys(DEFAULTS)) if (!(k in out)) out[k] = this[k];
    return out;
  }
}

const KEEP = [
  "rel_path", "size", "ext", "mtime", "library_root_id", "source_kind",
  "title", "artist", "album", "year", "duration", "bitrate",
  "has_cover", "cover_hash", "has_generated_cover", "cover_seed", "cover_file", "cover_url",
  "db_id", "user_id", "provider", "source_id", "is_18plus", "storage_refs", "file_hash",
  "has_embeddings_clap", "has_embeddings_embed",
];

const DEFAULTS = {
  source_kind: "local_root", title: null, artist: null, album: null, year: null,
  duration: null, bitrate: null, has_cover: false, cover_hash: null,
  has_generated_cover: false, cover_seed: null, cover_file: null,
  db_id: null, user_id: null, provider: null, source_id: null, is_18plus: false,
  storage_refs: null, file_hash: null, has_embeddings_clap: false, has_embeddings_embed: false,
  sidecar_cover_rel_path: null, sidecar_cover_mtime: null, sidecar_cover_size: null,
};

const DERIVED = [
  "filename", "folder_path", "library_rel_path", "library_root_name",
  "file_url", "download_url", "cover_url", "cache_key", "user_ids",
];

const props = {};
for (const [k, v] of Object.entries(DEFAULTS)) props[k] = _default(k, v);
props.filename = _derived("filename", (t) => {
  const p = t.rel_path || "";
  const i = p.lastIndexOf("/");
  return i >= 0 ? p.slice(i + 1) : p;
});
props.folder_path = _derived("folder_path", (t) => {
  const p = t.rel_path || "";
  const i = p.lastIndexOf("/");
  return i >= 0 ? p.slice(0, i) : "";
});
props.library_rel_path = _derived("library_rel_path", (t) => t.rel_path);
props.library_root_name = _derived("library_root_name", (t) => roots.get(Number(t.library_root_id)) || null);
props.file_url = _derived("file_url", (t) =>
  t.library_root_id ? `${ROOT_FILE}${t.library_root_id}/file?path=${quotePath(t.rel_path)}` : null);
props.download_url = _derived("download_url", (t) => t.file_url);
props.cover_url = _derived("cover_url", (t) => {
  if (!t.has_cover || !t.library_root_id) return null;
  const base = `${ROOT_FILE}${t.library_root_id}/cover?path=${quotePath(t.rel_path)}`;
  return t.cover_seed ? `${base}&g=${t.cover_seed}` : base;
});
props.cache_key = _derived("cache_key", (t) =>
  t.library_root_id ? `local-root:${t.library_root_id}:${t.rel_path}` : null);
props.user_ids = _derived("user_ids", (t) => (t.user_id != null ? [t.user_id] : []));
Object.defineProperties(Track.prototype, props);
