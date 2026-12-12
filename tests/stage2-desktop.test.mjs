import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DPI_PROBE_MARK,
  parseProbeOutput,
  resolveForcedScale,
  resolvePetScale,
  shouldLinearize
} from '../src/main/dpi.mjs';
import { buildDesktopGeometry, scaleSeamsOf } from '../src/main/display-geometry.mjs';
import { createPlushPhysics } from '../src/core/physics.mjs';
import { padWavTail } from '../src/main/services/voice-service.mjs';

test('Windows DPI linearization decision, scale resolution, and probe parsing', () => {
  assert.equal(shouldLinearize({ platform: 'win32', dpiProbe: false }), true);
  assert.equal(shouldLinearize({ platform: 'win32', dpiProbe: true }), false);
  assert.equal(shouldLinearize({ platform: 'win32', forceDsf: '0' }), false);
  assert.equal(shouldLinearize({ platform: 'darwin', dpiProbe: false }), false);

  assert.equal(resolveForcedScale({ primaryScale: 1.5 }), 1);
  assert.equal(resolveForcedScale({ forceDsf: '1.25', primaryScale: 1.5 }), 1.25);
  assert.equal(resolveForcedScale({ primaryScale: 0 }), 0);

  assert.equal(resolvePetScale({ primaryScale: 1.5, forcedScale: 1 }), 1.5);
  assert.equal(resolvePetScale({ primaryScale: 0, forcedScale: 1 }), 1);

  assert.equal(parseProbeOutput(`noise\n${DPI_PROBE_MARK}1.75\n`), 1.75);
  assert.equal(parseProbeOutput('no marker here'), 0);
});

test('Multi-monitor union geometry normalizes mixed-DPI displays to hull-relative CSS coords', () => {
  const displays = [
    {
      id: 1,
      scaleFactor: 1.5,
      bounds: { x: 0, y: 0, width: 2560, height: 1440 },
      workArea: { x: 0, y: 0, width: 2560, height: 1380 }
    },
    {
      id: 2,
      scaleFactor: 1.0,
      bounds: { x: 2560, y: 120, width: 1920, height: 1080 },
      workArea: { x: 2560, y: 120, width: 1920, height: 1040 }
    }
  ];

  assert.deepEqual(scaleSeamsOf(displays), [2560]);

  const geo = buildDesktopGeometry(displays, 1, 2);
  assert.equal(geo.scale, 2);
  assert.equal(geo.primaryIndex, 0);
  assert.deepEqual(geo.hull, { x: 0, y: 0, width: 2240, height: 690 });
  assert.equal(geo.areas.length, 2);
  assert.equal(geo.areas[0].x, 0);
  assert.equal(geo.areas[0].width, 1280);
  assert.equal(geo.areas[1].x, 1280);
  assert.equal(geo.areas[1].y, 60);
  assert.deepEqual(geo.scaleSeams, [1280]);
});

test('Multi-monitor throw crosses seam freely when unconfined and bounces when confined', () => {
  const areas = [
    { x: 0, y: 0, width: 1000, height: 700 },
    { x: 1000, y: 0, width: 1000, height: 700 }
  ];

  // Unconfined: pet thrown right from near monitor 1's right edge crosses into monitor 2
  const freePhys = createPlushPhysics({
    x: 750,
    y: 400,
    size: 200,
    areas,
    panels: areas,
    confineToScreen: false,
    physics: { gravity: 0, bounceRestitution: 0.7, groundFriction: 0 }
  });
  freePhys.launch(900, 0, { uncapped: true });
  for (let i = 0; i < 30; i++) freePhys.step(1 / 60);
  const freeSt = freePhys.getState();
  assert.ok(freeSt.x > 1000, `expected pet to fly into monitor 2, got x=${freeSt.x}`);
  assert.ok(freeSt.vx > 0, 'expected pet velocity to stay positive across seam');

  // Confined: same launch bounces back inside monitor 1
  const lockedPhys = createPlushPhysics({
    x: 750,
    y: 400,
    size: 200,
    areas,
    panels: areas,
    confineToScreen: true,
    physics: { gravity: 0, bounceRestitution: 0.7, groundFriction: 0 }
  });
  lockedPhys.launch(900, 0, { uncapped: true });
  for (let i = 0; i < 30; i++) lockedPhys.step(1 / 60);
  const lockedSt = lockedPhys.getState();
  assert.ok(lockedSt.x <= 800.1, `expected pet to stay inside monitor 1, got x=${lockedSt.x}`);
  assert.ok(lockedSt.vx < 0, 'expected pet to bounce off confined monitor seam');
});

test('padWavTail applies raised-cosine fade-out and appends clean 220ms zero-silence tail on 16-bit PCM WAV', () => {
  const sampleRate = 48000;
  const origFrames = 2400; // 50ms constant amplitude tone
  const origDataBytes = origFrames * 2;
  const wav = Buffer.alloc(44 + origDataBytes);
  wav.write('RIFF', 0, 'ascii');
  wav.writeUInt32LE(36 + origDataBytes, 4);
  wav.write('WAVE', 8, 'ascii');
  wav.write('fmt ', 12, 'ascii');
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36, 'ascii');
  wav.writeUInt32LE(origDataBytes, 40);
  for (let i = 0; i < origFrames; i++) {
    wav.writeInt16LE(16000, 44 + i * 2);
  }

  const padded = padWavTail(wav, { fadeMs: 22, silenceMs: 220 });
  const padFrames = Math.round(sampleRate * 0.22);
  const expectedDataBytes = (origFrames + padFrames) * 2;
  assert.equal(padded.length, 44 + expectedDataBytes);
  assert.equal(padded.readUInt32LE(4), 36 + expectedDataBytes);
  assert.equal(padded.readUInt32LE(40), expectedDataBytes);
  // Early sample untouched
  assert.equal(padded.readInt16LE(44), 16000);
  // Last original sample faded smoothly to 0
  assert.equal(padded.readInt16LE(44 + (origFrames - 1) * 2), 0);
  // Entire appended 220ms tail is exact zero silence
  for (let i = origFrames; i < origFrames + padFrames; i += 64) {
    assert.equal(padded.readInt16LE(44 + i * 2), 0);
  }
});
