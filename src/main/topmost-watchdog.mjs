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

import { spawn } from 'node:child_process';

export const TOPMOST_WATCHDOG_ENABLED = process.env.KTN_TOPMOST_WATCHDOG === '1';
export const DEFAULT_TOPMOST_LEVEL = 'floating';
export const TASKBAR_WATCHDOG_TICK_MS = 3000;

/**
 * Decides whether an auto-quiet state should temporarily yield the pet window's
 * always-on-top Z-order.
 * - Normal windowed blacklisted apps (e.g. windowed PowerPoint / OBS / Zoom) mute
 *   audio & whispers without silently breaking `alwaysOnTop`.
 * - Fullscreen videos / games / presentation sessions suppress `alwaysOnTop`, and
 *   when `autoMonitorRect` + `petBounds` are known on multi-monitor setups, only
 *   suppress if the fullscreen window is actually on the pet's display.
 */
export function shouldSuppressPetTopmost(quietStateOrFlag, petBounds = null) {
  if (typeof quietStateOrFlag === 'boolean') return quietStateOrFlag;
  if (!quietStateOrFlag || typeof quietStateOrFlag !== 'object') return false;
  if (!quietStateOrFlag.autoActive) return false;
  const reason = String(quietStateOrFlag.autoReason || '').trim().toLowerCase();
  if (reason.startsWith('app:')) return false;

  const mon = quietStateOrFlag.autoMonitorRect;
  if (
    mon &&
    Number(mon.width) > 0 &&
    Number(mon.height) > 0 &&
    petBounds &&
    Number(petBounds.width) > 0 &&
    Number(petBounds.height) > 0 &&
    reason !== 'fullscreen-d3d' &&
    reason !== 'presentation'
  ) {
    const cx = Number(petBounds.x) + Number(petBounds.width) / 2;
    const cy = Number(petBounds.y) + Number(petBounds.height) / 2;
    const onSameMonitor =
      cx >= Number(mon.x) &&
      cx < Number(mon.x) + Number(mon.width) &&
      cy >= Number(mon.y) &&
      cy < Number(mon.y) + Number(mon.height);
    if (!onSameMonitor) return false;
  }
  return true;
}

function readNativeHwndString(win) {
  if (!win || typeof win.getNativeWindowHandle !== 'function') return null;
  try {
    const buf = win.getNativeWindowHandle();
    if (!Buffer.isBuffer(buf) || buf.length < 4) return null;
    const val = buf.length >= 8 ? buf.readBigUInt64LE(0) : BigInt(buf.readUInt32LE(0));
    if (val <= 0n) return null;
    return val.toString();
  } catch {
    return null;
  }
}

function buildLowerBehindNormalAppsPs(hwndStr) {
  return `
Add-Type -TypeDefinition @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class KtnZOrderHelper {
  [StructLayout(LayoutKind.Sequential)]
  public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr hWnd, int nIndex);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, StringBuilder sb, int max);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr FindWindowEx(IntPtr parent, IntPtr childAfter, string cls, string win);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out int pvAttribute, int cbAttribute);
  public static bool IsCloaked(IntPtr h) {
    int c = 0;
    return DwmGetWindowAttribute(h, 14, out c, 4) == 0 && c != 0;
  }
  public static bool Lower(long targetVal) {
    IntPtr target = new IntPtr(targetVal);
    // Abort safely if target became WS_EX_TOPMOST again before this async helper ran
    int targetEx = GetWindowLong(target, -20);
    if ((targetEx & 0x00000008) != 0) return false;
    IntPtr lastNormal = IntPtr.Zero;
    EnumWindows((h, lp) => {
      if (h == target) return true;
      if (!IsWindowVisible(h) || IsIconic(h) || IsCloaked(h)) return true;
      int ex = GetWindowLong(h, -20);
      if ((ex & 0x00000008) != 0) return true; // skip WS_EX_TOPMOST
      var cls = new StringBuilder(64);
      GetClassName(h, cls, 64);
      string c = cls.ToString();
      if (c == "Progman") return false;
      if (c == "WorkerW" && FindWindowEx(h, IntPtr.Zero, "SHELLDLL_DefView", null) != IntPtr.Zero) return false;
      if ((ex & 0x00000080) != 0) return true; // skip WS_EX_TOOLWINDOW
      if (c == "Shell_TrayWnd" || c == "Shell_SecondaryTrayWnd") return true;
      RECT r;
      if (!GetWindowRect(h, out r)) return true;
      if ((r.Right - r.Left) < 40 || (r.Bottom - r.Top) < 40) return true;
      lastNormal = h;
      return true;
    }, IntPtr.Zero);
    if (lastNormal != IntPtr.Zero) {
      // SWP_NOSIZE (0x0001) | SWP_NOMOVE (0x0002) | SWP_NOACTIVATE (0x0010)
      return SetWindowPos(target, lastNormal, 0, 0, 0, 0, 0x0013);
    }
    return false;
  }
}
"@ -ErrorAction SilentlyContinue
[void][KtnZOrderHelper]::Lower(${hwndStr})
`;
}

/**
 * On Windows, `BrowserWindow.setAlwaysOnTop(false)` calls `SetWindowPos(..., HWND_NOTOPMOST)`,
 * which strips `WS_EX_TOPMOST` yet leaves the window perched at the VERY TOP of all non-topmost
 * windows (so a `focusable: false` desktop pet continues floating & dragging above Chrome/VSCode).
 * This async Win32 helper lowers `win` strictly behind visible normal application windows while
 * keeping it strictly above the desktop wallpaper (`Progman` / `SHELLDLL_DefView`), and aborts
 * safely if `WS_EX_TOPMOST` has already been re-enabled.
 */
export function lowerWindowBehindNormalApps(win, { onDone } = {}) {
  if (process.platform !== 'win32' || !win || win.isDestroyed?.()) {
    try { onDone?.(false); } catch { /* ignore */ }
    return { cancel: () => {} };
  }
  const hwndStr = readNativeHwndString(win);
  if (!hwndStr) {
    try { onDone?.(false); } catch { /* ignore */ }
    return { cancel: () => {} };
  }
  let cancelled = false;
  let settled = false;
  let proc = null;
  let killTimer = null;
  const finish = (ok) => {
    if (settled) return;
    settled = true;
    if (killTimer) {
      clearTimeout(killTimer);
      killTimer = null;
    }
    try { onDone?.(Boolean(ok && !cancelled)); } catch { /* ignore */ }
  };
  try {
    const encoded = Buffer.from(buildLowerBehindNormalAppsPs(hwndStr), 'utf16le').toString('base64');
    proc = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded],
      { windowsHide: true, stdio: 'ignore' }
    );
    killTimer = setTimeout(() => {
      try { proc?.kill(); } catch { /* ignore */ }
      finish(false);
    }, 3000);
    killTimer.unref?.();
    proc.once('error', () => finish(false));
    proc.once('exit', (code) => finish(code === 0));
  } catch {
    finish(false);
  }
  return {
    cancel() {
      cancelled = true;
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = null;
      }
      if (proc && proc.exitCode === null && !proc.killed) {
        try { proc.kill(); } catch { /* ignore */ }
      }
      finish(false);
    }
  };
}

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
