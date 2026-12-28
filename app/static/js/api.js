import { getCookie, fetchWithCsrf } from "./utils.js";

export function getSearchLimit() {
  return parseInt(localStorage.getItem("sf_search_limit") || "10", 10);
}

// Server-side library dedup flags (two independent toggles). Read straight from
// localStorage so every api.library() call site is deduped without threading the
// flags through. Mirrors getSearchLimit().
export function getDedupFlags() {
  return {
    hash: localStorage.getItem("sf_lib_dedup_hash") === "true",
    meta: localStorage.getItem("sf_lib_dedup_meta") === "true",
  };
}

export const api = {
  providers: () =>
    fetchWithCsrf("/api/providers").then((r) => {
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.json();
    }),

  search: (query) =>
    fetchWithCsrf("/api/search", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query, limit_per_provider: getSearchLimit() }),
    }).then((r) => {
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.json();
    }),

  searchStream: async (query, { onStart, onResult, onDone, providers, refresh } = {}, signal = null) => {
    const resp = await fetchWithCsrf(`/api/search/stream${refresh ? "?refresh=true" : ""}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        query,
        limit_per_provider: getSearchLimit(),
        providers: providers || undefined
      }),
      signal,
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const lines = buf.split("\n");
        buf = lines.pop();
        for (const line of lines) {
          if (!line.trim()) continue;
          try {
            const evt = JSON.parse(line);
            if (evt.type === "start") onStart?.(evt);
            else if (evt.type === "result") onResult?.(evt);
            else if (evt.type === "done") onDone?.(evt);
          } catch (e) {
            console.warn("[searchStream] parse error:", e, line);
          }
        }
      }
    } finally {
      reader.releaseLock();
    }
  },

  searchMore: (query, provider, limit) =>
    fetchWithCsrf("/api/search", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query, limit_per_provider: limit, providers: [provider] }),
    }).then((r) => {
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.json();
    }),

  download: (provider, source_id, fmt, options = {}) => {
    const params = new URLSearchParams({ provider, source_id, format: fmt });
    if (options.save_to_disk !== undefined) params.append("save_to_disk", options.save_to_disk);
    if (options.store_to?.length) params.append("store_to", options.store_to.join(","));
    return fetchWithCsrf(`/api/download?${params}`, { method: "POST" }).then((r) => {
      if (!r.ok) return r.json().then((j) => { throw new Error(j.detail || `HTTP ${r.status}`); });
      return r.json();
    });
  },

  library: (fmt = null, { limit, signal } = {}) => {
    const p = new URLSearchParams();
    if (fmt) p.set("format", fmt);
    if (limit) p.set("limit", String(limit));
    const { hash: dedupHash, meta: dedupMeta } = getDedupFlags();
    if (dedupHash) p.set("dedup_hash", "true");
    if (dedupMeta) p.set("dedup_meta", "true");
    const q = p.toString() ? `?${p}` : "";
    const _t0 = performance.now();
    return fetchWithCsrf(`/api/library${q}`, { signal }).then(async (r) => {
      const _tFetch = performance.now() - _t0;
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const data = await r.json();
      console.log(`[LibPerf] api.library limit=${limit ?? "all"} fetch=${_tFetch.toFixed(0)}ms json=${(performance.now() - _t0 - _tFetch).toFixed(0)}ms tracks=${data.length}`);
      return data;
    });
  },

  /**
   * Stream the whole library as NDJSON: `onHeader(header)` once, then
   * `onBatch(rows)` per BATCH rows (awaited, so the caller can persist as it
   * goes), resolves `{ count, header }`. Nothing is buffered as one string.
   */
  libraryStream: async (fmt = null, { signal, onHeader, onBatch, batchSize = 2000 } = {}) => {
    const p = new URLSearchParams();
    if (fmt) p.set("format", fmt);
    const { hash: dedupHash, meta: dedupMeta } = getDedupFlags();
    if (dedupHash) p.set("dedup_hash", "true");
    if (dedupMeta) p.set("dedup_meta", "true");
    const q = p.toString() ? `?${p}` : "";
    const _t0 = performance.now();
    const r = await fetchWithCsrf(`/api/library/stream${q}`, { signal });
    if (!r.ok || !r.body) throw new Error(`HTTP ${r.status}`);
    const reader = r.body.getReader();
    const decoder = new TextDecoder();
    let header = null;
    let count = 0;
    let done = false;
    let tail = "";
    let batch = [];
    const take = async (line) => {
      if (!line) return;
      const obj = JSON.parse(line);
      if (obj.header && !header) { header = obj.header; await onHeader?.(header); return; }
      if (obj.done !== undefined) { done = true; return; }
      if (obj.error) throw new Error(obj.error);
      batch.push(obj);
      count++;
      if (batch.length >= batchSize) { const rows = batch; batch = []; await onBatch?.(rows); }
    };
    for (;;) {
      const { value, done: eof } = await reader.read();
      if (eof) break;
      tail += decoder.decode(value, { stream: true });
      let nl;
      while ((nl = tail.indexOf("\n")) >= 0) {
        const line = tail.slice(0, nl);
        tail = tail.slice(nl + 1);
        await take(line);
      }
    }
    tail += decoder.decode();
    for (const line of tail.split("\n")) await take(line);
    if (batch.length) await onBatch?.(batch);
    if (!done) throw new Error("library stream ended early");
    console.log(`[LibPerf] api.libraryStream ${(performance.now() - _t0).toFixed(0)}ms tracks=${count}`);
    return { count, header };
  },

  libraryVersion: ({ signal } = {}) => {
    const _t0 = performance.now();
    return fetchWithCsrf("/api/library/version", { signal }).then(async (r) => {
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const data = await r.json();
      console.log(`[LibPerf] api.libraryVersion ${(performance.now() - _t0).toFixed(0)}ms`);
      return data;
    });
  },

  libraryDelta: (deltaReq) => {
    const _t0 = performance.now();
    return fetchWithCsrf("/api/library/delta", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      // The server diffs its deduped set only when told which dedup the base used.
      body: JSON.stringify({ ...(deltaReq ?? {}), dedup_hash: getDedupFlags().hash, dedup_meta: getDedupFlags().meta }),
    }).then(async (r) => {
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const data = await r.json();
      console.log(`[LibPerf] api.libraryDelta ${(performance.now() - _t0).toFixed(0)}ms full_sync=${!!data.full_sync_required} new=${data.new_tracks?.length ?? 0}`);
      return data;
    });
  },

  libHide: (rel_path, library_root_id = null) => {
    let url = `/api/library/hide?path=${encodeURIComponent(rel_path)}`;
    if (library_root_id != null) url += `&library_root_id=${library_root_id}`;
    return fetchWithCsrf(url, { method: "POST" }).then((r) => {
      if (!r.ok) return r.json().then((j) => { throw new Error(j.detail || j.message || `HTTP ${r.status}`); });
      return r.json();
    });
  },

  libTrackOwners: (rel_path) =>
    fetch(`/api/library/track-owners?path=${encodeURIComponent(rel_path)}`)
      .then((r) => (r.ok ? r.json() : { owners: [] }))
      .then((d) => d.owners || []),

  libDelete: (rel_path, force = false, library_root_id = null) => {
    let url = `/api/library?path=${encodeURIComponent(rel_path)}`;
    if (force) url += "&force=true";
    if (library_root_id != null) url += `&library_root_id=${library_root_id}`;
    return fetchWithCsrf(url, { method: "DELETE" }).then((r) => {
      if (r.status === 409) return r.json().then((j) => {
        throw Object.assign(new Error(j.message || `HTTP 409`), { status: 409, users: j.users });
      });
      if (!r.ok) return r.json().then((j) => { throw new Error(j.detail || j.message || `HTTP ${r.status}`); });
      return r.json();
    });
  },

  libClear: () =>
    fetchWithCsrf("/api/library/clear", { method: "POST" }).then((r) => {
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.json();
    }),

  libraryRoots: ({ cacheFirst = false } = {}) => {
    const _t0 = performance.now();
    const opts = cacheFirst ? { headers: { "X-SF-Cache-First": "1" } } : {};
    return fetchWithCsrf("/api/library/roots", opts).then(async (r) => {
      const _tFetch = performance.now() - _t0;
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const _tBeforeJson = performance.now();
      const data = await r.json();
      const _tJson = performance.now() - _tBeforeJson;
      console.log(`[LibPerf] api.libraryRoots fetch=${_tFetch.toFixed(0)}ms json=${_tJson.toFixed(0)}ms count=${data.length}`);
      return data;
    });
  },

  libraryCoversStatus: () =>
    fetchWithCsrf("/api/library/roots/covers/status").then((r) => {
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.json();
    }),

  libraryCoversWarm: () =>
    fetchWithCsrf("/api/library/roots/covers/warm", { method: "POST" }).then((r) => {
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.json();
    }),

  browseLibraryPath: (path = "") =>
    fetch(`/api/library/browse?path=${encodeURIComponent(path)}`).then((r) => {
      if (!r.ok) return r.json().then((j) => { throw new Error(j.detail || `HTTP ${r.status}`); }, () => { throw new Error(`HTTP ${r.status}`); });
      return r.json();
    }),

  addLibraryRoot: (path, name = "", scan = true) =>
    fetchWithCsrf(`/api/library/roots?scan=${scan}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path, name }),
    }).then((r) => {
      if (!r.ok) return r.json().then((j) => { throw new Error(j.detail || `HTTP ${r.status}`); });
      return r.json();
    }),

  scanLibraryRoot: (rootId) =>
    fetchWithCsrf(`/api/library/roots/${encodeURIComponent(rootId)}/scan`, { method: "POST" }).then((r) => {
      if (!r.ok) return r.json().then((j) => { throw new Error(j.detail || `HTTP ${r.status}`); });
      return r.json();
    }),

  scanLibraryRootStream: async (rootId, { onStart, onProgress, onDone, onError } = {}) => {
    const resp = await fetchWithCsrf(`/api/library/roots/${encodeURIComponent(rootId)}/scan?stream=true`, {
      method: "POST",
      // Long-lived progress stream (thousands of files) — disable the default
      // 20s fetch timeout, which aborted the scan mid-way ("BodyStreamBuffer
      // was aborted").
      timeoutMs: 0,
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const lines = buf.split("\n");
        buf = lines.pop();
        for (const line of lines) {
          if (!line.trim()) continue;
          try {
            const evt = JSON.parse(line);
            if (evt.type === "start") onStart?.(evt);
            else if (evt.type === "progress") onProgress?.(evt);
            else if (evt.type === "done") onDone?.(evt);
            else if (evt.type === "error") onError?.(evt);
          } catch (e) {
            console.warn("[scanStream] parse error:", e, line);
          }
        }
      }
    } finally {
      reader.releaseLock();
    }
  },

  coversStats: (rootId) =>
    fetchWithCsrf(`/api/covers/stats?root_id=${encodeURIComponent(rootId)}`).then((r) => {
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.json();
    }),

  coversPreview: (rootId, perStyle = 2) =>
    fetchWithCsrf("/api/covers/preview", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ root_id: rootId, per_style: perStyle }),
    }).then((r) => {
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.json();
    }),

  coversGenerate: (rootId, style = "random", mode = "incremental") =>
    fetchWithCsrf("/api/covers/generate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ root_id: rootId, style, mode }),
    }).then((r) => {
      if (!r.ok) return r.json().then((j) => { throw new Error(j.detail || `HTTP ${r.status}`); });
      return r.json();
    }),

  coversGenerateStatus: (rootId) =>
    fetchWithCsrf(`/api/covers/generate/status?root_id=${encodeURIComponent(rootId)}`).then((r) => {
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.json();
    }),

  wavesGenerate: (rootId) =>
    fetchWithCsrf("/api/waveform/generate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ root_id: rootId }),
    }).then((r) => {
      if (!r.ok) return r.json().then((j) => { throw new Error(j.detail || `HTTP ${r.status}`); });
      return r.json();
    }),

  wavesStatus: (rootId) =>
    fetchWithCsrf(`/api/waveform/generate/status?root_id=${encodeURIComponent(rootId)}`).then((r) => {
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.json();
    }),

  wavesStop: (rootId) =>
    fetchWithCsrf(`/api/waveform/generate/stop?root_id=${encodeURIComponent(rootId)}`, { method: "POST" })
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
      }),

  coversGenerateStop: (rootId) =>
    fetchWithCsrf(`/api/covers/generate/stop?root_id=${encodeURIComponent(rootId)}`, { method: "POST" })
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
      }),




  deleteLibraryRoot: (rootId) =>
    fetchWithCsrf(`/api/library/roots/${encodeURIComponent(rootId)}`, { method: "DELETE" }).then((r) => {
      if (!r.ok) return r.json().then((j) => { throw new Error(j.detail || `HTTP ${r.status}`); });
      return r.json();
    }),

  updateLibraryRoot: (rootId, data) =>
    fetchWithCsrf(`/api/library/roots/${encodeURIComponent(rootId)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(data),
    }).then((r) => {
      if (!r.ok) return r.json().then((j) => { throw new Error(j.detail || `HTTP ${r.status}`); });
      return r.json();
    }),

  // Charts
  chartSources: (country = "WW") =>
    fetchWithCsrf(`/api/charts/sources?country=${encodeURIComponent(country)}`).then((r) => {
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.json();
    }),

  chartCountries: (source) => {
    const q = source ? `?source=${encodeURIComponent(source)}` : "";
    return fetchWithCsrf(`/api/charts/countries${q}`).then((r) => {
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.json();
    });
  },

  chartTracks: (source, country = "WW", limit = 100, force = false) =>
    fetchWithCsrf(`/api/charts?source=${encodeURIComponent(source)}&country=${encodeURIComponent(country)}&limit=${limit}${force ? "&force=1" : ""}`)
      .then(r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); }),

  userStorage: () =>
    fetchWithCsrf("/api/user/storage", { method: "GET" }).then((r) => {
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.json();
    }),

  saveUserStorage: (data) =>
    fetchWithCsrf("/api/user/storage", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ data }),
    }).then((r) => {
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.json();
    }),
};
