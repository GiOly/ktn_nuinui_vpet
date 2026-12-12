/**
 * dsh-pet-aligned animation weight calculation and context-aware weighted pool scheduler.
 * Supports:
 *   - idle / turn / move top-level percentages (remaining % -> categories; default 72/0/12 -> 16% daily)
 *   - fixedEnabled mode (zeroes out turn & move weights, folding them into categories)
 *   - noMirror guard (skips text-bearing categories when facing left / mirrored)
 *   - Time-of-day & state contextual boosts (mealtime snacks, post-wake / sedentary big_stretch)
 *   - anti-repeat selection within pools
 *   - 6-tier balance index calculation matching dsh-pet: p === 100 ? 5 : floor(p / 20)
 */

export const WEIGHT_KEYS = ['idle', 'turn', 'move'];
export const WEIGHTS_TOTAL = 100;
export const DEFAULT_WEIGHTS = Object.freeze({ idle: 72, turn: 0, move: 12 });

const MEAL_ACTIONS = new Set(['eat_onigiri', 'eat_pudding', 'caught_snacking']);
const SNACK_ACTIONS = new Set(['eat_pudding', 'caught_snacking']);
const STRETCH_ACTION = 'big_stretch';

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

function normalizeContext(opts = {}) {
  const ctx = opts?.context && typeof opts.context === 'object' ? opts.context : {};
  const rawHour = Number.isFinite(opts.hour)
    ? opts.hour
    : (Number.isFinite(ctx.hour) ? ctx.hour : null);
  const hour = rawHour !== null ? ((Math.floor(rawHour) % 24) + 24) % 24 : null;
  return {
    hour,
    justWoke: Boolean(opts.justWoke || ctx.justWoke),
    sedentary: Boolean(opts.sedentary || ctx.sedentary)
  };
}

/**
 * Computes effective category weight given time-of-day and posture/companion context.
 */
export function resolveContextualCategoryWeight(cat, context = null) {
  const base = Number(cat?.weight) || 0;
  if (base <= 0 || !context) return base;
  const actions = Array.isArray(cat.actions) ? cat.actions : [];
  let mult = 1;

  const h = context.hour;
  if (h !== null) {
    const isMealTime = (h >= 11 && h < 14) || (h >= 18 && h < 20);
    const isAfternoonTea = h >= 15 && h < 17;
    if (isMealTime && actions.some((a) => MEAL_ACTIONS.has(a))) {
      mult *= 2.4;
    } else if (isAfternoonTea && actions.some((a) => SNACK_ACTIONS.has(a))) {
      mult *= 1.6;
    }
  }

  if ((context.justWoke || context.sedentary) && actions.includes(STRETCH_ACTION)) {
    mult *= context.justWoke ? 4.0 : 2.6;
  }

  return base * mult;
}

function pickActionFromCategory(cat, { lastAction = null, random = Math.random, context = null } = {}) {
  const actions = Array.isArray(cat?.actions) ? cat.actions : [];
  if (actions.length === 0) return null;
  if (context) {
    if ((context.justWoke || context.sedentary) && actions.includes(STRETCH_ACTION) && lastAction !== STRETCH_ACTION) {
      if (context.justWoke || random() < 0.7) {
        return STRETCH_ACTION;
      }
    }
    const h = context.hour;
    if (h !== null && ((h >= 11 && h < 14) || (h >= 18 && h < 20))) {
      const mealActs = actions.filter((a) => MEAL_ACTIONS.has(a));
      if (mealActs.length > 0 && random() < 0.75) {
        return pickNonRepeating(mealActs, lastAction, random);
      }
    } else if (h !== null && h >= 15 && h < 17) {
      const snackActs = actions.filter((a) => SNACK_ACTIONS.has(a));
      if (snackActs.length > 0 && random() < 0.6) {
        return pickNonRepeating(snackActs, lastAction, random);
      }
    }
  }
  return pickNonRepeating(actions, lastAction, random);
}

export const DEFAULT_MAX_CONSECUTIVE_IDLE = 2;

/**
 * Picks the next animation entry from a dsh-pet-style pool definition:
 *   { idle[], turn[], moves: { default, actions[] }, categories: [{ id, weight, noMirror, actions[] }] }
 * Supports optional contextual weighting via `{ hour, justWoke, sedentary }` or `{ context }`,
 * explicit `mirrored` guard (so unmirrored `walk_left` never poisons `noMirror` categories via `facing = -1`),
 * and consecutive-idle anti-metronome boost when `consecutiveIdleCount >= maxConsecutiveIdle`.
 */
export function rollNextWeightedAnimation(pools, {
  weights = DEFAULT_WEIGHTS,
  fixedEnabled = false,
  facing = 1,
  mirrored = undefined,
  consecutiveIdleCount = 0,
  maxConsecutiveIdle = DEFAULT_MAX_CONSECUTIVE_IDLE,
  lastAction = null,
  random = Math.random,
  hour = null,
  justWoke = false,
  sedentary = false,
  context = null
} = {}) {
  const effCtx = normalizeContext({ hour, justWoke, sedentary, context });
  const isMirrored = typeof mirrored === 'boolean' ? mirrored : facing < 0;
  const validCats = (pools?.categories || []).filter((cat) => {
    if (!cat || !Array.isArray(cat.actions) || cat.actions.length === 0) return false;
    if (cat.noMirror && isMirrored) return false;
    return (Number(cat.weight) || 0) > 0;
  });

  // Immediate post-wake stretch beat when explicitly requested via context.justWoke
  if (effCtx.justWoke && lastAction !== STRETCH_ACTION) {
    const stretchCat = validCats.find((c) => c.actions.includes(STRETCH_ACTION));
    if (stretchCat) {
      return { kind: 'category', categoryId: stretchCat.id, action: STRETCH_ACTION, contextReason: 'just_woke' };
    }
  }

  let idleW = Math.max(0, Number(weights?.idle) || 0);
  let turnW = fixedEnabled ? 0 : Math.max(0, Number(weights?.turn) || 0);
  let moveW = fixedEnabled ? 0 : Math.max(0, Number(weights?.move) || 0);
  let catW = Math.max(0, WEIGHTS_TOTAL - idleW - turnW - moveW);

  // Break 6s metronome fatigue: after >= maxConsecutiveIdle (default 2) back-to-back idles,
  // strongly boost non-idle pools proportionally unless fixedEnabled or idle === 100 (quiet/focus mode).
  const idleStreak = Math.max(0, Math.floor(Number(consecutiveIdleCount) || 0));
  const maxIdleStreak = Math.max(1, Math.floor(Number(maxConsecutiveIdle) || DEFAULT_MAX_CONSECUTIVE_IDLE));
  const hasTurnPool = turnW > 0 && Array.isArray(pools?.turn) && pools.turn.length > 0;
  const hasMovePool = moveW > 0 && Array.isArray(pools?.moves?.actions) && pools.moves.actions.length > 0;
  const hasCatPool = catW > 0 && validCats.length > 0;
  const nonIdleBase = (hasTurnPool ? turnW : 0) + (hasMovePool ? moveW : 0) + (hasCatPool ? catW : 0);

  if (!fixedEnabled && idleW < WEIGHTS_TOTAL && idleStreak >= maxIdleStreak && nonIdleBase > 0) {
    const boostedIdleW = idleStreak === maxIdleStreak ? Math.round(idleW * 0.25) : 0;
    const freed = Math.max(0, idleW - boostedIdleW);
    if (freed > 0) {
      idleW = boostedIdleW;
      if (hasTurnPool) turnW += freed * (turnW / nonIdleBase);
      if (hasMovePool) moveW += freed * (moveW / nonIdleBase);
      if (hasCatPool) catW = Math.max(0, WEIGHTS_TOTAL - idleW - turnW - moveW);
    }
  }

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

  // Pick from categories weighted proportionally (with time/state contextual boosts & noMirror guard)
  if (catW > 0 && validCats.length > 0) {
    const weightedCats = validCats.map((cat) => ({
      cat,
      effWeight: resolveContextualCategoryWeight(cat, effCtx)
    }));
    const totalCatW = weightedCats.reduce((sum, item) => sum + item.effWeight, 0);
    let r = random() * totalCatW;
    for (const { cat, effWeight } of weightedCats) {
      r -= effWeight;
      if (r <= 0) {
        const id = pickActionFromCategory(cat, { lastAction, random, context: effCtx });
        return { kind: 'category', categoryId: cat.id, action: id };
      }
    }
    const fallbackCat = validCats[validCats.length - 1];
    return {
      kind: 'category',
      categoryId: fallbackCat.id,
      action: pickActionFromCategory(fallbackCat, { lastAction, random, context: effCtx })
    };
  }

  return { kind: 'idle', action: pickNonRepeating(pools?.idle || ['idle'], lastAction, random) || 'idle' };
}
