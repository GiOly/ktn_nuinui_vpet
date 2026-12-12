import assert from 'node:assert/strict';
import test from 'node:test';
import {
  SQ_SQUASH,
  createPlushPhysics,
  flightTiltDeg,
  landingSquash,
  resolveContact,
  slingshotVelocity,
  squashScale
} from '../src/core/physics.mjs';

test('direct body grab spring follows cursor and tilts smoothly', () => {
  const phys = createPlushPhysics({
    x: 200,
    y: 400,
    size: 200,
    workArea: { width: 1280, height: 720 }
  });

  phys.beginDrag(300, 500, 1000);
  phys.updateDrag(500, 420, 1040);

  let state;
  for (let i = 0; i < 40; i++) {
    state = phys.step(0.016);
  }
  assert.equal(state.mode, 'drag');
  assert.ok(state.x > 350 && state.x <= 420, `expected x near 400, got ${state.x}`);
  assert.ok(Math.abs(state.tiltDeg) <= 25);

  // Stop moving cursor and verify tilt settles near 0
  phys.updateDrag(500, 420, 1800);
  for (let i = 0; i < 80; i++) {
    state = phys.step(0.016);
  }
  assert.ok(Math.abs(state.tiltDeg) < 1.5, `expected tilt to settle, got ${state.tiltDeg}`);
});

test('high-speed throw bounces inside workArea and lands grounded', () => {
  const phys = createPlushPhysics({
    x: 400,
    y: 300,
    size: 200,
    workArea: { width: 1000, height: 700 }
  });

  phys.beginDrag(500, 400, 1000);
  phys.updateDrag(760, 260, 1060);
  const res = phys.endDrag(1070);
  assert.equal(res.thrown, true);

  let maxImpact = 0;
  let state;
  for (let i = 0; i < 650; i++) {
    state = phys.step(0.016);
    maxImpact = Math.max(maxImpact, state.events.impactSpeed);
    assert.ok(state.x >= 0 && state.x <= 800, `x out of bounds: ${state.x}`);
    assert.ok(state.y >= 0 && state.y <= 500, `y out of bounds: ${state.y}`);
  }
  assert.ok(maxImpact > 120, 'expected bounce impact speed');
  assert.equal(state.grounded, true);
  assert.equal(state.mode, 'idle');
});

test('gentle drag-and-drop stays right where released (no gravity fall to bottom)', () => {
  const phys = createPlushPhysics({
    x: 200,
    y: 480,
    size: 200,
    workArea: { width: 1280, height: 720 }
  });

  // Drag up to mid-screen slowly and pause briefly before release
  phys.beginDrag(300, 580, 1000);
  phys.updateDrag(420, 260, 1200);
  for (let i = 0; i < 60; i++) phys.step(0.016);
  phys.updateDrag(420, 260, 1380);
  const res = phys.endDrag(1520);

  assert.equal(res.thrown, false);
  const dropped = phys.getState();
  assert.equal(dropped.mode, 'idle');
  assert.ok(dropped.y < 240, `expected pet to stay near dropped y (~160), got ${dropped.y}`);

  // Step forward 2 seconds and confirm she stays put instead of falling to bottom (y=520)
  for (let i = 0; i < 120; i++) phys.step(0.016);
  const later = phys.getState();
  assert.equal(later.mode, 'idle');
  assert.ok(Math.abs(later.y - dropped.y) < 1, `expected y to stay at ${dropped.y}, got ${later.y}`);
});

test('wander walks smoothly toward target while keeping current y height', () => {
  const phys = createPlushPhysics({
    x: 300,
    y: 180,
    size: 200,
    workArea: { width: 1000, height: 700 }
  });

  phys.startWalk(10, 200);
  let state;
  for (let i = 0; i < 150; i++) {
    state = phys.step(0.016);
  }
  assert.equal(state.mode, 'idle');
  assert.ok(state.x <= 15);
  assert.equal(state.y, 180);
  assert.equal(state.edge, 'left');
});

test('dsh-pet Q-squash curve compresses smoothly and rebounds cleanly, and flightTiltDeg aligns with velocity', () => {
  assert.equal(squashScale(0, SQ_SQUASH), 1);
  assert.ok(Math.abs(squashScale(0.45, SQ_SQUASH) - SQ_SQUASH) < 0.01);
  assert.ok(squashScale(0.85, SQ_SQUASH) > 1.0, 'expected slight easeOutBack rebound overshoot');
  assert.ok(Math.abs(squashScale(1, SQ_SQUASH) - 1) < 0.001);

  assert.equal(landingSquash(200), 0.8);
  assert.equal(landingSquash(1800), 0.55);

  assert.equal(flightTiltDeg(0, -100), 0); // straight up = upright 0 deg
  assert.equal(flightTiltDeg(100, 0), 90); // straight right = 90 deg clockwise
});

test('dsh-pet ground friction is frame-rate-independent (/s) and slides smoothly instead of dead-braking', () => {
  // Compare 60Hz vs 144Hz ground slide from vx=600 at floor (y = maxY)
  function simulateSlide(fps) {
    const phys = createPlushPhysics({
      x: 100,
      y: 500,
      size: 200,
      workArea: { width: 2000, height: 700 }
    });
    phys.launch(600, 0, { uncapped: true });
    const dt = 1 / fps;
    for (let i = 0; i < fps; i++) phys.step(dt);
    return phys.getState().x - 100;
  }

  const dist60 = simulateSlide(60);
  const dist144 = simulateSlide(144);
  // Theoretical distance ~ v0 / k = 600 / 2.5 = 240px (with minor discrete step error)
  assert.ok(dist60 > 180 && dist60 < 280, `expected smooth slide ~220px at 60Hz, got ${dist60}`);
  assert.ok(Math.abs(dist60 - dist144) / dist60 < 0.08, `expected frame-rate-independent slide: 60Hz=${dist60}, 144Hz=${dist144}`);

  // Contact normal clamp prevents floor micro-jitter
  const c = resolveContact(300, 20, 'floor', 0.78, 2.5, 0.016);
  assert.equal(c.vy, 0);
  assert.ok(c.vx > 280 && c.vx < 300);
});

test('dsh-pet slingshotVelocity scales with size and dynamic substeps prevent tunneling at extreme speeds', () => {
  const v = slingshotVelocity(-132, 0, 220, 1.0); // dist = 132 = 220 * 0.6 -> power 1.0 -> 1200 px/s right
  assert.ok(Math.abs(v.vx - 1200) < 0.1);
  assert.ok(Math.abs(v.vy) < 0.1);

  const vFarCapped = slingshotVelocity(-660, 0, 220, 1.0); // default slingshot cap = 2600 px/s
  assert.ok(Math.abs(vFarCapped.vx - 2600) < 0.1, `expected capped slingshot 2600 px/s, got ${vFarCapped.vx}`);

  const vFar = slingshotVelocity(-660, 0, 220, 1.0, Infinity); // explicit uncapped 6000 px/s
  assert.ok(Math.abs(vFar.vx - 6000) < 0.1);

  const phys = createPlushPhysics({ x: 300, y: 200, size: 200, workArea: { width: 1000, height: 700 } });
  phys.launch(vFar.vx, 2000, { uncapped: true });
  for (let i = 0; i < 120; i++) {
    const st = phys.step(0.016);
    assert.ok(st.x >= 0 && st.x <= 800, `tunneled x=${st.x}`);
    assert.ok(st.y >= 0 && st.y <= 500, `tunneled y=${st.y}`);
  }
});
