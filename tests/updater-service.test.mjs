import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

import { DEFAULT_CONFIG } from '../src/core/constants.mjs';
import { buildPetMenuTemplate } from '../src/core/menu-builder.mjs';
import {
  buildWindowsApplierSpawnSpec,
  buildWindowsApplyScript,
  compareSemver,
  computeDeltaPlan,
  createUpdaterService,
  isAllowedUpdateUrl,
  normalizeSafeUpdateRelPath,
  validateManifest
} from '../src/main/services/updater-service.mjs';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const PROJECT_ROOT = resolve(__dirname, '..');

function sha256(data) {
  return createHash('sha256').update(data).digest('hex');
}

function makeResponse(bodyBuf, { status = 200, url = '' } = {}) {
  const bytes = Buffer.isBuffer(bodyBuf) ? bodyBuf : Buffer.from(bodyBuf);
  return {
    ok: status >= 200 && status < 300,
    status,
    url,
    async arrayBuffer() {
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    }
  };
}

test('Updater #1: semver compare, strict resources/ path jail & HTTPS GitHub-only URL allowlist', () => {
  assert.equal(compareSemver('0.3.5', '0.3.4'), 1);
  assert.equal(compareSemver('v0.3.5', '0.3.5'), 0);
  assert.equal(compareSemver('0.3.4', '0.10.0'), -1);
  assert.equal(compareSemver('1.0.0', '0.99.99'), 1);

  // Allowed relative paths
  assert.equal(normalizeSafeUpdateRelPath('resources/app.asar'), 'resources/app.asar');
  assert.equal(normalizeSafeUpdateRelPath('resources\\skins\\casual\\skin.json'), 'resources/skins/casual/skin.json');
  assert.equal(normalizeSafeUpdateRelPath('resources/voice-pack/manifest.json'), 'resources/voice-pack/manifest.json');
  assert.equal(normalizeSafeUpdateRelPath('resources/app.asar.unpacked/src/renderer/assets/icon.ico'), 'resources/app.asar.unpacked/src/renderer/assets/icon.ico');

  // Disallowed / traversal / user-data paths MUST be rejected
  for (const bad of [
    'data/config.json',
    'ktn-pet.exe',
    '../evil.dll',
    'resources/../ktn-pet.exe',
    'resources/skins/casual/../../data/config.json',
    '/resources/app.asar',
    'C:/Windows/System32/cmd.exe',
    'resources/app.asar\0.txt',
    'resources/other/file.bin'
  ]) {
    assert.equal(normalizeSafeUpdateRelPath(bad), null, `unsafe path must be rejected: ${bad}`);
  }

  // Strict HTTPS GitHub-only host allowlist
  assert.equal(isAllowedUpdateUrl('https://github.com/GiOly/ktn_nuinui_vpet/releases/latest/download/update-manifest.json'), true);
  assert.equal(isAllowedUpdateUrl('https://raw.githubusercontent.com/GiOly/ktn_nuinui_vpet/v0.3.5/skins/casual/skin.json'), true);
  assert.equal(isAllowedUpdateUrl('https://objects.githubusercontent.com/github-production-release-asset/1234'), true);
  assert.equal(isAllowedUpdateUrl('https://release-assets.githubusercontent.com/github-production-release-asset/5678'), true);

  for (const badUrl of [
    'http://github.com/GiOly/ktn_nuinui_vpet/releases/latest/download/update-manifest.json',
    'https://github.com/evil/repo/releases/download/v1/app.asar.gz',
    'https://raw.githubusercontent.com/evil/repo/main/file.bin',
    'https://evil.example.com/update-manifest.json',
    'file:///C:/Windows/win.ini'
  ]) {
    assert.equal(isAllowedUpdateUrl(badUrl), false, `untrusted URL must be rejected: ${badUrl}`);
  }

  assert.throws(() => validateManifest({
    schemaVersion: 1,
    version: '0.3.5',
    files: [{ path: 'data/config.json', sha256: 'a'.repeat(64), url: 'https://github.com/GiOly/ktn_nuinui_vpet/releases/download/v0.3.5/x' }]
  }), /非法文件路径/);
});

test('Updater #2: SHA-256 delta plan downloads only changed files, detects deletions, verifies gzip & refuses tampered hash', async () => {
  const rootTmp = mkdtempSync(join(tmpdir(), 'ktn-upd-delta-'));
  const installDir = join(rootTmp, '藤田ことね (v0.3.4) [便携版] & 100%');
  const userDataDir = join(installDir, 'data');
  try {
    mkdirSync(join(installDir, 'resources', 'skins', 'casual', 'assets'), { recursive: true });
    mkdirSync(join(installDir, 'resources', 'voice-pack'), { recursive: true });
    mkdirSync(userDataDir, { recursive: true });

    const oldAsar = Buffer.from('OLD_ASAR_V034');
    const newAsar = Buffer.from('NEW_ASAR_V035_SUPER_CLEAN_DELTA_CONTENT');
    const newAsarGz = gzipSync(newAsar, { level: 9 });
    const unchangedSkinJson = Buffer.from('{"id":"casual","version":1}\n');
    const oldWebm = Buffer.from('OLD_GLOWSTICK_WEBM');
    const newWebm = Buffer.from('NEW_REKEYED_GLOWSTICK_WEBM_V035');
    const retiredWebm = Buffer.from('RETIRED_OLD_FILE');

    writeFileSync(join(installDir, 'ktn-pet.exe'), 'FAKE_EXE');
    writeFileSync(join(installDir, 'resources', 'app.asar'), oldAsar);
    writeFileSync(join(installDir, 'resources', 'skins', 'casual', 'skin.json'), unchangedSkinJson);
    writeFileSync(join(installDir, 'resources', 'skins', 'casual', 'assets', 'wave_glowstick.webm'), oldWebm);
    writeFileSync(join(installDir, 'resources', 'skins', 'casual', 'assets', 'retired_old.webm'), retiredWebm);
    writeFileSync(join(userDataDir, 'config.json'), '{"user":"keep-me"}');

    const manifest = {
      schemaVersion: 1,
      version: '0.3.5',
      tag: 'v0.3.5',
      minElectronMajor: 35,
      releaseUrl: 'https://github.com/GiOly/ktn_nuinui_vpet/releases/tag/v0.3.5',
      fullZipUrl: 'https://github.com/GiOly/ktn_nuinui_vpet/releases/download/v0.3.5/ktn-pet-v0.3.5-win-x64-portable.zip',
      notes: 'Delta test release',
      files: [
        {
          path: 'resources/app.asar',
          sha256: sha256(newAsar),
          size: newAsar.length,
          encoding: 'gzip',
          downloadSize: newAsarGz.length,
          downloadSha256: sha256(newAsarGz),
          url: 'https://github.com/GiOly/ktn_nuinui_vpet/releases/download/v0.3.5/ktn-pet-app.asar.gz'
        },
        {
          path: 'resources/skins/casual/skin.json',
          sha256: sha256(unchangedSkinJson),
          size: unchangedSkinJson.length,
          encoding: 'identity',
          downloadSize: unchangedSkinJson.length,
          downloadSha256: sha256(unchangedSkinJson),
          url: 'https://raw.githubusercontent.com/GiOly/ktn_nuinui_vpet/v0.3.5/skins/casual/skin.json'
        },
        {
          path: 'resources/skins/casual/assets/wave_glowstick.webm',
          sha256: sha256(newWebm),
          size: newWebm.length,
          encoding: 'identity',
          downloadSize: newWebm.length,
          downloadSha256: sha256(newWebm),
          url: 'https://raw.githubusercontent.com/GiOly/ktn_nuinui_vpet/v0.3.5/skins/casual/assets/wave_glowstick.webm'
        }
      ]
    };

    const plan = computeDeltaPlan({ manifest, installDir, currentElectronMajor: 35 });
    assert.equal(plan.requiresFullPackage, false);
    assert.deepEqual(
      plan.changedFiles.map((f) => f.path),
      ['resources/app.asar', 'resources/skins/casual/assets/wave_glowstick.webm'],
      'unchanged skin.json must be skipped in delta plan'
    );
    assert.deepEqual(
      plan.deletions,
      ['resources/skins/casual/assets/retired_old.webm'],
      'obsolete file under resources/skins/casual should be queued for cleanup without touching data/'
    );

    // Electron major bump triggers requiresFullPackage=true
    const majorBumpPlan = computeDeltaPlan({
      manifest: { ...manifest, minElectronMajor: 36 },
      installDir,
      currentElectronMajor: 35
    });
    assert.equal(majorBumpPlan.requiresFullPackage, true);

    // Full check -> download -> verify staging + spawned applier args (with mock fetch & spawn)
    const fetchedUrls = [];
    let tamperAsar = false;
    const mockFetch = async (url) => {
      fetchedUrls.push(url);
      if (url.endsWith('update-manifest.json')) {
        return makeResponse(JSON.stringify(manifest), { url });
      }
      if (url.endsWith('ktn-pet-app.asar.gz')) {
        const body = tamperAsar ? gzipSync(Buffer.from('EVIL_TAMPERED_ASAR')) : newAsarGz;
        return makeResponse(body, { url: 'https://objects.githubusercontent.com/release-asset/asar-gz' });
      }
      if (url.endsWith('wave_glowstick.webm')) {
        return makeResponse(newWebm, { url });
      }
      return makeResponse('not found', { status: 404, url });
    };

    const spawnCalls = [];
    let exitedForUpdate = false;
    const svc = createUpdaterService({
      currentVersion: '0.3.4',
      electronVersion: '35.7.5',
      installDir,
      userDataDir,
      exePath: join(installDir, 'ktn-pet.exe'),
      isPackaged: true,
      platform: 'win32',
      fetchImpl: mockFetch,
      spawnImpl: (cmd, args, opts) => {
        spawnCalls.push({ cmd, args, opts });
        return { unref() {} };
      }
    });

    const checked = await svc.checkForUpdates();
    assert.equal(checked.status, 'available');
    assert.equal(checked.latestVersion, '0.3.5');
    assert.equal(checked.changedFileCount, 2);
    assert.equal(checked.deletionCount, 1);

    // Tampered download MUST fail SHA-256 verification and clean staging
    tamperAsar = true;
    const tamperedRes = await svc.downloadUpdate();
    assert.equal(tamperedRes.status, 'error');
    assert.match(tamperedRes.error, /SHA-256/);
    assert.equal(existsSync(join(userDataDir, 'update-staging')), false, 'failed download must wipe staging dir');

    // Clean download succeeds, stages exact bytes & writes UTF-8 plan + BOM PS1
    tamperAsar = false;
    await svc.checkForUpdates();
    const dlRes = await svc.downloadUpdate();
    assert.equal(dlRes.status, 'ready');
    assert.equal(dlRes.progress, 1);
    assert.equal(
      fetchedUrls.some((u) => u.endsWith('skin.json')),
      false,
      'unchanged skin.json must never be fetched over the network'
    );
    assert.deepEqual(readFileSync(join(userDataDir, 'update-staging', 'files', 'resources', 'app.asar')), newAsar);
    assert.deepEqual(readFileSync(join(userDataDir, 'update-staging', 'files', 'resources', 'skins', 'casual', 'assets', 'wave_glowstick.webm')), newWebm);

    // Apply triggers detached hidden cmd.exe -> PowerShell applier & onBeforeExit callback
    const applyRes = svc.applyUpdateAndRestart({ onBeforeExit: () => { exitedForUpdate = true; } });
    assert.equal(applyRes.ok, true);
    assert.equal(exitedForUpdate, true);
    assert.equal(spawnCalls.length, 1);
    assert.match(spawnCalls[0].cmd, /cmd\.exe$/i, 'Windows applier must bootstrap via cmd.exe /c start "" /b so PowerShell 5.1 does not exit on DETACHED_PROCESS');
    assert.ok(spawnCalls[0].args.includes('/d') && spawnCalls[0].args.includes('/c') && spawnCalls[0].args.includes('start') && spawnCalls[0].args.includes('/b'));
    assert.equal(spawnCalls[0].opts.detached, true);
    assert.equal(spawnCalls[0].opts.windowsHide, true);
    assert.equal(spawnCalls[0].opts.windowsVerbatimArguments, true);
    assert.equal(spawnCalls[0].opts.env.KTN_UPD_SCRIPT, join(userDataDir, 'update-staging', 'apply-update.ps1'));
    assert.equal(spawnCalls[0].opts.env.KTN_UPD_PLAN, join(userDataDir, 'update-staging', 'apply-plan.json'));

    // Also verify buildWindowsApplierSpawnSpec directly
    const directSpec = buildWindowsApplierSpawnSpec({
      scriptPath: join(userDataDir, 'update-staging', 'apply-update.ps1'),
      planPath: join(userDataDir, 'update-staging', 'apply-plan.json')
    });
    assert.match(directSpec.options.env.KTN_UPD_PS, /powershell\.exe$/i);

    // On Windows, execute the ACTUAL PowerShell 5.1 applier against the CJK + brackets + & + % torture folder!
    if (process.platform === 'win32') {
      const planPath = join(userDataDir, 'update-staging', 'apply-plan.json');
      const scriptPath = join(userDataDir, 'update-staging', 'apply-update.ps1');
      // Point parentPid=0 & exePath="" in this isolated dry run so PS applies immediately without relaunching fake exe
      const planJson = JSON.parse(readFileSync(planPath, 'utf8'));
      planJson.parentPid = 0;
      planJson.exePath = '';
      writeFileSync(planPath, JSON.stringify(planJson, null, 2), 'utf8');

      execFileSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, '-PlanPath', planPath],
        { stdio: 'pipe' }
      );

      // Verify atomic file swap, deletion, data preservation, and just-updated.json marker!
      assert.deepEqual(readFileSync(join(installDir, 'resources', 'app.asar')), newAsar, 'app.asar must be atomically replaced');
      assert.deepEqual(readFileSync(join(installDir, 'resources', 'skins', 'casual', 'assets', 'wave_glowstick.webm')), newWebm, 'changed webm must be replaced');
      assert.deepEqual(readFileSync(join(installDir, 'resources', 'skins', 'casual', 'skin.json')), unchangedSkinJson, 'unchanged file must remain untouched');
      assert.equal(existsSync(join(installDir, 'resources', 'skins', 'casual', 'assets', 'retired_old.webm')), false, 'retired file must be deleted');
      assert.equal(readFileSync(join(userDataDir, 'config.json'), 'utf8'), '{"user":"keep-me"}', 'portable data/config.json must NEVER be touched');

      const marker = svc.consumeJustUpdated();
      assert.equal(marker?.fromVersion, '0.3.4');
      assert.equal(marker?.toVersion, '0.3.5');
      assert.equal(svc.consumeJustUpdated(), null, 'consumeJustUpdated must be one-shot');
    }
  } finally {
    rmSync(rootTmp, { recursive: true, force: true });
  }
});

test('Updater #3: PowerShell applier automatically rolls back on SHA-256 mismatch & UI/menu/IPC contracts are wired', () => {
  if (process.platform === 'win32') {
    const rootTmp = mkdtempSync(join(tmpdir(), 'ktn-upd-rollback-'));
    const installDir = join(rootTmp, 'ことね回滚测试');
    const userDataDir = join(installDir, 'data');
    const stagingDir = join(userDataDir, 'update-staging');
    const stagingFilesDir = join(stagingDir, 'files');
    const backupDir = join(userDataDir, 'update-backup');
    try {
      mkdirSync(join(installDir, 'resources'), { recursive: true });
      mkdirSync(join(stagingFilesDir, 'resources'), { recursive: true });

      const originalAsar = Buffer.from('ORIGINAL_GOOD_ASAR');
      writeFileSync(join(installDir, 'resources', 'app.asar'), originalAsar);
      writeFileSync(join(stagingFilesDir, 'resources', 'app.asar'), Buffer.from('CORRUPT_STAGED_BYTES'));

      const planPath = join(stagingDir, 'apply-plan.json');
      const scriptPath = join(stagingDir, 'apply-update.ps1');
      writeFileSync(planPath, JSON.stringify({
        parentPid: 0,
        installDir,
        stagingDir,
        stagingFilesDir,
        backupDir,
        exePath: '',
        userDataDir,
        fromVersion: '0.3.4',
        toVersion: '0.3.5',
        notes: '',
        files: [{ path: 'resources/app.asar', sha256: '0'.repeat(64) }],
        deletions: []
      }, null, 2), 'utf8');
      writeFileSync(scriptPath, `\uFEFF${buildWindowsApplyScript()}`, 'utf8');

      execFileSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, '-PlanPath', planPath],
        { stdio: 'pipe' }
      );

      assert.deepEqual(
        readFileSync(join(installDir, 'resources', 'app.asar')),
        originalAsar,
        'failed post-copy hash check must automatically roll back original app.asar'
      );
      assert.equal(existsSync(join(userDataDir, 'just-updated.json')), false, 'failed update must not write just-updated.json');
      assert.equal(existsSync(join(userDataDir, 'update-apply-error.log')), true, 'failed update must log rollback reason');
    } finally {
      rmSync(rootTmp, { recursive: true, force: true });
    }
  }

  // Menu, config, packager, preload & settings wiring assertions
  assert.equal(DEFAULT_CONFIG.updates.autoCheck, true);
  const menuAvail = buildPetMenuTemplate({
    config: DEFAULT_CONFIG,
    runtime: { sleeping: false },
    updateState: { status: 'available', currentVersion: '0.3.4', latestVersion: '0.3.5' },
    activeSkin: null,
    visible: true,
    handlers: {}
  });
  const updItem = menuAvail.find((i) => i.id === 'check-update');
  assert.ok(updItem && updItem.label.includes('v0.3.5'), `menu must surface available version: ${updItem?.label}`);

  const menuReady = buildPetMenuTemplate({
    config: DEFAULT_CONFIG,
    runtime: { sleeping: false },
    updateState: { status: 'ready', currentVersion: '0.3.4', latestVersion: '0.3.5' },
    activeSkin: null,
    visible: true,
    handlers: {}
  });
  assert.ok(menuReady.find((i) => i.id === 'check-update')?.label.includes('重启升级'), 'ready update menu must prompt restart');

  const preloadSrc = readFileSync(join(PROJECT_ROOT, 'src', 'main', 'preload.cjs'), 'utf8');
  const mainSrc = readFileSync(join(PROJECT_ROOT, 'src', 'main', 'index.mjs'), 'utf8');
  const updaterSrc = readFileSync(join(PROJECT_ROOT, 'src', 'main', 'services', 'updater-service.mjs'), 'utf8');
  const settingsHtml = readFileSync(join(PROJECT_ROOT, 'src', 'renderer', 'settings.html'), 'utf8');
  const buildSrc = readFileSync(join(PROJECT_ROOT, 'scripts', 'build-portable.mjs'), 'utf8');
  assert.match(mainSrc, /fetchImpl:\s*\(url,\s*opts\)\s*=>\s*net\.fetch\(url,\s*opts\)/, 'main index.mjs must wire Electron net.fetch into createUpdaterService for Windows system proxy compatibility');
  assert.match(updaterSrc, /_require\('original-fs'\)/, 'updater-service.mjs must use Electron unpatched original-fs so staging/hashing *.asar never throws Invalid package');
  assert.doesNotMatch(updaterSrc, /import\s*\{[^}]*\bwriteFileSync\b[^}]*\}\s*from\s*'node:fs'/, 'updater-service.mjs must never import writeFileSync directly from ASAR-patched node:fs');
  for (const ch of ['update:get-state', 'update:check', 'update:download', 'update:cancel', 'update:apply', 'update:open-release', 'update:skip-version', 'update:state']) {
    assert.ok(preloadSrc.includes(`'${ch}'`), `preload.cjs missing updater channel ${ch}`);
  }
  assert.ok(settingsHtml.includes('id="update-card"'), 'settings.html must render #update-card inside overview tab');
  assert.ok(buildSrc.includes('update-manifest.json') && buildSrc.includes('ktn-pet-app.asar.gz'), 'build-portable.mjs must generate update-manifest.json and ktn-pet-app.asar.gz');
  assert.match(mainSrc, /scheduleExitForUpdate/, 'main index.mjs must schedule exit slightly after spawning detached applier so IPC replies flush cleanly');

  const psScript = buildWindowsApplyScript();
  assert.doesNotMatch(psScript, /\bNew-Item\b/, 'applier script must use .NET CreateDirectory instead of wildcard-vulnerable New-Item');
  assert.doesNotMatch(psScript, /\bCopy-Item\b/, 'applier script must use .NET File::Copy instead of wildcard-vulnerable Copy-Item');
  assert.doesNotMatch(psScript, /\bStart-Process\b/, 'applier script must use .NET ProcessStartInfo instead of wildcard-vulnerable Start-Process');
  assert.ok(psScript.indexOf('try {') < psScript.indexOf('Wait-FileUnlocked -path $asarTarget'), 'Wait-FileUnlocked must execute inside outer try/catch/finally so failures always log and relaunch');
});

test('Updater #4: real detached Windows cmd.exe -> PowerShell applier executes cleanly on CJK + bracket + & + % paths', async () => {
  if (process.platform !== 'win32') return;
  const rootTmp = mkdtempSync(join(tmpdir(), 'ktn-upd-live-'));
  const installDir = join(rootTmp, '藤田ことね (v0.3.15) [便携版] & 100% !test!');
  const userDataDir = join(installDir, 'data');
  const stagingDir = join(userDataDir, 'update-staging');
  const stagingFilesDir = join(stagingDir, 'files');
  const backupDir = join(userDataDir, 'update-backup');
  try {
    mkdirSync(join(installDir, 'resources'), { recursive: true });
    mkdirSync(join(stagingFilesDir, 'resources'), { recursive: true });

    const oldBytes = Buffer.from('OLD_ASAR_BEFORE_DETACHED_APPLY');
    const newBytes = Buffer.from('NEW_ASAR_AFTER_DETACHED_CMD_BOOTSTRAP_APPLY');
    writeFileSync(join(installDir, 'resources', 'app.asar'), oldBytes);
    writeFileSync(join(stagingFilesDir, 'resources', 'app.asar'), newBytes);

    const planPath = join(stagingDir, 'apply-plan.json');
    const scriptPath = join(stagingDir, 'apply-update.ps1');
    writeFileSync(planPath, JSON.stringify({
      parentPid: 0,
      installDir,
      stagingDir,
      stagingFilesDir,
      backupDir,
      exePath: '',
      userDataDir,
      fromVersion: '0.3.15',
      toVersion: '0.3.16',
      notes: 'detached cmd bootstrap test',
      files: [{ path: 'resources/app.asar', sha256: sha256(newBytes) }],
      deletions: []
    }, null, 2), 'utf8');
    writeFileSync(scriptPath, `\uFEFF${buildWindowsApplyScript()}`, 'utf8');

    const spec = buildWindowsApplierSpawnSpec({ scriptPath, planPath });
    const child = spawn(spec.command, spec.args, spec.options);
    assert.ok(child.pid > 0, 'detached cmd.exe bootstrap must return a valid PID');
    child.unref();

    const markerPath = join(userDataDir, 'just-updated.json');
    const deadline = Date.now() + 12_000;
    while (Date.now() < deadline && (!existsSync(markerPath) || existsSync(stagingDir))) {
      await new Promise((res) => setTimeout(res, 150));
    }

    assert.equal(existsSync(markerPath), true, 'detached applier must write just-updated.json');
    assert.deepEqual(readFileSync(join(installDir, 'resources', 'app.asar')), newBytes, 'detached applier must replace app.asar');
    assert.equal(existsSync(join(userDataDir, 'update-apply-error.log')), false, 'detached applier must not write error log on clean update');
    assert.equal(existsSync(stagingDir), false, 'detached applier must clean up update-staging');
    assert.equal(existsSync(backupDir), false, 'detached applier must clean up update-backup');
  } finally {
    await new Promise((res) => setTimeout(res, 250));
    rmSync(rootTmp, { recursive: true, force: true });
  }
});
