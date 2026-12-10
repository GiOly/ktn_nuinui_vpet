/**
 * DIP-coordinate hit-testing for transparent overlay windows.
 * Inspired by gemini-chan-antigravity-pet's hit-test.mjs.
 */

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
 */
export function hitsInteractiveRegion(cursor, windowOrigin, rects, pageZoom = 1) {
  if (!cursor || !windowOrigin || !Array.isArray(rects) || rects.length === 0) {
    return false;
  }
  const lx = cursor.x - windowOrigin.x;
  const ly = cursor.y - windowOrigin.y;
  for (const rect of rects) {
    if (!rect || rect.width <= 0 || rect.height <= 0) continue;
    const hit = scaleHitRect(rect, pageZoom);
    if (lx < hit.x || lx >= hit.x + hit.width || ly < hit.y || ly >= hit.y + hit.height) {
      continue;
    }
    if (!rect.ellipse && !rect.circle && !rect.cornerRadius) {
      return true;
    }
    const halfW = rowHalfWidth(rect, ly / pageZoom);
    const centerX = rect.x + rect.width / 2;
    if (halfW > 0 && Math.abs(lx / pageZoom - centerX) <= halfW) {
      return true;
    }
  }
  return false;
}
