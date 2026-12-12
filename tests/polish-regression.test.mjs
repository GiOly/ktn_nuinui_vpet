import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { buildPetMenuTemplate } from '../src/core/menu-builder.mjs';
import { createPlushPhysics } from '../src/core/physics.mjs';
import { createStateMachine } from '../src/core/state-machine.mjs';
import { createAnimPlayer } from '../src/renderer/anim-player.mjs';
import { createSfxEngine } from '../src/renderer/sfx.mjs';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const PROJECT_ROOT = resolve(__dirname, '..');

function makeMockClassList() {
  const set = new Set();
  return {
    add: (...names) => names.forEach((n) => set.add(n)),
    remove: (...names) => names.forEach((n) => set.delete(n)),
    contains: (name) => set.has(name),
    toggle: (name, force) => {
      if (force === undefined) {
        if (set.has(name)) { set.delete(name); return false; }
        set.add(name); return true;
      }
      if (force) set.add(name); else set.delete(name);
      return Boolean(force);
    }
  };
}

function makeMockVideo({ autoReveal = true, duration = 6.0 } = {}) {
  const listeners = new Map();
  const pendingFrameCallbacks = [];
  const el = {
    hidden: true,
    paused: true,
    ended: false,
    loop: false,
    src: '',
    currentTime: 0,
    duration,
    readyState: 4,
    playbackRate: 1.0,
    defaultPlaybackRate: 1.0,
    offsetWidth: 220,
    style: { transition: '', opacity: '' },
    classList: makeMockClassList(),
    onended: null,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    emit(type) {
      for (const fn of [...(listeners.get(type) || [])]) {
        fn();
      }
    },
    load() {
      // readyState is already 4, or caller can trigger loadeddata explicitly
    },
    play() {
      el.paused = false;
      el.ended = false;
      return Promise.resolve();
    },
    pause() {
      el.paused = true;
    },
    requestVideoFrameCallback(cb) {
      if (autoReveal) {
        queueMicrotask(cb);
      } else {
        pendingFrameCallbacks.push(cb);
      }
    },
    flushVideoFrames() {
      while (pendingFrameCallbacks.length > 0) {
        const cb = pendingFrameCallbacks.shift();
        cb();
      }
    }
  };
  return el;
}

function makeMockAnimDom(videoOpts = {}) {
  return {
    videoA: makeMockVideo(videoOpts),
    videoB: makeMockVideo(videoOpts),
    imageEl: { hidden: true, src: '', onerror: null },
    sheetCanvas: { hidden: true, width: 0, height: 0, getContext: () => ({ clearRect() {}, drawImage() {} }) },
    proceduralEl: { hidden: true, innerHTML: '' }
  };
}

function flushMicrotasks() {
  return new Promise((r) => setTimeout(r, 10));
}

// ============================================================================
// 1. Animation Anti-Flicker, HoldLoop Guard, ForceLoop, PlaybackRate & dangle.webm Keyframes
// ============================================================================
test('Polish #1: anim-player instantReveal, tickHoldLoop reveal guard, forceLoop: false, setPlaybackRate & dangle.webm keyframes', async () => {
  const dom = makeMockAnimDom({ autoReveal: false, duration: 6.0 });
  const endedClips = [];
  const readyClips = [];

  const player = createAnimPlayer({
    ...dom,
    onClipEnded: (id) => endedClips.push(id),
    onFrameReady: (id) => readyClips.push(id)
  });

  try {
    player.setSkin({
      id: 'casual',
      actions: {
        idle: { mode: 'video', videoUrl: 'ktn-skin://casual/assets/idle.webm', loop: false, durationMs: 6000 },
        turn: { mode: 'video', videoUrl: 'ktn-skin://casual/assets/turn.webm', loop: false, durationMs: 2500 },
        dangle: {
          mode: 'video',
          videoUrl: 'ktn-skin://casual/assets/dangle.webm',
          loop: false,
          startSec: 1.25,
          holdLoop: [1.25, 2.75],
          durationMs: 6000
        },
        work_thinking: { mode: 'video', videoUrl: 'ktn-skin://casual/assets/work_thinking.webm', loop: false, durationMs: 6000 }
      }
    });

    // 1a. Reveal 'turn' on slot B (activeVideoSlot starts at 'a', so first video loads into 'b')
    player.setAction('turn', { forceLoop: false });
    await flushMicrotasks();
    dom.videoB.flushVideoFrames();
    assert.equal(player.getActiveVideoAction(), 'turn');
    assert.equal(dom.videoB.hidden, false);
    assert.equal(dom.videoB.classList.contains('is-front'), true);

    // 1b. Switch turn -> idle with instantReveal: true -> zero overlap, outgoing hidden & paused immediately
    player.setAction('idle', { forceLoop: false, instantReveal: true });
    await flushMicrotasks();
    dom.videoA.flushVideoFrames();

    assert.equal(player.getActiveVideoAction(), 'idle');
    assert.equal(dom.videoA.hidden, false);
    assert.equal(dom.videoA.classList.contains('is-front'), true);
    assert.equal(dom.videoA.style.transition, 'none');
    assert.equal(dom.videoA.style.opacity, '1');
    assert.equal(dom.videoB.hidden, true, 'outgoing turn slot must be hidden immediately on instantReveal');
    assert.equal(dom.videoB.paused, true, 'outgoing turn slot must be paused immediately on instantReveal');
    assert.equal(dom.videoB.classList.contains('is-back'), false);
    assert.equal(dom.videoB.onended, null);

    // 1c. tickHoldLoop MUST NOT seek outgoing 'idle' while incoming 'dangle' is still decoding before reveal!
    dom.videoA.currentTime = 3.6;
    player.setAction('dangle', { forceLoop: false, holdLoop: [1.25, 2.75] });
    // Note: do NOT flush dom.videoB frames yet — dangle is not revealed!
    player.tickHoldLoop();
    assert.equal(dom.videoA.currentTime, 3.6, 'tickHoldLoop must never seek the outgoing idle video before reveal');

    // Trigger seeked on incoming dangle (startSec: 1.25) and then reveal slot B
    dom.videoB.emit('seeked');
    await flushMicrotasks();
    dom.videoB.flushVideoFrames();
    assert.equal(player.getActiveVideoAction(), 'dangle');
    dom.videoB.currentTime = 2.85;
    player.tickHoldLoop();
    assert.equal(dom.videoB.currentTime, 1.25, 'tickHoldLoop must wrap active revealed dangle back to holdLoop start');

    // 1d. Explicit forceLoop: false unlocks loop on same-action update so onended triggers onClipEnded
    player.setAction('work_thinking', { forceLoop: true });
    await flushMicrotasks();
    dom.videoA.flushVideoFrames();
    assert.equal(player.getActiveVideoAction(), 'work_thinking');
    assert.equal(dom.videoA.loop, true);

    // Undefined forceLoop keeps loop=true
    player.setAction('work_thinking', {});
    assert.equal(dom.videoA.loop, true);

    // Explicit forceLoop: false turns loop off
    player.setAction('work_thinking', { forceLoop: false });
    assert.equal(dom.videoA.loop, false, 'explicit forceLoop: false must unlock looping on active video');
    dom.videoA.onended?.();
    assert.deepEqual(endedClips, ['work_thinking']);

    // 1e. setPlaybackRate clamps to [0.5, 2.0] and propagates to active + loading videos
    assert.equal(player.setPlaybackRate(1.75), 1.75);
    assert.equal(player.getPlaybackRate(), 1.75);
    assert.equal(dom.videoA.playbackRate, 1.75);
    assert.equal(dom.videoA.defaultPlaybackRate, 1.75);

    assert.equal(player.setPlaybackRate(3.5), 2.0);
    assert.equal(dom.videoA.playbackRate, 2.0);

    assert.equal(player.setPlaybackRate(0.1), 0.5);
    assert.equal(dom.videoA.playbackRate, 0.5);

    assert.equal(player.setPlaybackRate(Number.NaN), 1.0);
    assert.equal(dom.videoA.playbackRate, 1.0);
  } finally {
    player.destroy();
  }

  // 1f. Real skins/casual/assets/dangle.webm exists and ffprobe verifies >= 10 I-frames (keyframes)
  const danglePath = join(PROJECT_ROOT, 'skins', 'casual', 'assets', 'dangle.webm');
  assert.ok(existsSync(danglePath), 'skins/casual/assets/dangle.webm must exist');
  assert.ok(statSync(danglePath).size > 10_000, 'dangle.webm must be non-empty');

  const probeOut = execFileSync(
    'ffprobe',
    ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=pts_time,flags', '-of', 'csv=p=0', danglePath],
    { encoding: 'utf8', timeout: 10_000 }
  );
  const keyframes = probeOut
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => {
      if (!line) return false;
      const parts = line.split(',');
      return parts.length >= 2 && parts[1].includes('K');
    });
  assert.ok(
    keyframes.length >= 10,
    `dangle.webm must have >= 10 I-frames for low-latency holdLoop seeking, found ${keyframes.length}`
  );
});

// ============================================================================
// 2. State Machine Naturalness Regressions
// ============================================================================
test('Polish #2: state-machine non-repeating taps + token, 4000ms gentle drop, thrown flight dangle, sleep_cancel/wake guard & chat thinking state', () => {
  let now = 10_000;
  let randIdx = 0;
  // Deterministic sequence that would pick index 0 repeatedly if non-repeating filter weren't applied
  const rands = [0.0, 0.0, 0.0, 0.0, 0.0, 0.0];
  const sm = createStateMachine({
    clock: () => now,
    random: () => rands[(randIdx++) % rands.length]
  });

  // 2a. Repeated head-pat taps never repeat the same action consecutively, trigger 3-streak gentle shy_blush, and strictly increment oneShotToken
  const pool = ['happy_pat', 'shy_blush', 'idle_wave'];
  const t1 = sm.onTap(pool, { zone: 'head' });
  const r1 = sm.resolve();
  now += 4000; // space taps past 3.5s pout window so we can test gentle 3-pat streak
  const t2 = sm.onTap(pool, { zone: 'head' });
  const r2 = sm.resolve();
  now += 4000;
  const t3 = sm.onTap(pool, { zone: 'head' });
  const r3 = sm.resolve();

  assert.equal(t1.kind, 'pat');
  assert.equal(t2.kind, 'pat');
  assert.equal(t3.kind, 'shy_blush');
  assert.equal(t3.action, 'shy_blush');
  assert.equal(t3.streak, 3);
  assert.notEqual(t2.action, t1.action, 'consecutive taps must not repeat same click action');
  assert.notEqual(t3.action, t2.action, 'consecutive taps must not repeat same click action');
  assert.ok(t1.oneShotToken > 0);
  assert.ok(t2.oneShotToken > t1.oneShotToken, 'oneShotToken must strictly increase');
  assert.ok(t3.oneShotToken > t2.oneShotToken, 'oneShotToken must strictly increase');
  assert.equal(r1.oneShotToken, t1.oneShotToken);
  assert.equal(r2.oneShotToken, t2.oneShotToken);
  assert.equal(r3.oneShotToken, t3.oneShotToken);

  sm.onClipEnded(t3.action);

  // 2b. Gentle drop with 4000ms remaining keeps dangle outro playing until onClipEnded('dangle')
  sm.onDragStart();
  sm.onDragEnd({ thrown: false, dangleRemainingMs: 4000 });
  const afterDrop = sm.resolve();
  assert.equal(afterDrop.action, 'dangle', 'gentle drop with 4000ms remaining must finish dangle outro');
  now += 3500;
  assert.equal(sm.resolve().action, 'dangle', 'dangle outro must still be active at 3500ms');
  sm.onClipEnded('dangle');
  assert.equal(sm.resolve().action, 'idle', 'ending dangle clip returns cleanly to idle');

  // 2c. Thrown flight continuously locks dangle across apex (< 400 px/s) until thrown === false touchdown!
  const flying = sm.resolve({ thrown: true, flightSpeed: 900 });
  assert.equal(flying.action, 'dangle');
  assert.equal(flying.forceLoop, false);
  assert.equal(flying.flying, true);
  const apex = sm.resolve({ thrown: true, flightSpeed: 120 });
  assert.equal(apex.action, 'dangle', 'parabolic apex (< 400 px/s) must keep dangle locked while still thrown');
  assert.equal(apex.flying, true);
  const landed = sm.resolve({ thrown: false, flightSpeed: 0 });
  assert.notEqual(landed.action, 'dangle', 'landing (thrown: false) must exit flight dangle cleanly');

  // 2d. Tapping during sleep_start returns sleep_cancel cleanly (no wake quote)
  assert.equal(sm.startSleep(), true);
  assert.equal(sm.resolve().action, 'sleep_start');
  const cancelRes = sm.onTap(pool);
  assert.equal(cancelRes.kind, 'sleep_cancel');
  assert.equal(cancelRes.action, 'idle');
  assert.equal(cancelRes.quoteKind, null);
  assert.equal(sm.getFlags().sleeping, false);
  assert.equal(sm.resolve().action, 'idle');

  // 2e. Deep sleep stirs on single tap, wakes on double tap, and tapping/dragging/impact during sleep_wake does NOT interrupt sleep_wake
  assert.equal(sm.startSleep(), true);
  sm.onClipEnded('sleep_start');
  assert.equal(sm.resolve().action, 'sleep_loop');
  const stirRes = sm.onTap(pool);
  assert.equal(stirRes.kind, 'sleep_stir');
  assert.equal(sm.resolve().action, 'sleep_loop');
  now += 250;
  const wakeRes = sm.onTap(pool);
  assert.equal(wakeRes.kind, 'sleep_wake');
  assert.equal(sm.resolve().action, 'sleep_wake');

  const tapDuringWake = sm.onTap(pool);
  assert.equal(tapDuringWake.ignored, true, 'tap during sleep_wake must be ignored');
  assert.equal(tapDuringWake.action, 'sleep_wake');
  const dragDuringWake = sm.onDragStart();
  assert.equal(dragDuringWake.action, 'sleep_wake');
  assert.equal(dragDuringWake.keptSleeping, true);
  assert.equal(dragDuringWake.keptWaking, true);
  sm.onDragEnd({ thrown: false, dangleRemainingMs: 1200 });
  assert.equal(sm.onImpact(1800, ['bounce_dizzy'], true), null, 'impact during sleep_wake must be ignored');
  assert.equal(sm.resolve().action, 'sleep_wake', 'sleep_wake must stay uninterrupted');

  sm.onClipEnded('sleep_wake');
  assert.equal(sm.resolve().action, 'idle', 'after sleep_wake clip ends, no queued happy_pat leaks — returns to idle');

  // 2f. setThinking(true) loops work_thinking and clearThinking() returns cleanly to idle
  assert.equal(sm.setThinking(true, 18_000), true);
  const thinkingRes = sm.resolve();
  assert.equal(thinkingRes.action, 'work_thinking');
  assert.equal(thinkingRes.forceLoop, true);
  assert.equal(thinkingRes.thinking, true);

  assert.equal(sm.clearThinking(), true);
  assert.equal(sm.resolve().action, 'idle', 'clearing thinking state returns cleanly to idle');
});

// ============================================================================
// 3. Physics Feel & SFX Throttle / Intensity Scaling
// ============================================================================
test('Polish #3: physics ground-slide upright, no 180-deg flip, wall/ceiling volume-preserving squash, sideAllow, 30fps throwPower=3 stability & sfx throttle/intensity', () => {
  const workArea = { x: 0, y: 0, width: 1280, height: 720 };

  // 3a. Ground sliding never tilts 90 deg flat; recovers upright smoothly
  {
    const ph = createPlushPhysics({ x: 200, y: 720 - 220, size: 220, workArea });
    ph.launch(700, 0, { uncapped: true });
    let maxSlideTilt = 0;
    let lastTilt = 0;
    for (let i = 0; i < 40; i++) {
      const s = ph.step(1 / 60);
      maxSlideTilt = Math.max(maxSlideTilt, Math.abs(s.tiltDeg));
      lastTilt = s.tiltDeg;
    }
    assert.ok(maxSlideTilt < 48.01, `slide tilt must never approach 90 deg, got ${maxSlideTilt}`);
    assert.ok(Math.abs(lastTilt) < 5, `ground sliding must recover upright toward 0 deg, got ${lastTilt}`);
  }

  // 3b. High-speed aerial throw & bounces NEVER produce 180-deg upside-down flips or 1-frame angle snaps
  {
    const ph = createPlushPhysics({ x: 500, y: 300, size: 220, workArea });
    ph.launch(-1400, -1800, { uncapped: true });
    let prevTilt = 0;
    let maxTilt = 0;
    let maxJump = 0;
    for (let i = 0; i < 180; i++) {
      const s = ph.step(1 / 60);
      maxTilt = Math.max(maxTilt, Math.abs(s.tiltDeg));
      maxJump = Math.max(maxJump, Math.abs(s.tiltDeg - prevTilt));
      prevTilt = s.tiltDeg;
      if (s.mode === 'idle') break;
    }
    assert.ok(maxTilt <= 48.01, `aerial tilt must stay clamped within ±48 deg, got ${maxTilt}`);
    assert.ok(maxJump < 45, `aerial tilt must ease smoothly with no 180-deg snap, max per-frame delta=${maxJump}`);
  }

  // 3c. Left wall, right wall, and ceiling impacts all trigger Q-squash with volume-preserving scaleX > 1
  for (const scenario of [
    { name: 'left wall', x: 60, y: 260, vx: -1100, vy: -80 },
    { name: 'right wall', x: 1280 - 220 - 60, y: 260, vx: 1100, vy: -80 },
    { name: 'ceiling', x: 500, y: 40, vx: 120, vy: -1200 }
  ]) {
    const ph = createPlushPhysics({ x: scenario.x, y: scenario.y, size: 220, workArea, physics: { ceilingBounce: true } });
    ph.launch(scenario.vx, scenario.vy, { uncapped: true });
    let sawSquash = false;
    let sawVolumeBulge = false;
    for (let i = 0; i < 20; i++) {
      const s = ph.step(1 / 60);
      if (s.scaleY < 0.94) {
        sawSquash = true;
        if (s.scaleX > 1.01) {
          const expectedScaleX = 1 + (1 - s.scaleY) * 0.42;
          assert.ok(Math.abs(s.scaleX - expectedScaleX) < 1e-6, `${scenario.name}: scaleX must match 1 + (1-scaleY)*0.42`);
          sawVolumeBulge = true;
        }
      }
    }
    assert.ok(sawSquash, `${scenario.name} impact must trigger Q-squash`);
    assert.ok(sawVolumeBulge, `${scenario.name} squash must preserve volume with scaleX > 1`);
  }

  // 3d. sideAllow: true extends horizontal bounds by round(size * 0.12)
  {
    const phAllow = createPlushPhysics({ x: 300, y: 400, size: 220, workArea, sideAllow: true });
    const allowPx = Math.round(220 * 0.12); // 26
    phAllow.setPosition(-100, 400);
    assert.equal(phAllow.getState().x, -allowPx, 'sideAllow: true must allow left inset up to -round(size*0.12)');
    phAllow.setPosition(2000, 400);
    assert.equal(phAllow.getState().x, workArea.width - 220 + allowPx, 'sideAllow: true must allow right inset');
  }

  // 3e. throwPower = 3.0 @ 30fps overdamped drag spring converges stably without diverging
  {
    const ph = createPlushPhysics({
      x: 100,
      y: 200,
      size: 220,
      workArea,
      physics: { throwPower: 3.0, dragSpring: true }
    });
    ph.beginDrag(210, 310, 1000);
    ph.updateDrag(710, 410, 1033); // target shifts to (600, 300)
    let last;
    for (let i = 0; i < 60; i++) {
      last = ph.step(1 / 30);
      assert.ok(Number.isFinite(last.x) && Number.isFinite(last.y), 'drag spring coordinates must stay finite');
      assert.ok(Math.abs(last.x - 600) < 600 && Math.abs(last.y - 300) < 400, 'drag spring must not diverge at 30fps');
    }
    assert.ok(Math.abs(last.x - 600) < 2 && Math.abs(last.y - 300) < 2, `drag spring must converge to target, got (${last.x}, ${last.y})`);
  }

  // 3f. sfx 90ms throttle and intensity scaling (gain + pitch + high-intensity overtone)
  {
    const origAudioCtx = globalThis.AudioContext;
    const origPerfNow = performance.now.bind(performance);
    let fakeNow = 1000;
    const playedTones = [];

    class FakeAudioContext {
      constructor() {
        this.state = 'running';
        this.currentTime = 1.0;
        this.destination = {};
      }
      resume() { return Promise.resolve(); }
      createOscillator() {
        const tone = { type: 'sine', freq: 0, slideTo: null, peakGain: 0 };
        playedTones.push(tone);
        return {
          set type(v) { tone.type = v; },
          get type() { return tone.type; },
          frequency: {
            setValueAtTime: (f) => { tone.freq = f; },
            exponentialRampToValueAtTime: (f) => { tone.slideTo = f; }
          },
          connect: (gainNode) => {
            gainNode._tone = tone;
            tone.peakGain = gainNode.peakGain;
          },
          start() {},
          stop() {}
        };
      }
      createGain() {
        const gainNode = {
          _tone: null,
          peakGain: 0,
          gain: {
            setValueAtTime() {},
            linearRampToValueAtTime: (g) => {
              gainNode.peakGain = g;
              if (gainNode._tone) gainNode._tone.peakGain = g;
            },
            exponentialRampToValueAtTime() {}
          },
          connect() {}
        };
        return gainNode;
      }
    }

    globalThis.AudioContext = FakeAudioContext;
    performance.now = () => fakeNow;

    try {
      const sfx = createSfxEngine();
      sfx.configure({ enableSfx: true, sfxVolume: 0.5 });

      // Soft bounce at t = 1000
      assert.equal(sfx.play('bounce', { intensity: 0.2 }), true);
      assert.equal(playedTones.length, 1, 'soft bounce (intensity 0.2) emits single fundamental tone');
      const softTone = playedTones[0];

      // Immediate repeat at t = 1050 (within 90ms) -> throttled
      fakeNow = 1050;
      assert.equal(sfx.play('bounce', { intensity: 0.95 }), false, 'repeat within 90ms must be throttled');
      assert.equal(playedTones.length, 1, 'throttled call must not emit oscillators');

      // Hard bounce at t = 1100 (>= 90ms later) -> passes throttle, higher gain + pitch + overtone
      fakeNow = 1100;
      assert.equal(sfx.play('bounce', { intensity: 0.95 }), true);
      assert.equal(playedTones.length, 3, 'high-intensity bounce (>0.65) adds crisp overtone oscillator');
      const hardTone = playedTones[1];
      assert.ok(hardTone.peakGain > softTone.peakGain, 'higher intensity must scale volume up');
      assert.ok(hardTone.freq > softTone.freq, 'higher intensity must scale pitch up');
    } finally {
      globalThis.AudioContext = origAudioCtx;
      performance.now = origPerfNow;
    }
  }
});

// ============================================================================
// 4. Brand Icons, Focus/Hotkey IPC Closure, Bubble/Chat UI & Menu Cleanup
// ============================================================================
test('Polish #4: brand icons, pet:set-focusable invoke + keepFocusable lock, hotkeys:suspend, pre-wrap, chat draft retention & clean menu labels', () => {
  // 4a. Brand icons exist, non-empty, valid PNG/ICO headers
  const assetsDir = join(PROJECT_ROOT, 'src', 'renderer', 'assets');
  const iconPng = readFileSync(join(assetsDir, 'icon.png'));
  const iconIco = readFileSync(join(assetsDir, 'icon.ico'));
  const tray1x = readFileSync(join(assetsDir, 'tray-icon.png'));
  const tray2x = readFileSync(join(assetsDir, 'tray-icon@2x.png'));

  for (const [name, buf] of [['icon.png', iconPng], ['tray-icon.png', tray1x], ['tray-icon@2x.png', tray2x]]) {
    assert.ok(buf.length > 200, `${name} must be non-empty`);
    assert.equal(buf.subarray(0, 4).toString('hex'), '89504e47', `${name} must have valid PNG magic header`);
  }
  assert.ok(iconIco.length > 1000, 'icon.ico must be non-empty');
  assert.equal(iconIco.subarray(0, 4).toString('hex'), '00000100', 'icon.ico must have valid ICO magic header');

  // 4b. IPC & Focus/Hotkey contracts across preload.cjs, index.mjs, window-manager.mjs, app.mjs, quick-chat.mjs, settings.mjs
  const preloadSrc = readFileSync(join(PROJECT_ROOT, 'src', 'main', 'preload.cjs'), 'utf8');
  const mainIndexSrc = readFileSync(join(PROJECT_ROOT, 'src', 'main', 'index.mjs'), 'utf8');
  const winMgrSrc = readFileSync(join(PROJECT_ROOT, 'src', 'main', 'window-manager.mjs'), 'utf8');
  const appSrc = readFileSync(join(PROJECT_ROOT, 'src', 'renderer', 'app.mjs'), 'utf8');
  const quickChatSrc = readFileSync(join(PROJECT_ROOT, 'src', 'renderer', 'quick-chat.mjs'), 'utf8');
  const settingsSrc = readFileSync(join(PROJECT_ROOT, 'src', 'renderer', 'settings.mjs'), 'utf8');

  assert.match(preloadSrc, /setFocusable:\s*\(payload\)\s*=>\s*ipcRenderer\.invoke\('pet:set-focusable',\s*payload\)/);
  assert.match(mainIndexSrc, /ipcMain\.handle\('pet:set-focusable'/);
  assert.match(winMgrSrc, /petMeta\.focusLock\s*=\s*keepFocusable/);
  assert.match(winMgrSrc, /win\.on\('blur',\s*\(\)\s*=>\s*\{[\s\S]*?if\s*\(petMeta\?\.focusLock\)\s*return;/);
  assert.match(quickChatSrc, /keepFocusable:\s*true/);
  assert.match(quickChatSrc, /keepFocusable:\s*false/);
  assert.match(appSrc, /await\s+api\.setFocusable\(payload\)/);

  // Hotkeys suspend wiring
  assert.match(preloadSrc, /suspendHotkeys:\s*\(suspended\)\s*=>\s*ipcRenderer\.invoke\('hotkeys:suspend'/);
  assert.match(mainIndexSrc, /ipcMain\.handle\('hotkeys:suspend'/);
  assert.match(settingsSrc, /api\.suspendHotkeys\?\.\(true\)/);
  assert.match(settingsSrc, /api\.suspendHotkeys\?\.\(false\)/);

  // Cross-layer fixes: refuseWhileSleeping & sleep-talk pass allowWhileSleeping, and chat thinking wires setThinking/clearThinking
  assert.match(mainIndexSrc, /function refuseWhileSleeping[\s\S]*?allowWhileSleeping:\s*true/);
  assert.match(mainIndexSrc, /allowWhileSleeping:\s*sleeping/);
  assert.match(appSrc, /actor\.sm\.setThinking\?\.\(true/);
  assert.match(appSrc, /actor\.sm\.clearThinking\?\.\(\)/);

  // 4c. styles.css & chat.html both enforce white-space: pre-wrap
  const stylesSrc = readFileSync(join(PROJECT_ROOT, 'src', 'renderer', 'styles.css'), 'utf8');
  const chatHtmlSrc = readFileSync(join(PROJECT_ROOT, 'src', 'renderer', 'chat.html'), 'utf8');
  assert.match(stylesSrc, /\.speech-bubble\s*\{[\s\S]*?white-space:\s*pre-wrap;/);
  assert.match(chatHtmlSrc, /\.msg\s*\{[\s\S]*?white-space:\s*pre-wrap;/);
  assert.match(stylesSrc, /bottom:\s*-7\.2%;/, 'styles.css must align WebM feet to bottom: -7.2%');
  assert.doesNotMatch(stylesSrc, /#toy-layer\b/, 'dead #toy-layer CSS must be removed');
  assert.doesNotMatch(stylesSrc, /#todo-panel\b/, 'retired #todo-panel CSS must be removed');

  // 4d. Retired todo-panel / toy renderer files are removed
  for (const retiredRenderer of ['todo-panel.mjs', 'toy.html', 'toy-window.mjs']) {
    assert.equal(existsSync(join(PROJECT_ROOT, 'src', 'renderer', retiredRenderer)), false, `${retiredRenderer} must be removed`);
  }

  // 4e. chat.mjs preserves draft & attachment on send failure (clears only in success branch)
  const chatSrc = readFileSync(join(PROJECT_ROOT, 'src', 'renderer', 'chat.mjs'), 'utf8');
  const sendFnMatch = chatSrc.match(/async function sendMessage\(\)\s*\{[\s\S]*?\n\}/);
  assert.ok(sendFnMatch, 'sendMessage function must exist in chat.mjs');
  const sendFnBody = sendFnMatch[0];
  const sendCallIdx = sendFnBody.indexOf('await api.sendChat(');
  const clearInputIdx = sendFnBody.indexOf("els.input.value = ''");
  const clearAttachIdx = sendFnBody.indexOf('setAttachment(null)');
  assert.ok(sendCallIdx > 0 && clearInputIdx > sendCallIdx && clearAttachIdx > sendCallIdx,
    'chat.mjs must NOT clear draft or attachment before api.sendChat succeeds');
  const errBranchMatch = sendFnBody.match(/if\s*\(res\?\.error\)\s*\{([\s\S]*?)\}\s*else\s*\{([\s\S]*?)\}/);
  assert.ok(errBranchMatch, 'sendMessage must branch on res?.error');
  assert.ok(!errBranchMatch[1].includes("els.input.value = ''"), 'error branch must retain user draft');
  assert.ok(!errBranchMatch[1].includes('setAttachment(null)'), 'error branch must retain attachment');
  assert.ok(errBranchMatch[2].includes("els.input.value = ''"), 'success branch must clear user draft');
  assert.ok(errBranchMatch[2].includes('setAttachment(null)'), 'success branch must clear attachment');

  // 4f. menu-builder.mjs removed dead (T)/(D)/(S) labels and shows real global hotkeys
  const dummyHandlers = new Proxy({}, { get: () => () => {} });
  const cfgBase = {
    language: 'zh',
    skin: 'casual',
    pets: [{ id: 'main', skin: 'casual', size: 220 }],
    hotkeys: {
      toggleVisible: 'CommandOrControl+Shift+K',
      quickChat: 'CommandOrControl+Shift+C',
      toggleQuiet: 'CommandOrControl+Shift+Q',
      toggleClickThrough: 'CommandOrControl+Shift+P'
    }
  };

  function collectLabels(items, out = []) {
    for (const item of items || []) {
      if (item.label) out.push(item.label);
      if (Array.isArray(item.submenu)) collectLabels(item.submenu, out);
    }
    return out;
  }

  for (const lang of ['zh', 'ja']) {
    const template = buildPetMenuTemplate({
      config: { ...cfgBase, language: lang },
      runtime: { sleeping: false },
      quietState: { active: false },
      activeSkin: { pools: { categories: [], events: {} }, actions: { idle: {} } },
      petId: 'main',
      visible: true,
      fromContextMenu: true,
      handlers: dummyHandlers
    });
    const labels = collectLabels(template);
    const joined = labels.join('\n');
    assert.doesNotMatch(joined, /\((?:T|D|S)\)/, `${lang} menu must not contain dead (T)/(D)/(S) shortcut labels`);
    const mod = process.platform === 'darwin' ? 'Cmd' : 'Ctrl';
    assert.ok(joined.includes(`${mod}+Shift+C`), `${lang} menu must show real quickChat hotkey`);
    assert.ok(joined.includes(`${mod}+Shift+Q`), `${lang} menu must show real toggleQuiet hotkey`);
    assert.ok(joined.includes(`${mod}+Shift+P`), `${lang} menu must show real toggleClickThrough hotkey`);
    assert.ok(joined.includes(`${mod}+Shift+K`), `${lang} menu must show real toggleVisible hotkey`);
  }
});

// ============================================================================
// 5. Dangle Release Reliability & Full-Scale 16:9 Edge Image Parity
// ============================================================================
test('Polish #5: anim-player clearHoldCue standby cleanup, seekCurrentTo seeking guard & 16:9 image geometry parity', async () => {
  const dom = makeMockAnimDom({ autoReveal: false, duration: 8.04 });
  dom.imageEl.classList = makeMockClassList();
  let seekCount = 0;
  for (const v of [dom.videoA, dom.videoB]) {
    let ct = 0;
    v.seeking = false;
    Object.defineProperty(v, 'currentTime', {
      get: () => ct,
      set: (val) => { seekCount += 1; ct = val; queueMicrotask(() => v.emit('seeked')); }
    });
  }

  const player = createAnimPlayer({ ...dom });
  try {
    player.setSkin({
      id: 'casual',
      actions: {
        dangle: { mode: 'video', videoUrl: 'ktn-skin://casual/assets/dangle.webm', loop: false, startSec: 1.25, holdLoop: [4.0, 6.0], durationMs: 8040 },
        edge_peek_rest: { mode: 'image', imageUrl: 'ktn-skin://casual/assets/edge_peek_rest.png', loop: true, aspect: '16:9' }
      }
    });

    player.setAction('dangle', { forceLoop: false, instantReveal: true, startSec: 1.25, holdLoop: [4.0, 6.0] });
    dom.videoB.emit('seeked');
    await flushMicrotasks();
    dom.videoB.flushVideoFrames();

    dom.videoB.seeking = true;
    dom.videoB.paused = true;
    dom.videoB.currentTime = 6.0;
    const before = seekCount;
    assert.equal(player.seekCurrentTo(6.0), true);
    assert.equal(seekCount, before, 'seekCurrentTo must not re-seek while Chromium seek to target is already in flight');
    assert.equal(dom.videoB.paused, false, 'seekCurrentTo must resume paused video');

    player.setAction('edge_peek_rest', { forceLoop: true });
    assert.equal(dom.imageEl.hidden, false);
    assert.equal(dom.imageEl.classList.contains('is-wide-16x9'), true, '16:9 edge_peek_rest image must receive is-wide-16x9 class');
  } finally {
    player.destroy();
  }
});
