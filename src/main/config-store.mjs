/**
 * Persistent configuration store with deep nested merging, atomic writes,
 * and multi-pet instance normalization.
 */

import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DEFAULT_CONFIG, DEFAULT_PET_INSTANCE } from '../core/constants.mjs';

const RETRYABLE_FS_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const SAVE_BACKOFF_MS = [15, 35, 75, 150, 250];

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) { /* fallback */ }
  }
}

const NESTED_OBJECT_KEYS = new Set([
  'physics',
  'font',
  'animationWeights',
  'ai',
  'voice',
  'balance',
  'environment',
  'eventsRefreshSec',
  'hotkeys'
]);

const PRESERVED_SECRET_FIELDS = Object.freeze({
  ai: ['apiKey', 'baseUrl', 'chatModel', 'whisperModel'],
  balance: ['apiKey', 'customUrl', 'customToken'],
  voice: ['irodoriUrl', 'irodoriPythonPath', 'irodoriServerScript']
});

function normalizePets(rawPets, fallbackSkin, fallbackScale) {
  if (!Array.isArray(rawPets) || rawPets.length === 0) {
    return [
      {
        ...structuredClone(DEFAULT_PET_INSTANCE),
        skin: fallbackSkin || 'casual',
        size: Math.round(DEFAULT_PET_INSTANCE.size * (fallbackScale || 1))
      }
    ];
  }
  const seen = new Set();
  const out = [];
  for (const p of rawPets) {
    if (!p || typeof p !== 'object') continue;
    let id = String(p.id || `pet_${out.length + 1}`).trim() || `pet_${out.length + 1}`;
    while (seen.has(id)) id = `${id}_2`;
    seen.add(id);
    out.push({
      ...structuredClone(DEFAULT_PET_INSTANCE),
      ...p,
      id,
      name: String(p.name || '藤田ことね').trim() || '藤田ことね',
      size: Math.max(96, Math.min(520, Math.round(Number(p.size) || DEFAULT_PET_INSTANCE.size)))
    });
  }
  return out.length > 0 ? out : [structuredClone(DEFAULT_PET_INSTANCE)];
}

export function mergeConfig(base, override) {
  if (!override || typeof override !== 'object') return structuredClone(base);
  const out = structuredClone(base);
  for (const [key, value] of Object.entries(override)) {
    if (value === undefined) continue;
    if (NESTED_OBJECT_KEYS.has(key) && value && typeof value === 'object' && !Array.isArray(value)) {
      out[key] = { ...out[key], ...value };
    } else if (key === 'pets') {
      out.pets = normalizePets(value, override.skin || out.skin, override.scale || out.scale);
    } else if (key in out) {
      out[key] = value;
    }
  }
  out.pets = normalizePets(out.pets, out.skin, out.scale);
  return out;
}

export function createConfigStore(configDir) {
  const filePath = join(configDir, 'config.json');
  let state = structuredClone(DEFAULT_CONFIG);
  let corruptLoad = false;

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
    try {
      if (existsSync(filePath)) {
        const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
        const prevVersion = Number(parsed?.configVersion) || 1;
        state = mergeConfig(DEFAULT_CONFIG, parsed);
        corruptLoad = false;
        if (prevVersion < 8) {
          // Migrate legacy v1-v7 defaults cleanly to v8 (no throw bounce rebound by default)
          if (prevVersion < 5) {
            state.nameTooltipEnabled = false;
            if (state.font) {
              if (state.font.family === 'candy') state.font.family = 'clean';
              if (state.font.size === 13 || state.font.size === 15) state.font.size = 14;
            }
          }
          if (prevVersion < 7 && state.animationWeights) {
            const aw = state.animationWeights;
            if (
              (aw.idle === 20 && aw.turn === 10 && aw.move === 15) ||
              (aw.idle === 35 && aw.turn === 5 && aw.move === 6) ||
              (aw.idle === 72 && aw.turn === 4 && aw.move === 4)
            ) {
              state.animationWeights = { idle: 84, turn: 0, move: 10 };
            }
          }
          if (state.physics) {
            if (state.physics.springStiffness === 360 || state.physics.springStiffness === 520) state.physics.springStiffness = 200;
            if (state.physics.springDamping === 26 || state.physics.springDamping === 48) state.physics.springDamping = 30;
            if (Number(state.physics.throwThreshold) < 450) state.physics.throwThreshold = 500;
            if (state.physics.gravity === 1550 || state.physics.gravity === 2200) state.physics.gravity = 1400;
            if (prevVersion < 8) {
              if (state.physics.bounceRestitution === 0.78 || state.physics.bounceRestitution === 0.72 || state.physics.bounceRestitution === 0.76) {
                state.physics.bounceRestitution = 0;
              }
              if (state.physics.ceilingBounce === true) {
                state.physics.ceilingBounce = false;
              }
            }
            // Convert legacy 0..1 per-substep friction multiplier to dsh-pet /s decay rate (2.5)
            if (Number.isFinite(state.physics.groundFriction) && state.physics.groundFriction > 0 && state.physics.groundFriction <= 1.0) {
              state.physics.groundFriction = 2.5;
            }
            if (Number(state.physics.maxThrowSpeed) < 3400) state.physics.maxThrowSpeed = 3600;
            if (state.physics.maxTiltDeg === 26 || state.physics.maxTiltDeg === 18) state.physics.maxTiltDeg = 24;
            if (state.physics.tiltVelocityFactor === 0.022) state.physics.tiltVelocityFactor = 0.015;
          }
          state.configVersion = 8;
          save({ explicit: true });
        }
      } else {
        corruptLoad = false;
        state = structuredClone(DEFAULT_CONFIG);
      }
    } catch (err) {
      if (existsSync(filePath)) {
        const backupPath = backupCorruptFile();
        corruptLoad = true;
        console.warn('[config-store] corrupt config detected; backed up to:', backupPath || '(backup failed)', err?.message || err);
      }
      state = structuredClone(DEFAULT_CONFIG);
    }
    return get();
  }

  function save({ explicit = true } = {}) {
    if (corruptLoad && !explicit) {
      return false;
    }
    let tmpPath = null;
    try {
      mkdirSync(dirname(filePath), { recursive: true });
      const payload = JSON.stringify(state, null, 2);
      tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`;
      writeFileSync(tmpPath, payload, 'utf8');

      let lastErr = null;
      for (let attempt = 0; attempt <= SAVE_BACKOFF_MS.length; attempt++) {
        try {
          renameSync(tmpPath, filePath);
          tmpPath = null;
          if (explicit) corruptLoad = false;
          return true;
        } catch (err) {
          lastErr = err;
          if (!RETRYABLE_FS_CODES.has(err?.code) || attempt === SAVE_BACKOFF_MS.length) {
            break;
          }
          sleepSync(SAVE_BACKOFF_MS[attempt]);
        }
      }
      console.warn('[config-store] failed to atomically replace config.json:', lastErr?.message || lastErr);
      return false;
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
    const { background = false } = options || {};
    const explicit = options && 'explicit' in options ? Boolean(options.explicit) : !background;
    state = mergeConfig(state, patch);
    save({ explicit });
    return get();
  }

  function reset(options = { preserveSecrets: true }) {
    const preserveSecrets = options?.preserveSecrets !== false;
    const prev = state;
    corruptLoad = false;
    const next = structuredClone(DEFAULT_CONFIG);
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
    reset,
    isCorruptLoad: () => corruptLoad
  };
}
