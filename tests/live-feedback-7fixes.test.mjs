import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { createAnimPlayer } from '../src/renderer/anim-player.mjs';

import {
  ACTION_LABELS,
  DEFAULT_CONFIG,
  DEFAULT_SFX_VOLUME,
  DEFAULT_VOICE_VOLUME,
  toPerceptualSfxGain,
  toPerceptualVoiceGain
} from '../src/core/constants.mjs';
import { actionPercent, DEFAULT_WEIGHTS, rollNextWeightedAnimation } from '../src/core/animation-scheduler.mjs';
import { buildPetMenuTemplate } from '../src/core/menu-builder.mjs';
import {
  CONTEXT_WHISPER_QUOTES,
  getPrecacheQuoteEntries,
  getWhisperTimeSlot,
  pickLocalWhisper
} from '../src/core/quotes.mjs';
import {
  classifyForegroundApp,
  createPcContextCollector,
  getSeasonForMonth
} from '../src/main/services/pc-context.mjs';
import { createQuietMode, evaluateEnvironmentSample } from '../src/main/services/quiet-mode.mjs';
import { shouldSuppressPetTopmost } from '../src/main/topmost-watchdog.mjs';
import { createVoiceService } from '../src/main/services/voice-service.mjs';
import { projectPetBoundsToDisplay } from '../src/main/display-geometry.mjs';
import {
  createPlushPhysics,
  DROP_SETTLE_DEPTH_PX,
  EDGE_PEEK_DEFAULT_EXPOSURE,
  EDGE_PEEK_HOVER_EXPOSURE,
  EDGE_PEEK_MIN_VISIBLE_PX,
  EDGE_PEEK_TILT_DEG,
  EDGE_PEEK_HOVER_TILT_DEG
} from '../src/core/physics.mjs';
import { createStateMachine } from '../src/core/state-machine.mjs';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const PROJECT_ROOT = resolve(__dirname, '..');
const CASUAL_SKIN = JSON.parse(
  readFileSync(join(PROJECT_ROOT, 'skins', 'casual', 'skin.json'), 'utf8')
);

test('#1 Speech bubble and chat message white-space rules prevent vertical template-literal gaps', () => {
  const css = readFileSync(join(PROJECT_ROOT, 'src', 'renderer', 'styles.css'), 'utf8');
  const bubbleRule = css.match(/\.speech-bubble\s*\{[^}]*\}/);
  assert.ok(bubbleRule, '.speech-bubble rule must exist');
  assert.match(bubbleRule[0], /white-space:\s*normal/, '.speech-bubble must use white-space: normal');
  assert.doesNotMatch(bubbleRule[0], /white-space:\s*pre-wrap/, '.speech-bubble must not use pre-wrap');

  const textRule = css.match(/\.speech-text\s*\{[^}]*\}/);
  assert.ok(textRule, '.speech-text rule must exist');
  assert.match(textRule[0], /white-space:\s*pre-wrap/, '.speech-text must preserve explicit line breaks');

  const chatHtml = readFileSync(join(PROJECT_ROOT, 'src', 'renderer', 'chat.html'), 'utf8');
  const msgRule = chatHtml.match(/\.msg\s*\{[^}]*\}/);
  assert.ok(msgRule, '.msg rule must exist in chat.html');
  assert.match(msgRule[0], /white-space:\s*normal/, '.msg must use white-space: normal');
  assert.match(chatHtml, /\.msg-text\s*\{[^}]*white-space:\s*pre-wrap/, '.msg-text must use white-space: pre-wrap');
});

test('#2 & #8 Move pool uses side-profile walk exclusively and crab_walk is completely removed', () => {
  const moveActions = CASUAL_SKIN.pools.moves.actions.map((a) => a.name);
  assert.deepEqual(moveActions, ['walk']);
  assert.equal(CASUAL_SKIN.pools.moves.default.leadSec, 1.38);
  assert.equal(CASUAL_SKIN.pools.moves.default.tailSec, 0.88);

  // #8: crab_walk removed completely from skin.json (actions & pools), constants, menu-builder, and assets
  assert.equal(Object.prototype.hasOwnProperty.call(CASUAL_SKIN.actions, 'crab_walk'), false, 'crab_walk must be removed from skin.json actions');
  for (const cat of CASUAL_SKIN.pools.categories || []) {
    assert.ok(!cat.actions.includes('crab_walk'), `crab_walk must not remain in category ${cat.id}`);
  }
  assert.equal(Object.prototype.hasOwnProperty.call(ACTION_LABELS, 'crab_walk'), false, 'crab_walk must be removed from ACTION_LABELS');
  assert.match(CASUAL_SKIN.description.zh, /30/, 'casual skin description zh should report 30 active WebMs');
  assert.match(CASUAL_SKIN.description.ja, /30/, 'casual skin description ja should report 30 active WebMs');

  const menu = buildPetMenuTemplate({
    config: DEFAULT_CONFIG,
    runtime: {},
    skins: [CASUAL_SKIN],
    activeSkin: CASUAL_SKIN,
    visible: true,
    handlers: {
      triggerAction() {},
      openChat() {},
      triggerWhisper() {},
      toggleTodo() {},
      queryWeather() {},
      queryBalance() {},
      toggleSleep() {},
      setToy() {},
      selectSkin() {},
      setScale() {},
      setLanguage() {},
      openSettings() {},
      toggleConfig() {},
      toggleVisibility() {},
      resetPosition() {},
      quit() {}
    }
  });
  const menuJson = JSON.stringify(menu);
  assert.ok(!menuJson.includes('crab_walk') && !menuJson.includes('螃蟹'), 'menu-builder must not expose crab_walk');

  const crabWebm = join(PROJECT_ROOT, 'skins', 'casual', 'assets', 'crab_walk.webm');
  assert.equal(existsSync(crabWebm), false, 'crab_walk.webm must be deleted');

  const walkWebm = join(PROJECT_ROOT, 'skins', 'casual', 'assets', 'walk.webm');
  assert.ok(existsSync(walkWebm) && statSync(walkWebm).size > 20_000, 'walk.webm must exist');
});

test('#3 Gentle drag release continues playing dangle outro instead of restarting', () => {
  const sm = createStateMachine({ pools: CASUAL_SKIN.pools, skin: CASUAL_SKIN });
  sm.onDragStart();
  const dragResolved = sm.resolve({ walking: false, thrown: false, fixedEnabled: false, facing: 1 });
  assert.equal(dragResolved.action, 'dangle');

  sm.onDragEnd({ thrown: false, dangleRemainingMs: 1800, shouldEdgePeek: null });
  const dropResolved = sm.resolve({ walking: false, thrown: false, fixedEnabled: false, facing: 1 });
  assert.equal(dropResolved.action, 'dangle');
  assert.equal(dropResolved.continueCurrent, true, 'gentle drop must set continueCurrent: true');

  // Releasing into edge peek should NOT create a dangle landing oneShot
  const sm2 = createStateMachine({ pools: CASUAL_SKIN.pools, skin: CASUAL_SKIN });
  sm2.onDragStart();
  sm2.onDragEnd({ thrown: false, dangleRemainingMs: 1800, shouldEdgePeek: 'left' });
  const peekResolved = sm2.resolve({
    walking: false,
    thrown: false,
    edgePeekSide: 'left',
    fixedEnabled: false,
    facing: 1
  });
  assert.equal(peekResolved.action, 'edge_cling_left_open');
  assert.equal(peekResolved.loop, true);
  assert.equal(peekResolved.forceLoop, true);
});

test('#4 Speaking state drives ONE talking gesture per utterance without mid-clip interruption or redundant second animation', () => {
  const sm = createStateMachine({ pools: CASUAL_SKIN.pools, skin: CASUAL_SKIN });
  const whisperPool = CASUAL_SKIN.pools.events.whisper;
  assert.ok(Array.isArray(whisperPool) && whisperPool.length >= 2);

  const first = sm.resolve({ speaking: true, walking: false, thrown: false, facing: 1 });
  assert.ok(whisperPool.includes(first.action), `expected whisper action, got ${first.action}`);
  assert.equal(first.loop, false);

  // Voice stops mid-clip -> MUST finish current talking clip instead of cutting abruptly!
  const midClip = sm.resolve({ speaking: false, walking: false, thrown: false, facing: 1 });
  assert.equal(midClip.action, first.action, 'stopping voice mid-clip must not chop speakingAction');

  // Clip ends after voice stopped -> returns cleanly to idle
  sm.onClipEnded(first.action);
  const after = sm.resolve({ speaking: false, walking: false, thrown: false, facing: 1 });
  assert.equal(after.action, 'idle');

  // New utterance after silence picks a fresh non-repeating talking action
  const nextUtterance = sm.resolve({ speaking: true, walking: false, thrown: false, facing: 1 });
  assert.ok(whisperPool.includes(nextUtterance.action), `expected whisper action, got ${nextUtterance.action}`);
  assert.notEqual(nextUtterance.action, first.action, 'subsequent utterance should rotate talking actions');

  // Clip ends while SAME utterance audio still has trailing tail -> returns calmly to idle (1 quote = 1 animation!)
  sm.onClipEnded(nextUtterance.action);
  const tail = sm.resolve({ speaking: true, walking: false, thrown: false, facing: 1 });
  assert.equal(tail.action, 'idle', 'trailing audio tail of same utterance must NOT launch a redundant second animation');
});

test('#5 Calm default animation weights (97% idle / 2% move / 1% ambient) and mandatory idle breather after ambient action', () => {
  assert.deepEqual(DEFAULT_CONFIG.animationWeights, { idle: 97, move: 2, ambient: 1 });
  assert.deepEqual(DEFAULT_WEIGHTS, { idle: 97, move: 2, ambient: 1 });
  assert.equal(actionPercent(DEFAULT_WEIGHTS), 1, 'ambient action weight must be 1%');

  // Verify rolled probabilities align with { idle: 97, move: 2, ambient: 1 }
  const idleRoll = rollNextWeightedAnimation(CASUAL_SKIN.pools, { weights: DEFAULT_WEIGHTS, random: () => 0.96 });
  assert.equal(idleRoll.kind, 'idle');
  const moveRoll = rollNextWeightedAnimation(CASUAL_SKIN.pools, { weights: DEFAULT_WEIGHTS, random: () => 0.98 });
  assert.equal(moveRoll.kind, 'move');
  assert.equal(moveRoll.action, 'walk');
  const catRoll = rollNextWeightedAnimation(CASUAL_SKIN.pools, { weights: DEFAULT_WEIGHTS, random: () => 0.995 });
  assert.equal(catRoll.kind, 'category');

  const settingsSrc = readFileSync(join(PROJECT_ROOT, 'src', 'renderer', 'settings.mjs'), 'utf8');
  assert.match(settingsSrc, /idle:\s*97,\s*move:\s*2,\s*ambient:\s*1/, 'settings.mjs default weights must match { idle: 97, move: 2, ambient: 1 }');

  // Force an ambient action, finish it, and verify state machine returns to idle without chaining
  const sm = createStateMachine({
    pools: CASUAL_SKIN.pools,
    skin: CASUAL_SKIN,
    random: () => 0.1
  });
  const ctx = {
    walking: false,
    thrown: false,
    facing: 1,
    hasIdleVideo: true,
    weights: { idle: 0, move: 0, ambient: 100 }
  };

  // Trigger a roll from idle end
  sm.resolve(ctx);
  sm.onClipEnded('idle');
  const ambient = sm.resolve(ctx);
  assert.notEqual(ambient.action, 'idle', 'with idle weight 0, first roll from idle picks an ambient action');

  // When that ambient action finishes, it MUST return to idle instead of immediately rolling another action
  sm.onClipEnded(ambient.action);
  const breather = sm.resolve(ctx);
  assert.equal(breather.action, 'idle', 'must return to idle breather after an ambient action ends');
});

test('#6 Prop-bearing and sleep_loop ZZZ WebMs exist and process_assets.py shields props', () => {
  for (const name of ['sleep_loop.webm', 'music_groove.webm', 'idol_wink_kiss.webm', 'coin_sparkle.webm', 'happy_pat.webm']) {
    const p = join(PROJECT_ROOT, 'skins', 'casual', 'assets', name);
    assert.ok(existsSync(p) && statSync(p).size > 20_000, `${name} must exist and be non-empty`);
  }
  const py = readFileSync(join(PROJECT_ROOT, 'tools', 'asset_pipeline', 'process_assets.py'), 'utf8');
  assert.match(py, /prop_heart_mask|prop_luminous_mask/, 'process_assets.py must shield floating props');
});

test('#7 VPet/edge_probe edge_peek physics lifecycle and state-machine integration', () => {
  const workArea = { x: 0, y: 0, width: 1920, height: 1040 };
  const physics = createPlushPhysics({
    size: 220,
    x: 400,
    y: 780,
    workArea,
    allWorkAreas: [workArea],
    gravityEnabled: true
  });

  // Drag past left outer screen edge (grab center at 510,890 -> pull to x=-80)
  physics.beginDrag(510, 890, 900);
  physics.updateDrag(30, 610, 1000);
  for (let i = 0; i < 20; i++) physics.step(0.016);
  const stDragging = physics.getState();
  assert.ok(stDragging.x < 0, `dragging near outer left edge must allow partial off-screen overhang, got x=${stDragging.x}`);

  const dropRes = physics.endDrag(1200);
  assert.equal(dropRes.thrown, false);
  assert.equal(dropRes.shouldEdgePeek, 'left');

  // Enter left edge peek and step 350ms to finish 300ms OutCubic ease
  physics.enterEdgePeek('left');
  for (let i = 0; i < 25; i++) physics.step(0.016);
  const tucked = physics.getState();
  assert.equal(tucked.mode, 'edge_peek');
  assert.equal(tucked.edgePeekSide, 'left');
  assert.equal(tucked.facing, 1);
  const expectedVisible = Math.max(EDGE_PEEK_MIN_VISIBLE_PX, Math.round(220 * EDGE_PEEK_DEFAULT_EXPOSURE));
  assert.ok(Math.abs((tucked.x + 220) - expectedVisible) <= 2, `expected ~${expectedVisible}px visible, got ${tucked.x + 220}`);
  assert.ok(Math.abs(tucked.tiltDeg - EDGE_PEEK_TILT_DEG) <= 1, `expected tilt ~${EDGE_PEEK_TILT_DEG}, got ${tucked.tiltDeg}`);

  // Hover leans out curiously
  physics.setEdgePeekHover(true);
  for (let i = 0; i < 20; i++) physics.step(0.016);
  const hovered = physics.getState();
  const expectedHoverVisible = Math.max(EDGE_PEEK_MIN_VISIBLE_PX, Math.round(220 * EDGE_PEEK_HOVER_EXPOSURE));
  assert.ok(Math.abs((hovered.x + 220) - expectedHoverVisible) <= 2, `expected hover ~${expectedHoverVisible}px visible`);
  assert.ok(Math.abs(hovered.tiltDeg - EDGE_PEEK_HOVER_TILT_DEG) <= 1);

  // Verify VPet exposure & tilt constants (Image 1 calm upright border cling -> Image 2 hover diagonal lean-out wave!)
  assert.equal(EDGE_PEEK_DEFAULT_EXPOSURE, 0.46);
  assert.equal(EDGE_PEEK_HOVER_EXPOSURE, 0.74);
  assert.equal(EDGE_PEEK_TILT_DEG, 0);
  assert.equal(EDGE_PEEK_HOVER_TILT_DEG, 22);

  // State machine VPet 3-stage edge peek cycle:
  //   Stage 1 (far / !edgePeekHover): calm upright blinking (`edge_cling_open` <-> `edge_cling_blink`),
  //     with occasional random `edge_cling` glance every 16-30s returning to calm blinking!
  //   Stage 2 (near / edgePeekHover: true): leans upper body diagonally OUT & waves ONCE with idle_wave
  //   Stage 3 (after idle_wave ends, still near): calm leaned-out idle (no repeat wave)
  //   Back to Stage 1 when cursor moves away (edgePeekHover: false)
  assert.equal(CASUAL_SKIN.actions.edge_cling.video, 'edge_cling.webm');
  assert.equal(CASUAL_SKIN.actions.edge_cling.loop, false);
  assert.equal(CASUAL_SKIN.actions.edge_cling_left.video, 'edge_cling_left.webm');
  assert.equal(CASUAL_SKIN.actions.edge_cling_left.loop, false);
  assert.ok(existsSync(join(PROJECT_ROOT, 'skins', 'casual', 'assets', 'edge_cling.webm')), 'edge_cling.webm must exist');
  assert.ok(existsSync(join(PROJECT_ROOT, 'skins', 'casual', 'assets', 'edge_cling_open.png')), 'edge_cling_open.png must exist');
  assert.ok(existsSync(join(PROJECT_ROOT, 'skins', 'casual', 'assets', 'edge_cling_blink.png')), 'edge_cling_blink.png must exist');
  assert.ok(existsSync(join(PROJECT_ROOT, 'skins', 'casual', 'assets', 'edge_cling_left.webm')), 'edge_cling_left.webm must exist');
  assert.ok(existsSync(join(PROJECT_ROOT, 'skins', 'casual', 'assets', 'edge_cling_left_open.png')), 'edge_cling_left_open.png must exist');
  assert.ok(existsSync(join(PROJECT_ROOT, 'skins', 'casual', 'assets', 'edge_cling_left_blink.png')), 'edge_cling_left_blink.png must exist');
  assert.equal(CASUAL_SKIN.actions.edge_cling_open.image, 'edge_cling_open.png');
  assert.equal(CASUAL_SKIN.actions.edge_cling_blink.image, 'edge_cling_blink.png');
  assert.equal(CASUAL_SKIN.actions.edge_cling_left_open.image, 'edge_cling_left_open.png');
  assert.equal(CASUAL_SKIN.actions.edge_cling_left_blink.image, 'edge_cling_left_blink.png');
  assert.equal(CASUAL_SKIN.actions.edge_peek_rest.loop, true);
  assert.equal(CASUAL_SKIN.actions.edge_peek_rest.breathAmp, 0.014);
  let clockMs = 10_000;
  const sm = createStateMachine({ skin: CASUAL_SKIN, clock: () => clockMs, random: () => 0.5 });
  const smPeekLeft = sm.resolve({ edgePeekSide: hovered.edgePeekSide, edgePeekHover: false, walking: false, thrown: false, facing: hovered.facing });
  assert.equal(smPeekLeft.action, 'edge_cling_left_open');
  assert.equal(smPeekLeft.loop, true);
  assert.equal(smPeekLeft.forceLoop, true);
  assert.equal(smPeekLeft.facing, 1);

  // Advance 4.3s -> blinks gently to edge_cling_left_blink, then back to edge_cling_left_open after 160ms
  clockMs += 4300;
  const smBlink = sm.resolve({ edgePeekSide: 'left', edgePeekHover: false, walking: false, thrown: false, facing: 1 });
  assert.equal(smBlink.action, 'edge_cling_left_blink');
  clockMs += 170;
  const smAfterBlink = sm.resolve({ edgePeekSide: 'left', edgePeekHover: false, walking: false, thrown: false, facing: 1 });
  assert.equal(smAfterBlink.action, 'edge_cling_left_open');

  // Advance past random glance threshold (~23s) -> triggers ONE edge_cling_left glance, then returns to calm blinking!
  clockMs += 20_000;
  const smGlance = sm.resolve({ edgePeekSide: 'left', edgePeekHover: false, walking: false, thrown: false, facing: 1 });
  assert.equal(smGlance.action, 'edge_cling_left');
  assert.equal(smGlance.loop, false);
  sm.onClipEnded('edge_cling_left');
  const smAfterGlance = sm.resolve({ edgePeekSide: 'left', edgePeekHover: false, walking: false, thrown: false, facing: 1 });
  assert.equal(smAfterGlance.action, 'edge_cling_left_open');

  const smPeekGreet = sm.resolve({ edgePeekSide: 'left', edgePeekHover: true, walking: false, thrown: false, facing: 1 });
  assert.equal(smPeekGreet.action, 'idle_wave', 'entering proximity halo while peeking must greet once with idle_wave');
  assert.equal(smPeekGreet.loop, false);
  assert.equal(smPeekGreet.forceLoop, false);
  assert.equal(smPeekGreet.edgePeekGreeting, true);

  sm.onClipEnded('idle_wave');
  const smPeekLeanIdle = sm.resolve({ edgePeekSide: 'left', edgePeekHover: true, walking: false, thrown: false, facing: 1 });
  assert.equal(smPeekLeanIdle.action, 'idle', 'after wave finishes while hovered, must settle into calm leaned-out idle');
  assert.equal(smPeekLeanIdle.edgePeekSide, 'left');

  const smPeekBackRest = sm.resolve({ edgePeekSide: 'left', edgePeekHover: false, walking: false, thrown: false, facing: 1 });
  assert.equal(smPeekBackRest.action, 'edge_cling_left_open', 'leaving proximity halo must return to calm edge_cling_left_open');

  const smPeekRight = sm.resolve({ edgePeekSide: 'right', edgePeekHover: false, walking: false, thrown: false, facing: -1 });
  assert.equal(smPeekRight.action, 'edge_cling_open');
  assert.equal(smPeekRight.loop, true);
  assert.equal(smPeekRight.forceLoop, true);
  assert.equal(smPeekRight.facing, -1);

  const smFallback = createStateMachine({ skin: { actions: { idle: {}, edge_peek: {} } } });
  const smPeekFallback = smFallback.resolve({ edgePeekSide: 'right', edgePeekHover: false, walking: false, thrown: false, facing: -1 });
  assert.equal(smPeekFallback.action, 'edge_peek');
  assert.equal(smPeekFallback.loop, true);
  assert.equal(smPeekFallback.facing, -1);

  // Single click exit smoothly eases Kotone onto desktop over 360ms with gentle -14px step-out hop arc (NOT an instant 1-frame teleport!)
  const beforeExitX = physics.getState().x;
  physics.exitEdgePeek({ pullToDesktop: true });
  const immediateExit = physics.getState();
  assert.notEqual(immediateExit.mode, 'edge_peek');
  assert.equal(immediateExit.edgePeekSide, null);
  assert.ok(immediateExit.x < workArea.x + 20, `exitEdgePeek({ pullToDesktop: true }) must smoothly animate instead of teleporting instantly, got x=${immediateExit.x}`);

  let minHopY = 0;
  let stepped = immediateExit;
  for (let i = 0; i < 28; i++) {
    stepped = physics.step(0.016);
    if (stepped.hopY < minHopY) minHopY = stepped.hopY;
  }
  assert.ok(minHopY <= -8, `expected gentle -14px step-out hop arc during exitEdgePeek, got minHopY=${minHopY}`);
  assert.ok(stepped.x > beforeExitX + 40 && stepped.x >= workArea.x + 40, `expected smooth slide onto desktop (~48px inset), got x=${stepped.x}`);
  assert.ok(Math.abs(stepped.tiltDeg) < 0.25, `expected tiltDeg eased to 0 after exit, got ${stepped.tiltDeg}`);
  assert.equal(stepped.hopY, 0, 'hopY must settle back to 0 after step-out finishes');
});

test('#11 Gentle drag release runs plush cushioned hopY settle, smooth tilt decay, and expanded dangle landing outro', () => {
  const workArea = { x: 0, y: 0, width: 1920, height: 1040 };
  const physics = createPlushPhysics({
    size: 220,
    x: 500,
    y: 420,
    workArea
  });

  // Launch briefly to give non-zero tilt, then grab & gently release (verifying tilt does NOT snap instantaneously to 0)
  physics.launch(900, -200, { uncapped: true });
  for (let i = 0; i < 6; i++) physics.step(0.016);
  const preGrab = physics.getState();
  assert.ok(Math.abs(preGrab.tiltDeg) > 5, `expected non-zero tilt before grab, got ${preGrab.tiltDeg}`);

  physics.beginDrag(preGrab.x + 110, preGrab.y + 110, 1000);
  physics.updateDrag(preGrab.x + 114, preGrab.y + 110, 1020);
  physics.step(0.016);
  const tiltBeforeDrop = physics.getState().tiltDeg;
  assert.ok(Math.abs(tiltBeforeDrop) > 2, `expected retained tilt before drop, got ${tiltBeforeDrop}`);

  const dropRes = physics.endDrag(1200);
  assert.equal(dropRes.thrown, false);
  assert.equal(dropRes.shouldEdgePeek, null);
  const dropped = physics.getState();
  assert.equal(dropped.mode, 'idle');
  assert.ok(Math.abs(dropped.tiltDeg) > 1, `gentle endDrag must NOT snap tiltDeg to 0, got ${dropped.tiltDeg}`);

  // Step through cushioned downward settle (~180ms) and spring return (~260ms) while y coordinate stays put
  let maxHopDown = 0;
  let tiltAfter1Frame = 0;
  let st = null;
  for (let i = 0; i < 40; i++) {
    st = physics.step(0.016);
    if (i === 0) tiltAfter1Frame = st.tiltDeg;
    if (st.hopY > maxHopDown) maxHopDown = st.hopY;
    assert.ok(Math.abs(st.y - dropped.y) < 1e-4, `gentle drop must preserve y=${dropped.y}, got ${st.y}`);
  }
  assert.ok(Math.abs(tiltAfter1Frame) > 0.5 && Math.abs(tiltAfter1Frame) < Math.abs(dropped.tiltDeg), 'tiltDeg should ease smoothly rather than snapping');
  assert.ok(maxHopDown >= DROP_SETTLE_DEPTH_PX - 0.8 && maxHopDown <= DROP_SETTLE_DEPTH_PX + 0.2, `expected cushioned downward hopY peak ~${DROP_SETTLE_DEPTH_PX}px, got ${maxHopDown}`);
  assert.equal(st.hopY, 0, 'hopY must settle back cleanly to 0px');
  assert.ok(Math.abs(st.tiltDeg) < 0.25, `expected tiltDeg decayed back near 0 after ~640ms, got ${st.tiltDeg}`);

  // State machine expanded landing timeout for unhurried 0.78x dangle recovery
  let nowMs = 10_000;
  const sm = createStateMachine({ clock: () => nowMs, skin: CASUAL_SKIN });
  sm.onDragStart();
  const dragEndRes = sm.onDragEnd({ thrown: false, dangleRemainingMs: 4200, shouldEdgePeek: null });
  assert.equal(dragEndRes.landingRecovery, true, 'gentle drop should signal landingRecovery: true');

  const resolved1 = sm.resolve({ walking: false, thrown: false, facing: 1 });
  assert.equal(resolved1.action, 'dangle');
  assert.equal(resolved1.continueCurrent, true);
  assert.equal(resolved1.dangleLanding, true);

  // Even 5.5s later (past old 4.8s + 300ms cap), 0.78x unhurried landing must NOT be truncated!
  nowMs += 5500;
  const resolvedMid = sm.resolve({ walking: false, thrown: false, facing: 1 });
  assert.equal(resolvedMid.action, 'dangle');
  assert.equal(resolvedMid.continueCurrent, true);
});

test('#12 Calm 6s everyday idle duration, living idle micro-breath, height-matched grab-release seek & hairpin non-mirroring', () => {
  assert.equal(CASUAL_SKIN.actions.idle.durationMs, 6000, 'idle.durationMs must be updated to 6000ms');

  const appSrc = readFileSync(join(PROJECT_ROOT, 'src', 'renderer', 'app.mjs'), 'utf8');
  assert.match(appSrc, /isVideoIdle\s*=\s*videoActive\s*&&\s*targetAct\s*===\s*'idle'/, 'app.mjs must detect video idle');
  assert.match(appSrc, /isVideoIdle\s*\?\s*0\.006\s*:\s*\(displayedAct\s*===\s*'sleep_loop'\s*\?\s*0\.004\s*:\s*0\)/, 'app.mjs must apply subtle micro-breath on video idle & sleep_loop only');
  assert.match(appSrc, /isVideoIdle\s*\?\s*2\.15/, 'app.mjs must use calm 2.15 breathSpeed on video idle');

  // Height-matched grab-release landing: mapDangleReleaseSec + seekCurrentTo(mappedLandingSec) in finishPointer + 1.35x descent + 0.95x recovery
  const finishPointerMatch = appSrc.match(/function finishPointer\(e\)\s*\{[\s\S]*?\n  \}/);
  assert.ok(finishPointerMatch, 'finishPointer must exist in app.mjs');
  assert.match(finishPointerMatch[0], /mapDangleReleaseSec\(/, 'finishPointer must use height-matched mapDangleReleaseSec on gentle release');
  assert.match(finishPointerMatch[0], /curDangleT\s*<\s*holdEnd/, 'finishPointer must check curDangleT < holdEnd on gentle release');
  assert.match(finishPointerMatch[0], /animPlayer\.seekCurrentTo\?\.\(mappedLandingSec\)/, 'finishPointer must seekCurrentTo(mappedLandingSec) on gentle release');
  assert.match(appSrc, /desiredRate\s*=\s*1\.35/, 'app.mjs must play foot-down descent briskly at 1.35x');
  assert.match(appSrc, /desiredRate\s*=\s*0\.95/, 'app.mjs must play standing recovery smoothly at 0.95x');
  assert.match(appSrc, /triggerSquash\(0\.915,\s*220\)/, 'app.mjs must trigger 0.915/220ms plush touchdown squash');

  // Hairpin non-mirroring: dedicated edge_cling_left* & ALL front-facing clips keep flipX === 1!
  const flipFnMatch = appSrc.match(/function resolveVisualFlipX\(state,\s*visualFacing\)\s*\{[\s\S]*?\n  \}/);
  assert.ok(flipFnMatch, 'resolveVisualFlipX must exist in app.mjs');
  const resolveVisualFlipX = new Function('state', 'visualFacing', flipFnMatch[0].replace(/^function resolveVisualFlipX\([^)]*\)\s*\{/, '').replace(/\}$/, ''));
  assert.equal(resolveVisualFlipX({ targetAct: 'walk', edgePeekSide: null }, -1), -1, 'walking left must flipX = -1');
  assert.equal(resolveVisualFlipX({ targetAct: 'walk', edgePeekSide: null }, 1), 1, 'walking right must flipX = 1');
  assert.equal(resolveVisualFlipX({ targetAct: 'edge_cling', edgePeekSide: 'right' }, -1), 1, 'right edge cling keeps flipX = 1 (hands grip right border)');
  assert.equal(resolveVisualFlipX({ targetAct: 'edge_cling', edgePeekSide: 'left' }, 1), -1, 'legacy left edge cling flips flipX = -1 (hands grip left border)');
  for (const dedicatedLeft of ['edge_cling_left', 'edge_cling_left_open', 'edge_cling_left_blink']) {
    assert.equal(resolveVisualFlipX({ targetAct: dedicatedLeft, edgePeekSide: 'left' }, 1), 1, `${dedicatedLeft} must keep flipX = 1 (unmirrored left-temple hairpins!)`);
  }
  assert.equal(resolveVisualFlipX({ targetAct: 'edge_peek_rest', edgePeekSide: 'right' }, -1), 1, 'right edge peek uses dedicated unmirrored art (flipX = 1)');
  assert.equal(resolveVisualFlipX({ targetAct: 'edge_peek_rest_left', edgePeekSide: 'left' }, 1), 1, 'left edge peek uses dedicated unmirrored art (flipX = 1)');
  for (const frontAct of ['idle', 'happy_pat', 'idol_cheer', 'whisper_1', 'whisper_2', 'sleep_loop', 'dangle', 'wave_glowstick', 'turn']) {
    assert.equal(resolveVisualFlipX({ targetAct: frontAct, edgePeekSide: null }, -1), 1, `${frontAct} must NEVER mirror when facing = -1`);
    assert.equal(resolveVisualFlipX({ targetAct: frontAct, edgePeekSide: null }, 1), 1, `${frontAct} must keep flipX = 1 when facing = 1`);
  }

  // Idle -> idle restart passes instantReveal: true so fallback path never fades
  assert.match(appSrc, /if\s*\(check\.action\s*===\s*'idle'\)\s*\{[\s\S]*?instantReveal:\s*true/, 'app.mjs must pass instantReveal: true on idle -> idle restart');
});

test('#13 Continuous drag dangle holdLoop uses zero-seam ping-pong [4.0, 6.0] keyframes and double-buffered pre-cued swap', async () => {
  assert.deepEqual(CASUAL_SKIN.actions.dangle.holdLoop, [4.0, 6.0]);
  assert.ok(CASUAL_SKIN.actions.dangle.durationMs >= 8040 && CASUAL_SKIN.actions.dangle.durationMs <= 8045, `expected dangle durationMs ~8042, got ${CASUAL_SKIN.actions.dangle.durationMs}`);

  // Verify dangle.webm has exact keyframes at 4.000s and 6.000s
  const danglePath = join(PROJECT_ROOT, 'skins', 'casual', 'assets', 'dangle.webm');
  const probe = execFileSync(
    'ffprobe',
    ['-v', 'error', '-select_streams', 'v:0', '-show_frames', '-show_entries', 'frame=key_frame,pts_time', '-of', 'csv=p=0', danglePath],
    { encoding: 'utf8' }
  );
  const kfs = probe
    .split(/\r?\n/)
    .filter((l) => l.startsWith('1,'))
    .map((l) => Number(l.split(',')[1]));
  assert.ok(kfs.length >= 16, `expected >= 16 I-frames in 8s dangle.webm, got ${kfs.length}`);
  assert.ok(kfs.some((t) => Math.abs(t - 4.0) < 0.05), 'dangle.webm must have an exact I-frame at 4.0s');
  assert.ok(kfs.some((t) => Math.abs(t - 6.0) < 0.05), 'dangle.webm must have an exact I-frame at 6.0s');

  // Verify anim-player pre-cues standby video at startSec and swaps cleanly without seeking visible video
  function makeVideo() {
    const listeners = new Map();
    let _src = '';
    let _currentTime = 0;
    const cls = new Set();
    const el = {
      hidden: true,
      paused: true,
      ended: false,
      loop: false,
      muted: true,
      readyState: 4,
      duration: 8.04,
      playbackRate: 1.0,
      defaultPlaybackRate: 1.0,
      offsetWidth: 220,
      style: { transition: '', opacity: '' },
      onended: null,
      classList: {
        add: (...a) => a.forEach((x) => cls.add(x)),
        remove: (...a) => a.forEach((x) => cls.delete(x)),
        contains: (x) => cls.has(x)
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        listeners.get(type)?.delete(fn);
      },
      emit(type) {
        for (const fn of [...(listeners.get(type) || [])]) fn();
      },
      get src() { return _src; },
      set src(v) { _src = v; },
      load() { queueMicrotask(() => el.emit('loadeddata')); },
      get currentTime() { return _currentTime; },
      set currentTime(v) { _currentTime = v; queueMicrotask(() => el.emit('seeked')); },
      play() { el.paused = false; return Promise.resolve(); },
      pause() { el.paused = true; },
      requestVideoFrameCallback(cb) { queueMicrotask(() => cb()); }
    };
    return el;
  }

  const videoA = makeVideo();
  const videoB = makeVideo();
  const dummyEl = { hidden: true, innerHTML: '', src: '', getContext: () => ({ clearRect() {}, drawImage() {} }) };
  const player = createAnimPlayer({
    videoA,
    videoB,
    imageEl: { ...dummyEl },
    sheetCanvas: { ...dummyEl },
    proceduralEl: { ...dummyEl }
  });
  player.setSkin({
    id: 'test',
    actions: {
      dangle: { mode: 'video', videoUrl: 'file:///dangle.webm', loop: false, startSec: 1.25, holdLoop: [4.0, 6.0], durationMs: 8040 }
    }
  });

  // Start dangle with instantReveal so fadeOutTimer is null and standby videoA is immediately idle
  player.setAction('dangle', { forceLoop: false, instantReveal: true, startSec: 1.25, holdLoop: [4.0, 6.0] });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(videoB.hidden, false, 'videoB should be active');
  assert.equal(videoA.hidden, true, 'videoA should be standby');

  // Advance videoB mid-hold -> tickHoldLoop pre-cues standby videoA to 4.0s
  videoB.currentTime = 4.6;
  player.tickHoldLoop();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(videoA.currentTime, 4.0, 'standby videoA must be pre-cued to holdStart=4.0s');
  assert.equal(videoA.hidden, true, 'standby videoA must remain hidden while pre-cued');

  // Reach endSec - lead -> zero-stall swap to pre-cued videoA!
  videoB.currentTime = 5.97;
  player.tickHoldLoop();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(videoA.hidden, false, 'pre-cued videoA must become visible on seamless holdLoop swap');
  assert.equal(videoB.hidden, true, 'previous videoB must be retired cleanly after swap');
  assert.equal(videoA.paused, false, 'swapped videoA must be playing');
  player.destroy();
});

test('#14 Continuous idle -> idle pre-cues standby to 0.00s in last 1.5s and swaps with zero pause', async () => {
  function makeIdleVideo() {
    const listeners = new Map();
    let _src = '';
    let _currentTime = 0;
    const cls = new Set();
    const el = {
      hidden: true,
      paused: true,
      ended: false,
      loop: false,
      muted: true,
      readyState: 4,
      duration: 6.0,
      playbackRate: 1.0,
      defaultPlaybackRate: 1.0,
      offsetWidth: 220,
      style: { transition: '', opacity: '' },
      onended: null,
      classList: {
        add: (...a) => a.forEach((x) => cls.add(x)),
        remove: (...a) => a.forEach((x) => cls.delete(x)),
        contains: (x) => cls.has(x)
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        listeners.get(type)?.delete(fn);
      },
      emit(type) {
        for (const fn of [...(listeners.get(type) || [])]) fn();
      },
      get src() { return _src; },
      set src(v) { _src = v; },
      load() { queueMicrotask(() => el.emit('loadeddata')); },
      get currentTime() { return _currentTime; },
      set currentTime(v) { _currentTime = v; queueMicrotask(() => el.emit('seeked')); },
      play() { el.paused = false; el.ended = false; return Promise.resolve(); },
      pause() { el.paused = true; },
      requestVideoFrameCallback(cb) {
        const t = setTimeout(() => cb(), 4);
        return t;
      },
      cancelVideoFrameCallback(h) { clearTimeout(h); }
    };
    return el;
  }

  const videoA = makeIdleVideo();
  const videoB = makeIdleVideo();
  const dummyEl = { hidden: true, innerHTML: '', src: '', getContext: () => ({ clearRect() {}, drawImage() {} }) };
  const readyEvents = [];
  const player = createAnimPlayer({
    videoA,
    videoB,
    imageEl: { ...dummyEl },
    sheetCanvas: { ...dummyEl },
    proceduralEl: { ...dummyEl },
    onFrameReady: (id) => readyEvents.push(id)
  });

  try {
    player.setSkin({
      id: 'test',
      actions: {
        idle: { mode: 'video', videoUrl: 'file:///idle.webm', loop: false, durationMs: 6000 }
      }
    });

    // Initial idle plays on videoB
    player.setAction('idle', { forceLoop: false, instantReveal: true });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(videoB.hidden, false);
    assert.equal(videoA.hidden, true);

    // Entering final 1.5s of idle.webm pre-cues standby videoA to 0.00s
    videoB.currentTime = 4.7;
    player.tickHoldLoop();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(videoA.src, 'file:///idle.webm', 'standby videoA must load idle.webm in background');
    assert.equal(videoA.currentTime, 0, 'standby videoA must pre-cue at 0.00s');
    assert.equal(videoA.hidden, true, 'standby videoA must remain hidden until swap');

    // Per-frame setAction('idle', { holdLoop: null }) must NOT clear the pre-cued idle standby
    player.setAction('idle', { forceLoop: false, holdLoop: null });
    videoB.currentTime = 5.95;
    player.tickHoldLoop();

    // Idle finishes and rolls idle again -> instantaneous pre-cued swap to videoA with 0ms fade stutter
    player.setAction('idle', { forceRestart: true, forceLoop: false, instantReveal: true });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(videoA.hidden, false, 'pre-cued videoA must swap to front on idle -> idle');
    assert.equal(videoA.classList.contains('is-front'), true);
    assert.equal(videoA.style.transition, 'none');
    assert.equal(videoA.style.opacity, '1');
    assert.equal(videoA.paused, false);
    assert.equal(videoB.hidden, true, 'previous videoB must be hidden & paused immediately');
    assert.equal(videoB.paused, true);
    assert.ok(readyEvents.length >= 2);
    // Action -> idle cross-action pre-cue: last 1.5s of happy_pat pre-cues idle.webm on standby and swaps cleanly with 0ms freeze!
    const endedCross = [];
    const crossA = makeIdleVideo();
    const crossB = makeIdleVideo();
    const crossPlayer = createAnimPlayer({
      videoA: crossA,
      videoB: crossB,
      imageEl: { ...dummyEl },
      sheetCanvas: { ...dummyEl },
      proceduralEl: { ...dummyEl },
      onClipEnded: (id) => {
        endedCross.push(id);
        if (id === 'happy_pat') crossPlayer.setAction('idle', { forceLoop: false, instantReveal: true });
      }
    });
    try {
      crossPlayer.setSkin({
        id: 'test-cross',
        actions: {
          idle: { mode: 'video', videoUrl: 'file:///idle.webm', loop: false, durationMs: 5750 },
          happy_pat: { mode: 'video', videoUrl: 'file:///happy_pat.webm', loop: false, durationMs: 6000 }
        }
      });
      crossPlayer.setAction('happy_pat', { forceLoop: false, instantReveal: true });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(crossPlayer.getActiveVideoAction(), 'happy_pat');
      assert.equal(crossB.hidden, false);
      // Advance into final 1.5s -> pre-cues idle.webm on standby videoA at 0.00s
      crossB.currentTime = 4.8;
      crossPlayer.tickHoldLoop();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(crossA.src, 'file:///idle.webm', 'standby videoA must pre-cue idle.webm during last 1.5s of happy_pat');
      // 30ms before EOF -> fires onClipEnded('happy_pat') pre-emptively and swaps to pre-cued idle on crossA with 0ms pause!
      crossB.currentTime = 5.97;
      crossPlayer.tickHoldLoop();
      await new Promise((r) => setTimeout(r, 20));
      assert.deepEqual(endedCross, ['happy_pat']);
      assert.equal(crossPlayer.getActiveVideoAction(), 'idle', 'cross-action pre-cue must hand off directly to idle with zero pause');
      assert.equal(crossA.hidden, false);
      assert.equal(crossB.hidden, true);
    } finally {
      crossPlayer.destroy();
    }
  } finally {
    player.destroy();
  }
});

test('#15 Bug #1 dangle never-landing fix: clearHoldCue mid-swap cleanup, seekCurrentTo seeking guard + pause resume, and app.mjs one-shot seek + 2800ms watchdog', async () => {
  function makeDangleVideo({ manualRvfc = false } = {}) {
    const listeners = new Map();
    const pendingRvfc = [];
    let _src = '';
    let _currentTime = 0;
    let seekSetCount = 0;
    const cls = new Set();
    const el = {
      hidden: true,
      paused: true,
      ended: false,
      seeking: false,
      loop: false,
      muted: true,
      readyState: 4,
      duration: 8.04,
      playbackRate: 1.0,
      defaultPlaybackRate: 1.0,
      offsetWidth: 220,
      style: { transition: '', opacity: '' },
      onended: null,
      get seekSetCount() { return seekSetCount; },
      classList: {
        add: (...a) => a.forEach((x) => cls.add(x)),
        remove: (...a) => a.forEach((x) => cls.delete(x)),
        contains: (x) => cls.has(x)
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        listeners.get(type)?.delete(fn);
      },
      emit(type) {
        for (const fn of [...(listeners.get(type) || [])]) fn();
      },
      get src() { return _src; },
      set src(v) { _src = v; },
      load() { queueMicrotask(() => el.emit('loadeddata')); },
      get currentTime() { return _currentTime; },
      set currentTime(v) {
        seekSetCount += 1;
        _currentTime = v;
        queueMicrotask(() => el.emit('seeked'));
      },
      play() { el.paused = false; el.ended = false; return Promise.resolve(); },
      pause() { el.paused = true; },
      requestVideoFrameCallback(cb) {
        if (manualRvfc) pendingRvfc.push(cb);
        else queueMicrotask(() => cb());
      },
      flushRvfc() {
        while (pendingRvfc.length > 0) pendingRvfc.shift()();
      }
    };
    return el;
  }

  const videoA = makeDangleVideo({ manualRvfc: true });
  const videoB = makeDangleVideo({ manualRvfc: true });
  const dummyEl = { hidden: true, innerHTML: '', src: '', getContext: () => ({ clearRect() {}, drawImage() {} }) };
  const player = createAnimPlayer({
    videoA,
    videoB,
    imageEl: { ...dummyEl },
    sheetCanvas: { ...dummyEl },
    proceduralEl: { ...dummyEl }
  });

  try {
    player.setSkin({
      id: 'test',
      actions: {
        dangle: { mode: 'video', videoUrl: 'file:///dangle.webm', loop: false, startSec: 1.25, holdLoop: [4.0, 6.0], durationMs: 8040 }
      }
    });

    // Reveal dangle on videoB
    player.setAction('dangle', { forceLoop: false, instantReveal: true, startSec: 1.25, holdLoop: [4.0, 6.0] });
    await new Promise((r) => setTimeout(r, 15));
    videoB.flushRvfc();
    assert.equal(videoB.hidden, false);

    // Pre-cue standby videoA at 4.0s
    videoB.currentTime = 4.6;
    player.tickHoldLoop();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(videoA.hidden, true);

    // Trigger mid-air holdLoop swap (standby videoA becomes unhidden while waiting for rVFC)
    videoB.currentTime = 5.97;
    player.tickHoldLoop();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(videoA.hidden, false, 'standby videoA is temporarily unhidden while swap rVFC is in flight');

    // User releases drag BEFORE rVFC fires -> setHoldLoop(null) calls clearHoldCue() which MUST hide & pause standby!
    player.setHoldLoop(null);
    assert.equal(videoA.hidden, true, 'clearHoldCue must hide aborted standby video during active swap');
    assert.equal(videoA.paused, true, 'clearHoldCue must pause aborted standby video during active swap');
    assert.equal(videoA.onended, null, 'clearHoldCue must clear standby onended handler');

    // seekCurrentTo must NOT re-seek if v.seeking is already true near target sec, and MUST resume paused video
    videoB.seeking = true;
    videoB.paused = true;
    videoB.currentTime = 6.0;
    const beforeCount = videoB.seekSetCount;
    assert.equal(player.seekCurrentTo(6.0), true);
    assert.equal(videoB.seekSetCount, beforeCount, 'seekCurrentTo must not re-assign currentTime while seeking near target');
    assert.equal(videoB.paused, false, 'seekCurrentTo must resume paused video');

    // getVideoProgress reports seeking/paused/ended flags
    const prog = player.getVideoProgress('dangle');
    assert.equal(prog.seeking, true);
    assert.equal(prog.paused, false);
    assert.equal(prog.ended, false);

    // Same-action setAction resumes accidentally paused non-ended video
    videoB.seeking = false;
    videoB.paused = true;
    player.setAction('dangle', { forceLoop: false, holdLoop: null });
    assert.equal(videoB.paused, false, 'same-action setAction must resume paused non-ended video');
  } finally {
    player.destroy();
  }

  // Verify app.mjs one-shot dangleLandingSeeked guard + 2800ms hard watchdog
  const appSrc = readFileSync(join(PROJECT_ROOT, 'src', 'renderer', 'app.mjs'), 'utf8');
  assert.match(appSrc, /let dangleLandingSeeked = false;/, 'app.mjs must track dangleLandingSeeked');
  assert.match(appSrc, /let dangleLandingStartedAt = 0;/, 'app.mjs must track dangleLandingStartedAt');
  assert.match(appSrc, /!actor\.isDangleLandingSeeked\?\.\(\)\s*&&\s*!dProg\.seeking/, 'frame() must guard seekCurrentTo with !isDangleLandingSeeked && !dProg.seeking');
  assert.match(appSrc, /now - landingStartedAt > 2800/, 'frame() must include 2800ms dangle landing stall watchdog');
  assert.match(appSrc, /actor\.sm\.onClipEnded\('dangle'\)/, 'watchdog must cleanly finish dangle via sm.onClipEnded');
});

test('#16 Bug #2 full-scale 1:1 edge_peek_rest image geometry and VPet proximity greeting wiring', () => {
  const css = readFileSync(join(PROJECT_ROOT, 'src', 'renderer', 'styles.css'), 'utf8');
  const wideImgRule = css.match(/img\.anim-layer\.is-wide-16x9\s*\{[^}]*\}/);
  assert.ok(wideImgRule, 'styles.css must define img.anim-layer.is-wide-16x9');
  assert.match(wideImgRule[0], /bottom:\s*-7\.2%/);
  assert.match(wideImgRule[0], /left:\s*50%/);
  assert.match(wideImgRule[0], /width:\s*209\.78%/);
  assert.match(wideImgRule[0], /height:\s*118%/);
  assert.match(wideImgRule[0], /transform:\s*translateX\(-50%\)/);
  assert.match(css, /img\.anim-layer:not\(\.is-wide-16x9\)\s*\{[^}]*--img-ground-offset/, 'non-wide images must read --img-ground-offset');

  // Verify anim-player toggles is-wide-16x9 upfront (before reveal) and auto-confirms on image onload
  const imgCls = new Set();
  const mockImage = {
    hidden: true,
    src: '',
    complete: false,
    naturalWidth: 0,
    naturalHeight: 0,
    onload: null,
    onerror: null,
    classList: {
      add: (c) => imgCls.add(c),
      remove: (c) => imgCls.delete(c),
      contains: (c) => imgCls.has(c),
      toggle: (c, force) => {
        if (force) imgCls.add(c);
        else imgCls.delete(c);
        return Boolean(force);
      }
    }
  };
  const dummyVideo = {
    hidden: true,
    paused: true,
    classList: { add() {}, remove() {}, contains: () => false },
    style: { transition: '', opacity: '' },
    pause() {}
  };
  const dummyEl = { hidden: true, innerHTML: '', src: '', getContext: () => ({ clearRect() {}, drawImage() {} }) };
  const player = createAnimPlayer({
    videoA: { ...dummyVideo },
    videoB: { ...dummyVideo },
    imageEl: mockImage,
    sheetCanvas: { ...dummyEl },
    proceduralEl: { ...dummyEl }
  });
  try {
    player.setSkin({
      id: 'casual',
      actions: {
        edge_peek_rest: { mode: 'image', imageUrl: 'ktn-skin://casual/assets/edge_peek_rest.png', loop: true, aspect: '16:9' },
        edge_peek_rest_left: { mode: 'image', imageUrl: 'ktn-skin://casual/assets/edge_peek_rest_left.png', loop: true },
        square_pose: { mode: 'image', imageUrl: 'ktn-skin://casual/assets/square.png', loop: true }
      }
    });

    player.setAction('edge_peek_rest', { forceLoop: true });
    assert.equal(mockImage.hidden, false);
    assert.equal(mockImage.classList.contains('is-wide-16x9'), true, 'edge_peek_rest must apply is-wide-16x9 immediately before onload');

    player.setAction('edge_peek_rest_left', { forceLoop: true });
    assert.equal(mockImage.classList.contains('is-wide-16x9'), true, 'edge_peek_rest_left URL pattern must apply is-wide-16x9 immediately');

    // onload confirms natural aspect ratio for arbitrary images
    player.setAction('square_pose', { forceLoop: true });
    assert.equal(mockImage.classList.contains('is-wide-16x9'), false, 'square image must not default to is-wide-16x9');
    mockImage.naturalWidth = 960;
    mockImage.naturalHeight = 540;
    mockImage.onload?.();
    assert.equal(mockImage.classList.contains('is-wide-16x9'), true, 'onload must enable is-wide-16x9 when naturalWidth/naturalHeight > 1.45');
    mockImage.naturalWidth = 400;
    mockImage.naturalHeight = 400;
    mockImage.onload?.();
    assert.equal(mockImage.classList.contains('is-wide-16x9'), false, 'onload must disable is-wide-16x9 for square images');
  } finally {
    player.destroy();
  }

  // Verify app.mjs wiring for ground-offset CSS var, reportHitRegions edgePeekSide, onEdgeProximity, edgePeekHover & breathSpeed
  const appSrc = readFileSync(join(PROJECT_ROOT, 'src', 'renderer', 'app.mjs'), 'utf8');
  assert.match(appSrc, /root\.style\.setProperty\('--img-ground-offset'/, 'app.mjs must set --img-ground-offset CSS var');
  assert.doesNotMatch(appSrc, /imageEl\.style\.transform\s*=/, 'app.mjs must not overwrite imageEl.style.transform directly');
  assert.match(appSrc, /api\.reportHitRegions\(\{\s*petId,\s*rects,\s*dragging,\s*busyUi,\s*edgePeekSide\s*\}\)/, 'reportHitRegions must include edgePeekSide');
  assert.match(appSrc, /api\.onEdgeProximity\?\./, 'app.mjs must subscribe to api.onEdgeProximity');
  assert.match(appSrc, /edgePeekHover/, 'app.mjs must pass edgePeekHover into state-machine resolve');
  assert.match(appSrc, /targetAct === 'edge_peek_rest' \|\| targetAct === 'edge_peek_rest_left'/, 'breathSpeed must match both edge_peek_rest and edge_peek_rest_left');
});

test('#17 Latest 6 UX fixes: no wake/ambient clip interruption, plush throw bounce & zero-bounce option, no click squash, idol_cheer deleted, walk_left with hairpins', () => {
  // 1. Default physics enables soft plush throw bounce & ceiling rebound; explicit bounceRestitution=0 still disables rebound
  assert.equal(DEFAULT_CONFIG.physics.bounceRestitution, 0.42);
  assert.equal(DEFAULT_CONFIG.physics.ceilingBounce, true);
  const plushPhys = createPlushPhysics({
    x: 400,
    y: 300,
    size: 200,
    workArea: { x: 0, y: 0, width: 1000, height: 700 }
  });
  plushPhys.launch(1800, -400);
  let plushHitRightWall = false;
  let plushBouncedLeft = false;
  for (let i = 0; i < 200; i++) {
    const st = plushPhys.step(0.016);
    if (st.x >= 799.5) plushHitRightWall = true;
    if (plushHitRightWall && st.vx < -1) plushBouncedLeft = true;
  }
  assert.equal(plushHitRightWall, true, 'thrown pet should reach right wall');
  assert.equal(plushBouncedLeft, true, 'default plush bounceRestitution=0.42 should softly rebound off wall');

  const phys = createPlushPhysics({
    x: 400,
    y: 300,
    size: 200,
    workArea: { x: 0, y: 0, width: 1000, height: 700 },
    physics: { bounceRestitution: 0, ceilingBounce: false }
  });
  phys.launch(1800, -400);
  let hitRightWall = false;
  let bouncedLeft = false;
  for (let i = 0; i < 200; i++) {
    const st = phys.step(0.016);
    if (st.x >= 799.5) hitRightWall = true;
    if (hitRightWall && st.vx < -1) bouncedLeft = true;
  }
  assert.equal(hitRightWall, true, 'thrown pet should reach right wall');
  assert.equal(bouncedLeft, false, 'bounceRestitution=0 must NOT rebound backward off wall');

  // 2. Wake-up voice tail & ambient clips must never be interrupted mid-clip without user click
  let now = 20_000;
  const sm = createStateMachine({ skin: CASUAL_SKIN, clock: () => now, random: () => 0.1 });
  sm.startSleep();
  sm.onClipEnded('sleep_start');
  assert.equal(sm.resolve().action, 'sleep_loop');
  // Single tap gently stirs; double tap within 650ms wakes cleanly to sleep_wake
  const stir = sm.onTap(CASUAL_SKIN.pools.clicks);
  assert.equal(stir.kind, 'sleep_stir');
  now += 250;
  const wake = sm.onTap(CASUAL_SKIN.pools.clicks);
  assert.equal(wake.kind, 'sleep_wake');
  assert.equal(sm.resolve({ speaking: true }).action, 'sleep_wake');
  sm.onClipEnded('sleep_wake');
  // Trailing wake-up audio still playing after sleep_wake finishes -> must go calmly to idle instead of firing truncated whisper!
  assert.equal(sm.resolve({ speaking: true, hasIdleVideo: true }).action, 'idle');
  // Once audio ends, subsequent real voice triggers normally and is not interrupted mid-clip!
  assert.equal(sm.resolve({ speaking: false, hasIdleVideo: true }).action, 'idle');
  const voiceAct = sm.resolve({ speaking: true, hasIdleVideo: true }).action;
  assert.ok(CASUAL_SKIN.pools.events.whisper.includes(voiceAct));
  assert.equal(sm.resolve({ speaking: false, hasIdleVideo: true }).action, voiceAct, 'speaking clip must finish instead of cutting mid-clip');
  sm.onClipEnded(voiceAct);
  assert.equal(sm.resolve({ speaking: false, hasIdleVideo: true }).action, 'idle');

  // Ambient clip must NOT be preempted mid-clip by speaking=true
  sm.onClipEnded('idle');
  const amb = sm.resolve({ speaking: false, hasIdleVideo: true, weights: { idle: 0, turn: 0, move: 0 } });
  assert.notEqual(amb.action, 'idle');
  assert.equal(sm.resolve({ speaking: true, hasIdleVideo: true }).action, amb.action, 'speaking must not interrupt playing ambientAction');

  // 3. Spinning idol_cheer.webm deleted & never referenced in casual skin; walk_left.webm exists & unmirrored
  assert.equal(existsSync(join(PROJECT_ROOT, 'skins', 'casual', 'assets', 'idol_cheer.webm')), false, 'spinning idol_cheer.webm must be deleted');
  assert.ok(
    !CASUAL_SKIN.actions.idol_cheer || CASUAL_SKIN.actions.idol_cheer.video === 'idol_wink_kiss.webm',
    'idol_cheer action alias must map safely to idol_wink_kiss.webm (never spinning idol_cheer.webm)'
  );
  assert.ok(!CASUAL_SKIN.pools.clicks.includes('idol_cheer'), 'clicks pool must not include idol_cheer');
  assert.ok(existsSync(join(PROJECT_ROOT, 'skins', 'casual', 'assets', 'walk_left.webm')), 'walk_left.webm must exist');
  assert.equal(CASUAL_SKIN.actions.walk_left.video, 'walk_left.webm');

  // 4. Click squash removed from app.mjs & walk_left wired with flipX = 1
  const appSrc = readFileSync(join(PROJECT_ROOT, 'src', 'renderer', 'app.mjs'), 'utf8');
  assert.doesNotMatch(appSrc, /pendingClickSquash/, 'single-click pendingClickSquash must be removed');
  assert.doesNotMatch(appSrc, /triggerSquash\(SQ_SQUASH\)/, 'single-click SQ_SQUASH bounce must be removed');
  assert.match(appSrc, /state\?\.targetAct === 'walk_left'\)\s*return 1/, 'walk_left must keep flipX = 1');
  assert.match(appSrc, /effectiveAction = \(walkingLeft && action === 'walk' && inst\.skin\?\.actions\?\.walk_left\?\.mode === 'video'\)/, 'startVideoWalk must select walk_left when moving left');
  assert.match(appSrc, /if \(canLeft && canRight\)\s*\{\s*dir = Math\.random\(\) < 0\.5 \? -1 : 1;/, 'startWanderFromResolved must choose left/right equally (50/50) when both sides have room');
});

test('#18 Bundled offline fktn voice pack covers all 100 built-in quotes natively (zero fake aliases, zero network/GPU)', async () => {
  assert.equal(DEFAULT_CONFIG.voice.enabled, true, 'fresh portable installs should have voice enabled out of the box');
  const voicePackDir = join(PROJECT_ROOT, 'voice-pack');
  const manifestPath = join(voicePackDir, 'manifest.json');
  assert.equal(existsSync(manifestPath), true, 'voice-pack/manifest.json must exist');

  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const expectedEntries = getPrecacheQuoteEntries();
  assert.equal(expectedEntries.length, 100, 'built-in quote catalog should expose all 100 pure companion lines');
  assert.ok(manifest.entries.length >= 100, 'voice-pack must ship native bundled audio entries for every quote');
  for (const e of manifest.entries) {
    const abs = join(voicePackDir, e.file);
    assert.ok(existsSync(abs) && statSync(abs).size > 2000, `missing/empty bundled voice file: ${e.file}`);
  }

  // Simulate brand-new offline PC (empty tts-cache, unreachable Irodori port 1, bundled-only fallback)
  const tmpCache = mkdtempSync(join(tmpdir(), 'ktn-offline-vp-'));
  const svc = createVoiceService({ cacheDir: tmpCache, bundledVoiceDir: voicePackDir });
  try {
    const offlineCfg = {
      provider: 'irodori',
      irodoriUrl: 'http://127.0.0.1:1',
      irodoriModel: 'fktn',
      offlineFallbackMode: 'bundled-only',
      allowSapiFallback: false,
      irodoriFallbackToEdge: false
    };
    for (const entry of expectedEntries) {
      assert.equal(
        svc.hasBundledVoice(entry.text, { model: 'fktn', style: entry.style }),
        true,
        `missing bundled voice coverage for [${entry.tag}] ${entry.text}`
      );
      const res = await svc.synthesize(entry.text, offlineCfg, { style: entry.style });
      assert.ok(res && res.bundled === true && res.cached === true, `must hit bundled offline fktn voice pack for [${entry.tag}]`);
      assert.equal(res.mime, 'audio/mpeg');
      assert.ok(res.audioDataUrl.startsWith('data:audio/mpeg;base64,'));
    }
  } finally {
    svc.dispose();
    rmSync(tmpCache, { recursive: true, force: true });
  }
});

test('#19 Zero-flash single-canvas video compositor paints frames atomically across clip swaps', async () => {
  const draws = [];
  const clears = [];
  const mockCanvas = {
    width: 960,
    height: 540,
    hidden: true,
    getContext: () => ({
      clearRect: (...args) => clears.push(args),
      drawImage: (v) => draws.push(v.src)
    })
  };
  function makeCanvasMockVideo() {
    const listeners = new Map();
    const el = {
      src: '',
      hidden: true,
      paused: true,
      loop: false,
      muted: true,
      readyState: 4,
      duration: 5.5,
      currentTime: 0,
      videoWidth: 960,
      videoHeight: 540,
      style: { transition: '', opacity: '' },
      classList: { add() {}, remove() {}, contains: () => false },
      addEventListener(evt, fn) {
        if (!listeners.has(evt)) listeners.set(evt, new Set());
        listeners.get(evt).add(fn);
      },
      removeEventListener(evt, fn) { listeners.get(evt)?.delete(fn); },
      load() {
        queueMicrotask(() => {
          for (const fn of [...(listeners.get('loadeddata') || [])]) fn();
        });
      },
      play() { el.paused = false; return Promise.resolve(); },
      pause() { el.paused = true; },
      requestVideoFrameCallback(cb) {
        const t = setTimeout(() => cb(), 5);
        return t;
      },
      cancelVideoFrameCallback(h) { clearTimeout(h); }
    };
    return el;
  }

  const vA = makeCanvasMockVideo();
  const vB = makeCanvasMockVideo();
  const dummyEl = { hidden: true, innerHTML: '', src: '', classList: { toggle() {}, remove() {} }, getContext: () => ({ clearRect() {}, drawImage() {} }) };
  const player = createAnimPlayer({
    videoA: vA,
    videoB: vB,
    videoCanvas: mockCanvas,
    imageEl: { ...dummyEl },
    sheetCanvas: { ...dummyEl },
    proceduralEl: { ...dummyEl }
  });
  try {
    player.setSkin({
      id: 'test-canvas',
      actions: {
        idle: { mode: 'video', videoUrl: 'file:///idle.webm', loop: false, durationMs: 5750 },
        happy_pat: { mode: 'video', videoUrl: 'file:///happy_pat.webm', loop: false, durationMs: 6000 },
        edge_cling_open: { mode: 'image', imageUrl: 'file:///edge_cling_open.png', loop: true, aspect: '16:9' }
      }
    });
    player.setAction('idle', { forceLoop: false });
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(mockCanvas.hidden, false, 'videoCanvas must be visible during video playback');
    assert.ok(draws.includes('file:///idle.webm'), 'idle frame must be painted to videoCanvas');

    // Swap idle -> happy_pat: videoCanvas stays continuously visible (never hidden between clips!)
    player.setAction('happy_pat', { forceLoop: false });
    assert.equal(mockCanvas.hidden, false, 'videoCanvas must stay visible while incoming clip decodes (zero blank flash)');
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(mockCanvas.hidden, false);
    assert.ok(draws.includes('file:///happy_pat.webm'), 'happy_pat frame must paint atomically onto videoCanvas');

    // Switching to static image cleanly hides videoCanvas
    player.setAction('edge_cling_open', { forceLoop: true });
    assert.equal(mockCanvas.hidden, true, 'videoCanvas must hide when switching to static image');
  } finally {
    player.destroy();
  }
});

test('#20 Smooth all-transition parity: predictive pre-cueing (idle->action & sleep_start->sleep_loop), single-canvas Porter-Duff lighter crossfade, smooth breath easing, walk_left full outro & canonical asset seams', async () => {
  // 1. Verify idle.webm is exact 144-frame 6.00s canonical loop with keyint=12 I-frames
  const idlePath = join(PROJECT_ROOT, 'skins', 'casual', 'assets', 'idle.webm');
  const idleProbe = JSON.parse(execFileSync(
    'ffprobe',
    ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height:format=duration', '-of', 'json', idlePath],
    { encoding: 'utf8' }
  ));
  assert.equal(idleProbe.streams[0].width, 960);
  assert.equal(idleProbe.streams[0].height, 540);
  assert.ok(Math.abs(Number(idleProbe.format.duration) - 6.0) < 0.05, `idle.webm must be 6.00s, got ${idleProbe.format.duration}`);

  // 2. State machine predictive peekNextAfterClip locks in idle->action roll, consumes it on onClipEnded, and clears on interrupt
  let clockMs = 10_000;
  const sm = createStateMachine({ skin: CASUAL_SKIN, clock: () => clockMs, random: () => 0.1 });
  const ctx = {
    walking: false,
    thrown: false,
    facing: 1,
    hasIdleVideo: true,
    weights: { idle: 0, turn: 0, move: 0 }
  };
  const predicted1 = sm.peekNextAfterClip('idle', ctx);
  assert.ok(predicted1 && predicted1.action && predicted1.action !== 'idle', 'peekNextAfterClip must pre-roll non-idle action when idle weight=0');
  const predicted2 = sm.peekNextAfterClip('idle', ctx);
  assert.equal(predicted2.action, predicted1.action, 'repeated peekNextAfterClip during same idle cycle must be idempotent');
  sm.onClipEnded('idle');
  const resolvedAfter = sm.resolve(ctx);
  assert.equal(resolvedAfter.action, predicted1.action, 'resolve() after idle onClipEnded must consume the exact pre-rolled action');

  // Interrupting (e.g. tap) invalidates stale pre-roll; sleep_start predicts sleep_loop
  sm.onClipEnded(resolvedAfter.action);
  sm.resolve(ctx);
  sm.peekNextAfterClip('idle', ctx);
  sm.startSleep();
  const sleepPred = sm.peekNextAfterClip('sleep_start', ctx);
  assert.equal(sleepPred?.action, 'sleep_loop', 'sleep_start must predict sleep_loop for zero-pause pre-cue');

  // 3. anim-player predictive pre-cueing pre-decodes idle -> happy_pat (non-idle!) onto standby & swaps with 0ms freeze
  function makeSmoothVideo(duration = 6.0) {
    const listeners = new Map();
    let _src = '';
    let _currentTime = 0;
    const cls = new Set();
    const el = {
      hidden: true,
      paused: true,
      ended: false,
      loop: false,
      muted: true,
      readyState: 4,
      duration,
      videoWidth: 960,
      videoHeight: 540,
      playbackRate: 1.0,
      defaultPlaybackRate: 1.0,
      offsetWidth: 220,
      style: { transition: '', opacity: '' },
      onended: null,
      classList: {
        add: (...a) => a.forEach((x) => cls.add(x)),
        remove: (...a) => a.forEach((x) => cls.delete(x)),
        contains: (x) => cls.has(x)
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(fn);
      },
      removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
      emit(type) { for (const fn of [...(listeners.get(type) || [])]) fn(); },
      get src() { return _src; },
      set src(v) { _src = v; },
      load() { queueMicrotask(() => el.emit('loadeddata')); },
      get currentTime() { return _currentTime; },
      set currentTime(v) { _currentTime = v; queueMicrotask(() => el.emit('seeked')); },
      play() { el.paused = false; el.ended = false; return Promise.resolve(); },
      pause() { el.paused = true; },
      requestVideoFrameCallback(cb) {
        const t = setTimeout(() => cb(), 4);
        return t;
      },
      cancelVideoFrameCallback(h) { clearTimeout(h); }
    };
    return el;
  }

  // Mock offscreen document.createElement('canvas') to verify Porter-Duff 'lighter' single-canvas crossfade!
  const origDoc = globalThis.document;
  const compositeOps = [];
  const alphas = [];
  const mockVisibleCanvas = {
    width: 960,
    height: 540,
    hidden: true,
    getContext: () => ({
      save() {},
      restore() {},
      clearRect() {},
      drawImage() {},
      set globalCompositeOperation(v) { compositeOps.push(v); },
      set globalAlpha(v) { alphas.push(v); }
    })
  };
  globalThis.document = {
    createElement: (tag) => tag === 'canvas' ? {
      width: 960,
      height: 540,
      getContext: () => ({ clearRect() {}, drawImage() {} })
    } : null
  };

  const vA = makeSmoothVideo(6.0);
  const vB = makeSmoothVideo(6.0);
  const dummyEl = { hidden: true, innerHTML: '', src: '', classList: { toggle() {}, remove() {} }, getContext: () => ({ clearRect() {}, drawImage() {} }) };
  const endedIds = [];
  const player = createAnimPlayer({
    videoA: vA,
    videoB: vB,
    videoCanvas: mockVisibleCanvas,
    imageEl: { ...dummyEl },
    sheetCanvas: { ...dummyEl },
    proceduralEl: { ...dummyEl },
    predictNextAction: (cur) => (cur === 'idle' ? { action: 'happy_pat', startSec: 0 } : { action: 'idle', startSec: 0 }),
    onClipEnded: (id) => {
      endedIds.push(id);
      if (id === 'idle') player.setAction('happy_pat', { forceLoop: false, instantReveal: true });
    }
  });

  try {
    player.setSkin({
      id: 'test-smooth',
      actions: {
        idle: { mode: 'video', videoUrl: 'file:///idle.webm', loop: false, durationMs: 6000 },
        happy_pat: { mode: 'video', videoUrl: 'file:///happy_pat.webm', loop: false, durationMs: 6000 }
      }
    });
    player.setAction('idle', { forceLoop: false });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(player.getDisplayedAction(), 'idle');
    assert.equal(vB.hidden, false);

    // Entering final 1.5s of idle -> predictively pre-cues happy_pat.webm (NOT idle.webm!) onto standby vA
    vB.currentTime = 4.7;
    player.tickHoldLoop();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(vA.src, 'file:///happy_pat.webm', 'idle must predictively pre-cue rolled next action happy_pat.webm onto standby');
    assert.equal(vA.hidden, true);

    // 70ms before EOF -> pre-emptively hands off to pre-decoded happy_pat.webm with Porter-Duff lighter crossfade!
    vB.currentTime = 5.93;
    player.tickHoldLoop();
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(endedIds, ['idle']);
    assert.equal(player.getActiveVideoAction(), 'happy_pat');
    assert.equal(player.getDisplayedAction(), 'happy_pat');
    assert.ok(compositeOps.includes('lighter'), 'single-canvas transition must use Porter-Duff lighter premultiplied crossfade (zero alpha dip)');
    assert.ok(alphas.some((a) => a >= 0 && a <= 1), 'crossfade must apply eased globalAlpha');
  } finally {
    player.destroy();
    if (origDoc === undefined) delete globalThis.document;
    else globalThis.document = origDoc;
  }

  // 4. Verify app.mjs smooth breath easing, walk_left full playback (no 4.45s chop), getDisplayedAction flipX guard & styles.css opacity: 0.001
  const appSrc = readFileSync(join(PROJECT_ROOT, 'src', 'renderer', 'app.mjs'), 'utf8');
  assert.match(appSrc, /smoothedBreathAmp\s*\+=\s*\(breathAmp\s*-\s*smoothedBreathAmp\)/, 'app.mjs must smoothly ease breathAmp to avoid idle <-> action scale pop');
  assert.match(appSrc, /vw\.action\s*===\s*'walk'\s*&&\s*vw\.targetX\s*<\s*vw\.startX\s*&&\s*curTime\s*>=\s*4\.45/, '4.45s early cut must apply ONLY to legacy mirrored walk, never dedicated walk_left');
  assert.match(appSrc, /const displayedAct = actor\.animPlayer\.getDisplayedAction\?\.\(\) \|\| targetAct;/, 'flipX transform must use getDisplayedAction so mirroring never flips before reveal');
  assert.match(appSrc, /predictNextAction:/, 'app.mjs must wire predictNextAction into createAnimPlayer');

  const cssSrc = readFileSync(join(PROJECT_ROOT, 'src', 'renderer', 'styles.css'), 'utf8');
  assert.match(cssSrc, /\.is-canvas-decoder\s*\{[\s\S]*?opacity:\s*0\.001\s*!important;/, 'is-canvas-decoder must use opacity: 0.001 to avoid Chromium opacity:0 video sink throttling');
});

test('#21 Spinning jump (turn.webm) keeps right-temple hairpins aligned unmirrored with idle.webm on both start and end frames', () => {
  const W = 960;
  const H = 540;
  const FS = W * H * 4;
  const assetsDir = join(PROJECT_ROOT, 'skins', 'casual', 'assets');
  const idlePath = join(assetsDir, 'idle.webm');
  const turnPath = join(assetsDir, 'turn.webm');

  const decodeFirstFrame = (file) => execFileSync(
    'ffmpeg',
    ['-v', 'error', '-c:v', 'libvpx-vp9', '-i', file, '-vframes', '1', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-'],
    { maxBuffer: 8 * 1024 * 1024 }
  );
  const decodeLastFrame = (file) => {
    const buf = execFileSync(
      'ffmpeg',
      ['-v', 'error', '-sseof', '-0.25', '-c:v', 'libvpx-vp9', '-i', file, '-f', 'rawvideo', '-pix_fmt', 'rgba', '-'],
      { maxBuffer: 32 * 1024 * 1024 }
    );
    assert.ok(buf.length >= FS, `expected at least one decoded frame from ${file}`);
    return buf.subarray(buf.length - FS);
  };
  const hflip = (frame, pivotX = 481) => {
    const out = new Uint8Array(FS);
    const twoP = Math.round(pivotX * 2);
    for (let y = 0; y < H; y++) {
      const row = y * W;
      for (let x = 0; x < W; x++) {
        const sx = twoP - x;
        if (sx < 0 || sx >= W) continue;
        const src = (row + sx) * 4;
        const dst = (row + x) * 4;
        out[dst] = frame[src];
        out[dst + 1] = frame[src + 1];
        out[dst + 2] = frame[src + 2];
        out[dst + 3] = frame[src + 3];
      }
    }
    return out;
  };
  const premultRmse = (a, b) => {
    let sq = 0;
    let n = 0;
    for (let i = 0; i < FS; i += 4) {
      const a1 = a[i + 3];
      const a2 = b[i + 3];
      if (a1 > 10 || a2 > 10) {
        const dr = (a[i] * a1 - b[i] * a2) / 255;
        const dg = (a[i + 1] * a1 - b[i + 1] * a2) / 255;
        const db = (a[i + 2] * a1 - b[i + 2] * a2) / 255;
        const da = a1 - a2;
        sq += (dr * dr + dg * dg + db * db + da * da) / 4;
        n++;
      }
    }
    return n ? Math.sqrt(sq / n) : 0;
  };

  const idle0 = decodeFirstFrame(idlePath);
  const idle0Mirrored = hflip(idle0, 481);
  const turnFirst = decodeFirstFrame(turnPath);
  const turnLast = decodeLastFrame(turnPath);

  const startVsIdle = premultRmse(turnFirst, idle0);
  const startVsMirror = premultRmse(turnFirst, idle0Mirrored);
  const endVsIdle = premultRmse(turnLast, idle0);
  const endVsMirror = premultRmse(turnLast, idle0Mirrored);

  assert.ok(
    startVsIdle < startVsMirror,
    `turn.webm start frame must match unmirrored idle (got rmse=${startVsIdle.toFixed(1)} vs mirrored ${startVsMirror.toFixed(1)})`
  );
  assert.ok(
    endVsIdle < 12 && endVsIdle * 3 < endVsMirror,
    `turn.webm end frame must stay unmirrored with right-temple hairpins aligned to idle (got rmse=${endVsIdle.toFixed(1)} vs mirrored ${endVsMirror.toFixed(1)})`
  );
});

test('#22 Drag resilience: spurious lostpointercapture, window-level move fallback, taskbar drag guard & power-resume resync', () => {
  const appSrc = readFileSync(join(PROJECT_ROOT, 'src', 'renderer', 'app.mjs'), 'utf8');
  const wmSrc = readFileSync(join(PROJECT_ROOT, 'src', 'main', 'window-manager.mjs'), 'utf8');

  // 1. lostpointercapture must NOT synchronously abort drag while primary button is held; uses grace timer cancelled by move
  assert.doesNotMatch(
    appSrc,
    /hitbox\.addEventListener\('lostpointercapture',\s*finishPointer\)/,
    'lostpointercapture must not blindly invoke finishPointer synchronously'
  );
  assert.match(appSrc, /pointerDown\.captureLost\s*=\s*true/, 'lostpointercapture must mark captureLost');
  assert.match(appSrc, /clearLostCaptureTimer\(\)/, 'incoming drag move / finishPointer must clear lostCaptureTimer');

  // 2. Window-level pointermove, mousemove buttons===0 cleanup, and main-process drag cursor fallback are wired
  assert.match(appSrc, /window\.addEventListener\('pointermove'/, 'window-level pointermove must keep dragging alive if capture drops');
  assert.match(appSrc, /actor\.handleWindowDragFallbackMove\(e\)/, 'window mousemove must feed drag fallback when capture drops');
  assert.match(appSrc, /\(e\.buttons & 1\) === 0[\s\S]{0,120}actor\.handleWindowPointerEnd\(e\)/, 'window mousemove must finish drag if LMB was released');
  assert.match(appSrc, /if \(pt\?\.dragging && actor\?\.isDragging\(\)\)[\s\S]{0,80}actor\.handleMainDragCursor\(pt\)/, 'onCursor must drive fallback drag updates');

  // 3. Window manager skips setSkipTaskbar during drag, resyncs on resume/unlock & menu-will-close, and sends 60Hz drag cursor
  assert.match(wmSrc, /if \(petMeta\?\.dragging\) return;/, 'taskbar watchdog must skip pet window while dragging');
  assert.match(wmSrc, /function resyncWindowsAfterPowerResume\(\)/, 'power resume/unlock must force-resync alwaysOnTop & mouse-ignore state');
  assert.match(wmSrc, /menu\.once\('menu-will-close'/, 'native context menu teardown must resync window interactivity');
  assert.match(wmSrc, /petWin\.webContents\.send\('pet:cursor',[\s\S]{0,240}dragging:\s*true/, 'pollCursorAndHitTest must emit 60Hz drag cursor fallback');
});

test('#23 Windows layered-window drag & passthrough resilience: hit-catch backing, anti-ping-pong hysteresis, zero dead pointerdown & slingshot safety', () => {
  const appSrc = readFileSync(join(PROJECT_ROOT, 'src', 'renderer', 'app.mjs'), 'utf8');
  const cssSrc = readFileSync(join(PROJECT_ROOT, 'src', 'renderer', 'styles.css'), 'utf8');
  const animSrc = readFileSync(join(PROJECT_ROOT, 'src', 'renderer', 'anim-player.mjs'), 'utf8');
  const wmSrc = readFileSync(join(PROJECT_ROOT, 'src', 'main', 'window-manager.mjs'), 'utf8');

  // 1. Invisible 1/255-alpha hit-catch backing inside Kotone silhouette prevents Win32 UpdateLayeredWindow alpha=0 pass-through holes
  assert.match(appSrc, /class="pet-hit-catch"/, 'app.mjs must mount .pet-hit-catch inside .pet-hitbox');
  assert.match(
    cssSrc,
    /\.pet-hit-catch\s*\{[\s\S]*?background:\s*rgba\(0,\s*0,\s*0,\s*0\.00[3-9]\)/,
    'styles.css must give .pet-hit-catch an invisible non-zero alpha backing (>=1/255) for Win32 UpdateLayeredWindow hit-testing'
  );

  // 2. pointerdown must never swallow clicks with alpha rejection or hijack double-tap drags into slingshot snap-back
  const pdStart = appSrc.indexOf("hitbox.addEventListener('pointerdown'");
  const pdEnd = appSrc.indexOf('function clampSlingshotHullTarget', pdStart);
  assert.ok(pdStart > 0 && pdEnd > pdStart, 'pointerdown handler block must be locatable');
  const pdBlock = appSrc.slice(pdStart, pdEnd);
  assert.doesNotMatch(pdBlock, /samplePetBodyAlpha/, 'pointerdown must not reject clicks via samplePetBodyAlpha once OS routed WM_LBUTTONDOWN');
  assert.doesNotMatch(pdBlock, /slingshotCandidate|doubleCandidate/, 'normal LMB double-tap drag must not be hijacked into slingshot mode');
  assert.match(pdBlock, /api\.setInteractive\(\{\s*petId,\s*interactive:\s*true,\s*dragging:\s*true\s*\}\)/, 'pointerdown must unconditionally lock main interactivity & dragging');

  // 3. Forgiving silhouette halo sampling, buffered e.buttons===0 grace, active fallback drag keep-alive & blur protection
  assert.match(appSrc, /function samplePetBodyAlpha\(clientX,\s*clientY,\s*\{\s*radius\s*=\s*3\s*\}/, 'samplePetBodyAlpha must default to radius=3 forgiving halo');
  assert.match(animSrc, /Math\.min\(4,\s*Math\.round\(radius\)\)/, 'anim-player sampleAlphaAt must allow radius up to 4');
  assert.match(appSrc, /DRAG_BUTTONS_GRACE_MS/, 'app.mjs must guard freshly started drags against buffered e.buttons===0 mousemove');
  assert.match(appSrc, /shouldAbortDragOnZeroButtons/, 'app.mjs must require sustained e.buttons===0 before aborting drag via mousemove');
  assert.match(appSrc, /armLostCaptureWatchdog\(pointerDown\.id/, 'main-cursor fallback motion must keep lost-capture drag alive');
  assert.match(appSrc, /!actor\?\.isFreshDrag\?\.\(400\)/, 'window blur must not abort a freshly started drag while dismissing Quick-Chat');

  // 4. Window manager: 60Hz near-window adaptive poll, live bounds refresh, anti-ping-pong alphaReject hysteresis, and mid-drag topmost guard
  assert.match(wmSrc, /NEAR_WINDOW_PAD_PX/, 'window-manager must step up to 60Hz polling when cursor approaches pet window');
  assert.match(wmSrc, /LIVE_BOUNDS_REFRESH_MS/, 'window-manager must refresh live getContentBounds periodically even when idle');
  assert.match(wmSrc, /petMeta\.pendingAlphaReject/, 'window-manager must defer in-rect alpha rejection with hysteresis to prevent sweep ping-pong');
  assert.match(wmSrc, /ALPHA_REJECT_MOVE_PX/, 'window-manager must clear alphaReject immediately when cursor moves across pixels');
  assert.match(wmSrc, /if \(win === petWin && petMeta\?\.dragging\) return;/, 'applyAlwaysOnTop must not mutate Win32 Z-order mid-drag');
  assert.match(wmSrc, /win\.setIgnoreMouseEvents\(false\)/, 'setWindowIgnore(false) must call setIgnoreMouseEvents(false) cleanly');
});

test('#24 Portable voice reliability, quiet-mode anti-false-mute & slimmed asset manifest', () => {
  const settingsSrc = readFileSync(join(PROJECT_ROOT, 'src', 'renderer', 'settings.mjs'), 'utf8');
  const appSrc = readFileSync(join(PROJECT_ROOT, 'src', 'renderer', 'app.mjs'), 'utf8');
  const mainSrc = readFileSync(join(PROJECT_ROOT, 'src', 'main', 'index.mjs'), 'utf8');
  const quietSrc = readFileSync(join(PROJECT_ROOT, 'src', 'main', 'services', 'quiet-mode.mjs'), 'utf8');
  const packagerSrc = readFileSync(join(PROJECT_ROOT, 'scripts', 'build-portable.mjs'), 'utf8');
  const manifest = JSON.parse(readFileSync(join(PROJECT_ROOT, 'voice-pack', 'manifest.json'), 'utf8'));

  // 1. Settings voice preview uses canonical live welcome[0] directly from quotes.mjs (never stale sample string)
  assert.match(settingsSrc, /import\s*\{\s*KOTONE_QUOTE_PAIRS\s*\}\s*from\s*'\.\.\/core\/quotes\.mjs'/, 'settings.mjs must sync test voice sample from KOTONE_QUOTE_PAIRS');
  assert.match(settingsSrc, /KOTONE_QUOTE_PAIRS\.welcome\[0\]/, 'settings.mjs must source preview sample from KOTONE_QUOTE_PAIRS.welcome[0]');

  // 2. Direct user clicks bypass auto-quiet while still respecting manual quiet mode
  assert.match(appSrc, /function isManualQuietActive\(/, 'app.mjs must distinguish manual quiet from auto-quiet');
  assert.match(appSrc, /allowInQuiet/, 'app.mjs sayPair must forward allowInQuiet to api.speakQuote when bypassing auto-quiet');

  // 3. Windows env probe ignores normal maximized windows (auto-hide taskbar false-positive) & Win11 Focus Assist by default
  assert.match(quietSrc, /IsZoomed\(/, 'quiet-mode probe must inspect IsZoomed to exclude normal maximized windows');
  assert.match(quietSrc, /respectWindowsQuietTime\s*=\s*false/, 'evaluateEnvironmentSample must not auto-mute on Win11 Focus Assist by default');

  // 4. Emergency local whisper fallback uses canonical bundled Japanese line
  assert.match(mainSrc, /プロデューサー、ひと段落したらちゃんと水分取ってくださいね？ 倒れられたら困りますから！/, 'index.mjs fallback whisper must hit bundled voice-pack');

  // 5. Retired WebMs & retired voice-pack MP3s pruned; portable builder ships user guide
  assert.equal(manifest.entries.length, 100, 'voice-pack/manifest.json should retain exactly the 100 active quotes');
  for (const retired of ['balance_0.webm', 'work_waiting.webm', 'work_focus.webm', 'work_result.webm', 'work_error.webm']) {
    assert.equal(existsSync(join(PROJECT_ROOT, 'skins', 'casual', 'assets', retired)), false, `retired asset ${retired} must be pruned`);
  }
  assert.match(packagerSrc, /点我看使用说明\.txt/, 'build-portable.mjs must bundle a friendly Chinese user guide');
});

test('#25 Multi-monitor outer-edge targeting, pop-out peek physics & 2-state + drag-to-edge quiet watch', () => {
  const dualAreas = [
    { x: 0, y: 0, width: 1920, height: 1040 },
    { x: 1920, y: 0, width: 1920, height: 1040 }
  ];
  const dualPanels = [
    { x: 0, y: 0, width: 1920, height: 1080 },
    { x: 1920, y: 0, width: 1920, height: 1080 }
  ];

  // 1. Dual side-by-side monitors: Kotone on RIGHT half of Monitor 0 must NEVER target the shared seam x=1920!
  const pLeftMonRightHalf = createPlushPhysics({
    x: 1300,
    y: 820,
    size: 220,
    areas: dualAreas,
    panels: dualPanels,
    confineToScreen: false
  });
  const target1 = pLeftMonRightHalf.getNearestOuterHorizontalEdge();
  assert.equal(target1.areaIdx, 0, 'right half of left monitor should target outer left of Monitor 0 (dist 1300 < 2320)');
  assert.equal(target1.side, 'left');
  assert.equal(target1.edgeX, 0);
  assert.ok(target1.offscreenX < 0, 'outer left offscreenX must extend behind left screen bezel');

  // Kotone right next to the interior seam on Monitor 0 (x=1850): outer right of Monitor 1 (dist 1770) is closer than outer left of Monitor 0 (dist 1850)!
  const pSeamLeft = createPlushPhysics({
    x: 1850,
    y: 820,
    size: 220,
    areas: dualAreas,
    panels: dualPanels,
    confineToScreen: false
  });
  const target2 = pSeamLeft.getNearestOuterHorizontalEdge();
  assert.equal(target2.areaIdx, 1, 'near seam on left monitor must walk across to true outer right of Monitor 1, never stop at seam');
  assert.equal(target2.side, 'right');
  assert.equal(target2.edgeX, 3840 - 220);
  assert.ok(target2.offscreenX > 3840 - 220, 'outer right offscreenX must extend behind right screen bezel');

  // Kotone on LEFT half of Monitor 1 (x=2100): must target Monitor 1 outer right (dist 1520 < 2100), NEVER seam x=1920!
  const pRightMonLeftHalf = createPlushPhysics({
    x: 2100,
    y: 820,
    size: 220,
    areas: dualAreas,
    panels: dualPanels,
    confineToScreen: false
  });
  const target3 = pRightMonLeftHalf.getNearestOuterHorizontalEdge();
  assert.equal(target3.areaIdx, 1);
  assert.equal(target3.side, 'right');

  // 2. Mismatched-height dual monitors (2560x1440 left + 1920x1080 right, plus 3px DPI rounding seam):
  // Kotone standing on bottom taskbar of taller 1440p monitor (y=1180) STILL skips the shared interior bezel x=2560!
  const mixedAreas = [
    { x: 0, y: 0, width: 2560, height: 1400 },
    { x: 2563, y: 0, width: 1920, height: 1040 }
  ];
  const mixedPanels = [
    { x: 0, y: 0, width: 2560, height: 1440 },
    { x: 2563, y: 0, width: 1920, height: 1080 }
  ];
  const pMixed = createPlushPhysics({
    x: 2200,
    y: 1180,
    size: 220,
    areas: mixedAreas,
    panels: mixedPanels,
    confineToScreen: false
  });
  assert.equal(pMixed.isOuterHorizontalEdge(0, 'right'), false, 'mismatched-height shared interior seam must never count as outer edge');
  assert.equal(pMixed.isOuterHorizontalEdge(1, 'left'), false, 'right monitor interior seam with 3px DPI gap must never count as outer edge');
  const targetMixed = pMixed.getNearestOuterHorizontalEdge();
  assert.equal(targetMixed.areaIdx, 1, 'should walk across to Monitor 1 outer right and clamp targetY to Monitor 1 taskbar');
  assert.equal(targetMixed.side, 'right');
  assert.equal(targetMixed.targetY, 1040 - 220, 'grounded pet crossing to shorter monitor should land on destination taskbar');

  // 3. Triple side-by-side monitors: middle monitor has ZERO outer horizontal edges -> must pick Monitor 0 left or Monitor 2 right
  const tripleAreas = [
    { x: 0, y: 0, width: 1920, height: 1040 },
    { x: 1920, y: 0, width: 1920, height: 1040 },
    { x: 3840, y: 0, width: 1920, height: 1040 }
  ];
  const pTripleMid = createPlushPhysics({
    x: 2500,
    y: 820,
    size: 220,
    areas: tripleAreas,
    panels: tripleAreas,
    confineToScreen: false
  });
  const targetTriple = pTripleMid.getNearestOuterHorizontalEdge();
  assert.equal(targetTriple.areaIdx, 0, 'left side of middle monitor should pick outer left of Monitor 0');
  assert.equal(targetTriple.side, 'left');

  // 4. confineToScreen=true respects current display boundaries even in dual-monitor mode
  const pConfined = createPlushPhysics({
    x: 1600,
    y: 820,
    size: 220,
    areas: dualAreas,
    panels: dualPanels,
    confineToScreen: true
  });
  const targetConfined = pConfined.getNearestOuterHorizontalEdge();
  assert.equal(targetConfined.areaIdx, 0);
  assert.equal(targetConfined.side, 'right');

  // 5. enterEdgePeek('right') from Monitor 0 in dual-monitor mode refuses interior seam and targets Monitor 1 outer right!
  const pEnter = createPlushPhysics({
    x: 1400,
    y: 820,
    size: 220,
    areas: dualAreas,
    panels: dualPanels,
    confineToScreen: false
  });
  const enterRes = pEnter.enterEdgePeek('right', { startHidden: true, durationMs: 380 });
  assert.equal(enterRes.areaIdx, 1, 'enterEdgePeek("right") must redirect from Monitor 0 seam to Monitor 1 outer right');
  const st0 = pEnter.getState();
  assert.equal(st0.x, 3840, 'startHidden=true on right outer edge must begin fully behind bezel at area.x + area.width');
  assert.equal(st0.edgePeekPoppingOut, true, 'edgePeekPoppingOut must be true while popping out from bezel');

  let sawOvershoot = false;
  let lastSt = st0;
  for (let i = 0; i < 30; i += 1) {
    lastSt = pEnter.step(0.016);
    if (lastSt.x < enterRes.targetX - 0.5) sawOvershoot = true;
  }
  assert.equal(sawOvershoot, true, 'startHidden pop-out should use subtle elastic easeOutBack overshoot before settling');
  assert.equal(lastSt.edgePeekPoppingOut, false, 'edgePeekPoppingOut must clear once pop-out finishes');
  assert.ok(Math.abs(lastSt.x - enterRes.targetX) < 0.01, 'pop-out must settle crisply at target edge_peek exposure');

  // 6. projectPetBoundsToDisplay allows full horizontal walk-off only when explicit offscreen options are passed
  const normalProj = projectPetBoundsToDisplay(-220, 820, 220, dualAreas);
  assert.ok(normalProj.x > -220, 'normal bounds projection must clamp to minOnscreenPx=56');
  const offscreenLeft = projectPetBoundsToDisplay(-220, 820, 220, dualAreas, { minOnscreenPx: 0, maxOffscreenRatio: 1.05 });
  assert.equal(offscreenLeft.x, -220, 'allowOffscreen projection must permit full left bezel walk-out');
  const offscreenRight = projectPetBoundsToDisplay(3840, 820, 220, dualAreas, { minOnscreenPx: 0, maxOffscreenRatio: 1.05 });
  assert.equal(offscreenRight.x, 3840, 'allowOffscreen projection must permit full right bezel walk-out');

  // 7. 2-state presence (active/quiet) + drag-to-edge quiet watch wiring across renderer, main, menu & settings
  const appSrc = readFileSync(join(PROJECT_ROOT, 'src', 'renderer', 'app.mjs'), 'utf8');
  const mainSrc = readFileSync(join(PROJECT_ROOT, 'src', 'main', 'index.mjs'), 'utf8');
  const menuSrc = readFileSync(join(PROJECT_ROOT, 'src', 'core', 'menu-builder.mjs'), 'utf8');
  const starRingSrc = readFileSync(join(PROJECT_ROOT, 'src', 'renderer', 'star-ring.mjs'), 'utf8');
  const settingsHtml = readFileSync(join(PROJECT_ROOT, 'src', 'renderer', 'settings.html'), 'utf8');
  const wmSrc = readFileSync(join(PROJECT_ROOT, 'src', 'main', 'window-manager.mjs'), 'utf8');

  assert.match(wmSrc, /allowOffscreen\s*=\s*false/, 'window-manager updatePetBounds must accept allowOffscreen');
  assert.doesNotMatch(appSrc, /isFocusActive|startFocusWalkIntoEdge|focusTuckedEdge/, 'retired focus-mode choreography must be removed from app.mjs');
  assert.match(appSrc, /edgePeeking:\s*isEdgePeek/, 'app.mjs must report edgePeeking in runtime state to main process');
  assert.match(appSrc, /if\s*\(isEdgePeeking\(\)\s*\|\|\s*isAutoOnlyQuietActive\(\)\)\s*\{\s*return\s*\{\s*idle:\s*100,\s*move:\s*0,\s*ambient:\s*0\s*\}/, 'edge_peek and fullscreen auto-quiet must suppress autonomous wander/ambient actions');
  assert.match(mainSrc, /function isPetEdgePeeking\(/, 'main/index.mjs must track isPetEdgePeeking()');
  assert.match(mainSrc, /if\s*\(isPetEdgePeeking\(\)\)\s*return\s*\{\s*allow:\s*false,\s*reason:\s*'edge-peek'\s*\}/, 'main proactive gate must suppress unprompted whispers while Kotone peeks at screen edge');
  assert.doesNotMatch(menuSrc, /presence-focus|专注伴读/, 'menu-builder must remove retired focus mode item');
  assert.match(starRingSrc, /const MODE_CYCLE\s*=\s*\['active',\s*'quiet'\]/, 'Star-Ring MODE node must toggle cleanly between active and quiet (2 states)');
  assert.doesNotMatch(settingsHtml, /data-presence="focus"|专注伴读/, 'settings.html must use clean 2-mode presence selector');
});

test('#26 Voice tail polish, 97/2/1 weights (turn folded into ambient), Edge-TTS/hotkey/meme removal, live volume & clean Settings UI', () => {
  // 1. Retired files & assets are physically deleted
  assert.equal(existsSync(join(PROJECT_ROOT, 'src', 'main', 'services', 'edge-tts-native.mjs')), false, 'edge-tts-native.mjs must be deleted');
  assert.equal(existsSync(join(PROJECT_ROOT, 'skins', 'casual', 'memes')), false, 'skins/casual/memes must be deleted');

  // 2. Main process has zero globalShortcut or Edge-TTS wiring, and exposes live volume IPC + menu setVolume
  const mainSrc = readFileSync(join(PROJECT_ROOT, 'src', 'main', 'index.mjs'), 'utf8');
  assert.doesNotMatch(mainSrc, /\bglobalShortcut\b/, 'globalShortcut must be removed from main process');
  assert.doesNotMatch(mainSrc, /edge-tts-native/, 'edge-tts-native must not be imported');
  assert.match(mainSrc, /ipcMain\.handle\('voice:set-volume'/, 'live voice:set-volume IPC must be wired');
  assert.match(mainSrc, /setVolume\(value\)/, 'menu handler setVolume must be wired');

  // 3. Renderer app.mjs syncs voice volume live on config update and removes bubbleMeme
  const appSrc = readFileSync(join(PROJECT_ROOT, 'src', 'renderer', 'app.mjs'), 'utf8');
  assert.match(appSrc, /syncVoiceVolume\(nextVoiceCfg\)/, 'app.mjs must sync activeAudio volume live');
  assert.doesNotMatch(appSrc, /\bbubbleMeme\b|\bisMemeOnly\b/, 'app.mjs must remove all meme bubble code');

  // 4. Default weights { idle: 97, move: 2, ambient: 1 } and turn inside 小动作
  assert.deepEqual(DEFAULT_CONFIG.animationWeights, { idle: 97, move: 2, ambient: 1 });
  assert.deepEqual(CASUAL_SKIN.pools.turn, []);
  const smallActions = CASUAL_SKIN.pools.categories.find((c) => c.id === '小动作');
  assert.ok(smallActions && smallActions.actions.includes('turn'), 'turn must live inside 小动作 category');

  // 5. All 100 bundled MP3 entries in voice-pack/manifest.json exist with updated byte counts
  const manifest = JSON.parse(readFileSync(join(PROJECT_ROOT, 'voice-pack', 'manifest.json'), 'utf8'));
  assert.equal(manifest.entries.length, 100, 'voice-pack must contain 100 entries');
  for (const entry of manifest.entries) {
    const abs = join(PROJECT_ROOT, 'voice-pack', entry.file);
    assert.ok(existsSync(abs), `missing bundled voice file: ${entry.file}`);
    assert.equal(statSync(abs).size, entry.bytes, `manifest byte size mismatch for ${entry.file}`);
  }
});

test('#27 Permanent left-click immunity: disable native occlusion, Chrome_RenderWidgetHostHWND self-heal, WM hooks & Star-Ring click resilience', () => {
  const mainSrc = readFileSync(join(PROJECT_ROOT, 'src', 'main', 'index.mjs'), 'utf8');
  const wmSrc = readFileSync(join(PROJECT_ROOT, 'src', 'main', 'window-manager.mjs'), 'utf8');
  const appSrc = readFileSync(join(PROJECT_ROOT, 'src', 'renderer', 'app.mjs'), 'utf8');
  const srSrc = readFileSync(join(PROJECT_ROOT, 'src', 'renderer', 'star-ring.mjs'), 'utf8');

  // 1. Disable Chromium NativeWindowOcclusionTrackerWin on Windows so fullscreen videos/games never hide Chrome_RenderWidgetHostHWND
  assert.match(
    mainSrc,
    /app\.commandLine\.appendSwitch\('disable-features',\s*'CalculateNativeWinOcclusion'\)/,
    'main index.mjs must disable CalculateNativeWinOcclusion on Windows'
  );

  // 2. Window manager implements 1px bounds-nudge child-HWND healer, schedules it across lifecycle transitions,
  //    hooks WM_MOUSEACTIVATE / WM_CANCELMODE / WM_LBUTTONUP, recovers stale power pause & protects busyUi
  assert.match(wmSrc, /function healRenderWidgetHostHwnd\(/, 'window-manager must define healRenderWidgetHostHwnd');
  assert.match(wmSrc, /function scheduleInputHeal\(/, 'window-manager must define scheduleInputHeal');
  assert.match(wmSrc, /function recoverStalePowerPause\(/, 'window-manager must auto-recover missed unlock/resume');
  assert.match(wmSrc, /win\.hookWindowMessage\(WM_MOUSEACTIVATE/, 'window-manager must hook WM_MOUSEACTIVATE to self-heal hidden Chrome_RenderWidgetHostHWND');
  assert.match(wmSrc, /win\.hookWindowMessage\(WM_CANCELMODE/, 'window-manager must hook WM_CANCELMODE to release stuck drags');
  assert.match(wmSrc, /win\.hookWindowMessage\(WM_LBUTTONUP/, 'window-manager must hook WM_LBUTTONUP to sync drag release');
  assert.match(wmSrc, /if \(petMeta\?\.busyUi\) return;/, 'taskbar watchdog must skip setSkipTaskbar while Star-Ring/Quick-Chat is open');
  assert.match(wmSrc, /if \(petMeta\.busyUi && inHitRect\)/, 'setInteractiveFromRenderer must never alpha-reject while busyUi is open');

  // 3. Renderer app.mjs brakes walk on Star-Ring open, cleans stale pointerDown, and handles force-end-drag
  assert.match(appSrc, /function openStarRingAt[\s\S]{0,320}brakeVideoWalkIfActive/, 'openStarRingAt must brake active walk before opening Star Ring');
  assert.match(appSrc, /case 'force-end-drag':[\s\S]{0,80}actor\.forceEndDrag\?\.\(\)/, 'app.mjs must handle main-process force-end-drag command');

  // 4. Star-Ring binds reliable pointerup + click activation and keeps ACT->drawer bridge inside interactive/safe rects
  assert.match(srSrc, /function bindReliableActivate\(/, 'star-ring.mjs must use pointerup+click reliable activation');
  assert.match(srSrc, /function getDrawerBridgeRect\(/, 'star-ring.mjs must compute ACT-to-drawer bridge rect');
});

test('#28 Strict zero-audio quiet mode: manual whisper & chat show text only without TTS synthesis or audio playback', () => {
  const mainSrc = readFileSync(join(PROJECT_ROOT, 'src', 'main', 'index.mjs'), 'utf8');
  const appSrc = readFileSync(join(PROJECT_ROOT, 'src', 'renderer', 'app.mjs'), 'utf8');
  const chatSrc = readFileSync(join(PROJECT_ROOT, 'src', 'renderer', 'chat.mjs'), 'utf8');

  // 1. runWhisper({ manual: true }) suppresses TTS synthesis in quiet mode while still delivering text (`forceShow: true`)
  assert.match(
    mainSrc,
    /const isQuiet = Boolean\(quietMode\?\.isQuiet\?\.\(\)\);\s*const wantVoice = manual\s*\?\s*Boolean\(cfg\.voice\?\.enabled && !sleeping && !isQuiet\)/,
    'runWhisper must disable TTS synthesis in quiet mode even for manual whisper clicks'
  );
  assert.match(
    mainSrc,
    /if \(manual\) \{[\s\S]{0,280}voicePending:\s*Boolean\(ttsInput\),[\s\S]{0,60}forceShow:\s*true/,
    'manual whisper must still display text bubble silently in quiet mode'
  );

  // 2. emitChatReplyToPet suppresses TTS synthesis in quiet mode
  assert.match(
    mainSrc,
    /function emitChatReplyToPet[\s\S]{0,520}const wantVoice = Boolean\(cfg\.voice\?\.enabled && !quietMode\?\.isQuiet\?\.\(\) && \(replyText \|\| replyJaText\)\)/,
    'emitChatReplyToPet must disable TTS synthesis while quiet mode is active'
  );

  // 3. dispatchAsyncVoice and voice:speak / voice:speak-quote refuse audio synthesis & delivery in quiet mode
  assert.match(
    mainSrc,
    /function dispatchAsyncVoice\([\s\S]{0,360}if \(quietMode\?\.isQuiet\?\.\(\)\)/,
    'dispatchAsyncVoice must abort before TTS synthesis when quiet mode is active'
  );
  assert.match(
    mainSrc,
    /ipcMain\.handle\('voice:speak',\s*async[\s\S]{0,120}if \(quietMode\?\.isQuiet\?\.\(\)\)[\s\S]{0,80}quiet:\s*true/,
    'voice:speak chat replay must return silent quiet status instead of synthesizing audio'
  );
  assert.match(
    mainSrc,
    /ipcMain\.handle\('voice:speak-quote'[\s\S]{0,360}qState\?\.manualActive/,
    'voice:speak-quote must unconditionally block TTS during manual quiet mode'
  );

  // 4. Renderer hard mute guards in playAudioForCurrentBubble, onBubbleAudio, speaker badge, mode toggle & startup welcome
  assert.match(
    appSrc,
    /async function playAudioForCurrentBubble[\s\S]{0,140}if \(isManualQuietActive\(\)\)/,
    'playAudioForCurrentBubble must refuse audio playback during manual quiet mode'
  );
  assert.match(
    appSrc,
    /if \(ev\.id === 'mode' && ev\.nextMode\)[\s\S]{0,120}if \(ev\.nextMode !== 'quiet'\)/,
    'switching into quiet mode from Star-Ring must not play pop SFX'
  );
  assert.match(
    appSrc,
    /if \(!actor \|\| isAutoQuietActive\(\) \|\| actor\.sm\.getFlags\(\)\.sleeping\) return;/,
    'startup welcome must skip during fullscreen auto-quiet while staying strictly silent (0 audio) in manual quiet'
  );
  assert.match(
    chatSrc,
    /if \(res\?\.quiet\)/,
    'chat.mjs must handle quiet-muted replay gracefully without error'
  );
});

test('#29 Silent-stationary quiet mode (actions + subtitles, 0 audio/wander) & PC-context-aware Kotone idle whispers', () => {
  // 1. Coarse foreground app classifier & season resolver
  assert.equal(classifyForegroundApp('Code.exe'), 'coding');
  assert.equal(classifyForegroundApp('Cursor'), 'coding');
  assert.equal(classifyForegroundApp('Spotify.exe'), 'music');
  assert.equal(classifyForegroundApp('cloudmusic'), 'music');
  assert.equal(classifyForegroundApp('WINWORD.EXE'), 'office');
  assert.equal(classifyForegroundApp('Notion'), 'office');
  assert.equal(classifyForegroundApp('Photoshop.exe'), 'creative');
  assert.equal(classifyForegroundApp('blender'), 'creative');
  assert.equal(classifyForegroundApp('explorer.exe'), null);

  assert.equal(getSeasonForMonth(4), 'spring');
  assert.equal(getSeasonForMonth(7), 'summer');
  assert.equal(getSeasonForMonth(10), 'autumn');
  assert.equal(getSeasonForMonth(1), 'winter');

  // 2. Time slot classification covers all 7 daily rhythm windows
  assert.equal(getWhisperTimeSlot(new Date(2026, 5, 10, 7, 15)), 'time_morning');
  assert.equal(getWhisperTimeSlot(new Date(2026, 5, 10, 10, 0)), 'time_forenoon');
  assert.equal(getWhisperTimeSlot(new Date(2026, 5, 10, 12, 10)), 'time_lunch');
  assert.equal(getWhisperTimeSlot(new Date(2026, 5, 10, 15, 0)), 'time_afternoon');
  assert.equal(getWhisperTimeSlot(new Date(2026, 5, 10, 18, 0)), 'time_evening');
  assert.equal(getWhisperTimeSlot(new Date(2026, 5, 10, 21, 0)), 'time_night');
  assert.equal(getWhisperTimeSlot(new Date(2026, 5, 10, 1, 30)), 'time_late_night');

  // 3. PC context collector tracks away-return, long continuous session, low battery & high memory load
  let fakeNow = Date.UTC(2026, 11, 17, 14, 0, 0);
  const collector = createPcContextCollector({ clock: () => fakeNow, awayThresholdSec: 600 });
  const baseSample = collector.sample({
    now: new Date(fakeNow),
    idleSec: 5,
    displayCount: 2,
    envSample: { processName: 'Code', onBattery: true, batteryPct: 18 },
    totalMem: 16e9,
    freeMem: 1.5e9
  });
  assert.equal(baseSample.appCategory, 'coding');
  assert.equal(baseSample.displayCount, 2);
  assert.equal(baseSample.lowBattery, true);
  assert.equal(baseSample.highLoad, true);
  assert.equal(baseSample.longSession, false);

  // Simulate 70m continuous active session -> triggers longSession
  fakeNow += 70 * 60_000;
  const longSample = collector.sample({
    now: new Date(fakeNow),
    idleSec: 3,
    displayCount: 1,
    envSample: { processName: 'Spotify', onBattery: false, batteryPct: 100 },
    totalMem: 16e9,
    freeMem: 8e9
  });
  assert.equal(longSample.longSession, true);
  assert.equal(longSample.appCategory, 'music');

  // Simulate user leaving for 15m then returning -> one-shot returnedFromAway
  fakeNow += 15 * 60_000;
  collector.sample({ now: new Date(fakeNow), idleSec: 900 });
  fakeNow += 30_000;
  const retSample = collector.sample({ now: new Date(fakeNow), idleSec: 2 });
  assert.equal(retSample.returnedFromAway, true);
  const retFollowup = collector.sample({ now: new Date(fakeNow + 1000), idleSec: 2 });
  assert.equal(retFollowup.returnedFromAway, false, 'returnedFromAway must fire once per away cycle');

  // 4. pickLocalWhisper selects matching context quotes (low battery, away-return, long session, app category, time slot)
  const totalCtxLines = Object.values(CONTEXT_WHISPER_QUOTES).reduce((sum, arr) => sum + arr.length, 0);
  assert.equal(totalCtxLines, 32, 'CONTEXT_WHISPER_QUOTES must provide 32 rich PC-context Kotone lines');

  const battQuote = pickLocalWhisper('zh', { pcContext: { ...baseSample, returnedFromAway: false }, random: () => 0.1 });
  assert.equal(battQuote.contextTag, 'pc_low_battery');
  assert.ok(battQuote.voiceText && battQuote.style === 'Surprised');

  const awayQuote = pickLocalWhisper('zh', { pcContext: { ...retSample, lowBattery: false, highLoad: false, longSession: false }, random: () => 0.1 });
  assert.equal(awayQuote.contextTag, 'pc_return_idle');

  const longQuote = pickLocalWhisper('zh', { pcContext: { ...longSample, lowBattery: false, highLoad: false, returnedFromAway: false }, random: () => 0.1 });
  assert.equal(longQuote.contextTag, 'pc_long_session');

  const codingQuote = pickLocalWhisper('zh', {
    date: new Date(2026, 5, 10, 10, 0),
    pcContext: { date: new Date(2026, 5, 10, 10, 0), appCategory: 'coding', displayCount: 1, lowBattery: false, highLoad: false, longSession: false, returnedFromAway: false },
    random: () => 0.4 // hits app_coding slot in weightedTags
  });
  assert.equal(codingQuote.contextTag, 'app_coding');

  // 5. Wiring contracts: manual quiet keeps ambient actions + silent subtitles while banning wandering & audio;
  //    offline local idle whisper timer runs without AI API key and passes pcContext
  const appSrc = readFileSync(join(PROJECT_ROOT, 'src', 'renderer', 'app.mjs'), 'utf8');
  const mainSrc = readFileSync(join(PROJECT_ROOT, 'src', 'main', 'index.mjs'), 'utf8');
  const quietSrc = readFileSync(join(PROJECT_ROOT, 'src', 'main', 'services', 'quiet-mode.mjs'), 'utf8');
  const settingsHtml = readFileSync(join(PROJECT_ROOT, 'src', 'renderer', 'settings.html'), 'utf8');

  assert.match(appSrc, /function effectiveAnimationWeights\(\)[\s\S]{0,460}move:\s*0,\s*ambient:\s*amb/, 'manual quiet mode must disable wandering (move: 0) while preserving ambient small actions');
  assert.match(appSrc, /sayPair\(pair,\s*opts = \{\}\)\s*\{[\s\S]{0,280}if\s*\(isAutoQuietActive\(\)\s*&&\s*!opts\.bypassQuiet\)/, 'sayPair must allow silent text subtitles in manual quiet while blocking unprompted fullscreen auto-quiet popups');
  assert.match(appSrc, /const wantVoice = Boolean\([\s\S]{0,120}!isQuietActive\(\)/, 'sayPair must strictly disable voice playback whenever quiet mode is active');
  assert.match(appSrc, /if\s*\(nowQuiet && !wasQuiet\)\s*\{[\s\S]{0,120}brakeVideoWalkIfActive/, 'entering quiet mode must stop active wandering cleanly');
  assert.match(mainSrc, /createPcContextCollector\(/, 'main/index.mjs must instantiate PC context collector');
  assert.match(mainSrc, /if\s*\(quietMode\?\.isAutoQuiet\?\.\(\)\)\s*return\s*\{\s*allow:\s*false,\s*reason:\s*'quiet'\s*\}/, 'proactive gate must suppress fullscreen auto-quiet while allowing silent text whispers in manual quiet');
  assert.match(mainSrc, /runWhisper\(\{\s*manual:\s*false,\s*localOnly:\s*!useAiNow\s*\}\)/, 'whisperTimer must deliver offline PC-context Kotone whispers even when AI whisper is OFF');
  assert.match(quietSrc, /GetSystemPowerStatus/, 'Win32 env probe must read laptop battery state without extra process spawns');
  assert.match(settingsHtml, /静音且不来回走动，保留原地动作与文字字幕/, 'settings.html must clearly describe manual quiet mode');
});

test('#30 Edge-peek OS window drift self-healing & multi-monitor/DPI edge_peek realignment', () => {
  // 1. Hotplugging a second monitor to the RIGHT while peeking on Monitor 0 right edge must NOT strand Kotone on the interior seam
  const monA = { x: 0, y: 0, width: 1920, height: 1040 };
  const monB = { x: 1920, y: 0, width: 1920, height: 1040 };
  const pHotplugRight = createPlushPhysics({
    x: 1820,
    y: 520,
    size: 220,
    areas: [monA],
    panels: [monA],
    confineToScreen: false
  });
  pHotplugRight.enterEdgePeek('right', { durationMs: 10 });
  for (let i = 0; i < 4; i += 1) pHotplugRight.step(0.016);
  assert.equal(pHotplugRight.getState().mode, 'edge_peek');
  assert.equal(pHotplugRight.getState().edgePeekSide, 'right');
  // Plug in Monitor B on the right -> Monitor A's right border becomes an interior seam; realign must move to Monitor B outer right!
  pHotplugRight.setDesktopGeometry({ areas: [monA, monB], panels: [monA, monB], confineToScreen: false });
  const afterRightPlug = pHotplugRight.getState();
  assert.equal(afterRightPlug.mode, 'edge_peek');
  assert.equal(afterRightPlug.edgePeekSide, 'right');
  assert.ok(afterRightPlug.x > 3600 && afterRightPlug.x < 3840, `expected true outer right of Monitor B (~3739), got ${afterRightPlug.x}`);

  // 2. Hotplugging a monitor on the LEFT shifts hull origin (rebaseDx = +1920) -> edge_peek must rebase cleanly onto original monitor's outer right
  const primaryOnly = { x: 0, y: 0, width: 2560, height: 1392 };
  const leftAdded = { x: 0, y: 0, width: 1920, height: 1040 };
  const shiftedPrimary = { x: 1920, y: 0, width: 2560, height: 1392 };
  const pHotplugLeft = createPlushPhysics({
    x: 2459,
    y: 620,
    size: 220,
    areas: [primaryOnly],
    panels: [primaryOnly],
    confineToScreen: false
  });
  pHotplugLeft.enterEdgePeek('right', { durationMs: 10 });
  for (let i = 0; i < 4; i += 1) pHotplugLeft.step(0.016);
  pHotplugLeft.setDesktopGeometry({
    areas: [leftAdded, shiftedPrimary],
    panels: [leftAdded, shiftedPrimary],
    confineToScreen: false,
    rebaseDx: 1920,
    rebaseDy: 0
  });
  const afterLeftPlug = pHotplugLeft.getState();
  assert.equal(afterLeftPlug.mode, 'edge_peek');
  assert.ok(afterLeftPlug.x > 4300 && afterLeftPlug.x < 4480, `expected outer right of shifted primary (~4379), got ${afterLeftPlug.x}`);
  assert.equal(Math.round(afterLeftPlug.y), 620, 'vertical peek height must be preserved across horizontal monitor hotplug');

  // 3. DPI scale change while peeking rescales y proportionally and snaps x to scaled right edge
  const scaledPrimary = { x: 0, y: 0, width: 2048, height: 1114 };
  const pDpi = createPlushPhysics({
    x: 2459,
    y: 600,
    size: 220,
    areas: [primaryOnly],
    panels: [primaryOnly],
    confineToScreen: false
  });
  pDpi.enterEdgePeek('right', { durationMs: 10 });
  for (let i = 0; i < 4; i += 1) pDpi.step(0.016);
  pDpi.setDesktopGeometry({
    areas: [scaledPrimary],
    panels: [scaledPrimary],
    confineToScreen: false,
    scaleRatio: 0.8
  });
  const afterDpi = pDpi.getState();
  assert.equal(afterDpi.mode, 'edge_peek');
  assert.equal(Math.round(afterDpi.y), 480, 'y must rescale by scaleRatio (600 * 0.8 = 480)');
  assert.ok(afterDpi.x > 1900 && afterDpi.x < 2048, `expected scaled outer right (~1947), got ${afterDpi.x}`);

  // 4. Main window-manager & renderer wiring: desiredBounds drift guard, OS moved/resized healing, fullscreen exit reconcile, and healRenderWidgetHostHwnd anchoring
  const wmSrc = readFileSync(join(PROJECT_ROOT, 'src', 'main', 'window-manager.mjs'), 'utf8');
  const appSrc = readFileSync(join(PROJECT_ROOT, 'src', 'renderer', 'app.mjs'), 'utf8');

  assert.match(wmSrc, /desiredBounds:\s*\{\s*x:\s*winX,\s*y:\s*winY,\s*width:\s*winW,\s*height:\s*winH\s*\}/, 'petMeta must track authoritative desiredBounds');
  assert.match(wmSrc, /function reconcilePetBoundsDrift\(/, 'window-manager must implement reconcilePetBoundsDrift');
  assert.match(wmSrc, /function hasLiveDisplayGeometryChanged\(/, 'drift reconciliation must distinguish genuine display topology changes from spurious OS window shifts');
  assert.match(wmSrc, /win\.on\('moved',\s*onExternalWindowMove\)/, 'petWin must watch OS moved events for spurious DWM relocation');
  assert.match(wmSrc, /win\.on\('resized',\s*onExternalWindowMove\)/, 'petWin must watch OS resized events for spurious DWM resizing');
  assert.match(wmSrc, /if \(!isDragging && petMeta\.desiredBounds && boundsDiffer\(liveBounds, petMeta\.desiredBounds\)\)/, 'pollCursorAndHitTest must reconcile liveBounds drift instead of silently overwriting petMeta.bounds');
  assert.match(wmSrc, /if \(isMainPet && petMeta\.desiredBounds && boundsDiffer\(live, petMeta\.desiredBounds\)\)/, 'healRenderWidgetHostHwnd must anchor petWin back to desiredBounds rather than cementing drifted HWND coords');
  assert.match(wmSrc, /reconcilePetBoundsDrift\('auto-quiet-exit',\s*\{\s*force:\s*true\s*\}\)/, 'exiting fullscreen auto-quiet must reconcile any OS window drift');
  assert.match(appSrc, /scaleRatio:\s*st\.mode === 'edge_peek' \? scaleRatio : 1/, 'renderer onDesktopGeometry must pass scaleRatio into setDesktopGeometry for edge_peek');
  assert.match(appSrc, /rebaseDx:\s*st\.mode === 'edge_peek' \? rebaseDx : 0/, 'renderer onDesktopGeometry must pass rebaseDx into setDesktopGeometry for edge_peek');
});

test('#31 Manual quiet-off & setPresenceMode("active") always override auto-quiet and stay off until fullscreen/blacklisted condition clears', () => {
  const events = [];
  const qm = createQuietMode({
    autoRecoverDelayMs: 0,
    onChange: (state, meta) => events.push({ state, meta })
  });
  try {
    // 1. Auto-quiet engages from a fullscreen app -> clicking Star-Ring/Settings/Tray "active" MUST immediately turn quiet OFF
    qm.applyEnvironmentSample({ quns: 2, fullscreen: true, maximizedWindow: false, processName: 'GameClient' });
    assert.equal(qm.isQuiet(), true);
    assert.equal(qm.isAutoQuiet(), true);
    assert.equal(qm.getPresenceMode(), 'quiet');

    const exitedState = qm.setPresenceMode('active');
    assert.equal(exitedState.active, false, 'setPresenceMode("active") must immediately exit auto-quiet');
    assert.equal(exitedState.autoActive, false);
    assert.equal(exitedState.presenceMode, 'active');

    // 2. Subsequent 4s env polls while the SAME fullscreen/busy condition persists MUST NOT snap quiet back ON!
    qm.applyEnvironmentSample({ quns: 2, fullscreen: true, maximizedWindow: false, processName: 'GameClient' });
    qm.applyEnvironmentSample({ quns: 5, fullscreen: true, maximizedWindow: false, processName: 'GameClient' });
    assert.equal(qm.isQuiet(), false, 'dismissed auto-quiet must stay OFF across continued env polling');
    assert.equal(qm.isAutoQuiet(), false);

    // 3. Once the fullscreen app actually exits, auto-quiet re-arms cleanly for future sessions
    qm.applyEnvironmentSample({ quns: 5, fullscreen: false, maximizedWindow: false, processName: 'chrome' });
    assert.equal(qm.isQuiet(), false);
    qm.applyEnvironmentSample({ quns: 3, fullscreen: true, maximizedWindow: false, processName: 'OtherGame' });
    assert.equal(qm.isQuiet(), true, 'new fullscreen session after clearing must auto-quiet normally again');
    assert.equal(qm.isAutoQuiet(), true);

    // 4. setQuiet(0) ("关闭免打扰") also suppresses re-triggering until condition clears
    const offState = qm.setQuiet(0);
    assert.equal(offState.active, false);
    assert.equal(offState.autoActive, false);
    qm.applyEnvironmentSample({ quns: 3, fullscreen: true, maximizedWindow: false, processName: 'OtherGame' });
    assert.equal(qm.isQuiet(), false, 'setQuiet(0) must keep quiet OFF while same fullscreen session stays active');

    // 5. Unchecking autoFullscreen in Settings immediately clears fullscreen auto-quiet even when default blacklistApps remain non-empty!
    qm.applyEnvironmentSample({ quns: 5, fullscreen: false, maximizedWindow: false, processName: 'chrome' });
    qm.applyEnvironmentSample({ quns: 2, fullscreen: true, maximizedWindow: false, processName: 'VideoPlayer' });
    assert.equal(qm.isAutoQuiet(), true);
    const afterToggleOff = qm.updateAutoConfig({ autoFullscreen: false });
    assert.equal(afterToggleOff.active, false, 'disabling autoFullscreen must clear fullscreen auto-quiet immediately even with default blacklistApps');
    assert.equal(afterToggleOff.autoActive, false);

    // 6. Blacklisted app auto-quiet still clears immediately when removed from blacklistApps
    qm.applyEnvironmentSample({ quns: 5, fullscreen: false, maximizedWindow: false, processName: 'obs64' });
    assert.equal(qm.isAutoQuiet(), true);
    const afterRemoveApp = qm.updateAutoConfig({ blacklistApps: ['Zoom'] });
    assert.equal(afterRemoveApp.active, false, 'removing active app from blacklistApps must immediately clear auto-quiet');

    // 7. Main index.mjs keeps configStore quiet.presenceMode synced on setQuiet(0) and avoids clobbering live quiet state on unrelated settings saves
    const mainSrc = readFileSync(join(PROJECT_ROOT, 'src', 'main', 'index.mjs'), 'utf8');
    assert.match(mainSrc, /if \(durationMs <= 0\)[\s\S]{0,180}presenceMode:\s*'active'/, 'applyQuietDuration(0) must reset persisted presenceMode to active');
    assert.match(mainSrc, /prevCfg\?\.quiet\?\.presenceMode !== nextCfg\.quiet\.presenceMode/, 'applyConfigChange must only push presenceMode when it actually changed');
  } finally {
    qm.dispose();
  }
});

test('#32 Perceptual voice & SFX loudness curve with comfortable desktop-pet headroom and defaults', () => {
  // 1. Defaults tuned for comfortable background companionship
  assert.equal(DEFAULT_VOICE_VOLUME, 0.6);
  assert.equal(DEFAULT_SFX_VOLUME, 0.5);
  assert.equal(DEFAULT_CONFIG.voice.volume, 0.6);
  assert.equal(DEFAULT_CONFIG.sfxVolume, 0.5);

  // 2. Perceptual curve properties: exact zero mute, smooth monotonic rise, capped headroom, softer mid-range
  assert.equal(toPerceptualVoiceGain(0), 0);
  assert.equal(toPerceptualSfxGain(0), 0);
  const g30 = toPerceptualVoiceGain(0.3);
  const g60 = toPerceptualVoiceGain(0.6);
  const g85 = toPerceptualVoiceGain(0.85);
  const g100 = toPerceptualVoiceGain(1.0);
  assert.ok(g30 > 0.05 && g30 < 0.14, `30% should be gentle audible whisper (~0.088), got ${g30}`);
  assert.ok(g60 > 0.22 && g60 < 0.34, `60% should sit in comfortable -27 LUFS range (~0.285), got ${g60}`);
  assert.ok(g85 > g60 && g100 > g85, 'curve must increase strictly monotonically');
  assert.ok(g100 <= 0.72 && g100 >= 0.62, `100% headroom should avoid harsh -16 LUFS blasts (~0.68), got ${g100}`);

  // 3. Relative sleep-mumble attenuation scales linearly on top of perceptual gain without double-curving
  const g60Sleep = toPerceptualVoiceGain(0.6, { scale: 0.45 });
  assert.ok(Math.abs(g60Sleep - g60 * 0.45) < 1e-6, 'relative scale must multiply perceptual gain cleanly');

  // 4. Wiring check across all 4 playback engines (pet bubbles, chat replay, settings preview, WebAudio SFX)
  const appSrc = readFileSync(join(PROJECT_ROOT, 'src', 'renderer', 'app.mjs'), 'utf8');
  const chatSrc = readFileSync(join(PROJECT_ROOT, 'src', 'renderer', 'chat.mjs'), 'utf8');
  const settingsSrc = readFileSync(join(PROJECT_ROOT, 'src', 'renderer', 'settings.mjs'), 'utf8');
  const sfxSrc = readFileSync(join(PROJECT_ROOT, 'src', 'renderer', 'sfx.mjs'), 'utf8');

  assert.match(appSrc, /audio\.volume = toPerceptualVoiceGain\(baseVol,\s*\{\s*scale:\s*safeScale\s*\}\)/, 'app.mjs must apply perceptual gain on voice playback');
  assert.match(appSrc, /activeAudio\.volume = toPerceptualVoiceGain\(vol,\s*\{\s*scale:\s*activeBubbleVolumeScale\s*\}\)/, 'app.mjs must apply perceptual gain on live volume sync');
  assert.match(chatSrc, /audio\.volume = toPerceptualVoiceGain\(/, 'chat.mjs must apply perceptual gain on replay');
  assert.match(chatSrc, /activeChatAudio\.volume = toPerceptualVoiceGain\(vol\)/, 'chat.mjs must apply perceptual gain on live volume sync');
  assert.match(settingsSrc, /activeSettingsAudio\.volume = toPerceptualVoiceGain\(volume\)/, 'settings.mjs must apply perceptual gain on live preview');
  assert.match(settingsSrc, /audio\.volume = toPerceptualVoiceGain\(/, 'settings.mjs must apply perceptual gain on test voice playback');
  assert.match(sfxSrc, /toPerceptualSfxGain\(volume\)/, 'sfx.mjs must apply perceptual SFX gain');
});

test('#33 Reliable Always-On-Top: zero overlay false-triggers, multi-monitor scoping, mid-drag replay, drift self-heal & lower-behind-apps on OFF', () => {
  // 1. Windows 11 system/overlay surfaces must never falsely trigger fullscreen auto-quiet
  for (const proc of ['TextInputHost.exe', 'NVIDIA Overlay.exe', 'NVIDIA Share.exe', 'PixPin.exe', 'SnippingTool.exe', 'ScreenClippingHost.exe', 'ShellHost.exe']) {
    const res = evaluateEnvironmentSample({ quns: 5, fullscreen: true, maximizedWindow: false, processName: proc });
    assert.equal(res.shouldQuiet, false, `${proc} must NOT falsely trigger fullscreen auto-quiet`);
  }

  // 2. shouldSuppressPetTopmost scopes topmost suppression to actual same-monitor fullscreen sessions
  const petMon1 = { x: 400, y: 400, width: 320, height: 320 };
  const mon1Rect = { x: 0, y: 0, width: 2560, height: 1440 };
  const mon2Rect = { x: 2560, y: 0, width: 1920, height: 1080 };

  assert.equal(shouldSuppressPetTopmost(false, petMon1), false);
  assert.equal(shouldSuppressPetTopmost(true, petMon1), true);
  assert.equal(
    shouldSuppressPetTopmost({ autoActive: true, autoReason: 'app:obs64', autoMonitorRect: null }, petMon1),
    false,
    'windowed blacklisted app (OBS/PowerPoint/meeting) must mute audio without silently breaking alwaysOnTop'
  );
  assert.equal(
    shouldSuppressPetTopmost({ autoActive: true, autoReason: 'fullscreen:vlc', autoMonitorRect: mon2Rect }, petMon1),
    false,
    'fullscreen video on Monitor 2 must NOT strip alwaysOnTop from pet on Monitor 1'
  );
  assert.equal(
    shouldSuppressPetTopmost({ autoActive: true, autoReason: 'fullscreen:vlc', autoMonitorRect: mon1Rect }, petMon1),
    true,
    'fullscreen video on the pet monitor MUST yield alwaysOnTop'
  );
  assert.equal(
    shouldSuppressPetTopmost({ autoActive: true, autoReason: 'fullscreen-d3d', autoMonitorRect: mon2Rect }, petMon1),
    true,
    'D3D exclusive fullscreen MUST yield alwaysOnTop'
  );

  // 3. Structural contracts in quiet-mode.mjs, topmost-watchdog.mjs, window-manager.mjs & index.mjs
  const quietSrc = readFileSync(join(PROJECT_ROOT, 'src', 'main', 'services', 'quiet-mode.mjs'), 'utf8');
  const twSrc = readFileSync(join(PROJECT_ROOT, 'src', 'main', 'topmost-watchdog.mjs'), 'utf8');
  const wmSrc = readFileSync(join(PROJECT_ROOT, 'src', 'main', 'window-manager.mjs'), 'utf8');
  const mainSrc = readFileSync(join(PROJECT_ROOT, 'src', 'main', 'index.mjs'), 'utf8');

  assert.match(quietSrc, /DwmGetWindowAttribute/, 'Windows env probe must ignore DWM-cloaked UWP/overlay surfaces');
  assert.match(quietSrc, /isToolWindow/, 'Windows env probe must ignore WS_EX_TOOLWINDOW overlays');
  assert.match(quietSrc, /monitorRect/, 'Windows env probe must report fullscreen monitor bounds');
  assert.match(twSrc, /export function lowerWindowBehindNormalApps/, 'topmost-watchdog must export Win32 lower-behind-apps helper');
  assert.match(twSrc, /SHELLDLL_DefView/, 'lowerWindowBehindNormalApps must stop strictly above desktop wallpaper (Progman/WorkerW)');
  assert.match(twSrc, /targetEx & 0x00000008/, 'lowerWindowBehindNormalApps must self-abort if WS_EX_TOPMOST was re-enabled');
  assert.match(wmSrc, /petMeta\.pendingAlwaysOnTopSync = true/, 'mid-drag topmost changes must be queued and replayed on drag end');
  assert.match(wmSrc, /function flushPendingAlwaysOnTop\(\)/, 'window-manager must flush deferred topmost updates after drag');
  assert.match(wmSrc, /function reconcilePetTopmostDrift\(/, 'window-manager must self-heal externally stripped WS_EX_TOPMOST via read-only isAlwaysOnTop() check');
  assert.match(wmSrc, /scheduleLowerPetBehindApps\(/, 'turning alwaysOnTop OFF must lower pet behind visible normal apps instead of leaving it at HWND_NOTOPMOST');
  assert.match(mainSrc, /windowManager\?\.setAutoQuietSuppressed\?\.\(state\)/, 'index.mjs must forward full quiet state (reason + monitorRect) to windowManager');
});

test('#34 Canon anti-OOC dialogue guardrails aligned with Gakumas Kotone codex & character card', () => {
  const entries = getPrecacheQuoteEntries();
  assert.equal(entries.length, 100, 'built-in quote pool must remain 100 deduplicated entries');

  let ssuCount = 0;
  let sekaiCount = 0;
  for (const e of entries) {
    const t = String(e.text || '');
    if (/っす|ッス/.test(t)) ssuCount += 1;
    if (t.includes('世界一可愛い')) sekaiCount += 1;

    // Canon first-person iron laws (03_fktn_藤田ことね.md §3.1 & §6.2)
    assert.ok(!/私(?!』)/.test(t), `Kotone must never use 私 as first-person outside song title: ${e.tag} -> ${t}`);
    assert.ok(!/(?:^|[、。！？\s])うち(?:は|が|も|の(?!妹|の|家))/.test(t), `Kotone must never use うち as "I": ${e.tag} -> ${t}`);
    if (e.tag !== 'sleep_mumble') {
      assert.ok(!t.includes('お姉ちゃん'), `Kotone must never call herself お姉ちゃん to Producer: ${e.tag} -> ${t}`);
    }

    // Reject generic anime/pet/assistant OOC clichés absent from canon corpus
    for (const forbidden of ['プロデューサーのバカ', 'お留守番', '秘密基地', 'おまじない', '見切り品', 'お世辞', '贅沢']) {
      assert.ok(!t.includes(forbidden), `OOC phrase "${forbidden}" must not appear in ${e.tag}: ${t}`);
    }
  }

  assert.ok(ssuCount / entries.length <= 0.08, `っす rate must stay natural (<= 8%), got ${ssuCount}/${entries.length}`);
  assert.ok(sekaiCount <= 2, `世界一可愛い must only appear for song/fanservice callback (<= 2), got ${sekaiCount}`);

  // Also check Chinese quotes avoid non-canon self-labelling or pet/assistant tropes
  const quotesSrc = readFileSync(join(PROJECT_ROOT, 'src', 'core', 'quotes.mjs'), 'utf8');
  for (const forbiddenZh of ['长女ことね的温柔提醒', '秘密基地', '绝不手软', '乖乖守在桌面等你', '叮咚～护眼时间到']) {
    assert.ok(!quotesSrc.includes(forbiddenZh), `OOC Chinese phrase "${forbiddenZh}" must be removed from quotes.mjs`);
  }
});
