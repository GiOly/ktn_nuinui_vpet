/**
 * DIP-coordinate hit-testing for transparent overlay windows.
 * Supports posture-tightened pet bounding boxes (standing / sleeping / dangle / edge_peek)
 * and optional pixel-level alpha verification so transparent air-margins pass clicks through.
 */

export const DEFAULT_ALPHA_THRESHOLD = 24;

// Tight edge-peek hover trigger around Kotone's visible peeking body (CSS px at default 220px size),
// paired with wider exit hysteresis covering her 22-deg leaned-out head/waving hand so interaction never jitters.
export const EDGE_PROXIMITY_ENTER_PAD_X = 14;
export const EDGE_PROXIMITY_ENTER_PAD_Y = 10;
export const EDGE_PROXIMITY_EXIT_PAD_X = 76;
export const EDGE_PROXIMITY_EXIT_PAD_Y = 42;
const EDGE_PROXIMITY_REF_RECT_H = 189; // 220 * (1 - 0.14)

export function isCursorInEdgeProximityHalo({
  cursor,
  bounds,
  hitRect = null,
  scale = 1,
  wasNear = false
} = {}) {
  if (!cursor || !bounds) return false;
  const s = Number.isFinite(scale) && scale > 0 ? scale : 1;
  let rectLeft;
  let rectTop;
  let rectRight;
  let rectBottom;
  let sizeRatio = 1;
  if (hitRect && hitRect.width > 0 && hitRect.height > 0) {
    rectLeft = bounds.x + hitRect.x * s;
    rectTop = bounds.y + hitRect.y * s;
    rectRight = rectLeft + hitRect.width * s;
    rectBottom = rectTop + hitRect.height * s;
    sizeRatio = Math.max(0.7, Math.min(1.6, hitRect.height / EDGE_PROXIMITY_REF_RECT_H));
  } else {
    rectLeft = bounds.x;
    rectTop = bounds.y;
    rectRight = bounds.x + bounds.width;
    rectBottom = bounds.y + bounds.height;
  }
  const basePadX = wasNear ? EDGE_PROXIMITY_EXIT_PAD_X : EDGE_PROXIMITY_ENTER_PAD_X;
  const basePadY = wasNear ? EDGE_PROXIMITY_EXIT_PAD_Y : EDGE_PROXIMITY_ENTER_PAD_Y;
  const padX = Math.round(basePadX * sizeRatio) * s;
  const padY = Math.round(basePadY * sizeRatio) * s;
  return (
    cursor.x >= rectLeft - padX &&
    cursor.x <= rectRight + padX &&
    cursor.y >= rectTop - padY &&
    cursor.y <= rectBottom + padY
  );
}

export const PET_HITBOX_INSETS = Object.freeze({
  standing: Object.freeze({ insetX: 0.17, insetY: 0.12, cornerRadius: 0.22 }),
  sleeping: Object.freeze({ insetX: 0.19, insetY: 0.14, cornerRadius: 0.24 }),
  dangle: Object.freeze({ insetX: 0.12, insetY: 0.04, cornerRadius: 0.22 }),
  edge_peek: Object.freeze({ insetX: 0.18, insetY: 0.14, cornerRadius: 0.22 })
});

const POSTURE_ALIASES = Object.freeze({
  stand: 'standing',
  sleep: 'sleeping'
});

export function scaleHitRect(rect, scale = 1) {
  const left = Math.floor(rect.x * scale);
  const top = Math.floor(rect.y * scale);
  return {
    x: left,
    y: top,
    width: Math.ceil((rect.x + rect.width) * scale) - left,
    height: Math.ceil((rect.y + rect.height) * scale) - top
  };
}

/**
 * Computes a posture-tightened window-local interactive rect for the pet body,
 * eliminating air-walls above sleeping Kotone and beside screen-edge scrollbars.
 */
export function computePetHitRect({
  margins = { l: 0, t: 0 },
  size = 220,
  posture = 'standing',
  edgePeekSide = null,
  x = null,
  area = null,
  alphaTest = true
} = {}) {
  const sz = Math.max(0, Number(size) || 0);
  if (sz <= 0) return null;
  const ml = Number(margins?.l) || 0;
  const mt = Number(margins?.t) || 0;
  const normalizedPosture = POSTURE_ALIASES[posture] || posture;
  const key = edgePeekSide ? 'edge_peek' : (PET_HITBOX_INSETS[normalizedPosture] ? normalizedPosture : 'standing');
  const spec = PET_HITBOX_INSETS[key];

  let localLeft = sz * spec.insetX;
  let localRight = sz * (1 - spec.insetX);
  const localTop = sz * spec.insetY;
  const localHeight = sz - localTop;

  // Clip edge-peeking hit rect strictly to visible on-screen character pixels so right-edge scrollbars stay clickable
  if ((edgePeekSide === 'left' || edgePeekSide === 'right') && Number.isFinite(x) && area && Number.isFinite(area.x) && Number.isFinite(area.width)) {
    const visLeft = Math.max(0, area.x - x);
    const visRight = Math.min(sz, (area.x + area.width) - x);
    const clippedLeft = Math.max(localLeft, visLeft);
    const clippedRight = Math.min(localRight, visRight);
    if (clippedRight > clippedLeft + 8) {
      localLeft = clippedLeft;
      localRight = clippedRight;
    } else if (visRight > visLeft + 4) {
      localLeft = visLeft;
      localRight = visRight;
    }
  }

  return {
    x: ml + localLeft,
    y: mt + localTop,
    width: Math.max(12, localRight - localLeft),
    height: Math.max(12, localHeight),
    cornerRadius: Math.round(sz * spec.cornerRadius),
    alphaTest: Boolean(alphaTest)
  };
}

function rowHalfWidth(rect, localY) {
  const rx = rect.width / 2;
  const ry = rect.height / 2;
  const dy = Math.abs(localY - (rect.y + ry));
  if (dy > ry) return 0;
  if (rect.ellipse || rect.circle) {
    return rx * Math.sqrt(Math.max(0, 1 - (dy / ry) ** 2));
  }
  const radius = Math.min(rect.cornerRadius || 0, rx, ry);
  if (radius <= 0) return rx;
  const cornerY = Math.max(0, dy - (ry - radius));
  return rx - radius + Math.sqrt(Math.max(0, radius ** 2 - cornerY ** 2));
}

/**
 * Checks whether a screen-space cursor (in DIPs) falls inside any interactive region
 * belonging to an overlay window positioned at `windowOrigin` (in DIPs).
 * Optional `options.sampleAlpha(cssX, cssY, rect)` performs pixel-level alpha confirmation
 * on rects with `rect.alphaTest === true`.
 */
export function hitsInteractiveRegion(cursor, windowOrigin, rects, pageZoom = 1, options = null) {
  if (!cursor || !windowOrigin || !Array.isArray(rects) || rects.length === 0) {
    return false;
  }
  const lx = cursor.x - windowOrigin.x;
  const ly = cursor.y - windowOrigin.y;
  const sampleAlpha = typeof options?.sampleAlpha === 'function' ? options.sampleAlpha : null;
  const alphaThreshold = Number.isFinite(options?.alphaThreshold)
    ? options.alphaThreshold
    : DEFAULT_ALPHA_THRESHOLD;

  for (const rect of rects) {
    if (!rect || rect.width <= 0 || rect.height <= 0) continue;
    const hit = scaleHitRect(rect, pageZoom);
    if (lx < hit.x || lx >= hit.x + hit.width || ly < hit.y || ly >= hit.y + hit.height) {
      continue;
    }
    const cssX = lx / pageZoom;
    const cssY = ly / pageZoom;
    if (rect.ellipse || rect.circle || rect.cornerRadius) {
      const halfW = rowHalfWidth(rect, cssY);
      const centerX = rect.x + rect.width / 2;
      if (!(halfW > 0 && Math.abs(cssX - centerX) <= halfW)) {
        continue;
      }
    }
    if (sampleAlpha && rect.alphaTest) {
      const alpha = sampleAlpha(cssX, cssY, rect);
      if (typeof alpha === 'boolean') {
        if (!alpha) continue;
      } else if (typeof alpha === 'number' && Number.isFinite(alpha)) {
        if (alpha < alphaThreshold) continue;
      }
    }
    return true;
  }
  return false;
}
