/**
 * Streamlined animation weight calculation and context-aware weighted pool scheduler.
 * Supports:
 *   - 3-way rhythm: `move` (default 2%), `ambient` small actions incl. turn (default 1%),
 *     and remaining `idle` (default 97%).
 *   - Backward-compatible with legacy `{ idle, turn, move }` weights (automatically folds `turn` into `ambient`).
 *   - fixedEnabled mode (zeroes out move weight, keeping ambient & idle).
 *   - noMirror guard (skips text-bearing categories when facing left / mirrored).
 *   - Time-of-day & state contextual boosts (mealtime snacks, post-wake / sedentary big_stretch).
 *   - anti-repeat selection within pools.
 *   - 6-tier balance index calculation: p === 100 ? 5 : floor(p / 20).
 */

export const WEIGHT_KEYS = ['move', 'ambient'];
export const WEIGHTS_TOTAL = 100;
export const DEFAULT_WEIGHTS = Object.freeze({ idle: 97, move: 2, ambient: 1 });

const MEAL_ACTIONS = new Set(['eat_onigiri', 'eat_pudding', 'caught_snacking']);
const SNACK_ACTIONS = new Set(['eat_pudding', 'caught_snacking']);
const STRETCH_ACTION = 'big_stretch';

function clampInt(value, min, max) {
  const rounded = Math.round(Number(value));
  if (!Number.isFinite(rounded)) return min;
  const upper = Math.max(min, max);
  return Math.min(Math.max(rounded, min), upper);
}

/**
 * Normalizes either modern `{ move, ambient, idle? }` or legacy `{ idle, turn, move }` weights
 * into exact integer percentages summing to 100 (`turn` is folded into `ambient`).
 */
export function normalizeWeights(weights = DEFAULT_WEIGHTS) {
  if (!weights || typeof weights !== 'object') {
    return { ...DEFAULT_WEIGHTS };
  }
  const hasAmbient = Object.prototype.hasOwnProperty.call(weights, 'ambient') && Number.isFinite(Number(weights.ambient));
  if (hasAmbient) {
    const move = clampInt(weights.move ?? DEFAULT_WEIGHTS.move, 0, WEIGHTS_TOTAL);
    const ambient = clampInt(weights.ambient, 0, WEIGHTS_TOTAL - move);
    const idle = Math.max(0, WEIGHTS_TOTAL - move - ambient);
    return { idle, move, ambient };
  }
  // Legacy `{ idle, turn, move }` format -> fold `turn` + remainder into `ambient`
  const hasIdle = Object.prototype.hasOwnProperty.call(weights, 'idle') && Number.isFinite(Number(weights.idle));
  const move = clampInt(weights.move ?? DEFAULT_WEIGHTS.move, 0, WEIGHTS_TOTAL);
  const idle = hasIdle
    ? clampInt(weights.idle, 0, WEIGHTS_TOTAL - move)
    : clampInt(DEFAULT_WEIGHTS.idle, 0, WEIGHTS_TOTAL - move);
  const ambient = Math.max(0, WEIGHTS_TOTAL - idle - move);
  return { idle, move, ambient };
}

export function actionPercent(weights = DEFAULT_WEIGHTS) {
  return normalizeWeights(weights).ambient;
}

export function withWeight(weights, key, value) {
  const norm = normalizeWeights(weights);
  if (key === 'move') {
    const move = clampInt(value, 0, WEIGHTS_TOTAL - norm.ambient);
    return { idle: WEIGHTS_TOTAL - move - norm.ambient, move, ambient: norm.ambient };
  }
  if (key === 'ambient' || key === 'turn') {
    const ambient = clampInt(value, 0, WEIGHTS_TOTAL - norm.move);
    return { idle: WEIGHTS_TOTAL - norm.move - ambient, move: norm.move, ambient };
  }
  if (key === 'idle') {
    const idle = clampInt(value, 0, WEIGHTS_TOTAL - norm.move);
    return { idle, move: norm.move, ambient: WEIGHTS_TOTAL - idle - norm.move };
  }
  return norm;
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
 * Picks the next animation entry from a pool definition:
 *   { idle[], moves: { default, actions[] }, categories: [{ id, weight, noMirror, actions[] }] }
 * Legacy `pools.turn[]` actions (if any) are folded seamlessly into the small-action categories pool.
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
  const rawCats = (pools?.categories || []).filter((cat) => {
    if (!cat || !Array.isArray(cat.actions) || cat.actions.length === 0) return false;
    if (cat.noMirror && isMirrored) return false;
    return (Number(cat.weight) || 0) > 0;
  });

  // Fold any legacy pools.turn actions into small-action categories if not already included
  const existingCatActions = new Set(rawCats.flatMap((c) => c.actions || []));
  const extraTurnActs = Array.isArray(pools?.turn)
    ? pools.turn.filter((a) => a && !existingCatActions.has(a))
    : [];
  const validCats = extraTurnActs.length > 0
    ? [...rawCats, { id: '小动作', weight: 10, actions: extraTurnActs }]
    : rawCats;

  // Immediate post-wake stretch beat when explicitly requested via context.justWoke
  if (effCtx.justWoke && lastAction !== STRETCH_ACTION) {
    const stretchCat = validCats.find((c) => c.actions.includes(STRETCH_ACTION));
    if (stretchCat) {
      return { kind: 'category', categoryId: stretchCat.id, action: STRETCH_ACTION, contextReason: 'just_woke' };
    }
  }

  const norm = normalizeWeights(weights);
  let moveW = fixedEnabled ? 0 : norm.move;
  let catW = norm.ambient;
  let idleW = fixedEnabled ? Math.max(0, WEIGHTS_TOTAL - catW) : norm.idle;

  // Only apply anti-metronome boost when user has configured an energetic rhythm (idle < 90%).
  // Calm defaults (e.g. 97% idle / 2% move / 1% ambient) are respected faithfully without artificial overrides.
  const idleStreak = Math.max(0, Math.floor(Number(consecutiveIdleCount) || 0));
  const maxIdleStreak = Math.max(1, Math.floor(Number(maxConsecutiveIdle) || DEFAULT_MAX_CONSECUTIVE_IDLE));
  const hasMovePool = moveW > 0 && Array.isArray(pools?.moves?.actions) && pools.moves.actions.length > 0;
  const hasCatPool = catW > 0 && validCats.length > 0;
  const nonIdleBase = (hasMovePool ? moveW : 0) + (hasCatPool ? catW : 0);

  if (!fixedEnabled && idleW < 90 && idleStreak >= maxIdleStreak && nonIdleBase > 0) {
    const boostedIdleW = idleStreak === maxIdleStreak ? Math.round(idleW * 0.25) : 0;
    const freed = Math.max(0, idleW - boostedIdleW);
    if (freed > 0) {
      idleW = boostedIdleW;
      if (hasMovePool) moveW += freed * (moveW / nonIdleBase);
      if (hasCatPool) catW = Math.max(0, WEIGHTS_TOTAL - idleW - moveW);
    }
  }

  const roll = random() * WEIGHTS_TOTAL;

  if (roll < idleW) {
    const id = pickNonRepeating(pools?.idle || ['idle'], lastAction, random) || 'idle';
    return { kind: 'idle', action: id };
  }

  if (roll < idleW + moveW && Array.isArray(pools?.moves?.actions) && pools.moves.actions.length > 0) {
    const chosen = pickNonRepeating(pools.moves.actions, null, random);
    const params = { ...(pools.moves.default || {}), ...(chosen?.params || {}) };
    return { kind: 'move', action: chosen.name || chosen.action || 'walk', moveParams: params };
  }

  // Pick from small-action categories weighted proportionally (with time/state contextual boosts & noMirror guard)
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
