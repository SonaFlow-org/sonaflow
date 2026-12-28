/**
 * Classic Bars Visualizer 512 (adaptive)
 */
export class BarsVisualizer {
    static label = 'Waves 512';
    constructor(canvas, analyser) {
        this.canvas = canvas;
        this.ctx = canvas.getContext('2d', { alpha: true });
        this.analyser = analyser;
        this.freqData = new Uint8Array(this.analyser.frequencyBinCount);
        this.type = 'bar';
        this.barCount = 512;
        this._cachedW = 0;
        this._visibleBars = this.barCount;
        this._barWidth = 0;
        this._spacing = 2;
    }

    start() {}
    stop() {
        this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    }

    render() {
        const visCtx = this.ctx;
        const dataArray = this.freqData;
        const w = this.canvas.width;
        const h = this.canvas.height;

        this.analyser.getByteFrequencyData(dataArray);
        visCtx.clearRect(0, 0, w, h);

        const barCount = this.barCount;
        if (w !== this._cachedW) {
            this._cachedW = w;
            const spacing = w >= 768 ? 2 : (w >= 420 ? 1 : 0);
            this._visibleBars = Math.max(16, Math.min(barCount, Math.floor((w + spacing) / (1 + spacing))));
            this._spacing = spacing;
            this._barWidth = Math.max(1, (w - (this._visibleBars - 1) * spacing) / this._visibleBars);
        }
        const barWidth = this._barWidth;
        const visibleBars = this._visibleBars;
        const spacing = this._spacing;

        visCtx.fillStyle = 'rgb(25, 227, 177)';
        let x = 0;
        for (let i = 0; i < visibleBars; i++) {
            const sourceIndex = 2 + Math.floor((i / Math.max(1, visibleBars - 1)) * (barCount - 1));
            const val = dataArray[sourceIndex] || 0;
            const ratio = val / 250;
            const percent = ratio > 1 ? 1 : Math.pow(ratio, 1.2);
            if (percent > 0.01) {
                const barHeight = h * percent;
                visCtx.globalAlpha = 0.4 + percent * 0.3;
                visCtx.fillRect(Math.floor(x), Math.floor(h - (barHeight < 2 ? 2 : barHeight)), Math.max(1, Math.floor(barWidth)), Math.floor(barHeight < 2 ? 2 : barHeight));
            }
            x += barWidth + spacing;
        }
        visCtx.globalAlpha = 1;
    }
}
