/**
 * Lightweight 2D Canvas particle system for Kotone interactions & timeline beats:
 *   - heart (headpat / kiss — gentle sway + rotation)
 *   - sparkle (coin chase / idol cheer / touchdown — rotating 4-point star)
 *   - prop_pop (idol magic micro-halo + 3-6 delicate pale stars for prop summon/dismissal, 360ms)
 *   - brake_dust / dust (soft warm-gray ground puffs for walk-brake turn & touchdown grounding)
 *   - sweat (anime nervous drop for caught_snacking / startled beats)
 *   - glow (penlight warm halo trail)
 *   - anger (pout comic vein mark)
 *   - zzz (sleep floating tilted letters)
 *   - note (musical eighth note for music_groove / cheer)
 *   - yen (spinning golden ¥ token for coin_sparkle / peek_passbook / catch)
 *   - dizzy_star (orbiting cartoon stars above head for bounce_dizzy, supports durationMs)
 *   - pop_ring (expanding bubble burst ring + droplets for speech bubble pop)
 *   - cake (festive confetti ribbons for birthday & milestones)
 *
 * Uses a dirty flag so 0 active particles perform 0 clearRect/draw calls in steady state.
 */

const NOTE_COLORS = ['#59D6C4', '#FFD447', '#D79CE0', '#FF8FB1'];
const CONFETTI_COLORS = ['#FFD447', '#FF7EA8', '#88EBDC', '#D79CE0', '#FFB86C'];
const PROP_POP_STAR_COLORS = ['#FFE46B', '#FFF8D6', '#A8F2E6'];
const BRAKE_DUST_COLORS = ['#DDD8D0', '#E8E3DB', '#D1CCC4'];

export function createParticleSystem(canvas) {
  const ctx = canvas.getContext('2d');
  const particles = [];
  let dirty = true; // Initial clear ensures clean surface on first render frame

  function resize(w, h) {
    const dpr = Math.min((typeof window !== 'undefined' && window.devicePixelRatio) || 1, 2);
    canvas.width = Math.max(1, Math.floor(w * dpr));
    canvas.height = Math.max(1, Math.floor(h * dpr));
    canvas.style.width = `${w}px`;
    canvas.style.height = `${h}px`;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    dirty = true;
  }

  function markDirty() {
    dirty = true;
  }

  function spawn(kind, x, y, count = undefined, opts = {}) {
    if (!kind) return;
    const normKind = kind === 'dust' ? 'brake_dust' : kind;
    const effCount = Number.isFinite(count)
      ? Math.max(1, Math.round(count))
      : (normKind === 'brake_dust' ? 3 : 1);
    const spreadScale = Number.isFinite(opts?.spread) ? Math.max(0, opts.spread) : 1;
    const sizeScale = Number.isFinite(opts?.scale) ? Math.max(0.35, Math.min(2.5, opts.scale)) : 1;
    const customDurSec = Number.isFinite(opts?.durationMs) && opts.durationMs > 0
      ? Math.max(0.12, Math.min(8.0, opts.durationMs / 1000))
      : null;
    const baseVx = Number.isFinite(opts?.vx) ? opts.vx : 0;
    const baseVy = Number.isFinite(opts?.vy) ? opts.vy : 0;
    const colorOverride = typeof opts?.color === 'string' && opts.color ? opts.color : null;
    const resolveLife = (fallbackSec, jitter = 0.14) => {
      if (customDurSec === null) return fallbackSec;
      if (!(jitter > 0)) return customDurSec;
      return customDurSec * (1 - jitter * 0.5 + Math.random() * jitter);
    };
    dirty = true;

    if (normKind === 'prop_pop') {
      const baseLife = customDurSec ?? 0.36;
      const ringRadius = (Number.isFinite(opts?.radius) ? opts.radius : 14) * sizeScale;
      particles.push({
        kind: 'prop_pop_ring',
        x,
        y,
        vx: baseVx * 0.2,
        vy: baseVy * 0.2,
        drag: 3.0,
        size: ringRadius,
        life: 0,
        maxLife: baseLife,
        color: colorOverride || '#FFE57A'
      });
      const starCount = Number.isFinite(opts?.stars)
        ? Math.max(2, Math.min(8, Math.round(opts.stars)))
        : Math.max(3, Math.min(6, effCount >= 3 ? effCount : 3));
      const baseAngle = Math.random() * Math.PI * 2;
      for (let s = 0; s < starCount; s++) {
        const ang = baseAngle + (s / starCount) * Math.PI * 2 + (Math.random() - 0.5) * 0.45;
        const speed = (28 + Math.random() * 24) * sizeScale * Math.max(0.4, spreadScale);
        particles.push({
          kind: 'prop_pop_star',
          x: x + Math.cos(ang) * 4 * sizeScale * spreadScale,
          y: y + Math.sin(ang) * 4 * sizeScale * spreadScale,
          vx: baseVx + Math.cos(ang) * speed,
          vy: baseVy + Math.sin(ang) * speed - 6 * sizeScale,
          drag: 4.8,
          rot: Math.random() * Math.PI,
          vrot: (s % 2 === 0 ? 1 : -1) * (3.2 + Math.random() * 2.4),
          size: (3.6 + Math.random() * 1.8) * sizeScale,
          life: 0,
          maxLife: baseLife * (0.88 + Math.random() * 0.2),
          color: colorOverride || PROP_POP_STAR_COLORS[s % PROP_POP_STAR_COLORS.length]
        });
      }
      return;
    }

    for (let i = 0; i < effCount; i++) {
      const spreadX = (Math.random() - 0.5) * 56 * spreadScale;
      const spreadY = (Math.random() - 0.5) * 28 * spreadScale;

      if (normKind === 'heart') {
        particles.push({
          kind: 'heart',
          x: x + spreadX * 0.6,
          y: y + spreadY * 0.4,
          vx: baseVx + (Math.random() - 0.5) * 34,
          vy: baseVy - 46 - Math.random() * 42,
          drag: 1.6,
          swayAmp: 12 + Math.random() * 14,
          swayFreq: 4 + Math.random() * 2.5,
          phase: Math.random() * Math.PI * 2,
          rot: (Math.random() - 0.5) * 0.35,
          vrot: (Math.random() - 0.5) * 1.1,
          size: (9 + Math.random() * 6) * sizeScale,
          life: 0,
          maxLife: resolveLife(0.95 + Math.random() * 0.38),
          color: colorOverride || (Math.random() > 0.35 ? '#FF7EA8' : '#FFB5C8')
        });
      } else if (normKind === 'sparkle') {
        const angle = Math.random() * Math.PI * 2;
        const speed = (38 + Math.random() * 76) * Math.max(0.65, sizeScale);
        particles.push({
          kind: 'sparkle',
          x: x + spreadX * 0.5,
          y: y + spreadY * 0.5,
          vx: baseVx + Math.cos(angle) * speed,
          vy: baseVy + Math.sin(angle) * speed - 26,
          drag: 2.2,
          gravity: 52,
          rot: Math.random() * Math.PI,
          vrot: (Math.random() > 0.5 ? 1 : -1) * (2.6 + Math.random() * 3.2),
          size: (6 + Math.random() * 7) * sizeScale,
          life: 0,
          maxLife: resolveLife(0.65 + Math.random() * 0.35),
          color: colorOverride || (Math.random() > 0.25 ? '#FFD84D' : '#88EBDC')
        });
      } else if (normKind === 'brake_dust') {
        const dir = Number.isFinite(opts?.dir) && opts.dir !== 0 ? Math.sign(opts.dir) : 0;
        let vxDust;
        let offsetX;
        if (dir !== 0) {
          vxDust = baseVx + dir * (24 + Math.random() * 32) * sizeScale;
          offsetX = dir * (i * 4.5 + Math.random() * 5) * spreadScale;
        } else {
          const fan = effCount === 1 ? 0 : ((i / (effCount - 1)) * 2 - 1);
          vxDust = baseVx + (fan * (24 + Math.random() * 20) + (Math.random() - 0.5) * 12) * sizeScale;
          offsetX = fan * 9 * spreadScale + (Math.random() - 0.5) * 6 * spreadScale;
        }
        particles.push({
          kind: 'brake_dust',
          x: x + offsetX,
          y: y + (Math.random() - 0.5) * 5 * spreadScale,
          vx: vxDust,
          vy: baseVy - (9 + Math.random() * 15) * sizeScale,
          drag: 4.5,
          rot: (Math.random() - 0.5) * 0.6,
          vrot: (Math.random() - 0.5) * 1.2,
          size: (5.2 + Math.random() * 2.6) * sizeScale,
          life: 0,
          maxLife: resolveLife(0.42 + Math.random() * 0.14),
          color: colorOverride || BRAKE_DUST_COLORS[i % BRAKE_DUST_COLORS.length]
        });
      } else if (normKind === 'sweat') {
        particles.push({
          kind: 'sweat',
          x: x + spreadX * 0.25,
          y: y + spreadY * 0.2,
          vx: baseVx + (Math.random() - 0.5) * 18 * sizeScale,
          vy: baseVy - (14 + Math.random() * 12) * sizeScale,
          drag: 0.9,
          gravity: 95,
          rot: (Math.random() - 0.5) * 0.25,
          vrot: 0,
          size: (6.5 + Math.random() * 2) * sizeScale,
          life: 0,
          maxLife: resolveLife(0.56 + Math.random() * 0.12),
          color: colorOverride || '#7CCBFF'
        });
      } else if (normKind === 'glow') {
        particles.push({
          kind: 'glow',
          x,
          y,
          vx: baseVx + (Math.random() - 0.5) * 18,
          vy: baseVy + (Math.random() - 0.5) * 18 - 10,
          drag: 2.8,
          rot: 0,
          vrot: 0,
          size: (8 + Math.random() * 8) * sizeScale,
          life: 0,
          maxLife: resolveLife(0.36 + Math.random() * 0.16),
          color: colorOverride || '#FFE159'
        });
      } else if (normKind === 'zzz') {
        particles.push({
          kind: 'zzz',
          x: x + (Math.random() - 0.5) * 14 * spreadScale,
          y,
          vx: 14 + Math.random() * 12,
          vy: -28 - Math.random() * 14,
          drag: 0.3,
          swayAmp: 7,
          swayFreq: 2.4,
          phase: Math.random() * Math.PI * 2,
          rot: -0.14 + Math.random() * 0.28,
          vrot: (Math.random() - 0.5) * 0.25,
          size: (13 + Math.random() * 5) * sizeScale,
          life: 0,
          maxLife: resolveLife(1.85, 0.08),
          color: colorOverride || '#8EA2D9'
        });
      } else if (normKind === 'anger') {
        particles.push({
          kind: 'anger',
          x: x + spreadX * 0.35,
          y: y + spreadY * 0.25,
          vx: (Math.random() - 0.5) * 14,
          vy: -20,
          drag: 2.0,
          rot: (Math.random() - 0.5) * 0.25,
          vrot: (Math.random() - 0.5) * 0.8,
          size: 13 * sizeScale,
          life: 0,
          maxLife: resolveLife(0.9, 0.08),
          color: colorOverride || '#FF5E6C'
        });
      } else if (normKind === 'note') {
        particles.push({
          kind: 'note',
          x: x + spreadX * 0.6,
          y: y + spreadY * 0.35,
          vx: baseVx + (Math.random() - 0.5) * 28,
          vy: baseVy - 38 - Math.random() * 28,
          drag: 1.1,
          swayAmp: 15,
          swayFreq: 3.6 + Math.random() * 1.4,
          phase: Math.random() * Math.PI * 2,
          rot: (Math.random() - 0.5) * 0.3,
          vrot: (Math.random() - 0.5) * 0.7,
          glyph: Math.random() > 0.35 ? '♪' : '♫',
          size: (14 + Math.random() * 5) * sizeScale,
          life: 0,
          maxLife: resolveLife(1.15 + Math.random() * 0.35),
          color: colorOverride || NOTE_COLORS[Math.floor(Math.random() * NOTE_COLORS.length)]
        });
      } else if (normKind === 'yen') {
        const vx = baseVx + (Math.random() - 0.5) * 90;
        const vy = baseVy - 75 - Math.random() * 55;
        particles.push({
          kind: 'yen',
          x: x + spreadX * 0.4,
          y: y + spreadY * 0.3,
          vx,
          vy,
          drag: 1.4,
          gravity: 170,
          rot: Math.random() * Math.PI * 2,
          vrot: 7 + Math.random() * 4,
          size: (10 + Math.random() * 4) * sizeScale,
          life: 0,
          maxLife: resolveLife(0.85 + Math.random() * 0.3),
          color: colorOverride || '#FFD447'
        });
      } else if (normKind === 'dizzy_star') {
        const total = Math.max(1, effCount);
        particles.push({
          kind: 'dizzy_star',
          originX: x,
          originY: y,
          x,
          y,
          vx: 0,
          vy: 0,
          orbitRx: (Number.isFinite(opts?.orbitRx) ? opts.orbitRx : 34) * sizeScale,
          orbitRy: (Number.isFinite(opts?.orbitRy) ? opts.orbitRy : 11) * sizeScale,
          orbitPhase: (i / total) * Math.PI * 2,
          orbitSpeed: Number.isFinite(opts?.orbitSpeed) ? opts.orbitSpeed : 5.2,
          rot: 0,
          vrot: 4.5,
          size: (6.5 + (i % 2) * 2) * sizeScale,
          life: 0,
          maxLife: resolveLife(1.5, 0),
          color: colorOverride || (i % 2 === 0 ? '#FFD84D' : '#FFF3A8')
        });
      } else if (normKind === 'pop_ring') {
        const ringR = (Number.isFinite(opts?.radius)
          ? opts.radius
          : (Number.isFinite(opts?.maxRadius) ? opts.maxRadius : 18)) * sizeScale;
        if (i === 0) {
          particles.push({
            kind: 'pop_ring',
            x,
            y,
            vx: 0,
            vy: 0,
            size: ringR,
            life: 0,
            maxLife: resolveLife(0.32, 0),
            color: colorOverride || '#88EBDC'
          });
        }
        const drops = 5;
        for (let d = 0; d < drops; d++) {
          const ang = (d / drops) * Math.PI * 2 + (Math.random() - 0.5) * 0.5;
          const spd = (65 + Math.random() * 45) * sizeScale;
          particles.push({
            kind: 'pop_drop',
            x,
            y,
            vx: Math.cos(ang) * spd,
            vy: Math.sin(ang) * spd,
            drag: 4.2,
            size: (2.8 + Math.random() * 2.2) * sizeScale,
            life: 0,
            maxLife: resolveLife(0.32 + Math.random() * 0.14),
            color: colorOverride || (d % 2 === 0 ? '#88EBDC' : '#FFF4C2')
          });
        }
      } else if (normKind === 'cake') {
        const ang = -Math.PI / 2 + (Math.random() - 0.5) * 1.8;
        const spd = (70 + Math.random() * 95) * Math.max(0.7, sizeScale);
        particles.push({
          kind: 'cake',
          x: x + spreadX * 0.6,
          y: y + spreadY * 0.3,
          vx: baseVx + Math.cos(ang) * spd,
          vy: baseVy + Math.sin(ang) * spd,
          drag: 1.8,
          gravity: 120,
          rot: Math.random() * Math.PI * 2,
          vrot: (Math.random() - 0.5) * 9,
          size: (6 + Math.random() * 5) * sizeScale,
          life: 0,
          maxLife: resolveLife(1.2 + Math.random() * 0.55),
          color: colorOverride || CONFETTI_COLORS[Math.floor(Math.random() * CONFETTI_COLORS.length)]
        });
      }
    }
  }

  function drawStar(r) {
    ctx.beginPath();
    for (let i = 0; i < 8; i++) {
      const rad = i % 2 === 0 ? r : r * 0.36;
      const a = (i * Math.PI) / 4;
      const px = Math.cos(a) * rad;
      const py = Math.sin(a) * rad;
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.closePath();
    ctx.fill();
  }

  function drawHeart(s) {
    ctx.beginPath();
    ctx.moveTo(0, s * 0.3);
    ctx.bezierCurveTo(-s * 0.65, -s * 0.35, -s * 0.75, -s * 0.95, 0, -s * 0.35);
    ctx.bezierCurveTo(s * 0.75, -s * 0.95, s * 0.65, -s * 0.35, 0, s * 0.3);
    ctx.closePath();
    ctx.fill();
  }

  function clear() {
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.restore();
    dirty = false;
  }

  function stepAndRender(dt) {
    if (particles.length === 0) {
      if (dirty) clear();
      return;
    }
    clear();

    for (let i = particles.length - 1; i >= 0; i--) {
      const p = particles[i];
      p.life += dt;
      if (p.life >= p.maxLife) {
        particles.splice(i, 1);
        continue;
      }

      if (p.kind === 'dizzy_star') {
        p.orbitPhase += p.orbitSpeed * dt;
        p.x = p.originX + Math.cos(p.orbitPhase) * p.orbitRx;
        p.y = p.originY + Math.sin(p.orbitPhase) * p.orbitRy;
        p.rot += p.vrot * dt;
      } else {
        if (p.drag > 0) {
          const damp = Math.exp(-p.drag * dt);
          p.vx *= damp;
          if (!p.gravity) p.vy *= damp;
        }
        if (p.gravity) {
          p.vy += p.gravity * dt;
        }
        p.x += p.vx * dt;
        p.y += p.vy * dt;
        if (p.swayAmp) {
          p.x += Math.sin(p.life * p.swayFreq + p.phase) * p.swayAmp * dt;
        }
        if (p.vrot) {
          p.rot += p.vrot * dt;
        }
      }

      const t = p.life / p.maxLife;
      let alpha;
      if (p.kind === 'pop_ring') {
        alpha = Math.max(0, 1 - t);
      } else if (p.kind === 'prop_pop_ring') {
        alpha = t < 0.18 ? (t / 0.18) * 0.78 : Math.max(0, (1 - (t - 0.18) / 0.82) * 0.78);
      } else if (p.kind === 'prop_pop_star') {
        alpha = t < 0.16 ? (t / 0.16) * 0.84 : Math.max(0, (1 - (t - 0.16) / 0.84) * 0.84);
      } else if (p.kind === 'brake_dust') {
        alpha = t < 0.14 ? (t / 0.14) * 0.54 : Math.max(0, (1 - (t - 0.14) / 0.86) * 0.54);
      } else if (p.kind === 'dizzy_star') {
        alpha = t < 0.12 ? t / 0.12 : (t > 0.82 ? Math.max(0, (1 - t) / 0.18) : 1);
      } else {
        alpha = t < 0.16 ? t / 0.16 : Math.max(0, 1 - (t - 0.16) / 0.84);
      }

      ctx.save();
      ctx.globalAlpha = alpha;
      ctx.fillStyle = p.color;

      if (p.kind === 'heart') {
        ctx.translate(p.x, p.y);
        ctx.rotate(p.rot);
        drawHeart(p.size * (0.85 + 0.3 * Math.sin(t * Math.PI)));
      } else if (p.kind === 'sparkle' || p.kind === 'dizzy_star') {
        ctx.translate(p.x, p.y);
        ctx.rotate(p.rot);
        drawStar(p.size * (p.kind === 'dizzy_star' ? (0.85 + 0.25 * Math.sin(p.orbitPhase)) : (1 - 0.35 * t)));
      } else if (p.kind === 'prop_pop_ring') {
        const ease = 1 - (1 - t) * (1 - t);
        const radius = p.size * (0.45 + ease * 0.93);
        ctx.strokeStyle = p.color;
        ctx.lineWidth = Math.max(0.5, 1.8 * (1 - t));
        ctx.beginPath();
        ctx.arc(p.x, p.y, radius, 0, Math.PI * 2);
        ctx.stroke();
      } else if (p.kind === 'prop_pop_star') {
        ctx.translate(p.x, p.y);
        ctx.rotate(p.rot);
        drawStar(p.size * (0.55 + 0.65 * Math.sin(t * Math.PI)));
      } else if (p.kind === 'brake_dust') {
        const ease = 1 - (1 - t) * (1 - t);
        const r = p.size * (0.72 + ease * 0.66);
        ctx.translate(p.x, p.y);
        ctx.rotate(p.rot);
        ctx.beginPath();
        ctx.arc(-r * 0.26, 0, r * 0.68, 0, Math.PI * 2);
        ctx.arc(r * 0.28, -r * 0.14, r * 0.52, 0, Math.PI * 2);
        ctx.fill();
      } else if (p.kind === 'sweat') {
        const s = p.size * (0.85 + 0.2 * Math.sin(t * Math.PI));
        ctx.translate(p.x, p.y);
        ctx.rotate(p.rot);
        ctx.beginPath();
        ctx.moveTo(0, -s * 0.95);
        ctx.quadraticCurveTo(s * 0.65, s * 0.05, 0, s * 0.72);
        ctx.quadraticCurveTo(-s * 0.65, s * 0.05, 0, -s * 0.95);
        ctx.closePath();
        ctx.fill();
        ctx.fillStyle = '#FFFFFF';
        ctx.beginPath();
        ctx.arc(-s * 0.15, s * 0.12, Math.max(0.8, s * 0.14), 0, Math.PI * 2);
        ctx.fill();
      } else if (p.kind === 'glow') {
        const g = ctx.createRadialGradient(p.x, p.y, 1, p.x, p.y, p.size);
        g.addColorStop(0, 'rgba(255, 250, 196, 0.95)');
        g.addColorStop(0.5, 'rgba(255, 216, 77, 0.55)');
        g.addColorStop(1, 'rgba(255, 216, 77, 0)');
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.size, 0, Math.PI * 2);
        ctx.fill();
      } else if (p.kind === 'zzz') {
        ctx.translate(p.x, p.y);
        ctx.rotate(p.rot);
        ctx.font = `700 ${Math.round(p.size)}px system-ui, sans-serif`;
        ctx.fillText('Z', 0, 0);
      } else if (p.kind === 'note') {
        ctx.translate(p.x, p.y);
        ctx.rotate(p.rot);
        ctx.font = `800 ${Math.round(p.size)}px system-ui, sans-serif`;
        ctx.fillText(p.glyph || '♪', 0, 0);
      } else if (p.kind === 'yen') {
        const flip = 0.35 + 0.65 * Math.abs(Math.cos(p.rot));
        ctx.translate(p.x, p.y);
        ctx.scale(flip, 1);
        ctx.beginPath();
        ctx.arc(0, 0, p.size * 0.72, 0, Math.PI * 2);
        ctx.fillStyle = '#FFD447';
        ctx.fill();
        ctx.lineWidth = 1.6;
        ctx.strokeStyle = '#FFF5BA';
        ctx.stroke();
        ctx.fillStyle = '#8F4D00';
        ctx.font = `900 ${Math.round(p.size * 0.95)}px system-ui, sans-serif`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText('¥', 0, 0.5);
      } else if (p.kind === 'anger') {
        ctx.translate(p.x, p.y);
        ctx.rotate(p.rot);
        const pulse = 0.9 + 0.18 * Math.sin(t * Math.PI * 3);
        ctx.scale(pulse, pulse);
        ctx.strokeStyle = p.color;
        ctx.lineWidth = 2.4;
        ctx.lineCap = 'round';
        const r = p.size * 0.42;
        ctx.beginPath();
        ctx.moveTo(-r, -2); ctx.quadraticCurveTo(-2, -2, -2, -r);
        ctx.moveTo(r, -2); ctx.quadraticCurveTo(2, -2, 2, -r);
        ctx.moveTo(-r, 2); ctx.quadraticCurveTo(-2, 2, -2, r);
        ctx.moveTo(r, 2); ctx.quadraticCurveTo(2, 2, 2, r);
        ctx.stroke();
      } else if (p.kind === 'pop_ring') {
        const radius = p.size * (0.55 + t * 1.45);
        ctx.strokeStyle = p.color;
        ctx.lineWidth = Math.max(0.8, 2.6 * (1 - t));
        ctx.beginPath();
        ctx.arc(p.x, p.y, radius, 0, Math.PI * 2);
        ctx.stroke();
      } else if (p.kind === 'pop_drop') {
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.size * (1 - 0.4 * t), 0, Math.PI * 2);
        ctx.fill();
      } else if (p.kind === 'cake') {
        ctx.translate(p.x, p.y);
        ctx.rotate(p.rot);
        ctx.fillRect(-p.size * 0.5, -p.size * 0.28, p.size, p.size * 0.56);
      }
      ctx.restore();
    }

    dirty = particles.length > 0;
  }

  return {
    resize,
    spawn,
    stepAndRender,
    clear,
    markDirty,
    getActiveCount: () => particles.length
  };
}
