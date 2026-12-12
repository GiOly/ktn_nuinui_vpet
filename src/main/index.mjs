/**
 * Electron main process entry point — Pure Fujita Kotone Companion Core (single-pet casual skin).
 * Integrates:
 *   - True portable `data/` detection & hardened config persistence
 *   - Casual Kotone skin & custom `ktn-skin://` streaming protocol
 *   - 3 sandboxed windows (Main Pet, Chat, Settings) with DPI linearization & multi-monitor recovery
 *   - Layer 0 offline `voice-pack` + local 12-style Irodori-TTS + bilingual Edge-TTS + opt-in SAPI
 *   - OpenAI-compatible SSE streaming AI chat, 4-layer World-Info persona, whisper & local sleep-talk
 *   - 3-tier Presence Mode (`active` / `focus` / `quiet`), Windows auto-fullscreen sensing & proactive arbitrator
 */

import { app, globalShortcut, ipcMain, powerMonitor, protocol, screen, shell } from 'electron';
import { createReadStream, existsSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import {
  BASE_PET_SIZE,
  DEFAULT_CONFIG,
  DEFAULT_SHORTCUT,
  SKIN_PROTOCOL
} from '../core/constants.mjs';
import {
  getPrecacheQuoteEntries,
  pickLocalWhisper,
  pickQuotePair
} from '../core/quotes.mjs';
import {
  loadCasualSkinPack,
  mimeTypeForPath,
  serializeSkinForRenderer
} from '../core/skin-loader.mjs';
import { pickActionForSpeakingStyle } from '../core/state-machine.mjs';
import {
  createConfigStore,
  resolvePortableDataDir,
  stripMaskedSecrets
} from './config-store.mjs';
import { DPI_PROBE_MARK, initDpiLinearization } from './dpi.mjs';
import { createAiService } from './services/ai-service.mjs';
import { createIrodoriManager } from './services/irodori-manager.mjs';
import { createNotifyService } from './services/notify-service.mjs';
import {
  createQuietMode,
  createWindowsEnvProbe,
  QUIET_REPORT_VOICE_JA
} from './services/quiet-mode.mjs';
import {
  cleanTextForTts,
  createVoiceService,
  hasJapaneseKana
} from './services/voice-service.mjs';
import {
  createUpdaterService,
  DEFAULT_RELEASES_URL,
  isAllowedUpdateUrl
} from './services/updater-service.mjs';
import { createAppTray } from './tray.mjs';
import { createWindowManager } from './window-manager.mjs';

const MAIN_PET_ID = 'main';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const projectRoot = resolve(__dirname, '..', '..');
const packagedSkinsDir = process.resourcesPath ? join(process.resourcesPath, 'skins') : '';
const skinsDir = (app.isPackaged && packagedSkinsDir && existsSync(packagedSkinsDir))
  ? packagedSkinsDir
  : join(projectRoot, 'skins');
const packagedVoicePackDir = process.resourcesPath ? join(process.resourcesPath, 'voice-pack') : '';
const bundledVoiceDir = (app.isPackaged && packagedVoicePackDir && existsSync(packagedVoicePackDir))
  ? packagedVoicePackDir
  : join(projectRoot, 'voice-pack');

// Swallow EPIPE / closed-stream errors on stdout/stderr so detached pipes never pop Electron crash modals
for (const stream of [process.stdout, process.stderr]) {
  stream?.on?.('error', () => {});
}

// Windows DWM black-screen & virtual-display GPU sandbox guard
if (process.platform === 'win32') {
  app.disableHardwareAcceleration();
  if (process.env.KTN_GPU_SANDBOX !== '1') {
    app.commandLine.appendSwitch('disable-gpu-sandbox');
  }
  app.setAppUserModelId('com.ktn.nuinui.vpet');
}

const dpi = initDpiLinearization({ app, mainPath: __filename });

// True portable mode detection: sibling writable `data/` (or `KTN_DATA_DIR`) overrides userData
// BEFORE single-instance lock & Chromium cache initialization.
if (!dpi.dpiProbe) {
  try {
    const portableRes = resolvePortableDataDir({
      defaultUserDataDir: app.getPath('userData'),
      execPath: process.execPath,
      isPackaged: app.isPackaged,
      appDir: app.isPackaged ? dirname(process.execPath) : projectRoot
    });
    if (portableRes?.portable && portableRes.dir) {
      app.setPath('userData', portableRes.dir);
    }
  } catch (err) {
    console.warn('[main] portable dataDir detection failed, falling back to default userData:', err?.message || err);
  }
}

protocol.registerSchemesAsPrivileged([
  {
    scheme: SKIN_PROTOCOL,
    privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true }
  }
]);

app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

if (dpi.dpiProbe) {
  app.whenReady().then(() => {
    const sf = screen.getPrimaryDisplay().scaleFactor || 1;
    let exited = false;
    const finish = () => {
      if (exited) return;
      exited = true;
      app.exit(0);
    };
    process.stdout.write(`${DPI_PROBE_MARK}${sf}\n`, () => {
      setTimeout(finish, 0);
    });
    setTimeout(finish, 50);
  });
} else if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  let configStore;
  let casualSkinPack;
  let windowManager;
  let appTray;
  let irodoriManager;
  let voiceService;
  let notifyService;
  let aiService;
  let quietMode;
  let updaterService;

  let whisperTimer = null;
  let sleepTalkTimer = null;
  let proactiveRetryTimer = null;
  let autoUpdateTimer = null;
  let postUpdateToastTimer = null;
  let isPowerPaused = false;
  let isExiting = false;
  let bubbleSeq = 0;
  let precacheAbortController = null;
  let quietReportInFlight = false;
  let hideRecoveryHintShown = false;
  let hotkeysSuspended = false;
  let hotkeyStatus = {};
  let quoteVoiceSeq = 0;
  let activeQuoteVoice = null; // { token: number, controller: AbortController }
  const activeChatStreams = new Map(); // requestId -> AbortController
  const activeChatThinkingReleasers = new Map(); // requestId -> ({ handedOffToSay, reason }) => void
  let activeChatThinkingCount = 0;
  let lastProactiveBubbleAt = 0;

  const PASSIVE_TTS_TIMEOUT_MS = 12_000;
  const PROACTIVE_MIN_INTERVAL_MS = 45_000;
  const SHUTDOWN_TIMEOUT_MS = 3_500;
  const QUIET_ACTION_DURATIONS = Object.freeze({
    'quiet-off': 0,
    'quiet-15m': 15 * 60_000,
    'quiet-30m': 30 * 60_000,
    'quiet-60m': 60 * 60_000,
    'quiet-on': Infinity
  });
  const FALLBACK_HOTKEYS = Object.freeze({
    toggleVisible: DEFAULT_CONFIG?.hotkeys?.toggleVisible || DEFAULT_SHORTCUT || 'CommandOrControl+Shift+K',
    quickChat: DEFAULT_CONFIG?.hotkeys?.quickChat || 'CommandOrControl+Shift+C',
    toggleQuiet: DEFAULT_CONFIG?.hotkeys?.toggleQuiet || 'CommandOrControl+Shift+Q',
    toggleClickThrough: DEFAULT_CONFIG?.hotkeys?.toggleClickThrough || 'CommandOrControl+Shift+P'
  });

  let runtimeState = {
    action: 'idle',
    sleeping: false,
    dragging: false,
    bubbleText: '',
    petsState: {},
    x: 0,
    y: 0
  };

  function nextBubbleId() {
    bubbleSeq += 1;
    return `b_${Date.now()}_${bubbleSeq}`;
  }

  function isPetSleeping() {
    const per = runtimeState.petsState?.[MAIN_PET_ID];
    if (per && typeof per.sleeping === 'boolean') return per.sleeping;
    return Boolean(runtimeState.sleeping);
  }

  function isBackgroundPaused() {
    return isPowerPaused || Boolean(windowManager?.isPaused?.()) || !windowManager?.isVisible?.();
  }

  function syncAutoStart(enabled) {
    try {
      const opts = { openAtLogin: Boolean(enabled) };
      if (!app.isPackaged) {
        opts.path = process.execPath;
        opts.args = [app.getAppPath()];
      }
      app.setLoginItemSettings(opts);
    } catch {
      // Ignore on unsupported platforms or sandboxed dev shells.
    }
  }

  function maybeAutoStartIrodori(voiceCfg) {
    if (!irodoriManager) return;
    const v = voiceCfg || {};
    if ((v.provider || 'irodori') === 'irodori' && v.autoStartIrodori !== false) {
      // Intentionally non-blocking so pet window rendering is never delayed
      irodoriManager.ensureStarted(v).catch((err) => {
        console.warn('[irodori-manager] background startup error:', err?.message || err);
      });
    }
  }

  function stopBackgroundPrecache() {
    if (precacheAbortController) {
      try { precacheAbortController.abort(); } catch { /* ignore */ }
      precacheAbortController = null;
    }
  }

  function startBackgroundPrecache(voiceCfgOverride = null) {
    if (isExiting || !voiceService || typeof voiceService.precacheQuotes !== 'function') return;
    const cfg = configStore?.get?.() || {};
    const voiceCfg = {
      ...(cfg.voice || {}),
      ...(voiceCfgOverride && typeof voiceCfgOverride === 'object' ? voiceCfgOverride : {})
    };
    if ((voiceCfg.provider || 'irodori') !== 'irodori' || voiceCfg.precacheEnabled === false) {
      stopBackgroundPrecache();
      return;
    }
    const entries = typeof getPrecacheQuoteEntries === 'function' ? getPrecacheQuoteEntries() : [];
    if (!Array.isArray(entries) || entries.length === 0) return;

    stopBackgroundPrecache();
    const ac = new AbortController();
    precacheAbortController = ac;

    Promise.resolve()
      .then(() => voiceService.precacheQuotes(entries, voiceCfg, { signal: ac.signal }))
      .catch((err) => {
        if (!ac.signal.aborted) {
          console.warn('[voice-precache] background precache error:', err?.message || err);
        }
      })
      .finally(() => {
        if (precacheAbortController === ac) {
          precacheAbortController = null;
        }
      });
  }

  function isBilingualIrodoriMode(cfg = configStore?.get?.(), voiceOverride = null) {
    const voice = {
      ...(cfg?.voice || {}),
      ...(voiceOverride && typeof voiceOverride === 'object' ? voiceOverride : {})
    };
    const provider = String(voice.provider || 'irodori').trim().toLowerCase();
    return provider === 'irodori' && (cfg?.language || 'zh') === 'zh' && voice.bilingualVoice !== false;
  }

  function resolveTtsInput({ text = '', jaText = '', style = null, mood = null, config = null, voiceCfgOverride = null } = {}) {
    const cfg = config || configStore?.get?.() || {};
    const voice = {
      ...(cfg.voice || {}),
      ...(voiceCfgOverride && typeof voiceCfgOverride === 'object' ? voiceCfgOverride : {})
    };
    const provider = String(voice.provider || 'irodori').trim().toLowerCase();
    const lang = cfg.language === 'ja' ? 'ja' : 'zh';
    const cleanFn = typeof cleanTextForTts === 'function'
      ? cleanTextForTts
      : (raw) => String(raw || '').trim();
    const hasKanaFn = typeof hasJapaneseKana === 'function'
      ? hasJapaneseKana
      : (raw) => /[\u3040-\u309F\u30A0-\u30FF]/.test(String(raw || ''));

    if (provider === 'irodori' && lang === 'zh' && voice.bilingualVoice !== false) {
      const cleanedJa = cleanFn(jaText, { language: 'ja' });
      if (cleanedJa) {
        return { text: cleanedJa, style: style || undefined, mood: mood || undefined };
      }
      const cleanedPrimary = cleanFn(text, { language: 'ja' });
      if (cleanedPrimary && hasKanaFn(cleanedPrimary)) {
        return { text: cleanedPrimary, style: style || undefined, mood: mood || undefined };
      }
      // Never feed pure Chinese text to the Japanese Irodori model;
      // if Edge fallback is enabled, route the Chinese line cleanly to Edge-TTS instead of dropping silent.
      const offlineMode = String(voice.offlineFallbackMode || '').trim().toLowerCase();
      const allowEdgeFallback = offlineMode === 'edge' || (offlineMode === '' && Boolean(voice.irodoriFallbackToEdge));
      if (allowEdgeFallback) {
        const cleanedZh = cleanFn(text, { language: 'zh' });
        if (cleanedZh) {
          return { text: cleanedZh, style: style || undefined, mood: mood || undefined, providerOverride: 'edge' };
        }
      }
      return null;
    }

    const rawCandidate = (lang === 'ja' && jaText) ? jaText : (text || jaText);
    const cleaned = cleanFn(rawCandidate, { language: lang });
    if (!cleaned) return null;
    return { text: cleaned, style: style || undefined, mood: mood || undefined };
  }

  function formatAcceleratorForDisplay(acc) {
    return String(acc || '')
      .replace(/CommandOrControl/gi, process.platform === 'darwin' ? 'Cmd' : 'Ctrl')
      .replace(/CmdOrCtrl/gi, process.platform === 'darwin' ? 'Cmd' : 'Ctrl');
  }

  function normalizeAcceleratorKey(acc) {
    const cmdOrCtrl = process.platform === 'darwin' ? 'cmd' : 'ctrl';
    return String(acc || '')
      .trim()
      .toLowerCase()
      .replace(/\bcommandorcontrol\b/g, cmdOrCtrl)
      .replace(/\bcmdorctrl\b/g, cmdOrCtrl)
      .replace(/\bcontrol\b/g, 'ctrl')
      .replace(/\bcommand\b/g, 'cmd')
      .split('+')
      .map((part) => part.trim())
      .filter(Boolean)
      .join('+');
  }

  function handleNotificationClick({ category = null, preferChat = false } = {}) {
    const wasHidden = Boolean(windowManager && !windowManager.isVisible());
    windowManager?.focusFromNotification?.({
      category,
      petId: MAIN_PET_ID,
      preferChat: Boolean(preferChat)
    });
    if (wasHidden) {
      appTray?.refresh();
      emitDeferredBadgeOrFlush();
    }
  }

  function getEffectiveHotkeys(cfg = configStore?.get?.()) {
    const raw = cfg?.hotkeys && typeof cfg.hotkeys === 'object' ? cfg.hotkeys : {};
    return {
      toggleVisible: typeof raw.toggleVisible === 'string' ? raw.toggleVisible.trim() : FALLBACK_HOTKEYS.toggleVisible,
      quickChat: typeof raw.quickChat === 'string' ? raw.quickChat.trim() : FALLBACK_HOTKEYS.quickChat,
      toggleQuiet: typeof raw.toggleQuiet === 'string' ? raw.toggleQuiet.trim() : FALLBACK_HOTKEYS.toggleQuiet,
      toggleClickThrough: typeof raw.toggleClickThrough === 'string' ? raw.toggleClickThrough.trim() : FALLBACK_HOTKEYS.toggleClickThrough
    };
  }

  function emitClickThroughRecoveryHint(cfg = configStore?.get?.()) {
    const hotkeys = getEffectiveHotkeys(cfg);
    const accDisplay = formatAcceleratorForDisplay(hotkeys.toggleClickThrough);
    const lang = cfg?.language === 'ja' ? 'ja' : 'zh';
    const text = lang === 'ja'
      ? (accDisplay
        ? `マウス透過をオンにしましたよぉ！トレイを右クリックか ${accDisplay} で解除できますからね♪`
        : 'マウス透過をオンにしましたよぉ！トレイアイコンを右クリックで解除できますからね♪')
      : (accDisplay
        ? `已开启鼠标穿透，右键托盘或按 ${accDisplay} 可随时取消穿透♪`
        : '已开启鼠标穿透，右键系统托盘图标可随时取消穿透♪');
    windowManager?.sendCommand({
      type: 'recovery-hint',
      petId: MAIN_PET_ID,
      text,
      durationMs: 4800
    });
    notifyService?.notify({
      title: lang === 'ja' ? 'ことね · マウス透過オン' : 'ことね · 已开启鼠标穿透',
      body: text,
      category: 'recovery',
      onClick: () => handleNotificationClick()
    }, { force: true });
  }

  function emitFirstHideRecoveryHint(cfg = configStore?.get?.()) {
    if (hideRecoveryHintShown) return false;
    if (!cfg?.notificationsEnabled) return false;
    const hotkeys = getEffectiveHotkeys(cfg);
    const accDisplay = formatAcceleratorForDisplay(hotkeys.toggleVisible);
    const lang = cfg?.language === 'ja' ? 'ja' : 'zh';
    const body = lang === 'ja'
      ? (accDisplay
        ? `ことねはトレイで待機してますよぉ！クリックか ${accDisplay} でいつでも戻ってきまーす♪`
        : 'ことねはトレイで待機してますよぉ！トレイアイコンをクリックでいつでも戻ってきまーす♪')
      : (accDisplay
        ? `ことね躲进系统托盘啦～点击托盘图标或按 ${accDisplay} 就能随时叫我出来♪`
        : 'ことね躲进系统托盘啦～点击托盘图标就能随时叫我出来♪');
    const shown = Boolean(notifyService?.notify({
      title: lang === 'ja' ? 'ことね · トレイに最小化しました' : 'ことね · 已最小化到托盘',
      body,
      category: 'recovery',
      onClick: () => handleNotificationClick()
    }, { force: true }));
    if (shown) {
      hideRecoveryHintShown = true;
    }
    return shown;
  }

  function emitQuietDeferredBadge() {
    if (!quietMode || quietMode.isQuiet()) return false;
    if (!windowManager?.isVisible?.() || isPowerPaused) return false;
    const items = quietMode.getDeferred?.() || [];
    if (items.length === 0) return false;
    windowManager?.sendCommand({
      type: 'quiet-deferred-badge',
      petId: MAIN_PET_ID,
      count: items.length,
      items,
      voiceText: QUIET_REPORT_VOICE_JA,
      style: 'Warm'
    });
    return true;
  }

  function emitDeferredBadgeOrFlush() {
    if (!emitQuietDeferredBadge()) {
      flushQuietReport().catch(() => {});
    }
  }

  async function flushQuietReport() {
    if (!quietMode || quietMode.isQuiet() || quietReportInFlight) return false;
    if (!windowManager?.isVisible?.() || isPowerPaused) return false;
    if (isPetSleeping()) return false;
    const cfg = configStore.get();
    const report = quietMode.takeReport({ language: cfg.language });
    if (!report) return false;

    quietReportInFlight = true;
    try {
      const text = String(report.summaryText || report.text || '').trim();
      const jaText = String(report.voiceText || report.jaText || '').trim();
      const style = report.style || 'Warm';
      let audioDataUrl = null;
      let voiceFailed = false;

      if (cfg.voice?.enabled && !isPetSleeping()) {
        const voiceRes = await synthesizePreBufferedVoice({
          text,
          jaText,
          style,
          mood: 'warm',
          timeoutMs: PASSIVE_TTS_TIMEOUT_MS,
          priority: 'normal'
        });
        audioDataUrl = voiceRes.audioDataUrl;
        voiceFailed = voiceRes.voiceFailed;
      }

      if (quietMode.isQuiet() || !windowManager?.isVisible?.() || isPowerPaused || isPetSleeping()) {
        return false;
      }

      windowManager?.sendCommand({
        type: 'quiet-report',
        petId: MAIN_PET_ID,
        bubbleId: nextBubbleId(),
        reportId: report.reportId,
        text,
        audioDataUrl,
        voiceFailed,
        durationMs: Math.max(7500, Math.min(14000, 4500 + text.length * 60))
      });
      return true;
    } finally {
      quietReportInFlight = false;
    }
  }

  function applyQuietDuration(rawDuration) {
    if (!quietMode) return null;
    let durationMs = rawDuration;
    if (typeof durationMs === 'string') {
      if (durationMs in QUIET_ACTION_DURATIONS) {
        durationMs = QUIET_ACTION_DURATIONS[durationMs];
      } else if (durationMs === 'indefinite' || durationMs === 'Infinity') {
        durationMs = Infinity;
      } else {
        durationMs = Number(durationMs);
      }
    } else if (durationMs === -1) {
      durationMs = Infinity;
    }
    if (!Number.isFinite(durationMs) && durationMs !== Infinity) {
      durationMs = 0;
    }
    return quietMode.setQuiet(durationMs);
  }

  function handleQuietAction(action) {
    if (typeof action === 'string' && action in QUIET_ACTION_DURATIONS) {
      return applyQuietDuration(QUIET_ACTION_DURATIONS[action]);
    }
    return applyQuietDuration(action);
  }

  function applyPresenceMode(rawMode) {
    if (!quietMode) return null;
    const mode = String(rawMode || 'active').trim().toLowerCase();
    const state = quietMode.setPresenceMode(mode);
    if (mode === 'active' || mode === 'focus') {
      const cur = configStore.get();
      if (cur?.quiet?.presenceMode !== mode) {
        configStore.update({ quiet: { ...(cur.quiet || {}), presenceMode: mode } }, { background: true });
      }
    }
    return state;
  }

  function handleToggleVisibility() {
    const nowVisible = windowManager?.toggleVisibility();
    appTray?.refresh();
    if (nowVisible === false) {
      emitFirstHideRecoveryHint(configStore.get());
    } else if (nowVisible === true) {
      emitDeferredBadgeOrFlush();
    }
    return nowVisible;
  }

  function syncGlobalHotkeys(cfg = configStore?.get?.()) {
    hotkeysSuspended = false;
    try {
      globalShortcut.unregisterAll();
    } catch {
      // Ignore unregister errors during shutdown
    }

    const keys = getEffectiveHotkeys(cfg);
    const seen = new Map(); // normalized accelerator -> first hotkey id
    const nextStatus = {};

    const handlers = {
      toggleVisible: () => {
        handleToggleVisibility();
      },
      quickChat: () => {
        if (windowManager && !windowManager.isVisible()) {
          windowManager.setVisible(true);
          appTray?.refresh();
          emitDeferredBadgeOrFlush();
        }
        if (isPetSleeping()) {
          refuseWhileSleeping();
          return;
        }
        windowManager?.setPetFocusable(MAIN_PET_ID, true, { focus: true });
        windowManager?.sendCommand({ type: 'open-quick-chat', petId: MAIN_PET_ID });
      },
      toggleQuiet: () => {
        if (!quietMode) return;
        const lang = configStore.get()?.language === 'ja' ? 'ja' : 'zh';
        if (quietMode.isQuiet()) {
          const hasDeferred = (quietMode.getDeferred?.() || []).length > 0;
          quietMode.setQuiet(0);
          if (!hasDeferred) {
            windowManager?.sendCommand({
              type: 'recovery-hint',
              petId: MAIN_PET_ID,
              text: lang === 'ja' ? '通知オフを解除しましたよぉ♪' : '免打扰已关闭啦♪',
              durationMs: 2600
            });
          }
        } else {
          quietMode.setQuiet(Infinity);
          windowManager?.sendCommand({
            type: 'recovery-hint',
            petId: MAIN_PET_ID,
            text: lang === 'ja' ? '静かにしてますね 🔕' : '已开启免打扰，ことね先乖乖安静着 🔕',
            durationMs: 2600
          });
        }
      },
      toggleClickThrough: () => {
        const cur = configStore.get();
        const next = configStore.update({ clickThrough: !cur.clickThrough });
        windowManager?.sendConfig(next);
        appTray?.refresh();
        if (next.clickThrough) {
          emitClickThroughRecoveryHint(next);
        }
      }
    };

    for (const [id, accelerator] of Object.entries(keys)) {
      if (!accelerator) {
        nextStatus[id] = { accelerator: '', ok: false, conflict: false, duplicateOf: null };
        continue;
      }
      const normalized = normalizeAcceleratorKey(accelerator);
      if (seen.has(normalized)) {
        nextStatus[id] = {
          accelerator,
          ok: false,
          conflict: false,
          duplicateOf: seen.get(normalized)
        };
        continue;
      }
      seen.set(normalized, id);
      try {
        const ok = globalShortcut.register(accelerator, handlers[id]);
        nextStatus[id] = { accelerator, ok: Boolean(ok), conflict: !ok, duplicateOf: null };
      } catch {
        nextStatus[id] = { accelerator, ok: false, conflict: true, duplicateOf: null };
      }
    }

    hotkeyStatus = nextStatus;
    return hotkeyStatus;
  }

  async function synthesizeVoiceUnified(text, voiceCfgOverride = null, options = {}) {
    const cleanText = String(text || '').trim();
    if (!cleanText || !voiceService) return null;
    const cfg = configStore.get();
    const defaultVoiceName = cfg.language === 'ja' ? 'ja-JP-NanamiNeural' : 'zh-CN-XiaoyiNeural';
    const voiceCfg = {
      ...(cfg.voice || {}),
      ...(voiceCfgOverride && typeof voiceCfgOverride === 'object' ? voiceCfgOverride : {})
    };
    if (!voiceCfg.voiceName) voiceCfg.voiceName = defaultVoiceName;

    const res = await voiceService.synthesize(cleanText, voiceCfg, options);
    if (!res) return null;
    const audioDataUrl = res.audioDataUrl || res.dataUrl || null;
    if (!audioDataUrl) return null;
    return {
      audioDataUrl,
      mimeType: res.mimeType || res.mime || 'audio/wav',
      provider: res.provider || voiceCfg.provider || 'irodori',
      cached: Boolean(res.cached),
      bundled: Boolean(res.bundled),
      buffer: res.buffer || null
    };
  }

  function getSystemIdleSeconds() {
    try {
      const sec = powerMonitor?.getSystemIdleTime?.();
      return Number.isFinite(sec) ? sec : 999;
    } catch {
      return 999;
    }
  }

  function noteProactiveBubble() {
    lastProactiveBubbleAt = Date.now();
  }

  /**
   * Unified main-process proactive interruption arbitrator.
   * Coordinates quiet/focus modes, 45s minimum proactive cooldown, and user continuous typing guard (idle < 2s).
   */
  function evaluateProactiveGate({ kind = 'whisper', manual = false } = {}) {
    if (manual) return { allow: true, reason: 'manual' };
    if (isExiting || isPowerPaused) return { allow: false, reason: 'paused' };
    if (quietMode?.isQuiet?.()) return { allow: false, reason: 'quiet' };
    if (quietMode?.isFocusMode?.()) return { allow: false, reason: 'focus' };

    if (kind === 'whisper') {
      if (Date.now() - lastProactiveBubbleAt < PROACTIVE_MIN_INTERVAL_MS) {
        return { allow: false, reason: 'cooldown' };
      }
      if (getSystemIdleSeconds() < 2) {
        return { allow: false, reason: 'user-busy', retryAfterMs: 15_000 };
      }
    }

    return { allow: true, reason: 'ok' };
  }

  async function synthesizePreBufferedVoice({
    text = '',
    jaText = '',
    style = null,
    mood = null,
    timeoutMs = PASSIVE_TTS_TIMEOUT_MS,
    priority = 'normal',
    voiceCfgOverride = null
  } = {}) {
    const cfg = configStore.get();
    const ttsInput = resolveTtsInput({ text, jaText, style, mood, config: cfg, voiceCfgOverride });
    if (!ttsInput) {
      return { audioDataUrl: null, voiceFailed: false, skipped: true };
    }

    const effectiveOverride = ttsInput.providerOverride
      ? { ...(voiceCfgOverride && typeof voiceCfgOverride === 'object' ? voiceCfgOverride : {}), provider: ttsInput.providerOverride }
      : voiceCfgOverride;

    let timer = null;
    try {
      const res = await Promise.race([
        synthesizeVoiceUnified(ttsInput.text, effectiveOverride, {
          jaText,
          style: ttsInput.style,
          mood: ttsInput.mood,
          priority,
          maxQueueWaitMs: timeoutMs
        }),
        new Promise((resolveTimeout) => {
          timer = setTimeout(() => resolveTimeout(null), timeoutMs);
          timer.unref?.();
        })
      ]);
      if (res?.audioDataUrl) {
        return { audioDataUrl: res.audioDataUrl, voiceFailed: false, skipped: false };
      }
      return { audioDataUrl: null, voiceFailed: true, skipped: false };
    } catch {
      return { audioDataUrl: null, voiceFailed: true, skipped: false };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  function dispatchAsyncVoice({
    petId = MAIN_PET_ID,
    bubbleId,
    text = '',
    jaText = '',
    style = null,
    mood = null,
    priority = 'high',
    maxQueueWaitMs = 15_000,
    voiceCfgOverride = null,
    shouldDeliver = null
  }) {
    if (!bubbleId) return;
    const cfg = configStore.get();
    const ttsInput = resolveTtsInput({ text, jaText, style, mood, config: cfg, voiceCfgOverride });
    if (!ttsInput) {
      windowManager?.sendBubbleAudio(petId, {
        bubbleId,
        audioDataUrl: null,
        voiceFailed: false
      });
      return;
    }
    const effectiveOverride = ttsInput.providerOverride
      ? { ...(voiceCfgOverride && typeof voiceCfgOverride === 'object' ? voiceCfgOverride : {}), provider: ttsInput.providerOverride }
      : voiceCfgOverride;
    Promise.resolve()
      .then(() => synthesizeVoiceUnified(ttsInput.text, effectiveOverride, {
        jaText,
        style: ttsInput.style,
        mood: ttsInput.mood,
        priority,
        maxQueueWaitMs
      }))
      .then((res) => {
        if (typeof shouldDeliver === 'function' && !shouldDeliver()) return;
        if (res?.audioDataUrl) {
          windowManager?.sendBubbleAudio(petId, {
            bubbleId,
            audioDataUrl: res.audioDataUrl,
            voiceFailed: false
          });
        } else {
          windowManager?.sendBubbleAudio(petId, {
            bubbleId,
            audioDataUrl: null,
            voiceFailed: true
          });
        }
      })
      .catch(() => {
        if (typeof shouldDeliver === 'function' && !shouldDeliver()) return;
        windowManager?.sendBubbleAudio(petId, {
          bubbleId,
          audioDataUrl: null,
          voiceFailed: true
        });
      });
  }

  function refuseWhileSleeping() {
    const cfg = configStore.get();
    const lang = cfg.language === 'ja' ? 'ja' : 'zh';
    const pair = pickQuotePair('sleep_refuse', lang) || {
      text: lang === 'ja' ? 'むにゃ……あと5分だけ寝かせてくださいよぉ……' : '唔……让我再睡五分钟嘛制作人……',
      voiceText: 'むにゃ……あと5分だけ寝かせてくださいよぉ……',
      style: 'Whisper'
    };
    const bubbleId = nextBubbleId();
    const wantVoice = Boolean(cfg.voice?.enabled && !quietMode?.isQuiet?.());
    const ttsInput = wantVoice
      ? resolveTtsInput({ text: pair.text, jaText: pair.voiceText, style: pair.style, mood: 'sleep_refuse', config: cfg })
      : null;
    const baseVol = Number.isFinite(cfg.voice?.volume) ? cfg.voice.volume : 0.85;
    windowManager?.sendCommand({
      type: 'say',
      petId: MAIN_PET_ID,
      bubbleId,
      text: pair.text,
      style: pair.style,
      allowWhileSleeping: true,
      hasAnimation: true,
      voicePending: Boolean(ttsInput),
      audioVolume: Math.max(0, Math.min(1, baseVol * 0.55)),
      durationMs: 3800
    });
    if (ttsInput) {
      dispatchAsyncVoice({
        petId: MAIN_PET_ID,
        bubbleId,
        text: pair.text,
        jaText: pair.voiceText,
        style: pair.style,
        mood: 'sleep_refuse',
        priority: 'high'
      });
    }
    return { refused: 'sleeping', text: pair.text };
  }

  function pickLocalWhisperPair(lang, sleeping = false, userBirthday = '') {
    if (typeof pickLocalWhisper === 'function') {
      const pair = pickLocalWhisper(lang, { sleeping, userBirthday });
      if (pair?.text) {
        return {
          text: pair.text,
          jaText: pair.voiceText || '',
          style: pair.style || (sleeping ? 'Whisper' : 'Warm')
        };
      }
    }
    if (sleeping && typeof pickQuotePair === 'function') {
      const pair = pickQuotePair('sleep_mumble', lang);
      if (pair?.text) {
        return { text: pair.text, jaText: pair.voiceText || '', style: pair.style || 'Whisper' };
      }
    }
    const fallbackJa = sleeping
      ? 'むにゃ……お姉ちゃんガンバるからなぁ……ちびども、いい子にしてろよ～……'
      : 'プロデューサー、ひと段落したらちゃんと水分取ってくださいね？ 倒れられたら困りますから！';
    const fallbackZh = sleeping
      ? '唔嗯……姐姐会努力的啦……小不点们要乖乖的哦……'
      : '制作人忙完这阵记得喝口水哦——才不是担心你，你累倒了谁带我赚大钱呀！';
    return {
      text: lang === 'ja' ? fallbackJa : fallbackZh,
      jaText: fallbackJa,
      style: sleeping ? 'Whisper' : 'Warm'
    };
  }

  function scheduleProactiveRetry(delayMs, fn) {
    if (proactiveRetryTimer || isExiting) return;
    proactiveRetryTimer = setTimeout(() => {
      proactiveRetryTimer = null;
      if (isExiting || isBackgroundPaused()) return;
      Promise.resolve().then(fn).catch(() => {});
    }, Math.max(3000, delayMs));
    proactiveRetryTimer.unref?.();
  }

  async function runWhisper({ manual = false, localOnly = false } = {}) {
    const cfg = configStore.get();
    const sleeping = isPetSleeping();
    if (sleeping && manual) {
      return refuseWhileSleeping();
    }
    if (!manual) {
      const gate = evaluateProactiveGate({ kind: sleeping ? 'sleep-talk' : 'whisper', manual: false });
      if (!gate.allow) {
        if (gate.reason === 'user-busy' && gate.retryAfterMs && !sleeping) {
          scheduleProactiveRetry(gate.retryAfterMs, () => runWhisper({ manual: false, localOnly }));
        }
        return { skipped: gate.reason };
      }
    }

    const bilingualVoice = isBilingualIrodoriMode(cfg);
    const userBirthday = cfg.ai?.userBirthday || '';
    let text = '';
    let jaText = '';
    let style = null;
    let memeUrl = null;
    let llmAction = null;

    // Sleep-talk always uses local quotes so sleeping NEVER burns LLM API quota
    const useLlm = !localOnly && !sleeping && Boolean(cfg.ai?.enabled && cfg.ai?.apiKey);
    if (useLlm) {
      try {
        const res = await aiService.whisper({
          petId: MAIN_PET_ID,
          sleeping,
          bilingualVoice,
          context: { bilingualVoice }
        });
        text = res?.text || '';
        jaText = res?.jaText || '';
        style = res?.style || null;
        memeUrl = res?.memeUrl || null;
        llmAction = res?.action || null;
      } catch {
        const fallback = pickLocalWhisperPair(cfg.language, sleeping, userBirthday);
        text = fallback.text;
        jaText = fallback.jaText;
        style = fallback.style;
      }
    } else {
      const fallback = pickLocalWhisperPair(cfg.language, sleeping, userBirthday);
      text = fallback.text;
      jaText = fallback.jaText;
      style = fallback.style;
    }
    if (!text) {
      const fallback = pickLocalWhisperPair(cfg.language, sleeping, userBirthday);
      text = fallback.text;
      jaText = fallback.jaText;
      style = fallback.style;
    }

    const wantVoice = manual
      ? Boolean(cfg.voice?.enabled && !sleeping)
      : Boolean(cfg.voice?.enabled && cfg.voice?.voiceWhisperEnabled && !sleeping);
    const action = sleeping
      ? undefined
      : (llmAction || pickActionForSpeakingStyle(style, {
          actions: casualSkinPack?.actions,
          pools: casualSkinPack?.pools
        }));
    const mood = sleeping ? 'sleep' : (style || action || 'playful');
    const bubbleId = nextBubbleId();

    if (manual) {
      const ttsInput = wantVoice ? resolveTtsInput({ text, jaText, style, mood, config: cfg }) : null;
      windowManager?.sendCommand({
        type: 'say',
        petId: MAIN_PET_ID,
        bubbleId,
        text,
        style,
        action,
        memeUrl,
        voicePending: Boolean(ttsInput),
        durationMs: 5200
      });
      if (ttsInput) {
        dispatchAsyncVoice({
          petId: MAIN_PET_ID,
          bubbleId,
          text,
          jaText,
          style,
          mood,
          priority: 'high'
        });
      }
      return { text, jaText, style, memeUrl };
    }

    // Passive auto-whisper: synthesize audio first so bubble + voice + action land together in one frame
    let audioDataUrl = null;
    let voiceFailed = false;
    if (wantVoice) {
      const voiceRes = await synthesizePreBufferedVoice({
        text,
        jaText,
        style,
        mood,
        timeoutMs: PASSIVE_TTS_TIMEOUT_MS,
        priority: 'normal'
      });
      audioDataUrl = voiceRes.audioDataUrl;
      voiceFailed = voiceRes.voiceFailed;
    }

    if (isBackgroundPaused() || quietMode?.isQuiet?.() || (!sleeping && quietMode?.isFocusMode?.())) {
      return { text, jaText, style, memeUrl, skipped: 'paused-or-quiet' };
    }

    noteProactiveBubble();
    windowManager?.sendCommand({
      type: 'say',
      petId: MAIN_PET_ID,
      bubbleId,
      text,
      style,
      action,
      memeUrl,
      audioDataUrl,
      voicePending: false,
      voiceFailed,
      allowWhileSleeping: sleeping,
      isAutoWhisper: true,
      durationMs: 5200
    });
    return { text, jaText, style, memeUrl };
  }

  function beginChatThinking(source = 'chat', durationMs = 30_000) {
    if (isExiting || isPetSleeping()) return () => {};
    activeChatThinkingCount += 1;
    windowManager?.sendCommand({
      type: 'thinking-start',
      petId: MAIN_PET_ID,
      durationMs,
      source
    });
    let released = false;
    return ({ handedOffToSay = false, reason = 'done' } = {}) => {
      if (released) return;
      released = true;
      activeChatThinkingCount = Math.max(0, activeChatThinkingCount - 1);
      if (!handedOffToSay && activeChatThinkingCount === 0 && !isExiting) {
        windowManager?.sendCommand({
          type: 'thinking-end',
          petId: MAIN_PET_ID,
          reason
        });
      }
    };
  }

  function emitChatReplyToPet(cfg, res) {
    if (isPetSleeping()) return false;
    const replyText = res?.reply?.text || '';
    const replyJaText = res?.reply?.jaText || res?.jaText || '';
    const replyStyle = res?.reply?.style || res?.style || null;
    const replyMeme = res?.reply?.memeUrl || null;
    const replyAction = res?.reply?.action || pickActionForSpeakingStyle(replyStyle, {
      actions: casualSkinPack?.actions,
      pools: casualSkinPack?.pools
    });
    if (!replyText && !replyMeme && !replyAction) return false;

    const wantVoice = Boolean(cfg.voice?.enabled && (replyText || replyJaText));
    const mood = replyStyle || replyAction || 'happy';
    const ttsInput = wantVoice
      ? resolveTtsInput({ text: replyText, jaText: replyJaText, style: replyStyle, mood, config: cfg })
      : null;
    const bubbleId = nextBubbleId();
    windowManager?.sendCommand({
      type: 'say',
      petId: MAIN_PET_ID,
      bubbleId,
      text: replyText,
      style: replyStyle,
      action: replyAction,
      memeUrl: replyMeme,
      voicePending: Boolean(ttsInput),
      durationMs: 5600
    });
    if (ttsInput) {
      dispatchAsyncVoice({
        petId: MAIN_PET_ID,
        bubbleId,
        text: replyText,
        jaText: replyJaText,
        style: replyStyle,
        mood,
        priority: 'high'
      });
    }
    return true;
  }

  function formatChatErrorResult(err) {
    if (err?.name === 'AbortError' || err?.code === 'ABORTED') {
      return { error: '已停止生成', aborted: true, code: 'ABORTED' };
    }
    if (err?.code === 'provider-missing') {
      return {
        error: '尚未配置 AI API Key / 模型，请在「设置 → 对话与人设」中填写。',
        code: 'NO_API_KEY'
      };
    }
    return {
      error: err?.message || '请求失败',
      code: err?.code || 'CHAT_ERROR'
    };
  }

  async function handleChatSend({ text, imageDataUrl } = {}) {
    const cfg = configStore.get();
    if (!cfg.ai?.enabled) {
      return {
        error: '尚未开启 AI 对话开关，请在「设置 → 对话与人设」中启用 AI 功能。',
        code: 'AI_DISABLED'
      };
    }
    if (!String(cfg.ai?.apiKey || '').trim()) {
      return {
        error: '尚未配置 AI API Key / 模型，请在「设置 → 对话与人设」中填写。',
        code: 'NO_API_KEY'
      };
    }
    const releaseThinking = beginChatThinking('chat');
    try {
      const bilingualVoice = isBilingualIrodoriMode(cfg);
      const res = await aiService.chat({
        petId: MAIN_PET_ID,
        text,
        imageDataUrl,
        bilingualVoice,
        context: { bilingualVoice }
      });
      const emitted = emitChatReplyToPet(cfg, res);
      releaseThinking({ handedOffToSay: emitted, reason: emitted ? 'say' : 'empty' });
      windowManager?.broadcastChatHistoryUpdated?.({ petId: MAIN_PET_ID, history: res?.history });
      return res;
    } catch (err) {
      const isAborted = err?.name === 'AbortError' || err?.code === 'ABORTED';
      releaseThinking({ handedOffToSay: false, reason: isAborted ? 'aborted' : 'error' });
      return formatChatErrorResult(err);
    }
  }

  async function handleChatSendStream({ text, imageDataUrl, requestId = null } = {}) {
    const cfg = configStore.get();
    if (!cfg.ai?.enabled) {
      return {
        error: '尚未开启 AI 对话开关，请在「设置 → 对话与人设」中启用 AI 功能。',
        code: 'AI_DISABLED'
      };
    }
    if (!String(cfg.ai?.apiKey || '').trim()) {
      return {
        error: '尚未配置 AI API Key / 模型，请在「设置 → 对话与人设」中填写。',
        code: 'NO_API_KEY'
      };
    }

    const reqId = String(requestId || `cs_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`);
    const controller = new AbortController();
    activeChatStreams.set(reqId, controller);
    const releaseThinking = beginChatThinking('chat-stream');
    activeChatThinkingReleasers.set(reqId, releaseThinking);
    try {
      const bilingualVoice = isBilingualIrodoriMode(cfg);
      const res = typeof aiService.chatStream === 'function'
        ? await aiService.chatStream({
            petId: MAIN_PET_ID,
            text,
            imageDataUrl,
            bilingualVoice,
            context: { bilingualVoice },
            signal: controller.signal,
            onDelta: ({ delta, fullText } = {}) => {
              if (controller.signal.aborted) return;
              windowManager?.sendChatStreamChunk?.({
                requestId: reqId,
                petId: MAIN_PET_ID,
                delta: delta || '',
                fullText: fullText || '',
                text: fullText || ''
              });
            }
          })
        : await aiService.chat({
            petId: MAIN_PET_ID,
            text,
            imageDataUrl,
            bilingualVoice,
            context: { bilingualVoice },
            signal: controller.signal
          });
      if (controller.signal.aborted) {
        releaseThinking({ handedOffToSay: false, reason: 'aborted' });
        return { error: '已停止生成', aborted: true, code: 'ABORTED' };
      }
      const emitted = emitChatReplyToPet(cfg, res);
      releaseThinking({ handedOffToSay: emitted, reason: emitted ? 'say' : 'empty' });
      windowManager?.broadcastChatHistoryUpdated?.({ petId: MAIN_PET_ID, history: res?.history });
      return res;
    } catch (err) {
      if (controller.signal.aborted) {
        releaseThinking({ handedOffToSay: false, reason: 'aborted' });
        return { error: '已停止生成', aborted: true, code: 'ABORTED' };
      }
      const isAborted = err?.name === 'AbortError' || err?.code === 'ABORTED';
      releaseThinking({ handedOffToSay: false, reason: isAborted ? 'aborted' : 'error' });
      return formatChatErrorResult(err);
    } finally {
      if (activeChatStreams.get(reqId) === controller) {
        activeChatStreams.delete(reqId);
      }
      if (activeChatThinkingReleasers.get(reqId) === releaseThinking) {
        activeChatThinkingReleasers.delete(reqId);
      }
    }
  }

  function scheduleBackgroundTimers() {
    clearInterval(whisperTimer);
    clearInterval(sleepTalkTimer);
    whisperTimer = null;
    sleepTalkTimer = null;

    const cfg = configStore.get();
    const whisperSec = Math.max(30, Number(cfg.eventsRefreshSec?.whisper) || 300);
    const sleepTalkSec = Math.max(60, Number(cfg.eventsRefreshSec?.sleepTalk) || 900);

    whisperTimer = setInterval(() => {
      if (isBackgroundPaused() || quietMode?.isQuiet?.() || quietMode?.isFocusMode?.()) return;
      const cur = configStore.get();
      if (!cur.ai?.enabled || !cur.ai?.apiKey) return;
      if (cur.pets?.[0]?.whisperEnabled === false || isPetSleeping()) return;
      runWhisper({ manual: false }).catch(() => {});
    }, whisperSec * 1000);
    whisperTimer.unref?.();

    // Sleep-talk is opt-in (default OFF) and uses local offline quotes (never burns LLM API quota)
    if (cfg.ai?.sleepTalkEnabled === true) {
      sleepTalkTimer = setInterval(() => {
        if (isBackgroundPaused() || quietMode?.isQuiet?.() || quietMode?.isFocusMode?.()) return;
        const cur = configStore.get();
        if (cur.ai?.sleepTalkEnabled !== true) return;
        if (!isPetSleeping()) return;
        runWhisper({ manual: false, localOnly: true }).catch(() => {});
      }, sleepTalkSec * 1000);
      sleepTalkTimer.unref?.();
    }
  }

  function buildMenuHandlers() {
    return {
      openQuickChat() {
        if (isPetSleeping()) {
          refuseWhileSleeping();
          return;
        }
        windowManager?.setPetFocusable(MAIN_PET_ID, true, { focus: true });
        windowManager?.sendCommand({ type: 'open-quick-chat', petId: MAIN_PET_ID });
      },
      openChat(_petId = MAIN_PET_ID, imageDataUrl = null) {
        if (isPetSleeping()) {
          refuseWhileSleeping();
          return;
        }
        windowManager?.openChatWindow(MAIN_PET_ID, imageDataUrl);
      },
      openSettings(tabName = null) {
        windowManager?.openSettingsWindow(tabName || null);
      },
      checkUpdate() {
        const st = updaterService?.getState?.();
        if (st?.status === 'ready') {
          updaterService?.applyUpdateAndRestart?.({
            onBeforeExit: () => cleanupAndExit()
          });
          return;
        }
        windowManager?.openSettingsWindow('update');
        updaterService?.checkForUpdates?.({ silent: false }).catch(() => {});
      },
      triggerWhisper() {
        runWhisper({ manual: true }).catch(() => {});
      },
      triggerAction(actionId) {
        windowManager?.sendCommand({
          type: 'action',
          petId: MAIN_PET_ID,
          action: actionId,
          oneShot: actionId !== 'idle'
        });
      },
      toggleSleep() {
        windowManager?.sendCommand({ type: 'toggle-sleep', petId: MAIN_PET_ID });
      },
      setScale(value) {
        const cfg = configStore.get();
        const newSize = Math.round(BASE_PET_SIZE * value);
        const basePet = cfg.pets?.[0] || { id: MAIN_PET_ID, name: 'ことね', skin: 'casual' };
        const next = configStore.update({
          scale: value,
          pets: [{ ...basePet, id: MAIN_PET_ID, skin: 'casual', size: newSize }]
        }, { preservePositions: true });
        windowManager?.sendConfig(next);
        appTray?.refresh();
      },
      setLanguage(lang) {
        const cfg = configStore.update({ language: lang });
        windowManager?.sendConfig(cfg);
        appTray?.refresh();
      },
      toggleConfig(key) {
        const current = configStore.get();
        const cfg = configStore.update({ [key]: !current[key] });
        if (key === 'autoStart') syncAutoStart(cfg.autoStart);
        windowManager?.sendConfig(cfg);
        appTray?.refresh();
        if (key === 'clickThrough' && cfg.clickThrough) {
          emitClickThroughRecoveryHint(cfg);
        }
      },
      toggleVisibility() {
        handleToggleVisibility();
      },
      handleQuietAction(action) {
        return handleQuietAction(action);
      },
      setPresenceMode(mode) {
        return applyPresenceMode(mode);
      },
      setQuietMode(durationMsOrAction) {
        return applyQuietDuration(durationMsOrAction);
      },
      setQuiet(durationMsOrAction) {
        return applyQuietDuration(durationMsOrAction);
      },
      onQuietAction(action) {
        return handleQuietAction(action);
      },
      quietAction(action) {
        return handleQuietAction(action);
      },
      resetPosition() {
        const pet = configStore.get().pets?.[0];
        windowManager?.resetPosition(pet?.size || BASE_PET_SIZE);
      },
      quit() {
        app.quit();
      }
    };
  }

  app.on('second-instance', () => {
    const lang = configStore?.get?.()?.language === 'ja' ? 'ja' : 'zh';
    if (windowManager && !windowManager.isVisible()) {
      windowManager.setVisible(true);
      appTray?.refresh();
      emitDeferredBadgeOrFlush();
      return;
    }
    if (windowManager) {
      windowManager.focusFromNotification?.({ petId: MAIN_PET_ID, preferChat: false });
      const win = windowManager.getWindow?.();
      if (win && !win.isDestroyed()) {
        try { win.moveTop?.(); } catch { /* ignore */ }
      }
      windowManager.sendCommand({
        type: 'recovery-hint',
        petId: MAIN_PET_ID,
        text: lang === 'ja' ? 'ことね、ここにいますよー♪' : 'ことね在这里哦～♪',
        durationMs: 2400
      });
    }
  });

  app.whenReady().then(async () => {
    const userData = app.getPath('userData');
    configStore = createConfigStore(userData);
    casualSkinPack = loadCasualSkinPack(skinsDir);

    voiceService = createVoiceService({ cacheDir: join(userData, 'tts-cache'), bundledVoiceDir, projectRoot });
    irodoriManager = createIrodoriManager({
      baseDir: app.isPackaged ? dirname(process.execPath) : projectRoot,
      logger: console,
      onReady: () => {
        startBackgroundPrecache();
      }
    });
    quietMode = createQuietMode({
      dataDir: userData,
      autoConfig: configStore.get().quiet,
      envProbe: process.platform === 'win32' ? createWindowsEnvProbe() : null,
      onChange: (state, meta = {}) => {
        appTray?.refresh();
        windowManager?.setAutoQuietSuppressed?.(Boolean(state?.autoActive));
        windowManager?.broadcastQuietState?.(state);
        windowManager?.broadcastPresenceMode?.({
          mode: state?.presenceMode || 'active',
          ...state
        });
        if (meta?.exited && !state?.active) {
          emitQuietDeferredBadge();
        }
      }
    });
    notifyService = createNotifyService({
      getConfig: () => configStore.get(),
      isHostFocused: () => windowManager?.isAnyAppWindowFocused(),
      isPetVisible: () => Boolean(windowManager?.isVisible?.()),
      onClick: (meta) => handleNotificationClick(meta || {})
    });
    aiService = createAiService({
      dataDir: userData,
      getConfig: () => configStore.get(),
      getSkin: () => casualSkinPack
    });
    updaterService = createUpdaterService({
      currentVersion: app.getVersion(),
      electronVersion: process.versions.electron || '35.0.0',
      installDir: app.isPackaged ? dirname(process.execPath) : projectRoot,
      userDataDir: userData,
      exePath: process.execPath,
      isPackaged: app.isPackaged,
      onStateChange: (nextState) => {
        windowManager?.broadcastUpdateState?.(nextState);
        appTray?.refresh?.();
      }
    });

    // Fire-and-forget local Irodori-TTS background startup before window render
    maybeAutoStartIrodori(configStore.get().voice);

    protocol.handle(SKIN_PROTOCOL, async (request) => {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return new Response(null, { status: 405 });
      }
      const absPath = casualSkinPack?.staticRoutes?.get(request.url) || null;
      if (!absPath) return new Response(null, { status: 404 });

      try {
        const st = await stat(absPath);
        const total = st.size;
        const contentType = mimeTypeForPath(absPath);
        const etag = `"${st.size}-${Math.trunc(st.mtimeMs)}"`;
        const baseHeaders = {
          'Content-Type': contentType,
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'public, max-age=3600',
          ETag: etag
        };
        if (request.method === 'HEAD') {
          return new Response(null, { status: 200, headers: { ...baseHeaders, 'Content-Length': String(total) } });
        }

        const rangeHeader = request.headers.get('range');
        if (rangeHeader) {
          const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
          if (match) {
            let start = match[1] ? Number(match[1]) : 0;
            let end = match[2] ? Number(match[2]) : total - 1;
            if (!match[1] && match[2]) {
              const suffix = Number(match[2]);
              start = Math.max(0, total - suffix);
              end = total - 1;
            }
            if (start < 0 || start >= total || end < start) {
              return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${total}` } });
            }
            end = Math.min(end, total - 1);
            const stream = Readable.toWeb(createReadStream(absPath, { start, end }));
            return new Response(stream, {
              status: 206,
              headers: {
                ...baseHeaders,
                'Content-Range': `bytes ${start}-${end}/${total}`,
                'Content-Length': String(end - start + 1)
              }
            });
          }
        }

        const stream = Readable.toWeb(createReadStream(absPath));
        return new Response(stream, {
          status: 200,
          headers: { ...baseHeaders, 'Content-Length': String(total) }
        });
      } catch {
        return new Response(null, { status: 404 });
      }
    });

    const menuHandlers = buildMenuHandlers();

    windowManager = createWindowManager({
      configStore,
      getSkin: () => casualSkinPack,
      getRuntimeState: () => runtimeState,
      getQuietState: () => quietMode?.getState?.() || null,
      getUpdateState: () => updaterService?.getState?.() || null,
      menuHandlers,
      dpi,
      onPowerPauseChange: ({ paused, reason }) => {
        isPowerPaused = Boolean(paused);
        if (isPowerPaused && (reason === 'suspend' || reason === 'lock-screen')) {
          quietMode?.stopEnvMonitor?.();
        } else if (!isPowerPaused) {
          quietMode?.startEnvMonitor?.();
          emitDeferredBadgeOrFlush();
        }
      },
      onSettingsClosed: () => {
        if (!isExiting && hotkeysSuspended) {
          syncGlobalHotkeys(configStore.get());
        }
      }
    });

    async function applyConfigChange(prevCfg, nextCfg) {
      syncAutoStart(nextCfg.autoStart);
      if (nextCfg?.quiet) {
        quietMode?.updateAutoConfig?.(nextCfg.quiet);
      }

      windowManager.sendConfig(nextCfg);
      syncGlobalHotkeys(nextCfg);
      appTray?.refresh();
      scheduleBackgroundTimers();

      if (!prevCfg?.clickThrough && nextCfg?.clickThrough) {
        emitClickThroughRecoveryHint(nextCfg);
      }

      const prevVoice = prevCfg?.voice || {};
      const nextVoice = nextCfg?.voice || {};
      const nextIsIrodori = (nextVoice.provider || 'irodori') === 'irodori';
      const wantsIrodori = nextIsIrodori && nextVoice.autoStartIrodori !== false;
      const voiceChangedForIrodori =
        prevVoice.provider !== nextVoice.provider ||
        prevVoice.autoStartIrodori !== nextVoice.autoStartIrodori ||
        prevVoice.irodoriUrl !== nextVoice.irodoriUrl ||
        prevVoice.irodoriPythonPath !== nextVoice.irodoriPythonPath ||
        prevVoice.irodoriServerScript !== nextVoice.irodoriServerScript;

      if (!nextIsIrodori || nextVoice.precacheEnabled === false) {
        stopBackgroundPrecache();
      } else if (
        (prevVoice.provider !== nextVoice.provider || prevVoice.precacheEnabled === false) &&
        ['running', 'external-running'].includes(irodoriManager?.getStatus?.()?.state)
      ) {
        startBackgroundPrecache(nextVoice);
      }

      if (wantsIrodori && voiceChangedForIrodori) {
        maybeAutoStartIrodori(nextVoice);
      }
    }

    // Core single-pet window IPC
    ipcMain.handle('pet:bootstrap', () => {
      const currentCfg = configStore.get();
      const desktop = windowManager.getDesktopGeometry();
      const petCfg = currentCfg.pets?.[0] || { id: MAIN_PET_ID, name: 'ことね', skin: 'casual', size: BASE_PET_SIZE };
      const serializedSkin = serializeSkinForRenderer(casualSkinPack);
      return {
        petId: MAIN_PET_ID,
        petConfig: petCfg,
        config: currentCfg,
        skin: serializedSkin,
        skinsById: { [casualSkinPack.id]: serializedSkin },
        display: windowManager.getActiveDisplayInfo(),
        desktop,
        initialPosition: windowManager.getInitialPosition(),
        quietState: quietMode?.getState?.() || null,
        deferred: quietMode?.getDeferred?.() || []
      };
    });

    ipcMain.on('pet:set-bounds', (_evt, payload) => windowManager.updatePetBounds(payload));
    ipcMain.on('pet:set-interactive', (_evt, payload) => windowManager.setInteractiveFromRenderer(payload));
    ipcMain.on('pet:hit-regions', (_evt, payload) => {
      if (payload && !Array.isArray(payload) && typeof payload === 'object') {
        windowManager.setHitRegions({
          petId: MAIN_PET_ID,
          rects: payload.rects,
          dragging: payload.dragging,
          busyUi: payload.busyUi,
          edgePeekSide: payload.edgePeekSide ?? null
        });
      } else {
        windowManager.setHitRegions(payload);
      }
    });
    ipcMain.on('pet:request-focus', () => windowManager.requestKeyboardFocus(MAIN_PET_ID));
    ipcMain.handle('pet:set-focusable', (_evt, payload) => {
      if (typeof payload === 'boolean') {
        return windowManager.setPetFocusable(MAIN_PET_ID, payload, {
          focus: payload,
          ...(payload ? {} : { keepFocusable: false })
        });
      }
      const opts = { focus: Boolean(payload?.focus) };
      if (typeof payload?.keepFocusable === 'boolean') {
        opts.keepFocusable = payload.keepFocusable;
      }
      return windowManager.setPetFocusable(MAIN_PET_ID, Boolean(payload?.focusable), opts);
    });
    ipcMain.on('audio:claim', (_evt, payload) => {
      const channelId = typeof payload === 'string' ? payload : (payload?.channelId ?? null);
      windowManager.broadcastAudioStop(channelId);
    });

    ipcMain.on('pet:position', (_evt, pos) => {
      if (!pos || !Number.isFinite(pos.x) || !Number.isFinite(pos.y)) return;
      const rx = Math.round(pos.x);
      const ry = Math.round(pos.y);
      runtimeState.x = rx;
      runtimeState.y = ry;
      const cfg = configStore.get();
      const targetPet = cfg.pets?.[0];
      const petSize = targetPet?.size || BASE_PET_SIZE;
      const nextPos = typeof windowManager.serializePetPosition === 'function'
        ? windowManager.serializePetPosition(rx, ry, petSize)
        : { space: 'hull', x: rx, y: ry };
      const prev = targetPet?.position;
      if (
        prev &&
        prev.space === nextPos.space &&
        prev.x === nextPos.x &&
        prev.y === nextPos.y &&
        prev.displayId === nextPos.displayId
      ) {
        return;
      }
      configStore.updatePet(MAIN_PET_ID, { position: nextPos }, { background: true });
    });

    ipcMain.on('pet:runtime-state', (_evt, snapshot) => {
      if (!snapshot || typeof snapshot !== 'object') return;
      const prevSleep = isPetSleeping();
      runtimeState.petsState = {
        [MAIN_PET_ID]: {
          sleeping: Boolean(snapshot.sleeping),
          action: snapshot.action || 'idle',
          dragging: Boolean(snapshot.dragging)
        }
      };
      runtimeState = {
        ...runtimeState,
        ...snapshot,
        petsState: runtimeState.petsState
      };
      if (prevSleep !== runtimeState.sleeping) appTray?.refresh();
      if (prevSleep && !isPetSleeping()) {
        emitDeferredBadgeOrFlush();
      }
    });

    ipcMain.on('pet:context-menu', () => windowManager.popupContextMenu());
    ipcMain.on('pet:open-chat', (_evt, payload) => {
      const imageDataUrl = typeof payload === 'object' ? (payload?.imageDataUrl || null) : null;
      if (isPetSleeping()) {
        refuseWhileSleeping();
        return;
      }
      windowManager.openChatWindow(MAIN_PET_ID, imageDataUrl);
    });
    ipcMain.on('pet:open-settings', (_evt, payload) => {
      const tab = typeof payload === 'string' ? payload : (payload?.tab || null);
      windowManager.openSettingsWindow(tab);
    });
    ipcMain.on('settings:open-tab', (_evt, payload) => {
      const tab = typeof payload === 'string' ? payload : (payload?.tab || null);
      windowManager.openSettingsWindow(tab);
    });
    ipcMain.on('chat:ready', () => windowManager.handleChatReady());

    // Chat & Whisper IPC
    ipcMain.handle('chat:history', () => aiService.getHistory(MAIN_PET_ID));
    ipcMain.handle('chat:clear', (_evt, { ids } = {}) => {
      const hist = aiService.clearHistory(MAIN_PET_ID, ids);
      windowManager.broadcastChatHistoryUpdated?.({ petId: MAIN_PET_ID, history: hist });
      return hist;
    });
    ipcMain.handle('chat:delete-round', (_evt, { roundIndex } = {}) => {
      const hist = typeof aiService.deleteRound === 'function'
        ? aiService.deleteRound(MAIN_PET_ID, roundIndex)
        : aiService.getHistory(MAIN_PET_ID);
      windowManager.broadcastChatHistoryUpdated?.({ petId: MAIN_PET_ID, history: hist });
      return hist;
    });
    ipcMain.handle('chat:whisper', () => runWhisper({ manual: true }));
    ipcMain.handle('chat:send', (_evt, payload) => handleChatSend(payload));
    ipcMain.handle('chat:send-stream', (_evt, payload) => handleChatSendStream(payload));
    ipcMain.handle('chat:cancel', (_evt, payload) => {
      const reqId = typeof payload === 'string' ? payload : payload?.requestId;
      const ctrl = reqId ? activeChatStreams.get(reqId) : null;
      const releaseThinking = reqId ? activeChatThinkingReleasers.get(reqId) : null;
      if (releaseThinking) {
        activeChatThinkingReleasers.delete(reqId);
        releaseThinking({ handedOffToSay: false, reason: 'aborted' });
      }
      if (ctrl) {
        try { ctrl.abort(); } catch { /* ignore */ }
        activeChatStreams.delete(reqId);
        return { ok: true, aborted: true };
      }
      return { ok: true, aborted: false };
    });

    // Voice & Local Irodori-TTS IPC
    ipcMain.handle('voice:list', () => voiceService.listVoices());
    const handleVoiceSpeak = async (_evt, payload = {}) => {
      const cfg = configStore.get();
      const { text, jaText, voiceText, style, mood, bypassBundled, voiceCfg, ...overrides } = payload || {};
      const mergedOverride = voiceCfg ? { ...voiceCfg, ...overrides } : overrides;
      const resolvedJa = jaText || voiceText || '';
      const ttsInput = resolveTtsInput({
        text: text || '',
        jaText: resolvedJa,
        style,
        mood,
        config: cfg,
        voiceCfgOverride: mergedOverride
      });
      if (!ttsInput) {
        throw new Error('当前使用日语 Irodori 语音引擎，该条文本缺少日语配音轨');
      }
      const res = await synthesizeVoiceUnified(ttsInput.text, mergedOverride, {
        jaText: resolvedJa,
        style: ttsInput.style,
        mood: ttsInput.mood,
        bypassBundled: bypassBundled === true,
        priority: 'high'
      });
      if (!res) {
        throw new Error('语音合成失败或引擎不可用');
      }
      return {
        cached: res.cached,
        bundled: Boolean(res.bundled),
        dataUrl: res.audioDataUrl,
        audioDataUrl: res.audioDataUrl,
        mimeType: res.mimeType,
        provider: res.provider,
        volume: cfg.voice?.volume ?? 0.85
      };
    };
    ipcMain.handle('voice:speak', handleVoiceSpeak);
    ipcMain.handle('voice:test', handleVoiceSpeak);
    ipcMain.handle('voice:speak-quote', async (_evt, payload = {}) => {
      const cfg = configStore.get();
      if (!cfg.voice?.enabled || cfg.voice?.quoteVoiceEnabled === false) {
        return { audioDataUrl: null, voiceFailed: false, disabled: true };
      }
      if (quietMode?.isQuiet?.() && !payload?.allowInQuiet) {
        return { audioDataUrl: null, voiceFailed: false, quiet: true };
      }
      const { text = '', voiceText = '', jaText = '', style = null, mood = null } = payload || {};
      const resolvedJa = jaText || voiceText || '';
      const ttsInput = resolveTtsInput({
        text,
        jaText: resolvedJa,
        style,
        mood,
        config: cfg
      });
      if (!ttsInput) {
        return { audioDataUrl: null, voiceFailed: false, skipped: true };
      }

      // Latest-token deduplication: drop superseded clicks immediately from the GPU queue
      if (activeQuoteVoice?.controller) {
        try { activeQuoteVoice.controller.abort(); } catch { /* ignore */ }
      }
      const quoteVoiceToken = ++quoteVoiceSeq;
      const controller = new AbortController();
      activeQuoteVoice = { token: quoteVoiceToken, controller };

      try {
        const res = await synthesizeVoiceUnified(ttsInput.text, null, {
          jaText: resolvedJa,
          style: ttsInput.style,
          mood: ttsInput.mood,
          priority: 'high',
          maxQueueWaitMs: 8_000,
          signal: controller.signal
        });
        if (activeQuoteVoice?.token !== quoteVoiceToken || controller.signal.aborted) {
          return { audioDataUrl: null, voiceFailed: false, superseded: true };
        }
        if (quietMode?.isQuiet?.() && !payload?.allowInQuiet) {
          return { audioDataUrl: null, voiceFailed: false, quiet: true };
        }
        if (res?.audioDataUrl) {
          return {
            audioDataUrl: res.audioDataUrl,
            voiceFailed: false,
            cached: Boolean(res.cached),
            bundled: Boolean(res.bundled),
            volume: cfg.voice?.volume ?? 0.85
          };
        }
        return { audioDataUrl: null, voiceFailed: true };
      } catch {
        if (activeQuoteVoice?.token !== quoteVoiceToken || controller.signal.aborted) {
          return { audioDataUrl: null, voiceFailed: false, superseded: true };
        }
        return { audioDataUrl: null, voiceFailed: true };
      } finally {
        if (activeQuoteVoice?.token === quoteVoiceToken) {
          activeQuoteVoice = null;
        }
      }
    });

    ipcMain.handle('voice:irodori-health', async (_evt, url) => {
      const targetUrl = url || configStore.get().voice?.irodoriUrl;
      try {
        if (typeof voiceService.checkIrodoriHealth === 'function') {
          const res = await voiceService.checkIrodoriHealth(targetUrl);
          irodoriManager?.noteHealthCheck?.(targetUrl, res);
          return {
            ...res,
            managerStatus: irodoriManager?.getStatus?.() || null
          };
        }
        return {
          ok: false,
          error: 'Irodori health check unavailable',
          managerStatus: irodoriManager?.getStatus?.() || null
        };
      } catch (err) {
        return {
          ok: false,
          error: err?.message || String(err),
          managerStatus: irodoriManager?.getStatus?.() || null
        };
      }
    });
    ipcMain.handle('voice:irodori-start', async (_evt, voiceOverride = null) => {
      if (!irodoriManager) {
        return { state: 'error', lastError: 'Irodori manager unavailable' };
      }
      const mergedVoice = {
        ...(configStore.get().voice || {}),
        ...(voiceOverride && typeof voiceOverride === 'object' ? voiceOverride : {})
      };
      return await irodoriManager.ensureStarted(mergedVoice);
    });
    ipcMain.handle('voice:irodori-status', () => irodoriManager?.getStatus?.() || null);
    ipcMain.handle('voice:irodori-models', async (_evt, url) => {
      const targetUrl = url || configStore.get().voice?.irodoriUrl;
      try {
        if (typeof voiceService.listIrodoriModels === 'function') {
          return await voiceService.listIrodoriModels(targetUrl);
        }
        return { ok: false, models: [], error: 'Irodori models API unavailable' };
      } catch (err) {
        return { ok: false, models: [], error: err?.message || String(err) };
      }
    });

    // Quiet Mode, Presence Mode & Global Hotkeys IPC
    ipcMain.handle('quiet:set', (_evt, payload) => {
      const durationMs = payload && typeof payload === 'object' ? payload.durationMs : payload;
      return applyQuietDuration(durationMs);
    });
    ipcMain.handle('quiet:get', () => (
      quietMode?.getState?.() || {
        active: false,
        manualActive: false,
        autoActive: false,
        presenceMode: 'active',
        until: null,
        remainingMs: 0,
        deferredCount: 0,
        indefinite: false
      }
    ));
    ipcMain.on('quiet:ack', (_evt, payload) => {
      const reportId = typeof payload === 'string' ? payload : payload?.reportId;
      if (reportId) quietMode?.ackReport?.(reportId);
    });
    ipcMain.handle('quiet:set-presence', (_evt, payload) => {
      const mode = typeof payload === 'string' ? payload : payload?.mode;
      return applyPresenceMode(mode);
    });
    ipcMain.handle('quiet:get-deferred', () => quietMode?.getDeferred?.() || []);
    ipcMain.handle('quiet:ack-deferred', (_evt, payload) => {
      const ids = Array.isArray(payload) ? payload : payload?.ids;
      return quietMode?.ackDeferred?.(ids) || [];
    });
    ipcMain.handle('quiet:flush-report', () => flushQuietReport());
    ipcMain.handle('hotkeys:get-status', () => structuredClone(hotkeyStatus));
    ipcMain.handle('hotkeys:suspend', (_evt, suspended) => {
      const next = Boolean(suspended);
      hotkeysSuspended = next;
      if (next) {
        try {
          globalShortcut.unregisterAll();
        } catch {
          // Ignore unregister errors
        }
        return { suspended: true };
      }
      const status = syncGlobalHotkeys(configStore.get());
      return { suspended: false, status: structuredClone(status) };
    });

    // Settings & AI connection test IPC
    ipcMain.handle('settings:get', () => ({
      config: configStore.get(),
      voices: voiceService.listVoices()
    }));
    ipcMain.handle('settings:save', async (_evt, patch) => {
      const prevCfg = configStore.get();
      const sanitized = stripMaskedSecrets(patch, prevCfg);
      const next = configStore.update(sanitized, { preservePositions: true });
      await applyConfigChange(prevCfg, next);
      return next;
    });
    ipcMain.handle('settings:reset', async () => {
      const prevCfg = configStore.get();
      const next = configStore.reset({ preserveSecrets: true });
      await applyConfigChange(prevCfg, next);
      return next;
    });
    ipcMain.handle('ai:test', async (_evt, payload) => {
      try {
        return await aiService.testConnection(payload);
      } catch (err) {
        return { ok: false, error: err?.message || String(err) };
      }
    });

    // Built-in SHA-256 Delta Updater IPC
    ipcMain.handle('update:get-state', () => updaterService?.getState?.() || null);
    ipcMain.handle('update:check', async () => updaterService?.checkForUpdates?.({ silent: false }) || null);
    ipcMain.handle('update:download', async () => updaterService?.downloadUpdate?.() || null);
    ipcMain.handle('update:cancel', () => {
      updaterService?.cancelDownload?.();
      return updaterService?.getState?.() || null;
    });
    ipcMain.handle('update:apply', () => (
      updaterService?.applyUpdateAndRestart?.({
        onBeforeExit: () => cleanupAndExit()
      }) || { ok: false, error: '更新服务未初始化' }
    ));
    ipcMain.handle('update:open-release', async () => {
      const st = updaterService?.getState?.();
      const targetUrl = (st?.releaseUrl && isAllowedUpdateUrl(st.releaseUrl))
        ? st.releaseUrl
        : DEFAULT_RELEASES_URL;
      try {
        await shell.openExternal(targetUrl);
        return { ok: true, url: targetUrl };
      } catch (err) {
        return { ok: false, error: err?.message || String(err) };
      }
    });
    ipcMain.handle('update:skip-version', (_evt, payload) => {
      const ver = typeof payload === 'string' ? payload : String(payload?.version || '').trim();
      const cur = configStore.get();
      configStore.update({
        updates: { ...(cur.updates || {}), skippedVersion: ver }
      }, { background: true });
      return { ok: true, skippedVersion: ver };
    });

    windowManager.create();

    appTray = createAppTray(() => ({
      config: configStore.get(),
      runtime: runtimeState,
      quietState: quietMode?.getState?.() || null,
      updateState: updaterService?.getState?.() || null,
      activeSkin: casualSkinPack,
      petId: MAIN_PET_ID,
      visible: windowManager.isVisible(),
      handlers: menuHandlers
    }));

    const cfg = configStore.get();
    syncGlobalHotkeys(cfg);
    syncAutoStart(cfg.autoStart);
    quietMode.startEnvMonitor();
    scheduleBackgroundTimers();

    // Post-update welcome toast (shown once after delta update relaunch)
    const justUpdated = updaterService?.consumeJustUpdated?.();
    if (justUpdated?.toVersion) {
      postUpdateToastTimer = setTimeout(() => {
        postUpdateToastTimer = null;
        if (isExiting) return;
        const langNow = configStore?.get?.()?.language === 'ja' ? 'ja' : 'zh';
        const text = langNow === 'ja'
          ? `✨ アップデート完了！ことね、v${justUpdated.toVersion} にパワーアップしましたよー♪`
          : `✨ 更新完成啦！ことね已经顺利升级到 v${justUpdated.toVersion} 了哦～♪`;
        windowManager?.sendCommand({
          type: 'say',
          petId: MAIN_PET_ID,
          text,
          durationMs: 6500,
          slot: 'notice',
          forceShow: true,
          hasAnimation: true
        });
      }, 2600);
      postUpdateToastTimer.unref?.();
    }

    // Silent background check for newer delta release (respects autoCheck, skippedVersion, quiet & sleep)
    if (cfg?.updates?.autoCheck !== false) {
      autoUpdateTimer = setTimeout(async () => {
        autoUpdateTimer = null;
        if (isExiting || !updaterService) return;
        const nextSt = await updaterService.checkForUpdates({ silent: true });
        if (!nextSt || nextSt.status !== 'available' || !nextSt.latestVersion) return;
        const latestCfg = configStore?.get?.();
        if (latestCfg?.updates?.skippedVersion === nextSt.latestVersion) return;
        const q = quietMode?.getState?.();
        if (q?.active || q?.presenceMode === 'focus' || isPetSleeping()) return;
        const langNow = latestCfg?.language === 'ja' ? 'ja' : 'zh';
        const mb = Math.max(0.1, (nextSt.downloadBytes || 0) / (1024 * 1024)).toFixed(1);
        const text = nextSt.requiresFullPackage
          ? (langNow === 'ja'
            ? `✨ 新バージョン v${nextSt.latestVersion} が出ましたよ！（完全版パッケージの更新が必要です）`
            : `✨ 制作人～ことね有新版本 v${nextSt.latestVersion} 啦！（本次需下载完整便携包）`)
          : (langNow === 'ja'
            ? `✨ プロデューサー！新バージョン v${nextSt.latestVersion} が届きましたよ～（差分わずか ${mb} MB）`
            : `✨ 制作人～ことね发现新版本 v${nextSt.latestVersion} 啦！（增量更新仅 ${mb} MB）`);
        windowManager?.sendCommand({
          type: 'say',
          petId: MAIN_PET_ID,
          text,
          durationMs: 12000,
          slot: 'notice',
          forceShow: true,
          hasAnimation: true,
          actions: [
            {
              id: 'update-now',
              label: langNow === 'ja' ? '✨ 今すぐ更新' : '✨ 立即更新',
              primary: true
            },
            {
              id: 'update-skip',
              label: langNow === 'ja' ? '今回はスキップ' : '跳过此版',
              payload: { version: nextSt.latestVersion }
            }
          ]
        });
      }, 14_000);
      autoUpdateTimer.unref?.();
    }
  }).catch((err) => {
    console.error('[main] fatal startup error:', err);
  });

  function cleanupAndExit() {
    if (isExiting) return;
    isExiting = true;
    clearInterval(whisperTimer);
    clearInterval(sleepTalkTimer);
    clearTimeout(proactiveRetryTimer);
    clearTimeout(autoUpdateTimer);
    clearTimeout(postUpdateToastTimer);
    try { updaterService?.cancelDownload?.(); } catch { /* ignore */ }
    stopBackgroundPrecache();
    if (activeQuoteVoice?.controller) {
      try { activeQuoteVoice.controller.abort(); } catch { /* ignore */ }
      activeQuoteVoice = null;
    }
    for (const ctrl of activeChatStreams.values()) {
      try { ctrl?.abort(); } catch { /* ignore */ }
    }
    activeChatStreams.clear();
    activeChatThinkingReleasers.clear();
    activeChatThinkingCount = 0;
    try { quietMode?.stopEnvMonitor?.(); } catch { /* ignore */ }
    try { quietMode?.dispose?.(); } catch { /* ignore */ }
    try { voiceService?.dispose?.(); } catch { /* ignore */ }
    try { configStore?.dispose?.(); } catch { /* ignore */ }
    try { globalShortcut.unregisterAll(); } catch { /* ignore */ }
    try { windowManager?.destroy(); } catch { /* ignore */ }
    try { appTray?.destroy(); } catch { /* ignore */ }
    appTray = null;

    let finished = false;
    const finishExit = () => {
      if (finished) return;
      finished = true;
      app.exit(0);
    };
    const guardTimer = setTimeout(finishExit, SHUTDOWN_TIMEOUT_MS);
    guardTimer.unref?.();

    Promise.allSettled([
      Promise.resolve(irodoriManager?.stop())
    ]).finally(() => {
      clearTimeout(guardTimer);
      finishExit();
    });
  }

  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.once(sig, () => {
      if (!isExiting) {
        try { app.quit(); } catch { cleanupAndExit(); }
      }
    });
  }

  app.on('before-quit', () => {
    appTray?.destroy();
    appTray = null;
  });

  app.on('will-quit', (event) => {
    if (isExiting) return;
    event.preventDefault();
    cleanupAndExit();
  });

  app.on('window-all-closed', () => {
    // Stay resident in system tray until explicit Quit.
  });
}
