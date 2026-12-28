// WebM/Opus and fragmented MP4/AAC without decoding from the start: the file's own
// index (Cues, sidx) gives the place of a time, the packets there are put into a short
// stream that decodes on its own. Used by track-stream.js, next to ogg-window.js.

import { packetPages, packetsPage, opusTags, opusSamples, WARM_48K } from "./ogg-window.js";

const PROBE_BYTES = 65536;
const MAX_HEADER_BYTES = 4 * 1024 * 1024;
const MIN_SECONDS = 2;
// The first AAC frame after a cut lacks its overlap with the one before.
const AAC_WARM_FRAMES = 2;
// The window may end this much short of what was asked: not worth a wait.
const SHORT_S = 0.5;

const be = (b, i, n) => { let v = 0; for (let k = 0; k < n; k += 1) v = v * 256 + b[i + k]; return v; };
const text = (b, i, n) => String.fromCharCode(...b.subarray(i, i + n));

// The stream layout, or null: such a file is decoded whole. first: the file's first bytes.
export async function readFragHead(bytes, first, signal) {
  const webm = be(first, 0, 4) === 0x1a45dfa3;
  if (!webm && text(first, 4, 4) !== "ftyp") return null;
  let b = first;
  let h = webm ? webmHead(b) : mp4Head(b);
  while (h?.need && b.length < bytes.size) {
    if (h.need > MAX_HEADER_BYTES) return null;
    b = await bytes.read(0, Math.min(bytes.size, Math.max(h.need, b.length * 2)), signal);
    h = webm ? webmHead(b) : mp4Head(b);
  }
  if (h?.cuesAt) {
    const at = h.cuesAt;
    let c = await bytes.read(at, Math.min(bytes.size, at + PROBE_BYTES), signal);
    let e = element(c, 0);
    if (e?.id !== 0x1c53bb6b || e.size > MAX_HEADER_BYTES) return null;
    if (e.end > c.length) { c = await bytes.read(at, Math.min(bytes.size, at + e.end), signal); e = element(c, 0); }
    h.points = cuePoints(c, e, h);
  }
  if (!h?.points?.length || !(h.duration >= MIN_SECONDS)) return null;
  const frag = { ...h, end: h.end || bytes.size };
  return {
    frag, dataStart: h.points[0].at, streamBytes: frag.end - h.points[0].at, duration: h.duration, exact: true,
    settle: async () => {},
    cut: (src, head, start, seconds, sig) => cutFrag(src, head, start, seconds, sig),
  };
}

// ---------- WebM ----------

function element(b, i) {
  if (i >= b.length || !b[i]) return null;
  const idLen = Math.clz32(b[i]) - 23;
  const s = b[i + idLen];
  if (!s) return null;
  const sLen = Math.clz32(s) - 23;
  const body = i + idLen + sLen;
  if (body > b.length) return null;
  let size = s & (0xff >> sLen);
  let unknown = size === 0xff >> sLen;
  for (let k = 1; k < sLen; k += 1) { size = size * 256 + b[i + idLen + k]; unknown = unknown && b[i + idLen + k] === 0xff; }
  return { id: be(b, i, idLen), at: i, body, size: unknown ? Infinity : size, end: body + (unknown ? Infinity : size) };
}

function* children(b, e) {
  for (let i = e.body; i < Math.min(e.end, b.length);) {
    const c = element(b, i);
    if (!c) return;
    yield c;
    i = c.end;
  }
}

const child = (b, e, id) => { for (const c of children(b, e)) if (c.id === id) return c; return null; };
const uint = (b, e) => (e ? be(b, e.body, e.size) : 0);

function cuePoints(b, cues, h) {
  const out = [];
  for (const p of children(b, cues)) {
    if (p.id !== 0xbb) continue;
    const place = child(b, p, 0xb7);
    const at = place && child(b, place, 0xf1);
    if (at) out.push({ t: Math.round(uint(b, child(b, p, 0xb3)) * h.tick), at: h.segment + uint(b, at) });
  }
  // One point per cluster.
  return out.filter((p, i) => !i || p.at > out[i - 1].at);
}

// need: more of the file's start is wanted; cuesAt: the index is elsewhere.
function webmHead(b) {
  const ebml = element(b, 0);
  const seg = ebml && element(b, ebml.end);
  if (seg?.id !== 0x18538067) return null;
  const h = { kind: "webm", rate: 48000, segment: seg.body, tick: 48, duration: 0 };
  let cues = null, track = null, seekCues = 0;
  let i = seg.body;
  for (;;) {
    const e = element(b, i);
    if (!e) return { need: i + PROBE_BYTES };
    if (e.id === 0x1f43b675) { h.cluster = e.at; break; }
    if (e.end > b.length) return { need: e.end + 16 };
    if (e.id === 0x114d9b74) {
      for (const s of children(b, e)) if (uint(b, child(b, s, 0x53ab)) === 0x1c53bb6b) seekCues = seg.body + uint(b, child(b, s, 0x53ac));
    } else if (e.id === 0x1549a966) {
      h.tick = ((uint(b, child(b, e, 0x2ad7b1)) || 1000000) * 48) / 1000000;
      const d = child(b, e, 0x4489);
      const v = d && new DataView(b.buffer, b.byteOffset + d.body, d.size);
      if (d) h.duration = ((d.size === 4 ? v.getFloat32(0) : v.getFloat64(0)) * h.tick) / 48000;
    } else if (e.id === 0x1654ae6b) {
      const entries = [...children(b, e)].filter((t) => t.id === 0xae);
      if (entries.length !== 1) return null;
      track = entries[0];
    } else if (e.id === 0x1c53bb6b) cues = e;
    i = e.end;
  }
  const codec = track && child(b, track, 0x86);
  const priv = track && child(b, track, 0x63a2);
  if (!codec || text(b, codec.body, 6) !== "A_OPUS" || !priv || priv.size < 19) return null;
  h.opusHead = b.slice(priv.body, priv.end);
  h.lead = h.opusHead[10] | (h.opusHead[11] << 8);
  h.warm = WARM_48K;
  if (cues) h.points = cuePoints(b, cues, h);
  else if (seekCues) h.cuesAt = seekCues;
  else return null;
  return h;
}

// Whole packets in b, which starts at a cluster.
function webmPackets(b, h) {
  const out = [];
  let pos = null;
  let i = 0;
  let base = 0;
  while (i < b.length) {
    const e = element(b, i);
    if (!e) break;
    if (e.id === 0x1f43b675) { i = e.body; continue; }
    if (e.end > b.length) break;
    if (e.id === 0xe7) base = uint(b, e);
    const block = e.id === 0xa3 ? e : e.id === 0xa0 ? child(b, e, 0xa1) : null;
    if (block) {
      // Track number, 16-bit time, flags; laced blocks are not written for Opus audio files.
      const n = Math.clz32(b[block.body]) - 23;
      if (b[block.body + n + 2] & 6) throw new Error("laced webm");
      const data = b.subarray(block.body + n + 3, block.end);
      const time = ((be(b, block.body + n, 2) << 16) >> 16) + base;
      if (pos === null) pos = Math.round(time * h.tick);
      const len = opusSamples(data[0], data[1]);
      out.push({ pos, len, data });
      pos += len;
    }
    i = e.end;
  }
  return out;
}

function oggOf(packets, h, skip) {
  const id = h.opusHead.slice();
  id[10] = skip & 0xff;
  id[11] = skip >> 8;
  const out = [...packetPages(id, 1, 0, 2), ...packetPages(opusTags(), 1, 1, 0)];
  const zero = packets[0].pos;
  for (let i = 0; i < packets.length;) {
    let segs = 0;
    let k = i;
    while (k < packets.length && segs + Math.floor(packets[k].data.length / 255) + 1 <= 255) { segs += Math.floor(packets[k].data.length / 255) + 1; k += 1; }
    if (k === i) throw new Error("opus packet too big");
    const last = packets[k - 1];
    out.push(packetsPage(packets.slice(i, k).map((p) => p.data), last.pos + last.len - zero, 1, out.length));
    i = k;
  }
  return join(out);
}

// ---------- MP4 ----------

function* boxes(b, from, to) {
  for (let i = from; i + 8 <= Math.min(to, b.length);) {
    let n = be(b, i, 4);
    let head = 8;
    if (n === 1) { n = be(b, i + 8, 8); head = 16; }
    if (n < head) return;
    yield { type: text(b, i + 4, 4), at: i, body: i + head, end: i + n };
    i += n;
  }
}

function box(b, e, ...path) {
  for (const type of path) {
    let hit = null;
    for (const c of boxes(b, e.body, e.end)) if (c.type === type) { hit = c; break; }
    if (!hit) return null;
    e = hit;
  }
  return e;
}

// The decoder settings: the descriptor with tag 5 inside esds.
function audioConfig(b, esds) {
  for (let i = esds.body + 4; i < esds.end;) {
    const tag = b[i];
    let n = 0;
    do { i += 1; n = n * 128 + (b[i] & 0x7f); } while (b[i] & 0x80);
    i += 1;
    if (tag === 5) return b.slice(i, i + n);
    if (tag === 3) i += 3;
    else if (tag === 4) i += 13;
    else i += n;
  }
  return null;
}

function mp4Head(b) {
  let moov = null, sidx = null, need = 0;
  for (const e of boxes(b, 0, Infinity)) {
    if (e.type === "moof" || e.type === "mdat") break;
    if (e.end > b.length) return { need: e.end + PROBE_BYTES };
    need = e.end;
    if (e.type === "moov") moov = e;
    if (e.type === "sidx" && !sidx) sidx = e;
  }
  if (!moov || !sidx) return need + 8 > b.length ? { need: need + PROBE_BYTES } : null;
  const traks = [...boxes(b, moov.body, moov.end)].filter((e) => e.type === "trak");
  if (traks.length !== 1) return null;
  const mdhd = box(b, traks[0], "mdia", "mdhd");
  const stsd = box(b, traks[0], "mdia", "minf", "stbl", "stsd");
  const entry = stsd && [...boxes(b, stsd.body + 8, stsd.end)][0];
  if (!mdhd || entry?.type !== "mp4a") return null;
  const esds = box(b, { body: entry.body + 28, end: entry.end }, "esds");
  const asc = esds && audioConfig(b, esds);
  if (!asc || asc.length < 2) return null;
  const freq = ((asc[0] & 7) << 1) | (asc[1] >> 7);
  const channels = (asc[1] >> 3) & 15;
  const object = asc[0] >> 3;
  // Plain AAC, or AAC with SBR and PS on top of it.
  if (![2, 5, 29].includes(object) || freq > 12 || !channels || channels > 7) return null;
  const rate = be(b, mdhd.body + (b[mdhd.body] ? 20 : 12), 4);
  const elst = box(b, traks[0], "edts", "elst");
  let lead = 0;
  if (elst && be(b, elst.body + 4, 4) === 1) {
    lead = b[elst.body] ? be(b, elst.body + 16, 8) : be(b, elst.body + 12, 4);
    if (lead > rate) lead = 0;
  }
  const trex = box(b, moov, "mvex", "trex");
  const wide = b[sidx.body] ? 8 : 4;
  const scale = be(b, sidx.body + 8, 4);
  let t = be(b, sidx.body + 12, wide);
  let at = sidx.end + be(b, sidx.body + 12 + wide, wide);
  let i = sidx.body + 12 + wide * 2 + 2;
  const count = be(b, i, 2);
  i += 2;
  if (!rate || scale !== rate) return null;
  const points = [];
  for (let k = 0; k < count; k += 1, i += 12) {
    // An index of indexes.
    if (b[i] & 0x80) return null;
    points.push({ t, at });
    at += be(b, i, 4);
    t += be(b, i + 4, 4);
  }
  return {
    kind: "mp4", rate, points, end: at, lead, freq, channels, duration: (t - lead) / rate,
    frame: trex ? be(b, trex.body + 12, 4) : 0, bytes: trex ? be(b, trex.body + 16, 4) : 0,
    warm: AAC_WARM_FRAMES * 1024 * (object === 2 ? 1 : 2),
  };
}

// Whole packets in b, which starts at a fragment.
function mp4Packets(b, h) {
  const out = [];
  for (const moof of boxes(b, 0, Infinity)) {
    if (moof.type !== "moof") continue;
    if (moof.end > b.length) break;
    const traf = box(b, moof, "traf");
    const tfhd = traf && box(b, traf, "tfhd");
    const tfdt = traf && box(b, traf, "tfdt");
    if (!tfhd || !tfdt) throw new Error("mp4 fragment without times");
    const tf = be(b, tfhd.body + 1, 3);
    let i = tfhd.body + 8 + (tf & 1 ? 8 : 0) + (tf & 2 ? 4 : 0);
    let frame = h.frame, size = h.bytes;
    if (tf & 8) { frame = be(b, i, 4); i += 4; }
    if (tf & 16) size = be(b, i, 4);
    let pos = be(b, tfdt.body + 4, b[tfdt.body] ? 8 : 4);
    let at = moof.end + 8;
    for (const run of boxes(b, traf.body, traf.end)) {
      if (run.type !== "trun") continue;
      const f = be(b, run.body + 1, 3);
      const n = be(b, run.body + 4, 4);
      let k = run.body + 8;
      if (f & 1) { at = moof.at + be(b, k, 4); k += 4; }
      if (f & 4) k += 4;
      for (let s = 0; s < n; s += 1) {
        let len = frame, bytes = size;
        if (f & 0x100) { len = be(b, k, 4); k += 4; }
        if (f & 0x200) { bytes = be(b, k, 4); k += 4; }
        if (f & 0x400) k += 4;
        if (f & 0x800) k += 4;
        if (!len || !bytes) throw new Error("mp4 sample without size");
        if (at + bytes > b.length) return out;
        out.push({ pos, len, data: b.subarray(at, at + bytes) });
        at += bytes;
        pos += len;
      }
    }
  }
  return out;
}

function adtsOf(packets, h) {
  const out = [];
  for (const { data } of packets) {
    const n = data.length + 7;
    out.push(new Uint8Array([0xff, 0xf1, 0x40 | (h.freq << 2) | (h.channels >> 2), ((h.channels & 3) << 6) | (n >> 11),
      (n >> 3) & 0xff, ((n & 7) << 5) | 0x1f, 0xfc]), data);
  }
  return join(out);
}

// ---------- both ----------

function join(parts) {
  const raw = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
  let o = 0;
  for (const p of parts) { raw.set(p, o); o += p.length; }
  return raw;
}

// The same answer as cutOgg: see there.
async function cutFrag(bytes, head, start, seconds, signal) {
  const h = head.frag;
  const { points, rate, lead, warm } = h;
  const target = Math.floor(start * rate) + lead - warm;
  let k = points.length - 1;
  while (k > 0 && points[k].t > target) k -= 1;
  const at = points[k].at;
  const wanted = Math.floor((start + seconds) * rate) + lead;
  let z = k;
  while (z < points.length && points[z].t < wanted) z += 1;
  // Between two index points the bytes run evenly enough.
  const a = points[z - 1] || points[0];
  const b1 = points[z] || { t: Math.round(head.duration * rate) + lead, at: h.end };
  const share = Math.min(1, (wanted - a.t) / Math.max(1, b1.t - a.t));
  const full = Math.ceil(a.at - at + (b1.at - a.at) * share) + PROBE_BYTES / 8;
  let want = full;
  // What is in already is tried first; only when it is short the rest is waited for.
  const have = bytes.done ? 0 : bytes.got - at;
  if (have > 0 && have < want) want = have;
  let packets, atEnd;
  for (;;) {
    const to = Math.min(h.end, at + want);
    const b = await bytes.read(at, to, signal);
    packets = h.kind === "webm" ? webmPackets(b, h) : mp4Packets(b, h);
    atEnd = to >= h.end;
    const end = packets.length ? packets[packets.length - 1].pos + packets[packets.length - 1].len : -1;
    if (atEnd || end >= wanted - SHORT_S * rate) break;
    want = want < full ? full : want * 2;
  }
  packets = packets.filter((p) => p.pos + p.len > target);
  if (!packets.length) throw new Error("no packet in window");
  const first = packets[0].pos <= points[0].t;
  const drop = first ? lead : warm;
  const tail = packets[packets.length - 1];
  return {
    raw: h.kind === "webm" ? oggOf(packets, h, drop) : adtsOf(packets, h),
    from: (packets[0].pos - lead) / rate, span: (tail.pos + tail.len - packets[0].pos) / rate, warm: drop / rate, last: atEnd,
  };
}
