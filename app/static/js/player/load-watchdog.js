// Liveness of a network load on a media element. A request that rides a dead
// connection never errors: the element sits in "loading" for good. This fires
// when the element needs data and no media event has arrived for the quiet window.
// The caller says what "needs data" means and what to do with a dead load.

// A new load, arriving data or an end: the wait starts over (or ends).
const RESTART = [
  "loadstart", "progress", "loadedmetadata", "loadeddata", "canplay", "playing", "seeked",
  "pause", "emptied", "error", "ended", "abort",
];
// No news, only a reason to be waiting: a wait already running keeps its deadline.
const BEGIN = ["waiting", "stalled", "play"];

export function watchLoad(el, { needsData, quietMs, onDead, isOnline, timers = globalThis }) {
  const online = isOnline || (() => globalThis.navigator?.onLine !== false);
  let timer = 0;
  const disarm = () => {
    if (!timer) return;
    timers.clearTimeout(timer);
    timer = 0;
  };
  // Every media event restarts the wait, or ends it once the element has what it needs.
  const arm = () => {
    disarm();
    if (!needsData(el)) return;
    timer = timers.setTimeout(() => {
      timer = 0;
      if (!needsData(el)) return;
      // Offline is known and not a dead socket: keep waiting, spend no retry.
      if (!online()) { arm(); return; }
      onDead(el);
    }, quietMs());
  };
  for (const name of RESTART) el.addEventListener(name, arm);
  for (const name of BEGIN) el.addEventListener(name, () => { if (!timer) arm(); });
  return { arm, disarm };
}
