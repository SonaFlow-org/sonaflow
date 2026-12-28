// DIAG only: finds holes in the signal the media elements feed into the graph.
// A starving element is rendered as exact digital silence, so a run of zeros
// right after audible signal is a dropout that never reaches playbackStats.
const MIN_RUN = 240;        // 5 ms at 48 kHz
const LOUD = 1e-3;          // -60 dBFS
const LOUD_HOLD = 4800;     // signal within the last 100 ms counts as "playing"

class GapProbe extends AudioWorkletProcessor {
  constructor() {
    super();
    this.run = 0;
    this.runStart = 0;
    this.sinceLoud = Infinity;
    this.loudBeforeRun = false;
  }

  process(inputs) {
    const input = inputs[0];
    const len = input && input[0] ? input[0].length : 128;
    let peak = 0;
    if (input) {
      for (let c = 0; c < input.length; c++) {
        const ch = input[c];
        for (let i = 0; i < ch.length; i++) {
          const v = ch[i] < 0 ? -ch[i] : ch[i];
          if (v > peak) peak = v;
        }
      }
    }
    if (peak === 0) {
      if (this.run === 0) {
        this.runStart = currentFrame;
        this.loudBeforeRun = this.sinceLoud < LOUD_HOLD;
      }
      this.run += len;
    } else {
      if (this.run >= MIN_RUN && this.loudBeforeRun && peak > LOUD) {
        this.port.postMessage({ frame: this.runStart, len: this.run });
      }
      this.run = 0;
    }
    this.sinceLoud = peak > LOUD ? 0 : this.sinceLoud + len;
    return true;
  }
}

registerProcessor("sf-gap-probe", GapProbe);
