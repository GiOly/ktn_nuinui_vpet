import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { rollNextWeightedAnimation } from '../src/core/animation-scheduler.mjs';
import {
  computePetHitRect,
  isCursorInEdgeProximityHalo,
  EDGE_PROXIMITY_ENTER_PAD_X,
  EDGE_PROXIMITY_ENTER_PAD_Y,
  EDGE_PROXIMITY_EXIT_PAD_X,
  EDGE_PROXIMITY_EXIT_PAD_Y
} from '../src/core/hit-test.mjs';
import {
  createPlushPhysics,
  EDGE_PEEK_DEFAULT_EXPOSURE,
  EDGE_PEEK_HOVER_EXPOSURE,
  GROUND_BOUNCE_STOP_VY,
  MIN_FLOOR_REBOUND_VY,
  resolveContact
} from '../src/core/physics.mjs';
import { loadCasualSkinPack, loadSkinPack } from '../src/core/skin-loader.mjs';
import { createStateMachine } from '../src/core/state-machine.mjs';
import { createAnimPlayer } from '../src/renderer/anim-player.mjs';
import { createParticleSystem } from '../src/renderer/particles.mjs';

const PROJECT_ROOT = resolve('.');
const ASSETS_DIR = join(PROJECT_ROOT, 'skins', 'casual', 'assets');

const CORE_250MS_KEYINT_CLIPS = [
  'dangle',
  'work_thinking',
  'sleep_loop',
  'sleep_start',
  'sleep_wake',
  'walk',
  'walk_left',
  'idle',
  'happy_pat',
  'shy_blush',
  'pout',
  'bounce_dizzy',
  'idle_wave',
  'whisper_1',
  'whisper_2'
];

// ============================================================================
// Wave 1: Offline Asset Seams, Keyframes, Color Tags, Left Edge Assets & Budget
// ============================================================================
test('Wave 1: all 30 active WebMs meet BT.709, dense keyframe caps, zero tmp files, edge_cling_left & 52MB active cache budget', () => {
  const allFiles = readdirSync(ASSETS_DIR);
  const tmpFiles = allFiles.filter((f) => /\.tmp/i.test(f));
  assert.deepEqual(tmpFiles, [], `residual temporary files must be cleaned from assets/: ${tmpFiles.join(', ')}`);

  const webms = allFiles.filter((f) => f.endsWith('.webm')).sort();
  assert.equal(webms.length, 30, `expected all 30 active WebMs (retired balance_*/work_* pruned), got ${webms.length}`);

  // Dedicated unmirrored left-edge assets exist on disk
  for (const req of ['edge_cling_left.webm', 'edge_cling_left_open.png', 'edge_cling_left_blink.png']) {
    assert.equal(existsSync(join(ASSETS_DIR, req)), true, `missing dedicated left-edge asset: ${req}`);
  }

  // Probe all 40 WebMs via fast packet-level ffprobe (no frame decode)
  const coreSet = new Set(CORE_250MS_KEYINT_CLIPS.map((id) => `${id}.webm`));
  for (const file of webms) {
    const abs = join(ASSETS_DIR, file);
    const out = JSON.parse(
      execFileSync(
        'ffprobe',
        [
          '-v', 'error',
          '-select_streams', 'v:0',
          '-show_entries', 'stream=color_space:format=duration:packet=pts_time,flags',
          '-of', 'json',
          abs
        ],
        { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }
      )
    );
    const colorSpace = out?.streams?.[0]?.color_space || '';
    assert.equal(colorSpace, 'bt709', `${file} must be tagged color_space=bt709, got "${colorSpace}"`);

    const durSec = Number(out?.format?.duration) || 0;
    const kfPts = (out?.packets || [])
      .filter((p) => typeof p.flags === 'string' && p.flags.includes('K'))
      .map((p) => Number(p.pts_time))
      .filter(Number.isFinite)
      .sort((a, b) => a - b);

    assert.ok(kfPts.length >= 2, `${file} must have >= 2 keyframes, got ${kfPts.length}`);
    let maxGapMs = 0;
    for (let i = 1; i < kfPts.length; i++) {
      maxGapMs = Math.max(maxGapMs, (kfPts[i] - kfPts[i - 1]) * 1000);
    }
    if (durSec > 0) {
      maxGapMs = Math.max(maxGapMs, (durSec - kfPts[kfPts.length - 1]) * 1000);
    }
    const maxAllowedMs = coreSet.has(file) ? 300 : 550;
    assert.ok(
      maxGapMs <= maxAllowedMs,
      `${file} max keyframe gap ${maxGapMs.toFixed(1)}ms exceeds ${maxAllowedMs}ms cap`
    );
  }

  // Verify skin.json wiring & active pack fits completely in anim-player's 52MB Blob LRU cache
  const casualSkin = loadCasualSkinPack(join(PROJECT_ROOT, 'skins'));
  assert.equal(casualSkin.actions.edge_cling_left?.mode, 'video', 'edge_cling_left must be declared as video in skin.json');
  assert.equal(casualSkin.actions.edge_cling_left_open?.mode, 'image', 'edge_cling_left_open must be declared in skin.json');
  assert.equal(casualSkin.actions.edge_cling_left_blink?.mode, 'image', 'edge_cling_left_blink must be declared in skin.json');
  assert.deepEqual(
    casualSkin.actions.work_thinking?.holdLoop,
    [2.75, 4.75],
    'work_thinking must mount verified holdLoop [2.75, 4.75]'
  );

  const activeWebmPaths = new Set();
  for (const act of Object.values(casualSkin.actions || {})) {
    if (act?.videoUrl) {
      const realPath = casualSkin.staticRoutes.get(act.videoUrl);
      if (realPath) activeWebmPaths.add(realPath);
    }
  }
  let activeTotalBytes = 0;
  for (const p of activeWebmPaths) {
    activeTotalBytes += statSync(p).size;
  }
  assert.ok(
    activeTotalBytes <= 52 * 1024 * 1024,
    `active skin WebMs (${(activeTotalBytes / 1024 / 1024).toFixed(2)} MB) must fit within 52MB Blob LRU cache`
  );
});

// ============================================================================
// Wave 2: Render Engine, 3-Tier Compositor, Skin-Loader Metadata & Alpha Filter
// ============================================================================
test('Wave 2: skin-loader metadata passthrough, anim-player 3-tier blend/flipX/rate/loop/PNG-canvas & CSS/HTML filter fixes', async () => {
  // 2a. index.html exact 255/254 alpha slope & styles.css 1x1 filter-free canvas decoder
  const indexHtml = readFileSync(join(PROJECT_ROOT, 'src', 'renderer', 'index.html'), 'utf8');
  assert.match(indexHtml, /slope="1\.003937"\s+intercept="-0\.003937"/, 'index.html #ktn-alpha-fix must preserve 255/255 opaque pixels');
  const stylesCss = readFileSync(join(PROJECT_ROOT, 'src', 'renderer', 'styles.css'), 'utf8');
  const decoderRule = stylesCss.match(/video\.anim-layer\.is-canvas-decoder\s*\{[^}]*\}/);
  assert.ok(decoderRule, 'styles.css must define video.anim-layer.is-canvas-decoder');
  assert.match(decoderRule[0], /width:\s*1px\s*!important;/);
  assert.match(decoderRule[0], /height:\s*1px\s*!important;/);
  assert.match(decoderRule[0], /filter:\s*none\s*!important;/);
  assert.match(decoderRule[0], /opacity:\s*0\.001\s*!important;/);

  // 2b. skin-loader sanitizes & passes through new choreography metadata
  const tmpDir = mkdtempSync(join(tmpdir(), 'ktn-seamless-skin-'));
  try {
    const sdir = join(tmpDir, 'casual');
    const adir = join(sdir, 'assets');
    mkdirSync(adir, { recursive: true });
    writeFileSync(join(adir, 'shy_blush.webm'), Buffer.from([1, 2, 3, 4]));
    writeFileSync(
      join(sdir, 'skin.json'),
      JSON.stringify({
        id: 'casual',
        actions: {
          shy_blush: {
            video: 'shy_blush.webm',
            trimStartSec: 0.25,
            trimOutSec: 5.12,
            interactStartSec: 0.5,
            blendPolicy: 'kinetic',
            lockGaze: true,
            scale: 1.03,
            anchor: { cx: 480, bottomY: 505, offsetX: -1, offsetY: 2 },
            beats: [{ t: 1.95, fx: 'heart', count: 4, anchor: [0.5, 0.28], squash: 0.92, sfx: 'pat', durationMs: 600 }]
          }
        }
      })
    );
    const loaded = loadSkinPack(tmpDir, 'casual');
    const spec = loaded.actions.shy_blush;
    assert.equal(spec.trimStartSec, 0.25);
    assert.equal(spec.trimOutSec, 5.12);
    assert.equal(spec.interactStartSec, 0.5);
    assert.equal(spec.blendPolicy, 'kinetic');
    assert.equal(spec.lockGaze, true);
    assert.equal(spec.scale, 1.03);
    assert.deepEqual(spec.anchor, { cx: 480, bottomY: 505, offsetX: -1, offsetY: 2 });
    assert.equal(spec.beats.length, 1);
    assert.equal(spec.beats[0].fx, 'heart');
    assert.equal(spec.beats[0].durationMs, 600);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }

  // 2c. anim-player 3-tier blend, swapping rate preservation, idle 1.0x sync, loop:true double-buffer, preParkHotAction, videoGen guard & unified Canvas PNG
  function makeMockVideo(name, duration = 6.0) {
    const listeners = new Map();
    let _src = '';
    let _ct = 0;
    const pendingRvfc = [];
    const cls = new Set();
    const el = {
      name,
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
      style: { transition: '', opacity: '' },
      onended: null,
      classList: {
        add: (...a) => a.forEach((x) => cls.add(x)),
        remove: (...a) => a.forEach((x) => cls.delete(x)),
        contains: (x) => cls.has(x)
      },
      addEventListener(t, fn) {
        if (!listeners.has(t)) listeners.set(t, new Set());
        listeners.get(t).add(fn);
      },
      removeEventListener(t, fn) { listeners.get(t)?.delete(fn); },
      emit(t) { for (const fn of [...(listeners.get(t) || [])]) fn(); },
      get src() { return _src; },
      set src(v) { _src = v; },
      load() { queueMicrotask(() => el.emit('loadeddata')); },
      get currentTime() { return _ct; },
      set currentTime(v) { _ct = v; queueMicrotask(() => el.emit('seeked')); },
      play() { el.paused = false; el.ended = false; return Promise.resolve(); },
      pause() { el.paused = true; },
      requestVideoFrameCallback(cb) { pendingRvfc.push(cb); return pendingRvfc.length; },
      cancelVideoFrameCallback() {},
      flushRvfc(mt = _ct) {
        const batch = pendingRvfc.splice(0);
        for (const cb of batch) cb(performance.now(), { mediaTime: mt });
      }
    };
    return el;
  }

  const drawOps = [];
  const mockCanvas = {
    width: 960,
    height: 540,
    hidden: true,
    getContext: () => {
      const stack = [];
      return {
        _op: 'source-over',
        _a: 1,
        save() { stack.push({ op: this._op, a: this._a }); },
        restore() { const s = stack.pop(); if (s) { this._op = s.op; this._a = s.a; } },
        translate(x, y) { drawOps.push({ t: 'translate', x, y }); },
        scale(x, y) { drawOps.push({ t: 'scale', x, y }); },
        clearRect() {},
        set globalCompositeOperation(v) { this._op = v; },
        set globalAlpha(v) { this._a = v; },
        drawImage(src, ...args) { drawOps.push({ t: 'draw', src: src?.name || src?.src || 'img', op: this._op, a: this._a, args }); }
      };
    }
  };
  const dummy = { hidden: true, src: '', innerHTML: '', classList: { toggle() {}, remove() {} }, getContext: () => ({ clearRect() {}, drawImage() {} }) };
  const vA = makeMockVideo('vA', 6.0);
  const vB = makeMockVideo('vB', 6.0);
  const ended = [];
  let nextPred = { action: 'walk_left', startSec: 0 };

  const origImage = globalThis.Image;
  globalThis.Image = class MockImage {
    constructor() { this.naturalWidth = 512; this.naturalHeight = 512; this.complete = true; }
    set src(u) { this._src = u; queueMicrotask(() => this.onload?.()); }
    get src() { return this._src; }
    decode() { return Promise.resolve(); }
  };

  const player = createAnimPlayer({
    videoA: vA,
    videoB: vB,
    videoCanvas: mockCanvas,
    imageEl: { ...dummy },
    sheetCanvas: { ...dummy },
    proceduralEl: { ...dummy },
    predictNextAction: () => nextPred,
    onClipEnded: (id) => ended.push(id)
  });

  try {
    player.setSkin({
      id: 'seamless-test',
      groundLineRatio: 0.92,
      actions: {
        idle: { mode: 'video', videoUrl: 'file:///idle.webm', loop: false, durationMs: 6000 },
        walk_left: { mode: 'video', videoUrl: 'file:///walk_left.webm', loop: false, durationMs: 5209, trimOutSec: 4.8 },
        happy_pat: { mode: 'video', videoUrl: 'file:///happy_pat.webm', loop: false, durationMs: 6042, blendPolicy: 'kinetic' },
        sleep_loop: { mode: 'video', videoUrl: 'file:///sleep_loop.webm', loop: true, durationMs: 8042, trimStartSec: 0.2, trimOutSec: 6.88 },
        dangle: { mode: 'video', videoUrl: 'file:///dangle.webm', loop: false, startSec: 1.25, holdLoop: [4.0, 6.0], durationMs: 8042 },
        idle_blink: { mode: 'image', imageUrl: 'file:///idle_blink.png', loop: false, durationMs: 160 }
      }
    });
    await new Promise((r) => setTimeout(r, 15));

    // Reveal idle
    player.setAction('idle', { forceLoop: false, flipX: 1 });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(player.isNearTransition(), true);
    vB.flushRvfc(0.0);
    assert.equal(player.getPresentedMediaTime('idle'), 0.0);
    vB.currentTime = 2.0;
    assert.equal(player.isNearTransition(), false);

    // Pre-cue walk_left, trigger swap, update playbackRate mid-swap -> must NOT drop!
    vB.currentTime = 4.6;
    assert.equal(player.isNearTransition(), true);
    player.tickHoldLoop();
    await new Promise((r) => setTimeout(r, 10));
    vB.currentTime = 5.92;
    player.tickHoldLoop();
    assert.deepEqual(ended, ['idle']);

    player.setAction('walk_left', { forceLoop: false, blendMode: 'live', flipX: 1 });
    player.setPlaybackRate(1.26);
    assert.equal(vA.playbackRate, 1.26, 'swapping standby must receive setPlaybackRate immediately');

    drawOps.length = 0;
    vA.flushRvfc(0.042);
    assert.equal(vA.playbackRate, 1.26, 'swapped walk_left must keep 1.26x after commit');
    assert.equal(player.getPresentedMediaTime('walk_left'), 0.042);
    const liveLighter = drawOps.find((d) => d.t === 'draw' && d.op === 'lighter');
    assert.ok(liveLighter && liveLighter.a >= 0.37 && liveLighter.a <= 0.45, 'live micro-dissolve must start at wb >= 0.38');
    const liveOut = drawOps.find((d) => d.t === 'draw' && d.op === 'source-over');
    assert.equal(liveOut.src, 'vB', 'live micro-dissolve must draw live outgoing video, not frozen snapshot');
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(vB.paused, true, 'live outgoing video must auto-retire after <=33ms blend');

    // Cross-flipX must NOT flip outgoing before reveal AND must force 0ms cut (no lighter)
    player.setAction('happy_pat', { forceLoop: false, blendMode: 'live', flipX: -1 });
    player.setAction('happy_pat', { forceLoop: false, blendMode: 'live', flipX: -1 });
    assert.equal(player.getCanvasFlipX(), 1, 'duplicate setAction while loading must NOT prematurely flip outgoing frame');
    drawOps.length = 0;
    await new Promise((r) => setTimeout(r, 10));
    vB.flushRvfc(0.0);
    assert.equal(player.getCanvasFlipX(), -1);
    assert.equal(drawOps.some((d) => d.op === 'lighter'), false, 'cross-flipX must enforce 0ms cut');
    assert.ok(drawOps.some((d) => d.t === 'scale' && d.x === -1), 'canvas 2D matrix must apply flipX=-1');

    // Switching back to idle resets both video & internal getPlaybackRate() to 1.0
    player.setAction('idle', { forceLoop: false, blendMode: 'cut', flipX: 1 });
    await new Promise((r) => setTimeout(r, 10));
    vA.flushRvfc(0.0);
    assert.equal(vA.playbackRate, 1.0);
    assert.equal(player.getPlaybackRate(), 1.0, 'idle reset must sync internal getPlaybackRate() to 1.0');

    // Double-buffered loop:true rotation for sleep_loop
    vA.duration = 8.042;
    vB.duration = 8.042;
    player.setAction('sleep_loop', { forceLoop: true, flipX: 1 });
    await new Promise((r) => setTimeout(r, 10));
    vB.emit('seeked');
    await new Promise((r) => setTimeout(r, 10));
    vB.flushRvfc(0.2);
    assert.equal(vB.loop, true);
    vB.currentTime = 5.6;
    player.tickHoldLoop();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(vA.src, 'file:///sleep_loop.webm');
    assert.equal(vA.currentTime, 0.2);
    vB.currentTime = 6.78;
    player.tickHoldLoop();
    vA.flushRvfc(0.2);
    assert.equal(vA.loop, true, 'rotated loop slot must stay looping');
    assert.equal(vB.paused, true, 'previous loop slot retired cleanly');

    // Unified single-canvas PNG (dy = 86.03px for groundLineRatio 0.92) + videoGen guard + preParkHotAction
    vB.readyState = 0;
    vB.src = '';
    player.setAction('dangle', { startSec: 1.25 });
    drawOps.length = 0;
    player.setAction('idle_blink', { forceLoop: false });
    vB.readyState = 4;
    vB.emit('loadeddata');
    vB.flushRvfc(1.25);
    assert.equal(player.getDisplayedAction(), 'idle_blink', 'showImage videoGen bump must cancel stale video reveal');
    assert.equal(mockCanvas.hidden, false, 'pre-decoded PNG must draw directly onto unified videoCanvas');
    const pngDraw = drawOps.find((d) => d.t === 'draw');
    assert.ok(pngDraw && Math.abs(pngDraw.args[1] - 86.0339) < 0.2, `1:1 PNG dy must align to ~86.03px, got ${pngDraw?.args?.[1]}`);
    assert.equal(player.preParkHotAction('dangle', 1.25), true, 'preParkHotAction must park hot interrupt clip');
  } finally {
    player.destroy();
    if (origImage === undefined) delete globalThis.Image;
    else globalThis.Image = origImage;
  }
});

// ============================================================================
// Wave 3: State Machine, Physics, Scheduler, Particles & App.mjs Wiring
// ============================================================================
test('Wave 3: airborne dangle + deferred bounce_dizzy, edgeExitSide pivot lock, continuous squash, sleep cancel, combo absorb, long-voice relay, anti-metronome & beat wiring', () => {
  // 3a. State machine: thrown apex lock + deferred airborne impact -> flushed on landing
  let now = 20_000;
  const sm = createStateMachine({ clock: () => now, random: () => 0.1 });
  assert.equal(sm.resolve({ thrown: true, flightSpeed: 80 }).action, 'dangle', 'parabolic apex must keep dangle locked');
  const deferredHit = sm.onImpact(1500, ['bounce_dizzy'], { airborne: true, enabled: true });
  assert.equal(deferredHit?.deferred, true, 'airborne impact must defer bounce_dizzy until touchdown');
  assert.equal(sm.resolve({ thrown: true, flightSpeed: 100 }).action, 'dangle', 'must stay in dangle while still airborne');
  const landed = sm.resolve({ thrown: false, flightSpeed: 0 });
  assert.equal(landed.action, 'bounce_dizzy', 'touchdown must flush pending bounce_dizzy');
  assert.equal(landed.flushedImpact?.action, 'bounce_dizzy');
  sm.onClipEnded('bounce_dizzy');

  // 3b. Sleep cancel progress awareness (<2200ms -> idle, >=2200ms -> sleep_wake)
  sm.startSleep();
  const earlyCancel = sm.onTap(['happy_pat'], { sleepStartElapsedMs: 1200 });
  assert.equal(earlyCancel.kind, 'sleep_cancel');
  assert.equal(earlyCancel.action, 'idle');

  sm.startSleep();
  const lateCancel = sm.onTap(['happy_pat'], { sleepStartElapsedMs: 2600 });
  assert.equal(lateCancel.kind, 'sleep_wake');
  assert.equal(lateCancel.action, 'sleep_wake');
  sm.onClipEnded('sleep_wake');

  // 3c. Rapid same-tier combo absorption (1400ms window preserves oneShotToken) + 4th-tap pout escalation
  now += 5000;
  const tap1 = sm.onTap(['happy_pat', 'idle_wave', 'shy_blush'], { zone: 'head' });
  now += 250;
  const tap2 = sm.onTap(['happy_pat', 'idle_wave', 'shy_blush'], { zone: 'head' });
  assert.equal(tap2.absorbed, true, 'rapid same-tier tap within 1400ms must absorb without restarting video');
  assert.equal(tap2.oneShotToken, tap1.oneShotToken, 'absorbed combo tap must preserve oneShotToken');
  now += 250;
  sm.onTap(['happy_pat', 'idle_wave', 'shy_blush'], { zone: 'head' });
  now += 250;
  const tap4 = sm.onTap(['happy_pat', 'idle_wave', 'shy_blush'], { zone: 'head' });
  assert.equal(tap4.kind, 'pout', '4th rapid tap must still escalate cleanly to pout');
  assert.ok(tap4.oneShotToken > tap1.oneShotToken);
  sm.onClipEnded('pout');

  // 3d. Long voice relay (>2800ms remaining relays seamlessly into whisper_1/whisper_2)
  // Clear prior wake-up voice suppression via a silent tick first (matches real runtime silence between utterances)
  sm.resolve({ speaking: false });
  const relayActions = { idle: { mode: 'video' }, whisper_1: { mode: 'video' }, whisper_2: { mode: 'video' } };
  const spk = sm.resolve({ speaking: true, speakingStyle: 'warm', actions: relayActions });
  assert.ok(spk.action === 'whisper_1' || spk.action === 'whisper_2' || spk.action === 'idle_wave');
  sm.onClipEnded(spk.action, { remainingVoiceMs: 4200, allowVoiceRelay: true, actions: relayActions });
  const relayed = sm.resolve({ speaking: true, speakingStyle: 'warm', actions: relayActions });
  assert.ok(relayed.action === 'whisper_1' || relayed.action === 'whisper_2', `expected long-voice relay into whisper_1/2, got ${relayed.action}`);

  // 3e. Physics: edgeExitSide pivot lock, continuous triggerSquash, deferred drop settle & subX
  const phys = createPlushPhysics({
    x: 1050,
    y: 480,
    size: 220,
    workArea: { x: 0, y: 0, width: 1280, height: 720 }
  });
  phys.enterEdgePeek('right');
  phys.setEdgePeekHover(true);
  for (let i = 0; i < 20; i++) phys.step(0.016);
  assert.ok(Math.abs(phys.getState().tiltDeg) > 10, 'edge hover must lean outward');
  phys.exitEdgePeek({ pullToDesktop: true });
  const midExit = phys.step(0.05);
  assert.equal(midExit.edgePeekSide, null);
  assert.equal(midExit.edgeExitSide, 'right', 'edgeExitSide must stay locked while tilted during exit hop');
  for (let i = 0; i < 35; i++) phys.step(0.016);
  assert.equal(phys.getState().edgeExitSide, null, 'edgeExitSide must clear once exit finishes and upright');

  // Continuous triggerSquash never snaps back to 1.0 mid-compression
  phys.triggerSquash(0.80, 220);
  let compressedY = 1.0;
  for (let i = 0; i < 5; i++) compressedY = phys.step(0.016).scaleY;
  assert.ok(compressedY < 0.90, `expected mid-squash compression < 0.90, got ${compressedY}`);
  phys.triggerSquash(0.82, 200);
  const nextY = phys.step(0.008).scaleY;
  assert.ok(Math.abs(nextY - compressedY) < 0.06, `re-triggered squash must continue smoothly from ${compressedY}, got ${nextY}`);

  // Deferred drop settle + subX exposure
  phys.beginDrag(600, 300, 1000);
  phys.updateDrag(620, 300, 1050);
  phys.endDrag(1100, { deferDropSettle: true });
  assert.equal(phys.step(0.05).hopY, 0, 'deferDropSettle must hold hopY at 0 until touchdown');
  phys.triggerDropSettle();
  assert.ok(phys.step(0.05).hopY > 0.5, 'triggerDropSettle must start plush downward cushion');
  phys.setPosition(300.42, 480);
  assert.ok(Math.abs(phys.getState().subX - 0.42) < 0.001, 'getState().subX must expose sub-pixel remainder');

  // 3f. Animation scheduler: consecutive idle anti-metronome guard (count=2 shrinks idle to 25%, count>=3 forces non-idle, idle=100 exempt)
  const casualSkin = loadCasualSkinPack(join(PROJECT_ROOT, 'skins'));
  const baseIdle = rollNextWeightedAnimation(casualSkin.pools, {
    weights: { idle: 72, turn: 8, move: 20 },
    consecutiveIdleCount: 0,
    random: () => 0.25
  });
  assert.equal(baseIdle.kind, 'idle', 'baseline roll=25 < 72 stays idle');
  const antiMetro2 = rollNextWeightedAnimation(casualSkin.pools, {
    weights: { idle: 72, turn: 8, move: 20 },
    consecutiveIdleCount: 2,
    random: () => 0.25
  });
  assert.notEqual(antiMetro2.kind, 'idle', 'after 2 consecutive idles, idleW drops to 25% (~18) so roll=25 breaks metronome');
  const antiMetro3 = rollNextWeightedAnimation(casualSkin.pools, {
    weights: { idle: 72, turn: 8, move: 20 },
    consecutiveIdleCount: 3,
    random: () => 0.01
  });
  assert.notEqual(antiMetro3.kind, 'idle', 'after 3 consecutive idles, idleW drops to 0 so even roll=1 breaks metronome');
  const quietLocked = rollNextWeightedAnimation(casualSkin.pools, {
    weights: { idle: 100, turn: 0, move: 0 },
    consecutiveIdleCount: 5,
    random: () => 0.01
  });
  assert.equal(quietLocked.kind, 'idle', 'quiet/focus weight idle=100 must remain exempted');

  // 3g. Particles: prop_pop, brake_dust, sweat & long-lived dizzy_star(durationMs: 3200)
  const fakeCtx = {
    save() {},
    restore() {},
    setTransform() {},
    clearRect() {},
    translate() {},
    rotate() {},
    scale() {},
    beginPath() {},
    closePath() {},
    moveTo() {},
    lineTo() {},
    arc() {},
    ellipse() {},
    quadraticCurveTo() {},
    bezierCurveTo() {},
    fill() {},
    stroke() {},
    fillText() {},
    set fillStyle(_) {},
    set strokeStyle(_) {},
    set globalAlpha(_) {},
    set lineWidth(_) {},
    set font(_) {},
    set textAlign(_) {},
    set textBaseline(_) {}
  };
  const ps = createParticleSystem({ width: 400, height: 400, style: {}, getContext: () => fakeCtx });
  ps.spawn('prop_pop', 200, 200, 3);
  ps.spawn('brake_dust', 200, 320, 3, { dir: 1 });
  ps.spawn('sweat', 220, 150, 2);
  ps.spawn('dizzy_star', 200, 140, 4, { durationMs: 3200 });
  assert.ok(ps.getActiveCount() >= 10, 'new particle presets must spawn cleanly');
  for (let i = 0; i < 45; i++) ps.stepAndRender(0.05); // 2.25s elapsed
  assert.equal(ps.getActiveCount(), 4, 'dizzy_star with durationMs: 3200 must stay alive past 2.25s while short presets finish');

  // 3h. app.mjs wiring invariants (NON_VOICE_SYNC_ACTIONS, IDLE_THROTTLE_MS=30, mapDangleReleaseSec, thinking-start/end, stepActionBeats, work_thinking holdLoop)
  const appSrc = readFileSync(join(PROJECT_ROOT, 'src', 'renderer', 'app.mjs'), 'utf8');
  assert.match(appSrc, /const IDLE_THROTTLE_MS\s*=\s*30;/, 'IDLE_THROTTLE_MS must be 30ms (30fps)');
  assert.match(appSrc, /NON_VOICE_SYNC_ACTIONS\s*=\s*new Set\(\[[\s\S]*?'sleep_start'[\s\S]*?'sleep_wake'[\s\S]*?'bounce_dizzy'/, 'sleep_start, sleep_wake & bounce_dizzy must be excluded from voice speed sync');
  assert.match(appSrc, /function mapDangleReleaseSec\(/, 'app.mjs must define height-matched mapDangleReleaseSec');
  assert.match(appSrc, /case 'thinking-start':/, 'app.mjs must handle thinking-start IPC command');
  assert.match(appSrc, /case 'thinking-end':/, 'app.mjs must handle thinking-end IPC command');
  assert.match(appSrc, /function stepActionBeats\(/, 'app.mjs must implement timeline beat scheduler');
  assert.match(appSrc, /!actor\.animPlayer\.isNearTransition\?\.\(\)/, 'isCalmIdle must exempt near-transition frames');
  assert.match(appSrc, /targetSpec\?\.holdLoop\s*\|\|\s*null/, 'setAction must forward holdLoop for work_thinking');
  assert.match(appSrc, /preParkHotAction\?\.\('dangle'/, 'app.mjs must pre-park hot dangle slot');
  assert.match(appSrc, /actor\.resolveVisualFlipX\(/, 'frame() must invoke actor.resolveVisualFlipX (avoid ReferenceError outside createPetActor)');
});

test('Wave 4: idle stayLoop [1.292, 5.167] loops continuously without keyframe flash while still exiting cleanly to other actions', async () => {
  const casualSkin = loadCasualSkinPack(join(PROJECT_ROOT, 'skins'));
  const idleSpec = casualSkin.actions.idle;
  assert.deepEqual(idleSpec.stayLoop, [1.292, 5.167], 'casual idle must configure verified continuous stayLoop [1.292, 5.167]');
  assert.equal(idleSpec.trimStartSec, 0.083, 'casual idle must skip f0..f1 bright-eye static PNG flash on entry');
  assert.equal(idleSpec.trimOutSec, 5.83, 'casual idle exit must hand off before f141..f143 bright-eye static PNG flash');
  assert.equal(idleSpec.blendPolicy, 'live', 'action -> idle return must allow <=33ms live micro-dissolve (idle -> idle still cuts)');

  function makeMockVid(name, duration = 6.0) {
    const listeners = new Map();
    let _src = '';
    let _ct = 0;
    const pendingRvfc = [];
    const cls = new Set();
    const el = {
      name,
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
      style: { transition: '', opacity: '' },
      onended: null,
      classList: {
        add: (...a) => a.forEach((x) => cls.add(x)),
        remove: (...a) => a.forEach((x) => cls.delete(x)),
        contains: (x) => cls.has(x)
      },
      addEventListener(t, fn) {
        if (!listeners.has(t)) listeners.set(t, new Set());
        listeners.get(t).add(fn);
      },
      removeEventListener(t, fn) { listeners.get(t)?.delete(fn); },
      emit(t) { for (const fn of [...(listeners.get(t) || [])]) fn(); },
      get src() { return _src; },
      set src(v) { _src = v; },
      load() { queueMicrotask(() => el.emit('loadeddata')); },
      get currentTime() { return _ct; },
      set currentTime(v) { _ct = v; queueMicrotask(() => el.emit('seeked')); },
      play() { el.paused = false; el.ended = false; return Promise.resolve(); },
      pause() { el.paused = true; },
      requestVideoFrameCallback(cb) { pendingRvfc.push(cb); return pendingRvfc.length; },
      cancelVideoFrameCallback() {},
      flushRvfc(mt = _ct) {
        const batch = pendingRvfc.splice(0);
        for (const cb of batch) cb(performance.now(), { mediaTime: mt });
      }
    };
    return el;
  }

  const drawOps = [];
  const mockCanvas = {
    width: 960,
    height: 540,
    hidden: true,
    getContext: () => ({
      _op: 'source-over',
      _a: 1,
      save() {},
      restore() {},
      translate() {},
      scale() {},
      clearRect() {},
      set globalCompositeOperation(v) { this._op = v; },
      set globalAlpha(v) { this._a = v; },
      drawImage(src) { drawOps.push({ src: src?.name, op: this._op, a: this._a }); }
    })
  };
  const dummy = { hidden: true, src: '', innerHTML: '', classList: { toggle() {}, remove() {} }, getContext: () => ({ clearRect() {}, drawImage() {} }) };
  const vA = makeMockVid('vA', 6.0);
  const vB = makeMockVid('vB', 6.0);
  let predNext = { action: 'idle', startSec: 0 };
  const endEvents = [];

  const player = createAnimPlayer({
    videoA: vA,
    videoB: vB,
    videoCanvas: mockCanvas,
    imageEl: { ...dummy },
    sheetCanvas: { ...dummy },
    proceduralEl: { ...dummy },
    predictNextAction: () => predNext,
    onClipEnded: (id, meta) => {
      endEvents.push({ id, meta });
      if (id === 'idle' && predNext.action === 'idle') {
        player.setAction('idle', {
          forceRestart: true,
          forceLoop: false,
          startSec: meta?.stayLoop ? meta.nextStartSec : undefined,
          instantReveal: true,
          blendMode: 'cut',
          flipX: 1
        });
      }
    }
  });

  try {
    player.setSkin({
      id: 'stay-loop-test',
      actions: {
        idle: {
          mode: 'video',
          videoUrl: 'file:///idle.webm',
          loop: false,
          durationMs: 6000,
          trimStartSec: 0.083,
          trimOutSec: 5.83,
          stayLoop: [1.333, 5.167],
          blendPolicy: 'live'
        },
        walk: {
          mode: 'video',
          videoUrl: 'file:///walk.webm',
          loop: false,
          durationMs: 5209,
          blendPolicy: 'cut'
        }
      }
    });

    // Boot idle -> starts cleanly at trimStartSec (0.083s), skipping bright-eye f0..f1
    player.setAction('idle', { forceLoop: false, flipX: 1 });
    await new Promise((r) => setTimeout(r, 15));
    vB.flushRvfc(0.083);
    assert.ok(Math.abs(vB.currentTime - 0.083) < 0.01, 'initial idle must enter at trimStartSec=0.083');

    // Entering stayLoop pre-cue window (3.7s) while next === 'idle' pre-cues vA to 1.333s (f32)
    vB.currentTime = 3.8;
    player.tickHoldLoop();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(vA.src, 'file:///idle.webm');
    assert.ok(Math.abs(vA.currentTime - 1.333) < 0.01, `stayLoop must pre-cue standby to 1.333s, got ${vA.currentTime}`);

    // Approaching 5.167s activates 60Hz isNearTransition() window & wraps seamlessly at 5.125s with 0ms cut
    vB.currentTime = 4.7;
    assert.equal(player.isNearTransition(), true, 'isNearTransition must engage near stayLoop end');
    drawOps.length = 0;
    vB.currentTime = 5.13;
    player.tickHoldLoop();
    assert.equal(endEvents.length, 1);
    assert.equal(endEvents[0].meta?.stayLoop, true);
    assert.equal(endEvents[0].meta?.nextStartSec, 1.333);
    vA.flushRvfc(1.333);
    assert.equal(drawOps.some((d) => d.op === 'lighter'), false, 'idle -> idle stayLoop swap must use 0ms cut (zero ghosting)');
    assert.equal(vB.paused, true, 'outgoing idle slot must retire immediately');
    assert.ok(Math.abs(player.getPresentedMediaTime('idle') - 1.333) < 0.01);

    // Branch B: when next rolls 'walk', idle must NOT wrap at 5.13s; it plays through upright outro to trimOutSec (5.83s)
    predNext = { action: 'walk', startSec: 0 };
    vA.currentTime = 3.8;
    player.tickHoldLoop();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(vB.src, 'file:///walk.webm', 'exiting idle must pre-cue next non-idle action');
    vA.currentTime = 5.14;
    player.tickHoldLoop();
    assert.equal(endEvents.length, 1, 'exiting idle must NOT stayLoop-wrap at 5.14s');
    vA.currentTime = 5.74;
    player.tickHoldLoop();
    assert.equal(endEvents.length, 2, 'exiting idle must fire normal EOF handoff at trimOutSec - EOF_LEAD_SEC');
    assert.equal(endEvents[1].meta, undefined);
  } finally {
    player.destroy();
  }
});

test('Wave 5: tight edge-peek proximity halo, instant pre-parked wave@1.0s & ghost-free 44ms motion blend', async () => {
  // 5a. Tight proximity enter halo & tilted-head exit hysteresis (both edges + DPI scaling)
  assert.ok(EDGE_PROXIMITY_ENTER_PAD_X <= 20, `enter padX must stay tight (<=20px), got ${EDGE_PROXIMITY_ENTER_PAD_X}`);
  assert.ok(EDGE_PROXIMITY_ENTER_PAD_Y <= 16, `enter padY must stay tight (<=16px), got ${EDGE_PROXIMITY_ENTER_PAD_Y}`);
  assert.ok(EDGE_PROXIMITY_EXIT_PAD_X >= 64 && EDGE_PROXIMITY_EXIT_PAD_X <= 96);
  assert.ok(EDGE_PROXIMITY_EXIT_PAD_Y >= 32 && EDGE_PROXIMITY_EXIT_PAD_Y <= 60);

  const area = { x: 0, y: 0, width: 1920, height: 1040 };
  const sz = 220;
  const margins = { l: 198, r: 198, t: 320, b: 150 };
  const rightPeekX = area.width - Math.round(sz * EDGE_PEEK_DEFAULT_EXPOSURE); // 1819
  const rightPeekY = 400;
  const rightHit = computePetHitRect({ margins, size: sz, posture: 'edge_peek', edgePeekSide: 'right', x: rightPeekX, area });
  const rightBounds = { x: rightPeekX - margins.l, y: rightPeekY - margins.t, width: sz + margins.l + margins.r, height: sz + margins.t + margins.b };
  const rightBodyLeft = rightBounds.x + rightHit.x; // ~1858.6
  const rightBodyTop = rightBounds.y + rightHit.y;  // ~430.8
  const rightBodyMidY = rightBodyTop + rightHit.height / 2;

  // Far desktop cursor (45px / 110px away from peeking body) must NOT summon Kotone
  assert.equal(
    isCursorInEdgeProximityHalo({ cursor: { x: rightBodyLeft - 110, y: rightBodyMidY }, bounds: rightBounds, hitRect: rightHit, scale: 1, wasNear: false }),
    false,
    'cursor 110px away must NOT summon edge-peeking Kotone'
  );
  assert.equal(
    isCursorInEdgeProximityHalo({ cursor: { x: rightBodyLeft - 45, y: rightBodyMidY }, bounds: rightBounds, hitRect: rightHit, scale: 1, wasNear: false }),
    false,
    'cursor 45px away must NOT summon edge-peeking Kotone'
  );
  assert.equal(
    isCursorInEdgeProximityHalo({ cursor: { x: rightBodyLeft + 10, y: rightBodyTop - 35 }, bounds: rightBounds, hitRect: rightHit, scale: 1, wasNear: false }),
    false,
    'cursor 35px above peeking head must NOT summon Kotone'
  );
  // Approaching right beside her peeking silhouette (10px outside r0) MUST summon cleanly
  assert.equal(
    isCursorInEdgeProximityHalo({ cursor: { x: rightBodyLeft - 10, y: rightBodyMidY }, bounds: rightBounds, hitRect: rightHit, scale: 1, wasNear: false }),
    true,
    'cursor right beside peeking body (10px) must summon Kotone'
  );

  // Once leaned out (74% exposure + 22-deg tilt), exit hysteresis keeps her out while hovering her tilted head (~55px past r0)
  const rightHoverX = area.width - Math.round(sz * EDGE_PEEK_HOVER_EXPOSURE);
  const rightHoverHit = computePetHitRect({ margins, size: sz, posture: 'edge_peek', edgePeekSide: 'right', x: rightHoverX, area });
  const rightHoverBounds = { x: rightHoverX - margins.l, y: rightPeekY - margins.t, width: rightBounds.width, height: rightBounds.height };
  const hoverBodyLeft = rightHoverBounds.x + rightHoverHit.x;
  assert.equal(
    isCursorInEdgeProximityHalo({ cursor: { x: hoverBodyLeft - 55, y: rightBodyMidY }, bounds: rightHoverBounds, hitRect: rightHoverHit, scale: 1, wasNear: true }),
    true,
    'hovering leaned-out tilted head must stay inside exit hysteresis'
  );
  assert.equal(
    isCursorInEdgeProximityHalo({ cursor: { x: hoverBodyLeft - 110, y: rightBodyMidY }, bounds: rightHoverBounds, hitRect: rightHoverHit, scale: 1, wasNear: true }),
    false,
    'moving clearly away (110px past leaned-out body) must cleanly retract Kotone'
  );

  // DPI scale = 1.25 preserves proportional enter/exit bounds
  assert.equal(
    isCursorInEdgeProximityHalo({
      cursor: { x: rightBounds.x + rightHit.x * 1.25 - 40 * 1.25, y: rightBounds.y + (rightHit.y + 80) * 1.25 },
      bounds: rightBounds,
      hitRect: rightHit,
      scale: 1.25,
      wasNear: false
    }),
    false,
    '40 CSS px away at 125% DPI must NOT summon Kotone'
  );

  // 5b. casual skin.json metadata for instant wave@1.0s and live retract blends
  const casualSkin = loadSkinPack(join(PROJECT_ROOT, 'skins'), 'casual');
  assert.equal(casualSkin.actions.idle_wave?.interactStartSec, 1.0, 'idle_wave interactStartSec must skip frozen intro to keyframe f24 (1.0s)');
  assert.equal(casualSkin.actions.edge_cling_open?.blendPolicy, 'live', 'edge_cling_open must allow live blend on video -> cling retract');
  assert.equal(casualSkin.actions.edge_cling_left_open?.blendPolicy, 'live', 'edge_cling_left_open must allow live blend on video -> cling retract');
  assert.equal(casualSkin.actions.edge_cling_blink?.blendPolicy, 'cut', 'edge_cling_blink must keep crisp 0ms eyelid cut');
  assert.equal(casualSkin.actions.edge_cling_left_blink?.blendPolicy, 'cut', 'edge_cling_left_blink must keep crisp 0ms eyelid cut');

  // 5c. State machine re-waves reliably after retracting (short 250ms debounce instead of 1500ms lockout)
  let clockMs = 10_000;
  const sm = createStateMachine({ skin: casualSkin, clock: () => clockMs, random: () => 0.5 });
  assert.equal(sm.resolve({ edgePeekSide: 'right', edgePeekHover: false, walking: false, thrown: false, facing: -1 }).action, 'edge_cling_open');
  assert.equal(sm.resolve({ edgePeekSide: 'right', edgePeekHover: true, walking: false, thrown: false, facing: -1 }).action, 'idle_wave');
  sm.resolve({ edgePeekSide: 'right', edgePeekHover: false, walking: false, thrown: false, facing: -1 });
  clockMs += 350;
  const reGreet = sm.resolve({ edgePeekSide: 'right', edgePeekHover: true, walking: false, thrown: false, facing: -1 });
  assert.equal(reGreet.action, 'idle_wave', 're-summoning after full retract (>250ms) must immediately wave again');
  assert.equal(reGreet.edgePeekGreeting, true);

  // 5d. anim-player supports blendDurationMs motion-coupled live blend + warm hotCue slot reuse after showImage
  function makeMockVid(name, duration = 6.0) {
    const listeners = new Map();
    let _src = '';
    let _ct = 0;
    const pendingRvfc = [];
    return {
      name,
      hidden: true,
      muted: true,
      loop: false,
      paused: true,
      ended: false,
      readyState: 4,
      videoWidth: 960,
      videoHeight: 540,
      duration,
      style: { transition: '', opacity: '' },
      classList: { add() {}, remove() {}, contains: () => false },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(fn);
      },
      removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
      emit(type) { for (const fn of [...(listeners.get(type) || [])]) fn(); },
      get src() { return _src; },
      set src(v) { _src = v; },
      load() { queueMicrotask(() => this.emit('loadeddata')); },
      get currentTime() { return _ct; },
      set currentTime(v) { _ct = v; queueMicrotask(() => this.emit('seeked')); },
      play() { this.paused = false; this.ended = false; return Promise.resolve(); },
      pause() { this.paused = true; },
      requestVideoFrameCallback(cb) { pendingRvfc.push(cb); return pendingRvfc.length; },
      cancelVideoFrameCallback() {},
      flushRvfc(mediaTime = _ct) {
        const list = pendingRvfc.splice(0, pendingRvfc.length);
        for (const cb of list) {
          cb(performance.now(), { mediaTime });
        }
      }
    };
  }

  const drawOps = [];
  const mockCanvas = {
    width: 960,
    height: 540,
    hidden: true,
    getContext: () => ({
      _op: 'source-over',
      _a: 1,
      save() {},
      restore() {},
      translate() {},
      scale() {},
      clearRect() {},
      set globalCompositeOperation(v) { this._op = v; },
      set globalAlpha(v) { this._a = v; },
      drawImage(src) { drawOps.push({ src: src?.name || src?.src || 'img', op: this._op, a: this._a }); }
    })
  };
  const dummy = { hidden: true, src: '', innerHTML: '', classList: { toggle() {}, remove() {} }, getContext: () => ({ clearRect() {}, drawImage() {} }) };
  const vA = makeMockVid('vA', 6.0);
  const vB = makeMockVid('vB', 6.0);
  const origImage = globalThis.Image;
  const origCreateImageBitmap = globalThis.createImageBitmap;
  globalThis.Image = class FakeImage {
    set src(u) {
      this._src = u;
      this.naturalWidth = 960;
      this.naturalHeight = 540;
      queueMicrotask(() => this.onload?.());
    }
    get src() { return this._src; }
  };
  globalThis.createImageBitmap = undefined;

  const player = createAnimPlayer({
    videoA: vA,
    videoB: vB,
    videoCanvas: mockCanvas,
    imageEl: { ...dummy },
    sheetCanvas: { ...dummy },
    proceduralEl: { ...dummy }
  });

  try {
    player.setSkin({
      id: 'edge-peek-wave-test',
      actions: {
        edge_cling_open: { mode: 'image', imageUrl: 'file:///edge_cling_open.png', loop: true, aspect: '16:9', blendPolicy: 'live' },
        idle_wave: { mode: 'video', videoUrl: 'file:///idle_wave.webm', loop: false, durationMs: 6042, interactStartSec: 1.0, blendPolicy: 'kinetic' }
      }
    });
    await new Promise((r) => setTimeout(r, 15));

    player.setAction('edge_cling_open', { forceLoop: true, blendMode: 'cut', flipX: 1 });
    assert.equal(player.preParkHotAction('idle_wave', 1.0), true, 'must pre-park idle_wave@1.0s while clinging');
    await new Promise((r) => setTimeout(r, 15));
    assert.ok(Math.abs(vB.currentTime - 1.0) < 0.01, 'hotCue must seek standby to 1.0s');

    // Summon -> live-to-live image-to-video motion blend (overrides idle_wave kinetic policy!)
    drawOps.length = 0;
    player.setAction('idle_wave', { forceLoop: false, startSec: 1.0, blendMode: 'live', blendDurationMs: 44, flipX: 1 });
    vB.flushRvfc(1.0);
    assert.equal(drawOps.some((d) => d.op === 'lighter'), true, 'edge_cling_open -> idle_wave must run live-to-live canvas blend');
    const incomingOp = drawOps.find((d) => d.op === 'lighter');
    assert.ok(incomingOp.a >= 0.30 && incomingOp.a <= 0.45, `motion blend initial weight should start smoothly (~0.32), got ${incomingOp.a}`);

    // Wait for 44ms blend to complete, then retract back to edge_cling_open with live blend
    await new Promise((r) => setTimeout(r, 65));
    drawOps.length = 0;
    player.setAction('edge_cling_open', { forceLoop: true, blendMode: 'live', blendDurationMs: 44, flipX: 1 });
    assert.equal(drawOps.some((d) => d.op === 'lighter'), true, 'idle_wave -> edge_cling_open retract must run live video-to-image blend');

    // After retract blend retires outgoing video, preParkHotAction('idle_wave', 1.0) succeeds cleanly again
    await new Promise((r) => setTimeout(r, 70));
    assert.equal(player.preParkHotAction('idle_wave', 1.0), true, 'must re-park idle_wave@1.0s after retract finishes');
  } finally {
    player.destroy();
    globalThis.Image = origImage;
    globalThis.createImageBitmap = origCreateImageBitmap;
  }

  // 5e. app.mjs & window-manager.mjs wiring contracts
  const appSrc = readFileSync(join(PROJECT_ROOT, 'src', 'renderer', 'app.mjs'), 'utf8');
  const wmSrc = readFileSync(join(PROJECT_ROOT, 'src', 'main', 'window-manager.mjs'), 'utf8');
  assert.match(wmSrc, /isCursorInEdgeProximityHalo\(/, 'window-manager must delegate edge proximity check to isCursorInEdgeProximityHalo');
  assert.match(appSrc, /EDGE_PEEK_MOTION_BLEND_MS\s*=\s*44/, 'app.mjs must define 44ms ghost-free edge-peek motion blend');
  assert.match(appSrc, /resolved\.edgePeekGreeting/, 'app.mjs must apply interactStartSec on resolved.edgePeekGreeting');
  assert.match(appSrc, /preParkHotAction\?\.\('idle_wave'/, 'app.mjs must pre-park idle_wave in hotCue while edge-peeking');
});

test('Wave 6: realistic plush ground bounce physics, on-contact squash & zero-teleport non-dizzy throw landing outro', () => {
  // 6a. Coulomb floor-bounce grip sheds horizontal velocity on genuine impacts while keeping gentle slides smooth
  assert.ok(GROUND_BOUNCE_STOP_VY >= 280, `GROUND_BOUNCE_STOP_VY must prevent 1-4px micro-hops, got ${GROUND_BOUNCE_STOP_VY}`);
  assert.ok(MIN_FLOOR_REBOUND_VY >= 120, `MIN_FLOOR_REBOUND_VY must enforce visible bounces, got ${MIN_FLOOR_REBOUND_VY}`);

  const slamContact = resolveContact(750, 1100, 'floor', 0.42, 2.5, 1 / 240);
  assert.ok(slamContact.vy < -350, `heavy floor hit must still rebound cleanly, got vy=${slamContact.vy}`);
  assert.ok(slamContact.vx < 550 && slamContact.vx > 260, `floor impact must shed realistic horizontal speed without dead-stopping, got vx=${slamContact.vx}`);

  const microHop = resolveContact(250, 220, 'floor', 0.42, 2.5, 1 / 60);
  assert.equal(microHop.vy, 0, 'weak floor tap (< GROUND_BOUNCE_STOP_VY) must absorb cleanly with zero micro-jitter');

  // 6b. Medium throw trajectory: realistic 1-2 bounces, instant on-contact squash (<= 40ms!), short skid (< 0.7s) & upright settle
  const phys = createPlushPhysics({ x: 600, y: 400, size: 220, workArea: { x: 0, y: 0, width: 1920, height: 1040 } });
  phys.launch(750, -500, { uncapped: true });
  let floorBounces = 0;
  let firstBounceScaleY = 1;
  let firstBounceNextScaleY = 1;
  let sawSliding = false;
  let skidFrames = 0;
  let settledFrame = -1;
  let prevWasFirstBounce = false;
  let lastSt = null;
  for (let f = 1; f <= 240; f++) {
    const st = phys.step(1 / 60);
    lastSt = st;
    if (prevWasFirstBounce) {
      firstBounceNextScaleY = st.scaleY;
      prevWasFirstBounce = false;
    }
    if (st.events.floorBounce) {
      floorBounces += 1;
      if (floorBounces === 1) {
        firstBounceScaleY = st.scaleY;
        prevWasFirstBounce = true;
      }
    }
    if (st.slidingOnGround) {
      sawSliding = true;
      skidFrames += 1;
    }
    if (st.mode === 'idle') {
      settledFrame = f;
      break;
    }
  }
  assert.ok(settledFrame > 0 && settledFrame < 170, `medium throw should settle crisply (<2.8s), got frame=${settledFrame}`);
  assert.ok(floorBounces >= 1 && floorBounces <= 3, `expected 1-3 realistic plush bounces (no zombie jitter), got ${floorBounces}`);
  assert.ok(Math.min(firstBounceScaleY, firstBounceNextScaleY) < 0.85, `impact squash must compress ON contact (<=32ms), got (${firstBounceScaleY}, ${firstBounceNextScaleY})`);
  assert.equal(sawSliding, true, 'medium throw should expose slidingOnGround for final skid foot-plant');
  assert.ok(skidFrames / 60 < 0.75, `ground skid must be crisp (<0.75s, not 1.4s ice skating), got ${(skidFrames / 60).toFixed(2)}s`);
  assert.ok(Math.abs(lastSt.tiltDeg) < 2, `settled pet must stand upright, got tilt=${lastSt.tiltDeg}`);

  // 6c. State-machine onThrowSettled continues dangle recovery on non-dizzy throws, yields to bounce_dizzy & tap preemption
  const sm = createStateMachine({ skin: loadSkinPack(join(PROJECT_ROOT, 'skins'), 'casual') });
  assert.equal(sm.resolve({ thrown: true, flightSpeed: 500 }).action, 'dangle');
  const nonDizzyRes = sm.onThrowSettled({ dangleRemainingMs: 1450 });
  assert.equal(nonDizzyRes.landingRecovery, true, 'non-dizzy throw settle must continue dangle landing outro');
  const recovering = sm.resolve({ thrown: false, hasIdleVideo: true });
  assert.equal(recovering.action, 'dangle', 'must NOT flash-cut straight to idle on non-dizzy throw settle');
  assert.equal(recovering.continueCurrent, true);
  assert.equal(recovering.dangleLanding, true);

  // Tapping during post-throw recovery preempts immediately into interactive reaction
  const tapInterrupt = sm.onTap(['happy_pat', 'idle_wave'], { zone: 'head' });
  assert.ok(tapInterrupt.action === 'happy_pat' || tapInterrupt.action === 'idle_wave');
  sm.onClipEnded(tapInterrupt.action);

  // Heavy throw with pending bounce_dizzy must NOT be blocked by onThrowSettled
  sm.onImpact(1500, ['bounce_dizzy'], { airborne: true, enabled: true });
  const dizzyBlocked = sm.onThrowSettled({ dangleRemainingMs: 1450 });
  assert.equal(dizzyBlocked.landingRecovery, false, 'pending bounce_dizzy must take precedence over dangle landing outro');
  const flushed = sm.resolve({ thrown: false, hasIdleVideo: true });
  assert.equal(flushed.action, 'bounce_dizzy');

  // 6d. app.mjs wiring contracts for throw landing outro, hot pre-parking, bounce dust & shoe-to-taskbar alignment
  const appSrc = readFileSync(join(PROJECT_ROOT, 'src', 'renderer', 'app.mjs'), 'utf8');
  assert.match(appSrc, /THROW_LANDING_START_SEC\s*=\s*6\.58/, 'app.mjs must define THROW_LANDING_START_SEC=6.58');
  assert.match(appSrc, /actor\.sm\.onThrowSettled\?\.\(/, 'app.mjs must invoke sm.onThrowSettled before sm.resolve on non-dizzy throw settle');
  assert.match(appSrc, /preParkHotAction\?\.\('dangle',\s*THROW_LANDING_START_SEC\)/, 'app.mjs must pre-park dangle@6.58s during throw flight');
  assert.match(appSrc, /preParkHotAction\?\.\('bounce_dizzy'/, 'app.mjs must pre-park bounce_dizzy when heavy impact is deferred');
  assert.match(appSrc, /p\.events\.floorBounce/, 'app.mjs must emit floor-bounce dust on real ground impacts');
  assert.match(appSrc, /throwFloorKissY/, 'app.mjs must align aerial dangle shoes to taskbar during bounces and landing');
});
