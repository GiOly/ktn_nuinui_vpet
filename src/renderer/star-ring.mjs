/**
 * Hatsuboshi 6-Node Smart Star-Ring Quick Dock (`star-ring.mjs`)
 *
 * Pure-ESM compatible (Node-testable `computeStarRingLayout` + DOM `createStarRing`):
 *   - Replaces jarring Win32 context menu on normal right-click while keeping Shift+Right-Click
 *     and the compact `[⋯]` micro-button as full native menu fallbacks.
 *   - Adaptive 200-deg arc automatically mirrors right near left edges and flips downward near top edges,
 *     strictly clamping every satellite node inside the visible viewport/workArea.
 *   - 6 focused companion nodes: TALK (orange-gold primary), VOICE (whisper), ACT (4-tile micro-drawer),
 *     MODE (active / quiet 1-click toggle), SLEEP/WAKE, CONF (settings).
 */

export const STAR_RING_QUICK_ACTIONS = Object.freeze([
  Object.freeze({
    id: 'idol_wink_kiss',
    eyebrow: 'WINK',
    label: { zh: '偶像飞吻', ja: 'ウィンク' }
  }),
  Object.freeze({
    id: 'peek_passbook',
    eyebrow: 'BANK',
    label: { zh: '偷看存折', ja: '通帳チラ見' }
  }),
  Object.freeze({
    id: 'eat_pudding',
    eyebrow: 'SWEETS',
    label: { zh: '吃布丁', ja: 'プリン' }
  }),
  Object.freeze({
    id: 'music_groove',
    eyebrow: 'GROOVE',
    label: { zh: '听歌摇摆', ja: 'ノリノリ' }
  })
]);

export const STAR_RING_ITEMS = Object.freeze([
  Object.freeze({
    id: 'talk',
    eyebrow: 'TALK',
    primary: true,
    label: { zh: '快捷对话', ja: 'クイック会話' }
  }),
  Object.freeze({
    id: 'whisper',
    eyebrow: 'VOICE',
    label: { zh: '碎碎念', ja: 'ひとりごと' }
  }),
  Object.freeze({
    id: 'actions',
    eyebrow: 'ACT',
    hasDrawer: true,
    label: { zh: '招牌动作', ja: 'アクション' }
  }),
  Object.freeze({
    id: 'mode',
    eyebrow: 'MODE',
    label: { zh: '陪伴模式', ja: 'モード切替' }
  }),
  Object.freeze({
    id: 'sleep',
    eyebrow: 'SLEEP',
    label: { zh: '去睡觉', ja: 'おやすみ' }
  }),
  Object.freeze({
    id: 'settings',
    eyebrow: 'CONF',
    label: { zh: '桌宠设置', ja: '設定を開く' }
  })
]);

const MODE_META = Object.freeze({
  active: {
    eyebrow: 'ACTIVE',
    zh: '活跃陪伴',
    ja: 'アクティブ',
    dot: '#F8C112'
  },
  quiet: {
    eyebrow: 'QUIET',
    zh: '免打扰中',
    ja: '通知オフ中',
    dot: '#2B3548'
  }
});

const MODE_CYCLE = ['active', 'quiet'];
const DEG2RAD = Math.PI / 180;
const AUTO_CLOSE_BUFFER_MS = 420;
const CLOSE_ANIM_MS = 125;

function clamp(v, lo, hi) {
  if (hi < lo) return (lo + hi) / 2;
  return Math.max(lo, Math.min(hi, v));
}

function computeArcUnitBounds(startDeg, endDeg) {
  const lo = Math.min(startDeg, endDeg);
  const hi = Math.max(startDeg, endDeg);
  const sampleAngles = [lo, hi];
  const firstCardinal = Math.ceil(lo / 90) * 90;
  for (let deg = firstCardinal; deg <= hi; deg += 90) {
    sampleAngles.push(deg);
  }
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const deg of sampleAngles) {
    const rad = deg * DEG2RAD;
    const c = Math.cos(rad);
    const s = Math.sin(rad);
    if (c < minX) minX = c;
    if (c > maxX) maxX = c;
    if (s < minY) minY = s;
    if (s > maxY) maxY = s;
  }
  return {
    minX,
    maxX,
    minY,
    maxY,
    spanX: Math.max(1e-6, maxX - minX),
    spanY: Math.max(1e-6, maxY - minY)
  };
}

function pickNodeLabelSide(x, y, cx, cy, bounds, halfNode) {
  const TAG_W = 104;
  const TAG_H = 38;
  const TAG_GAP = 9;
  const { minX, minY, maxX, maxY } = bounds;
  const fit = {
    left: x - halfNode - TAG_GAP - TAG_W >= minX && y - TAG_H / 2 >= minY && y + TAG_H / 2 <= maxY,
    right: x + halfNode + TAG_GAP + TAG_W <= maxX && y - TAG_H / 2 >= minY && y + TAG_H / 2 <= maxY,
    top: y - halfNode - TAG_GAP - TAG_H >= minY && x - TAG_W / 2 >= minX && x + TAG_W / 2 <= maxX,
    bottom: y + halfNode + TAG_GAP + TAG_H <= maxY && x - TAG_W / 2 >= minX && x + TAG_W / 2 <= maxX
  };

  const dx = x - cx;
  const dy = y - cy;
  const hOut = dx < 0 ? 'left' : 'right';
  const hIn = dx < 0 ? 'right' : 'left';
  const vOut = dy <= 0 ? 'top' : 'bottom';
  const vIn = dy <= 0 ? 'bottom' : 'top';
  const order = Math.abs(dx) >= Math.abs(dy) * 0.65
    ? [hOut, vOut, vIn, hIn]
    : [vOut, hOut, hIn, vIn];

  for (const side of order) {
    if (fit[side]) return side;
  }

  // Fallback for ultra-compact bounds: maximize available margin on the chosen side
  const scores = {
    left: x - halfNode - TAG_GAP - minX,
    right: maxX - (x + halfNode + TAG_GAP),
    top: y - halfNode - TAG_GAP - minY,
    bottom: maxY - (y + halfNode + TAG_GAP)
  };
  let best = order[0];
  let bestScore = -Infinity;
  for (const side of order) {
    if (scores[side] > bestScore) {
      bestScore = scores[side];
      best = side;
    }
  }
  return best;
}

function solveMoreButtonPosition({
  ax,
  ay,
  cx,
  cy,
  r,
  startAngleDeg,
  endAngleDeg,
  nodes,
  bounds,
  halfNode
}) {
  const { minX, minY, maxX, maxY } = bounds;
  const moreHalf = 12;
  const morePad = Math.min(18, Math.max(moreHalf, (maxX - minX) / 2), Math.max(moreHalf, (maxY - minY) / 2));
  const loX = minX + morePad;
  const hiX = maxX - morePad;
  const loY = minY + morePad;
  const hiY = maxY - morePad;

  const midRad = ((startAngleDeg + endAngleDeg) / 2) * DEG2RAD;
  const oppRad = midRad + Math.PI;
  const sweepSign = endAngleDeg >= startAngleDeg ? 1 : -1;
  const first = nodes[0] || { x: cx, y: cy };
  const last = nodes[nodes.length - 1] || first;
  const stepClear = halfNode + moreHalf + 15; // ~48px crisp visual separation

  const rawCandidates = [
    // 1. Calm opposite side of the arc (ideal when open space exists opposite the 6 buttons)
    { x: cx + Math.cos(oppRad) * r * 0.78, y: cy + Math.sin(oppRad) * r * 0.78, prio: 0 },
    { x: cx + Math.cos(oppRad + 0.42) * r * 0.80, y: cy + Math.sin(oppRad + 0.42) * r * 0.80, prio: 1 },
    { x: cx + Math.cos(oppRad - 0.42) * r * 0.80, y: cy + Math.sin(oppRad - 0.42) * r * 0.80, prio: 1 },
    // 2. Orbit continuations slightly past CONF (end) or TALK (start)
    {
      x: cx + Math.cos((endAngleDeg + sweepSign * 26) * DEG2RAD) * r,
      y: cy + Math.sin((endAngleDeg + sweepSign * 26) * DEG2RAD) * r,
      prio: 2
    },
    {
      x: cx + Math.cos((startAngleDeg - sweepSign * 26) * DEG2RAD) * r,
      y: cy + Math.sin((startAngleDeg - sweepSign * 26) * DEG2RAD) * r,
      prio: 3
    },
    // 3. Clean tangent satellites beside CONF or TALK (ideal along vertical screen edges & corners)
    { x: last.x, y: last.y + stepClear, prio: 4 },
    { x: last.x, y: last.y - stepClear, prio: 4 },
    { x: last.x + stepClear, y: last.y, prio: 4 },
    { x: last.x - stepClear, y: last.y, prio: 4 },
    { x: first.x, y: first.y - stepClear, prio: 5 },
    { x: first.x, y: first.y + stepClear, prio: 5 },
    { x: first.x + stepClear, y: first.y, prio: 5 },
    { x: first.x - stepClear, y: first.y, prio: 5 },
    // 4. Diagonal calm pockets around center
    { x: cx + r * 0.62, y: cy + r * 0.58, prio: 6 },
    { x: cx - r * 0.62, y: cy + r * 0.58, prio: 6 },
    { x: cx + r * 0.62, y: cy - r * 0.58, prio: 6 },
    { x: cx - r * 0.62, y: cy - r * 0.58, prio: 6 }
  ];

  const minReqClear = halfNode + moreHalf + 11; // 44px center-to-center => >=11px visible gap
  let best = null;
  let bestScore = -Infinity;

  for (const cand of rawCandidates) {
    const x = Math.round(clamp(cand.x, loX, hiX) * 10) / 10;
    const y = Math.round(clamp(cand.y, loY, hiY) * 10) / 10;
    const clampShift = Math.hypot(x - cand.x, y - cand.y);
    let minNodeDist = Infinity;
    for (const node of nodes) {
      const d = Math.hypot(x - node.x, y - node.y);
      if (d < minNodeDist) minNodeDist = d;
    }
    const anchorDist = Math.hypot(x - ax, y - ay);
    const meetsClear = minNodeDist >= minReqClear;
    const clearOfFace = anchorDist >= 56;

    // Prioritize zero overlap with ring buttons first, then staying off Kotone's face, then natural ergonomics
    let score = 0;
    if (meetsClear) {
      score += 10000;
      score += clearOfFace ? 1000 : anchorDist * 10;
      score -= cand.prio * 35;
      score -= Math.min(180, clampShift * 2.2);
      // Prefer compact proximity to the ring (around 50–120px from nearest button)
      score -= Math.abs(minNodeDist - 64) * 0.6;
    } else {
      score += minNodeDist * 100 + anchorDist * 2 - cand.prio * 5;
    }

    if (score > bestScore) {
      bestScore = score;
      best = { x, y };
    }
  }

  return best || { x: Math.round(clamp(cx, loX, hiX) * 10) / 10, y: Math.round(clamp(cy, loY, hiY) * 10) / 10 };
}

function rectOverlapArea(ax1, ay1, ax2, ay2, bx1, by1, bx2, by2) {
  const ox = Math.max(0, Math.min(ax2, bx2) - Math.max(ax1, bx1));
  const oy = Math.max(0, Math.min(ay2, by2) - Math.max(ay1, by1));
  return ox * oy;
}

/**
 * Pure geometry solver for the 4-tile ACT mini-drawer.
 * Selects a position around `nodes[2]` (ACT) strictly inside `layout.bounds` that avoids
 * covering both `ACT` itself and all sibling Star-Ring buttons whenever open room exists.
 */
export function computeStarRingDrawerPosition(layout, drawerW = 208, drawerH = 104, { nodeSize = 42, edgePad = 8 } = {}) {
  const actNode = layout?.nodes?.[2];
  if (!layout || !actNode) return { left: 0, top: 0, side: 'right' };
  const { minX, minY, maxX, maxY } = layout.bounds;
  const dw = Math.max(80, Number(drawerW) || 208);
  const dh = Math.max(48, Number(drawerH) || 104);
  const halfNode = Math.max(14, (Number(nodeSize) || 42) / 2);
  const gap = halfNode + 8;
  const loX = minX + edgePad;
  const hiX = Math.max(loX, maxX - dw - edgePad);
  const loY = minY + edgePad;
  const hiY = Math.max(loY, maxY - dh - edgePad);

  const refX = Number.isFinite(layout.centerX) ? layout.centerX : layout.anchorX;
  const refY = Number.isFinite(layout.centerY) ? layout.centerY : layout.anchorY;
  const dx = actNode.x - refX;
  const dy = actNode.y - refY;
  const hOut = dx < 0 ? 'left' : 'right';
  const vOut = dy <= 0 ? 'top' : 'bottom';

  let minRingY = Infinity;
  let maxRingY = -Infinity;
  for (const node of layout.nodes) {
    if (node.y < minRingY) minRingY = node.y;
    if (node.y > maxRingY) maxRingY = node.y;
  }

  const rawCandidates = [
    { side: 'right', left: actNode.x + gap, top: actNode.y - dh / 2, prio: hOut === 'right' ? 0 : 2 },
    { side: 'left', left: actNode.x - gap - dw, top: actNode.y - dh / 2, prio: hOut === 'left' ? 0 : 2 },
    { side: 'top', left: actNode.x - dw / 2, top: actNode.y - gap - dh, prio: vOut === 'top' ? 1 : 3 },
    { side: 'bottom', left: actNode.x - dw / 2, top: actNode.y + gap, prio: vOut === 'bottom' ? 1 : 3 },
    { side: 'top-left', left: actNode.x - dw - 10, top: actNode.y - dh - 14, prio: 2 },
    { side: 'top-right', left: actNode.x + 10, top: actNode.y - dh - 14, prio: 2 },
    { side: 'bottom-left', left: actNode.x - dw - 10, top: actNode.y + 14, prio: 3 },
    { side: 'bottom-right', left: actNode.x + 10, top: actNode.y + 14, prio: 3 },
    { side: 'top', left: actNode.x - dw / 2, top: minRingY - halfNode - 10 - dh, prio: 4 },
    { side: 'bottom', left: actNode.x - dw / 2, top: maxRingY + halfNode + 10, prio: 4 }
  ];

  let best = null;
  let bestScore = -Infinity;

  for (const cand of rawCandidates) {
    const left = clamp(cand.left, loX, hiX);
    const top = clamp(cand.top, loY, hiY);
    const right = left + dw;
    const bottom = top + dh;

    const actPad = halfNode + 4;
    const actOverlap = rectOverlapArea(
      left,
      top,
      right,
      bottom,
      actNode.x - actPad,
      actNode.y - actPad,
      actNode.x + actPad,
      actNode.y + actPad
    );

    let siblingOverlap = 0;
    const sibPad = halfNode + 3;
    for (const node of layout.nodes) {
      if (node.index === actNode.index) continue;
      siblingOverlap += rectOverlapArea(
        left,
        top,
        right,
        bottom,
        node.x - sibPad,
        node.y - sibPad,
        node.x + sibPad,
        node.y + sibPad
      );
    }

    const faceOverlap = rectOverlapArea(
      left,
      top,
      right,
      bottom,
      layout.anchorX - 46,
      layout.anchorY - 46,
      layout.anchorX + 46,
      layout.anchorY + 46
    );

    const nearX = clamp(actNode.x, left, right);
    const nearY = clamp(actNode.y, top, bottom);
    const gapToAct = Math.hypot(actNode.x - nearX, actNode.y - nearY);

    let score = 100000;
    score -= actOverlap * 500;
    score -= siblingOverlap * 60;
    score -= faceOverlap * 0.4;
    score -= gapToAct * 1.4;
    score -= cand.prio * 12;

    if (score > bestScore) {
      bestScore = score;
      best = { left: Math.round(left), top: Math.round(top), side: cand.side };
    }
  }

  return best || { left: Math.round(loX), top: Math.round(loY), side: 'right' };
}

/**
 * Pure geometry solver for the 6-node Hatsuboshi Star-Ring arc.
 * Safe to import and unit test directly under Node without DOM globals.
 *
 * Analytical arc-in-box invariant:
 *   Instead of clamping individual buttons onto screen borders (which decouples them from
 *   the circular SVG orbit path), we compute the exact unit-circle bounding box of the arc
 *   (including interior cardinal extrema), fit the radius cleanly inside `bounds`, and clamp
 *   the shared circle center `(centerX, centerY)` ONCE. Every button therefore sits strictly
 *   inside `bounds` AND lies on the EXACT same SVG circle `(centerX, centerY, radius)`.
 */
export function computeStarRingLayout({
  anchorX,
  anchorY,
  viewportW,
  viewportH,
  radius = 136,
  count = 6,
  nodeSize = 42,
  margin = 12,
  bounds = null
} = {}) {
  const vw = Math.max(120, Number(viewportW) || 640);
  const vh = Math.max(120, Number(viewportH) || 640);
  const minX = Number.isFinite(bounds?.minX) ? Math.max(0, bounds.minX) : 0;
  const minY = Number.isFinite(bounds?.minY) ? Math.max(0, bounds.minY) : 0;
  const maxX = Number.isFinite(bounds?.maxX) ? Math.min(vw, bounds.maxX) : vw;
  const maxY = Number.isFinite(bounds?.maxY) ? Math.min(vh, bounds.maxY) : vh;

  const ax = Number.isFinite(anchorX) ? anchorX : (minX + maxX) / 2;
  const ay = Number.isFinite(anchorY) ? anchorY : (minY + maxY) / 2;
  const n = Math.max(1, Math.round(Number(count) || 6));
  const nodeDiam = Math.max(28, Number(nodeSize) || 42);
  const halfNode = nodeDiam / 2;
  const pad = halfNode + Math.max(4, Number(margin) || 12);
  const reqR = Math.max(56, Number(radius) || 136);

  const effPadX = Math.min(pad, Math.max(halfNode, (maxX - minX) / 2));
  const effPadY = Math.min(pad, Math.max(halfNode, (maxY - minY) / 2));
  let safeMinX = Math.ceil((minX + effPadX) * 10) / 10;
  let safeMaxX = Math.floor((maxX - effPadX) * 10) / 10;
  if (safeMaxX < safeMinX) {
    const mid = Math.round(((minX + maxX) / 2) * 10) / 10;
    safeMinX = mid;
    safeMaxX = mid;
  }
  let safeMinY = Math.ceil((minY + effPadY) * 10) / 10;
  let safeMaxY = Math.floor((maxY - effPadY) * 10) / 10;
  if (safeMaxY < safeMinY) {
    const mid = Math.round(((minY + maxY) / 2) * 10) / 10;
    safeMinY = mid;
    safeMaxY = mid;
  }
  const safeW = Math.max(0, safeMaxX - safeMinX);
  const safeH = Math.max(0, safeMaxY - safeMinY);

  const relX = ax - minX;
  const relY = ay - minY;
  const spaceRight = maxX - ax;
  const spaceBottom = maxY - ay;

  const edgeThreshX = Math.max(180, reqR + pad + 10);
  const rightThreshX = Math.max(155, reqR + pad + 10);
  const bottomThreshY = Math.max(155, reqR + pad + 10);

  const nearLeft = relX < edgeThreshX;
  const nearRight = !nearLeft && spaceRight < rightThreshX;
  const nearTop = relY < 140;
  const nearBottom = !nearTop && spaceBottom < bottomThreshY;

  let placement = 'upper-left';
  let startAngleDeg = -215;
  let endAngleDeg = -15;

  if (nearTop && nearLeft) {
    placement = 'lower-right';
    startAngleDeg = -40;
    endAngleDeg = 90;
  } else if (nearTop && nearRight) {
    placement = 'lower-left';
    startAngleDeg = 220;
    endAngleDeg = 90;
  } else if (nearTop) {
    placement = 'lower';
    startAngleDeg = -10;
    endAngleDeg = 190;
  } else if (nearBottom && nearLeft) {
    placement = 'upper-right';
    startAngleDeg = -90;
    endAngleDeg = 40;
  } else if (nearBottom && nearRight) {
    placement = 'upper-left';
    startAngleDeg = -90;
    endAngleDeg = -220;
  } else if (nearBottom) {
    placement = 'upper-left';
    startAngleDeg = -190;
    endAngleDeg = 10;
  } else if (nearLeft) {
    placement = 'upper-right';
    startAngleDeg = -85;
    endAngleDeg = 85;
  } else if (nearRight) {
    placement = 'upper-left';
    startAngleDeg = -95;
    endAngleDeg = -265;
  }

  const unit = computeArcUnitBounds(startAngleDeg, endAngleDeg);
  const maxFitR = Math.min(safeW / unit.spanX, safeH / unit.spanY);
  const r = Math.max(20, Math.min(reqR, maxFitR));
  const cx = clamp(ax, safeMinX - unit.minX * r, safeMaxX - unit.maxX * r);
  const cy = clamp(ay, safeMinY - unit.minY * r, safeMaxY - unit.maxY * r);

  const boundsRect = { minX, minY, maxX, maxY };
  const nodes = [];
  const step = n > 1 ? (endAngleDeg - startAngleDeg) / (n - 1) : 0;

  let minNodeX = Math.min(cx + unit.minX * r, cx + unit.maxX * r);
  let maxNodeX = Math.max(cx + unit.minX * r, cx + unit.maxX * r);
  let minNodeY = Math.min(cy + unit.minY * r, cy + unit.maxY * r);
  let maxNodeY = Math.max(cy + unit.minY * r, cy + unit.maxY * r);

  for (let i = 0; i < n; i++) {
    const angleDeg = startAngleDeg + step * i;
    const rad = angleDeg * DEG2RAD;
    const rawX = cx + Math.cos(rad) * r;
    const rawY = cy + Math.sin(rad) * r;
    const x = Math.round(rawX * 10) / 10;
    const y = Math.round(rawY * 10) / 10;
    const dx = x - cx;
    const dy = y - cy;
    const labelSide = pickNodeLabelSide(x, y, cx, cy, boundsRect, halfNode);

    nodes.push({
      index: i,
      x,
      y,
      dx: Math.round(dx * 10) / 10,
      dy: Math.round(dy * 10) / 10,
      angleDeg: Math.round(angleDeg * 10) / 10,
      labelSide
    });
    if (x < minNodeX) minNodeX = x;
    if (x > maxNodeX) maxNodeX = x;
    if (y < minNodeY) minNodeY = y;
    if (y > maxNodeY) maxNodeY = y;
  }

  // Compact [⋯] native fallback micro-button guaranteed clear of all 6 buttons and inside bounds
  const moreBtn = solveMoreButtonPosition({
    ax,
    ay,
    cx,
    cy,
    r,
    startAngleDeg,
    endAngleDeg,
    nodes,
    bounds: boundsRect,
    halfNode
  });

  if (moreBtn.x < minNodeX) minNodeX = moreBtn.x;
  if (moreBtn.x > maxNodeX) maxNodeX = moreBtn.x;
  if (moreBtn.y < minNodeY) minNodeY = moreBtn.y;
  if (moreBtn.y > maxNodeY) maxNodeY = moreBtn.y;

  const first = nodes[0] || { x: cx, y: cy };
  const last = nodes[nodes.length - 1] || first;
  const spanAbs = Math.abs(endAngleDeg - startAngleDeg);
  const largeArc = spanAbs > 180 ? 1 : 0;
  const sweepFlag = endAngleDeg >= startAngleDeg ? 1 : 0;
  const chordHalf = Math.hypot(last.x - first.x, last.y - first.y) / 2;
  const rSvg = Math.max(r, chordHalf);
  const arcPath = nodes.length >= 2
    ? `M ${first.x} ${first.y} A ${rSvg.toFixed(2)} ${rSvg.toFixed(2)} 0 ${largeArc} ${sweepFlag} ${last.x} ${last.y}`
    : '';

  const haloPad = halfNode + 20;
  const bx1 = clamp(minNodeX - haloPad, 0, vw);
  const by1 = clamp(minNodeY - haloPad, 0, vh);
  const bx2 = clamp(maxNodeX + haloPad, 0, vw);
  const by2 = clamp(maxNodeY + haloPad, 0, vh);

  return {
    placement,
    anchorX: ax,
    anchorY: ay,
    centerX: Math.round(cx * 10) / 10,
    centerY: Math.round(cy * 10) / 10,
    radius: Math.round(r * 10) / 10,
    startAngleDeg,
    endAngleDeg,
    nodes,
    moreBtn,
    startStar: { x: first.x, y: first.y },
    endStar: { x: last.x, y: last.y },
    arcPath,
    bounds: boundsRect,
    orbitBox: {
      x: Math.round(bx1),
      y: Math.round(by1),
      width: Math.max(0, Math.round(bx2 - bx1)),
      height: Math.max(0, Math.round(by2 - by1)),
      cornerRadius: 42
    }
  };
}

function renderIconSvg(id, { sleeping = false, quiet = false } = {}) {
  switch (id) {
    case 'talk':
      // Official Hatsuboshi Commu bubble with diagonal highlight slash
      return `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M5 6.5C5 5.1 6.1 4 7.5 4h9C17.9 4 19 5.1 19 6.5v7c0 1.4-1.1 2.5-2.5 2.5H11l-4 3.5V16H7.5C6.1 16 5 14.9 5 13.5v-7Z"/>
        <path d="M9 9.5h6M9 12.5h3.5"/>
      </svg>`;
    case 'whisper':
      return `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M12 4l1.4 3.6L17 9l-3.6 1.4L12 14l-1.4-3.6L7 9l3.6-1.4L12 4Z"/>
        <path d="M17.5 13.5v4.2a1.8 1.8 0 1 1-1.8-1.8h1.8Z"/>
        <circle cx="6.8" cy="17.2" r="1.2" fill="currentColor" stroke="none"/>
      </svg>`;
    case 'actions':
      return `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <polygon points="8,6 19,12 8,18" fill="currentColor" fill-opacity="0.16"/>
        <path d="M5 5l.9 2.1L8 8l-2.1.9L5 11l-.9-2.1L2 8l2.1-.9L5 5Z" fill="currentColor" stroke="none"/>
      </svg>`;
    case 'mode':
      if (quiet) {
        return `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M10.3 4.2A6 6 0 0 1 18 10v3.2c0 .9.3 1.7.8 2.3"/>
          <path d="M6.4 6.4A6 6 0 0 0 6 10v3.5c0 1.2-.5 2.2-1.4 3h11.9"/>
          <path d="M10 19.5a2.2 2.2 0 0 0 4 0"/>
          <line x1="3.5" y1="3.5" x2="20.5" y2="20.5"/>
        </svg>`;
      }
      return `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M18 10a6 6 0 1 0-12 0v3.5c0 1.2-.5 2.2-1.4 3h14.8c-.9-.8-1.4-1.8-1.4-3V10Z"/>
        <path d="M10 19.5a2.2 2.2 0 0 0 4 0"/>
      </svg>`;
    case 'sleep':
      if (sleeping) {
        return `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <circle cx="12" cy="12" r="4"/>
          <path d="M12 3v2.2M12 18.8V21M3 12h2.2M18.8 12H21M5.6 5.6l1.6 1.6M16.8 16.8l1.6 1.6M18.4 5.6l-1.6 1.6M7.2 16.8l-1.6 1.6"/>
        </svg>`;
      }
      return `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M19.5 14.5A7.5 7.5 0 0 1 9.5 4.5a7.5 7.5 0 1 0 10 10Z"/>
        <path d="M16 5l.7 1.8L18.5 7.5l-1.8.7L16 10l-.7-1.8-1.8-.7 1.8-.7L16 5Z" fill="currentColor" stroke="none"/>
      </svg>`;
    case 'settings':
    default:
      return `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <circle cx="12" cy="12" r="3.2"/>
        <path d="M12 3.8v2M12 18.2v2M4.9 7.9l1.7 1M17.4 15.1l1.7 1M4.9 16.1l1.7-1M17.4 8.9l1.7-1"/>
      </svg>`;
  }
}

export function createStarRing({
  container,
  onAction,
  onOpenNativeMenu,
  onHitChange,
  getLanguage
} = {}) {
  let openState = false;
  let drawerOpen = false;
  let currentLayout = null;
  let sleeping = false;
  let presenceMode = 'active';
  let closeAnimTimer = null;
  let autoCloseTimer = null;
  let lastOpenClientPt = { x: 0, y: 0 };

  function lang() {
    const raw = typeof getLanguage === 'function' ? getLanguage() : 'zh';
    return raw === 'ja' ? 'ja' : 'zh';
  }

  container.innerHTML = `
    <div class="star-ring" role="menu" aria-label="ことね快捷星环">
      <svg class="star-ring-orbit" aria-hidden="true">
        <path class="star-ring-arc" d="" />
        <g class="star-ring-star-start">
          <path d="M0 -6 L1.5 -1.5 L6 0 L1.5 1.5 L0 6 L-1.5 1.5 L-6 0 L-1.5 -1.5 Z" />
        </g>
        <g class="star-ring-star-end">
          <path d="M0 -6 L1.5 -1.5 L6 0 L1.5 1.5 L0 6 L-1.5 1.5 L-6 0 L-1.5 -1.5 Z" />
        </g>
      </svg>
      <div class="star-ring-nodes"></div>
      <div class="star-ring-drawer" hidden role="menu" aria-label="招牌动作"></div>
      <button type="button" class="star-ring-more" title="完整菜单 (Shift+右键)" aria-label="完整菜单">
        <span aria-hidden="true">⋯</span>
      </button>
    </div>
  `;

  const ringEl = container.querySelector('.star-ring');
  const orbitSvg = container.querySelector('.star-ring-orbit');
  const arcPathEl = container.querySelector('.star-ring-arc');
  const startStarG = container.querySelector('.star-ring-star-start');
  const endStarG = container.querySelector('.star-ring-star-end');
  const nodesHost = container.querySelector('.star-ring-nodes');
  const drawerEl = container.querySelector('.star-ring-drawer');
  const moreBtnEl = container.querySelector('.star-ring-more');

  const nodeButtons = new Map();

  function bindReliableActivate(el, handler) {
    let downPtrId = null;
    let lastPointerActivateAt = -Infinity;
    el.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.stopPropagation();
      cancelAutoClose();
      downPtrId = e.pointerId;
    });
    el.addEventListener('pointerup', (e) => {
      if (e.button !== 0 || downPtrId === null || e.pointerId !== downPtrId) return;
      downPtrId = null;
      e.stopPropagation();
      const r = el.getBoundingClientRect();
      const slop = 10;
      const inBounds =
        r.width > 0 &&
        r.height > 0 &&
        e.clientX >= r.left - slop &&
        e.clientX <= r.right + slop &&
        e.clientY >= r.top - slop &&
        e.clientY <= r.bottom + slop;
      if (!inBounds) return;
      lastPointerActivateAt = performance.now();
      handler(e);
    });
    el.addEventListener('pointercancel', () => {
      downPtrId = null;
    });
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      downPtrId = null;
      if (performance.now() - lastPointerActivateAt < 350) return;
      handler(e);
    });
  }

  for (let i = 0; i < STAR_RING_ITEMS.length; i++) {
    const item = STAR_RING_ITEMS[i];
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'star-ring-node';
    btn.dataset.ringId = item.id;
    btn.setAttribute('role', 'menuitem');
    if (item.primary) btn.classList.add('is-primary');
    if (item.hasDrawer) btn.classList.add('has-drawer');
    btn.style.setProperty('--sr-delay', `${i * 24}ms`);
    btn.innerHTML = `
      <span class="sr-icon">${renderIconSvg(item.id, { sleeping })}</span>
      <span class="sr-mode-dot" hidden aria-hidden="true"></span>
      <span class="sr-tag" aria-hidden="true">
        <span class="sr-tag-eyebrow gk-eyebrow"></span>
        <span class="sr-tag-label"></span>
      </span>
    `;
    bindReliableActivate(btn, () => {
      cancelAutoClose();
      if (item.id === 'actions') {
        toggleDrawer();
        return;
      }
      if (item.id === 'mode') {
        const idx = MODE_CYCLE.indexOf(presenceMode);
        const nextMode = MODE_CYCLE[(idx + 1) % MODE_CYCLE.length];
        onAction?.({ id: 'mode', nextMode });
        close();
        return;
      }
      onAction?.({ id: item.id });
      close();
    });
    nodesHost.appendChild(btn);
    nodeButtons.set(item.id, btn);
  }

  for (const act of STAR_RING_QUICK_ACTIONS) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'star-ring-action-chip';
    chip.dataset.actionId = act.id;
    chip.setAttribute('role', 'menuitem');
    chip.innerHTML = `
      <span class="sr-act-star" aria-hidden="true">✦</span>
      <span class="sr-act-text">
        <span class="sr-act-eyebrow gk-eyebrow">${act.eyebrow}</span>
        <span class="sr-act-label"></span>
      </span>
    `;
    bindReliableActivate(chip, () => {
      cancelAutoClose();
      onAction?.({ id: 'play-action', actionId: act.id });
      close();
    });
    drawerEl.appendChild(chip);
  }

  bindReliableActivate(moreBtnEl, (e) => {
    const x = Number.isFinite(e.clientX) ? e.clientX : lastOpenClientPt.x;
    const y = Number.isFinite(e.clientY) ? e.clientY : lastOpenClientPt.y;
    close({ immediate: true });
    onOpenNativeMenu?.({ x, y });
  });

  function clearCloseAnimTimer() {
    if (closeAnimTimer) {
      clearTimeout(closeAnimTimer);
      closeAnimTimer = null;
    }
  }

  function cancelAutoClose() {
    if (autoCloseTimer) {
      clearTimeout(autoCloseTimer);
      autoCloseTimer = null;
    }
  }

  function scheduleAutoClose() {
    if (!openState || autoCloseTimer) return;
    autoCloseTimer = setTimeout(() => {
      autoCloseTimer = null;
      if (openState) close();
    }, AUTO_CLOSE_BUFFER_MS);
  }

  function refreshLabelsAndState() {
    const L = lang();
    moreBtnEl.title = L === 'ja' ? 'フルメニュー (Shift+右クリック)' : '完整菜单 (Shift+右键)';

    for (const item of STAR_RING_ITEMS) {
      const btn = nodeButtons.get(item.id);
      if (!btn) continue;
      const iconEl = btn.querySelector('.sr-icon');
      const dotEl = btn.querySelector('.sr-mode-dot');
      const eyeEl = btn.querySelector('.sr-tag-eyebrow');
      const lblEl = btn.querySelector('.sr-tag-label');

      if (item.id === 'mode') {
        const isQuiet = presenceMode === 'quiet';
        const meta = isQuiet ? MODE_META.quiet : MODE_META.active;
        eyeEl.textContent = meta.eyebrow;
        lblEl.textContent = meta[L] || meta.zh;
        btn.setAttribute('aria-label', meta[L] || meta.zh);
        btn.dataset.mode = isQuiet ? 'quiet' : 'active';
        btn.classList.toggle('is-quiet', isQuiet);
        iconEl.innerHTML = renderIconSvg('mode', { quiet: isQuiet });
        dotEl.hidden = false;
        dotEl.style.backgroundColor = meta.dot;
      } else if (item.id === 'sleep') {
        eyeEl.textContent = sleeping ? 'WAKE' : 'SLEEP';
        const txt = sleeping
          ? (L === 'ja' ? 'ことねを起こす' : '叫醒ことね')
          : (L === 'ja' ? 'おやすみ' : '去睡觉');
        lblEl.textContent = txt;
        btn.setAttribute('aria-label', txt);
        btn.classList.toggle('is-sleeping', sleeping);
        iconEl.innerHTML = renderIconSvg('sleep', { sleeping });
      } else {
        eyeEl.textContent = item.eyebrow;
        const txt = item.label[L] || item.label.zh;
        lblEl.textContent = txt;
        btn.setAttribute('aria-label', txt);
      }
    }

    for (const act of STAR_RING_QUICK_ACTIONS) {
      const chip = drawerEl.querySelector(`[data-action-id="${act.id}"]`);
      if (!chip) continue;
      const lbl = chip.querySelector('.sr-act-label');
      if (lbl) lbl.textContent = act.label[L] || act.label.zh;
    }
  }

  function positionDrawer() {
    if (!currentLayout) return;
    const dw = drawerEl.offsetWidth || 208;
    const dh = drawerEl.offsetHeight || 104;
    const pos = computeStarRingDrawerPosition(currentLayout, dw, dh);
    drawerEl.style.left = `${pos.left}px`;
    drawerEl.style.top = `${pos.top}px`;
  }

  function setDrawerOpen(next) {
    const val = Boolean(next);
    if (drawerOpen === val) return;
    drawerOpen = val;
    const actBtn = nodeButtons.get('actions');
    actBtn?.classList.toggle('is-expanded', drawerOpen);
    ringEl.classList.toggle('is-drawer-open', drawerOpen);
    if (drawerOpen) {
      drawerEl.hidden = false;
      positionDrawer();
      requestAnimationFrame(() => {
        if (drawerOpen && openState) {
          positionDrawer();
          drawerEl.classList.add('is-on');
          onHitChange?.();
        }
      });
    } else {
      drawerEl.classList.remove('is-on');
      drawerEl.hidden = true;
      onHitChange?.();
    }
  }

  function toggleDrawer() {
    setDrawerOpen(!drawerOpen);
  }

  function applyLayoutToDom(layout, viewportW, viewportH) {
    const rw = Math.round(viewportW);
    const rh = Math.round(viewportH);
    orbitSvg.setAttribute('width', String(rw));
    orbitSvg.setAttribute('height', String(rh));
    orbitSvg.setAttribute('viewBox', `0 0 ${rw} ${rh}`);
    orbitSvg.style.width = `${rw}px`;
    orbitSvg.style.height = `${rh}px`;
    arcPathEl.setAttribute('d', layout.arcPath);
    startStarG.setAttribute('transform', `translate(${layout.startStar.x}, ${layout.startStar.y})`);
    endStarG.setAttribute('transform', `translate(${layout.endStar.x}, ${layout.endStar.y})`);

    for (let i = 0; i < STAR_RING_ITEMS.length; i++) {
      const item = STAR_RING_ITEMS[i];
      const pos = layout.nodes[i];
      const btn = nodeButtons.get(item.id);
      if (!btn || !pos) continue;
      btn.style.left = `${pos.x}px`;
      btn.style.top = `${pos.y}px`;
      btn.style.setProperty('--sr-from-x', `${Math.round(-pos.dx * 0.45)}px`);
      btn.style.setProperty('--sr-from-y', `${Math.round(-pos.dy * 0.45)}px`);
      btn.dataset.labelSide = pos.labelSide;
    }

    moreBtnEl.style.left = `${layout.moreBtn.x}px`;
    moreBtnEl.style.top = `${layout.moreBtn.y}px`;
  }

  function reposition({
    anchorX,
    anchorY,
    viewportW,
    viewportH,
    radius = 136,
    bounds = null
  } = {}) {
    if (!openState) return;
    const layout = computeStarRingLayout({
      anchorX,
      anchorY,
      viewportW,
      viewportH,
      radius,
      count: STAR_RING_ITEMS.length,
      bounds
    });
    currentLayout = layout;
    applyLayoutToDom(layout, viewportW, viewportH);
    if (drawerOpen && !drawerEl.hidden) {
      positionDrawer();
    }
    onHitChange?.();
  }

  function open({
    anchorX,
    anchorY,
    viewportW,
    viewportH,
    radius = 136,
    bounds = null,
    clientX = undefined,
    clientY = undefined
  } = {}) {
    clearCloseAnimTimer();
    cancelAutoClose();
    setDrawerOpen(false);

    lastOpenClientPt = {
      x: Number.isFinite(clientX) ? clientX : anchorX,
      y: Number.isFinite(clientY) ? clientY : anchorY
    };

    const layout = computeStarRingLayout({
      anchorX,
      anchorY,
      viewportW,
      viewportH,
      radius,
      count: STAR_RING_ITEMS.length,
      bounds
    });
    currentLayout = layout;
    refreshLabelsAndState();
    applyLayoutToDom(layout, viewportW, viewportH);

    openState = true;
    container.hidden = false;
    container.setAttribute('aria-hidden', 'false');
    ringEl.classList.remove('is-closing', 'is-open');

    requestAnimationFrame(() => {
      if (!openState) return;
      ringEl.classList.add('is-open');
      onHitChange?.();
    });
    onHitChange?.();
  }

  function close({ immediate = false } = {}) {
    if (!openState && container.hidden) return;
    openState = false;
    cancelAutoClose();
    clearCloseAnimTimer();
    setDrawerOpen(false);

    if (immediate) {
      ringEl.classList.remove('is-open', 'is-closing');
      container.hidden = true;
      container.setAttribute('aria-hidden', 'true');
      currentLayout = null;
      onHitChange?.();
      return;
    }

    ringEl.classList.remove('is-open');
    ringEl.classList.add('is-closing');
    onHitChange?.();
    closeAnimTimer = setTimeout(() => {
      closeAnimTimer = null;
      if (openState) return;
      ringEl.classList.remove('is-closing');
      container.hidden = true;
      container.setAttribute('aria-hidden', 'true');
      currentLayout = null;
      onHitChange?.();
    }, CLOSE_ANIM_MS);
  }

  function getDrawerBridgeRect() {
    if (!drawerOpen || drawerEl.hidden || !currentLayout?.nodes?.[2]) return null;
    const dr = drawerEl.getBoundingClientRect();
    if (!(dr.width > 0 && dr.height > 0)) return null;
    const actNode = currentLayout.nodes[2];
    const left = Math.min(dr.left, actNode.x - 24);
    const right = Math.max(dr.right, actNode.x + 24);
    const top = Math.min(dr.top, actNode.y - 26);
    const bottom = Math.max(dr.bottom, actNode.y + 26);
    return {
      x: Math.round(left - 6),
      y: Math.round(top - 6),
      width: Math.max(0, Math.round(right - left + 12)),
      height: Math.max(0, Math.round(bottom - top + 12)),
      cornerRadius: 16
    };
  }

  function isPointInSafeBuffer(cx, cy) {
    if (!currentLayout) return false;
    const distAnchor = Math.hypot(cx - currentLayout.anchorX, cy - currentLayout.anchorY);
    if (distAnchor <= currentLayout.radius + 64) return true;
    const centerX = Number.isFinite(currentLayout.centerX) ? currentLayout.centerX : currentLayout.anchorX;
    const centerY = Number.isFinite(currentLayout.centerY) ? currentLayout.centerY : currentLayout.anchorY;
    if (Math.hypot(cx - centerX, cy - centerY) <= currentLayout.radius + 64) return true;
    const ob = currentLayout.orbitBox;
    if (ob && cx >= ob.x - 14 && cx <= ob.x + ob.width + 14 && cy >= ob.y - 14 && cy <= ob.y + ob.height + 14) {
      return true;
    }
    if (drawerOpen && !drawerEl.hidden) {
      const dr = drawerEl.getBoundingClientRect();
      if (cx >= dr.left - 20 && cx <= dr.right + 20 && cy >= dr.top - 20 && cy <= dr.bottom + 20) {
        return true;
      }
      const bridge = getDrawerBridgeRect();
      if (bridge && cx >= bridge.x && cx <= bridge.x + bridge.width && cy >= bridge.y && cy <= bridge.y + bridge.height) {
        return true;
      }
    }
    const mr = moreBtnEl.getBoundingClientRect();
    if (mr.width > 0 && cx >= mr.left - 18 && cx <= mr.right + 18 && cy >= mr.top - 18 && cy <= mr.bottom + 18) {
      return true;
    }
    return false;
  }

  container.addEventListener('pointerdown', (e) => {
    if (!openState) return;
    if (e.target === container || e.target === ringEl || e.target === orbitSvg) {
      close();
      return;
    }
    e.stopPropagation();
  });

  container.addEventListener('contextmenu', (e) => {
    if (!openState) return;
    e.preventDefault();
    if (e.shiftKey) {
      close({ immediate: true });
      onOpenNativeMenu?.({ x: e.clientX, y: e.clientY });
      return;
    }
    close();
  });

  window.addEventListener('pointermove', (e) => {
    if (!openState) return;
    if (isPointInSafeBuffer(e.clientX, e.clientY)) {
      cancelAutoClose();
    } else {
      scheduleAutoClose();
    }
  });

  document.addEventListener('pointerdown', (e) => {
    if (!openState) return;
    if (container.contains(e.target)) return;
    if (e.button === 2) return; // let hitbox contextmenu handler toggle cleanly
    close();
  });

  window.addEventListener('keydown', (e) => {
    if (openState && e.key === 'Escape') {
      e.preventDefault();
      close();
    }
  });

  refreshLabelsAndState();

  return {
    open,
    reposition,
    close,
    isOpen: () => openState,
    onPointerLeft: () => {
      if (openState) scheduleAutoClose();
    },
    setState(next = {}) {
      let changed = false;
      if (typeof next.sleeping === 'boolean' && next.sleeping !== sleeping) {
        sleeping = next.sleeping;
        changed = true;
      }
      if (typeof next.presenceMode === 'string') {
        const normalized = next.presenceMode === 'quiet' ? 'quiet' : 'active';
        if (normalized !== presenceMode) {
          presenceMode = normalized;
          changed = true;
        }
      }
      if (changed || next.forceRefresh) {
        refreshLabelsAndState();
      }
    },
    getInteractiveRects() {
      if (!openState || !currentLayout) return [];
      const rects = [currentLayout.orbitBox];
      if (drawerOpen && !drawerEl.hidden) {
        const bridge = getDrawerBridgeRect();
        if (bridge && bridge.width > 0 && bridge.height > 0) {
          rects.push(bridge);
        }
        const dr = drawerEl.getBoundingClientRect();
        if (dr.width > 0 && dr.height > 0) {
          rects.push({
            x: Math.round(dr.left - 4),
            y: Math.round(dr.top - 4),
            width: Math.round(dr.width + 8),
            height: Math.round(dr.height + 8),
            cornerRadius: 14
          });
        }
      }
      const mr = moreBtnEl.getBoundingClientRect();
      if (mr.width > 0 && mr.height > 0) {
        rects.push({
          x: Math.round(mr.left - 4),
          y: Math.round(mr.top - 4),
          width: Math.round(mr.width + 8),
          height: Math.round(mr.height + 8),
          cornerRadius: 14
        });
      }
      return rects;
    }
  };
}
