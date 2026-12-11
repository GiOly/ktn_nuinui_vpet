/**
 * Electron main process entry point (full dsh-pet standalone feature parity).
 * Integrates:
 *   - Multi-pet skins & custom ktn-skin:// protocol
 *   - Overlay, Chat, and Settings windows
 *   - Edge-TTS voice synthesis, OpenAI-compatible AI chat/whisper/sleep-talk
 *   - Todo list + tiered due reminders
 *   - Zero-key Open-Meteo Weather & IP geolocation
 *   - 6-tier Balance polling & 6-tier Work Status + OS Notifications
 *   - Full localhost HTTP & Hook API (long-polling /api/state + lock + CRUD)
 */

import { app, globalShortcut, ipcMain, protocol, screen } from 'electron';
import { createReadStream, existsSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import {
  BASE_PET_SIZE,
  DEFAULT_CONFIG,
  DEFAULT_HTTP_HOST,
  DEFAULT_SHORTCUT,
  DEFAULT_WORK_STATUS_TEXTS,
  SKIN_PROTOCOL,
  WORK_STATUS_LEVELS
} from '../core/constants.mjs';
import {
  BALANCE_TIER_QUOTES_JA,
  DEFAULT_WORK_STATUS_JA,
  getPrecacheQuoteEntries,
  pickQuotePair
} from '../core/quotes.mjs';
import {
  listSkins,
  loadSkinPack,
  mimeTypeForPath,
  serializeSkinForRenderer
} from '../core/skin-loader.mjs';
import { createConfigStore } from './config-store.mjs';
import { DPI_PROBE_MARK, initDpiLinearization } from './dpi.mjs';
import { createHttpApiServer } from './http-api.mjs';
import { createAiService } from './services/ai-service.mjs';
import { createBalanceService } from './services/balance-service.mjs';
import { createIrodoriManager } from './services/irodori-manager.mjs';
import { createNotifyService } from './services/notify-service.mjs';
import { createQuietMode } from './services/quiet-mode.mjs';
import { createTodoService, formatTodoReminderText } from './services/todo-service.mjs';
import {
  cleanTextForTts,
  createVoiceService,
  hasJapaneseKana
} from './services/voice-service.mjs';
import { createWeatherService } from './services/weather-service.mjs';
import { createAppTray } from './tray.mjs';
import { createWindowManager } from './window-manager.mjs';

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

// Windows DWM black-screen & virtual-display GPU sandbox guard (exact dsh-pet main.js parity)
if (process.platform === 'win32') {
  app.disableHardwareAcceleration();
  if (process.env.KTN_GPU_SANDBOX !== '1') {
    app.commandLine.appendSwitch('disable-gpu-sandbox');
  }
  app.setAppUserModelId('com.ktn.nuinui.vpet');
}

const dpi = initDpiLinearization({ app, mainPath: __filename });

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
  const loadedSkins = new Map(); // skinId -> loadedSkinPack
  let windowManager;
  let appTray;
  let httpServer;
  let irodoriManager;
  let voiceService;
  let weatherService;
  let todoService;
  let balanceService;
  let notifyService;
  let aiService;
  let quietMode;

  let whisperTimer = null;
  let sleepTalkTimer = null;
  let todoTimer = null;
  let balanceTimer = null;
  let isPowerPaused = false;
  let isExiting = false;
  let bubbleSeq = 0;
  let workStatusSeq = 0;
  let precacheAbortController = null;
  let quietReportInFlight = false;
  let hideRecoveryHintShown = false;
  let hotkeysSuspended = false;
  let hotkeyStatus = {};
  let quoteVoiceSeq = 0;
  const quoteVoiceTokenByPet = new Map(); // petId -> { token: number, controller: AbortController }

  const PASSIVE_TTS_TIMEOUT_MS = 12_000;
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
    activeToy: 'none',
    bubbleText: '',
    todoOpen: false,
    petCount: 1,
    petsState: {},
    x: 0,
    y: 0
  };

  function getDefaultPetId() {
    return configStore?.get?.()?.pets?.[0]?.id || 'main';
  }

  function nextBubbleId() {
    bubbleSeq += 1;
    return `b_${Date.now()}_${bubbleSeq}`;
  }

  function isPetSleeping(petId = getDefaultPetId()) {
    const targetId = petId || getDefaultPetId();
    const per = runtimeState.petsState?.[targetId];
    if (per && typeof per.sleeping === 'boolean') return per.sleeping;
    return targetId === getDefaultPetId() ? Boolean(runtimeState.sleeping) : false;
  }

  function isBackgroundPaused() {
    return isPowerPaused || Boolean(windowManager?.isPaused?.()) || !windowManager?.isVisible?.();
  }

  function ensureSkinLoaded(skinId) {
    const id = skinId || 'casual';
    if (!loadedSkins.has(id)) {
      const pack = loadSkinPack(skinsDir, id);
      loadedSkins.set(pack.id, pack);
      return pack;
    }
    return loadedSkins.get(id);
  }

  function loadAllAvailableSkins() {
    loadedSkins.clear();
    const skins = listSkins(skinsDir);
    if (skins.length === 0) {
      const fallback = loadSkinPack(skinsDir, 'casual');
      loadedSkins.set(fallback.id, fallback);
    } else {
      for (const s of skins) {
        const pack = loadSkinPack(skinsDir, s.id);
        loadedSkins.set(pack.id, pack);
      }
    }
  }

  function getSkinForPet(petId = getDefaultPetId()) {
    const targetId = petId || getDefaultPetId();
    const cfg = configStore.get();
    const pet = (cfg.pets || []).find(p => p.id === targetId) || cfg.pets?.[0];
    return ensureSkinLoaded(pet?.skin || cfg.skin || 'casual');
  }

  function serializeAllSkins() {
    const map = {};
    for (const [id, pack] of loadedSkins.entries()) {
      map[id] = serializeSkinForRenderer(pack);
    }
    return map;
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

  function pickJaEntry(entry) {
    if (!entry) return null;
    if (Array.isArray(entry)) {
      if (entry.length === 0) return null;
      return pickJaEntry(entry[Math.floor(Math.random() * entry.length)]);
    }
    if (typeof entry === 'string') return { ja: entry, style: undefined };
    if (typeof entry === 'object') {
      const ja = String(entry.ja || entry.voiceText || entry.text || '').trim();
      return ja ? { ja, style: entry.style || undefined } : null;
    }
    return null;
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
      // Never feed pure Chinese text to the Japanese Irodori model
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

  function handleNotificationClick({ petId = getDefaultPetId(), preferChat = false } = {}) {
    const wasHidden = Boolean(windowManager && !windowManager.isVisible());
    windowManager?.focusFromNotification?.({ petId: petId || getDefaultPetId(), preferChat });
    if (wasHidden) {
      appTray?.refresh();
      flushQuietReport().catch(() => {});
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
        ? `マウス透過をオンにしたっす！トレイを右クリックか ${accDisplay} で解除できますよ♪`
        : 'マウス透過をオンにしたっす！トレイアイコンを右クリックで解除できますよ♪')
      : (accDisplay
        ? `已开启鼠标穿透，右键托盘或按 ${accDisplay} 可取消穿透`
        : '已开启鼠标穿透，右键系统托盘图标可取消穿透');
    windowManager?.sendCommand({
      type: 'recovery-hint',
      petId: getDefaultPetId(),
      text,
      durationMs: 6500
    });
    notifyService?.notify({
      title: lang === 'ja' ? '藤田ことね · マウス透過オン' : '藤田ことね · 已开启鼠标穿透',
      body: text,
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
        ? `ことねはトレイに隠れてるっす！ダブルクリックか ${accDisplay} でいつでも再表示できますよ♪`
        : 'ことねはトレイに隠れてるっす！トレイアイコンをダブルクリックで再表示できますよ♪')
      : (accDisplay
        ? `桌宠已隐藏至系统托盘，双击托盘图标或按 ${accDisplay} 可随时恢复显示♪`
        : '桌宠已隐藏至系统托盘，双击托盘图标可随时恢复显示♪');
    const shown = Boolean(notifyService?.notify({
      title: lang === 'ja' ? '藤田ことね · トレイに最小化しました' : '藤田ことね · 已隐藏到系统托盘',
      body,
      onClick: () => handleNotificationClick()
    }, { force: true }));
    if (shown) {
      hideRecoveryHintShown = true;
    }
    return shown;
  }

  async function flushQuietReport() {
    if (!quietMode || quietMode.isQuiet() || quietReportInFlight) return false;
    if (!windowManager?.isVisible?.() || isPowerPaused) return false;
    const targetId = getDefaultPetId();
    if (isPetSleeping(targetId)) return false;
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

      if (cfg.voice?.enabled && !isPetSleeping(targetId)) {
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

      if (quietMode.isQuiet() || !windowManager?.isVisible?.() || isPowerPaused || isPetSleeping(targetId)) {
        return false;
      }

      windowManager?.sendCommand({
        type: 'quiet-report',
        petId: targetId,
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

  function handleToggleVisibility() {
    const nowVisible = windowManager?.toggleVisibility();
    appTray?.refresh();
    if (nowVisible === false) {
      emitFirstHideRecoveryHint(configStore.get());
    } else if (nowVisible === true) {
      flushQuietReport().catch(() => {});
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
        const targetId = getDefaultPetId();
        if (windowManager && !windowManager.isVisible()) {
          windowManager.setVisible(true);
          appTray?.refresh();
          flushQuietReport().catch(() => {});
        }
        if (isPetSleeping(targetId)) {
          refuseWhileSleeping(targetId);
          return;
        }
        windowManager?.setPetFocusable(targetId, true, { focus: true });
        windowManager?.sendCommand({ type: 'open-quick-chat', petId: targetId });
      },
      toggleQuiet: () => {
        if (!quietMode) return;
        const targetId = getDefaultPetId();
        const lang = configStore.get()?.language === 'ja' ? 'ja' : 'zh';
        if (quietMode.isQuiet()) {
          windowManager?.sendCommand({
            type: 'recovery-hint',
            petId: targetId,
            text: lang === 'ja' ? '通知オフを解除しました ♪' : '免打扰已关闭 ♪',
            durationMs: 2800
          });
          quietMode.setQuiet(0);
        } else {
          quietMode.setQuiet(Infinity);
          windowManager?.sendCommand({
            type: 'recovery-hint',
            petId: targetId,
            text: lang === 'ja' ? '通知オフにしました 🔕' : '已开启免打扰 🔕',
            durationMs: 2800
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
      buffer: res.buffer || null
    };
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

    let timer = null;
    try {
      const res = await Promise.race([
        synthesizeVoiceUnified(ttsInput.text, voiceCfgOverride, {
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
    petId = null,
    bubbleId,
    text = '',
    jaText = '',
    style = null,
    mood = null,
    priority = 'high',
    maxQueueWaitMs = 15_000,
    voiceCfgOverride = null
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
    Promise.resolve()
      .then(() => synthesizeVoiceUnified(ttsInput.text, voiceCfgOverride, {
        style: ttsInput.style,
        mood: ttsInput.mood,
        priority,
        maxQueueWaitMs
      }))
      .then((res) => {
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
        windowManager?.sendBubbleAudio(petId, {
          bubbleId,
          audioDataUrl: null,
          voiceFailed: true
        });
      });
  }

  function refuseWhileSleeping(petId = getDefaultPetId()) {
    const targetId = petId || getDefaultPetId();
    const lang = configStore.get().language === 'ja' ? 'ja' : 'zh';
    const lines = lang === 'ja'
      ? ['むにゃ……あと5分だけ寝かせてくださいよぉ……', 'すやぁ……今はオフモードっす……']
      : ['唔……让我再睡五分钟嘛制作人……', '呼啊……现在是偶像充电时间，别吵我啦……'];
    const text = lines[Math.floor(Math.random() * lines.length)];
    windowManager?.sendCommand({
      type: 'say',
      petId: targetId,
      bubbleId: nextBubbleId(),
      text,
      allowWhileSleeping: true,
      durationMs: 3600
    });
    return { refused: 'sleeping', text };
  }

  function pickLocalWhisperPair(lang, sleeping = false) {
    if (sleeping) {
      if (typeof pickQuotePair === 'function') {
        const pair = pickQuotePair('sleep_mumble', lang);
        if (pair?.text) {
          return { text: pair.text, jaText: pair.voiceText || '', style: pair.style || 'Whisper' };
        }
      }
      const sleepPairs = [
        { zh: '唔嗯……姐姐会努力的啦……小不点们要乖乖的哦……', ja: 'むにゃ……お姉ちゃんガンバるからなぁ……ちびども、いい子にしてろよ～……', style: 'Whisper' },
        { zh: '呼呼……存折后面又多了一个零……', ja: 'すやぁ……通帳のゼロが増えたっす……', style: 'Whisper' }
      ];
      const item = sleepPairs[Math.floor(Math.random() * sleepPairs.length)];
      return { text: lang === 'ja' ? item.ja : item.zh, jaText: item.ja, style: item.style };
    }
    const localPairs = [
      { zh: '欸欸制作人，忙完记得稍微歇口气哦～♪', ja: 'ねえねえプロデューサー、ちょっと休憩しません？♪', style: 'Warm' },
      { zh: '今天的世界第一可爱的我也在桌面上努力营业哦！', ja: '今日も世界一可愛いあたし、ちゃーんと見ててくださいねっ！', style: 'Happy' },
      { zh: '呼呼呼，下一个工作也要努力多赚点钱哦～♪', ja: 'くふふ、次のお仕事もガンバって稼ぐっすよぉ～♪', style: 'Playful' }
    ];
    const item = localPairs[Math.floor(Math.random() * localPairs.length)];
    return { text: lang === 'ja' ? item.ja : item.zh, jaText: item.ja, style: item.style };
  }

  async function runWhisper(petId = getDefaultPetId(), { manual = false } = {}) {
    const targetId = petId || getDefaultPetId();
    const cfg = configStore.get();
    const sleeping = isPetSleeping(targetId);
    if (sleeping && manual) {
      return refuseWhileSleeping(targetId);
    }
    if (!manual && quietMode?.isQuiet?.()) {
      return { skipped: 'quiet' };
    }
    const skin = getSkinForPet(targetId);
    const bilingualVoice = isBilingualIrodoriMode(cfg);
    let text = '';
    let jaText = '';
    let style = null;
    let memeUrl = null;
    if (cfg.ai?.enabled && cfg.ai?.apiKey) {
      try {
        const res = await aiService.whisper({
          petId: targetId,
          sleeping,
          bilingualVoice,
          context: { bilingualVoice }
        });
        text = res?.text || '';
        jaText = res?.jaText || '';
        style = res?.style || null;
        memeUrl = res?.memeUrl || null;
      } catch {
        const fallback = pickLocalWhisperPair(cfg.language, sleeping);
        text = fallback.text;
        jaText = fallback.jaText;
        style = fallback.style;
      }
    } else {
      const fallback = pickLocalWhisperPair(cfg.language, sleeping);
      text = fallback.text;
      jaText = fallback.jaText;
      style = fallback.style;
    }
    if (!text) {
      const fallback = pickLocalWhisperPair(cfg.language, sleeping);
      text = fallback.text;
      jaText = fallback.jaText;
      style = fallback.style;
    }

    const wantVoice = manual
      ? Boolean(cfg.voice?.enabled && !sleeping)
      : Boolean(cfg.voice?.enabled && cfg.voice?.voiceWhisperEnabled && !sleeping);
    const whisperPool = skin.pools?.events?.whisper || ['idle_wave'];
    const action = sleeping ? undefined : whisperPool[Math.floor(Math.random() * whisperPool.length)];
    const mood = sleeping ? 'sleep' : (action || 'playful');
    const bubbleId = nextBubbleId();

    if (manual) {
      const ttsInput = wantVoice ? resolveTtsInput({ text, jaText, style, mood, config: cfg }) : null;
      windowManager?.sendCommand({
        type: 'say',
        petId: targetId,
        bubbleId,
        text,
        action,
        memeUrl,
        voicePending: Boolean(ttsInput),
        durationMs: 5200
      });
      if (ttsInput) {
        dispatchAsyncVoice({
          petId: targetId,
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

    if (isBackgroundPaused() || quietMode?.isQuiet?.()) {
      return { text, jaText, style, memeUrl, skipped: 'paused-or-quiet' };
    }

    windowManager?.sendCommand({
      type: 'say',
      petId: targetId,
      bubbleId,
      text,
      action,
      memeUrl,
      audioDataUrl,
      voicePending: false,
      voiceFailed,
      allowWhileSleeping: sleeping,
      durationMs: 5200
    });
    return { text, jaText, style, memeUrl };
  }

  async function runWeather(petId = getDefaultPetId(), cityOverride = null) {
    const targetId = petId || getDefaultPetId();
    if (isPetSleeping(targetId)) return refuseWhileSleeping(targetId);
    const cfg = configStore.get();
    try {
      const env = await weatherService.refresh(cityOverride);
      const bubble = weatherService.formatBubble(env, cfg.language);
      windowManager?.sendCommand({
        type: 'say',
        petId: targetId,
        bubbleId: nextBubbleId(),
        text: bubble,
        weather: env,
        action: 'idle_wave',
        durationMs: 7500
      });
      return { ok: true, env, bubble };
    } catch (err) {
      const msg = `天气查询失败：${err?.message || err}`;
      windowManager?.sendCommand({ type: 'say', petId: targetId, bubbleId: nextBubbleId(), text: msg, durationMs: 4800 });
      return { ok: false, bubble: msg };
    }
  }

  async function runBalanceForPets(petIds, overrideProvider = null, { manual = false } = {}) {
    const cfg = configStore.get();
    const res = await balanceService.query(overrideProvider);
    const bubble = balanceService.formatBubble(res, cfg.language);
    const awakeIds = petIds.filter((id) => !isPetSleeping(id));
    if (awakeIds.length === 0) return { ...res, bubble };

    const tierIdx = Math.max(0, Math.min(5, Number.isFinite(res?.tier) ? res.tier : 2));
    const jaEntry = pickJaEntry(BALANCE_TIER_QUOTES_JA?.[tierIdx]);
    const wantVoice = Boolean(
      cfg.voice?.enabled &&
      res?.available !== false &&
      (manual || cfg.voice?.voiceNotifyEnabled || cfg.voice?.voiceBalanceEnabled)
    );

    let audioDataUrl = null;
    let voiceFailed = false;
    if (wantVoice) {
      const voiceRes = await synthesizePreBufferedVoice({
        text: bubble,
        jaText: jaEntry?.ja || '',
        style: jaEntry?.style || null,
        mood: `balance_${tierIdx}`,
        timeoutMs: PASSIVE_TTS_TIMEOUT_MS,
        priority: manual ? 'high' : 'normal'
      });
      audioDataUrl = voiceRes.audioDataUrl;
      voiceFailed = voiceRes.voiceFailed;
    }

    if (!manual && (isBackgroundPaused() || quietMode?.isQuiet?.())) {
      return { ...res, bubble, skipped: 'paused-or-quiet' };
    }

    awakeIds.forEach((targetId, index) => {
      const skin = getSkinForPet(targetId);
      const tierAnims = skin.pools?.events?.balance || ['coin_sparkle', 'idol_cheer', 'idle', 'work_focus', 'pout', 'bounce_dizzy'];
      const action = tierAnims[Math.max(0, Math.min(tierAnims.length - 1, tierIdx))];
      windowManager?.sendCommand({
        type: 'say',
        petId: targetId,
        bubbleId: nextBubbleId(),
        text: bubble,
        balance: res,
        slot: 'balance',
        action,
        audioDataUrl: index === 0 ? audioDataUrl : null,
        voicePending: false,
        voiceFailed: index === 0 ? voiceFailed : false,
        durationMs: 10_000
      });
    });
    return { ...res, bubble };
  }

  async function runBalance(petId = getDefaultPetId(), overrideProvider = null) {
    const targetId = petId || getDefaultPetId();
    if (isPetSleeping(targetId)) return refuseWhileSleeping(targetId);
    return runBalanceForPets([targetId], overrideProvider, { manual: true });
  }

  async function handleChatSend({ petId = getDefaultPetId(), text, imageDataUrl } = {}) {
    const targetId = petId || getDefaultPetId();
    const cfg = configStore.get();
    if (!cfg.ai?.enabled) {
      return { error: '尚未开启 AI 对话开关，请在「设置 → AI 与余额」中启用 AI 功能。' };
    }
    try {
      const bilingualVoice = isBilingualIrodoriMode(cfg);
      const res = await aiService.chat({
        petId: targetId,
        text,
        imageDataUrl,
        bilingualVoice,
        context: { bilingualVoice }
      });
      if (!isPetSleeping(targetId)) {
        const replyText = res?.reply?.text || '';
        const replyJaText = res?.reply?.jaText || res?.jaText || '';
        const replyStyle = res?.reply?.style || res?.style || null;
        const replyMeme = res?.reply?.memeUrl || null;
        const replyAction = res?.reply?.action || 'idle_wave';
        if (replyText || replyMeme || replyAction) {
          const wantVoice = Boolean(cfg.voice?.enabled && (replyText || replyJaText));
          const mood = replyAction || 'happy';
          const ttsInput = wantVoice
            ? resolveTtsInput({ text: replyText, jaText: replyJaText, style: replyStyle, mood, config: cfg })
            : null;
          const bubbleId = nextBubbleId();
          windowManager?.sendCommand({
            type: 'say',
            petId: targetId,
            bubbleId,
            text: replyText,
            action: replyAction,
            memeUrl: replyMeme,
            voicePending: Boolean(ttsInput),
            durationMs: 5600
          });
          if (ttsInput) {
            dispatchAsyncVoice({
              petId: targetId,
              bubbleId,
              text: replyText,
              jaText: replyJaText,
              style: replyStyle,
              mood,
              priority: 'high'
            });
          }
        }
      }
      return res;
    } catch (err) {
      return {
        error: err?.code === 'provider-missing'
          ? '尚未配置 AI API Key / 模型，请在「设置 → AI 与余额」中填写。'
          : (err?.message || '请求失败')
      };
    }
  }

  async function handleWorkStatus({ petId = null, level, text, notify = true } = {}) {
    const mySeq = ++workStatusSeq;
    const cfg = configStore.get();
    const idx = WORK_STATUS_LEVELS.indexOf(level);
    if (level === 'idle' || idx === -1) {
      windowManager?.sendCommand({ type: 'work-status', petId, level: 'idle', action: null, text: null });
      return;
    }
    const skin = getSkinForPet(petId || getDefaultPetId());
    const animPool = skin.pools?.events?.workStatus || ['work_focus', 'work_focus', 'idle_wave', 'edge_peek', 'idol_cheer', 'pout'];
    const action = animPool[idx] || 'work_focus';
    const lang = cfg.language === 'ja' ? 'ja' : 'zh';
    const defaults = DEFAULT_WORK_STATUS_TEXTS[lang][idx] || [];
    const bubbleText = text || defaults[Math.floor(Math.random() * defaults.length)] || '';
    const jaEntry = pickJaEntry(DEFAULT_WORK_STATUS_JA?.[idx]);

    const isAlertLevel = ['waiting', 'success', 'error'].includes(level);
    const title = level === 'waiting'
      ? '藤田ことね · 等待确认'
      : level === 'error'
        ? '藤田ことね · 任务遇到问题'
        : '藤田ことね · 任务完成';

    if (quietMode?.isQuiet?.()) {
      if (isAlertLevel && bubbleText) {
        quietMode.defer({
          key: `work:${petId || 'all'}:${level}`,
          category: 'work-status',
          title: level === 'waiting' ? '等待确认' : level === 'error' ? '任务遇到问题' : '任务完成',
          text: bubbleText,
          petId: petId || getDefaultPetId(),
          createdAt: Date.now()
        });
      }
      return;
    }

    const wantVoice = Boolean(isAlertLevel && cfg.voice?.enabled && cfg.voice?.voiceNotifyEnabled && (bubbleText || jaEntry?.ja));
    const bubbleId = nextBubbleId();
    let audioDataUrl = null;
    let voiceFailed = false;

    if (wantVoice) {
      const moodMap = { waiting: 'work_waiting', success: 'excited', error: 'work_error' };
      const voiceRes = await synthesizePreBufferedVoice({
        text: bubbleText,
        jaText: jaEntry?.ja || '',
        style: jaEntry?.style || null,
        mood: moodMap[level] || level,
        timeoutMs: PASSIVE_TTS_TIMEOUT_MS,
        priority: 'normal'
      });
      if (mySeq !== workStatusSeq) return;
      if (quietMode?.isQuiet?.()) {
        if (isAlertLevel && bubbleText) {
          quietMode.defer({
            key: `work:${petId || 'all'}:${level}`,
            category: 'work-status',
            title: level === 'waiting' ? '等待确认' : level === 'error' ? '任务遇到问题' : '任务完成',
            text: bubbleText,
            petId: petId || getDefaultPetId(),
            createdAt: Date.now()
          });
        }
        return;
      }
      audioDataUrl = voiceRes.audioDataUrl;
      voiceFailed = voiceRes.voiceFailed;
    }

    windowManager?.sendCommand({
      type: 'work-status',
      petId,
      bubbleId,
      level,
      action,
      text: bubbleText,
      audioDataUrl,
      voicePending: false,
      voiceFailed,
      durationMs: isAlertLevel ? 5000 : 12000
    });

    if (notify && isAlertLevel) {
      notifyService?.notify({
        title,
        body: bubbleText,
        onClick: () => handleNotificationClick({ petId: petId || getDefaultPetId() })
      });
    }
  }

  function formatTodoVoiceJa(todo, evalRes) {
    const title = String(todo?.text || '').trim();
    const hasKanaFn = typeof hasJapaneseKana === 'function'
      ? hasJapaneseKana
      : (raw) => /[\u3040-\u309F\u30A0-\u30FF]/.test(String(raw || ''));
    const hasHanziOnly = /[\u4E00-\u9FFF]/.test(title) && !hasKanaFn(title);
    if (hasHanziOnly) {
      return evalRes?.overdue
        ? 'プロデューサー！予定の時間すぎちゃってますよぉ、確認してくださーい！'
        : 'プロデューサー！そろそろ予定の時間っすよぉ、忘れないでくださいねっ♪';
    }
    return formatTodoReminderText(todo, evalRes, 'ja');
  }

  function scheduleBackgroundTimers() {
    clearInterval(whisperTimer);
    clearInterval(sleepTalkTimer);
    clearInterval(todoTimer);
    clearInterval(balanceTimer);

    const cfg = configStore.get();
    const whisperSec = Math.max(30, Number(cfg.eventsRefreshSec?.whisper) || 300);
    const sleepTalkSec = Math.max(20, Number(cfg.eventsRefreshSec?.sleepTalk) || 60);
    const balanceSec = Math.max(120, Number(cfg.eventsRefreshSec?.balance) || 1800);

    whisperTimer = setInterval(() => {
      if (isBackgroundPaused() || quietMode?.isQuiet?.()) return;
      const cur = configStore.get();
      if (!cur.ai?.enabled || !cur.ai?.apiKey) return;
      for (const pet of cur.pets || []) {
        if (pet.whisperEnabled === false) continue;
        if (isPetSleeping(pet.id)) continue;
        runWhisper(pet.id, { manual: false }).catch(() => {});
      }
    }, whisperSec * 1000);
    whisperTimer.unref?.();

    sleepTalkTimer = setInterval(() => {
      if (isBackgroundPaused() || quietMode?.isQuiet?.()) return;
      const cur = configStore.get();
      if (!cur.ai?.enabled || !cur.ai?.apiKey) return;
      for (const pet of cur.pets || []) {
        if (pet.whisperEnabled === false) continue;
        if (!isPetSleeping(pet.id)) continue;
        runWhisper(pet.id, { manual: false }).catch(() => {});
      }
    }, sleepTalkSec * 1000);
    sleepTalkTimer.unref?.();

    todoTimer = setInterval(() => {
      if (isPowerPaused) return;
      const inQuiet = Boolean(quietMode?.isQuiet?.());
      if (!inQuiet && isBackgroundPaused()) return;
      const cur = configStore.get();
      const awakePet = (cur.pets || []).find((p) => !isPetSleeping(p.id));
      if (!inQuiet && !awakePet) return;
      const nextDue = typeof todoService.pickNextDueReminder === 'function'
        ? todoService.pickNextDueReminder(Date.now(), true)
        : (todoService.checkDueReminders(Date.now(), true)[0] || null);
      if (!nextDue) return;

      const msg = formatTodoReminderText(nextDue.todo, nextDue.eval, cur.language);
      const targetPetId = awakePet?.id || getDefaultPetId();
      if (inQuiet) {
        quietMode.defer({
          key: `todo:${nextDue.todo.id}`,
          category: 'todo',
          title: '待办提醒',
          text: msg,
          petId: targetPetId,
          createdAt: Date.now()
        });
        return;
      }

      const wantVoice = Boolean(cur.voice?.enabled && cur.voice?.voiceTodoEnabled);
      const bubbleId = nextBubbleId();
      const jaText = formatTodoVoiceJa(nextDue.todo, nextDue.eval);
      const style = nextDue.eval?.overdue ? 'Troubled' : 'Warm';
      const mood = nextDue.eval?.overdue ? 'todo_overdue' : 'todo';

      (async () => {
        let audioDataUrl = null;
        let voiceFailed = false;
        if (wantVoice) {
          const voiceRes = await synthesizePreBufferedVoice({
            text: msg,
            jaText,
            style,
            mood,
            timeoutMs: PASSIVE_TTS_TIMEOUT_MS,
            priority: 'normal'
          });
          audioDataUrl = voiceRes.audioDataUrl;
          voiceFailed = voiceRes.voiceFailed;
        }
        if (quietMode?.isQuiet?.()) {
          quietMode.defer({
            key: `todo:${nextDue.todo.id}`,
            category: 'todo',
            title: '待办提醒',
            text: msg,
            petId: targetPetId,
            createdAt: Date.now()
          });
          return;
        }
        windowManager?.sendCommand({
          type: 'say',
          petId: targetPetId,
          bubbleId,
          text: msg,
          action: 'edge_peek',
          audioDataUrl,
          voicePending: false,
          voiceFailed,
          durationMs: 12_000
        });
        notifyService?.notify({
          title: '藤田ことね · 待办提醒',
          body: msg,
          onClick: () => handleNotificationClick({ petId: targetPetId })
        });
      })().catch(() => {});
    }, 30_000);
    todoTimer.unref?.();

    balanceTimer = setInterval(() => {
      if (isBackgroundPaused() || quietMode?.isQuiet?.()) return;
      const cur = configStore.get();
      if (cur.balance?.provider === 'none') return;
      if (!cur.balance?.apiKey && !cur.ai?.apiKey && cur.balance?.provider === 'deepseek') return;
      const eligibleIds = (cur.pets || [])
        .filter((p) => p.balanceEnabled !== false && !isPetSleeping(p.id))
        .map((p) => p.id);
      if (eligibleIds.length === 0) return;
      runBalanceForPets(eligibleIds, null, { manual: false }).catch(() => {});
    }, balanceSec * 1000);
    balanceTimer.unref?.();
  }

  function selectSkinForPet(skinId, petId = getDefaultPetId()) {
    const targetId = petId || getDefaultPetId();
    const pack = ensureSkinLoaded(skinId);
    const cfg = configStore.get();
    const pets = (cfg.pets || []).map(p => (p.id === targetId ? { ...p, skin: pack.id } : p));
    const nextCfg = configStore.update({ pets, skin: targetId === getDefaultPetId() ? pack.id : cfg.skin });
    windowManager?.sendSkin({ petId: targetId, skin: serializeSkinForRenderer(pack) });
    windowManager?.sendConfig(nextCfg);
    appTray?.refresh();
    return pack;
  }

  function buildMenuHandlers() {
    return {
      openQuickChat(petId = getDefaultPetId()) {
        const targetId = petId || getDefaultPetId();
        if (isPetSleeping(targetId)) {
          refuseWhileSleeping(targetId);
          return;
        }
        windowManager?.setPetFocusable(targetId, true, { focus: true });
        windowManager?.sendCommand({ type: 'open-quick-chat', petId: targetId });
      },
      openChat(petId = getDefaultPetId(), imageDataUrl = null) {
        const targetId = petId || getDefaultPetId();
        if (isPetSleeping(targetId)) {
          refuseWhileSleeping(targetId);
          return;
        }
        windowManager?.openChatWindow(targetId, imageDataUrl);
      },
      openSettings() {
        windowManager?.openSettingsWindow();
      },
      triggerWhisper(petId = getDefaultPetId()) {
        runWhisper(petId || getDefaultPetId(), { manual: true }).catch(() => {});
      },
      toggleTodo(petId = getDefaultPetId()) {
        const targetId = petId || getDefaultPetId();
        if (isPetSleeping(targetId)) {
          refuseWhileSleeping(targetId);
          return;
        }
        const wasOpen = Boolean(
          runtimeState.petsState?.[targetId]?.todoOpen ??
          (targetId === getDefaultPetId() ? runtimeState.todoOpen : false)
        );
        if (!wasOpen) {
          windowManager?.setPetFocusable(targetId, true, { focus: true });
        }
        windowManager?.sendCommand({ type: 'toggle-todo', petId: targetId });
      },
      queryWeather(petId = getDefaultPetId()) {
        runWeather(petId || getDefaultPetId()).catch(() => {});
      },
      queryBalance(petId = getDefaultPetId()) {
        runBalance(petId || getDefaultPetId()).catch(() => {});
      },
      triggerAction(actionId, petId = getDefaultPetId()) {
        windowManager?.sendCommand({
          type: 'action',
          petId: petId || getDefaultPetId(),
          action: actionId,
          oneShot: !['idle', 'work_focus'].includes(actionId)
        });
      },
      toggleSleep(petId = getDefaultPetId()) {
        windowManager?.sendCommand({ type: 'toggle-sleep', petId: petId || getDefaultPetId() });
      },
      setToy(toy) {
        runtimeState.activeToy = toy;
        windowManager?.sendCommand({ type: 'set-toy', toy });
        appTray?.refresh();
      },
      selectSkin(skinId, petId = getDefaultPetId()) {
        return selectSkinForPet(skinId, petId || getDefaultPetId());
      },
      setScale(value, petId = getDefaultPetId()) {
        const targetId = petId || getDefaultPetId();
        const cfg = configStore.get();
        const newSize = Math.round(BASE_PET_SIZE * value);
        const pets = (cfg.pets || []).map(p => (p.id === targetId ? { ...p, size: newSize } : p));
        const next = configStore.update({ pets, scale: value });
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
      onAction(action) {
        if (typeof action === 'string' && action in QUIET_ACTION_DURATIONS) {
          return handleQuietAction(action);
        }
        return null;
      },
      resetPosition(petId = getDefaultPetId()) {
        const targetId = petId || getDefaultPetId();
        const pet = (configStore.get().pets || []).find(p => p.id === targetId);
        windowManager?.resetPosition(pet?.size || BASE_PET_SIZE, targetId);
      },
      quit() {
        app.quit();
      }
    };
  }

  app.on('second-instance', () => {
    if (windowManager && !windowManager.isVisible()) {
      windowManager.setVisible(true);
      appTray?.refresh();
      flushQuietReport().catch(() => {});
    }
  });

  app.whenReady().then(async () => {
    const userData = app.getPath('userData');
    configStore = createConfigStore(userData);
    loadAllAvailableSkins();

    voiceService = createVoiceService({ cacheDir: join(userData, 'tts-cache'), bundledVoiceDir, projectRoot });
    irodoriManager = createIrodoriManager({
      baseDir: app.isPackaged ? dirname(process.execPath) : projectRoot,
      logger: console,
      onReady: () => {
        startBackgroundPrecache();
      }
    });
    quietMode = createQuietMode({
      onChange: (state, meta = {}) => {
        appTray?.refresh();
        windowManager?.broadcastQuietState?.(state);
        if (meta?.exited && !state?.active) {
          flushQuietReport().catch(() => {});
        }
      }
    });
    weatherService = createWeatherService({ getConfig: () => configStore.get() });
    todoService = createTodoService({ dataDir: userData });
    balanceService = createBalanceService({ getConfig: () => configStore.get() });
    notifyService = createNotifyService({
      getConfig: () => configStore.get(),
      isHostFocused: () => windowManager?.isAnyAppWindowFocused(),
      onClick: () => handleNotificationClick()
    });
    aiService = createAiService({
      dataDir: userData,
      getConfig: () => configStore.get(),
      getWeatherSummary: () => weatherService.getAiContextLine(),
      getSkin: (petId) => getSkinForPet(petId)
    });

    // Fire-and-forget local Irodori-TTS background startup before window render
    maybeAutoStartIrodori(configStore.get().voice);

    protocol.handle(SKIN_PROTOCOL, async (request) => {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return new Response(null, { status: 405 });
      }
      let absPath = null;
      for (const pack of loadedSkins.values()) {
        const hit = pack.staticRoutes?.get(request.url);
        if (hit) { absPath = hit; break; }
      }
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
      getSkin: (petId) => getSkinForPet(petId),
      listSkins: () => listSkins(skinsDir),
      getRuntimeState: () => runtimeState,
      getQuietState: () => quietMode?.getState?.() || null,
      menuHandlers,
      dpi,
      onPowerPauseChange: ({ paused }) => {
        isPowerPaused = Boolean(paused);
        if (!isPowerPaused) {
          flushQuietReport().catch(() => {});
        }
      },
      onSettingsClosed: () => {
        if (hotkeysSuspended) {
          syncGlobalHotkeys(configStore.get());
        }
      }
    });

    function stripMaskedSecrets(patch) {
      if (!patch || typeof patch !== 'object') return patch;
      const copy = structuredClone(patch);
      if (copy.ai && typeof copy.ai.apiKey === 'string' && copy.ai.apiKey.includes('***')) {
        delete copy.ai.apiKey;
      }
      if (copy.balance) {
        if (typeof copy.balance.apiKey === 'string' && copy.balance.apiKey.includes('***')) {
          delete copy.balance.apiKey;
        }
        if (typeof copy.balance.customToken === 'string' && copy.balance.customToken.includes('***')) {
          delete copy.balance.customToken;
        }
      }
      return copy;
    }

    async function applyConfigChange(prevCfg, nextCfg) {
      syncAutoStart(nextCfg.autoStart);
      for (const pet of nextCfg.pets || []) {
        const pack = ensureSkinLoaded(pet.skin);
        windowManager.sendSkin({ petId: pet.id, skin: serializeSkinForRenderer(pack) });
      }
      windowManager.sendConfig(nextCfg);
      syncGlobalHotkeys(nextCfg);
      appTray?.refresh();
      scheduleBackgroundTimers();

      if (!prevCfg?.clickThrough && nextCfg?.clickThrough) {
        emitClickThroughRecoveryHint(nextCfg);
      }

      if (!nextCfg.httpApiEnabled && httpServer) {
        try { await httpServer.stop(); } catch { /* ignore */ }
        httpServer = null;
      } else if (nextCfg.httpApiEnabled && !httpServer) {
        await startHttpApi(nextCfg.httpPort);
      } else if (nextCfg.httpApiEnabled && httpServer && nextCfg.httpPort !== prevCfg.httpPort) {
        await restartHttpApi(nextCfg.httpPort);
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

    // Core per-pet window IPC
    ipcMain.handle('pet:bootstrap', (_evt, petId) => {
      const currentCfg = configStore.get();
      const targetId = petId || getDefaultPetId();
      const petSkin = getSkinForPet(targetId);
      const desktop = windowManager.getDesktopGeometry();
      const petCfg = (currentCfg.pets || []).find((p) => p.id === targetId) || currentCfg.pets?.[0];
      return {
        petId: targetId,
        petConfig: petCfg,
        config: currentCfg,
        skin: serializeSkinForRenderer(petSkin),
        skinsById: serializeAllSkins(),
        availableSkins: listSkins(skinsDir).map(({ id, name, outfitCode }) => ({ id, name, outfitCode })),
        display: windowManager.getActiveDisplayInfo(),
        desktop,
        initialPosition: windowManager.getInitialPosition(petCfg?.size || BASE_PET_SIZE, targetId)
      };
    });

    ipcMain.on('pet:set-bounds', (_evt, payload) => windowManager.updatePetBounds(payload));
    ipcMain.on('pet:set-interactive', (_evt, payload) => windowManager.setInteractiveFromRenderer(payload));
    ipcMain.on('pet:hit-regions', (_evt, payload) => {
      if (payload && !Array.isArray(payload) && typeof payload === 'object') {
        windowManager.setHitRegions({
          petId: payload.petId,
          rects: payload.rects,
          dragging: payload.dragging,
          busyUi: payload.busyUi,
          edgePeekSide: payload.edgePeekSide ?? null
        });
      } else {
        windowManager.setHitRegions(payload);
      }
    });
    ipcMain.on('pet:collide-result', (_evt, payload) => windowManager.relayCollision(payload));
    ipcMain.on('pet:request-focus', (_evt, petId) => windowManager.requestKeyboardFocus(petId || getDefaultPetId()));
    ipcMain.handle('pet:set-focusable', (_evt, payload) => {
      if (typeof payload === 'boolean') {
        return windowManager.setPetFocusable(getDefaultPetId(), payload, {
          focus: payload,
          ...(payload ? {} : { keepFocusable: false })
        });
      }
      const petId = payload?.petId || getDefaultPetId();
      const opts = { focus: Boolean(payload?.focus) };
      if (typeof payload?.keepFocusable === 'boolean') {
        opts.keepFocusable = payload.keepFocusable;
      }
      return windowManager.setPetFocusable(petId, Boolean(payload?.focusable), opts);
    });
    ipcMain.on('audio:claim', (_evt, payload) => {
      const channelId = typeof payload === 'string' ? payload : (payload?.channelId ?? null);
      windowManager.broadcastAudioStop(channelId);
    });

    ipcMain.on('pet:position', (_evt, pos) => {
      if (!pos || !Number.isFinite(pos.x) || !Number.isFinite(pos.y)) return;
      const defaultId = getDefaultPetId();
      const petId = pos.petId || defaultId;
      const rx = Math.round(pos.x);
      const ry = Math.round(pos.y);
      if (petId === defaultId) {
        runtimeState.x = rx;
        runtimeState.y = ry;
      }
      const cfg = configStore.get();
      const targetPet = (cfg.pets || []).find(p => p.id === petId);
      const prev = targetPet?.position;
      // Skip disk write when position hasn't actually moved (prevents idle disk thrashing!)
      if (prev && prev.space === 'hull' && prev.x === rx && prev.y === ry) return;
      const nextPos = { space: 'hull', x: rx, y: ry };
      const pets = (cfg.pets || []).map(p => (p.id === petId ? { ...p, position: nextPos } : p));
      configStore.update({ pets, position: petId === defaultId ? nextPos : cfg.position }, { background: true });
    });

    ipcMain.on('pet:runtime-state', (_evt, snapshot) => {
      if (!snapshot || typeof snapshot !== 'object') return;
      const defaultId = getDefaultPetId();
      const petId = snapshot.petId || defaultId;
      const prevMainSleep = isPetSleeping(defaultId);
      const prevSleep = runtimeState.sleeping;
      const prevToy = runtimeState.activeToy;
      runtimeState.petsState = {
        ...(runtimeState.petsState || {}),
        [petId]: {
          sleeping: Boolean(snapshot.sleeping),
          action: snapshot.action || 'idle',
          dragging: Boolean(snapshot.dragging),
          todoOpen: Boolean(snapshot.todoOpen)
        }
      };
      if (petId === defaultId) {
        runtimeState = {
          ...runtimeState,
          ...snapshot,
          petCount: windowManager.getPetCount(),
          petsState: runtimeState.petsState
        };
      } else {
        runtimeState.petCount = windowManager.getPetCount();
      }
      if (snapshot.dragging) httpServer?.releaseLock(petId, 'user-takeover');
      if (prevSleep !== runtimeState.sleeping || prevToy !== runtimeState.activeToy) appTray?.refresh();
      if (prevMainSleep && !isPetSleeping(defaultId)) {
        flushQuietReport().catch(() => {});
      }
      httpServer?.bumpState();
    });

    ipcMain.on('pet:context-menu', (_evt, payload) => windowManager.popupContextMenu(payload?.petId || getDefaultPetId()));
    ipcMain.on('pet:set-toy', (_evt, toy) => {
      runtimeState.activeToy = toy;
      windowManager.sendCommand({ type: 'set-toy', toy });
      appTray?.refresh();
    });
    ipcMain.on('pet:open-chat', (_evt, payload) => {
      const petId = typeof payload === 'string' ? payload : (payload?.petId || getDefaultPetId());
      const imageDataUrl = typeof payload === 'object' ? (payload?.imageDataUrl || null) : null;
      if (isPetSleeping(petId)) {
        refuseWhileSleeping(petId);
        return;
      }
      windowManager.openChatWindow(petId, imageDataUrl);
    });
    ipcMain.on('pet:open-settings', () => windowManager.openSettingsWindow());
    ipcMain.on('chat:ready', () => windowManager.handleChatReady());

    // Todo IPC
    ipcMain.handle('todo:list', () => todoService.list());
    ipcMain.handle('todo:add', (_evt, payload) => {
      const item = todoService.add(payload);
      windowManager.sendTodos(todoService.list());
      return item;
    });
    ipcMain.handle('todo:update', (_evt, { id, patch }) => {
      const item = todoService.update(id, patch);
      windowManager.sendTodos(todoService.list());
      return item;
    });
    ipcMain.handle('todo:delete', (_evt, id) => {
      todoService.remove(id);
      windowManager.sendTodos(todoService.list());
      return true;
    });

    // Chat & Whisper IPC
    ipcMain.handle('chat:history', (_evt, petId) => aiService.getHistory(petId || getDefaultPetId()));
    ipcMain.handle('chat:clear', (_evt, { petId, ids }) => aiService.clearHistory(petId || getDefaultPetId(), ids));
    ipcMain.handle('chat:delete-round', (_evt, { petId, roundIndex } = {}) => {
      const targetId = petId || getDefaultPetId();
      if (typeof aiService.deleteRound === 'function') {
        return aiService.deleteRound(targetId, roundIndex);
      }
      return aiService.getHistory(targetId);
    });
    ipcMain.handle('chat:whisper', (_evt, petId) => runWhisper(petId || getDefaultPetId(), { manual: true }));
    ipcMain.handle('chat:send', (_evt, payload) => handleChatSend(payload));

    // Voice, Weather, Balance & Settings IPC
    ipcMain.handle('voice:list', () => voiceService.listVoices());
    ipcMain.handle('voice:speak', async (_evt, payload = {}) => {
      const cfg = configStore.get();
      const { text, jaText, voiceText, style, mood, voiceCfg, ...overrides } = payload || {};
      const mergedOverride = voiceCfg ? { ...voiceCfg, ...overrides } : overrides;
      const ttsInput = resolveTtsInput({
        text: text || '',
        jaText: jaText || voiceText || '',
        style,
        mood,
        config: cfg,
        voiceCfgOverride: mergedOverride
      });
      if (!ttsInput) {
        throw new Error('当前使用日语 Irodori 语音引擎，该条文本缺少日语配音轨');
      }
      const res = await synthesizeVoiceUnified(ttsInput.text, mergedOverride, {
        style: ttsInput.style,
        mood: ttsInput.mood,
        priority: 'high'
      });
      if (!res) {
        throw new Error('语音合成失败或引擎不可用');
      }
      return {
        cached: res.cached,
        dataUrl: res.audioDataUrl,
        audioDataUrl: res.audioDataUrl,
        mimeType: res.mimeType,
        provider: res.provider,
        volume: cfg.voice?.volume ?? 0.85
      };
    });
    ipcMain.handle('voice:speak-quote', async (_evt, payload = {}) => {
      const cfg = configStore.get();
      if (!cfg.voice?.enabled || cfg.voice?.quoteVoiceEnabled === false) {
        return { audioDataUrl: null, voiceFailed: false, disabled: true };
      }
      const { petId = getDefaultPetId(), text = '', voiceText = '', jaText = '', style = null, mood = null } = payload || {};
      const targetPetId = petId || getDefaultPetId();
      const ttsInput = resolveTtsInput({
        text,
        jaText: jaText || voiceText,
        style,
        mood,
        config: cfg
      });
      if (!ttsInput) {
        return { audioDataUrl: null, voiceFailed: false, skipped: true };
      }

      // Per-pet latest-token deduplication: drop superseded clicks immediately from the GPU queue
      const prevEntry = quoteVoiceTokenByPet.get(targetPetId);
      if (prevEntry?.controller) {
        try { prevEntry.controller.abort(); } catch { /* ignore */ }
      }
      const quoteVoiceToken = ++quoteVoiceSeq;
      const controller = new AbortController();
      quoteVoiceTokenByPet.set(targetPetId, { token: quoteVoiceToken, controller });

      try {
        const res = await synthesizeVoiceUnified(ttsInput.text, null, {
          style: ttsInput.style,
          mood: ttsInput.mood,
          priority: 'high',
          maxQueueWaitMs: 8_000,
          signal: controller.signal
        });
        if (quoteVoiceTokenByPet.get(targetPetId)?.token !== quoteVoiceToken || controller.signal.aborted) {
          return { audioDataUrl: null, voiceFailed: false, superseded: true };
        }
        if (res?.audioDataUrl) {
          return {
            audioDataUrl: res.audioDataUrl,
            voiceFailed: false,
            cached: Boolean(res.cached),
            volume: cfg.voice?.volume ?? 0.85
          };
        }
        return { audioDataUrl: null, voiceFailed: true };
      } catch {
        if (quoteVoiceTokenByPet.get(targetPetId)?.token !== quoteVoiceToken || controller.signal.aborted) {
          return { audioDataUrl: null, voiceFailed: false, superseded: true };
        }
        return { audioDataUrl: null, voiceFailed: true };
      } finally {
        if (quoteVoiceTokenByPet.get(targetPetId)?.token === quoteVoiceToken) {
          quoteVoiceTokenByPet.delete(targetPetId);
        }
      }
    });

    // Quiet mode & global hotkeys IPC
    ipcMain.handle('quiet:set', (_evt, payload) => {
      const durationMs = payload && typeof payload === 'object' ? payload.durationMs : payload;
      return applyQuietDuration(durationMs);
    });
    ipcMain.handle('quiet:get', () => (
      quietMode?.getState?.() || {
        active: false,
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

    ipcMain.handle('env:weather', (_evt, city) => runWeather(getDefaultPetId(), city));
    ipcMain.handle('balance:query', (_evt, provider) => runBalance(getDefaultPetId(), provider));

    ipcMain.handle('settings:get', () => ({
      config: configStore.get(),
      skins: listSkins(skinsDir),
      voices: voiceService.listVoices()
    }));

    ipcMain.handle('settings:save', async (_evt, patch) => {
      const prevCfg = configStore.get();
      const next = configStore.update(patch);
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

    windowManager.create();

    appTray = createAppTray(() => ({
      config: configStore.get(),
      runtime: runtimeState,
      quietState: quietMode?.getState?.() || null,
      skins: listSkins(skinsDir),
      activeSkin: getSkinForPet(getDefaultPetId()),
      petId: getDefaultPetId(),
      visible: windowManager.isVisible(),
      handlers: menuHandlers
    }));

    syncGlobalHotkeys(configStore.get());

    scheduleBackgroundTimers();

    const cfg = configStore.get();
    syncAutoStart(cfg.autoStart);
    async function startHttpApi(port) {
      httpServer = createHttpApiServer({
        host: DEFAULT_HTTP_HOST,
        port,
        handlers: {
          getDefaultPetId: () => getDefaultPetId(),
          getState: () => ({
            ...runtimeState,
            petCount: windowManager.getPetCount(),
            skin: getSkinForPet(getDefaultPetId()).id,
            language: configStore.get().language,
            visible: windowManager.isVisible(),
            display: windowManager.getActiveDisplayInfo(),
            environment: weatherService.getCached(),
            balance: balanceService.getLast(),
            quietState: quietMode?.getState?.() || null,
            todoCount: todoService.list().filter(t => !t.done).length
          }),
          setLock: (petId, lockId) => windowManager.sendCommand({ type: 'set-lock', petId, lockId }),
          triggerAction: ({ petId, action, oneShot, durationMs }) =>
            windowManager.sendCommand({ type: 'action', petId, action, oneShot, durationMs }),
          setPosition: ({ petId, x, y }) => windowManager.sendCommand({ type: 'set-position', petId, x, y }),
          throwPet: ({ petId, vx, vy }) => windowManager.sendCommand({ type: 'throw', petId, vx, vy }),
          setSleep: ({ petId, sleeping }) => windowManager.sendCommand({ type: 'set-sleep', petId, sleeping }),
          say: async ({ petId, text, jaText, durationMs, action, speak, style, mood }) => {
            const cfg = configStore.get();
            const wantVoice = Boolean(speak && (text || jaText));
            const ttsInput = wantVoice
              ? resolveTtsInput({ text, jaText, style, mood: mood || action || undefined, config: cfg })
              : null;
            const bubbleId = nextBubbleId();
            windowManager.sendCommand({
              type: 'say',
              petId,
              bubbleId,
              text,
              durationMs,
              action,
              voicePending: Boolean(ttsInput)
            });
            if (ttsInput) {
              dispatchAsyncVoice({
                petId,
                bubbleId,
                text,
                jaText,
                style,
                mood: mood || action || undefined,
                priority: 'high'
              });
            }
          },
          whisper: ({ petId }) => runWhisper(petId, { manual: true }),
          chat: ({ petId, text, imageDataUrl }) => handleChatSend({ petId, text, imageDataUrl }),
          getChatHistory: (petId) => aiService.getHistory(petId),
          clearChatHistory: (petId) => aiService.clearHistory(petId),
          setToy: (toy) => menuHandlers.setToy(toy),
          selectSkin: (skinId, petId) => selectSkinForPet(skinId, petId),
          handleWorkStatus,
          handleHook: (mapped) => {
            const targetPetId = mapped.petId || null;
            if (mapped.level === 'idle' || mapped.clearWorkStatus) {
              handleWorkStatus({ petId: targetPetId, level: 'idle', text: null, notify: false });
            } else if (mapped.levelIdx >= 0) {
              handleWorkStatus({ petId: targetPetId, level: mapped.level, text: mapped.text, notify: true });
            } else {
              windowManager.sendCommand({ type: 'hook', ...mapped, petId: targetPetId });
            }
          },
          queryWeather: (city, petId) => runWeather(petId || getDefaultPetId(), city),
          queryBalance: (provider, petId) => runBalance(petId || getDefaultPetId(), provider),
          todos: todoService,
          onTodosChanged: () => windowManager.sendTodos(todoService.list()),
          listVoices: () => voiceService.listVoices(),
          speakVoice: ({ text, voiceName, provider, style, mood }) => {
            const override = {};
            if (voiceName) override.voiceName = voiceName;
            if (provider) override.provider = provider;
            return synthesizeVoiceUnified(text, override, { style, mood });
          },
          getConfig: () => configStore.get(),
          updateConfig: async (patch) => {
            const prevCfg = configStore.get();
            const sanitized = stripMaskedSecrets(patch);
            const next = configStore.update(sanitized);
            await applyConfigChange(prevCfg, next);
            return next;
          }
        }
      });
      try {
        await httpServer.start();
      } catch (err) {
        console.warn('[http-api] failed to bind local API port:', err?.message);
      }
    }

    async function restartHttpApi(port) {
      try {
        await httpServer?.stop();
      } catch {
        // Ignore stop errors
      }
      await startHttpApi(port);
    }

    if (cfg.httpApiEnabled) {
      await startHttpApi(cfg.httpPort);
    }
  });

  app.on('before-quit', () => {
    appTray?.destroy();
    appTray = null;
  });

  app.on('will-quit', (event) => {
    if (isExiting) return;
    isExiting = true;
    event.preventDefault();
    clearInterval(whisperTimer);
    clearInterval(sleepTalkTimer);
    clearInterval(todoTimer);
    clearInterval(balanceTimer);
    stopBackgroundPrecache();
    for (const entry of quoteVoiceTokenByPet.values()) {
      try { entry?.controller?.abort(); } catch { /* ignore */ }
    }
    quoteVoiceTokenByPet.clear();
    quietMode?.dispose?.();
    globalShortcut.unregisterAll();
    windowManager?.destroy();
    appTray?.destroy();
    appTray = null;
    Promise.allSettled([
      Promise.resolve(irodoriManager?.stop()),
      Promise.resolve(httpServer?.stop())
    ]).finally(() => {
      app.exit(0);
    });
  });

  app.on('window-all-closed', () => {
    // Stay resident in system tray until explicit Quit.
  });
}
