// Android Chromium can fail to restart its cached AAudio/MMAP output while the
// AudioContext and HTML element still report playback. Restart
// only after native render errors, and keep short pauses on the running output
// instead of forcing another failing native restart.

const CLOCK_CHECK_MS = 1000;
const MEDIA_FAST_RATIO = 1.5;
const MEDIA_FAST_SLACK_S = 0.3;
const MEDIA_FAST_STRIKES = 3;
const CLOCK_RESTART_GAP_MS = 10000;
const CLOCK_MAX_RESTARTS = 3;
const CLOCK_HEALTHY_RESET_MS = 60000;

/** True when any of the players given (elements or a facade) is playing. */
export function anyLiveMedia(...players) {
  return players.some((p) => !!p && !p.paused && !p.ended);
}

export function armAudioOutputRecovery(ctx, {
  userAgent = navigator.userAgent,
  wantsPlayback,
  gain,
  onRecovered = () => {},
  rampSeconds = () => 0.02,
  warn = (...args) => console.warn(...args),
  delay = ms => new Promise(resolve => setTimeout(resolve, ms)),
  now = () => performance.now(),
  every = (fn, ms) => setInterval(fn, ms),
  clockWatch = () => true,
  mediaClock = () => null,
} = {}) {
  if (!/Android/i.test(userAgent) || !/(?:Chrome|Chromium)\//i.test(userAgent) ||
      typeof ctx.setSinkId !== "function") return { isRecovering: () => false };

  let recovering = false, queuedError = false, failures = 0;
  const usable = () => ctx.state !== "closed";
  const audibleSink = () => typeof ctx.sinkId === "string";
  const setGain = (value, ramp = false) => {
    if (!gain || !usable()) return;
    const at = ctx.currentTime;
    gain.cancelScheduledValues(at);
    const seconds = ramp ? rampSeconds() : 0;
    gain.setValueAtTime(seconds ? 0 : value, at);
    if (seconds) gain.linearRampToValueAtTime(value, at + seconds);
  };

  async function switchSink(sink) {
    // setSinkId resolves BEFORE Chromium's sinkchange task restores state.
    // Await that task before suspend/resume, otherwise a temporary suspended
    // state makes suspend() a no-op and the sinkchange task starts the clock.
    let listener;
    const changed = new Promise(resolve => {
      listener = () => resolve();
      ctx.addEventListener("sinkchange", listener, { once: true });
    });
    try {
      await ctx.setSinkId(sink);
      const delivered = await Promise.race([changed.then(() => true), delay(3000).then(() => false)]);
      if (!delivered) throw new Error("audio sinkchange timed out");
      await delay(0); // state is updated after dispatching sinkchange
    } finally {
      ctx.removeEventListener("sinkchange", listener);
    }
  }

  async function recover(reason = "render error") {
    if (recovering) { queuedError = true; return; }
    if (!usable() || !audibleSink() || failures >= 2) return;
    recovering = true;
    queuedError = false;
    failures++;
    const sink = ctx.sinkId;
    warn(`[Player] Audio output failed (${reason}); restarting output`);
    try {
      setGain(0);
      await switchSink({ type: "none" });
      if (!usable()) return;
      await ctx.suspend();
      await switchSink(sink);
      if (!usable()) return;
      if (!wantsPlayback()) { setGain(1); failures = 0; return; }
      // resume() can stay pending or report success without any render callback.
      // Check audio time instead of awaiting that promise indefinitely.
      const at = ctx.currentTime;
      // One initial callback can advance time even on a broken output. Require
      // more than two actual buffers; a large custom buffer needs more time.
      const progress = Math.max(0.05, (ctx.baseLatency || 0) * 2);
      const checks = Math.max(20, Math.ceil((ctx.baseLatency || 0) * 40));
      ctx.resume().catch(error => warn("[Player] Audio output resume failed", error));
      for (let i = 0; i < checks; i++) {
        await delay(100);
        if (!usable()) return;
        if (!wantsPlayback()) { setGain(1); return; }
        if (ctx.currentTime > at + progress) {
          failures = 0;
          setGain(1, true);
          warn("[Player] Audio output recovered");
          onRecovered();
          return;
        }
      }
      queuedError = true;
      throw new Error("audio output clock did not restart");
    } catch (error) {
      warn("[Player] Audio output recovery failed", error);
      if (usable()) {
        // A failed switch must not leave the graph permanently routed to none.
        if (!audibleSink()) {
          try { await switchSink(sink); } catch (restoreError) {
            warn("[Player] Audio output restore failed", restoreError);
          }
        }
        setGain(1, true);
      }
    } finally {
      recovering = false;
      // Duplicate error callbacks share one recovery. A failed new output can
      // retry once; no unbounded device restart loop on a disconnected headset.
      if (queuedError && usable() && wantsPlayback() && failures > 0 && failures < 2) {
        void recover();
      }
    }
  }

  ctx.addEventListener("error", () => { void recover(); });

  // Do not restart on a short frozen-clock timer. Android can dispatch its
  // native error several seconds later; opening another sink before that
  // teardown completes reuses the same broken MMAP endpoint.

  // A call moves Bluetooth to HFP and back without any error event; the output
  // stays on a degraded stream until it is reopened.
  const restart = reason => { failures = 0; return recover(reason); };

  // Camera recording left the output pulling the element through the track at 8x
  // real time. The context clock alone also races for a second or
  // two after any short stall while it catches up; that is harmless, so only the
  // media position racing for several seconds counts.
  let last = null, strikes = 0, lastRestartAt = -Infinity, fastRestarts = 0, healthySince = now();
  function checkClock() {
    const t = now();
    const media = mediaClock();
    if (recovering || !usable() || ctx.state !== "running" || !wantsPlayback() || !clockWatch() || !media) {
      last = null; strikes = 0; return;
    }
    if (last && last.el === media.el) {
      const real = (t - last.t) / 1000, adv = media.t - last.at;
      if (real > 0.5 && adv > real * media.rate * MEDIA_FAST_RATIO + MEDIA_FAST_SLACK_S) {
        strikes++;
        healthySince = t;
      } else {
        strikes = 0;
        if (t - healthySince >= CLOCK_HEALTHY_RESET_MS) fastRestarts = 0;
      }
      if (strikes >= MEDIA_FAST_STRIKES && t - lastRestartAt >= CLOCK_RESTART_GAP_MS &&
          fastRestarts < CLOCK_MAX_RESTARTS) {
        warn(`[Player] Media position races (${adv.toFixed(2)}s in ${real.toFixed(2)}s); restarting output`);
        strikes = 0; last = null; lastRestartAt = t; fastRestarts++;
        void restart("media position racing");
        return;
      }
    }
    last = { t, at: media.t, el: media.el };
  }
  every(checkClock, CLOCK_CHECK_MS);

  return { isRecovering: () => recovering, keepOutputRunning: true, restart };
}
