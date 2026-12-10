import assert from 'node:assert/strict';
import test from 'node:test';
import { hitsInteractiveRegion } from '../src/core/hit-test.mjs';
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
