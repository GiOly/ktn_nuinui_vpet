import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import {
  actionPercent,
  rollNextWeightedAnimation,
  withWeight
} from '../src/core/animation-scheduler.mjs';
import { loadCasualSkinPack, loadSkinPack } from '../src/core/skin-loader.mjs';
import { createConfigStore } from '../src/main/config-store.mjs';
import { buildDesktopGeometry, rebaseHullPosition } from '../src/main/display-geometry.mjs';
import { createStateMachine } from '../src/core/state-machine.mjs';
import { buildPetMenuTemplate } from '../src/core/menu-builder.mjs';
import { TOPMOST_WATCHDOG_ENABLED } from '../src/main/topmost-watchdog.mjs';
import { parseReplyDirectives } from '../src/main/services/ai-service.mjs';

test('dsh-pet animation weights clamp safely (move+ambient<=100 -> auto idle) and fixedEnabled zeroes move', () => {
  const w = withWeight({ idle: 97, move: 2, ambient: 1 }, 'move', 99.5);
  assert.equal(w.move, 99);
  assert.equal(w.ambient, 1);
  assert.equal(w.idle, 0);
  assert.equal(actionPercent(w), 1);

  const pools = {
    idle: ['idle'],
    turn: [],
    moves: { default: { minDist: 80 }, actions: [{ name: 'walk' }] },
    categories: [
      { id: '文字', weight: 50, noMirror: true, actions: ['text_only'] },
      { id: '小动作', weight: 50, actions: ['idle_wave'] }
    ]
  };

  // fixedEnabled zeroes move (so 0.25 lands in idle instead of move) and 0.65 picks non-mirrored category
  const pickedIdle = rollNextWeightedAnimation(pools, {
    weights: { idle: 10, move: 40, ambient: 50 },
    fixedEnabled: true,
    facing: -1,
    random: () => 0.25
  });
  assert.equal(pickedIdle.kind, 'idle');

  const pickedCat = rollNextWeightedAnimation(pools, {
    weights: { idle: 10, move: 40, ambient: 50 },
    fixedEnabled: true,
    facing: -1, // mirrored -> must skip noMirror category
    random: () => 0.65
  });
  assert.equal(pickedCat.kind, 'category');
  assert.equal(pickedCat.action, 'idle_wave');
});

test('AI reply directive parser extracts valid [ACTION] and strips legacy [MEME] tags cleanly', () => {
  const parsed = parseReplyDirectives('制作人辛苦啦♪ [MEME:idol_cheer] [ACTION:idol_cheer]', {
    validActions: ['idol_cheer', 'walk']
  });
  assert.equal(parsed.text, '制作人辛苦啦♪');
  assert.equal(parsed.action, 'idol_cheer');
});

test('Stage 1 & P0 streamlined parity: config v5/v8/v10->v11 migration, casual-only pools, dangle segment, and default-off topmost watchdog', () => {
  assert.equal(TOPMOST_WATCHDOG_ENABLED, false);

  const dir = mkdtempSync(join(tmpdir(), 'ktn-cfg-'));
  try {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({
      configVersion: 5,
      skin: 'plush',
      httpApiEnabled: true,
      httpPort: 19876,
      balance: { enabled: true },
      environment: { weatherEnabled: true },
      todo: { enabled: true },
      hotkeys: { toggleVisible: 'Ctrl+Shift+K' },
      animationWeights: { idle: 72, turn: 4, move: 4 },
      physics: { springStiffness: 520, springDamping: 48, groundFriction: 0.84, bounceRestitution: 0.78, ceilingBounce: false, petCollision: true },
      voice: { provider: 'edge', offlineFallbackMode: 'edge', irodoriSteps: 32, irodoriLength: 1.0, voiceTodoEnabled: true, voiceNotifyEnabled: true, allowSapiFallback: true },
      ai: { chatImageEnabled: true, whisperImageEnabled: true },
      pets: [
        { id: 'main', skin: 'plush', size: 220, balanceEnabled: true },
        { id: 'pet_2', skin: 'casual', size: 200 }
      ]
    }));
    const store = createConfigStore(dir);
    const cfg = store.get();
    assert.equal(cfg.configVersion, 12);
    assert.equal(cfg.ai.whisperEnabled, false);
    assert.equal(cfg.pets[0].whisperEnabled, false);
    assert.equal(cfg.skin, 'casual');
    assert.equal(cfg.pets.length, 1);
    assert.equal(cfg.pets[0].id, 'main');
    assert.equal(cfg.pets[0].skin, 'casual');
    assert.deepEqual(cfg.animationWeights, { idle: 97, move: 2, ambient: 1 });
    assert.equal(cfg.physics.springStiffness, 200);
    assert.equal(cfg.physics.springDamping, 30);
    assert.equal(cfg.physics.groundFriction, 2.5);
    assert.equal(cfg.physics.bounceRestitution, 0.42);
    assert.equal(cfg.physics.ceilingBounce, true);
    assert.equal(cfg.voice.provider, 'irodori');
    assert.equal(cfg.voice.offlineFallbackMode, 'bundled-only');
    assert.equal(cfg.voice.irodoriSteps, 16);
    assert.equal(cfg.voice.irodoriLength, 1.04);
    assert.equal('balance' in cfg, false);
    assert.equal('environment' in cfg, false);
    assert.equal('httpApiEnabled' in cfg, false);
    assert.equal('todo' in cfg, false);
    assert.equal('hotkeys' in cfg, false);
    assert.equal('petCollision' in cfg.physics, false);
    assert.equal('voiceTodoEnabled' in cfg.voice, false);
    assert.equal('voiceNotifyEnabled' in cfg.voice, false);
    assert.equal('allowSapiFallback' in cfg.voice, false);
    assert.equal('chatImageEnabled' in cfg.ai, false);
    assert.equal('whisperImageEnabled' in cfg.ai, false);
    store.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // Custom user irodoriSteps (non-32) must be preserved during v8 -> v11 migration
  const dirCustom = mkdtempSync(join(tmpdir(), 'ktn-cfg-v8-'));
  try {
    writeFileSync(join(dirCustom, 'config.json'), JSON.stringify({
      configVersion: 8,
      voice: { irodoriSteps: 24 }
    }));
    const storeCustom = createConfigStore(dirCustom);
    const cfgCustom = storeCustom.get();
    assert.equal(cfgCustom.configVersion, 12);
    assert.equal(cfgCustom.voice.irodoriSteps, 24);
    assert.equal(cfgCustom.ai.whisperEnabled, false);
    assert.equal(cfgCustom.pets[0].whisperEnabled, false);
    storeCustom.dispose();
  } finally {
    rmSync(dirCustom, { recursive: true, force: true });
  }

  // Legacy v11 config with silently-enabled whisperEnabled=true must migrate safely to OFF,
  // while explicit opt-in after v12 must persist cleanly across reload.
  const dirWhisper = mkdtempSync(join(tmpdir(), 'ktn-cfg-v11-whisper-'));
  try {
    writeFileSync(join(dirWhisper, 'config.json'), JSON.stringify({
      configVersion: 11,
      ai: { enabled: true, apiKey: 'sk-test-key' },
      pets: [{ id: 'main', skin: 'casual', size: 220, whisperEnabled: true }]
    }));
    const storeW = createConfigStore(dirWhisper);
    assert.equal(storeW.get().configVersion, 12);
    assert.equal(storeW.get().ai.whisperEnabled, false, 'v11->v12 must default AI whisper OFF');
    assert.equal(storeW.get().pets[0].whisperEnabled, false, 'v11->v12 must sync pet whisperEnabled OFF');

    storeW.update({ ai: { whisperEnabled: true } });
    assert.equal(storeW.get().ai.whisperEnabled, true);
    assert.equal(storeW.get().pets[0].whisperEnabled, true);
    storeW.dispose();

    const storeWReload = createConfigStore(dirWhisper);
    assert.equal(storeWReload.get().ai.whisperEnabled, true, 'explicit v12 opt-in must persist');
    assert.equal(storeWReload.get().pets[0].whisperEnabled, true);
    storeWReload.dispose();
  } finally {
    rmSync(dirWhisper, { recursive: true, force: true });
  }

  const casual = loadCasualSkinPack(resolve('skins'));
  assert.equal(casual.id, 'casual');
  assert.equal(loadSkinPack(resolve('skins'), 'plush').id, 'casual');
  assert.deepEqual(casual.pools.turn, []);
  const smallActionsCat = casual.pools.categories.find((c) => c.id === '小动作');
  assert.ok(smallActionsCat && smallActionsCat.actions.includes('turn'), 'turn must be folded into 小动作 category');
  assert.ok(casual.actions.turn.videoUrl.endsWith('/turn.webm'));
  assert.equal(casual.actions.turn.mode, 'video');
  assert.equal(casual.actions.dangle.startSec, 1.25);
  assert.deepEqual(casual.actions.dangle.holdLoop, [4.0, 6.0]);

  // All daily categories include idol_wink_kiss and exclude retired balance_*/work_* animations
  const allCategoryActions = casual.pools.categories.flatMap((c) => c.actions);
  assert.ok(allCategoryActions.includes('idol_wink_kiss'), 'idol_wink_kiss must be reachable in categories');
  for (const act of allCategoryActions) {
    assert.ok(!act.startsWith('balance_'), `retired anim ${act} must not pollute random categories`);
    assert.ok(!act.startsWith('work_'), `retired anim ${act} must not pollute random categories`);
  }
});

test('P0 regression: index.html CSP permits blob: media, chat thinking loops, 8s clips never cut early, sleep menu reflects runtime & hull rebase preserves screen pos', () => {
  // P0-1: CSP media-src must allow blob: so preloaded video Blob URLs never fall back to static PNGs
  const html = readFileSync(resolve('src/renderer/index.html'), 'utf8');
  const mediaSrcMatch = /media-src\s+([^;"]+)/i.exec(html);
  assert.ok(mediaSrcMatch && /\bblob:/.test(mediaSrcMatch[1]), `media-src must include blob:, got: ${mediaSrcMatch?.[0]}`);

  // P0-2: 8s external clip stays active beyond 6.2s until onClipEnded; chat thinking requests forceLoop=true
  let now = 1000;
  const sm = createStateMachine({ clock: () => now, random: () => 0.5 });
  sm.triggerExternalAction({ action: 'eat_pudding', oneShot: true });
  now += 7500;
  assert.equal(sm.resolve().action, 'eat_pudding', '8s clip must not be cut off at 6.2s');
  sm.onClipEnded('eat_pudding');
  assert.equal(sm.resolve().action, 'idle');

  assert.equal(sm.setThinking(true, 18_000), true);
  const thinking = sm.resolve();
  assert.equal(thinking.action, 'work_thinking');
  assert.equal(thinking.forceLoop, true, 'chat thinking must force video loop to prevent last-frame freeze');
  assert.equal(thinking.thinking, true);

  // Clearing chat thinking returns cleanly to idle
  assert.equal(sm.clearThinking(), true);
  assert.equal(sm.resolve().action, 'idle');

  // Single-pet sleep menu label reads sleeping state cleanly
  const casual = loadCasualSkinPack(resolve('skins'));
  const menu = buildPetMenuTemplate({
    config: { language: 'zh', pets: [{ id: 'main', skin: 'casual', size: 220 }] },
    runtime: { sleeping: true, petsState: { main: { sleeping: true } } },
    activeSkin: casual,
    petId: 'main',
    visible: true,
    handlers: {}
  });
  const sleepItem = menu.find((it) => typeof it.label === 'string' && (it.label.includes('睡觉') || it.label.includes('叫醒')));
  assert.ok(sleepItem?.label.includes('叫醒'), `expected wake label for sleeping main pet, got: ${sleepItem?.label}`);

  // Multi-monitor hull rebase preserves world position when a left monitor shifts hull origin
  const before = buildDesktopGeometry([
    { id: 1, scaleFactor: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1040 } }
  ], 1, 1);
  const after = buildDesktopGeometry([
    { id: 2, scaleFactor: 1, bounds: { x: -1920, y: 0, width: 1920, height: 1080 }, workArea: { x: -1920, y: 0, width: 1920, height: 1040 } },
    { id: 1, scaleFactor: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1040 } }
  ], 1, 1);
  const rebased = rebaseHullPosition(1600, 800, before.hull, after.hull);
  assert.deepEqual(rebased, { x: 3520, y: 800 });
});
