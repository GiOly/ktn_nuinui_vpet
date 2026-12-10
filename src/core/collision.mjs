/**
 * Multi-pet elastic collision and overlap separation (distilled from dsh-pet/src/shared/physics/collide.ts).
 * Mass is proportional to size^2; restitution e = 0.995 for crisp near-elastic bounces.
 */

const PET_BOUNCE_E = 0.995;

export function petBodyBox(pet) {
  const padX = pet.size * 0.16;
  const padTop = pet.size * 0.1;
  return {
    left: pet.x + padX,
    top: pet.y + padTop,
    right: pet.x + pet.size - padX,
    bottom: pet.y + pet.size
  };
}

export function rectsOverlap(a, b) {
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}

/**
 * Resolves a single 1D-normal elastic impulse between two colliding pets.
 * Returns null if centers coincide or pets are already separating.
 */
export function collidePets(fly, hit) {
  const cx = (hit.x + hit.size / 2) - (fly.x + fly.size / 2);
  const cy = (hit.y + hit.size / 2) - (fly.y + fly.size / 2);
  const dist = Math.hypot(cx, cy);
  if (dist < 1e-6) return null;

  const nx = cx / dist;
  const ny = cy / dist;
  const vrel = (fly.vx - hit.vx) * nx + (fly.vy - hit.vy) * ny;
  if (vrel <= 0) return null;

  const flyFixed = Boolean(fly.fixedEnabled);
  const hitFixed = Boolean(hit.fixedEnabled);
  if (flyFixed && hitFixed) return null;

  const m1 = fly.size * fly.size;
  const m2 = hit.size * hit.size;
  const v1n = fly.vx * nx + fly.vy * ny;
  const v2n = hit.vx * nx + hit.vy * ny;

  let v1n2;
  let v2n2;
  if (hitFixed) {
    v1n2 = -PET_BOUNCE_E * v1n;
    v2n2 = v2n;
  } else if (flyFixed) {
    v1n2 = v1n;
    v2n2 = -PET_BOUNCE_E * v2n;
  } else {
    v1n2 = ((m1 - PET_BOUNCE_E * m2) * v1n + (1 + PET_BOUNCE_E) * m2 * v2n) / (m1 + m2);
    v2n2 = ((m2 - PET_BOUNCE_E * m1) * v2n + (1 + PET_BOUNCE_E) * m1 * v1n) / (m1 + m2);
  }

  return {
    fvx: flyFixed ? 0 : (fly.vx - v1n * nx + v1n2 * nx),
    fvy: flyFixed ? 0 : (fly.vy - v1n * ny + v1n2 * ny),
    hvx: hitFixed ? 0 : (hit.vx - v2n * nx + v2n2 * nx),
    hvy: hitFixed ? 0 : (hit.vy - v2n * ny + v2n2 * ny),
    impactSpeed: vrel
  };
}

/**
 * Minimum translation vector pushing box `a` away from overlapping box `b` (half split).
 */
export function overlapPush(a, b) {
  const ox = Math.min(a.right, b.right) - Math.max(a.left, b.left);
  const oy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
  if (ox <= 0 || oy <= 0) return null;

  if (ox <= oy) {
    const sign = (a.left + a.right) >= (b.left + b.right) ? 1 : -1;
    return { dx: sign * (ox / 2 + 0.5), dy: 0 };
  }
  const sign = (a.top + a.bottom) >= (b.top + b.bottom) ? 1 : -1;
  return { dx: 0, dy: sign * (oy / 2 + 0.5) };
}
