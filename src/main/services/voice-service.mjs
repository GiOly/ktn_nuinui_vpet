/**
 * Offline-first Fujita Kotone Voice Service:
 *   0. Layer 0 (always-on offline authentic Kotone voice):
 *      Read-only bundled `voice-pack/` (with `manifest.json` `text` + `aliases` lookup)
 *      enabling 0ms, zero-GPU, zero-network playback for all 68 built-in quotes on any PC.
 *   1. Local GPU Engine (optional, for dynamic AI chat / custom lines):
 *      Local Irodori-TTS v5 FastAPI server (`fktn` 藤田ことね)
 *      - Endpoints: GET /health, GET /models/info, POST /voice -> 48kHz 16-bit mono PCM WAV
 *      - Pure-Node PCM `padWavTail` post-processing (22ms raised-cosine fade + 220ms silence pad)
 *        prevents Chromium/WASAPI buffer truncation at the end of spoken syllables.
 *      - Priority serial inference queue (concurrency 1, high > normal > precache) with
 *        per-caller abort isolation + automatic priority promotion.
 *   2. SHA-256 atomic disk cache with WAV header/size validation + LRU pruning.
 */

import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync
} from 'node:fs';
import { join } from 'node:path';

export const DEFAULT_IRODORI_URL = 'http://127.0.0.1:5000';
export const DEFAULT_IRODORI_MODEL = 'fktn';
export const DEFAULT_IRODORI_STYLE = 'Neutral';
export const DEFAULT_IRODORI_STEPS = 16;
export const DEFAULT_IRODORI_LENGTH = 1.04;
export const DEFAULT_IRODORI_CFG_SCALE = 5.0;

export const IRODORI_STYLES = Object.freeze([
  'Neutral',
  'Happy',
  'Excited',
  'Angry',
  'Sad',
  'Warm',
  'Shy',
  'Whisper',
  'Surprised',
  'Playful',
  'Troubled',
  'Inner'
]);

export const IRODORI_STYLE_LABELS = Object.freeze({
  Neutral: '自然默认',
  Happy: '明亮开心',
  Excited: '元气兴奋',
  Angry: '傲娇吐槽',
  Sad: '委屈失落',
  Warm: '温柔治愈',
  Shy: '害羞脸红',
  Whisper: '轻声悄悄话',
  Surprised: '吃惊反应',
  Playful: '俏皮捉弄',
  Troubled: '慌张困扰',
  Inner: '小声独白'
});

const STYLE_LOOKUP_LOWER = new Map(IRODORI_STYLES.map((s) => [s.toLowerCase(), s]));

export const MOOD_TO_STYLE = Object.freeze({
  neutral: 'Neutral',
  default: 'Neutral',
  idle: 'Neutral',
  idle_blink: 'Neutral',
  happy: 'Happy',
  smile: 'Happy',
  welcome: 'Happy',
  pat: 'Happy',
  happy_pat: 'Happy',
  idle_wave: 'Happy',
  excited: 'Excited',
  coin_sparkle: 'Excited',
  idol_cheer: 'Excited',
  cheer: 'Excited',
  celebrate: 'Excited',
  angry: 'Angry',
  pout: 'Angry',
  tsukkomi: 'Angry',
  deadpan: 'Angry',
  annoyed: 'Angry',
  sad: 'Sad',
  cry: 'Sad',
  warm: 'Warm',
  gentle: 'Warm',
  comfort: 'Warm',
  wake: 'Warm',
  sleep_wake: 'Warm',
  quiet_report: 'Warm',
  shy: 'Shy',
  shy_blush: 'Shy',
  blush: 'Shy',
  timid: 'Shy',
  whisper: 'Whisper',
  whisper_1: 'Whisper',
  whisper_2: 'Whisper',
  sleep: 'Whisper',
  sleep_mumble: 'Whisper',
  sleep_start: 'Whisper',
  sleep_loop: 'Whisper',
  sleep_talk: 'Whisper',
  surprised: 'Surprised',
  shock: 'Surprised',
  dangle: 'Surprised',
  bounce_dizzy: 'Surprised',
  impact: 'Surprised',
  playful: 'Playful',
  tease: 'Playful',
  edge_peek: 'Playful',
  troubled: 'Troubled',
  dizzy: 'Troubled',
  error: 'Troubled',
  inner: 'Inner',
  thinking: 'Inner',
  work_thinking: 'Inner',

  // Kotone daily actions
  idol_wink_kiss: 'Happy',
  wave_glowstick: 'Excited',
  peek_passbook: 'Playful',
  fix_hairpin: 'Shy',
  big_stretch: 'Warm',
  music_groove: 'Happy',
  eat_pudding: 'Happy',
  eat_onigiri: 'Warm',
  caught_snacking: 'Surprised',
  wrap_gift: 'Warm'
});

const PRIORITY_RANK = Object.freeze({ precache: 0, normal: 1, high: 2 });
const IRODORI_QUEUE_MAX_PENDING = 3;
const IRODORI_PRECACHE_MAX_PENDING = 16;
const DEFAULT_MAX_QUEUE_WAIT_MS = 15_000;
const IRODORI_TIMEOUT_MS = 45_000;
const DEFAULT_MAX_CACHE_FILES = 200;
const DEFAULT_MAX_CACHE_BYTES = 100 * 1024 * 1024; // 100 MB

const KANA_RE = /[\u3040-\u309F\u30A0-\u30FF\u31F0-\u31FF\uFF66-\uFF9F]/;

export function hasJapaneseKana(text) {
  return KANA_RE.test(String(text || ''));
}

export function cleanTextForTts(text, { language } = {}) {
  let s = String(text || '');
  if (!s.trim()) return '';

  // Strip internal directive tags first so they never affect language detection or speech
  s = s.replace(/\[(?:MEME|ACTION|JA|STYLE)\s*[:：][^\]]*\]/gi, '');

  const isJa = language === 'ja' || (!language && hasJapaneseKana(s));
  const codePlaceholder = isJa ? 'コードは省略でーす' : '代码略';

  s = s.replace(/```[\s\S]*?```/g, ` ${codePlaceholder} `);
  s = s.replace(/`([^`\n]+)`/g, (_m, inner) => {
    const trimmed = String(inner || '').trim();
    if (!trimmed) return '';
    return trimmed.length > 48 ? ` ${codePlaceholder} ` : trimmed;
  });

  s = s.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ');
  s = s.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
  s = s.replace(/\bhttps?:\/\/[^\s<>()]+/gi, ' ');
  s = s.replace(/\bwww\.[^\s<>()]+/gi, ' ');
  s = s.replace(/^\s{0,3}#{1,6}\s+/gm, '');
  s = s.replace(/^\s*>\s?/gm, '');
  s = s.replace(/^\s*(?:[-*+•]|\d+[.)])\s+/gm, '');
  s = s.replace(/(\*\*|__|~~)/g, '');
  s = s.replace(/\*/g, '');
  s = s.replace(/(?<![a-zA-Z0-9])_+|_+(?![a-zA-Z0-9])/g, '');
  s = s.replace(/(?:^|\s)#{1,6}(?=\s|$)/g, ' ');
  s = s.replace(/\p{Extended_Pictographic}/gu, '');
  s = s.replace(/[\uFE0E\uFE0F\u200D♪♡♥★☆✨🪙☀️🌙🎵🎶💫⭐🌟🔥💡⚡🔔🔕🎉🎊]/g, '');

  return s.replace(/\s+/g, ' ').trim();
}

export function isValidWavBuffer(buf) {
  return Boolean(
    Buffer.isBuffer(buf) &&
    buf.length > 44 &&
    buf.toString('ascii', 0, 4) === 'RIFF' &&
    buf.toString('ascii', 8, 12) === 'WAVE'
  );
}

/**
 * Pure-Node 16-bit PCM WAV tail polish:
 * Applies a short raised-cosine fade-out on the last `fadeMs` of PCM samples and appends
 * `silenceMs` of clean digital zero silence so Chromium / Windows WASAPI buffers never clip
 * the trailing syllable of synthesized speech. Non-PCM or malformed buffers pass through untouched.
 */
export function padWavTail(buf, { fadeMs = 22, silenceMs = 220 } = {}) {
  if (!isValidWavBuffer(buf)) return buf;

  let audioFormat = 0;
  let numChannels = 0;
  let sampleRate = 0;
  let blockAlign = 0;
  let bitsPerSample = 0;
  let dataStart = -1;
  let dataSize = 0;

  let offset = 12;
  while (offset + 8 <= buf.length) {
    const id = buf.toString('ascii', offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    const payloadStart = offset + 8;
    if (payloadStart > buf.length) break;

    if (id === 'fmt ' && size >= 16 && payloadStart + 16 <= buf.length) {
      audioFormat = buf.readUInt16LE(payloadStart);
      numChannels = buf.readUInt16LE(payloadStart + 2);
      sampleRate = buf.readUInt32LE(payloadStart + 4);
      blockAlign = buf.readUInt16LE(payloadStart + 12);
      bitsPerSample = buf.readUInt16LE(payloadStart + 14);
    } else if (id === 'data') {
      dataStart = payloadStart;
      dataSize = Math.min(size, buf.length - payloadStart);
      break;
    }

    const paddedSize = size + (size & 1);
    offset = payloadStart + paddedSize;
  }

  if (
    audioFormat !== 1 ||
    bitsPerSample !== 16 ||
    numChannels < 1 ||
    numChannels > 8 ||
    sampleRate < 8000 ||
    sampleRate > 192000 ||
    blockAlign !== numChannels * 2 ||
    dataStart < 0 ||
    dataSize < blockAlign
  ) {
    return buf;
  }

  const totalFrames = Math.floor(dataSize / blockAlign);
  const safeFadeMs = Math.max(0, Number(fadeMs) || 0);
  const safeSilenceMs = Math.max(0, Number(silenceMs) || 0);
  const fadeFrames = Math.min(totalFrames, Math.round(sampleRate * (safeFadeMs / 1000)));
  const padFrames = Math.round(sampleRate * (safeSilenceMs / 1000));

  if (fadeFrames === 0 && padFrames === 0) return buf;

  const origPcmBytes = totalFrames * blockAlign;
  const outPcmBytes = (totalFrames + padFrames) * blockAlign;
  const outBuf = Buffer.alloc(44 + outPcmBytes);

  // Canonical 44-byte PCM WAV header
  outBuf.write('RIFF', 0, 4, 'ascii');
  outBuf.writeUInt32LE(36 + outPcmBytes, 4);
  outBuf.write('WAVE', 8, 4, 'ascii');
  outBuf.write('fmt ', 12, 4, 'ascii');
  outBuf.writeUInt32LE(16, 16);
  outBuf.writeUInt16LE(1, 20);
  outBuf.writeUInt16LE(numChannels, 22);
  outBuf.writeUInt32LE(sampleRate, 24);
  outBuf.writeUInt32LE(sampleRate * blockAlign, 28);
  outBuf.writeUInt16LE(blockAlign, 32);
  outBuf.writeUInt16LE(16, 34);
  outBuf.write('data', 36, 4, 'ascii');
  outBuf.writeUInt32LE(outPcmBytes, 40);

  // Copy original PCM samples; trailing `padFrames * blockAlign` bytes are already zeroed (silence)
  buf.copy(outBuf, 44, dataStart, dataStart + origPcmBytes);

  if (fadeFrames > 0) {
    const startFrame = totalFrames - fadeFrames;
    for (let i = 0; i < fadeFrames; i++) {
      const gain = 0.5 * (1 + Math.cos((Math.PI * (i + 1)) / fadeFrames));
      const frameByteOffset = 44 + (startFrame + i) * blockAlign;
      for (let ch = 0; ch < numChannels; ch++) {
        const sampleOff = frameByteOffset + ch * 2;
        const sample = outBuf.readInt16LE(sampleOff);
        const scaled = Math.max(-32768, Math.min(32767, Math.round(sample * gain)));
        outBuf.writeInt16LE(scaled, sampleOff);
      }
    }
  }

  return outBuf;
}

export function mapMoodToIrodoriStyle(input, fallback = DEFAULT_IRODORI_STYLE) {
  const safeFallback = STYLE_LOOKUP_LOWER.get(String(fallback || '').trim().toLowerCase()) || DEFAULT_IRODORI_STYLE;
  if (!input) return safeFallback;
  const raw = String(input).trim().toLowerCase();
  if (!raw) return safeFallback;
  if (STYLE_LOOKUP_LOWER.has(raw)) return STYLE_LOOKUP_LOWER.get(raw);
  if (MOOD_TO_STYLE[raw]) return MOOD_TO_STYLE[raw];
  if (raw.includes('wake')) return 'Warm';
  if (raw.includes('sleep') || raw.includes('whisper')) return 'Whisper';
  if (raw.includes('error') || raw.includes('trouble')) return 'Troubled';
  if (raw.includes('angry') || raw.includes('pout')) return 'Angry';
  if (raw.includes('shy') || raw.includes('blush')) return 'Shy';
  if (raw.includes('cheer') || raw.includes('excite') || raw.includes('glowstick') || raw.includes('sparkle')) return 'Excited';
  if (raw.includes('happy') || raw.includes('smile') || raw.includes('pat')) return 'Happy';
  if (raw.includes('sad') || raw.includes('cry')) return 'Sad';
  if (raw.includes('surpris') || raw.includes('dizzy') || raw.includes('dangle')) return 'Surprised';
  if (raw.includes('think')) return 'Inner';
  return safeFallback;
}

function normalizeBaseUrl(url) {
  const raw = String(url || DEFAULT_IRODORI_URL).trim();
  const base = raw || DEFAULT_IRODORI_URL;
  return base.replace(/\/+$/, '');
}

function normalizePriority(priority) {
  const p = String(priority || 'normal').trim().toLowerCase();
  if (p === 'high' || p === 'precache') return p;
  return 'normal';
}

function detectAudioMime(buf) {
  if (buf && buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WAVE') {
    return 'audio/wav';
  }
  return 'audio/mpeg';
}

function sleepAbortable(ms, signal) {
  if (!ms || ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolveSleep) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolveSleep();
    }, ms);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      resolveSleep();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function atomicWriteFile(outPath, buf) {
  const tmp = `${outPath}.${process.pid}.${Date.now()}.part`;
  try {
    writeFileSync(tmp, buf);
    renameSync(tmp, outPath);
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* ignore */ }
    try {
      writeFileSync(outPath, buf);
    } catch {
      throw err;
    }
  }
}

export async function listIrodoriModels(url = DEFAULT_IRODORI_URL) {
  const baseUrl = normalizeBaseUrl(url);
  const res = await fetch(`${baseUrl}/models/info`, {
    method: 'GET',
    signal: AbortSignal.timeout(5_000)
  });
  if (!res.ok) {
    throw new Error(`Irodori /models/info HTTP ${res.status}`);
  }
  const json = await res.json();
  const entries = Object.values(json && typeof json === 'object' ? json : {});
  return entries
    .filter((entry) => entry && typeof entry === 'object')
    .map((entry) => ({
      id: String(entry.model_name || entry.id2spk?.['0'] || '').trim(),
      name: String(entry.display_name || entry.model_name || '').trim(),
      engine: String(entry.engine || 'irodori-tts-v5-small'),
      device: String(entry.device || 'unknown'),
      language: String(entry.language || 'JP'),
      styles: entry.style2id && typeof entry.style2id === 'object' ? Object.keys(entry.style2id) : [...IRODORI_STYLES]
    }))
    .filter((m) => m.id);
}

export async function checkIrodoriHealth(url = DEFAULT_IRODORI_URL) {
  const baseUrl = normalizeBaseUrl(url);
  try {
    const res = await fetch(`${baseUrl}/health`, {
      method: 'GET',
      signal: AbortSignal.timeout(4_000)
    });
    if (!res.ok) {
      return {
        ok: false,
        url: baseUrl,
        error: `HTTP ${res.status}`,
        models: [],
        modelDetails: []
      };
    }
    const data = await res.json();
    const modelIds = Array.isArray(data?.models) ? data.models.map(String) : [];
    let modelDetails = [];
    try {
      modelDetails = await listIrodoriModels(baseUrl);
    } catch {
      modelDetails = modelIds.map((id) => ({ id, name: id, styles: [...IRODORI_STYLES] }));
    }
    return {
      ok: data?.status === 'ok',
      url: baseUrl,
      status: String(data?.status || 'unknown'),
      engine: String(data?.engine || 'irodori-tts-v5-small'),
      device: String(data?.device || 'unknown'),
      initializing: data?.device === 'initializing',
      models: modelIds,
      modelDetails
    };
  } catch (err) {
    return {
      ok: false,
      url: baseUrl,
      error: err?.name === 'TimeoutError' ? '连接超时（本地语音服务未响应）' : (err?.message || String(err)),
      models: [],
      modelDetails: []
    };
  }
}

export function createVoiceService({
  cacheDir,
  bundledVoiceDir = null,
  maxCacheFiles = DEFAULT_MAX_CACHE_FILES,
  maxCacheBytes = DEFAULT_MAX_CACHE_BYTES
}) {
  mkdirSync(cacheDir, { recursive: true });
  const irodoriInFlight = new Map();

  // Layer 0: Always-available read-only offline bundled voice pack (`voice-pack/manifest.json`)
  const bundledExactMap = new Map();
  const bundledTextMap = new Map();
  const bundledAnyExactMap = new Map();
  const bundledAnyTextMap = new Map();

  function registerBundledCandidate(model, style, rawText, absFile) {
    const cleaned = cleanTextForTts(rawText, { language: 'ja' });
    if (!cleaned) return;
    const exactKey = `${model}|${style}|${cleaned}`;
    const looseKey = `${model}|${cleaned}`;
    const anyExactKey = `${style}|${cleaned}`;
    if (!bundledExactMap.has(exactKey)) bundledExactMap.set(exactKey, absFile);
    if (!bundledTextMap.has(looseKey)) bundledTextMap.set(looseKey, absFile);
    if (!bundledAnyExactMap.has(anyExactKey)) bundledAnyExactMap.set(anyExactKey, absFile);
    if (!bundledAnyTextMap.has(cleaned)) bundledAnyTextMap.set(cleaned, absFile);
  }

  if (bundledVoiceDir) {
    try {
      const manifestPath = join(bundledVoiceDir, 'manifest.json');
      if (existsSync(manifestPath)) {
        const parsed = JSON.parse(readFileSync(manifestPath, 'utf8'));
        const list = Array.isArray(parsed?.entries) ? parsed.entries : [];
        for (const entry of list) {
          if (!entry || typeof entry.file !== 'string' || typeof entry.text !== 'string') continue;
          const model = String(entry.model || parsed?.model || DEFAULT_IRODORI_MODEL).trim() || DEFAULT_IRODORI_MODEL;
          const style = mapMoodToIrodoriStyle(entry.style, DEFAULT_IRODORI_STYLE);
          const absFile = join(bundledVoiceDir, entry.file);
          if (!existsSync(absFile)) continue;
          registerBundledCandidate(model, style, entry.text, absFile);
          if (Array.isArray(entry.aliases)) {
            for (const alias of entry.aliases) {
              if (typeof alias === 'string' && alias.trim()) {
                registerBundledCandidate(model, style, alias, absFile);
              }
            }
          }
        }
        if (parsed?.aliases && typeof parsed.aliases === 'object') {
          const defaultModel = String(parsed?.model || DEFAULT_IRODORI_MODEL).trim() || DEFAULT_IRODORI_MODEL;
          for (const [aliasText, target] of Object.entries(parsed.aliases)) {
            if (typeof aliasText !== 'string' || typeof target !== 'string') continue;
            const cleanedTarget = cleanTextForTts(target, { language: 'ja' });
            const targetFile =
              bundledTextMap.get(`${defaultModel}|${cleanedTarget}`) ||
              bundledAnyTextMap.get(cleanedTarget) ||
              (existsSync(join(bundledVoiceDir, target)) ? join(bundledVoiceDir, target) : null);
            if (targetFile) {
              registerBundledCandidate(defaultModel, DEFAULT_IRODORI_STYLE, aliasText, targetFile);
            }
          }
        }
      }
    } catch {
      // Ignore corrupt/missing optional voice-pack manifest
    }
  }

  function tryReadBundledVoice(model, style, cleaned) {
    if (bundledAnyTextMap.size === 0 || !cleaned) return null;
    const hitPath =
      bundledExactMap.get(`${model}|${style}|${cleaned}`) ||
      bundledTextMap.get(`${model}|${cleaned}`) ||
      bundledAnyExactMap.get(`${style}|${cleaned}`) ||
      bundledAnyTextMap.get(cleaned);
    if (!hitPath || !existsSync(hitPath)) return null;
    try {
      const buf = readFileSync(hitPath);
      if (!buf || buf.length < 128) return null;
      return {
        ...buildResult({ cached: true, provider: 'irodori', buffer: buf, style }),
        bundled: true
      };
    } catch {
      return null;
    }
  }

  // Priority serial inference queue for local Irodori-TTS GPU protection (concurrency = 1)
  let irodoriRunning = false;
  const irodoriQueues = {
    high: [],
    normal: [],
    precache: []
  };

  function removeFromQueue(item) {
    const bucket = irodoriQueues[item.priority];
    if (!bucket) return false;
    const idx = bucket.indexOf(item);
    if (idx !== -1) {
      bucket.splice(idx, 1);
      return true;
    }
    return false;
  }

  function cleanupQueueItem(item) {
    if (item.expireTimer) {
      clearTimeout(item.expireTimer);
      item.expireTimer = null;
    }
    if (item.signal && item.onAbort) {
      item.signal.removeEventListener('abort', item.onAbort);
      item.onAbort = null;
    }
  }

  function popNextIrodoriItem() {
    for (const prio of ['high', 'normal', 'precache']) {
      if (irodoriQueues[prio].length > 0) {
        return irodoriQueues[prio].shift();
      }
    }
    return null;
  }

  function promoteQueueItem(item, nextPriority, nextMaxWaitMs) {
    if (!item || item.settled || item.started) return false;
    const nextPrio = normalizePriority(nextPriority);
    if (PRIORITY_RANK[nextPrio] <= PRIORITY_RANK[item.priority]) return false;
    if (!removeFromQueue(item)) return false;

    item.priority = nextPrio;
    item.enqueuedAt = Date.now();
    if (Number.isFinite(Number(nextMaxWaitMs)) && Number(nextMaxWaitMs) > 0) {
      item.maxQueueWaitMs = Math.max(item.maxQueueWaitMs || 0, Number(nextMaxWaitMs));
      if (item.expireTimer) {
        clearTimeout(item.expireTimer);
        item.expireTimer = setTimeout(item.dropWithNull, item.maxQueueWaitMs);
        item.expireTimer.unref?.();
      }
    }
    irodoriQueues[nextPrio].push(item);
    return true;
  }

  function enqueueIrodoriTask(taskFn, { priority = 'normal', maxQueueWaitMs = DEFAULT_MAX_QUEUE_WAIT_MS, signal = null } = {}) {
    if (signal?.aborted) {
      return { item: null, promise: Promise.resolve(null) };
    }
    const prio = normalizePriority(priority);
    const maxWait = Number.isFinite(Number(maxQueueWaitMs)) ? Number(maxQueueWaitMs) : DEFAULT_MAX_QUEUE_WAIT_MS;

    if (irodoriRunning) {
      if (prio === 'high' && irodoriQueues.high.length >= IRODORI_QUEUE_MAX_PENDING) {
        return { item: null, promise: Promise.reject(new Error('Irodori-TTS 队列已满（本地 GPU 正在忙碌，请稍后再试）')) };
      }
      if (prio === 'normal' && (irodoriQueues.high.length + irodoriQueues.normal.length) >= IRODORI_QUEUE_MAX_PENDING) {
        return { item: null, promise: Promise.reject(new Error('Irodori-TTS 队列已满（本地 GPU 正在忙碌，请稍后再试）')) };
      }
      if (prio === 'precache' && irodoriQueues.precache.length >= IRODORI_PRECACHE_MAX_PENDING) {
        return { item: null, promise: Promise.resolve(null) };
      }
    }

    let createdItem = null;
    const promise = new Promise((resolve, reject) => {
      const item = {
        priority: prio,
        taskFn,
        resolve,
        reject,
        enqueuedAt: Date.now(),
        maxQueueWaitMs: maxWait,
        signal,
        expireTimer: null,
        onAbort: null,
        started: false,
        settled: false,
        dropWithNull: null
      };

      const dropWithNull = () => {
        if (item.settled) return;
        item.settled = true;
        removeFromQueue(item);
        cleanupQueueItem(item);
        item.resolve(null);
      };
      item.dropWithNull = dropWithNull;

      if (irodoriRunning && maxWait > 0 && Number.isFinite(maxWait)) {
        item.expireTimer = setTimeout(dropWithNull, maxWait);
        item.expireTimer.unref?.();
      }

      if (signal) {
        item.onAbort = dropWithNull;
        signal.addEventListener('abort', item.onAbort, { once: true });
      }

      createdItem = item;
      irodoriQueues[prio].push(item);
      drainIrodoriQueue();
    });

    return { item: createdItem, promise };
  }

  function drainIrodoriQueue() {
    if (irodoriRunning) return;

    let item = popNextIrodoriItem();
    while (item) {
      cleanupQueueItem(item);
      if (item.settled) {
        item = popNextIrodoriItem();
        continue;
      }
      const expired =
        item.maxQueueWaitMs > 0 &&
        Number.isFinite(item.maxQueueWaitMs) &&
        (Date.now() - item.enqueuedAt) > item.maxQueueWaitMs;
      if (expired || item.signal?.aborted) {
        item.settled = true;
        item.resolve(null);
        item = popNextIrodoriItem();
        continue;
      }
      break;
    }

    if (!item) return;

    item.started = true;
    irodoriRunning = true;
    Promise.resolve()
      .then(() => item.taskFn())
      .then(
        (val) => {
          if (!item.settled) {
            item.settled = true;
            item.resolve(val);
          }
        },
        (err) => {
          if (!item.settled) {
            item.settled = true;
            item.reject(err);
          }
        }
      )
      .finally(() => {
        irodoriRunning = false;
        drainIrodoriQueue();
      });
  }

  function pruneCache() {
    try {
      const names = readdirSync(cacheDir);
      const now = Date.now();
      const entries = [];
      let totalBytes = 0;

      for (const name of names) {
        const full = join(cacheDir, name);
        let st;
        try {
          st = statSync(full);
        } catch {
          continue;
        }
        if (!st.isFile()) continue;
        if (name.endsWith('.part')) {
          if (now - st.mtimeMs > 5 * 60_000) {
            try { unlinkSync(full); } catch { /* ignore */ }
          }
          continue;
        }
        if (!name.endsWith('.audio')) continue;
        entries.push({ path: full, size: st.size, mtimeMs: st.mtimeMs });
        totalBytes += st.size;
      }

      if (entries.length <= maxCacheFiles && totalBytes <= maxCacheBytes) {
        return { pruned: 0, remaining: entries.length, totalBytes };
      }

      entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
      let pruned = 0;
      let remaining = entries.length;
      for (const e of entries) {
        if (remaining <= maxCacheFiles && totalBytes <= maxCacheBytes) break;
        try {
          unlinkSync(e.path);
          totalBytes -= e.size;
          remaining -= 1;
          pruned += 1;
        } catch {
          // Ignore locked files on Windows
        }
      }
      return { pruned, remaining, totalBytes };
    } catch {
      return { pruned: 0, remaining: 0, totalBytes: 0 };
    }
  }

  pruneCache();

  function buildResult({ cached, provider, buffer, style }) {
    const mime = detectAudioMime(buffer);
    const dataUrl = `data:${mime};base64,${buffer.toString('base64')}`;
    return {
      cached,
      provider,
      mime,
      mimeType: mime,
      buffer,
      dataUrl,
      audioDataUrl: dataUrl,
      ...(style ? { style } : {})
    };
  }

  function makeCachePath(provider, keyPayload) {
    const hash = createHash('sha256').update(keyPayload).digest('hex').slice(0, 24);
    const cacheKey = `${provider}_${hash}`;
    return { cacheKey, outPath: join(cacheDir, `${cacheKey}.audio`) };
  }

  function tryReadCache(outPath, provider, style) {
    if (!existsSync(outPath)) return null;
    try {
      const buf = readFileSync(outPath);
      if (!isValidWavBuffer(buf)) {
        try { unlinkSync(outPath); } catch { /* ignore */ }
        return null;
      }
      const now = new Date();
      try { utimesSync(outPath, now, now); } catch { /* ignore */ }
      return buildResult({ cached: true, provider, buffer: buf, style });
    } catch {
      return null;
    }
  }

  function resolveIrodoriParams(cfg = {}, opts = {}) {
    const url = normalizeBaseUrl(opts.irodoriUrl ?? cfg.irodoriUrl ?? DEFAULT_IRODORI_URL);
    const model = String(opts.irodoriModel ?? cfg.irodoriModel ?? DEFAULT_IRODORI_MODEL).trim() || DEFAULT_IRODORI_MODEL;
    const defaultStyle = mapMoodToIrodoriStyle(cfg.irodoriStyle, DEFAULT_IRODORI_STYLE);
    const style = mapMoodToIrodoriStyle(
      opts.style ?? opts.mood ?? opts.scene ?? opts.action,
      defaultStyle
    );
    const rawLen = Number(opts.irodoriLength ?? cfg.irodoriLength ?? DEFAULT_IRODORI_LENGTH);
    const length = Number.isFinite(rawLen) ? Math.max(0.5, Math.min(2.0, rawLen)) : DEFAULT_IRODORI_LENGTH;
    const rawSteps = Number(opts.irodoriSteps ?? cfg.irodoriSteps ?? DEFAULT_IRODORI_STEPS);
    const steps = Number.isFinite(rawSteps) ? Math.max(4, Math.min(100, Math.round(rawSteps))) : DEFAULT_IRODORI_STEPS;
    const rawCfg = Number(opts.irodoriCfgScale ?? cfg.irodoriCfgScale ?? DEFAULT_IRODORI_CFG_SCALE);
    const cfgScale = Number.isFinite(rawCfg) ? Math.max(0.5, Math.min(15.0, rawCfg)) : DEFAULT_IRODORI_CFG_SCALE;
    return {
      url,
      model,
      style,
      length,
      steps,
      cfgScale,
      keyPayload: (cleaned) => `irodori|v2|${model}|${style}|${length.toFixed(2)}|${steps}|${cfgScale.toFixed(2)}|${cleaned}`
    };
  }

  function createIrodoriFetchTask({ text, url, model, style, length, steps, cfgScale, internalSignal }) {
    const baseUrl = normalizeBaseUrl(url);
    const params = new URLSearchParams({
      text,
      model_name: model,
      style,
      length: String(length),
      num_steps: String(steps),
      cfg_scale_speaker: String(cfgScale)
    });

    return async () => {
      if (internalSignal?.aborted) return null;
      const timeoutSignal = AbortSignal.timeout(IRODORI_TIMEOUT_MS);
      const fetchSignal = internalSignal && typeof AbortSignal.any === 'function'
        ? AbortSignal.any([internalSignal, timeoutSignal])
        : timeoutSignal;
      const res = await fetch(`${baseUrl}/voice?${params.toString()}`, {
        method: 'POST',
        signal: fetchSignal
      });
      if (!res.ok) {
        const detail = await res.text().catch(() => '');
        throw new Error(`Irodori-TTS HTTP ${res.status}: ${detail.slice(0, 160)}`);
      }
      const arrBuf = await res.arrayBuffer();
      const rawBuf = Buffer.from(arrBuf);
      if (!isValidWavBuffer(rawBuf)) {
        throw new Error('Irodori-TTS returned invalid WAV audio');
      }
      return padWavTail(rawBuf, { fadeMs: 22, silenceMs: 220 });
    };
  }

  function attachCallerToSharedIrodoriJob(sharedJob, { priority, maxQueueWaitMs, signal, fallbackCtx }) {
    if (signal?.aborted) {
      return Promise.resolve(null);
    }

    const caller = {
      priority: normalizePriority(priority),
      signal: signal || null,
      aborted: false,
      onAbort: null
    };
    sharedJob.callers.add(caller);

    if (PRIORITY_RANK[caller.priority] > PRIORITY_RANK[sharedJob.priority]) {
      sharedJob.priority = caller.priority;
      promoteQueueItem(sharedJob.queueItem, caller.priority, maxQueueWaitMs);
    }

    return new Promise((resolveCaller, rejectCaller) => {
      let settled = false;
      const cleanupCaller = () => {
        if (caller.signal && caller.onAbort) {
          caller.signal.removeEventListener('abort', caller.onAbort);
          caller.onAbort = null;
        }
        sharedJob.callers.delete(caller);
      };

      if (signal) {
        caller.onAbort = () => {
          caller.aborted = true;
          cleanupCaller();
          if (sharedJob.callers.size === 0 && !sharedJob.finished) {
            try { sharedJob.internalAbort.abort(); } catch { /* ignore */ }
          }
          if (!settled) {
            settled = true;
            resolveCaller(null);
          }
        };
        signal.addEventListener('abort', caller.onAbort, { once: true });
      }

      sharedJob.promise.then(
        (res) => {
          cleanupCaller();
          if (settled) return;
          settled = true;
          resolveCaller(res);
        },
        (irodoriErr) => {
          cleanupCaller();
          if (settled) return;
          if (caller.aborted || signal?.aborted) {
            settled = true;
            resolveCaller(null);
            return;
          }
          const offlineMode = String(fallbackCtx.offlineFallbackMode || '').trim().toLowerCase();
          if ((offlineMode === 'silent' || offlineMode === 'bundled-only') && fallbackCtx.throwOnOffline !== true) {
            settled = true;
            resolveCaller(null);
            return;
          }
          settled = true;
          const reason = irodoriErr?.name === 'TimeoutError'
            ? '推理超时 (45s)'
            : (irodoriErr?.message || String(irodoriErr));
          rejectCaller(new Error(`Irodori-TTS 合成失败（${fallbackCtx.url}，请确认本地语音服务已启动）：${reason}`));
        }
      );
    });
  }

  async function synthesizeIrodoriCached(cleaned, cfg, opts) {
    const resolved = resolveIrodoriParams(cfg, opts);
    const { url, model, style, length, steps, cfgScale } = resolved;
    const priority = normalizePriority(opts.priority);
    const maxQueueWaitMs = opts.maxQueueWaitMs ?? DEFAULT_MAX_QUEUE_WAIT_MS;
    const signal = opts.signal || null;

    if (signal?.aborted) return null;

    if (opts.bypassBundled !== true) {
      const bundledHit = tryReadBundledVoice(model, style, cleaned);
      if (bundledHit) return bundledHit;
    }

    const { cacheKey, outPath } = makeCachePath('irodori', resolved.keyPayload(cleaned));
    const hit = tryReadCache(outPath, 'irodori', style);
    if (hit) return hit;

    const fallbackCtx = {
      url,
      offlineFallbackMode: opts.offlineFallbackMode ?? cfg.offlineFallbackMode ?? '',
      throwOnOffline: opts.throwOnOffline
    };

    if (irodoriInFlight.has(cacheKey)) {
      const existingJob = irodoriInFlight.get(cacheKey);
      return attachCallerToSharedIrodoriJob(existingJob, { priority, maxQueueWaitMs, signal, fallbackCtx });
    }

    const internalAbort = new AbortController();
    const taskFn = createIrodoriFetchTask({
      text: cleaned,
      url,
      model,
      style,
      length,
      steps,
      cfgScale,
      internalSignal: internalAbort.signal
    });

    const { item: queueItem, promise: rawQueuePromise } = enqueueIrodoriTask(taskFn, {
      priority,
      maxQueueWaitMs,
      signal: internalAbort.signal
    });

    const sharedJob = {
      priority,
      queueItem,
      internalAbort,
      callers: new Set(),
      finished: false,
      promise: null
    };

    sharedJob.promise = rawQueuePromise
      .then((buf) => {
        if (buf === null) return null;
        if (!isValidWavBuffer(buf)) {
          throw new Error('Irodori-TTS returned invalid WAV audio');
        }
        atomicWriteFile(outPath, buf);
        pruneCache();
        return buildResult({ cached: false, provider: 'irodori', buffer: buf, style });
      })
      .finally(() => {
        sharedJob.finished = true;
        if (irodoriInFlight.get(cacheKey) === sharedJob) {
          irodoriInFlight.delete(cacheKey);
        }
      });

    sharedJob.promise.catch(() => {});
    irodoriInFlight.set(cacheKey, sharedJob);

    return attachCallerToSharedIrodoriJob(sharedJob, { priority, maxQueueWaitMs, signal, fallbackCtx });
  }

  /**
   * Supports both calling styles:
   *   1. synthesize(text, voiceCfg, options)
   *   2. synthesize({ text, style, mood, priority, maxQueueWaitMs, irodoriUrl, ... })
   */
  function synthesize(textOrParams, voiceCfgArg = null, optionsArg = null) {
    let rawText = '';
    let cfg = {};
    let opts = {};

    if (typeof textOrParams === 'string') {
      rawText = textOrParams;
      cfg = (voiceCfgArg && typeof voiceCfgArg === 'object') ? voiceCfgArg : {};
      opts = (optionsArg && typeof optionsArg === 'object') ? optionsArg : {};
    } else if (textOrParams && typeof textOrParams === 'object') {
      rawText = textOrParams.text || '';
      cfg = {
        ...(voiceCfgArg && typeof voiceCfgArg === 'object' ? voiceCfgArg : {}),
        ...textOrParams
      };
      opts = {
        ...(optionsArg && typeof optionsArg === 'object' ? optionsArg : {}),
        ...textOrParams
      };
    }

    const cleaned = cleanTextForTts(rawText, { language: opts.language ?? cfg.language });
    if (!cleaned) {
      return Promise.reject(new Error('Empty text for TTS'));
    }

    if (opts.bypassBundled !== true) {
      const resolvedForBundle = resolveIrodoriParams(cfg, opts);
      let bundledHit = tryReadBundledVoice(resolvedForBundle.model, resolvedForBundle.style, cleaned);
      if (!bundledHit && (opts.jaText || cfg.jaText)) {
        const cleanedJa = cleanTextForTts(opts.jaText || cfg.jaText, { language: 'ja' });
        if (cleanedJa && cleanedJa !== cleaned) {
          bundledHit = tryReadBundledVoice(resolvedForBundle.model, resolvedForBundle.style, cleanedJa);
        }
      }
      if (bundledHit) {
        return Promise.resolve(bundledHit);
      }
    }

    return synthesizeIrodoriCached(cleaned, cfg, opts);
  }

  async function precacheQuotes(entries, voiceCfg = {}, { signal = null, yieldMs = 40 } = {}) {
    const list = Array.isArray(entries) ? entries : [];
    const stats = { total: list.length, cached: 0, synthesized: 0, failed: 0 };
    if (list.length === 0) return stats;

    const cfg = voiceCfg && typeof voiceCfg === 'object' ? voiceCfg : {};

    for (const rawEntry of list) {
      if (signal?.aborted) break;
      const entry = typeof rawEntry === 'string' ? { text: rawEntry } : (rawEntry || {});
      const rawText = entry.text || entry.voiceText || entry.ja || '';
      const cleaned = cleanTextForTts(rawText, { language: entry.language || 'ja' });
      if (!cleaned) {
        stats.failed += 1;
        continue;
      }

      const styleOpt = entry.style ?? entry.mood ?? entry.tag;
      try {
        const resolved = resolveIrodoriParams(cfg, { style: styleOpt, mood: entry.mood ?? entry.tag });
        const { outPath } = makeCachePath('irodori', resolved.keyPayload(cleaned));
        const existing = tryReadBundledVoice(resolved.model, resolved.style, cleaned) || tryReadCache(outPath, 'irodori', resolved.style);
        if (existing) {
          stats.cached += 1;
          if (yieldMs > 0) await sleepAbortable(Math.min(yieldMs, 10), signal);
          continue;
        }

        const res = await synthesizeIrodoriCached(cleaned, cfg, {
          style: resolved.style,
          priority: 'precache',
          maxQueueWaitMs: 60_000,
          signal,
          offlineFallbackMode: 'silent'
        });
        if (signal?.aborted) break;
        if (res) {
          if (res.cached) stats.cached += 1;
          else stats.synthesized += 1;
        } else {
          stats.failed += 1;
        }
      } catch {
        if (signal?.aborted) break;
        stats.failed += 1;
      }

      if (yieldMs > 0 && !signal?.aborted) {
        await sleepAbortable(yieldMs, signal);
      }
    }

    return stats;
  }

  function hasBundledVoice(text, { model = DEFAULT_IRODORI_MODEL, style = DEFAULT_IRODORI_STYLE } = {}) {
    const cleaned = cleanTextForTts(text, { language: 'ja' });
    if (!cleaned || bundledAnyTextMap.size === 0) return false;
    return Boolean(
      bundledExactMap.has(`${model}|${style}|${cleaned}`) ||
      bundledTextMap.has(`${model}|${cleaned}`) ||
      bundledAnyExactMap.has(`${style}|${cleaned}`) ||
      bundledAnyTextMap.has(cleaned)
    );
  }

  function dispose() {
    // Nothing persistent to tear down
  }

  return {
    synthesize,
    precacheQuotes,
    checkIrodoriHealth,
    listIrodoriModels,
    pruneCache,
    hasBundledVoice,
    mapMoodToIrodoriStyle,
    cleanTextForTts,
    hasJapaneseKana,
    isValidWavBuffer,
    padWavTail,
    dispose,
    IRODORI_STYLES
  };
}
