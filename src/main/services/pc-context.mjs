/**
 * Lightweight, privacy-safe local PC context collector for Fujita Kotone's idle companion lines.
 *
 * Uses ONLY coarse local signals with zero extra child-process spawning and zero window-title logging:
 *   - Local clock (hour / day of week / month / season)
 *   - Active desktop session duration & return-from-away detection (via Electron powerMonitor idle time)
 *   - Multi-monitor count (from Electron screen displays)
 *   - System memory utilization (Node `os.totalmem` / `os.freemem`)
 *   - Laptop battery state (from `quiet-mode.mjs` persistent Win32 `GetSystemPowerStatus` sample or powerMonitor)
 *   - Coarse foreground app category (`coding` | `music` | `office` | `creative` | null) from process basename
 */

import os from 'node:os';

const CODING_APPS = new Set([
  'code', 'code - insiders', 'cursor', 'windsurf', 'zed', 'devenv',
  'idea64', 'pycharm64', 'webstorm64', 'rider64', 'clion64', 'goland64', 'phpstorm64', 'datagrip64',
  'androidstudio64', 'studio64', 'sublime_text', 'notepad++', 'nvim', 'gvim',
  'windowsterminal', 'wt', 'wezterm-gui', 'alacritty', 'kitty', 'powershell', 'pwsh'
]);

const MUSIC_APPS = new Set([
  'spotify', 'cloudmusic', 'qqmusic', 'kugou', 'kuwo', 'foobar2000',
  'musicbee', 'aimp', 'applemusic', 'itunes', 'lx-music-desktop', 'yesplaymusic'
]);

const OFFICE_APPS = new Set([
  'winword', 'excel', 'wps', 'et', 'wpp', 'notion', 'obsidian', 'typora',
  'onenote', 'evernote', 'logseq', 'feishu', 'lark', 'dingtalk', 'xmind'
]);

const CREATIVE_APPS = new Set([
  'photoshop', 'illustrator', 'indesign', 'afterfx', 'adobe premiere pro', 'premiere',
  'figma', 'blender', 'clipstudiopaint', 'sai', 'sai2', 'krita', 'aseprite',
  'jianyingpro', 'capcut', 'resolve', 'cinema 4d', 'maya', 'zbrush', 'live2d'
]);

export function normalizeAppBasename(raw) {
  return String(raw || '')
    .trim()
    .replace(/\.exe$/i, '')
    .toLowerCase();
}

export function classifyForegroundApp(processName) {
  const name = normalizeAppBasename(processName);
  if (!name) return null;
  if (CODING_APPS.has(name)) return 'coding';
  if (MUSIC_APPS.has(name)) return 'music';
  if (OFFICE_APPS.has(name)) return 'office';
  if (CREATIVE_APPS.has(name)) return 'creative';
  return null;
}

export function getSeasonForMonth(month1To12) {
  const m = Number(month1To12);
  if (m >= 3 && m <= 5) return 'spring';
  if (m >= 6 && m <= 8) return 'summer';
  if (m >= 9 && m <= 11) return 'autumn';
  return 'winter';
}

export function createPcContextCollector({
  clock = Date.now,
  awayThresholdSec = 600
} = {}) {
  const sessionStartedAt = clock();
  let lastActiveAt = sessionStartedAt;
  let continuousActiveSince = sessionStartedAt;
  let maxIdleSeenSec = 0;
  let pendingReturnedFromAway = false;
  let lastLongSessionNoticeAt = -Infinity;
  let lastLowBatteryNoticeAt = -Infinity;
  let lastHighLoadNoticeAt = -Infinity;

  function sample({
    now = new Date(clock()),
    idleSec = 0,
    displayCount = 1,
    envSample = null,
    onBatteryFallback = false,
    totalMem = null,
    freeMem = null
  } = {}) {
    const d = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date(clock());
    const nowMs = d.getTime();
    const safeIdle = Number.isFinite(Number(idleSec)) ? Math.max(0, Number(idleSec)) : 0;

    if (safeIdle >= awayThresholdSec) {
      maxIdleSeenSec = Math.max(maxIdleSeenSec, safeIdle);
      continuousActiveSince = nowMs;
    } else if (safeIdle < 60) {
      if (maxIdleSeenSec >= awayThresholdSec) {
        pendingReturnedFromAway = true;
        maxIdleSeenSec = 0;
        continuousActiveSince = nowMs;
      }
      lastActiveAt = nowMs;
    }

    const returnedFromAway = pendingReturnedFromAway;
    pendingReturnedFromAway = false;

    const total = Number.isFinite(Number(totalMem)) && Number(totalMem) > 0 ? Number(totalMem) : os.totalmem();
    const free = Number.isFinite(Number(freeMem)) && Number(freeMem) >= 0 ? Number(freeMem) : os.freemem();
    const memUsedPct = total > 0 ? Math.round(((total - free) / total) * 100) : 0;

    const rawBatteryPct = Number(envSample?.batteryPct);
    const hasBatteryPct = Number.isFinite(rawBatteryPct) && rawBatteryPct >= 0 && rawBatteryPct <= 100;
    const onBattery = typeof envSample?.onBattery === 'boolean'
      ? envSample.onBattery
      : Boolean(onBatteryFallback);
    const batteryPct = hasBatteryPct ? rawBatteryPct : null;

    const sessionMinutes = Math.max(0, Math.floor((nowMs - continuousActiveSince) / 60_000));
    const lowBattery = Boolean(onBattery && batteryPct !== null && batteryPct <= 25);
    const highLoad = memUsedPct >= 86;

    const canMentionLongSession = sessionMinutes >= 55 && (nowMs - lastLongSessionNoticeAt >= 45 * 60_000);
    const canMentionLowBattery = lowBattery && (nowMs - lastLowBatteryNoticeAt >= 20 * 60_000);
    const canMentionHighLoad = highLoad && (nowMs - lastHighLoadNoticeAt >= 30 * 60_000);

    return {
      date: d,
      hour: d.getHours(),
      dayOfWeek: d.getDay(),
      month: d.getMonth() + 1,
      season: getSeasonForMonth(d.getMonth() + 1),
      sessionMinutes,
      idleSec: safeIdle,
      lastActiveAt,
      returnedFromAway,
      displayCount: Math.max(1, Number(displayCount) || 1),
      memUsedPct,
      onBattery,
      batteryPct,
      lowBattery: canMentionLowBattery,
      highLoad: canMentionHighLoad,
      longSession: canMentionLongSession,
      appCategory: classifyForegroundApp(envSample?.processName)
    };
  }

  function noteContextUsed(contextTag, nowMs = clock()) {
    if (contextTag === 'pc_long_session') lastLongSessionNoticeAt = nowMs;
    else if (contextTag === 'pc_low_battery') lastLowBatteryNoticeAt = nowMs;
    else if (contextTag === 'pc_high_load') lastHighLoadNoticeAt = nowMs;
  }

  return {
    sample,
    noteContextUsed
  };
}
