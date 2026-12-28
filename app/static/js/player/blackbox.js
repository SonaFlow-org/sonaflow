// DIAG only: "black box" recorder for the audio graph (see blackbox-worklet.js).
// Saves the last 90 s as one 4-channel WAV: 1-2 = element input (before DSP),
// 3-4 = graph output (what goes to the OS). A glitch present only in 3-4 is
// ours, in 1-2 as well is the media element's, in neither is after Chrome.

const WORKLET_URL = "/static/js/player/blackbox-worklet.js";
const CH = 4;

let _node = null;

export async function armBlackbox(ctx, inputNode, outputNode) {
  if (_node) return;
  await ctx.audioWorklet.addModule(WORKLET_URL);
  const node = new AudioWorkletNode(ctx, "sf-blackbox", {
    numberOfInputs: 2,
    numberOfOutputs: 1,
    outputChannelCount: [1],
    channelCount: 2,
    channelCountMode: "explicit",
  });
  inputNode.connect(node, 0, 0);
  outputNode.connect(node, 0, 1);
  node.connect(ctx.destination);
  _node = node;
}

export function isBlackboxArmed() {
  return !!_node;
}

function wavBlob(pcm, sampleRate) {
  const bytes = pcm.length * 2;
  const head = new DataView(new ArrayBuffer(44));
  const str = (o, s) => { for (let i = 0; i < s.length; i++) head.setUint8(o + i, s.charCodeAt(i)); };
  str(0, "RIFF"); head.setUint32(4, 36 + bytes, true); str(8, "WAVE");
  str(12, "fmt "); head.setUint32(16, 16, true); head.setUint16(20, 1, true);
  head.setUint16(22, CH, true); head.setUint32(24, sampleRate, true);
  head.setUint32(28, sampleRate * CH * 2, true); head.setUint16(32, CH * 2, true);
  head.setUint16(34, 16, true); str(36, "data"); head.setUint32(40, bytes, true);
  return new Blob([head.buffer, pcm.buffer], { type: "audio/wav" });
}

export function saveBlackbox() {
  if (!_node) return Promise.reject(new Error("black box is not armed (turn DIAG on and reload)"));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("black box did not answer")), 5000);
    _node.port.onmessage = (e) => {
      clearTimeout(timer);
      const { pcm, frames, endFrame, sampleRate } = e.data;
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const a = document.createElement("a");
      a.href = URL.createObjectURL(wavBlob(pcm, sampleRate));
      a.download = `sonaflow-audio-${stamp}.wav`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 10000);
      console.warn(`[DIAG] blackbox saved ${(frames / sampleRate).toFixed(1)}s ends ctxT=${(endFrame / sampleRate).toFixed(2)} at ${new Date().toLocaleTimeString()}`);
      resolve();
    };
    _node.port.postMessage("dump");
  });
}
