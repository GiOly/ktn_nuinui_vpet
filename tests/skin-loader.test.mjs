import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import {
  DEFAULT_SKIN_ID,
  RETIRED_ACTION_IDS,
  RETIRED_SKIN_IDS,
  listSkins,
  loadCasualSkinPack,
  loadSkinPack
} from '../src/core/skin-loader.mjs';

test('skin-loader discovers skins and resolves dual-track priority (video > frames > image > procedural)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ktn-skins-'));
  try {
    const skinDir = join(dir, 'casual');
    const assetsDir = join(skinDir, 'assets');
    mkdirSync(assetsDir, { recursive: true });

    // Create dummy non-empty media files
    writeFileSync(join(assetsDir, 'idle.png'), Buffer.from([1, 2, 3, 4]));
    writeFileSync(join(assetsDir, 'walk.webm'), Buffer.from([5, 6, 7, 8]));
    writeFileSync(join(assetsDir, 'walk.png'), Buffer.from([1, 2, 3, 4]));
    writeFileSync(join(assetsDir, 'happy_0.png'), Buffer.from([1, 2]));
    writeFileSync(join(assetsDir, 'happy_1.png'), Buffer.from([3, 4]));

    writeFileSync(
      join(skinDir, 'skin.json'),
      JSON.stringify({
        id: 'casual',
        name: { zh: '私服', ja: '私服' },
        actions: {
          idle: { image: 'idle.png' },
          walk: { video: 'walk.webm', image: 'walk.png' },
          happy_pat: { frames: ['happy_0.png', 'happy_1.png'], fps: 10 }
        }
      })
    );

    const listed = listSkins(dir);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].id, 'casual');

    const loaded = loadSkinPack(dir, 'casual');
    assert.equal(loaded.hasRealAssets, true);
    assert.equal(loaded.actions.walk.mode, 'video');
    assert.ok(loaded.actions.walk.videoUrl.startsWith('ktn-skin://casual/'));
    assert.ok(loaded.actions.walk.imageUrl.startsWith('ktn-skin://casual/'));
    assert.equal(loaded.actions.happy_pat.mode, 'frames');
    assert.equal(loaded.actions.happy_pat.frames.length, 2);
    assert.equal(loaded.actions.idle.mode, 'image');
    assert.equal(loaded.actions.pout.mode, 'procedural');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('skin-loader locks runtime to casual outfit and prevents retired on-disk clips from polluting pools', () => {
  assert.equal(DEFAULT_SKIN_ID, 'casual');
  assert.ok(RETIRED_SKIN_IDS.has('plush'));
  assert.ok(RETIRED_ACTION_IDS.has('balance_0') && RETIRED_ACTION_IDS.has('work_error'));

  const skinsDir = resolve('skins');
  const visibleSkins = listSkins(skinsDir);
  assert.deepEqual(visibleSkins.map((s) => s.id), ['casual'], 'listSkins must hide retired plush skin by default');

  const allSkins = listSkins(skinsDir, { includeRetired: true });
  assert.ok(allSkins.some((s) => s.id === 'plush'), 'skins/plush remains preserved on disk');

  const fallback = loadSkinPack(skinsDir, 'plush');
  assert.equal(fallback.id, 'casual', 'requesting retired plush must fall back to casual');

  const casual = loadCasualSkinPack(skinsDir);
  assert.equal(casual.id, 'casual');
  assert.equal(casual.hasRealAssets, true);
  for (const retired of RETIRED_ACTION_IDS) {
    assert.equal(retired in casual.actions, false, `retired clip ${retired} must not be auto-discovered`);
  }
  assert.ok(!casual.pools.categories.some((c) => c.id === '自定义动画'), 'retired clips must not create a custom category');
  assert.ok(casual.actions.work_thinking?.videoUrl && casual.actions.work_thinking?.imageUrl);
  assert.ok(casual.memes.work_focus?.url, 'memes.work_focus must keep resolving work_focus.png');
});
