/**
 * Process-wide Quiet Mode (Do Not Disturb), 2-state Presence Mode (`active` / `quiet`),
 * low-overhead Windows environment sensing (`SHQueryUserNotificationState` + foreground fullscreen
 * + configurable process blacklist with 3s gentle recovery), and persistent deferred queue
 * (`quiet-deferred.json`) with delivery-acknowledgement semantics.
 *
 * Pure Node module (Electron-free) so it stays directly unit-testable with injectable clock & envProbe.
 */

import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const MAX_DEFERRED_ITEMS = 20;
const MAX_PREVIEW_ITEMS = 4;
const MAX_ITEM_TEXT_LEN = 56;
const MAX_TIMEOUT_MS = 2_147_483_647;
const DEFAULT_ENV_POLL_MS = 4_000;
export const DEFAULT_AUTO_RECOVER_DELAY_MS = 3_000;

export const PRESENCE_MODES = Object.freeze(['active', 'quiet']);

export const DEFAULT_BLACKLIST_APPS = Object.freeze([
  'Zoom',
  'Teams',
  'TencentMeeting',
  'wemeetapp',
  'obs64',
  'POWERPNT'
]);

/**
 * Static Japanese voice line for quiet-mode summary so offline bundled `voice-pack`
 * hits with 0ms latency regardless of deferred item count (no dynamic number splicing,
 * no `おやすみモード` sleep terminology confusion, and natural Kotone cadence).
 */
export const QUIET_REPORT_VOICE_JA =
  'プロデューサー、お疲れ様でーす♪ 静かにしてた間のメモ、ちゃーんと取っておきましたよぉ！';

export const QUIET_ACTION_DURATIONS = Object.freeze({
  'quiet-off': 0,
  'quiet-15m': 15 * 60_000,
  'quiet-30m': 30 * 60_000,
  'quiet-60m': 60 * 60_000,
  'quiet-on': Infinity
});

const SHELL_PROCESS_EXCLUSIONS = new Set([
  'explorer',
  'searchhost',
  'shellexperiencehost',
  'startmenuexperiencehost',
  'shellhost',
  'lockapp',
  'applicationframehost',
  'textinputhost',
  'pickerhost',
  'widgets',
  'widgetservice',
  'crossdeviceresume',
  'screenclippinghost',
  'snippingtool',
  'nvidia overlay',
  'nvidia share',
  'nvcontainer',
  'gamebar',
  'gamebarftserver',
  'pixpin',
  'snipaste',
  'dwm',
  'idle',
  'system'
]);

const SELF_PROCESS_EXCLUSIONS = new Set([
  'ktn-pet',
  'electron'
]);

// Single persistent hidden PowerShell probe script (compiled once at startup -> near-zero steady-state CPU,
// zero repeated child-process spawning). Emits one compact JSON line per stdin newline trigger.
const WIN_ENV_PROBE_PS = `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

public static class KtnEnvNative {
  [StructLayout(LayoutKind.Sequential)]
  public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }

  [StructLayout(LayoutKind.Sequential)]
  public struct MONITORINFO {
    public int cbSize;
    public RECT rcMonitor;
    public RECT rcWork;
    public uint dwFlags;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct SYSTEM_POWER_STATUS {
    public byte ACLineStatus;
    public byte BatteryFlag;
    public byte BatteryLifePercent;
    public byte SystemStatusFlag;
    public int BatteryLifeTime;
    public int BatteryFullLifeTime;
  }

  [DllImport("kernel32.dll")]
  public static extern bool GetSystemPowerStatus(out SYSTEM_POWER_STATUS lpSystemPowerStatus);

  [DllImport("shell32.dll")]
  public static extern int SHQueryUserNotificationState(out int pquns);

  [DllImport("user32.dll")]
  public static extern IntPtr GetForegroundWindow();

  [DllImport("user32.dll")]
  public static extern int GetWindowLong(IntPtr hWnd, int nIndex);

  [DllImport("user32.dll")]
  public static extern bool IsZoomed(IntPtr hWnd);

  [DllImport("user32.dll")]
  public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);

  [DllImport("user32.dll")]
  public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

  [DllImport("user32.dll")]
  public static extern IntPtr MonitorFromWindow(IntPtr hwnd, uint dwFlags);

  [DllImport("user32.dll")]
  public static extern bool GetMonitorInfo(IntPtr hMonitor, ref MONITORINFO lpmi);

  [DllImport("dwmapi.dll")]
  public static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out int pvAttribute, int cbAttribute);
}
"@ -ErrorAction SilentlyContinue

while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line -or $line -eq 'EXIT') { break }
  $quns = 0
  try { [void][KtnEnvNative]::SHQueryUserNotificationState([ref]$quns) } catch {}
  $fgPid = 0
  $fgProc = ''
  $fullscreen = $false
  $maximizedWindow = $false
  $monJson = 'null'
  try {
    $hwnd = [KtnEnvNative]::GetForegroundWindow()
    if ($hwnd -ne [IntPtr]::Zero) {
      [uint32]$pidOut = 0
      [void][KtnEnvNative]::GetWindowThreadProcessId($hwnd, [ref]$pidOut)
      $fgPid = [int]$pidOut
      if ($fgPid -gt 0) {
        try { $fgProc = (Get-Process -Id $fgPid -ErrorAction SilentlyContinue).ProcessName } catch {}
      }
      $wStyle = [KtnEnvNative]::GetWindowLong($hwnd, -16)
      $wExStyle = [KtnEnvNative]::GetWindowLong($hwnd, -20)
      $isToolWindow = (($wExStyle -band 0x00000080) -ne 0)
      $cloaked = 0
      $isCloaked = ([KtnEnvNative]::DwmGetWindowAttribute($hwnd, 14, [ref]$cloaked, 4) -eq 0 -and $cloaked -ne 0)
      $isZoomed = [KtnEnvNative]::IsZoomed($hwnd)
      $hasWinFrame = ((($wStyle -band 0x00C00000) -eq 0x00C00000) -or (($wStyle -band 0x00040000) -ne 0))
      $maximizedWindow = ($isZoomed -and $hasWinFrame)
      $wRect = New-Object KtnEnvNative+RECT
      if (-not $maximizedWindow -and -not $isToolWindow -and -not $isCloaked -and [KtnEnvNative]::GetWindowRect($hwnd, [ref]$wRect)) {
        $mon = [KtnEnvNative]::MonitorFromWindow($hwnd, 2)
        if ($mon -ne [IntPtr]::Zero) {
          $mi = New-Object KtnEnvNative+MONITORINFO
          $mi.cbSize = [System.Runtime.InteropServices.Marshal]::SizeOf($mi)
          if ([KtnEnvNative]::GetMonitorInfo($mon, [ref]$mi)) {
            $m = $mi.rcMonitor
            $wWidth = $wRect.Right - $wRect.Left
            $wHeight = $wRect.Bottom - $wRect.Top
            $mWidth = $m.Right - $m.Left
            $mHeight = $m.Bottom - $m.Top
            if ($mWidth -gt 0 -and $mHeight -gt 0 -and
                $wRect.Left -le ($m.Left + 2) -and
                $wRect.Top -le ($m.Top + 2) -and
                $wRect.Right -ge ($m.Right - 2) -and
                $wRect.Bottom -ge ($m.Bottom - 2) -and
                $wWidth -ge ($mWidth - 4) -and
                $wHeight -ge ($mHeight - 4)) {
              $fullscreen = $true
              $monJson = ('{"x":' + $m.Left + ',"y":' + $m.Top + ',"width":' + $mWidth + ',"height":' + $mHeight + '}')
            }
          }
        }
      }
    }
  } catch {}
  $onBatt = $false
  $battPct = -1
  try {
    $ps = New-Object KtnEnvNative+SYSTEM_POWER_STATUS
    if ([KtnEnvNative]::GetSystemPowerStatus([ref]$ps)) {
      $onBatt = ($ps.ACLineStatus -eq 0)
      if ($ps.BatteryLifePercent -le 100) { $battPct = [int]$ps.BatteryLifePercent }
    }
  } catch {}
  $escaped = if ($fgProc) { $fgProc.Replace('\\', '\\\\').Replace('"', '\\"') } else { '' }
  $fsStr = if ($fullscreen) { 'true' } else { 'false' }
  $maxStr = if ($maximizedWindow) { 'true' } else { 'false' }
  $battStr = if ($onBatt) { 'true' } else { 'false' }
  [Console]::Out.WriteLine(('{"quns":' + $quns + ',"fullscreen":' + $fsStr + ',"maximizedWindow":' + $maxStr + ',"monitorRect":' + $monJson + ',"pid":' + $fgPid + ',"processName":"' + $escaped + '","onBattery":' + $battStr + ',"batteryPct":' + $battPct + '}'))
  [Console]::Out.Flush()
}
`;

function normalizeProcessName(raw) {
  return String(raw || '')
    .trim()
    .replace(/\.exe$/i, '')
    .toLowerCase();
}

function normalizePresenceMode(raw, fallback = 'active') {
  const clean = String(raw || '').trim().toLowerCase();
  if (PRESENCE_MODES.includes(clean)) return clean;
  return fallback;
}

function truncateSingleLine(raw, maxLen = MAX_ITEM_TEXT_LEN) {
  const clean = String(raw || '').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(1, maxLen - 1))}…`;
}

function formatDeferredBullet(item) {
  const title = String(item?.title || '').trim();
  const text = String(item?.text || '').trim();
  if (title && text && title !== text && !text.includes(title)) {
    return truncateSingleLine(`${title}：${text}`);
  }
  return truncateSingleLine(text || title);
}

function buildSummaryText(items, language = 'zh') {
  const count = items.length;
  const lines = items.slice(0, MAX_PREVIEW_ITEMS).map((it) => `• ${formatDeferredBullet(it)}`);
  if (language === 'ja') {
    const header = `プロデューサー、お疲れ様でーす♪ 通知オフの間に${count}件メモしておきましたよぉ：`;
    const footer = count > MAX_PREVIEW_ITEMS ? `\n……ほか計${count}件` : '';
    return `${header}\n${lines.join('\n')}${footer}`;
  }
  const header = `制作人忙完啦？刚才免打扰期间有 ${count} 件事我帮你记下来咯：`;
  const footer = count > MAX_PREVIEW_ITEMS ? `\n……等共 ${count} 项` : '';
  return `${header}\n${lines.join('\n')}${footer}`;
}

function buildVoiceText() {
  return QUIET_REPORT_VOICE_JA;
}

function sanitizeDeferredItems(rawList, nowFn = Date.now) {
  if (!Array.isArray(rawList)) return [];
  const out = [];
  const seen = new Map();
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const cleanTitle = String(item.title || '').trim();
    const cleanText = String(item.text || '').trim();
    if (!cleanTitle && !cleanText) continue;
    const cleanCategory = String(item.category || 'notice').trim() || 'notice';
    const entryKey = item.key != null && String(item.key).trim()
      ? String(item.key).trim()
      : `${cleanCategory}:${cleanTitle || cleanText.slice(0, 48)}`;
    const entry = {
      key: entryKey,
      category: cleanCategory,
      title: cleanTitle,
      text: cleanText || cleanTitle,
      petId: item.petId || null,
      createdAt: Number.isFinite(Number(item.createdAt)) ? Number(item.createdAt) : nowFn()
    };
    if (seen.has(entryKey)) {
      out[seen.get(entryKey)] = entry;
    } else {
      seen.set(entryKey, out.length);
      out.push(entry);
    }
  }
  return out.length > MAX_DEFERRED_ITEMS ? out.slice(out.length - MAX_DEFERRED_ITEMS) : out;
}

function atomicWriteJson(filePath, data) {
  if (!filePath) return;
  let tmp = null;
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    const payload = JSON.stringify(data, null, 2);
    tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`;
    writeFileSync(tmp, payload, 'utf8');
    try {
      renameSync(tmp, filePath);
      tmp = null;
    } catch {
      writeFileSync(filePath, payload, 'utf8');
    }
  } catch {
    // Non-fatal persistence failure; in-memory queue remains authoritative
  } finally {
    if (tmp) {
      try { unlinkSync(tmp); } catch { /* ignore */ }
    }
  }
}

/**
 * Evaluates a raw environment probe snapshot against `autoFullscreen` and `blacklistApps`.
 * Pure helper exported for deterministic unit testing.
 *
 * `quns` values from Windows `SHQueryUserNotificationState`:
 *   1 = QUNS_NOT_PRESENT (screen locked/screensaver)
 *   2 = QUNS_BUSY (fullscreen app / screensaver)
 *   3 = QUNS_RUNNING_D3D_FULL_SCREEN (fullscreen D3D game)
 *   4 = QUNS_PRESENTATION_MODE (Windows presentation settings)
 *   5 = QUNS_ACCEPTS_NOTIFICATIONS (normal desktop)
 *   6 = QUNS_QUIET_TIME (Windows Focus Assist / Quiet Hours)
 */
export function evaluateEnvironmentSample(sample, {
  autoFullscreen = true,
  blacklistApps = DEFAULT_BLACKLIST_APPS,
  selfPid = process.pid,
  respectWindowsQuietTime = false
} = {}) {
  if (!sample || typeof sample !== 'object') {
    return { shouldQuiet: false, reason: null, processName: '' };
  }
  const procNorm = normalizeProcessName(sample.processName || sample.foregroundProcess || '');
  const pid = Number(sample.pid) || 0;
  const isSelf = (selfPid > 0 && pid === selfPid) || SELF_PROCESS_EXCLUSIONS.has(procNorm);

  // 1. Check explicit blacklisted apps (e.g. Zoom / Teams / TencentMeeting / OBS / PowerPoint)
  const blacklistSet = new Set(
    (Array.isArray(blacklistApps) ? blacklistApps : DEFAULT_BLACKLIST_APPS)
      .map(normalizeProcessName)
      .filter(Boolean)
  );
  if (procNorm && !isSelf && blacklistSet.has(procNorm)) {
    return { shouldQuiet: true, reason: `app:${procNorm}`, processName: procNorm };
  }
  if (Array.isArray(sample.runningProcesses)) {
    for (const p of sample.runningProcesses) {
      const n = normalizeProcessName(p);
      if (n && !SELF_PROCESS_EXCLUSIONS.has(n) && blacklistSet.has(n)) {
        return { shouldQuiet: true, reason: `app:${n}`, processName: n };
      }
    }
  }

  if (!autoFullscreen) {
    return { shouldQuiet: false, reason: null, processName: procNorm };
  }

  // 2. Windows SHQueryUserNotificationState signals
  // Note: QUNS_QUIET_TIME (6, Win11 Focus Assist / Do Not Disturb) is opt-in only because many
  // Windows 11 desktops leave Focus Assist enabled continuously (e.g. dual monitors / evening schedule),
  // which previously caused fresh portable installs to appear completely silent.
  const quns = Number(sample.quns) || 0;
  if (quns === 3) return { shouldQuiet: true, reason: 'fullscreen-d3d', processName: procNorm };
  if (quns === 4) return { shouldQuiet: true, reason: 'presentation', processName: procNorm };
  if (quns === 6 && respectWindowsQuietTime) {
    return { shouldQuiet: true, reason: 'windows-quiet-time', processName: procNorm };
  }
  if (quns === 2 && !isSelf && !SHELL_PROCESS_EXCLUSIONS.has(procNorm)) {
    return { shouldQuiet: true, reason: 'fullscreen-busy', processName: procNorm };
  }

  // 3. Foreground window covering full monitor rect (catches borderless fullscreen games & video players,
  //    while excluding normal maximized windows on monitors with auto-hide taskbar).
  if (sample.fullscreen && !sample.maximizedWindow && !isSelf && !SHELL_PROCESS_EXCLUSIONS.has(procNorm)) {
    return { shouldQuiet: true, reason: procNorm ? `fullscreen:${procNorm}` : 'fullscreen', processName: procNorm };
  }

  return { shouldQuiet: false, reason: null, processName: procNorm };
}

/**
 * Creates a single persistent hidden PowerShell Windows environment probe (zero repeated process spawns).
 */
export function createWindowsEnvProbe() {
  if (process.platform !== 'win32') {
    return {
      probe: async () => null,
      dispose: () => {}
    };
  }

  let child = null;
  let lineBuf = '';
  let pending = null;
  let disposed = false;

  function cleanupChild() {
    const p = child;
    child = null;
    lineBuf = '';
    if (pending) {
      const done = pending;
      pending = null;
      clearTimeout(done.timer);
      done.resolve(null);
    }
    if (p) {
      try { p.stdin?.write?.('EXIT\n'); } catch { /* ignore */ }
      try { p.kill(); } catch { /* ignore */ }
    }
  }

  function ensureChild() {
    if (disposed) return null;
    if (child && child.exitCode === null && !child.killed) return child;
    try {
      const encoded = Buffer.from(WIN_ENV_PROBE_PS, 'utf16le').toString('base64');
      const proc = spawn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded],
        {
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'ignore']
        }
      );
      proc.stdout?.setEncoding?.('utf8');
      proc.stdout?.on?.('data', (chunk) => {
        lineBuf += String(chunk || '');
        if (lineBuf.length > 16_384) {
          lineBuf = lineBuf.slice(-4096);
        }
        let nlIdx = lineBuf.indexOf('\n');
        while (nlIdx !== -1) {
          const rawLine = lineBuf.slice(0, nlIdx).trim();
          lineBuf = lineBuf.slice(nlIdx + 1);
          if (rawLine && pending) {
            const done = pending;
            pending = null;
            clearTimeout(done.timer);
            try {
              done.resolve(JSON.parse(rawLine));
            } catch {
              done.resolve(null);
            }
          }
          nlIdx = lineBuf.indexOf('\n');
        }
      });
      proc.once('error', () => {
        if (child === proc) cleanupChild();
      });
      proc.once('exit', () => {
        if (child === proc) cleanupChild();
      });
      child = proc;
      return proc;
    } catch {
      return null;
    }
  }

  function probe(timeoutMs = 2500) {
    if (disposed) return Promise.resolve(null);
    if (pending) return Promise.resolve(null);
    const proc = ensureChild();
    if (!proc || !proc.stdin || proc.stdin.destroyed) return Promise.resolve(null);
    return new Promise((resolveProbe) => {
      const timer = setTimeout(() => {
        if (pending && pending.resolve === resolveProbe) {
          pending = null;
        }
        resolveProbe(null);
      }, timeoutMs);
      timer.unref?.();
      pending = { resolve: resolveProbe, timer };
      try {
        proc.stdin.write('POLL\n');
      } catch {
        clearTimeout(timer);
        if (pending && pending.resolve === resolveProbe) pending = null;
        resolveProbe(null);
      }
    });
  }

  function dispose() {
    disposed = true;
    cleanupChild();
  }

  return { probe, dispose };
}

export function createQuietMode({
  onChange,
  nowFn: injectedNowFn,
  now: injectedNow,
  dataDir = null,
  envProbe = null,
  autoConfig = null,
  envPollMs = DEFAULT_ENV_POLL_MS,
  autoRecoverDelayMs = DEFAULT_AUTO_RECOVER_DELAY_MS
} = {}) {
  const nowFn = typeof injectedNowFn === 'function'
    ? injectedNowFn
    : (typeof injectedNow === 'function' ? injectedNow : Date.now);
  const deferredPath = dataDir ? join(dataDir, 'quiet-deferred.json') : null;

  let manualActive = false;
  let indefinite = false;
  let until = null;
  let timer = null;

  // 3-tier presence mode: 'active' | 'focus' | 'quiet'
  let basePresenceMode = normalizePresenceMode(autoConfig?.presenceMode, 'active');
  if (basePresenceMode === 'quiet') {
    manualActive = true;
    indefinite = true;
    basePresenceMode = 'active';
  }

  // Auto-quiet environment sensing state
  let autoFullscreen = autoConfig?.autoFullscreen !== false;
  let blacklistApps = Array.isArray(autoConfig?.blacklistApps)
    ? [...autoConfig.blacklistApps]
    : [...DEFAULT_BLACKLIST_APPS];
  let autoActive = false;
  let autoReason = null;
  let autoSuppressedUntilClear = false;
  let autoRecoverTimer = null;
  let autoRecoverAt = null;
  let envMonitorTimer = null;
  let envProbeInFlight = false;
  let ownedWinProbe = null;
  let latestEnvSample = null;
  let disposed = false;

  const deferred = [];
  let pendingReport = null;
  let reportSeq = 0;

  function loadPersistedDeferred() {
    if (!deferredPath || !existsSync(deferredPath)) return;
    try {
      const raw = readFileSync(deferredPath, 'utf8');
      const parsed = JSON.parse(raw);
      const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.items) ? parsed.items : null);
      if (!list) {
        try { copyFileSync(deferredPath, `${deferredPath}.corrupt.${Date.now()}`); } catch { /* ignore */ }
        return;
      }
      const restored = sanitizeDeferredItems(list, nowFn);
      deferred.splice(0, deferred.length, ...restored);
    } catch {
      try { copyFileSync(deferredPath, `${deferredPath}.corrupt.${Date.now()}`); } catch { /* ignore */ }
    }
  }

  function persistDeferred() {
    if (!deferredPath) return;
    atomicWriteJson(deferredPath, {
      version: 1,
      updatedAt: nowFn(),
      items: deferred
    });
  }

  loadPersistedDeferred();

  function clearTimer() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  }

  function clearAutoRecoverTimer() {
    if (autoRecoverTimer) {
      clearTimeout(autoRecoverTimer);
      autoRecoverTimer = null;
    }
    autoRecoverAt = null;
  }

  function effectiveQuiet() {
    return manualActive || autoActive;
  }

  function effectivePresenceMode() {
    if (manualActive || autoActive) return 'quiet';
    return basePresenceMode;
  }

  function snapshotState() {
    const now = nowFn();
    const active = effectiveQuiet();
    const remainingMs = manualActive && !indefinite && until !== null
      ? Math.max(0, until - now)
      : 0;
    const autoMon = autoActive && latestEnvSample?.monitorRect && typeof latestEnvSample.monitorRect === 'object'
      ? {
          x: Number(latestEnvSample.monitorRect.x) || 0,
          y: Number(latestEnvSample.monitorRect.y) || 0,
          width: Number(latestEnvSample.monitorRect.width) || 0,
          height: Number(latestEnvSample.monitorRect.height) || 0
        }
      : null;
    return {
      active,
      manualActive,
      autoActive,
      autoReason: autoActive ? autoReason : null,
      autoMonitorRect: autoMon && autoMon.width > 0 && autoMon.height > 0 ? autoMon : null,
      presenceMode: effectivePresenceMode(),
      basePresenceMode,
      until: manualActive && !indefinite ? until : null,
      remainingMs,
      deferredCount: deferred.length,
      indefinite: manualActive ? indefinite : false
    };
  }

  function emitChange(meta = {}) {
    if (typeof onChange !== 'function') return;
    try {
      onChange(snapshotState(), meta);
    } catch {
      // Never allow listener errors to break quiet-mode state transitions
    }
  }

  function syncExpiry() {
    if (manualActive && !indefinite && until !== null && nowFn() >= until) {
      const wasActive = effectiveQuiet();
      clearTimer();
      manualActive = false;
      indefinite = false;
      until = null;
      const nowActive = effectiveQuiet();
      emitChange({ exited: wasActive && !nowActive, autoExpired: true });
    }
    if (autoActive && autoRecoverAt !== null && nowFn() >= autoRecoverAt) {
      clearAutoRecoverTimer();
      const wasActive = effectiveQuiet();
      autoActive = false;
      autoReason = null;
      const nowActive = effectiveQuiet();
      emitChange({ exited: wasActive && !nowActive, wasActive, autoChanged: true, autoRecovered: true });
    }
  }

  function scheduleExpiry(delayMs) {
    clearTimer();
    const clampedWait = Math.max(1, Math.min(Math.round(delayMs), MAX_TIMEOUT_MS));
    timer = setTimeout(() => {
      timer = null;
      if (!manualActive || indefinite || until === null) return;
      if (delayMs > MAX_TIMEOUT_MS) {
        const left = until - nowFn();
        if (left > 50) {
          scheduleExpiry(left);
          return;
        }
      }
      const wasActive = effectiveQuiet();
      manualActive = false;
      indefinite = false;
      until = null;
      const nowActive = effectiveQuiet();
      emitChange({ exited: wasActive && !nowActive, autoExpired: true });
    }, clampedWait);
    timer.unref?.();
  }

  function isLatestSampleAutoQuiet() {
    if (!latestEnvSample) return false;
    return evaluateEnvironmentSample(latestEnvSample, {
      autoFullscreen,
      blacklistApps
    }).shouldQuiet;
  }

  function setQuiet(durationMs) {
    const wasActive = effectiveQuiet();
    if (durationMs === Infinity || durationMs === 'Infinity' || durationMs === 'indefinite') {
      clearTimer();
      autoSuppressedUntilClear = false;
      manualActive = true;
      indefinite = true;
      until = null;
      emitChange({ exited: false, wasActive });
      return snapshotState();
    }

    const num = Number(durationMs);
    if (!durationMs || !Number.isFinite(num) || num <= 0) {
      const hadAutoTrigger = autoActive || isLatestSampleAutoQuiet();
      clearTimer();
      clearAutoRecoverTimer();
      manualActive = false;
      indefinite = false;
      until = null;
      // Explicitly turning quiet OFF clears auto-quiet AND suppresses re-triggering until the active
      // fullscreen/blacklisted condition actually clears (so 4s env polling never snaps quiet back ON!)
      autoActive = false;
      autoReason = null;
      autoSuppressedUntilClear = Boolean(hadAutoTrigger);
      emitChange({ exited: true, wasActive, manualOverride: hadAutoTrigger });
      return snapshotState();
    }

    autoSuppressedUntilClear = false;
    manualActive = true;
    indefinite = false;
    until = nowFn() + num;
    scheduleExpiry(num);
    emitChange({ exited: false, wasActive });
    return snapshotState();
  }

  function setPresenceMode(mode) {
    const next = normalizePresenceMode(mode, 'active');
    const wasActive = effectiveQuiet();
    const prevMode = effectivePresenceMode();

    if (next === 'quiet') {
      clearTimer();
      autoSuppressedUntilClear = false;
      manualActive = true;
      indefinite = true;
      until = null;
      if (prevMode !== 'quiet' || !wasActive) {
        emitChange({ exited: false, wasActive, presenceChanged: true });
      }
      return snapshotState();
    }

    basePresenceMode = next;
    const hadAutoTrigger = autoActive || isLatestSampleAutoQuiet();
    if (manualActive) {
      clearTimer();
      manualActive = false;
      indefinite = false;
      until = null;
    }
    if (autoActive || autoRecoverTimer || autoRecoverAt !== null) {
      clearAutoRecoverTimer();
      autoActive = false;
      autoReason = null;
    }
    if (hadAutoTrigger) {
      autoSuppressedUntilClear = true;
    }
    const nowActive = effectiveQuiet();
    emitChange({
      exited: wasActive && !nowActive,
      wasActive,
      manualOverride: hadAutoTrigger,
      presenceChanged: prevMode !== effectivePresenceMode()
    });
    return snapshotState();
  }

  function getPresenceMode() {
    syncExpiry();
    return effectivePresenceMode();
  }

  function applyEnvironmentSample(sample) {
    if (sample && typeof sample === 'object') {
      latestEnvSample = { ...sample };
    }
    syncExpiry();
    const evalRes = evaluateEnvironmentSample(sample, {
      autoFullscreen,
      blacklistApps
    });

    if (evalRes.shouldQuiet) {
      if (autoSuppressedUntilClear) {
        return snapshotState();
      }
      clearAutoRecoverTimer();
      const wasActive = effectiveQuiet();
      const changed = !autoActive || autoReason !== evalRes.reason;
      autoActive = true;
      autoReason = evalRes.reason;
      if (changed) {
        emitChange({
          exited: false,
          wasActive,
          autoChanged: true,
          autoReason
        });
      }
      return snapshotState();
    }

    // Active fullscreen/blacklisted session cleared -> re-arm auto-quiet for future sessions
    autoSuppressedUntilClear = false;

    // No longer in fullscreen/blacklisted app -> schedule 3s gentle recovery
    if (autoActive && !autoRecoverTimer && autoRecoverAt === null) {
      const delay = Math.max(0, Number(autoRecoverDelayMs) || 0);
      if (delay === 0) {
        const wasActive = effectiveQuiet();
        autoActive = false;
        autoReason = null;
        const nowActive = effectiveQuiet();
        emitChange({ exited: wasActive && !nowActive, wasActive, autoChanged: true, autoRecovered: true });
      } else {
        autoRecoverAt = nowFn() + delay;
        autoRecoverTimer = setTimeout(() => {
          autoRecoverTimer = null;
          autoRecoverAt = null;
          if (disposed || !autoActive) return;
          const wasActive = effectiveQuiet();
          autoActive = false;
          autoReason = null;
          const nowActive = effectiveQuiet();
          emitChange({ exited: wasActive && !nowActive, wasActive, autoChanged: true, autoRecovered: true });
        }, delay);
        autoRecoverTimer.unref?.();
      }
    }

    return snapshotState();
  }

  async function pollEnvironmentOnce() {
    if (disposed || envProbeInFlight) return snapshotState();
    const probeFn = typeof envProbe === 'function'
      ? envProbe
      : (envProbe && typeof envProbe.probe === 'function'
        ? () => envProbe.probe()
        : (ownedWinProbe ? () => ownedWinProbe.probe() : null));
    if (!probeFn) return snapshotState();

    envProbeInFlight = true;
    try {
      const sample = await probeFn();
      if (!disposed && sample) {
        return applyEnvironmentSample(sample);
      }
    } catch {
      // Ignore transient OS probe failures
    } finally {
      envProbeInFlight = false;
    }
    return snapshotState();
  }

  function updateAutoConfig(nextCfg = {}) {
    if (!nextCfg || typeof nextCfg !== 'object') return snapshotState();
    if (typeof nextCfg.autoFullscreen === 'boolean') {
      autoFullscreen = nextCfg.autoFullscreen;
    }
    if (Array.isArray(nextCfg.blacklistApps)) {
      blacklistApps = [...nextCfg.blacklistApps];
    }
    if (typeof nextCfg.presenceMode === 'string') {
      setPresenceMode(nextCfg.presenceMode);
    }
    if (autoActive) {
      const stillTriggered = latestEnvSample
        ? evaluateEnvironmentSample(latestEnvSample, { autoFullscreen, blacklistApps }).shouldQuiet
        : Boolean(
            (autoReason && autoReason.startsWith('app:') && blacklistApps.length > 0) ||
            (autoFullscreen && (!autoReason || !autoReason.startsWith('app:')))
          );
      if (!stillTriggered) {
        clearAutoRecoverTimer();
        const wasActive = effectiveQuiet();
        autoActive = false;
        autoReason = null;
        autoSuppressedUntilClear = false;
        emitChange({ exited: wasActive && !effectiveQuiet(), wasActive, autoChanged: true });
      }
    } else if (!autoFullscreen && blacklistApps.length === 0) {
      autoSuppressedUntilClear = false;
    }
    return snapshotState();
  }

  function startEnvMonitor({ pollMs = envPollMs } = {}) {
    if (disposed || envMonitorTimer) return;
    if (!envProbe && process.platform === 'win32') {
      ownedWinProbe = createWindowsEnvProbe();
    }
    const interval = Math.max(1000, Number(pollMs) || DEFAULT_ENV_POLL_MS);
    envMonitorTimer = setInterval(() => {
      if (!autoFullscreen && blacklistApps.length === 0) return;
      pollEnvironmentOnce().catch(() => {});
    }, interval);
    envMonitorTimer.unref?.();
  }

  function stopEnvMonitor() {
    if (envMonitorTimer) {
      clearInterval(envMonitorTimer);
      envMonitorTimer = null;
    }
    clearAutoRecoverTimer();
    if (ownedWinProbe) {
      ownedWinProbe.dispose();
      ownedWinProbe = null;
    }
  }

  function isQuiet() {
    syncExpiry();
    return effectiveQuiet();
  }

  function isAutoQuiet() {
    syncExpiry();
    return autoActive;
  }

  function isFocusMode() {
    return false;
  }

  function getState() {
    syncExpiry();
    return snapshotState();
  }

  function getDeferred() {
    return deferred.map((it) => ({ ...it }));
  }

  function defer({ key, category = 'notice', title = '', text = '', petId = null, createdAt } = {}) {
    if (!isQuiet()) return false;
    const cleanTitle = String(title || '').trim();
    const cleanText = String(text || '').trim();
    if (!cleanTitle && !cleanText) return false;

    const cleanCategory = String(category || 'notice').trim() || 'notice';
    const entryKey = key != null && String(key).trim()
      ? String(key).trim()
      : `${cleanCategory}:${cleanTitle || cleanText.slice(0, 48)}`;

    const entry = {
      key: entryKey,
      category: cleanCategory,
      title: cleanTitle,
      text: cleanText || cleanTitle,
      petId: petId || null,
      createdAt: Number.isFinite(createdAt) ? createdAt : nowFn()
    };

    const existingIdx = deferred.findIndex((it) => it.key === entryKey);
    if (existingIdx >= 0) {
      deferred[existingIdx] = entry;
    } else {
      deferred.push(entry);
      if (deferred.length > MAX_DEFERRED_ITEMS) {
        deferred.splice(0, deferred.length - MAX_DEFERRED_ITEMS);
      }
    }

    // Any new/updated deferred item supersedes any previously unacknowledged snapshot
    pendingReport = null;
    persistDeferred();
    emitChange({ exited: false, deferred: true });
    return true;
  }

  function takeReport({ language = 'zh' } = {}) {
    syncExpiry();
    if (effectiveQuiet() || deferred.length === 0) return null;

    const lang = language === 'ja' ? 'ja' : 'zh';
    if (pendingReport) {
      return {
        reportId: pendingReport.reportId,
        count: pendingReport.count,
        items: pendingReport.items.map((it) => ({ ...it })),
        summaryText: lang === pendingReport.language
          ? pendingReport.summaryText
          : buildSummaryText(pendingReport.items, lang),
        voiceText: pendingReport.voiceText,
        style: pendingReport.style
      };
    }

    reportSeq += 1;
    const reportId = `qr_${nowFn()}_${reportSeq}`;
    const items = deferred.map((it) => ({ ...it }));
    const count = items.length;
    const summaryText = buildSummaryText(items, lang);
    const voiceText = buildVoiceText();
    const style = 'Warm';

    pendingReport = {
      reportId,
      count,
      items,
      summaryText,
      voiceText,
      style,
      language: lang
    };

    return {
      reportId,
      count,
      items: items.map((it) => ({ ...it })),
      summaryText,
      voiceText,
      style
    };
  }

  function ackReport(reportId) {
    if (!pendingReport || !reportId || pendingReport.reportId !== reportId) {
      return false;
    }
    deferred.length = 0;
    pendingReport = null;
    persistDeferred();
    emitChange({ exited: false, acked: true, reportId });
    return true;
  }

  function ackDeferred() {
    if (deferred.length === 0 && !pendingReport) return false;
    deferred.length = 0;
    pendingReport = null;
    persistDeferred();
    emitChange({ exited: false, acked: true });
    return true;
  }

  function dispose() {
    disposed = true;
    clearTimer();
    stopEnvMonitor();
  }

  return {
    setQuiet,
    setPresenceMode,
    getPresenceMode,
    isQuiet,
    isAutoQuiet,
    isManualQuiet: () => {
      syncExpiry();
      return Boolean(manualActive);
    },
    getLatestEnvSample: () => (latestEnvSample ? { ...latestEnvSample } : null),
    isFocusMode,
    getState,
    getDeferred,
    defer,
    takeReport,
    ackReport,
    ackDeferred,
    applyEnvironmentSample,
    pollEnvironmentOnce,
    updateAutoConfig,
    startEnvMonitor,
    stopEnvMonitor,
    dispose
  };
}
