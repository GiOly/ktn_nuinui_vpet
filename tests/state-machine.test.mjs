import assert from 'node:assert/strict';
import test from 'node:test';
import { createStateMachine } from '../src/core/state-machine.mjs';

test('single tap triggers pat, 4 rapid taps trigger pout', () => {
  let now = 1000;
  const sm = createStateMachine({ clock: () => now, random: () => 0.9 });

  const r1 = sm.onTap();
  assert.equal(r1.kind, 'pat');
  assert.equal(r1.quoteKind, null);
  assert.equal(sm.resolve().action, 'happy_pat');

  now += 400;
  sm.onTap();
  now += 400;
  sm.onTap();
  now += 400;
  const r4 = sm.onTap();
  assert.equal(r4.kind, 'pout');
  assert.equal(r4.quoteKind, 'pout');
  assert.equal(sm.resolve().action, 'pout');

  // After pout clip finishes (or safety timeout expires), returns to idle (or brief idle_blink)
  now += 14500;
  const after = sm.resolve().action;
  assert.ok(after === 'idle' || after === 'idle_blink', `expected idle/idle_blink, got ${after}`);
  now += 200;
  assert.equal(sm.resolve().action, 'idle');
});

test('3-stage sleep transitions start -> loop -> gentle stir on single tap -> wake via double tap and stays asleep when gently dragged', () => {
  let now = 1000;
  const sm = createStateMachine({ clock: () => now, random: () => 0.9 });

  sm.startSleep(1200);
  assert.equal(sm.resolve().action, 'sleep_start');

  // Video end transitions cleanly to sleep_loop
  sm.onClipEnded('sleep_start');
  assert.equal(sm.resolve().action, 'sleep_loop');

  // Gently dragging while sleeping keeps Kotone peacefully asleep (dsh-pet parity)
  const dragRes = sm.onDragStart();
  assert.equal(dragRes.keptSleeping, true);
  assert.equal(sm.resolve().action, 'sleep_loop');
  sm.onDragEnd({ thrown: false });
  assert.equal(sm.getFlags().sleeping, true);

  // Single tap on deep sleep gently stirs without waking
  const stir = sm.onTap();
  assert.equal(stir.kind, 'sleep_stir');
  assert.equal(stir.sleeping, true);
  assert.equal(sm.resolve().action, 'sleep_loop');

  // Double tap within 650ms wakes via sleep_wake -> idle
  now += 240;
  const wake = sm.onTap();
  assert.equal(wake.kind, 'sleep_wake');
  assert.equal(sm.resolve().action, 'sleep_wake');

  sm.onClipEnded('sleep_wake');
  assert.equal(sm.resolve().action, 'idle');
});

test('seamless video chaining rolls next weighted action strictly on idle onClipEnded', () => {
  let now = 1000;
  const sm = createStateMachine({ clock: () => now, random: () => 0.96 });
  const pools = {
    idle: ['idle'],
    turn: ['edge_peek'],
    moves: { default: { minDist: 90 }, actions: [{ name: 'walk' }] },
    categories: [{ id: '偶像营业', weight: 60, actions: ['idol_cheer'] }]
  };

  // While idle.webm is playing, even after 20 seconds wall clock, do NOT mid-clip cut
  now += 20_000;
  assert.equal(sm.resolve({ pools, hasIdleVideo: true }).action, 'idle');

  // The moment idle.webm finishes cleanly, seamlessly chain to next weighted clip (0.96 -> categories)
  sm.onClipEnded('idle');
  assert.equal(sm.resolve({ pools, hasIdleVideo: true }).action, 'idol_cheer');

  // With default weights { idle: 72, turn: 0, move: 12 }, 0.78 rolls move (wander) instead of turn
  const smMove = createStateMachine({ clock: () => now, random: () => 0.78 });
  smMove.onClipEnded('idle');
  const moveRes = smMove.resolve({ pools, hasIdleVideo: true });
  assert.equal(moveRes.shouldStartWander, true);
  assert.equal(moveRes.moveAction, 'walk');
});

test('turn clip completion never emits shouldFlip so front-facing hairpins never mirror', () => {
  let now = 1000;
  const sm = createStateMachine({ clock: () => now, random: () => 0.1 });
  const pools = {
    idle: ['idle'],
    turn: ['turn'],
    moves: { default: { minDist: 90 }, actions: [{ name: 'walk' }] },
    categories: []
  };

  sm.onClipEnded('idle');
  const turnRes = sm.resolve({ pools, hasIdleVideo: true, weights: { idle: 0, turn: 100, move: 0 } });
  assert.equal(turnRes.action, 'turn');

  sm.onClipEnded('turn');
  const afterTurn = sm.resolve({ pools, hasIdleVideo: true, weights: { idle: 84, turn: 0, move: 10 } });
  assert.equal(afterTurn.action, 'idle');
  assert.equal(afterTurn.shouldFlip, false, 'finishing turn must not flip facing for front-facing clips');
});

test('chat thinking state (setThinking / clearThinking) plays looping work_thinking and returns cleanly to idle', () => {
  let now = 1000;
  const sm = createStateMachine({ clock: () => now, random: () => 0.9 });

  assert.equal(sm.setThinking(true, 12_000), true);
  const thinkingRes = sm.resolve();
  assert.equal(thinkingRes.action, 'work_thinking');
  assert.equal(thinkingRes.forceLoop, true);
  assert.equal(thinkingRes.thinking, true);

  assert.equal(sm.clearThinking(), true);
  assert.equal(sm.clearThinking(), false);
  assert.equal(sm.resolve().action, 'idle');

  // Safety timeout auto-clears thinking even if clearThinking() is missed
  assert.equal(sm.setThinking(true, 3000), true);
  assert.equal(sm.resolve().action, 'work_thinking');
  now += 3500;
  const afterTimeout = sm.resolve().action;
  assert.ok(afterTimeout === 'idle' || afterTimeout === 'idle_blink', `expected idle/idle_blink, got ${afterTimeout}`);
  now += 200;
  assert.equal(sm.resolve().action, 'idle');

  // Refuses entering thinking state while sleeping
  sm.startSleep();
  assert.equal(sm.setThinking(true, 5000), false);
  assert.equal(sm.resolve().action, 'sleep_start');
});

test('arriving near desktop edge triggers edge_peek and gentle drag release finishes dangle outro smoothly', () => {
  let now = 50000;
  const sm = createStateMachine({ clock: () => now, random: () => 0.9 });

  // Arriving at left edge triggers edge_peek automatically
  assert.equal(sm.resolve({ nearEdge: 'left', hasIdleVideo: true }).action, 'edge_peek');
  sm.onClipEnded('edge_peek');
  assert.equal(sm.resolve({ nearEdge: 'left', hasIdleVideo: true }).action, 'idle');

  // Dragging plays dangle; releasing near outro lets dangle finish instead of hard-cutting
  sm.onDragStart();
  assert.equal(sm.resolve({ nearEdge: null, hasIdleVideo: true }).action, 'dangle');
  sm.onDragEnd({ thrown: false, dangleRemainingMs: 1200 });
  assert.equal(sm.resolve({ nearEdge: null, hasIdleVideo: true }).action, 'dangle');
  sm.onClipEnded('dangle');
  assert.equal(sm.resolve({ nearEdge: null, hasIdleVideo: true }).action, 'idle');
});

test('dsh-pet impact animation requires >= 1200 px/s and never restarts while already playing', () => {
  let now = 1000;
  const sm = createStateMachine({ clock: () => now, random: () => 0.1 });

  // Light bounce (< 1200 px/s) does not trigger dizzy
  assert.equal(sm.onImpact(800, ['bounce_dizzy'], true), null);

  // Heavy impact (>= 1200 px/s) triggers bounce_dizzy
  const first = sm.onImpact(1350, ['bounce_dizzy'], true);
  assert.equal(first?.action, 'bounce_dizzy');
  const token1 = sm.resolve().oneShotToken;

  // Immediate secondary hit while dizzy is still playing must NOT restart it
  now += 200;
  assert.equal(sm.onImpact(1500, ['bounce_dizzy'], true), null);
  assert.equal(sm.resolve().oneShotToken, token1);

  // After bounce_dizzy ends, new heavy impact can trigger again
  sm.onClipEnded('bounce_dizzy');
  assert.equal(sm.onImpact(1400, ['bounce_dizzy'], true)?.action, 'bounce_dizzy');
});
