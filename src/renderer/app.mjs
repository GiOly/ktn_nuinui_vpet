/**
 * Single-Pet Local Transparent Window Renderer for Fujita Kotone (casual 2D full-animation companion).
 *
 * Architecture:
 *   - Kotone is anchored at window-local `(margins.l, margins.t)`; OS window follows physics `(x, y)` in hull-CSS space
 *   - Dragging uses DPI-linearized `e.screenX / scale - hull.x` (zero feedback jitter while window moves)
 *   - Seamless cross-monitor dragging, throwing, wandering, and screen-edge peek via multi-monitor union geometry
 *   - Pixel-accurate alpha hit-testing, zone-aware headpatting, gentle hover stroke, cursor micro-gaze
 *   - Inline floating Quick-Chat popup beside Kotone (`T`/`L` hotkey, context menu, or image drop)
 *   - Video-timeline-synced walking (`leadSec / tailSec`), plush Q-squash, mid-air catch, parabolic slingshot
 */

import { splitBubbleInnerThought } from '../core/bubble-parser.mjs';
import { BASE_PET_SIZE, FONT_PRESETS } from '../core/constants.mjs';
import { computePetHitRect, hitsInteractiveRegion } from '../core/hit-test.mjs';
import {
  DRAG_THRESHOLD_PX,
  SLINGSHOT_MAX_SPEED,
  createPlushPhysics,
  slingshotVelocity
} from '../core/physics.mjs';
import * as quotesMod from '../core/quotes.mjs';
import { computeVoiceSyncPlaybackRate, createStateMachine } from '../core/state-machine.mjs';
import { createAnimPlayer } from './anim-player.mjs';
import { createParticleSystem } from './particles.mjs';
import { createQuickChat } from './quick-chat.mjs';
import { createSfxEngine } from './sfx.mjs';
import { createStarRing } from './star-ring.mjs';

const api = window.kotoneAPI || window.ktnPet;
const petId = new URLSearchParams(window.location.search).get('pet') || 'main';
const AUDIO_CHANNEL_ID = `pet:${petId}`;
const MAX_DROP_IMAGE_BYTES = 5 * 1024 * 1024;
const PLAYBACK_WAIT_MAX_MS = 50_000;
const VOICE_PENDING_TIMEOUT_MS = 12_000;
const QUOTE_MIN_INTERVAL_MS = 1_200;
const QUOTE_VOICE_GRACE_MS = 180;
const IDLE_THROTTLE_MS = 30; // Crisp 30fps calm idle cadence (avoids 60Hz -> 20fps quantization)
const DEFAULT_WALK_LEAD_SEC = 1.38;
const DEFAULT_WALK_TAIL_SEC = 0.88;
const DRAG_BUTTONS_GRACE_MS = 120;
const INTERACTIVE_RESYNC_MS = 180;
const LOST_CAPTURE_IDLE_ABORT_MS = 340;
const HOVER_STROKE_THRESHOLD_PX = 180;
const HOVER_STROKE_COOLDOWN_MS = 4500;
const SEDENTARY_THRESHOLD_MS = 45 * 60_000;
const DAILY_MICRO_THEATER_ACTIONS = new Set([
  'peek_passbook',
  'wrap_gift',
  'fix_hairpin',
  'music_groove',
  'caught_snacking',
  'eat_onigiri',
  'eat_pudding',
  'idol_wink_kiss',
  'big_stretch',
  'wave_glowstick'
]);
const MANUAL_ACTION_QUOTE_KIND = Object.freeze({
  coin_sparkle: 'coin',
  happy_pat: 'pat',
  shy_blush: 'shy_blush',
  pout: 'pout',
  idle_wave: 'idle_wave',
  bounce_dizzy: 'dizzy',
  edge_peek: 'edge_peek',
  whisper_1: 'local_whisper',
  whisper_2: 'local_whisper'
});
const NON_VOICE_SYNC_ACTIONS = new Set([
  'idle',
  'idle_blink',
  'walk',
  'walk_left',
  'turn',
  'dangle',
  'bounce_dizzy',
  'sleep_start',
  'sleep_loop',
  'sleep_wake',
  'edge_cling',
  'edge_cling_open',
  'edge_cling_blink',
  'edge_cling_left',
  'edge_cling_left_open',
  'edge_cling_left_blink',
  'edge_peek_rest',
  'edge_peek_rest_left',
  'work_thinking'
]);
const PROP_OR_SEATED_ACTIONS = new Set([
  'sleep_start',
  'sleep_loop',
  'sleep_wake',
  'bounce_dizzy',
  'eat_onigiri',
  'eat_pudding',
  'caught_snacking',
  'peek_passbook',
  'wrap_gift',
  'fix_hairpin',
  'big_stretch',
  'work_thinking',
  'walk',
  'walk_left',
  'dangle'
]);
const EDGE_CLING_STATIC_ACTIONS = new Set([
  'edge_cling_open',
  'edge_cling_blink',
  'edge_cling_left_open',
  'edge_cling_left_blink'
]);

/**
 * Maps drag-release timestamp on dangle.webm (1.25s..6.00s) to the height-matched landing frame
 * on the 6.00s..8.04s outro so releasing mid-lift NEVER teleports Kotone upward.
 * Returns null when curTime < 1.40s (feet still grounded -> exit straight to idle + micro squash).
 */
function mapDangleReleaseSec(curTime, holdEnd = 6.0, duration = 8.04) {
  if (!Number.isFinite(curTime) || curTime < 1.40) return null;
  const safeEnd = Number.isFinite(holdEnd) ? holdEnd : 6.0;
  const maxSec = Number.isFinite(duration) ? Math.max(safeEnd, duration - 0.35) : 7.65;
  let target;
  if (curTime < 1.70) target = 6.79;
  else if (curTime < 1.90) target = 6.75;
  else if (curTime < 2.15) target = 6.71;
  else if (curTime < 2.40) target = 6.62;
  else if (curTime < 2.80) target = 6.54;
  else if (curTime < 3.35) target = 6.08;
  else target = safeEnd;
  return Math.min(maxSec, target);
}

function resolveSeamBlendMode(fromAct, toAct, { isInterrupt = false, isCrossFlip = false, spec = null } = {}) {
  if (isCrossFlip) return 'cut';
  if (fromAct && toAct && fromAct === toAct) return 'cut';
  if (EDGE_CLING_STATIC_ACTIONS.has(fromAct) && EDGE_CLING_STATIC_ACTIONS.has(toAct)) return 'cut';
  if (isInterrupt) return 'kinetic';
  if (spec?.blendPolicy === 'cut' || spec?.blendPolicy === 'kinetic' || spec?.blendPolicy === 'live') {
    return spec.blendPolicy;
  }
  if (toAct === 'idle' || toAct === 'sleep_loop' || toAct === 'sleep_wake' || EDGE_CLING_STATIC_ACTIONS.has(toAct)) {
    return 'live';
  }
  return 'live';
}

function petWindowMargins(size = BASE_PET_SIZE) {
  const s = Math.max(96, Number(size) || BASE_PET_SIZE);
  return {
    l: Math.round(Math.max(190, s * 0.9)),
    r: Math.round(Math.max(190, s * 0.9)),
    t: Math.round(Math.max(320, s * 1.35)),
    b: Math.round(Math.max(150, s * 0.6))
  };
}

const els = {
  fxCanvas: document.getElementById('fx-canvas'),
  petsStage: document.getElementById('pets-stage'),
  speechBubbleTemplate: document.getElementById('speech-bubble-template'),
  starRingRoot: document.getElementById('star-ring-root'),
  quickChatHost: document.getElementById('quick-chat-host')
};

const QUICK_CHAT_PANEL_WIDTH = 304;
const VOICE_SPEAKER_SVG = `<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" fill="currentColor" stroke="none"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/><path d="M18.8 5.8a9 9 0 0 1 0 12.4"/></svg>`;
const VOICE_MUTED_SVG = `<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" fill="currentColor" stroke="none"/><line x1="22" y1="9" x2="16" y2="15"/><line x1="16" y1="9" x2="22" y2="15"/></svg>`;

const fxCtx = els.fxCanvas.getContext('2d');
const particles = createParticleSystem(els.fxCanvas);
const sfx = createSfxEngine();
const quotePicker = quotesMod.createQuotePicker({ minIntervalMs: QUOTE_MIN_INTERVAL_MS });
let lastQuoteShownAt = -Infinity;

let config = null;
let casualSkin = null;
let desktop = {
  scale: 1,
  hull: { x: 0, y: 0, width: 1280, height: 720 },
  areas: [{ id: 0, x: 0, y: 0, width: 1280, height: 720 }],
  panels: [{ id: 0, x: 0, y: 0, width: 1280, height: 720 }],
  primaryIndex: 0
};

let actor = null;
let margins = petWindowMargins(BASE_PET_SIZE);
let hovered = false;

let lastReportedHitKey = '';
let lastReportedStateKey = '';
let lastSentBoundsKey = '';
let lastSentFlightKey = '';
let lastSentInteractive = false;
let lastInteractiveTrueSentAt = 0;
let currentHitRects = [];
let lastHitReportAt = 0;
let lastHitStructKey = '';
let lastReportedPosAt = 0;
let lastReportedPos = null;
let lastBounceSfxAt = 0;
let activeAudio = null;
let activeAudioPlaying = false;
let windowFocusable = false;
let quietState = { active: false, manualActive: false, autoActive: false, presenceMode: 'active', deferredCount: 0 };
let presenceMode = 'active'; // 'active' | 'focus' | 'quiet'
let focusTuckedEdge = false;
let deferredDigest = { count: 0, items: [], voiceText: '', style: 'Warm' };
let lastLocalCursor = { x: 0, y: 0, at: -Infinity };
let lastUserActivityAt = performance.now();
let lastAppliedFlipX = 1;
let lastSlingTensionBucket = -1;

function isQuietActive() {
  return Boolean(quietState?.active || presenceMode === 'quiet');
}

function isManualQuietActive() {
  return Boolean(
    quietState?.manualActive ||
    (presenceMode === 'quiet' && !quietState?.autoActive)
  );
}

function isFocusActive() {
  return Boolean(!isQuietActive() && presenceMode === 'focus');
}

function playSfx(kind, opts = {}) {
  if (isQuietActive() && !opts?.bypassQuiet) return false;
  return sfx.play(kind, opts);
}

function estimateReadingTimeMs(text) {
  const len = String(text || '').trim().length;
  return Math.max(3200, Math.min(11_000, 1800 + len * 145));
}

async function setPetFocusable(focusable, { focus = false, force = false, keepFocusable = undefined } = {}) {
  const next = Boolean(focusable);
  if (!force && next === windowFocusable && !focus && keepFocusable === undefined) {
    return;
  }
  windowFocusable = next;
  if (typeof api.setFocusable === 'function') {
    const payload = { petId, focusable: next, focus: next ? Boolean(focus) : false };
    if (keepFocusable !== undefined) payload.keepFocusable = Boolean(keepFocusable);
    try {
      await api.setFocusable(payload);
    } catch {
      // Ignore IPC errors
    }
    return;
  }
  if (next && focus) {
    api.requestKeyboardFocus?.(petId);
  }
}

// Tactile slingshot state (hull-CSS anchor; activates via Shift+drag, middle-drag, or double-press hold >=120ms & pull >=14px)
let slingshot = null; // { anchorX, anchorY, active }

const starRing = createStarRing({
  container: els.starRingRoot,
  getLanguage: () => (config?.language === 'ja' ? 'ja' : 'zh'),
  onOpenNativeMenu: ({ x, y } = {}) => {
    api.openContextMenu({
      petId,
      x: Number.isFinite(x) ? x : 0,
      y: Number.isFinite(y) ? y : 0
    });
  },
  onHitChange: () => {
    reportHitRegionsNow();
  },
  onAction: (ev) => {
    if (!ev || !actor) return;
    lastUserActivityAt = performance.now();
    if (ev.id === 'talk') {
      if (actor.sm.getFlags().sleeping) {
        actor.sayQuote('sleep_mumble', { force: true, allowSleepVoice: true, volumeScale: 0.45, hasAnimation: true });
        return;
      }
      quickChat.open();
      positionFloatingPanel(els.quickChatHost, QUICK_CHAT_PANEL_WIDTH);
    } else if (ev.id === 'whisper') {
      if (actor.sm.getFlags().sleeping) {
        actor.sayQuote('sleep_mumble', { force: true, allowSleepVoice: true, volumeScale: 0.45, hasAnimation: true });
        return;
      }
      if (typeof api.triggerWhisper === 'function') {
        api.triggerWhisper(petId).catch?.(() => {});
      } else {
        actor.sayQuote('local_whisper', { force: true });
      }
    } else if (ev.id === 'play-action' && ev.actionId) {
      handleCommand({ type: 'action', action: ev.actionId, oneShot: true });
    } else if (ev.id === 'mode' && ev.nextMode) {
      playSfx('bubble_pop', { volumeScale: 0.72 });
      starRing.setState({ presenceMode: ev.nextMode });
      api.setPresenceMode?.(ev.nextMode)?.catch?.(() => {});
    } else if (ev.id === 'sleep') {
      handleCommand({ type: 'toggle-sleep' });
    } else if (ev.id === 'settings') {
      api.openSettingsWindow?.();
    }
  }
});

function syncStarRingState({ forceRefresh = false } = {}) {
  const sleeping = Boolean(actor?.sm?.getFlags?.().sleeping);
  starRing.setState({ sleeping, presenceMode, forceRefresh });
}

function openStarRingAt(clientX, clientY) {
  if (!actor) return;
  // Pause active walking / focus-walk so Kotone never slides out from under the Star Ring buttons
  actor.clearPendingFocusEdgeSide?.({ rescueOffscreen: true });
  actor.clearPendingWalkAfterEdgeExit?.();
  actor.brakeVideoWalkIfActive?.({ withDust: false });
  actor.physics.stopWalk?.();

  const st = actor.physics.getState();
  const sz = st.size || BASE_PET_SIZE;
  const { winCssW, winCssH } = getWinCssDims(sz);
  const area = actor.physics.getCurrentArea();
  const winOriginX = st.x - margins.l;
  const winOriginY = st.y - margins.t;
  const bounds = {
    minX: Math.max(0, area.x - winOriginX),
    minY: Math.max(0, area.y - winOriginY),
    maxX: Math.min(winCssW, area.x + area.width - winOriginX),
    maxY: Math.min(winCssH, area.y + area.height - winOriginY)
  };
  const anchorX = margins.l + sz / 2;
  const anchorY = margins.t + sz * 0.48;
  const radius = Math.round(Math.max(106, Math.min(144, sz * 0.62)));
  quickChat.close();
  actor.hideTip();
  syncStarRingState({ forceRefresh: true });
  starRing.open({
    anchorX,
    anchorY,
    viewportW: winCssW,
    viewportH: winCssH,
    radius,
    bounds,
    clientX,
    clientY
  });
  playSfx('bubble_pop', { volumeScale: 0.68 });
}

const quickChat = createQuickChat({
  container: els.quickChatHost,
  api,
  petId,
  onVisibilityChange: (isOpen) => {
    if (isOpen) {
      starRing.close({ immediate: true });
      actor?.hideBubble({ immediate: true });
      actor?.syncDeferredBadge?.();
      setPetFocusable(true, { focus: true });
    } else {
      actor?.syncDeferredBadge?.();
      if (deferredDigest.count > 0) {
        api.flushQuietReport?.().catch?.(() => {});
      }
      setPetFocusable(false, { keepFocusable: false });
    }
    reportHitRegionsNow();
  },
  onLayoutChange: () => {
    reportHitRegionsNow();
  },
  onFocusRequest: (opts = {}) => setPetFocusable(true, { focus: true, ...opts }),
  onSubmitStart: () => {
    if (!actor || actor.sm.getFlags().sleeping) return;
    lastUserActivityAt = performance.now();
    actor.sm.setThinking?.(true, 18_000);
    const thinkText = (config?.language === 'ja')
      ? 'えっと、ちょっと考えてますね…♪'
      : '嗯哼，ことね认真想一下怎么回你哦…♪';
    actor.showBubble(thinkText, { slot: 'thinking', persistent: true });
  },
  onSubmitError: (errMsg, meta = {}) => {
    if (!actor) return;
    actor.sm.clearThinking?.();
    const lang = config?.language === 'ja' ? 'ja' : 'zh';
    const actions = meta?.needsSetup
      ? [{ id: 'open-settings-ai', label: lang === 'ja' ? '⚙️ AI設定へ' : '⚙️ 前往配置 AI', primary: true }]
      : [];
    actor.showBubble(String(errMsg || (lang === 'ja' ? '送信に失敗しました…' : '发送失败啦…')), {
      durationMs: meta?.needsSetup ? 7500 : 4800,
      actions,
      forceShow: true
    });
  }
});

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function stripBubbleMarkdown(raw) {
  return String(raw ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/```[a-zA-Z0-9_-]*\n?([\s\S]*?)```/g, '$1')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/__([^_\n]+)__/g, '$1')
    .replace(/~~([^~\n]+)~~/g, '$1')
    .replace(/(^|[^\w*])\*([^*\n]+)\*(?=[^\w*]|$)/g, '$1$2')
    .replace(/\*\*/g, '')
    .replace(/`/g, '')
    .trim();
}

function toHullCss(screenX, screenY) {
  const s = desktop?.scale || 1;
  const hull = desktop?.hull || { x: 0, y: 0 };
  return {
    x: screenX / s - hull.x,
    y: screenY / s - hull.y
  };
}

function getWinCssDims(sz) {
  const m = petWindowMargins(sz);
  return {
    margins: m,
    winCssW: sz + m.l + m.r,
    winCssH: sz + m.t + m.b
  };
}

function computeBubblePxForSize(petSize) {
  const base = Math.max(10, Math.min(28, Number(config?.font?.size) || 14));
  if (config?.font?.followPet === false) return base;
  const ratio = Math.max(0.65, Math.min(1.6, (petSize || BASE_PET_SIZE) / BASE_PET_SIZE));
  return Math.round(base * ratio * 10) / 10;
}

function applyFontAndTheme() {
  const family = FONT_PRESETS[config?.font?.family] || FONT_PRESETS.clean;
  const size = Math.max(10, Math.min(28, Number(config?.font?.size) || 14));
  const lang = config?.language || 'zh';
  document.documentElement.style.setProperty('--pet-font', family);
  document.documentElement.style.setProperty('--bubble-size', `${size}px`);
  if (actor) {
    actor.root.style.setProperty('--bubble-size', `${computeBubblePxForSize(actor.cfg.size)}px`);
  }
  quickChat.setLanguage(lang);
  quickChat.setAiConfigured?.(Boolean(config?.ai?.enabled && config?.ai?.apiKey));
  actor?.updateStatusBadge?.();
  actor?.syncDeferredBadge?.();
  syncStarRingState({ forceRefresh: true });
}

function spawnCatchScorePopup(localX, localY, speed, lang = 'zh') {
  const yen = Math.min(999, Math.max(100, Math.round(speed / 5.5 / 10) * 10));
  const popup = document.createElement('div');
  popup.className = 'catch-score-popup';
  popup.style.left = `${Math.round(localX)}px`;
  popup.style.top = `${Math.round(localY)}px`;
  popup.textContent = lang === 'ja' ? `+${yen}円! ナイスキャッチ♪` : `+${yen} 円! 稳稳接住♪`;
  document.body.appendChild(popup);
  setTimeout(() => popup.remove(), 1000);
}

function createPetActor(petCfg, initialPosition) {
  const skin = casualSkin;
  const sz = petCfg.size || BASE_PET_SIZE;
  const dims = getWinCssDims(sz);
  margins = dims.margins;
  particles.resize(dims.winCssW, dims.winCssH);

  const primaryArea = desktop.areas[desktop.primaryIndex] || desktop.areas[0];
  const initX = Number.isFinite(initialPosition?.x)
    ? initialPosition.x
    : Math.max(primaryArea.x + 20, primaryArea.x + primaryArea.width - sz - 28);
  const initY = Number.isFinite(initialPosition?.y)
    ? initialPosition.y
    : Math.max(primaryArea.y, primaryArea.y + primaryArea.height - sz);

  const root = document.createElement('div');
  root.className = 'pet-root';
  root.dataset.petId = petCfg.id;
  root.innerHTML = `
    <button type="button" class="deferred-badge" hidden></button>
    <div class="pet-hitbox">
      <div class="pet-hit-catch" aria-hidden="true"></div>
      <div class="pet-shadow" aria-hidden="true"></div>
      <div class="pet-visual">
        <video class="anim-layer anim-video-a is-canvas-decoder" muted playsinline preload="auto" hidden></video>
        <video class="anim-layer anim-video-b is-canvas-decoder" muted playsinline preload="auto" hidden></video>
        <canvas class="anim-layer anim-video-canvas" width="960" height="540" hidden></canvas>
        <img class="anim-layer anim-image" alt="${escapeHtml(petCfg.name || '藤田ことね')}" draggable="false" hidden />
        <canvas class="anim-layer anim-sheet" hidden></canvas>
        <div class="anim-layer anim-procedural"></div>
      </div>
      <div class="pet-status-badge" hidden aria-hidden="true"></div>
      <div class="pet-tooltip"></div>
    </div>
  `;
  let bubbleNode = null;
  if (els.speechBubbleTemplate?.content?.firstElementChild) {
    bubbleNode = els.speechBubbleTemplate.content.firstElementChild.cloneNode(true);
  } else {
    const tmp = document.createElement('div');
    tmp.innerHTML = `
      <div id="speech-bubble" class="speech-bubble" hidden role="status" aria-live="polite">
        <div class="bubble-nameplate" aria-hidden="true">
          <span class="bubble-nameplate-star">✦</span>
          <span class="bubble-nameplate-name">ことね</span>
        </div>
        <div class="speech-body">
          <div class="speech-text"></div>
          <div class="speech-inner-divider gk-sparkle-divider" hidden aria-hidden="true">
            <span class="gk-star">✦</span>
          </div>
          <div class="speech-inner" hidden>
            <span class="speech-inner-tag">小声</span>
            <span class="speech-inner-text"></span>
          </div>
          <div class="bubble-actions" hidden></div>
        </div>
        <button type="button" class="voice-badge" hidden aria-label="语音状态"></button>
        <div class="bubble-tail"></div>
      </div>
    `;
    bubbleNode = tmp.firstElementChild;
  }
  const hitboxSlot = root.querySelector('.pet-hitbox');
  root.insertBefore(bubbleNode, hitboxSlot);
  els.petsStage.innerHTML = '';
  els.petsStage.appendChild(root);

  const hitbox = root.querySelector('.pet-hitbox');
  const shadow = root.querySelector('.pet-shadow');
  const visual = root.querySelector('.pet-visual');
  const imageEl = root.querySelector('.anim-image');
  const sheetCanvas = root.querySelector('.anim-sheet');
  const bubble = root.querySelector('.speech-bubble');
  const bubbleNameplate = root.querySelector('.bubble-nameplate');
  const bubbleText = root.querySelector('.speech-text');
  const bubbleInnerDivider = root.querySelector('.speech-inner-divider');
  const bubbleInner = root.querySelector('.speech-inner');
  const bubbleInnerTag = root.querySelector('.speech-inner-tag');
  const bubbleInnerText = root.querySelector('.speech-inner-text');
  const bubbleActions = root.querySelector('.bubble-actions');
  const bubbleTail = root.querySelector('.bubble-tail');
  const voiceBadge = root.querySelector('.voice-badge');
  const statusBadge = root.querySelector('.pet-status-badge');
  const deferredBadge = root.querySelector('.deferred-badge');
  const tooltip = root.querySelector('.pet-tooltip');

  function applySkinAlphaFix(nextSkin) {
    const hasVideo = Object.values(nextSkin?.actions || {}).some((a) => a?.mode === 'video');
    document.documentElement.classList.toggle('pet-alpha-fix', hasVideo);
  }

  function applySkinGroundOffset(nextSkin) {
    const ratio = Number.isFinite(nextSkin?.groundLineRatio) ? nextSkin.groundLineRatio : 0.92;
    const clampedRatio = Math.max(0.5, Math.min(1.0, ratio));
    const offsetPct = (1 - clampedRatio) * 100;
    const tf = offsetPct > 0.01 ? `translateY(${offsetPct.toFixed(2)}%)` : '';
    root.style.setProperty('--img-ground-offset', offsetPct > 0.01 ? `${offsetPct.toFixed(2)}%` : '0%');
    if (sheetCanvas) sheetCanvas.style.transform = tf;
    applySkinAlphaFix(nextSkin);
  }
  applySkinGroundOffset(skin);

  function updateStatusBadge() {
    if (!statusBadge) return;
    const lang = config?.language === 'ja' ? 'ja' : 'zh';
    if (isQuietActive()) {
      const label = lang === 'ja' ? '通知オフ' : '静音中';
      statusBadge.innerHTML = `<span class="psb-star">✦</span><span>${label}</span>`;
      statusBadge.classList.add('is-on', 'is-quiet');
      statusBadge.classList.remove('is-focus');
      statusBadge.hidden = false;
    } else if (isFocusActive()) {
      const label = lang === 'ja' ? '集中伴走' : '伴读中';
      statusBadge.innerHTML = `<span class="psb-star">✦</span><span>${label}</span>`;
      statusBadge.classList.add('is-on', 'is-focus');
      statusBadge.classList.remove('is-quiet');
      statusBadge.hidden = false;
    } else {
      statusBadge.classList.remove('is-on', 'is-quiet', 'is-focus');
      statusBadge.hidden = true;
      statusBadge.textContent = '';
    }
  }

  function syncDeferredBadge() {
    if (!deferredBadge) return;
    const count = Math.max(0, Number(deferredDigest?.count) || 0);
    const shouldShow = Boolean(
      count > 0 &&
      !isQuietActive() &&
      bubble.hidden &&
      !quickChat.isOpen() &&
      !isSleepingState()
    );
    if (shouldShow) {
      const lang = config?.language === 'ja' ? 'ja' : 'zh';
      deferredBadge.textContent = lang === 'ja'
        ? `✦ ${count}件のメモ >>`
        : `✦ ${count} 条悄悄话 >>`;
      deferredBadge.hidden = false;
      requestAnimationFrame(() => {
        if (!deferredBadge.hidden) deferredBadge.classList.add('is-on');
      });
    } else {
      deferredBadge.classList.remove('is-on');
      deferredBadge.hidden = true;
    }
    reportHitRegionsNow();
  }

  hitbox.style.width = `${sz}px`;
  hitbox.style.height = `${sz}px`;
  root.style.setProperty('--bubble-size', `${computeBubblePxForSize(sz)}px`);
  tooltip.textContent = petCfg.name || '藤田ことね';
  quickChat.setPetName(petCfg.name || '藤田ことね');

  function hideTip() {
    tooltip.classList.remove('is-on');
  }

  function showTipAt(clientX, clientY) {
    if (config?.nameTooltipEnabled !== true || quickChat.isOpen()) {
      hideTip();
      return;
    }
    const { winCssW, winCssH } = getWinCssDims(physics.getState().size);
    const tw = tooltip.offsetWidth || 86;
    const th = tooltip.offsetHeight || 24;
    const maxX = Math.max(8, winCssW - tw - 8);
    const maxY = Math.max(8, winCssH - th - 8);
    let tx = clientX + 14;
    let ty = clientY + 18;
    if (tx > maxX) tx = Math.max(8, clientX - tw - 12);
    if (ty > maxY) ty = Math.max(8, clientY - th - 12);
    tooltip.style.left = `${Math.round(tx)}px`;
    tooltip.style.top = `${Math.round(ty)}px`;
    tooltip.classList.add('is-on');
  }

  const physics = createPlushPhysics({
    x: initX,
    y: initY,
    size: sz,
    workArea: primaryArea,
    areas: desktop.areas,
    panels: desktop.panels,
    confineToScreen: Boolean(config?.confineToScreen),
    fixedEnabled: Boolean(petCfg.fixedEnabled),
    sideAllow: true,
    physics: config?.physics
  });

  // Seed initial edge so booting at default bottom-right corner starts calmly in idle
  const sm = createStateMachine({ initialNearEdge: physics.getState().edge, skin });

  // Video-timeline-synced walk state (dsh-pet leadSec/tailSec precision!)
  const FOCUS_WALK_SPEED_PX_S = 240;
  const FOCUS_WALK_PLAYBACK_RATE = 1.28;
  const FOCUS_WALK_MAX_LEG_PX = 680;
  const FOCUS_EDGE_HIDE_MS = 200;
  const FOCUS_EDGE_POP_OUT_MS = 380;

  let videoWalk = null; // { action, startX, startY, targetX, targetY, leadSec, tailSec, startSec, allowOffscreen, enteringEdge, chainFocusWalk, easeIn, easeOut, playbackRate, preParkedChain, startedAt, durationMs }
  let prePlannedWander = null; // { action, effectiveAction, targetX, leadSec, tailSec, fromX, expiresAt }
  let pendingWalkAfterEdgeExit = null; // { targetX, leadSec, tailSec }
  let focusEdgeWalk = null; // { side, areaIdx, area, edgeX, offscreenX, targetY, phase: 'walking'|'hiding', hideTimer, hideAction }
  let pendingFocusReveal = false;
  let sleepStartBeganAt = 0;
  let pendingTransitionMeta = null; // { blendMode, useInteractStart, targetAct }
  let beatClipEpoch = 0;
  let lastReadyActionId = null;

  function setFocusWalkHidden(hidden) {
    root.style.visibility = hidden ? 'hidden' : '';
  }

  function resolveFocusClingOpenAction(side) {
    const acts = inst.skin?.actions || {};
    if (side === 'left') {
      if (acts.edge_cling_left_open) return 'edge_cling_left_open';
      if (acts.edge_cling_left) return 'edge_cling_left';
    }
    if (acts.edge_cling_open) return 'edge_cling_open';
    if (acts.edge_cling) return 'edge_cling';
    return 'idle';
  }

  function clearFocusEdgeWalk({ rescueOffscreen = true } = {}) {
    pendingFocusReveal = false;
    if (!focusEdgeWalk) {
      setFocusWalkHidden(false);
      return false;
    }
    if (focusEdgeWalk.hideTimer) {
      clearTimeout(focusEdgeWalk.hideTimer);
      focusEdgeWalk.hideTimer = null;
    }
    focusEdgeWalk = null;
    setFocusWalkHidden(false);
    if (rescueOffscreen && !isEdgePeeking()) {
      physics.clampToDisplays?.();
    }
    return true;
  }

  function beginFocusEdgeHideAndPeek() {
    if (!focusEdgeWalk || !isFocusActive() || isSleepingState()) {
      clearFocusEdgeWalk({ rescueOffscreen: true });
      return false;
    }
    const { side, areaIdx, area, targetY } = focusEdgeWalk;
    const szNow = physics.getState().size || BASE_PET_SIZE;
    // Park the hidden window at exact enterEdgePeek(startHidden: true) origin (100% behind bezel) so pop-out has 0px jump!
    const hiddenX = side === 'left' ? area.x - szNow : area.x + area.width;
    videoWalk = null;
    prePlannedWander = null;
    setFocusWalkHidden(true);
    physics.setPosition(hiddenX, targetY, { clampToScreen: false, vx: 0, vy: 0 });
    physics.setKinematicVelocity?.(0, 0);
    if (focusEdgeWalk.hideTimer) {
      clearTimeout(focusEdgeWalk.hideTimer);
      focusEdgeWalk.hideTimer = null;
    }
    const hideAction = resolveFocusClingOpenAction(side);
    focusEdgeWalk.phase = 'hiding';
    focusEdgeWalk.hideAction = hideAction;

    // Pre-paint the edge_cling pose while cleanly hidden behind the outer bezel so pop-out has 0ms swap latency!
    const peekFacing = side === 'left' ? 1 : -1;
    const hideFlipX = resolveVisualFlipX({ targetAct: hideAction, edgePeekSide: side, pivotSide: side }, peekFacing);
    animPlayer.setAction(hideAction, {
      forceLoop: true,
      instantReveal: true,
      blendMode: 'cut',
      flipX: hideFlipX
    });

    focusEdgeWalk.hideTimer = setTimeout(() => {
      if (!focusEdgeWalk || focusEdgeWalk.phase !== 'hiding' || !isFocusActive() || isSleepingState()) {
        clearFocusEdgeWalk({ rescueOffscreen: true });
        return;
      }
      const tuckSide = focusEdgeWalk.side;
      const tuckAreaIdx = focusEdgeWalk.areaIdx;
      focusEdgeWalk.hideTimer = null;
      focusEdgeWalk = null;
      physics.enterEdgePeek?.(tuckSide, {
        areaIdx: tuckAreaIdx,
        startHidden: true,
        durationMs: FOCUS_EDGE_POP_OUT_MS
      });
      // Reveal inside the next frame() AFTER peek-left/right class, tilt, and bounds are applied (zero 1-frame flash!)
      pendingFocusReveal = true;
      focusTuckedEdge = true;
      reportHitRegionsNow();
    }, FOCUS_EDGE_HIDE_MS);
    return true;
  }

  function launchNextFocusWalkLeg({ skipLead = false } = {}) {
    if (!focusEdgeWalk || !isFocusActive() || isSleepingState()) {
      clearFocusEdgeWalk({ rescueOffscreen: true });
      return false;
    }
    const st = physics.getState();
    const szNow = st.size || BASE_PET_SIZE;
    const scale = szNow / BASE_PET_SIZE;
    const remX = focusEdgeWalk.offscreenX - st.x;
    const absRem = Math.abs(remX);
    if (absRem < 10) {
      return beginFocusEdgeHideAndPeek();
    }
    const mp = inst.skin?.pools?.moves?.default || {};
    const baseLeadSec = Number.isFinite(mp.leadSec) ? mp.leadSec : DEFAULT_WALK_LEAD_SEC;
    const baseTailSec = Number.isFinite(mp.tailSec) ? mp.tailSec : DEFAULT_WALK_TAIL_SEC;
    const walkingLeft = remX < 0;
    const effectiveAction = (walkingLeft && inst.skin?.actions?.walk_left?.mode === 'video')
      ? 'walk_left'
      : 'walk';
    const spec = inst.skin?.actions?.[effectiveAction];
    if (spec?.mode !== 'video') {
      return beginFocusEdgeHideAndPeek();
    }
    const clipDurSec = (Number.isFinite(spec.durationMs) && spec.durationMs > 0 ? spec.durationMs : 5209) / 1000;
    const maxStrideSec = Math.max(0.6, clipDurSec - baseLeadSec - baseTailSec);
    const speedMediaPxS = FOCUS_WALK_SPEED_PX_S * scale;
    const maxLegPx = Math.min(FOCUS_WALK_MAX_LEG_PX * scale, maxStrideSec * speedMediaPxS);
    const isFinalLeg = absRem <= maxLegPx;
    const legDist = isFinalLeg ? absRem : maxLegPx;
    const legFracTotal = Math.min(1, legDist / Math.max(1, absRem));
    const legTargetX = isFinalLeg
      ? focusEdgeWalk.offscreenX
      : (st.x + Math.sign(remX) * legDist);
    const legTargetY = st.y + (focusEdgeWalk.targetY - st.y) * legFracTotal;
    const strideSec = Math.max(0.55, Math.min(maxStrideSec, legDist / Math.max(60, speedMediaPxS)));
    const legTailSec = Math.max(baseTailSec, clipDurSec - (baseLeadSec + strideSec));

    focusEdgeWalk.phase = 'walking';
    focusEdgeWalk.hideAction = null;
    inst.startVideoWalk({
      action: 'walk',
      targetX: legTargetX,
      targetY: legTargetY,
      leadSec: baseLeadSec,
      tailSec: legTailSec,
      startSec: skipLead ? baseLeadSec : 0,
      allowOffscreen: isFinalLeg,
      enteringEdge: isFinalLeg,
      chainFocusWalk: !isFinalLeg,
      easeIn: !skipLead,
      easeOut: false,
      playbackRate: FOCUS_WALK_PLAYBACK_RATE
    });
    return true;
  }

  function startFocusWalkIntoEdge() {
    clearFocusEdgeWalk({ rescueOffscreen: false });
    inst.stopVideoWalk();
    physics.stopWalk();
    const target = physics.getNearestOuterHorizontalEdge?.();
    if (!target) {
      const area = physics.getCurrentArea();
      const st = physics.getState();
      const fallbackSide = (st.x + st.size / 2) < (area.x + area.width / 2) ? 'left' : 'right';
      physics.enterEdgePeek?.(fallbackSide, { startHidden: true, durationMs: FOCUS_EDGE_POP_OUT_MS });
      focusTuckedEdge = true;
      reportHitRegionsNow();
      return true;
    }
    focusEdgeWalk = {
      side: target.side,
      areaIdx: target.areaIdx,
      area: target.area,
      edgeX: target.edgeX,
      offscreenX: target.offscreenX,
      targetY: target.targetY,
      phase: 'walking',
      hideTimer: null,
      hideAction: null
    };
    return launchNextFocusWalkLeg({ skipLead: false });
  }

  function completeFocusEdgeWalkLeg() {
    if (!videoWalk) return false;
    const vwNow = videoWalk;
    if (!vwNow.enteringEdge && !vwNow.chainFocusWalk) return false;
    const endY = Number.isFinite(vwNow.targetY) ? vwNow.targetY : physics.getState().y;
    physics.setPosition(vwNow.targetX, endY, { clampToScreen: !vwNow.allowOffscreen, vx: 0, vy: 0 });
    physics.setKinematicVelocity?.(0, 0);
    if (vwNow.enteringEdge) {
      return beginFocusEdgeHideAndPeek();
    }
    videoWalk = null;
    return launchNextFocusWalkLeg({ skipLead: true });
  }

  function markNextTransition({ blendMode = null, useInteractStart = false, targetAct = null } = {}) {
    pendingTransitionMeta = {
      blendMode: blendMode || null,
      useInteractStart: Boolean(useInteractStart),
      targetAct: targetAct || null
    };
  }

  function consumeNextTransition(actionId) {
    if (!pendingTransitionMeta) return null;
    if (pendingTransitionMeta.targetAct && pendingTransitionMeta.targetAct !== actionId) {
      return null;
    }
    const meta = pendingTransitionMeta;
    pendingTransitionMeta = null;
    return meta;
  }

  function planWanderFromResolved(resolved) {
    const st = physics.getState();
    if (st.mode !== 'idle' || videoWalk || inst.cfg.fixedEnabled) return null;
    const szNow = st.size || BASE_PET_SIZE;
    const area = physics.getCurrentArea();
    const mp = resolved?.moveParams || inst.skin?.pools?.moves?.default || {};
    const minD = (mp.minDist || 135) * (szNow / BASE_PET_SIZE);
    const maxD = (mp.maxDist || 240) * (szNow / BASE_PET_SIZE);
    const dist = minD + Math.random() * Math.max(20, maxD - minD);
    const leftSpace = st.x - (area.x + 12);
    const rightSpace = (area.x + area.width - szNow - 12) - st.x;
    const minWalkRoom = Math.max(48, minD * 0.65);
    const canLeft = leftSpace >= minWalkRoom;
    const canRight = rightSpace >= minWalkRoom;
    let dir;
    if (canLeft && canRight) {
      dir = Math.random() < 0.5 ? -1 : 1;
    } else if (canLeft) {
      dir = -1;
    } else if (canRight) {
      dir = 1;
    } else {
      dir = leftSpace > rightSpace ? -1 : 1;
    }
    const maxAvail = dir > 0 ? rightSpace : leftSpace;
    if (maxAvail < 12) return null;
    const clampedDist = Math.min(dist, maxAvail);
    const targetX = Math.max(area.x + 12, Math.min(area.x + area.width - szNow - 12, st.x + dir * clampedDist));
    if (Math.abs(targetX - st.x) < 12) return null;
    const action = resolved?.moveAction || resolved?.action || 'walk';
    const walkingLeft = targetX < st.x;
    const effectiveAction = (walkingLeft && action === 'walk' && inst.skin?.actions?.walk_left?.mode === 'video')
      ? 'walk_left'
      : action;
    return {
      action,
      effectiveAction,
      targetX,
      leadSec: Number.isFinite(mp.leadSec) ? mp.leadSec : DEFAULT_WALK_LEAD_SEC,
      tailSec: Number.isFinite(mp.tailSec) ? mp.tailSec : DEFAULT_WALK_TAIL_SEC,
      fromX: st.x,
      expiresAt: performance.now() + 2600
    };
  }

  function startWanderFromResolved(resolved) {
    const st = physics.getState();
    if (st.mode !== 'idle' || videoWalk || inst.cfg.fixedEnabled) return false;
    let plan = null;
    if (
      prePlannedWander &&
      performance.now() <= prePlannedWander.expiresAt &&
      Math.abs(prePlannedWander.fromX - st.x) < 8 &&
      Math.abs(prePlannedWander.targetX - st.x) >= 12
    ) {
      plan = prePlannedWander;
    }
    prePlannedWander = null;
    if (!plan) {
      plan = planWanderFromResolved(resolved);
    }
    if (!plan) {
      sm.clearPendingWander?.();
      return false;
    }
    inst.startVideoWalk({
      action: plan.action,
      targetX: plan.targetX,
      leadSec: plan.leadSec,
      tailSec: plan.tailSec
    });
    return true;
  }

  function isSleepingState() {
    if (typeof sm.isSleeping === 'function') return Boolean(sm.isSleeping());
    const flags = sm.getFlags();
    return Boolean(flags.sleeping || flags.waking);
  }

  function getEdgePeekSide(state = null) {
    const st = state || physics.getState();
    if (st && st.edgePeekSide !== undefined) return st.edgePeekSide || null;
    if (typeof physics.getEdgePeekSide === 'function') return physics.getEdgePeekSide() || null;
    return physics.edgePeekSide || null;
  }

  function isEdgePeeking(state = null) {
    const st = state || physics.getState();
    return st?.mode === 'edge_peek' || physics.mode === 'edge_peek' || Boolean(getEdgePeekSide(st));
  }

  function isVoicePlaying() {
    if (!activeAudio) return Boolean(activeAudioPlaying);
    if (activeAudio.ended) return false;
    if (typeof activeAudio.paused === 'boolean') {
      return !activeAudio.paused;
    }
    return Boolean(activeAudioPlaying);
  }

  function getActiveAudioProgress() {
    if (!activeAudio || !isVoicePlaying()) return null;
    const dur = activeAudio.duration;
    const cur = activeAudio.currentTime;
    if (!Number.isFinite(dur) || dur <= 0.1 || !Number.isFinite(cur)) return null;
    return {
      currentTime: Math.max(0, cur),
      duration: dur,
      remaining: Math.max(0, dur - cur)
    };
  }

  let holdTurnFlip = false;
  let dangleTouchdownSquashed = false;
  let dangleLandingSeeked = false;
  let dangleLandingStartedAt = 0;
  let edgePeekNear = false;
  let effectiveEdgePeekHover = false;
  let lastEdgeGreetQuoteAt = 0;
  let tapNudgeTiltDeg = 0;
  let lastVisualState = { tiltDeg: 0, baseScaleX: 1, scaleY: 1, targetAct: 'idle', edgePeekSide: null, pivotSide: null };
  const videoCanvasEl = root.querySelector('.anim-video-canvas');

  function getRemainingVoiceMs() {
    const aProg = getActiveAudioProgress();
    return aProg ? Math.max(0, aProg.remaining * 1000) : 0;
  }

  function getSleepStartElapsedMs() {
    if (sm.getFlags().sleepStage !== 'sleep_start') return 0;
    const mediaSec = animPlayer.getPresentedMediaTime?.('sleep_start') ?? animPlayer.getVideoProgress?.('sleep_start')?.currentTime;
    if (Number.isFinite(mediaSec) && mediaSec > 0) {
      return mediaSec * 1000;
    }
    return sleepStartBeganAt > 0 ? Math.max(0, performance.now() - sleepStartBeganAt) : 0;
  }

  function setEdgePeekProximity(near, { allowGreet = false } = {}) {
    const nextNear = Boolean(near) && isEdgePeeking();
    const wasNear = edgePeekNear;
    edgePeekNear = nextNear;
    if (nextNear) {
      effectiveEdgePeekHover = true;
    }
    physics.setEdgePeekHover?.(nextNear);
    if (allowGreet && !wasNear && nextNear && !isQuietActive() && !isFocusActive()) {
      const now = performance.now();
      if (now - lastEdgeGreetQuoteAt >= 12_000) {
        lastEdgeGreetQuoteAt = now;
        playSfx('edge_peek');
        inst.sayQuote('edge_peek', { force: true, hasAnimation: true });
      }
    }
  }

  function clearEdgePeekNear() {
    edgePeekNear = false;
    effectiveEdgePeekHover = false;
    physics.setEdgePeekHover?.(false);
  }

  function resolveVisualFlipX(state, visualFacing) {
    // Allow horizontal mirroring ONLY for directional side-anchored clips:
    //   1. legacy edge_cling / edge_cling_open / edge_cling_blink on LEFT screen border
    //      (dedicated unmirrored edge_cling_left* assets ALWAYS keep flipX = 1 so hairpins stay accurate!)
    //   2. legacy fallback side-profile left walking if a skin lacks dedicated walk_left.webm
    // ALL front-facing animations, dedicated edge_cling_left*, right-edge clinging, AND walk_left.webm ALWAYS keep flipX = 1!
    if (
      state?.targetAct === 'edge_cling_left' ||
      state?.targetAct === 'edge_cling_left_open' ||
      state?.targetAct === 'edge_cling_left_blink'
    ) {
      return 1;
    }
    if (state?.targetAct === 'edge_cling' || state?.targetAct === 'edge_cling_open' || state?.targetAct === 'edge_cling_blink') {
      return (state?.edgePeekSide || state?.pivotSide) === 'left' ? -1 : 1;
    }
    if (state?.edgePeekSide) return 1;
    if (state?.targetAct === 'walk_left') return 1;
    if (state?.targetAct === 'walk' && visualFacing < 0) return -1;
    return 1;
  }

  function applyVisualTransform(state = lastVisualState, facingOverride = null) {
    lastVisualState = state;
    const curFacing = facingOverride !== null ? facingOverride : physics.getState().facing;
    const visualFacing = holdTurnFlip ? -curFacing : curFacing;
    const flipX = resolveVisualFlipX(state, visualFacing);
    const curActNow = animPlayer.getCurrentAction?.();
    const isCrossActionPending = Boolean(curActNow && state?.targetAct && state.targetAct !== curActNow);
    if (!isCrossActionPending) {
      lastAppliedFlipX = flipX;
      if (!animPlayer.isNearTransition?.() || state?.targetAct === curActNow) {
        animPlayer.setCanvasFlipX?.(flipX);
      }
    }

    // Canvas-native flipX handles mirroring inside videoCanvas; only apply CSS flipX on non-canvas fallback DOM layers!
    const canvasOwnsFlip = Boolean(videoCanvasEl && !videoCanvasEl.hidden);
    const cssFlipX = canvasOwnsFlip ? 1 : flipX;
    const sx = state.baseScaleX * cssFlipX;
    const sy = state.scaleY;
    const totalTilt =
      (Number.isFinite(state.tiltDeg) ? state.tiltDeg : 0) +
      (Number.isFinite(state.gazeTiltDeg) ? state.gazeTiltDeg : 0) +
      (Number.isFinite(state.tapNudgeTiltDeg) ? state.tapNudgeTiltDeg : 0);
    // Feet-anchored vertical compensation matched to actual transform-origin Y (85% when peeking/exiting, 50% standing)
    const pivotSide = state.pivotSide ?? state.edgePeekSide ?? null;
    const originY = pivotSide ? 0.85 : 0.50;
    const footCompPct = (1 - sy) * ((1 - originY) * 100);
    const visualParts = [];
    if (Math.abs(totalTilt) > 0.01) visualParts.push(`rotate(${totalTilt.toFixed(2)}deg)`);
    if (Math.abs(sx - 1) > 0.0005) visualParts.push(`scaleX(${sx.toFixed(4)})`);
    if (Math.abs(sy - 1) > 0.0005) {
      visualParts.push(`translateY(${footCompPct.toFixed(2)}%)`);
      visualParts.push(`scaleY(${sy.toFixed(4)})`);
    }
    visual.style.transform = visualParts.join(' ');
  }

  function resolveExplicitForceLoop(actionId, resolvedForceLoop) {
    if (actionId === 'dangle') return false;
    if (typeof resolvedForceLoop === 'boolean') return resolvedForceLoop;
    if (actionId === 'sleep_loop') return true;
    const actSpec = inst.skin?.actions?.[actionId];
    return Boolean(actSpec?.loop);
  }

  function buildScheduleContext() {
    const nowMs = performance.now();
    return {
      hour: new Date().getHours(),
      sedentary: (nowMs - lastUserActivityAt) >= SEDENTARY_THRESHOLD_MS
    };
  }

  function effectiveAnimationWeights() {
    if (isQuietActive() || isFocusActive()) {
      return { idle: 100, move: 0, ambient: 0 };
    }
    return config?.animationWeights;
  }

  const animPlayer = createAnimPlayer({
    videoA: root.querySelector('.anim-video-a'),
    videoB: root.querySelector('.anim-video-b'),
    videoCanvas: root.querySelector('.anim-video-canvas'),
    imageEl,
    sheetCanvas,
    proceduralEl: root.querySelector('.anim-procedural'),
    predictNextAction: (endingActionId) => {
      if (typeof sm.peekNextAfterClip !== 'function') return { action: 'idle' };
      const st = physics.getState();
      const pred = sm.peekNextAfterClip(endingActionId, {
        walking: Boolean(videoWalk) || st.mode === 'walk',
        thrown: st.mode === 'throw',
        nearEdge: st.edge,
        edgePeekSide: getEdgePeekSide(st),
        edgePeekHover: Boolean(getEdgePeekSide(st) && effectiveEdgePeekHover),
        speaking: isVoicePlaying(),
        speakingStyle: activeBubbleStyle,
        remainingVoiceMs: getRemainingVoiceMs(),
        allowVoiceRelay: Boolean(!isQuietActive() && !isSleepingState() && bubbleSlot === 'whisper'),
        suppressSpeakingGesture: activeBubbleHasAnim,
        enableWander: Boolean(config?.enableWander) && !isQuietActive() && !isFocusActive(),
        fixedEnabled: Boolean(inst.cfg.fixedEnabled),
        facing: st.facing,
        mirrored: lastAppliedFlipX < 0,
        skin: inst.skin,
        pools: inst.skin?.pools,
        weights: effectiveAnimationWeights(),
        context: buildScheduleContext()
      });
      if (!pred) return null;
      if (pred.kind === 'move') {
        if (
          !prePlannedWander ||
          performance.now() > prePlannedWander.expiresAt ||
          Math.abs(prePlannedWander.fromX - st.x) >= 8
        ) {
          prePlannedWander = planWanderFromResolved({
            moveAction: pred.action || 'walk',
            moveParams: pred.moveParams || null
          });
        }
        if (prePlannedWander) {
          const needMirrorStart = prePlannedWander.effectiveAction === 'walk' && prePlannedWander.targetX < st.x;
          return {
            action: prePlannedWander.effectiveAction,
            startSec: needMirrorStart ? 0.25 : 0
          };
        }
        return { action: 'idle', startSec: 0 };
      }
      prePlannedWander = null;
      return { action: pred.action || 'idle', startSec: 0 };
    },
    onFrameReady: (readyActionId) => {
      const wasHoldingTurn = holdTurnFlip && readyActionId !== 'turn';
      if (wasHoldingTurn) {
        holdTurnFlip = false;
      }
      if (!wasHoldingTurn || readyActionId !== lastReadyActionId) {
        beatClipEpoch += 1;
      }
      lastReadyActionId = readyActionId;
      applyVisualTransform({ ...lastVisualState, targetAct: readyActionId });
    },
    onClipEnded: (endedId) => {
      if (videoWalk && videoWalk.action === endedId) {
        if (videoWalk.enteringEdge || videoWalk.chainFocusWalk) {
          completeFocusEdgeWalkLeg();
          return;
        }
        const finishedWalkLeft = videoWalk.action === 'walk_left';
        const endY = Number.isFinite(videoWalk.targetY) ? videoWalk.targetY : physics.getState().y;
        physics.setPosition(videoWalk.targetX, endY, { clampToScreen: !videoWalk.allowOffscreen, vx: 0, vy: 0 });
        physics.setKinematicVelocity?.(0, 0);
        if (finishedWalkLeft) {
          physics.setFacing(1);
        }
        videoWalk = null;
      }
      sm.onClipEnded(endedId, {
        remainingVoiceMs: getRemainingVoiceMs(),
        allowVoiceRelay: Boolean(!isQuietActive() && !isSleepingState() && bubbleSlot === 'whisper'),
        actions: inst.skin?.actions
      });
      if (animPlayer.getCurrentAction() === endedId) {
        const st = physics.getState();
        const peekSideNow = getEdgePeekSide(st);
        const check = sm.resolve({
          walking: Boolean(videoWalk) || st.mode === 'walk',
          activeMoveAction: videoWalk?.action || null,
          thrown: st.mode === 'throw',
          flightSpeed: Math.hypot(st.vx, st.vy),
          nearEdge: st.edge,
          edgePeekSide: peekSideNow,
          edgePeekHover: Boolean(peekSideNow && effectiveEdgePeekHover),
          speaking: isVoicePlaying(),
          speakingStyle: activeBubbleStyle,
          suppressSpeakingGesture: activeBubbleHasAnim,
          enableWander: Boolean(config?.enableWander) && !isQuietActive() && !isFocusActive(),
          fixedEnabled: Boolean(inst.cfg.fixedEnabled),
          facing: st.facing,
          mirrored: lastAppliedFlipX < 0,
          actions: inst.skin?.actions,
          pools: inst.skin?.pools,
          weights: effectiveAnimationWeights(),
          context: buildScheduleContext(),
          hasIdleVideo: inst.skin?.actions?.idle?.mode === 'video'
        });
        if (check.shouldFlip) {
          physics.flipFacing();
          if (animPlayer.getActiveVideoAction?.() === 'turn') holdTurnFlip = true;
        }
        if (check.shouldStartWander && startWanderFromResolved(check)) {
          return;
        }
        const nextAct = check.action || 'idle';
        const nextFlipX = resolveVisualFlipX({ targetAct: nextAct, edgePeekSide: peekSideNow }, physics.getState().facing);
        const nextBlendMode = resolveSeamBlendMode(endedId, nextAct, {
          isCrossFlip: nextFlipX !== lastAppliedFlipX,
          spec: inst.skin?.actions?.[nextAct] || null
        });
        if (check.action === 'idle') {
          animPlayer.setAction('idle', {
            forceRestart: endedId === 'idle',
            forceLoop: resolveExplicitForceLoop('idle', check.forceLoop),
            instantReveal: true,
            blendMode: nextBlendMode,
            flipX: nextFlipX
          });
        } else if (check.action) {
          animPlayer.setAction(check.action, {
            forceRestart: check.action === endedId,
            forceLoop: resolveExplicitForceLoop(check.action, check.forceLoop),
            instantReveal: nextBlendMode === 'cut',
            blendMode: nextBlendMode,
            flipX: nextFlipX
          });
        }
      }
    }
  });
  animPlayer.setSkin(skin);

  let bubbleTimer = null;
  let bubbleTimerStartedAt = 0;
  let bubbleTimerRemainingMs = 0;
  let bubbleHovered = false;
  let bubbleHideTimer = null;
  let bubbleInnerRevealTimer = null;
  let bubblePlaybackGuardTimer = null;
  let quoteGraceTimer = null;
  let bubbleSeq = 0;
  let quoteVoiceSeq = 0;
  let quoteVoiceInFlight = false;
  let activeBubbleId = null;
  let activeBubbleDurationMs = 4200;
  let activeBubblePersistent = false;
  let activeBubbleAudioVolume = 0.85;
  let activeBubbleAudioDataUrl = null;
  let bubbleTextStr = '';
  let bubbleSlot = 'none'; // 'none' | 'whisper' | 'thinking' | 'notice'
  let activeBubbleStyle = null;
  let activeBubbleKind = null;
  let activeBubbleHasAnim = false;
  let pendingSayAction = null; // { bubbleId, action, durationMs, timer }

  function clearPendingSayAction({ clearDeferredThinking = false } = {}) {
    const hadPending = Boolean(pendingSayAction);
    if (pendingSayAction?.timer) {
      clearTimeout(pendingSayAction.timer);
    }
    pendingSayAction = null;
    if (clearDeferredThinking && hadPending && sm.getFlags().thinking) {
      sm.clearThinking?.();
    }
  }

  function firePendingSayAction(expectedBubbleId = null) {
    if (!pendingSayAction) return false;
    if (expectedBubbleId && pendingSayAction.bubbleId !== expectedBubbleId) return false;
    const queued = pendingSayAction;
    clearPendingSayAction();
    // Atomic handoff from work_thinking -> speaking action on the exact frame audio arrives (zero idle gap!)
    sm.clearThinking?.();
    if (sm.getFlags().sleeping) return false;
    markNextTransition({ blendMode: 'kinetic', useInteractStart: true, targetAct: queued.action });
    const res = sm.triggerExternalAction({
      action: queued.action,
      oneShot: true,
      durationMs: queued.durationMs
    });
    if (res?.ok !== false && res?.refused !== 'sleeping') {
      triggerActionTheater(queued.action, { particlesOnly: true });
      return true;
    }
    return false;
  }

  function deferSayAction({ bubbleId, action, durationMs, maxWaitMs = 1800 } = {}) {
    clearPendingSayAction();
    if (!bubbleId || !action) return;
    const timer = setTimeout(() => {
      if (pendingSayAction?.bubbleId === bubbleId) {
        firePendingSayAction(bubbleId);
      }
    }, Math.max(300, Number(maxWaitMs) || 1800));
    pendingSayAction = { bubbleId, action, durationMs, timer };
  }
  let lastClickAt = 0;
  let pointerDown = null;
  let lostCaptureTimer = null;
  let lastSleepZzzAt = 0;
  let patComboCount = 0;
  let lastPatComboAt = 0;
  let hoverStrokeDist = 0;
  let lastHoverStrokePt = null;
  let lastHoverStrokeTriggerAt = 0;

  function clearLostCaptureTimer() {
    if (lostCaptureTimer) {
      clearTimeout(lostCaptureTimer);
      lostCaptureTimer = null;
    }
  }

  function clearQuoteGraceTimer() {
    if (quoteGraceTimer) {
      clearTimeout(quoteGraceTimer);
      quoteGraceTimer = null;
    }
  }

  function clearBubbleInnerTimer() {
    if (bubbleInnerRevealTimer) {
      clearTimeout(bubbleInnerRevealTimer);
      bubbleInnerRevealTimer = null;
    }
  }

  function canShowQuoteBubble({ forceShow = false } = {}) {
    if (!forceShow && !config?.showBubbles) return false;
    if (!forceShow && quickChat.isOpen() && !quickChat.isSending()) return false;
    if (!forceShow && !bubble.hidden && bubbleSlot === 'notice') return false;
    return true;
  }

  function stopActiveAudio() {
    activeAudioPlaying = false;
    if (bubblePlaybackGuardTimer) {
      clearTimeout(bubblePlaybackGuardTimer);
      bubblePlaybackGuardTimer = null;
    }
    if (activeAudio) {
      const a = activeAudio;
      activeAudio = null;
      try {
        a.pause();
        a.removeAttribute('src');
        a.load();
      } catch {
        // Ignore
      }
    }
  }

  function setVoiceBadgeState(state) {
    voiceBadge.classList.remove('is-loading', 'is-playing', 'is-failed', 'is-replayable');
    if (state === 'loading' || state === '⏳') {
      voiceBadge.innerHTML = '';
      voiceBadge.classList.add('is-loading');
      voiceBadge.hidden = false;
      voiceBadge.title = config?.language === 'ja' ? '音声準備中…' : '语音准备中…';
    } else if (state === 'failed' || state === '🔇') {
      voiceBadge.innerHTML = VOICE_MUTED_SVG;
      voiceBadge.classList.add('is-failed');
      voiceBadge.hidden = false;
      voiceBadge.title = config?.language === 'ja' ? '音声再生失敗' : '语音未就绪';
    } else if (state === 'playing' || state === '🔊') {
      voiceBadge.innerHTML = VOICE_SPEAKER_SVG;
      voiceBadge.classList.add('is-playing', 'is-replayable');
      voiceBadge.hidden = false;
      voiceBadge.title = config?.language === 'ja' ? 'クリックで再生し直す' : '点击重听ことね原声';
    } else if (state === 'ready') {
      voiceBadge.innerHTML = VOICE_SPEAKER_SVG;
      voiceBadge.classList.add('is-replayable');
      voiceBadge.hidden = false;
      voiceBadge.title = config?.language === 'ja' ? 'もう一度聴く' : '再听一遍';
    } else {
      voiceBadge.hidden = true;
      voiceBadge.innerHTML = '';
      voiceBadge.title = '';
    }
  }

  function scheduleBubbleHide(seq, delayMs) {
    if (seq !== bubbleSeq) return;
    if (bubbleTimer) {
      clearTimeout(bubbleTimer);
      bubbleTimer = null;
    }
    if (activeBubblePersistent) {
      bubbleTimerRemainingMs = 0;
      return;
    }
    const clamped = Math.max(1500, Number(delayMs) || 3200);
    bubbleTimerRemainingMs = clamped;
    bubbleTimerStartedAt = performance.now();
    if (bubbleHovered) {
      return;
    }
    bubbleTimer = setTimeout(() => {
      bubbleTimer = null;
      bubbleTimerRemainingMs = 0;
      if (seq !== bubbleSeq) return;
      inst.hideBubble();
    }, clamped);
  }

  function pauseBubbleHideForHover() {
    bubbleHovered = true;
    if (bubbleTimer) {
      clearTimeout(bubbleTimer);
      bubbleTimer = null;
      const elapsed = performance.now() - bubbleTimerStartedAt;
      bubbleTimerRemainingMs = Math.max(1500, bubbleTimerRemainingMs - elapsed);
    }
  }

  function resumeBubbleHideAfterHover() {
    bubbleHovered = false;
    if (bubble.hidden || activeBubblePersistent || isVoicePlaying()) return;
    if (!bubbleTimer && bubbleTimerRemainingMs > 0) {
      scheduleBubbleHide(bubbleSeq, bubbleTimerRemainingMs);
    }
  }

  async function playAudioForCurrentBubble(seq, audioDataUrl, audioVolume) {
    if (seq !== bubbleSeq || bubble.hidden) return;
    stopActiveAudio();
    activeBubbleAudioDataUrl = audioDataUrl;
    api.claimAudioChannel?.(AUDIO_CHANNEL_ID);
    if (bubbleTimer) {
      clearTimeout(bubbleTimer);
      bubbleTimer = null;
    }
    bubbleTimerRemainingMs = 0;
    setVoiceBadgeState('🔊');

    let settled = false;
    let audio = null;
    const audioStartedAt = performance.now();
    const finish = (failed = false) => {
      if (settled) return;
      settled = true;
      if (bubblePlaybackGuardTimer) {
        clearTimeout(bubblePlaybackGuardTimer);
        bubblePlaybackGuardTimer = null;
      }
      if (activeAudio === audio) {
        activeAudio = null;
        activeAudioPlaying = false;
      }
      if (seq !== bubbleSeq || bubble.hidden) return;
      if (failed) {
        setVoiceBadgeState('🔇');
        scheduleBubbleHide(seq, activeBubbleDurationMs);
      } else {
        if (activeBubbleAudioDataUrl) {
          setVoiceBadgeState('ready');
        }
        const audioElapsedMs = performance.now() - audioStartedAt;
        const readWaitMs = Math.max(1800, estimateReadingTimeMs(bubbleTextStr) - audioElapsedMs);
        scheduleBubbleHide(seq, readWaitMs);
      }
    };

    try {
      audio = new Audio(audioDataUrl);
      const vol = Number.isFinite(audioVolume) ? audioVolume : 0.85;
      audio.volume = Math.max(0, Math.min(1, vol));
      activeAudio = audio;
      activeAudioPlaying = true;
      audio.addEventListener('playing', () => {
        if (activeAudio === audio) activeAudioPlaying = true;
      });
      audio.addEventListener('ended', () => finish(false), { once: true });
      audio.addEventListener('error', () => finish(true), { once: true });
      audio.addEventListener('pause', () => {
        if (activeAudio === audio && !audio.ended) {
          finish(false);
        }
      }, { once: true });
      bubblePlaybackGuardTimer = setTimeout(() => finish(true), PLAYBACK_WAIT_MAX_MS);
      await audio.play();
    } catch {
      finish(true);
    }
  }

  function alignBubbleToCurrentScreen() {
    if (bubble.hidden) return;
    const st = physics.getState();
    const area = physics.getCurrentArea();
    const bw = bubble.offsetWidth || 180;
    const bh = bubble.offsetHeight || 90;
    const halfW = Math.max(150, bw / 2 + 16);
    const centerInScreen = (st.x + st.size / 2) - area.x;
    const peekSide = getEdgePeekSide(st);
    const offscreenEdge = Boolean(
      peekSide ||
      st.x < area.x ||
      st.x + st.size > area.x + area.width
    );
    const wantLeft = peekSide === 'left' || (!peekSide && centerInScreen < halfW);
    const wantRight = peekSide === 'right' || (!wantLeft && centerInScreen > area.width - halfW);
    const spaceAbove = st.y - area.y;
    const spaceBelow = (area.y + area.height) - (st.y + st.size);
    const wantBelow = spaceAbove < bh + 24 && spaceBelow >= spaceAbove;
    bubble.classList.toggle('align-left', wantLeft);
    bubble.classList.toggle('align-right', wantRight);
    bubble.classList.toggle('below', wantBelow);
    bubble.classList.toggle('is-edge-clamped', offscreenEdge);

    if (offscreenEdge) {
      // Keep the speech bubble fully inside the visible workArea & local window when peeking from screen edges
      // Uses .is-edge-clamped (--bubble-tx: 0px) instead of inline transform so entrance/pop animations never jump!
      const winMinLocalX = -margins.l + 6;
      const winMaxLocalX = st.size + margins.r - 6;
      const screenMinLocalX = (area.x + 8) - st.x;
      const screenMaxLocalX = (area.x + area.width - 8) - st.x;
      const minLeft = Math.max(winMinLocalX, screenMinLocalX);
      const maxLeft = Math.min(winMaxLocalX, screenMaxLocalX) - bw;
      const idealLeft = st.size / 2 - bw / 2;
      let localLeft;
      if (maxLeft >= minLeft) {
        localLeft = Math.max(minLeft, Math.min(maxLeft, idealLeft));
      } else if (wantLeft) {
        localLeft = Math.min(winMaxLocalX - bw, minLeft);
      } else {
        localLeft = Math.max(winMinLocalX, maxLeft);
      }
      bubble.style.left = `${Math.round(localLeft)}px`;
      bubble.style.right = 'auto';
      if (bubbleTail) {
        const visibleMinX = Math.max(0, area.x - st.x);
        const visibleMaxX = Math.min(st.size, (area.x + area.width) - st.x);
        const targetLocalX = visibleMaxX > visibleMinX
          ? (visibleMinX + visibleMaxX) / 2
          : st.size / 2;
        const tailLeft = Math.max(18, Math.min(Math.max(18, bw - 18), targetLocalX - localLeft));
        bubbleTail.style.left = `${Math.round(tailLeft)}px`;
        bubbleTail.style.right = 'auto';
        bubbleTail.style.transform = 'translateX(-50%)';
      }
    } else {
      bubble.style.left = '';
      bubble.style.right = '';
      if (bubbleTail) {
        bubbleTail.style.left = '';
        bubbleTail.style.right = '';
        bubbleTail.style.transform = '';
      }
    }
  }

  function snapBackFromSlingshot(anchorX, anchorY) {
    physics.endDrag(performance.now());
    if (typeof physics.stopThrow === 'function') {
      physics.stopThrow();
    }
    const st = physics.getState();
    const targetX = anchorX - st.size / 2;
    const targetY = anchorY - st.size / 2;
    physics.setPosition(targetX, targetY);
    sm.onDragEnd({ thrown: false, dangleRemainingMs: 0 });
    const after = physics.getState();
    lastReportedPos = { x: Math.round(after.x), y: Math.round(after.y) };
  }

  function renderBubbleActions(actions) {
    if (!bubbleActions) return;
    bubbleActions.innerHTML = '';
    if (!Array.isArray(actions) || actions.length === 0) {
      bubbleActions.hidden = true;
      return;
    }
    for (const act of actions) {
      if (!act || !act.id) continue;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'bubble-action-btn';
      if (act.primary || act.variant === 'primary') btn.classList.add('is-primary');
      if (act.mint || act.variant === 'mint') btn.classList.add('is-mint');
      btn.textContent = String(act.label || act.id);
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        lastUserActivityAt = performance.now();
        const targetTab = act.payload?.tab ?? act.tab;
        if (act.id === 'open-settings-ai') {
          if (typeof api.openSettingsTab === 'function') api.openSettingsTab('ai');
          else api.openSettingsWindow?.('ai');
          inst.hideBubble();
        } else if (act.id === 'open-settings') {
          if (targetTab && typeof api.openSettingsTab === 'function') api.openSettingsTab(targetTab);
          else api.openSettingsWindow?.(targetTab);
          inst.hideBubble();
        } else if (act.id === 'open-chat') {
          api.openChatWindow?.(inst.id);
          inst.hideBubble();
        } else if (act.id === 'replay-voice') {
          if (activeBubbleAudioDataUrl && !bubble.hidden) {
            playAudioForCurrentBubble(bubbleSeq, activeBubbleAudioDataUrl, activeBubbleAudioVolume);
          }
        } else if (act.id === 'update-now') {
          if (typeof api.openSettingsTab === 'function') api.openSettingsTab('update');
          else api.openSettingsWindow?.('update');
          inst.hideBubble();
        } else if (act.id === 'update-apply') {
          api.applyUpdate?.().catch?.(() => {});
          inst.hideBubble();
        } else if (act.id === 'update-skip') {
          const ver = act.payload?.version || '';
          if (ver) api.skipUpdateVersion?.(ver)?.catch?.(() => {});
          inst.hideBubble();
        }
      });
      bubbleActions.appendChild(btn);
    }
    bubbleActions.hidden = bubbleActions.childElementCount === 0;
  }

  function spawnActionParticles(actionId) {
    if (!actionId) return;
    // Skip legacy t=0 particle dump when the action defines timeline-synced beats!
    const specBeats = inst.skin?.actions?.[actionId]?.beats;
    if (Array.isArray(specBeats) && specBeats.length > 0) return;
    const st = physics.getState();
    const cx = margins.l + st.size / 2;
    const cy = margins.t + st.size * 0.32;
    if (actionId === 'music_groove') {
      particles.spawn('note', cx, cy, 4);
    } else if (actionId === 'coin_sparkle' || actionId === 'peek_passbook') {
      particles.spawn('yen', cx, cy, 4);
      particles.spawn('sparkle', cx, cy + 10, 4);
    } else if (actionId === 'bounce_dizzy') {
      particles.spawn('dizzy_star', cx, margins.t + st.size * 0.16, 4, { durationMs: 3200 });
    } else if (actionId === 'idol_wink_kiss' || actionId === 'shy_blush') {
      particles.spawn('heart', cx, cy, 5);
    } else if (actionId === 'wave_glowstick' || actionId === 'idol_cheer') {
      particles.spawn('sparkle', cx, cy, 5);
      particles.spawn('note', cx, cy - 8, 3);
    } else if (actionId === 'wrap_gift' || actionId === 'eat_pudding' || actionId === 'eat_onigiri') {
      particles.spawn('sparkle', cx, cy + 8, 4);
    }
  }

  function triggerActionTheater(actionId, { isManual = false, particlesOnly = false } = {}) {
    if (!actionId) return;
    spawnActionParticles(actionId);
    if (particlesOnly) return;
    if (isManual ? isManualQuietActive() : (isQuietActive() || isFocusActive())) return;
    if (isSleepingState()) return;
    const allowAutoQuietBypass = isManual && !isManualQuietActive();
    if (DAILY_MICRO_THEATER_ACTIONS.has(actionId)) {
      if (!isManual && (!bubble.hidden || inst.isVoiceBusy() || Math.random() > 0.25)) return;
      const pair = quotesMod.pickActionMicroQuote?.(actionId, config?.language || 'zh');
      if (pair?.text) {
        inst.sayPair(pair, {
          kind: actionId,
          force: isManual,
          bypassQuiet: allowAutoQuietBypass,
          hasAnimation: true,
          durationMs: estimateReadingTimeMs(pair.text)
        });
      }
      return;
    }
    if (isManual && MANUAL_ACTION_QUOTE_KIND[actionId]) {
      inst.sayQuote(MANUAL_ACTION_QUOTE_KIND[actionId], {
        force: true,
        bypassQuiet: allowAutoQuietBypass,
        hasAnimation: true
      });
    }
  }

  function samplePetBodyAlpha(clientX, clientY, { radius = 3 } = {}) {
    if (!animPlayer.isCurrentVideoActive?.()) return null;
    const st = physics.getState();
    const szNow = st.size || BASE_PET_SIZE;
    let originX = margins.l;
    let originY = margins.t;
    let boxW = szNow;
    let boxH = szNow;
    const hbRect = typeof hitbox.getBoundingClientRect === 'function' ? hitbox.getBoundingClientRect() : null;
    if (hbRect && hbRect.width > 16 && hbRect.height > 16) {
      originX = hbRect.left;
      originY = hbRect.top;
      boxW = hbRect.width;
      boxH = hbRect.height;
    }
    const hx = (clientX - originX) / boxW;
    const hy = (clientY - originY) / boxH;
    // videoCanvas pixels are already mirrored natively via setCanvasFlipX, so sample with flipX: 1
    // Forgiving radius=3 (~13px halo) eliminates hair/neck silhouette holes & motion-sway false negatives
    return animPlayer.sampleAlphaAtHitbox?.(hx, hy, { flipX: 1, radius }) ?? null;
  }

  function brakeVideoWalkIfActive({ withDust = true } = {}) {
    if (!videoWalk) return false;
    const dir = videoWalk.targetX >= videoWalk.startX ? 1 : -1;
    const wasWalkLeft = videoWalk.action === 'walk_left';
    const st = physics.getState();
    inst.stopVideoWalk();
    if (wasWalkLeft) physics.setFacing(1);
    if (withDust) {
      particles.spawn('brake_dust', margins.l + st.size / 2, margins.t + st.size * 0.90, 3, { dir, scale: 0.9 });
      physics.triggerSquash(0.94, 170);
      tapNudgeTiltDeg = Math.max(-5, Math.min(5, dir * 3.2));
    }
    markNextTransition({ blendMode: 'kinetic' });
    return true;
  }

  const inst = {
    id: petCfg.id,
    cfg: petCfg,
    skin,
    root,
    hitbox,
    shadow,
    visual,
    bubble,
    tooltip,
    statusBadge,
    deferredBadge,
    physics,
    sm,
    animPlayer,
    hideTip,
    stopActiveAudio,
    syncVoiceVolume(nextVoiceCfg) {
      const enabled = nextVoiceCfg?.enabled !== false;
      const vol = Number.isFinite(Number(nextVoiceCfg?.volume))
        ? Math.max(0, Math.min(1, Number(nextVoiceCfg.volume)))
        : 0.85;
      activeBubbleAudioVolume = vol;
      if (activeAudio) {
        if (!enabled || vol <= 0) {
          stopActiveAudio();
          if (!bubble.hidden) {
            setVoiceBadgeState(null);
            if (!activeBubblePersistent && !bubbleTimer) {
              scheduleBubbleHide(bubbleSeq, Math.min(activeBubbleDurationMs, 2200));
            }
          }
        } else {
          try { activeAudio.volume = vol; } catch { /* ignore */ }
        }
      }
    },
    updateStatusBadge,
    syncDeferredBadge,
    triggerActionTheater,
    samplePetBodyAlpha,
    buildScheduleContext,
    effectiveAnimationWeights,
    interruptActiveAudio() {
      const wasPlaying = Boolean(activeAudio);
      stopActiveAudio();
      if (wasPlaying && !bubble.hidden) {
        setVoiceBadgeState(null);
        if (!activeBubblePersistent && !bubbleTimer) {
          scheduleBubbleHide(bubbleSeq, Math.min(activeBubbleDurationMs, 2000));
        }
      }
    },
    alignBubble: alignBubbleToCurrentScreen,
    applySkinGroundOffset,
    applyVisualTransform,
    resolveVisualFlipX,
    resolveExplicitForceLoop,
    getBubbleSeq: () => bubbleSeq,
    getBubbleSlot: () => bubbleSlot,
    getActiveBubbleStyle: () => activeBubbleStyle,
    getActiveBubbleHasAnim: () => activeBubbleHasAnim,
    getActiveAudioProgress,
    getRemainingVoiceMs,
    getSleepStartElapsedMs,
    markSleepStartBegan: () => { sleepStartBeganAt = performance.now(); },
    markNextTransition,
    consumeNextTransition,
    getBeatClipEpoch: () => beatClipEpoch,
    deferSayAction,
    clearPendingSayAction,
    isVoicePlaying,
    isVoiceBusy: () => Boolean(isVoicePlaying() || activeAudio || quoteVoiceInFlight),
    getEdgePeekSide,
    isEdgePeeking,
    startWanderFromResolved,
    getVideoWalk: () => videoWalk,
    brakeVideoWalkIfActive,
    getPendingWalkAfterEdgeExit: () => pendingWalkAfterEdgeExit,
    setPendingWalkAfterEdgeExit: (w) => { pendingWalkAfterEdgeExit = w || null; },
    clearPendingWalkAfterEdgeExit: () => { pendingWalkAfterEdgeExit = null; },
    getPendingFocusEdgeSide: () => focusEdgeWalk?.side || null,
    isFocusEdgeHiding: () => focusEdgeWalk?.phase === 'hiding',
    flushPendingFocusReveal() {
      if (!pendingFocusReveal) return false;
      pendingFocusReveal = false;
      setFocusWalkHidden(false);
      return true;
    },
    getFocusEdgeHideAction: () => (focusEdgeWalk?.phase === 'hiding' ? focusEdgeWalk.hideAction : null),
    startFocusWalkIntoEdge,
    completeFocusEdgeWalkLeg,
    clearPendingFocusEdgeSide: (opts) => clearFocusEdgeWalk(opts),
    getEffectiveEdgePeekHover: () => effectiveEdgePeekHover,
    setEffectiveEdgePeekHover: (v) => { effectiveEdgePeekHover = Boolean(v); },
    getTapNudgeTiltDeg: () => tapNudgeTiltDeg,
    setTapNudgeTiltDeg: (v) => { tapNudgeTiltDeg = Number.isFinite(v) ? v : 0; },
    stopVideoWalk() {
      const wasWalkLeft = videoWalk?.action === 'walk_left';
      videoWalk = null;
      prePlannedWander = null;
      pendingWalkAfterEdgeExit = null;
      physics.setKinematicVelocity?.(0, 0);
      if (wasWalkLeft) physics.setFacing(1);
    },
    startVideoWalk({
      action,
      targetX,
      targetY = null,
      leadSec = DEFAULT_WALK_LEAD_SEC,
      tailSec = DEFAULT_WALK_TAIL_SEC,
      startSec = 0,
      allowOffscreen = false,
      enteringEdge = false,
      chainFocusWalk = false,
      easeIn = true,
      easeOut = true,
      playbackRate = null
    }) {
      const st = physics.getState();
      const walkingLeft = targetX < st.x;
      const effectiveAction = (walkingLeft && action === 'walk' && inst.skin?.actions?.walk_left?.mode === 'video')
        ? 'walk_left'
        : action;
      const spec = inst.skin?.actions?.[effectiveAction];
      if (spec?.mode === 'video') {
        const nextFacing = targetX >= st.x ? 1 : -1;
        physics.setFacing(nextFacing);
        sm.setActiveMoveAction?.(effectiveAction);
        const resolvedStartSec = Number.isFinite(startSec) && startSec > 0 ? startSec : 0;
        videoWalk = {
          action: effectiveAction,
          startX: st.x,
          startY: st.y,
          targetX,
          targetY: Number.isFinite(targetY) ? targetY : st.y,
          leadSec: Number.isFinite(leadSec) ? leadSec : DEFAULT_WALK_LEAD_SEC,
          tailSec: Number.isFinite(tailSec) ? tailSec : DEFAULT_WALK_TAIL_SEC,
          startSec: resolvedStartSec,
          allowOffscreen: Boolean(allowOffscreen),
          enteringEdge: Boolean(enteringEdge),
          chainFocusWalk: Boolean(chainFocusWalk),
          easeIn: Boolean(easeIn),
          easeOut: Boolean(easeOut),
          playbackRate: Number.isFinite(playbackRate) && playbackRate > 0 ? playbackRate : null,
          preParkedChain: false,
          startedAt: performance.now(),
          durationMs: Number.isFinite(spec.durationMs) && spec.durationMs > 0 ? spec.durationMs : 5210
        };
        const walkFlipX = resolveVisualFlipX({ targetAct: effectiveAction, edgePeekSide: null }, nextFacing);
        animPlayer.setAction(effectiveAction, {
          forceRestart: true,
          forceLoop: false,
          instantReveal: true,
          blendMode: 'cut',
          flipX: walkFlipX,
          startSec: resolvedStartSec > 0 ? resolvedStartSec : undefined,
          playbackRate: videoWalk.playbackRate ?? undefined
        });
      } else {
        physics.startWalk(targetX, 122);
      }
    },
    getBubbleText: () => bubbleTextStr,
    isDragging: () => Boolean(pointerDown),
    isFreshDrag: (windowMs = 400) => Boolean(pointerDown && (performance.now() - (pointerDown.downAt || 0) < windowMs)),
    isMiddleDragging: () => Boolean(pointerDown && pointerDown.button === 1),
    shouldAbortDragOnZeroButtons(now = performance.now()) {
      if (!pointerDown) return false;
      // Never let a buffered forwarded mousemove (e.buttons === 0) abort a freshly started drag
      if (now - (pointerDown.downAt || 0) < DRAG_BUTTONS_GRACE_MS) return false;
      if (pointerDown.zeroButtonsAt && now - pointerDown.zeroButtonsAt >= 24) {
        pointerDown.zeroButtonsStreak = (pointerDown.zeroButtonsStreak || 0) + 1;
      } else if (!pointerDown.zeroButtonsAt) {
        pointerDown.zeroButtonsStreak = 1;
      }
      pointerDown.zeroButtonsAt = now;
      return pointerDown.zeroButtonsStreak >= 2;
    },
    cancelSlingshotIfActive() {
      if (!pointerDown?.slingshotMode || !pointerDown.moved) return false;
      finishPointer({ pointerId: pointerDown.id, forced: true });
      return true;
    },
    handleWindowPointerMove(e) {
      if (!pointerDown) return;
      handleDragMoveEvent(e);
    },
    handleWindowDragFallbackMove(e) {
      if (!pointerDown) return;
      const now = performance.now();
      if (now - (pointerDown.lastMoveAt || 0) < 10) return;
      handleDragMoveEvent(e);
    },
    handleMainDragCursor(pt) {
      if (!pointerDown || !pt || !Number.isFinite(pt.x) || !Number.isFinite(pt.y)) return;
      const now = performance.now();
      // Only act as a fallback when OS pointer capture dropped or DOM pointermove stalled > 28ms
      if (!pointerDown.captureLost && now - (pointerDown.lastMoveAt || 0) < 28) return;
      applyDragPoint(pt.x, pt.y, now, { fromMainFallback: true });
    },
    handleWindowPointerEnd(e) {
      if (!pointerDown) return;
      finishPointer(e);
    },
    forceEndDrag() {
      if (!pointerDown) return;
      finishPointer({ pointerId: pointerDown.id, forced: true });
    },
    onBubbleAudio({ bubbleId, audioDataUrl, voiceFailed } = {}) {
      if (!bubbleId) return;
      if (pendingSayAction?.bubbleId === bubbleId) {
        firePendingSayAction(bubbleId);
      }
      if (bubbleId !== activeBubbleId || bubble.hidden) return;
      const seq = bubbleSeq;
      if (bubblePlaybackGuardTimer) {
        clearTimeout(bubblePlaybackGuardTimer);
        bubblePlaybackGuardTimer = null;
      }
      if (audioDataUrl) {
        playAudioForCurrentBubble(seq, audioDataUrl, activeBubbleAudioVolume);
      } else {
        if (voiceFailed) {
          setVoiceBadgeState('🔇');
        } else {
          setVoiceBadgeState(null);
        }
        scheduleBubbleHide(seq, activeBubbleDurationMs);
      }
    },
    hideBubble({ immediate = false } = {}) {
      if (bubbleSlot === 'thinking') {
        sm.clearThinking?.();
      }
      const seq = ++bubbleSeq;
      quoteVoiceSeq += 1;
      clearQuoteGraceTimer();
      clearBubbleInnerTimer();
      clearPendingSayAction({ clearDeferredThinking: true });
      quoteVoiceInFlight = false;
      activeBubbleId = null;
      activeBubbleAudioDataUrl = null;
      bubbleHovered = false;
      bubbleTimerRemainingMs = 0;
      stopActiveAudio();
      if (bubbleTimer) {
        clearTimeout(bubbleTimer);
        bubbleTimer = null;
      }
      if (bubbleHideTimer) {
        clearTimeout(bubbleHideTimer);
        bubbleHideTimer = null;
      }
      bubbleTextStr = '';
      bubbleSlot = 'none';
      activeBubbleStyle = null;
      activeBubbleKind = null;
      activeBubbleHasAnim = false;

      const finishHide = () => {
        if (seq !== bubbleSeq) return;
        bubble.classList.remove('is-on', 'is-popping', 'is-fading', 'is-edge-clamped', 'has-inner');
        bubble.hidden = true;
        if (bubbleInnerDivider) bubbleInnerDivider.hidden = true;
        if (bubbleInner) {
          bubbleInner.classList.remove('is-revealed');
          bubbleInner.hidden = true;
        }
        if (bubbleInnerText) bubbleInnerText.textContent = '';
        renderBubbleActions(null);
        setVoiceBadgeState(null);
        syncDeferredBadge();
        reportHitRegionsNow();
      };

      if (immediate || bubble.hidden) {
        finishHide();
        return;
      }

      bubble.classList.remove('is-on', 'is-popping');
      bubble.classList.add('is-fading');
      reportHitRegionsNow();
      bubbleHideTimer = setTimeout(() => {
        bubbleHideTimer = null;
        finishHide();
      }, 150);
    },
    popBubble() {
      if (bubble.hidden || bubble.classList.contains('is-popping') || bubble.classList.contains('is-fading')) return;
      if (bubbleSlot === 'thinking') {
        sm.clearThinking?.();
      }
      const bRect = bubble.getBoundingClientRect();
      quoteVoiceSeq += 1;
      clearQuoteGraceTimer();
      clearBubbleInnerTimer();
      clearPendingSayAction({ clearDeferredThinking: true });
      quoteVoiceInFlight = false;
      stopActiveAudio();
      if (bubbleTimer) {
        clearTimeout(bubbleTimer);
        bubbleTimer = null;
      }
      bubbleTimerRemainingMs = 0;
      const seq = bubbleSeq;
      bubble.classList.add('is-popping');
      reportHitRegionsNow();
      playSfx('bubble_pop');
      if (bRect.width > 0 && bRect.height > 0) {
        particles.spawn('pop_ring', bRect.left + bRect.width / 2, bRect.top + bRect.height / 2, 1, {
          maxRadius: Math.max(24, Math.min(54, Math.min(bRect.width, bRect.height) * 0.45))
        });
      }
      bubbleTimer = setTimeout(() => {
        if (seq !== bubbleSeq) return;
        inst.hideBubble({ immediate: true });
      }, 310);
    },
    async showBubble(text, {
      durationMs = 4200,
      inner = null,
      bubbleId = null,
      voicePending = false,
      audioDataUrl = null,
      audioVolume = 0.85,
      voiceFailed = false,
      actions = null,
      slot = null,
      style = null,
      kind = null,
      hasAnimation = false,
      persistent = false,
      forceShow = false,
      _quoteVoiceSeq = undefined
    } = {}) {
      if (!text) return;
      if (!forceShow && !config?.showBubbles) return;
      // Single-slot overlay exclusion: never stack speech bubble over open Quick-Chat
      // (allow chat reply arriving while quickChat is still finishing submit, or forced recovery/quiet notices)
      if (!forceShow && quickChat.isOpen() && !quickChat.isSending()) {
        return;
      }
      const nextSlot = slot || 'whisper';
      const rank = { notice: 5, whisper: 4, thinking: 1, none: 0 };
      if (!forceShow && !bubble.hidden && bubbleSlot === 'notice' && (rank[nextSlot] || 0) < rank.notice) {
        return;
      }

      const seq = ++bubbleSeq;
      if (_quoteVoiceSeq === undefined) {
        quoteVoiceSeq += 1;
        clearQuoteGraceTimer();
        quoteVoiceInFlight = false;
      }
      clearBubbleInnerTimer();
      if (!bubbleId || pendingSayAction?.bubbleId !== bubbleId) {
        clearPendingSayAction({ clearDeferredThinking: true });
      }
      stopActiveAudio();
      if (bubbleTimer) {
        clearTimeout(bubbleTimer);
        bubbleTimer = null;
      }
      if (bubbleHideTimer) {
        clearTimeout(bubbleHideTimer);
        bubbleHideTimer = null;
      }
      bubbleTimerRemainingMs = 0;

      activeBubbleId = bubbleId || null;
      activeBubbleDurationMs = Math.max(1500, Number(durationMs) || 4200);
      activeBubblePersistent = Boolean(persistent);
      activeBubbleAudioVolume = Number.isFinite(audioVolume)
        ? audioVolume
        : (Number.isFinite(config?.voice?.volume) ? config.voice.volume : 0.85);
      activeBubbleAudioDataUrl = audioDataUrl || null;
      activeBubbleStyle = style || null;
      activeBubbleKind = kind || null;
      activeBubbleHasAnim = Boolean(hasAnimation);

      bubbleSlot = nextSlot;
      const cleanText = stripBubbleMarkdown(text);
      const explicitInner = typeof inner === 'string' ? stripBubbleMarkdown(inner) : null;
      const split = splitBubbleInnerThought(cleanText, explicitInner);
      bubbleTextStr = explicitInner && split.inner ? `${cleanText}（${split.inner}）` : cleanText;

      if (bubbleNameplate) {
        bubbleNameplate.hidden = false;
      }
      bubbleText.textContent = split.main;
      bubbleText.hidden = !split.main;

      if (split.inner && bubbleInner && bubbleInnerText && bubbleInnerDivider) {
        bubble.classList.add('has-inner');
        bubbleInnerDivider.hidden = false;
        if (bubbleInnerTag) {
          bubbleInnerTag.textContent = config?.language === 'ja' ? '心の声' : '小声';
        }
        bubbleInnerText.textContent = split.inner;
        bubbleInner.classList.remove('is-revealed');
        bubbleInner.hidden = false;
        bubbleInnerRevealTimer = setTimeout(() => {
          bubbleInnerRevealTimer = null;
          if (seq !== bubbleSeq || bubble.hidden) return;
          bubbleInner.classList.add('is-revealed');
        }, 160);
      } else {
        bubble.classList.remove('has-inner');
        if (bubbleInnerDivider) bubbleInnerDivider.hidden = true;
        if (bubbleInner) {
          bubbleInner.classList.remove('is-revealed');
          bubbleInner.hidden = true;
        }
        if (bubbleInnerText) bubbleInnerText.textContent = '';
      }

      renderBubbleActions(actions);

      if (audioDataUrl) setVoiceBadgeState('playing');
      else if (voicePending) setVoiceBadgeState('loading');
      else if (voiceFailed) setVoiceBadgeState('failed');
      else setVoiceBadgeState(null);

      bubble.classList.remove('is-popping', 'is-fading');
      bubble.hidden = false;
      if (deferredBadge) {
        deferredBadge.classList.remove('is-on');
        deferredBadge.hidden = true;
      }
      alignBubbleToCurrentScreen();
      requestAnimationFrame(() => {
        if (seq !== bubbleSeq || bubble.hidden) return;
        alignBubbleToCurrentScreen();
        bubble.classList.add('is-on');
        reportHitRegionsNow();
      });

      if (audioDataUrl) {
        playAudioForCurrentBubble(seq, audioDataUrl, activeBubbleAudioVolume);
        return;
      }

      if (voicePending) {
        bubblePlaybackGuardTimer = setTimeout(() => {
          if (seq !== bubbleSeq || bubble.hidden) return;
          setVoiceBadgeState('🔇');
          scheduleBubbleHide(seq, activeBubbleDurationMs);
        }, VOICE_PENDING_TIMEOUT_MS);
        return;
      }

      if (!activeBubblePersistent) {
        scheduleBubbleHide(seq, activeBubbleDurationMs);
      }
    },
    sayPair(pair, opts = {}) {
      if (!pair?.text) return { shown: false, spokeVoice: false };
      if (isQuietActive() && !opts.bypassQuiet) return { shown: false, spokeVoice: false };
      const forceShow = Boolean(opts.forceShow);
      if (!canShowQuoteBubble({ forceShow })) return { shown: false, spokeVoice: false };

      const kind = opts.kind || 'whisper';
      const style = pair.style || opts.style || null;
      const hasAnimation = Boolean(opts.hasAnimation);
      const durationMs = opts.durationMs || estimateReadingTimeMs(pair.text);
      const isSleepEntry = kind === 'sleep';
      const isSleepMumble = kind === 'sleep_mumble' || kind === 'sleep_refuse';
      const allowWhileSleeping = isSleepEntry || (isSleepMumble && Boolean(opts.allowSleepVoice));
      const isSleepingSilent = (sm.getFlags().sleeping && !allowWhileSleeping) || (isSleepMumble && !opts.allowSleepVoice);
      const volumeScale = Number.isFinite(opts.volumeScale)
        ? opts.volumeScale
        : (isSleepEntry ? 0.65 : isSleepMumble ? 0.45 : 1);
      const allowInQuiet = Boolean(opts.bypassQuiet);
      const wantVoice = Boolean(
        !opts.silent &&
        !isSleepingSilent &&
        (!isQuietActive() || allowInQuiet) &&
        config?.voice?.enabled &&
        config?.voice?.quoteVoiceEnabled !== false &&
        typeof api.speakQuote === 'function'
      );

      if (!wantVoice) {
        const seqBefore = bubbleSeq;
        inst.showBubble(pair.text, {
          durationMs,
          slot: opts.slot || null,
          style,
          kind,
          hasAnimation,
          actions: opts.actions || null,
          forceShow
        });
        if (bubbleSeq === seqBefore || bubble.hidden) return { shown: false, spokeVoice: false };
        return { shown: true, spokeVoice: false };
      }

      // Race TTS against a short 180ms grace window so precached/local clips (<5ms) reveal bubble + audio + speaking gesture on the exact same frame!
      clearQuoteGraceTimer();
      const myVoiceSeq = ++quoteVoiceSeq;
      quoteVoiceInFlight = true;
      let bubbleShownSeq = null;

      quoteGraceTimer = setTimeout(() => {
        quoteGraceTimer = null;
        if (myVoiceSeq !== quoteVoiceSeq) return;
        if (sm.getFlags().sleeping && !allowWhileSleeping) return;
        if (!canShowQuoteBubble({ forceShow })) return;
        const before = bubbleSeq;
        inst.showBubble(pair.text, {
          durationMs,
          slot: opts.slot || null,
          style,
          kind,
          hasAnimation,
          voicePending: true,
          actions: opts.actions || null,
          forceShow,
          _quoteVoiceSeq: myVoiceSeq
        });
        if (bubbleSeq !== before && !bubble.hidden) {
          bubbleShownSeq = bubbleSeq;
        }
      }, QUOTE_VOICE_GRACE_MS);

      api.speakQuote({
        petId: inst.id,
        text: pair.text,
        voiceText: pair.voiceText || pair.text,
        style,
        mood: kind,
        allowInQuiet
      }).then((res) => {
        if (myVoiceSeq !== quoteVoiceSeq) return;
        clearQuoteGraceTimer();
        quoteVoiceInFlight = false;
        if (res?.superseded) return;
        if (sm.getFlags().sleeping && !allowWhileSleeping) return;

        const src = res?.audioDataUrl || res?.dataUrl || null;
        const baseVol = Number.isFinite(res?.volume)
          ? res.volume
          : (Number.isFinite(config?.voice?.volume) ? config.voice.volume : 0.85);
        const vol = Math.max(0, Math.min(1, baseVol * volumeScale));

        if (bubbleShownSeq === null) {
          if (!canShowQuoteBubble({ forceShow })) return;
          inst.showBubble(pair.text, {
            durationMs,
            slot: opts.slot || null,
            style,
            kind,
            hasAnimation,
            audioDataUrl: src,
            audioVolume: vol,
            voiceFailed: Boolean(!src && res?.voiceFailed),
            actions: opts.actions || null,
            forceShow,
            _quoteVoiceSeq: myVoiceSeq
          });
          return;
        }

        if (bubbleShownSeq !== bubbleSeq || bubble.hidden) return;
        if (bubblePlaybackGuardTimer) {
          clearTimeout(bubblePlaybackGuardTimer);
          bubblePlaybackGuardTimer = null;
        }
        if (src) {
          playAudioForCurrentBubble(bubbleShownSeq, src, vol);
        } else if (res?.voiceFailed) {
          setVoiceBadgeState('failed');
          scheduleBubbleHide(bubbleShownSeq, activeBubbleDurationMs);
        } else {
          setVoiceBadgeState(null);
          scheduleBubbleHide(bubbleShownSeq, activeBubbleDurationMs);
        }
      }).catch(() => {
        if (myVoiceSeq !== quoteVoiceSeq) return;
        clearQuoteGraceTimer();
        quoteVoiceInFlight = false;
        if (bubbleShownSeq === null) {
          if ((!sm.getFlags().sleeping || allowWhileSleeping) && canShowQuoteBubble({ forceShow })) {
            inst.showBubble(pair.text, {
              durationMs,
              slot: opts.slot || null,
              style,
              kind,
              hasAnimation,
              voiceFailed: true,
              actions: opts.actions || null,
              forceShow,
              _quoteVoiceSeq: myVoiceSeq
            });
          }
          return;
        }
        if (bubbleShownSeq === bubbleSeq && !bubble.hidden) {
          if (bubblePlaybackGuardTimer) {
            clearTimeout(bubblePlaybackGuardTimer);
            bubblePlaybackGuardTimer = null;
          }
          setVoiceBadgeState('failed');
          scheduleBubbleHide(bubbleShownSeq, activeBubbleDurationMs);
        }
      });

      return { shown: true, spokeVoice: true };
    },
    sayQuote(kind, opts = {}) {
      if (isQuietActive() && !opts.bypassQuiet) return { shown: false, spokeVoice: false };
      const lang = config?.language || 'zh';
      let pair = null;
      if (typeof quotePicker.pickPair === 'function') {
        pair = quotePicker.pickPair(kind, lang, {
          force: opts.force,
          customPool: inst.skin?.quotesOverride
        });
      } else if (typeof quotesMod.pickQuotePair === 'function') {
        const now = Date.now();
        if (!opts.force && now - lastQuoteShownAt < QUOTE_MIN_INTERVAL_MS) return { shown: false, spokeVoice: false };
        pair = quotesMod.pickQuotePair(kind, lang, {
          force: opts.force,
          customPool: inst.skin?.quotesOverride
        });
        if (pair?.text) lastQuoteShownAt = now;
      } else {
        const fallbackText = quotePicker.pick(kind, lang, {
          force: opts.force,
          customPool: inst.skin?.quotesOverride
        });
        if (fallbackText) {
          pair = { text: fallbackText, voiceText: fallbackText, style: undefined, idx: 0 };
        }
      }
      if (!pair?.text) return { shown: false, spokeVoice: false };
      return inst.sayPair(pair, { ...opts, kind });
    },
    updateConfig(nextPetCfg) {
      inst.cfg = nextPetCfg;
      const nextSize = nextPetCfg.size || BASE_PET_SIZE;
      const nextDims = getWinCssDims(nextSize);
      margins = nextDims.margins;
      particles.resize(nextDims.winCssW, nextDims.winCssH);
      hitbox.style.width = `${nextSize}px`;
      hitbox.style.height = `${nextSize}px`;
      root.style.setProperty('--bubble-size', `${computeBubblePxForSize(nextSize)}px`);
      physics.setSize(nextSize);
      physics.setPhysicsParams(config?.physics);
      physics.setFixedEnabled?.(Boolean(nextPetCfg.fixedEnabled));
      physics.setDesktopGeometry({ confineToScreen: Boolean(config?.confineToScreen) });
      tooltip.textContent = nextPetCfg.name || '藤田ことね';
      quickChat.setPetName(nextPetCfg.name || '藤田ことね');
      if (config?.nameTooltipEnabled === false) hideTip();
    },
    getHoldTurnFlip: () => holdTurnFlip,
    setHoldTurnFlip: (v) => { holdTurnFlip = Boolean(v); },
    isDangleTouchdownSquashed: () => dangleTouchdownSquashed,
    markDangleTouchdownSquashed: () => { dangleTouchdownSquashed = true; },
    resetDangleTouchdownSquashed: () => { dangleTouchdownSquashed = false; },
    isDangleLandingSeeked: () => dangleLandingSeeked,
    markDangleLandingSeeked: () => { dangleLandingSeeked = true; },
    getDangleLandingStartedAt: () => dangleLandingStartedAt,
    setDangleLandingStartedAt: (ts) => { dangleLandingStartedAt = Number(ts) || 0; },
    resetDangleLandingState: () => {
      dangleTouchdownSquashed = false;
      dangleLandingSeeked = false;
      dangleLandingStartedAt = 0;
    },
    isEdgePeekHover: () => Boolean(edgePeekNear && isEdgePeeking()),
    setEdgePeekProximity,
    clearEdgePeekNear,
    stepLastSleepZzz(now) {
      if (inst.skin?.actions?.sleep_loop?.mode === 'video') return;
      if (now - lastSleepZzzAt > 1450) {
        lastSleepZzzAt = now;
        const st = physics.getState();
        particles.spawn('zzz', margins.l + st.size * 0.68, margins.t + st.size * 0.24, 1);
      }
    }
  };

  bubble.addEventListener('pointerenter', () => {
    pauseBubbleHideForHover();
  });
  bubble.addEventListener('pointerleave', () => {
    resumeBubbleHideAfterHover();
  });

  voiceBadge?.addEventListener('click', (e) => {
    e.stopPropagation();
    if (activeBubbleAudioDataUrl && !bubble.hidden) {
      lastUserActivityAt = performance.now();
      playAudioForCurrentBubble(bubbleSeq, activeBubbleAudioDataUrl, activeBubbleAudioVolume);
    }
  });

  bubble.addEventListener('click', (e) => {
    e.stopPropagation();
    inst.popBubble();
  });

  deferredBadge?.addEventListener('click', async (e) => {
    e.stopPropagation();
    lastUserActivityAt = performance.now();
    const lang = config?.language === 'ja' ? 'ja' : 'zh';
    let items = Array.isArray(deferredDigest?.items) ? deferredDigest.items : [];
    let voiceText = deferredDigest?.voiceText || '';
    let voiceStyle = deferredDigest?.style || 'Warm';
    if (items.length === 0 && typeof api.getQuietDeferred === 'function') {
      try {
        const res = await api.getQuietDeferred();
        if (Array.isArray(res?.items)) items = res.items;
        else if (Array.isArray(res)) items = res;
        if (res?.voiceText) voiceText = res.voiceText;
      } catch {
        // Ignore
      }
    }
    const ids = items.map((it) => it?.id).filter((id) => id !== undefined && id !== null);
    try {
      await api.ackQuietDeferred?.(ids.length > 0 ? ids : undefined);
    } catch {
      // Ignore
    }
    const count = Math.max(items.length, Number(deferredDigest?.count) || 0);
    deferredDigest = { count: 0, items: [], voiceText: '', style: 'Warm' };
    syncDeferredBadge();

    const header = lang === 'ja'
      ? `プロデューサー、おつかれさまです♪ 静かにしていた間に${count}件メモしておきましたよ！`
      : `制作人辛苦啦♪ 刚才安静模式期间，ことね帮你记下了 ${count} 条备忘哦：`;
    const lines = items.slice(0, 5).map((it) => {
      const label = typeof it === 'string' ? it : (it?.summary || it?.text || it?.title || '');
      return label ? `· ${label}` : '';
    }).filter(Boolean);
    if (items.length > 5) {
      lines.push(lang === 'ja' ? `…ほか ${items.length - 5} 件` : `…其余 ${items.length - 5} 条`);
    }
    const body = lines.length > 0 ? `${header}\n${lines.join('\n')}` : header;
    const staticVoice = voiceText || quotesMod.STATIC_SYSTEM_VOICES?.quiet_report?.ja || '';
    inst.sayPair(
      { text: body, voiceText: staticVoice || body, style: voiceStyle },
      { kind: 'quiet_report', slot: 'notice', force: true, forceShow: true, durationMs: Math.max(8500, estimateReadingTimeMs(body)) }
    );
  });

  hitbox.addEventListener('pointerenter', (e) => {
    hovered = true;
    if (isEdgePeeking()) {
      setEdgePeekProximity(true, { allowGreet: true });
    }
    if (!pointerDown) showTipAt(e.clientX, e.clientY);
  });
  hitbox.addEventListener('pointerleave', () => {
    hovered = false;
    hoverStrokeDist = 0;
    lastHoverStrokePt = null;
    if (typeof api.onEdgeProximity !== 'function') {
      clearEdgePeekNear();
    }
    hideTip();
  });

  // Drop an image onto Kotone -> open inline Quick-Chat popup with image pre-attached!
  hitbox.addEventListener('dragenter', (e) => {
    if (e.dataTransfer?.types?.includes('Files')) {
      e.preventDefault();
      e.stopPropagation();
      hitbox.classList.add('drop-active');
    }
  });
  hitbox.addEventListener('dragover', (e) => {
    if (e.dataTransfer?.types?.includes('Files')) {
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer.dropEffect = 'copy';
      hitbox.classList.add('drop-active');
    }
  });
  hitbox.addEventListener('dragleave', (e) => {
    if (!hitbox.contains(e.relatedTarget)) {
      hitbox.classList.remove('drop-active');
    }
  });
  hitbox.addEventListener('drop', (e) => {
    e.preventDefault();
    e.stopPropagation();
    hitbox.classList.remove('drop-active');
    const file = [...(e.dataTransfer?.files || [])].find((f) => f.type?.startsWith('image/'));
    if (!file) return;
    if (file.size > MAX_DROP_IMAGE_BYTES) {
      const msg = config?.language === 'ja'
        ? '画像は5MB以内にしてくださいねっ！'
        : '图片太大啦，请控制在 5MB 以内哦！';
      inst.showBubble(msg, { durationMs: 3600 });
      return;
    }
    if (sm.getFlags().sleeping) {
      inst.sayQuote('sleep_mumble', { force: true, allowSleepVoice: true, volumeScale: 0.45, hasAnimation: true });
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      quickChat.open({ initialImageDataUrl: typeof reader.result === 'string' ? reader.result : null });
      positionFloatingPanel(els.quickChatHost, QUICK_CHAT_PANEL_WIDTH);
    };
    reader.onerror = () => {
      quickChat.open();
      positionFloatingPanel(els.quickChatHost, QUICK_CHAT_PANEL_WIDTH);
    };
    reader.readAsDataURL(file);
  });

  hitbox.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    hideTip();
    if (pointerDown) {
      if (pointerDown.slingshotMode && pointerDown.moved) {
        finishPointer({ pointerId: pointerDown.id, forced: true });
        return;
      }
      if (!pointerDown.moved && performance.now() - pointerDown.downAt > 600) {
        // Clear orphaned non-drag pointerDown left by a missed OS pointerup
        finishPointer({ pointerId: pointerDown.id, forced: true });
      } else {
        return;
      }
    }
    if (e.shiftKey) {
      starRing.close({ immediate: true });
      api.openContextMenu({ petId: inst.id, x: e.clientX, y: e.clientY });
      return;
    }
    if (starRing.isOpen()) {
      starRing.close();
      return;
    }
    openStarRingAt(e.clientX, e.clientY);
  });

  hitbox.addEventListener('pointerdown', (e) => {
    if (e.button === 2) {
      if (pointerDown?.slingshotMode && pointerDown.moved) {
        e.preventDefault();
        finishPointer({ pointerId: pointerDown.id, forced: true });
      }
      return;
    }
    if (e.button !== 0 && e.button !== 1) return;
    if (pointerDown) {
      // Defensive cleanup if a previous press lost its OS pointerup
      finishPointer({ pointerId: pointerDown.id, forced: true });
    }
    if (starRing.isOpen()) {
      starRing.close();
    }
    const preState = physics.getState();
    const now = performance.now();
    // Never reject pointerdown inside hitbox via alpha sampling: once Windows routed WM_LBUTTONDOWN
    // to our non-click-through window, returning early cannot pass the click through and only creates dead drags!
    e.preventDefault();
    lastUserActivityAt = now;
    hideTip();
    try {
      hitbox.setPointerCapture(e.pointerId);
    } catch {
      // Ignore capture errors
    }
    // Defer stopping videoWalk until drag or click intent is confirmed (prevents walk -> idle flash -> pat double-jump!)

    // Mid-air high-speed catch Kotone bonus (local coordinates inside this window)
    let catchFired = false;
    if (preState.mode === 'throw') {
      const grabSpeed = Math.hypot(preState.vx, preState.vy);
      if (grabSpeed >= 400) {
        catchFired = true;
        particles.spawn('sparkle', e.clientX, e.clientY, 12);
        playSfx('cheer');
        spawnCatchScorePopup(e.clientX, e.clientY, grabSpeed, config?.language || 'zh');
      }
      if (typeof physics.stopThrow === 'function') {
        physics.stopThrow();
      } else {
        physics.setPosition(preState.x, preState.y);
      }
    }

    // Conflict-free slingshot activation: explicit Middle-button drag OR Shift+LMB drag only.
    // (Never hijack rapid normal LMB double-tap-and-drag into slingshot snap-back!)
    const canSlingshot =
      !sm.getFlags().sleeping &&
      !isEdgePeeking(preState) &&
      config?.physics?.slingshotEnabled !== false;
    const directSlingshot = canSlingshot && (e.button === 1 || (e.button === 0 && e.shiftKey));
    if (e.button === 0) {
      lastClickAt = now;
    }

    // CRITICAL: use screenX/Y converted to hull-CSS space so moving the OS window never creates feedback jitter!
    clearLostCaptureTimer();
    const downHull = toHullCss(e.screenX, e.screenY);
    pointerDown = {
      id: e.pointerId,
      button: e.button,
      startHullX: downHull.x,
      startHullY: downHull.y,
      downClientX: e.clientX,
      downClientY: e.clientY,
      downAt: now,
      lastMoveAt: now,
      lastFallbackHullX: downHull.x,
      lastFallbackHullY: downHull.y,
      zeroButtonsStreak: 0,
      zeroButtonsAt: 0,
      captureLost: false,
      anchorX: preState.x + preState.size / 2,
      anchorY: preState.y + preState.size / 2,
      moved: false,
      catchFired,
      slingshotMode: directSlingshot
    };
    if (typeof api.setInteractive === 'function') {
      lastSentInteractive = true;
      lastInteractiveTrueSentAt = now;
      api.setInteractive({ petId, interactive: true, dragging: true });
    }
    reportHitRegionsNow();
  });

  function clampSlingshotHullTarget(hullX, hullY) {
    if (!slingshot?.active) return { x: hullX, y: hullY };
    const dx = hullX - slingshot.anchorX;
    const dy = hullY - slingshot.anchorY;
    const dist = Math.hypot(dx, dy);
    const maxPull = Math.min(margins.l, 175);
    if (dist <= maxPull || dist < 1e-6) return { x: hullX, y: hullY };
    const ratio = maxPull / dist;
    return {
      x: slingshot.anchorX + dx * ratio,
      y: slingshot.anchorY + dy * ratio
    };
  }

  function armLostCaptureWatchdog(lostId, delayMs = LOST_CAPTURE_IDLE_ABORT_MS) {
    clearLostCaptureTimer();
    lostCaptureTimer = setTimeout(() => {
      lostCaptureTimer = null;
      if (pointerDown && pointerDown.id === lostId) {
        finishPointer({ pointerId: lostId, forced: true });
      }
    }, delayMs);
  }

  function applyDragPoint(hullX, hullY, now, { fromMainFallback = false } = {}) {
    if (!pointerDown) return;
    if (!fromMainFallback) {
      pointerDown.lastMoveAt = now;
      pointerDown.zeroButtonsStreak = 0;
      pointerDown.zeroButtonsAt = 0;
      clearLostCaptureTimer();
    } else if (pointerDown.captureLost) {
      // Keep active fallback drag alive while cursor keeps moving after Win32 WM_CAPTURECHANGED,
      // and settle cleanly once cursor stays stationary for LOST_CAPTURE_IDLE_ABORT_MS.
      const movedFallback = Math.hypot(
        hullX - (pointerDown.lastFallbackHullX ?? hullX),
        hullY - (pointerDown.lastFallbackHullY ?? hullY)
      );
      pointerDown.lastFallbackHullX = hullX;
      pointerDown.lastFallbackHullY = hullY;
      if (movedFallback >= 1.2) {
        armLostCaptureWatchdog(pointerDown.id, LOST_CAPTURE_IDLE_ABORT_MS);
      }
    }
    const dist = Math.hypot(hullX - pointerDown.startHullX, hullY - pointerDown.startHullY);
    if (!pointerDown.moved) {
      if (dist < DRAG_THRESHOLD_PX) {
        return;
      }
      pointerDown.moved = true;
      lastUserActivityAt = now;
      clearFocusEdgeWalk({ rescueOffscreen: false });
      pendingWalkAfterEdgeExit = null;
      clearPendingSayAction({ clearDeferredThinking: true });
      brakeVideoWalkIfActive({ withDust: true });
      clearEdgePeekNear();
      hitbox.classList.add('dragging');
      if (pointerDown.slingshotMode) {
        hitbox.classList.add('slingshot');
        lastSlingTensionBucket = -1;
        slingshot = {
          anchorX: pointerDown.anchorX,
          anchorY: pointerDown.anchorY,
          active: true
        };
      }
      const sleepingNow = isSleepingState();
      const beginAt = Math.min(pointerDown.downAt ?? now - 1, now - 1);
      physics.beginDrag(pointerDown.startHullX, pointerDown.startHullY, beginAt, { sleeping: sleepingNow });
      const clamped = clampSlingshotHullTarget(hullX, hullY);
      physics.updateDrag(clamped.x, clamped.y, now);
      dangleTouchdownSquashed = false;
      dangleLandingSeeked = false;
      dangleLandingStartedAt = 0;
      const res = sm.onDragStart();
      if (!res.keptSleeping) {
        playSfx('pickup', { bypassQuiet: !isManualQuietActive() });
        physics.impulseSquash(-1.1);
        const dangleSpec = inst.skin?.actions?.dangle;
        animPlayer.setAction('dangle', {
          forceLoop: false,
          forceRestart: animPlayer.getCurrentAction() === 'dangle',
          fastReveal: true,
          blendMode: 'kinetic',
          flipX: 1,
          startSec: dangleSpec?.startSec,
          holdLoop: dangleSpec?.holdLoop || null
        });
      }
      if (res.quoteKind) inst.sayQuote(res.quoteKind, { bypassQuiet: !isManualQuietActive(), hasAnimation: true });
      reportHitRegionsNow();
      return;
    }
    if (pointerDown.moved) {
      const clamped = clampSlingshotHullTarget(hullX, hullY);
      physics.updateDrag(clamped.x, clamped.y, now);
    }
  }

  function handleDragMoveEvent(e) {
    if (!pointerDown) return;
    if (e.pointerId !== undefined && e.pointerId !== pointerDown.id) return;
    const now = performance.now();
    const expectedMask = pointerDown.button === 1 ? 4 : 1;
    if (typeof e.buttons === 'number' && (e.buttons & expectedMask) === 0) {
      if (inst.shouldAbortDragOnZeroButtons(now)) {
        finishPointer(e);
      }
      return;
    }
    pointerDown.zeroButtonsStreak = 0;
    pointerDown.zeroButtonsAt = 0;
    if (!Number.isFinite(e.screenX) || !Number.isFinite(e.screenY)) return;
    const curHull = toHullCss(e.screenX, e.screenY);
    applyDragPoint(curHull.x, curHull.y, now);
  }

  hitbox.addEventListener('pointermove', (e) => {
    if (!pointerDown) {
      if (typeof api.onEdgeProximity !== 'function' && isEdgePeeking()) {
        setEdgePeekProximity(true, { allowGreet: false });
      }
      showTipAt(e.clientX, e.clientY);
      // Gentle head hover stroke petting (only when calmly idle — never hijack active quote/reaction animations!)
      const smFlags = sm.getFlags();
      if (
        !isQuietActive() &&
        !isSleepingState() &&
        !isEdgePeeking() &&
        bubble.hidden &&
        !inst.isVoiceBusy() &&
        !smFlags.oneShot &&
        !smFlags.speakingAction &&
        !smFlags.ambientAction
      ) {
        const st = physics.getState();
        const szNow = st.size || BASE_PET_SIZE;
        const relX = (e.clientX - margins.l) / szNow;
        const relY = (e.clientY - margins.t) / szNow;
        const alpha = samplePetBodyAlpha(e.clientX, e.clientY);
        const inHeadZone =
          relX >= 0.16 && relX <= 0.84 &&
          relY >= 0.14 && relY <= 0.46 &&
          (alpha === null || alpha >= 24);
        const now = performance.now();
        if (inHeadZone) {
          if (lastHoverStrokePt && now - lastHoverStrokePt.t <= 450) {
            const seg = Math.hypot(e.clientX - lastHoverStrokePt.x, (e.clientY - lastHoverStrokePt.y) * 0.5);
            if (seg > 1 && seg < 90) {
              hoverStrokeDist += seg;
            }
          } else {
            hoverStrokeDist = 0;
          }
          lastHoverStrokePt = { x: e.clientX, y: e.clientY, t: now };
          if (hoverStrokeDist >= HOVER_STROKE_THRESHOLD_PX && now - lastHoverStrokeTriggerAt >= HOVER_STROKE_COOLDOWN_MS) {
            hoverStrokeDist = 0;
            lastHoverStrokeTriggerAt = now;
            lastUserActivityAt = now;
            particles.spawn('heart', e.clientX, e.clientY - 4, 2);
            physics.triggerSquash(0.92, 200);
            playSfx('pat', { volumeScale: 0.5, combo: 1 });
            sm.setOneShot('happy_pat', 14000, { force: false });
          }
        } else {
          lastHoverStrokePt = null;
          hoverStrokeDist = Math.max(0, hoverStrokeDist - 12);
        }
      }
      return;
    }
    handleDragMoveEvent(e);
  });

  function resolveTapZone(clientY) {
    const szNow = physics.getState().size || BASE_PET_SIZE;
    if (!Number.isFinite(clientY)) return 'head';
    const relY = (clientY - margins.t) / szNow;
    if (relY < 0.42) return 'head';
    if (relY < 0.64) return 'cheek';
    return 'body';
  }

  function handleTapReaction(tapRes, tapClientX, tapClientY) {
    if (!tapRes || tapRes.ignored) return;
    const st = physics.getState();
    const px = Number.isFinite(tapClientX) ? tapClientX : margins.l + st.size / 2;
    const py = Number.isFinite(tapClientY) ? tapClientY : margins.t + st.size * 0.35;
    const now = performance.now();
    if (now - lastPatComboAt > 4500) {
      patComboCount = 0;
    }
    const bypassAutoQuiet = !isManualQuietActive();
    const quoteVoiceEnabled = Boolean(
      bypassAutoQuiet &&
      config?.voice?.enabled &&
      config?.voice?.quoteVoiceEnabled !== false &&
      typeof api.speakQuote === 'function'
    );

    if (tapRes.absorbed) {
      // Rapid same-tier combo absorption: responsive squash + off-center nudge tilt + hearts without resetting video to 0.00s!
      patComboCount = Math.min(6, patComboCount + 1);
      lastPatComboAt = now;
      const squashDepth = Math.max(0.85, 0.90 - (patComboCount - 1) * 0.015);
      physics.triggerSquash(squashDepth, 180);
      const bodyCx = margins.l + st.size / 2;
      const relOff = Math.max(-1, Math.min(1, (px - bodyCx) / Math.max(30, st.size * 0.45)));
      tapNudgeTiltDeg = (Math.abs(relOff) < 0.15 ? (patComboCount % 2 === 0 ? 1 : -1) * 0.6 : relOff) * 3.5;
      particles.spawn('heart', px, py, 2);
      particles.spawn('sparkle', px, py - 4, 2, { scale: 0.78 });
      playSfx('pat', { combo: patComboCount, volumeScale: 0.56, bypassQuiet: bypassAutoQuiet });
      return;
    }

    if (tapRes.kind === 'shy_blush') {
      patComboCount = Math.min(6, patComboCount + 1);
      lastPatComboAt = now;
      markNextTransition({ blendMode: 'kinetic', useInteractStart: true, targetAct: tapRes.action });
      physics.triggerSquash(0.84, 200);
      particles.spawn('heart', px, py, 6);
      playSfx('pat', { combo: patComboCount, volumeScale: 0.72, bypassQuiet: bypassAutoQuiet });
      const forceSwap = tapRes.streak >= 3 || tapRes.zone === 'cheek' || (!bubble.hidden && activeBubbleKind && activeBubbleKind !== 'shy_blush');
      inst.sayQuote('shy_blush', { force: forceSwap, bypassQuiet: bypassAutoQuiet, hasAnimation: true });
    } else if (tapRes.kind === 'pat') {
      patComboCount = Math.min(6, patComboCount + 1);
      lastPatComboAt = now;
      markNextTransition({ blendMode: 'kinetic', useInteractStart: true, targetAct: tapRes.action });
      physics.triggerSquash(0.84, 200);
      particles.spawn('heart', px, py, 3);
      playSfx('pat', { combo: patComboCount, volumeScale: 0.62, bypassQuiet: bypassAutoQuiet });
      const targetKind = tapRes.action === 'idle_wave' ? 'idle_wave' : 'pat';
      const forceSwap = Boolean(!bubble.hidden && activeBubbleKind && activeBubbleKind !== targetKind);
      inst.sayQuote(targetKind, { force: forceSwap, bypassQuiet: bypassAutoQuiet, hasAnimation: true });
    } else if (tapRes.kind === 'pout') {
      patComboCount = 0;
      markNextTransition({ blendMode: 'kinetic', useInteractStart: true, targetAct: 'pout' });
      physics.triggerSquash(0.84, 200);
      particles.spawn('anger', px + 26, py - 10, 2);
      const said = inst.sayQuote('pout', { force: true, bypassQuiet: bypassAutoQuiet, hasAnimation: true });
      if (!said?.spokeVoice && !quoteVoiceEnabled) {
        playSfx('pout', { bypassQuiet: bypassAutoQuiet });
      }
    } else if (tapRes.kind === 'sleep_stir') {
      if (inst.skin?.actions?.sleep_loop?.mode === 'video') {
        physics.triggerSquash(0.94, 240);
        particles.spawn('sparkle', px + 10, py - 6, 2, { scale: 0.78, color: '#FFF0B8' });
      } else {
        physics.triggerSquash(0.92, 240);
        particles.spawn('zzz', px + 14, py - 8, 2);
      }
      inst.sayQuote('sleep_mumble', { force: true, bypassQuiet: bypassAutoQuiet, allowSleepVoice: true, volumeScale: 0.45, hasAnimation: true });
    } else if (tapRes.kind === 'sleep_cancel') {
      markNextTransition({ blendMode: 'live', targetAct: 'idle' });
      // Gently cancel falling asleep without wake quote or wake SFX
    } else if (tapRes.kind === 'sleep_wake') {
      markNextTransition({ blendMode: 'live', targetAct: 'sleep_wake' });
      particles.spawn('sparkle', px, py, 6);
      const said = inst.sayQuote('wake', { force: true, bypassQuiet: bypassAutoQuiet, hasAnimation: true });
      if (!said?.spokeVoice && !quoteVoiceEnabled) {
        playSfx('wake', { bypassQuiet: bypassAutoQuiet });
      }
    }
  }

  function finishPointer(e) {
    if (!pointerDown || (e && e.pointerId !== undefined && e.pointerId !== pointerDown.id)) return;
    clearLostCaptureTimer();
    const wasMoved = pointerDown.moved;
    const wasSlingshot = pointerDown.slingshotMode;
    const anchorX = pointerDown.anchorX;
    const anchorY = pointerDown.anchorY;
    const downClientX = pointerDown.downClientX;
    const downClientY = pointerDown.downClientY;
    const catchFired = pointerDown.catchFired;
    const pointerId = pointerDown.id;
    pointerDown = null;
    try {
      hitbox.releasePointerCapture(pointerId);
    } catch {
      // Ignore
    }
    hitbox.classList.remove('dragging', 'slingshot');
    slingshot = null;
    lastSlingTensionBucket = -1;
    animPlayer.setHoldLoop(null);
    reportHitRegionsNow();

    if (wasMoved && wasSlingshot) {
      if (e?.forced) {
        snapBackFromSlingshot(anchorX, anchorY);
        return;
      }
      const st = physics.getState();
      const pullX = (st.x + st.size / 2) - anchorX;
      const pullY = (st.y + st.size / 2) - anchorY;
      const v = slingshotVelocity(pullX, pullY, st.size, config?.physics?.throwPower ?? 1.0, SLINGSHOT_MAX_SPEED);
      if (v.speed >= 120) {
        physics.launch(v.vx, v.vy, { uncapped: true });
        sm.onDragEnd({ thrown: true, dangleRemainingMs: 0 });
        playSfx('cheer');
        particles.spawn('sparkle', margins.l + st.size / 2, margins.t + st.size * 0.3, 8);
        return;
      }
      // Pull too short: cancel slingshot back to anchor, NEVER fall through to normal endDrag throw!
      snapBackFromSlingshot(anchorX, anchorY);
      return;
    }

    if (wasMoved) {
      dangleTouchdownSquashed = false;
      dangleLandingSeeked = false;
      dangleLandingStartedAt = 0;
      const sleepingNow = isSleepingState();
      const prog = animPlayer.getCurrentAction() === 'dangle' ? animPlayer.getVideoProgress('dangle') : null;
      const dangleSpec = inst.skin?.actions?.dangle;
      const holdEnd = Array.isArray(dangleSpec?.holdLoop) ? Number(dangleSpec.holdLoop[1]) : 6.0;
      const dangleVideoActive = Boolean(!sleepingNow && prog && Number.isFinite(prog.currentTime) && Number.isFinite(prog.duration));
      const curDangleT = dangleVideoActive
        ? (animPlayer.getPresentedMediaTime?.('dangle') ?? prog.currentTime)
        : 0;
      const mappedLandingSec = dangleVideoActive
        ? (curDangleT >= holdEnd ? curDangleT : mapDangleReleaseSec(curDangleT, holdEnd, prog.duration))
        : null;
      const willPlayDangleLanding = Boolean(dangleVideoActive && mappedLandingSec !== null);
      const endRes = physics.endDrag(performance.now(), {
        deferDropSettle: willPlayDangleLanding,
        sleeping: sleepingNow
      });
      let dangleRemainingMs = prog ? Math.max(0, (prog.duration - curDangleT) * 1000) : 0;
      if (!endRes.thrown && endRes.shouldEdgePeek && !sleepingNow && typeof physics.enterEdgePeek === 'function') {
        clearEdgePeekNear();
        physics.enterEdgePeek(endRes.shouldEdgePeek);
        sm.onDragEnd({ ...endRes, thrown: false, dangleRemainingMs: 0, edgePeekSide: endRes.shouldEdgePeek });
        if (!isQuietActive() && !isFocusActive()) {
          playSfx('edge_peek');
          inst.sayQuote('edge_peek', { force: true, hasAnimation: true });
        }
        reportHitRegionsNow();
      } else {
        if (!endRes.thrown && !endRes.shouldEdgePeek && !sleepingNow) {
          if (dangleVideoActive) {
            if (mappedLandingSec === null) {
              // Released before feet even lifted off ground (< 1.40s) -> exit cleanly to idle without upward teleport!
              dangleRemainingMs = 0;
              physics.triggerSquash(0.93, 180);
              const stDrop = physics.getState();
              particles.spawn('brake_dust', margins.l + stDrop.size / 2, margins.t + stDrop.size * 0.90, 2, { scale: 0.85 });
              markNextTransition({ blendMode: 'kinetic', targetAct: 'idle' });
            } else {
              dangleLandingStartedAt = performance.now();
              if (Number.isFinite(holdEnd) && holdEnd < prog.duration - 0.1 && curDangleT < holdEnd) {
                animPlayer.seekCurrentTo?.(mappedLandingSec);
                dangleLandingSeeked = true;
                dangleRemainingMs = Math.max(400, (prog.duration - mappedLandingSec) * 1000);
              } else {
                dangleLandingSeeked = true;
                dangleRemainingMs = Math.max(0, (prog.duration - curDangleT) * 1000);
              }
            }
          } else {
            dangleRemainingMs = 0;
          }
        }
        sm.onDragEnd({ ...endRes, dangleRemainingMs });
      }
      const st = physics.getState();
      const rx = Math.round(st.x);
      const ry = Math.round(st.y);
      lastReportedPos = { x: rx, y: ry };
      api.reportPosition({ petId: inst.id, x: rx, y: ry });
    } else {
      if (physics.getState().mode === 'throw') {
        if (typeof physics.stopThrow === 'function') {
          physics.stopThrow();
        } else {
          const stNow = physics.getState();
          physics.setPosition(stNow.x, stNow.y);
        }
      }
      const clickX = Number.isFinite(e?.clientX) ? e.clientX : downClientX;
      const clickY = Number.isFinite(e?.clientY) ? e.clientY : downClientY;
      const zone = resolveTapZone(clickY);
      if (catchFired && !physics.getState().grounded) {
        // Mid-air catch without dragging: let Kotone softly descend back to desktop under gravity instead of floating!
        physics.launch(0, 0, { uncapped: true });
        return;
      }
      if (!catchFired && !e?.forced && isEdgePeeking()) {
        // VPet SideHide single-click pull-out UX: click peeking pet to smoothly step back onto desktop directly into reaction!
        lastClickAt = 0;
        clearFocusEdgeWalk({ rescueOffscreen: false });
        pendingWalkAfterEdgeExit = null;
        clearPendingSayAction({ clearDeferredThinking: true });
        clearEdgePeekNear();
        physics.exitEdgePeek?.({ pullToDesktop: true });
        const st = physics.getState();
        const cx = margins.l + st.size / 2;
        const cy = margins.t + st.size * 0.35;
        particles.spawn('sparkle', cx, cy, 5);
        const tapRes = sm.onTap(inst.skin?.pools?.clicks, { zone, sleepStartElapsedMs: getSleepStartElapsedMs() });
        handleTapReaction(tapRes, clickX, clickY);
        reportHitRegionsNow();
        return;
      }
      if (!catchFired && !e?.forced) {
        clearFocusEdgeWalk({ rescueOffscreen: true });
        pendingWalkAfterEdgeExit = null;
        clearPendingSayAction({ clearDeferredThinking: true });
        brakeVideoWalkIfActive({ withDust: true });
        const tapRes = sm.onTap(inst.skin?.pools?.clicks, { zone, sleepStartElapsedMs: getSleepStartElapsedMs() });
        handleTapReaction(tapRes, clickX, clickY);
      }
    }
  }

  hitbox.addEventListener('pointerup', finishPointer);
  hitbox.addEventListener('pointercancel', (e) => finishPointer({ pointerId: e.pointerId, forced: true }));
  hitbox.addEventListener('lostpointercapture', (e) => {
    if (!pointerDown || (e && e.pointerId !== undefined && e.pointerId !== pointerDown.id)) return;
    pointerDown.captureLost = true;
    const expectedMask = pointerDown.button === 1 ? 4 : 1;
    // On Windows WS_EX_NOACTIVATE (focusable: false) windows, Win32/Chromium can drop SetCapture
    // spontaneously (e.g. after lock/unlock, native Menu.popup, or long uptime) while button is still held.
    if (e && typeof e.buttons === 'number' && (e.buttons & expectedMask) !== 0) {
      try {
        hitbox.setPointerCapture(pointerDown.id);
        pointerDown.captureLost = false;
      } catch {
        // Fallback path will continue tracking via window pointermove & main cursor
      }
      return;
    }
    const abortDelay = (!pointerDown.moved && e && typeof e.buttons === 'number' && e.buttons === 0)
      ? 80
      : LOST_CAPTURE_IDLE_ABORT_MS;
    armLostCaptureWatchdog(pointerDown.id, abortDelay);
  });

  return inst;
}

function positionFloatingPanel(el, panelWidth) {
  if (!actor || el.hidden) return;
  const st = actor.physics.getState();
  const sz = st.size || BASE_PET_SIZE;
  const { winCssW, winCssH } = getWinCssDims(sz);
  const ph = el.offsetHeight || 150;
  const area = actor.physics.getCurrentArea();

  // Window's hull-CSS top-left origin
  const winOriginX = st.x - margins.l;
  const winOriginY = st.y - margins.t;

  // Intersection of local window and current monitor workArea (in window-local CSS coords)
  const minX = Math.max(8, area.x - winOriginX + 8);
  const maxX = Math.min(winCssW - panelWidth - 8, area.x + area.width - winOriginX - panelWidth - 8);
  const idealLeft = margins.l + sz / 2 - panelWidth / 2;
  const left = maxX >= minX ? Math.max(minX, Math.min(maxX, idealLeft)) : Math.max(8, Math.min(winCssW - panelWidth - 8, idealLeft));

  const minY = Math.max(8, area.y - winOriginY + 8);
  const maxY = Math.min(winCssH - ph - 8, area.y + area.height - winOriginY - ph - 8);
  const aboveTop = margins.t - ph - 12;
  const belowTop = margins.t + sz + 10;
  const top = aboveTop >= minY
    ? aboveTop
    : Math.max(8, Math.min(maxY >= minY ? maxY : winCssH - ph - 8, belowTop));

  el.style.left = `${Math.round(left)}px`;
  el.style.top = `${Math.round(top)}px`;
}

function reportHitRegionsNow() {
  if (!actor) return;
  lastHitReportAt = performance.now();
  const st = actor.physics.getState();
  const sz = st.size || BASE_PET_SIZE;
  const rects = [];

  if (sz > 0) {
    const edgePeekSide = actor.getEdgePeekSide?.(st) || null;
    const posture = edgePeekSide
      ? 'edge_peek'
      : actor.sm.getFlags().sleeping
        ? 'sleeping'
        : st.mode === 'drag'
          ? 'dangle'
          : 'standing';
    const petRect = computePetHitRect({
      margins,
      size: sz,
      posture,
      edgePeekSide,
      x: st.x,
      area: actor.physics.getCurrentArea(),
      alphaTest: Boolean(actor.animPlayer.isCurrentVideoActive?.() && !edgePeekSide)
    });
    if (petRect) rects.push(petRect);
  }
  if (actor.deferredBadge && !actor.deferredBadge.hidden) {
    const dRect = actor.deferredBadge.getBoundingClientRect();
    if (dRect.width > 0 && dRect.height > 0) {
      rects.push({ x: dRect.left, y: dRect.top, width: dRect.width, height: dRect.height, cornerRadius: 14 });
    }
  }
  if (
    !actor.bubble.hidden &&
    !actor.bubble.classList.contains('is-fading') &&
    !actor.bubble.classList.contains('is-popping')
  ) {
    const bRect = actor.bubble.getBoundingClientRect();
    if (bRect.width > 0 && bRect.height > 0) {
      rects.push({ x: bRect.left, y: bRect.top, width: bRect.width, height: bRect.height, cornerRadius: 16 });
    }
  }
  if (!els.quickChatHost.hidden) {
    const qRect = els.quickChatHost.getBoundingClientRect();
    if (qRect.width > 0 && qRect.height > 0) {
      rects.push({ x: qRect.left, y: qRect.top, width: qRect.width, height: qRect.height, cornerRadius: 15 });
    }
  }
  if (starRing.isOpen()) {
    const srRects = starRing.getInteractiveRects();
    for (const r of srRects) {
      if (r && r.width > 0 && r.height > 0) rects.push(r);
    }
  }

  currentHitRects = rects;
  const dragging = actor.isDragging();
  const busyUi = quickChat.isOpen() || starRing.isOpen();
  const edgePeekSide = actor.getEdgePeekSide?.(st) || null;
  const key = `${dragging ? 1 : 0}|${busyUi ? 1 : 0}|${edgePeekSide || ''}|` +
    rects.map((r) => `${Math.round(r.x)},${Math.round(r.y)},${Math.round(r.width)},${Math.round(r.height)}`).join('|');
  if (key !== lastReportedHitKey) {
    lastReportedHitKey = key;
    api.reportHitRegions({ petId, rects, dragging, busyUi, edgePeekSide });
  }
}

// Dual-channel click-through fast path (dsh-pet sprite/input.js parity):
// Electron forwards mousemove even while click-through is enabled, letting us flip interactivity in <1ms
// instead of waiting up to 60ms for the main-process fallback poll.
window.addEventListener('mousemove', (e) => {
  const now = performance.now();
  lastLocalCursor = { x: e.clientX, y: e.clientY, at: now };
  if (!actor || typeof api.setInteractive !== 'function') return;
  if (actor.isDragging()) {
    if (actor.isMiddleDragging?.()) {
      if (typeof e.buttons === 'number' && (e.buttons & 4) === 0) {
        if (actor.shouldAbortDragOnZeroButtons?.(now)) {
          actor.handleWindowPointerEnd(e);
        }
        return;
      }
    } else if (typeof e.buttons === 'number' && (e.buttons & 1) === 0) {
      if (actor.shouldAbortDragOnZeroButtons?.(now)) actor.handleWindowPointerEnd(e);
      return;
    }
    if (!lastSentInteractive || now - lastInteractiveTrueSentAt > INTERACTIVE_RESYNC_MS) {
      lastSentInteractive = true;
      lastInteractiveTrueSentAt = now;
      api.setInteractive({ petId, interactive: true, dragging: true });
    }
    actor.handleWindowDragFallbackMove(e);
    return;
  }
  const inHitRect = hitsInteractiveRegion(
    { x: e.clientX, y: e.clientY },
    { x: 0, y: 0 },
    currentHitRects,
    1
  );
  const hit = inHitRect && hitsInteractiveRegion(
    { x: e.clientX, y: e.clientY },
    { x: 0, y: 0 },
    currentHitRects,
    1,
    { sampleAlpha: (cx, cy) => actor.samplePetBodyAlpha?.(cx, cy) }
  );
  if (hit) {
    if (!lastSentInteractive || now - lastInteractiveTrueSentAt > INTERACTIVE_RESYNC_MS) {
      lastSentInteractive = true;
      lastInteractiveTrueSentAt = now;
      api.setInteractive({ petId, interactive: true, inHitRect: true });
    }
  } else if (lastSentInteractive || inHitRect) {
    lastSentInteractive = false;
    api.setInteractive({ petId, interactive: false, inHitRect });
  }
});

// Window-level pointer move/release & slingshot right-click cancel fallbacks
window.addEventListener('pointermove', (e) => {
  if (actor?.isDragging()) {
    actor.handleWindowPointerMove(e);
  }
});
window.addEventListener('pointerup', (e) => {
  actor?.handleWindowPointerEnd(e);
});
window.addEventListener('pointercancel', (e) => {
  actor?.handleWindowPointerEnd({ pointerId: e.pointerId, forced: true });
});
window.addEventListener('mouseup', (e) => {
  if (e.button === 0 || e.button === 1 || e.buttons === 0) {
    actor?.handleWindowPointerEnd({});
  }
});
window.addEventListener('pointerdown', (e) => {
  if (e.button === 2 && actor?.cancelSlingshotIfActive()) {
    e.preventDefault();
  }
});
window.addEventListener('contextmenu', (e) => {
  if (actor?.isDragging()) {
    e.preventDefault();
    actor.cancelSlingshotIfActive();
  }
});

// Prevent off-hitbox file drops from navigating away and killing the pet window!
window.addEventListener('dragover', (e) => {
  e.preventDefault();
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'none';
});
window.addEventListener('drop', (e) => {
  e.preventDefault();
  actor?.hitbox?.classList.remove('drop-active');
});
window.addEventListener('dragend', () => {
  actor?.hitbox?.classList.remove('drop-active');
});

// Deadlock failsafe: close floating overlays & drop focusable state on blur,
// without killing a freshly started drag triggered while dismissing Quick-Chat.
window.addEventListener('blur', () => {
  if (actor?.isDragging() && !actor?.isFreshDrag?.(400)) {
    actor.forceEndDrag();
  }
  actor?.hitbox?.classList.remove('drop-active');
  starRing.close({ immediate: true });
  if (!quickChat.isPickingFile()) {
    quickChat.close();
    setPetFocusable(false, { force: true });
  }
});

window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && actor?.cancelSlingshotIfActive()) {
    e.preventDefault();
    return;
  }
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.target && ['INPUT', 'TEXTAREA'].includes(e.target.tagName)) return;
  if (!hovered || !actor) return;
  lastUserActivityAt = performance.now();
  const k = e.key.toLowerCase();
  if (k === 't' || k === 'l') {
    e.preventDefault();
    if (actor.sm.getFlags().sleeping) {
      actor.sayQuote('sleep_mumble', { force: true, allowSleepVoice: true, volumeScale: 0.45, hasAnimation: true });
      return;
    }
    quickChat.toggle();
    positionFloatingPanel(els.quickChatHost, QUICK_CHAT_PANEL_WIDTH);
  } else if (k === 's' || k === 'z') {
    e.preventDefault();
    actor.clearPendingFocusEdgeSide?.();
    actor.clearPendingWalkAfterEdgeExit?.();
    actor.brakeVideoWalkIfActive?.({ withDust: false });
    const res = actor.sm.toggleSleep({ sleepStartElapsedMs: actor.getSleepStartElapsedMs?.() || 0 });
    actor.physics.stopWalk();
    if (res.sleeping) {
      actor.markSleepStartBegan?.();
      if (actor.isEdgePeeking?.()) {
        actor.clearEdgePeekNear?.();
        actor.physics.exitEdgePeek?.({ pullToDesktop: true });
      }
      quickChat.close();
      const bypassAutoQuiet = !isManualQuietActive();
      playSfx('sleep', { bypassQuiet: bypassAutoQuiet });
      actor.sayQuote('sleep', { force: true, bypassQuiet: bypassAutoQuiet, hasAnimation: true });
    } else if (res.kind !== 'sleep_cancel' && res.quoteKind !== null) {
      const bypassAutoQuiet = !isManualQuietActive();
      const said = actor.sayQuote('wake', { force: true, bypassQuiet: bypassAutoQuiet, hasAnimation: true });
      const quoteVoiceEnabled = Boolean(
        bypassAutoQuiet &&
        config?.voice?.enabled &&
        config?.voice?.quoteVoiceEnabled !== false &&
        typeof api.speakQuote === 'function'
      );
      if (!said?.spokeVoice && !quoteVoiceEnabled) {
        playSfx('wake', { bypassQuiet: bypassAutoQuiet });
      }
    }
  }
});

function videoSafeDurationMs(actionId, fallbackMs) {
  const spec = actor?.skin?.actions?.[actionId];
  if (spec?.mode === 'video') {
    // Video clips terminate naturally via `onended`; keep only a generous safety ceiling so 8-12s clips never cut mid-motion
    return Math.max(Number(fallbackMs) || 0, 18_000);
  }
  return Number.isFinite(fallbackMs) ? fallbackMs : undefined;
}

function handleCommand(cmd) {
  if (!cmd || !actor) return;
  if (cmd.petId && cmd.petId !== petId) return;

  switch (cmd.type) {
    case 'open-quick-chat': {
      if (actor.sm.getFlags().sleeping) {
        actor.sayQuote('sleep_mumble', { force: true, allowSleepVoice: true, volumeScale: 0.45, hasAnimation: true });
        return;
      }
      quickChat.open({ initialImageDataUrl: cmd.imageDataUrl || null });
      positionFloatingPanel(els.quickChatHost, QUICK_CHAT_PANEL_WIDTH);
      break;
    }
    case 'quiet-report': {
      if (actor.sm.getFlags().sleeping || quickChat.isOpen()) {
        break;
      }
      const reportText = cmd.text || '';
      const durationMs = Math.max(7000, Number(cmd.durationMs) || 8000);
      const vol = Number.isFinite(cmd.audioVolume)
        ? cmd.audioVolume
        : (Number.isFinite(config?.voice?.volume) ? config.voice.volume : 0.85);
      let shown = false;
      if (reportText) {
        const seqBefore = actor.getBubbleSeq?.() ?? 0;
        actor.showBubble(reportText, {
          durationMs,
          bubbleId: cmd.bubbleId || null,
          audioDataUrl: cmd.audioDataUrl || null,
          audioVolume: vol,
          voiceFailed: Boolean(cmd.voiceFailed),
          slot: 'notice',
          forceShow: true
        });
        shown = (actor.getBubbleSeq?.() ?? 0) !== seqBefore && !actor.bubble.hidden;
      }
      if (shown && cmd.reportId !== undefined && cmd.reportId !== null) {
        api.ackQuietReport?.(cmd.reportId);
      }
      break;
    }
    case 'quiet-deferred-badge': {
      const items = Array.isArray(cmd.items) ? cmd.items : [];
      const count = Number.isFinite(cmd.count) ? Math.max(0, cmd.count) : items.length;
      deferredDigest = {
        count,
        items,
        voiceText: cmd.voiceText || '',
        style: cmd.style || 'Warm'
      };
      actor.syncDeferredBadge?.();
      break;
    }
    case 'recovery-hint': {
      const hintText = cmd.text || '';
      if (hintText) {
        actor.showBubble(hintText, {
          durationMs: Math.max(1800, Number(cmd.durationMs) || 3200),
          slot: 'notice',
          forceShow: true
        });
      }
      break;
    }
    case 'action': {
      lastUserActivityAt = performance.now();
      actor.clearPendingFocusEdgeSide?.();
      if (cmd.action === 'walk') {
        if (actor.sm.getFlags().sleeping) {
          actor.sayQuote('sleep_mumble', { force: true, allowSleepVoice: true, volumeScale: 0.45, hasAnimation: true });
          return;
        }
        const mp = actor.skin?.pools?.moves?.default || {};
        const leadSec = Number.isFinite(mp.leadSec) ? mp.leadSec : DEFAULT_WALK_LEAD_SEC;
        const tailSec = Number.isFinite(mp.tailSec) ? mp.tailSec : DEFAULT_WALK_TAIL_SEC;
        const area = actor.physics.getCurrentArea();
        const st = actor.physics.getState();
        if (actor.isEdgePeeking?.()) {
          // Wait for 360ms edgeExitAnim hop-out before starting walk (prevents setPosition killing edgeExitAnim!)
          actor.clearEdgePeekNear?.();
          const exitRes = actor.physics.exitEdgePeek?.({ pullToDesktop: true });
          const startAfterX = Number.isFinite(exitRes?.targetX) ? exitRes.targetX : st.x;
          const dir = exitRes?.side === 'left' ? 1 : (exitRes?.side === 'right' ? -1 : ((startAfterX - area.x) > area.width * 0.5 ? -1 : 1));
          const targetX = Math.max(area.x + 12, Math.min(area.x + area.width - st.size - 12, startAfterX + dir * (150 + Math.random() * 140)));
          actor.setPendingWalkAfterEdgeExit?.({ action: 'walk', targetX, leadSec, tailSec });
          break;
        }
        const dir = (st.x - area.x) > area.width * 0.5 ? -1 : 1;
        const targetX = Math.max(area.x + 12, Math.min(area.x + area.width - st.size - 12, st.x + dir * (150 + Math.random() * 120)));
        actor.startVideoWalk({
          action: 'walk',
          targetX,
          leadSec,
          tailSec
        });
        break;
      }
      actor.clearPendingWalkAfterEdgeExit?.();
      actor.brakeVideoWalkIfActive?.({ withDust: true });
      actor.markNextTransition?.({ blendMode: 'kinetic', useInteractStart: true, targetAct: cmd.action });
      const res = actor.sm.triggerExternalAction({
        action: cmd.action,
        oneShot: cmd.oneShot,
        durationMs: videoSafeDurationMs(cmd.action, cmd.durationMs)
      });
      if (res?.refused === 'sleeping') {
        actor.sayQuote('sleep_mumble', { force: true, allowSleepVoice: true, volumeScale: 0.45, hasAnimation: true });
        return;
      }
      actor.triggerActionTheater?.(cmd.action, { isManual: true });
      if (cmd.action === 'idol_cheer' || cmd.action === 'wave_glowstick' || cmd.action === 'coin_sparkle') {
        playSfx('cheer');
      }
      break;
    }
    case 'toggle-sleep': {
      actor.clearPendingFocusEdgeSide?.();
      actor.clearPendingWalkAfterEdgeExit?.();
      actor.brakeVideoWalkIfActive?.({ withDust: false });
      const res = actor.sm.toggleSleep({ sleepStartElapsedMs: actor.getSleepStartElapsedMs?.() || 0 });
      actor.physics.stopWalk();
      if (res.sleeping) {
        actor.markSleepStartBegan?.();
        if (actor.isEdgePeeking?.()) {
          actor.clearEdgePeekNear?.();
          actor.physics.exitEdgePeek?.({ pullToDesktop: true });
        }
        quickChat.close();
        const bypassAutoQuiet = !isManualQuietActive();
        playSfx('sleep', { bypassQuiet: bypassAutoQuiet });
        actor.sayQuote('sleep', { force: true, bypassQuiet: bypassAutoQuiet, hasAnimation: true });
      } else if (res.kind !== 'sleep_cancel' && res.quoteKind !== null) {
        const bypassAutoQuiet = !isManualQuietActive();
        const said = actor.sayQuote('wake', { force: true, bypassQuiet: bypassAutoQuiet, hasAnimation: true });
        const quoteVoiceEnabled = Boolean(
          bypassAutoQuiet &&
          config?.voice?.enabled &&
          config?.voice?.quoteVoiceEnabled !== false &&
          typeof api.speakQuote === 'function'
        );
        if (!said?.spokeVoice && !quoteVoiceEnabled) {
          playSfx('wake', { bypassQuiet: bypassAutoQuiet });
        }
      }
      break;
    }
    case 'set-sleep': {
      const wantSleep = Boolean(cmd.sleeping);
      if (wantSleep) {
        actor.clearPendingFocusEdgeSide?.();
        actor.clearPendingWalkAfterEdgeExit?.();
        const changed = actor.sm.startSleep();
        if (!changed) break;
        actor.markSleepStartBegan?.();
        actor.brakeVideoWalkIfActive?.({ withDust: false });
        actor.physics.stopWalk();
        if (actor.isEdgePeeking?.()) {
          actor.clearEdgePeekNear?.();
          actor.physics.exitEdgePeek?.({ pullToDesktop: true });
        }
        quickChat.close();
        const bypassAutoQuiet = !isManualQuietActive();
        playSfx('sleep', { bypassQuiet: bypassAutoQuiet });
        actor.sayQuote('sleep', { force: true, bypassQuiet: bypassAutoQuiet, hasAnimation: true });
      } else {
        const changed = actor.sm.wakeUp({ sleepStartElapsedMs: actor.getSleepStartElapsedMs?.() || 0 });
        if (!changed) break;
        actor.stopVideoWalk();
        if (actor.sm.getFlags().waking) {
          actor.markNextTransition?.({ blendMode: 'live', targetAct: 'sleep_wake' });
          const bypassAutoQuiet = !isManualQuietActive();
          const said = actor.sayQuote('wake', { force: true, bypassQuiet: bypassAutoQuiet, hasAnimation: true });
          const quoteVoiceEnabled = Boolean(
            bypassAutoQuiet &&
            config?.voice?.enabled &&
            config?.voice?.quoteVoiceEnabled !== false &&
            typeof api.speakQuote === 'function'
          );
          if (!said?.spokeVoice && !quoteVoiceEnabled) {
            playSfx('wake', { bypassQuiet: bypassAutoQuiet });
          }
        } else {
          actor.markNextTransition?.({ blendMode: 'live', targetAct: 'idle' });
        }
      }
      break;
    }
    case 'thinking-start': {
      if (!actor.sm.getFlags().sleeping) {
        actor.sm.setThinking?.(true, Number(cmd.durationMs) || 30_000);
      }
      break;
    }
    case 'thinking-end': {
      actor.sm.clearThinking?.();
      if (!actor.bubble.hidden && actor.getBubbleSlot?.() === 'thinking') {
        actor.hideBubble();
      }
      break;
    }
    case 'throw':
      actor.clearPendingFocusEdgeSide?.();
      actor.clearPendingWalkAfterEdgeExit?.();
      actor.stopVideoWalk();
      if (actor.isEdgePeeking?.()) {
        actor.clearEdgePeekNear?.();
        actor.physics.exitEdgePeek?.({ pullToDesktop: false });
      }
      actor.physics.launch(cmd.vx ?? 600, cmd.vy ?? -800);
      break;
    case 'say': {
      if (actor.sm.getFlags().sleeping && !cmd.allowWhileSleeping) {
        actor.sm.clearThinking?.();
        break;
      }
      const smFlagsNow = actor.sm.getFlags();
      const isAutoWhisper = Boolean(cmd.isAutoWhisper);
      const deferAutoWhisperAction = Boolean(
        isAutoWhisper &&
        (
          actor.getVideoWalk() ||
          smFlagsNow.ambientAction ||
          smFlagsNow.oneShot ||
          actor.isDragging() ||
          actor.physics.getState().mode === 'throw'
        )
      );
      const actionDurMs = (cmd.action && !deferAutoWhisperAction)
        ? videoSafeDurationMs(cmd.action, cmd.durationMs || 6000)
        : 0;
      const shouldDeferAction = Boolean(
        cmd.action &&
        !deferAutoWhisperAction &&
        cmd.voicePending &&
        !cmd.audioDataUrl &&
        cmd.bubbleId
      );
      // Zero-gap thinking -> speaking handoff: when deferring cmd.action for TTS arrival, KEEP work_thinking running
      // until firePendingSayAction() clears thinking and launches the speaking action on the exact same frame!
      if (!shouldDeferAction) {
        actor.sm.clearThinking?.();
      }
      if (cmd.action && !deferAutoWhisperAction && !shouldDeferAction) {
        actor.brakeVideoWalkIfActive?.({ withDust: false });
        actor.markNextTransition?.({ blendMode: 'kinetic', useInteractStart: true, targetAct: cmd.action });
        const res = actor.sm.triggerExternalAction({
          action: cmd.action,
          oneShot: true,
          durationMs: actionDurMs
        });
        if (res?.ok === false || res?.refused === 'sleeping') {
          break;
        }
        actor.triggerActionTheater?.(cmd.action, { particlesOnly: true });
      }
      const vol = Number.isFinite(cmd.audioVolume)
        ? cmd.audioVolume
        : (Number.isFinite(config?.voice?.volume) ? config.voice.volume : 0.85);
      if (shouldDeferAction) {
        actor.deferSayAction?.({
          bubbleId: cmd.bubbleId,
          action: cmd.action,
          durationMs: actionDurMs,
          maxWaitMs: 1800
        });
      }
      actor.showBubble(cmd.text, {
        durationMs: cmd.durationMs || estimateReadingTimeMs(cmd.text),
        inner: cmd.inner || null,
        bubbleId: cmd.bubbleId || null,
        voicePending: Boolean(cmd.voicePending),
        audioDataUrl: cmd.audioDataUrl || null,
        audioVolume: vol,
        voiceFailed: Boolean(cmd.voiceFailed),
        actions: cmd.actions || null,
        style: cmd.style || null,
        kind: cmd.kind || (cmd.action || 'say'),
        hasAnimation: Boolean(cmd.action || cmd.hasAnimation || cmd.allowWhileSleeping || deferAutoWhisperAction),
        forceShow: Boolean(cmd.forceShow),
        slot: cmd.slot || 'whisper'
      });
      break;
    }
    case 'force-end-drag': {
      actor.forceEndDrag?.();
      break;
    }
    case 'set-position':
      actor.clearPendingFocusEdgeSide?.();
      actor.stopVideoWalk();
      if (actor.isEdgePeeking?.()) {
        actor.clearEdgePeekNear?.();
        actor.physics.exitEdgePeek?.({ pullToDesktop: false });
      }
      actor.physics.setPosition(cmd.x, cmd.y);
      break;
    default:
      break;
  }
}

function drawSlingshotBand(st) {
  if (!slingshot?.active || !actor) return;
  const sz = st.size || BASE_PET_SIZE;
  const winOriginX = st.x - margins.l;
  const winOriginY = st.y - margins.t;
  const curX = margins.l + sz / 2;
  const curY = margins.t + sz / 2;
  const anchorX = slingshot.anchorX - winOriginX;
  const anchorY = slingshot.anchorY - winOriginY;
  const dx = anchorX - curX;
  const dy = anchorY - curY;
  const pull = Math.hypot(dx, dy);
  if (pull < 14) return;

  particles.markDirty?.();
  const maxPull = Math.min(margins.l, 175);
  const tension = Math.max(0, Math.min(1, pull / Math.max(40, maxPull)));
  const tensionBucket = Math.min(5, Math.floor(tension * 5.2));
  if (tensionBucket > lastSlingTensionBucket && tensionBucket >= 1) {
    lastSlingTensionBucket = tensionBucket;
    playSfx('sling_pull', { tension, throttleMs: 120 });
  } else if (tensionBucket < lastSlingTensionBucket) {
    lastSlingTensionBucket = tensionBucket;
  }

  const bandColor = tension >= 0.78
    ? 'rgba(255, 94, 138, 0.92)'
    : tension >= 0.45
      ? 'rgba(255, 155, 74, 0.9)'
      : 'rgba(249, 200, 98, 0.88)';
  const jitter = tension > 0.75 ? (Math.random() - 0.5) * 3.0 : 0;
  const jitterY = tension > 0.75 ? (Math.random() - 0.5) * 3.0 : 0;

  fxCtx.save();
  fxCtx.strokeStyle = bandColor;
  fxCtx.lineWidth = 3.2 + tension * 1.4;
  fxCtx.lineCap = 'round';
  fxCtx.setLineDash([7, 5]);
  fxCtx.beginPath();
  fxCtx.moveTo(curX + jitter, curY + jitterY);
  fxCtx.lineTo(anchorX, anchorY);
  fxCtx.stroke();

  // Parabolic gravity launch trajectory preview (10 fading dots clipped to canvas)
  const v = slingshotVelocity(-dx, -dy, sz, config?.physics?.throwPower ?? 1.0, SLINGSHOT_MAX_SPEED);
  const g = Number.isFinite(config?.physics?.gravity) ? config.physics.gravity : 1400;
  const cw = els.fxCanvas.width || 1200;
  const ch = els.fxCanvas.height || 1200;
  fxCtx.setLineDash([]);
  for (let i = 1; i <= 10; i++) {
    const t = i * 0.042;
    const px = anchorX + v.vx * t;
    const py = anchorY + v.vy * t + 0.5 * g * t * t;
    if (px < 6 || px > cw - 6 || py < 6 || py > ch - 6) break;
    const alpha = Math.max(0.14, 0.92 - i * 0.08);
    const radius = Math.max(2.2, 5.2 - i * 0.28);
    fxCtx.fillStyle = tension >= 0.78
      ? `rgba(255, 114, 152, ${alpha.toFixed(2)})`
      : `rgba(136, 235, 220, ${alpha.toFixed(2)})`;
    fxCtx.beginPath();
    fxCtx.arc(px, py, radius, 0, Math.PI * 2);
    fxCtx.fill();
  }

  // Anchor ring
  fxCtx.strokeStyle = bandColor;
  fxCtx.lineWidth = 2.2;
  fxCtx.beginPath();
  fxCtx.arc(anchorX, anchorY, 6, 0, Math.PI * 2);
  fxCtx.stroke();
  fxCtx.restore();
}

async function boot() {
  const data = await api.getBootstrap(petId);
  config = data.config;
  casualSkin = data.skin || null;
  desktop = data.desktop || desktop;

  const myPetCfg = data.petConfig || (config.pets || []).find((p) => p.id === petId) || config.pets?.[0] || {
    id: petId,
    name: '藤田ことね',
    skin: 'casual',
    size: BASE_PET_SIZE
  };

  actor = createPetActor(myPetCfg, data.initialPosition);
  applyFontAndTheme();
  sfx.configure(config);
  sfx.setCustomSfx(actor.skin?.customSfx);

  api.onCommand(handleCommand);

  api.onCursor((pt) => {
    if (pt?.dragging && actor?.isDragging()) {
      actor.handleMainDragCursor(pt);
    }
  });

  api.onPointerLeft(() => {
    hovered = false;
    lastSentInteractive = false;
    lastInteractiveTrueSentAt = 0;
    if (typeof api.onEdgeProximity !== 'function' || !actor?.isEdgePeekHover?.()) {
      actor?.clearEdgePeekNear?.();
    }
    actor?.hideTip();
    starRing.onPointerLeft?.();
  });

  api.onEdgeProximity?.(({ near } = {}) => {
    if (!actor) return;
    if (actor.isEdgePeeking()) {
      actor.setEdgePeekProximity?.(Boolean(near), { allowGreet: true });
    } else {
      actor.clearEdgePeekNear?.();
    }
  });

  api.onConfigUpdate((nextCfg) => {
    config = nextCfg;
    applyFontAndTheme();
    sfx.configure(config);
    actor?.syncVoiceVolume?.(config?.voice);
    const mine = (config.pets || []).find((p) => p.id === petId) || config.pets?.[0];
    if (mine && actor) {
      actor.updateConfig(mine);
    }
    if (!config.showBubbles) {
      actor?.hideBubble({ immediate: true });
    }
  });

  const subscribeBubbleAudio = api.onBubbleAudio || window.petApi?.onBubbleAudio;
  subscribeBubbleAudio?.((payload) => {
    if (!payload) return;
    if (payload.petId && payload.petId !== petId) return;
    actor?.onBubbleAudio(payload);
  });

  api.onAudioStop?.((payload = {}) => {
    if (payload?.exceptChannelId !== AUDIO_CHANNEL_ID) {
      actor?.interruptActiveAudio?.();
    }
  });

  function applyPresenceAndQuiet(nextQuiet, explicitMode = null) {
    const wasQuiet = isQuietActive();
    const wasFocus = isFocusActive();
    if (nextQuiet && typeof nextQuiet === 'object') {
      quietState = { ...quietState, ...nextQuiet };
    }
    const resolvedMode = explicitMode || nextQuiet?.presenceMode || (quietState.active ? 'quiet' : (presenceMode === 'quiet' ? 'active' : presenceMode));
    if (['active', 'focus', 'quiet'].includes(resolvedMode)) {
      presenceMode = resolvedMode;
    }
    const nowQuiet = isQuietActive();
    const nowFocus = isFocusActive();

    if (Number.isFinite(nextQuiet?.deferredCount)) {
      if (nextQuiet.deferredCount === 0) {
        deferredDigest = { count: 0, items: [], voiceText: '', style: 'Warm' };
      } else if (nextQuiet.deferredCount > deferredDigest.count) {
        deferredDigest = { ...deferredDigest, count: nextQuiet.deferredCount };
      }
    }

    actor?.updateStatusBadge?.();
    syncStarRingState();

    if (nowQuiet && !wasQuiet) {
      actor?.interruptActiveAudio?.();
      if (actor && !actor.bubble.hidden && actor.getBubbleSlot?.() !== 'notice') {
        actor.hideBubble();
      }
    }

    if (nowFocus && !wasFocus && actor && !actor.isEdgePeeking?.() && !actor.sm.getFlags().sleeping && !actor.cfg.fixedEnabled) {
      const st = actor.physics.getState();
      if (st.mode === 'idle' || st.mode === 'walk') {
        // Multi-monitor outer-edge targeting + walk-into-bezel -> hidden beat -> pop-out peek choreography
        actor.startFocusWalkIntoEdge?.();
      }
    } else if (!nowFocus && wasFocus) {
      const hadFocusWalk = Boolean(actor?.getPendingFocusEdgeSide?.() || actor?.isFocusEdgeHiding?.());
      actor?.clearPendingFocusEdgeSide?.({ rescueOffscreen: true });
      if (hadFocusWalk) {
        actor?.stopVideoWalk?.();
      }
      if (focusTuckedEdge) {
        focusTuckedEdge = false;
        if (actor?.isEdgePeeking?.()) {
          actor.clearEdgePeekNear?.();
          actor.physics.exitEdgePeek?.({ pullToDesktop: true });
          reportHitRegionsNow();
        }
      }
    }

    actor?.syncDeferredBadge?.();
  }

  api.onQuietState?.((state) => {
    applyPresenceAndQuiet(state);
  });

  api.onPresenceMode?.((payload) => {
    const mode = typeof payload === 'string' ? payload : (payload?.mode || payload?.presenceMode || null);
    const nextQuiet = payload && typeof payload === 'object' ? (payload.quietState || payload) : null;
    applyPresenceAndQuiet(nextQuiet, mode);
  });

  if (Array.isArray(data.deferred) && data.deferred.length > 0) {
    deferredDigest = {
      count: data.deferred.length,
      items: data.deferred,
      voiceText: quotesMod.STATIC_SYSTEM_VOICES?.quiet_report?.ja || '',
      style: 'Warm'
    };
  }
  if (data.quietState) {
    applyPresenceAndQuiet(data.quietState);
  } else {
    api.getQuietState?.().then((initialQuiet) => {
      if (initialQuiet) applyPresenceAndQuiet(initialQuiet);
    }).catch(() => {});
  }

  api.onDesktopGeometry((geo) => {
    if (!geo) return;
    starRing.close({ immediate: true });
    const prevHull = desktop?.hull;
    const prevScale = desktop?.scale || 1;
    const nextScale = geo.scale || 1;
    desktop = geo;
    lastSentBoundsKey = '';
    lastSentFlightKey = '';
    if (actor) {
      if (actor.getPendingFocusEdgeSide?.() || actor.isFocusEdgeHiding?.()) {
        actor.clearPendingFocusEdgeSide?.({ rescueOffscreen: true });
        actor.stopVideoWalk?.();
      }
      const st = actor.physics.getState();
      actor.physics.setDesktopGeometry({
        areas: geo.areas,
        panels: geo.panels,
        confineToScreen: Boolean(config?.confineToScreen)
      });
      // Rebase hull-relative coords on monitor hotplug & rescale on DPI change (never clobber active edge_peek!)
      if (st.mode !== 'drag' && st.mode !== 'throw' && st.mode !== 'edge_peek') {
        let nx = st.x;
        let ny = st.y;
        let dirty = false;
        if (Math.abs(prevScale - nextScale) > 0.001) {
          const ratio = prevScale / nextScale;
          nx *= ratio;
          ny *= ratio;
          dirty = true;
        }
        if (prevHull && geo.hull && (prevHull.x !== geo.hull.x || prevHull.y !== geo.hull.y)) {
          nx += (prevHull.x - geo.hull.x);
          ny += (prevHull.y - geo.hull.y);
          dirty = true;
        }
        if (dirty) {
          actor.physics.setPosition(nx, ny, { clampToScreen: true });
        }
      }
    }
  });

  const teardownRenderer = () => {
    try { actor?.clearPendingFocusEdgeSide?.({ rescueOffscreen: false }); } catch {}
    try { actor?.stopActiveAudio?.(); } catch {}
    try { actor?.animPlayer?.destroy?.(); } catch {}
    try { sfx.dispose?.(); } catch {}
  };
  window.addEventListener('pagehide', teardownRenderer, { once: true });
  window.addEventListener('beforeunload', teardownRenderer, { once: true });

  if (petId === 'main') {
    setTimeout(() => {
      if (!actor || isManualQuietActive() || actor.sm.getFlags().sleeping) return;
      const welcome = quotesMod.pickWelcomeQuote?.({
        date: new Date(),
        userBirthday: config?.ai?.userBirthday,
        language: config?.language || 'zh'
      });
      if (welcome?.text) {
        const isBirthday = welcome.special === 'kotone_birthday' || welcome.special === 'user_birthday';
        if (isBirthday) {
          actor.sm.triggerExternalAction({
            action: 'idol_wink_kiss',
            oneShot: true,
            durationMs: videoSafeDurationMs('idol_wink_kiss', 8000)
          });
        }
        actor.sayPair(welcome, {
          kind: welcome.special || 'welcome',
          force: true,
          bypassQuiet: true,
          hasAnimation: isBirthday,
          durationMs: Math.max(4800, estimateReadingTimeMs(welcome.text))
        });
        if (isBirthday) {
          const st = actor.physics.getState();
          const cx = margins.l + st.size / 2;
          const cy = margins.t + st.size * 0.28;
          particles.spawn('cake', cx, cy, 6);
          particles.spawn('heart', cx, cy, 5);
          particles.spawn('sparkle', cx, cy, 8);
          playSfx('cheer', { bypassQuiet: true });
        }
      } else {
        actor.sayQuote('welcome', { force: true, bypassQuiet: true, durationMs: 4800 });
      }
    }, 450);
  }

  let lastFrame = performance.now();
  let lastRenderAt = 0;
  let rafId = null;
  let powerPaused = false;
  let lastOneShotToken = null;
  let lastAutonomousAct = 'idle';
  let lastPlaybackRate = 1.0;
  let smoothedPlaybackRate = 1.0;
  let idleCycleRate = 1.0;
  let lastIdleBeatEpoch = -1;
  let voiceSyncedClipKey = '';
  let lastRateAction = 'idle';
  let breathPhase = 0;
  let smoothedBreathAmp = 0;
  let gazeTiltDeg = 0;
  let gazeShiftX = 0;
  let lastShadowKey = '';
  let prevPhysicsMode = 'idle';
  let activeBeatKey = '';
  let firedBeatIndices = new Set();
  let lastBeatMediaTime = -1;

  function stepActionBeats(actionId, szNow) {
    if (!actionId || !actor) return;
    const spec = actor.skin?.actions?.[actionId];
    const beats = spec?.beats;
    if (!Array.isArray(beats) || beats.length === 0) {
      activeBeatKey = '';
      firedBeatIndices.clear();
      lastBeatMediaTime = -1;
      return;
    }
    const key = `${actionId}|${actor.getBeatClipEpoch?.() ?? 0}`;
    if (key !== activeBeatKey) {
      activeBeatKey = key;
      firedBeatIndices.clear();
      lastBeatMediaTime = -1;
    }
    const t = actor.animPlayer.getPresentedMediaTime?.(actionId) ?? actor.animPlayer.getVideoProgress?.(actionId)?.currentTime;
    if (!Number.isFinite(t)) return;
    if (lastBeatMediaTime >= 0 && t + 0.35 < lastBeatMediaTime) {
      firedBeatIndices.clear();
    }
    lastBeatMediaTime = t;
    for (let i = 0; i < beats.length; i++) {
      if (firedBeatIndices.has(i)) continue;
      const beat = beats[i];
      if (!beat || !Number.isFinite(beat.t) || t < beat.t) continue;
      firedBeatIndices.add(i);
      const ax = Array.isArray(beat.anchor) && Number.isFinite(beat.anchor[0]) ? beat.anchor[0] : 0.5;
      const ay = Array.isArray(beat.anchor) && Number.isFinite(beat.anchor[1]) ? beat.anchor[1] : 0.34;
      const bx = margins.l + szNow * ax;
      const by = margins.t + szNow * ay;
      if (beat.fx) {
        const beatOpts = {};
        for (const optKey of ['durationMs', 'spread', 'scale', 'color', 'dir', 'stars', 'radius', 'maxRadius', 'orbitRx', 'orbitRy', 'orbitSpeed']) {
          if (beat[optKey] !== undefined) beatOpts[optKey] = beat[optKey];
        }
        particles.spawn(beat.fx, bx, by, beat.count, beatOpts);
      }
      if (Number.isFinite(beat.squash) && beat.squash > 0) {
        actor.physics.triggerSquash(beat.squash, 190);
      }
      if (typeof beat.sfx === 'string' && beat.sfx) {
        playSfx(beat.sfx, { volumeScale: 0.65 });
      }
    }
  }

  function easeWalkLinearCore(t, edge = 0.08, { easeIn = true, easeOut = true } = {}) {
    const u = Math.max(0, Math.min(1, t));
    if (!easeIn && !easeOut) return u;
    if (easeIn && !easeOut) {
      const v = 1 / (1 - 0.5 * edge);
      if (u < edge) return 0.5 * v * (u * u) / edge;
      return 0.5 * v * edge + v * (u - edge);
    }
    if (!easeIn && easeOut) {
      const v = 1 / (1 - 0.5 * edge);
      if (u <= 1 - edge) return v * u;
      const rem = 1 - u;
      return 1 - 0.5 * v * (rem * rem) / edge;
    }
    const v = 1 / (1 - edge);
    if (u < edge) return 0.5 * v * (u * u) / edge;
    if (u <= 1 - edge) return 0.5 * v * edge + v * (u - edge);
    const rem = 1 - u;
    return 1 - 0.5 * v * (rem * rem) / edge;
  }

  function startFrameLoop() {
    if (powerPaused || rafId !== null) return;
    lastFrame = performance.now();
    rafId = requestAnimationFrame(frame);
  }

  function stopFrameLoop() {
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
  }

  const subscribePowerPause = api.onPowerPause || window.petApi?.onPowerPause;
  subscribePowerPause?.(({ paused } = {}) => {
    const next = Boolean(paused);
    if (next === powerPaused) return;
    powerPaused = next;
    if (powerPaused) {
      stopFrameLoop();
      starRing.close({ immediate: true });
      actor?.forceEndDrag();
      actor?.animPlayer?.pause?.();
    } else {
      actor?.animPlayer?.resume?.();
      startFrameLoop();
    }
  });

  function frame(now) {
    rafId = null;
    if (powerPaused) return;

    if (!actor) {
      rafId = requestAnimationFrame(frame);
      return;
    }

    // Calm idle throttle (30fps) — ALWAYS exempt near transitions, active squash, non-idle clips, and edge exit!
    const quickSt = actor.physics.getState();
    const curPlayedActQuick = actor.animPlayer.getCurrentAction();
    const isCalmIdle =
      curPlayedActQuick === 'idle' &&
      !actor.animPlayer.isNearTransition?.() &&
      !actor.isDragging() &&
      !slingshot?.active &&
      !starRing.isOpen() &&
      !actor.getVideoWalk() &&
      !actor.getPendingWalkAfterEdgeExit?.() &&
      !actor.getPendingFocusEdgeSide?.() &&
      !actor.isFocusEdgeHiding?.() &&
      quickSt.mode === 'idle' &&
      !quickSt.edgeExitSide &&
      !quickSt.edgePeekPoppingOut &&
      !hovered &&
      particles.getActiveCount() === 0 &&
      !actor.isVoicePlaying() &&
      Math.abs((quickSt.scaleY ?? 1) - 1) < 0.002 &&
      Math.abs(quickSt.tiltDeg || 0) < 0.05 &&
      Math.abs(quickSt.hopY || 0) < 0.05 &&
      Math.abs(gazeTiltDeg) < 0.05 &&
      Math.abs(actor.getTapNudgeTiltDeg?.() || 0) < 0.05 &&
      (now - lastLocalCursor.at > 2200);
    if (isCalmIdle && now - lastRenderAt < IDLE_THROTTLE_MS) {
      rafId = requestAnimationFrame(frame);
      return;
    }
    lastRenderAt = now;

    const dt = Math.min(0.05, Math.max(0.001, (now - lastFrame) / 1000));
    lastFrame = now;

    // 1. Step video-timeline-synced walking (presentedMediaTime + linear-core stride + Focus walk-into-bezel chaining) + physics
    let vw = actor.getVideoWalk();
    if (vw) {
      const presentedSec = actor.animPlayer.getPresentedMediaTime?.(vw.action);
      const details = actor.animPlayer.getVideoProgress?.(vw.action);
      const rawProg = typeof actor.animPlayer.getVideoProgressFor === 'function'
        ? actor.animPlayer.getVideoProgressFor(vw.action)
        : (actor.animPlayer.getCurrentAction() === vw.action ? details : null);
      let frac = null;
      if (rawProg !== null && rawProg !== undefined) {
        if (details && Number.isFinite(details.duration) && details.duration > 0) {
          const liveTime = Number.isFinite(details.currentTime)
            ? details.currentTime
            : (typeof rawProg === 'number' ? rawProg * details.duration : 0);
          // Guard against stale presentedMediaTime immediately after a chained-leg seek back to leadSec!
          const usePresented = Number.isFinite(presentedSec) && !details.seeking && Math.abs(presentedSec - liveTime) <= 0.35;
          const curTime = usePresented
            ? Math.max(presentedSec, Math.min(presentedSec + 0.045, liveTime))
            : liveTime;
          // Only cut legacy mirrored `walk` early at 4.45s so hairpins never appear mirrored;
          // dedicated unmirrored `walk_left.webm` plays all the way to its canonical 5.21s standing finish!
          if (!vw.enteringEdge && !vw.chainFocusWalk && vw.action === 'walk' && vw.targetX < vw.startX && curTime >= 4.45) {
            actor.physics.setPosition(vw.targetX, actor.physics.getState().y, { vx: 0, vy: 0 });
            actor.stopVideoWalk();
            actor.sm.onClipEnded(vw.action);
            frac = null;
          } else if (details.seeking && vw.startSec > 0 && Math.abs(liveTime - vw.startSec) > 0.35) {
            frac = 0;
          } else {
            const travelWin = Math.max(0.2, details.duration - vw.leadSec - vw.tailSec);
            if (curTime <= vw.leadSec) frac = 0;
            else if (curTime >= details.duration - vw.tailSec) frac = 1;
            else frac = (curTime - vw.leadSec) / travelWin;
          }
        } else if (typeof rawProg === 'number' && Number.isFinite(rawProg)) {
          frac = Math.max(0, Math.min(1, rawProg));
        }
      } else if (!actor.animPlayer.isCurrentVideoActive() && actor.animPlayer.getCurrentAction() === vw.action) {
        // Degraded static PNG / procedural fallback: travel smoothly over duration instead of freezing and teleporting
        const dur = Math.max(800, Number(vw.durationMs) || 5210);
        const elapsed = Math.max(0, now - (vw.startedAt || now));
        frac = Math.max(0, Math.min(1, elapsed / dur));
      }
      if (frac !== null) {
        if (vw.chainFocusWalk && !vw.preParkedChain && frac >= 0.45) {
          vw.preParkedChain = true;
          actor.animPlayer.preParkHotAction?.(vw.action, vw.leadSec);
        }
        const eased = easeWalkLinearCore(frac, 0.08, {
          easeIn: vw.easeIn !== false,
          easeOut: vw.easeOut !== false
        });
        const curSt = actor.physics.getState();
        const startY = Number.isFinite(vw.startY) ? vw.startY : curSt.y;
        const targetY = Number.isFinite(vw.targetY) ? vw.targetY : startY;
        const nextX = vw.startX + (vw.targetX - vw.startX) * eased;
        const nextY = startY + (targetY - startY) * eased;
        const walkVx = (nextX - curSt.x) / dt;
        const walkVy = (nextY - curSt.y) / dt;
        actor.physics.setPosition(nextX, nextY, { clampToScreen: !vw.allowOffscreen, vx: walkVx, vy: walkVy });
        if (frac >= 1 && (vw.enteringEdge || vw.chainFocusWalk)) {
          actor.completeFocusEdgeWalkLeg?.();
          vw = actor.getVideoWalk();
        }
      }
    }

    const p = actor.physics.step(dt);
    const sz = actor.physics.getState().size;
    const flightSpeed = Math.hypot(p.vx, p.vy);

    // Start deferred walk once 360ms edgeExitAnim hop-out finishes cleanly
    const pendingWalk = actor.getPendingWalkAfterEdgeExit?.();
    if (pendingWalk && !p.edgeExitSide && !p.edgePeekSide && p.mode === 'idle') {
      actor.clearPendingWalkAfterEdgeExit?.();
      actor.startVideoWalk(pendingWalk);
    }

    if (p.mode === 'drag') {
      const sustained = actor.sm.onDragSustained?.();
      if (sustained?.triggered && sustained.quoteKind) {
        actor.sayQuote(sustained.quoteKind, { force: true, bypassQuiet: !isManualQuietActive(), hasAnimation: true });
      }
    }

    if (p.events.impactSpeed > 260) {
      const intensity = Math.max(0, Math.min(1, (p.events.impactSpeed - 260) / 1340));
      if (now - lastBounceSfxAt > 90) {
        lastBounceSfxAt = now;
        playSfx('bounce', { intensity });
      }
      const dizzy = actor.sm.onImpact(
        p.events.impactSpeed,
        actor.skin?.pools?.impacts,
        {
          enabled: config?.physics?.impactAnimEnabled !== false,
          airborne: p.mode === 'throw'
        }
      );
      if (dizzy?.deferred) {
        // Airborne high-energy wall/ceiling impact: emit sparks & keep flying dangle until settled on desktop!
        particles.spawn('sparkle', margins.l + sz / 2, margins.t + sz * 0.42, 6);
      } else if (dizzy) {
        actor.markNextTransition?.({ blendMode: 'kinetic', useInteractStart: true, targetAct: dizzy.action });
        const hasDizzyBeats = Boolean(actor.skin?.actions?.[dizzy.action]?.beats?.length);
        if (!hasDizzyBeats) {
          particles.spawn('dizzy_star', margins.l + sz / 2, margins.t + sz * 0.16, 4, { durationMs: 3200 });
        }
        particles.spawn('sparkle', margins.l + sz / 2, margins.t + 40, 5);
        if (dizzy.quoteKind) {
          actor.sayQuote(dizzy.quoteKind, { force: true, bypassQuiet: !isManualQuietActive(), hasAnimation: true });
        }
      }
    }

    // 2. Resolve state machine & apply transforms
    const isVideoWalking = Boolean(actor.getVideoWalk());
    const curPlayedAct = actor.animPlayer.getCurrentAction();
    const hasIdleVideo = Boolean(actor.skin?.actions?.idle?.mode === 'video');

    const edgePeekSide = actor.getEdgePeekSide(p);
    if (!edgePeekSide) {
      if (actor.isEdgePeekHover?.() || actor.getEffectiveEdgePeekHover?.()) {
        actor.clearEdgePeekNear?.();
      }
    } else if (!actor.isEdgePeekHover?.() && actor.getEffectiveEdgePeekHover?.()) {
      // Phase-gated hover exit: keep leaned-out pose until retract tilt drops < 5 deg before switching to edge_cling_open!
      if (Math.abs(p.tiltDeg || 0) < 5) {
        actor.setEffectiveEdgePeekHover?.(false);
      }
    }
    const edgePeekHover = Boolean(edgePeekSide && actor.getEffectiveEdgePeekHover?.());
    const resolved = actor.sm.resolve({
      walking: isVideoWalking || p.mode === 'walk',
      activeMoveAction: actor.getVideoWalk()?.action || null,
      thrown: p.mode === 'throw',
      flightSpeed,
      nearEdge: p.edge,
      edgePeekSide,
      edgePeekHover,
      speaking: actor.isVoicePlaying(),
      speakingStyle: actor.getActiveBubbleStyle?.() || null,
      suppressSpeakingGesture: Boolean(actor.getActiveBubbleHasAnim?.()),
      enableWander: Boolean(config?.enableWander) && !isQuietActive() && !isFocusActive(),
      fixedEnabled: Boolean(actor.cfg.fixedEnabled),
      facing: p.facing,
      mirrored: lastAppliedFlipX < 0,
      actions: actor.skin?.actions,
      pools: actor.skin?.pools,
      weights: actor.effectiveAnimationWeights?.(),
      context: actor.buildScheduleContext?.(),
      hasIdleVideo
    });

    if (resolved.flushedImpact) {
      const fi = resolved.flushedImpact;
      actor.markNextTransition?.({ blendMode: 'kinetic', useInteractStart: true, targetAct: fi.action });
      const hasDizzyBeats = Boolean(actor.skin?.actions?.[fi.action]?.beats?.length);
      if (!hasDizzyBeats) {
        particles.spawn('dizzy_star', margins.l + sz / 2, margins.t + sz * 0.16, 4, { durationMs: 3200 });
      }
      particles.spawn('brake_dust', margins.l + sz / 2, margins.t + sz * 0.90, 3, { scale: 0.95 });
      if (fi.quoteKind) {
        actor.sayQuote(fi.quoteKind, { force: true, bypassQuiet: !isManualQuietActive(), hasAnimation: true });
      }
    } else if (prevPhysicsMode === 'throw' && p.mode === 'idle') {
      // Gentle throw touchdown without dizzy impact: tactile foot dust + kinetic handoff into standing idle
      actor.markNextTransition?.({ blendMode: 'kinetic', targetAct: 'idle' });
      particles.spawn('brake_dust', margins.l + sz / 2, margins.t + sz * 0.90, 3, { scale: 0.9 });
    }
    prevPhysicsMode = p.mode;

    const prevActiveVidAct = actor.animPlayer.getActiveVideoAction?.();
    if (resolved.shouldFlip) {
      actor.physics.flipFacing();
      if (prevActiveVidAct === 'turn') {
        actor.setHoldTurnFlip(true);
      }
    }
    // Re-read live facing AFTER flipFacing() so turn->idle NEVER uses stale pre-flip p.facing!
    const curFacing = actor.physics.getState().facing;

    if (resolved.shouldStartWander) {
      actor.startWanderFromResolved(resolved);
    }

    if (resolved.sleeping) {
      actor.stepLastSleepZzz(now);
    }

    const nextOneShotToken = resolved.oneShotToken ?? null;
    const oneShotChanged = nextOneShotToken !== null && nextOneShotToken !== lastOneShotToken;
    lastOneShotToken = nextOneShotToken;

    const focusHideAct = actor.getFocusEdgeHideAction?.();
    const targetAct = actor.getVideoWalk()?.action || focusHideAct || resolved.action;
    if (targetAct !== lastAutonomousAct) {
      if (
        !resolved.sleeping &&
        p.mode === 'idle' &&
        nextOneShotToken === null &&
        DAILY_MICRO_THEATER_ACTIONS.has(targetAct)
      ) {
        actor.triggerActionTheater?.(targetAct, { isManual: false });
      }
      lastAutonomousAct = targetAct;
    }

    const fromTurn = (curPlayedAct === 'turn' || prevActiveVidAct === 'turn') && targetAct !== 'turn';
    const dangleSpec = actor.skin?.actions?.dangle;
    const targetSpec = actor.skin?.actions?.[targetAct] || null;
    const inAirDangle = targetAct === 'dangle' && (p.mode === 'drag' || p.mode === 'throw');
    const shouldContinueCurrent = Boolean(resolved.continueCurrent) || (targetAct === 'dangle' && curPlayedAct === 'dangle');
    const targetFlipX = actor.resolveVisualFlipX({ targetAct, edgePeekSide, pivotSide: edgePeekSide || p.edgeExitSide || null }, curFacing);
    const isSwitchingAct = targetAct !== curPlayedAct || (oneShotChanged && !shouldContinueCurrent);
    const transitionMeta = isSwitchingAct ? actor.consumeNextTransition?.(targetAct) : null;
    const isCrossFlip = targetFlipX !== lastAppliedFlipX;
    const blendMode = transitionMeta?.blendMode || resolveSeamBlendMode(curPlayedAct, targetAct, {
      isInterrupt: Boolean(oneShotChanged && !shouldContinueCurrent),
      isCrossFlip,
      spec: targetSpec
    });
    let resolvedStartSec;
    if (targetAct === 'dangle' && !shouldContinueCurrent) {
      resolvedStartSec = dangleSpec?.startSec;
    } else if (targetAct === 'walk' && curFacing < 0 && curPlayedAct !== 'walk') {
      resolvedStartSec = 0.25;
    } else if (
      isSwitchingAct &&
      (transitionMeta?.useInteractStart || oneShotChanged) &&
      Number.isFinite(targetSpec?.interactStartSec) &&
      targetSpec.interactStartSec > 0
    ) {
      resolvedStartSec = targetSpec.interactStartSec;
    }

    actor.animPlayer.setAction(targetAct, {
      forceLoop: actor.resolveExplicitForceLoop(targetAct, resolved.forceLoop),
      forceRestart: shouldContinueCurrent ? false : oneShotChanged,
      fastReveal: inAirDangle,
      instantReveal: fromTurn || blendMode === 'cut' || blendMode === 'kinetic',
      blendMode,
      flipX: targetFlipX,
      notifyReady: actor.getHoldTurnFlip(),
      startSec: resolvedStartSec,
      holdLoop: targetAct === 'dangle'
        ? (inAirDangle ? (dangleSpec?.holdLoop || null) : null)
        : (targetSpec?.holdLoop || null)
    });
    actor.animPlayer.tickHoldLoop();

    // Hot-interrupt slot pre-parking:
    //   - Calm idle pre-parks dangle@startSec (0ms pickup!)
    //   - Active aerial drag pre-parks dangle@holdEnd (0ms gentle drop landing!)
    const holdEndSec = Array.isArray(dangleSpec?.holdLoop) ? Number(dangleSpec.holdLoop[1]) : 6.0;
    if (targetAct === 'idle' && p.mode === 'idle' && !resolved.sleeping && !edgePeekSide && !actor.animPlayer.isNearTransition?.()) {
      actor.animPlayer.preParkHotAction?.('dangle', Number.isFinite(dangleSpec?.startSec) ? dangleSpec.startSec : 1.25);
    } else if (targetAct === 'dangle' && inAirDangle) {
      const airDangleProg = actor.animPlayer.getVideoProgress?.('dangle');
      if (airDangleProg && Number.isFinite(airDangleProg.currentTime) && airDangleProg.currentTime >= 1.55) {
        actor.animPlayer.preParkHotAction?.('dangle', Number.isFinite(holdEndSec) ? holdEndSec : 6.0);
      }
    }

    // Dynamic playback pacing (all transitions exponentially smoothed to eliminate rate steps!):
    //   - bounce_dizzy: locked strictly at 1.0x
    //   - Thrown flight: scale smoothly (1.0x -> 1.75x) with speed
    //   - Video walking: linear stride lock (0.82x -> 1.32x) matching travel distance
    //   - Gentle-drop dangle landing & recovery:
    //     * Height-matched release seek into descent -> 1.35x brisk touchdown -> 0.95x smooth recovery
    //     * Touchdown at touchdownSec (6.92s) fires deferred triggerDropSettle() + 0.915 squash + brake_dust + sparkles
    //   - Idle: subtle per-cycle cadence variation (0.96x -> 1.04x) breaks 6.00s metronome fatigue
    const videoActive = actor.animPlayer.isCurrentVideoActive();
    const spec = actor.animPlayer.getActionSpec(targetAct);

    let desiredRate = 1.0;
    let idleRateReset = false;
    let isVoiceSyncedFrame = false;
    if (targetAct === 'bounce_dizzy') {
      desiredRate = 1.0;
      actor.resetDangleLandingState?.();
      voiceSyncedClipKey = '';
    } else if (p.mode === 'throw') {
      desiredRate = 1.0 + Math.min(flightSpeed / 1400, 1) * 0.75;
      actor.resetDangleLandingState?.();
      voiceSyncedClipKey = '';
    } else if (isVideoWalking && vw) {
      if (Number.isFinite(vw.playbackRate) && vw.playbackRate > 0) {
        desiredRate = vw.playbackRate;
      } else {
        const distPx = Math.abs(vw.targetX - vw.startX);
        const refDist = 185 * (sz / BASE_PET_SIZE);
        desiredRate = Math.max(0.82, Math.min(1.32, distPx / Math.max(40, refDist)));
      }
      actor.resetDangleLandingState?.();
      voiceSyncedClipKey = '';
    } else if (targetAct === 'dangle' && !inAirDangle) {
      voiceSyncedClipKey = '';
      const dProg = actor.animPlayer.getVideoProgress?.('dangle');
      const holdEnd = Number.isFinite(holdEndSec) ? holdEndSec : 6.0;
      const touchdownSec = holdEnd + 0.92;
      let landingStartedAt = actor.getDangleLandingStartedAt?.() || 0;
      if (!landingStartedAt) {
        landingStartedAt = now;
        actor.setDangleLandingStartedAt?.(now);
      }
      const landingStalled = landingStartedAt > 0 && (now - landingStartedAt > 2800);
      const landingFinished = Boolean(
        dProg?.ended ||
        (dProg && Number.isFinite(dProg.duration) && dProg.currentTime >= dProg.duration - 0.04) ||
        landingStalled
      );
      if (landingFinished) {
        actor.resetDangleLandingState?.();
        actor.sm.onClipEnded('dangle');
      } else if (dProg && Number.isFinite(dProg.currentTime)) {
        if (
          !actor.isDangleLandingSeeked?.() &&
          !dProg.seeking &&
          dProg.currentTime < holdEnd - 0.04 &&
          Number.isFinite(dProg.duration) &&
          holdEnd < dProg.duration - 0.1
        ) {
          actor.markDangleLandingSeeked?.();
          const targetLandingSec = mapDangleReleaseSec(dProg.currentTime, holdEnd, dProg.duration);
          if (targetLandingSec === null) {
            actor.resetDangleLandingState?.();
            actor.physics.triggerDropSettle?.();
            actor.physics.triggerSquash(0.93, 180);
            actor.sm.onClipEnded('dangle');
          } else {
            actor.animPlayer.seekCurrentTo?.(targetLandingSec);
            desiredRate = 1.35;
          }
        } else if (dProg.currentTime < touchdownSec) {
          desiredRate = 1.35;
        } else {
          desiredRate = 0.95;
          if (!actor.isDangleTouchdownSquashed?.()) {
            actor.markDangleTouchdownSquashed?.();
            // Deferred plush drop settle + 8.5% touchdown squash (scaleY -> 0.915, 220ms) + foot dust & sparkles
            actor.physics.triggerDropSettle?.();
            actor.physics.triggerSquash(0.915, 220);
            particles.spawn('brake_dust', margins.l + sz / 2, margins.t + sz * 0.90, 3, { scale: 0.9 });
            particles.spawn('sparkle', margins.l + sz / 2, margins.t + sz * 0.88, 3);
          }
        }
      }
    } else {
      actor.resetDangleLandingState?.();
      if (targetAct === 'idle' && videoActive) {
        const curEpoch = actor.getBeatClipEpoch?.() ?? 0;
        if (curEpoch !== lastIdleBeatEpoch || lastRateAction !== 'idle') {
          lastIdleBeatEpoch = curEpoch;
          idleCycleRate = (isQuietActive() || isFocusActive()) ? 1.0 : (0.96 + Math.random() * 0.08);
          idleRateReset = true;
        }
        desiredRate = idleCycleRate;
        voiceSyncedClipKey = '';
      } else {
        const canVoiceSync =
          videoActive &&
          !NON_VOICE_SYNC_ACTIONS.has(targetAct) &&
          !spec?.loop &&
          !edgePeekSide;
        if (canVoiceSync) {
          const clipKey = `${targetAct}|${nextOneShotToken ?? ''}`;
          const sameSyncClip = voiceSyncedClipKey === clipKey && !oneShotChanged;
          const aProg = actor.getActiveAudioProgress?.();
          if (aProg || sameSyncClip) {
            const vProg = actor.animPlayer.getVideoProgress?.(targetAct);
            desiredRate = computeVoiceSyncPlaybackRate({
              videoDuration: vProg?.duration ?? ((spec?.durationMs || 6000) / 1000),
              videoTime: vProg?.currentTime ?? 0,
              audioDuration: aProg?.duration ?? NaN,
              audioTime: aProg?.currentTime ?? 0,
              prevRate: sameSyncClip ? smoothedPlaybackRate : 1.0,
              wasVoiceSynced: sameSyncClip
            });
            isVoiceSyncedFrame = true;
            if (aProg) {
              voiceSyncedClipKey = clipKey;
            }
          } else {
            voiceSyncedClipKey = '';
          }
        } else {
          voiceSyncedClipKey = '';
        }
      }
    }
    if (idleRateReset) {
      // Snap immediately on idle entry / cycle rollover so anim-player's 1.0x reset never causes a speed rebound
      smoothedPlaybackRate = desiredRate;
      lastPlaybackRate = -1;
    } else if (
      isVoiceSyncedFrame ||
      (targetAct !== lastRateAction && (targetAct === 'walk' || targetAct === 'walk_left' || targetAct === 'bounce_dizzy'))
    ) {
      // Voice sync already smooths internally in computeVoiceSyncPlaybackRate (avoid double-filtering!)
      smoothedPlaybackRate = desiredRate;
    } else {
      const rateEase = 1 - Math.exp(-dt * 9);
      smoothedPlaybackRate += (desiredRate - smoothedPlaybackRate) * rateEase;
      if (Math.abs(desiredRate - smoothedPlaybackRate) < 0.004) {
        smoothedPlaybackRate = desiredRate;
      }
    }
    lastRateAction = targetAct;
    if (Math.abs(smoothedPlaybackRate - lastPlaybackRate) > 0.012 || (smoothedPlaybackRate === 1.0 && lastPlaybackRate !== 1.0)) {
      lastPlaybackRate = smoothedPlaybackRate;
      actor.animPlayer.setPlaybackRate?.(smoothedPlaybackRate);
    }

    const displayedAct = actor.animPlayer.getDisplayedAction?.() || targetAct;
    const displayedSpec = actor.skin?.actions?.[displayedAct] || spec;
    stepActionBeats(displayedAct, sz);

    const isVideoIdle = videoActive && targetAct === 'idle';
    const breathSpeed = resolved.sleeping
      ? 1.55
      : (targetAct === 'idol_cheer' || targetAct === 'wave_glowstick')
        ? 5.8
        : (targetAct === 'edge_peek_rest' || targetAct === 'edge_peek_rest_left' || targetAct === 'edge_cling_open' || targetAct === 'edge_cling_blink' || targetAct === 'edge_cling_left_open' || targetAct === 'edge_cling_left_blink')
          ? 1.9
          : isVideoIdle
            ? 2.15
            : 2.7;
    breathPhase = (breathPhase + dt * breathSpeed) % (Math.PI * 2);
    const breathAmp = videoActive
      ? (isVideoIdle ? 0.006 : (displayedAct === 'sleep_loop' ? 0.004 : 0))
      : (displayedSpec.breathAmp ?? 0.024);
    // Smoothly ramp breath amplitude WITHOUT hard-resetting breathPhase so phase never jumps across transitions!
    const breathEase = 1 - Math.exp(-dt * 5.5);
    smoothedBreathAmp += (breathAmp - smoothedBreathAmp) * breathEase;
    if (smoothedBreathAmp < 0.00015 && breathAmp === 0) {
      smoothedBreathAmp = 0;
    }
    const breath = Math.sin(breathPhase) * smoothedBreathAmp;

    // Cursor proximity micro-gaze lean (strictly locked to 0 on seated/prop/walking/edge actions via spec.lockGaze!)
    const gazeLocked = typeof displayedSpec?.lockGaze === 'boolean'
      ? displayedSpec.lockGaze
      : PROP_OR_SEATED_ACTIONS.has(displayedAct);
    let targetGazeTilt = 0;
    let targetGazeShift = 0;
    if (!gazeLocked && !resolved.sleeping && !edgePeekSide && !p.edgeExitSide && p.mode === 'idle' && !isVideoWalking && (now - lastLocalCursor.at < 2000)) {
      const headCx = margins.l + sz / 2;
      const headCy = margins.t + sz * 0.35;
      const gx = lastLocalCursor.x - headCx;
      const gy = lastLocalCursor.y - headCy;
      if (Math.hypot(gx, gy) < sz * 1.55) {
        const normX = Math.max(-1, Math.min(1, gx / (sz * 1.1)));
        targetGazeTilt = normX * 2.4;
        targetGazeShift = normX * 2.0;
      }
    }
    const gazeEase = 1 - Math.exp(-dt * 6.5);
    gazeTiltDeg += (targetGazeTilt - gazeTiltDeg) * gazeEase;
    gazeShiftX += (targetGazeShift - gazeShiftX) * gazeEase;
    if (Math.abs(gazeTiltDeg) < 0.02 && targetGazeTilt === 0) gazeTiltDeg = 0;
    if (Math.abs(gazeShiftX) < 0.02 && targetGazeShift === 0) gazeShiftX = 0;

    // Smoothly decay combo tap / walk-brake nudge tilt back to upright 0 deg
    let curNudgeTilt = actor.getTapNudgeTiltDeg?.() || 0;
    if (Math.abs(curNudgeTilt) > 0.02) {
      curNudgeTilt *= Math.exp(-dt * 11);
      if (Math.abs(curNudgeTilt) <= 0.02) curNudgeTilt = 0;
      actor.setTapNudgeTiltDeg?.(curNudgeTilt);
    } else if (curNudgeTilt !== 0) {
      curNudgeTilt = 0;
      actor.setTapNudgeTiltDeg?.(0);
    }

    let slingScaleX = 1;
    let slingScaleY = 1;
    if (slingshot?.active) {
      const pullRatio = Math.min(1, Math.hypot(slingshot.anchorX - (p.x + sz / 2), slingshot.anchorY - (p.y + sz / 2)) / 180);
      slingScaleX = 1 + pullRatio * 0.1;
      slingScaleY = 1 - pullRatio * 0.08;
    }

    const activeVidAct = actor.animPlayer.getActiveVideoAction?.();
    if (actor.getHoldTurnFlip() && (activeVidAct !== 'turn' || targetAct === 'turn')) {
      actor.setHoldTurnFlip(false);
    }
    const baseScaleX = p.scaleX * slingScaleX * (1 - breath * 0.55);
    const sy = p.scaleY * slingScaleY * (1 + breath);
    const poutJitter = (targetAct === 'pout' && !videoActive) ? Math.sin(now / 28) * 2.5 : 0;
    const cheerBounce = (targetAct === 'idol_cheer' && !videoActive) ? -Math.abs(Math.sin(now / 145)) * 7 : 0;
    const visualHopY = p.hopY;

    const tiltDeg = Number.isFinite(p.tiltDeg) ? p.tiltDeg : (Number.isFinite(p.tilt) ? p.tilt : 0);

    // Dynamic ground contact shadow + locked side-peek pivot origin (keeps peek-left/right active through edgeExitSide!)
    const pivotSide = edgePeekSide || p.edgeExitSide || null;
    actor.visual.classList.toggle('peek-left', pivotSide === 'left');
    actor.visual.classList.toggle('peek-right', pivotSide === 'right');
    if (actor.shadow) {
      const areaNow = actor.physics.getCurrentArea();
      const heightAboveFloor = Math.max(0, (areaNow.y + areaNow.height - sz) - p.y);
      const heightAirFactor = Math.max(0, Math.min(1, heightAboveFloor / (sz * 1.4)));
      let dangleLiftFactor = 0;
      if (targetAct === 'dangle' && videoActive) {
        const dTime = actor.animPlayer.getPresentedMediaTime?.('dangle') ?? actor.animPlayer.getVideoProgress?.('dangle')?.currentTime;
        if (Number.isFinite(dTime)) {
          if (dTime < 1.35) dangleLiftFactor = 0;
          else if (dTime < 3.00) dangleLiftFactor = Math.min(1, (dTime - 1.35) / 1.65);
          else if (dTime < 6.45) dangleLiftFactor = 1;
          else if (dTime < 6.92) dangleLiftFactor = Math.max(0, 1 - (dTime - 6.45) / 0.47);
          else dangleLiftFactor = 0;
        } else if (p.mode === 'drag') {
          dangleLiftFactor = 1;
        }
      } else if (p.mode === 'drag') {
        dangleLiftFactor = 1;
      }
      const airFactor = Math.max(heightAirFactor, dangleLiftFactor);
      const hideShadow = Boolean(edgePeekSide) || airFactor >= 0.96;
      actor.shadow.classList.toggle('is-hidden', hideShadow);
      if (!hideShadow) {
        const shX = Math.max(0.38, (1 - airFactor * 0.52) * p.scaleX);
        const shY = Math.max(0.45, 1 - airFactor * 0.45);
        const shOp = (1 - airFactor * 0.88) * (resolved.sleeping ? 0.28 : 0.24);
        const shKey = `${shX.toFixed(2)}|${shY.toFixed(2)}|${shOp.toFixed(2)}`;
        if (shKey !== lastShadowKey) {
          lastShadowKey = shKey;
          actor.shadow.style.setProperty('--shadow-scale-x', shX.toFixed(3));
          actor.shadow.style.setProperty('--shadow-scale-y', shY.toFixed(3));
          actor.shadow.style.setProperty('--shadow-opacity', shOp.toFixed(3));
        }
      }
    }

    const s = desktop?.scale || 1;
    const hull = desktop?.hull || { x: 0, y: 0 };
    const { winCssW, winCssH } = getWinCssDims(sz);
    const exactWinX = (p.x + hull.x - margins.l) * s;
    const exactWinY = (p.y + hull.y - margins.t) * s;
    const floorWinX = Math.floor(exactWinX);
    const floorWinY = Math.floor(exactWinY);
    // Sub-pixel remainder compensation keeps slow walking silk-smooth with zero 1px OS window step stutter!
    const subCssX = (exactWinX - floorWinX) / s;
    const subCssY = (exactWinY - floorWinY) / s;
    const winW = winCssW * s;
    const winH = winCssH * s;

    // Pet stays anchored at (margins.l + subCssX, margins.t + subCssY) inside its local window; OS window moves in integer pixels!
    actor.root.style.transform = `translate3d(${(margins.l + subCssX + poutJitter + gazeShiftX).toFixed(2)}px, ${(margins.t + subCssY + visualHopY + cheerBounce).toFixed(2)}px, 0)`;
    actor.applyVisualTransform({
      tiltDeg,
      gazeTiltDeg,
      tapNudgeTiltDeg: curNudgeTilt,
      baseScaleX,
      scaleY: sy,
      targetAct: displayedAct,
      edgePeekSide,
      pivotSide
    }, curFacing);

    const allowOffscreen = Boolean(
      vw?.allowOffscreen ||
      actor.isFocusEdgeHiding?.() ||
      p.edgePeekPoppingOut
    );
    const boundsKey = `${floorWinX},${floorWinY},${Math.round(winW)},${Math.round(winH)},${allowOffscreen ? 1 : 0}`;
    const flightKey = `${Math.round(p.x)},${Math.round(p.y)},${Math.round(p.vx)},${Math.round(p.vy)},${sz}`;
    const boundsChanged = boundsKey !== lastSentBoundsKey;
    if (boundsChanged || flightKey !== lastSentFlightKey) {
      lastSentBoundsKey = boundsKey;
      lastSentFlightKey = flightKey;
      api.setWindowBounds({
        petId,
        winX: floorWinX,
        winY: floorWinY,
        winW,
        winH,
        bodyX: p.x,
        bodyY: p.y,
        size: sz,
        vx: p.vx,
        vy: p.vy,
        allowOffscreen
      });
    }
    actor.flushPendingFocusReveal?.();

    if (!actor.bubble.hidden && (boundsChanged || p.mode === 'drag' || p.mode === 'throw' || p.mode === 'walk' || p.mode === 'edge_peek' || isVideoWalking)) {
      actor.alignBubble();
    }

    positionFloatingPanel(els.quickChatHost, QUICK_CHAT_PANEL_WIDTH);
    particles.stepAndRender(dt);
    drawSlingshotBand({ ...p, size: sz });

    const hitStructKey = `${sz}|${actor.isDragging() ? 1 : 0}|${edgePeekSide || ''}|${actor.bubble.hidden ? 0 : 1}|${actor.deferredBadge?.hidden === false ? 1 : 0}|${els.quickChatHost.hidden ? 0 : 1}|${starRing.isOpen() ? 1 : 0}|${boundsKey}`;
    if (hitStructKey !== lastHitStructKey || now - lastHitReportAt >= 200) {
      lastHitStructKey = hitStructKey;
      reportHitRegionsNow();
    }

    // 3. Report runtime state to main process
    const flags = actor.sm.getFlags();
    const curAction = actor.animPlayer.getCurrentAction() || 'idle';
    const isDrag = actor.isDragging();
    const stateKey = `${curAction}|${flags.sleeping}|${isDrag}|${actor.getBubbleText()}`;
    if (stateKey !== lastReportedStateKey) {
      lastReportedStateKey = stateKey;
      syncStarRingState();
      api.reportRuntimeState({
        petId,
        action: curAction,
        sleeping: flags.sleeping,
        dragging: isDrag,
        bubbleText: actor.getBubbleText()
      });
    }

    // Persist position only when coordinates actually changed (zero idle disk thrashing)
    if (now - lastReportedPosAt > 3000) {
      lastReportedPosAt = now;
      if (p.mode === 'idle' && !vw && !actor.isFocusEdgeHiding?.()) {
        const rx = Math.round(p.x);
        const ry = Math.round(p.y);
        if (!lastReportedPos || lastReportedPos.x !== rx || lastReportedPos.y !== ry) {
          lastReportedPos = { x: rx, y: ry };
          api.reportPosition({ petId, x: rx, y: ry });
        }
      }
    }

    if (!powerPaused) {
      rafId = requestAnimationFrame(frame);
    }
  }

  startFrameLoop();
}

boot().catch((err) => {
  console.error('[kotone-pet] renderer boot failed:', err);
});
