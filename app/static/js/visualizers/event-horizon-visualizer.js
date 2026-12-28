/**
 * Event Horizon — a black hole that listens.
 *
 * The spectrum is wrapped around the accretion disk: every particle owns one FFT
 * bin picked by its orbital angle, so bright arcs ride the disk in time with the
 * music instead of bouncing in place. Bass squeezes the inner rim, loudness bends
 * spacetime (the starfield is lensed around the hole), highs make stars shiver,
 * and a beat fires the polar jets plus a shock ring that races out through the disk.
 *
 * Layered back to front: lensed stars → far half of the disk → the halo arc bent
 * over the hole → glow → event horizon → photon ring → near half → jets → vignette.
 */
export class EventHorizonVisualizer {
    static label = 'Event Horizon';
    // 'bar' so it lives on the player canvas: the same scene serves the collapsed
    // strip and the expanded full-height player, scaled by canvas height.
    static type = 'bar';

    constructor(canvas, analyser) {
        this.canvas = canvas;
        this.ctx = canvas.getContext('2d', { alpha: true });
        this.analyser = analyser;
        this.freqData = new Uint8Array(this.analyser.frequencyBinCount);
        this.type = 'bar';

        // --- accretion disk -------------------------------------------------
        this.DISK_COUNT = 900;
        // stride 5: [angle, baseRadius(0..1), bin, spin jitter, ember]
        this.disk = new Float32Array(this.DISK_COUNT * 5);
        this._seedDisk();

        // --- starfield ------------------------------------------------------
        this.STAR_COUNT = 320;
        // stride 4: [nx, ny, brightness, twinkle phase]
        this.stars = new Float32Array(this.STAR_COUNT * 4);
        this._seedStars();

        // --- polar jets -----------------------------------------------------
        this.JET_COUNT = 260;
        // stride 5: [x, y, vx, vy, life]
        this.jets = new Float32Array(this.JET_COUNT * 5);
        this._jetHead = 0;

        // --- shock rings running outwards through the disk -------------------
        this.RING_COUNT = 5;
        this.rings = new Float32Array(this.RING_COUNT * 2); // [radius01, life]
        this._ringHead = 0;

        // Disk tilt — the whole look hangs on this one angle.
        this._sinT = Math.sin(0.36);

        this._spin = 0;
        this._beat = 0;
        this._prevBass = 0;
        this._fluxAvg = 0;
        this._lensK = 0.8;
        this._loudS = 0;
        this._lastT = 0;

        this._cachedW = 0;
        this._cachedH = 0;
        this._cx = 0;
        this._cy = 0;
        this._rs = 0;      // event horizon radius in px
        this._maxR = 0;
        this._glow = null;     // halo sprite, hollow in the middle
        this._vignette = null;

        this._palette = EventHorizonVisualizer._buildPalette();
    }

    // Inner rim is near-white, cooling outwards through the brand mint into deep indigo.
    static _buildPalette() {
        const stops = [
            [0.00, 255, 255, 252],
            [0.14, 186, 255, 236],
            [0.34, 92, 245, 210],
            [0.56, 25, 227, 177],
            [0.78, 26, 150, 178],
            [1.00, 44, 96, 168],
        ];
        const N = 64;
        const lut = new Uint8Array(N * 3);
        for (let i = 0; i < N; i++) {
            const t = i / (N - 1);
            let a = stops[0], b = stops[stops.length - 1];
            for (let s = 0; s < stops.length - 1; s++) {
                if (t >= stops[s][0] && t <= stops[s + 1][0]) { a = stops[s]; b = stops[s + 1]; break; }
            }
            const span = b[0] - a[0] || 1;
            const k = (t - a[0]) / span;
            lut[i * 3 + 0] = a[1] + (b[1] - a[1]) * k;
            lut[i * 3 + 1] = a[2] + (b[2] - a[2]) * k;
            lut[i * 3 + 2] = a[3] + (b[3] - a[3]) * k;
        }
        return lut;
    }

    _seedDisk() {
        const d = this.disk;
        for (let i = 0; i < this.DISK_COUNT; i++) {
            const s = i * 5;
            const t = i / this.DISK_COUNT;
            d[s + 0] = Math.random() * Math.PI * 2;
            // Denser near the inner rim, where the disk is hottest.
            d[s + 1] = Math.pow(Math.random(), 1.9);
            d[s + 2] = 3 + Math.floor(t * 84);
            d[s + 3] = 0.9 + Math.random() * 0.2;
            d[s + 4] = 0.55 + Math.random() * 0.45;
        }
    }

    _seedStars() {
        const st = this.stars;
        for (let i = 0; i < this.STAR_COUNT; i++) {
            const s = i * 4;
            const a = Math.random() * Math.PI * 2;
            const r = 0.18 + Math.pow(Math.random(), 0.55) * 1.2;
            st[s + 0] = Math.cos(a) * r;
            st[s + 1] = Math.sin(a) * r;
            st[s + 2] = 0.2 + Math.random() * 0.8;
            st[s + 3] = Math.random() * Math.PI * 2;
        }
    }

    // Hollow in the middle so it wraps the hole instead of washing it out.
    _buildGlowSprite(size) {
        const off = document.createElement('canvas');
        off.width = off.height = size;
        const c = off.getContext('2d');
        const h = size / 2;
        const g = c.createRadialGradient(h, h, h * 0.16, h, h, h);
        g.addColorStop(0.00, 'rgba(25, 227, 177, 0)');
        g.addColorStop(0.10, 'rgba(60, 240, 205, 0.30)');
        g.addColorStop(0.28, 'rgba(25, 200, 180, 0.14)');
        g.addColorStop(0.62, 'rgba(20, 90, 140, 0.05)');
        g.addColorStop(1.00, 'rgba(10, 30, 60, 0)');
        c.fillStyle = g;
        c.fillRect(0, 0, size, size);
        return off;
    }

    _buildVignette(w, h) {
        const off = document.createElement('canvas');
        off.width = w;
        off.height = h;
        const c = off.getContext('2d');
        const g = c.createRadialGradient(w / 2, h / 2, Math.min(w, h) * 0.28, w / 2, h / 2, Math.max(w, h) * 0.72);
        g.addColorStop(0, 'rgba(0,0,0,0)');
        g.addColorStop(1, 'rgba(0,0,0,0.55)');
        c.fillStyle = g;
        c.fillRect(0, 0, w, h);
        return off;
    }

    start() {
        this._lastT = 0;
        this._beat = 0;
    }

    stop() {
        this.ctx.globalCompositeOperation = 'source-over';
        this.ctx.globalAlpha = 1;
        this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
        this.jets.fill(0);
        this.rings.fill(0);
        this._beat = 0;
        this._lastT = 0;
    }

    _emitJets(power) {
        const j = this.jets;
        const burst = 16 + Math.round(power * 18);
        for (let n = 0; n < burst; n++) {
            const s = (this._jetHead % this.JET_COUNT) * 5;
            this._jetHead++;
            const up = (n & 1) ? 1 : -1;
            const spread = (Math.random() - 0.5) * 0.42;
            const speed = (0.45 + Math.random() * 0.75) * (0.65 + power);
            j[s + 0] = spread * 0.03;
            j[s + 1] = up * 0.05;
            j[s + 2] = spread * speed * 0.5;
            j[s + 3] = up * speed;
            j[s + 4] = 1;
        }
    }

    _emitRing() {
        const s = (this._ringHead % this.RING_COUNT) * 2;
        this._ringHead++;
        this.rings[s + 0] = 0.0;
        this.rings[s + 1] = 1;
    }

    render() {
        const ctx = this.ctx;
        const data = this.freqData;
        const w = this.canvas.width;
        const h = this.canvas.height;
        if (!w || !h) return;

        this.analyser.getByteFrequencyData(data);

        if (w !== this._cachedW || h !== this._cachedH) {
            this._cachedW = w;
            this._cachedH = h;
            this._cx = w * 0.5;
            this._cy = h * 0.5;
            // Collapsed player: a short, wide strip — the scene is driven by height.
            this._compact = h < 200;
            // Half the particles on a strip or a huge (2K+) canvas — same look, half the strokes.
            this._detailStep = (this._compact || w * h > 2600000) ? 2 : 1;
            const base = this._compact ? h : Math.min(w, h);
            this._base = base;
            // In the strip the disk stretches sideways instead of shrinking away.
            this._maxR = this._compact ? Math.min(w * 0.26, h * 4.2) : base * 0.47;
            this._glow = this._buildGlowSprite(Math.max(96, Math.round(base)));
            this._vignette = this._compact ? null : this._buildVignette(w, h);
        }

        const cx = this._cx;
        const cy = this._cy;
        const maxR = this._maxR;

        const now = performance.now();
        const dt = this._lastT ? Math.min((now - this._lastT) / 16.6667, 6) : 1;
        this._lastT = now;

        // --- listen ---------------------------------------------------------
        let bass = 0;
        for (let i = 2; i <= 12; i++) bass += data[i];
        bass /= 11 * 255;

        let mid = 0;
        for (let i = 13; i <= 60; i++) mid += data[i];
        mid /= 48 * 255;

        let high = 0;
        for (let i = 61; i <= 140; i++) high += data[i];
        high /= 80 * 255;

        const loud = bass * 0.55 + mid * 0.32 + high * 0.13;
        this._loudS += (loud - this._loudS) * Math.min(1, 0.12 * dt);

        // Spectral flux against a slow average — steadier than a fixed threshold.
        const flux = Math.max(0, bass - this._prevBass);
        this._prevBass = bass;
        this._fluxAvg += (flux - this._fluxAvg) * Math.min(1, 0.08 * dt);
        if (flux > this._fluxAvg * 2.2 + 0.010 && this._beat < 0.45) {
            this._beat = 1;
            this._emitJets(Math.min(1, bass * 1.5));
            this._emitRing();
        }
        this._beat *= Math.pow(0.90, dt);

        const compact = this._compact;
        const base = this._base;
        const rs = compact
            ? base * (0.26 + bass * 0.06 + this._beat * 0.02)
            : base * (0.088 + bass * 0.026 + this._beat * 0.010);
        this._rs = rs;
        // Spacetime bends harder when the track is loud.
        this._lensK += ((0.6 + this._loudS * 1.5) - this._lensK) * Math.min(1, 0.07 * dt);
        const lens = this._lensK * rs * rs;

        this._spin += dt * (0.007 + this._loudS * 0.022);

        const innerR = rs * 1.55;
        // Flatter tilt in the strip — a wide horizon reads better than a squashed ring.
        const sinT = compact ? 0.26 : this._sinT;
        const lut = this._palette;
        const rings = this.rings;
        const d = this.disk;

        // --- trails ---------------------------------------------------------
        ctx.globalCompositeOperation = 'source-over';
        ctx.globalAlpha = 1;
        ctx.fillStyle = 'rgba(3, 6, 11, 0.34)';
        ctx.fillRect(0, 0, w, h);

        const scale = base * (compact ? 0.55 : 0.62);

        // Keplerian advance for the whole disk — drawing may skip particles in the
        // compact strip, orbits must not.
        for (let i = 0; i < this.DISK_COUNT; i++) {
            const s = i * 5;
            d[s + 0] += dt * this._spin * d[s + 3] / Math.pow(0.35 + d[s + 1] * 0.65, 1.5);
        }

        // --- lensed starfield ----------------------------------------------
        ctx.globalCompositeOperation = 'lighter';
        ctx.lineCap = 'round';
        const st = this.stars;
        const starStep = compact ? 3 : 1;
        for (let i = 0; i < this.STAR_COUNT; i += starStep) {
            const s = i * 4;
            const dx = st[s + 0] * scale;
            const dy = st[s + 1] * scale;
            const r = Math.hypot(dx, dy) || 1;
            const defl = lens / Math.max(r, rs * 1.02);
            const r2 = r + defl;
            if (r2 < rs * 1.05) continue;
            const ux = dx / r, uy = dy / r;
            const px = cx + ux * r2;
            const py = cy + uy * r2;
            if (px < -8 || py < -8 || px > w + 8 || py > h + 8) continue;

            st[s + 3] += dt * (0.05 + high * 0.25);
            const tw = 0.75 + Math.sin(st[s + 3]) * (0.10 + high * 0.30);
            const a = Math.min(1, st[s + 2] * tw);
            // Only the few stars grazing the hole stretch into an arc — the lensing tell.
            const smear = defl > rs * 0.45 ? Math.min(defl * 0.30, scale * 0.05) : 0;
            if (smear > 2) {
                ctx.strokeStyle = `rgba(206, 246, 255, ${a * 0.45})`;
                ctx.lineWidth = 0.8;
                ctx.beginPath();
                ctx.moveTo(px, py);
                ctx.lineTo(px + ux * smear, py + uy * smear);
                ctx.stroke();
            } else {
                const sz = 0.9 + st[s + 2] * 1.5;
                ctx.fillStyle = `rgba(214, 246, 255, ${a * 0.85})`;
                ctx.fillRect(px - sz * 0.5, py - sz * 0.5, sz, sz);
            }
        }

        // --- disk, far half + the halo arc bent over the hole -----------------
        this._drawDiskHalf(ctx, true, data, cx, cy, rs, innerR, maxR, sinT, lut, rings, bass, d);
        this._drawInnerRim(ctx, true, data, cx, cy, innerR, sinT, lut);

        // --- glow around the hole --------------------------------------------
        const glow = this._glow;
        if (glow) {
            const gs = rs * (7.0 + this._beat * 1.8);
            ctx.globalAlpha = 0.42 + this._loudS * 0.4 + this._beat * 0.25;
            ctx.drawImage(glow, cx - gs * 0.5, cy - gs * 0.5, gs, gs);
            ctx.globalAlpha = 1;
        }

        // --- event horizon ----------------------------------------------------
        ctx.globalCompositeOperation = 'source-over';
        ctx.fillStyle = '#000';
        ctx.beginPath();
        ctx.arc(cx, cy, rs, 0, Math.PI * 2);
        ctx.fill();

        // Photon ring: thin, hot, flares on the beat.
        ctx.globalCompositeOperation = 'lighter';
        ctx.strokeStyle = `rgba(232, 255, 248, ${0.42 + this._beat * 0.5})`;
        ctx.lineWidth = 1.1 + this._beat * 2.4 + this._loudS * 1.2;
        ctx.beginPath();
        ctx.arc(cx, cy, rs * 1.045, 0, Math.PI * 2);
        ctx.stroke();
        ctx.strokeStyle = `rgba(25, 227, 177, ${0.20 + this._beat * 0.3})`;
        ctx.lineWidth = 3.5 + this._beat * 5;
        ctx.beginPath();
        ctx.arc(cx, cy, rs * 1.07, 0, Math.PI * 2);
        ctx.stroke();

        // --- lensed halo (far side seen in front of the hole) ------------------
        this._drawHalo(ctx, data, cx, cy, rs, lut, bass);

        // --- disk, near half --------------------------------------------------
        this._drawInnerRim(ctx, false, data, cx, cy, innerR, sinT, lut);
        this._drawDiskHalf(ctx, false, data, cx, cy, rs, innerR, maxR, sinT, lut, rings, bass, d);

        for (let k = 0; k < this.RING_COUNT; k++) {
            if (rings[k * 2 + 1] <= 0.01) continue;
            rings[k * 2] += dt * 0.020;
            rings[k * 2 + 1] *= Math.pow(0.962, dt);
            if (rings[k * 2] > 1.15) rings[k * 2 + 1] = 0;
        }

        // --- polar jets -------------------------------------------------------
        const j = this.jets;
        for (let i = 0; i < this.JET_COUNT; i++) {
            const s = i * 5;
            const life = j[s + 4];
            if (life <= 0.01) continue;
            j[s + 0] += j[s + 2] * dt * 0.013;
            j[s + 1] += j[s + 3] * dt * 0.013;
            j[s + 2] *= Math.pow(0.985, dt);
            j[s + 4] = life * Math.pow(0.958, dt);

            const dir = j[s + 3] >= 0 ? 1 : -1;
            const px = cx + j[s + 0] * scale;
            // Jets leave from the poles, not from inside the hole.
            const py = cy + j[s + 1] * scale + dir * rs * 0.95;
            const tail = (5 + life * 20) * dir;
            ctx.strokeStyle = `rgba(198, 255, 244, ${life * 0.5})`;
            ctx.lineWidth = 0.6 + life * 1.5;
            ctx.beginPath();
            ctx.moveTo(px, py);
            ctx.lineTo(px, py + tail);
            ctx.stroke();
        }

        // --- vignette ---------------------------------------------------------
        ctx.globalCompositeOperation = 'source-over';
        if (this._vignette) ctx.drawImage(this._vignette, 0, 0);
    }

    /**
     * The hot inner rim, drawn as 64 arc segments — one FFT bin each, so the
     * spectrum reads as a corona sitting right on the edge of the hole.
     */
    _drawInnerRim(ctx, far, data, cx, cy, innerR, sinT, lut) {
        const SEG = 64;
        const step = (Math.PI * 2) / SEG;
        ctx.globalCompositeOperation = 'lighter';
        for (let i = 0; i < SEG; i++) {
            const a0 = i * step + this._spin * 6;
            const mid = Math.sin(a0 + step * 0.5);
            if ((mid > 0) !== far) continue;
            const bin = data[4 + ((i * 1.35) | 0)] / 255;
            const beam = 0.45 + 1.0 * (0.5 - 0.5 * mid);
            const alpha = Math.min(0.95, (0.10 + bin * 0.75) * beam);
            if (alpha < 0.03) continue;
            const ci = Math.min(63, ((1 - Math.min(1, 0.55 + bin * 0.6)) * 63) | 0) * 3;
            ctx.strokeStyle = `rgba(${lut[ci]}, ${lut[ci + 1]}, ${lut[ci + 2]}, ${alpha})`;
            ctx.lineWidth = 1.2 + bin * 5.5;
            ctx.beginPath();
            ctx.ellipse(cx, cy, innerR, innerR * sinT, 0, a0, a0 + step * 1.05);
            ctx.stroke();
        }
    }

    /**
     * One half of the disk. `far` is the side behind the hole — it also paints the
     * halo: light from back there is bent over the top and under the bottom.
     */
    _drawDiskHalf(ctx, far, data, cx, cy, rs, innerR, maxR, sinT, lut, rings, bass, d) {
        ctx.globalCompositeOperation = 'lighter';
        const span = maxR - innerR;

        const step = this._detailStep;
        for (let i = 0; i < this.DISK_COUNT; i += step) {
            const s = i * 5;
            const baseR = d[s + 1];
            const th = d[s + 0];
            const sinA = Math.sin(th);
            if ((sinA > 0) !== far) continue;

            const cosA = Math.cos(th);
            const bin = data[d[s + 2] | 0] / 255;
            // Inner rim collapses on bass; the loudest bins push their ring outwards.
            const rNorm = baseR * (1 - bass * 0.10) + bin * 0.045;
            const R = innerR + rNorm * span;

            const px = cx + cosA * R;
            const py = cy + sinA * R * sinT;

            // Shock rings from the beat, travelling outwards.
            let shock = 0;
            for (let k = 0; k < this.RING_COUNT; k++) {
                const life = rings[k * 2 + 1];
                if (life <= 0.01) continue;
                const band = Math.abs(rNorm - rings[k * 2]);
                if (band < 0.08) shock += (1 - band / 0.08) * life;
            }

            // Doppler beaming: the side sweeping towards the camera burns brighter.
            const beam = 0.40 + 1.05 * (0.5 - 0.5 * sinA);
            // Floor the heat: the outer disk should stay turquoise, never muddy indigo.
            const heat = Math.max(0.30, Math.min(1, (1 - rNorm) * 0.9 + bin * 0.5 + shock * 0.75));
            const ci = Math.min(63, Math.max(0, ((1 - heat) * 63) | 0)) * 3;
            let alpha = Math.min(0.98, (0.16 + bin * 0.70 + shock * 0.55) * beam * d[s + 4]);
            // The strip crossing the silhouette is the money shot — let it burn.
            if (!far && Math.abs(px - cx) < rs * 1.15) alpha = Math.min(1, alpha * 1.7 + 0.05);
            if (alpha < 0.02) continue;

            // Motion-blurred streak along the orbit — this is what makes it flow.
            const tx = -sinA, ty = cosA * sinT;
            const tl = Math.hypot(tx, ty) || 1;
            const len = (4 + bin * 16 + shock * 10) * (1.25 - rNorm * 0.55);
            const r = lut[ci], g = lut[ci + 1], b = lut[ci + 2];
            ctx.strokeStyle = `rgba(${r}, ${g}, ${b}, ${alpha})`;
            ctx.lineWidth = 0.7 + bin * 2.4 + shock * 1.8;
            ctx.beginPath();
            ctx.moveTo(px, py);
            ctx.lineTo(px + (tx / tl) * len, py + (ty / tl) * len);
            ctx.stroke();

        }
    }

    /**
     * The halo: light from the far side of the disk is bent around the hole and
     * arrives in front of it, so it is drawn after the horizon as arcs hugging the
     * photon ring — bright over the top, faint underneath.
     */
    _drawHalo(ctx, data, cx, cy, rs, lut, bass) {
        const d = this.disk;
        const step = this._detailStep;
        ctx.globalCompositeOperation = 'lighter';
        for (let i = 0; i < this.DISK_COUNT; i += step) {
            const s = i * 5;
            const th = d[s + 0];
            const sinA = Math.sin(th);
            if (sinA <= 0) continue;                 // far half only

            const bin = data[d[s + 2] | 0] / 255;
            const rNorm = d[s + 1] * (1 - bass * 0.10) + bin * 0.045;
            const hR = rs * (1.22 + rNorm * 0.95);
            const cosP = Math.cos(th);
            const hx = cx + cosP * hR;
            const hy = cy - Math.abs(sinA) * hR * 0.78;

            // Never paint inside the horizon — that light is gone.
            const hdx = hx - cx, hdy = hy - cy;
            if (hdx * hdx + hdy * hdy < rs * rs * 1.21) continue;

            const alpha = Math.min(0.9, (0.12 + bin * 0.7) * (0.5 + sinA * 0.6));
            if (alpha < 0.03) continue;
            // Halo light is the hot inner side of the disk — keep it bright, never indigo.
            const heat = Math.max(0.42, Math.min(1, (1 - rNorm) * 0.85 + bin * 0.5));
            const ci = Math.min(63, Math.max(0, ((1 - heat) * 63) | 0)) * 3;
            const r = lut[ci], g = lut[ci + 1], b = lut[ci + 2];
            const len = 3 + bin * 9;

            ctx.strokeStyle = `rgba(${r}, ${g}, ${b}, ${alpha})`;
            ctx.lineWidth = 0.7 + bin * 2;
            ctx.beginPath();
            ctx.moveTo(hx, hy);
            ctx.lineTo(hx - sinA * len * 0.2 - cosP * len * 0.1, hy - len * 0.12);
            ctx.stroke();

            const hb = alpha * 0.28;
            const hyBot = cy + Math.abs(sinA) * hR * 0.72;
            if (hb > 0.03 && (hyBot - cy) * (hyBot - cy) + hdx * hdx > rs * rs * 1.21) {
                ctx.strokeStyle = `rgba(${r}, ${g}, ${b}, ${hb})`;
                ctx.lineWidth = 0.6 + bin * 1.2;
                ctx.beginPath();
                ctx.moveTo(hx, hyBot);
                ctx.lineTo(hx - sinA * len * 0.15, hyBot + len * 0.1);
                ctx.stroke();
            }
        }
    }
}
