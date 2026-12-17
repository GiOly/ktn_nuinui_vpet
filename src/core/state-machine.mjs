/**
 * Priority-based action & mood state machine aligned with dsh-pet seamless video chaining.
 * Key behaviors:
 *   - Seamless onended chaining for video clips (idle.webm ends -> immediately rolls next weighted clip!)
 *   - Sleep-safe dragging (dragging moves sleeping Kotone gently without waking or switching away from sleep_loop)
 *   - Single-click / S-key wakes sleeping Kotone via sleep_wake -> idle; external interrupts refuse while sleeping
 *   - Move actions carry exact action name (walk) + leadSec/tailSec params for video-synced movement
 */

import { ACTION_PRIORITY } from './constants.mjs';
import { DEFAULT_WEIGHTS, pickNonRepeating, rollNextWeightedAnimation } from './animation-scheduler.mjs';

const SLEEP_WAKE_DOUBLE_TAP_MS = 650;
const SLEEP_CANCEL_WAKE_THRESHOLD_MS = 2200;
const GENTLE_PAT_MIN_GAP_MS = 900;
const GENTLE_PAT_MAX_GAP_MS = 18_000;
const TAP_COMBO_ABSORB_MS = 1400;
const VOICE_RELAY_MIN_REMAINING_MS = 2800;
const VOICE_RELAY_MAX_CHAIN = 3;
const EDGE_PEEK_GREET_COOLDOWN_MS = 250;
const DRAG_SUSTAINED_DEFAULT_MS = 2500;
const DRAG_QUOTE_COOLDOWN_MS = 25_000;
const DIZZY_QUOTE_COOLDOWN_MS = 18_000;

export const VOICE_SYNC_MIN_RATE = 0.86;
export const VOICE_SYNC_MAX_RATE = 1.15;

/**
 * Computes a smooth, natural video playbackRate so a finite character animation
 * finishes in lockstep with active voice audio duration within natural [0.86x, 1.15x]
 * bounds, ramping smoothly even on the initial sync frame to eliminate velocity snaps.
 */
export function computeVoiceSyncPlaybackRate({
  videoDuration,
  videoTime = 0,
  audioDuration,
  audioTime = 0,
  prevRate = 1.0,
  wasVoiceSynced = false
} = {}) {
  const vDur = Number(videoDuration);
  const vCur = Math.max(0, Number(videoTime) || 0);
  if (!Number.isFinite(vDur) || vDur <= 0.2) return 1.0;

  const safePrev = Number.isFinite(Number(prevRate))
    ? Math.max(VOICE_SYNC_MIN_RATE, Math.min(VOICE_SYNC_MAX_RATE, Number(prevRate)))
    : 1.0;
  const vRem = Math.max(0.05, vDur - vCur);
  const aDur = Number(audioDuration);
  const aCur = Math.max(0, Number(audioTime) || 0);
  const hasActiveAudio = Number.isFinite(aDur) && aDur > 0.1 && aCur < aDur - 0.05;

  if (!hasActiveAudio) {
    // Voice finished slightly earlier than the clip -> gently breeze to idle without cutting mid-motion
    if (wasVoiceSynced && vRem > 0.35) {
      const breezeTarget = Math.min(VOICE_SYNC_MAX_RATE, 1.12);
      return safePrev + (breezeTarget - safePrev) * 0.22;
    }
    return wasVoiceSynced ? safePrev : 1.0;
  }

  const aRem = Math.max(0.05, aDur - aCur);
  // Hold the locked rate during the final 0.45s so pre-cued idle handoff never jitters
  if (vRem <= 0.45) {
    return wasVoiceSynced ? safePrev : 1.0;
  }

  const ideal = Math.max(VOICE_SYNC_MIN_RATE, Math.min(VOICE_SYNC_MAX_RATE, vRem / aRem));
  const step = wasVoiceSynced ? 0.2 : 0.26;
  return safePrev + (ideal - safePrev) * step;
}

/**
 * Prop-free emotion/style -> speaking gesture mapping so spoken quotes ALWAYS match
 * Kotone's facial expression and body language (e.g. Shy -> shy_blush, Angry -> pout,
 * Warm/Inner/Whisper -> whisper_1/whisper_2, Happy -> happy_pat/idle_wave).
 */
export const SPEAKING_STYLE_ACTIONS = Object.freeze({
  shy: Object.freeze(['shy_blush']),
  angry: Object.freeze(['pout']),
  happy: Object.freeze(['happy_pat', 'idle_wave']),
  excited: Object.freeze(['idle_wave', 'idol_wink_kiss', 'happy_pat']),
  playful: Object.freeze(['whisper_2', 'idle_wave']),
  warm: Object.freeze(['whisper_1', 'idle_wave']),
  whisper: Object.freeze(['whisper_1', 'whisper_2']),
  inner: Object.freeze(['whisper_1', 'whisper_2']),
  sad: Object.freeze(['whisper_1', 'whisper_2']),
  troubled: Object.freeze(['whisper_1', 'whisper_2']),
  neutral: Object.freeze(['whisper_1', 'whisper_2']),
  surprised: Object.freeze(['whisper_2', 'pout'])
});

export function pickActionForSpeakingStyle(style, { actions = null, pools = null, lastAction = null, random = Math.random } = {}) {
  const hasAction = (id) => Boolean(id && (!actions || Object.prototype.hasOwnProperty.call(actions, id)));
  const norm = typeof style === 'string' ? style.trim().toLowerCase() : '';
  if (norm && SPEAKING_STYLE_ACTIONS[norm]) {
    const matched = SPEAKING_STYLE_ACTIONS[norm].filter(hasAction);
    if (matched.length > 0) {
      return pickNonRepeating(matched, lastAction, random) || matched[0];
    }
  }
  const whisperPool = Array.isArray(pools?.events?.whisper) && pools.events.whisper.length > 0
    ? pools.events.whisper.filter(hasAction)
    : [];
  if (whisperPool.length > 0) {
    return pickNonRepeating(whisperPool, lastAction, random) || whisperPool[0];
  }
  const fallback = ['whisper_1', 'whisper_2', 'idle_wave', 'happy_pat'].filter(hasAction);
  if (fallback.length > 0) {
    return pickNonRepeating(fallback, lastAction, random) || fallback[0];
  }
  return 'idle_wave';
}

export function createStateMachine({ clock = Date.now, random = Math.random, initialNearEdge = null, skin = null } = {}) {
  let currentSkin = skin || null;
  let sleeping = false;
  let sleepStage = null; // 'sleep_start' | 'sleep_loop' | 'sleep_wake' | null
  let sleepStartedAt = 0;
  let sleepStageUntil = 0;
  let lastSleepTapAt = -Infinity;

  let dragging = false;
  let dragStartedAt = 0;
  let lastDangleQuoteAt = -Infinity;
  let lastDizzyQuoteAt = -Infinity;
  let pendingImpact = null; // { action, speed, at } deferred airborne impact until landing

  let oneShot = null; // { action, until, token, priority, continueCurrent }
  let lastTapOneShot = null; // { action, kind, startedAt, token } for 1400ms combo absorption
  let pinnedAction = null;
  let thinkingAction = null; // { action: 'work_thinking', until }
  let speakingAction = null;
  let speakingActionUntil = 0;
  let suppressVoiceUntilSilent = false;
  let voiceRelayCount = 0;
  let lastSpeakingAction = null;
  let ambientAction = null; // { action, kind, until, moveParams, isVideo }
  let lastAmbientAction = null;
  let lastClickAction = null;
  let activeMoveAction = 'walk';
  let consecutiveIdleCount = 0;
  let nextAmbientAt = clock() + 5500;
  let nextBlinkAt = clock() + 3200;
  let blinkUntil = 0;
  let pendingChainRoll = false; // set on video clip `ended` for zero-gap dsh-pet chaining
  let pendingFlipAfterTurn = false; // dsh-pet parity: flip facing AFTER turn clip finishes
  let pendingWander = null; // { moveParams, moveAction, expiresAt } preserves move roll across onClipEnded -> frame resolve
  let preRolledIdleNext = null; // pre-rolled weighted decision for idle -> next clip pre-decoding (0ms EOF freeze!)
  let preRolledWhisperNext = null; // pre-rolled next whisper clip while voice is still playing
  let preRolledWhisperStyle = null; // normalized style that produced preRolledWhisperNext
  let lastNearEdge = initialNearEdge || null;
  let lastEdgePeekAt = -Infinity;
  let edgePeekActiveSide = null;
  let edgePeekGlancing = false;
  let edgePeekGlanceUntil = 0;
  let nextEdgeGlanceAt = 0;
  let nextEdgeBlinkAt = 0;
  let edgeBlinkUntil = 0;
  let edgePeekGreeted = false;
  let edgePeekGreetAction = null;
  let edgePeekGreetCooldownUntil = 0;

  function scheduleNextEdgeGlance(now) {
    nextEdgeGlanceAt = now + 16000 + Math.floor(random() * 14000);
  }

  function scheduleNextEdgeBlink(now) {
    nextEdgeBlinkAt = now + 3000 + Math.floor(random() * 2400);
  }

  let tapTimestamps = [];
  let gentlePatStreak = 0;
  let lastGentlePatAt = -Infinity;
  let tokenCounter = 0;

  function clearPreRolls() {
    preRolledIdleNext = null;
    preRolledWhisperNext = null;
    preRolledWhisperStyle = null;
  }

  function pickGentleVoiceRelay(actions, excludeAction) {
    const hasAction = (id) => Boolean(id && (!actions || Object.prototype.hasOwnProperty.call(actions, id)));
    const gentlePool = ['whisper_1', 'whisper_2'].filter(hasAction);
    if (gentlePool.length === 0) return null;
    return pickNonRepeating(gentlePool, excludeAction || lastSpeakingAction, random) || gentlePool[0];
  }

  function resolveEdgeClingSet(side, effActions) {
    const useLeftDedicated = Boolean(
      side === 'left' &&
      effActions &&
      (effActions.edge_cling_left_open || effActions.edge_cling_left)
    );
    return {
      video: useLeftDedicated && effActions?.edge_cling_left ? 'edge_cling_left' : 'edge_cling',
      open: useLeftDedicated && effActions?.edge_cling_left_open ? 'edge_cling_left_open' : 'edge_cling_open',
      blink: useLeftDedicated && effActions?.edge_cling_left_blink ? 'edge_cling_left_blink' : 'edge_cling_blink'
    };
  }

  function rollIdleDecision({
    nearEdge = null,
    effPools = null,
    weights = DEFAULT_WEIGHTS,
    fixedEnabled = false,
    enableWander = true,
    facing = 1,
    mirrored = false,
    context = null
  } = {}) {
    if (nearEdge && lastAmbientAction !== 'edge_peek' && random() < 0.12) {
      return { kind: 'edge_peek', action: 'edge_peek' };
    }
    if (effPools) {
      return rollNextWeightedAnimation(effPools, {
        weights,
        fixedEnabled: fixedEnabled || !enableWander,
        facing,
        mirrored: Boolean(mirrored),
        consecutiveIdleCount,
        lastAction: lastAmbientAction,
        random,
        context: context || null
      });
    }
    const roll = random();
    if (nearEdge && roll < 0.45) {
      return { kind: 'fallback_edge_peek', action: 'edge_peek' };
    }
    if (enableWander && !fixedEnabled && roll < 0.78) {
      return { kind: 'move', action: 'walk', moveParams: null };
    }
    return { kind: 'idle', action: 'idle' };
  }

  function setOneShot(action, durationMs = 14000, { force = false, continueCurrent = false, fromTap = false } = {}) {
    const now = clock();
    const prio = ACTION_PRIORITY[action] ?? 50;
    if (!force && oneShot && now < oneShot.until && oneShot.priority > prio) {
      return null;
    }
    const token = ++tokenCounter;
    oneShot = { action, until: now + durationMs, token, priority: prio, continueCurrent: Boolean(continueCurrent) };
    if (!fromTap) {
      lastTapOneShot = null;
    }
    speakingAction = null;
    speakingActionUntil = 0;
    ambientAction = null;
    pendingChainRoll = false;
    pendingWander = null;
    pendingFlipAfterTurn = false;
    consecutiveIdleCount = 0;
    clearPreRolls();
    return token;
  }

  function clearOneShot(token) {
    if (!oneShot) return false;
    if (token !== undefined && oneShot.token !== token) return false;
    oneShot = null;
    lastTapOneShot = null;
    return true;
  }

  function setActiveMoveAction(actionId) {
    if (typeof actionId === 'string' && actionId.trim()) {
      activeMoveAction = actionId.trim();
    }
  }

  function clearPendingWander() {
    pendingWander = null;
  }

  /**
   * Called by anim-player when a non-looping video/frames clip finishes cleanly on its last frame.
   * Immediately queues the next weighted animation roll so there is ZERO mid-clip cut or gap!
   * Supports long-voice gentle relay (`remainingVoiceMs > 2800`) into `whisper_1` / `whisper_2`.
   */
  function onClipEnded(actionId, opts = {}) {
    const remainingVoiceMs = Math.max(0, Number(opts?.remainingVoiceMs) || 0);
    const effActions = opts?.actions || currentSkin?.actions || null;
    if (actionId !== 'idle') {
      preRolledIdleNext = null;
    }
    if (sleepStage === 'sleep_start' && actionId === 'sleep_start') {
      sleepStage = 'sleep_loop';
      consecutiveIdleCount = 0;
      clearPreRolls();
      return true;
    }
    if (sleepStage === 'sleep_wake' && actionId === 'sleep_wake') {
      sleepStage = null;
      pendingChainRoll = false;
      consecutiveIdleCount = 0;
      clearPreRolls();
      return true;
    }
    if (oneShot && (oneShot.action === actionId || (oneShot.action === 'walk' && actionId === 'walk_left'))) {
      const endedOneShotAction = oneShot.action;
      oneShot = null;
      lastTapOneShot = null;
      if (endedOneShotAction === 'walk' || actionId === 'walk_left') {
        activeMoveAction = 'walk';
      }
      if (
        opts?.allowVoiceRelay === true &&
        remainingVoiceMs > VOICE_RELAY_MIN_REMAINING_MS &&
        voiceRelayCount < VOICE_RELAY_MAX_CHAIN &&
        endedOneShotAction !== 'dangle' &&
        endedOneShotAction !== 'bounce_dizzy' &&
        endedOneShotAction !== 'walk'
      ) {
        const relay = (preRolledWhisperNext && (!effActions || Object.prototype.hasOwnProperty.call(effActions, preRolledWhisperNext)))
          ? preRolledWhisperNext
          : pickGentleVoiceRelay(effActions, actionId);
        if (relay) {
          speakingAction = relay;
          speakingActionUntil = clock() + 14000;
          lastSpeakingAction = relay;
          suppressVoiceUntilSilent = false;
          voiceRelayCount += 1;
          preRolledWhisperNext = null;
          preRolledWhisperStyle = null;
          pendingChainRoll = false;
          return true;
        }
      }
      preRolledWhisperNext = null;
      preRolledWhisperStyle = null;
      // dsh-pet parity: interaction/event clips ALWAYS return to idle once before rolling random chain
      pendingChainRoll = false;
      return true;
    }
    if (speakingAction && speakingAction === actionId) {
      if (
        remainingVoiceMs > VOICE_RELAY_MIN_REMAINING_MS &&
        voiceRelayCount < VOICE_RELAY_MAX_CHAIN
      ) {
        const relay = (preRolledWhisperNext && (!effActions || Object.prototype.hasOwnProperty.call(effActions, preRolledWhisperNext)))
          ? preRolledWhisperNext
          : pickGentleVoiceRelay(effActions, actionId);
        if (relay) {
          speakingAction = relay;
          speakingActionUntil = clock() + 14000;
          lastSpeakingAction = relay;
          suppressVoiceUntilSilent = false;
          voiceRelayCount += 1;
          preRolledWhisperNext = null;
          preRolledWhisperStyle = null;
          pendingChainRoll = false;
          return true;
        }
      }
      speakingAction = null;
      speakingActionUntil = 0;
      // Single-animation-per-utterance invariant: after the speaking gesture finishes,
      // return calmly to idle instead of firing a second 6s gesture on trailing short audio!
      suppressVoiceUntilSilent = true;
      preRolledWhisperNext = null;
      preRolledWhisperStyle = null;
      pendingChainRoll = false;
      return true;
    }
    if (ambientAction && (ambientAction.action === actionId || (ambientAction.action === 'walk' && actionId === 'walk_left'))) {
      // Never flip facing after turn so Kotone's hairpins & front-facing clips stay unmirrored
      ambientAction = null;
      if (actionId === 'walk' || actionId === 'walk_left') {
        activeMoveAction = 'walk';
      }
      preRolledWhisperNext = null;
      preRolledWhisperStyle = null;
      // Always return to calm idle for at least one full idle clip before rolling the next random ambient action
      pendingChainRoll = false;
      consecutiveIdleCount = 0;
      nextAmbientAt = Math.max(nextAmbientAt, clock() + 6000);
      return true;
    }
    if (actionId === 'walk' || actionId === 'walk_left') {
      activeMoveAction = 'walk';
      consecutiveIdleCount = 0;
      pendingChainRoll = false;
      return true;
    }
    if (edgePeekGlancing && (actionId === 'edge_cling' || actionId === 'edge_cling_left')) {
      edgePeekGlancing = false;
      edgePeekGlanceUntil = 0;
      const now = clock();
      scheduleNextEdgeGlance(now);
      scheduleNextEdgeBlink(now);
      edgeBlinkUntil = 0;
      pendingChainRoll = false;
      return true;
    }
    if (edgePeekGreetAction && edgePeekGreetAction === actionId) {
      edgePeekGreetAction = null;
      pendingChainRoll = false;
      return true;
    }
    if (actionId === 'idle') {
      consecutiveIdleCount += 1;
      pendingChainRoll = true;
      return true;
    }
    return false;
  }

  /**
   * dsh-pet sleep rule: dragging moves a sleeping (or waking) pet gently WITHOUT waking her or interrupting sleep_wake!
   */
  function onDragStart() {
    dragging = true;
    dragStartedAt = clock();
    speakingAction = null;
    speakingActionUntil = 0;
    ambientAction = null;
    pendingImpact = null;
    pendingChainRoll = false;
    pendingWander = null;
    pendingFlipAfterTurn = false;
    consecutiveIdleCount = 0;
    edgePeekActiveSide = null;
    edgePeekGlancing = false;
    edgePeekGlanceUntil = 0;
    edgePeekGreeted = false;
    edgePeekGreetAction = null;
    edgePeekGreetCooldownUntil = 0;
    clearPreRolls();
    if (sleeping) {
      return { action: sleepStage || 'sleep_loop', quoteKind: null, keptSleeping: true };
    }
    if (sleepStage === 'sleep_wake') {
      return { action: 'sleep_wake', quoteKind: null, keptSleeping: true, keptWaking: true };
    }
    oneShot = null;
    lastTapOneShot = null;
    // dsh-pet parity: dragging starts quietly; sustained drags trigger onDragSustained() -> quoteKind: 'dangle'
    return { action: 'dangle', quoteKind: null, keptSleeping: false };
  }

  /**
   * Called periodically while dragging to fire Kotone's dangle quote once held aloft past thresholdMs,
   * rate-limited by cooldownMs so picking her up briefly stays quiet while prolonged dangling reacts naturally.
   */
  function onDragSustained({ thresholdMs = DRAG_SUSTAINED_DEFAULT_MS, cooldownMs = DRAG_QUOTE_COOLDOWN_MS } = {}) {
    if (!dragging || sleeping || sleepStage === 'sleep_wake') {
      return { triggered: false, quoteKind: null };
    }
    const now = clock();
    if (now - dragStartedAt < thresholdMs) {
      return { triggered: false, quoteKind: null };
    }
    if (now - lastDangleQuoteAt < cooldownMs) {
      return { triggered: false, quoteKind: null };
    }
    lastDangleQuoteAt = now;
    return { triggered: true, quoteKind: 'dangle' };
  }

  function onDragEnd({ thrown = false, dangleRemainingMs = 0, shouldEdgePeek = null } = {}) {
    dragging = false;
    dragStartedAt = 0;
    pendingChainRoll = false;
    clearPreRolls();
    if (thrown) {
      oneShot = null;
      lastTapOneShot = null;
      pendingImpact = null;
    }
    let landingRecovery = false;
    // Gentle drop: keep dangle's natural foot-down outro safe with a tight ceiling for seeked releases (<= 2600ms)
    // while still accommodating longer unhurried landing spans (> 2600ms) without premature truncation.
    if (
      !thrown &&
      !shouldEdgePeek &&
      !sleeping &&
      sleepStage !== 'sleep_wake' &&
      dangleRemainingMs > 80 &&
      dangleRemainingMs <= 8500
    ) {
      const ttlMs = dangleRemainingMs <= 2600
        ? Math.min(3200, Math.ceil(dangleRemainingMs * 1.25) + 400)
        : Math.ceil(dangleRemainingMs * 1.35) + 450;
      setOneShot('dangle', ttlMs, { force: true, continueCurrent: true });
      landingRecovery = true;
    }
    return { thrown, landingRecovery };
  }

  function onThrowSettled({ dangleRemainingMs = 0 } = {}) {
    if (sleeping || sleepStage === 'sleep_wake' || dragging || pendingImpact) {
      return { landingRecovery: false };
    }
    if (oneShot && oneShot.action !== 'dangle') {
      return { landingRecovery: false };
    }
    const rem = Number(dangleRemainingMs);
    if (Number.isFinite(rem) && rem > 80 && rem <= 4000) {
      const ttlMs = Math.min(3000, Math.ceil(rem * 1.25) + 400);
      setOneShot('dangle', ttlMs, { force: true, continueCurrent: true });
      return { landingRecovery: true };
    }
    return { landingRecovery: false };
  }

  function flushPendingImpact() {
    if (!pendingImpact) return null;
    if (sleeping || sleepStage === 'sleep_wake' || dragging) {
      pendingImpact = null;
      return null;
    }
    const pending = pendingImpact;
    pendingImpact = null;
    if (oneShot && oneShot.action === pending.action) return null;
    const token = setOneShot(pending.action, 14000, { force: true });
    const now = clock();
    const quoteKind = now - lastDizzyQuoteAt >= DIZZY_QUOTE_COOLDOWN_MS ? 'dizzy' : null;
    if (quoteKind) lastDizzyQuoteAt = now;
    return { action: pending.action, quoteKind, oneShotToken: token, flushed: true };
  }

  // Exact dsh-pet impactAnimReady: default min speed 1200 px/s (wall bounce), supports lower minSpeed (e.g. 520 for pet-to-pet collision)
  // Airborne impacts (during thrown flight) defer sitting bounce_dizzy until grounded/settled via flushPendingImpact() or resolve({ thrown: false }).
  function onImpact(speed, impactPool = ['bounce_dizzy'], enabledOrOpts = true, minSpeedOrOpts = 1200) {
    const opts3 = (enabledOrOpts && typeof enabledOrOpts === 'object') ? enabledOrOpts : null;
    const opts4 = (minSpeedOrOpts && typeof minSpeedOrOpts === 'object') ? minSpeedOrOpts : null;
    const enabled = opts3
      ? (opts3.enabled !== undefined ? Boolean(opts3.enabled) : true)
      : Boolean(enabledOrOpts);
    if (!enabled || sleeping || sleepStage === 'sleep_wake' || dragging) return null;
    if (!Array.isArray(impactPool) || impactPool.length === 0) return null;
    if (oneShot && impactPool.includes(oneShot.action)) return null;
    const minSpeed = typeof minSpeedOrOpts === 'number' && Number.isFinite(minSpeedOrOpts)
      ? minSpeedOrOpts
      : (Number.isFinite(opts4?.minSpeed)
          ? opts4.minSpeed
          : (Number.isFinite(opts3?.minSpeed) ? opts3.minSpeed : 1200));
    const airborne = Boolean(opts3?.airborne ?? opts4?.airborne ?? opts3?.thrown ?? opts4?.thrown ?? false);
    if (speed >= minSpeed) {
      const act = pickNonRepeating(impactPool, null, random) || 'bounce_dizzy';
      if (airborne) {
        if (!pendingImpact) {
          pendingImpact = { action: act, speed, at: clock() };
        } else if (speed > pendingImpact.speed) {
          pendingImpact.speed = speed;
        }
        return { action: act, quoteKind: null, deferred: true };
      }
      pendingImpact = null;
      setOneShot(act, 14000);
      const now = clock();
      const quoteKind = now - lastDizzyQuoteAt >= DIZZY_QUOTE_COOLDOWN_MS ? 'dizzy' : null;
      if (quoteKind) lastDizzyQuoteAt = now;
      return { action: act, quoteKind };
    }
    return null;
  }

  /**
   * Tap / headpat interaction rules:
   *   - Single click during sleep_start < 2200ms cancels falling asleep cleanly (kind: 'sleep_cancel', no wake quote/sfx);
   *     >= 2200ms (already curled down) wakes smoothly through sleep_wake -> idle.
   *   - Single click during sleep_loop gently stirs in sleep & emits Zzz (kind: 'sleep_stir');
   *     double click within 650ms (or { forceWake: true }) wakes her cleanly (sleep_wake -> idle).
   *   - Single click during sleep_wake is safely ignored.
   *   - Awake taps support optional body zone ('head' | 'cheek' | 'body'):
   *       * Rapid 4-tap (or 3 rapid 'body' pokes) within 3.5s triggers Kotone's iconic pout.
   *       * 3 consecutive gentle pats (spaced >= 900ms, <= 18s) trigger shy_blush embarrassment meltdown!
   *       * Cheek taps favor shy_blush; head taps favor happy_pat / idle_wave.
   *       * Rapid same-tier taps within 1400ms absorb cleanly without restarting the clip to 0.00s.
   */
  function onTap(clickPool = null, opts = {}) {
    const now = clock();
    const zone = ['head', 'cheek', 'body'].includes(opts?.zone) ? opts.zone : null;
    const forceWake = Boolean(opts?.forceWake);
    pendingFlipAfterTurn = false;

    if (sleeping) {
      const wasStarting = sleepStage === 'sleep_start';
      if (wasStarting) {
        lastSleepTapAt = -Infinity;
        const elapsed = Number.isFinite(opts?.sleepStartElapsedMs)
          ? Math.max(0, opts.sleepStartElapsedMs)
          : Math.max(0, now - sleepStartedAt);
        wakeUp({ sleepStartElapsedMs: elapsed });
        if (sleepStage === 'sleep_wake') {
          return { kind: 'sleep_wake', action: 'sleep_wake', quoteKind: 'wake', fromSleepStart: true };
        }
        return { kind: 'sleep_cancel', action: 'idle', quoteKind: null };
      }
      const isDoubleTap = forceWake || (now - lastSleepTapAt <= SLEEP_WAKE_DOUBLE_TAP_MS);
      if (!isDoubleTap) {
        lastSleepTapAt = now;
        return { kind: 'sleep_stir', action: 'sleep_loop', quoteKind: 'sleep_mumble', stirred: true, sleeping: true };
      }
      lastSleepTapAt = -Infinity;
      wakeUp();
      return { kind: 'sleep_wake', action: 'sleep_wake', quoteKind: 'wake' };
    }

    if (sleepStage === 'sleep_wake') {
      return { kind: 'sleep_waking', action: 'sleep_wake', quoteKind: null, ignored: true };
    }

    pendingImpact = null;
    if (!opts?.keepThinking && thinkingAction) {
      thinkingAction = null;
    }

    tapTimestamps.push(now);
    tapTimestamps = tapTimestamps.filter(t => now - t <= 3500);

    const poutThreshold = zone === 'body' ? 3 : 4;
    if (tapTimestamps.length >= poutThreshold) {
      tapTimestamps = [];
      gentlePatStreak = 0;
      lastGentlePatAt = -Infinity;
      lastClickAction = 'pout';
      const token = setOneShot('pout', 14000, { force: true, fromTap: true });
      lastTapOneShot = { action: 'pout', kind: 'pout', startedAt: now, token };
      return { kind: 'pout', action: 'pout', quoteKind: 'pout', zone, oneShotToken: token };
    }

    const filteredPool = Array.isArray(clickPool) ? clickPool.filter(a => a !== 'pout') : [];
    const hasShyBlush = filteredPool.includes('shy_blush') || Boolean(currentSkin?.actions?.shy_blush);

    // Track affectionate gentle pats (spaced 0.9s..18s, head/cheek/unscoped) -> 3rd gentle pat triggers shy_blush!
    const gapSinceLastGentle = now - lastGentlePatAt;
    if (zone !== 'body') {
      if (gentlePatStreak === 0 || (gapSinceLastGentle >= GENTLE_PAT_MIN_GAP_MS && gapSinceLastGentle <= GENTLE_PAT_MAX_GAP_MS)) {
        gentlePatStreak += 1;
      } else if (gapSinceLastGentle > GENTLE_PAT_MAX_GAP_MS) {
        gentlePatStreak = 1;
      } else {
        // Rapid consecutive taps (< 900ms) count toward pout instead of gentle patting
        gentlePatStreak = 0;
      }
      lastGentlePatAt = now;
    } else {
      gentlePatStreak = 0;
      lastGentlePatAt = -Infinity;
    }

    if (gentlePatStreak >= 3 && hasShyBlush) {
      gentlePatStreak = 0;
      lastClickAction = 'shy_blush';
      const token = setOneShot('shy_blush', 14000, { force: true, fromTap: true });
      lastTapOneShot = { action: 'shy_blush', kind: 'shy_blush', startedAt: now, token };
      return { kind: 'shy_blush', action: 'shy_blush', quoteKind: 'shy_blush', zone, streak: 3, oneShotToken: token };
    }

    let patAction;
    if (zone === 'cheek' && hasShyBlush) {
      patAction = 'shy_blush';
    } else if (zone === 'head') {
      const headPool = filteredPool.filter((a) => a === 'happy_pat' || a === 'idle_wave');
      patAction = headPool.length > 0
        ? (pickNonRepeating(headPool, lastClickAction, random) || 'happy_pat')
        : (filteredPool.length > 0 ? (pickNonRepeating(filteredPool, lastClickAction, random) || 'happy_pat') : 'happy_pat');
    } else {
      patAction = filteredPool.length > 0
        ? (pickNonRepeating(filteredPool, lastClickAction, random) || 'happy_pat')
        : 'happy_pat';
    }
    const nextKind = patAction === 'shy_blush' ? 'shy_blush' : 'pat';

    // Same-tier rapid tap absorption within 1400ms: keep current clip flowing smoothly without 0.00s restart stutter
    if (
      lastTapOneShot &&
      oneShot &&
      now < oneShot.until &&
      oneShot.token === lastTapOneShot.token &&
      lastTapOneShot.kind === nextKind &&
      now - lastTapOneShot.startedAt <= TAP_COMBO_ABSORB_MS
    ) {
      return {
        kind: lastTapOneShot.kind,
        action: oneShot.action,
        quoteKind: null,
        zone,
        streak: gentlePatStreak,
        oneShotToken: oneShot.token,
        absorbed: true
      };
    }

    lastClickAction = patAction;
    const token = setOneShot(patAction, 14000, { force: true, fromTap: true });
    lastTapOneShot = { action: patAction, kind: nextKind, startedAt: now, token };
    return {
      kind: nextKind,
      action: patAction,
      quoteKind: zone === 'cheek' && patAction === 'shy_blush' ? 'shy_blush' : null,
      zone,
      streak: gentlePatStreak,
      oneShotToken: token
    };
  }

  function startSleep(startDurationMs = 14000) {
    if (sleeping) return false;
    const now = clock();
    sleeping = true;
    sleepStage = 'sleep_start';
    sleepStartedAt = now;
    sleepStageUntil = now + startDurationMs;
    lastSleepTapAt = -Infinity;
    pendingImpact = null;
    oneShot = null;
    lastTapOneShot = null;
    speakingAction = null;
    speakingActionUntil = 0;
    suppressVoiceUntilSilent = false;
    voiceRelayCount = 0;
    ambientAction = null;
    pendingChainRoll = false;
    pendingWander = null;
    pendingFlipAfterTurn = false;
    consecutiveIdleCount = 0;
    edgePeekActiveSide = null;
    edgePeekGlancing = false;
    edgePeekGlanceUntil = 0;
    edgePeekGreeted = false;
    edgePeekGreetAction = null;
    edgePeekGreetCooldownUntil = 0;
    thinkingAction = null;
    clearPreRolls();
    return true;
  }

  function wakeUp(wakeDurationMsOrOpts = 14000, maybeOpts = null) {
    if (!sleeping) return false;
    const now = clock();
    const opts = (wakeDurationMsOrOpts && typeof wakeDurationMsOrOpts === 'object')
      ? wakeDurationMsOrOpts
      : (maybeOpts && typeof maybeOpts === 'object' ? maybeOpts : {});
    const wakeDurationMs = (typeof wakeDurationMsOrOpts === 'number' && Number.isFinite(wakeDurationMsOrOpts))
      ? wakeDurationMsOrOpts
      : (Number.isFinite(opts.wakeDurationMs) ? opts.wakeDurationMs : 14000);
    const wasStarting = sleepStage === 'sleep_start';
    const startElapsedMs = Number.isFinite(opts.sleepStartElapsedMs)
      ? Math.max(0, opts.sleepStartElapsedMs)
      : Math.max(0, now - sleepStartedAt);
    const cancelDirectly = wasStarting && startElapsedMs < SLEEP_CANCEL_WAKE_THRESHOLD_MS;

    sleeping = false;
    sleepStartedAt = 0;
    lastSleepTapAt = -Infinity;
    // Interrupting sleep_start early (< 2200ms) cancels directly to idle;
    // once curled down (>= 2200ms) or in sleep_loop, stand up cleanly via sleep_wake!
    sleepStage = cancelDirectly ? null : 'sleep_wake';
    sleepStageUntil = cancelDirectly ? 0 : now + wakeDurationMs;
    pendingImpact = null;
    oneShot = null;
    lastTapOneShot = null;
    speakingAction = null;
    speakingActionUntil = 0;
    suppressVoiceUntilSilent = !cancelDirectly;
    voiceRelayCount = 0;
    ambientAction = null;
    pendingChainRoll = false;
    pendingWander = null;
    pendingFlipAfterTurn = false;
    consecutiveIdleCount = 0;
    clearPreRolls();
    return true;
  }

  function toggleSleep(opts = {}) {
    if (sleeping) {
      wakeUp(opts);
      const cancelled = sleepStage === null;
      return { sleeping: false, quoteKind: cancelled ? null : 'wake', cancelled };
    }
    startSleep();
    return { sleeping: true, quoteKind: 'sleep' };
  }

  function setThinking(active, durationMs = 18000) {
    if (!active) {
      const had = Boolean(thinkingAction);
      thinkingAction = null;
      return had;
    }
    if (sleeping) return false;
    const now = clock();
    thinkingAction = {
      action: 'work_thinking',
      until: now + Math.max(1500, Number(durationMs) || 18000)
    };
    speakingAction = null;
    speakingActionUntil = 0;
    pendingWander = null;
    clearPreRolls();
    return true;
  }

  function clearThinking() {
    const had = Boolean(thinkingAction);
    thinkingAction = null;
    return had;
  }

  function triggerExternalAction({ action, oneShot: isOneShot = true, durationMs = 18000, wakeIfSleeping = false, force = true }) {
    if (action === 'sleep_loop' || action === 'sleep_start') {
      startSleep();
      return { ok: true };
    }
    if (action === 'idle') {
      pinnedAction = null;
      thinkingAction = null;
      oneShot = null;
      pendingWander = null;
      if (sleeping && wakeIfSleeping) wakeUp();
      return { ok: true };
    }
    if (sleeping && !wakeIfSleeping) {
      return { ok: false, refused: 'sleeping' };
    }
    if (sleeping && wakeIfSleeping) wakeUp();

    if (isOneShot) {
      setOneShot(action, durationMs, { force });
    } else {
      pendingWander = null;
      pinnedAction = action || null;
      clearPreRolls();
    }
    return { ok: true };
  }

  function setSkin(nextSkin) {
    currentSkin = nextSkin || null;
    clearPreRolls();
  }

  /**
   * Predicts (and locks in) the next action that will play when `actionId` ends naturally.
   * Called by anim-player ~1.5s before EOF so standby video pre-decodes the EXACT next clip
   * (idle -> action, idle -> walk, idle -> idle, sleep_start -> sleep_loop, action -> idle, etc.)
   * with 0ms load latency and 0ms EOF freeze!
   */
  function peekNextAfterClip(actionId, {
    walking = false,
    thrown = false,
    nearEdge = null,
    edgePeekSide = null,
    edgePeekHover = false,
    speaking = false,
    speakingStyle = null,
    remainingVoiceMs = 0,
    allowVoiceRelay = false,
    suppressSpeakingGesture = false,
    enableWander = true,
    fixedEnabled = false,
    facing = 1,
    mirrored = false,
    skin = null,
    pools = null,
    weights = DEFAULT_WEIGHTS,
    context = null
  } = {}) {
    if (!actionId || dragging) return null;
    const effSkin = skin || currentSkin;
    const effPools = pools || effSkin?.pools || null;
    const effActions = effSkin?.actions || null;
    const normStyle = typeof speakingStyle === 'string' ? speakingStyle.trim().toLowerCase() : '';
    const remVoiceMs = Math.max(0, Number(remainingVoiceMs) || 0);

    if (sleeping) {
      if (sleepStage === 'sleep_start' && actionId === 'sleep_start') {
        return { kind: 'sleep', action: 'sleep_loop', loop: true };
      }
      return { kind: 'sleep', action: sleepStage || 'sleep_loop', loop: true };
    }
    if (sleepStage === 'sleep_wake' && actionId === 'sleep_wake') {
      return { kind: 'idle', action: 'idle', loop: false };
    }
    if (edgePeekSide) {
      const clingSet = resolveEdgeClingSet(edgePeekSide, effActions);
      if (edgePeekHover && edgePeekGreetAction === actionId) {
        return { kind: 'idle', action: 'idle', loop: false };
      }
      if (!edgePeekHover && edgePeekGlancing && (actionId === 'edge_cling' || actionId === 'edge_cling_left')) {
        return { kind: 'edge_peek', action: clingSet.open, loop: true };
      }
      if (edgePeekHover && actionId === 'idle') {
        return { kind: 'idle', action: 'idle', loop: false };
      }
      return null;
    }
    if (speakingAction && speakingAction === actionId) {
      if (remVoiceMs > VOICE_RELAY_MIN_REMAINING_MS && voiceRelayCount < VOICE_RELAY_MAX_CHAIN) {
        if (!preRolledWhisperNext || preRolledWhisperStyle !== '__relay__') {
          preRolledWhisperNext = pickGentleVoiceRelay(effActions, actionId);
          preRolledWhisperStyle = '__relay__';
        }
        if (preRolledWhisperNext) {
          return { kind: 'speaking_relay', action: preRolledWhisperNext, loop: false };
        }
      }
      // Single-animation-per-utterance invariant: return calmly to idle after speakingAction finishes
      preRolledWhisperNext = null;
      preRolledWhisperStyle = null;
      return { kind: 'idle', action: 'idle', loop: false };
    }
    if (
      oneShot &&
      oneShot.action === actionId &&
      allowVoiceRelay &&
      remVoiceMs > VOICE_RELAY_MIN_REMAINING_MS &&
      voiceRelayCount < VOICE_RELAY_MAX_CHAIN &&
      actionId !== 'dangle' &&
      actionId !== 'bounce_dizzy' &&
      actionId !== 'walk'
    ) {
      if (!preRolledWhisperNext || preRolledWhisperStyle !== '__relay__') {
        preRolledWhisperNext = pickGentleVoiceRelay(effActions, actionId);
        preRolledWhisperStyle = '__relay__';
      }
      if (preRolledWhisperNext) {
        return { kind: 'speaking_relay', action: preRolledWhisperNext, loop: false };
      }
    }
    if (thinkingAction && actionId !== thinkingAction.action) {
      return { kind: 'thinking', action: thinkingAction.action, loop: true };
    }
    if (actionId === 'idle' && !oneShot && !ambientAction && !walking && !thrown && !pinnedAction && !thinkingAction) {
      if (speaking && !suppressVoiceUntilSilent && !suppressSpeakingGesture) {
        if (!preRolledWhisperNext || preRolledWhisperStyle !== normStyle) {
          preRolledWhisperNext = pickActionForSpeakingStyle(normStyle, {
            actions: effActions,
            pools: effPools,
            lastAction: lastSpeakingAction,
            random
          });
          preRolledWhisperStyle = normStyle;
        }
        return { kind: 'speaking', action: preRolledWhisperNext, loop: false };
      }
      if (preRolledIdleNext) {
        if (preRolledIdleNext.kind === 'move' && (fixedEnabled || !enableWander)) {
          preRolledIdleNext = null;
        } else {
          return preRolledIdleNext;
        }
      }
      // Match consecutiveIdleCount + 1 since onClipEnded('idle') will increment it right before resolve()!
      const prevIdleCount = consecutiveIdleCount;
      consecutiveIdleCount = prevIdleCount + 1;
      try {
        preRolledIdleNext = rollIdleDecision({
          nearEdge,
          effPools,
          weights,
          fixedEnabled,
          enableWander,
          facing,
          mirrored,
          context
        });
      } finally {
        consecutiveIdleCount = prevIdleCount;
      }
      return preRolledIdleNext;
    }
    // All finished oneShots, ambients, walks, dangle landings, and terminal work clips return to idle
    return { kind: 'idle', action: 'idle', loop: false };
  }

  function resolve({
    walking = false,
    activeMoveAction: walkActionHint = null,
    thrown = false,
    flightSpeed = 0,
    nearEdge = null,
    edgePeekSide = null,
    edgePeekHover = false,
    speaking = false,
    speakingStyle = null,
    suppressSpeakingGesture = false,
    enableWander = true,
    fixedEnabled = false,
    facing = 1,
    mirrored = false,
    skin = null,
    actions = null,
    pools = null,
    weights = DEFAULT_WEIGHTS,
    hasIdleVideo = false,
    context = null
  } = {}) {
    const now = clock();
    const isSpeaking = Boolean(speaking);
    const normStyle = typeof speakingStyle === 'string' ? speakingStyle.trim().toLowerCase() : '';
    const peekSide = edgePeekSide === 'left' || edgePeekSide === 'right' ? edgePeekSide : null;
    const peekHover = Boolean(edgePeekHover);
    const effSkin = skin || currentSkin;
    const effPools = pools || effSkin?.pools || null;
    const effActions = actions || effSkin?.actions || null;
    const effHasIdleVideo = Boolean(
      hasIdleVideo ||
      effActions?.idle?.mode === 'video' ||
      (effActions?.idle?.videoUrl && effActions?.idle?.mode !== 'image')
    );

    if (!peekSide) {
      edgePeekActiveSide = null;
      edgePeekGlancing = false;
      edgePeekGlanceUntil = 0;
      edgePeekGreeted = false;
      edgePeekGreetAction = null;
    }

    if (!isSpeaking) {
      suppressVoiceUntilSilent = false;
      voiceRelayCount = 0;
      // Never chop an already-playing speakingAction mid-clip when audio ends; only expire on safety timeout!
      if (speakingAction && speakingActionUntil > 0 && now >= speakingActionUntil) {
        speakingAction = null;
        speakingActionUntil = 0;
      }
    }
    if (oneShot && now >= oneShot.until) {
      oneShot = null;
      lastTapOneShot = null;
    }
    if (peekSide && oneShot?.action === 'dangle' && oneShot?.continueCurrent) {
      oneShot = null;
      lastTapOneShot = null;
    }
    if (thinkingAction && now >= thinkingAction.until) thinkingAction = null;
    if (ambientAction && now >= ambientAction.until) ambientAction = null;

    if (sleepStage === 'sleep_start' && now >= sleepStageUntil) {
      sleepStage = 'sleep_loop';
    } else if (sleepStage === 'sleep_wake' && now >= sleepStageUntil) {
      sleepStage = null;
    }

    // Sleeping stays in sleep_start/sleep_loop even while being gently dragged!
    if (sleeping) {
      speakingAction = null;
      speakingActionUntil = 0;
      pendingFlipAfterTurn = false;
      return { action: sleepStage || 'sleep_loop', sleeping: true, shouldStartWander: false, shouldFlip: false };
    }
    if (sleepStage === 'sleep_wake') {
      speakingAction = null;
      speakingActionUntil = 0;
      if (isSpeaking) suppressVoiceUntilSilent = true;
      pendingFlipAfterTurn = false;
      return { action: 'sleep_wake', sleeping: false, waking: true, shouldStartWander: false, shouldFlip: false };
    }

    // Consume pendingFlipAfterTurn immediately so it can never linger unconsumed across interrupting states!
    let shouldFlip = false;
    if (pendingFlipAfterTurn) {
      pendingFlipAfterTurn = false;
      shouldFlip = true;
    }

    if (dragging) {
      return { action: 'dangle', forceLoop: false, sleeping: false, shouldStartWander: false, shouldFlip };
    }

    // Flush deferred airborne impact once Kotone has landed/settled (thrown === false)
    let flushedImpact = null;
    if (!thrown && pendingImpact) {
      flushedImpact = flushPendingImpact();
    }

    if (oneShot) {
      // A quote-bearing oneShot (pat, shy_blush, pout, bounce_dizzy, AI [ACTION], manual action)
      // already owns this utterance's animation — suppress any trailing speakingAction on its audio tail!
      if (isSpeaking) suppressVoiceUntilSilent = true;
      if (now >= nextBlinkAt) nextBlinkAt = now + 1800;
      return {
        action: oneShot.action,
        oneShotToken: oneShot.token,
        continueCurrent: Boolean(oneShot.continueCurrent),
        dangleLanding: Boolean(oneShot.action === 'dangle' && oneShot.continueCurrent),
        flushedImpact,
        sleeping: false,
        shouldStartWander: false,
        shouldFlip
      };
    }

    // Full-flight throw continuity: ALWAYS stay in dangle throughout thrown flight (eliminates <400px/s apex flash-to-idle!)
    if (thrown) {
      speakingAction = null;
      speakingActionUntil = 0;
      ambientAction = null;
      pendingChainRoll = false;
      pendingWander = null;
      consecutiveIdleCount = 0;
      return { action: 'dangle', forceLoop: false, flying: true, flightSpeed: Number(flightSpeed) || 0, sleeping: false, shouldStartWander: false, shouldFlip };
    }

    // Persistent screen-edge 3-stage VPet interaction (SideHide / proximity greeting):
    //   Stage 1 (!edgePeekHover): calmly clings upright at border blinking (`edge_cling(_left)_open` <-> `*_blink`),
    //     only occasionally triggering ONE look-around glance (`edge_cling(_left)`, every 16-30s) then returning to calm blinking!
    //   Stage 2 (edgePeekHover): leans upper body diagonally OUT into desktop and waves ONCE with `idle_wave` -> calm leaned-out `idle`
    //   Always suppresses autonomous ambient/wander/turn rolls while peeking.
    if (peekSide) {
      speakingAction = null;
      speakingActionUntil = 0;
      ambientAction = null;
      pendingChainRoll = false;
      pendingWander = null;
      pendingFlipAfterTurn = false;
      consecutiveIdleCount = 0;
      const peekFacing = peekSide === 'left' ? 1 : -1;
      const clingSet = resolveEdgeClingSet(peekSide, effActions);

      if (edgePeekActiveSide !== peekSide) {
        edgePeekActiveSide = peekSide;
        edgePeekGlancing = false;
        edgePeekGlanceUntil = 0;
        scheduleNextEdgeGlance(now);
        scheduleNextEdgeBlink(now);
        edgeBlinkUntil = 0;
      }

      if (!peekHover) {
        if (edgePeekGreeted) {
          edgePeekGreeted = false;
          edgePeekGreetAction = null;
          edgePeekGreetCooldownUntil = now + EDGE_PEEK_GREET_COOLDOWN_MS;
          edgePeekGlancing = false;
          edgePeekGlanceUntil = 0;
          scheduleNextEdgeGlance(now);
          scheduleNextEdgeBlink(now);
          edgeBlinkUntil = 0;
        }

        const hasClingOpen = Boolean(effActions?.[clingSet.open]);
        const hasClingBlink = Boolean(effActions?.[clingSet.blink]);
        const hasClingVideo = Boolean(!effActions || effActions[clingSet.video]);

        if (edgePeekGlancing && edgePeekGlanceUntil > 0 && now >= edgePeekGlanceUntil) {
          edgePeekGlancing = false;
          edgePeekGlanceUntil = 0;
          scheduleNextEdgeGlance(now);
          scheduleNextEdgeBlink(now);
          edgeBlinkUntil = 0;
        }

        if (!edgePeekGlancing && hasClingOpen && hasClingVideo && nextEdgeGlanceAt > 0 && now >= nextEdgeGlanceAt) {
          edgePeekGlancing = true;
          edgePeekGlanceUntil = now + 8000;
        }

        if (edgePeekGlancing && hasClingVideo) {
          return {
            action: clingSet.video,
            loop: false,
            forceLoop: false,
            facing: peekFacing,
            edgePeekSide: peekSide,
            edgePeekHover: false,
            edgePeekGreeting: false,
            edgePeekGlancing: true,
            sleeping: false,
            shouldStartWander: false,
            shouldFlip: false
          };
        }

        let peekAction;
        let peekLoop = true;
        if (hasClingOpen) {
          if (hasClingBlink && now >= nextEdgeBlinkAt) {
            edgeBlinkUntil = now + 160;
            scheduleNextEdgeBlink(now);
          }
          if (hasClingBlink && now < edgeBlinkUntil) {
            peekAction = clingSet.blink;
            peekLoop = false;
          } else {
            peekAction = clingSet.open;
            peekLoop = true;
          }
        } else if (!effActions || effActions[clingSet.video]) {
          peekAction = clingSet.video;
          peekLoop = true;
        } else {
          peekAction = 'edge_peek_rest';
          if (peekSide === 'left' && effActions.edge_peek_rest_left) {
            peekAction = 'edge_peek_rest_left';
          } else if (!effActions.edge_peek_rest) {
            peekAction = effActions.edge_peek ? 'edge_peek' : 'idle';
          }
        }
        return {
          action: peekAction,
          loop: peekLoop,
          forceLoop: peekLoop,
          facing: peekFacing,
          edgePeekSide: peekSide,
          edgePeekHover: false,
          edgePeekGreeting: false,
          edgePeekGlancing: false,
          sleeping: false,
          shouldStartWander: false,
          shouldFlip: false
        };
      }

      edgePeekGlancing = false;
      edgePeekGlanceUntil = 0;
      if (!edgePeekGreeted) {
        edgePeekGreeted = true;
        if (now >= edgePeekGreetCooldownUntil) {
          edgePeekGreetAction = (!effActions || effActions.idle_wave) ? 'idle_wave' : 'idle';
        } else {
          edgePeekGreetAction = null;
        }
      }
      if (edgePeekGreetAction) {
        return {
          action: edgePeekGreetAction,
          loop: false,
          forceLoop: false,
          facing: peekFacing,
          edgePeekSide: peekSide,
          edgePeekHover: true,
          edgePeekGreeting: true,
          sleeping: false,
          shouldStartWander: false,
          shouldFlip: false
        };
      }
      return {
        action: 'idle',
        loop: false,
        forceLoop: false,
        facing: peekFacing,
        edgePeekSide: peekSide,
        edgePeekHover: true,
        edgePeekGreeting: false,
        sleeping: false,
        shouldStartWander: false,
        shouldFlip: false
      };
    }

    if (walking) {
      if (typeof walkActionHint === 'string' && walkActionHint.trim()) {
        activeMoveAction = walkActionHint.trim();
      }
      speakingAction = null;
      speakingActionUntil = 0;
      pendingWander = null;
      consecutiveIdleCount = 0;
      return {
        action: activeMoveAction,
        forceLoop: undefined,
        sleeping: false,
        shouldStartWander: false,
        shouldFlip
      };
    }

    if (pinnedAction) {
      return { action: pinnedAction, sleeping: false, shouldStartWander: false, shouldFlip };
    }
    if (thinkingAction) {
      speakingAction = null;
      speakingActionUntil = 0;
      consecutiveIdleCount = 0;
      return {
        action: thinkingAction.action,
        forceLoop: true,
        thinking: true,
        sleeping: false,
        shouldStartWander: false,
        shouldFlip
      };
    }

    // Live voice playback gesture:
    //   1. Never preempt an already-playing ambientAction mid-clip!
    //   2. Once a speakingAction clip starts, NEVER chop it mid-clip when audio ends early — finish to onClipEnded!
    //   3. Never fire a redundant whisper clip on the trailing tail of wake-up voice right after sleep_wake!
    if (speakingAction && !thrown) {
      pendingChainRoll = false;
      pendingWander = null;
      consecutiveIdleCount = 0;
      return {
        action: speakingAction,
        loop: false,
        forceLoop: false,
        speaking: isSpeaking,
        sleeping: false,
        shouldStartWander: false,
        shouldFlip
      };
    }

    if (isSpeaking && !suppressVoiceUntilSilent && !suppressSpeakingGesture && !ambientAction && !thrown) {
      pendingChainRoll = false;
      pendingWander = null;
      consecutiveIdleCount = 0;
      const canReusePreRoll = Boolean(
        preRolledWhisperNext &&
        preRolledWhisperStyle === normStyle &&
        (!effActions || Object.prototype.hasOwnProperty.call(effActions, preRolledWhisperNext))
      );
      speakingAction = canReusePreRoll
        ? preRolledWhisperNext
        : pickActionForSpeakingStyle(normStyle, {
            actions: effActions,
            pools: effPools,
            lastAction: lastSpeakingAction,
            random
          });
      preRolledWhisperNext = null;
      preRolledWhisperStyle = null;
      speakingActionUntil = now + 14000;
      lastSpeakingAction = speakingAction;
      return {
        action: speakingAction,
        loop: false,
        forceLoop: false,
        speaking: true,
        sleeping: false,
        shouldStartWander: false,
        shouldFlip
      };
    }

    // Desktop edge reaction: when Kotone arrives at or is placed near the left/right screen edge,
    // naturally play edge_peek (peeking out from the border) with a 45s cooldown so it never spams.
    if (nearEdge && nearEdge !== lastNearEdge && !ambientAction && (now - lastEdgePeekAt >= 45000)) {
      lastNearEdge = nearEdge;
      lastEdgePeekAt = now;
      lastAmbientAction = 'edge_peek';
      consecutiveIdleCount = 0;
      ambientAction = { action: 'edge_peek', kind: 'category', until: now + 14000 };
      return { action: 'edge_peek', sleeping: false, shouldStartWander: false, shouldFlip };
    }
    lastNearEdge = nearEdge || null;

    // Seamless dsh-pet weighted chain:
    //   - When idle is a real .webm video, ONLY roll on clip `ended` (zero mid-clip jump cuts!)
    //   - When idle is a static PNG, roll on timer cadence
    let shouldStartWander = false;
    let moveParams = null;
    let moveAction = 'walk';
    const readyToRoll = effHasIdleVideo ? pendingChainRoll : (!ambientAction && now >= nextAmbientAt);

    if (pendingWander && (now > pendingWander.expiresAt || fixedEnabled || !enableWander || ambientAction)) {
      pendingWander = null;
    }

    if (!ambientAction && readyToRoll) {
      pendingChainRoll = false;
      let rolled = preRolledIdleNext;
      preRolledIdleNext = null;
      if (rolled && rolled.kind === 'move' && (fixedEnabled || !enableWander)) {
        rolled = null;
      }
      if (!rolled) {
        rolled = rollIdleDecision({
          nearEdge,
          effPools,
          weights,
          fixedEnabled,
          enableWander,
          facing,
          mirrored,
          context
        });
      }
      if (rolled.kind !== 'idle') {
        consecutiveIdleCount = 0;
      }
      if (rolled.kind === 'edge_peek') {
        lastEdgePeekAt = now;
        lastAmbientAction = 'edge_peek';
        ambientAction = { action: 'edge_peek', kind: 'category', until: now + 14000 };
      } else if (rolled.kind === 'fallback_edge_peek') {
        ambientAction = { action: 'edge_peek', kind: 'category', until: now + 3800 };
      } else if (rolled.kind === 'move') {
        shouldStartWander = true;
        moveParams = rolled.moveParams || null;
        moveAction = rolled.action || 'walk';
        activeMoveAction = moveAction;
        pendingWander = { moveParams, moveAction, expiresAt: now + 120 };
      } else if (rolled.kind === 'turn') {
        lastAmbientAction = rolled.action;
        ambientAction = { action: rolled.action, kind: 'turn', until: now + 14000 };
      } else if (rolled.kind === 'category') {
        lastAmbientAction = rolled.action;
        ambientAction = { action: rolled.action, kind: 'category', until: now + 14000 };
      }
      nextAmbientAt = now + 8000 + Math.floor(random() * 8000);
    } else if (!ambientAction && pendingWander) {
      shouldStartWander = true;
      moveParams = pendingWander.moveParams;
      moveAction = pendingWander.moveAction;
      activeMoveAction = moveAction;
      pendingWander = null;
    }

    if (ambientAction) {
      // A voiced micro-theatre ambientAction already owns this utterance's animation —
      // never follow it with a redundant second speakingAction on the trailing tail of its audio!
      if (isSpeaking) suppressVoiceUntilSilent = true;
      return { action: ambientAction.action, sleeping: false, shouldStartWander: false, shouldFlip };
    }

    // Static PNG mode natural blinking (real idle.webm already blinks organically — never flash idle_blink while cold-loading!)
    if (!effHasIdleVideo) {
      if (now >= nextBlinkAt) {
        blinkUntil = now + 150;
        nextBlinkAt = now + 2800 + Math.floor(random() * 3400);
      }
      if (now < blinkUntil) {
        return { action: 'idle_blink', sleeping: false, shouldStartWander, moveParams, moveAction, shouldFlip };
      }
    }

    return { action: 'idle', sleeping: false, shouldStartWander, moveParams, moveAction, shouldFlip };
  }

  return {
    resolve,
    peekNextAfterClip,
    onClipEnded,
    onDragStart,
    onDragSustained,
    onDragEnd,
    onThrowSettled,
    onImpact,
    flushPendingImpact,
    onTap,
    startSleep,
    wakeUp,
    toggleSleep,
    setSkin,
    setThinking,
    clearThinking,
    setOneShot,
    clearOneShot,
    setActiveMoveAction,
    clearPendingWander,
    triggerExternalAction,
    isSleeping: () => sleeping,
    getFlags: () => ({
      sleeping,
      waking: sleepStage === 'sleep_wake',
      sleepStage,
      dragging,
      thinking: Boolean(thinkingAction),
      oneShot: oneShot?.action || null,
      ambientAction: ambientAction?.action || null,
      speakingAction,
      pendingImpact: pendingImpact?.action || null,
      consecutiveIdleCount
    })
  };
}
