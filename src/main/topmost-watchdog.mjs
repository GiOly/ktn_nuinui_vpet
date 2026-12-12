/**
 * Windows/Desktop topmost & taskbar watchdogs (exact dsh-pet behavior with fullscreen/lock respect).
 * - Topmost watchdog defaults OFF (TOPMOST_WATCHDOG_ENABLED = false) because periodic
 *   SetWindowPos(HWND_TOPMOST) interrupts fullscreen games, videos, and screenshot tools.
 *   Default always-on-top level uses `'floating'` (avoiding Windows `'screen-saver'` Z-band
 *   conflicts with Start Menu, UAC, auto-hide taskbar, and fullscreen exclusive apps).
 *   Enable explicitly via KTN_TOPMOST_WATCHDOG=1 if needed; enforce() still runs on show/display change
 *   and respects hidden / locked / suspended / auto-quiet suppression states.
 * - Taskbar watchdog defaults ON on Windows (3s interval) because Explorer restarts, resume/unlock,
 *   or display topology changes can resurrect Electron's taskbar button; setSkipTaskbar(true) is
 *   idempotent with zero visual or focus side effects.
 */

export const TOPMOST_WATCHDOG_ENABLED = process.env.KTN_TOPMOST_WATCHDOG === '1';
export const DEFAULT_TOPMOST_LEVEL = 'floating';
export const TASKBAR_WATCHDOG_TICK_MS = 3000;

export function keepOffTaskbar(win) {
  if (!win || win.isDestroyed()) return;
  try {
    win.setSkipTaskbar(true);
    const t = setTimeout(() => {
      if (win && !win.isDestroyed()) {
        try { win.setSkipTaskbar(true); } catch { /* ignore */ }
      }
    }, 0);
    t.unref?.();
  } catch {
    // Window may be mid-teardown.
  }
}

export function createTopmostWatchdog(
  getWindow,
  isEnabled,
  intervalMs = 5000,
  enabled = TOPMOST_WATCHDOG_ENABLED,
  options = {}
) {
  let timer = null;
  const shouldSuppress = typeof options?.shouldSuppress === 'function' ? options.shouldSuppress : null;
  const level = typeof options?.level === 'string' && options.level ? options.level : DEFAULT_TOPMOST_LEVEL;

  function enforce() {
    const win = getWindow();
    if (!win || win.isDestroyed() || !win.isVisible()) return;
    if (!isEnabled()) return;
    if (shouldSuppress?.()) return;
    try {
      win.setAlwaysOnTop(true, level);
    } catch {
      // Window may be mid-teardown.
    }
  }

  function start() {
    stop();
    if (!enabled) return;
    timer = setInterval(enforce, intervalMs);
    timer.unref?.();
  }

  function stop() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  return { start, stop, enforce };
}

export function createTaskbarWatchdog(getWindow, intervalMs = TASKBAR_WATCHDOG_TICK_MS, options = {}) {
  let timer = null;
  const shouldPause = typeof options?.shouldPause === 'function' ? options.shouldPause : null;

  function enforce() {
    if (process.platform !== 'win32') return;
    if (shouldPause?.()) return;
    const win = getWindow();
    if (!win || win.isDestroyed()) return;
    try {
      win.setSkipTaskbar(true);
    } catch {
      // Window may be mid-teardown.
    }
  }

  function start() {
    stop();
    if (process.platform !== 'win32') return;
    timer = setInterval(enforce, intervalMs);
    timer.unref?.();
  }

  function stop() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  return { start, stop, enforce };
}
