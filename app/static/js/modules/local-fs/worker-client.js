// Talks to local-fs/worker.js. Jobs go to the worker a few at a time: the worker
// interleaves everything it is given, so a burst of N paints finishes all at
// once at the very end, and a timeout counted from the call would kill them all.
//
// If the worker cannot start (module workers unavailable, vendored reader
// missing), every call falls back to the main thread — slower, never broken.
// A worker that timed out is given another chance after a pause.

import { dlog, dwarn } from "./debug.js";

const WORKER_URL = "/static/js/modules/local-fs/worker.js";
// Counted from the moment a job is handed to the worker, not from the call: a
// job waiting its turn is not a slow worker.
const JOB_TIMEOUT_MS = 4000;
const IDLE_SHUTDOWN_MS = 60000;
const MAX_TIMEOUTS = 3;
const MAX_INFLIGHT = 3;
const RETRY_AFTER_MS = 60000;

let _worker = null;
let _broken = false;
let _brokenAt = 0;
let _nextId = 1;
let _idleTimer = 0;
let _timeouts = 0;
let _active = 0;
const _pending = new Map();
const _waiting = [];

function markBroken() {
  _broken = true;
  _brokenAt = Date.now();
}

function usable() {
  if (_broken && Date.now() - _brokenAt > RETRY_AFTER_MS) {
    _broken = false;
    _timeouts = 0;
    dlog("worker given another chance");
  }
  return !_broken;
}

function shutdownLater() {
  clearTimeout(_idleTimer);
  _idleTimer = setTimeout(() => {
    if (_pending.size || _waiting.length || !_worker) return;
    try { _worker.terminate(); } catch {}
    _worker = null;
    dlog("worker idle, terminated");
  }, IDLE_SHUTDOWN_MS);
}

function release(job) {
  if (job.released) return;
  job.released = true;
  clearTimeout(job.timer);
  _active = Math.max(0, _active - 1);
  pump();
}

function ensureWorker() {
  if (!usable()) return null;
  if (_worker) return _worker;
  try {
    _worker = new Worker(WORKER_URL, { type: "module" });
    _worker.onmessage = (event) => {
      const { id, ok, result, error } = event.data || {};
      const job = _pending.get(id);
      if (!job) return;
      _pending.delete(id);
      _timeouts = 0;
      if (ok) job.resolve(result);
      else job.reject(new Error(error || "worker failed"));
      release(job);
      shutdownLater();
    };
    // A worker that dies takes its jobs with it: reject them so callers fall
    // back instead of hanging on a promise nobody will ever settle.
    _worker.onerror = (err) => {
      dwarn("worker error, falling back to the main thread", err?.message || err);
      markBroken();
      const jobs = [..._pending.values()];
      _pending.clear();
      for (const job of jobs) {
        job.reject(new Error("worker unavailable"));
        release(job);
      }
      try { _worker.terminate(); } catch {}
      _worker = null;
    };
    dlog("worker started");
    return _worker;
  } catch (err) {
    dwarn("worker unavailable", err);
    markBroken();
    return null;
  }
}

export function workerAvailable() {
  return usable() && typeof Worker === "function";
}

// Started as soon as the tab opens, so the first scanned file does not pay for
// fetching the worker module.
export function warmWorker() {
  ensureWorker();
}

function start(job) {
  const worker = ensureWorker();
  if (!worker) {
    job.reject(new Error("worker unavailable"));
    release(job);
    return;
  }
  job.timer = setTimeout(() => {
    _pending.delete(job.id);
    _timeouts += 1;
    dwarn("worker timeout", job.kind, "inflight", _active);
    if (_timeouts >= MAX_TIMEOUTS) {
      dwarn("worker kept timing out, main thread for a while");
      markBroken();
      const jobs = [..._pending.values()];
      _pending.clear();
      for (const other of jobs) {
        other.reject(new Error("worker unavailable"));
        release(other);
      }
      try { _worker?.terminate(); } catch {}
      _worker = null;
    }
    job.reject(new Error(`worker timeout: ${job.kind}`));
    release(job);
  }, JOB_TIMEOUT_MS);
  _pending.set(job.id, job);
  try {
    worker.postMessage({ id: job.id, kind: job.kind, ...job.payload });
  } catch (err) {
    _pending.delete(job.id);
    job.reject(err);
    release(job);
  }
}

function pump() {
  while (_active < MAX_INFLIGHT && _waiting.length) {
    _active += 1;
    start(_waiting.shift());
  }
}

export function callWorker(kind, payload) {
  if (!ensureWorker()) return Promise.reject(new Error("worker unavailable"));
  return new Promise((resolve, reject) => {
    _waiting.push({ id: _nextId++, kind, payload, resolve, reject, timer: 0, released: false });
    pump();
  });
}
