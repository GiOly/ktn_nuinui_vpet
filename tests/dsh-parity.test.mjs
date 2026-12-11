import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import {
  actionPercent,
  balanceTierIndex,
  rollNextWeightedAnimation,
  withWeight
} from '../src/core/animation-scheduler.mjs';
import { collidePets, overlapPush, petBodyBox, rectsOverlap } from '../src/core/collision.mjs';
import { loadSkinPack } from '../src/core/skin-loader.mjs';
import { createConfigStore } from '../src/main/config-store.mjs';
import { createHttpApiServer } from '../src/main/http-api.mjs';
import { buildDesktopGeometry, rebaseHullPosition } from '../src/main/display-geometry.mjs';
import { createStateMachine } from '../src/core/state-machine.mjs';
import { buildPetMenuTemplate } from '../src/core/menu-builder.mjs';
import { TOPMOST_WATCHDOG_ENABLED } from '../src/main/topmost-watchdog.mjs';
import { parseReplyDirectives } from '../src/main/services/ai-service.mjs';
import { createTodoService, evaluateTodoReminder, nextReminderAt } from '../src/main/services/todo-service.mjs';

test('dsh-pet animation weights clamp safely and fixedEnabled zeroes turn/move', () => {
  const w = withWeight({ idle: 20, turn: 10, move: 15 }, 'move', 90);
  assert.equal(w.move, 70);
  assert.equal(actionPercent(w), 0);

  const pools = {
    idle: ['idle'],
    turn: ['edge_peek'],
    moves: { default: { minDist: 80 }, actions: [{ name: 'walk' }] },
    categories: [
      { id: '文字', weight: 50, noMirror: true, actions: ['text_only'] },
      { id: '小动作', weight: 50, actions: ['idle_wave'] }
    ]
  };

  // fixedEnabled skips turn/move even when roll lands in (idle..idle+turn+move)
  const picked = rollNextWeightedAnimation(pools, {
    weights: { idle: 10, turn: 40, move: 40 },
    fixedEnabled: true,
    facing: -1, // mirrored -> must skip noMirror category
    random: () => 0.25
  });
  assert.equal(picked.kind, 'category');
  assert.equal(picked.action, 'idle_wave');

  // 6-tier balance mapping: 0..19->0, 80..99->4, 100->5
  assert.equal(balanceTierIndex(0), 0);
  assert.equal(balanceTierIndex(39), 1);
  assert.equal(balanceTierIndex(99), 4);
  assert.equal(balanceTierIndex(100), 5);
});

test('multi-pet elastic collision transfers momentum and computes overlap push', () => {
  const a = { x: 100, y: 200, vx: 500, vy: 0, size: 200 };
  const b = { x: 220, y: 200, vx: 0, vy: 0, size: 200 };
  const boxA = petBodyBox(a);
  const boxB = petBodyBox(b);
  assert.equal(rectsOverlap(boxA, boxB), true);

  const res = collidePets(a, b);
  assert.ok(res);
  assert.ok(res.hvx > 450, `expected target pet launched right, got ${res.hvx}`);
  assert.ok(res.fvx < 50, `expected flying pet slowed down, got ${res.fvx}`);

  const push = overlapPush(boxA, boxB);
  assert.ok(push && push.dx < 0);
});

test('todo service persists CRUD and evaluates tiered reminders accurately', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ktn-todo-'));
  try {
    const svc = createTodoService({ dataDir: dir });
    const baseNow = Date.now();
    const due10m = new Date(baseNow + 10 * 60_000).toISOString();
    const item = svc.add({ text: '检查ことね演出服', dueAt: due10m });
    assert.equal(svc.list().length, 1);

    // dsh-pet policy.ts parity: newly created item must NOT spuriously fire at creation or within 30s
    assert.equal(evaluateTodoReminder(item, item.createdAt), null);
    assert.equal(evaluateTodoReminder(item, item.createdAt + 30_000), null);

    // Fires cleanly once reaching its scheduled reminder point (createdAt + 5m)
    const firstAt = nextReminderAt(item, item.createdAt);
    assert.equal(firstAt, item.createdAt + 5 * 60_000);
    const eval5m = evaluateTodoReminder(item, firstAt);
    assert.equal(eval5m?.tier, '5m');
    assert.equal(eval5m?.overdue, false);

    // Add a second item due slightly later to verify single-tick pickNextDueReminder only marks 1 item
    const item2 = svc.add({ text: '核对演唱会歌单', dueAt: new Date(baseNow + 12 * 60_000).toISOString() });
    const tickBothDue = Math.max(firstAt, nextReminderAt(item2, item2.createdAt)) + 1000;

    const firstPicked = svc.pickNextDueReminder(tickBothDue, true);
    assert.equal(firstPicked?.todo.id, item.id);
    assert.equal(firstPicked?.eval?.tier, '5m');

    // Second item was NOT silently dropped; it fires on the next tick
    const secondPicked = svc.pickNextDueReminder(tickBothDue + 1000, true);
    assert.equal(secondPicked?.todo.id, item2.id);

    // Neither fires again within the 5m cooldown
    assert.equal(svc.pickNextDueReminder(tickBothDue + 2000, true), null);

    // Overdue backoff: 30m within 24h, 6h within 7d, quiet after 7d
    const dueMs = new Date(due10m).getTime();
    const freshOverdue = svc.pickNextDueReminder(dueMs + 35 * 60_000, true);
    assert.equal(freshOverdue?.todo.id, item.id);
    assert.equal(freshOverdue?.eval?.overdue, true);
    assert.equal(freshOverdue?.eval?.tier, 'overdue_1d');
    assert.equal(evaluateTodoReminder(svc.list().find((t) => t.id === item.id), dueMs + 45 * 60_000), null);
    const oldOverdueEval = evaluateTodoReminder(
      svc.list().find((t) => t.id === item.id),
      dueMs + 25 * 3600_000
    );
    assert.equal(oldOverdueEval?.tier, 'overdue_7d');
    assert.equal(
      evaluateTodoReminder(svc.list().find((t) => t.id === item.id), dueMs + 7 * 24 * 3600_000 + 1000),
      null
    );

    // Completing then reopening clears lastRemindedAt / lastRemindedTier
    svc.update(item.id, { done: true });
    assert.equal(svc.list().find((t) => t.id === item.id)?.done, true);
    const reopened = svc.update(item.id, { done: false });
    assert.equal(reopened.done, false);
    assert.equal(reopened.lastRemindedAt, 0);
    assert.equal(reopened.lastRemindedTier, null);

    svc.remove(item.id);
    svc.remove(item2.id);
    assert.equal(svc.list().length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AI reply directive parser extracts valid [MEME] and [ACTION] cleanly', () => {
  const parsed = parseReplyDirectives('制作人辛苦啦♪ [MEME:idol_cheer] [ACTION:idol_cheer]', {
    validMemes: ['idol_cheer', 'pout'],
    validActions: ['idol_cheer', 'walk']
  });
  assert.equal(parsed.text, '制作人辛苦啦♪');
  assert.equal(parsed.meme, 'idol_cheer');
  assert.equal(parsed.action, 'idol_cheer');
});

test('dsh-pet HTTP API supports occupancy lock, long-polling /api/state, and /api/todos', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ktn-api-'));
  const todoSvc = createTodoService({ dataDir: dir });
  const events = [];

  const api = createHttpApiServer({
    host: '127.0.0.1',
    port: 0,
    handlers: {
      getState: () => ({ action: 'idle' }),
      setLock: (petId, id) => events.push(['lock', petId, Boolean(id)]),
      triggerAction: (p) => events.push(['action', p.action]),
      say: (p) => events.push(['say', p.text]),
      setToy: () => {},
      selectSkin: (s) => ({ id: s }),
      handleHook: () => {},
      todos: todoSvc
    }
  });

  const { port } = await api.start();
  const base = `http://127.0.0.1:${port}`;
  try {
    // Acquire occupancy lock
    const lockRes = await fetch(`${base}/api/lock?pet=main`, { method: 'POST', body: '{}' }).then(r => r.json());
    assert.equal(lockRes.ok, true);
    assert.ok(lockRes.lock);

    // Calling /api/anim without lock -> 423 lock-required
    const denied = await fetch(`${base}/api/anim?pet=main`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'idol_cheer' })
    });
    assert.equal(denied.status, 423);

    // Calling with lock -> 200 ok
    const allowed = await fetch(`${base}/api/anim?pet=main&lock=${encodeURIComponent(lockRes.lock)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'idol_cheer' })
    });
    assert.equal(allowed.status, 200);

    // Release lock
    await fetch(`${base}/api/lock/release?pet=main`, { method: 'POST' });

    // Todo CRUD over HTTP
    const addRes = await fetch(`${base}/api/todos`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '写新歌企划' })
    }).then(r => r.json());
    assert.equal(addRes.ok, true);

    // Long-poll /api/state returns immediately when bumped
    const s1 = await fetch(`${base}/api/state`).then(r => r.json());
    const pollPromise = fetch(`${base}/api/state?since=${s1.counter}&timeout=2000`).then(r => r.json());
    setTimeout(() => api.bumpState(), 40);
    const s2 = await pollPromise;
    assert.ok(s2.counter > s1.counter);
  } finally {
    await api.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Stage 1 & P0 dsh-pet parity: config v5->v8 migration, casual pools, dangle segment, and default-off topmost watchdog', () => {
  assert.equal(TOPMOST_WATCHDOG_ENABLED, false);

  const dir = mkdtempSync(join(tmpdir(), 'ktn-cfg-'));
  try {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({
      configVersion: 5,
      animationWeights: { idle: 72, turn: 4, move: 4 },
      physics: { springStiffness: 520, springDamping: 48, groundFriction: 0.84, bounceRestitution: 0.78, ceilingBounce: true }
    }));
    const store = createConfigStore(dir);
    const cfg = store.get();
    assert.equal(cfg.configVersion, 8);
    assert.deepEqual(cfg.animationWeights, { idle: 84, turn: 0, move: 10 });
    assert.equal(cfg.physics.springStiffness, 200);
    assert.equal(cfg.physics.springDamping, 30);
    assert.equal(cfg.physics.groundFriction, 2.5);
    assert.equal(cfg.physics.bounceRestitution, 0);
    assert.equal(cfg.physics.ceilingBounce, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  const casual = loadSkinPack(resolve('skins'), 'casual');
  assert.deepEqual(casual.pools.turn, ['turn']);
  assert.ok(casual.actions.turn.videoUrl.endsWith('/turn.webm'));
  assert.equal(casual.actions.turn.mode, 'video');
  assert.equal(casual.actions.dangle.startSec, 1.25);
  assert.deepEqual(casual.actions.dangle.holdLoop, [4.0, 6.0]);

  // P0-3: all daily categories include idol_wink_kiss and exclude event-only balance_*/work_* animations
  const allCategoryActions = casual.pools.categories.flatMap((c) => c.actions);
  assert.ok(allCategoryActions.includes('idol_wink_kiss'), 'idol_wink_kiss must be reachable in categories');
  for (const act of allCategoryActions) {
    assert.ok(!act.startsWith('balance_'), `event anim ${act} must not pollute random categories`);
    assert.ok(!act.startsWith('work_'), `event anim ${act} must not pollute random categories`);
  }
});

test('P0 regression: index.html CSP permits blob: media, ongoing work-status loops, 8s clips never cut early, and hull rebase preserves screen pos', () => {
  // P0-1: CSP media-src must allow blob: so preloaded video Blob URLs never fall back to static PNGs
  const html = readFileSync(resolve('src/renderer/index.html'), 'utf8');
  const mediaSrcMatch = /media-src\s+([^;"]+)/i.exec(html);
  assert.ok(mediaSrcMatch && /\bblob:/.test(mediaSrcMatch[1]), `media-src must include blob:, got: ${mediaSrcMatch?.[0]}`);

  // P0-2: 8s external clip stays active beyond 6.2s until onClipEnded; ongoing workStatus requests forceLoop=true
  let now = 1000;
  const sm = createStateMachine({ clock: () => now, random: () => 0.5 });
  sm.triggerExternalAction({ action: 'eat_pudding', oneShot: true });
  now += 7500;
  assert.equal(sm.resolve().action, 'eat_pudding', '8s clip must not be cut off at 6.2s');
  sm.onClipEnded('eat_pudding');
  assert.equal(sm.resolve().action, 'idle');

  sm.setWorkStatus({ action: 'work_focus', level: 'working' });
  const ws = sm.resolve();
  assert.equal(ws.action, 'work_focus');
  assert.equal(ws.forceLoop, true, 'ongoing work status must force video loop to prevent last-frame freeze');

  // Terminal work status finishes cleanly via onClipEnded without staying stuck
  sm.setWorkStatus({ action: 'idol_cheer', level: 'success' });
  const term = sm.resolve();
  assert.equal(term.action, 'idol_cheer');
  assert.equal(term.forceLoop, false);
  sm.onClipEnded('idol_cheer');
  assert.equal(sm.resolve().action, 'idle');

  // Per-pet sleep menu label reads petsState[petId].sleeping instead of always reading main
  const casual = loadSkinPack(resolve('skins'), 'casual');
  const menu = buildPetMenuTemplate({
    config: { language: 'zh', pets: [{ id: 'main', skin: 'casual', size: 220 }, { id: 'pet_2', skin: 'casual', size: 200 }] },
    runtime: { sleeping: false, petsState: { main: { sleeping: false }, pet_2: { sleeping: true } } },
    skins: [],
    activeSkin: casual,
    petId: 'pet_2',
    visible: true,
    handlers: {}
  });
  const sleepItem = menu.find((it) => typeof it.label === 'string' && (it.label.includes('睡觉') || it.label.includes('叫醒')));
  assert.ok(sleepItem?.label.includes('叫醒'), `expected wake label for sleeping pet_2, got: ${sleepItem?.label}`);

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
