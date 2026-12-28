/**
 * Classic Bars Visualizer (optimized)
 * Renders classic frequency bars. Dimensions and opacity controlled via globalAlpha for fillStyle optimization.
 */
export class BarsVisualizer {
    static label = 'Waves';
    static type = 'bar';
    constructor(canvas, analyser) {
        this.canvas = canvas;
        this.ctx = canvas.getContext('2d', { alpha: true });
        this.analyser = analyser;
        this.freqData = new Uint8Array(this.analyser.frequencyBinCount);
        this.barCount = 32;
        this._cachedW = 0;
        this._barWidth = 0;
        this._spacing = 5;
    }

    start() {}
    stop() {
        this.ctx.shadowBlur = 0;
        this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    }

    render() {
        const visCtx = this.ctx;
        const dataArray = this.freqData;
        const w = this.canvas.width;
        const h = this.canvas.height;

        this.analyser.getByteFrequencyData(dataArray);
        visCtx.clearRect(0, 0, w, h);
        
        visCtx.imageSmoothingEnabled = false;

        const barCount = this.barCount;
        if (w !== this._cachedW) {
            this._cachedW = w;
            this._barWidth = (w - (barCount - 1) * this._spacing) / barCount;
        }
        const barWidth = this._barWidth;
        const spacing = this._spacing;

        const isPowerSave = globalThis.__SF_PS_VISUALIZERS__ ?? (localStorage.getItem('sf_ps_visualizers') === 'true');

        let x = 0;
        const mainColor = 'rgb(25, 227, 177)';
        const accentAlpha = (a) => `rgba(25, 227, 177, ${a})`;

        for (let i = 2; i < barCount + 2; i++) {
            const val = dataArray[i] || 0;
            const ratio = val / 255;
            const percent = ratio > 1 ? 1 : Math.pow(ratio, 1.4);
            
            if (percent > 0.01) {
                const barHeight = Math.max(2, h * percent);
                const rx = Math.round(x);
                const ry = Math.round(h - barHeight);
                const rw = Math.round(barWidth);
                const rh = Math.round(barHeight);

                // 1. Render gradient bar (login page theme + intense glow shadow)
                const grd = visCtx.createLinearGradient(rx, ry, rx, h);
                grd.addColorStop(0, accentAlpha(0.75)); // Top
                grd.addColorStop(1, accentAlpha(0.05)); // Bottom
                
                if (!isPowerSave) {
                    visCtx.shadowBlur = 12 + percent * 15; // Re-enable glow shadow
                    visCtx.shadowColor = mainColor;
                }

                visCtx.globalAlpha = 1;
                visCtx.fillStyle = grd;
                visCtx.fillRect(rx, ry, rw, rh);

                // 2. Render peak cap indicator (bright crisp line on top)
                // Clear shadow for peak cap so it stays sharp above glow
                visCtx.shadowBlur = 0;
                visCtx.globalAlpha = 0.6 + (percent * 0.4);
                visCtx.fillStyle = mainColor;
                visCtx.fillRect(rx, ry - 2, rw, 2);
            }
            x += barWidth + spacing;
        }
        
        visCtx.globalAlpha = 1;
        visCtx.shadowBlur = 0;
    }
}
