/**
 * Streamlined Security, Packaging, Multi-Monitor/DPI, Concurrency & Resource Protection Suite.
 * Covers all security boundaries, slimming hygiene, and infrastructure hardening regressions.
 */

import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

import { createPlushPhysics } from '../src/core/physics.mjs';
import { RETIRED_ACTION_IDS, listSkins, loadCasualSkinPack, loadSkinPack } from '../src/core/skin-loader.mjs';
import {
  createConfigStore,
  maskSecret,
  mergePetsById,
  resolvePortableDataDir,
  stripMaskedSecrets
} from '../src/main/config-store.mjs';
import {
  buildDesktopGeometry,
  isInBottomTaskbarStrip,
  projectPetBoundsToDisplay,
  restorePetPosition,
  serializePetPosition
} from '../src/main/display-geometry.mjs';
import { cleanupStaleProbeDirs } from '../src/main/dpi.mjs';
import { createIrodoriManager, validateIrodoriLaunchPaths } from '../src/main/services/irodori-manager.mjs';
import { createNotifyService } from '../src/main/services/notify-service.mjs';
import { createTopmostWatchdog, DEFAULT_TOPMOST_LEVEL } from '../src/main/topmost-watchdog.mjs';
import { createAnimPlayer } from '../src/renderer/anim-player.mjs';
import { createParticleSystem } from '../src/renderer/particles.mjs';

const PROJECT_ROOT = resolve('.');

// ============================================================================
// 1. Streamlined Architecture Surface & Retired Artifact Hygiene
// ============================================================================
test('Security #1: retired HTTP/toy/todo/weather/balance/collision modules removed while disk assets stay intact', () => {
  const retiredFiles = [
    'src/main/http-api.mjs',
    'src/main/preload-toy.cjs',
    'src/core/collision.mjs',
    'src/main/services/weather-service.mjs',
    'src/main/services/balance-service.mjs',
    'src/main/services/todo-service.mjs',
    'src/renderer/toy.html',
    'src/renderer/toy-window.mjs',
    'src/renderer/todo-panel.mjs',
    'tools/tts_bridge.py',
    'tests/http-api.test.mjs'
  ];
  for (const rel of retiredFiles) {
    assert.equal(existsSync(join(PROJECT_ROOT, rel)), false, `retired file must be removed: ${rel}`);
  }

  // Original media assets on disk remain untouched
  assert.equal(existsSync(join(PROJECT_ROOT, 'skins', 'casual', 'skin.json')), true);
  assert.equal(existsSync(join(PROJECT_ROOT, 'skins', 'plush')), true, 'skins/plush must remain preserved on disk');
  assert.equal(existsSync(join(PROJECT_ROOT, 'voice-pack', 'fktn')), true, 'voice-pack/fktn must remain preserved on disk');

  // Preload & main process contain zero retired IPCs
  const preloadSrc = readFileSync(join(PROJECT_ROOT, 'src', 'main', 'preload.cjs'), 'utf8');
  for (const retiredApi of [
    'reportCollide',
    'onFlightStates',
    'onPetHit',
    'setToy',
    'onToyState',
    'listTodos',
    'addTodo',
    'updateTodo',
    'deleteTodo',
    'snoozeTodo',
    'onTodosUpdated',
    'queryWeather',
    'queryBalance',
    'onSkinUpdate'
  ]) {
    assert.ok(!preloadSrc.includes(retiredApi), `preload.cjs must not expose retired API ${retiredApi}`);
  }
});

// ============================================================================
// 2. skin-loader.mjs Windows Cross-Drive, Path Traversal & Casual Lock Guards
// ============================================================================
test('Security #2: skin-loader blocks Windows cross-drive paths, parent traversal, escaped assetsDir & retired clips', () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'ktn-sec-skin-'));
  try {
    const skinsRoot = join(tmpDir, 'skins');
    const evilDir = join(skinsRoot, 'evil');
    mkdirSync(join(evilDir, 'assets'), { recursive: true });

    const outsideFile = join(tmpDir, 'secret-outside.png');
    writeFileSync(outsideFile, Buffer.from([1, 2, 3, 4]));
    writeFileSync(join(evilDir, 'assets', 'legit.png'), Buffer.from([9, 8, 7, 6]));

    writeFileSync(
      join(evilDir, 'skin.json'),
      JSON.stringify({
        id: 'evil',
        name: { zh: 'Evil', ja: 'Evil' },
        actions: {
          idle: { image: 'C:\\Windows\\win.ini' },
          walk: { image: 'D:\\Windows\\win.ini' },
          pout: { image: '..\\..\\secret-outside.png' },
          dangle: { image: outsideFile },
          happy_pat: { image: 'legit.png' }
        }
      })
    );

    const loaded = loadSkinPack(skinsRoot, 'evil');
    assert.equal(loaded.actions.idle.imageUrl, null, 'cross-drive C:\\ path must be rejected');
    assert.equal(loaded.actions.walk.imageUrl, null, 'cross-drive D:\\ path must be rejected');
    assert.equal(loaded.actions.pout.imageUrl, null, 'parent traversal ..\\ must be rejected');
    assert.equal(loaded.actions.dangle.imageUrl, null, 'absolute outside path must be rejected');
    assert.ok(loaded.actions.happy_pat.imageUrl?.startsWith('ktn-skin://evil/'), 'legitimate asset inside skinRoot must load');
    assert.equal(loaded.staticRoutes.size, 1);

    // Escaped assetsDir outside skinRoot must not be enumerated or served
    const evilDir2 = join(skinsRoot, 'evil_dir');
    mkdirSync(evilDir2, { recursive: true });
    writeFileSync(
      join(evilDir2, 'skin.json'),
      JSON.stringify({
        id: 'evil_dir',
        assetsDir: 'C:\\Windows',
        memesDir: '..\\..',
        actions: { idle: { image: 'win.ini' } }
      })
    );
    const loaded2 = loadSkinPack(skinsRoot, 'evil_dir');
    assert.equal(loaded2.staticRoutes.size, 0);
    assert.equal(loaded2.actions.idle.imageUrl, null);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }

  // Real project skins dir: listSkins hides plush, plush falls back to casual, retired clips skipped
  const repoSkinsDir = join(PROJECT_ROOT, 'skins');
  assert.deepEqual(listSkins(repoSkinsDir).map((s) => s.id), ['casual']);
  assert.equal(loadSkinPack(repoSkinsDir, 'plush').id, 'casual');
  const casual = loadCasualSkinPack(repoSkinsDir);
  for (const retiredAct of RETIRED_ACTION_IDS) {
    assert.equal(retiredAct in casual.actions, false, `retired clip ${retiredAct} must not leak into casual.actions`);
  }
  assert.ok(!casual.pools.categories.some((c) => c.id === '自定义动画'));
});

// ============================================================================
// 3. Packaging & Electron Security Baseline Guards (3 Windows, Casual + Voice-Pack)
// ============================================================================
test('Security #3: packaging ships only skins/casual + voice-pack, portable script hygiene, tray unpackAsarPath, 3-window sandbox & strict CSP', () => {
  // 3a. package.json extraResources ships skins/casual (not skins/plush or whole skins/) and voice-pack
  const pkg = JSON.parse(readFileSync(join(PROJECT_ROOT, 'package.json'), 'utf8'));
  const extra = pkg?.build?.extraResources || [];
  assert.ok(
    extra.some((r) => r.from === 'skins/casual' && r.to === 'skins/casual'),
    'package.json build.extraResources must package skins/casual'
  );
  assert.ok(
    !extra.some((r) => r.from === 'skins' || r.from === 'skins/plush'),
    'package.json build.extraResources must not package skins/plush or entire skins directory'
  );
  assert.ok(
    extra.some((r) => r.from === 'voice-pack' && r.to === 'voice-pack'),
    'package.json build.extraResources must include voice-pack'
  );

  // 3b. scripts/build-portable.mjs copies only skins/casual + voice-pack, uses os.tmpdir(), no global python, prunes Chromium locales
  const buildScript = readFileSync(join(PROJECT_ROOT, 'scripts', 'build-portable.mjs'), 'utf8');
  assert.ok(buildScript.includes("'skins', 'casual'") || buildScript.includes('skins/casual'), 'build-portable.mjs must copy skins/casual');
  assert.ok(!buildScript.includes("cpSync(path.join(ROOT, 'skins'),"), 'build-portable.mjs must not copy entire skins directory');
  assert.ok(buildScript.includes('voice-pack'), 'build-portable.mjs must retain voice-pack');
  assert.match(buildScript, /from\s+['"]node:os['"]/, 'build-portable.mjs must import tmpdir from node:os');
  assert.ok(buildScript.includes('tmpdir()'), 'build-portable.mjs must stage rcedit in os.tmpdir()');
  assert.doesNotMatch(buildScript, /execFileSync\(\s*['"]python['"]/, 'build-portable.mjs must not depend on global python');
  assert.ok(buildScript.includes('Compress-Archive'), 'build-portable.mjs must package ZIP via PowerShell Compress-Archive');
  assert.ok(buildScript.includes('zh-cn.pak') && buildScript.includes('ja.pak') && buildScript.includes('en-us.pak'));

  // 3c. tray.mjs uses unpackAsarPath
  const traySrc = readFileSync(join(PROJECT_ROOT, 'src', 'main', 'tray.mjs'), 'utf8');
  assert.ok(traySrc.includes('unpackAsarPath'), 'tray.mjs must resolve tray icons through unpackAsarPath');

  // 3d. window-manager.mjs enables sandbox: true on all 3 BrowserWindows (petWin, chatWin, settingsWin) & navigation/webview guards
  const wmSrc = readFileSync(join(PROJECT_ROOT, 'src', 'main', 'window-manager.mjs'), 'utf8');
  const wmCodeLines = wmSrc.split(/\r?\n/).filter((l) => !l.trim().startsWith('*') && !l.trim().startsWith('//'));
  const sandboxTrueCount = wmCodeLines.filter((l) => /sandbox:\s*true/.test(l)).length;
  assert.equal(sandboxTrueCount, 3, `expected sandbox: true on all 3 BrowserWindows, found ${sandboxTrueCount}`);
  assert.equal(wmCodeLines.filter((l) => /sandbox:\s*false/.test(l)).length, 0, 'window-manager.mjs must not disable sandbox');
  assert.ok(wmSrc.includes('setWindowOpenHandler'), 'window-manager.mjs must deny window.open');
  assert.ok(wmSrc.includes("'will-navigate'"), 'window-manager.mjs must lock will-navigate');
  assert.ok(wmSrc.includes("'will-attach-webview'"), 'window-manager.mjs must block webview attachment');
  for (const banned of ['preload-toy', 'toyWin', 'setActiveToy', 'broadcastFlightStates', 'relayCollision']) {
    assert.ok(!wmSrc.includes(banned), `window-manager.mjs must not contain retired symbol ${banned}`);
  }

  // 3e. All 3 renderer HTML pages enforce Content-Security-Policy
  for (const htmlFile of ['index.html', 'chat.html', 'settings.html']) {
    const html = readFileSync(join(PROJECT_ROOT, 'src', 'renderer', htmlFile), 'utf8');
    assert.match(html, /http-equiv=["']Content-Security-Policy["']/i, `${htmlFile} must declare Content-Security-Policy`);
  }
});

// ============================================================================
// 4. Multi-Monitor / DPI / Concurrency / Resource Protection
// ============================================================================
test('Infra #4: stacked monitors floor, L-shaped display projection, norm position restore, DPI probe cleanup, config-store hardening, notify dedup, irodori safety, anim-player resume & zero-particle skip', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'ktn-infra-'));
  try {
    // 4a. Stacked monitors (upper monitor y=-1080..0, lower y=0..1080): gravity lands pet cleanly on upper monitor floor
    const stackedAreas = [
      { id: 10, x: 0, y: 0, width: 1920, height: 1040 },    // upper (hull-relative y=0)
      { id: 20, x: 0, y: 1040, width: 1920, height: 1040 }  // lower (hull-relative y=1040)
    ];
    const phys = createPlushPhysics({
      x: 400,
      y: 200,
      size: 200,
      areas: stackedAreas,
      panels: stackedAreas,
      confineToScreen: false,
      physics: { gravity: 1400, bounceRestitution: 0.42 }
    });
    phys.launch(0, 100);
    for (let i = 0; i < 180; i++) phys.step(1 / 60);
    const landed = phys.getState();
    assert.ok(
      landed.y >= 835 && landed.y <= 845,
      `pet on upper stacked monitor must land on upper floor (~840), got y=${landed.y}`
    );

    // 4b. L-shaped multi-monitor projection eliminates dead void while permitting seam crossing
    const areasL = [
      { id: 1, x: 0, y: 0, width: 1920, height: 1080 },
      { id: 2, x: 1920, y: 0, width: 1920, height: 1440 }
    ];
    const voidProj = projectPetBoundsToDisplay(600, 1320, 220, areasL);
    assert.equal(voidProj.displayId, 1, 'void below monitor 1 must project onto monitor 1');
    assert.ok(voidProj.y <= 1080 - 56, `projected y must remain visible on monitor 1, got ${voidProj.y}`);
    const seamProj = projectPetBoundsToDisplay(1850, 500, 220, areasL);
    assert.equal(seamProj.x, 1850, 'straddling interior seam must not clamp');

    // 4c. serializePetPosition / restorePetPosition survives monitor topology shift (adding negative-x left display)
    const geoSingle = buildDesktopGeometry(
      [{ id: 1, scaleFactor: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1040 } }],
      1,
      1
    );
    const savedNorm = serializePetPosition(1200, 820, 220, geoSingle);
    assert.equal(savedNorm.space, 'display-norm');
    assert.equal(savedNorm.displayId, 1);

    const geoWithLeft = buildDesktopGeometry(
      [
        { id: 2, scaleFactor: 1, bounds: { x: -1920, y: 0, width: 1920, height: 1080 }, workArea: { x: -1920, y: 0, width: 1920, height: 1040 } },
        { id: 1, scaleFactor: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1040 } }
      ],
      1,
      1
    );
    const restored = restorePetPosition(savedNorm, 220, geoWithLeft);
    assert.ok(Math.abs(restored.x - (1920 + 1200)) < 1, `expected restored x near 3120, got ${restored.x}`);
    assert.ok(Math.abs(restored.y - 820) < 1, `expected restored y near 820, got ${restored.y}`);
    assert.equal(isInBottomTaskbarStrip({ x: 500, y: 1078 }, geoSingle, 1, 4), true);
    assert.equal(isInBottomTaskbarStrip({ x: 500, y: 980 }, geoSingle, 1, 4), false);

    // 4d. DPI stale probe dir cleanup removes dead PID dirs and spares active PID
    const fakeTmp = join(tmpDir, 'dpi-tmp');
    mkdirSync(join(fakeTmp, 'ktn-dpi-probe-999998-1000-dead'), { recursive: true });
    mkdirSync(join(fakeTmp, `ktn-dpi-probe-${process.pid}-1000-live`), { recursive: true });
    assert.equal(cleanupStaleProbeDirs(fakeTmp), 1);
    assert.equal(existsSync(join(fakeTmp, 'ktn-dpi-probe-999998-1000-dead')), false);
    assert.equal(existsSync(join(fakeTmp, `ktn-dpi-probe-${process.pid}-1000-live`)), true);

    // 4e. Topmost watchdog uses 'floating' level and respects suppression callback
    assert.equal(DEFAULT_TOPMOST_LEVEL, 'floating');
    let topmostCalls = 0;
    let suppressed = true;
    const wd = createTopmostWatchdog(
      () => ({
        isDestroyed: () => false,
        isVisible: () => true,
        setAlwaysOnTop: (_on, lvl) => {
          assert.equal(lvl, 'floating');
          topmostCalls += 1;
        }
      }),
      () => true,
      5000,
      false,
      { shouldSuppress: () => suppressed }
    );
    wd.enforce();
    assert.equal(topmostCalls, 0);
    suppressed = false;
    wd.enforce();
    assert.equal(topmostCalls, 1);

    // 4f. config-store: non-object JSON backup, single-pet casual lock + live position preservation, exact stripMaskedSecrets, portable data/
    for (const badJson of ['null', '[]']) {
      const badDir = join(tmpDir, `cfg-${badJson === 'null' ? 'null' : 'arr'}`);
      mkdirSync(badDir, { recursive: true });
      writeFileSync(join(badDir, 'config.json'), badJson, 'utf8');
      const store = createConfigStore(badDir);
      assert.equal(store.isCorruptLoad(), true, `non-object JSON (${badJson}) must flag corruptLoad`);
      assert.ok(readdirSync(badDir).some((f) => f.includes('.corrupt.')), `expected .corrupt backup for ${badJson}`);
      // Background write must not overwrite backed-up corrupt config
      store.update({ language: 'ja' }, { background: true });
      assert.equal(readFileSync(join(badDir, 'config.json'), 'utf8'), badJson);
      store.dispose();
    }

    const liveDir = join(tmpDir, 'cfg-live');
    const liveStore = createConfigStore(liveDir);
    liveStore.updatePet('main', { position: { space: 'display-norm', displayId: 1, normX: 0.42, normY: 0.77 } });
    // Settings save with stale position & retired skin lock preserves live position and enforces casual single pet
    const afterSettings = liveStore.update(
      {
        pets: [
          { id: 'main', skin: 'plush', size: 240, position: { space: 'hull', x: 0, y: 0 } },
          { id: 'extra', skin: 'casual', size: 200 }
        ]
      },
      { preservePositions: true }
    );
    assert.equal(afterSettings.pets.length, 1);
    assert.equal(afterSettings.pets[0].id, 'main');
    assert.equal(afterSettings.pets[0].skin, 'casual');
    assert.equal(afterSettings.pets[0].size, 240);
    assert.equal(afterSettings.pets[0].position.normX, 0.42);
    assert.equal(afterSettings.pets[0].position.normY, 0.77);
    liveStore.dispose();

    const mergedById = mergePetsById(
      [{ id: 'main', size: 220, position: { space: 'display-norm', displayId: 1, normX: 0.25, normY: 0.5 } }],
      [{ id: 'main', size: 260 }]
    );
    assert.equal(mergedById[0].position.normX, 0.25);

    const storedCfg = { ai: { apiKey: 'sk-stored123456789' } };
    const strippedMask = stripMaskedSecrets({ ai: { apiKey: maskSecret(storedCfg.ai.apiKey) } }, storedCfg);
    assert.equal('apiKey' in strippedMask.ai, false, 'unchanged masked placeholder must be stripped');
    const preservedReal = stripMaskedSecrets({ ai: { apiKey: 'sk-brand***new***key' } }, storedCfg);
    assert.equal(preservedReal.ai.apiKey, 'sk-brand***new***key', 'real key containing *** must be preserved');

    const portableApp = join(tmpDir, 'portable-app');
    mkdirSync(join(portableApp, 'data'), { recursive: true });
    const portInfo = resolvePortableDataDir({ defaultUserDataDir: join(tmpDir, 'appdata'), appDir: portableApp, env: {} });
    assert.equal(portInfo.portable, true);
    assert.equal(portInfo.dir, join(portableApp, 'data'));

    // 4g. notify-service deduplication when pet is visible + clean { category, petId } click payload
    const shownToasts = [];
    class FakeNotification {
      constructor(opts) { this.opts = opts; this.handlers = {}; }
      static isSupported() { return true; }
      on(ev, fn) { this.handlers[ev] = fn; }
      show() { shownToasts.push(this); }
    }
    let clicked = null;
    const notifySvc = createNotifyService({
      NotificationCtor: FakeNotification,
      isPetVisible: () => true,
      onClick: (payload) => { clicked = payload; }
    });
    notifySvc.notify({ title: 'Kotone', body: 'duplicate', category: 'care', petId: 'main' });
    assert.equal(shownToasts.length, 0, 'non-urgent toast suppressed while pet bubble is visible');
    notifySvc.notify({ title: 'Kotone', body: 'forced', category: 'care', petId: 'main', force: true });
    assert.equal(shownToasts.length, 1);
    shownToasts[0].handlers.click();
    assert.deepEqual(clicked, { category: 'care', petId: 'main' });

    // 4h. irodori-manager: validateIrodoriLaunchPaths rejects cmd.exe & stop() cancels in-flight probeHealth spawn
    const fakeCmd = join(tmpDir, 'cmd.exe');
    const fakeBat = join(tmpDir, 'launch.bat');
    const fakePyScript = join(tmpDir, 'server_fastapi.py');
    writeFileSync(fakeCmd, 'stub');
    writeFileSync(fakeBat, 'stub');
    writeFileSync(fakePyScript, 'print("ok")');
    assert.equal(validateIrodoriLaunchPaths({ pythonPath: fakeCmd, serverScript: fakePyScript }).ok, false);
    assert.equal(validateIrodoriLaunchPaths({ pythonPath: process.execPath, serverScript: fakeBat }).ok, false);
    assert.equal(validateIrodoriLaunchPaths({ pythonPath: process.execPath, serverScript: fakePyScript }).ok, true);

    const hangServer = http.createServer(() => { /* intentionally hang */ });
    await new Promise((r) => hangServer.listen(0, '127.0.0.1', r));
    const hangPort = hangServer.address().port;
    const raceSentinel = join(tmpDir, 'should-never-spawn.flag');
    const raceScript = join(tmpDir, 'race-trap.mjs');
    writeFileSync(raceScript, `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(raceSentinel)}, '1');`);
    const mgr = createIrodoriManager({ baseDir: tmpDir, logger: { info() {}, warn() {} }, probeTimeoutMs: 5000 });
    try {
      const startP = mgr.ensureStarted({
        irodoriUrl: `http://127.0.0.1:${hangPort}`,
        irodoriPythonPath: process.execPath,
        irodoriServerScript: raceScript
      });
      await new Promise((r) => setTimeout(r, 50));
      await mgr.stop();
      const st = await startP;
      assert.equal(st.state, 'stopped');
      assert.equal(existsSync(raceSentinel), false, 'stop() during probeHealth must cancel spawn via stopGeneration');
    } finally {
      hangServer.close();
      hangServer.closeAllConnections?.();
    }

    // 4i. anim-player: resume() after non-looping video reached end triggers onClipEnded (no permanent freeze)
    const makeMockClassList = () => {
      const set = new Set();
      return {
        add: (...cls) => cls.forEach((c) => set.add(c)),
        remove: (...cls) => cls.forEach((c) => set.delete(c)),
        contains: (c) => set.has(c)
      };
    };
    const makeMockVideo = () => {
      const listeners = new Map();
      return {
        hidden: true,
        loop: false,
        src: '',
        currentTime: 0,
        duration: 4,
        readyState: 0,
        paused: true,
        ended: false,
        playbackRate: 1,
        classList: makeMockClassList(),
        addEventListener(type, fn) { listeners.set(type, fn); },
        removeEventListener(type, fn) { if (listeners.get(type) === fn) listeners.delete(type); },
        emit(type) { listeners.get(type)?.(); },
        load() {},
        pause() { this.paused = true; },
        play() { this.paused = false; return Promise.resolve(); },
        requestVideoFrameCallback(cb) { this._vfc = cb; }
      };
    };
    const vA = makeMockVideo();
    const vB = makeMockVideo();
    const endedClips = [];
    const player = createAnimPlayer({
      videoA: vA,
      videoB: vB,
      imageEl: { hidden: true, src: '', onerror: null },
      sheetCanvas: { hidden: true, getContext: () => ({}) },
      proceduralEl: { hidden: true, innerHTML: '' },
      onClipEnded: (id) => endedClips.push(id)
    });
    player.setSkin({
      id: 'test-resume',
      actions: {
        happy_pat: { mode: 'video', videoUrl: 'ktn-skin://test/happy_pat.webm', loop: false }
      }
    });
    player.setAction('happy_pat');
    vB.readyState = 4;
    vB.duration = 4;
    vB.currentTime = 1.0;
    vB.emit('loadeddata');
    await new Promise((r) => setTimeout(r, 10));
    vB._vfc?.();

    // Pause while hidden/locked, simulate clip reaching end before resume
    player.pause();
    vB.currentTime = 3.99;
    vB.ended = true;
    player.resume();
    assert.ok(endedClips.includes('happy_pat'), 'resume() on ended non-looping clip must fire onClipEnded');
    player.destroy();

    // 4j. particles.mjs: zero-particle steady state skips redundant clearRect calls
    let clearCount = 0;
    const fakeCtx = {
      save() {},
      restore() {},
      setTransform() {},
      clearRect() { clearCount += 1; }
    };
    const ps = createParticleSystem({ width: 320, height: 240, style: {}, getContext: () => fakeCtx });
    ps.stepAndRender(0.016); // initial dirty clear
    assert.equal(clearCount, 1);
    ps.stepAndRender(0.016); // clean steady-state -> 0 clearRect
    ps.stepAndRender(0.016);
    assert.equal(clearCount, 1, 'steady-state 0 particles must skip redundant clearRect');
    ps.markDirty();
    ps.stepAndRender(0.016); // dirty again -> 1 clear
    assert.equal(clearCount, 2);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
