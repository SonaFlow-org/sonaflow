// node tools/check-audio-output-recovery.mjs - media-position watch of audio-output-recovery.js
import { anyLiveMedia, armAudioOutputRecovery } from "../app/static/js/player/audio-output-recovery.js";

const ANDROID = "Mozilla/5.0 (Linux; Android 16) AppleWebKit/537.36 Chrome/151.0 Mobile Safari/537.36";
let failed = 0;

// step(i) -> [ctx seconds, media seconds] advanced during tick i (one second of wall time)
function run({ ua = ANDROID, ticks, step, playing = true, watch = true, rate = 1, swapAt = -1 }) {
  let wall = 0, tick = null, el = {};
  const media = { t: 0 };
  const logs = [];
  const ctx = {
    state: "running", currentTime: 0, baseLatency: 0.004, sinkId: "",
    setSinkId: () => new Promise(() => {}),
    addEventListener() {}, removeEventListener() {},
    suspend: async () => {}, resume: async () => {},
  };
  const rec = armAudioOutputRecovery(ctx, {
    userAgent: ua, wantsPlayback: () => playing, warn: (m) => logs.push(String(m)),
    now: () => wall, every: (fn) => { tick = fn; }, clockWatch: () => watch,
    mediaClock: () => (playing ? { el, t: media.t, rate } : null),
  });
  for (let i = 0; i < ticks && tick; i++) {
    wall += 1000;
    const [c, m] = step(i);
    ctx.currentTime += c;
    media.t += m;
    if (i === swapAt) { el = {}; media.t = 0; }
    tick();
  }
  return { restarts: logs.filter((m) => m.includes("Media position races")).length, recovering: rec.isRecovering() };
}

function expect(name, got, want) {
  const ok = got === want;
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}: ${got} (want ${want})`);
}

expect("real time", run({ ticks: 20, step: () => [1, 1] }).restarts, 0);
expect("context catch-up after a stall, media normal", run({ ticks: 10, step: (i) => (i < 3 ? [10, 1] : [1, 1]) }).restarts, 0);
expect("media racing 8x restarts once", run({ ticks: 5, step: () => [8, 8] }).restarts, 1);
expect("two racing seconds are not enough", run({ ticks: 10, step: (i) => (i === 3 || i === 4 ? [8, 8] : [1, 1]) }).restarts, 0);
expect("one seek jump ignored", run({ ticks: 10, step: (i) => (i === 4 ? [1, 60] : [1, 1]) }).restarts, 0);
expect("playback rate 2x is not racing", run({ ticks: 10, step: () => [1, 2], rate: 2 }).restarts, 0);
expect("track switch resets", run({ ticks: 10, step: () => [1, 1], swapAt: 4 }).restarts, 0);
expect("paused element ignored", run({ ticks: 10, step: () => [8, 8], playing: false }).restarts, 0);
expect("native output ignored", run({ ticks: 10, step: () => [8, 8], watch: false }).restarts, 0);
expect("not Android: no watch", run({ ua: "Mozilla/5.0 (Windows NT 10.0) Chrome/151.0", ticks: 10, step: () => [8, 8] }).restarts, 0);

// One full output restart; answers the context state it leaves behind.
async function restartWith(players) {
  const on = {};
  const ctx = {
    state: "running", currentTime: 0, baseLatency: 0.004, sinkId: "",
    addEventListener: (type, fn) => { on[type] = fn; }, removeEventListener() {},
    setSinkId: async (s) => { ctx.sinkId = s; setTimeout(() => on.sinkchange?.(), 0); },
    suspend: async () => { ctx.state = "suspended"; },
    resume: async () => { ctx.state = "running"; },
  };
  const rec = armAudioOutputRecovery(ctx, {
    userAgent: ANDROID, wantsPlayback: () => anyLiveMedia(...players), warn: () => {}, every: () => {},
    delay: (ms) => new Promise((r) => setTimeout(() => { if (ctx.state === "running") ctx.currentTime += ms / 1000; r(); }, Math.min(ms, 20))),
  });
  // The sinkchange race timer is shortened above; the event itself fires first.
  await rec.restart("after system pause");
  return ctx.state;
}
const idle = { paused: true, ended: false };
expect("restart wakes the context for a facade over idle elements", await restartWith([{ paused: false, ended: false }, idle, idle, null]), "running");
expect("restart leaves the context asleep when nothing plays", await restartWith([idle, idle, idle, null]), "suspended");

if (failed) { console.log(`${failed} failed`); process.exit(1); }
console.log("all ok");
