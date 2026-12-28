// DIAG only: logs dropouts inside the graph input (see gap-probe-worklet.js).
// Together with chrome-underrun it places a heard glitch:
//   graph-gap      -> the media element fed silence (decoder/source side)
//   chrome-underrun-> Chrome missed the device deadline
//   neither        -> the sound broke after Chrome (Windows audio, driver, device)

const PROBE_URL = "/static/js/player/gap-probe-worklet.js";

export async function armGapProbe(ctx, sourceNode, getMedia) {
  await ctx.audioWorklet.addModule(PROBE_URL);
  const probe = new AudioWorkletNode(ctx, "sf-gap-probe", {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    outputChannelCount: [1],
  });
  probe.port.onmessage = (e) => {
    const { frame, len } = e.data;
    const el = getMedia?.();
    // Track edges and pauses are silence by design
    if (!el || el.paused) return;
    const ct = el.currentTime;
    if (ct < 1 || (Number.isFinite(el.duration) && el.duration - ct < 2)) return;
    const ms = ((len / ctx.sampleRate) * 1000).toFixed(1);
    const at = (frame / ctx.sampleRate).toFixed(2);
    console.warn(`[DIAG] graph-gap ${ms}ms ctxT=${at} ct=${ct.toFixed(1)} hidden=${document.visibilityState === "hidden"}`);
  };
  sourceNode.connect(probe);
  probe.connect(ctx.destination);
}
