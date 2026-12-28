/**
 * Neon Dancers Visualizer v3
 * Dancers actually dance: walk, wave, jump, nod, and trigger beat gestures.
 * Road lanes light up as a mirrored 3D spectrum: bass down the middle, highs at the sides.
 */
export class NeonDancersVisualizer {
    static label = 'Neon Dancers';
    static type = 'bar';

    constructor(canvas, analyser) {
        this.canvas = canvas;
        this.ctx = canvas.getContext('2d', { alpha: true });
        this.analyser = analyser;
        this.freqData = new Uint8Array(this.analyser.frequencyBinCount);

        this.dancerCount = 5;
        this.dancers = [];
        this._initDancers();

        this._beatPulse = 0;
        this._beatHold = 0;
        this._prevBass = 0;
        this._bassEnvelope = 0;
        this._midEnvelope = 0;
        this._highEnvelope = 0;
        this._hue = 280;
        this._gridOffset = 0;
        this._lanes = null;           // Spectrum lanes, rebuilt on resize
        this._lastTime = performance.now();
        this._beatCount = 0;          // Beat counter for gesture switching
        this._particles = [];         // Beat sparks
        this._flashAlpha = 0;         // Screen flash
    }

    _initDancers() {
        const styles = ['jumper', 'sway', 'twist', 'robot', 'groove'];
        for (let i = 0; i < this.dancerCount; i++) {
            this.dancers.push({
                phase: Math.random() * Math.PI * 2,
                phaseSpeed: 0.005 + Math.random() * 0.004,
                style: styles[i % styles.length],
                size: 24 + Math.random() * 6,
                // Jump physics
                y: 0, vy: 0, squash: 1,
                // Horizontal movement (stepping)
                xOffset: 0, vxOffset: 0,
                // Body tilting
                tilt: 0, tiltVel: 0,
                headTilt: 0, headTiltVel: 0,
                // Energy and reactivity
                energy: 0,
                beatOffset: Math.random() * 0.3,
                // Gestures (change on beats)
                gesture: 'idle',          // idle | armsUp | floss | spin | clap | point
                gestureTimer: 0,
                gestureSeed: Math.random()
            });
        }
    }

    start() {}
    stop() {
        this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
        this._particles = [];
    }
    
    dispose() {
        this.stop();
        this._particles = [];
    }


    render() {
        const ctx = this.ctx;
        const w = this.canvas.width;
        const h = this.canvas.height;
        const data = this.freqData;

        const now = performance.now();
        const dt = Math.min(50, now - this._lastTime) / 16.67;
        this._lastTime = now;

        this.analyser.getByteFrequencyData(data);

        // === Audio Spectrum Analysis ===
        let bassSum = 0, midSum = 0, highSum = 0;
        for (let i = 2; i <= 6; i++) bassSum += data[i];
        for (let i = 10; i <= 40; i++) midSum += data[i];
        for (let i = 60; i <= 120; i++) highSum += data[i];
        const bassEnergy = bassSum / (5 * 255);
        const midEnergy = midSum / (31 * 255);
        const highEnergy = highSum / (61 * 255);

        this._bassEnvelope += (bassEnergy - this._bassEnvelope) * 0.05 * dt;
        this._midEnvelope  += (midEnergy  - this._midEnvelope)  * 0.08 * dt;
        this._highEnvelope += (highEnergy - this._highEnvelope) * 0.12 * dt;

        // Beat detection
        const beatThreshold = this._bassEnvelope * 0.4 + 0.08;
        const isBeat = (bassEnergy - this._prevBass) > beatThreshold && bassEnergy > 0.25;
        if (isBeat) {
            this._beatPulse = 1.0;
            this._beatHold = 1.0;
            this._hue = (this._hue + 12) % 360;
            this._beatCount++;
            this._flashAlpha = 0.15 + bassEnergy * 0.2;
            this._spawnParticles(w, h, bassEnergy);
            this._triggerGestures();
        }
        this._prevBass = this._prevBass * 0.7 + bassEnergy * 0.3;
        this._beatPulse *= Math.pow(0.82, dt);
        this._beatHold *= Math.pow(0.94, dt);
        this._flashAlpha *= Math.pow(0.85, dt);

        ctx.clearRect(0, 0, w, h);
        this._drawGrid(ctx, w, h, this._bassEnvelope, data, dt);
        this._drawParticles(ctx, dt);

        // Screen flash on beat
        if (this._flashAlpha > 0.01) {
            ctx.fillStyle = `hsla(${this._hue}, 100%, 60%, ${this._flashAlpha})`;
            ctx.fillRect(0, 0, w, h);
        }

        // === Dancers ===
        const spacing = w / (this.dancerCount + 1);
        const binStep = Math.floor(data.length / (this.dancerCount * 3));

        this.dancers.forEach((d, i) => {
            const baseX = spacing * (i + 1);
            const freqIdx = 3 + (i * binStep);
            const rawVal = data[freqIdx] / 255;

            d.energy += (rawVal - d.energy) * 0.18 * dt;
            d.phase += d.phaseSpeed * dt * (1 + this._bassEnvelope * 1.5 + d.energy);

            // === Jump Physics ===
            const beatForce = this._beatPulse > 0.7 - d.beatOffset ? this._beatPulse : 0;
            if (beatForce > 0.5 && d.y > -2) {
                const power = 2.5 + d.energy * 3 + (d.style === 'jumper' ? 2.5 : 0) + this._bassEnvelope * 2;
                d.vy = -power;
            }
            d.vy += 0.38 * dt;
            d.y += d.vy * dt;
            if (d.y >= 0) {
                if (d.vy > 1.5) d.squash = Math.min(1.5, 1 + d.vy * 0.12);
                d.y = 0;
                d.vy = 0;
            }
            d.squash += (1 - d.squash) * 0.2 * dt;

            // === Side Steps ===
            // Dancer sways left/right to the phase rhythm + beat impulse
            const targetX = Math.sin(d.phase * 1.5) * (8 + d.energy * 12 + this._beatHold * 10);
            d.vxOffset += (targetX - d.xOffset) * 0.05 * dt;
            d.vxOffset *= Math.pow(0.88, dt);
            d.xOffset += d.vxOffset * dt;

            // === Body & Head Tilts ===
            const targetTilt = this._getStyleTilt(d, i);
            d.tiltVel += (targetTilt - d.tilt) * 0.08 * dt;
            d.tiltVel *= Math.pow(0.85, dt);
            d.tilt += d.tiltVel * dt;

            // Head nods (independent from body, faster on hi-hats)
            const targetHeadTilt = Math.sin(d.phase * 3 + i) * 0.3 * (d.energy + this._highEnvelope);
            d.headTiltVel += (targetHeadTilt - d.headTilt) * 0.12 * dt;
            d.headTiltVel *= Math.pow(0.8, dt);
            d.headTilt += d.headTiltVel * dt;

            // === Gestures ===
            d.gestureTimer -= dt;
            if (d.gestureTimer <= 0) d.gesture = 'idle';

            // Coordinates
            const groundY = h - 15;
            const x = baseX + d.xOffset;
            const baseSize = d.size * d.squash;
            const bodyH = baseSize * (2 - d.squash);
            const headR = baseSize * 0.32;
            const hipY = groundY + d.y;
            const neckY = hipY - bodyH;

            // Color
            const lightness = 55 + d.energy * 25 + this._beatHold * 15;
            const color = `hsl(${(this._hue + i * 35) % 360}, 100%, ${Math.min(85, lightness)}%)`;

            ctx.save();
            ctx.shadowBlur = 12 + d.energy * 22 + this._beatHold * 18;
            ctx.shadowColor = color;
            ctx.strokeStyle = color;
            ctx.fillStyle = color;
            ctx.lineWidth = 2.5 + this._beatHold * 1;
            ctx.lineCap = 'round';
            ctx.lineJoin = 'round';

            ctx.translate(x, hipY);
            ctx.rotate(d.tilt);

            this._drawSkeleton(ctx, d, bodyH, headR, neckY - hipY);

            ctx.restore();
        });
    }

    _triggerGestures() {
        // On each beat, a subset of dancers receive a random gesture
        const gestures = ['armsUp', 'floss', 'spin', 'clap', 'point'];
        this.dancers.forEach(d => {
            if (Math.random() < 0.35) {
                d.gesture = gestures[Math.floor(Math.random() * gestures.length)];
                d.gestureTimer = 15 + Math.random() * 20; // ~0.25-0.6 sec
            }
        });
    }

    _spawnParticles(w, h, energy) {
        const count = Math.floor(8 + energy * 20);
        for (let i = 0; i < count; i++) {
            this._particles.push({
                x: Math.random() * w,
                y: h - 10 - Math.random() * 30,
                vx: (Math.random() - 0.5) * 4,
                vy: -2 - Math.random() * 4,
                life: 1,
                hue: (this._hue + Math.random() * 60) % 360
            });
        }
        if (this._particles.length > 200) {
            this._particles.splice(0, this._particles.length - 200);
        }
    }

    _drawParticles(ctx, dt) {
        ctx.save();
        for (let i = this._particles.length - 1; i >= 0; i--) {
            const p = this._particles[i];
            p.x += p.vx * dt;
            p.y += p.vy * dt;
            p.vy += 0.15 * dt;
            p.life -= 0.025 * dt;
            if (p.life <= 0) {
                this._particles.splice(i, 1);
                continue;
            }
            ctx.globalAlpha = p.life;
            ctx.fillStyle = `hsl(${p.hue}, 100%, 65%)`;
            ctx.shadowBlur = 8;
            ctx.shadowColor = ctx.fillStyle;
            ctx.beginPath();
            ctx.arc(p.x, p.y, 1.5 + p.life, 0, Math.PI * 2);
            ctx.fill();
        }
        ctx.restore();
    }

    _getStyleTilt(d, i) {
        const e = d.energy + this._beatHold * 0.6;
        switch (d.style) {
            case 'sway':   return Math.sin(d.phase * 2) * 0.35 * e;
            case 'twist':  return Math.sin(d.phase * 3) * 0.2 * e;
            case 'robot':  return Math.round(Math.sin(d.phase * 2) * 2) * 0.1 * e;
            case 'groove': return Math.sin(d.phase * 1.5) * 0.4 * e;
            case 'jumper': return Math.sin(d.phase) * 0.15 * e;
            default:       return 0;
        }
    }

    _drawSkeleton(ctx, d, bodyH, headR, neckOffsetY) {
        const e = d.energy;
        const beat = this._beatHold;
        const phase = d.phase;
        const high = this._highEnvelope;

        // === Base Style Movements ===
        let armRaise, armSwing, legSwing, armSpread;
        switch (d.style) {
            case 'jumper':
                armRaise = beat * 1.4 + e * 0.6;
                armSwing = Math.sin(phase * 4) * 0.4;
                armSpread = 0.2;
                legSwing = Math.sin(phase * 4) * 0.25;
                break;
            case 'sway':
                armRaise = 0.4 + e * 0.5 + beat * 0.3;
                armSwing = Math.sin(phase * 2) * 0.8;
                armSpread = 0.4 + e * 0.3;
                legSwing = Math.sin(phase * 2) * 0.2;
                break;
            case 'twist':
                armRaise = 0.6 + e * 0.4;
                armSwing = Math.sin(phase * 3) * 1.0;
                armSpread = 0.5;
                legSwing = -Math.sin(phase * 3) * 0.35;
                break;
            case 'robot':
                armRaise = Math.round(Math.sin(phase * 2) * 2) * 0.5 + 0.5;
                armSwing = Math.round(Math.sin(phase * 2.5) * 2) * 0.4;
                armSpread = 0.3;
                legSwing = Math.round(Math.sin(phase * 2) * 2) * 0.2;
                break;
            case 'groove':
            default:
                armRaise = 0.5 + e * 0.7 + beat * 0.5;
                armSwing = Math.sin(phase * 2.2) * 0.7;
                armSpread = 0.4 + Math.sin(phase) * 0.2;
                legSwing = Math.cos(phase * 2.2) * 0.3;
        }

        // === Apply Gestures over Base Movement ===
        let lArmOverride = null, rArmOverride = null;
        if (d.gesture === 'armsUp') {
            // Both arms straight up
            lArmOverride = { sh: Math.PI, fore: 0 };
            rArmOverride = { sh: Math.PI, fore: 0 };
        } else if (d.gesture === 'floss') {
            // Arms in counter-phase left-right (floss)
            const f = Math.sin(d.gestureTimer * 0.5) * 0.8;
            lArmOverride = { sh: Math.PI / 2 + 0.3 + f, fore: -0.5 };
            rArmOverride = { sh: Math.PI / 2 + 0.3 - f, fore: 0.5 };
        } else if (d.gesture === 'clap') {
            const c = Math.sin(d.gestureTimer * 0.8) * 0.4;
            lArmOverride = { sh: Math.PI / 2 + 0.6 - c, fore: 0.3 };
            rArmOverride = { sh: Math.PI / 2 + 0.6 + c, fore: -0.3 };
        } else if (d.gesture === 'point') {
            // One arm raised diagonally (Saturday Night Fever)
            lArmOverride = { sh: Math.PI * 0.85, fore: -0.2 };
            rArmOverride = { sh: 0.5, fore: 0 };
        } else if (d.gesture === 'spin') {
            // Arms spread out
            lArmOverride = { sh: Math.PI / 2 + 1.3, fore: 0 };
            rArmOverride = { sh: Math.PI / 2 + 1.3, fore: 0 };
        }

        // === Head ===
        const headX = Math.sin(d.headTilt) * headR * 0.3;
        const headY = neckOffsetY - headR + Math.cos(d.headTilt) * 0;
        ctx.save();
        ctx.translate(0, neckOffsetY);
        ctx.rotate(d.headTilt);
        ctx.beginPath();
        ctx.arc(0, -headR, headR, 0, Math.PI * 2);
        ctx.stroke();
        // Eyes
        ctx.beginPath();
        ctx.arc(-headR * 0.3, -headR, 1.6, 0, Math.PI * 2);
        ctx.arc(headR * 0.3, -headR, 1.6, 0, Math.PI * 2);
        ctx.fill();
        // Mouth opens on loud frequencies
        if (e > 0.4 || beat > 0.5) {
            ctx.beginPath();
            ctx.arc(0, -headR * 0.5, 2 + e * 2, 0, Math.PI * 2);
            ctx.fill();
        }
        ctx.restore();

        // === Spine Wave ===
        const spineSegs = 3;
        ctx.beginPath();
        ctx.moveTo(0, neckOffsetY);
        for (let s = 1; s <= spineSegs; s++) {
            const t = s / spineSegs;
            const sy = neckOffsetY * (1 - t);
            const sx = Math.sin(phase * 2 + t * 2) * 3 * (e + beat * 0.5);
            ctx.lineTo(sx, sy);
        }
        ctx.stroke();

        // === Arms ===
        const shoulderY = neckOffsetY + bodyH * 0.15;
        const shoulderW = bodyH * 0.18;
        const upperArm = bodyH * 0.42;
        const foreArm = bodyH * 0.42;

        // Left
        let lShAngle, lFoldAngle;
        if (lArmOverride) {
            lShAngle = lArmOverride.sh;
            lFoldAngle = lArmOverride.fore;
        } else {
            lShAngle = Math.PI / 2 + armRaise + armSwing + armSpread;
            lFoldAngle = Math.sin(phase * 3) * 0.5 + 0.2;
        }
        this._drawArm(ctx, -shoulderW, shoulderY, lShAngle, lFoldAngle, upperArm, foreArm, -1);

        // Right
        let rShAngle, rFoldAngle;
        if (rArmOverride) {
            rShAngle = rArmOverride.sh;
            rFoldAngle = rArmOverride.fore;
        } else {
            rShAngle = Math.PI / 2 + armRaise - armSwing + armSpread;
            rFoldAngle = -Math.sin(phase * 3) * 0.5 - 0.2;
        }
        this._drawArm(ctx, shoulderW, shoulderY, rShAngle, rFoldAngle, upperArm, foreArm, 1);

        // === Legs ===
        const thigh = bodyH * 0.42;
        const shin = bodyH * 0.42;
        const hipWidth = bodyH * 0.18;
        const kneeBend = 0.35 + (d.squash - 1) * 1.5 + Math.abs(legSwing) * 0.5;

        const lHipAngle = legSwing - 0.05;
        this._drawLeg(ctx, -hipWidth, lHipAngle, lHipAngle - kneeBend, thigh, shin);

        const rHipAngle = -legSwing + 0.05;
        this._drawLeg(ctx, hipWidth, rHipAngle, rHipAngle + kneeBend, thigh, shin);
    }

    _drawArm(ctx, shX, shY, shAngle, foldAngle, upper, fore, side) {
        const elbowX = shX + side * Math.sin(shAngle) * upper;
        const elbowY = shY - Math.cos(shAngle) * upper;
        const handAngle = shAngle + foldAngle;
        const handX = elbowX + side * Math.sin(handAngle) * fore;
        const handY = elbowY - Math.cos(handAngle) * fore;
        ctx.beginPath();
        ctx.moveTo(shX, shY);
        ctx.lineTo(elbowX, elbowY);
        ctx.lineTo(handX, handY);
        ctx.stroke();
        // Hand dot
        ctx.beginPath();
        ctx.arc(handX, handY, 2, 0, Math.PI * 2);
        ctx.fill();
    }

    _drawLeg(ctx, hipX, hipAngle, kneeAngle, thigh, shin) {
        const kneeX = hipX + Math.sin(hipAngle) * thigh;
        const kneeY = Math.cos(hipAngle) * thigh;
        const footX = kneeX + Math.sin(kneeAngle) * shin * 0.7 + Math.sin(hipAngle) * shin * 0.3;
        const footY = kneeY + Math.cos(hipAngle) * shin;
        ctx.beginPath();
        ctx.moveTo(hipX, 0);
        ctx.lineTo(kneeX, kneeY);
        ctx.lineTo(footX, footY);
        ctx.stroke();
    }

    _drawGrid(ctx, w, h, energy, data, dt) {
        const lanes = this._ensureLanes(w, h, data.length);
        this._updateLanes(lanes, data, dt);

        ctx.save();
        // Keep the grid inside the road wedge; the sides stay dark
        ctx.beginPath();
        ctx.moveTo(w / 2, h / 2);
        ctx.lineTo(-w, h);
        ctx.lineTo(w * 2, h);
        ctx.closePath();
        ctx.clip();

        this._drawLaneFills(ctx, lanes, w, h);

        ctx.globalAlpha = 0.12 + energy * 0.3 + this._beatHold * 0.2;
        ctx.strokeStyle = `hsl(${(this._hue + 180) % 360}, 100%, 55%)`;
        ctx.lineWidth = 1 + this._beatHold * 1;

        const gridSize = lanes.gridSize;
        this._gridOffset = (this._gridOffset + 1 + energy * 8) % gridSize;

        for (let x = -w; x < w * 2; x += gridSize) {
            ctx.beginPath();
            ctx.moveTo(w / 2, h / 2);
            ctx.lineTo(x, h);
            ctx.stroke();
        }
        for (let y = h / 2; y < h; y += 10) {
            const pos = y + this._gridOffset;
            if (pos > h) continue;
            ctx.beginPath();
            ctx.moveTo(0, pos);
            ctx.lineTo(w, pos);
            ctx.stroke();
        }
        ctx.restore();
    }

    _ensureLanes(w, h, binCount) {
        const L = this._lanes;
        if (L && L.w === w && L.h === h && L.bins === binCount) return L;

        const gridSize = 30;
        const segs = 24;
        const count = Math.ceil((w * 3) / gridSize);
        // Log frequency axis: a quarter octave per lane, bass at the centre
        const minBin = 2;
        const maxBin = Math.max(minBin + 1, Math.floor(binCount * 0.6));
        const binOf = (u) => Math.round(minBin * Math.pow(maxBin / minBin, u));
        const uOf = (x) => Math.min(1, Math.abs(x - w / 2) / (w / 2));

        const binLo = new Uint16Array(count);
        const binHi = new Uint16Array(count);
        const gain = new Float32Array(count);
        for (let j = 0; j < count; j++) {
            const xa = -w + j * gridSize;
            const xb = xa + gridSize;
            const crossesCenter = xa < w / 2 && xb > w / 2;
            const ua = uOf(xa), ub = uOf(xb);
            const lo = crossesCenter ? 0 : Math.min(ua, ub);
            const hi = Math.max(ua, ub);
            binLo[j] = binOf(lo);
            binHi[j] = Math.max(binLo[j], binOf(hi));
            gain[j] = 1 + hi * 0.3;
        }

        // Rows are tall near the viewer and thin at the horizon
        const segY = new Float32Array(segs + 1);
        for (let k = 0; k <= segs; k++) {
            segY[k] = h - (h / 2) * (1 - Math.pow(1 - k / segs, 1.5));
        }
        const alpha = new Float32Array(segs);
        for (let k = 0; k < segs; k++) alpha[k] = 0.1 + 0.45 * (k / segs);

        this._lanes = {
            w, h, bins: binCount, gridSize, count, segs,
            binLo, binHi, gain,
            level: new Float32Array(count),
            peak: new Float32Array(count),
            active: new Uint8Array(count),
            peakDepth: new Float32Array(count),
            segY, alpha, colors: new Array(segs), tipColor: '', colorHue: -1
        };
        return this._lanes;
    }

    _updateLanes(L, data, dt) {
        const attack = Math.min(1, 0.5 * dt);
        const decay = Math.pow(0.9, dt);
        const maxDepth = 0.88;
        const boost = 0.8 + this._beatHold * 0.3;
        const floor = 0.25;
        for (let j = 0; j < L.count; j++) {
            // Strongest bin in the band, with the analyser noise floor cut off
            let top = 0;
            for (let b = L.binLo[j]; b <= L.binHi[j]; b++) if (data[b] > top) top = data[b];
            const n = Math.max(0, (top / 255 - floor) / (1 - floor));
            const v = Math.min(1, Math.pow(n, 1.2) * L.gain[j]);
            if (v > L.level[j]) L.level[j] += (v - L.level[j]) * attack;
            else L.level[j] *= decay;
            if (L.level[j] > L.peak[j]) L.peak[j] = L.level[j];
            else L.peak[j] = Math.max(0, L.peak[j] - 0.006 * dt);
            L.active[j] = Math.floor(Math.min(maxDepth, L.level[j] * boost) * L.segs);
            L.peakDepth[j] = Math.min(maxDepth, L.peak[j] * boost);
        }
    }

    _drawLaneFills(ctx, L, w, h) {
        const baseHue = (this._hue + 180) % 360;
        if (L.colorHue !== baseHue) {
            L.colorHue = baseHue;
            for (let k = 0; k < L.segs; k++) {
                L.colors[k] = `hsl(${(baseHue + (k / L.segs) * 40) % 360}, 100%, 55%)`;
            }
            L.tipColor = `hsl(${(baseHue + 40) % 360}, 100%, 75%)`;
        }

        const cx = w / 2;
        const half = h / 2;
        const fillRow = (j, k) => {
            const yN = L.segY[k];
            const yF = L.segY[k + 1] + Math.min(1.5, (L.segY[k] - L.segY[k + 1]) * 0.25);
            const fN = (h - yN) / half;
            const fF = (h - yF) / half;
            const xa = -w + j * L.gridSize;
            const xb = xa + L.gridSize;
            const xl0 = xa + (cx - xa) * fN, xr0 = xb + (cx - xb) * fN;
            const xl1 = xa + (cx - xa) * fF, xr1 = xb + (cx - xb) * fF;
            if ((xr0 < 0 && xr1 < 0) || (xl0 > w && xl1 > w)) return;
            ctx.beginPath();
            ctx.moveTo(xl0, yN);
            ctx.lineTo(xr0, yN);
            ctx.lineTo(xr1, yF);
            ctx.lineTo(xl1, yF);
            ctx.closePath();
            ctx.fill();
        };

        ctx.save();
        // Rows outer, lanes inner: one style switch per row
        for (let k = 0; k < L.segs; k++) {
            ctx.fillStyle = L.colors[k];
            ctx.globalAlpha = L.alpha[k];
            for (let j = 0; j < L.count; j++) {
                if (k < L.active[j] - 1) fillRow(j, k);
            }
        }

        // Bright tip on the last active row
        ctx.fillStyle = L.tipColor;
        ctx.globalAlpha = 0.85;
        for (let j = 0; j < L.count; j++) {
            if (L.active[j] > 0) fillRow(j, L.active[j] - 1);
        }

        // Falling peak line
        ctx.strokeStyle = L.tipColor;
        ctx.globalAlpha = 0.6;
        ctx.lineWidth = 1.5;
        for (let j = 0; j < L.count; j++) {
            const p = L.peakDepth[j];
            if (p < 0.06) continue;
            const f = 1 - Math.pow(1 - p, 1.5);
            const y = h - half * f;
            const xa = -w + j * L.gridSize;
            const xb = xa + L.gridSize;
            const xl = xa + (cx - xa) * f, xr = xb + (cx - xb) * f;
            if (xr < 0 || xl > w) continue;
            ctx.beginPath();
            ctx.moveTo(xl + 1, y);
            ctx.lineTo(xr - 1, y);
            ctx.stroke();
        }
        ctx.restore();
    }
}
