/**
 * Per-Pet Independent Local Window Renderer (full dsh-pet desktop architecture).
 *
 * Each pet runs in its own compact transparent BrowserWindow (`index.html?pet=<id>`):
 *   - Pet body is anchored at window-local `(margins.l, margins.t)`; OS window follows physics `(x, y)` in hull-CSS space
 *   - Dragging uses DPI-linearized `e.screenX / scale - hull.x` (zero feedback jitter while window moves)
 *   - Seamless cross-monitor dragging, throwing, and wandering via multi-monitor union geometry
 *   - Cross-window multi-pet elastic collision via `pet:flight-states` + `pet:hit` broker
 *   - Interactive 3-page clickable Balance Card (200ms fade swap) + Weather Card + voice status badge
 *   - Inline floating Quick-Chat popup right beside Kotone (T/L hotkey, context menu, or image drop)
 *   - Video-timeline-synced walking (`leadSec / tailSec`), Q-squash, mid-air high-speed catch, double-click slingshot
 */

import { BASE_PET_SIZE, FONT_PRESETS } from '../core/constants.mjs';
import { collidePets, overlapPush, petBodyBox, rectsOverlap } from '../core/collision.mjs';
import { hitsInteractiveRegion } from '../core/hit-test.mjs';
import {
  DRAG_THRESHOLD_PX,
  SLINGSHOT_DOUBLE_MS,
  SQ_SQUASH,
  createPlushPhysics,
  slingshotVelocity
} from '../core/physics.mjs';
import * as quotesMod from '../core/quotes.mjs';
import { createStateMachine } from '../core/state-machine.mjs';
import { createAnimPlayer } from './anim-player.mjs';
import { createParticleSystem } from './particles.mjs';
import { createQuickChat } from './quick-chat.mjs';
import { createSfxEngine } from './sfx.mjs';
import { createTodoPanel } from './todo-panel.mjs';

const api = window.kotoneAPI;
const petId = new URLSearchParams(window.location.search).get('pet') || 'main';
const AUDIO_CHANNEL_ID = `pet:${petId}`;
const MAX_DROP_IMAGE_BYTES = 5 * 1024 * 1024;
const PLAYBACK_WAIT_MAX_MS = 50_000;
const PET_COLLISION_DIZZY_SPEED = 520;
const QUOTE_MIN_INTERVAL_MS = 20_000;
const QUOTE_VOICE_GRACE_MS = 180;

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
  todoPanelEl: document.getElementById('todo-panel'),
  quickChatHost: document.getElementById('quick-chat-host')
};

const fxCtx = els.fxCanvas.getContext('2d');
const particles = createParticleSystem(els.fxCanvas);
const sfx = createSfxEngine();
const quotePicker = quotesMod.createQuotePicker();
let lastQuoteShownAt = -Infinity;

let config = null;
let skinsById = {};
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
let activeToy = 'none';
let toyCursor = null; // { x, y, vx, t } in hull CSS coords
let toyWaveEnergy = 0;
let lastCoinCatchAt = 0;
let lastGlowWaveAt = 0;

let otherPets = {}; // petId -> { x, y, vx, vy, size }
const lastCollideAtByTarget = new Map();

let lastReportedHitKey = '';
let lastReportedStateKey = '';
let lastSentBoundsKey = '';
let lastSentFlightKey = '';
let lastSentInteractive = false;
let currentHitRects = [];
let lastHitReportAt = 0;
let lastHitStructKey = '';
let lastReportedPosAt = 0;
let lastReportedPos = null;
let lastBounceSfxAt = 0;
let activeAudio = null;
let activeAudioPlaying = false;
let windowFocusable = false;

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

// Tactile slingshot state (hull-CSS anchor; activates only past DRAG_THRESHOLD_PX)
let slingshot = null; // { anchorX, anchorY, active }

const todoPanel = createTodoPanel({
  container: els.todoPanelEl,
  api,
  petId,
  onVisibilityChange: (isOpen) => {
    if (isOpen) {
      quickChat.close();
      actor?.hideBubble({ suppressRestore: true, immediate: true });
      setPetFocusable(true, { focus: true });
    } else if (!quickChat.isOpen()) {
      actor?.restoreWorkBubbleIfIdle?.();
      setPetFocusable(false, { keepFocusable: false });
    }
    reportHitRegionsNow();
  },
  onFocusRequest: (opts = {}) => setPetFocusable(true, { focus: true, ...opts })
});

const quickChat = createQuickChat({
  container: els.quickChatHost,
  api,
  petId,
  onVisibilityChange: (isOpen) => {
    if (isOpen) {
      todoPanel.setOpen(false);
      actor?.hideBubble({ suppressRestore: true, immediate: true });
      setPetFocusable(true, { focus: true });
    } else if (!todoPanel.isOpen()) {
      actor?.restoreWorkBubbleIfIdle?.();
      setPetFocusable(false, { keepFocusable: false });
    }
    reportHitRegionsNow();
  },
  onLayoutChange: () => {
    reportHitRegionsNow();
  },
  onFocusRequest: (opts = {}) => setPetFocusable(true, { focus: true, ...opts })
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
  document.documentElement.style.setProperty('--pet-font', family);
  document.documentElement.style.setProperty('--bubble-size', `${size}px`);
  if (actor) {
    actor.root.style.setProperty('--bubble-size', `${computeBubblePxForSize(actor.cfg.size)}px`);
  }
  quickChat.setLanguage(config?.language || 'zh');
}

function getSkinForPet(petCfg) {
  return skinsById[petCfg?.skin] || skinsById.casual || Object.values(skinsById)[0];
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

function renderWeatherCardHtml(env, lang = 'zh') {
  const desc = lang === 'ja' ? env.descJa : env.descZh;
  const isRain = /雨|雪|雷/.test(env.descZh || '');
  const isCold = Number(env.temp) <= 10;
  const isHot = Number(env.temp) >= 29;
  const tip = lang === 'ja'
    ? (isRain ? '傘わすれないでくださいね、プロデューサー！' : isCold ? 'あったかくして出かけましょ♪' : isHot ? '水分補給しっかりっすよぉ！' : 'いい天気っすね、レッスン日和♪')
    : (isRain ? '外面在下雨呢，制作人出门记得带伞哦！' : isCold ? '有点冷呢，制作人多穿件外套再出门吧♪' : isHot ? '好热呀，制作人记得多喝水补充水分哦！' : '天气挺舒服的呢，适合努力排练♪');

  return `
    <div class="weather-card">
      <div class="weather-top">
        <span class="weather-icon">${escapeHtml(env.icon || '🌤️')}</span>
        <div>
          <div class="weather-temp">${escapeHtml(env.temp)}°C</div>
          <div class="weather-city">${escapeHtml(env.city)} · ${escapeHtml(desc)}</div>
        </div>
      </div>
      <div class="weather-metrics">
        <div>体感<br/><b>${escapeHtml(env.apparent)}°C</b></div>
        <div>湿度<br/><b>${escapeHtml(env.humidity)}%</b></div>
        <div>${lang === 'ja' ? '風速' : '风速'}<br/><b>${escapeHtml(env.wind)}km/h</b></div>
      </div>
      <div class="weather-tip">${escapeHtml(tip)}</div>
    </div>
  `.trim();
}

function renderBalanceCardHtml(bal, page = 0, lang = 'zh') {
  const rawTone = bal.tone || (bal.usedPercent >= 80 ? 'crit' : bal.usedPercent >= 55 ? 'warn' : 'ok');
  const tone = ['ok', 'warn', 'crit'].includes(rawTone) ? rawTone : 'ok';
  const tierText = escapeHtml(bal.tierLabel?.[lang] || (lang === 'ja' ? '残高' : '余额'));
  const total = Number(bal.total || 0);
  const currency = escapeHtml(bal.currency || 'CNY');
  const provider = escapeHtml(bal.provider || 'API');
  const usedPct = Math.max(0, Math.min(100, Math.round(Number(bal.usedPercent) || 0)));
  const remainPct = Math.max(0, 100 - usedPct);
  const dots = [0, 1, 2]
    .map((i) => `<span class="balance-dot${i === page ? ' active' : ''}"></span>`)
    .join('');

  if (page === 0) {
    const line = lang === 'ja'
      ? (bal.tier <= 1 ? 'くふふ、通帳見るの最高ぉ～♪' : bal.tier >= 4 ? 'そろそろ節約しないとっす！' : 'ちょうどいい感じっすね♪')
      : (bal.tier <= 1 ? '呼呼呼，看存折数字真开心～♪' : bal.tier >= 4 ? '得省着点花咯制作人！' : '当前余额还算充裕哦♪');
    return `
      <div class="balance-card">
        <div class="balance-head">
          <span class="balance-badge ${tone}">${tierText}</span>
          <span class="balance-sub">${provider}</span>
        </div>
        <div class="balance-amount">💰 ${total.toFixed(2)} ${currency}</div>
        <div class="balance-sub">${line}</div>
        <div class="balance-page-hint">
          <span>${lang === 'ja' ? 'クリックで詳細' : '点击切换详情'}</span>
          <span class="balance-dots">${dots}</span>
        </div>
      </div>
    `.trim();
  }

  if (page === 1) {
    return `
      <div class="balance-card">
        <div class="balance-head">
          <span class="balance-sub"><b>${lang === 'ja' ? '📊 残高ゲージ' : '📊 额度进度'}</b></span>
          <span class="balance-badge ${tone}">${usedPct}%</span>
        </div>
        <div class="balance-bar"><div class="balance-fill ${tone}" style="width:${usedPct}%"></div></div>
        <div class="balance-kv">
          <span>${lang === 'ja' ? '使用目安' : '估算已用'} ${usedPct}%</span>
          <span>${lang === 'ja' ? '余裕' : '剩余'} ${remainPct}%</span>
        </div>
        <div class="balance-page-hint">
          <span>${lang === 'ja' ? 'クリックで内訳' : '点击查看构成'}</span>
          <span class="balance-dots">${dots}</span>
        </div>
      </div>
    `.trim();
  }

  const granted = Math.max(0, Number(bal.granted) || 0);
  const toppedUp = Math.max(0, Number(bal.toppedUp ?? total) || 0);
  const sum = Math.max(0.0001, granted + toppedUp);
  const topPct = Math.round((toppedUp / sum) * 100);
  const grantPct = 100 - topPct;
  const t = bal.fetchedAt ? new Date(bal.fetchedAt) : new Date();
  const hhmm = `${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}`;

  return `
    <div class="balance-card">
      <div class="balance-head">
        <span class="balance-sub"><b>${lang === 'ja' ? '💳 残高内訳' : '💳 余额构成'}</b></span>
        <span class="balance-sub">${hhmm}</span>
      </div>
      <div class="balance-ratio-bar">
        <div class="balance-ratio-topped" style="width:${topPct}%"></div>
        <div class="balance-ratio-granted" style="width:${grantPct}%"></div>
      </div>
      <div class="balance-kv">
        <span>${lang === 'ja' ? 'チャージ' : '充值'} ${toppedUp.toFixed(2)}</span>
        <span>${lang === 'ja' ? '付与' : '赠送'} ${granted.toFixed(2)}</span>
      </div>
      <div class="balance-page-hint">
        <span>${lang === 'ja' ? 'クリックで戻る' : '点击返回总览'}</span>
        <span class="balance-dots">${dots}</span>
      </div>
    </div>
  `.trim();
}

function createPetActor(petCfg, initialPosition) {
  const skin = getSkinForPet(petCfg);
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
    <div class="speech-bubble" hidden role="status" aria-live="polite">
      <div class="speech-body">
        <div class="speech-text"></div>
        <img class="speech-meme" alt="" hidden />
      </div>
      <span class="voice-badge" hidden></span>
      <div class="bubble-tail"></div>
    </div>
    <div class="pet-hitbox">
      <div class="pet-shadow" aria-hidden="true"></div>
      <div class="pet-visual">
        <video class="anim-layer anim-video-a is-canvas-decoder" muted playsinline preload="auto" hidden></video>
        <video class="anim-layer anim-video-b is-canvas-decoder" muted playsinline preload="auto" hidden></video>
        <canvas class="anim-layer anim-video-canvas" width="960" height="540" hidden></canvas>
        <img class="anim-layer anim-image" alt="${escapeHtml(petCfg.name || '藤田ことね')}" draggable="false" hidden />
        <canvas class="anim-layer anim-sheet" hidden></canvas>
        <div class="anim-layer anim-procedural"></div>
      </div>
      <div class="pet-tooltip"></div>
    </div>
  `;
  els.petsStage.innerHTML = '';
  els.petsStage.appendChild(root);

  const hitbox = root.querySelector('.pet-hitbox');
  const shadow = root.querySelector('.pet-shadow');
  const visual = root.querySelector('.pet-visual');
  const imageEl = root.querySelector('.anim-image');
  const sheetCanvas = root.querySelector('.anim-sheet');
  const bubble = root.querySelector('.speech-bubble');
  const bubbleText = root.querySelector('.speech-text');
  const bubbleMeme = root.querySelector('.speech-meme');
  const bubbleTail = root.querySelector('.bubble-tail');
  const voiceBadge = root.querySelector('.voice-badge');
  const tooltip = root.querySelector('.pet-tooltip');

  function applySkinGroundOffset(nextSkin) {
    const ratio = Number.isFinite(nextSkin?.groundLineRatio) ? nextSkin.groundLineRatio : 0.92;
    const clampedRatio = Math.max(0.5, Math.min(1.0, ratio));
    const offsetPct = (1 - clampedRatio) * 100;
    const tf = offsetPct > 0.01 ? `translateY(${offsetPct.toFixed(2)}%)` : '';
    root.style.setProperty('--img-ground-offset', offsetPct > 0.01 ? `${offsetPct.toFixed(2)}%` : '0%');
    if (sheetCanvas) sheetCanvas.style.transform = tf;
  }
  applySkinGroundOffset(skin);

  hitbox.style.width = `${sz}px`;
  hitbox.style.height = `${sz}px`;
  root.style.setProperty('--bubble-size', `${computeBubblePxForSize(sz)}px`);
  tooltip.textContent = petCfg.name || '藤田ことね';
  quickChat.setPetName(petCfg.name || '藤田ことね');

  function hideTip() {
    tooltip.classList.remove('is-on');
  }

  function showTipAt(clientX, clientY) {
    if (config?.nameTooltipEnabled !== true || todoPanel.isOpen() || quickChat.isOpen()) {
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

  // Seed initial edge so booting at default bottom-right corner starts calmly in idle (dsh-pet parity)
  const sm = createStateMachine({ initialNearEdge: physics.getState().edge });

  // Video-timeline-synced walk state (dsh-pet leadSec/tailSec precision!)
  let videoWalk = null; // { action, startX, targetX, leadSec, tailSec, startedAt, durationMs }
  let prePlannedWander = null; // { action, effectiveAction, targetX, leadSec, tailSec, fromX, expiresAt }

  function planWanderFromResolved(resolved) {
    const st = physics.getState();
    if (st.mode !== 'idle' || videoWalk || inst.cfg.fixedEnabled) return null;
    const szNow = st.size || BASE_PET_SIZE;
    const area = physics.getCurrentArea();
    const mp = resolved?.moveParams || {};
    const minD = (mp.minDist || 90) * (szNow / BASE_PET_SIZE);
    const maxD = (mp.maxDist || 260) * (szNow / BASE_PET_SIZE);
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
      leadSec: mp.leadSec ?? 0.75,
      tailSec: mp.tailSec ?? 0.75,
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
    if (!plan) return false;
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

  let holdTurnFlip = false;
  let dangleTouchdownSquashed = false;
  let dangleLandingSeeked = false;
  let dangleLandingStartedAt = 0;
  let edgePeekNear = false;
  let lastEdgeGreetQuoteAt = 0;
  let lastVisualState = { tiltDeg: 0, baseScaleX: 1, scaleY: 1, targetAct: 'idle', edgePeekSide: null };

  function setEdgePeekProximity(near, { allowGreet = false } = {}) {
    const nextNear = Boolean(near) && isEdgePeeking();
    const wasNear = edgePeekNear;
    edgePeekNear = nextNear;
    physics.setEdgePeekHover?.(nextNear);
    if (allowGreet && !wasNear && nextNear) {
      const now = performance.now();
      if (now - lastEdgeGreetQuoteAt >= 12_000) {
        lastEdgeGreetQuoteAt = now;
        inst.sayQuote('edge_peek');
      }
    }
  }

  function clearEdgePeekNear() {
    edgePeekNear = false;
    physics.setEdgePeekHover?.(false);
  }

  function resolveVisualFlipX(state, visualFacing) {
    // Allow horizontal mirroring ONLY for directional side-anchored clips:
    //   1. hands-gripping-edge clinging on the LEFT screen border (edge_cling / edge_cling_open / edge_cling_blink)
    //   2. legacy fallback side-profile left walking if a skin lacks dedicated walk_left.webm
    // ALL front-facing animations (idle, idle_wave, happy_pat, whisper_1/2, sleep_loop, dangle, etc.),
    // right-edge clinging, AND dedicated walk_left.webm ALWAYS keep flipX = 1 so hairpins stay anatomically accurate!
    if (state?.targetAct === 'edge_cling' || state?.targetAct === 'edge_cling_open' || state?.targetAct === 'edge_cling_blink') {
      return state?.edgePeekSide === 'left' ? -1 : 1;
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
    const sx = state.baseScaleX * flipX;
    const sy = state.scaleY;
    // Feet-anchored transform order (rotate before scaleX so left edge tilts clockwise and right tilts counter-clockwise)
    const footCompPct = (1 - sy) * 50;
    const visualParts = [];
    if (Math.abs(state.tiltDeg) > 0.01) visualParts.push(`rotate(${state.tiltDeg.toFixed(2)}deg)`);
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
        walking: Boolean(videoWalk) || st.mode === 'walk' || st.mode === 'chase',
        thrown: st.mode === 'throw',
        nearEdge: st.edge,
        edgePeekSide: getEdgePeekSide(st),
        edgePeekHover: Boolean(getEdgePeekSide(st) && edgePeekNear),
        speaking: isVoicePlaying(),
        enableWander: Boolean(config?.enableWander),
        fixedEnabled: Boolean(inst.cfg.fixedEnabled),
        facing: st.facing,
        skin: inst.skin,
        pools: inst.skin?.pools,
        weights: config?.animationWeights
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
      if (holdTurnFlip && readyActionId !== 'turn') {
        holdTurnFlip = false;
      }
      applyVisualTransform({ ...lastVisualState, targetAct: readyActionId });
    },
    onClipEnded: (endedId) => {
      if (videoWalk && videoWalk.action === endedId) {
        physics.setPosition(videoWalk.targetX, physics.getState().y);
        videoWalk = null;
      }
      sm.onClipEnded(endedId);
      if (animPlayer.getCurrentAction() === endedId) {
        const st = physics.getState();
        const check = sm.resolve({
          walking: Boolean(videoWalk) || st.mode === 'walk' || st.mode === 'chase',
          thrown: st.mode === 'throw',
          flightSpeed: Math.hypot(st.vx, st.vy),
          nearEdge: st.edge,
          edgePeekSide: getEdgePeekSide(st),
          edgePeekHover: Boolean(getEdgePeekSide(st) && edgePeekNear),
          speaking: isVoicePlaying(),
          enableWander: Boolean(config?.enableWander),
          fixedEnabled: Boolean(inst.cfg.fixedEnabled),
          facing: st.facing,
          actions: inst.skin?.actions,
          pools: inst.skin?.pools,
          weights: config?.animationWeights,
          hasIdleVideo: inst.skin?.actions?.idle?.mode === 'video'
        });
        if (check.shouldFlip) {
          physics.flipFacing();
          if (animPlayer.getActiveVideoAction?.() === 'turn') holdTurnFlip = true;
        }
        if (check.shouldStartWander && startWanderFromResolved(check)) {
          return;
        }
        if (check.action === 'idle') {
          animPlayer.setAction('idle', {
            forceRestart: endedId === 'idle',
            forceLoop: resolveExplicitForceLoop('idle', check.forceLoop),
            instantReveal: true
          });
        } else if (check.action) {
          animPlayer.setAction(check.action, {
            forceRestart: check.action === endedId,
            forceLoop: resolveExplicitForceLoop(check.action, check.forceLoop),
            instantReveal: true
          });
        }
      }
    }
  });
  animPlayer.setSkin(skin);

  let bubbleTimer = null;
  let bubbleHideTimer = null;
  let balanceSwapTimer = null;
  let bubblePlaybackGuardTimer = null;
  let quoteGraceTimer = null;
  let bubbleSeq = 0;
  let quoteVoiceSeq = 0;
  let quoteVoiceInFlight = false;
  let activeBubbleId = null;
  let activeBubbleDurationMs = 4200;
  let activeBubblePersistent = false;
  let activeBubbleAudioVolume = 0.85;
  let bubbleTextStr = '';
  let bubbleSlot = 'none'; // 'none' | 'whisper' | 'balance' | 'env' | 'work' | 'work-terminal'
  let balanceData = null;
  let balancePage = 0;
  let ongoingWorkBubble = null;
  let lastClickAt = 0;
  let pointerDown = null;
  let lastSleepZzzAt = 0;

  function clearQuoteGraceTimer() {
    if (quoteGraceTimer) {
      clearTimeout(quoteGraceTimer);
      quoteGraceTimer = null;
    }
  }

  function canShowQuoteBubble() {
    if (!config?.showBubbles) return false;
    if (todoPanel.isOpen() || (quickChat.isOpen() && !quickChat.isSending())) return false;
    if (!bubble.hidden && bubbleSlot === 'work-terminal') return false;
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
      } catch {
        // Ignore
      }
    }
  }

  function setVoiceBadgeState(state) {
    voiceBadge.classList.remove('is-loading', 'is-playing', 'is-failed');
    if (state === 'loading' || state === '⏳') {
      voiceBadge.textContent = '';
      voiceBadge.classList.add('is-loading');
      voiceBadge.hidden = false;
    } else if (state === 'failed' || state === '🔇') {
      voiceBadge.textContent = '🔇';
      voiceBadge.classList.add('is-failed');
      voiceBadge.hidden = false;
    } else if (state === 'playing' || state === '🔊') {
      voiceBadge.textContent = '🔊';
      voiceBadge.classList.add('is-playing');
      voiceBadge.hidden = false;
    } else {
      voiceBadge.hidden = true;
      voiceBadge.textContent = '';
    }
  }

  function scheduleBubbleHide(seq, delayMs) {
    if (seq !== bubbleSeq) return;
    if (bubbleTimer) {
      clearTimeout(bubbleTimer);
      bubbleTimer = null;
    }
    if (activeBubblePersistent) return;
    bubbleTimer = setTimeout(() => {
      if (seq !== bubbleSeq) return;
      inst.hideBubble();
    }, Math.max(1500, delayMs));
  }

  async function playAudioForCurrentBubble(seq, audioDataUrl, audioVolume) {
    if (seq !== bubbleSeq || bubble.hidden) return;
    stopActiveAudio();
    api.claimAudioChannel?.(AUDIO_CHANNEL_ID);
    if (bubbleTimer) {
      clearTimeout(bubbleTimer);
      bubbleTimer = null;
    }
    setVoiceBadgeState('🔊');

    let settled = false;
    let audio = null;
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
        scheduleBubbleHide(seq, 1500);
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

    if (offscreenEdge) {
      // Keep the speech bubble fully inside the visible workArea & local window when peeking from screen edges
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
      bubble.style.transform = 'none';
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
      bubble.style.transform = '';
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
    physics,
    sm,
    animPlayer,
    hideTip,
    stopActiveAudio,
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
    resolveExplicitForceLoop,
    getBubbleSeq: () => bubbleSeq,
    getBubbleSlot: () => bubbleSlot,
    isVoicePlaying,
    isVoiceBusy: () => Boolean(isVoicePlaying() || activeAudio || quoteVoiceInFlight),
    getEdgePeekSide,
    isEdgePeeking,
    startWanderFromResolved,
    getVideoWalk: () => videoWalk,
    stopVideoWalk() {
      videoWalk = null;
      prePlannedWander = null;
    },
    startVideoWalk({ action, targetX, leadSec = 0.75, tailSec = 0.75 }) {
      const st = physics.getState();
      const walkingLeft = targetX < st.x;
      const effectiveAction = (walkingLeft && action === 'walk' && inst.skin?.actions?.walk_left?.mode === 'video')
        ? 'walk_left'
        : action;
      const spec = inst.skin?.actions?.[effectiveAction];
      if (spec?.mode === 'video') {
        physics.setFacing(targetX >= st.x ? 1 : -1);
        videoWalk = {
          action: effectiveAction,
          startX: st.x,
          targetX,
          leadSec,
          tailSec,
          startedAt: performance.now(),
          durationMs: Number.isFinite(spec.durationMs) && spec.durationMs > 0 ? spec.durationMs : 6000
        };
        animPlayer.setAction(effectiveAction, { forceRestart: true, forceLoop: false, instantReveal: true });
      } else {
        physics.startWalk(targetX, 122);
      }
    },
    getBubbleText: () => bubbleTextStr,
    isDragging: () => Boolean(pointerDown),
    cancelSlingshotIfActive() {
      if (!pointerDown?.slingshotMode || !pointerDown.moved) return false;
      finishPointer({ pointerId: pointerDown.id, forced: true });
      return true;
    },
    handleWindowPointerEnd(e) {
      if (!pointerDown) return;
      finishPointer(e);
    },
    forceEndDrag() {
      if (!pointerDown) return;
      finishPointer({ pointerId: pointerDown.id, forced: true });
    },
    restoreWorkBubbleIfIdle() {
      if (ongoingWorkBubble && bubble.hidden && !sm.getFlags().sleeping && !todoPanel.isOpen() && !quickChat.isOpen()) {
        inst.showBubble(ongoingWorkBubble.text, { slot: 'work', persistent: true });
      }
    },
    setOngoingWorkBubble(entry, extraBubbleOpts = {}) {
      ongoingWorkBubble = entry && entry.text ? { ...entry } : null;
      if (!ongoingWorkBubble && bubbleSlot === 'work') {
        inst.hideBubble({ suppressRestore: true });
      } else if (
        ongoingWorkBubble &&
        (bubble.hidden || bubbleSlot === 'work' || ongoingWorkBubble.level === 'waiting') &&
        !sm.getFlags().sleeping
      ) {
        inst.showBubble(ongoingWorkBubble.text, {
          slot: 'work',
          persistent: true,
          ...extraBubbleOpts
        });
      }
    },
    onBubbleAudio({ bubbleId, audioDataUrl, voiceFailed } = {}) {
      if (!bubbleId || bubbleId !== activeBubbleId || bubble.hidden) return;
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
    hideBubble({ suppressRestore = false, immediate = false } = {}) {
      const seq = ++bubbleSeq;
      quoteVoiceSeq += 1;
      clearQuoteGraceTimer();
      quoteVoiceInFlight = false;
      activeBubbleId = null;
      stopActiveAudio();
      if (bubbleTimer) {
        clearTimeout(bubbleTimer);
        bubbleTimer = null;
      }
      if (bubbleHideTimer) {
        clearTimeout(bubbleHideTimer);
        bubbleHideTimer = null;
      }
      if (balanceSwapTimer) {
        clearTimeout(balanceSwapTimer);
        balanceSwapTimer = null;
      }
      bubbleTextStr = '';
      bubbleSlot = 'none';
      balanceData = null;
      balancePage = 0;

      const finishHide = () => {
        if (seq !== bubbleSeq) return;
        bubble.classList.remove('is-on', 'is-popping', 'is-fading');
        bubble.hidden = true;
        bubbleMeme.hidden = true;
        bubbleMeme.removeAttribute('src');
        setVoiceBadgeState(null);
        if (!suppressRestore && ongoingWorkBubble && !sm.getFlags().sleeping && !todoPanel.isOpen() && !quickChat.isOpen()) {
          inst.showBubble(ongoingWorkBubble.text, { slot: 'work', persistent: true });
        }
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
      }, 180);
    },
    popBubble() {
      if (bubble.hidden || bubble.classList.contains('is-popping') || bubble.classList.contains('is-fading')) return;
      const wasWork = bubbleSlot === 'work';
      quoteVoiceSeq += 1;
      clearQuoteGraceTimer();
      quoteVoiceInFlight = false;
      stopActiveAudio();
      if (bubbleTimer) {
        clearTimeout(bubbleTimer);
        bubbleTimer = null;
      }
      if (wasWork) {
        ongoingWorkBubble = null;
      }
      const seq = bubbleSeq;
      bubble.classList.add('is-popping');
      bubbleTimer = setTimeout(() => {
        if (seq !== bubbleSeq) return;
        inst.hideBubble({ suppressRestore: true, immediate: true });
      }, 420);
    },
    cycleBalancePage() {
      if (bubbleSlot !== 'balance' || !balanceData?.available) return false;
      if (balanceSwapTimer) clearTimeout(balanceSwapTimer);
      if (bubbleTimer) clearTimeout(bubbleTimer);
      const seq = bubbleSeq;
      bubble.classList.add('is-fading');
      balanceSwapTimer = setTimeout(() => {
        balanceSwapTimer = null;
        if (seq !== bubbleSeq || bubble.hidden || bubbleSlot !== 'balance' || !balanceData?.available) return;
        balancePage = (balancePage + 1) % 3;
        bubbleText.innerHTML = renderBalanceCardHtml(balanceData, balancePage, config?.language || 'zh');
        bubble.classList.remove('is-fading');
        alignBubbleToCurrentScreen();
        reportHitRegionsNow();
      }, 200);
      scheduleBubbleHide(seq, 10_000);
      return true;
    },
    async showBubble(text, {
      durationMs = 4200,
      memeUrl = null,
      bubbleId = null,
      voicePending = false,
      audioDataUrl = null,
      audioVolume = 0.85,
      voiceFailed = false,
      weather = null,
      balance = null,
      slot = null,
      persistent = false,
      forceShow = false,
      _quoteVoiceSeq = undefined
    } = {}) {
      if (!text && !weather && !balance) return;
      if (!forceShow && !config?.showBubbles) return;
      // Single-slot overlay exclusion: never stack speech bubble over open Todo or Quick-Chat
      // (allow chat reply arriving while quickChat is still finishing submit, or forced recovery/quiet notices)
      if (!forceShow && (todoPanel.isOpen() || (quickChat.isOpen() && !quickChat.isSending()))) {
        return;
      }
      const nextSlot = slot || (weather ? 'env' : balance ? 'balance' : 'whisper');
      const rank = { 'work-terminal': 5, whisper: 4, balance: 3, env: 2, work: 1, none: 0 };
      if (!forceShow && !bubble.hidden && bubbleSlot === 'work-terminal' && (rank[nextSlot] || 0) < rank['work-terminal']) {
        return;
      }

      const seq = ++bubbleSeq;
      if (_quoteVoiceSeq === undefined) {
        quoteVoiceSeq += 1;
        clearQuoteGraceTimer();
        quoteVoiceInFlight = false;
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
      if (balanceSwapTimer) {
        clearTimeout(balanceSwapTimer);
        balanceSwapTimer = null;
      }

      activeBubbleId = bubbleId || null;
      activeBubbleDurationMs = Math.max(1500, Number(durationMs) || 4200);
      activeBubblePersistent = Boolean(persistent);
      activeBubbleAudioVolume = Number.isFinite(audioVolume)
        ? audioVolume
        : (Number.isFinite(config?.voice?.volume) ? config.voice.volume : 0.85);

      bubbleSlot = nextSlot;
      balanceData = balance?.available ? balance : null;
      balancePage = 0;
      const cleanText = stripBubbleMarkdown(text);
      bubbleTextStr = cleanText || (weather ? `${weather.city} ${weather.temp}°C` : '');
      if (weather) {
        bubbleText.innerHTML = renderWeatherCardHtml(weather, config?.language || 'zh');
      } else if (balanceData) {
        bubbleText.innerHTML = renderBalanceCardHtml(balanceData, 0, config?.language || 'zh');
      } else {
        bubbleText.textContent = cleanText;
      }
      if (memeUrl) {
        bubbleMeme.src = memeUrl;
        bubbleMeme.hidden = false;
      } else {
        bubbleMeme.hidden = true;
        bubbleMeme.removeAttribute('src');
      }

      if (audioDataUrl) setVoiceBadgeState('playing');
      else if (voicePending) setVoiceBadgeState('loading');
      else if (voiceFailed) setVoiceBadgeState('failed');
      else setVoiceBadgeState(null);

      bubble.classList.remove('is-popping', 'is-fading');
      bubble.hidden = false;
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
        }, PLAYBACK_WAIT_MAX_MS);
        return;
      }

      if (!activeBubblePersistent) {
        scheduleBubbleHide(seq, activeBubbleDurationMs);
      }
    },
    sayQuote(kind, opts = {}) {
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
      if (!canShowQuoteBubble()) return { shown: false, spokeVoice: false };

      const durationMs = opts.durationMs || 4000;
      const isSleepingSilent = sm.getFlags().sleeping || kind === 'sleep' || kind === 'sleep_mumble';
      const wantVoice = Boolean(
        !opts.silent &&
        !isSleepingSilent &&
        config?.voice?.enabled &&
        config?.voice?.quoteVoiceEnabled !== false &&
        typeof api.speakQuote === 'function'
      );

      if (!wantVoice) {
        const seqBefore = bubbleSeq;
        inst.showBubble(pair.text, { durationMs });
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
        if (sm.getFlags().sleeping && !isSleepingSilent) return;
        if (!canShowQuoteBubble()) return;
        const before = bubbleSeq;
        inst.showBubble(pair.text, {
          durationMs,
          voicePending: true,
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
        style: pair.style,
        mood: kind
      }).then((res) => {
        if (myVoiceSeq !== quoteVoiceSeq) return;
        clearQuoteGraceTimer();
        quoteVoiceInFlight = false;
        if (res?.superseded) return;
        if (sm.getFlags().sleeping && !isSleepingSilent) return;

        const src = res?.audioDataUrl || res?.dataUrl || null;
        const vol = Number.isFinite(res?.volume)
          ? res.volume
          : (Number.isFinite(config?.voice?.volume) ? config.voice.volume : 0.85);

        if (bubbleShownSeq === null) {
          if (!canShowQuoteBubble()) return;
          inst.showBubble(pair.text, {
            durationMs,
            audioDataUrl: src,
            audioVolume: vol,
            voiceFailed: Boolean(!src && res?.voiceFailed),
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
          if (!sm.getFlags().sleeping && canShowQuoteBubble()) {
            inst.showBubble(pair.text, {
              durationMs,
              voiceFailed: true,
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
    updateConfig(nextPetCfg) {
      inst.cfg = nextPetCfg;
      const nextSkin = getSkinForPet(nextPetCfg);
      if (nextSkin && nextSkin.id !== inst.skin?.id) {
        inst.skin = nextSkin;
        applySkinGroundOffset(nextSkin);
        animPlayer.setSkin(nextSkin);
        sfx.setCustomSfx(nextSkin.customSfx);
      }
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

  bubbleMeme.addEventListener('load', () => {
    alignBubbleToCurrentScreen();
    reportHitRegionsNow();
  });

  bubble.addEventListener('click', (e) => {
    e.stopPropagation();
    if (inst.cycleBalancePage()) return;
    inst.popBubble();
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
        ? '画像は5MB以内にしてくださいっす！'
        : '图片太大啦，请控制在 5MB 以内哦！';
      inst.showBubble(msg, { durationMs: 3600 });
      return;
    }
    if (sm.getFlags().sleeping) {
      inst.sayQuote('sleep_mumble', { force: true });
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      quickChat.open({ initialImageDataUrl: typeof reader.result === 'string' ? reader.result : null });
      positionFloatingPanel(els.quickChatHost, 292);
    };
    reader.onerror = () => {
      quickChat.open();
      positionFloatingPanel(els.quickChatHost, 292);
    };
    reader.readAsDataURL(file);
  });

  hitbox.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    hideTip();
    if (pointerDown) {
      if (pointerDown.slingshotMode && pointerDown.moved) {
        finishPointer({ pointerId: pointerDown.id, forced: true });
      }
      return;
    }
    api.openContextMenu({ petId: inst.id, x: e.clientX, y: e.clientY });
  });

  hitbox.addEventListener('pointerdown', (e) => {
    if (e.button === 2) {
      if (pointerDown?.slingshotMode && pointerDown.moved) {
        e.preventDefault();
        finishPointer({ pointerId: pointerDown.id, forced: true });
      }
      return;
    }
    if (e.button !== 0) return;
    e.preventDefault();
    hideTip();
    try {
      hitbox.setPointerCapture(e.pointerId);
    } catch {
      // Ignore capture errors
    }
    inst.stopVideoWalk();

    // Mid-air high-speed catch Kotone bonus (local coordinates inside this window)
    const preState = physics.getState();
    let catchFired = false;
    if (preState.mode === 'throw') {
      const grabSpeed = Math.hypot(preState.vx, preState.vy);
      if (grabSpeed >= 400) {
        catchFired = true;
        particles.spawn('sparkle', e.clientX, e.clientY, 12);
        sfx.play('coin');
        spawnCatchScorePopup(e.clientX, e.clientY, grabSpeed, config?.language || 'zh');
      }
      if (typeof physics.stopThrow === 'function') {
        physics.stopThrow();
      } else {
        physics.setPosition(preState.x, preState.y);
      }
    }

    // Exact dsh-pet slingshot: 200ms double-press window, does NOT hijack rapid taps until dragged >= 5px!
    const now = performance.now();
    const isDoubleClickHold =
      !sm.getFlags().sleeping &&
      !isEdgePeeking(preState) &&
      config?.physics?.slingshotEnabled !== false &&
      (now - lastClickAt < SLINGSHOT_DOUBLE_MS);
    lastClickAt = isDoubleClickHold ? 0 : now;

    // CRITICAL: use screenX/Y converted to hull-CSS space so moving the OS window never creates feedback jitter!
    const downHull = toHullCss(e.screenX, e.screenY);
    pointerDown = {
      id: e.pointerId,
      startHullX: downHull.x,
      startHullY: downHull.y,
      downAt: now,
      anchorX: preState.x + preState.size / 2,
      anchorY: preState.y + preState.size / 2,
      moved: false,
      catchFired,
      slingshotMode: isDoubleClickHold
    };
    if (!lastSentInteractive && typeof api.setInteractive === 'function') {
      lastSentInteractive = true;
      api.setInteractive({ petId, interactive: true });
    }
    reportHitRegionsNow();
  });

  hitbox.addEventListener('pointermove', (e) => {
    if (!pointerDown) {
      if (typeof api.onEdgeProximity !== 'function' && isEdgePeeking()) {
        setEdgePeekProximity(true, { allowGreet: false });
      }
      showTipAt(e.clientX, e.clientY);
      return;
    }
    if (e.pointerId !== pointerDown.id) return;
    if (e.buttons === 0) {
      finishPointer(e);
      return;
    }

    const curHull = toHullCss(e.screenX, e.screenY);
    const dist = Math.hypot(curHull.x - pointerDown.startHullX, curHull.y - pointerDown.startHullY);
    if (!pointerDown.moved && dist >= DRAG_THRESHOLD_PX) {
      pointerDown.moved = true;
      clearEdgePeekNear();
      hitbox.classList.add('dragging');
      if (pointerDown.slingshotMode) {
        hitbox.classList.add('slingshot');
        slingshot = {
          anchorX: pointerDown.anchorX,
          anchorY: pointerDown.anchorY,
          active: true
        };
      }
      const now = performance.now();
      const beginAt = Math.min(pointerDown.downAt ?? now - 1, now - 1);
      physics.beginDrag(pointerDown.startHullX, pointerDown.startHullY, beginAt);
      physics.updateDrag(curHull.x, curHull.y, now);
      dangleTouchdownSquashed = false;
      dangleLandingSeeked = false;
      dangleLandingStartedAt = 0;
      const res = sm.onDragStart();
      if (!res.keptSleeping) {
        const dangleSpec = inst.skin?.actions?.dangle;
        animPlayer.setAction('dangle', {
          forceLoop: false,
          fastReveal: true,
          startSec: dangleSpec?.startSec,
          holdLoop: dangleSpec?.holdLoop || null
        });
      }
      if (res.quoteKind) inst.sayQuote(res.quoteKind);
      reportHitRegionsNow();
      return;
    }
    if (pointerDown.moved) {
      physics.updateDrag(curHull.x, curHull.y, performance.now());
    }
  });

  function finishPointer(e) {
    if (!pointerDown || (e && e.pointerId !== undefined && e.pointerId !== pointerDown.id)) return;
    const wasMoved = pointerDown.moved;
    const wasSlingshot = pointerDown.slingshotMode;
    const anchorX = pointerDown.anchorX;
    const anchorY = pointerDown.anchorY;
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
      const v = slingshotVelocity(pullX, pullY, st.size, config?.physics?.throwPower ?? 1.0);
      if (v.speed >= 120) {
        physics.launch(v.vx, v.vy, { uncapped: true });
        sm.onDragEnd({ thrown: true, dangleRemainingMs: 0 });
        sfx.play('cheer');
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
      const endRes = physics.endDrag(performance.now());
      const prog = animPlayer.getCurrentAction() === 'dangle' ? animPlayer.getVideoProgress('dangle') : null;
      let dangleRemainingMs = prog ? Math.max(0, (prog.duration - prog.currentTime) * 1000) : 0;
      if (!endRes.thrown && endRes.shouldEdgePeek && !isSleepingState() && typeof physics.enterEdgePeek === 'function') {
        clearEdgePeekNear();
        physics.enterEdgePeek(endRes.shouldEdgePeek);
        sm.onDragEnd({ ...endRes, thrown: false, dangleRemainingMs: 0, edgePeekSide: endRes.shouldEdgePeek });
        inst.sayQuote('edge_peek');
        reportHitRegionsNow();
      } else {
        if (!endRes.thrown && !endRes.shouldEdgePeek && !isSleepingState()) {
          if (prog && Number.isFinite(prog.currentTime) && Number.isFinite(prog.duration)) {
            const dangleSpec = inst.skin?.actions?.dangle;
            const holdEnd = Array.isArray(dangleSpec?.holdLoop) ? Number(dangleSpec.holdLoop[1]) : 6.0;
            dangleLandingStartedAt = performance.now();
            if (Number.isFinite(holdEnd) && holdEnd < prog.duration - 0.1 && prog.currentTime < holdEnd) {
              animPlayer.seekCurrentTo?.(holdEnd);
              dangleLandingSeeked = true;
              dangleRemainingMs = Math.max(400, (prog.duration - holdEnd) * 1000);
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
      if (!catchFired && !e?.forced && isEdgePeeking()) {
        // VPet SideHide single-click pull-out UX: click peeking pet to smoothly step back onto desktop directly into reaction!
        lastClickAt = 0;
        clearEdgePeekNear();
        physics.exitEdgePeek?.({ pullToDesktop: true });
        const st = physics.getState();
        const cx = margins.l + st.size / 2;
        const cy = margins.t + st.size * 0.35;
        particles.spawn('sparkle', cx, cy, 5);
        sm.onTap(inst.skin?.pools?.clicks);
        const quoteVoiceEnabled = Boolean(
          config?.voice?.enabled &&
          config?.voice?.quoteVoiceEnabled !== false &&
          typeof api.speakQuote === 'function'
        );
        const said = inst.sayQuote('pat');
        if (!said?.spokeVoice && !(quoteVoiceEnabled && inst.isVoiceBusy())) {
          sfx.play('pat');
        }
        reportHitRegionsNow();
        return;
      }
      if (!catchFired && !e?.forced) {
        const tapRes = sm.onTap(inst.skin?.pools?.clicks);
        if (!tapRes || tapRes.ignored) return;
        const st = physics.getState();
        const cx = margins.l + st.size / 2;
        const cy = margins.t + st.size * 0.35;

        const quoteVoiceEnabled = Boolean(
          config?.voice?.enabled &&
          config?.voice?.quoteVoiceEnabled !== false &&
          typeof api.speakQuote === 'function'
        );

        if (tapRes.kind === 'pat') {
          particles.spawn('heart', cx, cy, 3);
          const said = inst.sayQuote('pat');
          if (!said?.spokeVoice && !(quoteVoiceEnabled && inst.isVoiceBusy())) {
            sfx.play('pat');
          }
        } else if (tapRes.kind === 'pout') {
          particles.spawn('anger', cx + 32, cy - 10, 2);
          const said = inst.sayQuote('pout', { force: true });
          if (!said?.spokeVoice && !quoteVoiceEnabled) {
            sfx.play('pout');
          }
        } else if (tapRes.kind === 'sleep_cancel') {
          // Gently cancel falling asleep without wake quote or wake SFX
        } else if (tapRes.kind === 'sleep_wake') {
          particles.spawn('sparkle', cx, cy, 5);
          const said = inst.sayQuote('wake', { force: true });
          if (!said?.spokeVoice && !quoteVoiceEnabled) {
            sfx.play('wake');
          }
        }
      }
    }
  }

  hitbox.addEventListener('pointerup', finishPointer);
  hitbox.addEventListener('pointercancel', (e) => finishPointer({ pointerId: e.pointerId, forced: true }));
  hitbox.addEventListener('lostpointercapture', finishPointer);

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
    const peeking = Boolean(actor.isEdgePeeking?.(st));
    const insetX = peeking ? 0 : sz * 0.12;
    const insetY = sz * 0.08;
    rects.push({
      x: margins.l + insetX,
      y: margins.t + insetY,
      width: sz - insetX * 2,
      height: sz - insetY,
      cornerRadius: Math.round(sz * 0.25)
    });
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
  if (!els.todoPanelEl.hidden) {
    const tRect = els.todoPanelEl.getBoundingClientRect();
    if (tRect.width > 0 && tRect.height > 0) {
      rects.push({ x: tRect.left, y: tRect.top, width: tRect.width, height: tRect.height, cornerRadius: 16 });
    }
  }
  if (!els.quickChatHost.hidden) {
    const qRect = els.quickChatHost.getBoundingClientRect();
    if (qRect.width > 0 && qRect.height > 0) {
      rects.push({ x: qRect.left, y: qRect.top, width: qRect.width, height: qRect.height, cornerRadius: 15 });
    }
  }

  currentHitRects = rects;
  const dragging = actor.isDragging();
  const busyUi = todoPanel.isOpen() || quickChat.isOpen();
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
  if (!actor || typeof api.setInteractive !== 'function') return;
  if (actor.isDragging()) {
    if (!lastSentInteractive) {
      lastSentInteractive = true;
      api.setInteractive({ petId, interactive: true });
    }
    return;
  }
  const hit = hitsInteractiveRegion({ x: e.clientX, y: e.clientY }, { x: 0, y: 0 }, currentHitRects, 1);
  if (hit !== lastSentInteractive) {
    lastSentInteractive = hit;
    api.setInteractive({ petId, interactive: hit });
  }
});

// Window-level pointer release & slingshot right-click cancel fallbacks
window.addEventListener('pointerup', (e) => {
  actor?.handleWindowPointerEnd(e);
});
window.addEventListener('pointercancel', (e) => {
  actor?.handleWindowPointerEnd({ pointerId: e.pointerId, forced: true });
});
window.addEventListener('mouseup', (e) => {
  if (e.button === 0 || e.buttons === 0) {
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

// Deadlock failsafe: release drag, close floating overlays & drop focusable state on blur
window.addEventListener('blur', () => {
  actor?.forceEndDrag();
  actor?.hitbox?.classList.remove('drop-active');
  todoPanel.setOpen(false);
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
  const k = e.key.toLowerCase();
  if (k === 't' || k === 'l') {
    e.preventDefault();
    if (actor.sm.getFlags().sleeping) {
      actor.sayQuote('sleep_mumble', { force: true });
      return;
    }
    quickChat.toggle();
    positionFloatingPanel(els.quickChatHost, 292);
  } else if (k === 'd') {
    e.preventDefault();
    if (!todoPanel.isOpen() && actor.sm.getFlags().sleeping) {
      return;
    }
    todoPanel.toggle();
    positionFloatingPanel(els.todoPanelEl, 274);
  } else if (k === 's' || k === 'z') {
    e.preventDefault();
    actor.stopVideoWalk();
    const res = actor.sm.toggleSleep();
    actor.physics.stopWalk();
    if (res.sleeping) {
      if (actor.isEdgePeeking?.()) {
        actor.clearEdgePeekNear?.();
        actor.physics.exitEdgePeek?.({ pullToDesktop: true });
      }
      quickChat.close();
      todoPanel.setOpen(false);
      if (activeToy !== 'none') {
        activeToy = 'none';
        actor.sm.setToy('none');
        api.setToy('none');
      }
      sfx.play('sleep');
      actor.sayQuote('sleep', { force: true });
    } else if (res.kind !== 'sleep_cancel' && res.quoteKind !== null) {
      const said = actor.sayQuote('wake', { force: true });
      const quoteVoiceEnabled = Boolean(
        config?.voice?.enabled &&
        config?.voice?.quoteVoiceEnabled !== false &&
        typeof api.speakQuote === 'function'
      );
      if (!said?.spokeVoice && !quoteVoiceEnabled) {
        sfx.play('wake');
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
  if (cmd.petId && cmd.petId !== petId && cmd.type !== 'work-status' && cmd.type !== 'set-toy') return;

  switch (cmd.type) {
    case 'open-quick-chat': {
      if (actor.sm.getFlags().sleeping) {
        actor.sayQuote('sleep_mumble', { force: true });
        return;
      }
      quickChat.open({ initialImageDataUrl: cmd.imageDataUrl || null });
      positionFloatingPanel(els.quickChatHost, 292);
      break;
    }
    case 'quiet-report': {
      if (actor.sm.getFlags().sleeping || todoPanel.isOpen() || quickChat.isOpen()) {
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
          slot: 'work-terminal',
          forceShow: true
        });
        shown = (actor.getBubbleSeq?.() ?? 0) !== seqBefore && !actor.bubble.hidden;
      }
      if (shown && cmd.reportId !== undefined && cmd.reportId !== null) {
        api.ackQuietReport?.(cmd.reportId);
      }
      break;
    }
    case 'recovery-hint': {
      const hintText = cmd.text || '';
      if (hintText) {
        actor.showBubble(hintText, {
          durationMs: Math.max(6500, Number(cmd.durationMs) || 6500),
          slot: 'work-terminal',
          forceShow: true
        });
      }
      break;
    }
    case 'action': {
      const res = actor.sm.triggerExternalAction({
        action: cmd.action,
        oneShot: cmd.oneShot,
        durationMs: videoSafeDurationMs(cmd.action, cmd.durationMs)
      });
      if (res?.refused === 'sleeping') {
        actor.sayQuote('sleep_mumble', { force: true });
        return;
      }
      if (cmd.action === 'walk') {
        if (actor.isEdgePeeking?.()) {
          actor.clearEdgePeekNear?.();
          actor.physics.exitEdgePeek?.({ pullToDesktop: true });
        }
        const area = actor.physics.getCurrentArea();
        const st = actor.physics.getState();
        const dir = (st.x - area.x) > area.width * 0.5 ? -1 : 1;
        const targetX = Math.max(area.x + 12, Math.min(area.x + area.width - st.size - 12, st.x + dir * (160 + Math.random() * 200)));
        actor.startVideoWalk({ action: cmd.action, targetX });
      } else if (cmd.action === 'idol_cheer' || cmd.action === 'wave_glowstick') {
        const st = actor.physics.getState();
        particles.spawn('sparkle', margins.l + st.size / 2, margins.t + st.size * 0.3, 6);
        sfx.play('cheer');
      } else if (cmd.action === 'coin_sparkle') {
        const st = actor.physics.getState();
        particles.spawn('sparkle', margins.l + st.size / 2, margins.t + st.size * 0.3, 6);
        sfx.play('coin');
      }
      break;
    }
    case 'toggle-sleep': {
      actor.stopVideoWalk();
      const res = actor.sm.toggleSleep();
      actor.physics.stopWalk();
      if (res.sleeping) {
        if (actor.isEdgePeeking?.()) {
          actor.clearEdgePeekNear?.();
          actor.physics.exitEdgePeek?.({ pullToDesktop: true });
        }
        quickChat.close();
        todoPanel.setOpen(false);
        if (activeToy !== 'none') {
          activeToy = 'none';
          actor.sm.setToy('none');
          api.setToy('none');
        }
        sfx.play('sleep');
        actor.sayQuote('sleep', { force: true });
      } else if (res.kind !== 'sleep_cancel' && res.quoteKind !== null) {
        const said = actor.sayQuote('wake', { force: true });
        const quoteVoiceEnabled = Boolean(
          config?.voice?.enabled &&
          config?.voice?.quoteVoiceEnabled !== false &&
          typeof api.speakQuote === 'function'
        );
        if (!said?.spokeVoice && !quoteVoiceEnabled) {
          sfx.play('wake');
        }
      }
      break;
    }
    case 'set-sleep': {
      const wantSleep = Boolean(cmd.sleeping);
      if (wantSleep) {
        const changed = actor.sm.startSleep();
        if (!changed) break;
        actor.stopVideoWalk();
        actor.physics.stopWalk();
        if (actor.isEdgePeeking?.()) {
          actor.clearEdgePeekNear?.();
          actor.physics.exitEdgePeek?.({ pullToDesktop: true });
        }
        quickChat.close();
        todoPanel.setOpen(false);
        if (activeToy !== 'none') {
          activeToy = 'none';
          actor.sm.setToy('none');
          api.setToy('none');
        }
        sfx.play('sleep');
        actor.sayQuote('sleep', { force: true });
      } else {
        const changed = actor.sm.wakeUp();
        if (!changed) break;
        actor.stopVideoWalk();
        const said = actor.sayQuote('wake', { force: true });
        const quoteVoiceEnabled = Boolean(
          config?.voice?.enabled &&
          config?.voice?.quoteVoiceEnabled !== false &&
          typeof api.speakQuote === 'function'
        );
        if (!said?.spokeVoice && !quoteVoiceEnabled) {
          sfx.play('wake');
        }
      }
      break;
    }
    case 'set-lock':
      actor.sm.setLocked(cmd.lockId);
      break;
    case 'throw':
      actor.stopVideoWalk();
      if (actor.isEdgePeeking?.()) {
        actor.clearEdgePeekNear?.();
        actor.physics.exitEdgePeek?.({ pullToDesktop: false });
      }
      actor.physics.launch(cmd.vx ?? 600, cmd.vy ?? -800);
      break;
    case 'toggle-todo':
      if (!todoPanel.isOpen() && actor.sm.getFlags().sleeping) {
        break;
      }
      todoPanel.toggle();
      positionFloatingPanel(els.todoPanelEl, 274);
      break;
    case 'set-toy': {
      activeToy = ['coin', 'glowstick'].includes(cmd.toy) ? cmd.toy : 'none';
      toyWaveEnergy = 0;
      if (activeToy === 'none') toyCursor = null;
      else if (actor.isEdgePeeking?.()) {
        actor.clearEdgePeekNear?.();
        actor.physics.exitEdgePeek?.({ pullToDesktop: true });
      }
      actor.sm.setToy(activeToy);
      const primaryId = config?.pets?.[0]?.id || 'main';
      if (petId === primaryId) {
        if (activeToy === 'coin') {
          sfx.play('coin');
          actor.sayQuote('coin', { force: true });
        } else if (activeToy === 'glowstick') {
          sfx.play('cheer');
          actor.sayQuote('glowstick', { force: true });
        }
      }
      break;
    }
    case 'say': {
      if (actor.sm.getFlags().sleeping && !cmd.allowWhileSleeping) {
        break;
      }
      if (cmd.action) {
        const res = actor.sm.triggerExternalAction({
          action: cmd.action,
          oneShot: true,
          durationMs: videoSafeDurationMs(cmd.action, cmd.durationMs || 6000)
        });
        if (res?.ok === false || res?.refused === 'sleeping') {
          break;
        }
      }
      const vol = Number.isFinite(cmd.audioVolume)
        ? cmd.audioVolume
        : (Number.isFinite(config?.voice?.volume) ? config.voice.volume : 0.85);
      actor.showBubble(cmd.text, {
        durationMs: cmd.durationMs || 4400,
        memeUrl: cmd.memeUrl || null,
        bubbleId: cmd.bubbleId || null,
        voicePending: Boolean(cmd.voicePending),
        audioDataUrl: cmd.audioDataUrl || null,
        audioVolume: vol,
        voiceFailed: Boolean(cmd.voiceFailed),
        weather: cmd.weather || null,
        balance: cmd.balance || null,
        slot: cmd.slot || (cmd.weather ? 'env' : cmd.balance ? 'balance' : 'whisper')
      });
      break;
    }
    case 'work-status': {
      if (actor.cfg.workStatusEnabled === false) return;
      const isIdle = !cmd.level || cmd.level === 'idle';
      const isTerminal = ['success', 'error'].includes(cmd.level);
      const primaryId = config?.pets?.[0]?.id || 'main';
      const isAudioTarget = cmd.petId ? cmd.petId === petId : petId === primaryId;
      const vol = Number.isFinite(cmd.audioVolume)
        ? cmd.audioVolume
        : (Number.isFinite(config?.voice?.volume) ? config.voice.volume : 0.85);
      if (isIdle) {
        if (typeof actor.sm.stopWorkStatusGracefully === 'function') {
          actor.sm.stopWorkStatusGracefully();
        } else {
          actor.sm.clearWorkStatus?.();
          actor.sm.setWorkStatus({ action: null, level: 'idle' });
        }
        actor.setOngoingWorkBubble(null);
        if (actor.getBubbleSlot?.() === 'work') {
          actor.hideBubble({ suppressRestore: true });
        }
        break;
      }
      if (actor.sm.getFlags().sleeping) {
        break;
      }
      const accepted = actor.sm.setWorkStatus({
        action: cmd.action,
        level: cmd.level,
        durationMs: videoSafeDurationMs(cmd.action, cmd.durationMs)
      });
      if (!accepted) {
        break;
      }
      if (isTerminal) {
        actor.setOngoingWorkBubble(null);
      } else if (cmd.text) {
        const extraOpts = isAudioTarget && (cmd.audioDataUrl || cmd.voicePending || cmd.voiceFailed || cmd.bubbleId)
          ? {
              bubbleId: cmd.bubbleId || null,
              voicePending: Boolean(cmd.voicePending),
              audioDataUrl: cmd.audioDataUrl || null,
              voiceFailed: Boolean(cmd.voiceFailed),
              audioVolume: vol
            }
          : {};
        actor.setOngoingWorkBubble({ text: cmd.text, level: cmd.level }, extraOpts);
      }
      if (isTerminal && cmd.text && (!cmd.petId || cmd.petId === petId)) {
        actor.showBubble(cmd.text, {
          slot: 'work-terminal',
          durationMs: 10000,
          bubbleId: isAudioTarget ? (cmd.bubbleId || null) : null,
          voicePending: isAudioTarget ? Boolean(cmd.voicePending) : false,
          audioDataUrl: isAudioTarget ? (cmd.audioDataUrl || null) : null,
          voiceFailed: isAudioTarget ? Boolean(cmd.voiceFailed) : false,
          audioVolume: vol
        });
      }
      break;
    }
    case 'hook': {
      const isReset = cmd.level === 'idle' || cmd.level === 'reset' || cmd.action === 'idle';
      if (isReset) {
        let gracefulStopped = false;
        if (typeof actor.sm.stopWorkStatusGracefully === 'function') {
          gracefulStopped = Boolean(actor.sm.stopWorkStatusGracefully());
        } else {
          actor.sm.clearWorkStatus?.();
        }
        actor.setOngoingWorkBubble(null);
        actor.hideBubble({ suppressRestore: true });
        if (!actor.sm.getFlags().sleeping && cmd.action && !(gracefulStopped && cmd.action === 'idle')) {
          actor.sm.triggerExternalAction({
            action: cmd.action,
            oneShot: cmd.oneShot,
            durationMs: videoSafeDurationMs(cmd.action, cmd.durationMs)
          });
        }
        break;
      }
      if (actor.sm.getFlags().sleeping) {
        break;
      }
      const res = actor.sm.triggerExternalAction({
        action: cmd.action,
        oneShot: cmd.oneShot,
        durationMs: videoSafeDurationMs(cmd.action, cmd.durationMs)
      });
      if (res?.ok === false || res?.refused === 'sleeping') {
        break;
      }
      if (cmd.text) {
        actor.showBubble(cmd.text, { durationMs: Math.min(5500, cmd.durationMs || 4200) });
      } else {
        if (cmd.action === 'idol_cheer' || cmd.action === 'wave_glowstick' || cmd.level === 'success') {
          actor.sayQuote('hook_done');
        } else if (cmd.action === 'pout') {
          actor.sayQuote('hook_error');
        } else if (cmd.action === 'work_focus') {
          actor.sayQuote('work_focus');
        }
      }
      break;
    }
    case 'set-position':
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

  fxCtx.save();
  fxCtx.strokeStyle = 'rgba(249, 200, 98, 0.85)';
  fxCtx.lineWidth = 3.5;
  fxCtx.lineCap = 'round';
  fxCtx.setLineDash([7, 5]);
  fxCtx.beginPath();
  fxCtx.moveTo(curX, curY);
  fxCtx.lineTo(anchorX, anchorY);
  fxCtx.stroke();

  fxCtx.setLineDash([]);
  fxCtx.strokeStyle = 'rgba(136, 235, 220, 0.9)';
  fxCtx.lineWidth = 3;
  const tipX = anchorX + dx * 0.72;
  const tipY = anchorY + dy * 0.72;
  fxCtx.beginPath();
  fxCtx.moveTo(anchorX, anchorY);
  fxCtx.lineTo(tipX, tipY);
  fxCtx.stroke();
  fxCtx.fillStyle = '#88EBDC';
  fxCtx.beginPath();
  fxCtx.arc(tipX, tipY, 5, 0, Math.PI * 2);
  fxCtx.fill();
  fxCtx.restore();
}

function stepToyInteraction(dt, now, p, sz) {
  if (activeToy === 'none' || !toyCursor) {
    actor.sm.setToyEngaged(false);
    return;
  }
  // Decay cursor velocity smoothly every frame and zero it out when pointer stops moving
  if (now - toyCursor.t > 120) {
    toyCursor.vx = 0;
    toyCursor.vy = 0;
  } else {
    const decay = Math.exp(-dt * 12);
    toyCursor.vx *= decay;
    toyCursor.vy *= decay;
  }

  const petCx = p.x + sz / 2;
  const petCy = p.y + sz / 2;
  const dist = Math.hypot(toyCursor.x - petCx, toyCursor.y - petCy);

  if (activeToy === 'coin') {
    const engaged = dist < 520;
    actor.sm.setToyEngaged(engaged);
    if (engaged && dist > 46 && p.mode !== 'drag' && p.mode !== 'throw' && !actor.cfg.fixedEnabled) {
      actor.stopVideoWalk();
      actor.physics.chaseTargetX(toyCursor.x, 235);
    } else if (!engaged && p.mode === 'chase') {
      actor.physics.stopWalk();
    }
    if (dist <= 56 && now - lastCoinCatchAt > 1800) {
      lastCoinCatchAt = now;
      particles.spawn('sparkle', margins.l + sz / 2, margins.t + sz * 0.32, 9);
      actor.physics.impulseSquash(4.2);
      sfx.play('coin');
      actor.sayQuote('coin');
    }
  } else if (activeToy === 'glowstick') {
    const engaged = dist < 420;
    actor.sm.setToyEngaged(engaged);
    const speed = Math.hypot(toyCursor.vx || 0, toyCursor.vy || 0);
    if (engaged && speed > 260) {
      toyWaveEnergy = Math.min(2.0, toyWaveEnergy + dt * 2.8);
    } else {
      toyWaveEnergy = Math.max(0, toyWaveEnergy - dt * 1.4);
    }
    if (toyWaveEnergy >= 1.0 && now - lastGlowWaveAt > 1600) {
      lastGlowWaveAt = now;
      toyWaveEnergy = 0.2;
      particles.spawn('sparkle', margins.l + sz / 2, margins.t + sz * 0.25, 8);
      actor.physics.impulseSquash(-2.4);
      sfx.play('cheer');
      actor.sayQuote('glowstick');
    }
  }
}

function applyPetCollision(vx, vy, dx, dy, impactSpeed) {
  const fixedEnabled = Boolean(actor?.cfg?.fixedEnabled);
  if (typeof actor.physics.applyCollisionImpulse === 'function') {
    actor.physics.applyCollisionImpulse(vx, vy, dx, dy, { impactSpeed, fixedEnabled });
  } else if (!fixedEnabled) {
    actor.physics.applyCollision(vx, vy, dx, dy);
  }
}

function stepCrossWindowCollision(now, p) {
  if (config?.physics?.petCollision === false || p.mode === 'drag' || p.mode === 'edge_peek') return;
  const st = actor.physics.getState();
  const mySpeed = Math.hypot(st.vx, st.vy);
  const isActivelyMoving =
    p.mode === 'throw' ||
    p.mode === 'walk' ||
    p.mode === 'chase' ||
    Boolean(actor.getVideoWalk()) ||
    mySpeed > 40;
  if (!isActivelyMoving) return;

  const boxA = petBodyBox(st);

  for (const [otherId, other] of Object.entries(otherPets)) {
    if (otherId === petId || !other) continue;
    const lastAt = lastCollideAtByTarget.get(otherId) || 0;
    if (now - lastAt < 120) continue;

    const boxB = petBodyBox(other);
    if (!rectsOverlap(boxA, boxB)) continue;

    const otherSpeed = Math.hypot(other.vx || 0, other.vy || 0);
    // Avoid double-triggering from both windows: faster pet initiates, or lexicographical tie-breaker
    if (mySpeed < otherSpeed - 15) continue;
    if (Math.abs(mySpeed - otherSpeed) <= 15 && petId > otherId) continue;

    const push = overlapPush(boxA, boxB);
    const sepX = (push?.dx || 0) * 2;
    const sepY = (push?.dy || 0) * 2;
    const otherCfg = (config?.pets || []).find((c) => c.id === otherId);
    const hit = collidePets(
      { ...st, fixedEnabled: Boolean(actor.cfg.fixedEnabled) },
      { ...other, fixedEnabled: Boolean(otherCfg?.fixedEnabled) }
    );
    if (hit && hit.impactSpeed > 60) {
      lastCollideAtByTarget.set(otherId, now);
      actor.stopVideoWalk();
      applyPetCollision(hit.fvx, hit.fvy, sepX, sepY, hit.impactSpeed);
      api.reportCollide({
        targetPetId: otherId,
        sourcePetId: petId,
        vx: hit.hvx,
        vy: hit.hvy,
        dx: -sepX,
        dy: -sepY,
        impactSpeed: hit.impactSpeed
      });
      sfx.play('bounce', { intensity: Math.max(0.15, Math.min(1, (hit.impactSpeed - 60) / 1340)) });
      if (hit.impactSpeed > PET_COLLISION_DIZZY_SPEED) {
        actor.sm.onImpact(
          hit.impactSpeed,
          actor.skin?.pools?.impacts,
          config?.physics?.impactAnimEnabled !== false,
          PET_COLLISION_DIZZY_SPEED
        );
      }
    } else if (push && p.mode === 'throw' && !actor.cfg.fixedEnabled) {
      actor.physics.setPosition(st.x + sepX, st.y + sepY);
    }
  }
}

async function boot() {
  const data = await api.getBootstrap(petId);
  config = data.config;
  skinsById = data.skinsById || { [data.skin.id]: data.skin };
  desktop = data.desktop || desktop;

  const myPetCfg = data.petConfig || (config.pets || []).find((p) => p.id === petId) || config.pets?.[0] || {
    id: petId,
    name: '藤田ことね',
    skin: config.skin || 'casual',
    size: BASE_PET_SIZE
  };

  actor = createPetActor(myPetCfg, data.initialPosition);
  applyFontAndTheme();
  sfx.configure(config);
  sfx.setCustomSfx(actor.skin?.customSfx);

  api.onCommand(handleCommand);

  api.onCursor((pt) => {
    const now = performance.now();
    let vx = 0;
    let vy = 0;
    if (toyCursor) {
      const dt = Math.max(0.008, (now - toyCursor.t) / 1000);
      if (dt < 0.25) {
        vx = (pt.x - toyCursor.x) / dt;
        vy = (pt.y - toyCursor.y) / dt;
      }
    }
    toyCursor = { x: pt.x, y: pt.y, vx, vy, t: now };
  });

  api.onPointerLeft(() => {
    hovered = false;
    lastSentInteractive = false;
    if (typeof api.onEdgeProximity !== 'function' || !actor?.isEdgePeekHover?.()) {
      actor?.clearEdgePeekNear?.();
    }
    actor?.hideTip();
  });

  api.onEdgeProximity?.(({ near } = {}) => {
    if (!actor) return;
    if (actor.isEdgePeeking()) {
      actor.setEdgePeekProximity?.(Boolean(near), { allowGreet: true });
    } else {
      actor.clearEdgePeekNear?.();
    }
  });

  api.onFlightStates((states) => {
    otherPets = states || {};
  });

  api.onPetHit((payload = {}) => {
    if (!actor || actor.physics.getState().mode === 'drag' || actor.cfg.fixedEnabled) return;
    const now = performance.now();
    const { vx = 0, vy = 0, impactSpeed = 0, sourcePetId } = payload;
    let dx = Number.isFinite(payload.dx) ? payload.dx : 0;
    let dy = Number.isFinite(payload.dy) ? payload.dy : 0;

    if (sourcePetId) {
      lastCollideAtByTarget.set(sourcePetId, now);
    }

    const myBox = petBodyBox(actor.physics.getState());
    for (const [otherId, other] of Object.entries(otherPets)) {
      if (otherId === petId || !other) continue;
      const otherBox = petBodyBox(other);
      if (rectsOverlap(myBox, otherBox)) {
        lastCollideAtByTarget.set(otherId, now);
        if (dx === 0 && dy === 0) {
          const push = overlapPush(myBox, otherBox);
          if (push) {
            dx = push.dx * 2;
            dy = push.dy * 2;
          }
        }
      }
    }

    actor.stopVideoWalk();
    applyPetCollision(vx, vy, dx, dy, impactSpeed);
    if (impactSpeed > PET_COLLISION_DIZZY_SPEED) {
      actor.sm.onImpact(
        impactSpeed,
        actor.skin?.pools?.impacts,
        config?.physics?.impactAnimEnabled !== false,
        PET_COLLISION_DIZZY_SPEED
      );
    }
  });

  api.onConfigUpdate((nextCfg) => {
    config = nextCfg;
    applyFontAndTheme();
    sfx.configure(config);
    const mine = (config.pets || []).find((p) => p.id === petId);
    if (mine && actor) {
      actor.updateConfig(mine);
    }
    if (!config.showBubbles) {
      actor?.hideBubble({ suppressRestore: true, immediate: true });
    }
  });

  api.onSkinUpdate((payload) => {
    if (payload?.skin) {
      skinsById[payload.skin.id] = payload.skin;
      if (actor && (!payload.petId || payload.petId === petId || actor.cfg.skin === payload.skin.id)) {
        actor.skin = payload.skin;
        actor.applySkinGroundOffset?.(payload.skin);
        actor.animPlayer.setSkin(payload.skin);
        sfx.setCustomSfx(payload.skin.customSfx);
      }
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

  api.onDesktopGeometry((geo) => {
    if (!geo) return;
    const prevHull = desktop?.hull;
    desktop = geo;
    lastSentBoundsKey = '';
    lastSentFlightKey = '';
    if (actor) {
      const st = actor.physics.getState();
      actor.physics.setDesktopGeometry({
        areas: geo.areas,
        panels: geo.panels,
        confineToScreen: Boolean(config?.confineToScreen)
      });
      // Rebase hull-relative coords when monitor hotplug shifts hull origin (dsh-pet rebaseCenter parity)
      if (
        prevHull &&
        geo.hull &&
        st.mode !== 'drag' &&
        st.mode !== 'throw' &&
        (prevHull.x !== geo.hull.x || prevHull.y !== geo.hull.y)
      ) {
        actor.physics.setPosition(
          st.x + (prevHull.x - geo.hull.x),
          st.y + (prevHull.y - geo.hull.y),
          { clampToScreen: true }
        );
      }
    }
  });

  api.onTodosUpdated((todos) => todoPanel.setTodos(todos));

  if (petId === 'main') {
    setTimeout(() => actor?.sayQuote('welcome', { force: true, durationMs: 4800 }), 450);
  }

  let lastFrame = performance.now();
  let rafId = null;
  let powerPaused = false;
  let lastOneShotToken = null;
  let lastPlaybackRate = 1.0;
  let breathPhase = 0;
  let smoothedBreathAmp = 0;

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
    const dt = Math.min(0.05, Math.max(0.001, (now - lastFrame) / 1000));
    lastFrame = now;

    if (!actor) {
      rafId = requestAnimationFrame(frame);
      return;
    }

    // 1. Step video-timeline-synced walking (smoothstep ease-in-out + degraded static PNG fallback) + physics
    const vw = actor.getVideoWalk();
    if (vw) {
      const rawProg = typeof actor.animPlayer.getVideoProgressFor === 'function'
        ? actor.animPlayer.getVideoProgressFor(vw.action)
        : (actor.animPlayer.getCurrentAction() === vw.action ? actor.animPlayer.getVideoProgress() : null);
      let frac = null;
      if (rawProg !== null && rawProg !== undefined) {
        if (typeof rawProg === 'number' && Number.isFinite(rawProg)) {
          const details = actor.animPlayer.getVideoProgress?.(vw.action);
          if (details && Number.isFinite(details.duration) && details.duration > 0) {
            const curTime = rawProg * details.duration;
            // Only cut legacy mirrored `walk` early at 4.45s so hairpins never appear mirrored;
            // dedicated unmirrored `walk_left.webm` plays all the way to its canonical 5.21s standing finish!
            if (vw.action === 'walk' && vw.targetX < vw.startX && curTime >= 4.45) {
              actor.physics.setPosition(vw.targetX, actor.physics.getState().y);
              actor.stopVideoWalk();
              actor.sm.onClipEnded(vw.action);
              frac = null;
            } else {
              const travelWin = Math.max(0.2, details.duration - vw.leadSec - vw.tailSec);
              if (curTime <= vw.leadSec) frac = 0;
              else if (curTime >= details.duration - vw.tailSec) frac = 1;
              else frac = (curTime - vw.leadSec) / travelWin;
            }
          } else {
            frac = Math.max(0, Math.min(1, rawProg));
          }
        } else if (typeof rawProg === 'object' && Number.isFinite(rawProg.duration) && rawProg.duration > 0) {
          const travelWin = Math.max(0.2, rawProg.duration - vw.leadSec - vw.tailSec);
          if (rawProg.currentTime <= vw.leadSec) frac = 0;
          else if (rawProg.currentTime >= rawProg.duration - vw.tailSec) frac = 1;
          else frac = (rawProg.currentTime - vw.leadSec) / travelWin;
        }
      } else if (!actor.animPlayer.isCurrentVideoActive() && actor.animPlayer.getCurrentAction() === vw.action) {
        // Degraded static PNG / procedural fallback: travel smoothly over duration instead of freezing 6s and teleporting
        const dur = Math.max(800, Number(vw.durationMs) || 6000);
        const elapsed = Math.max(0, now - (vw.startedAt || now));
        frac = Math.max(0, Math.min(1, elapsed / dur));
      }
      if (frac !== null) {
        const t = Math.max(0, Math.min(1, frac));
        const eased = t * t * (3 - 2 * t);
        const nextX = vw.startX + (vw.targetX - vw.startX) * eased;
        actor.physics.setPosition(nextX, actor.physics.getState().y);
      }
    }

    const p = actor.physics.step(dt);
    const sz = actor.physics.getState().size;
    const flightSpeed = Math.hypot(p.vx, p.vy);

    if (p.events.impactSpeed > 260) {
      const intensity = Math.max(0, Math.min(1, (p.events.impactSpeed - 260) / 1340));
      if (now - lastBounceSfxAt > 90) {
        lastBounceSfxAt = now;
        sfx.play('bounce', { intensity });
      }
      const dizzy = actor.sm.onImpact(
        p.events.impactSpeed,
        actor.skin?.pools?.impacts,
        config?.physics?.impactAnimEnabled !== false
      );
      if (dizzy) {
        particles.spawn('sparkle', margins.l + sz / 2, margins.t + 40, 5);
      }
    }

    // 2. Cross-window multi-pet elastic collision
    stepCrossWindowCollision(now, p);

    // 3. Per-pet interactive toys
    stepToyInteraction(dt, now, p, sz);

    // 4. Resolve state machine & apply transforms
    const isVideoWalking = Boolean(actor.getVideoWalk());
    const curPlayedAct = actor.animPlayer.getCurrentAction();
    const hasIdleVideo =
      actor.skin?.actions?.idle?.mode === 'video' &&
      (curPlayedAct !== 'idle' || actor.animPlayer.isCurrentVideoActive());

    const edgePeekSide = actor.getEdgePeekSide(p);
    if (!edgePeekSide && actor.isEdgePeekHover?.()) {
      actor.clearEdgePeekNear?.();
    }
    const edgePeekHover = Boolean(edgePeekSide && actor.isEdgePeekHover?.());
    const resolved = actor.sm.resolve({
      walking: isVideoWalking || p.mode === 'walk' || p.mode === 'chase',
      thrown: p.mode === 'throw',
      flightSpeed,
      nearEdge: p.edge,
      edgePeekSide,
      edgePeekHover,
      speaking: actor.isVoicePlaying(),
      enableWander: Boolean(config?.enableWander),
      fixedEnabled: Boolean(actor.cfg.fixedEnabled),
      facing: p.facing,
      actions: actor.skin?.actions,
      pools: actor.skin?.pools,
      weights: config?.animationWeights,
      hasIdleVideo
    });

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

    const targetAct = actor.getVideoWalk()?.action || resolved.action;
    const fromTurn = (curPlayedAct === 'turn' || prevActiveVidAct === 'turn') && targetAct !== 'turn';
    const videoToVideo = Boolean(prevActiveVidAct && targetAct !== prevActiveVidAct && actor.skin?.actions?.[targetAct]?.mode === 'video');
    const dangleSpec = actor.skin?.actions?.dangle;
    const inAirDangle = targetAct === 'dangle' && (p.mode === 'drag' || p.mode === 'throw');
    const shouldContinueCurrent = Boolean(resolved.continueCurrent) || (targetAct === 'dangle' && curPlayedAct === 'dangle');
    actor.animPlayer.setAction(targetAct, {
      forceLoop: actor.resolveExplicitForceLoop(targetAct, resolved.forceLoop),
      forceRestart: shouldContinueCurrent ? false : oneShotChanged,
      fastReveal: inAirDangle,
      instantReveal: fromTurn || videoToVideo,
      notifyReady: true,
      startSec: (targetAct === 'dangle' && !shouldContinueCurrent)
        ? dangleSpec?.startSec
        : (targetAct === 'walk' && curFacing < 0 && curPlayedAct !== 'walk' ? 0.25 : undefined),
      holdLoop: targetAct === 'dangle' ? (inAirDangle ? (dangleSpec?.holdLoop || null) : null) : null
    });
    actor.animPlayer.tickHoldLoop();

    // Dynamic playback pacing:
    //   - Thrown flight: scale smoothly (1.0x -> 1.75x) with speed
    //   - Gentle-drop dangle landing & recovery:
    //     * On release, finishPointer immediately seeks < holdEnd (6.00s I-frame) straight to downward descent
    //     * Foot-down descent (< touchdownSec, 6.00s -> 6.92s) plays briskly at 1.35x (~0.68s touchdown!)
    //     * Soft plush touchdown squash (0.915, 220ms) + 3 subtle foot sparkles fire right at touchdownSec (6.92s)
    //     * Standing recovery (>= touchdownSec, 6.92s -> 8.00s) plays smoothly at 0.95x (~1.1s natural recovery)
    //   - Everything else: crisp 1.0x
    let desiredRate = 1.0;
    if (p.mode === 'throw') {
      desiredRate = 1.0 + Math.min(flightSpeed / 1400, 1) * 0.75;
      actor.resetDangleLandingState?.();
    } else if (targetAct === 'dangle' && !inAirDangle) {
      const dProg = actor.animPlayer.getVideoProgress?.('dangle');
      const holdEnd = Array.isArray(dangleSpec?.holdLoop) ? Number(dangleSpec.holdLoop[1]) : 6.0;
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
          actor.animPlayer.seekCurrentTo?.(holdEnd);
          desiredRate = 1.35;
        } else if (dProg.currentTime < touchdownSec) {
          desiredRate = 1.35;
        } else {
          desiredRate = 0.95;
          if (!actor.isDangleTouchdownSquashed?.()) {
            actor.markDangleTouchdownSquashed?.();
            // Soft 8.5% plush touchdown compression (scaleY -> 0.915, 220ms) + 3 subtle sparkles at her feet
            actor.physics.triggerSquash(0.915, 220);
            particles.spawn('sparkle', margins.l + sz / 2, margins.t + sz * 0.88, 3);
          }
        }
      }
    } else {
      actor.resetDangleLandingState?.();
    }
    if (Math.abs(desiredRate - lastPlaybackRate) > 0.015 || (desiredRate === 1.0 && lastPlaybackRate !== 1.0)) {
      lastPlaybackRate = desiredRate;
      actor.animPlayer.setPlaybackRate?.(desiredRate);
    }

    const videoActive = actor.animPlayer.isCurrentVideoActive();
    const spec = actor.animPlayer.getActionSpec(targetAct);
    const isVideoIdle = videoActive && targetAct === 'idle';
    const breathSpeed = resolved.sleeping
      ? 1.55
      : (targetAct === 'idol_cheer' || targetAct === 'wave_glowstick')
        ? 5.8
        : (targetAct === 'edge_peek_rest' || targetAct === 'edge_peek_rest_left' || targetAct === 'edge_cling_open' || targetAct === 'edge_cling_blink')
          ? 1.9
          : isVideoIdle
            ? 2.15
            : 2.7;
    breathPhase = (breathPhase + dt * breathSpeed) % (Math.PI * 2);
    const breathAmp = videoActive
      ? (isVideoIdle ? 0.006 : 0)
      : (spec.breathAmp ?? 0.024);
    // Smoothly ramp breath amplitude so switching idle <-> action NEVER causes an instantaneous scale pop!
    const breathEase = 1 - Math.exp(-dt * 5.5);
    smoothedBreathAmp += (breathAmp - smoothedBreathAmp) * breathEase;
    if (smoothedBreathAmp < 0.00015 && breathAmp === 0) {
      smoothedBreathAmp = 0;
      breathPhase = 0;
    }
    const breath = Math.sin(breathPhase) * smoothedBreathAmp;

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

    const tiltDeg = Number.isFinite(p.tiltDeg) ? p.tiltDeg : (Number.isFinite(p.tilt) ? p.tilt : 0);

    // Pet stays anchored at (margins.l, margins.t) inside its own local window; OS window moves in hull-CSS space!
    // Use the ACTUALLY displayed action (video or image) for flipX so horizontal mirroring NEVER flips before reveal!
    const displayedAct = actor.animPlayer.getDisplayedAction?.() || targetAct;
    actor.root.style.transform = `translate3d(${(margins.l + poutJitter).toFixed(1)}px, ${(margins.t + p.hopY + cheerBounce).toFixed(1)}px, 0)`;
    actor.applyVisualTransform({ tiltDeg, baseScaleX, scaleY: sy, targetAct: displayedAct, edgePeekSide }, curFacing);

    const s = desktop?.scale || 1;
    const hull = desktop?.hull || { x: 0, y: 0 };
    const { winCssW, winCssH } = getWinCssDims(sz);
    const winX = (p.x + hull.x - margins.l) * s;
    const winY = (p.y + hull.y - margins.t) * s;
    const winW = winCssW * s;
    const winH = winCssH * s;
    const boundsKey = `${Math.round(winX)},${Math.round(winY)},${Math.round(winW)},${Math.round(winH)}`;
    const flightKey = `${Math.round(p.x)},${Math.round(p.y)},${Math.round(p.vx)},${Math.round(p.vy)},${sz}`;
    const boundsChanged = boundsKey !== lastSentBoundsKey;
    if (boundsChanged || flightKey !== lastSentFlightKey) {
      lastSentBoundsKey = boundsKey;
      lastSentFlightKey = flightKey;
      api.setWindowBounds({
        petId,
        winX,
        winY,
        winW,
        winH,
        bodyX: p.x,
        bodyY: p.y,
        size: sz,
        vx: p.vx,
        vy: p.vy
      });
    }

    if (!actor.bubble.hidden && (boundsChanged || p.mode === 'drag' || p.mode === 'throw' || p.mode === 'walk' || p.mode === 'chase' || p.mode === 'edge_peek' || isVideoWalking)) {
      actor.alignBubble();
    }

    positionFloatingPanel(els.todoPanelEl, 274);
    positionFloatingPanel(els.quickChatHost, 292);
    particles.stepAndRender(dt);
    drawSlingshotBand({ ...p, size: sz });

    const hitStructKey = `${sz}|${actor.isDragging() ? 1 : 0}|${edgePeekSide || ''}|${actor.bubble.hidden ? 0 : 1}|${els.todoPanelEl.hidden ? 0 : 1}|${els.quickChatHost.hidden ? 0 : 1}|${boundsKey}`;
    if (hitStructKey !== lastHitStructKey || now - lastHitReportAt >= 200) {
      lastHitStructKey = hitStructKey;
      reportHitRegionsNow();
    }

    // 5. Report per-pet runtime state to main process
    const flags = actor.sm.getFlags();
    const curAction = actor.animPlayer.getCurrentAction() || 'idle';
    const isDrag = actor.isDragging();
    const stateKey = `${curAction}|${flags.sleeping}|${isDrag}|${activeToy}|${actor.getBubbleText()}|${todoPanel.isOpen()}`;
    if (stateKey !== lastReportedStateKey) {
      lastReportedStateKey = stateKey;
      api.reportRuntimeState({
        petId,
        action: curAction,
        sleeping: flags.sleeping,
        dragging: isDrag,
        activeToy,
        bubbleText: actor.getBubbleText(),
        todoOpen: todoPanel.isOpen()
      });
    }

    // Persist position only when coordinates actually changed (zero idle disk thrashing)
    if (now - lastReportedPosAt > 3000) {
      lastReportedPosAt = now;
      if (p.mode === 'idle') {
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
