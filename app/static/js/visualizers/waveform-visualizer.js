/**
 * Waveform visualizer: the whole track's waveform in the player bar, drawn
 * exactly over the seek bar's span so the playhead lines up with it. Played
 * part in the Waves accent, unplayed in white, mirrored below the axis.
 * No pulse, no glow: the picture is static, the highlight slides over it
 * smoothly — solid up to the playhead, feathered just ahead of it so a bar
 * brightens as the playhead reaches it, and the whole wave fades in.
 *
 * Its own visualizer, side by side with the classic Waves bars.
 *
 * Peaks, position and the seek bar's span come from globalThis.__SF_WAVE__ —
 * player/waveform.js on the main thread, a per-frame copy from
 * visualizer-offscreen.js inside the render worker — so this class needs no
 * imports and runs on either thread.
 */
const MAIN = '25, 227, 177';
const BAR_W = 2;                 // CSS px
const GAP = 1;
const TOP_SHARE = 0.62;          // upper lobe of the usable height
const MID_GAP = 2;
const PAD_SHARE = 0.10;          // breathing room above and below
const FEATHER_CSS = 14;          // highlight ramps in over this many CSS px ahead
const FEATHER_SLICES = 9;
const FADE_IN_MS = 450;
const FRONT_QUANTUM = 0.25;      // device px the playhead must travel to repaint

export class WaveformVisualizer {
    static label = 'Waveform';
    static type = 'bar';
    // A still picture: the bridge keeps it on screen while paused.
    static holdOnPause = true;
    constructor(canvas, analyser) {
        this.canvas = canvas;
        this.ctx = canvas.getContext('2d', { alpha: true });
        this.analyser = analyser;
        this.freqData = new Uint8Array(this.analyser.frequencyBinCount);
        this.type = 'bar';
        this._peaks = null;
        this._w = 0;
        this._h = 0;
        this._x0 = 0;
        this._x1 = 0;
        this._sprites = null;
        this._key = null;
        this._shownAt = 0;
        this._frontPx = -1;
    }

    start() {}
    stop() {
        this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
        this._shownAt = 0;
        this._frontPx = -1;
    }

    _makeCanvas(w, h) {
        if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(w, h);
        const c = document.createElement('canvas');
        c.width = w;
        c.height = h;
        return c;
    }

    // Device px per CSS px: the worker mirrors the CSS width into innerWidth.
    _scale() {
        const cssW = this.canvas.clientWidth || globalThis.window?.innerWidth || this.canvas.width;
        return Math.max(1, this.canvas.width / Math.max(1, cssW));
    }

    _gradient(g, y0, y1, rgb, a0, a1) {
        const grd = g.createLinearGradient(0, y0, 0, y1);
        grd.addColorStop(0, `rgba(${rgb}, ${a0})`);
        grd.addColorStop(1, `rgba(${rgb}, ${a1})`);
        return grd;
    }

    _build(peaks, w, h, x0, x1) {
        const scale = this._scale();
        const step = Math.max(2, Math.round((BAR_W + GAP) * scale));
        const bw = Math.max(1, Math.round(BAR_W * scale));
        const span = Math.max(1, x1 - x0);
        const n = Math.max(1, Math.floor((span + step - bw) / step));
        const pad = Math.round(h * PAD_SHARE);
        const gap = Math.max(1, Math.round(MID_GAP * scale));
        const usable = Math.max(4, h - pad * 2 - gap);
        const topH = Math.max(2, Math.round(usable * TOP_SHARE));
        const botH = Math.max(1, usable - topH);
        const mid = pad + topH;
        const tops = new Uint16Array(n);
        const bots = new Uint16Array(n);
        const per = peaks.length / n;
        for (let i = 0; i < n; i++) {
            const from = Math.floor(i * per);
            const to = Math.max(from + 1, Math.floor((i + 1) * per));
            let v = 0;
            for (let j = from; j < to && j < peaks.length; j++) if (peaks[j] > v) v = peaks[j];
            const r = v / 255;
            tops[i] = r > 0 ? Math.max(1, Math.round(topH * r)) : 1;
            bots[i] = Math.round(botH * r);
        }
        const paint = (rgb, aTop0, aTop1, aBot0, aBot1) => {
            const c = this._makeCanvas(w, h);
            const g = c.getContext('2d');
            g.fillStyle = this._gradient(g, pad, mid, rgb, aTop0, aTop1);
            for (let i = 0, x = x0; i < n; i++, x += step) g.fillRect(x, mid - tops[i], bw, tops[i]);
            g.fillStyle = this._gradient(g, mid + gap, mid + gap + botH, rgb, aBot0, aBot1);
            for (let i = 0, x = x0; i < n; i++, x += step) if (bots[i] > 0) g.fillRect(x, mid + gap, bw, bots[i]);
            return c;
        };
        this._sprites = {
            off: paint('255, 255, 255', 0.55, 0.25, 0.22, 0.04),
            on: paint(MAIN, 1, 0.6, 0.45, 0.06),
            feather: Math.max(2, Math.round(FEATHER_CSS * scale)),
        };
    }

    render() {
        const ctx = this.ctx;
        const w = this.canvas.width;
        const h = this.canvas.height;
        const wave = globalThis.__SF_WAVE__;
        const peaks = wave?.peaks || null;

        // Fade in once per track: a rebuilt instance or a momentary reset of
        // the peaks must not dip the picture for the same track.
        if (wave?.key !== this._key) {
            this._key = wave?.key ?? null;
            this._shownAt = this._key ? performance.now() : 0;
        }
        if (!peaks) {
            if (this._peaks) {
                ctx.clearRect(0, 0, w, h);
                this._peaks = null;
                this._sprites = null;
            }
            return;
        }
        // Seek-bar span as fractions of the canvas; the whole width without it.
        const x0 = Math.round(Math.max(0, Math.min(1, wave.x0 ?? 0)) * w);
        const x1 = Math.round(Math.max(0, Math.min(1, wave.x1 ?? 1)) * w);
        if (x1 - x0 < 4) return;
        let rebuilt = false;
        if (peaks !== this._peaks || w !== this._w || h !== this._h || x0 !== this._x0 || x1 !== this._x1 || !this._sprites) {
            this._peaks = peaks;
            this._w = w;
            this._h = h;
            this._x0 = x0;
            this._x1 = x1;
            this._build(peaks, w, h, x0, x1);
            rebuilt = true;
        }
        const s = this._sprites;
        const now = performance.now();
        const fade = this._shownAt ? Math.min(1, (now - this._shownAt) / FADE_IN_MS) : 1;
        const pct = Math.max(0, Math.min(1, wave.pct || 0));
        const px = x0 + pct * (x1 - x0);

        // The picture is still: repaint only once the front has actually moved,
        // while the fade runs, or after a rebuild. Clearing and redrawing the
        // whole canvas at refresh rate costs a phone real power for no motion.
        if (!rebuilt && fade >= 1 && Math.abs(px - this._frontPx) < FRONT_QUANTUM) return;
        this._frontPx = px;

        ctx.clearRect(0, 0, w, h);
        ctx.globalAlpha = fade;
        ctx.drawImage(s.off, 0, 0);

        // Highlight: solid up to the playhead, then thin slices ahead of it
        // fading out, so a bar brightens gradually as the playhead reaches it.
        if (px > x0) {
            const sw = px - x0;
            ctx.drawImage(s.on, x0, 0, sw, h, x0, 0, sw, h);
        }
        const rampEnd = Math.min(x1, px + s.feather);
        const ramp = rampEnd - px;
        if (ramp > 0.5) {
            const slice = ramp / FEATHER_SLICES;
            for (let k = 0; k < FEATHER_SLICES; k++) {
                const xa = px + k * slice;
                const a = 1 - (k + 0.5) / FEATHER_SLICES;
                ctx.globalAlpha = fade * a;
                ctx.drawImage(s.on, xa, 0, slice, h, xa, 0, slice, h);
            }
        }
        ctx.globalAlpha = 1;
    }
}
