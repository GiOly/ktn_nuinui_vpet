/**
 * Windows DPI Linearization (distilled from dsh-pet/runtime/electron-helper/dpi-linearization.js & main/dpi.js).
 * Forces device-scale-factor=1 on Windows so mixed-DPI monitors (e.g. 100% + 150%) collapse into a single
 * 1:1 physical-pixel linear coordinate space (eliminating backing-scale flip jitter when crossing seams),
 * then restores visual pet size via webContents.setZoomFactor(primaryScale).
 */

import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

export const DPI_PROBE_MARK = 'ktn-primary-scale:';
const PROBE_DIR_PREFIX = 'ktn-dpi-probe-';
const STALE_PROBE_MAX_AGE_MS = 5 * 60_000;

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

/**
 * Removes orphaned `%TEMP%/ktn-dpi-probe-*` temporary Electron profiles left by
 * crashed or forcefully killed probe subprocesses.
 */
export function cleanupStaleProbeDirs(baseTmpDir = tmpdir(), maxAgeMs = STALE_PROBE_MAX_AGE_MS) {
  let cleaned = 0;
  try {
    const entries = readdirSync(baseTmpDir, { withFileTypes: true });
    const now = Date.now();
    for (const entry of entries) {
      if (!entry.isDirectory() || !entry.name.startsWith(PROBE_DIR_PREFIX)) continue;
      const m = /^ktn-dpi-probe-(\d+)-/.exec(entry.name);
      const ownerPid = m ? Number(m[1]) : 0;
      if (ownerPid === process.pid) continue;
      const fullPath = join(baseTmpDir, entry.name);
      let isStale = ownerPid > 0 && !isPidAlive(ownerPid);
      if (!isStale) {
        try {
          const st = statSync(fullPath);
          if (now - st.mtimeMs >= maxAgeMs) isStale = true;
        } catch {
          continue;
        }
      }
      if (!isStale) continue;
      try {
        rmSync(fullPath, { recursive: true, force: true });
        cleaned += 1;
      } catch {
        // Best-effort cleanup; ignore locked directories.
      }
    }
  } catch {
    // Ignore tmpdir enumeration failures.
  }
  return cleaned;
}

export function shouldLinearize({ platform = process.platform, dpiProbe = false, forceDsf = process.env.KTN_FORCE_DSF } = {}) {
  if (dpiProbe) return false;
  if (String(forceDsf ?? '') === '0') return false;
  if (platform !== 'win32') return false;
  return true;
}

export function resolveForcedScale({ forceDsf, primaryScale } = {}) {
  const override = Number(forceDsf);
  if (Number.isFinite(override) && override > 0) return override;
  return Number(primaryScale) > 0 ? 1 : 0;
}

export function resolvePetScale({ primaryScale = 0, forcedScale = 0 } = {}) {
  return forcedScale > 0 && primaryScale > 0 ? primaryScale / forcedScale : 1;
}

export function parseProbeOutput(text) {
  const m = new RegExp(`${DPI_PROBE_MARK}([0-9.]+)`).exec(String(text || ''));
  const v = m ? Number(m[1]) : 0;
  return Number.isFinite(v) && v > 0 ? v : 0;
}

export function initDpiLinearization({ app, mainPath }) {
  const dpiProbe = process.env.KTN_DPI_PROBE === '1' || process.argv.includes('--ktn-dpi-probe');
  const forceDsf = process.env.KTN_FORCE_DSF;

  if (!dpiProbe) {
    cleanupStaleProbeDirs();
  }

  function cacheFile() {
    return join(app.getPath('userData'), 'primary-scale.json');
  }

  function readCachedScale() {
    try {
      const v = Number(JSON.parse(readFileSync(cacheFile(), 'utf8')).scaleFactor);
      return Number.isFinite(v) && v > 0 ? v : 0;
    } catch {
      return 0;
    }
  }

  function writeCachedScale(value) {
    try {
      const p = cacheFile();
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, JSON.stringify({ scaleFactor: value }), 'utf8');
      return true;
    } catch {
      return false;
    }
  }

  function makeProbeUserDataDir() {
    return join(tmpdir(), `${PROBE_DIR_PREFIX}${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
  }

  function cleanupProbeDir(dir, { allowDeferredRetry = false } = {}) {
    if (!dir) return;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      if (allowDeferredRetry) {
        const t = setTimeout(() => {
          try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
        }, 1500);
        t.unref?.();
      }
    }
  }

  function probeArgs(userDataDir) {
    const args = [];
    if (app.commandLine.hasSwitch?.('no-sandbox')) args.push('--no-sandbox');
    if (userDataDir) args.push(`--user-data-dir=${userDataDir}`);
    return args;
  }

  function probeOpts() {
    return {
      env: { ...process.env, KTN_DPI_PROBE: '1' },
      timeout: 12_000,
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    };
  }

  function probeEntryArgs() {
    return app?.isPackaged ? [] : (mainPath ? [mainPath] : []);
  }

  function probeSync() {
    const userDataDir = makeProbeUserDataDir();
    let out = '';
    try {
      out = execFileSync(process.execPath, [...probeArgs(userDataDir), ...probeEntryArgs(), '--ktn-dpi-probe'], probeOpts());
    } catch (e) {
      out = e && e.stdout ? String(e.stdout) : '';
    } finally {
      cleanupProbeDir(userDataDir, { allowDeferredRetry: true });
    }
    const v = parseProbeOutput(out);
    if (v > 0) writeCachedScale(v);
    return v;
  }

  function probeAsync() {
    return new Promise((resolve) => {
      const userDataDir = makeProbeUserDataDir();
      try {
        execFile(process.execPath, [...probeArgs(userDataDir), ...probeEntryArgs(), '--ktn-dpi-probe'], probeOpts(), (_err, stdout) => {
          cleanupProbeDir(userDataDir, { allowDeferredRetry: true });
          const v = parseProbeOutput(stdout);
          if (v > 0) writeCachedScale(v);
          resolve(v);
        });
      } catch {
        cleanupProbeDir(userDataDir, { allowDeferredRetry: true });
        resolve(0);
      }
    });
  }

  const linearizeIntended = shouldLinearize({ platform: process.platform, dpiProbe, forceDsf });
  let primaryScale = 0;
  let forcedScale = 0;

  if (linearizeIntended) {
    try {
      primaryScale = readCachedScale() || probeSync();
      const forced = resolveForcedScale({ forceDsf, primaryScale });
      if (forced > 0) {
        app.commandLine.appendSwitch('force-device-scale-factor', String(forced));
        forcedScale = forced;
      }
    } catch {
      primaryScale = 0;
      forcedScale = 0;
    }
  }

  return {
    dpiProbe,
    get linearizeIntended() { return linearizeIntended; },
    get needsProbeRetry() { return linearizeIntended && (forcedScale <= 0 || primaryScale <= 0); },
    get primaryScale() { return primaryScale; },
    get forcedScale() { return forcedScale; },
    setPrimaryScale(v) {
      if (Number.isFinite(v) && v > 0) {
        primaryScale = v;
        writeCachedScale(v);
      }
    },
    petScale: () => resolvePetScale({ primaryScale, forcedScale }),
    probeAsync
  };
}
