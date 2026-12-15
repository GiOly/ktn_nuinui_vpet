import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { rollNextWeightedAnimation } from '../src/core/animation-scheduler.mjs';
import { createPlushPhysics } from '../src/core/physics.mjs';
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
