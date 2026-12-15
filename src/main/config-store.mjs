/**
 * Persistent configuration store for the streamlined single-pet Fujita Kotone companion.
 * Features:
 *   - Deep nested merging for core companion domains (physics, font, animationWeights, quiet, ai, voice, eventsRefreshSec, updates)
 *   - Single-pet lock (`id: 'main', skin: 'casual'`) with silent tolerance for retired legacy fields
 *     (`balance`, `weather`/`environment`, `httpApiEnabled`/`httpPort`, `todo`, `workStatus`, `hotkeys`, memes, Edge-TTS/SAPI keys, extra pets)
 *   - Non-blocking atomic writes (no main-thread busy-wait) & `.corrupt` backup on malformed or non-object JSON
 *   - Exact secret masking/stripping (never strips real API keys containing `***`)
 *   - True portable mode detection via writable sibling `data/` directory
 */

import {
  accessSync,
  constants as fsConstants,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DEFAULT_CONFIG, DEFAULT_KOTONE_PERSONA, DEFAULT_PET_INSTANCE, isLegacyDefaultPersona } from '../core/constants.mjs';

const RETRYABLE_FS_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const SAVE_BACKOFF_MS = [20, 60, 150, 300];
const MAIN_PET_ID = 'main';
const CASUAL_SKIN_ID = 'casual';

const NESTED_OBJECT_KEYS = new Set([
  'physics',
  'font',
  'animationWeights',
  'quiet',
  'ai',
  'voice',
  'eventsRefreshSec',
  'updates'
]);

const RETIRED_TOP_LEVEL_KEYS = new Set([
  'balance',
  'environment',
  'weather',
  'httpApiEnabled',
  'httpPort',
  'httpApiPort',
  'todo',
  'todos',
  'workStatus',
  'hotkeys'
]);

const RETIRED_NESTED_KEYS = Object.freeze({
  eventsRefreshSec: new Set(['balance', 'todo']),
  voice: new Set([
    'voiceTodoEnabled',
    'voiceNotifyEnabled',
    'voiceName',
    'zhVoiceName',
    'jaVoiceName',
    'irodoriFallbackToEdge',
    'allowSapiFallback',
    'rate',
    'sapiRate'
  ]),
  ai: new Set(['chatImageEnabled', 'whisperImageEnabled']),
  animationWeights: new Set(['turn']),
  physics: new Set(['petCollision'])
});

const RETIRED_PET_KEYS = new Set(['balanceEnabled', 'workStatusEnabled']);

const PRESERVED_SECRET_FIELDS = Object.freeze({
  ai: ['apiKey', 'baseUrl', 'chatModel', 'whisperModel'],
  voice: ['irodoriUrl', 'irodoriPythonPath', 'irodoriServerScript']
});

const MASKABLE_SECRET_FIELDS = Object.freeze({
  ai: ['apiKey']
});

function statSyncSafe(p) {
  try {
    return statSync(p);
  } catch {
    return null;
  }
}

function buildCleanDefaultPet() {
  const base = structuredClone(DEFAULT_PET_INSTANCE || {});
  for (const k of RETIRED_PET_KEYS) delete base[k];
  return {
    ...base,
    id: MAIN_PET_ID,
    name: String(base.name || '藤田ことね').trim() || '藤田ことね',
    skin: CASUAL_SKIN_ID,
    size: Math.max(96, Math.min(520, Math.round(Number(base.size) || 220)))
  };
}

function buildCleanDefaultConfig() {
  const cfg = structuredClone(DEFAULT_CONFIG);
  for (const k of RETIRED_TOP_LEVEL_KEYS) delete cfg[k];
  for (const [section, keys] of Object.entries(RETIRED_NESTED_KEYS)) {
    if (cfg[section] && typeof cfg[section] === 'object') {
      for (const k of keys) delete cfg[section][k];
    }
  }
  cfg.skin = CASUAL_SKIN_ID;
  cfg.pets = [buildCleanDefaultPet()];
  return cfg;
}

function sanitizeNestedSection(section, baseObj, overrideObj) {
  const merged = { ...(baseObj || {}), ...(overrideObj || {}) };
  const retired = RETIRED_NESTED_KEYS[section];
  if (retired) {
    for (const k of retired) delete merged[k];
  }
  if (section === 'voice') {
    const prov = String(merged.provider || 'irodori').trim().toLowerCase();
    if (prov !== 'irodori') merged.provider = 'irodori';
    const off = String(merged.offlineFallbackMode || 'bundled-only').trim().toLowerCase();
    if (off !== 'bundled-only' && off !== 'silent') {
      merged.offlineFallbackMode = 'bundled-only';
    }
  } else if (section === 'quiet') {
    const pm = String(merged.presenceMode || 'active').trim().toLowerCase();
    // Legacy 'focus' presenceMode retired in favor of natural drag-to-edge quiet watch
    merged.presenceMode = pm === 'quiet' ? 'quiet' : 'active';
  }
  return merged;
}

export function maskSecret(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed) return '';
  if (trimmed.length <= 6) return '***';
  return `${trimmed.slice(0, 3)}***${trimmed.slice(-3)}`;
}

function isExactMaskedPlaceholder(incoming, currentValue) {
  if (typeof incoming !== 'string') return false;
  if (typeof currentValue === 'string') {
    const expected = maskSecret(currentValue);
    return expected !== '' && incoming === expected;
  }
  return incoming === '***' || /^.{3}\*\*\*.{3}$/.test(incoming);
}

/**
 * Removes unchanged masked secret placeholders from an incoming settings patch
 * without falsely stripping genuine API keys that happen to contain "***".
 */
export function stripMaskedSecrets(patch, currentConfig = null) {
  if (!patch || typeof patch !== 'object') return patch;
  const copy = structuredClone(patch);
  const hasCurrent = Boolean(currentConfig && typeof currentConfig === 'object');
  for (const [section, fields] of Object.entries(MASKABLE_SECRET_FIELDS)) {
    const sec = copy[section];
    if (!sec || typeof sec !== 'object') continue;
    for (const field of fields) {
      if (!(field in sec)) continue;
      const currentVal = hasCurrent ? (currentConfig?.[section]?.[field] ?? '') : undefined;
      if (isExactMaskedPlaceholder(sec[field], currentVal)) {
        delete sec[field];
      }
    }
  }
  return copy;
}

/**
 * Resolves the active user data directory with true portable sibling `data/` detection.
 * Precedence:
 *   1. `env.KTN_DATA_DIR` explicit override
 *   2. Writable sibling `<appDir>/data/` (or `<appDir>/portable.flag` / `.portable` marker)
 *   3. `defaultUserDataDir` (standard OS `%APPDATA%` path)
 */
export function resolvePortableDataDir({
  defaultUserDataDir,
  execPath = process.execPath,
  isPackaged = false,
  appDir = null,
  env = process.env
} = {}) {
  const envDir = typeof env?.KTN_DATA_DIR === 'string' ? env.KTN_DATA_DIR.trim() : '';
  if (envDir) {
    return { dir: resolve(envDir), portable: true, source: 'env' };
  }

  const baseDir = appDir
    ? resolve(appDir)
    : (isPackaged && execPath ? dirname(resolve(execPath)) : null);

  if (baseDir) {
    const portableDir = join(baseDir, 'data');
    const existingDir = Boolean(statSyncSafe(portableDir)?.isDirectory());
    const hasMarker = existsSync(join(baseDir, 'portable.flag')) || existsSync(join(baseDir, '.portable'));
    if (existingDir || hasMarker) {
      try {
        if (!existingDir && hasMarker) {
          mkdirSync(portableDir, { recursive: true });
        }
        accessSync(portableDir, fsConstants.W_OK);
        return {
          dir: portableDir,
          portable: true,
          source: existingDir ? 'sibling-data' : 'portable-marker'
        };
      } catch {
        // Read-only portable directory (e.g. Program Files): fall back cleanly to defaultUserDataDir.
      }
    }
  }

  return {
    dir: defaultUserDataDir,
    portable: false,
    source: 'default'
  };
}

function pickMainPet(rawPets) {
  if (!Array.isArray(rawPets) || rawPets.length === 0) return null;
  const valid = rawPets.filter((p) => p && typeof p === 'object');
  if (valid.length === 0) return null;
  return valid.find((p) => String(p.id || '').trim() === MAIN_PET_ID) || valid[0];
}

function normalizeSinglePet(rawPets, fallbackScale) {
  const defPet = buildCleanDefaultPet();
  const chosen = pickMainPet(rawPets);
  if (!chosen) {
    return [
      {
        ...defPet,
        size: Math.max(96, Math.min(520, Math.round(defPet.size * (fallbackScale || 1))))
      }
    ];
  }
  const merged = { ...defPet, ...chosen };
  for (const k of RETIRED_PET_KEYS) delete merged[k];
  return [
    {
      ...merged,
      id: MAIN_PET_ID,
      skin: CASUAL_SKIN_ID,
      name: String(merged.name || defPet.name).trim() || defPet.name,
      size: Math.max(96, Math.min(520, Math.round(Number(merged.size) || defPet.size)))
    }
  ];
}

/**
 * Merges incoming pet config into the locked single `'main'` (`'casual'`) pet instance,
 * preserving its live `position` whenever `preservePositions` is true or omitted in incoming data.
 */
export function mergePetsById(existingPets, incomingPets, { preservePositions = false, fallbackScale } = {}) {
  const prevMain = pickMainPet(existingPets);
  const nextMain = pickMainPet(incomingPets);
  if (!nextMain) {
    return normalizeSinglePet(prevMain ? [prevMain] : [], fallbackScale);
  }
  const merged = prevMain ? { ...structuredClone(prevMain), ...nextMain } : { ...nextMain };
  if (prevMain && (preservePositions || nextMain.position === undefined) && prevMain.position !== undefined) {
    merged.position = structuredClone(prevMain.position);
  }
  return normalizeSinglePet([merged], fallbackScale);
}

export function mergeConfig(base, override, options = {}) {
  const cleanBase = structuredClone(base);
  for (const k of RETIRED_TOP_LEVEL_KEYS) delete cleanBase[k];
  if (!override || typeof override !== 'object' || Array.isArray(override)) {
    cleanBase.skin = CASUAL_SKIN_ID;
    cleanBase.pets = normalizeSinglePet(cleanBase.pets, cleanBase.scale);
    return cleanBase;
  }

  const out = cleanBase;
  for (const [key, value] of Object.entries(override)) {
    if (value === undefined || RETIRED_TOP_LEVEL_KEYS.has(key)) continue;
    if (NESTED_OBJECT_KEYS.has(key) && value && typeof value === 'object' && !Array.isArray(value)) {
      out[key] = sanitizeNestedSection(key, out[key], value);
    } else if (key === 'pets') {
      out.pets = mergePetsById(out.pets, value, {
        preservePositions: Boolean(options?.preservePositions),
        fallbackScale: override.scale || out.scale
      });
    } else if (key === 'skin') {
      out.skin = CASUAL_SKIN_ID;
    } else if (key in out) {
      out[key] = value;
    }
  }
  out.skin = CASUAL_SKIN_ID;
  out.pets = normalizeSinglePet(out.pets, out.scale);
  if (out.ai && typeof out.ai === 'object' && out.pets?.[0]) {
    if (typeof override?.ai?.whisperEnabled === 'boolean') {
      out.pets[0].whisperEnabled = override.ai.whisperEnabled;
    } else if (typeof out.ai.whisperEnabled === 'boolean') {
      out.pets[0].whisperEnabled = out.ai.whisperEnabled;
    }
  }
  return out;
}

export function createConfigStore(configDir) {
  const filePath = join(configDir, 'config.json');
  let state = buildCleanDefaultConfig();
  let corruptLoad = false;
  let saveGen = 0;
  let pendingRetry = null; // { timer, tmpPath, gen }

  function clearPendingRetry() {
    if (!pendingRetry) return;
    if (pendingRetry.timer) clearTimeout(pendingRetry.timer);
    if (pendingRetry.tmpPath) {
      try { unlinkSync(pendingRetry.tmpPath); } catch { /* ignore */ }
    }
    pendingRetry = null;
  }

  function backupCorruptFile() {
    if (!existsSync(filePath)) return null;
    const backupPath = `${filePath}.corrupt.${Date.now()}`;
    try {
      copyFileSync(filePath, backupPath);
      return backupPath;
    } catch (err) {
      console.warn('[config-store] failed to backup corrupt config:', err?.message || err);
      return null;
    }
  }

  function load() {
    const cleanDefault = buildCleanDefaultConfig();
    try {
      if (existsSync(filePath)) {
        const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('Config root JSON must be a plain object');
        }
        const targetVersion = Number(DEFAULT_CONFIG.configVersion) || 12;
        const prevVersion = Number(parsed.configVersion) || 1;
        state = mergeConfig(cleanDefault, parsed);
        corruptLoad = false;
        let needsSave = false;
        if (prevVersion < targetVersion) {
          // Migrate legacy v1-v10 defaults cleanly to v11 (97/2/1 weights, tail-safe voice, no Edge-TTS/hotkeys/memes)
          if (prevVersion < 8) {
            if (prevVersion < 5) {
              state.nameTooltipEnabled = false;
              if (state.font) {
                if (state.font.family === 'candy') state.font.family = 'clean';
                if (state.font.size === 13 || state.font.size === 15) state.font.size = 14;
              }
            }
            if (state.physics) {
              if (state.physics.springStiffness === 360 || state.physics.springStiffness === 520) state.physics.springStiffness = 200;
              if (state.physics.springDamping === 26 || state.physics.springDamping === 48) state.physics.springDamping = 30;
              if (Number(state.physics.throwThreshold) < 450) state.physics.throwThreshold = 500;
              if (state.physics.gravity === 1550 || state.physics.gravity === 2200) state.physics.gravity = 1400;
              if (Number.isFinite(state.physics.groundFriction) && state.physics.groundFriction > 0 && state.physics.groundFriction <= 1.0) {
                state.physics.groundFriction = 2.5;
              }
              if (Number(state.physics.maxThrowSpeed) < 3400) state.physics.maxThrowSpeed = 3600;
            }
          }
          if (prevVersion < 9 && state.voice && Number(state.voice.irodoriSteps) === 32) {
            state.voice.irodoriSteps = 16;
          }
          if (prevVersion < 10) {
            if (state.physics) {
              if (
                state.physics.bounceRestitution === 0 ||
                state.physics.bounceRestitution === 0.78 ||
                state.physics.bounceRestitution === 0.72 ||
                state.physics.bounceRestitution === 0.76
              ) {
                state.physics.bounceRestitution = 0.42;
              }
              if (state.physics.ceilingBounce === false) {
                state.physics.ceilingBounce = true;
              }
              if (state.physics.maxTiltDeg === 26 || state.physics.maxTiltDeg === 18 || state.physics.maxTiltDeg === 24) {
                state.physics.maxTiltDeg = 16;
              }
              if (state.physics.tiltVelocityFactor === 0.022 || state.physics.tiltVelocityFactor === 0.015) {
                state.physics.tiltVelocityFactor = 0.012;
              }
            }
          }
          if (prevVersion < 11) {
            const rawAw = parsed.animationWeights && typeof parsed.animationWeights === 'object'
              ? parsed.animationWeights
              : null;
            const isLegacyDefaultAw =
              !rawAw ||
              (rawAw.idle === 20 && rawAw.turn === 10 && rawAw.move === 15) ||
              (rawAw.idle === 35 && rawAw.turn === 5 && rawAw.move === 6) ||
              (rawAw.idle === 72 && rawAw.turn === 4 && rawAw.move === 4) ||
              (rawAw.idle === 84 && rawAw.turn === 0 && rawAw.move === 10) ||
              (rawAw.idle === 72 && (rawAw.turn === 0 || rawAw.turn === undefined) && rawAw.move === 12);
            if (isLegacyDefaultAw) {
              state.animationWeights = { idle: 97, move: 2, ambient: 1 };
            } else {
              const rawMove = Math.max(0, Math.min(100, Math.round(Number(rawAw.move) || 0)));
              const rawIdle = Math.max(0, Math.min(100 - rawMove, Math.round(Number(rawAw.idle) || 0)));
              const rawAmbient = Math.max(0, 100 - rawIdle - rawMove);
              state.animationWeights = { idle: rawIdle, move: rawMove, ambient: rawAmbient };
            }
            if (state.voice) {
              state.voice.provider = 'irodori';
              if (state.voice.offlineFallbackMode !== 'silent') {
                state.voice.offlineFallbackMode = 'bundled-only';
              }
              if (Number(state.voice.irodoriLength) === 1) {
                state.voice.irodoriLength = 1.04;
              }
            }
          }
          if (prevVersion < 12) {
            // v1-v11 lacked a Settings UI switch for AI whisper and defaulted it on; turn off safely so upgrades never burn API quota unexpectedly.
            if (state.ai && typeof state.ai === 'object') {
              state.ai.whisperEnabled = false;
            }
            if (state.pets?.[0]) {
              state.pets[0].whisperEnabled = false;
            }
          }
          state.configVersion = targetVersion;
          needsSave = true;
        }
        // Transparently upgrade unmodified legacy default Kotone persona (preserves any custom user persona)
        if (state.ai && isLegacyDefaultPersona(state.ai.persona)) {
          state.ai.persona = DEFAULT_KOTONE_PERSONA;
          needsSave = true;
        }
        if (needsSave) {
          save({ explicit: true });
        }
      } else {
        corruptLoad = false;
        state = cleanDefault;
      }
    } catch (err) {
      if (existsSync(filePath)) {
        const backupPath = backupCorruptFile();
        corruptLoad = true;
        console.warn('[config-store] corrupt config detected; backed up to:', backupPath || '(backup failed)', err?.message || err);
      }
      state = cleanDefault;
    }
    return get();
  }

  function scheduleAsyncRenameRetry(tmpPath, gen, explicit, attemptIdx = 0) {
    const delayMs = SAVE_BACKOFF_MS[attemptIdx];
    const timer = setTimeout(() => {
      if (gen !== saveGen || !pendingRetry || pendingRetry.gen !== gen) {
        try { unlinkSync(tmpPath); } catch { /* ignore */ }
        return;
      }
      try {
        renameSync(tmpPath, filePath);
        pendingRetry = null;
        if (explicit) corruptLoad = false;
      } catch (err) {
        if (RETRYABLE_FS_CODES.has(err?.code) && attemptIdx + 1 < SAVE_BACKOFF_MS.length) {
          scheduleAsyncRenameRetry(tmpPath, gen, explicit, attemptIdx + 1);
          return;
        }
        pendingRetry = null;
        try { unlinkSync(tmpPath); } catch { /* ignore */ }
        console.warn('[config-store] failed to atomically replace config.json after retries:', err?.message || err);
      }
    }, delayMs);
    timer.unref?.();
    pendingRetry = { timer, tmpPath, gen };
  }

  function save({ explicit = true } = {}) {
    if (corruptLoad && !explicit) {
      return false;
    }
    clearPendingRetry();
    const myGen = ++saveGen;
    let tmpPath = null;
    try {
      mkdirSync(dirname(filePath), { recursive: true });
      const payload = JSON.stringify(state, null, 2);
      tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`;
      writeFileSync(tmpPath, payload, 'utf8');

      try {
        renameSync(tmpPath, filePath);
        tmpPath = null;
        if (explicit) corruptLoad = false;
        return true;
      } catch (err) {
        if (RETRYABLE_FS_CODES.has(err?.code)) {
          // Non-blocking retry on Windows AV/indexer transient lock (never spin-wait main thread)
          const retryTmp = tmpPath;
          tmpPath = null;
          scheduleAsyncRenameRetry(retryTmp, myGen, explicit, 0);
          return true;
        }
        console.warn('[config-store] failed to atomically replace config.json:', err?.message || err);
        return false;
      }
    } catch (err) {
      console.warn('[config-store] failed to save config.json:', err?.message || err);
      return false;
    } finally {
      if (tmpPath) {
        try { unlinkSync(tmpPath); } catch { /* ignore */ }
      }
    }
  }

  function get() {
    return structuredClone(state);
  }

  function update(patch, options = {}) {
    const { background = false, preservePositions = false } = options || {};
    const explicit = options && 'explicit' in options ? Boolean(options.explicit) : !background;
    state = mergeConfig(state, patch, { preservePositions });
    save({ explicit });
    return get();
  }

  function updatePet(_petId, petPatch, options = {}) {
    if (!petPatch || typeof petPatch !== 'object') return get();
    const currentMain = pickMainPet(state.pets) || buildCleanDefaultPet();
    const nextMain = { ...currentMain, ...petPatch, id: MAIN_PET_ID, skin: CASUAL_SKIN_ID };
    const patch = { pets: [nextMain] };
    if ('position' in petPatch) {
      patch.position = petPatch.position;
    }
    return update(patch, options);
  }

  function reset(options = { preserveSecrets: true }) {
    const preserveSecrets = options?.preserveSecrets !== false;
    const prev = state;
    corruptLoad = false;
    const next = buildCleanDefaultConfig();
    if (preserveSecrets && prev && typeof prev === 'object') {
      for (const [section, fields] of Object.entries(PRESERVED_SECRET_FIELDS)) {
        const prevSec = prev[section];
        if (!prevSec || typeof prevSec !== 'object') continue;
        if (!next[section] || typeof next[section] !== 'object') next[section] = {};
        for (const field of fields) {
          const val = prevSec[field];
          if (typeof val === 'string' && val.trim() !== '') {
            next[section][field] = val;
          }
        }
      }
    }
    state = next;
    save({ explicit: true });
    return get();
  }

  load();

  return {
    filePath,
    get,
    load,
    update,
    updatePet,
    reset,
    dispose: clearPendingRetry,
    isCorruptLoad: () => corruptLoad
  };
}
