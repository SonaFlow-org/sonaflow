/**
 * WindVisualizer - Wind Effect (v2 performance edition)
 * Particles rise from the bottom edge of the player canvas to its top.
 * Batching by alpha transparency, object pool reuse. Every length and speed is
 * scaled by the canvas height, so the same motion fits a strip or a tall bar.
 */
export class WindVisualizer {
    static label = 'Wind';
    static type = 'bar';
    constructor(canvas, analyser) {
        this.canvas = canvas;
        this.ctx = canvas.getContext('2d', { alpha: true });
        this.analyser = analyser;

        this.particles = [];
        this._pool = []; // Object pool for reuse
        this.freqData = new Uint8Array(this.analyser.frequencyBinCount);

        this.type = 'bar';
        this.maxParticles = 120;
        this.isActive = false;
        this._bassEnv = 0;
        this._gust = 0;
        this._cssW = 0;
        this._cssH = 0;
        this._scale = 1;
    }

    /// The player canvas is sized by the page (and by the worker offscreen), so
    /// the visualizer only follows it. A resize invalidates every particle
    /// coordinate, hence the reset.
    _syncSize() {
        const w = this.canvas.width, h = this.canvas.height;
        if (w === this._cssW && h === this._cssH) return;
        this._cssW = w;
        this._cssH = h;
        this._scale = Math.max(0.25, h / 200);
        while (this.particles.length) this._pool.push(this.particles.pop());
    }

    start() {
        this.isActive = true;
    }

    stop() {
        this.isActive = false;
        this.ctx.clearRect(0, 0, this._cssW || this.canvas.width, this._cssH || this.canvas.height);
        // Move to pool instead of triggering GC
        while (this.particles.length) this._pool.push(this.particles.pop());
    }

    _acquireParticle() {
        return this._pool.pop() || {};
    }

    _createParticle(bassIntensity, midsIntensity, highIntensity, gust = 0) {
        const s = this._scale;
        const p = this._acquireParticle();
        const side = Math.random();
        p.x  = side < 0.12 ? -20 * s : (side > 0.88 ? this._cssW + 20 * s : Math.random() * this._cssW);
        p.y  = this._cssH + Math.random() * (6 + gust * 16) * s;
        p.vx = (Math.random() - 0.5) * (1.0 + midsIntensity * 2.5 + gust * 4) * s;
        p.vy = -(2.8 + Math.random() * 4.6 + bassIntensity * 7 + gust * 8) * s;
        p.life  = 1;
        p.decay = 0.004 + Math.random() * 0.010;
        p.size  = 0.7 + Math.random() * 1.4 + highIntensity * 0.5;
        p.len   = (42 + Math.random() * 76 + bassIntensity * 60 + gust * 110) * s;
        p.sway  = (Math.random() - 0.5) * (0.6 + midsIntensity * 1.8);
        this.particles.push(p);
    }

    render() {
        this.isActive = true;
        this._syncSize();
        if (!this._cssW || !this._cssH) return;
        this.analyser.getByteFrequencyData(this.freqData);

        let bass = 0, mids = 0, highs = 0;
        const total = this.freqData.length;
        const sub = Math.floor(total / 10);
        for (let i = 0; i < sub; i++) bass += this.freqData[i];
        for (let i = sub; i < sub * 4; i++) mids += this.freqData[i];
        for (let i = sub * 4; i < sub * 8; i++) highs += this.freqData[i];

        const b = (bass / sub) / 255;
        const m = (mids / (sub * 3)) / 255;
        const h = (highs / (sub * 4)) / 255;
        const energy = (b + m + h) / 3;
        const beat = Math.max(0, b - this._bassEnv);
        this._bassEnv = this._bassEnv * 0.86 + b * 0.14;
        this._gust = Math.max(this._gust * 0.90, beat * 5.5);

        const W = this._cssW, H = this._cssH;
        const ctx = this.ctx;
        ctx.clearRect(0, 0, W, H);

        // Adaptive particle cap — lower when quiet
        const softCap = Math.round(42 + energy * this.maxParticles + this._gust * 90);
        const spawnRate = Math.min(0.98, 0.35 + energy * 0.75 + this._gust * 0.6);
        const burst = Math.max(1, Math.round(1 + b * 2 + this._gust * 5));
        for (let s = 0; s < burst && this.particles.length < softCap; s++) {
            if (Math.random() < spawnRate) this._createParticle(b, m, h, this._gust);
        }

        const now = Date.now();
        const baseColor = '25, 227, 177';

        // Common stroke settings — set once per layer
        ctx.lineCap = 'round';
        ctx.strokeStyle = `rgba(${baseColor}, 1)`;
        ctx.lineWidth = 1; // Real width emulated via globalAlpha batching

        // Batch by alpha buckets (8 levels) and width buckets (3 levels) -> 24 batches max
        // Avoids toggling strokeStyle/lineWidth per particle
        const ALPHA_BUCKETS = 8;
        const WIDTH_BUCKETS = 3;
        const buckets = [];
        for (let ai = 0; ai < ALPHA_BUCKETS; ai++) {
            buckets[ai] = [];
            for (let wi = 0; wi < WIDTH_BUCKETS; wi++) buckets[ai][wi] = null;
        }

        for (let i = this.particles.length - 1; i >= 0; i--) {
            const p = this.particles[i];

            const s = this._scale;
            const drift = Math.sin(p.y * 0.01 + now * 0.002 + p.sway) * (1 + m * 7 + this._gust * 8) * s;
            p.x += p.vx + drift * 0.14 + this._gust * p.sway * s;
            p.y += p.vy - (b * 3.5 + this._gust * 4) * s;
            p.life -= p.decay;

            if (p.life <= 0 || p.y < -p.len) {
                this._pool.push(this.particles.splice(i, 1)[0]);
                continue;
            }

            const alpha = p.life * (0.34 + energy * 0.52 + this._gust * 0.35);
            if (alpha <= 0.02) continue;

            const wFactor = p.size * (1 + h);
            const ai = Math.min(ALPHA_BUCKETS - 1, Math.floor(alpha * ALPHA_BUCKETS));
            const wi = Math.min(WIDTH_BUCKETS - 1, Math.max(0, Math.floor(wFactor - 0.4)));
            if (!buckets[ai][wi]) buckets[ai][wi] = [];

            const wave = Math.sin(p.y * 0.03 + now * 0.005 + p.sway) * (7 + b * 24 + this._gust * 26) * this._scale;
            const jitter = (Math.random() - 0.5) * (h * 6 + this._gust * 5) * this._scale;
            const cpX = p.x + wave + jitter;
            const cpY = p.y + p.len * 0.4;
            const endX = p.x + wave * 0.5;
            const endY = p.y + p.len * (1 - p.life * 0.2);

            buckets[ai][wi].push(p.x, p.y, cpX, cpY, endX, endY);
        }

        // Render batches
        for (let ai = 0; ai < ALPHA_BUCKETS; ai++) {
            const row = buckets[ai];
            const alphaMid = (ai + 0.5) / ALPHA_BUCKETS;
            for (let wi = 0; wi < WIDTH_BUCKETS; wi++) {
                const arr = row[wi];
                if (!arr || arr.length === 0) continue;
                const widthMid = wi + 0.6;
                ctx.globalAlpha = alphaMid;
                ctx.lineWidth = widthMid;
                ctx.beginPath();
                for (let k = 0; k < arr.length; k += 6) {
                    ctx.moveTo(arr[k], arr[k + 1]);
                    ctx.quadraticCurveTo(arr[k + 2], arr[k + 3], arr[k + 4], arr[k + 5]);
                }
                ctx.stroke();
            }
        }
        ctx.globalAlpha = 1;
    }

    destroy() {
        this.stop();
    }
}
