// node tools/check-load-watchdog.mjs — a load with no data is reported, a live one is not.
import { test } from "node:test";
import assert from "node:assert/strict";
import { watchLoad } from "../app/static/js/player/load-watchdog.js";

function rig({ online = true } = {}) {
  const el = new EventTarget();
  const pending = new Map();
  let seq = 0;
  const timers = {
    setTimeout(fn, ms) { pending.set(++seq, { fn, ms }); return seq; },
    clearTimeout(id) { pending.delete(id); },
  };
  const s = { needs: true, online, dead: 0, quiet: 10000 };
  watchLoad(el, {
    needsData: () => s.needs,
    quietMs: () => s.quiet,
    onDead: () => { s.dead += 1; },
    isOnline: () => s.online,
    timers,
  });
  const fire = (name) => el.dispatchEvent(new Event(name));
  const elapse = () => { const [id, t] = [...pending][0]; pending.delete(id); t.fn(); return t.ms; };
  return { s, fire, elapse, pending };
}

test("a load that gets nothing for the quiet window is dead", () => {
  const r = rig();
  r.fire("loadstart");
  assert.equal(r.pending.size, 1);
  assert.equal(r.elapse(), 10000);
  assert.equal(r.s.dead, 1);
  assert.equal(r.pending.size, 0);
});

test("data restarts the wait and a ready element ends it", () => {
  const r = rig();
  r.fire("loadstart");
  r.fire("progress");
  assert.equal(r.pending.size, 1, "one timer, restarted");
  r.s.needs = false;
  r.fire("canplay");
  assert.equal(r.pending.size, 0);
  assert.equal(r.s.dead, 0);
});

test("a stall in the middle of a track is watched like a start", () => {
  const r = rig();
  r.s.needs = false;
  r.fire("playing");
  assert.equal(r.pending.size, 0);
  r.s.needs = true;
  r.fire("waiting");
  r.elapse();
  assert.equal(r.s.dead, 1);
});

test("a pause, an error or an unload stops the watch", () => {
  for (const name of ["pause", "error", "emptied", "ended"]) {
    const r = rig();
    r.fire("loadstart");
    r.s.needs = false;
    r.fire(name);
    assert.equal(r.pending.size, 0, name);
  }
});

test("stalled and waiting do not push the deadline back", () => {
  const r = rig();
  r.fire("loadstart");
  const first = [...r.pending.keys()][0];
  r.fire("stalled");
  r.fire("waiting");
  r.fire("play");
  assert.deepEqual([...r.pending.keys()], [first]);
});

test("offline keeps waiting and reports nothing", () => {
  const r = rig({ online: false });
  r.fire("loadstart");
  r.elapse();
  assert.equal(r.s.dead, 0);
  assert.equal(r.pending.size, 1, "armed again");
  r.s.online = true;
  r.elapse();
  assert.equal(r.s.dead, 1);
});

test("an element that stopped needing data by the deadline is left alone", () => {
  const r = rig();
  r.fire("loadstart");
  r.s.needs = false;
  r.elapse();
  assert.equal(r.s.dead, 0);
});

test("the quiet window is read at each arming", () => {
  const r = rig();
  r.fire("loadstart");
  r.s.quiet = 20000;
  r.fire("loadstart");
  assert.equal(r.elapse(), 20000);
});
