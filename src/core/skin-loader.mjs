/**
 * Dual-track Skin Pack loader and asset resolver (dsh-pet aligned).
 * Supports:
 *   1. Transparent VP9 WebM video (`video` field or `<action>.webm` — auto-discovered!)
 *   2. Frame sequences (`frames` array of PNGs)
 *   3. Sprite sheets (`spritesheet` object { file, cols, rows, count, fps })
 *   4. Single PNG image (`image` field or `<action>.png`) + procedural plush physics
 *   5. Built-in procedural SVG fallback (zero-asset runnable guarantee)
 * Also loads dsh-pet-style `pools` (idle/turn/moves/categories/clicks/impacts/events/sleep)
 * and `memes` (image + description map for AI whisper/chat).
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, extname, join, relative, resolve } from 'node:path';
import { ACTION_IDS, SKIN_PROTOCOL } from './constants.mjs';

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

export function mimeTypeForPath(filePath) {
  return MIME_BY_EXT[extname(filePath).toLowerCase()] || 'application/octet-stream';
}

function isSafeSubPath(baseDir, candidatePath) {
  const rel = relative(baseDir, candidatePath);
  return rel !== '' && !rel.startsWith('..') && !rel.includes('..\\') && !rel.includes('../');
}

function toSkinUrl(skinId, relPath) {
  const clean = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const normalizedHost = String(skinId || 'casual').trim().toLowerCase();
  return `${SKIN_PROTOCOL}://${encodeURIComponent(normalizedHost)}/${clean.split('/').map(encodeURIComponent).join('/')}`;
}

export function listSkins(skinsDir) {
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
      results.push({
        id: raw.id || entry.name,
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
  results.sort((a, b) => (a.id === 'casual' ? -1 : b.id === 'casual' ? 1 : a.id.localeCompare(b.id)));
  return results;
}

function defaultPools() {
  return {
    idle: ['idle'],
    turn: ['edge_peek'],
    drag: ['dangle'],
    clicks: ['happy_pat', 'idle_wave', 'idol_cheer', 'pout'],
    impacts: ['bounce_dizzy'],
    moves: {
      default: { minDist: 80, maxDist: 260, margin: 20, leadSec: 0.6, tailSec: 0.6 },
      actions: [{ name: 'walk' }]
    },
    categories: [
      { id: '小动作', weight: 30, actions: ['idle_wave', 'edge_peek', 'happy_pat', 'pout'] },
      { id: '偶像与赚钱', weight: 25, actions: ['idol_cheer', 'coin_sparkle', 'work_focus'] }
    ],
    events: {
      balance: ['coin_sparkle', 'idol_cheer', 'idle', 'work_focus', 'pout', 'bounce_dizzy'],
      whisper: ['idle_wave', 'happy_pat', 'edge_peek'],
      workStatus: ['work_focus', 'work_focus', 'idle_wave', 'edge_peek', 'idol_cheer', 'pout']
    },
    sleep: [{ start: ['sleep_start'], loop: ['sleep_loop'], end: ['sleep_wake'] }]
  };
}

export function loadSkinPack(skinsDir, skinId = 'casual') {
  const skins = listSkins(skinsDir);
  const normId = typeof skinId === 'string' ? skinId.trim().toLowerCase() : '';
  const chosen = skins.find(s => s.id === skinId || s.dirName === skinId)
    || skins.find(s => s.id.toLowerCase() === normId || s.dirName.toLowerCase() === normId)
    || skins[0];
  if (!chosen) {
    return createEmptyFallbackSkin(skinId);
  }

  const skinRoot = resolve(chosen.path);
  const manifestPath = join(skinRoot, 'skin.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const assetsDir = resolve(skinRoot, manifest.assetsDir || 'assets');
  const memesDir = resolve(skinRoot, manifest.memesDir || 'memes');
  const staticRoutes = new Map();
  const actions = {};

  function registerFromDir(baseDir, relFile) {
    if (!relFile || typeof relFile !== 'string') return null;
    const absPath = resolve(baseDir, relFile);
    if (!isSafeSubPath(skinRoot, absPath)) return null;
    if (!existsSync(absPath)) return null;
    const st = statSync(absPath);
    if (!st.isFile() || st.size === 0) return null;
    const relFromRoot = relative(skinRoot, absPath).replace(/\\/g, '/');
    const url = toSkinUrl(chosen.id, relFromRoot);
    staticRoutes.set(url, absPath);
    return url;
  }

  const registerAsset = (relFile) => registerFromDir(assetsDir, relFile);

  const declaredActions = manifest.actions || {};
  const allActionIds = new Set([...ACTION_IDS, ...Object.keys(declaredActions)]);

  // Auto-discover any extra .webm or .png placed in assetsDir (dsh-pet drop-in ergonomics!)
  const extraDiscovered = [];
  if (existsSync(assetsDir)) {
    for (const f of readdirSync(assetsDir)) {
      if (f.startsWith('_')) continue;
      const ext = extname(f).toLowerCase();
      if (ext === '.webm' || ext === '.png') {
        const stem = basename(f, ext);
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
  const eventPoolActions = Object.values(pools.events || {}).flatMap(v => (Array.isArray(v) ? v : []));
  const sleepPoolActions = (pools.sleep || []).flatMap(s => [
    ...(Array.isArray(s?.start) ? s.start : []),
    ...(Array.isArray(s?.loop) ? s.loop : []),
    ...(Array.isArray(s?.end) ? s.end : [])
  ]);
  for (const act of [...eventPoolActions, ...sleepPoolActions]) {
    if (act) allActionIds.add(act);
  }
  if (extraDiscovered.length > 0) {
    // Expose auto-discovered animations under a custom category if not already in any pool
    const knownInPools = new Set([
      ...(pools.idle || []),
      ...(pools.turn || []),
      ...(pools.drag || []),
      ...(pools.clicks || []),
      ...(pools.impacts || []),
      ...(pools.moves?.actions || []).map(m => m.name),
      ...(pools.categories || []).flatMap(c => c.actions || []),
      ...eventPoolActions,
      ...sleepPoolActions
    ]);
    const unmapped = extraDiscovered.filter(a => !knownInPools.has(a));
    if (unmapped.length > 0) {
      pools.categories = pools.categories || [];
      pools.categories.push({ id: '自定义动画', weight: 15, actions: unmapped });
    }
  }

  for (const actionId of allActionIds) {
    const spec = declaredActions[actionId] || {};
    const parsedDurationMs = Number(spec.durationMs);
    const resolved = {
      id: actionId,
      loop: spec.loop !== undefined
        ? Boolean(spec.loop)
        : ['idle', 'walk', 'dangle', 'sleep_loop', 'work_focus', 'coin_sparkle', 'idol_cheer'].includes(actionId),
      fps: Number.isFinite(spec.fps) && spec.fps > 0 ? spec.fps : 8,
      durationMs: Number.isFinite(parsedDurationMs) && parsedDurationMs > 0 ? parsedDurationMs : 2800,
      breathAmp: Number.isFinite(spec.breathAmp) ? spec.breathAmp : 0.024,
      groundOffset: Number.isFinite(spec.groundOffset) ? spec.groundOffset : 0.04,
      startSec: Number.isFinite(spec.startSec) && spec.startSec > 0 ? spec.startSec : 0,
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

  // Memes pool (for AI whisper/chat image attachments — checks memesDir first, then assetsDir,
  // and auto-scans memesDir for any extra drop-in PNG/WebP/GIF stickers!)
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
  if (existsSync(memesDir)) {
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
    hasRealAssets: Object.values(actions).some(a => a.mode !== 'procedural')
  };
}

function createEmptyFallbackSkin(skinId) {
  const actions = {};
  for (const id of ACTION_IDS) {
    actions[id] = {
      id,
      loop: ['idle', 'walk', 'dangle', 'sleep_loop', 'work_focus', 'coin_sparkle', 'idol_cheer'].includes(id),
      fps: 8,
      durationMs: 2600,
      breathAmp: 0.024,
      groundOffset: 0.04,
      mode: 'procedural',
      videoUrl: null,
      frames: [],
      spritesheet: null,
      imageUrl: null
    };
  }
  return {
    id: skinId || 'casual',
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
