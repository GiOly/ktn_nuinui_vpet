/**
 * Lightweight 2D Canvas particle system for Kotone interactions:
 *   - heart (headpat)
 *   - sparkle (coin chase & idol cheer)
 *   - glow (penlight motion trail)
 *   - anger (pout comic mark)
 *   - zzz (sleep floating letters)
 */

export function createParticleSystem(canvas) {
  const ctx = canvas.getContext('2d');
  const particles = [];

  function resize(w, h) {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.max(1, Math.floor(w * dpr));
    canvas.height = Math.max(1, Math.floor(h * dpr));
    canvas.style.width = `${w}px`;
    canvas.style.height = `${h}px`;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  function spawn(kind, x, y, count = 1) {
    for (let i = 0; i < count; i++) {
      const spreadX = (Math.random() - 0.5) * 60;
      const spreadY = (Math.random() - 0.5) * 30;
      if (kind === 'heart') {
        particles.push({
          kind,
          x: x + spreadX * 0.6,
          y: y + spreadY * 0.4,
          vx: (Math.random() - 0.5) * 36,
          vy: -45 - Math.random() * 45,
          size: 9 + Math.random() * 6,
          life: 0,
          maxLife: 0.95 + Math.random() * 0.35,
          color: Math.random() > 0.35 ? '#FF7EA8' : '#FFB5C8'
        });
      } else if (kind === 'sparkle') {
        const angle = Math.random() * Math.PI * 2;
        const speed = 35 + Math.random() * 75;
        particles.push({
          kind,
          x: x + spreadX * 0.5,
          y: y + spreadY * 0.5,
          vx: Math.cos(angle) * speed,
          vy: Math.sin(angle) * speed - 25,
          size: 6 + Math.random() * 7,
          life: 0,
          maxLife: 0.65 + Math.random() * 0.35,
          color: Math.random() > 0.25 ? '#FFD84D' : '#88EBDC'
        });
      } else if (kind === 'glow') {
        particles.push({
          kind,
          x,
          y,
          vx: (Math.random() - 0.5) * 18,
          vy: (Math.random() - 0.5) * 18 - 10,
          size: 8 + Math.random() * 8,
          life: 0,
          maxLife: 0.36 + Math.random() * 0.16,
          color: '#FFE159'
        });
      } else if (kind === 'zzz') {
        particles.push({
          kind,
          x: x + (Math.random() - 0.5) * 14,
          y,
          vx: 14 + Math.random() * 12,
          vy: -28 - Math.random() * 14,
          size: 13 + Math.random() * 5,
          life: 0,
          maxLife: 1.8,
          color: '#8EA2D9'
        });
      } else if (kind === 'anger') {
        particles.push({
          kind,
          x: x + spreadX * 0.4,
          y: y + spreadY * 0.3,
          vx: (Math.random() - 0.5) * 15,
          vy: -22,
          size: 13,
          life: 0,
          maxLife: 0.9,
          color: '#FF5E6C'
        });
      }
    }
  }

  function drawStar(x, y, r) {
    ctx.beginPath();
    for (let i = 0; i < 8; i++) {
      const rad = i % 2 === 0 ? r : r * 0.38;
      const a = (i * Math.PI) / 4;
      const px = x + Math.cos(a) * rad;
      const py = y + Math.sin(a) * rad;
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.closePath();
    ctx.fill();
  }

  function drawHeart(x, y, s) {
    ctx.beginPath();
    ctx.moveTo(x, y + s * 0.3);
    ctx.bezierCurveTo(x - s * 0.65, y - s * 0.35, x - s * 0.75, y - s * 0.95, x, y - s * 0.35);
    ctx.bezierCurveTo(x + s * 0.75, y - s * 0.95, x + s * 0.65, y - s * 0.35, x, y + s * 0.3);
    ctx.closePath();
    ctx.fill();
  }

  function clear() {
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.restore();
  }

  function stepAndRender(dt) {
    clear();
    if (particles.length === 0) return;

    for (let i = particles.length - 1; i >= 0; i--) {
      const p = particles[i];
      p.life += dt;
      if (p.life >= p.maxLife) {
        particles.splice(i, 1);
        continue;
      }
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      if (p.kind === 'sparkle') p.vy += 45 * dt;

      const t = p.life / p.maxLife;
      const alpha = t < 0.2 ? t / 0.2 : Math.max(0, 1 - (t - 0.2) / 0.8);

      ctx.save();
      ctx.globalAlpha = alpha;
      ctx.fillStyle = p.color;

      if (p.kind === 'heart') {
        drawHeart(p.x, p.y, p.size * (0.85 + 0.3 * Math.sin(t * Math.PI)));
      } else if (p.kind === 'sparkle') {
        drawStar(p.x, p.y, p.size * (1 - 0.35 * t));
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
        ctx.font = `700 ${Math.round(p.size)}px system-ui, sans-serif`;
        ctx.fillText('Z', p.x, p.y);
      } else if (p.kind === 'anger') {
        ctx.strokeStyle = p.color;
        ctx.lineWidth = 2.4;
        ctx.lineCap = 'round';
        const r = p.size * 0.42;
        ctx.beginPath();
        ctx.moveTo(p.x - r, p.y - 2); ctx.quadraticCurveTo(p.x - 2, p.y - 2, p.x - 2, p.y - r);
        ctx.moveTo(p.x + r, p.y - 2); ctx.quadraticCurveTo(p.x + 2, p.y - 2, p.x + 2, p.y - r);
        ctx.moveTo(p.x - r, p.y + 2); ctx.quadraticCurveTo(p.x - 2, p.y + 2, p.x - 2, p.y + r);
        ctx.moveTo(p.x + r, p.y + 2); ctx.quadraticCurveTo(p.x + 2, p.y + 2, p.x + 2, p.y + r);
        ctx.stroke();
      }
      ctx.restore();
    }

    if (particles.length === 0) {
      clear();
    }
  }

  return { resize, spawn, stepAndRender, clear };
}
