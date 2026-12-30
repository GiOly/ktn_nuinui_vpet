/**
 * Streamlined 3-Window Desktop Manager for Fujita Kotone (`petWin` + `chatWin` + `settingsWin`).
 *
 * Key guarantees:
 *   1. All 3 BrowserWindows enforce `sandbox: true`, `contextIsolation: true`, `nodeIntegration: false`,
 *      plus strict `will-navigate`, `setWindowOpenHandler`, and `will-attach-webview` lockdown.
 *   2. Multi-monitor union-of-displays geometry + L-shaped display projection + normalized persistence
 *      (`{ displayId, normX, normY }`) + Windows DPI linearization (`setZoomFactor`).
 *   3. Change-short-circuited cursor hit-test pump (120ms off-body release, 4px auto-hide taskbar
 *      click-through strip, 60Hz drag cursor fallback).
 *   4. Split `isSuspended` + `isLocked` power lifecycle, fullscreen/meeting auto-quiet topmost avoidance
 *      (`DEFAULT_TOPMOST_LEVEL = 'floating'`), and paused-when-idle taskbar watchdog.
 */

import { BrowserWindow, Menu, nativeImage, powerMonitor, screen } from 'electron';
import { existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { BASE_PET_SIZE } from '../core/constants.mjs';
import { hitsInteractiveRegion, isCursorInEdgeProximityHalo } from '../core/hit-test.mjs';
import {
  buildDesktopGeometry,
  defaultPetPosition,
  isInBottomTaskbarStrip,
  projectPetBoundsToDisplay,
  restorePetPosition,
  serializePetPosition as serializePetPositionForGeo
} from './display-geometry.mjs';
import {
  DEFAULT_TOPMOST_LEVEL,
  TASKBAR_WATCHDOG_TICK_MS,
  TOPMOST_WATCHDOG_ENABLED,
  keepOffTaskbar,
  lowerWindowBehindNormalApps,
  shouldSuppressPetTopmost
} from './topmost-watchdog.mjs';
import { buildPetMenuTemplate } from './tray.mjs';

const MAIN_PET_ID = 'main';
const preloadPath = fileURLToPath(new URL('./preload.cjs', import.meta.url));
const rendererHtmlPath = fileURLToPath(new URL('../renderer/index.html', import.meta.url));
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

function hardenWebContents(wc, allowedHtmlPath = null) {
  if (!wc || wc.isDestroyed()) return;
  const allowedBaseUrl = allowedHtmlPath ? pathToFileURL(allowedHtmlPath).href.toLowerCase() : null;
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
  wc.on('will-navigate', (event, url) => {
    const base = typeof url === 'string' ? url.split(/[?#]/)[0].toLowerCase() : '';
    if (allowedBaseUrl && base === allowedBaseUrl) return;
    event.preventDefault();
  });
  wc.on('will-attach-webview', (event) => {
    event.preventDefault();
  });
}

const IDLE_POLL_MS = 45;
const ACTIVE_POLL_MS = 16;
const OFF_BODY_RELEASE_MS = 120;
const LIVE_BOUNDS_REFRESH_MS = 500;
const ALPHA_REJECT_MOVE_PX = 6;
const NEAR_WINDOW_PAD_PX = 36;
const BOTTOM_TASKBAR_STRIP_CSS_PX = 4;
const SCALE_VERIFY_BOOT_DELAY_MS = 1500;
const SCALE_VERIFY_EVENT_DELAY_MS = 1000;
const WM_CANCELMODE = 0x001F;
const WM_MOUSEACTIVATE = 0x0021;
const WM_LBUTTONUP = 0x0202;
const INPUT_HEAL_COOLDOWN_MS = 120;
const DRAG_RELEASE_SYNC_MS = 140;
const BOUNDS_DRIFT_TOLERANCE_PX = 2;
const BOUNDS_DRIFT_DEBOUNCE_MS = 120;
const BOUNDS_DRIFT_BASE_COOLDOWN_MS = 350;
const BOUNDS_DRIFT_MAX_COOLDOWN_MS = 2400;
const TOPMOST_DRIFT_CHECK_MS = 2500;
const CHAT_LOGICAL = Object.freeze({ width: 460, height: 620, minWidth: 360, minHeight: 420 });
const SETTINGS_LOGICAL = Object.freeze({ width: 780, height: 620, minWidth: 640, minHeight: 500 });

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
  getRuntimeState,
  getQuietState,
  getUpdateState,
  menuHandlers,
  dpi,
  onPowerPauseChange,
  onSettingsClosed
}) {
  let petWin = null;
  let petMeta = null;

  let chatWin = null;
  let chatReady = false;
  let pendingAttachImage = null;

  let settingsWin = null;
  let visible = true;
  let isSuspended = false;
  let isLocked = false;
  let autoQuietSuppressed = false;
  let lastBroadcastPaused = false;
  let destroying = false;

  let pollTimer = null;
  let pollIntervalMs = IDLE_POLL_MS;
  let displayDebounce = null;
  let scaleVerifyTimer = null;
  let scaleVerifyInFlight = false;
  let inputHealFollowupTimer = null;
  let boundsDriftTimer = null;
  let dragReleaseCheckTimer = null;
  let lastInputHealAt = 0;
  let lastTopmostCheckAt = 0;
  let topmostOpSeq = 0;
  let pendingLowerHandle = null;
  let lastConfiguredAlwaysOnTop = null;
  let lastAutoQuietState = null;
  let desktopGeo = null;
  let lastAppliedScale = 0;

  function cancelPendingLower() {
    if (pendingLowerHandle) {
      try { pendingLowerHandle.cancel?.(); } catch { /* ignore */ }
      pendingLowerHandle = null;
    }
  }

  function clearDragReleaseCheckTimer() {
    if (dragReleaseCheckTimer) {
      clearTimeout(dragReleaseCheckTimer);
      dragReleaseCheckTimer = null;
    }
  }

  function clearBoundsDriftTimer() {
    if (boundsDriftTimer) {
      clearTimeout(boundsDriftTimer);
      boundsDriftTimer = null;
    }
  }

  function boundsDiffer(a, b, tol = BOUNDS_DRIFT_TOLERANCE_PX) {
    if (!a || !b) return false;
    return (
      Math.abs((Number(a.x) || 0) - (Number(b.x) || 0)) >= tol ||
      Math.abs((Number(a.y) || 0) - (Number(b.y) || 0)) >= tol ||
      Math.abs((Number(a.width) || 0) - (Number(b.width) || 0)) >= tol ||
      Math.abs((Number(a.height) || 0) - (Number(b.height) || 0)) >= tol
    );
  }

  function desktopGeometrySignature(geo) {
    if (!geo) return '';
    const areas = Array.isArray(geo.areas)
      ? geo.areas
          .map((a) => `${a.id}:${Math.round(a.x)},${Math.round(a.y)},${Math.round(a.width)},${Math.round(a.height)}`)
          .join(';')
      : '';
    return `${Number(geo.scale || 1).toFixed(3)}|${Math.round(geo.hull?.x || 0)},${Math.round(geo.hull?.y || 0)}|${geo.primaryIndex ?? 0}|${areas}`;
  }

  function hasLiveDisplayGeometryChanged() {
    if (!desktopGeo) return false;
    try {
      const freshGeo = buildDesktopGeometry(screen.getAllDisplays(), screen.getPrimaryDisplay().id, getScale());
      return desktopGeometrySignature(desktopGeo) !== desktopGeometrySignature(freshGeo);
    } catch {
      return false;
    }
  }

  function applyPetContentBounds(target, { updateDesired = true } = {}) {
    if (!hasLivePetWin() || !target) return false;
    const rx = Math.round(target.x);
    const ry = Math.round(target.y);
    const rw = Math.max(64, Math.round(target.width));
    const rh = Math.max(64, Math.round(target.height));
    const nextRect = { x: rx, y: ry, width: rw, height: rh };
    const sizeChanged = Boolean(petMeta?.bounds && (petMeta.bounds.width !== rw || petMeta.bounds.height !== rh));
    if (petMeta) {
      petMeta.lastReqKey = `${rx},${ry},${rw},${rh}`;
      petMeta.bounds = nextRect;
      if (updateDesired) {
        petMeta.desiredBounds = { ...nextRect };
        petMeta.driftRejectStreak = 0;
      }
      petMeta.lastHitCheckKey = '';
      petMeta.applyingBounds = true;
    }
    try {
      if (sizeChanged) petWin.setResizable(true);
      petWin.setContentBounds(nextRect, false);
      if (sizeChanged) petWin.setResizable(false);
      return true;
    } catch {
      return false;
    } finally {
      if (petMeta) petMeta.applyingBounds = false;
    }
  }

  /**
   * Detects and heals external OS/DWM displacement of `petWin` (e.g., after DPMS monitor sleep/wake,
   * fullscreen resolution changes, lock/unlock, or Windows pushing edge-overhanging windows inward).
   * Without this, a resting `edge_peek` pet stays visually marooned mid-screen while the renderer keeps
   * rendering `edge_cling_open`, then teleports back to the edge on the first mouse hover pixel change.
   */
  function reconcilePetBoundsDrift(_reason = 'poll', { force = false, liveBoundsOverride = null } = {}) {
    if (destroying || !hasLivePetWin() || !petMeta || !petWin.isVisible()) return false;
    if (isPaused() || petMeta.dragging || petMeta.applyingBounds) return false;
    const desired = petMeta.desiredBounds;
    if (!desired || desired.width < 32 || desired.height < 32) return false;

    let live = liveBoundsOverride;
    if (!live) {
      try {
        live = petWin.getContentBounds();
      } catch {
        return false;
      }
    }
    if (!live || live.width < 32 || live.height < 32) return false;

    if (!boundsDiffer(live, desired)) {
      petMeta.driftRejectStreak = 0;
      return false;
    }

    // If real display topology/resolution changed underneath us, refresh displays first so the renderer
    // recalculates authoritative coordinates instead of fighting a legitimate resolution change.
    if (hasLiveDisplayGeometryChanged()) {
      petMeta.driftRejectStreak = 0;
      pushDisplaysToRenderers();
      return true;
    }

    const now = Date.now();
    const cooldownMs = Math.min(
      BOUNDS_DRIFT_MAX_COOLDOWN_MS,
      BOUNDS_DRIFT_BASE_COOLDOWN_MS * Math.pow(2, Math.min(3, petMeta.driftRejectStreak || 0))
    );
    if (!force && petMeta.lastDriftHealAt && now - petMeta.lastDriftHealAt < cooldownMs) {
      return false;
    }
    petMeta.lastDriftHealAt = now;
    applyPetContentBounds(desired, { updateDesired: false });
    try {
      const after = petWin.getContentBounds();
      if (after && after.width >= 32 && after.height >= 32) {
        petMeta.bounds = after;
        petMeta.lastLiveBoundsAt = now;
        petMeta.lastHitCheckKey = '';
        if (boundsDiffer(after, desired)) {
          petMeta.driftRejectStreak = Math.min(6, (petMeta.driftRejectStreak || 0) + 1);
        } else {
          petMeta.driftRejectStreak = 0;
        }
      }
    } catch {
      // Keep desired bounds cached if live query fails during teardown
    }
    return true;
  }

  function scheduleBoundsDriftCheck(delayMs = BOUNDS_DRIFT_DEBOUNCE_MS, { force = false } = {}) {
    if (destroying || !hasLivePetWin() || !petMeta) return;
    if (isPaused() || petMeta.dragging || petMeta.applyingBounds) return;
    clearBoundsDriftTimer();
    boundsDriftTimer = setTimeout(() => {
      boundsDriftTimer = null;
      reconcilePetBoundsDrift('scheduled', { force });
    }, Math.max(20, delayMs));
    boundsDriftTimer.unref?.();
  }

  /**
   * Restores WS_VISIBLE on Chromium's child `Chrome_RenderWidgetHostHWND` on Windows.
   * After hide/showInactive, lock-screen, fullscreen occlusion, or display topology changes,
   * Chromium can leave `Chrome_RenderWidgetHostHWND` hidden (`vis=False`), causing Windows to
   * route clicks to parent `Chrome_WidgetWin_1` where `focusable: false` (`CanActivate() == false`)
   * returns `MA_NOACTIVATEANDEAT` and permanently swallows `WM_LBUTTONDOWN` while hover and
   * right-click `WM_RBUTTONUP -> WM_CONTEXTMENU` keep working.
   * A synchronous 1px width round-trip forces `RenderWidgetHostViewAura::OnBoundsChanged` to
   * re-show the child HWND with zero focus theft and zero visual flicker.
   */
  function healRenderWidgetHostHwnd(win = petWin, { force = false } = {}) {
    if (process.platform !== 'win32' || destroying) return false;
    if (!win || win.isDestroyed() || !win.isVisible()) return false;
    if (win === petWin && petMeta?.dragging) return false;
    const now = Date.now();
    if (!force && now - lastInputHealAt < INPUT_HEAL_COOLDOWN_MS) return false;
    lastInputHealAt = now;
    const isMainPet = win === petWin && Boolean(petMeta);
    try {
      const live = win.getContentBounds();
      if (!live || live.width < 32 || live.height < 32) return false;
      // Anchor petWin back to desiredBounds when displays are unchanged so input healing never cements OS drift
      let b = live;
      if (isMainPet && petMeta.desiredBounds && boundsDiffer(live, petMeta.desiredBounds)) {
        if (hasLiveDisplayGeometryChanged()) {
          pushDisplaysToRenderers();
        } else {
          b = { ...petMeta.desiredBounds };
        }
      }
      if (isMainPet) petMeta.applyingBounds = true;
      const nudged = { x: b.x, y: b.y, width: b.width + 1, height: b.height };
      win.setContentBounds(nudged, false);
      const after = win.getContentBounds();
      if (after && after.width === b.width) {
        win.setResizable(true);
        win.setContentBounds(nudged, false);
        win.setContentBounds({ x: b.x, y: b.y, width: b.width, height: b.height }, false);
        win.setResizable(false);
      } else {
        win.setContentBounds({ x: b.x, y: b.y, width: b.width, height: b.height }, false);
      }
      if (isMainPet) {
        const finalBounds = win.getContentBounds();
        petMeta.bounds = (finalBounds && finalBounds.width >= 32 && finalBounds.height >= 32)
          ? finalBounds
          : { x: b.x, y: b.y, width: b.width, height: b.height };
        petMeta.lastLiveBoundsAt = now;
        petMeta.lastHitCheckKey = '';
      }
      return true;
    } catch {
      return false;
    } finally {
      if (isMainPet && petMeta) petMeta.applyingBounds = false;
    }
  }

  function scheduleInputHeal(delayMs = 160) {
    if (process.platform !== 'win32' || destroying) return;
    if (inputHealFollowupTimer) {
      clearTimeout(inputHealFollowupTimer);
      inputHealFollowupTimer = null;
    }
    inputHealFollowupTimer = setTimeout(() => {
      inputHealFollowupTimer = null;
      if (!destroying && hasLivePetWin() && petWin.isVisible() && !isPaused()) {
        healRenderWidgetHostHwnd(petWin, { force: true });
      }
    }, Math.max(20, delayMs));
    inputHealFollowupTimer.unref?.();
  }

  function recoverStalePowerPause(reason = 'activity-recovery') {
    if (!isPowerPaused() || destroying) return false;
    isLocked = false;
    isSuspended = false;
    resyncWindowsAfterPowerResume();
    pushDisplaysToRenderers();
    syncPauseLifecycle(reason);
    return true;
  }

  function hasLivePetWin() {
    return Boolean(petWin && !petWin.isDestroyed());
  }

  function getScale() {
    return dpi?.petScale?.() || 1;
  }

  function isPowerPaused() {
    return isSuspended || isLocked;
  }

  function isPaused() {
    return !visible || isPowerPaused();
  }

  function broadcastPowerPause(paused, reason) {
    const nextPaused = Boolean(paused);
    lastBroadcastPaused = nextPaused;
    const payload = { paused: nextPaused, reason: String(reason || '') };
    if (hasLivePetWin()) {
      try { petWin.webContents.send('pet:power-pause', payload); } catch { /* ignore */ }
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
    return DEFAULT_TOPMOST_LEVEL;
  }

  function shouldAllowTopmost() {
    return Boolean(configStore.get().alwaysOnTop !== false && visible && !isPowerPaused() && !autoQuietSuppressed);
  }

  function scheduleLowerPetBehindApps(win, seq) {
    if (process.platform !== 'win32' || destroying) return;
    if (!win || win.isDestroyed() || !win.isVisible()) return;
    cancelPendingLower();
    pendingLowerHandle = lowerWindowBehindNormalApps(win, {
      onDone: () => {
        if (topmostOpSeq !== seq) {
          // Always-on-top was re-enabled while the async Win32 lower helper was in flight; re-assert topmost!
          if (!destroying && win === petWin && hasLivePetWin() && shouldAllowTopmost() && !petMeta?.dragging) {
            try { win.setAlwaysOnTop(true, topmostLevel()); } catch { /* ignore */ }
          }
        }
      }
    });
  }

  function applyAlwaysOnTop(win, enabled, { forceReassert = false, lowerBehindApps = false } = {}) {
    if (!win || win.isDestroyed()) return;
    if (win === petWin && petMeta?.dragging) {
      petMeta.pendingAlwaysOnTopSync = true;
      petMeta.pendingAlwaysOnTopOpts = {
        forceReassert: Boolean(petMeta.pendingAlwaysOnTopOpts?.forceReassert || forceReassert),
        lowerBehindApps: Boolean(petMeta.pendingAlwaysOnTopOpts?.lowerBehindApps || lowerBehindApps)
      };
    }
    if (win === petWin && petMeta?.dragging) return;
    if (win === petWin && petMeta) {
      petMeta.pendingAlwaysOnTopSync = false;
      petMeta.pendingAlwaysOnTopOpts = null;
    }
    const wantTopmost = Boolean(enabled && !autoQuietSuppressed);
    const seq = ++topmostOpSeq;
    cancelPendingLower();
    try {
      const currentlyTopmost = typeof win.isAlwaysOnTop === 'function' ? Boolean(win.isAlwaysOnTop()) : null;
      if (wantTopmost) {
        if (forceReassert && currentlyTopmost === true) {
          // Briefly cycle false -> true so Win32 executes SetWindowPos(HWND_TOPMOST) even if DWM
          // demoted the window beneath another surface while leaving WS_EX_TOPMOST stale.
          win.setAlwaysOnTop(false);
        }
        win.setAlwaysOnTop(true, topmostLevel());
      } else {
        if (currentlyTopmost !== false || forceReassert) {
          win.setAlwaysOnTop(false);
        }
        // On Windows, setAlwaysOnTop(false) uses HWND_NOTOPMOST, leaving the pet perched ABOVE
        // all normal windows. Explicitly lower it behind visible app windows (above desktop wallpaper).
        if (win === petWin && (currentlyTopmost === true || lowerBehindApps)) {
          scheduleLowerPetBehindApps(win, seq);
        }
      }
    } catch {
      // Window may be mid-teardown
    }
  }

  function flushPendingAlwaysOnTop() {
    if (!hasLivePetWin() || !petMeta || petMeta.dragging || !petMeta.pendingAlwaysOnTopSync) return;
    const opts = petMeta.pendingAlwaysOnTopOpts || {};
    petMeta.pendingAlwaysOnTopSync = false;
    petMeta.pendingAlwaysOnTopOpts = null;
    const cfg = configStore.get();
    applyAlwaysOnTop(petWin, cfg.alwaysOnTop !== false, opts);
  }

  function reconcilePetTopmostDrift(now = Date.now()) {
    if (destroying || !hasLivePetWin() || !petMeta || !petWin.isVisible()) return false;
    if (isPaused() || petMeta.dragging || petMeta.busyUi) return false;
    if (now - lastTopmostCheckAt < TOPMOST_DRIFT_CHECK_MS) return false;
    lastTopmostCheckAt = now;
    if (!shouldAllowTopmost()) return false;
    // Read-only Win32 WS_EX_TOPMOST check: ZERO SetWindowPos call unless Windows stripped topmost!
    try {
      if (typeof petWin.isAlwaysOnTop === 'function' && !petWin.isAlwaysOnTop()) {
        applyAlwaysOnTop(petWin, true);
        return true;
      }
    } catch {
      // Ignore transient query errors
    }
    return false;
  }

  let topmostTimer = null;

  function enforceTopmostAll() {
    if (!shouldAllowTopmost()) return;
    if (petMeta?.dragging) return;
    if (hasLivePetWin() && petWin.isVisible()) {
      applyAlwaysOnTop(petWin, true);
    }
  }

  function setAutoQuietSuppressed(suppressedOrState) {
    lastAutoQuietState = typeof suppressedOrState === 'object' && suppressedOrState ? suppressedOrState : null;
    const next = shouldSuppressPetTopmost(suppressedOrState, petMeta?.bounds || null);
    if (autoQuietSuppressed === next) return autoQuietSuppressed;
    autoQuietSuppressed = next;

    if (hasLivePetWin()) {
      const cfg = configStore.get();
      if (next) {
        applyAlwaysOnTop(petWin, false, { lowerBehindApps: true });
      } else {
        applyAlwaysOnTop(petWin, cfg.alwaysOnTop !== false, { forceReassert: cfg.alwaysOnTop !== false });
      }
      if (!next && petWin.isVisible()) {
        if (hasLiveDisplayGeometryChanged()) {
          pushDisplaysToRenderers();
        } else {
          reconcilePetBoundsDrift('auto-quiet-exit', { force: true });
        }
        healRenderWidgetHostHwnd(petWin, { force: true });
        scheduleInputHeal(220);
        scheduleBoundsDriftCheck(320, { force: true });
      }
    }
    return autoQuietSuppressed;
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

  let taskbarTimer = null;

  function startTaskbarWatchdog() {
    if (process.platform !== 'win32' || taskbarTimer || isPaused()) return;
    taskbarTimer = setInterval(() => {
      if (isPaused() || !hasLivePetWin()) return;
      // Never mutate Win32 taskbar/window state mid-drag or while floating UI is open (avoids spurious WM_CAPTURECHANGED)
      if (petMeta?.dragging) return;
      if (petMeta?.busyUi) return;
      try { petWin.setSkipTaskbar(true); } catch { /* ignore */ }
    }, TASKBAR_WATCHDOG_TICK_MS);
    taskbarTimer.unref?.();
  }

  function stopTaskbarWatchdog() {
    if (taskbarTimer) {
      clearInterval(taskbarTimer);
      taskbarTimer = null;
    }
  }

  function setWindowIgnore(win, ignore, { force = false } = {}) {
    if (!win || win.isDestroyed()) return;
    if (!force && petMeta && petMeta.ignoring === ignore) return;
    if (petMeta) petMeta.ignoring = ignore;
    try {
      if (ignore) {
        win.setIgnoreMouseEvents(true, { forward: true });
      } else {
        win.setIgnoreMouseEvents(false);
      }
    } catch {
      // Ignore transient errors during teardown
    }
  }

  function updatePetBounds({ winX, winY, winW, winH, bodyX, bodyY, size, allowOffscreen = false }) {
    if (!hasLivePetWin()) return;
    let rx = Math.round(winX);
    let ry = Math.round(winY);
    const rw = Math.max(64, Math.round(winW));
    const rh = Math.max(64, Math.round(winH));

    // Project onto the containing or nearest real display workArea (eliminates L-shaped multi-monitor dead zones).
    // During Focus Mode walk-into-bezel & hidden-before-peek choreography (`allowOffscreen`), permit full horizontal
    // walk-out past outer monitor bezels so Kotone genuinely walks off-edge before peeking back out.
    if (Number.isFinite(bodyX) && Number.isFinite(bodyY) && Number.isFinite(size) && size > 0) {
      const geo = getDesktopGeometry();
      const s = getScale();
      const areas = geo?.areas;
      if (Array.isArray(areas) && areas.length > 0 && s > 0) {
        const projected = allowOffscreen
          ? projectPetBoundsToDisplay(bodyX, bodyY, size, areas, { minOnscreenPx: 0, maxOffscreenRatio: 1.05 })
          : projectPetBoundsToDisplay(bodyX, bodyY, size, areas);
        if (projected.x !== bodyX) {
          rx = Math.round(winX + (projected.x - bodyX) * s);
        }
        if (projected.y !== bodyY) {
          ry = Math.round(winY + (projected.y - bodyY) * s);
        }
      }
    }

    const reqKey = `${rx},${ry},${rw},${rh}`;
    const nextTarget = { x: rx, y: ry, width: rw, height: rh };
    if (!petMeta || petMeta.lastReqKey !== reqKey || boundsDiffer(petMeta.bounds, nextTarget)) {
      applyPetContentBounds(nextTarget, { updateDesired: true });
    } else if (petMeta) {
      petMeta.desiredBounds = nextTarget;
    }
  }

  function setInteractiveFromRenderer(payload) {
    if (!payload || !hasLivePetWin() || !petMeta) return;
    if (isPowerPaused()) {
      recoverStalePowerPause('renderer-mouse-activity');
    }
    const interactive = Boolean(payload.interactive);
    const draggingHint = Boolean(payload.dragging);
    const inHitRect = Boolean(payload.inHitRect);
    const cfg = configStore.get();
    const now = Date.now();
    if (cfg.clickThrough && !petMeta.busyUi) {
      petMeta.alphaReject = null;
      setWindowIgnore(petWin, true);
      return;
    }
    if (draggingHint) {
      clearDragReleaseCheckTimer();
      petMeta.dragging = true;
      petMeta.alphaReject = null;
      petMeta.pendingAlphaReject = null;
      petMeta.inBody = true;
      petMeta.lastInteractiveAt = now;
      petMeta.lastHitCheckKey = '';
      setWindowIgnore(petWin, false, { force: true });
      if (pollIntervalMs !== ACTIVE_POLL_MS) restartCursorPoll(ACTIVE_POLL_MS);
      return;
    }
    if (petMeta.dragging) {
      petMeta.alphaReject = null;
      petMeta.pendingAlphaReject = null;
      setWindowIgnore(petWin, false);
      return;
    }
    if (interactive) {
      petMeta.alphaReject = null;
      petMeta.pendingAlphaReject = null;
      setWindowIgnore(petWin, false);
      petMeta.inBody = true;
      petMeta.lastInteractiveAt = now;
      petMeta.lastHitCheckKey = '';
      return;
    }
    // Never alpha-reject clicks while Star Ring or Quick-Chat is open inside an interactive rect
    if (petMeta.busyUi && inHitRect) {
      petMeta.alphaReject = null;
      petMeta.pendingAlphaReject = null;
      setWindowIgnore(petWin, false);
      petMeta.inBody = true;
      petMeta.lastInteractiveAt = now;
      return;
    }
    // Avoid tearing click-through back ON while cursor is actively sweeping inside petRect;
    // record a deferred alpha-reject that engages cleanly if the cursor actually pauses on transparent margin.
    if (inHitRect && petMeta.lastInteractiveAt && now - petMeta.lastInteractiveAt < OFF_BODY_RELEASE_MS) {
      try {
        const curPt = screen.getCursorScreenPoint();
        petMeta.pendingAlphaReject = { x: curPt.x, y: curPt.y, at: now };
      } catch {
        petMeta.pendingAlphaReject = null;
      }
      return;
    }
    petMeta.pendingAlphaReject = null;
    if (inHitRect) {
      try {
        const curPt = screen.getCursorScreenPoint();
        petMeta.alphaReject = { x: curPt.x, y: curPt.y, at: now };
      } catch {
        petMeta.alphaReject = null;
      }
    } else {
      petMeta.alphaReject = null;
    }
    setWindowIgnore(petWin, true);
    petMeta.inBody = false;
    petMeta.lastInteractiveAt = 0;
    petMeta.lastHitCheckKey = '';
  }

  function setHitRegions(payload) {
    if (!payload || !hasLivePetWin() || !petMeta) return;
    const rects = Array.isArray(payload) ? payload : (Array.isArray(payload.rects) ? payload.rects : []);
    const dragging = Array.isArray(payload) ? false : Boolean(payload.dragging);
    const busyUi = Array.isArray(payload) ? false : Boolean(payload.busyUi);
    const rawEdgePeekSide = Array.isArray(payload) ? null : payload.edgePeekSide;
    const edgePeekSide = rawEdgePeekSide === 'left' || rawEdgePeekSide === 'right' ? rawEdgePeekSide : null;

    const wasDragging = Boolean(petMeta.dragging);
    petMeta.hitRects = rects;
    petMeta.hitRectsVersion = (petMeta.hitRectsVersion || 0) + 1;
    petMeta.dragging = dragging;
    petMeta.busyUi = busyUi;
    petMeta.lastHitCheckKey = '';
    if (!dragging) {
      clearDragReleaseCheckTimer();
      if (wasDragging) {
        if (lastAutoQuietState) {
          setAutoQuietSuppressed(lastAutoQuietState);
        }
        flushPendingAlwaysOnTop();
      }
    }
    if (busyUi) {
      petMeta.alphaReject = null;
      petMeta.pendingAlphaReject = null;
    }
    const prevEdgePeekSide = petMeta.edgePeekSide || null;
    petMeta.edgePeekSide = edgePeekSide;
    if (!petMeta.edgePeekSide) {
      petMeta.edgeProximityNear = false;
      petMeta.edgeProximityArmed = false;
    } else if (prevEdgePeekSide !== petMeta.edgePeekSide) {
      petMeta.edgeProximityNear = false;
      petMeta.edgeProximityArmed = false;
    }
    if (dragging) {
      petMeta.alphaReject = null;
      petMeta.inBody = true;
      petMeta.lastInteractiveAt = Date.now();
      setWindowIgnore(petWin, false, { force: true });
      if (pollIntervalMs !== ACTIVE_POLL_MS) restartCursorPoll(ACTIVE_POLL_MS);
    }
  }

  function updateHitRegions(_petId, { rects = [], dragging = false, busyUi = false, edgePeekSide = null } = {}) {
    setHitRegions({ rects, dragging, busyUi, edgePeekSide });
  }

  function setPetFocusable(_petId = MAIN_PET_ID, focusable = false, { focus = false, keepFocusable } = {}) {
    if (!hasLivePetWin()) return false;
    if (petMeta) {
      if (typeof keepFocusable === 'boolean') {
        petMeta.focusLock = keepFocusable;
      } else if (!focusable) {
        petMeta.focusLock = false;
      }
    }

    const nextFocusable = Boolean(focusable) || Boolean(petMeta?.focusLock);
    const changedFocusable = !petMeta || petMeta.focusable !== nextFocusable;
    if (changedFocusable) {
      try {
        petWin.setFocusable(nextFocusable);
      } catch {
        // Ignore transient focusable errors on unsupported platforms
      }
      if (petMeta) petMeta.focusable = nextFocusable;
      if (!nextFocusable && petWin.isVisible()) {
        scheduleInputHeal(120);
        if (!shouldAllowTopmost()) {
          applyAlwaysOnTop(petWin, false, { lowerBehindApps: true });
        }
      }
    }

    if (nextFocusable && focus) {
      const now = Date.now();
      const alreadyFocused = petWin.isFocused();
      const recentlyFocused = Boolean(petMeta && (now - (petMeta.lastFocusedAt || 0) < 120));
      if (!alreadyFocused || !recentlyFocused) {
        try {
          if (!alreadyFocused) petWin.focus();
          petWin.webContents.focus();
        } catch {
          // Ignore focus errors during teardown
        }
        if (petMeta) petMeta.lastFocusedAt = now;
      }
    }
    return nextFocusable;
  }

  function requestKeyboardFocus(petId = MAIN_PET_ID) {
    return setPetFocusable(petId, true, { focus: true });
  }

  function broadcastToWindows(channel, payload, { includeSettings = true, includeChat = true, includePet = true } = {}) {
    if (includePet && hasLivePetWin()) {
      try { petWin.webContents.send(channel, payload); } catch { /* ignore */ }
    }
    if (includeChat && chatWin && !chatWin.isDestroyed()) {
      try { chatWin.webContents.send(channel, payload); } catch { /* ignore */ }
    }
    if (includeSettings && settingsWin && !settingsWin.isDestroyed()) {
      try { settingsWin.webContents.send(channel, payload); } catch { /* ignore */ }
    }
  }

  function broadcastAudioStop(exceptChannelId = null) {
    broadcastToWindows('audio:stop', { exceptChannelId: exceptChannelId ?? null });
  }

  function broadcastQuietState(quietState) {
    if (!quietState) return;
    broadcastToWindows('quiet:state', quietState);
  }

  function broadcastPresenceMode(payload) {
    if (!payload) return;
    broadcastToWindows('quiet:presence-mode', payload);
  }

  function broadcastUpdateState(updateState) {
    if (!updateState) return;
    broadcastToWindows('update:state', updateState, { includeChat: false });
  }

  function broadcastChatHistoryUpdated(payload) {
    broadcastToWindows('chat:history-updated', payload || {}, { includeSettings: false });
  }

  function sendChatStreamChunk(payload) {
    broadcastToWindows('chat:stream-chunk', payload || {}, { includeSettings: false });
  }

  function pollCursorAndHitTest() {
    if (isPaused() || !hasLivePetWin() || !petWin.isVisible() || !petMeta) return;
    const cfg = configStore.get();
    const cursor = screen.getCursorScreenPoint();
    const scale = getScale();
    const geo = getDesktopGeometry();
    const now = Date.now();
    reconcilePetTopmostDrift(now);
    const inBottomStrip =
      process.platform === 'win32' && isInBottomTaskbarStrip(cursor, geo, scale, BOTTOM_TASKBAR_STRIP_CSS_PX);

    const isDragging = Boolean(petMeta.dragging);
    let bounds = petMeta.bounds;
    const nearWindow = Boolean(
      bounds &&
      cursor.x >= bounds.x - NEAR_WINDOW_PAD_PX &&
      cursor.x < bounds.x + bounds.width + NEAR_WINDOW_PAD_PX &&
      cursor.y >= bounds.y - NEAR_WINDOW_PAD_PX &&
      cursor.y < bounds.y + bounds.height + NEAR_WINDOW_PAD_PX
    );
    const boundsStale = !petMeta.lastLiveBoundsAt || (now - petMeta.lastLiveBoundsAt >= LIVE_BOUNDS_REFRESH_MS);
    const canSkipLiveBounds =
      Boolean(bounds) &&
      !isDragging &&
      !nearWindow &&
      !boundsStale &&
      !petMeta.inBody &&
      petMeta.ignoring === true;

    const quickKey = bounds
      ? `${cursor.x},${cursor.y}|${bounds.x},${bounds.y},${bounds.width},${bounds.height}|${petMeta.hitRectsVersion || 0}|${cfg.clickThrough ? 1 : 0}|${petMeta.busyUi ? 1 : 0}|${petMeta.edgePeekSide || ''}|${inBottomStrip ? 1 : 0}|${scale}`
      : '';

    if (!(canSkipLiveBounds && quickKey && petMeta.lastHitCheckKey === quickKey)) {
      if (!canSkipLiveBounds || !bounds) {
        try {
          const liveBounds = petWin.getContentBounds();
          if (liveBounds && liveBounds.width >= 32 && liveBounds.height >= 32) {
            if (!isDragging && petMeta.desiredBounds && boundsDiffer(liveBounds, petMeta.desiredBounds)) {
              reconcilePetBoundsDrift('poll-live-bounds', { liveBoundsOverride: liveBounds });
              bounds = petMeta.bounds || liveBounds;
            } else {
              bounds = liveBounds;
              petMeta.bounds = liveBounds;
              petMeta.lastLiveBoundsAt = now;
              petMeta.driftRejectStreak = 0;
            }
          }
        } catch {
          // Fallback to cached petMeta.bounds
        }
      }

      if (bounds) {
        if (cfg.clickThrough && !petMeta.busyUi) {
          petMeta.alphaReject = null;
          setWindowIgnore(petWin, true);
          if (petMeta.inBody) {
            petMeta.inBody = false;
            try { petWin.webContents.send('pet:pointer-left'); } catch { /* ignore */ }
          }
          if (petMeta.edgeProximityNear) {
            petMeta.edgeProximityNear = false;
            try { petWin.webContents.send('pet:edge-proximity', { near: false, side: petMeta.edgePeekSide || null }); } catch { /* ignore */ }
          }
          petMeta.lastHitCheckKey = `${cursor.x},${cursor.y}|${bounds.x},${bounds.y},${bounds.width},${bounds.height}|${petMeta.hitRectsVersion || 0}|1|0|${petMeta.edgePeekSide || ''}|${inBottomStrip ? 1 : 0}|${scale}`;
        } else if (isDragging) {
          petMeta.alphaReject = null;
          setWindowIgnore(petWin, false);
          petMeta.lastHitCheckKey = '';
          if (petMeta.edgeProximityNear) {
            petMeta.edgeProximityNear = false;
            try { petWin.webContents.send('pet:edge-proximity', { near: false, side: petMeta.edgePeekSide || null }); } catch { /* ignore */ }
          }
          const dragCursorKey = `${cursor.x},${cursor.y}`;
          if (petMeta.lastDragCursorKey !== dragCursorKey) {
            petMeta.lastDragCursorKey = dragCursorKey;
            const cssX = cursor.x / scale - geo.hull.x;
            const cssY = cursor.y / scale - geo.hull.y;
            try {
              petWin.webContents.send('pet:cursor', {
                x: cssX,
                y: cssY,
                globalX: cursor.x,
                globalY: cursor.y,
                insideDisplay: true,
                dragging: true
              });
            } catch {
              // Ignore transient send errors during teardown
            }
          }
        } else {
          if (petMeta.lastDragCursorKey) petMeta.lastDragCursorKey = '';

          // Preserve a 4px click-through strip along the bottom screen edge so Windows auto-hide taskbar can always pop up
          if (inBottomStrip && !petMeta.busyUi) {
            petMeta.alphaReject = null;
            setWindowIgnore(petWin, true);
            if (petMeta.inBody) {
              petMeta.inBody = false;
              try { petWin.webContents.send('pet:pointer-left'); } catch { /* ignore */ }
            }
            petMeta.lastHitCheckKey = `${cursor.x},${cursor.y}|${bounds.x},${bounds.y},${bounds.width},${bounds.height}|${petMeta.hitRectsVersion || 0}|${cfg.clickThrough ? 1 : 0}|0|${petMeta.edgePeekSide || ''}|1|${scale}`;
          } else {
            const origin = { x: bounds.x, y: bounds.y };
            const hit = hitsInteractiveRegion(cursor, origin, petMeta.hitRects, scale);
            if (hit) {
              if (petMeta.busyUi) {
                petMeta.alphaReject = null;
                petMeta.pendingAlphaReject = null;
              }
              const par = petMeta.pendingAlphaReject;
              if (par) {
                if (Math.hypot(cursor.x - par.x, cursor.y - par.y) >= ALPHA_REJECT_MOVE_PX) {
                  petMeta.pendingAlphaReject = null;
                } else if (now - par.at >= OFF_BODY_RELEASE_MS) {
                  petMeta.alphaReject = { x: cursor.x, y: cursor.y, at: now };
                  petMeta.pendingAlphaReject = null;
                  setWindowIgnore(petWin, true);
                  petMeta.inBody = false;
                  petMeta.lastInteractiveAt = 0;
                }
              }
              const ar = petMeta.alphaReject;
              const stillOnRejectedPixel = Boolean(
                ar &&
                Math.hypot(cursor.x - ar.x, cursor.y - ar.y) < ALPHA_REJECT_MOVE_PX
              );
              if (stillOnRejectedPixel) {
                setWindowIgnore(petWin, true);
              } else if (!petMeta.pendingAlphaReject) {
                petMeta.alphaReject = null;
                setWindowIgnore(petWin, false);
                petMeta.inBody = true;
                petMeta.lastInteractiveAt = now;
              }
              petMeta.lastHitCheckKey = '';
            } else {
              petMeta.alphaReject = null;
              petMeta.pendingAlphaReject = null;
              const insideWin =
                cursor.x >= bounds.x &&
                cursor.x < bounds.x + bounds.width &&
                cursor.y >= bounds.y &&
                cursor.y < bounds.y + bounds.height;
              const staleInMargin =
                !insideWin ||
                !petMeta.lastInteractiveAt ||
                now - petMeta.lastInteractiveAt >= OFF_BODY_RELEASE_MS;
              if (staleInMargin) {
                setWindowIgnore(petWin, true);
                if (petMeta.inBody) {
                  petMeta.inBody = false;
                  try { petWin.webContents.send('pet:pointer-left'); } catch { /* ignore */ }
                }
                petMeta.lastHitCheckKey = `${cursor.x},${cursor.y}|${bounds.x},${bounds.y},${bounds.width},${bounds.height}|${petMeta.hitRectsVersion || 0}|${cfg.clickThrough ? 1 : 0}|${petMeta.busyUi ? 1 : 0}|${petMeta.edgePeekSide || ''}|${inBottomStrip ? 1 : 0}|${scale}`;
              } else {
                petMeta.lastHitCheckKey = '';
              }
            }

            if (petMeta.edgePeekSide === 'left' || petMeta.edgePeekSide === 'right') {
              // Keep edge-peek frozen while Star-Ring or Quick-Chat is open so moving the cursor
              // onto Star-Ring buttons or drawer chips never slides Kotone back into the bezel.
              if (!petMeta.busyUi) {
                const r0 = Array.isArray(petMeta.hitRects) && petMeta.hitRects.length > 0 ? petMeta.hitRects[0] : null;
                const wasNear = Boolean(petMeta.edgeProximityNear);
                const inHalo = isCursorInEdgeProximityHalo({
                  cursor,
                  bounds,
                  hitRect: r0,
                  scale,
                  wasNear
                });
                if (!petMeta.edgeProximityArmed) {
                  if (!inHalo) petMeta.edgeProximityArmed = true;
                } else if (inHalo !== wasNear) {
                  petMeta.edgeProximityNear = inHalo;
                  try {
                    petWin.webContents.send('pet:edge-proximity', { near: inHalo, side: petMeta.edgePeekSide });
                  } catch {
                    // Ignore transient send errors during teardown
                  }
                }
              }
            } else if (petMeta.edgeProximityNear) {
              petMeta.edgeProximityNear = false;
            }
          }
        }
      }
    }

    const wantFastPoll = isDragging || (nearWindow && !cfg.clickThrough);
    if (wantFastPoll && pollIntervalMs !== ACTIVE_POLL_MS) restartCursorPoll(ACTIVE_POLL_MS);
    else if (!wantFastPoll && pollIntervalMs !== IDLE_POLL_MS) restartCursorPoll(IDLE_POLL_MS);
  }

  function restartCursorPoll(ms = IDLE_POLL_MS) {
    stopCursorPoll();
    pollIntervalMs = ms;
    pollTimer = setInterval(pollCursorAndHitTest, ms);
    pollTimer.unref?.();
  }

  function startCursorPoll() {
    restartCursorPoll(petMeta?.dragging ? ACTIVE_POLL_MS : IDLE_POLL_MS);
  }

  function stopCursorPoll() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  function getMainPetConfig() {
    const cfg = configStore.get();
    return cfg.pets?.[0] || { id: MAIN_PET_ID, size: BASE_PET_SIZE, position: cfg.position || null };
  }

  function computeInitialPetPosition(petCfg = getMainPetConfig()) {
    const geo = getDesktopGeometry();
    const sz = petCfg.size || BASE_PET_SIZE;
    const primaryArea = geo.areas[geo.primaryIndex] || geo.areas[0];
    const restored = restorePetPosition(petCfg.position, sz, geo);
    if (restored) return restored;
    const def = defaultPetPosition(primaryArea, sz, 28);
    return { x: def.x, y: def.y };
  }

  function createPetWindow() {
    const cfg = configStore.get();
    const petCfg = getMainPetConfig();
    const scale = getScale();
    const geo = getDesktopGeometry();
    const sz = petCfg.size || BASE_PET_SIZE;
    const m = petWindowMargins(sz);
    const pos = computeInitialPetPosition(petCfg);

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
        sandbox: true,
        backgroundThrottling: false,
        spellcheck: false
      }
    });

    hardenWebContents(win.webContents, rendererHtmlPath);

    let firstShowFallbackTimer = null;
    const clearFirstShowFallback = () => {
      if (firstShowFallbackTimer) {
        clearTimeout(firstShowFallbackTimer);
        firstShowFallbackTimer = null;
      }
    };

    lastConfiguredAlwaysOnTop = cfg.alwaysOnTop !== false;
    applyAlwaysOnTop(win, lastConfiguredAlwaysOnTop);
    win.setVisibleOnAllWorkspaces?.(true, { visibleOnFullScreen: true });
    win.webContents.on('context-menu', (e) => e.preventDefault());
    win.webContents.on('did-finish-load', () => {
      if (!win.isDestroyed()) {
        win.webContents.setZoomFactor(getScale());
        if (isPaused()) {
          const reason = isLocked ? 'lock-screen' : isSuspended ? 'suspend' : 'hidden';
          try {
            win.webContents.send('pet:power-pause', { paused: true, reason });
          } catch { /* ignore */ }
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

    petMeta = {
      petId: MAIN_PET_ID,
      bounds: { x: winX, y: winY, width: winW, height: winH },
      desiredBounds: { x: winX, y: winY, width: winW, height: winH },
      applyingBounds: false,
      pendingAlwaysOnTopSync: false,
      pendingAlwaysOnTopOpts: null,
      lastDriftHealAt: 0,
      driftRejectStreak: 0,
      hitRects: [],
      hitRectsVersion: 0,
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
      lastLiveBoundsAt: Date.now(),
      alphaReject: null,
      pendingAlphaReject: null,
      lastDragCursorKey: '',
      lastHitCheckKey: '',
      lastReqKey: `${winX},${winY},${winW},${winH}`
    };

    win.once('ready-to-show', () => {
      clearFirstShowFallback();
      if (win.isDestroyed()) return;
      keepOffTaskbar(win);
      if (visible) win.showInactive();
    });

    win.on('show', () => {
      clearFirstShowFallback();
      keepOffTaskbar(win);
      const curCfg = configStore.get();
      const wantTop = curCfg.alwaysOnTop !== false;
      applyAlwaysOnTop(win, wantTop, { forceReassert: wantTop, lowerBehindApps: !wantTop });
      healRenderWidgetHostHwnd(win, { force: true });
      scheduleInputHeal(180);
    });

    const onExternalWindowMove = () => {
      if (destroying || petWin !== win || win.isDestroyed() || !petMeta) return;
      if (petMeta.applyingBounds || petMeta.dragging || isPaused()) return;
      scheduleBoundsDriftCheck(BOUNDS_DRIFT_DEBOUNCE_MS);
    };
    win.on('moved', onExternalWindowMove);
    win.on('resized', onExternalWindowMove);

    // Windows real-time input-health & stuck-drag watchdog via native WndProc hooks:
    //   - WM_MOUSEACTIVATE on Chrome_WidgetWin_1 while focusable:false proves Chrome_RenderWidgetHostHWND
    //     lost WS_VISIBLE -> immediately heal so subsequent clicks never get eaten by MA_NOACTIVATEANDEAT.
    //   - WM_CANCELMODE / WM_LBUTTONUP keep main & renderer drag state in sync if capture/release is lost.
    if (process.platform === 'win32' && typeof win.hookWindowMessage === 'function') {
      try {
        win.hookWindowMessage(WM_MOUSEACTIVATE, () => {
          if (destroying || petWin !== win || win.isDestroyed()) return;
          setImmediate(() => {
            if (destroying || petWin !== win || win.isDestroyed()) return;
            if (isPowerPaused()) {
              recoverStalePowerPause('mouse-activate-recovery');
            }
            if (!petMeta?.focusable && !petMeta?.dragging) {
              healRenderWidgetHostHwnd(win);
            }
          });
        });
        win.hookWindowMessage(WM_CANCELMODE, () => {
          if (destroying || petWin !== win || win.isDestroyed() || !petMeta?.dragging) return;
          clearDragReleaseCheckTimer();
          petMeta.dragging = false;
          petMeta.lastDragCursorKey = '';
          petMeta.lastHitCheckKey = '';
          flushPendingAlwaysOnTop();
          try {
            win.webContents.send('pet:command', {
              type: 'force-end-drag',
              petId: MAIN_PET_ID,
              reason: 'wm-cancelmode'
            });
          } catch { /* ignore */ }
        });
        win.hookWindowMessage(WM_LBUTTONUP, () => {
          if (destroying || petWin !== win || win.isDestroyed() || !petMeta?.dragging) return;
          clearDragReleaseCheckTimer();
          dragReleaseCheckTimer = setTimeout(() => {
            dragReleaseCheckTimer = null;
            if (destroying || petWin !== win || win.isDestroyed() || !petMeta?.dragging) return;
            petMeta.dragging = false;
            petMeta.lastDragCursorKey = '';
            petMeta.lastHitCheckKey = '';
            flushPendingAlwaysOnTop();
            try {
              win.webContents.send('pet:command', {
                type: 'force-end-drag',
                petId: MAIN_PET_ID,
                reason: 'wm-lbuttonup-sync'
              });
            } catch { /* ignore */ }
          }, DRAG_RELEASE_SYNC_MS);
          dragReleaseCheckTimer.unref?.();
        });
      } catch {
        // Ignore hook failures on unsupported builds
      }
    }

    win.on('blur', () => {
      if (petMeta?.focusLock) return;
      if (petMeta?.focusable) {
        petMeta.focusable = false;
        try { win.setFocusable(false); } catch { /* ignore */ }
        if (win.isVisible()) {
          scheduleInputHeal(120);
          if (!shouldAllowTopmost()) {
            applyAlwaysOnTop(win, false, { lowerBehindApps: true });
          }
        }
      }
    });

    win.on('closed', () => {
      clearFirstShowFallback();
      if (petWin === win) {
        petWin = null;
        petMeta = null;
      }
    });

    win.loadFile(rendererHtmlPath, { query: { pet: MAIN_PET_ID } });
    petWin = win;
    return win;
  }

  function ensurePetWindow() {
    if (hasLivePetWin()) return petWin;
    return createPetWindow();
  }

  function rescaleAuxWindow(win, logicalSpec, prevScale, nextScale) {
    if (!win || win.isDestroyed() || !Number.isFinite(nextScale) || nextScale <= 0) return;
    try {
      win.webContents.setZoomFactor(nextScale);
      if (logicalSpec.minWidth && logicalSpec.minHeight) {
        win.setMinimumSize(
          Math.round(logicalSpec.minWidth * nextScale),
          Math.round(logicalSpec.minHeight * nextScale)
        );
      }
      if (prevScale > 0 && Math.abs(nextScale - prevScale) > 1e-4) {
        const ratio = nextScale / prevScale;
        const b = win.getBounds();
        const nextW = Math.max(
          Math.round((logicalSpec.minWidth || logicalSpec.width) * nextScale),
          Math.round(b.width * ratio)
        );
        const nextH = Math.max(
          Math.round((logicalSpec.minHeight || logicalSpec.height) * nextScale),
          Math.round(b.height * ratio)
        );
        const cx = b.x + b.width / 2;
        const cy = b.y + b.height / 2;
        win.setBounds(
          {
            x: Math.round(cx - nextW / 2),
            y: Math.round(cy - nextH / 2),
            width: nextW,
            height: nextH
          },
          false
        );
      }
    } catch {
      // Ignore transient resize errors
    }
  }

  function pushDisplaysToRenderers() {
    const geo = refreshDesktopGeometry();
    const scale = getScale();
    const prevScale = lastAppliedScale || scale;
    lastAppliedScale = scale;

    if (hasLivePetWin()) {
      if (petMeta) {
        petMeta.lastReqKey = '';
        petMeta.lastHitCheckKey = '';
      }
      try { petWin.webContents.setZoomFactor(scale); } catch { /* ignore */ }
      try { petWin.webContents.send('pet:desktop-geometry', geo); } catch { /* ignore */ }
      keepOffTaskbar(petWin);
      if (petWin.isVisible()) {
        const curCfg = configStore.get();
        if (curCfg.alwaysOnTop !== false && !autoQuietSuppressed) {
          applyAlwaysOnTop(petWin, true, { forceReassert: true });
        }
        scheduleInputHeal(180);
        scheduleBoundsDriftCheck(650, { force: true });
      }
    }

    rescaleAuxWindow(chatWin, CHAT_LOGICAL, prevScale, scale);
    rescaleAuxWindow(settingsWin, SETTINGS_LOGICAL, prevScale, scale);
    return geo;
  }

  function scheduleScaleVerify(delayMs = SCALE_VERIFY_EVENT_DELAY_MS) {
    if (!dpi || typeof dpi.probeAsync !== 'function') return;
    if (!dpi.forcedScale && !dpi.needsProbeRetry) return;
    clearTimeout(scaleVerifyTimer);
    scaleVerifyTimer = setTimeout(async () => {
      scaleVerifyTimer = null;
      if (scaleVerifyInFlight || destroying) return;
      scaleVerifyInFlight = true;
      try {
        const real = await dpi.probeAsync();
        if (real > 0 && Math.abs(real - (dpi.primaryScale || 0)) > 1e-6) {
          dpi.setPrimaryScale(real);
          if (dpi.forcedScale > 0) {
            pushDisplaysToRenderers();
          }
        }
      } catch {
        // Ignore transient probe errors
      } finally {
        scaleVerifyInFlight = false;
      }
    }, delayMs);
    scaleVerifyTimer.unref?.();
  }

  function syncPauseLifecycle(reason) {
    const paused = isPaused();
    if (paused) {
      stopCursorPoll();
      stopTaskbarWatchdog();
      if (!lastBroadcastPaused) {
        broadcastPowerPause(true, reason);
      }
    } else {
      startTaskbarWatchdog();
      startCursorPoll();
      if (lastBroadcastPaused) {
        broadcastPowerPause(false, reason);
      }
    }
  }

  const onDisplayChange = () => {
    clearTimeout(displayDebounce);
    displayDebounce = setTimeout(() => {
      pushDisplaysToRenderers();
      scheduleScaleVerify(SCALE_VERIFY_EVENT_DELAY_MS);
    }, 220);
    displayDebounce.unref?.();
  };

  const onPowerSuspend = () => {
    isSuspended = true;
    syncPauseLifecycle('suspend');
  };

  const onPowerLock = () => {
    isLocked = true;
    syncPauseLifecycle('lock-screen');
  };

  function resyncWindowsAfterPowerResume() {
    const cfg = configStore.get();
    refreshDesktopGeometry();
    if (!hasLivePetWin()) return;
    if (petMeta) {
      petMeta.dragging = false;
      petMeta.alphaReject = null;
      petMeta.pendingAlphaReject = null;
      petMeta.lastLiveBoundsAt = 0;
      petMeta.lastReqKey = '';
      petMeta.lastDragCursorKey = '';
      petMeta.lastHitCheckKey = '';
    }
    keepOffTaskbar(petWin);
    const wantTopResume = cfg.alwaysOnTop !== false;
    applyAlwaysOnTop(petWin, wantTopResume, { forceReassert: wantTopResume });
    const shouldIgnore = cfg.clickThrough ? true : Boolean(petMeta?.ignoring ?? true);
    setWindowIgnore(petWin, shouldIgnore, { force: true });
    if (shouldIgnore) {
      try { petWin.webContents.send('pet:pointer-left'); } catch { /* ignore */ }
    }
    if (petWin.isVisible()) {
      healRenderWidgetHostHwnd(petWin, { force: true });
      scheduleInputHeal(260);
    }
  }

  const onPowerResume = () => {
    isSuspended = false;
    resyncWindowsAfterPowerResume();
    pushDisplaysToRenderers();
    scheduleScaleVerify(SCALE_VERIFY_EVENT_DELAY_MS);
    syncPauseLifecycle('resume');
  };

  const onPowerUnlock = () => {
    isLocked = false;
    isSuspended = false;
    resyncWindowsAfterPowerResume();
    pushDisplaysToRenderers();
    scheduleScaleVerify(SCALE_VERIFY_EVENT_DELAY_MS);
    syncPauseLifecycle('unlock-screen');
  };

  function create() {
    lastAppliedScale = getScale();
    refreshDesktopGeometry();
    ensurePetWindow();
    topmostWatchdog.start();
    startTaskbarWatchdog();
    startCursorPoll();
    scheduleScaleVerify(SCALE_VERIFY_BOOT_DELAY_MS);

    screen.on('display-metrics-changed', onDisplayChange);
    screen.on('display-removed', onDisplayChange);
    screen.on('display-added', onDisplayChange);
    powerMonitor.on('suspend', onPowerSuspend);
    powerMonitor.on('lock-screen', onPowerLock);
    powerMonitor.on('resume', onPowerResume);
    powerMonitor.on('unlock-screen', onPowerUnlock);
    return petWin;
  }

  function handleChatReady() {
    chatReady = true;
    if (!chatWin || chatWin.isDestroyed()) return;
    if (pendingAttachImage) {
      const payload = pendingAttachImage;
      pendingAttachImage = null;
      chatWin.webContents.send('chat:attach-image', payload);
    }
  }

  function openChatWindow(_petId = MAIN_PET_ID, initialImageDataUrl = null) {
    if (chatWin && !chatWin.isDestroyed()) {
      if (chatWin.isMinimized()) chatWin.restore();
      chatWin.show();
      chatWin.focus();
      if (chatReady) {
        chatWin.webContents.send('chat:attach-image', {
          petId: MAIN_PET_ID,
          imageDataUrl: initialImageDataUrl || null
        });
      } else if (initialImageDataUrl) {
        pendingAttachImage = { petId: MAIN_PET_ID, imageDataUrl: initialImageDataUrl };
      }
      return chatWin;
    }

    const scale = getScale();
    chatReady = false;
    pendingAttachImage = initialImageDataUrl ? { petId: MAIN_PET_ID, imageDataUrl: initialImageDataUrl } : null;

    const appIcon = resolveWindowIcon();
    chatWin = new BrowserWindow({
      width: Math.round(CHAT_LOGICAL.width * scale),
      height: Math.round(CHAT_LOGICAL.height * scale),
      minWidth: Math.round(CHAT_LOGICAL.minWidth * scale),
      minHeight: Math.round(CHAT_LOGICAL.minHeight * scale),
      ...(appIcon ? { icon: appIcon } : {}),
      title: '和ことね聊天',
      autoHideMenuBar: true,
      backgroundColor: '#FFFDF5',
      webPreferences: {
        preload: preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true
      }
    });
    const targetWin = chatWin;
    hardenWebContents(targetWin.webContents, chatHtmlPath);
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
      }
    });
    targetWin.loadFile(chatHtmlPath, { query: { pet: MAIN_PET_ID } });
    return targetWin;
  }

  function openSettingsWindow(tabName = null) {
    const tab = typeof tabName === 'string' && tabName.trim() ? tabName.trim() : '';
    if (settingsWin && !settingsWin.isDestroyed()) {
      if (settingsWin.isMinimized()) settingsWin.restore();
      settingsWin.show();
      settingsWin.focus();
      if (tab) {
        try { settingsWin.webContents.send('settings:select-tab', { tab }); } catch { /* ignore */ }
      }
      return settingsWin;
    }
    const scale = getScale();
    const appIcon = resolveWindowIcon();
    settingsWin = new BrowserWindow({
      width: Math.round(SETTINGS_LOGICAL.width * scale),
      height: Math.round(SETTINGS_LOGICAL.height * scale),
      minWidth: Math.round(SETTINGS_LOGICAL.minWidth * scale),
      minHeight: Math.round(SETTINGS_LOGICAL.minHeight * scale),
      ...(appIcon ? { icon: appIcon } : {}),
      title: 'ことね桌宠设置',
      autoHideMenuBar: true,
      backgroundColor: '#FFFDF7',
      webPreferences: {
        preload: preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true
      }
    });
    const targetWin = settingsWin;
    hardenWebContents(targetWin.webContents, settingsHtmlPath);
    targetWin.webContents.on('did-finish-load', () => {
      if (!targetWin.isDestroyed()) {
        targetWin.webContents.setZoomFactor(getScale());
      }
    });
    targetWin.on('closed', () => {
      if (settingsWin === targetWin) {
        settingsWin = null;
        if (!destroying) {
          try { onSettingsClosed?.(); } catch { /* ignore */ }
        }
      }
    });
    targetWin.loadFile(settingsHtmlPath, tab ? { query: { tab } } : undefined);
    return targetWin;
  }

  function isAnyAppWindowFocused() {
    return Boolean(
      (chatWin && !chatWin.isDestroyed() && chatWin.isFocused()) ||
      (settingsWin && !settingsWin.isDestroyed() && settingsWin.isFocused())
    );
  }

  function focusFromNotification({ petId = MAIN_PET_ID, preferChat = false } = {}) {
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
    // Never steal OS keyboard focus into the transparent pet window on notification click
    if (hasLivePetWin()) {
      keepOffTaskbar(petWin);
      if (!petWin.isVisible()) petWin.showInactive();
      enforceTopmostAll();
      if (shouldAllowTopmost()) {
        try { petWin.moveTop?.(); } catch { /* ignore */ }
      }
      healRenderWidgetHostHwnd(petWin, { force: true });
    }
  }

  function sendCommand(cmd) {
    if (!cmd || !hasLivePetWin()) return;
    try { petWin.webContents.send('pet:command', cmd); } catch { /* ignore */ }
  }

  function sendBubbleAudio(_petId, payload) {
    if (!payload || !hasLivePetWin()) return;
    try { petWin.webContents.send('pet:bubble-audio', payload); } catch { /* ignore */ }
  }

  function sendConfig(cfg) {
    ensurePetWindow();
    if (hasLivePetWin()) {
      const nextAlwaysOnTop = cfg.alwaysOnTop !== false;
      const alwaysOnTopChanged = lastConfiguredAlwaysOnTop !== null && lastConfiguredAlwaysOnTop !== nextAlwaysOnTop;
      lastConfiguredAlwaysOnTop = nextAlwaysOnTop;
      if (alwaysOnTopChanged) {
        applyAlwaysOnTop(petWin, nextAlwaysOnTop, {
          forceReassert: nextAlwaysOnTop,
          lowerBehindApps: !nextAlwaysOnTop
        });
      } else {
        const wantTop = Boolean(nextAlwaysOnTop && !autoQuietSuppressed);
        const curTop = typeof petWin.isAlwaysOnTop === 'function' ? Boolean(petWin.isAlwaysOnTop()) : null;
        if (curTop === null || curTop !== wantTop) {
          applyAlwaysOnTop(petWin, nextAlwaysOnTop, { lowerBehindApps: !wantTop });
        }
      }
      if (cfg.clickThrough) setWindowIgnore(petWin, true);
      if (petMeta) petMeta.lastHitCheckKey = '';
      try { petWin.webContents.send('pet:config', cfg); } catch { /* ignore */ }
    }
    if (chatWin && !chatWin.isDestroyed()) {
      try { chatWin.webContents.send('pet:config', cfg); } catch { /* ignore */ }
    }
    if (settingsWin && !settingsWin.isDestroyed()) {
      try { settingsWin.webContents.send('pet:config', cfg); } catch { /* ignore */ }
    }
  }

  function toggleVisibility() {
    visible = !visible;
    if (!visible) {
      if (hasLivePetWin()) {
        if (petMeta) {
          petMeta.focusLock = false;
          if (petMeta.focusable) {
            petMeta.focusable = false;
            try { petWin.setFocusable(false); } catch { /* ignore */ }
          }
        }
        petWin.hide();
      }
      syncPauseLifecycle('hidden');
      return false;
    }
    if (hasLivePetWin()) {
      keepOffTaskbar(petWin);
      petWin.showInactive();
      const curCfg = configStore.get();
      const wantTopShow = curCfg.alwaysOnTop !== false;
      applyAlwaysOnTop(petWin, wantTopShow, { forceReassert: wantTopShow, lowerBehindApps: !wantTopShow });
      healRenderWidgetHostHwnd(petWin, { force: true });
      scheduleInputHeal(180);
    }
    syncPauseLifecycle('shown');
    return true;
  }

  function setVisible(nextVisible) {
    const want = Boolean(nextVisible);
    if (visible === want) return visible;
    return toggleVisibility();
  }

  function isVisible() {
    return visible && hasLivePetWin() && petWin.isVisible();
  }

  function popupContextMenu() {
    if (!hasLivePetWin()) return;
    const template = buildPetMenuTemplate({
      config: configStore.get(),
      runtime: getRuntimeState(),
      quietState: getQuietState?.() || null,
      updateState: getUpdateState?.() || null,
      activeSkin: getSkin?.(MAIN_PET_ID),
      petId: MAIN_PET_ID,
      visible: isVisible(),
      fromContextMenu: true,
      handlers: menuHandlers
    });
    const menu = Menu.buildFromTemplate(template);
    menu.once('menu-will-close', () => {
      const t = setTimeout(() => {
        if (!hasLivePetWin()) return;
        const cfg = configStore.get();
        if (petMeta) {
          petMeta.alphaReject = null;
          petMeta.pendingAlphaReject = null;
          petMeta.lastHitCheckKey = '';
        }
        keepOffTaskbar(petWin);
        if (cfg.alwaysOnTop !== false && !autoQuietSuppressed) {
          applyAlwaysOnTop(petWin, true);
        } else if (typeof petWin.isAlwaysOnTop === 'function' && petWin.isAlwaysOnTop()) {
          applyAlwaysOnTop(petWin, false, { lowerBehindApps: true });
        }
        const shouldIgnore = cfg.clickThrough ? true : Boolean(petMeta?.ignoring ?? false);
        setWindowIgnore(petWin, shouldIgnore, { force: true });
        if (shouldIgnore) {
          try { petWin.webContents.send('pet:pointer-left'); } catch { /* ignore */ }
        }
        if (petWin.isVisible()) {
          healRenderWidgetHostHwnd(petWin, { force: true });
        }
      }, 30);
      t.unref?.();
    });
    menu.popup({ window: petWin });
  }

  function serializePetPosition(x, y, petSize) {
    return serializePetPositionForGeo(x, y, petSize, getDesktopGeometry());
  }

  function resetPosition(petSize) {
    const geo = refreshDesktopGeometry();
    const primaryArea = geo.areas[geo.primaryIndex] || geo.areas[0];
    const sz = petSize || getMainPetConfig().size || BASE_PET_SIZE;
    const pos = defaultPetPosition(primaryArea, sz);
    const savedPos = serializePetPositionForGeo(pos.x, pos.y, sz, geo);
    configStore.updatePet(MAIN_PET_ID, { position: savedPos });
    sendCommand({ type: 'set-position', petId: MAIN_PET_ID, x: pos.x, y: pos.y });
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

  function getInitialPositionForPet() {
    return computeInitialPetPosition(getMainPetConfig());
  }

  function destroy() {
    destroying = true;
    clearTimeout(displayDebounce);
    clearTimeout(scaleVerifyTimer);
    clearTimeout(inputHealFollowupTimer);
    inputHealFollowupTimer = null;
    clearBoundsDriftTimer();
    clearDragReleaseCheckTimer();
    cancelPendingLower();
    topmostWatchdog.stop();
    stopTaskbarWatchdog();
    stopCursorPoll();
    screen.removeListener('display-metrics-changed', onDisplayChange);
    screen.removeListener('display-removed', onDisplayChange);
    screen.removeListener('display-added', onDisplayChange);
    powerMonitor.removeListener('suspend', onPowerSuspend);
    powerMonitor.removeListener('lock-screen', onPowerLock);
    powerMonitor.removeListener('resume', onPowerResume);
    powerMonitor.removeListener('unlock-screen', onPowerUnlock);
    if (chatWin && !chatWin.isDestroyed()) chatWin.destroy();
    if (settingsWin && !settingsWin.isDestroyed()) settingsWin.destroy();
    if (hasLivePetWin()) petWin.destroy();
    petWin = null;
    petMeta = null;
  }

  return {
    create,
    syncPetWindows: ensurePetWindow,
    openChatWindow,
    handleChatReady,
    openSettingsWindow,
    isAnyAppWindowFocused,
    focusFromNotification,
    getWindow: () => (hasLivePetWin() ? petWin : null),
    getPetCount: () => (hasLivePetWin() ? 1 : 0),
    getDesktopGeometry,
    getInitialPosition: () => getInitialPositionForPet(),
    serializePetPosition,
    getActiveDisplayInfo,
    updatePetBounds,
    setInteractiveFromRenderer,
    setHitRegions,
    updateHitRegions,
    setPetFocusable,
    requestKeyboardFocus,
    broadcastAudioStop,
    broadcastQuietState,
    broadcastPresenceMode,
    broadcastUpdateState,
    broadcastChatHistoryUpdated,
    sendChatStreamChunk,
    setAutoQuietSuppressed,
    isAutoQuietSuppressed: () => autoQuietSuppressed,
    sendCommand,
    sendBubbleAudio,
    sendConfig,
    toggleVisibility,
    setVisible,
    isVisible,
    isPaused,
    popupContextMenu,
    resetPosition,
    destroy
  };
}
