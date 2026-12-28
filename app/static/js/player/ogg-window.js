// Ogg Opus / Ogg Vorbis without decoding from the start: finds the pages of a time
// by their granule positions (sample counts) and cuts out a short stream that
// decodes on its own. Used by track-stream.js, as mp3-window.js is for MP3.

const TAIL_BYTES = 65536;
const PROBE_BYTES = 65536;
const MAX_HEADER_BYTES = 16 * 1024 * 1024;
// Opus settles within 80 ms of a cut: that much is decoded before the window and
// declared as pre-skip, so the decoder drops it itself.
export const WARM_48K = 3840;
const MIN_SECONDS = 2;

const CRC = new Uint32Array(256);
for (let i = 0; i < 256; i += 1) {
  let r = i << 24;
  for (let k = 0; k < 8; k += 1) r = r & 0x80000000 ? (r << 1) ^ 0x04c11db7 : r << 1;
  CRC[i] = r >>> 0;
}

function pageCrc(p) {
  let crc = 0;
  for (let i = 0; i < p.length; i += 1) crc = ((crc << 8) ^ CRC[(crc >>> 24) ^ (i >= 22 && i < 26 ? 0 : p[i])]) >>> 0;
  return crc;
}

const u32 = (b, i) => (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)) >>> 0;
const ascii = (b, i, n) => String.fromCharCode(...b.subarray(i, i + n));

// The page at i, or null when there is none or b ends inside it.
function pageAt(b, i) {
  if (i + 27 > b.length || b[i] !== 0x4f || b[i + 1] !== 0x67 || b[i + 2] !== 0x67 || b[i + 3] !== 0x53 || b[i + 4] !== 0) return null;
  const segs = b[i + 26];
  const body = i + 27 + segs;
  if (body > b.length) return null;
  let len = 0;
  for (let k = 0; k < segs; k += 1) len += b[i + 27 + k];
  const end = body + len;
  if (end > b.length) return null;
  const hi = u32(b, i + 10);
  // -1: no packet ends on this page.
  const granule = hi === 0xffffffff ? -1 : hi * 4294967296 + u32(b, i + 6);
  return { at: i, body, end, segs, granule, flags: b[i + 5], serial: u32(b, i + 14) };
}

// Whole pages in b from its first page boundary on; the first one is checked by
// its CRC, a chance "OggS" inside audio data is not a page.
function pagesIn(b, from = 0) {
  const out = [];
  let i = from;
  for (;;) {
    const p = pageAt(b, i);
    if (p && (out.length || pageCrc(b.subarray(p.at, p.end)) === u32(b, p.at + 22))) {
      out.push(p);
      i = p.end;
      continue;
    }
    if (out.length) return out;
    i = b.indexOf(0x4f, i + 1);
    if (i < 0) return out;
  }
}

function buildPage(segments, body, { flags, granule, serial, seq }) {
  const p = new Uint8Array(27 + segments.length + body.length);
  const v = new DataView(p.buffer);
  p.set([0x4f, 0x67, 0x67, 0x53, 0, flags]);
  v.setUint32(6, granule < 0 ? 0xffffffff : granule >>> 0, true);
  v.setUint32(10, granule < 0 ? 0xffffffff : Math.floor(granule / 4294967296), true);
  v.setUint32(14, serial, true);
  v.setUint32(18, seq, true);
  p[26] = segments.length;
  p.set(segments, 27);
  p.set(body, 27 + segments.length);
  v.setUint32(22, pageCrc(p), true);
  return p;
}

// One header packet as pages of its own.
export function packetPages(packet, serial, seq, flags) {
  const out = [];
  const lacing = new Uint8Array(Math.floor(packet.length / 255) + 1).fill(255);
  lacing[lacing.length - 1] = packet.length % 255;
  let at = 0;
  for (let s = 0; s < lacing.length; s += 255) {
    const segs = lacing.subarray(s, s + 255);
    const len = segs.reduce((a, x) => a + x, 0);
    const ends = s + 255 >= lacing.length;
    out.push(buildPage(segs, packet.subarray(at, at + len), { flags: s ? 1 : flags, granule: ends ? 0 : -1, serial, seq: seq + out.length }));
    at += len;
  }
  return out;
}

// Whole packets on one page; granule: where the last of them ends.
export function packetsPage(packets, granule, serial, seq) {
  const lacing = [];
  for (const p of packets) {
    for (let n = p.length; ; n -= 255) {
      lacing.push(Math.min(255, n));
      if (n < 255) break;
    }
  }
  const body = new Uint8Array(packets.reduce((a, p) => a + p.length, 0));
  let at = 0;
  for (const p of packets) { body.set(p, at); at += p.length; }
  return buildPage(lacing, body, { flags: 0, granule, serial, seq });
}

function headerPackets(b, need) {
  const packets = [];
  let parts = [];
  let i = 0;
  let serial = null;
  while (packets.length < need) {
    const p = pageAt(b, i);
    if (!p) return null;
    if (serial === null) serial = p.serial;
    // A second stream multiplexed in (video): not a plain audio file.
    if (p.serial !== serial) return { packets: null };
    let at = p.body;
    for (let k = 0; k < p.segs && packets.length < need; k += 1) {
      const n = b[p.at + 27 + k];
      parts.push(b.subarray(at, at + n));
      at += n;
      if (n === 255) continue;
      const whole = new Uint8Array(parts.reduce((a, x) => a + x.length, 0));
      let o = 0;
      for (const x of parts) { whole.set(x, o); o += x.length; }
      packets.push(whole);
      parts = [];
    }
    i = p.end;
  }
  return { packets, end: i, serial };
}

// Samples (48 kHz) in an Opus packet, by its first two bytes.
export function opusSamples(a, b) {
  const c = a >> 3;
  const frame = c < 12 ? [480, 960, 1920, 2880][c & 3] : c < 16 ? [480, 960][c & 1] : [120, 240, 480, 960][c & 3];
  return frame * ((a & 3) === 0 ? 1 : (a & 3) === 3 ? b & 63 : 2);
}

// The granule a page started at: what it ends at less the packets ending on it.
function opusPageStart(b, p) {
  let left = p.granule;
  let at = p.body;
  let head = at;
  for (let k = 0; k < p.segs; k += 1) {
    const n = b[p.at + 27 + k];
    at += n;
    if (n === 255) continue;
    left -= opusSamples(b[head], b[head + 1]);
    head = at;
  }
  return left;
}

export function opusTags() {
  const vendor = "SonaFlow";
  const t = new Uint8Array(8 + 4 + vendor.length + 4);
  t.set([..."OpusTags"].map((c) => c.charCodeAt(0)));
  t[8] = vendor.length;
  t.set([...vendor].map((c) => c.charCodeAt(0)), 12);
  return t;
}

// The stream layout, or null when it is not one plain Opus or Vorbis stream: such
// a file is decoded whole. first: the file's first bytes.
export async function readOggHead(bytes, first, signal) {
  const p0 = pageAt(first, 0);
  if (!p0) return null;
  const opus = ascii(first, p0.body, 8) === "OpusHead";
  if (!opus && ascii(first, p0.body, 7) !== "\x01vorbis") return null;
  let b = first;
  let h = headerPackets(b, opus ? 2 : 3);
  // A cover inside the tags can be bigger than the first read.
  while (!h && b.length < bytes.size && b.length < MAX_HEADER_BYTES) {
    b = await bytes.read(0, Math.min(bytes.size, b.length * 4), signal);
    h = headerPackets(b, opus ? 2 : 3);
  }
  if (!h?.packets) return null;
  const id = h.packets[0];
  const rate = opus ? 48000 : u32(id, 12);
  const preSkip = opus ? id[10] | (id[11] << 8) : 0;
  if (!(rate > 0)) return null;
  // The first audio page is usually in the bytes already here.
  let probe = b;
  let lead = pagesIn(b, h.end)[0];
  if (lead?.at !== h.end) {
    probe = await bytes.read(h.end, Math.min(bytes.size, h.end + PROBE_BYTES * 2), signal);
    lead = pagesIn(probe)[0];
    if (lead?.at !== 0) return null;
  }
  if (lead.granule < 0 || lead.serial !== h.serial) return null;
  // Not always zero: a remuxed file may start some samples in, a piece cut out of
  // a longer stream anywhere. The track's own time starts here.
  const origin = opus ? Math.max(0, opusPageStart(probe, lead)) : 0;
  if (!opus && lead.granule > rate * 3) return null;
  const head = {
    ogg: { opus, rate, preSkip, origin, total: 0, serial: h.serial, packets: h.packets },
    dataStart: h.end, streamBytes: bytes.size - h.end, duration: 0, exact: true, settled: null, cut: cutOgg,
  };
  head.settle = () => {
    if (!head.settled) {
      head.settled = lastGranule(bytes, h).then((total) => {
        if (total < 0) throw Object.assign(new Error("not one ogg stream"), { whole: true });
        head.ogg.total = total;
        head.duration = (total - origin - preSkip) / rate;
      }).catch((err) => { head.settled = null; throw err; });
    }
    return head.settled;
  };
  // The exact length is at the end of the file. Over the network the library's length
  // starts the track and the end is read behind the first window.
  if (!bytes.done && bytes.seconds > 0) {
    head.duration = bytes.seconds;
    head.ogg.total = Math.round(bytes.seconds * rate) + origin + preSkip;
  } else {
    try { await head.settle(); } catch (err) { if (err.whole) return null; throw err; }
  }
  return head.duration >= MIN_SECONDS ? head : null;
}

// The last granule of the stream, -1 when the file ends with another one.
async function lastGranule(bytes, h) {
  let tail = [];
  for (let n = TAIL_BYTES; !tail.length && n <= TAIL_BYTES * 4; n *= 2) {
    const from = Math.max(h.end, bytes.size - n);
    tail = pagesIn(await bytes.read(from, bytes.size)).filter((p) => p.granule >= 0);
    if (from === h.end) break;
  }
  const end = tail[tail.length - 1];
  return end && end.serial === h.serial ? end.granule : -1;
}

// The page holding granule g, with the granule the page before it ended at.
async function findPage(bytes, head, g, signal) {
  const { total, serial, origin } = head.ogg;
  let lo = head.dataStart, loG = origin, hi = bytes.size, hiG = total;
  if (g <= origin) return { at: lo, prev: origin };
  for (let turn = 0; turn < 24; turn += 1) {
    const span = hi - lo;
    const guess = lo + Math.floor((span * Math.max(0, g - loG)) / Math.max(1, hiG - loG)) - PROBE_BYTES / 2;
    // Interpolation first; halves once it does not converge.
    let from = turn < 8 ? guess : lo + Math.floor(span / 2) - PROBE_BYTES / 2;
    from = Math.max(lo, Math.min(from, hi - PROBE_BYTES));
    const b = await bytes.read(from, Math.min(bytes.size, from + PROBE_BYTES * 2), signal);
    const pages = pagesIn(b).filter((p) => p.granule >= 0);
    if (!pages.length || pages.some((p) => p.serial !== serial)) throw new Error("no ogg page");
    const k = pages.findIndex((p) => p.granule > g);
    if (k > 0) return { at: from + pages[k - 1].end, prev: pages[k - 1].granule };
    if (k === 0) {
      if (from <= lo) return { at: lo, prev: loG };
      hi = from + pages[0].at;
      hiG = pages[0].granule;
    } else {
      const p = pages[pages.length - 1];
      if (from + p.end <= lo) break;
      lo = from + p.end;
      loG = p.granule;
    }
  }
  throw new Error("ogg page not found");
}

// A stream of its own holding about [start, start + seconds]. Returns its bytes,
// the time its first decoded sample would have with nothing dropped (from), how
// long all its samples last (span), how much of it has to be dropped (warm), all
// in seconds of the track, and whether it reaches the end of the file.
export async function cutOgg(bytes, head, start, seconds, signal) {
  const { opus, rate, preSkip, origin, packets, serial, total } = head.ogg;
  const warm = opus ? WARM_48K : 0;
  const zero = origin + preSkip;
  const target = Math.floor(start * rate) + zero - warm;
  const { at, prev } = start > 0 ? await findPage(bytes, head, target, signal) : { at: head.dataStart, prev: origin };
  const wanted = Math.floor((start + seconds) * rate) + zero;
  // The first sound waits for these bytes: no spare second, it asks for more if short.
  const spare = start > 0 ? PROBE_BYTES : PROBE_BYTES / 4;
  let want = Math.ceil((seconds + (start > 0 ? 1 : 0.3)) * (head.streamBytes / head.duration)) + spare;
  // What is in already is tried first; only when it is short the rest is waited for.
  const full = want;
  const have = bytes.done ? 0 : bytes.got - at;
  if (have > 0 && have < want) want = have;
  let b, pages, enough;
  for (;;) {
    b = await bytes.read(at, Math.min(bytes.size, at + want), signal);
    pages = pagesIn(b);
    const k = pages.findIndex((p) => p.granule >= wanted);
    enough = k >= 0;
    if (enough) pages = pages.slice(0, k + 1);
    if (enough || at + want >= bytes.size) break;
    want = want < full ? full : want * 2;
  }
  while (pages.length && pages[pages.length - 1].granule < 0) pages.pop();
  if (!pages.length || pages[0].at !== 0) throw new Error("no ogg page in window");
  const endG = pages[pages.length - 1].granule;
  const atEnd = at + pages[pages.length - 1].end >= bytes.size || (head.settled !== null && endG >= total);
  const first = at === head.dataStart;
  const skip = first ? preSkip : warm;
  const out = [];
  if (opus) {
    const id = packets[0].slice();
    id[10] = skip & 0xff;
    id[11] = skip >> 8;
    out.push(...packetPages(id, serial, 0, 2), ...packetPages(opusTags(), serial, 1, 0));
  } else {
    for (const p of packets) out.push(...packetPages(p, serial, out.length, out.length ? 0 : 2));
  }
  pages.forEach((p, n) => {
    let segs = b.subarray(p.at + 27, p.at + 27 + p.segs);
    let body = b.subarray(p.body, p.end);
    let flags = p.flags & 5;
    // The rest of a packet that began before the cut.
    if (n === 0 && flags & 1) {
      const k = segs.findIndex((x) => x < 255) + 1;
      body = body.subarray(segs.subarray(0, k).reduce((a, x) => a + x, 0));
      segs = segs.subarray(k);
      flags &= ~1;
    }
    out.push(buildPage(segs, body, { flags, granule: p.granule < 0 ? -1 : p.granule - prev, serial, seq: out.length }));
  });
  const raw = new Uint8Array(out.reduce((a, p) => a + p.length, 0));
  let o = 0;
  for (const p of out) { raw.set(p, o); o += p.length; }
  return { raw, from: (prev - zero) / rate, span: (endG - prev) / rate, warm: first ? preSkip / rate : warm / rate, last: atEnd };
}
