/**
 * Kotone-exclusive interactive desk toys:
 *   1. Shiny Coin Bait ('coin'):
 *      Spinning golden ¥ coin trailing cursor via soft spring; when near Kotone she sparkles,
 *      chases after it across the desktop, and jumps/celebrates on catching it.
 *   2. Cheering Glowstick ('glowstick'):
 *      Kotone-yellow (#FFD84D) idol penlight tilting with cursor swing velocity, leaving glowing
 *      trails and triggering Kotone's idol_cheer pose when waved energetically.
 */

const clamp = (v, min, max) => Math.max(min, Math.min(max, v));

export function createToyController({ toyLayer, coinEl, glowstickEl, particles }) {
  let kind = 'none';
  let cursor = { x: 400, y: 300, insideDisplay: false };
  let itemX = 400;
  let itemY = 300;
  let vx = 0;
  let vy = 0;
  let prevCursorX = 400;
  let prevCursorY = 300;
  let glowTrailAcc = 0;
  let lastTriggerAt = -Infinity;
  let waveEnergy = 0;
  let spinPhase = 0;

  function setToy(nextKind) {
    kind = ['coin', 'glowstick'].includes(nextKind) ? nextKind : 'none';
    toyLayer.hidden = kind === 'none';
    coinEl.hidden = kind !== 'coin';
    glowstickEl.hidden = kind !== 'glowstick';
    vx = 0;
    vy = 0;
    waveEnergy = 0;
    if (kind !== 'none') {
      itemX = cursor.x;
      itemY = cursor.y;
    }
  }

  function updateCursor(pt) {
    if (!pt) return;
    cursor = pt;
  }

  /**
   * Updates toy spring visuals and returns interaction signals for Kotone:
   *   { engaged, chaseX, caughtCoin, wavedGlowstick }
   */
  function step(dt, now, petCenter) {
    if (kind === 'none') {
      return { engaged: false, chaseX: null, caughtCoin: false, wavedGlowstick: false };
    }

    const follow = 1 - Math.exp(-dt * 18);
    const targetX = cursor.x + (kind === 'coin' ? 24 : 26);
    const targetY = cursor.y + (kind === 'coin' ? -18 : -16);
    const nextX = itemX + (targetX - itemX) * follow;
    const nextY = itemY + (targetY - itemY) * follow;
    vx = (nextX - itemX) / Math.max(0.004, dt);
    vy = (nextY - itemY) / Math.max(0.004, dt);
    itemX = nextX;
    itemY = nextY;

    const cursorSpeed = Math.hypot(cursor.x - prevCursorX, cursor.y - prevCursorY) / Math.max(0.008, dt);
    prevCursorX = cursor.x;
    prevCursorY = cursor.y;

    const distToPet = Math.hypot(itemX - petCenter.x, itemY - petCenter.y);

    if (kind === 'coin') {
      spinPhase += dt * 4.2;
      const flipScale = 0.72 + 0.28 * Math.abs(Math.cos(spinPhase));
      const tilt = clamp(vx * 0.03, -25, 25);
      coinEl.style.transform = `translate(${Math.round(itemX - 23)}px, ${Math.round(itemY - 23)}px) rotate(${tilt.toFixed(1)}deg) scaleX(${flipScale.toFixed(2)})`;

      glowTrailAcc += dt;
      if (glowTrailAcc > 0.14) {
        glowTrailAcc = 0;
        particles.spawn('sparkle', itemX, itemY, 1);
      }

      const engaged = distToPet < 460;
      let caughtCoin = false;
      if (distToPet < 95 && now - lastTriggerAt > 1800) {
        lastTriggerAt = now;
        caughtCoin = true;
        particles.spawn('sparkle', itemX, itemY, 9);
      }

      return {
        engaged,
        chaseX: engaged ? itemX : null,
        caughtCoin,
        wavedGlowstick: false
      };
    }

    // Cheering Glowstick
    const swingTilt = clamp(-vx * 0.045 - 12, -55, 42);
    glowstickEl.style.transform = `translate(${Math.round(itemX - 29)}px, ${Math.round(itemY - 64)}px) rotate(${swingTilt.toFixed(1)}deg)`;

    if (cursorSpeed > 240) {
      waveEnergy = Math.min(1, waveEnergy + dt * 2.6);
      glowTrailAcc += dt;
      if (glowTrailAcc > 0.025) {
        glowTrailAcc = 0;
        particles.spawn('glow', itemX + Math.sin(swingTilt * Math.PI / 180) * 30, itemY - 26, 1);
      }
    } else {
      waveEnergy = Math.max(0, waveEnergy - dt * 1.1);
    }

    const engaged = distToPet < 520 && waveEnergy > 0.22;
    let wavedGlowstick = false;
    if (engaged && waveEnergy > 0.55 && now - lastTriggerAt > 2400) {
      lastTriggerAt = now;
      wavedGlowstick = true;
      particles.spawn('sparkle', petCenter.x, petCenter.y - 36, 7);
    }

    return {
      engaged,
      chaseX: null,
      caughtCoin: false,
      wavedGlowstick
    };
  }

  return {
    setToy,
    updateCursor,
    step,
    getKind: () => kind
  };
}
