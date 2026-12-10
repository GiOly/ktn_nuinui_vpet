/**
 * Multi-monitor desktop geometry helpers (dsh-pet union-of-displays model).
 * Supports per-pet local windows roaming & throwing seamlessly across all monitors,
 * mixed-DPI scale seam detection, and hull-relative CSS coordinate conversion.
 */

export function rectContainsPoint(rect, x, y) {
  return x >= rect.x && x < rect.x + rect.width && y >= rect.y && y < rect.y + rect.height;
}

export function distanceToRectSq(rect, x, y) {
  const cx = Math.max(rect.x, Math.min(x, rect.x + rect.width));
  const cy = Math.max(rect.y, Math.min(y, rect.y + rect.height));
  const dx = x - cx;
  const dy = y - cy;
  return dx * dx + dy * dy;
}

export function indexAtPoint(rects, x, y) {
  if (!Array.isArray(rects)) return -1;
  for (let i = 0; i < rects.length; i++) {
    if (rectContainsPoint(rects[i], x, y)) return i;
  }
  return -1;
}

export function nearestIndex(rects, x, y) {
  if (!Array.isArray(rects) || rects.length === 0) return -1;
  let best = 0;
  let bestDist = Infinity;
  for (let i = 0; i < rects.length; i++) {
    const d = distanceToRectSq(rects[i], x, y);
    if (d < bestDist) {
      bestDist = d;
      best = i;
    }
  }
  return best;
}

export function scaleSeamsOf(displays) {
  const seams = new Set();
  for (let i = 0; i < displays.length; i++) {
    for (let j = 0; j < displays.length; j++) {
      if (i === j) continue;
      const a = displays[i];
      const b = displays[j];
      if (!a?.bounds || !b?.bounds) continue;
      if ((Number(a.scaleFactor) || 1) === (Number(b.scaleFactor) || 1)) continue;
      const abuts = Math.abs(a.bounds.x + a.bounds.width - b.bounds.x) <= 1;
      const vOverlap = a.bounds.y < b.bounds.y + b.bounds.height && b.bounds.y < a.bounds.y + a.bounds.height;
      if (abuts && vOverlap) seams.add(b.bounds.x);
    }
  }
  return [...seams].sort((p, q) => p - q);
}

/**
 * Builds dsh-pet-style virtual desktop geometry across all displays.
 * All returned `areas` and `panels` are expressed in CSS coordinates relative to `hull` (top-left = 0,0),
 * while `hull` holds the OS screen-space origin (divided by `scale`).
 */
export function buildDesktopGeometry(displays, primaryId, scale = 1) {
  const s = Number.isFinite(scale) && scale > 0 ? scale : 1;
  const list = Array.isArray(displays) && displays.length > 0 ? displays : [];
  if (list.length === 0) {
    return {
      scale: s,
      hull: { x: 0, y: 0, width: 1280, height: 720 },
      areas: [{ id: 0, x: 0, y: 0, width: 1280, height: 720 }],
      panels: [{ id: 0, x: 0, y: 0, width: 1280, height: 720 }],
      primaryIndex: 0,
      scaleSeams: []
    };
  }

  const rawAreas = list.map((d) => ({
    id: d.id,
    x: d.workArea.x / s,
    y: d.workArea.y / s,
    width: d.workArea.width / s,
    height: d.workArea.height / s
  }));
  const rawPanels = list.map((d) => ({
    id: d.id,
    x: d.bounds.x / s,
    y: d.bounds.y / s,
    width: d.bounds.width / s,
    height: d.bounds.height / s
  }));

  const hx = Math.min(...rawAreas.map((a) => a.x));
  const hy = Math.min(...rawAreas.map((a) => a.y));
  const hw = Math.max(...rawAreas.map((a) => a.x + a.width)) - hx;
  const hh = Math.max(...rawAreas.map((a) => a.y + a.height)) - hy;

  const areas = rawAreas.map((a) => ({
    id: a.id,
    x: a.x - hx,
    y: a.y - hy,
    width: a.width,
    height: a.height
  }));
  const panels = rawPanels.map((p) => ({
    id: p.id,
    x: p.x - hx,
    y: p.y - hy,
    width: p.width,
    height: p.height
  }));

  const primaryIndex = Math.max(0, list.findIndex((d) => d.id === primaryId));
  const scaleSeams = scaleSeamsOf(list).map((sx) => sx / s - hx);

  return {
    scale: s,
    hull: { x: hx, y: hy, width: hw, height: hh },
    areas,
    panels,
    primaryIndex,
    scaleSeams
  };
}

/**
 * Finds the display whose workArea or bounds contains (x, y), falling back to nearest.
 */
export function findDisplayForPoint(displays, x, y) {
  if (!Array.isArray(displays) || displays.length === 0) return null;
  for (const d of displays) {
    if (rectContainsPoint(d.workArea, x, y)) return d;
  }
  for (const d of displays) {
    if (rectContainsPoint(d.bounds, x, y)) return d;
  }
  let best = displays[0];
  let bestDist = Infinity;
  for (const d of displays) {
    const dist = distanceToRectSq(d.workArea, x, y);
    if (dist < bestDist) {
      bestDist = dist;
      best = d;
    }
  }
  return best;
}

/**
 * Default landing spot: bottom-right corner of a display's workArea with comfortable margin.
 */
export function defaultPetPosition(workArea, petSize, margin = 28) {
  const ox = Number.isFinite(workArea.x) ? workArea.x : 0;
  const oy = Number.isFinite(workArea.y) ? workArea.y : 0;
  const x = ox + Math.max(0, workArea.width - petSize - margin);
  const y = oy + Math.max(0, workArea.height - petSize);
  return { x, y };
}

/**
 * Clamps a pet's position (top-left) within a workArea rect.
 */
export function clampLocalPosition(x, y, petSize, workArea) {
  const ox = Number.isFinite(workArea.x) ? workArea.x : 0;
  const oy = Number.isFinite(workArea.y) ? workArea.y : 0;
  const maxX = ox + Math.max(0, workArea.width - petSize);
  const maxY = oy + Math.max(0, workArea.height - petSize);
  return {
    x: Math.max(ox, Math.min(x, maxX)),
    y: Math.max(oy, Math.min(y, maxY))
  };
}

/**
 * Clamps a hull-relative CSS pet position into the containing or nearest reachable display workArea
 * so the character is guaranteed to stay completely visible on screen after monitor hotplug or DPI changes.
 */
export function clampHullPosition(x, y, petSize, geo) {
  const areas = geo?.areas;
  if (!Array.isArray(areas) || areas.length === 0) return { x, y };
  const sz = Math.max(1, Number(petSize) || 0);
  const cx = x + sz / 2;
  const cy = y + sz / 2;
  let idx = indexAtPoint(areas, cx, cy);
  if (idx < 0) idx = nearestIndex(areas, cx, cy);
  const target = areas[idx] || areas[geo.primaryIndex] || areas[0];
  return clampLocalPosition(x, y, sz, target);
}

/**
 * Rebases a pet's hull-relative position when display hotplug shifts the virtual hull origin.
 */
export function rebaseHullPosition(x, y, prevHull, nextHull) {
  if (!prevHull || !nextHull) return { x, y };
  return {
    x: x + ((Number(prevHull.x) || 0) - (Number(nextHull.x) || 0)),
    y: y + ((Number(prevHull.y) || 0) - (Number(nextHull.y) || 0))
  };
}

/**
 * Resolves whether a global point (in screen DIPs) should switch the overlay window
 * to another monitor, returning the target display and local coordinates.
 */
export function resolveDisplayTransition(displays, currentDisplayId, globalCenterX, globalCenterY, petSize, confineToScreen = false) {
  if (!Array.isArray(displays) || displays.length === 0) return null;
  const current = displays.find(d => d.id === currentDisplayId) || displays[0];
  if (confineToScreen) {
    const local = clampLocalPosition(
      globalCenterX - current.workArea.x - petSize / 2,
      globalCenterY - current.workArea.y - petSize / 2,
      petSize,
      { x: 0, y: 0, width: current.workArea.width, height: current.workArea.height }
    );
    return { display: current, switched: false, localX: local.x, localY: local.y };
  }
  const target = findDisplayForPoint(displays, globalCenterX, globalCenterY) || current;
  const switched = target.id !== current.id;
  const local = clampLocalPosition(
    globalCenterX - target.workArea.x - petSize / 2,
    globalCenterY - target.workArea.y - petSize / 2,
    petSize,
    { x: 0, y: 0, width: target.workArea.width, height: target.workArea.height }
  );
  return { display: target, switched, localX: local.x, localY: local.y };
}
