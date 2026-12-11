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

export function createStateMachine({ clock = Date.now, random = Math.random, initialNearEdge = null, skin = null } = {}) {
  let currentSkin = skin || null;
  let sleeping = false;
  let sleepStage = null; // 'sleep_start' | 'sleep_loop' | 'sleep_wake' | null
  let sleepStageUntil = 0;

  let dragging = false;
  let activeToy = 'none';
  let toyEngaged = false;
  let lockedBy = null;

  let oneShot = null; // { action, until, token, priority, continueCurrent }
  let pinnedAction = null;
  let workStatusAction = null;
  let speakingAction = null;
  let speakingActionUntil = 0;
  let suppressVoiceUntilSilent = false;
  let lastSpeakingAction = null;
  let ambientAction = null; // { action, kind, until, moveParams, isVideo }
  let lastAmbientAction = null;
  let lastClickAction = null;
  let activeMoveAction = 'walk';
  let nextAmbientAt = clock() + 5500;
  let nextBlinkAt = clock() + 3200;
  let blinkUntil = 0;
  let pendingChainRoll = false; // set on video clip `ended` for zero-gap dsh-pet chaining
  let pendingFlipAfterTurn = false; // dsh-pet parity: flip facing AFTER turn clip finishes
  let pendingWander = null; // { moveParams, moveAction, expiresAt } preserves move roll across onClipEnded -> frame resolve
  let preRolledIdleNext = null; // pre-rolled weighted decision for idle -> next clip pre-decoding (0ms EOF freeze!)
  let preRolledWhisperNext = null; // pre-rolled next whisper clip while voice is still playing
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

  function scheduleNextEdgeGlance(now) {
    nextEdgeGlanceAt = now + 16000 + Math.floor(random() * 14000);
  }

  function scheduleNextEdgeBlink(now) {
    nextEdgeBlinkAt = now + 3000 + Math.floor(random() * 2400);
  }

  let tapTimestamps = [];
  let tokenCounter = 0;

  function clearPreRolls() {
    preRolledIdleNext = null;
    preRolledWhisperNext = null;
  }

  function rollIdleDecision({ nearEdge = null, effPools = null, weights = DEFAULT_WEIGHTS, fixedEnabled = false, enableWander = true, facing = 1 } = {}) {
    if (nearEdge && lastAmbientAction !== 'edge_peek' && random() < 0.12) {
      return { kind: 'edge_peek', action: 'edge_peek' };
    }
    if (effPools) {
      return rollNextWeightedAnimation(effPools, {
        weights,
        fixedEnabled: fixedEnabled || !enableWander,
        facing,
        lastAction: lastAmbientAction,
        random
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

  function setOneShot(action, durationMs = 14000, { force = false, continueCurrent = false } = {}) {
    const now = clock();
    const prio = ACTION_PRIORITY[action] ?? 50;
    if (!force && oneShot && now < oneShot.until && oneShot.priority > prio) {
      return null;
    }
    const token = ++tokenCounter;
    oneShot = { action, until: now + durationMs, token, priority: prio, continueCurrent: Boolean(continueCurrent) };
    speakingAction = null;
    speakingActionUntil = 0;
    ambientAction = null;
    pendingChainRoll = false;
    pendingWander = null;
    pendingFlipAfterTurn = false;
    clearPreRolls();
    return token;
  }

  function clearOneShot(token) {
    if (!oneShot) return false;
    if (token !== undefined && oneShot.token !== token) return false;
    oneShot = null;
    return true;
  }

  /**
   * Called by anim-player when a non-looping video/frames clip finishes cleanly on its last frame.
   * Immediately queues the next weighted animation roll so there is ZERO mid-clip cut or gap!
   */
  function onClipEnded(actionId) {
    if (actionId !== 'idle') {
      preRolledIdleNext = null;
    }
    if (sleepStage === 'sleep_start' && actionId === 'sleep_start') {
      sleepStage = 'sleep_loop';
      clearPreRolls();
      return true;
    }
    if (sleepStage === 'sleep_wake' && actionId === 'sleep_wake') {
      sleepStage = null;
      pendingChainRoll = false;
      clearPreRolls();
      return true;
    }
    if (oneShot && oneShot.action === actionId) {
      oneShot = null;
      // dsh-pet parity: interaction/event clips ALWAYS return to idle once before rolling random chain
      pendingChainRoll = false;
      return true;
    }
    if (workStatusAction && !workStatusAction.ongoing && workStatusAction.action === actionId) {
      workStatusAction = null;
      pendingChainRoll = false;
      return true;
    }
    if (speakingAction && speakingAction === actionId) {
      speakingAction = null;
      speakingActionUntil = 0;
      // If voice is still playing, next resolve() picks a non-repeating clip from whisper pool; otherwise return calmly to idle
      pendingChainRoll = false;
      return true;
    }
    if (ambientAction && ambientAction.action === actionId) {
      // Never flip facing after turn so Kotone's hairpins & front-facing clips stay unmirrored
      ambientAction = null;
      // Always return to calm idle for at least one full idle clip before rolling the next random ambient action
      pendingChainRoll = false;
      nextAmbientAt = Math.max(nextAmbientAt, clock() + 6000);
      return true;
    }
    if (edgePeekGlancing && actionId === 'edge_cling') {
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
      pendingChainRoll = true;
      return true;
    }
    return false;
  }

  function setLocked(lockId) {
    lockedBy = lockId || null;
    if (lockedBy) {
      speakingAction = null;
      speakingActionUntil = 0;
      ambientAction = null;
      pendingChainRoll = false;
      pendingWander = null;
      pendingFlipAfterTurn = false;
      clearPreRolls();
    }
  }

  /**
   * dsh-pet sleep rule: dragging moves a sleeping (or waking) pet gently WITHOUT waking her or interrupting sleep_wake!
   */
  function onDragStart() {
    dragging = true;
    speakingAction = null;
    speakingActionUntil = 0;
    ambientAction = null;
    lockedBy = null;
    pendingChainRoll = false;
    pendingWander = null;
    pendingFlipAfterTurn = false;
    edgePeekActiveSide = null;
    edgePeekGlancing = false;
    edgePeekGlanceUntil = 0;
    edgePeekGreeted = false;
    edgePeekGreetAction = null;
    clearPreRolls();
    if (sleeping) {
      return { action: sleepStage || 'sleep_loop', quoteKind: null, keptSleeping: true };
    }
    if (sleepStage === 'sleep_wake') {
      return { action: 'sleep_wake', quoteKind: null, keptSleeping: true, keptWaking: true };
    }
    oneShot = null;
    // dsh-pet parity: dragging switches animation quietly without spamming speech bubbles
    return { action: 'dangle', quoteKind: null, keptSleeping: false };
  }

  function onDragEnd({ thrown = false, dangleRemainingMs = 0, shouldEdgePeek = null } = {}) {
    dragging = false;
    pendingChainRoll = false;
    clearPreRolls();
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

  // Exact dsh-pet impactAnimReady: default min speed 1200 px/s (wall bounce), supports lower minSpeed (e.g. 520 for pet-to-pet collision)
  function onImpact(speed, impactPool = ['bounce_dizzy'], enabled = true, minSpeedOrOpts = 1200) {
    if (!enabled || sleeping || sleepStage === 'sleep_wake' || dragging) return null;
    if (!Array.isArray(impactPool) || impactPool.length === 0) return null;
    if (oneShot && impactPool.includes(oneShot.action)) return null;
    const minSpeed = typeof minSpeedOrOpts === 'number' && Number.isFinite(minSpeedOrOpts)
      ? minSpeedOrOpts
      : (Number.isFinite(minSpeedOrOpts?.minSpeed) ? minSpeedOrOpts.minSpeed : 1200);
    if (speed >= minSpeed) {
      const act = pickNonRepeating(impactPool, null, random) || 'bounce_dizzy';
      setOneShot(act, 14000);
      return { action: act, quoteKind: null };
    }
    return null;
  }

  /**
   * dsh-pet sleep wake & click rule:
   *   - Single click during sleep_start cancels falling asleep cleanly (kind: 'sleep_cancel', no wake quote/sfx).
   *   - Single click during sleep_loop wakes her cleanly (sleep_wake -> idle).
   *   - Single click during sleep_wake is safely ignored (never restarts sleep_wake or queues delayed happy_pat).
   *   - Single click on awake pet plays Q-squash + non-repeating click reaction quietly.
   *   - Rapid 4-tap triggers Kotone's iconic pout with optional tsundere grumble.
   */
  function onTap(clickPool = null) {
    const now = clock();
    pendingFlipAfterTurn = false;

    if (sleeping) {
      const wasStarting = sleepStage === 'sleep_start';
      wakeUp();
      if (wasStarting) {
        return { kind: 'sleep_cancel', action: 'idle', quoteKind: null };
      }
      return { kind: 'sleep_wake', action: 'sleep_wake', quoteKind: 'wake' };
    }

    if (sleepStage === 'sleep_wake') {
      return { kind: 'sleep_waking', action: 'sleep_wake', quoteKind: null, ignored: true };
    }

    tapTimestamps.push(now);
    tapTimestamps = tapTimestamps.filter(t => now - t <= 3500);

    if (tapTimestamps.length >= 4) {
      tapTimestamps = [];
      lastClickAction = 'pout';
      const token = setOneShot('pout', 14000, { force: true });
      return { kind: 'pout', action: 'pout', quoteKind: 'pout', oneShotToken: token };
    }

    const filteredPool = Array.isArray(clickPool) ? clickPool.filter(a => a !== 'pout') : [];
    const patAction = filteredPool.length > 0
      ? (pickNonRepeating(filteredPool, lastClickAction, random) || 'happy_pat')
      : 'happy_pat';
    lastClickAction = patAction;
    const token = setOneShot(patAction, 14000, { force: true });
    return { kind: 'pat', action: patAction, quoteKind: null, oneShotToken: token };
  }

  function startSleep(startDurationMs = 14000) {
    if (sleeping) return false;
    const now = clock();
    sleeping = true;
    sleepStage = 'sleep_start';
    sleepStageUntil = now + startDurationMs;
    oneShot = null;
    speakingAction = null;
    speakingActionUntil = 0;
    suppressVoiceUntilSilent = false;
    ambientAction = null;
    pendingChainRoll = false;
    pendingWander = null;
    pendingFlipAfterTurn = false;
    edgePeekActiveSide = null;
    edgePeekGlancing = false;
    edgePeekGlanceUntil = 0;
    edgePeekGreeted = false;
    edgePeekGreetAction = null;
    activeToy = 'none';
    toyEngaged = false;
    clearPreRolls();
    return true;
  }

  function wakeUp(wakeDurationMs = 14000) {
    if (!sleeping) return false;
    const now = clock();
    const wasStarting = sleepStage === 'sleep_start';
    sleeping = false;
    // Interrupting sleep_start cancels sleep immediately without playing sleep_wake (dsh-pet playback.js parity)
    sleepStage = wasStarting ? null : 'sleep_wake';
    sleepStageUntil = wasStarting ? 0 : now + wakeDurationMs;
    oneShot = null;
    speakingAction = null;
    speakingActionUntil = 0;
    suppressVoiceUntilSilent = !wasStarting;
    ambientAction = null;
    pendingChainRoll = false;
    pendingWander = null;
    pendingFlipAfterTurn = false;
    clearPreRolls();
    return true;
  }

  function toggleSleep() {
    if (sleeping) {
      const wasStarting = sleepStage === 'sleep_start';
      wakeUp();
      return { sleeping: false, quoteKind: wasStarting ? null : 'wake', cancelled: wasStarting };
    }
    startSleep();
    return { sleeping: true, quoteKind: 'sleep' };
  }

  function setToy(toy) {
    activeToy = ['coin', 'glowstick'].includes(toy) ? toy : 'none';
    toyEngaged = false;
    clearPreRolls();
    if (activeToy !== 'none' && sleeping) {
      wakeUp();
    }
    return activeToy;
  }

  function setToyEngaged(engaged) {
    toyEngaged = Boolean(engaged);
  }

  function clearWorkStatus() {
    const had = Boolean(workStatusAction);
    workStatusAction = null;
    return had;
  }

  function stopWorkStatusGracefully() {
    if (!workStatusAction) return false;
    if (workStatusAction.ongoing) {
      const now = clock();
      workStatusAction = {
        ...workStatusAction,
        ongoing: false,
        until: Math.min(workStatusAction.until, now + 18000)
      };
    }
    return true;
  }

  function setWorkStatus({ action, level, durationMs } = {}) {
    if (!action || level === 'idle' || level === 'reset' || level === null) {
      workStatusAction = null;
      return true;
    }
    if (sleeping) return false;
    const now = clock();
    const ongoing = ['thinking', 'working', 'result', 'waiting'].includes(level);
    workStatusAction = {
      action,
      level,
      ongoing,
      until: ongoing ? Infinity : now + (durationMs || 18000)
    };
    speakingAction = null;
    pendingWander = null;
    clearPreRolls();
    return true;
  }

  function triggerExternalAction({ action, oneShot: isOneShot = true, durationMs = 18000, wakeIfSleeping = false, force = true }) {
    const now = clock();
    if (action === 'sleep_loop' || action === 'sleep_start') {
      startSleep();
      return { ok: true };
    }
    if (action === 'idle') {
      pinnedAction = null;
      workStatusAction = null;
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
      workStatusAction = { action, level: 'external', ongoing: true, until: now + Math.max(durationMs || 18000, 1500) };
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
    enableWander = true,
    fixedEnabled = false,
    facing = 1,
    skin = null,
    pools = null,
    weights = DEFAULT_WEIGHTS
  } = {}) {
    if (!actionId || dragging) return null;
    const effSkin = skin || currentSkin;
    const effPools = pools || effSkin?.pools || null;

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
      if (edgePeekHover && edgePeekGreetAction === actionId) {
        return { kind: 'idle', action: 'idle', loop: false };
      }
      if (!edgePeekHover && edgePeekGlancing && actionId === 'edge_cling') {
        return { kind: 'edge_peek', action: 'edge_cling_open', loop: true };
      }
      if (edgePeekHover && actionId === 'idle') {
        return { kind: 'idle', action: 'idle', loop: false };
      }
      return null;
    }
    if (lockedBy) {
      return { kind: 'idle', action: 'idle', loop: false };
    }
    if (activeToy !== 'none') {
      return null;
    }
    if (speakingAction && speakingAction === actionId) {
      if (speaking && !suppressVoiceUntilSilent && !thrown) {
        if (!preRolledWhisperNext) {
          const whisperPool = Array.isArray(effPools?.events?.whisper) && effPools.events.whisper.length > 0
            ? effPools.events.whisper
            : ['idle_wave', 'happy_pat'];
          preRolledWhisperNext = pickNonRepeating(whisperPool, lastSpeakingAction, random) || 'idle_wave';
        }
        return { kind: 'speaking', action: preRolledWhisperNext, loop: false };
      }
      preRolledWhisperNext = null;
      return { kind: 'idle', action: 'idle', loop: false };
    }
    if (workStatusAction && workStatusAction.ongoing && actionId !== workStatusAction.action) {
      return { kind: 'work', action: workStatusAction.action, loop: true };
    }
    if (actionId === 'idle' && !oneShot && !ambientAction && !walking && !thrown && !pinnedAction && !workStatusAction) {
      if (speaking && !suppressVoiceUntilSilent) {
        if (!preRolledWhisperNext) {
          const whisperPool = Array.isArray(effPools?.events?.whisper) && effPools.events.whisper.length > 0
            ? effPools.events.whisper
            : ['idle_wave', 'happy_pat'];
          preRolledWhisperNext = pickNonRepeating(whisperPool, lastSpeakingAction, random) || 'idle_wave';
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
      preRolledIdleNext = rollIdleDecision({
        nearEdge,
        effPools,
        weights,
        fixedEnabled,
        enableWander,
        facing
      });
      return preRolledIdleNext;
    }
    // All finished oneShots, ambients, walks, dangle landings, and terminal work clips return to idle
    return { kind: 'idle', action: 'idle', loop: false };
  }

  function resolve({
    walking = false,
    thrown = false,
    flightSpeed = 0,
    nearEdge = null,
    edgePeekSide = null,
    edgePeekHover = false,
    speaking = false,
    enableWander = true,
    fixedEnabled = false,
    facing = 1,
    skin = null,
    actions = null,
    pools = null,
    weights = DEFAULT_WEIGHTS,
    hasIdleVideo = false
  } = {}) {
    const now = clock();
    const isSpeaking = Boolean(speaking);
    const peekSide = edgePeekSide === 'left' || edgePeekSide === 'right' ? edgePeekSide : null;
    const peekHover = Boolean(edgePeekHover);
    const effSkin = skin || currentSkin;
    const effPools = pools || effSkin?.pools || null;
    const effActions = actions || effSkin?.actions || null;

    if (!peekSide) {
      edgePeekActiveSide = null;
      edgePeekGlancing = false;
      edgePeekGlanceUntil = 0;
      edgePeekGreeted = false;
      edgePeekGreetAction = null;
    }

    if (!isSpeaking) {
      suppressVoiceUntilSilent = false;
      // Never chop an already-playing speakingAction mid-clip when audio ends; only expire on safety timeout!
      if (speakingAction && speakingActionUntil > 0 && now >= speakingActionUntil) {
        speakingAction = null;
        speakingActionUntil = 0;
      }
    }
    if (oneShot && now >= oneShot.until) oneShot = null;
    if (peekSide && oneShot?.action === 'dangle' && oneShot?.continueCurrent) {
      oneShot = null;
    }
    if (workStatusAction && now >= workStatusAction.until) workStatusAction = null;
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
      return { action: sleepStage || 'sleep_loop', sleeping: true, activeToy: 'none', shouldStartWander: false, shouldFlip: false };
    }
    if (sleepStage === 'sleep_wake') {
      speakingAction = null;
      speakingActionUntil = 0;
      if (isSpeaking) suppressVoiceUntilSilent = true;
      pendingFlipAfterTurn = false;
      return { action: 'sleep_wake', sleeping: false, waking: true, activeToy, shouldStartWander: false, shouldFlip: false };
    }

    // Consume pendingFlipAfterTurn immediately so it can never linger unconsumed across interrupting states!
    let shouldFlip = false;
    if (pendingFlipAfterTurn) {
      pendingFlipAfterTurn = false;
      shouldFlip = true;
    }

    if (dragging) {
      return { action: 'dangle', forceLoop: false, sleeping: false, activeToy, shouldStartWander: false, shouldFlip };
    }

    if (oneShot) {
      if (now >= nextBlinkAt) nextBlinkAt = now + 1800;
      return {
        action: oneShot.action,
        oneShotToken: oneShot.token,
        continueCurrent: Boolean(oneShot.continueCurrent),
        dangleLanding: Boolean(oneShot.action === 'dangle' && oneShot.continueCurrent),
        sleeping: false,
        activeToy,
        shouldStartWander: false,
        shouldFlip
      };
    }

    // High-speed thrown flight: lock dangle (with forceLoop: false; app.mjs applies holdLoop) until speed drops < 400 px/s
    if (thrown && Number(flightSpeed) >= 400) {
      speakingAction = null;
      speakingActionUntil = 0;
      ambientAction = null;
      pendingChainRoll = false;
      pendingWander = null;
      return { action: 'dangle', forceLoop: false, flying: true, sleeping: false, activeToy, shouldStartWander: false, shouldFlip };
    }

    // Persistent screen-edge 3-stage VPet interaction (SideHide / proximity greeting):
    //   Stage 1 (!edgePeekHover): calmly clings upright at border blinking (`edge_cling_open` <-> `edge_cling_blink`),
    //     only occasionally triggering ONE look-around glance (`edge_cling`, every 16-30s) then returning to calm blinking!
    //   Stage 2 (edgePeekHover): leans upper body diagonally OUT into desktop and waves ONCE with `idle_wave` -> calm leaned-out `idle`
    //   Always suppresses autonomous ambient/wander/turn rolls while peeking.
    if (peekSide) {
      speakingAction = null;
      speakingActionUntil = 0;
      ambientAction = null;
      pendingChainRoll = false;
      pendingWander = null;
      pendingFlipAfterTurn = false;
      const peekFacing = peekSide === 'left' ? 1 : -1;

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
          edgePeekGlancing = false;
          edgePeekGlanceUntil = 0;
          scheduleNextEdgeGlance(now);
          scheduleNextEdgeBlink(now);
          edgeBlinkUntil = 0;
        }

        const hasClingOpen = Boolean(effActions?.edge_cling_open);
        const hasClingBlink = Boolean(effActions?.edge_cling_blink);
        const hasClingVideo = Boolean(!effActions || effActions.edge_cling);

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
            action: 'edge_cling',
            loop: false,
            forceLoop: false,
            facing: peekFacing,
            edgePeekSide: peekSide,
            edgePeekHover: false,
            edgePeekGreeting: false,
            edgePeekGlancing: true,
            sleeping: false,
            activeToy,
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
            peekAction = 'edge_cling_blink';
            peekLoop = false;
          } else {
            peekAction = 'edge_cling_open';
            peekLoop = true;
          }
        } else if (!effActions || effActions.edge_cling) {
          peekAction = 'edge_cling';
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
          activeToy,
          shouldStartWander: false,
          shouldFlip: false
        };
      }

      edgePeekGlancing = false;
      edgePeekGlanceUntil = 0;
      if (!edgePeekGreeted) {
        edgePeekGreeted = true;
        edgePeekGreetAction = (!effActions || effActions.idle_wave) ? 'idle_wave' : 'idle';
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
          activeToy,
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
        activeToy,
        shouldStartWander: false,
        shouldFlip: false
      };
    }

    if (lockedBy) {
      speakingAction = null;
      speakingActionUntil = 0;
      return { action: 'idle', sleeping: false, activeToy, shouldStartWander: false, shouldFlip };
    }

    if (activeToy === 'coin' && toyEngaged) {
      speakingAction = null;
      speakingActionUntil = 0;
      pendingWander = null;
      return { action: 'coin_sparkle', forceLoop: true, sleeping: false, activeToy, shouldStartWander: false, shouldFlip };
    }
    if (activeToy === 'glowstick' && toyEngaged) {
      speakingAction = null;
      speakingActionUntil = 0;
      pendingWander = null;
      const glowAction = effActions?.wave_glowstick
        ? 'wave_glowstick'
        : (effActions?.idol_cheer ? 'idol_cheer' : 'idle_wave');
      return { action: glowAction, forceLoop: true, sleeping: false, activeToy, shouldStartWander: false, shouldFlip };
    }

    if (walking) {
      speakingAction = null;
      speakingActionUntil = 0;
      pendingWander = null;
      return {
        action: activeToy === 'coin' ? 'coin_sparkle' : activeMoveAction,
        forceLoop: activeToy === 'coin' ? true : undefined,
        sleeping: false,
        activeToy,
        shouldStartWander: false,
        shouldFlip
      };
    }

    if (pinnedAction) {
      return { action: pinnedAction, sleeping: false, activeToy, shouldStartWander: false, shouldFlip };
    }
    if (workStatusAction) {
      speakingAction = null;
      speakingActionUntil = 0;
      return {
        action: workStatusAction.action,
        forceLoop: Boolean(workStatusAction.ongoing),
        sleeping: false,
        activeToy,
        shouldStartWander: false,
        shouldFlip
      };
    }

    // Live voice playback gesture:
    //   1. Never preempt an already-playing ambientAction mid-clip!
    //   2. Once a speakingAction clip starts, NEVER chop it mid-clip when audio ends early — finish to onClipEnded!
    //   3. Never fire a redundant whisper clip on the trailing tail of wake-up voice right after sleep_wake!
    if (speakingAction && !thrown && activeToy === 'none') {
      pendingChainRoll = false;
      pendingWander = null;
      return {
        action: speakingAction,
        loop: false,
        forceLoop: false,
        speaking: isSpeaking,
        sleeping: false,
        activeToy,
        shouldStartWander: false,
        shouldFlip
      };
    }

    if (isSpeaking && !suppressVoiceUntilSilent && !ambientAction && !thrown && activeToy === 'none') {
      pendingChainRoll = false;
      pendingWander = null;
      const whisperPool = Array.isArray(effPools?.events?.whisper) && effPools.events.whisper.length > 0
        ? effPools.events.whisper
        : ['idle_wave', 'happy_pat'];
      speakingAction = (preRolledWhisperNext && whisperPool.includes(preRolledWhisperNext))
        ? preRolledWhisperNext
        : (pickNonRepeating(whisperPool, lastSpeakingAction, random) || 'idle_wave');
      preRolledWhisperNext = null;
      speakingActionUntil = now + 14000;
      lastSpeakingAction = speakingAction;
      return {
        action: speakingAction,
        loop: false,
        forceLoop: false,
        speaking: true,
        sleeping: false,
        activeToy,
        shouldStartWander: false,
        shouldFlip
      };
    }

    // Desktop edge reaction: when Kotone arrives at or is placed near the left/right screen edge,
    // naturally play edge_peek (peeking out from the border) with a 45s cooldown so it never spams.
    if (nearEdge && nearEdge !== lastNearEdge && activeToy === 'none' && !ambientAction && (now - lastEdgePeekAt >= 45000)) {
      lastNearEdge = nearEdge;
      lastEdgePeekAt = now;
      lastAmbientAction = 'edge_peek';
      ambientAction = { action: 'edge_peek', kind: 'category', until: now + 14000 };
      return { action: 'edge_peek', sleeping: false, activeToy, shouldStartWander: false, shouldFlip };
    }
    lastNearEdge = nearEdge || null;

    // Seamless dsh-pet weighted chain:
    //   - When idle is a real .webm video, ONLY roll on clip `ended` (zero mid-clip jump cuts!)
    //   - When idle is a static PNG, roll on timer cadence
    let shouldStartWander = false;
    let moveParams = null;
    let moveAction = 'walk';
    const readyToRoll = hasIdleVideo ? pendingChainRoll : (!ambientAction && now >= nextAmbientAt);

    if (pendingWander && (now > pendingWander.expiresAt || fixedEnabled || !enableWander || activeToy !== 'none' || ambientAction)) {
      pendingWander = null;
    }

    if (!ambientAction && activeToy === 'none' && readyToRoll) {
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
          facing
        });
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
    } else if (!ambientAction && activeToy === 'none' && pendingWander) {
      shouldStartWander = true;
      moveParams = pendingWander.moveParams;
      moveAction = pendingWander.moveAction;
      activeMoveAction = moveAction;
      pendingWander = null;
    }

    if (ambientAction) {
      return { action: ambientAction.action, sleeping: false, activeToy, shouldStartWander: false, shouldFlip };
    }

    // Static PNG mode natural blinking (real idle.webm already blinks organically!)
    if (!hasIdleVideo) {
      if (now >= nextBlinkAt) {
        blinkUntil = now + 150;
        nextBlinkAt = now + 2800 + Math.floor(random() * 3400);
      }
      if (now < blinkUntil) {
        return { action: 'idle_blink', sleeping: false, activeToy, shouldStartWander, moveParams, moveAction, shouldFlip };
      }
    }

    return { action: 'idle', sleeping: false, activeToy, shouldStartWander, moveParams, moveAction, shouldFlip };
  }

  return {
    resolve,
    peekNextAfterClip,
    onClipEnded,
    onDragStart,
    onDragEnd,
    onImpact,
    onTap,
    startSleep,
    wakeUp,
    toggleSleep,
    setToy,
    setToyEngaged,
    setLocked,
    setSkin,
    setWorkStatus,
    clearWorkStatus,
    stopWorkStatusGracefully,
    setOneShot,
    clearOneShot,
    triggerExternalAction,
    isSleeping: () => sleeping,
    getFlags: () => ({ sleeping, waking: sleepStage === 'sleep_wake', sleepStage, dragging, activeToy, toyEngaged, lockedBy, speakingAction })
  };
}
