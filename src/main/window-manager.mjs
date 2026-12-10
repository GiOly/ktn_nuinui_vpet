/**
 * Per-Pet Independent Local Transparent Window Manager (exact dsh-pet desktop architecture).
 *
 * Key upgrades over full-screen overlay:
 *   1. One compact local transparent BrowserWindow per pet (avoids Windows DWM full-screen video black-screen bug)
 *   2. Multi-monitor union-of-displays geometry + DPI linearization (`setZoomFactor(scale)`)
 *   3. Cross-window multi-pet collision broker (16ms throttled `pet:flight-states` + `pet:hit` relay)
 *   4. Per-window 60ms click-through fallback pump (`hitRects`, `dragging` lease, `pet:pointer-left` tooltip guard)
 *   5. Lightweight 96x96 click-through cursor-follower Toy window (only created when activeToy !== 'none')
 *   6. Windows taskbar watchdog (3s + powerMonitor resume/unlock) + default-off topmost watchdog
 */

import { BrowserWindow, Menu, nativeImage, powerMonitor, screen } from 'electron';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { BASE_PET_SIZE } from '../core/constants.mjs';
import { hitsInteractiveRegion } from '../core/hit-test.mjs';
import {
  buildDesktopGeometry,
  clampHullPosition,
  clampLocalPosition,
  defaultPetPosition
} from './display-geometry.mjs';
import {
  TASKBAR_WATCHDOG_TICK_MS,
  TOPMOST_WATCHDOG_ENABLED,
  keepOffTaskbar
} from './topmost-watchdog.mjs';
import { buildPetMenuTemplate } from './tray.mjs';

const preloadPath = fileURLToPath(new URL('./preload.cjs', import.meta.url));
const rendererHtmlPath = fileURLToPath(new URL('../renderer/index.html', import.meta.url));
const toyHtmlPath = fileURLToPath(new URL('../renderer/toy.html', import.meta.url));
const chatHtmlPath = fileURLToPath(new URL('../renderer/chat.html', import.meta.url));
const settingsHtmlPath = fileURLToPath(new URL('../renderer/settings.html', import.meta.url));
const iconIcoPath = fileURLToPath(new URL('../renderer/assets/icon.ico', import.meta.url));
const iconPngPath = fileURLToPath(new URL('../renderer/assets/icon.png', import.meta.url));

function unpackAsarPath(p) {
  if (typeof p === 'string' && p.includes('app.asar') && !p.includes('app.asar.unpacked')) {
    const unpacked = p.replace('app.asar', 'app.asar.unpacked');
    if (existsSync(unpacked)) return unpacked;
  }
  return p;
}

function resolveWindowIcon() {
  const candidates = (process.platform === 'win32'
    ? [iconIcoPath, iconPngPath]
    : [iconPngPath, iconIcoPath]).map(unpackAsarPath);
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    try {
      const img = nativeImage.createFromPath(candidate);
      if (img && !img.isEmpty()) {
        // On Windows, passing the validated .ico path preserves multi-resolution icon frames
        return candidate.endsWith('.ico') && process.platform === 'win32' ? candidate : img;
      }
    } catch {
      // Fall through to next candidate
    }
  }
  return undefined;
}

const IDLE_POLL_MS = 60;
const ACTIVE_POLL_MS = 16;
const OFF_BODY_RELEASE_MS = 400;
const SCALE_VERIFY_BOOT_DELAY_MS = 1500;
const SCALE_VERIFY_EVENT_DELAY_MS = 1000;
const TOY_LOGICAL_SIZE = 128;

export function petWindowMargins(size = BASE_PET_SIZE) {
  const s = Math.max(96, Number(size) || BASE_PET_SIZE);
  return {
    l: Math.round(Math.max(190, s * 0.9)),
    r: Math.round(Math.max(190, s * 0.9)),
    t: Math.round(Math.max(320, s * 1.35)),
    b: Math.round(Math.max(150, s * 0.6))
  };
}

export function createWindowManager({
  configStore,
  getSkin,
  listSkins,
  getRuntimeState,
  getQuietState,
  menuHandlers,
  dpi,
  onPowerPauseChange,
  onSettingsClosed
}) {
  const petWindows = new Map(); // petId -> BrowserWindow
  const winMeta = new Map(); // win.id -> { petId, bounds, hitRects, dragging, busyUi, edgePeekSide, edgeProximityNear, focusable, focusLock, lastFocusedAt, ignoring, inBody, lastReqKey }
  const petStates = new Map(); // petId -> { x, y, vx, vy, size } (CSS hull coords for collision broker)
  let flightStateTimer = null;

  let toyWin = null;
  let toyReady = false;
  let activeToyKind = 'none';
  let prevToyCursor = null;
  let lastToyVx = 0;

  let chatWin = null;
  let chatReady = false;
  let pendingAttachImage = null;
  let pendingPetId = null;

  let settingsWin = null;
  let visible = true;
  let powerSuspended = false;
  let pollTimer = null;
  let pollIntervalMs = IDLE_POLL_MS;
  let lastCursorKey = '';
  let displayDebounce = null;
  let scaleVerifyTimer = null;
  let scaleVerifyInFlight = false;
  let desktopGeo = null;

  function defaultPetId() {
    return configStore.get().pets?.[0]?.id || 'main';
  }

  function getScale() {
    return dpi?.petScale?.() || 1;
  }

  function isPaused() {
    return !visible || powerSuspended;
  }

  function broadcastPowerPause(paused, reason) {
    const payload = { paused: Boolean(paused), reason: String(reason || '') };
    for (const win of petWindows.values()) {
      if (!win.isDestroyed()) {
        try { win.webContents.send('pet:power-pause', payload); } catch { /* ignore */ }
      }
    }
    try {
      onPowerPauseChange?.(payload);
    } catch {
      // Ignore callback errors
    }
  }

  function refreshDesktopGeometry() {
    const displays = screen.getAllDisplays();
    const primary = screen.getPrimaryDisplay();
    desktopGeo = buildDesktopGeometry(displays, primary.id, getScale());
    return desktopGeo;
  }

  function getDesktopGeometry() {
    return desktopGeo || refreshDesktopGeometry();
  }

  function topmostLevel() {
    return process.platform === 'darwin' ? 'floating' : 'screen-saver';
  }

  function applyAlwaysOnTop(win, enabled) {
    if (!win || win.isDestroyed()) return;
    if (enabled) win.setAlwaysOnTop(true, topmostLevel());
    else win.setAlwaysOnTop(false);
  }

  let topmostTimer = null;

  function enforceTopmostAll() {
    if (!configStore.get().alwaysOnTop) return;
    const level = topmostLevel();
    for (const win of petWindows.values()) {
      if (win && !win.isDestroyed() && win.isVisible()) {
        try { win.setAlwaysOnTop(true, level); } catch { /* ignore */ }
      }
    }
    if (toyWin && !toyWin.isDestroyed() && toyWin.isVisible()) {
      try { toyWin.setAlwaysOnTop(true, level); } catch { /* ignore */ }
    }
  }

  const topmostWatchdog = {
    start() {
      this.stop();
      if (!TOPMOST_WATCHDOG_ENABLED) return;
      topmostTimer = setInterval(enforceTopmostAll, 5000);
      topmostTimer.unref?.();
    },
    stop() {
      if (topmostTimer) {
        clearInterval(topmostTimer);
        topmostTimer = null;
      }
    },
    enforce: enforceTopmostAll
  };

  let multiTaskbarTimer = null;

  function startMultiTaskbarWatchdog() {
    if (process.platform !== 'win32' || multiTaskbarTimer) return;
    multiTaskbarTimer = setInterval(() => {
      for (const w of petWindows.values()) {
        if (!w.isDestroyed()) {
          try { w.setSkipTaskbar(true); } catch { /* ignore */ }
        }
      }
      if (toyWin && !toyWin.isDestroyed()) {
        try { toyWin.setSkipTaskbar(true); } catch { /* ignore */ }
      }
    }, TASKBAR_WATCHDOG_TICK_MS);
    multiTaskbarTimer.unref?.();
  }

  function stopMultiTaskbarWatchdog() {
    if (multiTaskbarTimer) {
      clearInterval(multiTaskbarTimer);
      multiTaskbarTimer = null;
    }
  }

  function setWindowIgnore(win, ignore) {
    if (!win || win.isDestroyed()) return;
    const meta = winMeta.get(win.id);
    if (meta && meta.ignoring === ignore) return;
    if (meta) meta.ignoring = ignore;
    win.setIgnoreMouseEvents(ignore, { forward: true });
  }

  function broadcastFlightStates() {
    if (flightStateTimer) {
      clearTimeout(flightStateTimer);
      flightStateTimer = null;
    }
    if (petWindows.size < 2) return;
    const snapshot = {};
    for (const [pid, st] of petStates.entries()) {
      snapshot[pid] = { x: st.x, y: st.y, vx: st.vx, vy: st.vy, size: st.size };
    }
    for (const win of petWindows.values()) {
      if (!win.isDestroyed()) win.webContents.send('pet:flight-states', snapshot);
    }
  }

  function scheduleFlightBroadcast() {
    if (petWindows.size < 2 || flightStateTimer) return;
    flightStateTimer = setTimeout(broadcastFlightStates, 16);
    flightStateTimer.unref?.();
  }

  function updatePetBounds({ petId, winX, winY, winW, winH, bodyX, bodyY, size, vx = 0, vy = 0 }) {
    const win = petWindows.get(petId);
    if (!win || win.isDestroyed()) return;
    const meta = winMeta.get(win.id);
    let rx = Math.round(winX);
    let ry = Math.round(winY);
    const rw = Math.max(64, Math.round(winW));
    const rh = Math.max(64, Math.round(winH));
    let clampedBodyX = bodyX;
    let clampedBodyY = bodyY;

    // Safe bounds clamping: allow sliding up to ~55% of pet width off outer left/right workArea edges
    // for VPet edge_peek while guaranteeing at least 56px remains on-screen vertically and horizontally.
    if (Number.isFinite(bodyX) && Number.isFinite(bodyY) && Number.isFinite(size) && size > 0) {
      const geo = getDesktopGeometry();
      const s = getScale();
      const areas = geo?.areas;
      if (Array.isArray(areas) && areas.length > 0 && s > 0) {
        const MIN_ONSCREEN_PX = 56;
        const minAreaX = Math.min(...areas.map((a) => a.x));
        const maxAreaRight = Math.max(...areas.map((a) => a.x + a.width));
        const minAreaY = Math.min(...areas.map((a) => a.y));
        const maxAreaBottom = Math.max(...areas.map((a) => a.y + a.height));

        const maxOffscreenX = Math.max(0, Math.min(size * 0.58, size - MIN_ONSCREEN_PX));
        const minBodyX = minAreaX - maxOffscreenX;
        const maxBodyX = maxAreaRight - size + maxOffscreenX;
        const minBodyY = minAreaY - Math.max(0, size - MIN_ONSCREEN_PX);
        const maxBodyY = maxAreaBottom - Math.min(size, MIN_ONSCREEN_PX);

        clampedBodyX = Math.max(minBodyX, Math.min(maxBodyX, bodyX));
        clampedBodyY = Math.max(minBodyY, Math.min(maxBodyY, bodyY));
        if (clampedBodyX !== bodyX) {
          rx = Math.round(winX + (clampedBodyX - bodyX) * s);
        }
        if (clampedBodyY !== bodyY) {
          ry = Math.round(winY + (clampedBodyY - bodyY) * s);
        }
      }
    }

    const reqKey = `${rx},${ry},${rw},${rh}`;

    if (!meta || meta.lastReqKey !== reqKey) {
      const sizeChanged = Boolean(meta?.bounds && (meta.bounds.width !== rw || meta.bounds.height !== rh));
      if (meta) {
        meta.lastReqKey = reqKey;
        meta.bounds = { x: rx, y: ry, width: rw, height: rh };
      }
      try {
        if (sizeChanged) win.setResizable(true);
        win.setContentBounds({ x: rx, y: ry, width: rw, height: rh }, false);
        if (sizeChanged) win.setResizable(false);
      } catch {
        // Ignore transient move errors during teardown
      }
    }

    if (Number.isFinite(clampedBodyX) && Number.isFinite(clampedBodyY) && Number.isFinite(size)) {
      const nextVx = Number(vx) || 0;
      const nextVy = Number(vy) || 0;
      const prev = petStates.get(petId);
      const changed =
        !prev ||
        prev.x !== clampedBodyX ||
        prev.y !== clampedBodyY ||
        prev.vx !== nextVx ||
        prev.vy !== nextVy ||
        prev.size !== size;
      if (changed) {
        petStates.set(petId, { x: clampedBodyX, y: clampedBodyY, vx: nextVx, vy: nextVy, size });
        scheduleFlightBroadcast();
      }
    }
  }

  function setInteractiveFromRenderer(payload) {
    if (!payload) return;
    const petId = payload.petId || defaultPetId();
    const interactive = Boolean(payload.interactive);
    const win = petWindows.get(petId);
    if (!win || win.isDestroyed()) return;
    const meta = winMeta.get(win.id);
    if (!meta) return;
    const cfg = configStore.get();
    if (cfg.clickThrough && !meta.busyUi) {
      setWindowIgnore(win, true);
      return;
    }
    if (meta.dragging) {
      setWindowIgnore(win, false);
      return;
    }
    setWindowIgnore(win, !interactive);
    meta.inBody = interactive;
    meta.lastInteractiveAt = interactive ? Date.now() : 0;
  }

  function setHitRegions(payload) {
    if (!payload) return;
    const petId = Array.isArray(payload) ? defaultPetId() : (payload.petId || defaultPetId());
    const rects = Array.isArray(payload) ? payload : (Array.isArray(payload.rects) ? payload.rects : []);
    const dragging = Array.isArray(payload) ? false : Boolean(payload.dragging);
    const busyUi = Array.isArray(payload) ? false : Boolean(payload.busyUi);
    const rawEdgePeekSide = Array.isArray(payload) ? null : payload.edgePeekSide;
    const edgePeekSide = rawEdgePeekSide === 'left' || rawEdgePeekSide === 'right' ? rawEdgePeekSide : null;
    const win = petWindows.get(petId);
    if (!win || win.isDestroyed()) return;
    const meta = winMeta.get(win.id);
    if (!meta) return;
    meta.hitRects = rects;
    meta.dragging = dragging;
    meta.busyUi = busyUi;
    const prevEdgePeekSide = meta.edgePeekSide || null;
    meta.edgePeekSide = edgePeekSide;
    if (!meta.edgePeekSide) {
      meta.edgeProximityNear = false;
      meta.edgeProximityArmed = false;
    } else if (prevEdgePeekSide !== meta.edgePeekSide) {
      // Freshly tucked onto screen edge: require cursor to move away once before triggering proximity wave,
      // so dropping Kotone at the edge lets her settle & cling calmly instead of popping right back out!
      meta.edgeProximityNear = false;
      meta.edgeProximityArmed = false;
    }
    if (dragging) setWindowIgnore(win, false);
  }

  function updateHitRegions(petId, { rects = [], dragging = false, busyUi = false, edgePeekSide = null } = {}) {
    setHitRegions({ petId, rects, dragging, busyUi, edgePeekSide });
  }

  function relayCollision({ targetPetId, sourcePetId, vx, vy, dx, dy, impactSpeed }) {
    const win = petWindows.get(targetPetId);
    if (!win || win.isDestroyed()) return;
    win.webContents.send('pet:hit', { sourcePetId, vx, vy, dx, dy, impactSpeed });
  }

  function setPetFocusable(petId = defaultPetId(), focusable = false, { focus = false, keepFocusable } = {}) {
    const targetId = petId || defaultPetId();
    const win = petWindows.get(targetId) || petWindows.get(defaultPetId()) || petWindows.values().next().value;
    if (!win || win.isDestroyed()) return false;
    const meta = winMeta.get(win.id);

    if (meta) {
      if (typeof keepFocusable === 'boolean') {
        meta.focusLock = keepFocusable;
      } else if (!focusable) {
        // Explicitly turning focusable off releases any lingering focusLock
        meta.focusLock = false;
      }
    }

    const nextFocusable = Boolean(focusable) || Boolean(meta?.focusLock);
    if (!meta || meta.focusable !== nextFocusable) {
      try {
        win.setFocusable(nextFocusable);
      } catch {
        // Ignore transient focusable errors on unsupported platforms
      }
      if (meta) meta.focusable = nextFocusable;
    }

    if (nextFocusable && focus) {
      const now = Date.now();
      const alreadyFocused = win.isFocused();
      const recentlyFocused = Boolean(meta && (now - (meta.lastFocusedAt || 0) < 120));
      if (!alreadyFocused || !recentlyFocused) {
        try {
          if (!alreadyFocused) win.focus();
          win.webContents.focus();
        } catch {
          // Ignore focus errors during teardown
        }
        if (meta) meta.lastFocusedAt = now;
      }
    }
    return nextFocusable;
  }

  function requestKeyboardFocus(petId = defaultPetId()) {
    return setPetFocusable(petId, true, { focus: true });
  }

  function broadcastAudioStop(exceptChannelId = null) {
    const payload = { exceptChannelId: exceptChannelId ?? null };
    for (const win of petWindows.values()) {
      if (win && !win.isDestroyed()) {
        try { win.webContents.send('audio:stop', payload); } catch { /* ignore */ }
      }
    }
    if (chatWin && !chatWin.isDestroyed()) {
      try { chatWin.webContents.send('audio:stop', payload); } catch { /* ignore */ }
    }
    if (settingsWin && !settingsWin.isDestroyed()) {
      try { settingsWin.webContents.send('audio:stop', payload); } catch { /* ignore */ }
    }
  }

  function broadcastQuietState(quietState) {
    if (!quietState) return;
    for (const win of petWindows.values()) {
      if (win && !win.isDestroyed()) {
        try { win.webContents.send('quiet:state', quietState); } catch { /* ignore */ }
      }
    }
    if (chatWin && !chatWin.isDestroyed()) {
      try { chatWin.webContents.send('quiet:state', quietState); } catch { /* ignore */ }
    }
    if (settingsWin && !settingsWin.isDestroyed()) {
      try { settingsWin.webContents.send('quiet:state', quietState); } catch { /* ignore */ }
    }
  }

  function ensureToyWindow() {
    if (toyWin && !toyWin.isDestroyed()) return toyWin;
    const cursor = screen.getCursorScreenPoint();
    const scale = getScale();
    const toySize = Math.round(TOY_LOGICAL_SIZE * scale);
    const halfToy = toySize / 2;
    const appIcon = resolveWindowIcon();
    toyReady = false;
    toyWin = new BrowserWindow({
      x: Math.round(cursor.x - halfToy),
      y: Math.round(cursor.y - halfToy),
      width: toySize,
      height: toySize,
      ...(appIcon ? { icon: appIcon } : {}),
      transparent: true,
      frame: false,
      hasShadow: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      focusable: false,
      show: false,
      backgroundColor: '#00000000',
      webPreferences: {
        preload: preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
        backgroundThrottling: false
      }
    });
    const targetToy = toyWin;
    applyAlwaysOnTop(targetToy, true);
    targetToy.setVisibleOnAllWorkspaces?.(true, { visibleOnFullScreen: true });
    targetToy.setIgnoreMouseEvents(true);
    targetToy.webContents.on('did-finish-load', () => {
      if (targetToy.isDestroyed() || toyWin !== targetToy) return;
      toyReady = true;
      targetToy.webContents.setZoomFactor(getScale());
      keepOffTaskbar(targetToy);
      if (activeToyKind !== 'none' && !isPaused()) {
        targetToy.webContents.send('toy:state', { kind: activeToyKind, vx: lastToyVx });
        if (!targetToy.isVisible()) targetToy.showInactive();
      }
    });
    targetToy.on('closed', () => {
      if (toyWin === targetToy) {
        toyWin = null;
        toyReady = false;
      }
    });
    targetToy.loadFile(toyHtmlPath);
    return targetToy;
  }

  function setActiveToy(kind) {
    activeToyKind = ['coin', 'glowstick'].includes(kind) ? kind : 'none';
    prevToyCursor = null;
    lastCursorKey = '';
    lastToyVx = 0;
    if (activeToyKind === 'none') {
      if (toyWin && !toyWin.isDestroyed()) {
        if (toyReady) {
          try { toyWin.webContents.send('toy:state', { kind: 'none', vx: 0 }); } catch { /* ignore */ }
        }
        toyWin.hide();
      }
      if (pollIntervalMs !== IDLE_POLL_MS && !isPaused()) restartCursorPoll(IDLE_POLL_MS);
    } else {
      const tw = ensureToyWindow();
      if (tw && !tw.isDestroyed() && toyReady) {
        tw.webContents.send('toy:state', { kind: activeToyKind, vx: 0 });
        if (!tw.isVisible() && !isPaused()) tw.showInactive();
      }
      if (pollIntervalMs !== ACTIVE_POLL_MS && !isPaused()) restartCursorPoll(ACTIVE_POLL_MS);
    }
  }

  function pollCursorAndHitTest() {
    if (isPaused() || petWindows.size === 0) return;
    const cfg = configStore.get();
    const cursor = screen.getCursorScreenPoint();
    const scale = getScale();
    const geo = getDesktopGeometry();
    let anyDragging = false;

    for (const win of petWindows.values()) {
      if (win.isDestroyed() || !win.isVisible()) continue;
      const meta = winMeta.get(win.id);
      if (!meta) continue;
      const bounds = meta.bounds || win.getContentBounds();
      if (meta.dragging) anyDragging = true;

      if (cfg.clickThrough && !meta.busyUi) {
        setWindowIgnore(win, true);
        if (meta.inBody) {
          meta.inBody = false;
          win.webContents.send('pet:pointer-left');
        }
        if (meta.edgeProximityNear) {
          meta.edgeProximityNear = false;
          try { win.webContents.send('pet:edge-proximity', { near: false, side: meta.edgePeekSide || null }); } catch { /* ignore */ }
        }
        continue;
      }

      if (meta.dragging) {
        setWindowIgnore(win, false);
        if (meta.edgeProximityNear) {
          meta.edgeProximityNear = false;
          try { win.webContents.send('pet:edge-proximity', { near: false, side: meta.edgePeekSide || null }); } catch { /* ignore */ }
        }
        continue;
      }

      const origin = { x: bounds.x, y: bounds.y };
      const hit = hitsInteractiveRegion(cursor, origin, meta.hitRects, scale);
      if (hit) {
        setWindowIgnore(win, false);
        meta.inBody = true;
        meta.lastInteractiveAt = Date.now();
      } else {
        const insideWin =
          cursor.x >= bounds.x &&
          cursor.x < bounds.x + bounds.width &&
          cursor.y >= bounds.y &&
          cursor.y < bounds.y + bounds.height;
        const staleInMargin =
          !insideWin ||
          !meta.lastInteractiveAt ||
          Date.now() - meta.lastInteractiveAt >= OFF_BODY_RELEASE_MS;
        if (staleInMargin) {
          setWindowIgnore(win, true);
          if (meta.inBody) {
            meta.inBody = false;
            win.webContents.send('pet:pointer-left');
          }
        }
      }

      if (meta.edgePeekSide === 'left' || meta.edgePeekSide === 'right') {
        const r0 = Array.isArray(meta.hitRects) && meta.hitRects.length > 0 ? meta.hitRects[0] : null;
        let rectLeft;
        let rectTop;
        let rectRight;
        let rectBottom;
        if (r0 && r0.width > 0 && r0.height > 0) {
          rectLeft = bounds.x + r0.x * scale;
          rectTop = bounds.y + r0.y * scale;
          rectRight = rectLeft + r0.width * scale;
          rectBottom = rectTop + r0.height * scale;
        } else {
          rectLeft = bounds.x;
          rectTop = bounds.y;
          rectRight = bounds.x + bounds.width;
          rectBottom = bounds.y + bounds.height;
        }
        const wasNear = Boolean(meta.edgeProximityNear);
        const padX = (wasNear ? 180 : 125) * scale;
        const padY = (wasNear ? 140 : 95) * scale;
        const inHalo =
          cursor.x >= rectLeft - padX &&
          cursor.x <= rectRight + padX &&
          cursor.y >= rectTop - padY &&
          cursor.y <= rectBottom + padY;
        if (!meta.edgeProximityArmed) {
          if (!inHalo) {
            meta.edgeProximityArmed = true;
          }
          continue;
        }
        const near = inHalo;
        if (near !== wasNear) {
          meta.edgeProximityNear = near;
          try {
            win.webContents.send('pet:edge-proximity', { near, side: meta.edgePeekSide });
          } catch {
            // Ignore transient send errors during teardown
          }
        }
      } else if (meta.edgeProximityNear) {
        meta.edgeProximityNear = false;
      }
    }

    const wantFast = activeToyKind !== 'none' || anyDragging;
    if (wantFast && pollIntervalMs !== ACTIVE_POLL_MS) restartCursorPoll(ACTIVE_POLL_MS);
    else if (!wantFast && pollIntervalMs !== IDLE_POLL_MS) restartCursorPoll(IDLE_POLL_MS);

    if (activeToyKind !== 'none') {
      const key = `${cursor.x},${cursor.y}`;
      if (key !== lastCursorKey) {
        lastCursorKey = key;
        const now = Date.now();
        let vx = 0;
        if (prevToyCursor) {
          const dt = Math.max(0.008, (now - prevToyCursor.t) / 1000);
          vx = (cursor.x - prevToyCursor.x) / dt;
        }
        prevToyCursor = { x: cursor.x, y: cursor.y, t: now };
        lastToyVx = vx;

        if (toyWin && !toyWin.isDestroyed() && toyReady) {
          const toySize = Math.round(TOY_LOGICAL_SIZE * scale);
          const halfToy = toySize / 2;
          const tx = Math.round(cursor.x + (activeToyKind === 'coin' ? 24 : 26) * scale - halfToy);
          const ty = Math.round(cursor.y + (activeToyKind === 'coin' ? -18 : -16) * scale - halfToy);
          try {
            toyWin.setBounds({ x: tx, y: ty, width: toySize, height: toySize }, false);
            toyWin.webContents.send('toy:state', { kind: activeToyKind, vx });
          } catch { /* ignore */ }
        }

        // Broadcast cursor in CSS hull coordinates to all pet windows for coin chase / glowstick cheer
        const cssX = cursor.x / scale - geo.hull.x;
        const cssY = cursor.y / scale - geo.hull.y;
        const payload = { x: cssX, y: cssY, globalX: cursor.x, globalY: cursor.y, insideDisplay: true };
        for (const win of petWindows.values()) {
          if (!win.isDestroyed()) win.webContents.send('pet:cursor', payload);
        }
      } else if (lastToyVx !== 0) {
        // Send a single settling vx=0 frame after cursor stops, then 0 IPC / 0 setBounds while stationary
        lastToyVx = 0;
        prevToyCursor = { x: cursor.x, y: cursor.y, t: Date.now() };
        if (toyWin && !toyWin.isDestroyed() && toyReady) {
          try {
            toyWin.webContents.send('toy:state', { kind: activeToyKind, vx: 0 });
          } catch { /* ignore */ }
        }
      }
    }
  }

  function restartCursorPoll(ms = IDLE_POLL_MS) {
    stopCursorPoll();
    pollIntervalMs = ms;
    pollTimer = setInterval(pollCursorAndHitTest, ms);
    pollTimer.unref?.();
  }

  function startCursorPoll() {
    restartCursorPoll(activeToyKind !== 'none' ? ACTIVE_POLL_MS : IDLE_POLL_MS);
  }

  function stopCursorPoll() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  function computeInitialPetPosition(petCfg, index = 0) {
    const geo = getDesktopGeometry();
    const sz = petCfg.size || BASE_PET_SIZE;
    const primaryArea = geo.areas[geo.primaryIndex] || geo.areas[0];
    const saved = petCfg.position;
    if (saved && Number.isFinite(saved.x) && Number.isFinite(saved.y)) {
      if (saved.space === 'hull') {
        return clampHullPosition(saved.x, saved.y, sz, geo);
      }
      // Migrate legacy display-local saved coordinates to hull-relative CSS coords
      const targetArea = geo.areas.find((a) => a.id === saved.displayId) || primaryArea;
      const clamped = clampLocalPosition(saved.x, saved.y, sz, { x: 0, y: 0, width: targetArea.width, height: targetArea.height });
      return { x: targetArea.x + clamped.x, y: targetArea.y + clamped.y };
    }
    const def = defaultPetPosition(primaryArea, sz, 28 + index * Math.round(sz * 0.9));
    return { x: def.x, y: def.y };
  }

  function createPetWindow(petCfg, index = 0) {
    const cfg = configStore.get();
    const scale = getScale();
    const geo = getDesktopGeometry();
    const sz = petCfg.size || BASE_PET_SIZE;
    const m = petWindowMargins(sz);
    const pos = computeInitialPetPosition(petCfg, index);

    const winW = Math.round((sz + m.l + m.r) * scale);
    const winH = Math.round((sz + m.t + m.b) * scale);
    const winX = Math.round((pos.x + geo.hull.x - m.l) * scale);
    const winY = Math.round((pos.y + geo.hull.y - m.t) * scale);

    const appIcon = resolveWindowIcon();
    const win = new BrowserWindow({
      x: winX,
      y: winY,
      width: winW,
      height: winH,
      ...(appIcon ? { icon: appIcon } : {}),
      useContentSize: true,
      enableLargerThanScreen: true,
      transparent: true,
      frame: false,
      hasShadow: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      focusable: false,
      show: false,
      backgroundColor: '#00000000',
      webPreferences: {
        preload: preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
        backgroundThrottling: false,
        spellcheck: false
      }
    });

    let firstShowFallbackTimer = null;
    const clearFirstShowFallback = () => {
      if (firstShowFallbackTimer) {
        clearTimeout(firstShowFallbackTimer);
        firstShowFallbackTimer = null;
      }
    };

    applyAlwaysOnTop(win, cfg.alwaysOnTop !== false);
    win.setVisibleOnAllWorkspaces?.(true, { visibleOnFullScreen: true });
    win.webContents.on('context-menu', (e) => e.preventDefault());
    win.webContents.on('did-finish-load', () => {
      if (!win.isDestroyed()) {
        win.webContents.setZoomFactor(getScale());
        if (isPaused()) {
          win.webContents.send('pet:power-pause', {
            paused: true,
            reason: powerSuspended ? 'lock-screen' : 'hidden'
          });
        }
        // Fallback timer in case ready-to-show is missed or delayed on transparent Windows DWM surfaces
        if (visible && !win.isVisible()) {
          clearFirstShowFallback();
          firstShowFallbackTimer = setTimeout(() => {
            firstShowFallbackTimer = null;
            if (!win.isDestroyed() && visible && !win.isVisible()) {
              keepOffTaskbar(win);
              win.showInactive();
            }
          }, 400);
          firstShowFallbackTimer.unref?.();
        }
      }
    });
    win.setIgnoreMouseEvents(true, { forward: true });

    winMeta.set(win.id, {
      petId: petCfg.id,
      bounds: { x: winX, y: winY, width: winW, height: winH },
      hitRects: [],
      dragging: false,
      busyUi: false,
      edgePeekSide: null,
      edgeProximityNear: false,
      edgeProximityArmed: false,
      focusable: false,
      focusLock: false,
      lastFocusedAt: 0,
      ignoring: true,
      inBody: false,
      lastInteractiveAt: 0,
      lastReqKey: `${winX},${winY},${winW},${winH}`
    });

    win.once('ready-to-show', () => {
      clearFirstShowFallback();
      if (win.isDestroyed()) return;
      keepOffTaskbar(win);
      if (visible) win.showInactive();
    });

    win.on('show', () => {
      clearFirstShowFallback();
      keepOffTaskbar(win);
    });

    win.on('blur', () => {
      const meta = winMeta.get(win.id);
      if (meta?.focusLock) return;
      if (meta?.focusable) {
        meta.focusable = false;
        try { win.setFocusable(false); } catch { /* ignore */ }
      }
    });

    win.on('closed', () => {
      clearFirstShowFallback();
      winMeta.delete(win.id);
      if (petWindows.get(petCfg.id) === win) {
        petWindows.delete(petCfg.id);
        petStates.delete(petCfg.id);
        broadcastFlightStates();
      }
    });

    win.loadFile(rendererHtmlPath, { query: { pet: petCfg.id } });
    petWindows.set(petCfg.id, win);
    return win;
  }

  function syncPetWindows() {
    const cfg = configStore.get();
    const list = cfg.pets || [];
    const wanted = new Set(list.map((p) => p.id));

    for (const [id, win] of petWindows.entries()) {
      if (!wanted.has(id)) {
        if (!win.isDestroyed()) win.destroy();
        petWindows.delete(id);
        petStates.delete(id);
      }
    }

    list.forEach((petCfg, idx) => {
      if (!petWindows.has(petCfg.id) || petWindows.get(petCfg.id).isDestroyed()) {
        createPetWindow(petCfg, idx);
      }
    });
  }

  function pushDisplaysToRenderers() {
    const geo = refreshDesktopGeometry();
    const scale = getScale();
    for (const win of petWindows.values()) {
      if (win.isDestroyed()) continue;
      const meta = winMeta.get(win.id);
      if (meta) meta.lastReqKey = '';
      try { win.webContents.setZoomFactor(scale); } catch { /* ignore */ }
      win.webContents.send('pet:desktop-geometry', geo);
      keepOffTaskbar(win);
    }
    for (const auxWin of [toyWin, chatWin, settingsWin]) {
      if (auxWin && !auxWin.isDestroyed()) {
        try { auxWin.webContents.setZoomFactor(scale); } catch { /* ignore */ }
      }
    }
    return geo;
  }

  function scheduleScaleVerify(delayMs = SCALE_VERIFY_EVENT_DELAY_MS) {
    if (!dpi || typeof dpi.probeAsync !== 'function' || !dpi.forcedScale) return;
    clearTimeout(scaleVerifyTimer);
    scaleVerifyTimer = setTimeout(async () => {
      scaleVerifyTimer = null;
      if (scaleVerifyInFlight) return;
      scaleVerifyInFlight = true;
      try {
        const real = await dpi.probeAsync();
        if (real > 0 && Math.abs(real - (dpi.primaryScale || 0)) > 1e-6) {
          dpi.setPrimaryScale(real);
          pushDisplaysToRenderers();
        }
      } catch {
        // Ignore transient probe errors
      } finally {
        scaleVerifyInFlight = false;
      }
    }, delayMs);
    scaleVerifyTimer.unref?.();
  }

  const onDisplayChange = () => {
    clearTimeout(displayDebounce);
    displayDebounce = setTimeout(() => {
      pushDisplaysToRenderers();
      scheduleScaleVerify(SCALE_VERIFY_EVENT_DELAY_MS);
    }, 220);
  };

  const onPowerSuspend = () => {
    powerSuspended = true;
    stopCursorPoll();
    if (toyWin && !toyWin.isDestroyed()) toyWin.hide();
    broadcastPowerPause(true, 'suspend');
  };

  const onPowerLock = () => {
    powerSuspended = true;
    stopCursorPoll();
    if (toyWin && !toyWin.isDestroyed()) toyWin.hide();
    broadcastPowerPause(true, 'lock-screen');
  };

  const onPowerResume = () => {
    powerSuspended = false;
    for (const win of petWindows.values()) {
      if (!win.isDestroyed()) keepOffTaskbar(win);
    }
    if (visible) {
      if (activeToyKind !== 'none' && toyWin && !toyWin.isDestroyed() && toyReady) toyWin.showInactive();
      startCursorPoll();
      broadcastPowerPause(false, 'resume');
    }
  };

  const onPowerUnlock = () => {
    powerSuspended = false;
    for (const win of petWindows.values()) {
      if (!win.isDestroyed()) keepOffTaskbar(win);
    }
    if (visible) {
      if (activeToyKind !== 'none' && toyWin && !toyWin.isDestroyed() && toyReady) toyWin.showInactive();
      startCursorPoll();
      broadcastPowerPause(false, 'unlock-screen');
    }
  };

  function create() {
    refreshDesktopGeometry();
    syncPetWindows();
    topmostWatchdog.start();
    startMultiTaskbarWatchdog();
    startCursorPoll();
    scheduleScaleVerify(SCALE_VERIFY_BOOT_DELAY_MS);

    screen.on('display-metrics-changed', onDisplayChange);
    screen.on('display-removed', onDisplayChange);
    screen.on('display-added', onDisplayChange);
    powerMonitor.on('suspend', onPowerSuspend);
    powerMonitor.on('lock-screen', onPowerLock);
    powerMonitor.on('resume', onPowerResume);
    powerMonitor.on('unlock-screen', onPowerUnlock);
    return petWindows.get(defaultPetId()) || petWindows.values().next().value || null;
  }

  function handleChatReady() {
    chatReady = true;
    if (!chatWin || chatWin.isDestroyed()) return;
    if (pendingAttachImage) {
      const payload = pendingAttachImage;
      pendingAttachImage = null;
      pendingPetId = null;
      chatWin.webContents.send('chat:attach-image', payload);
    } else if (pendingPetId) {
      const pid = pendingPetId;
      pendingPetId = null;
      chatWin.webContents.send('chat:attach-image', { petId: pid, imageDataUrl: null });
    }
  }

  function openChatWindow(petId = defaultPetId(), initialImageDataUrl = null) {
    const targetPetId = petId || defaultPetId();
    if (chatWin && !chatWin.isDestroyed()) {
      chatWin.show();
      chatWin.focus();
      if (chatReady) {
        chatWin.webContents.send('chat:attach-image', {
          petId: targetPetId,
          imageDataUrl: initialImageDataUrl || null
        });
      } else {
        pendingPetId = targetPetId;
        if (initialImageDataUrl) {
          pendingAttachImage = { petId: targetPetId, imageDataUrl: initialImageDataUrl };
        }
      }
      return chatWin;
    }

    const scale = getScale();
    chatReady = false;
    pendingPetId = targetPetId;
    pendingAttachImage = initialImageDataUrl ? { petId: targetPetId, imageDataUrl: initialImageDataUrl } : null;

    const appIcon = resolveWindowIcon();
    chatWin = new BrowserWindow({
      width: Math.round(460 * scale),
      height: Math.round(620 * scale),
      minWidth: Math.round(360 * scale),
      minHeight: Math.round(420 * scale),
      ...(appIcon ? { icon: appIcon } : {}),
      title: '和藤田ことね聊天',
      autoHideMenuBar: true,
      backgroundColor: '#FFFDF5',
      webPreferences: {
        preload: preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false
      }
    });
    const targetWin = chatWin;
    targetWin.webContents.on('did-finish-load', () => {
      if (!targetWin.isDestroyed()) {
        targetWin.webContents.setZoomFactor(getScale());
      }
    });
    targetWin.on('closed', () => {
      if (chatWin === targetWin) {
        chatWin = null;
        chatReady = false;
        pendingAttachImage = null;
        pendingPetId = null;
      }
    });
    targetWin.loadFile(chatHtmlPath, { query: { pet: targetPetId } });
    return targetWin;
  }

  function openSettingsWindow() {
    if (settingsWin && !settingsWin.isDestroyed()) {
      settingsWin.show();
      settingsWin.focus();
      return settingsWin;
    }
    const scale = getScale();
    const appIcon = resolveWindowIcon();
    settingsWin = new BrowserWindow({
      width: Math.round(780 * scale),
      height: Math.round(620 * scale),
      minWidth: Math.round(640 * scale),
      minHeight: Math.round(500 * scale),
      ...(appIcon ? { icon: appIcon } : {}),
      title: '藤田ことね桌宠设置',
      autoHideMenuBar: true,
      backgroundColor: '#FFFDF7',
      webPreferences: {
        preload: preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false
      }
    });
    const targetWin = settingsWin;
    targetWin.webContents.on('did-finish-load', () => {
      if (!targetWin.isDestroyed()) {
        targetWin.webContents.setZoomFactor(getScale());
      }
    });
    targetWin.on('closed', () => {
      if (settingsWin === targetWin) {
        settingsWin = null;
        try { onSettingsClosed?.(); } catch { /* ignore */ }
      }
    });
    targetWin.loadFile(settingsHtmlPath);
    return targetWin;
  }

  function isAnyAppWindowFocused() {
    return Boolean(
      (chatWin && !chatWin.isDestroyed() && chatWin.isFocused()) ||
      (settingsWin && !settingsWin.isDestroyed() && settingsWin.isFocused())
    );
  }

  function focusFromNotification({ petId = defaultPetId(), preferChat = false } = {}) {
    if (!visible) {
      setVisible(true);
    }
    if (chatWin && !chatWin.isDestroyed()) {
      if (chatWin.isMinimized()) chatWin.restore();
      chatWin.show();
      chatWin.focus();
      return;
    }
    if (preferChat) {
      openChatWindow(petId);
      return;
    }
    const targetId = petId || defaultPetId();
    const win = petWindows.get(targetId) || petWindows.get(defaultPetId()) || petWindows.values().next().value;
    if (win && !win.isDestroyed()) {
      keepOffTaskbar(win);
      if (!win.isVisible()) win.showInactive();
      enforceTopmostAll();
      try { win.moveTop?.(); } catch { /* ignore */ }
      setPetFocusable(targetId, true, { focus: true });
    }
  }

  function sendCommand(cmd) {
    if (!cmd) return;
    if (cmd.type === 'set-toy') {
      setActiveToy(cmd.toy);
      for (const win of petWindows.values()) {
        if (!win.isDestroyed()) win.webContents.send('pet:command', cmd);
      }
      return;
    }
    if (!cmd.petId) {
      for (const win of petWindows.values()) {
        if (!win.isDestroyed()) win.webContents.send('pet:command', cmd);
      }
      return;
    }
    const target = petWindows.get(cmd.petId) || petWindows.get(defaultPetId()) || petWindows.values().next().value;
    if (target && !target.isDestroyed()) {
      target.webContents.send('pet:command', cmd);
    }
  }

  function sendBubbleAudio(petId, payload) {
    if (!payload) return;
    if (!petId) {
      for (const win of petWindows.values()) {
        if (!win.isDestroyed()) win.webContents.send('pet:bubble-audio', payload);
      }
      return;
    }
    const target = petWindows.get(petId) || petWindows.get(defaultPetId()) || petWindows.values().next().value;
    if (target && !target.isDestroyed()) {
      target.webContents.send('pet:bubble-audio', payload);
    }
  }

  function sendConfig(cfg) {
    syncPetWindows();
    for (const win of petWindows.values()) {
      if (win.isDestroyed()) continue;
      applyAlwaysOnTop(win, cfg.alwaysOnTop !== false);
      if (cfg.clickThrough) setWindowIgnore(win, true);
      win.webContents.send('pet:config', cfg);
    }
    if (chatWin && !chatWin.isDestroyed()) {
      try { chatWin.webContents.send('pet:config', cfg); } catch { /* ignore */ }
    }
    if (settingsWin && !settingsWin.isDestroyed()) {
      try { settingsWin.webContents.send('pet:config', cfg); } catch { /* ignore */ }
    }
  }

  function sendSkin(payload) {
    if (payload?.petId && petWindows.has(payload.petId)) {
      const win = petWindows.get(payload.petId);
      if (win && !win.isDestroyed()) win.webContents.send('pet:skin', payload);
      return;
    }
    for (const win of petWindows.values()) {
      if (!win.isDestroyed()) win.webContents.send('pet:skin', payload);
    }
  }

  function sendTodos(todos) {
    for (const win of petWindows.values()) {
      if (!win.isDestroyed()) win.webContents.send('todo:updated', todos);
    }
  }

  function toggleVisibility() {
    visible = !visible;
    if (!visible) {
      stopCursorPoll();
      for (const win of petWindows.values()) {
        if (!win.isDestroyed()) {
          const meta = winMeta.get(win.id);
          if (meta) {
            meta.focusLock = false;
            if (meta.focusable) {
              meta.focusable = false;
              try { win.setFocusable(false); } catch { /* ignore */ }
            }
          }
          win.hide();
        }
      }
      if (toyWin && !toyWin.isDestroyed()) toyWin.hide();
      broadcastPowerPause(true, 'hidden');
      return false;
    }
    for (const win of petWindows.values()) {
      if (!win.isDestroyed()) {
        keepOffTaskbar(win);
        win.showInactive();
      }
    }
    if (!powerSuspended) {
      if (activeToyKind !== 'none' && toyWin && !toyWin.isDestroyed() && toyReady) toyWin.showInactive();
      startCursorPoll();
      broadcastPowerPause(false, 'shown');
    }
    return true;
  }

  function setVisible(nextVisible) {
    const want = Boolean(nextVisible);
    if (visible === want) return visible;
    return toggleVisibility();
  }

  function isVisible() {
    return visible && [...petWindows.values()].some((w) => !w.isDestroyed() && w.isVisible());
  }

  function popupContextMenu(petId = defaultPetId()) {
    const targetId = petId || defaultPetId();
    const win = petWindows.get(targetId) || petWindows.get(defaultPetId()) || petWindows.values().next().value;
    if (!win || win.isDestroyed()) return;
    const template = buildPetMenuTemplate({
      config: configStore.get(),
      runtime: getRuntimeState(),
      quietState: getQuietState?.() || null,
      skins: listSkins(),
      activeSkin: getSkin(targetId),
      petId: targetId,
      visible: isVisible(),
      fromContextMenu: true,
      handlers: menuHandlers
    });
    const menu = Menu.buildFromTemplate(template);
    menu.popup({ window: win });
  }

  function resetPosition(petSize, petId = defaultPetId()) {
    const targetId = petId || defaultPetId();
    const geo = refreshDesktopGeometry();
    const primaryArea = geo.areas[geo.primaryIndex] || geo.areas[0];
    const pos = defaultPetPosition(primaryArea, petSize);
    const cfg = configStore.get();
    const savedPos = { space: 'hull', displayId: primaryArea.id, x: Math.round(pos.x), y: Math.round(pos.y) };
    const pets = (cfg.pets || []).map((p) => (p.id === targetId ? { ...p, position: savedPos } : p));
    configStore.update({ pets, position: targetId === defaultPetId() ? savedPos : cfg.position });
    sendCommand({ type: 'set-position', petId: targetId, x: pos.x, y: pos.y });
  }

  function getActiveDisplayInfo() {
    const geo = getDesktopGeometry();
    const primary = geo.areas[geo.primaryIndex] || geo.areas[0];
    return {
      displayId: primary.id,
      workArea: primary,
      scaleFactor: getScale(),
      desktop: geo
    };
  }

  function getInitialPositionForPet(petId = defaultPetId()) {
    const targetId = petId || defaultPetId();
    const cfg = configStore.get();
    const idx = Math.max(0, (cfg.pets || []).findIndex((p) => p.id === targetId));
    const petCfg = (cfg.pets || [])[idx] || cfg.pets?.[0] || { id: targetId, size: BASE_PET_SIZE };
    return computeInitialPetPosition(petCfg, idx);
  }

  function destroy() {
    clearTimeout(displayDebounce);
    clearTimeout(scaleVerifyTimer);
    clearTimeout(flightStateTimer);
    topmostWatchdog.stop();
    stopMultiTaskbarWatchdog();
    stopCursorPoll();
    screen.removeListener('display-metrics-changed', onDisplayChange);
    screen.removeListener('display-removed', onDisplayChange);
    screen.removeListener('display-added', onDisplayChange);
    powerMonitor.removeListener('suspend', onPowerSuspend);
    powerMonitor.removeListener('lock-screen', onPowerLock);
    powerMonitor.removeListener('resume', onPowerResume);
    powerMonitor.removeListener('unlock-screen', onPowerUnlock);
    if (toyWin && !toyWin.isDestroyed()) toyWin.destroy();
    if (chatWin && !chatWin.isDestroyed()) chatWin.close();
    if (settingsWin && !settingsWin.isDestroyed()) settingsWin.close();
    for (const win of petWindows.values()) {
      if (!win.isDestroyed()) win.destroy();
    }
    petWindows.clear();
  }

  return {
    create,
    syncPetWindows,
    openChatWindow,
    handleChatReady,
    openSettingsWindow,
    isAnyAppWindowFocused,
    focusFromNotification,
    getWindow: (petId = defaultPetId()) => petWindows.get(petId) || petWindows.values().next().value || null,
    getPetCount: () => petWindows.size,
    getDesktopGeometry,
    getInitialPosition: (petSize, petId = defaultPetId()) => getInitialPositionForPet(petId),
    getActiveDisplayInfo,
    updatePetBounds,
    setInteractiveFromRenderer,
    setHitRegions,
    updateHitRegions,
    relayCollision,
    setPetFocusable,
    requestKeyboardFocus,
    broadcastAudioStop,
    broadcastQuietState,
    setActiveToy,
    sendCommand,
    sendBubbleAudio,
    sendConfig,
    sendSkin,
    sendTodos,
    toggleVisibility,
    setVisible,
    isVisible,
    isPaused,
    popupContextMenu,
    resetPosition,
    destroy
  };
}
