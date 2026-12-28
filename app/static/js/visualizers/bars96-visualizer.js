/**
 * Classic Bars Visualizer 96 (optimized)
 *
 * The per-frame cost of this style was 64 shadowBlur draws and 64 gradient
 * objects. Both are rendered once into sprites and stretched per bar with
 * drawImage, which looks the same and costs one blit per bar.
 */
const MAIN_COLOR = 'rgb(25, 227, 177)';
// shadowBlur used to be 6 + percent * 8; three strengths cover that range.
const CAP_BLURS = [7, 10, 13];
const CAP_PAD = 16;

export class BarsVisualizer {
    static label = 'Waves 96';
    constructor(canvas, analyser) {
        this.canvas = canvas;
        this.ctx = canvas.getContext('2d', { alpha: true });
        this.analyser = analyser;
        this.freqData = new Uint8Array(this.analyser.frequencyBinCount);
        this.type = 'bar';
        this.barCount = 64;
        this.heights = new Float32Array(this.barCount);
        this._cachedW = 0;
        this._barWidth = 0;
        this._spacing = 3;
        this._lastT = 0;
        this._bodySprite = null;
        this._capSprites = null;
    }

    start() {}
    stop() {
        this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
        this.heights.fill(0);
        this._lastT = 0;
    }

    _makeCanvas(w, h) {
        if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(w, h);
        const c = document.createElement('canvas');
        c.width = w;
        c.height = h;
        return c;
    }

    // Body: a 1x256 column with the bar gradient, stretched to each bar's height.
    // Caps: the 2 px cap drawn once with its glow, at three blur strengths.
    _buildSprites(rw) {
        const body = this._makeCanvas(1, 256);
        const bctx = body.getContext('2d');
        const grd = bctx.createLinearGradient(0, 0, 0, 256);
        grd.addColorStop(0, 'rgba(25, 227, 177, 0.6)');
        grd.addColorStop(1, 'rgba(25, 227, 177, 0.05)');
        bctx.fillStyle = grd;
        bctx.fillRect(0, 0, 1, 256);
        this._bodySprite = body;

        this._capSprites = CAP_BLURS.map((blur) => {
            const c = this._makeCanvas(rw + CAP_PAD * 2, 2 + CAP_PAD * 2);
            const g = c.getContext('2d');
            g.shadowBlur = blur;
            g.shadowColor = MAIN_COLOR;
            g.fillStyle = MAIN_COLOR;
            g.fillRect(CAP_PAD, CAP_PAD, rw, 2);
            return c;
        });
    }

    render() {
        const visCtx = this.ctx;
        const dataArray = this.freqData;
        const w = this.canvas.width;
        const h = this.canvas.height;

        this.analyser.getByteFrequencyData(dataArray);
        const isPowerSave = globalThis.__SF_PS_VISUALIZERS__ ?? (localStorage.getItem('sf_ps_visualizers') === 'true');
        visCtx.clearRect(0, 0, w, h);
        visCtx.imageSmoothingEnabled = false;

        const barCount = this.barCount;
        if (w !== this._cachedW || !this._capSprites) {
            this._cachedW = w;
            this._barWidth = (w - (barCount - 1) * this._spacing) / barCount;
            this._buildSprites(Math.max(1, Math.round(this._barWidth)));
        }
        const barWidth = this._barWidth;
        const spacing = this._spacing;

        let x = 0;

        // Expanded (fullscreen) mode: fluid slow physics. Compact player bar: original raw response.
        const expanded = (this.canvas.clientHeight || 0) > 200;

        // k below is tuned per 60fps frame; scale it to elapsed time so the
        // physics don't drag at a lower render Hz (mobile/power-save/user setting).
        const now = performance.now();
        const dt = this._lastT ? Math.min(now - this._lastT, 200) : 16.6667;
        this._lastT = now;
        const frameScale = dt / 16.6667;

        for (let i = 2; i < barCount + 2; i++) {
            // Spatial smoothing only when expanded: single FFT bins flicker on big bars
            const val = expanded
                ? ((dataArray[i - 1] || 0) + (dataArray[i] || 0) * 2 + (dataArray[i + 1] || 0)) / 4
                : (dataArray[i] || 0);
            const ratio = val / 255;
            const target = ratio > 1 ? 1 : Math.pow(ratio, 1.4);

            const idx = i - 2;
            // Compact lerps too: analyser snapshots come at ~15Hz on Android ("playback" hint)
            const cur = this.heights[idx];
            const k60 = expanded
                ? (target > cur ? 0.3 : 0.1)
                : (target > cur ? 0.55 : 0.3);
            const k = 1 - Math.pow(1 - k60, frameScale);
            const percent = this.heights[idx] = cur + (target - cur) * k;

            if (percent > 0.01) {
                const barHeight = Math.max(2, h * percent);
                const rx = Math.round(x);
                const ry = Math.round(h - barHeight);
                const rw = Math.round(barWidth);
                const rh = Math.round(barHeight);

                visCtx.globalAlpha = 1;
                visCtx.drawImage(this._bodySprite, rx, ry, rw, rh);

                visCtx.globalAlpha = 0.4 + percent * 0.6;
                if (isPowerSave) {
                    visCtx.fillStyle = MAIN_COLOR;
                    visCtx.fillRect(rx, ry - 2, rw, 2);
                } else {
                    const cap = this._capSprites[percent < 0.33 ? 0 : percent < 0.66 ? 1 : 2];
                    visCtx.drawImage(cap, rx - CAP_PAD, ry - 2 - CAP_PAD);
                }
            }
            x += barWidth + spacing;
        }
        visCtx.globalAlpha = 1;
    }
}
