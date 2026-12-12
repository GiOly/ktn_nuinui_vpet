/**
 * Dual-track Skin Pack loader and asset resolver locked to Fujita Kotone's casual outfit by default.
 * Supports:
 *   1. Transparent VP9 WebM video (`video` field or `<action>.webm` — auto-discovered!)
 *   2. Frame sequences (`frames` array of PNGs)
 *   3. Sprite sheets (`spritesheet` object { file, cols, rows, count, fps })
 *   4. Single PNG image (`image` field or `<action>.png`) + procedural plush physics
 *   5. Built-in procedural SVG fallback (zero-asset runnable guarantee)
 * Retains full cross-drive & symlink traversal guards (`isSafeSubPath` / `isSafeScanDir`).
 */

import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { ACTION_IDS, SKIN_PROTOCOL } from './constants.mjs';

export const DEFAULT_SKIN_ID = 'casual';
export const RETIRED_SKIN_IDS = new Set(['plush']);
export const RETIRED_ACTION_IDS = new Set([
  'balance_0',
  'balance_1',
  'balance_2',
  'balance_3',
  'balance_4',
  'balance_5',
  'work_focus',
  'work_result',
  'work_waiting',
  'work_error'
]);

const MIME_BY_EXT = Object.freeze({
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg'
});

const VALID_BLEND_POLICIES = new Set(['cut', 'kinetic', 'live']);

function sanitizeAnchorSpec(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  for (const k of ['cx', 'bottomY', 'height', 'offsetX', 'offsetY']) {
    const n = Number(raw[k]);
    if (Number.isFinite(n)) out[k] = n;
  }
  return Object.keys(out).length > 0 ? out : null;
}

function sanitizeBeatsSpec(raw) {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const t = Number(item.t);
    if (!Number.isFinite(t) || t < 0) continue;
    const beat = { t };
    if (typeof item.fx === 'string' && item.fx.trim()) beat.fx = item.fx.trim();
    if (Number.isFinite(Number(item.count)) && Number(item.count) > 0) {
      beat.count = Math.max(1, Math.min(24, Math.round(Number(item.count))));
    }
    if (
      Array.isArray(item.anchor) &&
      item.anchor.length === 2 &&
      Number.isFinite(Number(item.anchor[0])) &&
      Number.isFinite(Number(item.anchor[1]))
    ) {
      beat.anchor = [Number(item.anchor[0]), Number(item.anchor[1])];
    }
    if (Number.isFinite(Number(item.squash))) {
      beat.squash = Math.max(0.5, Math.min(1.25, Number(item.squash)));
    }
    if (typeof item.sfx === 'string' && item.sfx.trim()) beat.sfx = item.sfx.trim();
    if (Number.isFinite(Number(item.durationMs)) && Number(item.durationMs) > 0) {
      beat.durationMs = Math.round(Number(item.durationMs));
    }
    if (Number.isFinite(Number(item.spread)) && Number(item.spread) > 0) {
      beat.spread = Number(item.spread);
    }
    if (Number.isFinite(Number(item.scale)) && Number(item.scale) > 0) {
      beat.scale = Number(item.scale);
    }
    if (typeof item.color === 'string' && item.color.trim()) {
      beat.color = item.color.trim();
    }
    for (const numKey of ['dir', 'stars', 'radius', 'maxRadius', 'orbitRx', 'orbitRy', 'orbitSpeed']) {
      if (Number.isFinite(Number(item[numKey]))) {
        beat[numKey] = Number(item[numKey]);
      }
    }
    out.push(beat);
  }
  return out.length > 0 ? out : null;
}

export function mimeTypeForPath(filePath) {
  return MIME_BY_EXT[extname(filePath).toLowerCase()] || 'application/octet-stream';
}

function isSafeSubPath(baseDir, candidatePath, { allowEqual = false } = {}) {
  const rel = relative(baseDir, candidatePath);
  if (rel === '') return allowEqual;
  if (isAbsolute(rel)) return false;
  const parts = rel.split(/[\\/]+/);
  return !parts.includes('..');
}

function safeRealpath(p) {
  try {
    return realpathSync(p);
  } catch {
    return null;
  }
}

function toSkinUrl(skinId, relPath) {
  const clean = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const normalizedHost = String(skinId || DEFAULT_SKIN_ID).trim().toLowerCase();
  return `${SKIN_PROTOCOL}://${encodeURIComponent(normalizedHost)}/${clean.split('/').map(encodeURIComponent).join('/')}`;
}

export function listSkins(skinsDir, { includeRetired = false } = {}) {
  if (!skinsDir || !existsSync(skinsDir)) return [];
  const entries = readdirSync(skinsDir, { withFileTypes: true });
  const results = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = join(skinsDir, entry.name);
    const manifestPath = join(dir, 'skin.json');
    if (!existsSync(manifestPath)) continue;
    try {
      const raw = JSON.parse(readFileSync(manifestPath, 'utf8'));
      const id = String(raw.id || entry.name).trim() || entry.name;
      if (!includeRetired && (RETIRED_SKIN_IDS.has(id.toLowerCase()) || RETIRED_SKIN_IDS.has(entry.name.toLowerCase()))) {
        continue;
      }
      results.push({
        id,
        dirName: entry.name,
        name: raw.name || { zh: entry.name, ja: entry.name },
        description: raw.description || { zh: '', ja: '' },
        outfitCode: raw.outfitCode || '',
        path: dir
      });
    } catch {
      // Skip malformed manifests.
    }
  }
  results.sort((a, b) => (a.id === DEFAULT_SKIN_ID ? -1 : b.id === DEFAULT_SKIN_ID ? 1 : a.id.localeCompare(b.id)));
  return results;
}

function defaultPools() {
  return {
    idle: ['idle'],
    turn: ['edge_peek'],
    drag: ['dangle'],
    clicks: ['happy_pat', 'idle_wave', 'pout'],
    impacts: ['bounce_dizzy'],
    moves: {
      default: { minDist: 80, maxDist: 260, margin: 20, leadSec: 0.6, tailSec: 0.6 },
      actions: [{ name: 'walk' }]
    },
    categories: [
      { id: '小动作', weight: 30, actions: ['idle_wave', 'edge_peek', 'happy_pat', 'pout'] }
    ],
    events: {
      whisper: ['idle_wave', 'happy_pat', 'edge_peek']
    },
    sleep: [{ start: ['sleep_start'], loop: ['sleep_loop'], end: ['sleep_wake'] }]
  };
}

export function loadSkinPack(skinsDir, skinId = DEFAULT_SKIN_ID) {
  const skins = listSkins(skinsDir);
  const requested = typeof skinId === 'string' && skinId.trim() ? skinId.trim() : DEFAULT_SKIN_ID;
  const normId = requested.toLowerCase();
  const chosen =
    (!RETIRED_SKIN_IDS.has(normId) &&
      (skins.find((s) => s.id === requested || s.dirName === requested) ||
        skins.find((s) => s.id.toLowerCase() === normId || s.dirName.toLowerCase() === normId))) ||
    skins.find((s) => s.id === DEFAULT_SKIN_ID || s.dirName === DEFAULT_SKIN_ID) ||
    skins[0];
  if (!chosen) {
    return createEmptyFallbackSkin(DEFAULT_SKIN_ID);
  }

  const skinRoot = resolve(chosen.path);
  const skinRootReal = safeRealpath(skinRoot) || skinRoot;
  const manifestPath = join(skinRoot, 'skin.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const assetsDir = resolve(skinRoot, manifest.assetsDir || 'assets');
  const memesDir = resolve(skinRoot, manifest.memesDir || 'memes');
  const staticRoutes = new Map();
  const actions = {};

  function isSafeScanDir(dirPath) {
    if (!isSafeSubPath(skinRoot, dirPath, { allowEqual: true })) return false;
    if (!existsSync(dirPath)) return false;
    const realDir = safeRealpath(dirPath);
    if (!realDir || !isSafeSubPath(skinRootReal, realDir, { allowEqual: true })) return false;
    try {
      return statSync(realDir).isDirectory();
    } catch {
      return false;
    }
  }

  function registerFromDir(baseDir, relFile) {
    if (!relFile || typeof relFile !== 'string' || relFile.includes('\0')) return null;
    if (!isSafeSubPath(skinRoot, baseDir, { allowEqual: true })) return null;
    const absPath = resolve(baseDir, relFile);
    if (!isSafeSubPath(skinRoot, absPath)) return null;
    if (!existsSync(absPath)) return null;
    const realPath = safeRealpath(absPath);
    if (!realPath || !isSafeSubPath(skinRootReal, realPath)) return null;
    let st;
    try {
      st = statSync(realPath);
    } catch {
      return null;
    }
    if (!st.isFile() || st.size === 0) return null;
    const relFromRoot = relative(skinRootReal, realPath).replace(/\\/g, '/');
    const url = toSkinUrl(chosen.id, relFromRoot);
    staticRoutes.set(url, realPath);
    return url;
  }

  const registerAsset = (relFile) => registerFromDir(assetsDir, relFile);

  const declaredActions = manifest.actions || {};
  const allActionIds = new Set([...ACTION_IDS, ...Object.keys(declaredActions)]);

  // Auto-discover any extra .webm or .png placed in assetsDir (skip retired balance/work clips if undeclared)
  const extraDiscovered = [];
  if (isSafeScanDir(assetsDir)) {
    for (const f of readdirSync(assetsDir)) {
      if (f.startsWith('_')) continue;
      const ext = extname(f).toLowerCase();
      if (ext === '.webm' || ext === '.png') {
        const stem = basename(f, ext);
        if (RETIRED_ACTION_IDS.has(stem)) continue;
        if (!allActionIds.has(stem)) {
          allActionIds.add(stem);
          extraDiscovered.push(stem);
        }
      }
    }
  }

  // Also include action names referenced in pools
  const pools = manifest.pools ? structuredClone(manifest.pools) : defaultPools();
  for (const cat of pools.categories || []) {
    for (const act of cat.actions || []) allActionIds.add(act);
  }
  for (const mv of pools.moves?.actions || []) {
    if (mv?.name) allActionIds.add(mv.name);
  }
  const eventPoolActions = Object.values(pools.events || {}).flatMap((v) => (Array.isArray(v) ? v : []));
  const sleepPoolActions = (pools.sleep || []).flatMap((s) => [
    ...(Array.isArray(s?.start) ? s.start : []),
    ...(Array.isArray(s?.loop) ? s.loop : []),
    ...(Array.isArray(s?.end) ? s.end : [])
  ]);
  for (const act of [...eventPoolActions, ...sleepPoolActions]) {
    if (act) allActionIds.add(act);
  }
  if (extraDiscovered.length > 0) {
    const knownInPools = new Set([
      ...(pools.idle || []),
      ...(pools.turn || []),
      ...(pools.drag || []),
      ...(pools.clicks || []),
      ...(pools.impacts || []),
      ...(pools.moves?.actions || []).map((m) => m.name),
      ...(pools.categories || []).flatMap((c) => c.actions || []),
      ...eventPoolActions,
      ...sleepPoolActions
    ]);
    const unmapped = extraDiscovered.filter((a) => !knownInPools.has(a));
    if (unmapped.length > 0) {
      pools.categories = pools.categories || [];
      pools.categories.push({ id: '自定义动画', weight: 15, actions: unmapped });
    }
  }

  for (const actionId of allActionIds) {
    const spec = declaredActions[actionId] || {};
    const parsedDurationMs = Number(spec.durationMs);
    const parsedTrimStart = Number(spec.trimStartSec);
    const parsedTrimOut = Number(spec.trimOutSec);
    const parsedInteractStart = Number(spec.interactStartSec);
    const parsedScale = Number(spec.scale);
    const rawBlendPolicy = typeof spec.blendPolicy === 'string' ? spec.blendPolicy.trim().toLowerCase() : '';
    const resolved = {
      id: actionId,
      loop: spec.loop !== undefined
        ? Boolean(spec.loop)
        : ['idle', 'walk', 'dangle', 'sleep_loop', 'work_thinking'].includes(actionId),
      fps: Number.isFinite(spec.fps) && spec.fps > 0 ? spec.fps : 8,
      durationMs: Number.isFinite(parsedDurationMs) && parsedDurationMs > 0 ? parsedDurationMs : 2800,
      breathAmp: Number.isFinite(spec.breathAmp) ? spec.breathAmp : 0.024,
      groundOffset: Number.isFinite(spec.groundOffset) ? spec.groundOffset : 0.04,
      startSec: Number.isFinite(spec.startSec) && spec.startSec > 0 ? spec.startSec : 0,
      trimStartSec: Number.isFinite(parsedTrimStart) && parsedTrimStart > 0 ? parsedTrimStart : 0,
      trimOutSec: Number.isFinite(parsedTrimOut) && parsedTrimOut > 0 ? parsedTrimOut : null,
      interactStartSec: Number.isFinite(parsedInteractStart) && parsedInteractStart > 0 ? parsedInteractStart : null,
      blendPolicy: VALID_BLEND_POLICIES.has(rawBlendPolicy) ? rawBlendPolicy : null,
      lockGaze: Boolean(spec.lockGaze),
      beats: sanitizeBeatsSpec(spec.beats),
      anchor: sanitizeAnchorSpec(spec.anchor),
      scale: Number.isFinite(parsedScale) && parsedScale > 0 ? Math.max(0.25, Math.min(4, parsedScale)) : 1,
      holdLoop: Array.isArray(spec.holdLoop) && spec.holdLoop.length === 2 ? spec.holdLoop.map(Number) : null,
      aspect: typeof spec.aspect === 'string' ? spec.aspect : null,
      mode: 'procedural',
      videoUrl: null,
      frames: [],
      spritesheet: null,
      imageUrl: null
    };

    const videoUrl = registerAsset(spec.video || `${actionId}.webm`);
    if (videoUrl) {
      resolved.videoUrl = videoUrl;
      resolved.mode = 'video';
    }

    if (Array.isArray(spec.frames) && spec.frames.length > 0) {
      const urls = spec.frames.map(registerAsset).filter(Boolean);
      if (urls.length > 0) {
        resolved.frames = urls;
        if (resolved.mode === 'procedural') resolved.mode = 'frames';
      }
    }

    if (spec.spritesheet && spec.spritesheet.file) {
      const sheetUrl = registerAsset(spec.spritesheet.file);
      if (sheetUrl) {
        resolved.spritesheet = {
          url: sheetUrl,
          cols: spec.spritesheet.cols || 2,
          rows: spec.spritesheet.rows || 2,
          count: spec.spritesheet.count || ((spec.spritesheet.cols || 2) * (spec.spritesheet.rows || 2)),
          fps: spec.spritesheet.fps || resolved.fps
        };
        if (resolved.mode === 'procedural') resolved.mode = 'spritesheet';
      }
    }

    const imageUrl = registerAsset(spec.image || `${actionId}.png`);
    if (imageUrl) {
      resolved.imageUrl = imageUrl;
      if (resolved.mode === 'procedural') resolved.mode = 'image';
    }

    actions[actionId] = resolved;
  }

  // Memes pool (for AI whisper/chat image attachments — checks memesDir first, then assetsDir)
  const memes = {};
  if (manifest.memes && typeof manifest.memes === 'object') {
    for (const [key, desc] of Object.entries(manifest.memes)) {
      const url =
        registerFromDir(memesDir, `${key}.png`) ||
        registerFromDir(memesDir, `${key}.webp`) ||
        registerFromDir(memesDir, `${key}.gif`) ||
        registerAsset(`${key}.png`);
      if (url) {
        memes[key] = { key, description: String(desc || key), url };
      }
    }
  }
  if (isSafeScanDir(memesDir)) {
    for (const f of readdirSync(memesDir)) {
      if (f.startsWith('_')) continue;
      const ext = extname(f).toLowerCase();
      if (ext !== '.png' && ext !== '.webp' && ext !== '.gif') continue;
      const key = basename(f, ext);
      if (memes[key]) continue;
      const url = registerFromDir(memesDir, f);
      if (url) {
        memes[key] = { key, description: key, url };
      }
    }
  }

  const customSfx = {};
  if (manifest.sfx && typeof manifest.sfx === 'object') {
    for (const [key, relFile] of Object.entries(manifest.sfx)) {
      const url = registerAsset(relFile);
      if (url) customSfx[key] = url;
    }
  }

  return {
    id: chosen.id,
    name: manifest.name || chosen.name,
    description: manifest.description || chosen.description,
    outfitCode: manifest.outfitCode || '',
    rootPath: skinRoot,
    assetsDir,
    groundLineRatio: Number.isFinite(manifest.groundLineRatio) ? manifest.groundLineRatio : 0.92,
    actions,
    pools,
    memes,
    customSfx,
    quotesOverride: manifest.quotes || null,
    staticRoutes,
    hasRealAssets: Object.values(actions).some((a) => a.mode !== 'procedural')
  };
}

export function loadCasualSkinPack(skinsDir) {
  return loadSkinPack(skinsDir, DEFAULT_SKIN_ID);
}

function createEmptyFallbackSkin(skinId) {
  const actions = {};
  for (const id of ACTION_IDS) {
    actions[id] = {
      id,
      loop: ['idle', 'walk', 'dangle', 'sleep_loop', 'work_thinking'].includes(id),
      fps: 8,
      durationMs: 2600,
      breathAmp: 0.024,
      groundOffset: 0.04,
      startSec: 0,
      trimStartSec: 0,
      trimOutSec: null,
      interactStartSec: null,
      blendPolicy: null,
      lockGaze: false,
      beats: null,
      anchor: null,
      scale: 1,
      holdLoop: null,
      aspect: null,
      mode: 'procedural',
      videoUrl: null,
      frames: [],
      spritesheet: null,
      imageUrl: null
    };
  }
  return {
    id: skinId || DEFAULT_SKIN_ID,
    name: { zh: '藤田ことね（私服）', ja: '藤田ことね（私服）' },
    description: { zh: '内置占位模式', ja: '内蔵フォールバック' },
    outfitCode: 'casl-0000',
    rootPath: '',
    assetsDir: '',
    groundLineRatio: 0.92,
    actions,
    pools: defaultPools(),
    memes: {},
    customSfx: {},
    quotesOverride: null,
    staticRoutes: new Map(),
    hasRealAssets: false
  };
}

export function serializeSkinForRenderer(skin) {
  return {
    id: skin.id,
    name: skin.name,
    description: skin.description,
    outfitCode: skin.outfitCode,
    groundLineRatio: skin.groundLineRatio,
    hasRealAssets: skin.hasRealAssets,
    actions: skin.actions,
    pools: skin.pools,
    memes: skin.memes,
    customSfx: skin.customSfx,
    quotesOverride: skin.quotesOverride
  };
}
