// AudioWorklet processor hosting the Rust DSP chain compiled to WebAssembly.
//
// Contract: audio must never break. Until the module is compiled and prepared - and
// for good if anything goes wrong - this copies its input to its output, so the worst
// case is playback without effects rather than silence.
//
// Two things here are easy to get wrong and both are load-bearing:
//
//   * WebAssembly memory can grow while prepare() allocates, and growing it detaches
//     the old ArrayBuffer. Every typed-array view must therefore be rebuilt after
//     prepare, and none may be cached across it.
//   * The engine must see a snapshot before prepare, because the edition gate decides
//     what gets allocated. A snapshot arriving early is held and applied at that
//     point.
//
// Nothing logs from process(). Diagnostics are pulled from the main thread on demand.

const PROCESSOR_NAME = "sonaflow-dsp";

// Headroom over the browser's 128-frame render quantum, so an unusual quantum still
// gets processed instead of falling back to dry.
const MAX_BLOCK_FRAMES = 1024;

const OK = 0;

class SonaflowDspProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._wasm = null;
    this._api = null;
    this._engine = 0;
    this._inputs = null;
    this._outputs = null;
    this._pendingSnapshot = null;
    this._pendingSpectrum = null;
    this._ready = false;
    this._failed = false;
    this._compiling = false;
    this.port.onmessage = (event) => this._onMessage(event.data);
    this.port.postMessage({ type: "hello" });
  }

  _onMessage(message) {
    if (!message || typeof message.type !== "string") return;
    try {
      switch (message.type) {
        case "wasm":
          this._compile(message.bytes);
          break;
        case "snapshot":
          this._applySnapshot(message.values);
          break;
        case "param":
          if (this._ready) {
            this._api.sf_dsp_set_param(this._engine, message.id, message.value, message.tauMs);
          }
          break;
        case "spectrum":
          this._configureSpectrum(message);
          break;
        case "reset":
          if (this._ready) this._api.sf_dsp_reset(this._engine);
          break;
        case "metrics":
          this._reportMetrics();
          break;
        case "log":
          if (this._api) this._api.sf_dsp_log_enable(message.on ? 1 : 0);
          break;
        default:
          break;
      }
    } catch (err) {
      // A bad message must not take the audio down with it.
      this._failed = true;
      this._ready = false;
      this.port.postMessage({ type: "error", where: message.type, error: String(err) });
    }
  }

  // Asynchronous on purpose: WebAssembly.compile runs on V8's background
  // threads and resolves here later, while `new WebAssembly.Module` would
  // compile on this thread — the render thread of the whole context, which is
  // already playing the dry signal. (A Module compiled on the main thread cannot
  // be handed over: Chrome posts it to a worklet port without error and the
  // message never arrives.)
  _compile(bytes) {
    if (this._ready || this._failed || this._compiling || !bytes) return;
    this._compiling = true;
    WebAssembly.compile(bytes).then(
      (module) => {
        this._compiling = false;
        try {
          this._instantiate(module);
        } catch (err) {
          this._failed = true;
          this._ready = false;
          this.port.postMessage({ type: "error", where: "instantiate", error: String(err) });
        }
      },
      (err) => {
        this._compiling = false;
        this._failed = true;
        this.port.postMessage({ type: "error", where: "compile", error: String(err) });
      },
    );
  }

  _instantiate(module) {
    if (this._ready || this._failed || !module) return;
    const instance = new WebAssembly.Instance(module, {});
    this._wasm = instance;
    this._api = instance.exports;

    const abi = this._api.sf_dsp_abi_version();
    if (abi !== 2) {
      throw new Error(`unsupported ABI version ${abi}`);
    }

    this._engine = this._api.sf_dsp_create();
    if (!this._engine) {
      throw new Error("engine allocation failed");
    }

    // Before prepare, so the edition gate is seen while allocation is still open.
    if (this._pendingSnapshot) {
      this._writeSnapshot(this._pendingSnapshot);
      this._pendingSnapshot = null;
    }

    const code = this._api.sf_dsp_prepare(this._engine, sampleRate, MAX_BLOCK_FRAMES);
    if (code !== OK) {
      throw new Error(`prepare failed with ${code}`);
    }

    this._refreshViews();
    this._ready = true;

    if (this._pendingSpectrum) {
      this._configureSpectrum(this._pendingSpectrum);
      this._pendingSpectrum = null;
    }

    this.port.postMessage({
      type: "ready",
      latencyFrames: this._api.sf_dsp_latency_frames(this._engine),
      crateVersion: this._api.sf_dsp_crate_version(),
      sampleRate,
    });
  }

  // Must run after every prepare: growing the memory detaches earlier views.
  _refreshViews() {
    const memory = this._api.memory.buffer;
    this._inputs = [
      new Float32Array(memory, this._api.sf_dsp_in_ptr(this._engine, 0), MAX_BLOCK_FRAMES),
      new Float32Array(memory, this._api.sf_dsp_in_ptr(this._engine, 1), MAX_BLOCK_FRAMES),
    ];
    this._outputs = [
      new Float32Array(memory, this._api.sf_dsp_out_ptr(this._engine, 0), MAX_BLOCK_FRAMES),
      new Float32Array(memory, this._api.sf_dsp_out_ptr(this._engine, 1), MAX_BLOCK_FRAMES),
    ];
  }

  _applySnapshot(values) {
    if (!values) return;
    if (!this._ready && !this._api) {
      // Held until the engine exists; see the note about the edition gate.
      this._pendingSnapshot = values;
      return;
    }
    this._writeSnapshot(values);
  }

  _writeSnapshot(values) {
    const count = this._api.sf_dsp_param_count();
    if (values.length !== count) {
      throw new Error(`snapshot has ${values.length} values, expected ${count}`);
    }
    // Staged through the non-audio scratch, which exists before prepare - the audio
    // buffers do not, and the snapshot has to arrive first.
    const scratch = this._api.sf_dsp_scratch_ptr(this._engine);
    if (!scratch) throw new Error("no scratch buffer to stage the snapshot in");
    const view = new Float32Array(this._api.memory.buffer, scratch, count);
    view.set(values);
    const code = this._api.sf_dsp_apply_snapshot(this._engine, scratch, count);
    if (code !== OK) throw new Error(`snapshot rejected with ${code}`);
  }

  _configureSpectrum(message) {
    if (!this._ready) {
      this._pendingSpectrum = message;
      return;
    }
    this._api.sf_dsp_spectrum_configure(
      this._engine,
      message.fftSize | 0,
      Number.isFinite(message.smoothing) ? message.smoothing : 0.8,
      message.hop | 0,
    );
  }

  _reportMetrics() {
    if (!this._ready) {
      this.port.postMessage({ type: "metrics", values: null });
      return;
    }
    const count = this._api.sf_dsp_metric_count();
    const scratch = this._api.sf_dsp_scratch_ptr(this._engine);
    const written = this._api.sf_dsp_metrics(scratch, count);
    const view = new Float32Array(this._api.memory.buffer, scratch, written);
    this.port.postMessage({ type: "metrics", values: Array.from(view) });
  }

  process(inputs, outputs) {
    const output = outputs[0];
    if (!output || output.length === 0) return true;
    const frames = output[0].length;
    const input = inputs[0];

    if (!this._ready || frames > MAX_BLOCK_FRAMES) {
      // Dry path: never silence.
      copyThrough(input, output);
      return true;
    }

    // The engine may grow its memory while processing (the reverb takes its
    // buffers in steps), which detaches the old buffer under these views.
    if (this._inputs[0].buffer !== this._api.memory.buffer) this._refreshViews();
    const left = input && input[0] ? input[0] : null;
    const right = input && input[1] ? input[1] : left;
    if (left) {
      this._inputs[0].set(left.subarray(0, frames));
      this._inputs[1].set(right.subarray(0, frames));
    } else {
      this._inputs[0].fill(0, 0, frames);
      this._inputs[1].fill(0, 0, frames);
    }

    if (this._api.sf_dsp_process(this._engine, frames) !== OK) {
      copyThrough(input, output);
      return true;
    }
    if (this._outputs[0].buffer !== this._api.memory.buffer) this._refreshViews();

    output[0].set(this._outputs[0].subarray(0, frames));
    if (output.length > 1) {
      output[1].set(this._outputs[1].subarray(0, frames));
    }
    return true;
  }
}

function copyThrough(input, output) {
  const source = input && input[0] ? input : null;
  for (let channel = 0; channel < output.length; channel += 1) {
    if (source) {
      const from = source[channel] || source[0];
      output[channel].set(from);
    } else {
      output[channel].fill(0);
    }
  }
}

registerProcessor(PROCESSOR_NAME, SonaflowDspProcessor);
