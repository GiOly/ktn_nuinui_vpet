/**
 * Chibigurumi/2D Chibi plush physics engine (full dsh-pet physics parity).
 * Supports:
 *   - Direct body grab (over-damped spring follow OR rigid follow via dragSpring)
 *   - throwPower multiplier, gravity (including 0 = zero-G), restitution, groundFriction, ceilingBounce
 *   - Slingshot launch (`launch(vx, vy)`)
 *   - Flight tilt toggle (`flightTilt`)
 *   - External pet-to-pet collision velocity/position updates (`applyCollision`)
 *   - Squash-and-stretch oscillation & rhythmic ground wandering
 */

import { DEFAULT_CONFIG } from './constants.mjs';

const clamp = (v, min, max) => Math.max(min, Math.min(max, v));

// Exact dsh-pet Q-squash & flight-tilt constants (dsh-pet/src/shared/physics/constants.ts)
export const SQ_SQUASH = 0.55;
export const SQ_DURATION_MS = 220;
export const SQ_SOFT_SPEED = 300;
export const SQ_HARD_SPEED = 1500;
export const SQ_MAX_SQUASH = 0.55;
export const TILT_RECOVER_HZ = 18;
export const THROW_SPEED_ANCHOR = 1200;
export const SLINGSHOT_REF_RATIO = 0.6;
export const SLINGSHOT_DOUBLE_MS = 200;
export const DRAG_THRESHOLD_PX = 5;

export const GROUND_BOUNCE_STOP_VY = 110;
export const WALL_BOUNCE_STOP_VX = 55;
export const DEFAULT_SIDE_ALLOW_RATIO = 0.12;

export const EDGE_PEEK_DEFAULT_EXPOSURE = 0.46;
export const EDGE_PEEK_HOVER_EXPOSURE = 0.74;
export const EDGE_PEEK_MIN_VISIBLE_PX = 56;
export const EDGE_PEEK_OVERHANG_TRIGGER_RATIO = 0.12;
export const EDGE_PEEK_MAX_DRAG_OVERHANG_RATIO = 0.48;
export const EDGE_PEEK_ENTER_MS = 300;
export const EDGE_PEEK_HOVER_MS = 220;
export const EDGE_PEEK_EXIT_MS = 360;
export const EDGE_PEEK_EXIT_HOP_PX = 14;
export const EDGE_PEEK_TILT_DEG = 0;
export const EDGE_PEEK_HOVER_TILT_DEG = 22;

// Gentle plush drop settle constants (cushioned downward yield + smooth spring return + ~420ms tilt decay)
export const DROP_SETTLE_DOWN_MS = 180;
export const DROP_SETTLE_UP_MS = 260;
export const DROP_SETTLE_DEPTH_PX = 7;
export const DROP_TILT_RECOVER_HZ = 7.5;

function easeOutCubic(t) {
  const u = clamp(t, 0, 1);
  return 1 - Math.pow(1 - u, 3);
}

const REST_NORMAL = 40;
const REST_NORMAL_EPS = 1;
const REST_TANGENT = 15;
const SUBSTEP_PX = 8;
const SUBSTEP_MAX = 64;

const CONTACT_NORMALS = Object.freeze({
  left: { nx: 1, ny: 0 },
  right: { nx: -1, ny: 0 },
  ceiling: { nx: 0, ny: 1 },
  floor: { nx: 0, ny: -1 }
});

/** Exact dsh-pet resolveContact: normal bounce with tuned convergence clamp + frame-rate-independent tangential friction (/s). */
export function resolveContact(vx, vy, edge, restitution, groundFriction, dt) {
  const { nx, ny } = CONTACT_NORMALS[edge];
  const tx = -ny;
  const ty = nx;
  const vn = vx * nx + vy * ny;
  const vt = vx * tx + vy * ty;
  const stopThreshold = edge === 'floor'
    ? GROUND_BOUNCE_STOP_VY
    : (edge === 'left' || edge === 'right' ? WALL_BOUNCE_STOP_VX : REST_NORMAL);
  const normalSpeed = Math.abs(vn) < stopThreshold ? 0 : Math.abs(vn) * restitution;
  const tangentSpeed = vt * Math.max(0, 1 - Math.max(0, groundFriction) * dt);
  return {
    vx: normalSpeed * nx + tangentSpeed * tx,
    vy: normalSpeed * ny + tangentSpeed * ty
  };
}

function isRestingOnContacts(edges, vx, vy, gravity = 1400) {
  if (!edges.length) return false;
  if (gravity > 0 && !edges.includes('floor')) return false;
  return edges.every((edge) => {
    const { nx, ny } = CONTACT_NORMALS[edge];
    const normal = Math.abs(vx * nx + vy * ny);
    const tangent = Math.abs(vx * -ny + vy * nx);
    return normal < REST_NORMAL_EPS && tangent < REST_TANGENT;
  });
}

/** Exact dsh-pet slingshot power & uncapped launch velocity from pull vector (anchor -> actual pet center). */
export function slingshotPower(dist, size) {
  const ref = size > 0 ? size * SLINGSHOT_REF_RATIO : 0;
  if (!(ref > 0) || !(dist > 0) || !Number.isFinite(dist)) return 0;
  return dist / ref;
}

export function slingshotVelocity(pullX, pullY, size, throwPower = 1.0) {
  const dist = Math.hypot(pullX, pullY);
  const power = slingshotPower(dist, size);
  const rawPower = Number(throwPower);
  const effectivePower = Number.isFinite(rawPower) ? Math.max(0, rawPower) : 1.0;
  const speed = THROW_SPEED_ANCHOR * Math.max(0, power) * effectivePower;
  if (speed === 0 || dist < 1e-6) return { vx: 0, vy: 0, speed: 0, power: 0 };
  // Opposite of pull vector
  return {
    vx: (-pullX / dist) * speed,
    vy: (-pullY / dist) * speed,
    speed,
    power
  };
}

/** Exact dsh-pet landingSquash: impact speed -> vertical squash depth in [0.55, 0.80]. */
export function landingSquash(impactSpeed) {
  const t = clamp((Math.abs(impactSpeed) - SQ_SOFT_SPEED) / (SQ_HARD_SPEED - SQ_SOFT_SPEED), 0, 1);
  return Math.min(0.8, 1 - t * (1 - SQ_MAX_SQUASH));
}

/** dsh-pet squashScale: u in [0,1] -> scaleY (0..0.45 ease-in down, 0.45..1 easeOutBack with ~4% overshoot). */
export function squashScale(u, depth = SQ_SQUASH) {
  const p0 = clamp(u, 0, 1);
  if (p0 < 0.45) {
    const p = p0 / 0.45;
    return 1 - (1 - depth) * p * p;
  }
  const p = (p0 - 0.45) / 0.55;
  const c1 = 1.70158;
  const c3 = c1 + 1;
  const f = 1 + c3 * Math.pow(p - 1, 3) + c1 * Math.pow(p - 1, 2);
  return Math.min(1.12, depth + (1 - depth) * Math.max(f, 0));
}

/** dsh-pet flightTiltDeg: velocity vector -> body rotation in (-180, 180] (0 = upright, clockwise positive). */
export function flightTiltDeg(vx, vy) {
  if (vx === 0 && vy === 0) return 0;
  let deg = (Math.atan2(vy, vx) * 180) / Math.PI + 90;
  while (deg > 180) deg -= 360;
  while (deg <= -180) deg += 360;
  return deg;
}

/** dsh-pet shortest-angle easeTiltDeg: smooth exponential recovery toward upright target. */
export function easeTiltDeg(current, target, dt, hz = TILT_RECOVER_HZ) {
  let diff = target - current;
  while (diff > 180) diff -= 360;
  while (diff <= -180) diff += 360;
  const alpha = 1 - Math.exp(-Math.max(0.1, hz) * Math.max(0, dt));
  const next = current + diff * alpha;
  return Math.abs(target - next) < 0.05 ? target : next;
}

// dsh-pet aligned release-velocity estimation constants
const TRAIL_KEEP_MS = 200;
const RELEASE_WINDOW_MS = 150;
const RELEASE_STALE_MS = 150;
const MIN_SPAN_MS = 20;
const SEG_MIN_DT_MS = 8;
const PEAK_WEIGHT = 0.5;
const ACCEL_REF = 8000;
const ACCEL_GAIN_MAX = 0.6;

function softClampSpeed(speed, cap) {
  if (!(speed > 0) || !(cap > 0)) return 0;
  return cap * (1 - Math.exp(-speed / cap));
}

function estimateReleaseVelocity(trail, now, params) {
  if (!Array.isArray(trail) || trail.length < 2) return null;
  const last = trail[trail.length - 1];
  if (now - last.t > RELEASE_STALE_MS) return null;

  const win = trail.filter((s) => now - s.t <= RELEASE_WINDOW_MS);
  if (win.length < 2) return null;

  const first = win[0];
  const end = win[win.length - 1];
  const spanMs = end.t - first.t;
  if (spanMs < MIN_SPAN_MS) return null;

  const baseVx = ((end.x - first.x) / spanMs) * 1000;
  const baseVy = ((end.y - first.y) / spanMs) * 1000;
  const baseSpeed = Math.hypot(baseVx, baseVy);
  if (baseSpeed < 1e-6) return null;

  const segSpeeds = [];
  let px = first.x;
  let py = first.y;
  let pt = first.t;
  for (let i = 1; i < win.length; i++) {
    const s = win[i];
    const dt = s.t - pt;
    if (dt >= SEG_MIN_DT_MS) {
      segSpeeds.push({ speed: (Math.hypot(s.x - px, s.y - py) / dt) * 1000, tEnd: s.t });
      px = s.x;
      py = s.y;
      pt = s.t;
    }
  }
  const peakSpeed = segSpeeds.length ? Math.max(...segSpeeds.map((v) => v.speed)) : baseSpeed;

  let accel = 0;
  if (segSpeeds.length >= 2) {
    const lastSeg = segSpeeds[segSpeeds.length - 1];
    const firstSeg = segSpeeds[0];
    accel = (lastSeg.speed - firstSeg.speed) / Math.max((lastSeg.tEnd - firstSeg.tEnd) / 1000, MIN_SPAN_MS / 1000);
  }
  const accelGain = 1 + clamp(accel / ACCEL_REF, 0, 1) * ACCEL_GAIN_MAX;
  const speedBeforeClamp = ((1 - PEAK_WEIGHT) * baseSpeed + PEAK_WEIGHT * peakSpeed) * accelGain;

  const rawPower = Number(params.throwPower);
  const power = Number.isFinite(rawPower) ? Math.max(0, rawPower) : 1.0;
  if (power <= 0) return null;
  const rawMax = Number(params.maxThrowSpeed);
  const maxSpd = Number.isFinite(rawMax) && rawMax > 0 ? rawMax : 3200;
  const finalSpeed = softClampSpeed(speedBeforeClamp, maxSpd) * power;
  const deadZone = Number.isFinite(params.throwThreshold) ? params.throwThreshold : 500;
  if (finalSpeed < deadZone) return null;

  const dirX = baseVx / baseSpeed;
  const dirY = baseVy / baseSpeed;
  return { vx: dirX * finalSpeed, vy: dirY * finalSpeed, speed: finalSpeed };
}

export function createPlushPhysics(initial = {}) {
  let params = { ...DEFAULT_CONFIG.physics, ...(initial.physics || {}) };
  let x = Number.isFinite(initial.x) ? initial.x : 200;
  let y = Number.isFinite(initial.y) ? initial.y : 200;
  let vx = 0;
  let vy = 0;
  let size = initial.size || 220;
  let workArea = initial.workArea || { x: 0, y: 0, width: 1280, height: 720 };
  let areas = Array.isArray(initial.areas) && initial.areas.length > 0
    ? initial.areas
    : [{ x: workArea.x || 0, y: workArea.y || 0, width: workArea.width, height: workArea.height }];
  let panels = Array.isArray(initial.panels) && initial.panels.length === areas.length
    ? initial.panels
    : areas;
  let confineToScreen = Boolean(initial.confineToScreen);
  let fixedEnabled = Boolean(initial.fixedEnabled);
  let sideAllowOpt = initial.sideAllow !== undefined ? initial.sideAllow : initial.physics?.sideAllow;
  let throwLockScreen = -1;
  let dragLockScreen = -1;

  let mode = 'idle'; // 'idle' | 'drag' | 'throw' | 'walk' | 'chase' | 'edge_peek'
  let facing = 1; // 1 = right, -1 = left
  let tiltDeg = 0;
  let prevGroundedThrow = false;
  let prevWallContact = false;
  let prevCeilContact = false;

  // Screen-edge peek (VPet SideHide + edge_probe parity) state & smooth OutCubic transition
  let edgePeekSide = null; // null | 'left' | 'right'
  let edgePeekHover = false;
  let edgePeekBaseExposure = EDGE_PEEK_DEFAULT_EXPOSURE;
  let edgePeekAreaIdx = -1;
  let edgePeekAnim = null; // { elapsedSec, durationSec, fromX, toX, fromTilt, toTilt }
  let edgeExitAnim = null; // { elapsedSec, durationSec, fromX, toX, fromTilt, toTilt, hopPx }
  let pendingEdgePeekFromX = null;

  // dsh-pet exact timed Q-squash curve state (220ms ease-in + easeOutBack)
  let squashAnim = null; // { elapsedSec, durationSec, depth }
  // Gentle release plush cushion settle (0 -> +7px over 180ms, spring return to 0px over 260ms)
  let dropSettleAnim = null; // { elapsedSec, downSec, upSec, depthPx }

  let dragOffsetX = 0;
  let dragOffsetY = 0;
  let dragTargetX = x;
  let dragTargetY = y;
  let dragSamples = [];

  let walkTargetX = x;
  let walkSpeed = 125;
  let hopPhase = 0;
  let hopY = 0;

  function resolveSideAllow() {
    if (sideAllowOpt === true) return Math.round(size * DEFAULT_SIDE_ALLOW_RATIO);
    if (Number.isFinite(sideAllowOpt) && sideAllowOpt > 0) return clamp(sideAllowOpt, 0, size * 0.35);
    return 0;
  }

  function maxDragOverhangPx() {
    return Math.max(
      0,
      Math.min(Math.round(size * EDGE_PEEK_MAX_DRAG_OVERHANG_RATIO), size - EDGE_PEEK_MIN_VISIBLE_PX)
    );
  }

  function edgePeekTargetX(side, exposure = edgePeekBaseExposure, areaIdx = edgePeekAreaIdx) {
    const idx = areaIdx >= 0 && areaIdx < areas.length ? areaIdx : screenOfBox();
    const area = boundsOf(idx).area;
    const clampedExp = clamp(Number.isFinite(exposure) ? exposure : EDGE_PEEK_DEFAULT_EXPOSURE, 0.2, 1.0);
    const visiblePx = Math.min(size, Math.max(EDGE_PEEK_MIN_VISIBLE_PX, Math.round(size * clampedExp)));
    if (side === 'left') {
      return area.x + visiblePx - size;
    }
    return area.x + area.width - visiblePx;
  }

  function clearEdgePeekState({ resetTilt = false } = {}) {
    edgePeekSide = null;
    edgePeekHover = false;
    edgePeekAnim = null;
    edgePeekAreaIdx = -1;
    pendingEdgePeekFromX = null;
    if (resetTilt) tiltDeg = 0;
  }

  function realignEdgePeekToBounds() {
    if (mode !== 'edge_peek' || !edgePeekSide) return;
    edgePeekAreaIdx = screenOfBox();
    const b = boundsOf(edgePeekAreaIdx);
    y = clamp(y, b.minY, b.maxY);
    const targetExp = edgePeekHover ? EDGE_PEEK_HOVER_EXPOSURE : edgePeekBaseExposure;
    const targetX = edgePeekTargetX(edgePeekSide, targetExp, edgePeekAreaIdx);
    if (edgePeekAnim) {
      edgePeekAnim.toX = targetX;
    } else {
      x = targetX;
    }
  }

  function rectHasPoint(r, px, py) {
    return px >= r.x && px < r.x + r.width && py >= r.y && py < r.y + r.height;
  }

  function indexOfPanelAt(px, py) {
    for (let i = 0; i < panels.length; i++) {
      if (rectHasPoint(panels[i], px, py)) return i;
    }
    return -1;
  }

  function screenOfBox(bx = x, by = y) {
    const cx = bx + size / 2;
    const cy = by + size / 2;
    for (let i = 0; i < areas.length; i++) {
      if (rectHasPoint(areas[i], cx, cy)) return i;
    }
    let best = 0;
    let bestDist = Infinity;
    for (let i = 0; i < areas.length; i++) {
      const r = areas[i];
      const rx = clamp(cx, r.x, r.x + r.width);
      const ry = clamp(cy, r.y, r.y + r.height);
      const d = (cx - rx) * (cx - rx) + (cy - ry) * (cy - ry);
      if (d < bestDist) {
        bestDist = d;
        best = i;
      }
    }
    return best;
  }

  function boundsOf(areaIdx = screenOfBox()) {
    const a = areas[Math.max(0, Math.min(areas.length - 1, areaIdx))] || areas[0];
    const sa = resolveSideAllow();
    return {
      minX: a.x - sa,
      minY: a.y,
      maxX: a.x + Math.max(0, a.width - size) + sa,
      maxY: a.y + Math.max(0, a.height - size),
      area: a
    };
  }

  function clampToNearestScreen(nx, ny, lockIdx = -1) {
    const idx = lockIdx >= 0 && lockIdx < areas.length ? lockIdx : screenOfBox(nx, ny);
    const b = boundsOf(idx);
    return { x: clamp(nx, b.minX, b.maxX), y: clamp(ny, b.minY, b.maxY) };
  }

  function clampToDisplays({ lockIdx = -1 } = {}) {
    const c = clampToNearestScreen(x, y, lockIdx);
    const moved = c.x !== x || c.y !== y;
    x = c.x;
    y = c.y;
    return { x, y, moved };
  }

  // Clamp initial spawn coordinates into reachable display work areas so pets never boot offscreen
  if (initial.clampOnInit !== false) {
    clampToDisplays();
  }

  function isGrounded() {
    const b = boundsOf();
    return y >= b.maxY - 2;
  }

  function nearHorizontalEdge(threshold = 56) {
    const b = boundsOf();
    if (x <= b.minX + threshold) return 'left';
    if (x >= b.maxX - threshold) return 'right';
    return null;
  }

  function triggerSquash(depth = SQ_SQUASH, durationMs = SQ_DURATION_MS) {
    squashAnim = {
      elapsedSec: 0,
      durationSec: Math.max(0.08, durationMs / 1000),
      depth: clamp(depth, 0.45, 0.92)
    };
  }

  function impulseSquash(amount) {
    const mag = Math.abs(Number(amount) || 0);
    if (mag < 0.3) return;
    const depth = clamp(0.84 - mag * 0.085, SQ_MAX_SQUASH, 0.84);
    triggerSquash(depth, SQ_DURATION_MS);
  }

  function setWorkArea(nextWorkArea) {
    if (!nextWorkArea) return;
    edgeExitAnim = null;
    workArea = {
      x: nextWorkArea.x || 0,
      y: nextWorkArea.y || 0,
      width: nextWorkArea.width,
      height: nextWorkArea.height
    };
    areas = [workArea];
    panels = [workArea];
    if (mode === 'edge_peek' && edgePeekSide) {
      realignEdgePeekToBounds();
      return;
    }
    const c = clampToNearestScreen(x, y);
    x = c.x;
    y = c.y;
  }

  function setDesktopGeometry({ areas: nextAreas, panels: nextPanels, confineToScreen: nextConfine } = {}) {
    edgeExitAnim = null;
    if (Array.isArray(nextAreas) && nextAreas.length > 0) {
      areas = nextAreas.map((a) => ({ x: a.x || 0, y: a.y || 0, width: a.width, height: a.height }));
      panels = Array.isArray(nextPanels) && nextPanels.length === areas.length
        ? nextPanels.map((p) => ({ x: p.x || 0, y: p.y || 0, width: p.width, height: p.height }))
        : areas;
      workArea = areas[0];
    }
    if (typeof nextConfine === 'boolean') confineToScreen = nextConfine;
    if (throwLockScreen >= areas.length) throwLockScreen = -1;
    if (dragLockScreen >= areas.length) dragLockScreen = -1;
    if (mode === 'edge_peek' && edgePeekSide) {
      realignEdgePeekToBounds();
    } else if (mode !== 'drag') {
      clampToDisplays();
    }
  }

  function setSize(nextSize) {
    if (!Number.isFinite(nextSize) || nextSize <= 0) return;
    edgeExitAnim = null;
    const footY = y + size;
    const centerX = x + size / 2;
    size = nextSize;
    if (mode === 'edge_peek' && edgePeekSide) {
      y = footY - size;
      realignEdgePeekToBounds();
      return;
    }
    const c = clampToNearestScreen(centerX - size / 2, footY - size);
    x = c.x;
    y = c.y;
  }

  function setPosition(nx, ny, { clampToScreen = true } = {}) {
    dropSettleAnim = null;
    edgeExitAnim = null;
    if (mode === 'edge_peek') {
      clearEdgePeekState({ resetTilt: true });
      mode = 'idle';
    } else {
      pendingEdgePeekFromX = null;
    }
    if (clampToScreen) {
      const c = clampToNearestScreen(nx, ny);
      x = c.x;
      y = c.y;
    } else {
      x = nx;
      y = ny;
    }
    vx = 0;
    vy = 0;
    if (mode === 'throw' || mode === 'walk' || mode === 'chase') mode = 'idle';
  }

  function setFacing(dir) {
    if (dir === 1 || dir === -1) facing = dir;
  }

  function flipFacing() {
    facing = facing === 1 ? -1 : 1;
    return facing;
  }

  function setPhysicsParams(next) {
    params = { ...params, ...(next || {}) };
    if (typeof next?.fixedEnabled === 'boolean') {
      fixedEnabled = next.fixedEnabled;
    }
    if (next && Object.prototype.hasOwnProperty.call(next, 'sideAllow')) {
      sideAllowOpt = next.sideAllow;
    }
  }

  function setSideAllow(val) {
    sideAllowOpt = val;
    if (mode !== 'drag' && mode !== 'edge_peek') clampToDisplays();
  }

  function setFixedEnabled(val) {
    fixedEnabled = Boolean(val);
  }

  function beginDrag(cursorX, cursorY, now = Date.now()) {
    dropSettleAnim = null;
    edgeExitAnim = null;
    if (mode === 'edge_peek') {
      clearEdgePeekState({ resetTilt: true });
    } else {
      pendingEdgePeekFromX = null;
    }
    mode = 'drag';
    dragLockScreen = confineToScreen ? screenOfBox() : -1;
    dragOffsetX = cursorX - x;
    dragOffsetY = cursorY - y;
    dragTargetX = x;
    dragTargetY = y;
    vx = 0;
    vy = 0;
    dragSamples = [{ x: cursorX, y: cursorY, t: now }];
  }

  function updateDrag(cursorX, cursorY, now = Date.now()) {
    if (mode !== 'drag') return;
    const rawTargetX = cursorX - dragOffsetX;
    const overhang = maxDragOverhangPx();
    let minAllX;
    let maxAllX;
    if (confineToScreen) {
      const idx = dragLockScreen >= 0 && dragLockScreen < areas.length ? dragLockScreen : screenOfBox();
      const area = boundsOf(idx).area;
      minAllX = area.x - overhang;
      maxAllX = area.x + area.width - size + overhang;
    } else {
      minAllX = Math.min(...areas.map((a) => a.x)) - overhang;
      maxAllX = Math.max(...areas.map((a) => a.x + a.width)) - size + overhang;
    }
    dragTargetX = clamp(rawTargetX, minAllX, maxAllX);
    dragTargetY = cursorY - dragOffsetY;
    dragSamples.push({ x: cursorX, y: cursorY, t: now });
    const cutoff = now - TRAIL_KEEP_MS;
    while (dragSamples.length > 2 && dragSamples[0].t < cutoff) {
      dragSamples.shift();
    }
  }

  function launch(nvx, nvy, { uncapped = false } = {}) {
    dropSettleAnim = null;
    edgeExitAnim = null;
    if (mode === 'edge_peek') {
      clearEdgePeekState({ resetTilt: false });
    } else {
      pendingEdgePeekFromX = null;
    }
    const rawPower = Number(params.throwPower);
    const power = Number.isFinite(rawPower) ? Math.max(0, rawPower) : 1.0;
    if (!uncapped && power <= 0) {
      return { thrown: false, speed: 0 };
    }
    let lvX = uncapped ? (Number(nvx) || 0) : (Number(nvx) || 0) * power;
    let lvY = uncapped ? (Number(nvy) || 0) : (Number(nvy) || 0) * power;
    if (!uncapped) {
      const rawMax = Number(params.maxThrowSpeed);
      const maxSpd = (Number.isFinite(rawMax) && rawMax > 0 ? rawMax : 3600) * Math.max(1, power);
      const spd = Math.hypot(lvX, lvY);
      if (spd > maxSpd) {
        const r = maxSpd / spd;
        lvX *= r;
        lvY *= r;
      }
    }
    mode = 'throw';
    prevGroundedThrow = false;
    prevWallContact = false;
    prevCeilContact = false;
    throwLockScreen = confineToScreen ? screenOfBox() : -1;
    vx = lvX;
    vy = lvY;
    if (Math.abs(lvX) > 30) facing = lvX > 0 ? 1 : -1;
    return { thrown: true, speed: Math.hypot(vx, vy) };
  }

  function stopThrow() {
    if (mode !== 'throw') return false;
    mode = 'idle';
    vx = 0;
    vy = 0;
    prevGroundedThrow = false;
    prevWallContact = false;
    prevCeilContact = false;
    throwLockScreen = -1;
    return true;
  }

  function applyCollisionImpulse(nextVx, nextVy, dx = 0, dy = 0, opts = {}) {
    const isFixed = Boolean(opts?.fixedEnabled ?? fixedEnabled);
    const isDragging = mode === 'drag' || Boolean(opts?.dragging);
    if (isFixed || isDragging) {
      return { applied: false, reason: isDragging ? 'dragging' : 'fixed' };
    }
    const sepDx = Number.isFinite(dx) ? dx : 0;
    const sepDy = Number.isFinite(dy) ? dy : 0;
    if (sepDx !== 0 || sepDy !== 0) {
      const c = clampToNearestScreen(x + sepDx, y + sepDy);
      x = c.x;
      y = c.y;
    }
    const nvx = Number.isFinite(nextVx) ? nextVx : 0;
    const nvy = Number.isFinite(nextVy) ? nextVy : 0;
    if (opts?.additive) {
      vx += nvx;
      vy += nvy;
    } else {
      vx = nvx;
      vy = nvy;
    }
    dropSettleAnim = null;
    edgeExitAnim = null;
    if (mode === 'edge_peek') {
      clearEdgePeekState({ resetTilt: false });
    } else {
      pendingEdgePeekFromX = null;
    }
    mode = 'throw';
    prevGroundedThrow = false;
    throwLockScreen = confineToScreen ? screenOfBox() : -1;
    const impactSpeed = Number.isFinite(opts?.impactSpeed)
      ? Math.abs(opts.impactSpeed)
      : Math.hypot(nvx, nvy);
    const squashAmt = clamp((impactSpeed - 120) / 380, 0.4, 3.6);
    impulseSquash(squashAmt);
    return { applied: true, x, y, vx, vy, squashAmt };
  }

  function applyCollision(nvx, nvy, dx = 0, dy = 0, opts = {}) {
    return applyCollisionImpulse(nvx, nvy, dx, dy, opts);
  }

  function endDrag(now = Date.now()) {
    if (mode !== 'drag') return { thrown: false, speed: 0, shouldEdgePeek: null };
    const rel = estimateReleaseVelocity(dragSamples, now, params);
    dragSamples = [];
    const lockIdx = confineToScreen && dragLockScreen >= 0 && dragLockScreen < areas.length
      ? dragLockScreen
      : -1;
    dragLockScreen = -1;

    if (rel) {
      pendingEdgePeekFromX = null;
      mode = 'throw';
      prevGroundedThrow = false;
      prevWallContact = false;
      prevCeilContact = false;
      throwLockScreen = confineToScreen ? (lockIdx >= 0 ? lockIdx : screenOfBox()) : -1;
      vx = rel.vx;
      vy = rel.vy;
      if (Math.abs(vx) > 60) facing = vx > 0 ? 1 : -1;
      return { thrown: true, speed: rel.speed, shouldEdgePeek: null };
    }

    // Detect intentional gentle tuck past outer left/right screen edge for VPet/edge_probe SideHide
    const idx = lockIdx >= 0 ? lockIdx : screenOfBox(x, y);
    const area = boundsOf(idx).area;
    const pa = panels[idx] || area;
    const cy = clamp(y + size / 2, area.y, area.y + Math.max(1, area.height) - 1);
    const triggerPx = size * EDGE_PEEK_OVERHANG_TRIGGER_RATIO;
    let shouldEdgePeek = null;
    if (x < area.x - triggerPx && (confineToScreen || indexOfPanelAt(pa.x - 1, cy) < 0)) {
      shouldEdgePeek = 'left';
    } else if (x + size > area.x + area.width + triggerPx && (confineToScreen || indexOfPanelAt(pa.x + pa.width + 1, cy) < 0)) {
      shouldEdgePeek = 'right';
    }
    pendingEdgePeekFromX = shouldEdgePeek ? x : null;

    // Gentle drop ("拖到哪就放到哪"): settle cleanly in the nearest reachable display workArea (dsh-pet parity)
    const releaseVx = vx;
    const c = clampToNearestScreen(x, y, lockIdx);
    x = c.x;
    y = c.y;
    mode = 'idle';
    vx = 0;
    vy = 0;
    if (!shouldEdgePeek) {
      // Preserve existing tilt (never snap to 0) or seed a subtle plush follow-through sway from release motion,
      // then ease smoothly back to 0 deg (~420ms) alongside a soft downward hopY micro-cushion (0 -> +7px -> 0px).
      if (Math.abs(tiltDeg) < 0.5 && Math.abs(releaseVx) > 25) {
        tiltDeg = clamp((releaseVx / 500) * 6, -6, 6);
      }
      dropSettleAnim = {
        elapsedSec: 0,
        downSec: DROP_SETTLE_DOWN_MS / 1000,
        upSec: DROP_SETTLE_UP_MS / 1000,
        depthPx: DROP_SETTLE_DEPTH_PX
      };
    } else {
      dropSettleAnim = null;
    }
    return { thrown: false, speed: 0, shouldEdgePeek };
  }

  function enterEdgePeek(side, { exposure = EDGE_PEEK_DEFAULT_EXPOSURE } = {}) {
    if (side !== 'left' && side !== 'right') return null;
    dropSettleAnim = null;
    edgeExitAnim = null;
    const startX = pendingEdgePeekFromX !== null ? pendingEdgePeekFromX : x;
    pendingEdgePeekFromX = null;
    edgePeekAreaIdx = screenOfBox(startX, y);
    const b = boundsOf(edgePeekAreaIdx);
    x = startX;
    y = clamp(y, b.minY, b.maxY);
    mode = 'edge_peek';
    edgePeekSide = side;
    edgePeekHover = false;
    edgePeekBaseExposure = clamp(
      Number.isFinite(exposure) ? exposure : EDGE_PEEK_DEFAULT_EXPOSURE,
      0.2,
      1.0
    );
    vx = 0;
    vy = 0;
    hopPhase = 0;
    hopY = 0;
    throwLockScreen = -1;
    facing = side === 'left' ? 1 : -1;

    const targetX = edgePeekTargetX(side, edgePeekBaseExposure, edgePeekAreaIdx);
    const targetTilt = side === 'left' ? EDGE_PEEK_TILT_DEG : -EDGE_PEEK_TILT_DEG;
    edgePeekAnim = {
      elapsedSec: 0,
      durationSec: EDGE_PEEK_ENTER_MS / 1000,
      fromX: x,
      toX: targetX,
      fromTilt: tiltDeg,
      toTilt: targetTilt
    };
    return { mode, edgePeekSide, edgePeekHover, targetX, targetTilt };
  }

  function setEdgePeekHover(hovered) {
    if (mode !== 'edge_peek' || !edgePeekSide) return false;
    const next = Boolean(hovered);
    if (next === edgePeekHover) return false;
    edgePeekHover = next;
    const targetExp = next ? EDGE_PEEK_HOVER_EXPOSURE : edgePeekBaseExposure;
    const targetX = edgePeekTargetX(edgePeekSide, targetExp, edgePeekAreaIdx);
    const targetTilt = next
      ? (edgePeekSide === 'left' ? EDGE_PEEK_HOVER_TILT_DEG : -EDGE_PEEK_HOVER_TILT_DEG)
      : (edgePeekSide === 'left' ? EDGE_PEEK_TILT_DEG : -EDGE_PEEK_TILT_DEG);
    edgePeekAnim = {
      elapsedSec: 0,
      durationSec: EDGE_PEEK_HOVER_MS / 1000,
      fromX: x,
      toX: targetX,
      fromTilt: tiltDeg,
      toTilt: targetTilt
    };
    return true;
  }

  function exitEdgePeek({ pullToDesktop = true } = {}) {
    const prevSide = edgePeekSide;
    const prevIdx = edgePeekAreaIdx >= 0 && edgePeekAreaIdx < areas.length ? edgePeekAreaIdx : screenOfBox();
    const prevTilt = tiltDeg;
    clearEdgePeekState({ resetTilt: !(pullToDesktop && prevSide) });
    dropSettleAnim = null;
    edgeExitAnim = null;
    vx = 0;
    vy = 0;
    if (mode === 'edge_peek') mode = 'idle';
    let targetX = x;
    if (pullToDesktop && prevSide) {
      const b = boundsOf(prevIdx);
      const area = b.area;
      const maxInnerX = area.x + Math.max(0, area.width - size);
      const desiredX = prevSide === 'left' ? area.x + 48 : maxInnerX - 48;
      targetX = clamp(desiredX, area.x, maxInnerX);
      y = clamp(y, b.minY, b.maxY);
      edgeExitAnim = {
        elapsedSec: 0,
        durationSec: EDGE_PEEK_EXIT_MS / 1000,
        fromX: x,
        toX: targetX,
        fromTilt: prevTilt,
        toTilt: 0,
        hopPx: EDGE_PEEK_EXIT_HOP_PX
      };
    }
    return { exited: Boolean(prevSide), side: prevSide, x, y, targetX, mode };
  }

  function startWalk(targetX, speed = 120) {
    if (mode === 'drag' || mode === 'throw' || mode === 'edge_peek') return;
    dropSettleAnim = null;
    edgeExitAnim = null;
    const b = boundsOf();
    const sa = resolveSideAllow();
    const minAllX = confineToScreen ? b.minX : Math.min(...areas.map((a) => a.x - sa));
    const maxAllX = confineToScreen ? b.maxX : Math.max(...areas.map((a) => a.x + Math.max(0, a.width - size) + sa));
    walkTargetX = clamp(targetX, minAllX, maxAllX);
    walkSpeed = speed;
    if (Math.abs(walkTargetX - x) < 10) {
      mode = 'idle';
      return;
    }
    facing = walkTargetX >= x ? 1 : -1;
    mode = 'walk';
  }

  function chaseTargetX(targetX, speed = 220) {
    if (mode === 'drag' || mode === 'throw' || mode === 'edge_peek') return false;
    dropSettleAnim = null;
    edgeExitAnim = null;
    const b = boundsOf();
    const sa = resolveSideAllow();
    const minAllX = confineToScreen ? b.minX : Math.min(...areas.map((a) => a.x - sa));
    const maxAllX = confineToScreen ? b.maxX : Math.max(...areas.map((a) => a.x + Math.max(0, a.width - size) + sa));
    const clampedTarget = clamp(targetX - size / 2, minAllX, maxAllX);
    const dx = clampedTarget - x;
    if (Math.abs(dx) < 18) {
      if (mode === 'chase') mode = 'idle';
      return true;
    }
    facing = dx >= 0 ? 1 : -1;
    walkTargetX = clampedTarget;
    walkSpeed = speed;
    mode = 'chase';
    return false;
  }

  function stopWalk() {
    if (mode === 'walk' || mode === 'chase') {
      mode = 'idle';
      hopPhase = 0;
    }
  }

  function step(dtSec) {
    const dt = clamp(Number.isFinite(dtSec) ? dtSec : 0.016, 0.001, 0.05);
    pendingEdgePeekFromX = null;
    const prevX = x;
    const prevY = y;
    const prevTilt = tiltDeg;
    const prevHopY = hopY;
    const events = {
      impactSpeed: 0,
      landingSpeed: 0,
      landed: false,
      arrivedWalk: false
    };

    const rawPower = Number(params.throwPower);
    const power = Number.isFinite(rawPower) ? Math.max(0.2, rawPower) : 1.0;
    const flightTiltOn = params.flightTilt !== false;
    let edgeExitHopY = null;

    if (mode === 'drag') {
      if (params.dragSpring !== false) {
        // Dynamically substepped overdamped spring: strictly stable even at 30fps with throwPower = 3.0+
        const k = params.springStiffness || 200;
        const c = params.springDamping || 30;
        const dragDt = Math.min(dt, 1 / 20);
        const kEff = k * power;
        const cEff = c * power;
        const maxRate = Math.max(cEff, Math.sqrt(Math.max(1, kEff)));
        const springSubSteps = Math.max(1, Math.min(16, Math.ceil((maxRate * dragDt) / 0.45)));
        const subDt = dragDt / springSubSteps;
        for (let i = 0; i < springSubSteps; i++) {
          const ax = (dragTargetX - x) * kEff - vx * cEff;
          const ay = (dragTargetY - y) * kEff - vy * cEff;
          vx += ax * subDt;
          vy += ay * subDt;
          x += vx * subDt;
          y += vy * subDt;
        }
      } else {
        vx = (dragTargetX - x) / dt;
        vy = (dragTargetY - y) / dt;
        x = dragTargetX;
        y = dragTargetY;
      }
      // dsh-pet parity: dragging keeps Kotone upright (no wobbly tilting while carrying!)
      tiltDeg = easeTiltDeg(tiltDeg, 0, dt);
    } else if (mode === 'throw') {
      const g = Number.isFinite(params.gravity) ? params.gravity : 1400;
      const e = clamp(Number.isFinite(params.bounceRestitution) ? params.bounceRestitution : 0, 0, 1);
      const fric = Math.max(0, Number.isFinite(params.groundFriction) ? params.groundFriction : 2.5);
      const ceilBounce = Boolean(params.ceilingBounce);
      const locked = Number.isInteger(throwLockScreen) && throwLockScreen >= 0 && throwLockScreen < areas.length;
      const pickScreen = (i) => (locked ? throwLockScreen : i);

      // Exact dsh-pet dynamic substepping + multi-monitor panel probing (throwStepRegion!)
      const fallingVyBeforeFrame = vy;
      const travel = Math.hypot(vx, vy) * dt;
      const subSteps = travel > SUBSTEP_PX ? Math.min(SUBSTEP_MAX, Math.ceil(travel / SUBSTEP_PX)) : 1;
      const subDt = dt / subSteps;

      const frameContacts = [];
      let wallImpactSpeed = 0;
      let ceilImpactSpeed = 0;
      let atRest = false;

      for (let i = 0; i < subSteps && !atRest; i++) {
        vy += g * subDt;
        x += vx * subDt;
        y += vy * subDt;

        const stepContacts = [];
        const addContact = (edge, hitSpd) => {
          stepContacts.push(edge);
          if (!frameContacts.includes(edge)) frameContacts.push(edge);
          if (hitSpd > events.impactSpeed) events.impactSpeed = hitSpd;
        };

        // Horizontal: probe adjacent panel across seam before bouncing
        let curIdx = pickScreen(screenOfBox(x, y));
        let b = boundsOf(curIdx);
        let pa = panels[curIdx] || b.area;
        const cy = y + size / 2;

        if (x < b.minX) {
          if (locked || indexOfPanelAt(pa.x - 1, cy) < 0) {
            const hitSpd = Math.abs(vx);
            x = b.minX;
            addContact('left', hitSpd);
            if (hitSpd > wallImpactSpeed) wallImpactSpeed = hitSpd;
            const out = resolveContact(vx, vy, 'left', e, fric, subDt);
            vx = out.vx;
            vy = out.vy;
          }
        } else if (x > b.maxX) {
          if (locked || indexOfPanelAt(pa.x + pa.width + 1, cy) < 0) {
            const hitSpd = Math.abs(vx);
            x = b.maxX;
            addContact('right', hitSpd);
            if (hitSpd > wallImpactSpeed) wallImpactSpeed = hitSpd;
            const out = resolveContact(vx, vy, 'right', e, fric, subDt);
            vx = out.vx;
            vy = out.vy;
          }
        }

        // Vertical: re-evaluate screen after horizontal clamp
        curIdx = pickScreen(screenOfBox(x, y));
        b = boundsOf(curIdx);
        pa = panels[curIdx] || b.area;
        const cx = x + size / 2;

        if (y < b.minY) {
          if (locked || indexOfPanelAt(cx, pa.y - 1) < 0) {
            const hitSpd = Math.abs(vy);
            y = b.minY;
            if (ceilBounce) {
              addContact('ceiling', hitSpd);
              if (hitSpd > ceilImpactSpeed) ceilImpactSpeed = hitSpd;
              const out = resolveContact(vx, vy, 'ceiling', e, fric, subDt);
              vx = out.vx;
              vy = out.vy;
            } else {
              vy = Math.max(0, vy);
            }
          }
        } else if (y >= b.maxY) {
          if (locked || indexOfPanelAt(cx, pa.y + pa.height + 1) < 0) {
            const hitVy = Math.abs(vy);
            y = b.maxY;
            addContact('floor', hitVy);
            if (hitVy > events.landingSpeed) events.landingSpeed = hitVy;
            const out = resolveContact(vx, vy, 'floor', e, fric, subDt);
            vx = out.vx;
            vy = out.vy;
          }
        }

        atRest = isRestingOnContacts(stepContacts, vx, vy, g);
      }

      // Q-squash on floor, side walls, and ceiling impacts (once per contact entry)
      const curBounds = boundsOf(pickScreen(screenOfBox(x, y)));
      const hitFloor = frameContacts.includes('floor');
      const hitWall = frameContacts.includes('left') || frameContacts.includes('right');
      const hitCeiling = frameContacts.includes('ceiling');
      const nearFloor = y >= curBounds.maxY - 1;
      let triggeredSquashThisFrame = false;

      if (hitFloor && !prevGroundedThrow) {
        const impactVy = Math.max(Math.abs(fallingVyBeforeFrame), events.landingSpeed);
        if (impactVy > 120) {
          events.landed = true;
          triggerSquash(landingSquash(impactVy), SQ_DURATION_MS);
          triggeredSquashThisFrame = true;
        }
      }
      if (!triggeredSquashThisFrame && hitCeiling && !prevCeilContact && ceilImpactSpeed > 150) {
        triggerSquash(landingSquash(ceilImpactSpeed * 0.9), SQ_DURATION_MS);
        triggeredSquashThisFrame = true;
      }
      if (!triggeredSquashThisFrame && hitWall && !prevWallContact && wallImpactSpeed > 150) {
        triggerSquash(landingSquash(wallImpactSpeed * 0.85), SQ_DURATION_MS);
      }

      prevGroundedThrow = (hitFloor || prevGroundedThrow) && nearFloor;
      prevWallContact = hitWall && (x <= curBounds.minX + 1 || x >= curBounds.maxX - 1);
      prevCeilContact = hitCeiling && y <= curBounds.minY + 1;

      const speedNow = Math.hypot(vx, vy);
      const resting = atRest || (g === 0 && speedNow < 15);
      const slidingOnGround = (nearFloor || hitFloor) && Math.abs(vy) < 25;

      // Smooth eased flight tilt: zero 180-deg upside-down flips, zero 1-frame snap on bounce,
      // and immediate smooth recovery to upright 0 deg while sliding on the taskbar!
      if (flightTiltOn && !resting && !slidingOnGround && speedNow > 40) {
        const leanDir = Math.abs(vx) > 20 ? Math.sign(vx) : facing;
        const targetTilt = clamp(
          (vx / 850) * 35 + leanDir * clamp(vy / 1800, -0.35, 0.35) * 18,
          -48,
          48
        );
        tiltDeg = easeTiltDeg(tiltDeg, targetTilt, dt);
      } else {
        tiltDeg = easeTiltDeg(tiltDeg, 0, dt);
      }

      if (resting) {
        vx = 0;
        vy = 0;
        if (g > 0 && nearFloor) y = curBounds.maxY;
        prevGroundedThrow = false;
        prevWallContact = false;
        prevCeilContact = false;
        mode = 'idle';
      }
    } else if (mode === 'edge_peek') {
      // Persistent VPet/edge_probe peek: advance smooth OutCubic x & tilt WITHOUT gravity, wander, or clamping x!
      vx = 0;
      vy = 0;
      if (edgePeekAnim) {
        edgePeekAnim.elapsedSec += dt;
        const t = clamp(edgePeekAnim.elapsedSec / Math.max(0.001, edgePeekAnim.durationSec), 0, 1);
        const e = easeOutCubic(t);
        x = edgePeekAnim.fromX + (edgePeekAnim.toX - edgePeekAnim.fromX) * e;
        tiltDeg = edgePeekAnim.fromTilt + (edgePeekAnim.toTilt - edgePeekAnim.fromTilt) * e;
        if (t >= 1) {
          x = edgePeekAnim.toX;
          tiltDeg = edgePeekAnim.toTilt;
          edgePeekAnim = null;
        }
      }
    } else if (mode === 'walk' || mode === 'chase') {
      const dx = walkTargetX - x;
      const stepDist = walkSpeed * dt;
      if (Math.abs(dx) <= stepDist) {
        x = walkTargetX;
        mode = 'idle';
        hopPhase = 0;
        events.arrivedWalk = true;
      } else {
        x += Math.sign(dx) * stepDist;
        facing = dx >= 0 ? 1 : -1;
        hopPhase += dt * (mode === 'chase' ? 14 : 9.5);
      }
      tiltDeg = easeTiltDeg(tiltDeg, 0, dt);
    } else if (edgeExitAnim) {
      edgeExitAnim.elapsedSec += dt;
      const t = clamp(edgeExitAnim.elapsedSec / Math.max(0.001, edgeExitAnim.durationSec), 0, 1);
      const e = easeOutCubic(t);
      x = edgeExitAnim.fromX + (edgeExitAnim.toX - edgeExitAnim.fromX) * e;
      tiltDeg = edgeExitAnim.fromTilt + (edgeExitAnim.toTilt - edgeExitAnim.fromTilt) * e;
      if (t >= 1) {
        x = edgeExitAnim.toX;
        tiltDeg = 0;
        edgeExitHopY = 0;
        edgeExitAnim = null;
      } else {
        edgeExitHopY = -Math.sin(t * Math.PI) * edgeExitAnim.hopPx;
      }
    } else {
      tiltDeg = easeTiltDeg(tiltDeg, 0, dt, dropSettleAnim ? DROP_TILT_RECOVER_HZ : TILT_RECOVER_HZ);
    }

    let scaleY = 1;
    if (squashAnim) {
      squashAnim.elapsedSec += dt;
      const u = squashAnim.elapsedSec / squashAnim.durationSec;
      if (u >= 1) {
        squashAnim = null;
        scaleY = 1;
      } else {
        scaleY = squashScale(u, squashAnim.depth);
      }
    }
    // Soft plushie volume-preserving horizontal bulge during vertical squash/rebound
    const scaleX = 1 + (1 - scaleY) * 0.42;
    if (mode === 'walk' || mode === 'chase') {
      hopY = -Math.abs(Math.sin(hopPhase)) * (mode === 'chase' ? 12 : 7);
    } else if (edgeExitHopY !== null) {
      hopY = edgeExitHopY;
    } else if (mode === 'idle' && dropSettleAnim) {
      dropSettleAnim.elapsedSec += dt;
      const { elapsedSec, downSec, upSec, depthPx } = dropSettleAnim;
      if (elapsedSec <= downSec) {
        const t = clamp(elapsedSec / Math.max(0.001, downSec), 0, 1);
        hopY = depthPx * Math.sin(t * Math.PI * 0.5);
      } else if (elapsedSec < downSec + upSec) {
        const u = clamp((elapsedSec - downSec) / Math.max(0.001, upSec), 0, 1);
        hopY = depthPx * Math.pow(1 - u, 1.8) * Math.cos(u * Math.PI * 0.75);
      } else {
        dropSettleAnim = null;
        hopY = 0;
      }
    } else if (Math.abs(hopY) > 0.05) {
      hopY *= Math.exp(-18 * dt);
      if (Math.abs(hopY) <= 0.05) hopY = 0;
    } else {
      hopY = 0;
    }

    const changed =
      Math.abs(x - prevX) > 1e-4 ||
      Math.abs(y - prevY) > 1e-4 ||
      Math.abs(tiltDeg - prevTilt) > 1e-4 ||
      Math.abs(hopY - prevHopY) > 1e-4 ||
      Boolean(squashAnim) ||
      Boolean(dropSettleAnim) ||
      Boolean(edgeExitAnim);

    return {
      x,
      y,
      vx,
      vy,
      mode,
      facing,
      tiltDeg,
      tilt: tiltDeg,
      edgePeekSide,
      edgePeekHover,
      changed,
      scaleX,
      scaleY,
      hopY,
      grounded: isGrounded(),
      edge: nearHorizontalEdge(),
      events
    };
  }

  return {
    get mode() { return mode; },
    get x() { return x; },
    get y() { return y; },
    get facing() { return facing; },
    get tilt() { return tiltDeg; },
    get tiltDeg() { return tiltDeg; },
    get hopY() { return hopY; },
    get edgePeekSide() { return edgePeekSide; },
    get edgePeekHover() { return edgePeekHover; },
    step,
    beginDrag,
    updateDrag,
    endDrag,
    enterEdgePeek,
    setEdgePeekHover,
    exitEdgePeek,
    launch,
    stopThrow,
    applyCollision,
    applyCollisionImpulse,
    startWalk,
    chaseTargetX,
    stopWalk,
    triggerSquash,
    impulseSquash,
    clampToDisplays,
    setWorkArea,
    setDesktopGeometry,
    setSize,
    setPosition,
    setFacing,
    flipFacing,
    setPhysicsParams,
    setSideAllow,
    setFixedEnabled,
    getCurrentArea: () => boundsOf().area,
    getState: () => ({
      x,
      y,
      vx,
      vy,
      mode,
      facing,
      tiltDeg,
      tilt: tiltDeg,
      hopY,
      size,
      edgePeekSide,
      edgePeekHover,
      grounded: isGrounded(),
      edge: nearHorizontalEdge()
    })
  };
}
