const MIDI_LOW = 21;
const MIDI_HIGH = 108;
const KEY_COUNT = MIDI_HIGH - MIDI_LOW + 1;
const WHITE_COUNT = 52;
const BLACK_SEMITONES = new Set([1, 3, 6, 8, 10]);

export class Piano88Visualizer {
    static label = 'Grand Piano 88';
    static type = 'bar';
    // Keys are drawn, not glowed: the canvas must not be dimmed to 45% and
    // screen-blended like a spectrum. The page reads this and styles the canvas.
    static opaque = true;

    constructor(canvas, analyser, audioCtx) {
        this.canvas = canvas;
        this.ctx = canvas.getContext('2d', { alpha: true });
        this.analyser = analyser;
        this.audioCtx = audioCtx;
        this.type = 'bar';
        this.freqData = new Uint8Array(this.analyser.frequencyBinCount);

        this.levels = new Float32Array(KEY_COUNT);
        this.prevLevels = new Float32Array(KEY_COUNT);
        this.rawLevels = new Float32Array(KEY_COUNT);
        this.peakMask = new Float32Array(KEY_COUNT);
        this.peakAge = new Float32Array(KEY_COUNT);

        this.keys = this._buildKeyMap();
        this.binRanges = this._buildBinRanges();

        this.particles = [];
        this._pool = [];

        this._cachedW = 0;
        this._cachedH = 0;
        this._layout = null;
        this._whiteSprite = null;
        this._blackSprite = null;
        this._bodySprite = null;
        this._time = 0;
        this.isActive = false;
    }

    _buildKeyMap() {
        const keys = new Array(KEY_COUNT);
        for (let i = 0; i < KEY_COUNT; i++) {
            const midi = MIDI_LOW + i;
            const isBlack = BLACK_SEMITONES.has(midi % 12);
            keys[i] = {
                midi,
                freq: 440 * Math.pow(2, (midi - 69) / 12),
                isBlack,
            };
        }
        return keys;
    }

    _buildBinRanges() {
        const actx = this.analyser.context;
        const sampleRate = (actx && actx.sampleRate) || 48000;
        const fftSize = this.analyser.fftSize;
        const hzPerBin = sampleRate / fftSize;
        const binCount = this.analyser.frequencyBinCount;
        const halfSemiLo = Math.pow(2, -0.5 / 12);
        const halfSemiHi = Math.pow(2, 0.5 / 12);

        const ranges = new Array(KEY_COUNT);
        for (let i = 0; i < KEY_COUNT; i++) {
            const f = this.keys[i].freq;
            let a = Math.max(1, Math.floor((f * halfSemiLo) / hzPerBin));
            let b = Math.min(binCount, Math.ceil((f * halfSemiHi) / hzPerBin));
            if (b <= a) b = a + 1;
            if (a >= binCount) { a = binCount - 1; b = binCount; }
            ranges[i] = [a, b];
        }
        return ranges;
    }

    _ensureLayout() {
        const w = this.canvas.width;
        const h = this.canvas.height;
        if (w === this._cachedW && h === this._cachedH && this._layout) return;
        if (w <= 0 || h <= 0) return;
        this._cachedW = w;
        this._cachedH = h;
        this._buildLayout(w, h);
        this._buildSprites();
    }

    _buildLayout(w, h) {
        const isCompact = h < 220;
        const whiteW = w / WHITE_COUNT;

        let keyboardH;
        let keyboardTop;
        let bodyHeight;

        if (isCompact) {
            keyboardH = h;
            keyboardTop = 0;
            bodyHeight = 0;
        } else {
            keyboardH = Math.min(h * 0.55, h - 80);
            keyboardH = Math.max(180, keyboardH);
            keyboardTop = h - keyboardH;
            bodyHeight = keyboardTop;
        }

        const whiteH = keyboardH;
        const blackW = whiteW * 0.6;
        const blackH = keyboardH * 0.62;
        const keyboardBottom = h;

        this._layout = {
            w, h, isCompact,
            keyboardTop, keyboardBottom, keyboardH,
            whiteW, whiteH, blackW, blackH,
            bodyTop: 0, bodyBottom: keyboardTop, bodyHeight,
            pressScale: Math.max(1, whiteH * 0.018),
            blackPressScale: Math.max(0.6, blackH * 0.02),
        };
    }

    _roundRectPath(ctx, x, y, w, h, r) {
        const rr = Math.max(0, Math.min(r, Math.min(w, h) / 2));
        ctx.beginPath();
        ctx.moveTo(x + rr, y);
        ctx.lineTo(x + w - rr, y);
        ctx.quadraticCurveTo(x + w, y, x + w, y + rr);
        ctx.lineTo(x + w, y + h - rr);
        ctx.quadraticCurveTo(x + w, y + h, x + w - rr, y + h);
        ctx.lineTo(x + rr, y + h);
        ctx.quadraticCurveTo(x, y + h, x, y + h - rr);
        ctx.lineTo(x, y + rr);
        ctx.quadraticCurveTo(x, y, x + rr, y);
        ctx.closePath();
    }

    _buildSprites() {
        const { whiteW, whiteH, blackW, blackH, w, bodyHeight } = this._layout;

        const ww = Math.max(2, Math.ceil(whiteW));
        const wh = Math.max(2, Math.ceil(whiteH));
        const wc = document.createElement('canvas');
        wc.width = ww;
        wc.height = wh;
        const wctx = wc.getContext('2d');
        const wg = wctx.createLinearGradient(0, 0, 0, wh);
        wg.addColorStop(0, '#fffdf5');
        wg.addColorStop(0.5, '#f4ecd8');
        wg.addColorStop(0.88, '#e2d8bf');
        wg.addColorStop(1, '#b9b09a');
        wctx.fillStyle = wg;
        wctx.fillRect(0, 0, ww, wh);
        const sg = wctx.createLinearGradient(0, 0, ww, 0);
        sg.addColorStop(0, 'rgba(255,255,255,0.18)');
        sg.addColorStop(0.08, 'rgba(0,0,0,0)');
        sg.addColorStop(0.92, 'rgba(0,0,0,0)');
        sg.addColorStop(1, 'rgba(0,0,0,0.28)');
        wctx.fillStyle = sg;
        wctx.fillRect(0, 0, ww, wh);
        const edgeH = Math.max(2, Math.min(10, wh * 0.08));
        const eg = wctx.createLinearGradient(0, wh - edgeH, 0, wh);
        eg.addColorStop(0, 'rgba(0,0,0,0)');
        eg.addColorStop(0.7, 'rgba(0,0,0,0.35)');
        eg.addColorStop(1, 'rgba(0,0,0,0.7)');
        wctx.fillStyle = eg;
        wctx.fillRect(0, wh - edgeH, ww, edgeH);
        wctx.fillStyle = 'rgba(255,255,255,0.55)';
        wctx.fillRect(0, 0, ww, Math.max(1, wh * 0.015));
        wctx.fillStyle = 'rgba(0,0,0,0.35)';
        wctx.fillRect(ww - 1, 0, 1, wh);
        this._whiteSprite = wc;

        const bw = Math.max(2, Math.ceil(blackW));
        const bh = Math.max(2, Math.ceil(blackH));
        const bc = document.createElement('canvas');
        bc.width = bw;
        bc.height = bh;
        const bctx = bc.getContext('2d');
        const radius = Math.min(3, bw * 0.18);
        bctx.fillStyle = '#000';
        this._roundRectPath(bctx, 0, 0, bw, bh, radius);
        bctx.fill();
        const bg = bctx.createLinearGradient(0, 0, 0, bh);
        bg.addColorStop(0, '#3a3a3a');
        bg.addColorStop(0.18, '#1f1f1f');
        bg.addColorStop(0.55, '#0c0c0c');
        bg.addColorStop(0.92, '#000000');
        bg.addColorStop(0.96, '#262626');
        bg.addColorStop(1, '#181818');
        bctx.fillStyle = bg;
        this._roundRectPath(bctx, 0, 0, bw, bh, radius);
        bctx.fill();
        const hiH = bh * 0.35;
        const bhg = bctx.createLinearGradient(0, 0, 0, hiH);
        bhg.addColorStop(0, 'rgba(255,255,255,0.28)');
        bhg.addColorStop(1, 'rgba(255,255,255,0)');
        bctx.fillStyle = bhg;
        this._roundRectPath(bctx, 1, 1, bw - 2, hiH, Math.min(2, radius));
        bctx.fill();
        const bsg = bctx.createLinearGradient(0, 0, bw, 0);
        bsg.addColorStop(0, 'rgba(255,255,255,0.06)');
        bsg.addColorStop(0.4, 'rgba(0,0,0,0)');
        bsg.addColorStop(1, 'rgba(0,0,0,0.45)');
        bctx.fillStyle = bsg;
        this._roundRectPath(bctx, 0, 0, bw, bh, radius);
        bctx.fill();
        if (bw > 6) {
            bctx.fillStyle = 'rgba(255,255,255,0.7)';
            bctx.fillRect(bw * 0.2, bh * 0.08, bw * 0.18, 1);
        }
        this._blackSprite = bc;

        if (bodyHeight > 6 && w > 4) {
            const body = document.createElement('canvas');
            body.width = Math.max(2, Math.ceil(w));
            body.height = Math.max(2, Math.ceil(bodyHeight));
            const ictx = body.getContext('2d');
            const lacquer = ictx.createLinearGradient(0, 0, 0, bodyHeight);
            lacquer.addColorStop(0, '#06060a');
            lacquer.addColorStop(0.55, '#181016');
            lacquer.addColorStop(0.9, '#080608');
            lacquer.addColorStop(1, '#000');
            ictx.fillStyle = lacquer;
            ictx.fillRect(0, 0, w, bodyHeight);
            const sweep = ictx.createLinearGradient(w * 0.1, 0, w * 0.9, bodyHeight);
            sweep.addColorStop(0, 'rgba(255,255,255,0)');
            sweep.addColorStop(0.45, 'rgba(255,255,255,0.045)');
            sweep.addColorStop(0.55, 'rgba(255,255,255,0.025)');
            sweep.addColorStop(1, 'rgba(255,255,255,0)');
            ictx.fillStyle = sweep;
            ictx.fillRect(0, 0, w, bodyHeight);
            const lidH = Math.min(38, bodyHeight * 0.18);
            const lid = ictx.createLinearGradient(0, bodyHeight - lidH, 0, bodyHeight);
            lid.addColorStop(0, 'rgba(0,0,0,0)');
            lid.addColorStop(0.6, 'rgba(120, 85, 40, 0.18)');
            lid.addColorStop(1, 'rgba(212, 170, 90, 0.45)');
            ictx.fillStyle = lid;
            ictx.fillRect(0, bodyHeight - lidH, w, lidH);
            ictx.fillStyle = 'rgba(230, 195, 130, 0.85)';
            ictx.fillRect(0, bodyHeight - 2, w, 1.5);
            ictx.fillStyle = 'rgba(0,0,0,0.7)';
            ictx.fillRect(0, bodyHeight - 0.5, w, 0.5);
            this._bodySprite = body;
        } else {
            this._bodySprite = null;
        }
    }

    start() {
        this.isActive = true;
        this.canvas.hidden = false;
    }

    stop() {
        this.isActive = false;
        const w = this.canvas.width;
        const h = this.canvas.height;
        if (w > 0 && h > 0) this.ctx.clearRect(0, 0, w, h);
        this.levels.fill(0);
        this.prevLevels.fill(0);
        this.peakAge.fill(0);
        while (this.particles.length) this._pool.push(this.particles.pop());
    }

    _hueFor(midi) {
        const t = (midi - MIDI_LOW) / (MIDI_HIGH - MIDI_LOW);
        return 215 - t * 200;
    }

    _isPowerSave() {
        return globalThis.__SF_PS_VISUALIZERS__ ?? (localStorage.getItem('sf_ps_visualizers') === 'true');
    }

    _updateLevels() {
        this.analyser.getByteFrequencyData(this.freqData);
        const data = this.freqData;

        let bgSum = 0;
        const bgEnd = Math.min(data.length, 256);
        for (let j = 4; j < bgEnd; j++) bgSum += data[j];
        const bgMean = bgSum / Math.max(1, (bgEnd - 4)) / 255;
        const floor = bgMean * 0.85;

        for (let i = 0; i < KEY_COUNT; i++) {
            const r = this.binRanges[i];
            let peak = 0;
            for (let j = r[0]; j < r[1]; j++) {
                const v = data[j];
                if (v > peak) peak = v;
            }
            const norm = peak / 255;
            const excess = Math.max(0, norm - floor);
            this.rawLevels[i] = Math.pow(excess, 1.6);
        }

        for (let i = 0; i < KEY_COUNT; i++) {
            const c = this.rawLevels[i];
            const l = i > 0 ? this.rawLevels[i - 1] : 0;
            const ll = i > 1 ? this.rawLevels[i - 2] : 0;
            const rr1 = i < KEY_COUNT - 1 ? this.rawLevels[i + 1] : 0;
            const rr2 = i < KEY_COUNT - 2 ? this.rawLevels[i + 2] : 0;
            const localMax = Math.max(l, ll, rr1, rr2);
            let mask;
            if (c >= localMax && c > 0.04) {
                mask = 1.0;
            } else if (c > localMax * 0.8) {
                mask = 0.3;
            } else {
                mask = 0.0;
            }
            this.peakMask[i] = mask;
        }

        for (let i = 0; i < KEY_COUNT; i++) {
            const target = this.rawLevels[i] * this.peakMask[i];
            this.prevLevels[i] = this.levels[i];
            if (target > this.levels[i]) {
                this.levels[i] = this.levels[i] * 0.3 + target * 0.7;
            } else {
                this.levels[i] *= 0.82;
            }
            if (this.peakAge[i] > 0) this.peakAge[i] -= 1;
        }
    }

    _spawnParticles() {
        if (this._isPowerSave()) return;
        if (this._layout.isCompact) return;
        if (this.particles.length > 50) return;
        const { whiteW, blackW, keyboardTop } = this._layout;

        let whiteIdx = 0;
        for (let i = 0; i < KEY_COUNT; i++) {
            const key = this.keys[i];
            const lvl = this.levels[i];
            const burst = lvl - this.prevLevels[i];
            if (burst > 0.22 && lvl > 0.4 && this.peakAge[i] <= 0) {
                this.peakAge[i] = 10;
                let cx;
                if (key.isBlack) {
                    cx = whiteIdx * whiteW;
                } else {
                    cx = whiteIdx * whiteW + whiteW / 2;
                }
                const count = Math.min(2, 1 + Math.floor(burst * 3));
                const hue = this._hueFor(key.midi);
                for (let k = 0; k < count; k++) {
                    const p = this._pool.pop() || {};
                    p.x = cx + (Math.random() - 0.5) * (key.isBlack ? blackW : whiteW) * 0.6;
                    p.y = keyboardTop + Math.random() * 4;
                    p.vx = (Math.random() - 0.5) * 0.7;
                    p.vy = -(0.9 + Math.random() * 1.4);
                    p.age = 0;
                    p.maxLife = 55 + Math.random() * 35;
                    p.size = 1.2 + Math.random() * 1.8;
                    p.hue = hue;
                    this.particles.push(p);
                }
            }
            if (!key.isBlack) whiteIdx++;
        }
    }

    _drawBody(ctx, ps) {
        const { w, bodyHeight, bodyBottom } = this._layout;
        if (bodyHeight <= 0) return;

        if (this._bodySprite) {
            ctx.drawImage(this._bodySprite, 0, 0, w, bodyHeight);
        } else {
            ctx.fillStyle = '#06060a';
            ctx.fillRect(0, 0, w, bodyHeight);
        }

        if (!ps && bodyHeight > 60) {
            ctx.save();
            ctx.globalCompositeOperation = 'lighter';
            const breath = 0.55 + Math.sin(this._time * 0.6) * 0.08;
            const rg = ctx.createRadialGradient(w * 0.5, bodyBottom - 12, 0, w * 0.5, bodyBottom - 12, w * 0.45);
            rg.addColorStop(0, `rgba(255, 200, 120, ${0.04 * breath})`);
            rg.addColorStop(1, 'rgba(255, 200, 120, 0)');
            ctx.fillStyle = rg;
            ctx.fillRect(0, 0, w, bodyHeight);
            ctx.restore();
        }
    }

    _drawReflection(ctx) {
        const { w, whiteW, blackW, blackH, bodyBottom, bodyHeight, keyboardH } = this._layout;
        if (bodyHeight < 60) return;

        ctx.save();
        ctx.globalAlpha = 0.22;
        ctx.translate(0, bodyBottom);
        ctx.scale(1, -1);

        const reflectH = Math.min(bodyHeight * 0.45, keyboardH * 0.35);

        let whiteIdx = 0;
        for (let i = 0; i < KEY_COUNT; i++) {
            const key = this.keys[i];
            if (key.isBlack) continue;
            const x = whiteIdx * whiteW;
            const lvl = this.levels[i];
            const grd = ctx.createLinearGradient(0, 0, 0, reflectH);
            grd.addColorStop(0, 'rgba(220, 210, 185, 0.85)');
            grd.addColorStop(1, 'rgba(40, 36, 30, 0)');
            ctx.fillStyle = grd;
            ctx.fillRect(x + 0.5, 0, whiteW - 1, reflectH);
            if (lvl > 0.2) {
                const hue = this._hueFor(key.midi);
                ctx.fillStyle = `hsla(${hue}, 100%, 65%, ${(lvl - 0.2) * 0.35})`;
                ctx.fillRect(x + 0.5, 0, whiteW - 1, reflectH * 0.6);
            }
            whiteIdx++;
        }

        whiteIdx = 0;
        for (let i = 0; i < KEY_COUNT; i++) {
            const key = this.keys[i];
            if (!key.isBlack) { whiteIdx++; continue; }
            const x = whiteIdx * whiteW - blackW / 2;
            const blackReflectH = Math.min(reflectH, blackH * 0.55);
            const grd = ctx.createLinearGradient(0, 0, 0, blackReflectH);
            grd.addColorStop(0, 'rgba(15,15,15,0.9)');
            grd.addColorStop(1, 'rgba(0,0,0,0)');
            ctx.fillStyle = grd;
            ctx.fillRect(x, 0, blackW, blackReflectH);
        }

        ctx.globalCompositeOperation = 'destination-out';
        const fade = ctx.createLinearGradient(0, 0, 0, reflectH);
        fade.addColorStop(0, 'rgba(0,0,0,0.15)');
        fade.addColorStop(1, 'rgba(0,0,0,1)');
        ctx.fillStyle = fade;
        ctx.fillRect(0, 0, w, reflectH);

        ctx.restore();
    }

    _drawGlowHalo(ctx) {
        const { whiteW, blackW, keyboardTop, isCompact } = this._layout;
        if (isCompact) return;
        ctx.save();
        ctx.globalCompositeOperation = 'lighter';
        let whiteIdx = 0;
        for (let i = 0; i < KEY_COUNT; i++) {
            const key = this.keys[i];
            const lvl = this.levels[i];
            if (lvl > 0.4) {
                let cx;
                if (key.isBlack) {
                    cx = whiteIdx * whiteW;
                } else {
                    cx = whiteIdx * whiteW + whiteW / 2;
                }
                const hue = this._hueFor(key.midi);
                const intensity = (lvl - 0.4) / 0.6;
                const radius = (key.isBlack ? blackW : whiteW) * (0.9 + intensity * 0.8);
                const cy = keyboardTop;
                const rg = ctx.createRadialGradient(cx, cy, 0, cx, cy, radius);
                rg.addColorStop(0, `hsla(${hue}, 100%, 72%, ${intensity * 0.3})`);
                rg.addColorStop(0.5, `hsla(${hue}, 100%, 60%, ${intensity * 0.1})`);
                rg.addColorStop(1, `hsla(${hue}, 100%, 50%, 0)`);
                ctx.fillStyle = rg;
                ctx.fillRect(cx - radius, cy - radius * 0.9, radius * 2, radius * 1.2);
            }
            if (!key.isBlack) whiteIdx++;
        }
        ctx.restore();
    }

    _drawWhiteKeys(ctx, ps) {
        const { whiteW, whiteH, keyboardTop, pressScale } = this._layout;
        const sprite = this._whiteSprite;
        let whiteIdx = 0;
        for (let i = 0; i < KEY_COUNT; i++) {
            const key = this.keys[i];
            if (key.isBlack) continue;
            const lvl = this.levels[i];
            const press = lvl * pressScale;
            const x = whiteIdx * whiteW;
            const y = keyboardTop + press;
            const h = whiteH - press;

            if (sprite && h > 1) ctx.drawImage(sprite, x, y, whiteW, h);

            if (lvl > 0.12) {
                const hue = this._hueFor(key.midi);
                const glowH = whiteH * (0.2 + lvl * 0.35);
                const glowY = y + h - glowH;
                const grad = ctx.createLinearGradient(0, glowY, 0, glowY + glowH);
                grad.addColorStop(0, `hsla(${hue}, 100%, 75%, 0)`);
                grad.addColorStop(0.7, `hsla(${hue}, 95%, 62%, ${lvl * 0.25})`);
                grad.addColorStop(1, `hsla(${hue}, 100%, 68%, ${lvl * 0.55})`);
                ctx.fillStyle = grad;
                ctx.fillRect(x, glowY, whiteW - 1, glowH);

                if (!ps && lvl > 0.3) {
                    ctx.save();
                    ctx.globalCompositeOperation = 'lighter';
                    ctx.fillStyle = `hsla(${hue}, 100%, 82%, ${(lvl - 0.3) * 0.4})`;
                    ctx.fillRect(x, y - 0.5, whiteW - 1, 2);
                    ctx.restore();
                }
            }

            whiteIdx++;
        }
    }

    _drawBlackKeys(ctx, ps) {
        const { whiteW, blackW, blackH, keyboardTop, blackPressScale } = this._layout;
        const sprite = this._blackSprite;
        let whiteIdx = 0;
        for (let i = 0; i < KEY_COUNT; i++) {
            const key = this.keys[i];
            if (!key.isBlack) { whiteIdx++; continue; }
            const lvl = this.levels[i];
            const press = lvl * blackPressScale;
            const x = whiteIdx * whiteW - blackW / 2;
            const y = keyboardTop + press;
            const h = blackH - press;

            if (sprite && h > 1) ctx.drawImage(sprite, x, y, blackW, h);

            if (lvl > 0.12) {
                const hue = this._hueFor(key.midi);
                ctx.save();
                ctx.globalCompositeOperation = 'lighter';
                const grad = ctx.createLinearGradient(0, y, 0, y + h);
                grad.addColorStop(0, `hsla(${hue}, 100%, 70%, 0)`);
                grad.addColorStop(0.6, `hsla(${hue}, 100%, 55%, ${lvl * 0.3})`);
                grad.addColorStop(1, `hsla(${hue}, 100%, 65%, ${lvl * 0.7})`);
                ctx.fillStyle = grad;
                const r = Math.min(2.5, blackW * 0.2);
                this._roundRectPath(ctx, x + 1, y + 1, blackW - 2, h - 2, r);
                ctx.fill();

                if (!ps && lvl > 0.3) {
                    ctx.fillStyle = `hsla(${hue}, 100%, 78%, ${(lvl - 0.3) * 0.45})`;
                    ctx.fillRect(x, y - 1, blackW, 2);
                }
                ctx.restore();
            }
        }
    }

    _drawParticles(ctx, ps) {
        if (ps) return;
        if (this.particles.length === 0) return;
        ctx.save();
        ctx.globalCompositeOperation = 'lighter';
        for (let i = this.particles.length - 1; i >= 0; i--) {
            const p = this.particles[i];
            p.age++;
            if (p.age > p.maxLife || p.y < -10) {
                this.particles.splice(i, 1);
                this._pool.push(p);
                continue;
            }
            p.x += p.vx;
            p.y += p.vy;
            p.vy *= 0.985;
            p.vy -= 0.004;
            p.vx *= 0.99;
            const t = p.age / p.maxLife;
            const alpha = (1 - t) * 0.9;
            const r = p.size * (1 - t * 0.4);
            const rg = ctx.createRadialGradient(p.x, p.y, 0, p.x, p.y, r * 4);
            rg.addColorStop(0, `hsla(${p.hue}, 100%, 75%, ${alpha})`);
            rg.addColorStop(0.4, `hsla(${p.hue}, 100%, 60%, ${alpha * 0.5})`);
            rg.addColorStop(1, `hsla(${p.hue}, 100%, 50%, 0)`);
            ctx.fillStyle = rg;
            ctx.fillRect(p.x - r * 4, p.y - r * 4, r * 8, r * 8);
        }
        ctx.restore();
    }

    _drawPlate(ctx) {
        const { w, bodyHeight } = this._layout;
        if (bodyHeight < 100) return;
        const cx = w / 2;
        const py = bodyHeight * 0.42;
        ctx.save();
        ctx.globalAlpha = 0.55;
        ctx.fillStyle = 'rgba(212, 175, 100, 0.85)';
        ctx.font = `${Math.max(12, Math.min(22, bodyHeight * 0.06))}px "Cormorant Garamond", "Times New Roman", serif`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText('SonaFlow', cx, py);
        ctx.fillStyle = 'rgba(212, 175, 100, 0.5)';
        ctx.fillRect(cx - 60, py + 14, 120, 0.6);
        ctx.restore();
    }

    render() {
        if (!this.isActive) return;
        this._ensureLayout();
        if (!this._layout) return;
        const ctx = this.ctx;
        const { w, h, isCompact } = this._layout;
        const ps = this._isPowerSave();

        this._time += 0.016;
        this._updateLevels();
        this._spawnParticles();

        ctx.clearRect(0, 0, w, h);

        if (!isCompact) {
            this._drawBody(ctx, ps);
            if (!ps) this._drawPlate(ctx);
            if (!ps) this._drawGlowHalo(ctx);
            if (!ps) this._drawReflection(ctx);
        }
        this._drawWhiteKeys(ctx, ps);
        this._drawBlackKeys(ctx, ps);
        if (!isCompact) this._drawParticles(ctx, ps);
    }
}
