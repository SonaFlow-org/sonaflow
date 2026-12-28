/**
 * Queue set: the queue as ids over the shared library instead of one object
 * per track. Every device syncs against the same database, so a track is its
 * downloads row id, and a whole library in the queue is a few ranges:
 *
 *   { v: 2, order: "library",  count, ranges: "22-612,700,900-1200", extra }
 *   { v: 2, order: "explicit", count, list: "<base64 zigzag varint deltas>", extra }
 *
 * `library` = the library's own ordering (compareLibraryOrder) restricted to
 * the set, which is what a click in the list produces; `explicit` keeps the
 * given order for reordered or hand-built queues. `extra` holds the items
 * without a library id (provider streams, device files) at their positions.
 */
import { compareLibraryOrder } from "./track-record.js";

export const QUEUE_SET_VERSION = 2;

export function rangesOf(sortedIds) {
  const parts = [];
  let i = 0;
  const n = sortedIds.length;
  while (i < n) {
    const start = sortedIds[i];
    let end = start;
    while (i + 1 < n && sortedIds[i + 1] === end + 1) { i++; end = sortedIds[i]; }
    parts.push(end === start ? String(start) : `${start}-${end}`);
    i++;
  }
  return parts.join(",");
}

export function idsOfRanges(text) {
  const out = [];
  if (!text) return out;
  for (const part of String(text).split(",")) {
    const dash = part.indexOf("-", 1);
    if (dash < 0) { const v = Number(part); if (Number.isInteger(v) && v > 0) out.push(v); continue; }
    const a = Number(part.slice(0, dash)), b = Number(part.slice(dash + 1));
    if (!Number.isInteger(a) || !Number.isInteger(b) || b < a) continue;
    for (let v = a; v <= b; v++) out.push(v);
  }
  return out;
}

function _zigzag(v) { return v >= 0 ? v * 2 : -v * 2 - 1; }
function _unzigzag(v) { return v % 2 === 0 ? v / 2 : -(v + 1) / 2; }

export function packDeltas(ids) {
  const bytes = [];
  let prev = 0;
  for (const id of ids) {
    let v = _zigzag(id - prev);
    prev = id;
    while (v >= 0x80) { bytes.push((v & 0x7f) | 0x80); v = Math.floor(v / 128); }
    bytes.push(v);
  }
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.slice(i, i + 0x8000));
  return btoa(bin);
}

export function unpackDeltas(text) {
  const out = [];
  if (!text) return out;
  const bin = atob(text);
  let prev = 0, v = 0, mul = 1;
  for (let i = 0; i < bin.length; i++) {
    const b = bin.charCodeAt(i);
    v += (b & 0x7f) * mul;
    if (b & 0x80) { mul *= 128; continue; }
    prev += _unzigzag(v);
    out.push(prev);
    v = 0; mul = 1;
  }
  return out;
}

/**
 * queue -> set. idOf(track) gives the library id (or nothing), refOf(track)
 * the compact object ref for items that have none.
 */
export function encodeQueueSet(queue, { idOf, refOf }) {
  const n = queue.length;
  const ids = new Array(n);
  const extra = [];
  let libraryOrder = true;
  let prevLib = null;
  let count = 0;
  for (let i = 0; i < n; i++) {
    const t = queue[i];
    const id = idOf(t);
    if (!(Number.isInteger(id) && id > 0)) {
      const ref = refOf(t);
      if (ref) extra.push({ pos: i, ref });
      ids[i] = 0;
      continue;
    }
    ids[i] = id;
    count++;
    if (libraryOrder && prevLib && compareLibraryOrder(prevLib, t) > 0) libraryOrder = false;
    prevLib = t;
  }
  const lib = new Int32Array(count);
  for (let i = 0, k = 0; i < n; i++) if (ids[i]) lib[k++] = ids[i];
  if (libraryOrder) {
    const sorted = Int32Array.from(lib).sort();
    let dup = false;
    for (let i = 1; i < sorted.length; i++) if (sorted[i] === sorted[i - 1]) { dup = true; break; }
    if (!dup) return { v: QUEUE_SET_VERSION, order: "library", count, ranges: rangesOf(sorted), extra };
  }
  return { v: QUEUE_SET_VERSION, order: "explicit", count, list: packDeltas(lib), extra };
}

/**
 * set -> items in queue order. byId(id) returns the library track or nothing;
 * stubOf(id) stands in for ids the library does not know (yet). Library order
 * is only meaningful once the library is loaded: `complete` says whether every
 * id resolved, so the caller can rebuild later.
 */
export function decodeQueueSet(set, { byId, stubOf, dropMissing = false }) {
  const ids = set.order === "library" ? idsOfRanges(set.ranges) : unpackDeltas(set.list);
  const items = [];
  let complete = true;
  for (let i = 0; i < ids.length; i++) {
    const t = byId(ids[i]);
    if (t) { items.push(t); continue; }
    complete = false;
    // A track the library no longer has (deleted, hidden, filtered out): with
    // dropMissing the rest still restores in order instead of standing on
    // stubs forever.
    if (!dropMissing) items.push(stubOf(ids[i]));
  }
  // Ids ascend; the library's own order is something only the library knows,
  // so sorting is only meaningful once every id resolved to a real track.
  if (set.order === "library" && (complete || dropMissing)) items.sort(compareLibraryOrder);
  const extras = (set.extra || []).filter((e) => e && e.ref).sort((a, b) => a.pos - b.pos);
  const out = [];
  let k = 0, e = 0;
  const total = items.length + extras.length;
  for (let pos = 0; pos < total; pos++) {
    if (e < extras.length && extras[e].pos <= pos) out.push(extras[e++].ref);
    else if (k < items.length) out.push(items[k++]);
    else if (e < extras.length) out.push(extras[e++].ref);
  }
  return { items: out, complete };
}
