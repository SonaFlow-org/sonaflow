// Runs the player's two AudioWorklet processors in a Worker, ahead of the output:
// pcm-worklet.js (track, speed, tape, seams) feeds dsp-worklet.js (the Rust chain),
// unchanged. On Android the render thread is not realtime and was preempted under
// any system burst; here a late block costs lookahead, not a click.
// Chunks go back to ahead-output.js, which schedules them as plain buffer sources.

const BLOCK = 128;
const CHUNK = 2048;
const BLOCKS = CHUNK / BLOCK;

globalThis.sampleRate = 48000;
let _nextPort = null;
const _classes = {};
globalThis.AudioWorkletProcessor = class { constructor() { this.port = _nextPort; } };
globalThis.registerProcessor = (name, cls) => { _classes[name] = cls; };

let pcm = null;
let dsp = null;
let pcmPort = null;
let dspPort = null;
let ready = false;
const early = [];

// The track the player left inside the lookahead: a cut there must be able to go back.
let prev = null;
let gen = 0;
let produced = 0;
let credit = 0;
let blockAt = 0;
let events = [];

function makePort(post) {
  return { onmessage: null, postMessage: post };
}

async function init(rate) {
  globalThis.sampleRate = rate;
  await import("../vendor/soundtouch.js");
  await import("./pcm-worklet.js");
  await import("./dsp/dsp-worklet.js");
  pcmPort = makePort((m) => events.push({ at: blockAt, m }));
  _nextPort = pcmPort;
  pcm = new _classes["sf-pcm-player"]();
  dspPort = makePort((m) => self.postMessage({ type: "dsp", m }));
  _nextPort = dspPort;
  dsp = new _classes["sonaflow-dsp"]();
  _nextPort = null;
  ready = true;
  for (const msg of early.splice(0)) onMessage(msg);
}

function rateOf() {
  return pcm.mode() === 0 ? 1 : pcm.rate;
}

function renderChunk() {
  const L = new Float32Array(CHUNK);
  const R = new Float32Array(CHUNK);
  const ids = new Array(BLOCKS);
  const pos = new Float64Array(BLOCKS);
  const playing = new Uint8Array(BLOCKS);
  const rates = new Float32Array(BLOCKS);
  // Messages the player sent between chunks (a command's answer, "fed" after an
  // extend) belong at the start of this one; they used to be dropped here.
  for (const e of events) e.at = 0;
  for (let b = 0; b < BLOCKS; b++) {
    blockAt = b * BLOCK;
    ids[b] = pcm.cur ? pcm.cur.id : null;
    pos[b] = pcm.cur ? pcm.playhead() / sampleRate : 0;
    playing[b] = pcm.playing ? 1 : 0;
    rates[b] = rateOf();
    const l = L.subarray(blockAt, blockAt + BLOCK);
    const r = R.subarray(blockAt, blockAt + BLOCK);
    const before = pcm.cur;
    pcm.process([], [[l, r]]);
    if (before && pcm.cur !== before) prev = before;
    // The chain copies its input into wasm memory before writing: in place is safe.
    dsp.process([[l, r]], [[l, r]]);
  }
  produced += CHUNK;
  const out = events;
  events = [];
  blockAt = 0;
  self.postMessage({ type: "chunk", gen, L, R, ids, pos, playing, rates, events: out }, [L.buffer, R.buffer]);
}

// No chunk coming (no credit): send what the player said now, not with a chunk
// that may never be rendered.
function flushIdle() {
  if (!events.length || produced < credit) return;
  self.postMessage({ type: "events", gen, events });
  events = [];
}

// One chunk per task, so a rewind queued behind a burst is not kept waiting.
let pumping = false;
function pump() {
  if (pumping || !ready || produced >= credit) return;
  pumping = true;
  setTimeout(() => {
    pumping = false;
    if (ready && produced < credit) renderChunk();
    pump();
  }, 0);
}

// Back to the sample the output is cut at. The chain keeps its state (a few ms of
// filter memory and the reverb tail); the output crossfades over the seam.
function rewind(msg) {
  if (!msg.id) return;
  if (pcm.cur && pcm.cur.id === msg.id) {
    // Rendered past the end of the queue: the player stopped there; un-stop it.
    if (msg.playing && !pcm.playing) { pcm.playing = true; pcm.gain = 1; pcm.dir = 0; }
  } else if (prev && prev.id === msg.id) {
    // Rendered into the next track: put the seam back where it was.
    pcm.next = pcm.cur;
    pcm.cur = prev;
    pcm.starved = false;
    if (msg.playing) { pcm.playing = true; pcm.gain = 1; pcm.dir = 0; }
  } else {
    return;
  }
  prev = null;
  pcm.jump(msg.pos * sampleRate);
}

function onMessage(msg) {
  if (!ready && msg.type !== "init") { early.push(msg); return; }
  switch (msg.type) {
    case "init":
      init(msg.sampleRate).catch((err) => self.postMessage({ type: "fatal", error: String(err) }));
      return;
    case "pcm":
      pcmPort.onmessage?.({ data: msg.m });
      break;
    case "dsp":
      dspPort.onmessage?.({ data: msg.m });
      break;
    case "rewind":
      // What the player said before the cut ("fed", "ended") is still true after it.
      if (events.length) { self.postMessage({ type: "events", gen: msg.gen, events }); events = []; }
      gen = msg.gen;
      produced = 0;
      credit = 0;
      rewind(msg);
      break;
    case "credit":
      if (msg.gen === gen && msg.upTo > credit) credit = msg.upTo;
      break;
    default:
      break;
  }
  pump();
  flushIdle();
}

self.onmessage = (e) => onMessage(e.data || {});
