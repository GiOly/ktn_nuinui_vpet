import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { listSkins, loadSkinPack } from '../src/core/skin-loader.mjs';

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
