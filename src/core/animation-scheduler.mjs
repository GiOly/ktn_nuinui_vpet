/**
 * dsh-pet-aligned animation weight calculation and weighted pool scheduler.
 * Supports:
 *   - idle / turn / move top-level percentages (remaining % -> categories)
 *   - fixedEnabled mode (zeroes out turn & move weights, folding them into categories)
 *   - noMirror guard (skips text-bearing categories when facing right / mirrored)
 *   - anti-repeat selection within pools
 *   - 6-tier balance index calculation matching dsh-pet: p === 100 ? 5 : floor(p / 20)
 */

export const WEIGHT_KEYS = ['idle', 'turn', 'move'];
export const WEIGHTS_TOTAL = 100;
export const DEFAULT_WEIGHTS = Object.freeze({ idle: 84, turn: 0, move: 10 });

function clampInt(value, min, max) {
  const rounded = Math.round(Number(value));
  if (!Number.isFinite(rounded)) return min;
  const upper = Math.max(min, max);
  return Math.min(Math.max(rounded, min), upper);
}

export function actionPercent(weights = DEFAULT_WEIGHTS) {
  return Math.max(0, WEIGHTS_TOTAL - (weights.idle || 0) - (weights.turn || 0) - (weights.move || 0));
}

export function withWeight(weights, key, value) {
  const w = { ...DEFAULT_WEIGHTS, ...(weights || {}) };
  const others = w.idle + w.turn + w.move - w[key];
  return { ...w, [key]: clampInt(value, 0, WEIGHTS_TOTAL - others) };
}

export function balanceTierIndex(usedPercent) {
  const p = Math.max(0, Math.min(100, Number(usedPercent) || 0));
  if (p >= 100) return 5;
  return Math.floor(p / 20);
}

export function pickNonRepeating(list, lastValue = null, random = Math.random) {
  if (!Array.isArray(list) || list.length === 0) return null;
  if (list.length === 1) return list[0];
  const filtered = list.filter((item) => item !== lastValue);
  const pool = filtered.length > 0 ? filtered : list;
  return pool[Math.floor(random() * pool.length)];
}

/**
 * Picks the next animation entry from a dsh-pet-style pool definition:
 *   { idle[], turn[], moves: { default, actions[] }, categories: [{ id, weight, noMirror, actions[] }] }
 */
export function rollNextWeightedAnimation(pools, {
  weights = DEFAULT_WEIGHTS,
  fixedEnabled = false,
  facing = 1,
  lastAction = null,
  random = Math.random
} = {}) {
  const idleW = Math.max(0, Number(weights?.idle) || 0);
  const turnW = fixedEnabled ? 0 : Math.max(0, Number(weights?.turn) || 0);
  const moveW = fixedEnabled ? 0 : Math.max(0, Number(weights?.move) || 0);
  const catW = Math.max(0, WEIGHTS_TOTAL - idleW - turnW - moveW);

  const roll = random() * WEIGHTS_TOTAL;

  if (roll < idleW) {
    const id = pickNonRepeating(pools?.idle || ['idle'], lastAction, random) || 'idle';
    return { kind: 'idle', action: id };
  }

  if (roll < idleW + turnW && Array.isArray(pools?.turn) && pools.turn.length > 0) {
    const id = pickNonRepeating(pools.turn, lastAction, random);
    return { kind: 'turn', action: id };
  }

  if (roll < idleW + turnW + moveW && Array.isArray(pools?.moves?.actions) && pools.moves.actions.length > 0) {
    const chosen = pickNonRepeating(pools.moves.actions, null, random);
    const params = { ...(pools.moves.default || {}), ...(chosen?.params || {}) };
    return { kind: 'move', action: chosen.name || chosen.action || 'walk', moveParams: params };
  }

  // Pick from categories weighted proportionally (respecting noMirror when facing right/mirrored)
  const validCats = (pools?.categories || []).filter((cat) => {
    if (!cat || !Array.isArray(cat.actions) || cat.actions.length === 0) return false;
    if (cat.noMirror && facing < 0) return false;
    return (Number(cat.weight) || 0) > 0;
  });

  if (catW > 0 && validCats.length > 0) {
    const totalCatW = validCats.reduce((sum, c) => sum + (Number(c.weight) || 0), 0);
    let r = random() * totalCatW;
    for (const cat of validCats) {
      r -= Number(cat.weight) || 0;
      if (r <= 0) {
        const id = pickNonRepeating(cat.actions, lastAction, random);
        return { kind: 'category', categoryId: cat.id, action: id };
      }
    }
    const fallbackCat = validCats[validCats.length - 1];
    return { kind: 'category', categoryId: fallbackCat.id, action: pickNonRepeating(fallbackCat.actions, lastAction, random) };
  }

  return { kind: 'idle', action: pickNonRepeating(pools?.idle || ['idle'], lastAction, random) || 'idle' };
}
