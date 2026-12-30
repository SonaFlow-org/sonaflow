// Sends one file to the server in pieces (server side: app/upload_sessions.py).
//
// A proxy in front may cap the size of one request: on 413 the piece gets smaller
// and stays so for the page. After a break the server is asked how much it has,
// and sending goes on from there, also on a later retry of the same File.

import { fetchWithCsrf, getCookie } from "../utils.js";

const PIECE_MAX = 4 * 1024 * 1024;
const PIECE_MIN = 512 * 1024;
const STALL_MS = 60000;
const RETRY_MS = [1000, 2000, 4000, 8000, 15000, 15000];

let _piece = PIECE_MAX;
const _sessions = new WeakMap();

/** reason: network | proxy | read | rights | signin | space | server | bad */
export class UploadError extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}

const REASONS = { 401: "signin", 403: "rights", 507: "space", 400: "bad", 422: "bad" };

function pause(ms, signal) {
  return new Promise((resolve, reject) => {
    const stop = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", stop); resolve(); }, ms);
    signal?.addEventListener("abort", stop, { once: true });
  });
}

async function ask(url, opts) {
  try {
    const res = await fetchWithCsrf(url, opts);
    return { status: res.status, data: await res.json().catch(() => null) };
  } catch {
    return { status: 0, data: null };
  }
}

// XHR: fetch() reports no upload progress. Only silence ends it, never its duration.
function sendPiece(url, blob, onBytes, signal) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    let timer = 0;
    const alive = () => { clearTimeout(timer); timer = setTimeout(() => xhr.abort(), STALL_MS); };
    const stop = () => xhr.abort();
    const end = (status) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
      if (signal?.aborted) { reject(signal.reason); return; }
      let data = null;
      try { data = JSON.parse(xhr.responseText); } catch { /* a proxy answers in HTML */ }
      resolve({ status, data });
    };
    xhr.open("POST", url);
    xhr.setRequestHeader("Content-Type", "application/octet-stream");
    const token = getCookie("sf_csrf");
    if (token) xhr.setRequestHeader("X-CSRF-Token", token);
    xhr.upload.onprogress = (e) => { alive(); onBytes(e.loaded); };
    xhr.onload = () => end(xhr.status);
    xhr.onerror = () => end(0);
    xhr.onabort = () => end(0);
    signal?.addEventListener("abort", stop, { once: true });
    alive();
    xhr.send(blob);
  });
}

async function readable(file, offset) {
  try {
    await file.slice(offset, offset + 1).arrayBuffer();
    return true;
  } catch {
    return false;
  }
}

/**
 * @returns the server's answer for the file: {status: "queued"|"linked"|"skipped", ...}
 * @throws UploadError, or the reason of signal when it was aborted
 */
export async function uploadFile(file, { name = file.name, labelId = null, storeTo = [], onProgress, signal } = {}) {
  if (!file.size) throw new UploadError("bad");
  let sid = _sessions.get(file) || null;
  let offset = 0;
  let inSync = false;
  let tries = 0;

  const again = async (reason) => {
    if (tries >= RETRY_MS.length) throw new UploadError(reason);
    await pause(RETRY_MS[tries++], signal);
  };
  const forget = () => { sid = null; _sessions.delete(file); };

  try {
    for (;;) {
      signal?.throwIfAborted();
      if (!inSync) {
        const r = sid
          ? await ask(`/api/upload/${sid}`)
          : await ask("/api/upload/start", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name, size: file.size, label_id: labelId, store_to: storeTo.join(",") }),
          });
        if (r.status === 404 && sid) { forget(); await again("server"); continue; }
        if (r.status !== 200 || !r.data) {
          if (REASONS[r.status]) throw new UploadError(REASONS[r.status]);
          await again(r.status ? "server" : "network");
          continue;
        }
        if (r.data.result) { forget(); return r.data.result; }
        sid = r.data.id;
        _sessions.set(file, sid);
        if (r.data.offset > offset) tries = 0;
        offset = r.data.offset;
        inSync = true;
        onProgress?.(offset);
      }

      const from = offset;
      const r = await sendPiece(`/api/upload/${sid}?offset=${from}`, file.slice(from, from + _piece),
        (bytes) => onProgress?.(Math.min(from + bytes, file.size)), signal);
      if (r.status === 200 && r.data) {
        if (r.data.result) { forget(); return r.data.result; }
        offset = r.data.offset;
        tries = 0;
        continue;
      }
      if (r.status === 413) {
        if (_piece <= PIECE_MIN) throw new UploadError("proxy");
        _piece = Math.max(PIECE_MIN, _piece / 2);
        continue;
      }
      if (REASONS[r.status]) throw new UploadError(REASONS[r.status]);
      if (!r.status) {
        if (!(await readable(file, from))) throw new UploadError("read");
        // Some proxies cut the connection instead of answering 413.
        _piece = Math.max(PIECE_MIN, _piece / 2);
      }
      inSync = false;
      await again(r.status ? "server" : "network");
    }
  } catch (err) {
    if (signal?.aborted && sid) {
      ask(`/api/upload/${sid}`, { method: "DELETE" });
      _sessions.delete(file);
    }
    throw err;
  }
}
