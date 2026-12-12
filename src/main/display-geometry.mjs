/**
 * Multi-monitor desktop geometry helpers (dsh-pet union-of-displays model).
 * Supports per-pet local windows roaming & throwing seamlessly across all monitors,
 * L-shaped display projection (eliminating dead corners), normalized per-display
 * position persistence (`{ displayId, normX, normY }`), auto-hide taskbar edge strip
 * detection, mixed-DPI scale seam detection, and hull-relative CSS coordinate conversion.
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
 * Projects a pet's hull-relative CSS body position onto its containing or nearest real display
 * workArea — eliminating L-shaped multi-monitor dead zones while preserving seamless interior
 * seam crossing and outer-edge `edge_peek` overhang.
 */
export function projectPetBoundsToDisplay(
  bodyX,
  bodyY,
  size,
  areas,
  { minOnscreenPx = 56, maxOffscreenRatio = 0.58 } = {}
) {
  if (!Array.isArray(areas) || areas.length === 0 || !Number.isFinite(bodyX) || !Number.isFinite(bodyY)) {
    return { x: bodyX, y: bodyY, displayIndex: -1, displayId: null };
  }
  const sz = Math.max(1, Number(size) || 1);
  const cx = bodyX + sz / 2;
  const cy = bodyY + sz / 2;
  let idx = indexAtPoint(areas, cx, cy);
  if (idx < 0) idx = nearestIndex(areas, cx, cy);
  const target = areas[idx] || areas[0];

  const maxOffscreenX = Math.max(0, Math.min(sz * maxOffscreenRatio, sz - minOnscreenPx));
  const seamTol = 2;

  const hasLeftNeighbor = areas.some(
    (a, i) =>
      i !== idx &&
      Math.abs(a.x + a.width - target.x) <= seamTol &&
      a.y < target.y + target.height &&
      target.y < a.y + a.height
  );
  const hasRightNeighbor = areas.some(
    (a, i) =>
      i !== idx &&
      Math.abs(a.x - (target.x + target.width)) <= seamTol &&
      a.y < target.y + target.height &&
      target.y < a.y + a.height
  );
  const hasTopNeighbor = areas.some(
    (a, i) =>
      i !== idx &&
      Math.abs(a.y + a.height - target.y) <= seamTol &&
      a.x < target.x + target.width &&
      target.x < a.x + a.width
  );
  const hasBottomNeighbor = areas.some(
    (a, i) =>
      i !== idx &&
      Math.abs(a.y - (target.y + target.height)) <= seamTol &&
      a.x < target.x + target.width &&
      target.x < a.x + a.width
  );

  const minBodyX = hasLeftNeighbor ? target.x - sz * 0.5 : target.x - maxOffscreenX;
  const maxBodyX = hasRightNeighbor ? target.x + target.width - sz * 0.5 : target.x + target.width - sz + maxOffscreenX;
  const minBodyY = hasTopNeighbor ? target.y - sz * 0.5 : target.y - Math.max(0, sz - minOnscreenPx);
  const maxBodyY = hasBottomNeighbor ? target.y + target.height - sz * 0.5 : target.y + target.height - Math.min(sz, minOnscreenPx);

  return {
    x: Math.max(minBodyX, Math.min(maxBodyX, bodyX)),
    y: Math.max(minBodyY, Math.min(maxBodyY, bodyY)),
    displayIndex: idx,
    displayId: target.id ?? null
  };
}

/**
 * Serializes a hull-relative CSS position into a topology-resilient normalized per-display record
 * `{ space: 'display-norm', displayId, normX, normY, x, y }` so adding/removing a left/top
 * monitor or changing DPI/resolution between launches never teleports the pet.
 */
export function serializePetPosition(x, y, petSize, geo) {
  const areas = geo?.areas;
  const sz = Math.max(1, Number(petSize) || 1);
  if (!Array.isArray(areas) || areas.length === 0) {
    return { space: 'hull', x: Math.round(x), y: Math.round(y) };
  }
  const cx = x + sz / 2;
  const cy = y + sz / 2;
  let idx = indexAtPoint(areas, cx, cy);
  if (idx < 0) idx = nearestIndex(areas, cx, cy);
  const area = areas[idx] || areas[geo.primaryIndex] || areas[0];
  const spanX = Math.max(1, area.width - sz);
  const spanY = Math.max(1, area.height - sz);
  const clamp01 = (v) => Math.max(0, Math.min(1, v));
  const normX = Math.round(clamp01((x - area.x) / spanX) * 10_000) / 10_000;
  const normY = Math.round(clamp01((y - area.y) / spanY) * 10_000) / 10_000;
  return {
    space: 'display-norm',
    displayId: area.id,
    normX,
    normY,
    x: Math.round(x),
    y: Math.round(y)
  };
}

/**
 * Restores a persisted pet position into hull-relative CSS coordinates.
 * Supports:
 *   1. Normalized display coords `{ displayId, normX, normY }` (preferred)
 *   2. Legacy hull coords `{ space: 'hull', x, y }`
 *   3. Legacy display-local coords `{ displayId, x, y }`
 */
export function restorePetPosition(saved, petSize, geo) {
  const areas = geo?.areas;
  if (!saved || typeof saved !== 'object' || !Array.isArray(areas) || areas.length === 0) {
    return null;
  }
  const sz = Math.max(1, Number(petSize) || 1);
  const primaryArea = areas[geo.primaryIndex] || areas[0];

  if (Number.isFinite(saved.normX) && Number.isFinite(saved.normY)) {
    const area = areas.find((a) => a.id === saved.displayId) || primaryArea;
    const spanX = Math.max(0, area.width - sz);
    const spanY = Math.max(0, area.height - sz);
    const nx = Math.max(0, Math.min(1, saved.normX));
    const ny = Math.max(0, Math.min(1, saved.normY));
    return {
      x: area.x + nx * spanX,
      y: area.y + ny * spanY
    };
  }

  if (Number.isFinite(saved.x) && Number.isFinite(saved.y)) {
    if (saved.space === 'hull') {
      return clampHullPosition(saved.x, saved.y, sz, geo);
    }
    const targetArea = areas.find((a) => a.id === saved.displayId) || primaryArea;
    const clamped = clampLocalPosition(saved.x, saved.y, sz, {
      x: 0,
      y: 0,
      width: targetArea.width,
      height: targetArea.height
    });
    return { x: targetArea.x + clamped.x, y: targetArea.y + clamped.y };
  }

  return null;
}

/**
 * Returns true if the screen cursor sits within the bottom `stripCssPx` auto-hide
 * taskbar activation zone of its containing monitor panel.
 */
export function isInBottomTaskbarStrip(cursor, geo, scale = 1, stripCssPx = 4) {
  if (!cursor || !geo?.panels?.length || !Number.isFinite(scale) || scale <= 0) return false;
  const cssX = cursor.x / scale - geo.hull.x;
  const cssY = cursor.y / scale - geo.hull.y;
  const idx = indexAtPoint(geo.panels, cssX, cssY);
  if (idx < 0) return false;
  const panel = geo.panels[idx];
  return panel.y + panel.height - cssY <= stripCssPx;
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
