/**
 * Storages contributed by plugins: places that keep a copy of a downloaded
 * track. The core ships none; a plugin registers one from its client entry:
 *
 *   api.registerStorage({
 *     id: "my_storage",                         // server provider name
 *     name: () => api.L("my_storage.name"),     // short name for badges
 *     label: () => api.L("my_storage.send_to"), // "Send to …" action
 *     icon: "<svg…>",
 *     playbackKey: "my_storage",                // Settings → Audio Source value, if any
 *     streamUrl: (ref) => `/api/my-storage/${encodeURIComponent(ref)}`,
 *     ownsUrl: (url) => url.includes("/api/my-storage/"),
 *   });
 *
 * A track lists its copies as storage_refs {id: ref}. Whether new downloads and
 * uploads go to a storage is the account setting sf_store_to_<id>, on unless "false".
 */
const _storages = new Map();

export function registerStorage(storage) {
  if (!storage?.id || typeof storage.label !== "function") return;
  _storages.set(storage.id, storage);
  window.dispatchEvent(new CustomEvent("sf:storages_changed"));
}

export function storages() {
  return [..._storages.values()];
}

export function storageName(s) {
  return typeof s.name === "function" ? s.name() : s.label();
}

export function storeOptionKey(id) {
  return `sf_store_to_${id}`;
}

export function storeTargets() {
  return storages().map((s) => s.id).filter((id) => localStorage.getItem(storeOptionKey(id)) !== "false");
}

export function storageRefs(track) {
  const refs = track?.storage_refs;
  return refs && typeof refs === "object" ? refs : {};
}

export function storageForPlayback(key) {
  if (!key || key === "local") return null;
  return storages().find((s) => s.playbackKey === key && typeof s.streamUrl === "function") || null;
}

export function storageOfUrl(url) {
  if (!url) return null;
  return storages().find((s) => typeof s.ownsUrl === "function" && s.ownsUrl(url)) || null;
}
