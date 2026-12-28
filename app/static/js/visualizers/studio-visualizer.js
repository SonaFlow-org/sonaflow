/**
 * Studio Visualizer (Horizontal LED Edition)
 * Retro style: segmented horizontal LED meters with falling peaks.
 */
export class StudioVisualizer {
    static label = 'Studio';
    static type = 'bar';

    constructor(canvas, analyser) {
        this.canvas = canvas;
        this.ctx = canvas.getContext('2d', { alpha: true });
        this.analyser = analyser;
        this.freqData = new Uint8Array(this.analyser.frequencyBinCount);

        this.rowCount = 16; // Number of frequency bands
        this.heights = new Float32Array(this.rowCount);
        this.peaks = new Float32Array(this.rowCount);
        this.peakDecay = 0.005;
        
        this._cachedW = 0;
        this._cachedH = 0;
    }

    start() {}
    stop() {
        this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    }

    render() {
        const ctx = this.ctx;
        const data = this.freqData;
        const w = this.canvas.width;
        const h = this.canvas.height;

        this.analyser.getByteFrequencyData(data);
        ctx.clearRect(0, 0, w, h);
        
        const isPowerSave = globalThis.__SF_PS_VISUALIZERS__ ?? (localStorage.getItem('sf_ps_visualizers') === 'true');
        const rowHeight = (h / this.rowCount);
        const barPadding = 4;
        const segmentCount = 25; // Number of LEDs per row
        const segmentWidth = (w / segmentCount);

        for (let i = 0; i < this.rowCount; i++) {
            // Get frequency range for each row
            const start = Math.floor((i / this.rowCount) * (data.length * 0.6));
            const end = Math.floor(((i + 1) / this.rowCount) * (data.length * 0.6));
            let sum = 0;
            for (let j = start; j <= end; j++) sum += data[j];
            const avg = (sum / (end - start + 1)) / 255;

            // Physics
            if (avg > this.heights[i]) {
                this.heights[i] = avg;
            } else {
                this.heights[i] *= 0.85;
            }

            if (this.heights[i] > this.peaks[i]) {
                this.peaks[i] = this.heights[i];
            } else {
                this.peaks[i] -= this.peakDecay;
            }

            const val = this.heights[i];
            const peakVal = this.peaks[i];
            const y = i * rowHeight + barPadding / 2;
            const activeSegments = Math.floor(val * segmentCount);

            // Render segments (LEDs)
            for (let s = 0; s < segmentCount; s++) {
                const x = s * segmentWidth + 1;
                const sw = segmentWidth - 2;
                const sh = rowHeight - barPadding;

                if (s < activeSegments) {
                    // Color transitions from green to red from left to right
                    const ratio = s / segmentCount;
                    const hue = 165 - ratio * 120; // From 165 (turquoise) to 45 (orange-red)
                    ctx.fillStyle = `hsl(${hue}, 80%, 50%)`;
                    
                    if (!isPowerSave && s === activeSegments - 1) {
                        ctx.shadowBlur = 10;
                        ctx.shadowColor = `hsl(${hue}, 80%, 50%)`;
                    } else {
                        ctx.shadowBlur = 0;
                    }
                    ctx.globalAlpha = 0.9;
                } else {
                    ctx.fillStyle = 'rgba(255, 255, 255, 0.05)';
                    ctx.shadowBlur = 0;
                    ctx.globalAlpha = 1;
                }
                ctx.fillRect(Math.round(x), Math.round(y), Math.round(sw), Math.round(sh));
            }

            // Render falling peak
            if (peakVal > 0) {
                const px = peakVal * w;
                const ratio = peakVal;
                const hue = 165 - ratio * 120;
                ctx.fillStyle = `hsl(${hue}, 90%, 60%)`;
                ctx.globalAlpha = 0.8;
                if (!isPowerSave) {
                    ctx.shadowBlur = 8;
                    ctx.shadowColor = ctx.fillStyle;
                }
                ctx.fillRect(Math.round(px - 3), Math.round(y), 3, Math.round(rowHeight - barPadding));
            }
        }
        ctx.shadowBlur = 0;
    }
}
