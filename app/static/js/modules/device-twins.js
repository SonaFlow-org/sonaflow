/**
 * Server tracks that also live on this device. The library shows the server's row
 * once; playback takes the device's file, like a cached copy.
 */

import { isDeviceTrack } from "./track-record.js";

const DURATION_SLACK_SEC = 2;

let _sourceFn = () => ({ server: [], device: [] });
let _memo = { server: null, device: null, twins: new Map(), hidden: new Set(), servers: new Map() };

export function setDeviceTwinSource(fn) {
  _sourceFn = fn;
}

function _metaKey(t) {
  const artist = String(t?.artist || "").toLowerCase().trim().replace(/\s+/g, " ");
  const title = String(t?.title || "").toLowerCase().trim().replace(/\s+/g, " ");
  return artist && title ? `${artist}:${title}` : "";
}

export function trackRef(t) {
  const root = t?.library_root_id;
  const path = t?.library_rel_path || t?.rel_path || (t?.provider === "local" ? t?.source_id : null);
  if (!path) return "";
  return root ? `${root}:${path}` : `dl:${path}`;
}

function _durationsMatch(a, b) {
  const da = Number(a?.duration || 0);
  const db = Number(b?.duration || 0);
  return !da || !db || Math.abs(da - db) <= DURATION_SLACK_SEC;
}

function _build(server, device) {
  const byKey = new Map();
  for (const d of device) {
    // Only files the shell serves; a browser's device files play through their own adapter.
    if (!String(d.file_url || "").startsWith("/api/library/roots/")) continue;
    const key = _metaKey(d);
    if (!key) continue;
    const list = byKey.get(key);
    if (list) list.push(d);
    else byKey.set(key, [d]);
  }
  const twins = new Map();
  const hidden = new Set();
  const servers = new Map();
  if (byKey.size) {
    for (const s of server) {
      if (isDeviceTrack(s)) continue;
      const candidates = byKey.get(_metaKey(s));
      if (!candidates) continue;
      const twin = candidates.find((d) => _durationsMatch(s, d));
      const ref = trackRef(s);
      if (!twin || !ref) continue;
      twins.set(ref, twin);
      hidden.add(twin);
      servers.set(trackRef(twin), s);
    }
  }
  return { twins, hidden, servers };
}

function _current() {
  const { server, device } = _sourceFn();
  if (_memo.server !== server || _memo.device !== device) {
    _memo = { server, device, ..._build(server, device) };
    if (_memo.twins.size) console.debug(`[Library] ${_memo.twins.size} server track(s) play from the device`);
  }
  return _memo;
}

/** The device copy of a server track, or null. */
export function deviceTwinOf(track) {
  const ref = trackRef(track);
  return ref ? _current().twins.get(ref) || null : null;
}

/** The server copy of a device track, or null. */
export function serverTwinOf(deviceTrack) {
  const ref = trackRef(deviceTrack);
  return ref ? _current().servers.get(ref) || null : null;
}

/** True for a device track that "All tracks" shows as its server twin instead. */
export function isShadowedByServer(deviceTrack) {
  return _current().hidden.has(deviceTrack);
}
