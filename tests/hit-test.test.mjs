import assert from 'node:assert/strict';
import test from 'node:test';
import { computePetHitRect, hitsInteractiveRegion, PET_HITBOX_INSETS } from '../src/core/hit-test.mjs';
import { resolveDisplayTransition } from '../src/main/display-geometry.mjs';

test('hit-test respects rounded corners and window origin offset', () => {
  const origin = { x: 1920, y: 0 };
  const rects = [{ x: 100, y: 100, width: 100, height: 100, cornerRadius: 40 }];

  // Center of rect hits
  assert.equal(hitsInteractiveRegion({ x: 1920 + 150, y: 150 }, origin, rects), true);
  // Very corner pixel outside rounded arc misses
  assert.equal(hitsInteractiveRegion({ x: 1920 + 101, y: 101 }, origin, rects), false);
  // Outside rect misses
  assert.equal(hitsInteractiveRegion({ x: 1920 + 50, y: 150 }, origin, rects), false);
});

test('computePetHitRect normalizes posture aliases and covers head/sleeping silhouettes', () => {
  const margins = { l: 248, t: 371 };
  const standShort = computePetHitRect({ margins, size: 275, posture: 'stand' });
  const standFull = computePetHitRect({ margins, size: 275, posture: 'standing' });
  assert.deepEqual(standShort, standFull, 'stand alias must match standing');

  const sleepShort = computePetHitRect({ margins, size: 275, posture: 'sleep' });
  const sleepFull = computePetHitRect({ margins, size: 275, posture: 'sleeping' });
  assert.deepEqual(sleepShort, sleepFull, 'sleep alias must match sleeping');

  // Verify upper head (hy=0.18) sits comfortably inside both standing and sleeping hit rects
  assert.ok(PET_HITBOX_INSETS.standing.insetY <= 0.14, 'standing insetY must include upper head');
  assert.ok(PET_HITBOX_INSETS.sleeping.insetY <= 0.16, 'sleeping insetY must include sleeping head');
  assert.equal(
    hitsInteractiveRegion({ x: margins.l + 275 * 0.5, y: margins.t + 275 * 0.18 }, { x: 0, y: 0 }, [standFull], 1),
    true
  );
  assert.equal(
    hitsInteractiveRegion({ x: margins.l + 275 * 0.5, y: margins.t + 275 * 0.18 }, { x: 0, y: 0 }, [sleepFull], 1),
    true
  );

  // Alpha verification passes when opaque and rejects when transparent
  assert.equal(
    hitsInteractiveRegion(
      { x: margins.l + 275 * 0.5, y: margins.t + 275 * 0.5 },
      { x: 0, y: 0 },
      [standFull],
      1,
      { sampleAlpha: () => 255 }
    ),
    true
  );
  assert.equal(
    hitsInteractiveRegion(
      { x: margins.l + 275 * 0.5, y: margins.t + 275 * 0.5 },
      { x: 0, y: 0 },
      [standFull],
      1,
      { sampleAlpha: () => 0 }
    ),
    false
  );
});

test('multi-monitor display transition switches display when unconfined and clamps when confined', () => {
  const displays = [
    { id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1040 }, scaleFactor: 1.25 },
    { id: 2, bounds: { x: -1920, y: 0, width: 1920, height: 1080 }, workArea: { x: -1920, y: 0, width: 1920, height: 1040 }, scaleFactor: 1.0 }
  ];

  const switched = resolveDisplayTransition(displays, 1, -200, 500, 200, false);
  assert.equal(switched.switched, true);
  assert.equal(switched.display.id, 2);
  assert.equal(switched.localX, 1620);

  const confined = resolveDisplayTransition(displays, 1, -200, 500, 200, true);
  assert.equal(confined.switched, false);
  assert.equal(confined.display.id, 1);
  assert.equal(confined.localX, 0);
});
