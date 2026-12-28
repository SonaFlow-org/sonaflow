/**
 * WindVisualizer v2 — Wind (performance edition)
 * Flow field from vector grid with vortices and trails. Batching by color hue and line width buckets.
 */
export class WindVisualizer {
    static label = 'Wind v2';
    static type = 'bar';

    constructor(canvas, analyser) {
        this.canvas = canvas;
        this.ctx = canvas.getContext('2d', { alpha: true });
        this.analyser = analyser;
        this.type = 'bar';

        this.particles = [];
        this._pool = [];
        this.freqData = new Uint8Array(this.analyser.frequencyBinCount);
        this.isActive = false;

        this._field = new Float32Array(20 * 14);
        this._fieldCols = 20;
        this._fieldRows = 14;
        this._fieldTime = 0;
        this._fieldCos = new Float32Array(20 * 14);
        this._fieldSin = new Float32Array(20 * 14);

        this._maxParticles = 140;
        this._bassEnv = 0;
        this._gust = 0;
        this._cssW = 0;
        this._cssH = 0;
        this._scale = 1;
    }

    /// The player canvas is sized by the page (and by the worker offscreen), so
    /// the flow field only follows it; a resize invalidates the coordinates.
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
        while (this.particles.length) this._pool.push(this.particles.pop());
    }

    _updateFlowField(b, m, energy, gust) {
        this._fieldTime += 0.007 + energy * 0.02 + gust * 0.035;
        const t = this._fieldTime;
        const cols = this._fieldCols, rows = this._fieldRows;

        for (let y = 0; y < rows; y++) {
            for (let x = 0; x < cols; x++) {
                const nx = x / cols, ny = y / rows;
                const angle =
                    Math.sin(nx * 3.1 + t * 0.7) * Math.PI * 0.8 +
                    Math.cos(ny * 2.3 - t * 0.5) * Math.PI * 0.5 +
                    Math.sin((nx + ny) * 2.0 + t) * m * Math.PI * 1.2 +
                    Math.cos(nx * 4.5 - t * 1.1) * b * Math.PI * 0.9 +
                    Math.sin((nx - ny) * 5.0 + t * 1.7) * gust * Math.PI * 1.4;
                const idx = y * cols + x;
                this._field[idx] = angle;
                this._fieldCos[idx] = Math.cos(angle);
                this._fieldSin[idx] = Math.sin(angle);
            }
        }
    }

    _fieldIdx(px, py) {
        const W = this._cssW, H = this._cssH;
        const cx = Math.min(this._fieldCols - 1, Math.max(0, Math.floor((px / W) * this._fieldCols)));
        const cy = Math.min(this._fieldRows - 1, Math.max(0, Math.floor((py / H) * this._fieldRows)));
        return cy * this._fieldCols + cx;
    }

    _acquireParticle() {
        return this._pool.pop() || { trail: [] };
    }

    _spawnParticle(b, energy, gust = 0) {
        const W = this._cssW, H = this._cssH;
        const edge = Math.random();
        let x, y, baseAngle;

        if (edge < 0.35)      { x = Math.random() * W; y = H;  baseAngle = -Math.PI * 0.5; }
        else if (edge < 0.55) { x = 0;  y = Math.random() * H; baseAngle = 0; }
        else if (edge < 0.72) { x = W;  y = Math.random() * H; baseAngle = Math.PI; }
        else                  { x = Math.random() * W; y = 0;  baseAngle = Math.PI * 0.5; }

        const speed = (2.0 + Math.random() * 3.8 + b * 5.5 + energy * 2.5 + gust * 7) * this._scale;

        const p = this._acquireParticle();
        p.x = x; p.y = y;
        p.vx = Math.cos(baseAngle) * speed * 0.3;
        p.vy = Math.sin(baseAngle) * speed * 0.3;
        p.speed = speed;
        p.life = 1;
        p.decay = 0.0035 + Math.random() * 0.0085;
        p.size = 0.45 + Math.random() * 1.25 + gust * 0.5;
        p.hue = 155 + Math.random() * 50;
        p.sat = 55 + Math.random() * 40;
        p.maxTrail = 7 + Math.floor(Math.random() * (9 + gust * 10));
        p.trail.length = 0;
        p.vortex = (Math.random() - 0.5) * (0.08 + gust * 0.14);
        this.particles.push(p);
    }

    render() {
        this.isActive = true;
        this._syncSize();
        if (!this._cssW || !this._cssH) return;
        const W = this._cssW, H = this._cssH;
        const ctx = this.ctx;
        this.analyser.getByteFrequencyData(this.freqData);

        const total = this.freqData.length;
        const sub = Math.floor(total / 10);
        let bass = 0, mids = 0, highs = 0;
        for (let i = 0;        i < sub;      i++) bass  += this.freqData[i];
        for (let i = sub;      i < sub * 4;  i++) mids  += this.freqData[i];
        for (let i = sub * 4;  i < sub * 8;  i++) highs += this.freqData[i];

        const b = (bass  / sub)        / 255;
        const m = (mids  / (sub * 3))  / 255;
        const h = (highs / (sub * 4))  / 255;
        const energy = (b + m + h) / 3;
        const beat = Math.max(0, b - this._bassEnv);
        this._bassEnv = this._bassEnv * 0.86 + b * 0.14;
        this._gust = Math.max(this._gust * 0.90, beat * 5.8);

        this._updateFlowField(b, m, energy, this._gust);

        // Trail effect
        ctx.globalCompositeOperation = 'source-over';
        ctx.globalAlpha = 1;
        ctx.fillStyle = 'rgba(0,0,0,0.18)';
        ctx.fillRect(0, 0, W, H);

        const softCap = Math.round(44 + energy * this._maxParticles + this._gust * 105);
        const spawnRate = Math.min(0.98, 0.38 + energy * 0.72 + this._gust * 0.62);
        const burst = Math.max(1, Math.round(1 + b * 2 + this._gust * 5));
        for (let s = 0; s < burst && this.particles.length < softCap; s++) {
            if (Math.random() < spawnRate) this._spawnParticle(b, energy, this._gust);
        }

        // Buckets by color palette (16 hue shades) and line thickness (2 levels)
        const HUE_BUCKETS = 16;
        const WIDTH_BUCKETS = 2;
        const strokes = new Array(HUE_BUCKETS * WIDTH_BUCKETS);
        const alphas  = new Array(HUE_BUCKETS * WIDTH_BUCKETS);

        const fieldCos = this._fieldCos, fieldSin = this._fieldSin;

        for (let i = this.particles.length - 1; i >= 0; i--) {
            const p = this.particles[i];
            const idx = this._fieldIdx(p.x, p.y);
            const fAmp = (2.8 + energy * 4.2 + this._gust * 6) * this._scale;
            const fx = fieldCos[idx] * fAmp;
            const fy = fieldSin[idx] * fAmp;

            p.vx = p.vx * 0.88 + fx * 0.12;
            p.vy = p.vy * 0.88 + fy * 0.12;

            p.vx += -p.vy * p.vortex;
            p.vy +=  p.vx * p.vortex;

            const spd = Math.hypot(p.vx, p.vy);
            const cap = p.speed * (1 + b * 2.2 + this._gust * 2.5);
            if (spd > cap) { p.vx = (p.vx / spd) * cap; p.vy = (p.vy / spd) * cap; }

            // trail as flat array of coordinates — zero GC overhead
            p.trail.push(p.x, p.y);
            if (p.trail.length > p.maxTrail * 2) p.trail.splice(0, p.trail.length - p.maxTrail * 2);

            p.x += p.vx;
            p.y += p.vy;
            p.life -= p.decay;

            const margin = 150 * this._scale;
            if (p.life <= 0 || p.x < -margin || p.x > W + margin || p.y < -margin || p.y > H + margin) {
                this._pool.push(this.particles.splice(i, 1)[0]);
                continue;
            }

            if (p.trail.length < 4) continue;

            const hueBucket = Math.min(HUE_BUCKETS - 1, Math.floor(((p.hue - 155) / 50) * HUE_BUCKETS));
            const wFactor = p.size * (1 + h * 0.7);
            const wBucket = wFactor > 0.9 ? 1 : 0;
            const key = hueBucket * WIDTH_BUCKETS + wBucket;
            if (!strokes[key]) {
                strokes[key] = [];
                alphas[key] = 0;
            }
            const alpha = p.life * (0.22 + energy * 0.30 + this._gust * 0.28);
            alphas[key] = Math.max(alphas[key], alpha);

            // Save particle reference for rendering pass
            strokes[key].push(p);
        }

        // Render batches
        ctx.globalCompositeOperation = 'lighter';
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        const lightness = 55 + h * 35;

        for (let key = 0; key < strokes.length; key++) {
            const bucket = strokes[key];
            if (!bucket || bucket.length === 0) continue;
            const hueBucket = Math.floor(key / WIDTH_BUCKETS);
            const wBucket = key % WIDTH_BUCKETS;
            const hue = 155 + ((hueBucket + 0.5) / HUE_BUCKETS) * 50;
            const sat = 75;
            const width = wBucket === 0 ? 0.8 : 1.6;

            ctx.strokeStyle = `hsla(${hue}, ${sat}%, ${lightness}%, ${alphas[key]})`;
            ctx.lineWidth = width;
            ctx.beginPath();
            for (let pi = 0; pi < bucket.length; pi++) {
                const p = bucket[pi];
                const tr = p.trail;
                if (tr.length < 4) continue;
                ctx.moveTo(tr[0], tr[1]);
                for (let t = 2; t < tr.length - 2; t += 2) {
                    const x1 = tr[t], y1 = tr[t + 1];
                    const x2 = tr[t + 2], y2 = tr[t + 3];
                    ctx.quadraticCurveTo(x1, y1, (x1 + x2) / 2, (y1 + y2) / 2);
                }
                ctx.lineTo(p.x, p.y);
            }
            ctx.stroke();
        }

        // Flash bursts on bass peaks — limited
        if (b > 0.50 || this._gust > 0.18) {
            const pool = this.particles;
            const maxFlashes = 3;
            let fired = 0;
            for (let i = 0; i < pool.length && fired < maxFlashes; i++) {
                if (Math.random() < b * 0.04) {
                    const p = pool[i];
                    const r = (4 + b * 8) * this._scale;
                    const gr = ctx.createRadialGradient(p.x, p.y, 0, p.x, p.y, r);
                    gr.addColorStop(0, `hsla(${p.hue}, 80%, 80%, ${p.life * b * 0.35})`);
                    gr.addColorStop(1, 'transparent');
                    ctx.fillStyle = gr;
                    ctx.beginPath();
                    ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
                    ctx.fill();
                    fired++;
                }
            }
        }

        ctx.globalCompositeOperation = 'source-over';
        ctx.globalAlpha = 1;
    }

    destroy() {
        this.stop();
    }
}
