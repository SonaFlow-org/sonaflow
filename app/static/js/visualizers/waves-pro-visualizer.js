/**
 * Waves Pro Visualizer 3.0 (Neon Mirror Edition)
 * Completely rewritten version: symmetrical neon, dynamic gradients, and breathing effect.
 */
export class WavesProVisualizer {
    static label = 'Waves Pro';
    static type = 'bar';
    
    constructor(canvas, analyser, audioCtx) {
        this.canvas = canvas;
        this.ctx = canvas.getContext('2d', { alpha: true });
        this.analyser = analyser;
        this.audioCtx = audioCtx;
        this.freqData = new Uint8Array(this.analyser.frequencyBinCount);

        this.barCount = 96; // Optimal for clarity and dynamics
        this.heights = new Float32Array(this.barCount);
        
        this._cachedW = 0;
        this._cachedH = 0;
        this._barWidth = 0;
        this._spacing = 3;
        this._time = 0;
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
        const subH = h / 2; // Symmetry center

        this.analyser.getByteFrequencyData(data);
        ctx.clearRect(0, 0, w, h);
        ctx.imageSmoothingEnabled = false;

        if (w !== this._cachedW) {
            this._cachedW = w;
            this._barWidth = (w - (this.barCount - 1) * this._spacing) / this.barCount;
        }

        const barWidth = this._barWidth;
        const spacing = this._spacing;
        const isPowerSave = globalThis.__SF_PS_VISUALIZERS__ ?? (localStorage.getItem('sf_ps_visualizers') === 'true');
        
        this._time += 0.01;

        for (let i = 0; i < this.barCount; i++) {
            // Average bin values over a small range to eliminate jitter
            const rangeStart = Math.floor(Math.pow(i / this.barCount, 1.5) * (data.length * 0.7));
            const rangeEnd = Math.floor(Math.pow((i + 1) / this.barCount, 1.5) * (data.length * 0.7));
            
            let sum = 0;
            let count = 0;
            for (let j = rangeStart; j <= rangeEnd; j++) {
                sum += data[j];
                count++;
            }
            
            const target = count > 0 ? (sum / count / 255) : 0;
            
            // Smooth physics in both directions (inertia)
            if (target > this.heights[i]) {
                // Rise with slight smoothing
                this.heights[i] = this.heights[i] * 0.3 + target * 0.7;
            } else {
                // Slower, smoother falloff (0.92 instead of 0.88)
                this.heights[i] *= 0.92;
            }

            const percent = this.heights[i];
            if (percent < 0.01) continue;

            const barHeight = (h * 0.4) * percent; // Takes 80% total height (40% each direction)
            const x = i * (barWidth + spacing);
            
            // Dynamic color (transition from turquoise to blue)
            const hue = 165 + Math.sin(this._time + i * 0.05) * 20;
            const color = `hsl(${hue}, 85%, 55%)`;
            const colorGlow = `hsla(${hue}, 85%, 55%, 0.6)`;
            
            ctx.fillStyle = color;

            if (!isPowerSave) {
                ctx.shadowBlur = 10 + percent * 20;
                ctx.shadowColor = color;
            } else {
                ctx.shadowBlur = 0;
            }

            // Draw symmetrically: top and bottom
            const rx = Math.round(x);
            const rw = Math.max(1, Math.round(barWidth));
            
            // Upper half
            ctx.globalAlpha = 0.4 + percent * 0.6;
            ctx.fillRect(rx, Math.round(subH - barHeight), rw, Math.round(barHeight));
            
            // Lower half (mirrored)
            ctx.globalAlpha = 0.2 + percent * 0.4;
            ctx.fillRect(rx, Math.round(subH), rw, Math.round(barHeight));

            // Center line
            ctx.globalAlpha = 0.8;
            ctx.shadowBlur = isPowerSave ? 0 : 5;
            ctx.fillRect(rx, Math.round(subH - 1), rw, 2);
        }

        ctx.globalAlpha = 1;
        ctx.shadowBlur = 0;
    }
}
