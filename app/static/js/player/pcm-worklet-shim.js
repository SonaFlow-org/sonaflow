// Loaded into the AudioWorklet scope before vendor/soundtouch.js, which publishes
// itself on `self` — a name worker scopes have and the worklet scope does not.
globalThis.self = globalThis;
