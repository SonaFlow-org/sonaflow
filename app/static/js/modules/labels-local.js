// Folders (labels) kept in the browser, for editions without per-user server data (play).
// labelsFetch() answers the same /api/labels* contract the server does, from IndexedDB,
// so labels.js and library.js keep a single code path; other editions pass straight
// through to the server. Sync seam: a future cloud sync replaces the handlers below,
// never the callers. Track key: server db_id (number) or, here only, a device track id.
// Init: none, the database opens on the first call.

import { fetchWithCsrf, postJsonSmart } from "../utils.js";

const DB_NAME = "sf_labels_v1";
const dlog = (...a) => { if (window.SF_DEBUG_LABELS) console.debug("[labels-local]", ...a); };

// Pro in the browser keeps them here too: its server refuses label writes, and the
// folders made in the player must still be there after signing in.
export const localLabelsOn = () => !!(window.SF_EDITION?.play || window.SF_EDITION?.demo);

export function labelKey(track) {
  if (track?.db_id) return track.db_id;
  if (localLabelsOn() && track?.provider === "device" && track.device_id) return track.device_id;
  return null;
}

// Object keys are strings: numeric db_ids go back to numbers, device ids stay strings.
export function parseLabelKey(raw) {
  const n = Number(raw);
  return Number.isInteger(n) && String(n) === String(raw) ? n : raw;
}

let _db = null;
function openDb() {
  _db ||= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore("labels", { keyPath: "id", autoIncrement: true });
      req.result.createObjectStore("assign", { keyPath: "key" });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => { _db = null; reject(req.error); };
  });
  return _db;
}

const wait = (r) => new Promise((resolve, reject) => {
  r.onsuccess = () => resolve(r.result);
  r.onerror = () => reject(r.error);
});

async function tx(mode, fn) {
  const db = await openDb();
  const t = db.transaction(["labels", "assign"], mode);
  const done = new Promise((resolve, reject) => {
    t.oncomplete = resolve;
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
  const out = await fn(t.objectStore("labels"), t.objectStore("assign"));
  await done;
  return out;
}

const reply = (status, body) => new Response(JSON.stringify(body), {
  status, headers: { "Content-Type": "application/json" },
});
const DUP = { detail: "Folder with this name already exists" };

async function list() {
  const { labels, assign } = await tx("readonly", async (L, A) => ({
    labels: await wait(L.getAll()), assign: await wait(A.getAll()),
  }));
  const counts = new Map();
  for (const row of assign) for (const id of row.labelIds) counts.set(id, (counts.get(id) || 0) + 1);
  labels.sort((a, b) => (a.order ?? a.id) - (b.order ?? b.id) || a.id - b.id);
  return reply(200, labels.map((l) => ({ id: l.id, name: l.name, track_count: counts.get(l.id) || 0 })));
}

async function assignments() {
  const rows = await tx("readonly", (L, A) => wait(A.getAll()));
  const out = {};
  for (const row of rows) if (row.labelIds.length) out[row.key] = row.labelIds;
  return reply(200, out);
}

async function orders() {
  const rows = await tx("readonly", (L) => wait(L.getAll()));
  return reply(200, Object.fromEntries(rows.filter((l) => l.trackOrder?.length).map((l) => [l.id, l.trackOrder])));
}

// The folder holds exactly these tracks, in this order.
async function replaceTracks(id, keys) {
  return tx("readwrite", async (L, A) => {
    const label = await wait(L.get(id));
    if (!label) return reply(404, { detail: "Not found" });
    const missing = new Set(keys.map(String));
    for (const row of await wait(A.getAll())) {
      const has = row.labelIds.includes(id);
      const want = missing.delete(String(row.key));
      if (has === want) continue;
      const labelIds = want ? [...row.labelIds, id] : row.labelIds.filter((x) => x !== id);
      await wait(labelIds.length ? A.put({ ...row, labelIds, updatedAt: Date.now() }) : A.delete(row.key));
    }
    for (const key of missing) await wait(A.put({ key: String(key), labelIds: [id], updatedAt: Date.now() }));
    await wait(L.put({ ...label, trackOrder: keys, updatedAt: Date.now() }));
    return reply(200, { ok: true, total: keys.length });
  });
}

async function create(body) {
  const name = String(body.name || "").trim();
  if (!name) return reply(400, { detail: "Name cannot be empty" });
  return tx("readwrite", async (L) => {
    const all = await wait(L.getAll());
    if (all.some((l) => l.name === name)) return reply(409, DUP);
    const order = all.reduce((m, l) => Math.max(m, l.order ?? l.id), 0) + 1;
    const id = await wait(L.add({ name, order, updatedAt: Date.now() }));
    return reply(200, { id, name, track_count: 0 });
  });
}

async function rename(id, body) {
  const name = String(body.name || "").trim();
  if (!name) return reply(400, { detail: "Name cannot be empty" });
  return tx("readwrite", async (L) => {
    const all = await wait(L.getAll());
    const row = all.find((l) => l.id === id);
    if (!row) return reply(404, { detail: "Not found" });
    if (all.some((l) => l.id !== id && l.name === name)) return reply(409, DUP);
    await wait(L.put({ ...row, name, updatedAt: Date.now() }));
    return reply(200, { id, name });
  });
}

async function remove(id) {
  return tx("readwrite", async (L, A) => {
    await wait(L.delete(id));
    for (const row of await wait(A.getAll())) {
      if (!row.labelIds.includes(id)) continue;
      const labelIds = row.labelIds.filter((x) => x !== id);
      await wait(labelIds.length ? A.put({ ...row, labelIds, updatedAt: Date.now() }) : A.delete(row.key));
    }
    return reply(200, { ok: true });
  });
}

async function reorder(body) {
  const order = Array.isArray(body.order) ? body.order : [];
  return tx("readwrite", async (L) => {
    for (const row of await wait(L.getAll())) {
      const pos = order.indexOf(row.id);
      if (pos !== -1 && row.order !== pos) await wait(L.put({ ...row, order: pos, updatedAt: Date.now() }));
    }
    return reply(200, { ok: true });
  });
}

// Adds or removes one label on a set of tracks; returns how many rows changed.
async function mark(id, keys, adding) {
  return tx("readwrite", async (L, A) => {
    const label = await wait(L.get(id));
    if (!label) return reply(404, { detail: "Not found" });
    const touched = new Set(keys.map(String));
    const order = (label.trackOrder || []).filter((k) => !touched.has(String(k)));
    const ordered = order.length > 0 || !(await wait(A.getAll())).some((row) => row.labelIds.includes(id));
    if (adding && ordered) order.push(...keys);
    await wait(L.put({ ...label, trackOrder: order, updatedAt: Date.now() }));
    let changed = 0;
    for (const raw of keys) {
      const key = String(raw);
      const row = (await wait(A.get(key))) || { key, labelIds: [] };
      const has = row.labelIds.includes(id);
      if (adding === has) continue;
      row.labelIds = adding ? [...row.labelIds, id] : row.labelIds.filter((x) => x !== id);
      row.updatedAt = Date.now();
      await wait(row.labelIds.length ? A.put(row) : A.delete(key));
      changed++;
    }
    return reply(200, adding ? { added: changed } : { removed: changed });
  });
}

const ROUTES = [
  ["GET", /^\/api\/labels$/, () => list()],
  ["GET", /^\/api\/labels\/assignments$/, () => assignments()],
  ["GET", /^\/api\/labels\/orders$/, () => orders()],
  ["PUT", /^\/api\/labels\/(\d+)\/tracks$/, (m, b) => replaceTracks(Number(m[1]), b.download_ids || [])],
  ["POST", /^\/api\/labels$/, (m, b) => create(b)],
  ["POST", /^\/api\/labels\/reorder$/, (m, b) => reorder(b)],
  ["PATCH", /^\/api\/labels\/(\d+)$/, (m, b) => rename(Number(m[1]), b)],
  ["DELETE", /^\/api\/labels\/(\d+)$/, (m) => remove(Number(m[1]))],
  ["POST", /^\/api\/labels\/(\d+)\/tracks$/, (m, b) => mark(Number(m[1]), [b.download_id], true)],
  ["POST", /^\/api\/labels\/(\d+)\/tracks\/batch$/, (m, b) => mark(Number(m[1]), b.download_ids || [], true)],
  ["DELETE", /^\/api\/labels\/(\d+)\/tracks\/batch$/, (m, b) => mark(Number(m[1]), b.download_ids || [], false)],
  ["DELETE", /^\/api\/labels\/(\d+)\/tracks\/(.+)$/, (m) => mark(Number(m[1]), [decodeURIComponent(m[2])], false)],
];

async function handleLocal(url, opts) {
  const method = String(opts.method || "GET").toUpperCase();
  const path = new URL(url, location.origin).pathname;
  for (const [verb, re, run] of ROUTES) {
    const m = verb === method && path.match(re);
    if (!m) continue;
    let body = {};
    if (typeof opts.body === "string" && opts.body) body = JSON.parse(opts.body);
    try {
      const res = await run(m, body);
      dlog(method, path, res.status);
      return res;
    } catch (err) {
      dlog("failed", method, path, err);
      return reply(500, { detail: String(err?.message || err) });
    }
  }
  return reply(404, { detail: "Not found" });
}

export function labelsFetch(url, opts = {}) {
  if (localLabelsOn()) return handleLocal(url, opts);
  return String(opts.method || "GET").toUpperCase() === "GET" ? fetch(url, opts) : fetchWithCsrf(url, opts);
}

export function labelsPostJson(url, body, opts = {}) {
  if (localLabelsOn()) return handleLocal(url, { method: opts.method || "POST", body: JSON.stringify(body) });
  return postJsonSmart(url, body, opts);
}
