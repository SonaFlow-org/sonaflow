// MSE-based video playback for strategy-resolved sources.
// Fragmented MP4: parses sidx (index_range) to map time -> byte offset for
// precise seeks. Falls back to byte-ratio estimate when sidx is unavailable.

const TARGET_BUFFER_AHEAD_SEC = 30;
const CHUNK_BYTES = 5 * 1024 * 1024;
const POLL_INTERVAL_MS = 1000;

let _session = null;

function _isFiniteNum(x) {
  return Number.isFinite(x) && !Number.isNaN(x);
}

export function isMseSupported(manifest) {
  if (typeof window === "undefined" || typeof window.MediaSource === "undefined") return false;
  if (!manifest?.video?.mime_type || !manifest?.audio?.mime_type) return false;
  try {
    return MediaSource.isTypeSupported(manifest.video.mime_type)
        && MediaSource.isTypeSupported(manifest.audio.mime_type);
  } catch {
    return false;
  }
}

function _readBoxHeader(view, offset) {
  if (offset + 8 > view.byteLength) return null;
  const size = view.getUint32(offset);
  const type = String.fromCharCode(
    view.getUint8(offset + 4),
    view.getUint8(offset + 5),
    view.getUint8(offset + 6),
    view.getUint8(offset + 7),
  );
  return { size, type, headerSize: 8 };
}

// Parse a fragmented-MP4 sidx (Segment Index Box) into a list of fragments
// with absolute byte offsets and time ranges. Returns null on failure.
function parseSidx(buffer, indexRangeStart, indexRangeEnd) {
  const view = new DataView(buffer);
  let pos = 0;
  let sidxStart = -1;
  let sidxSize = 0;
  while (pos + 8 <= view.byteLength) {
    const header = _readBoxHeader(view, pos);
    if (!header) break;
    if (header.type === "sidx") {
      sidxStart = pos;
      sidxSize = header.size;
      break;
    }
    if (header.size <= 0) break;
    pos += header.size;
  }
  if (sidxStart < 0) return null;
  let p = sidxStart + 8;
  const version = view.getUint8(p);
  p += 4; // version + flags
  p += 4; // reference_ID
  const timescale = view.getUint32(p);
  p += 4;
  if (version === 0) {
    p += 4; // earliest_presentation_time u32
    p += 4; // first_offset u32
  } else {
    p += 8; // u64
    p += 8; // u64
  }
  p += 2; // reserved
  const refCount = view.getUint16(p);
  p += 2;

  // first fragment offset = absolute file offset right after the sidx box
  let cumulativeBytes = indexRangeStart + (sidxStart + sidxSize);
  let cumulativeTimeUnits = 0;
  const fragments = new Array(refCount);
  for (let i = 0; i < refCount; i += 1) {
    if (p + 12 > view.byteLength) return null;
    const sizeWord = view.getUint32(p);
    const referencedSize = sizeWord & 0x7fffffff;
    p += 4;
    const subDur = view.getUint32(p);
    p += 4;
    p += 4; // SAP info ignored
    fragments[i] = {
      offset: cumulativeBytes,
      size: referencedSize,
      timeSec: cumulativeTimeUnits / timescale,
      durSec: subDur / timescale,
    };
    cumulativeBytes += referencedSize;
    cumulativeTimeUnits += subDur;
  }
  return { timescale, fragments };
}

// Scan an ArrayBuffer for the first valid 'moof' box.
// Used when sidx is unavailable and byte-ratio seek may land mid-fragment.
function _findMoofOffset(buf) {
  const view = new DataView(buf);
  const len  = view.byteLength;
  for (let i = 0; i <= len - 16; i++) {
    if (view.getUint8(i + 4) === 0x6d &&
        view.getUint8(i + 5) === 0x6f &&
        view.getUint8(i + 6) === 0x6f &&
        view.getUint8(i + 7) === 0x66) {
      if (view.getUint8(i + 12) === 0x6d &&
          view.getUint8(i + 13) === 0x66 &&
          view.getUint8(i + 14) === 0x68 &&
          view.getUint8(i + 15) === 0x64) {
        return i;
      }
    }
  }
  return -1;
}

function findFragmentForTime(sidx, timeSec) {
  if (!sidx || !sidx.fragments?.length) return null;
  for (let i = 0; i < sidx.fragments.length; i += 1) {
    const frag = sidx.fragments[i];
    if (timeSec < frag.timeSec + frag.durSec) return frag;
  }
  return sidx.fragments[sidx.fragments.length - 1];
}

class StreamTrack {
  constructor(meta, mediaSource, video, signal) {
    this.meta = meta;
    this.totalSize = Number(meta.size) || 0;
    this.mimeType = meta.mime_type;
    this.url = meta.url;
    this.video = video;
    this.signal = signal;
    this.mediaSource = mediaSource;
    this.sourceBuffer = null;
    this.cursor = 0;
    this.queue = [];
    this.appending = false;
    this.fetchAbort = null;
    this.fetchInFlight = false;
    this.eos = false;
    this.failed = false;
    this.initialized = false;
    this.sidx = null;
    this.initBuf = null;
    this._seekScan = false;
    this._recoveringQuota = false;
    this.onError = () => {};
  }

  attach() {
    this.sourceBuffer = this.mediaSource.addSourceBuffer(this.mimeType);
    this.sourceBuffer.mode = "segments";
    this.sourceBuffer.addEventListener("updateend", () => this._processQueue().catch(() => {}));
    this.sourceBuffer.addEventListener("error", (e) => {
      if (this._recoveringQuota) {
        console.warn(`[MSE] Ignoring asynchronous SourceBuffer error event during QuotaExceededError recovery (track=${this.mimeType.split(";")[0]})`);
        return;
      }
      this.failed = true;
      this.onError(new Error(`SourceBuffer error: ${e?.type || "unknown"}`));
    });
  }

  async initialize() {
    const initRange = this.meta.init_range;
    const indexRange = this.meta.index_range;
    let initBuf = null;
    let indexBuf = null;
    try {
      if (initRange) {
        initBuf = await this._fetchRange(initRange.start, initRange.end);
      }
      if (indexRange) {
        indexBuf = await this._fetchRange(indexRange.start, indexRange.end);
      }
    } catch (err) {
      // Fall back to sequential fetch from byte 0 if range probing fails.
      console.warn("MSE: init/index probe failed, falling back to sequential:", err);
    }
    if (initBuf) {
      this.initBuf = initBuf;
      await this._appendBufferAndWait(initBuf);
    }
    if (indexBuf) {
      try {
        this.sidx = parseSidx(indexBuf, indexRange.start, indexRange.end);
      } catch (err) {
        console.warn("MSE: sidx parse failed:", err);
      }
      // sidx is metadata for our seek logic; do NOT append to SourceBuffer —
      // appending a non-media box mid-stream breaks Chrome's chunk demuxer.
    }

    if (initRange || indexRange) {
      const last = indexRange?.end ?? initRange?.end ?? -1;
      this.cursor = last + 1;
    } else {
      this.cursor = 0;
    }
    // The extractor no longer reports index_range, so the manifest rarely carries a
    // sidx. Such fMP4 still embeds a global sidx right after moov — probe the
    // stream head for it, otherwise seeks degrade to an imprecise byte-ratio.
    // Fire-and-forget so playback start is not blocked; sidx lands well before
    // the user seeks. A seek racing the probe simply uses byte-ratio that once.
    if (!this.sidx) {
      this._probeSidxFromStream().catch(() => {});
    }
    this.initialized = true;
  }

  // Read the file head from byte 0, walk the top-level boxes and parse the
  // first 'sidx'. Refetches a larger window if moov/sidx is truncated.
  async _probeSidxFromStream() {
    let probe = 256 * 1024;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      let buf;
      try {
        buf = await this._fetchRange(0, probe - 1);
      } catch {
        return;
      }
      if (!buf) return;
      const view = new DataView(buf);
      let pos = 0;
      let need = 0;
      while (pos + 8 <= view.byteLength) {
        const header = _readBoxHeader(view, pos);
        if (!header || header.size <= 0) return;
        if (header.type === "sidx") {
          let sidxBuf = buf;
          let rangeStart = 0;
          if (pos + header.size > buf.byteLength) {
            try {
              sidxBuf = await this._fetchRange(pos, pos + header.size - 1);
            } catch {
              return;
            }
            if (!sidxBuf) return;
            rangeStart = pos;
          }
          try {
            this.sidx = parseSidx(sidxBuf, rangeStart, rangeStart + sidxBuf.byteLength - 1);
            if (this.sidx?.fragments?.length) {
              console.debug(`[MSE sidx] ${this.mimeType.split(";")[0]} probed ${this.sidx.fragments.length} fragments from stream head`);
            }
          } catch (err) {
            console.warn("MSE: sidx stream-probe parse failed:", err);
          }
          return;
        }
        if (pos + header.size > view.byteLength) {
          need = pos + header.size;
          break;
        }
        pos += header.size;
      }
      if (need > 0 && need <= 8 * 1024 * 1024) {
        probe = need + 64 * 1024;
        continue;
      }
      return;
    }
  }

  async _fetchRange(start, end) {
    const ac = new AbortController();
    const onAbort = () => ac.abort();
    this.signal.addEventListener("abort", onAbort, { once: true });
    try {
      const resp = await fetch(this.url, {
        headers: { Range: `bytes=${start}-${end}` },
        signal: ac.signal,
      });
      if (!resp.ok && resp.status !== 206 && resp.status !== 200) {
        throw new Error(`HTTP ${resp.status}`);
      }
      return await resp.arrayBuffer();
    } finally {
      this.signal.removeEventListener("abort", onAbort);
    }
  }

  _appendBufferAndWait(buf) {
    return new Promise((resolve, reject) => {
      if (!this.sourceBuffer || this.signal.aborted) {
        resolve();
        return;
      }
      const onEnd = () => {
        this.sourceBuffer.removeEventListener("updateend", onEnd);
        this.sourceBuffer.removeEventListener("error", onErr);
        resolve();
      };
      const onErr = () => {
        this.sourceBuffer.removeEventListener("updateend", onEnd);
        this.sourceBuffer.removeEventListener("error", onErr);
        reject(new Error("SourceBuffer append error"));
      };
      this.sourceBuffer.addEventListener("updateend", onEnd);
      this.sourceBuffer.addEventListener("error", onErr);
      try {
        this.sourceBuffer.appendBuffer(buf);
      } catch (err) {
        this.sourceBuffer.removeEventListener("updateend", onEnd);
        this.sourceBuffer.removeEventListener("error", onErr);
        reject(err);
      }
    });
  }

  _drain() {
    this.appending = false;
    if (this.signal.aborted) return;
    if (this.queue.length === 0) {
      if (this._readyResolve) {
        // no-op
      }
    } else {
      this._processQueue().catch(() => {});
    }
  }

  async _processQueue() {
    if (this._processingQueue || this.signal.aborted) return;
    this._processingQueue = true;
    try {
      while (this.queue.length > 0 && !this.signal.aborted && !this.failed) {
        if (!this.sourceBuffer) break;
        if (this.sourceBuffer.updating) {
          await new Promise((resolve) => {
            const onEnd = () => {
              this.sourceBuffer.removeEventListener("updateend", onEnd);
              resolve();
            };
            this.sourceBuffer.addEventListener("updateend", onEnd);
          });
          continue;
        }

        const chunk = this.queue[0];
        this.appending = true;
        
        let appended = false;
        const maxRetries = 3;
        for (let attempt = 0; attempt < maxRetries; attempt++) {
          try {
            this.sourceBuffer.appendBuffer(chunk);
            await new Promise((resolve, reject) => {
              const onEnd = () => {
                this.sourceBuffer.removeEventListener("updateend", onEnd);
                this.sourceBuffer.removeEventListener("error", onErr);
                resolve();
              };
              const onErr = () => {
                this.sourceBuffer.removeEventListener("updateend", onEnd);
                this.sourceBuffer.removeEventListener("error", onErr);
                reject(new Error("Append error"));
              };
              this.sourceBuffer.addEventListener("updateend", onEnd);
              this.sourceBuffer.addEventListener("error", onErr);
            });
            appended = true;
            this._recoveringQuota = false;
            break;
          } catch (err) {
            try { this.sourceBuffer.abort(); } catch {}
            if (err.name === "QuotaExceededError" && attempt < maxRetries - 1) {
              const t = Number(this.video.currentTime) || 0;
              console.warn(`[MSE] QuotaExceededError during append (track=${this.mimeType.split(";")[0]}). Evicting old buffer ranges (currentTime=${t.toFixed(1)}s)...`);
              this._recoveringQuota = true;
              const evicted = await this.evictBuffer(t);
              if (!evicted) {
                this._recoveringQuota = false;
                throw err;
              }
            } else {
              this._recoveringQuota = false;
              throw err;
            }
          }
        }

        this.appending = false;
        if (appended) {
          this.queue.shift();
        }
      }
    } catch (err) {
      this.appending = false;
      if (this.signal.aborted || this.queue.length === 0) return;
      this.failed = true;
      this.onError(err);
    } finally {
      this._processingQueue = false;
      this._drain();
    }
  }

  async evictBuffer(currentTime) {
    if (!this.sourceBuffer) return false;
    const buf = this.sourceBuffer.buffered;
    if (buf.length === 0) return false;

    const evictBackLimit = currentTime - 10;
    let evictedAny = false;
    
    const toRemove = [];
    for (let i = 0; i < buf.length; i++) {
      const start = buf.start(i);
      const end = buf.end(i);
      if (start < evictBackLimit) {
        const removeEnd = Math.min(evictBackLimit, end);
        if (removeEnd > start) {
          toRemove.push({ start, end: removeEnd });
        }
      }
    }

    for (const range of toRemove) {
      try {
        this.sourceBuffer.remove(range.start, range.end);
        await new Promise((resolve) => {
          const onEnd = () => {
            this.sourceBuffer.removeEventListener("updateend", onEnd);
            resolve();
          };
          this.sourceBuffer.addEventListener("updateend", onEnd);
        });
        evictedAny = true;
      } catch (err) {
        console.warn("MSE: eviction of back range failed:", err);
      }
    }

    if (evictedAny) return true;

    const evictForwardLimit = currentTime + 45;
    const toRemoveForward = [];
    for (let i = 0; i < buf.length; i++) {
      const start = buf.start(i);
      const end = buf.end(i);
      if (end > evictForwardLimit) {
        const removeStart = Math.max(evictForwardLimit, start);
        if (end > removeStart) {
          toRemoveForward.push({ start: removeStart, end });
        }
      }
    }

    for (const range of toRemoveForward) {
      try {
        this.sourceBuffer.remove(range.start, range.end);
        await new Promise((resolve) => {
          const onEnd = () => {
            this.sourceBuffer.removeEventListener("updateend", onEnd);
            resolve();
          };
          this.sourceBuffer.addEventListener("updateend", onEnd);
        });
        evictedAny = true;
      } catch (err) {
        console.warn("MSE: eviction of forward range failed:", err);
      }
    }

    return evictedAny;
  }

  enqueue(chunk) {
    if (!chunk || chunk.byteLength === 0) return;
    this.queue.push(chunk);
    this._processQueue().catch(() => {});
  }

  bufferedAhead(time) {
    if (!this.sourceBuffer) return 0;
    const buf = this.sourceBuffer.buffered;
    let best = 0;
    for (let i = 0; i < buf.length; i += 1) {
      const start = buf.start(i);
      const end = buf.end(i);
      if (time >= start - 0.25 && time <= end + 0.25) {
        best = Math.max(best, end - time);
      }
    }
    return best;
  }

  bufferedCovers(time) {
    if (!this.sourceBuffer) return false;
    const buf = this.sourceBuffer.buffered;
    for (let i = 0; i < buf.length; i += 1) {
      if (time >= buf.start(i) - 0.25 && time <= buf.end(i) + 0.25) return true;
    }
    return false;
  }

  cancelFetch() {
    if (this.fetchAbort) {
      try { this.fetchAbort.abort(); } catch {}
      this.fetchAbort = null;
    }
    this.fetchInFlight = false;
  }

  async clearBufferedExcludingInit() {
    this.queue.length = 0;
    this.cancelFetch();
    if (!this.sourceBuffer) return;
    try {
      this.sourceBuffer.abort();
    } catch {}
    if (this.signal.aborted) return;
    const buf = this.sourceBuffer.buffered;
    if (buf.length > 0) {
      const start = buf.start(0);
      const end = buf.end(buf.length - 1);
      if (end > start) {
        try {
          this.sourceBuffer.remove(start, end);
          await new Promise((resolve) => {
            const onEnd = () => {
              this.sourceBuffer.removeEventListener("updateend", onEnd);
              resolve();
            };
            this.sourceBuffer.addEventListener("updateend", onEnd);
          });
        } catch {}
      }
    }
    if (this.initBuf) {
      try {
        await this._appendBufferAndWait(this.initBuf);
      } catch (err) {
        console.warn("MSE: failed to re-append init segment:", err);
      }
    }
  }

  async fetchNext() {
    if (this.failed || this.signal.aborted) return false;
    if (this.fetchInFlight) return false;
    if (this.totalSize > 0 && this.cursor >= this.totalSize) {
      this.eos = true;
      if (!this.appending && !this.sourceBuffer?.updating) this._tryEndOfStream();
      return false;
    }
    const start = this.cursor;
    const tentativeEnd = this.totalSize > 0
      ? Math.min(this.totalSize - 1, start + CHUNK_BYTES - 1)
      : start + CHUNK_BYTES - 1;
    const ac = new AbortController();
    this.fetchAbort = ac;
    this.fetchInFlight = true;
    try {
      const resp = await fetch(this.url, {
        headers: { Range: `bytes=${start}-${tentativeEnd}` },
        signal: ac.signal,
      });
      console.debug(`[MSE fetch] ${this.mimeType.split(";")[0]} req=bytes=${start}-${tentativeEnd} → HTTP ${resp.status} Content-Range:${resp.headers.get("content-range")} Content-Length:${resp.headers.get("content-length")}`);
      if (!resp.ok && resp.status !== 206 && resp.status !== 200) {
        throw new Error(`Range fetch HTTP ${resp.status}`);
      }
      const buf = await resp.arrayBuffer();
      const received = buf.byteLength;
      if (received === 0) {
        this.eos = true;
        return false;
      }
      if (this._seekScan) {
        this._seekScan = false;
        const moofOff = _findMoofOffset(buf);
        if (moofOff > 0) {
          this.cursor = start + moofOff;
          console.debug(`[MSE moof-scan] found moof at +${moofOff} bytes (abs=${this.cursor}), aligning cursor`);
          return true;
        } else if (moofOff === -1) {
          this.cursor = start + received;
          console.debug(`[MSE moof-scan] no moof in chunk, advancing cursor to ${this.cursor}`);
          this._seekScan = true;
          return true;
        }
      }
      this.cursor = start + received;
      if (this.totalSize > 0 && this.cursor >= this.totalSize) {
        this.eos = true;
      }
      this.enqueue(buf);
      return true;
    } catch (err) {
      if (ac.signal.aborted || this.signal.aborted) return false;
      this.failed = true;
      this.onError(err);
      return false;
    } finally {
      this.fetchInFlight = false;
      if (this.fetchAbort === ac) this.fetchAbort = null;
    }
  }

  setCursorForTime(timeSec, durationSec) {
    const frag = findFragmentForTime(this.sidx, timeSec);
    if (frag) {
      this.cursor = frag.offset;
      this.eos = false;
      this._seekScan = false;
      console.debug(`[MSE seek] ${this.mimeType.split(";")[0]} t=${timeSec.toFixed(1)}s → sidx frag offset=${frag.offset} fragTime=${frag.timeSec.toFixed(1)}`);
      return;
    }
    if (!_isFiniteNum(durationSec) || durationSec <= 0 || this.totalSize <= 0) {
      this.cursor = 0;
      this.eos = false;
      this._seekScan = false;
      console.debug(`[MSE seek] ${this.mimeType.split(";")[0]} t=${timeSec.toFixed(1)}s → no sidx, no size → cursor=0`);
      return;
    }
    const ratio = Math.max(0, Math.min(0.999, timeSec / durationSec));
    this.cursor = Math.floor(this.totalSize * ratio);
    this.eos = false;
    this._seekScan = true; // no sidx → must scan fetched data for moof boundary
    console.debug(`[MSE seek] ${this.mimeType.split(";")[0]} t=${timeSec.toFixed(1)}s → byte-ratio cursor=${this.cursor} (total=${this.totalSize}), will scan for moof`);
  }
}

class MseSession {
  constructor(video, manifest, signal) {
    this.video = video;
    this.manifest = manifest;
    this.duration = Number(manifest.duration) || 0;
    this.signal = signal;
    this.mediaSource = new MediaSource();
    this.objectUrl = URL.createObjectURL(this.mediaSource);
    this.videoTrack = new StreamTrack(manifest.video, this.mediaSource, this.video, signal);
    this.audioTrack = new StreamTrack(manifest.audio, this.mediaSource, this.video, signal);
    this.poll = null;
    this.disposed = false;
    this.errorHandler = null;
    this.fatalError = null;
    this._seekInFlight = false;
    this._latestSeekTarget = null;
    this._onSeeking = this._onSeeking.bind(this);
    this._onSourceOpen = this._onSourceOpen.bind(this);
    this._onUpdateEnd = () => this._kickFetchLoop();
    this._readyResolve = null;
    this._readyReject = null;
    this._readyPromise = new Promise((resolve, reject) => {
      this._readyResolve = resolve;
      this._readyReject = reject;
    });
  }

  start() {
    this.video.src = this.objectUrl;
    this.mediaSource.addEventListener("sourceopen", this._onSourceOpen, { once: true });
    this.video.addEventListener("seeking", this._onSeeking);
    this.signal.addEventListener("abort", () => this.dispose(), { once: true });
    return this._readyPromise;
  }

  async _onSourceOpen() {
    if (this.disposed || this.signal.aborted) return;
    try {
      if (_isFiniteNum(this.duration) && this.duration > 0) {
        this.mediaSource.duration = this.duration;
      }
      this.videoTrack.attach();
      this.audioTrack.attach();
      this.videoTrack.sourceBuffer.addEventListener("updateend", this._onUpdateEnd);
      this.audioTrack.sourceBuffer.addEventListener("updateend", this._onUpdateEnd);
    } catch (err) {
      this._fail(err);
      return;
    }
    const propagate = (err) => this._fail(err);
    this.videoTrack.onError = propagate;
    this.audioTrack.onError = propagate;
    try {
      await this.videoTrack.initialize();
      if (this.disposed || this.signal.aborted) return;
      await this.audioTrack.initialize();
      if (this.disposed || this.signal.aborted) return;
    } catch (err) {
      this._fail(err);
      return;
    }
    this._kickFetchLoop();
    this.poll = setInterval(() => this._kickFetchLoop(), POLL_INTERVAL_MS);
    this.video.addEventListener("loadeddata", () => {
      if (!this.disposed && this._readyResolve) {
        const resolve = this._readyResolve;
        this._readyResolve = null;
        this._readyReject = null;
        resolve();
      }
    }, { once: true });
  }

  _checkGapJump() {
    if (this.disposed || this.signal.aborted || this._seekInFlight) return;
    const t = this.video.currentTime;
    const buffered = this.video.buffered;
    if (buffered.length === 0) return;
    let covered = false;
    for (let i = 0; i < buffered.length; i++) {
      if (t >= buffered.start(i) - 0.25 && t <= buffered.end(i) + 0.25) {
        covered = true;
        break;
      }
    }
    if (!covered) {
      let jumpTarget = -1;
      for (let i = 0; i < buffered.length; i++) {
        const start = buffered.start(i);
        if (start > t) {
          if (jumpTarget === -1 || start < jumpTarget) {
            jumpTarget = start;
          }
        }
      }
      if (jumpTarget !== -1) {
        console.debug(`[MSE gap-jump] jumping from ${t.toFixed(1)}s to buffered start ${jumpTarget.toFixed(1)}s`);
        this.video.currentTime = jumpTarget;
      }
    }
  }

  _kickFetchLoop() {
    if (this.disposed || this.signal.aborted) return;
    if (this._seekInFlight) return;
    this._checkGapJump();
    const t = Number(this.video.currentTime) || 0;
    [this.videoTrack, this.audioTrack].forEach((track) => {
      if (!track.initialized || track.failed || track.eos) return;
      const ahead = track.bufferedAhead(t);
      if (ahead < TARGET_BUFFER_AHEAD_SEC && !track.fetchInFlight) {
        track.fetchNext().catch(() => {});
      }
    });
    if (this.videoTrack.eos && this.audioTrack.eos
        && !this.videoTrack.appending && !this.audioTrack.appending
        && this.video.readyState >= 1
        && this.mediaSource.readyState === "open") {
      try { this.mediaSource.endOfStream(); } catch {}
    }
  }

  async _onSeeking() {
    if (this.disposed || this.signal.aborted) return;
    if (!this.videoTrack.initialized || !this.audioTrack.initialized) return;
    const target = Number(this.video.currentTime) || 0;
    const videoCovered = this.videoTrack.bufferedCovers(target);
    const audioCovered = this.audioTrack.bufferedCovers(target);
    console.debug(`[MSE seek] target=${target.toFixed(1)}s videoCovered=${videoCovered} audioCovered=${audioCovered} sidxFrags=${this.videoTrack.sidx?.fragments?.length ?? 'none'}`);
    if (videoCovered && audioCovered) return;

    this._latestSeekTarget = target;
    
    // Cancel active fetches to speed up transition
    this.videoTrack.cancelFetch();
    this.audioTrack.cancelFetch();

    if (this._seekInFlight) return;

    this._seekInFlight = true;
    try {
      while (this._latestSeekTarget !== null && !this.disposed && !this.signal.aborted) {
        const currentTarget = this._latestSeekTarget;
        this._latestSeekTarget = null;

        this.videoTrack.cancelFetch();
        this.audioTrack.cancelFetch();

        await Promise.all([
          this.videoTrack.clearBufferedExcludingInit(),
          this.audioTrack.clearBufferedExcludingInit(),
        ]);

        if (this._latestSeekTarget !== null) {
          continue;
        }

        this.videoTrack.setCursorForTime(currentTarget, this.duration);
        this.audioTrack.setCursorForTime(currentTarget, this.duration);

        await Promise.all([
          this.videoTrack.fetchNext().catch(() => {}),
          this.audioTrack.fetchNext().catch(() => {}),
        ]);
      }
    } finally {
      this._seekInFlight = false;
      this._kickFetchLoop();
    }
  }

  _fail(err) {
    if (this.fatalError || this.disposed) return;
    this.fatalError = err;
    if (this._readyReject) {
      const reject = this._readyReject;
      this._readyReject = null;
      this._readyResolve = null;
      reject(err);
    }
    if (this.errorHandler) {
      try { this.errorHandler(err); } catch {}
    }
    this.dispose();
  }

  onError(handler) {
    this.errorHandler = handler;
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    if (this.poll) {
      clearInterval(this.poll);
      this.poll = null;
    }
    this.video.removeEventListener("seeking", this._onSeeking);
    if (this.videoTrack.sourceBuffer) {
      try { this.videoTrack.sourceBuffer.removeEventListener("updateend", this._onUpdateEnd); } catch {}
    }
    if (this.audioTrack.sourceBuffer) {
      try { this.audioTrack.sourceBuffer.removeEventListener("updateend", this._onUpdateEnd); } catch {}
    }
    this.videoTrack.cancelFetch();
    this.audioTrack.cancelFetch();
    // Do NOT call endOfStream here — calling it before HAVE_METADATA, or while
    // the demuxer is mid-append, raises another error. We rely on garbage
    // collection + URL.revokeObjectURL to tear down the MediaSource cleanly.
    try { URL.revokeObjectURL(this.objectUrl); } catch {}
  }
}

export async function startMsePlayback(video, manifest, signal) {
  if (!isMseSupported(manifest)) {
    throw new Error("MSE not supported for this manifest");
  }
  destroyMse();
  const session = new MseSession(video, manifest, signal);
  _session = session;
  try {
    await session.start();
    return session;
  } catch (err) {
    session.dispose();
    if (_session === session) _session = null;
    throw err;
  }
}

export function destroyMse() {
  if (_session) {
    try { _session.dispose(); } catch {}
    _session = null;
  }
}

export function attachMseErrorHandler(handler) {
  if (_session) _session.onError(handler);
}

export function isMseActive() {
  return !!_session && !_session.disposed;
}
