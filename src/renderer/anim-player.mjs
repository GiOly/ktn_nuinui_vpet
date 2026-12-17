/**
 * Unified single-canvas animation & video compositing engine.
 * Features:
 *   - 3-slot warm decoder pool (active + predicted + hotInterrupt) in real browser DOM,
 *     with 100% backwards-compatible 2-slot mock DOM support for headless unit tests
 *   - 52MB LRU Blob cache with hot-interactive immediate preload + idle background prewarm + on-demand caching
 *   - Unified single-canvas stage for both VP9-Alpha WebM and pre-decoded ImageBitmap PNGs (0ms blank flash)
 *   - In-canvas horizontal mirroring (`setCanvasFlipX`) & per-action anchor/scale calibration
 *   - Seam-aware 3-tier compositing ('cut' | 'kinetic' | 'live' <=33ms live-to-live micro-dissolve)
 *   - Double-buffered zero-stall looping for `holdLoop`, `loop: true` (`sleep_loop`/`work_thinking`), and `trimOutSec`
 *   - Pre-play `requestVideoFrameCallback` registration & `getPresentedMediaTime()` frame-locked clock
 */

import { renderProceduralKotoneSvg } from './procedural-kotone.mjs';

const VIDEO_LOAD_TIMEOUT_MS = 10_000;
const MAX_BLOB_CACHE = 40;
const MAX_BLOB_CACHE_BYTES = 52 * 1024 * 1024; // ~52MB covers full active skin WebM pack in RAM
const ALPHA_PROBE_W = 96;
const ALPHA_PROBE_H = 54;
const ALPHA_PROBE_REFRESH_MS = 60;
const EOF_LEAD_SEC = 0.12;
const HOLD_LOOP_LEAD_SEC = 0.085;
const STAY_LOOP_LEAD_SEC = 0.045;
const LIVE_BLEND_MAX_MS = 33;
const LIVE_BLEND_INITIAL_WEIGHT = 0.38;
const MOTION_BLEND_MAX_MS = 50;
const MOTION_BLEND_INITIAL_WEIGHT = 0.32;
const NEAR_TRANSITION_WINDOW_SEC = 1.8;
const PREWARM_BATCH_SIZE = 2;
const PREWARM_BATCH_DELAY_MS = 420;
const VALID_BLEND_MODES = new Set(['cut', 'kinetic', 'live']);

export function createAnimPlayer({
  videoA,
  videoB,
  videoCanvas = null,
  imageEl,
  sheetCanvas,
  proceduralEl,
  onClipEnded,
  onFrameReady,
  predictNextAction = null
}) {
  const vCtx = videoCanvas?.getContext?.('2d') || null;
  const useVideoCanvas = Boolean(videoCanvas && vCtx);
  const isRealBrowserDom = Boolean(
    useVideoCanvas &&
    typeof HTMLVideoElement !== 'undefined' &&
    videoA instanceof HTMLVideoElement &&
    videoB instanceof HTMLVideoElement
  );

  // Dynamically mount a 3rd 1x1 warm decoder slot in real Chromium DOM so hot interrupts
  // (e.g. dangle@1.25s pickup / dangle@6.0s landing) stay parked independently of predictive pre-cue.
  let videoC = null;
  if (isRealBrowserDom && typeof document !== 'undefined' && typeof document.createElement === 'function') {
    try {
      const c = document.createElement('video');
      c.className = 'anim-layer anim-video-c is-canvas-decoder';
      c.muted = true;
      c.playsInline = true;
      c.preload = 'auto';
      c.hidden = false;
      if (videoB.parentElement) {
        videoB.parentElement.insertBefore(c, videoB.nextSibling);
      } else if (videoA.parentElement) {
        videoA.parentElement.appendChild(c);
      }
      videoA.hidden = false;
      videoB.hidden = false;
      videoC = c;
    } catch {
      videoC = null;
    }
  }

  const videoSlots = videoC ? [videoA, videoB, videoC] : [videoA, videoB];

  const prevCanvas = (useVideoCanvas && typeof document !== 'undefined' && typeof document.createElement === 'function')
    ? document.createElement('canvas')
    : null;
  const prevCtx = prevCanvas?.getContext?.('2d') || null;
  const alphaProbeCanvas = (typeof document !== 'undefined' && typeof document.createElement === 'function')
    ? document.createElement('canvas')
    : null;
  if (alphaProbeCanvas) {
    alphaProbeCanvas.width = ALPHA_PROBE_W;
    alphaProbeCanvas.height = ALPHA_PROBE_H;
  }
  const alphaProbeCtx = alphaProbeCanvas?.getContext?.('2d', { willReadFrequently: true }) || null;

  let alphaProbeVersion = 0;
  let canvasFrameVersion = 0;
  let lastAlphaProbeSyncAt = -Infinity;
  let hasCanvasFrame = false;
  let activeBlend = null; // { startedAt, durationMs, outgoingVideo, outgoingImage, outgoingFlipX, outgoingSpec, usePrevCanvas, retireTimer } | null
  let canvasPumpId = 0;
  let canvasPumpVideo = null;
  let canvasPumpHandle = null;
  let canvasPumpMode = null; // 'rvfc' | 'raf' | null
  let activeCanvasImage = null; // { url, source, width, height, isWide, actionId, spec, flipX } | null
  let canvasFlipX = 1;
  let renderedFlipX = 1;
  let presentedMediaTime = null;
  let presentedActionId = null;

  let preloadedImages = [];
  const decodedImages = new Map(); // imageUrl -> { source: ImageBitmap | HTMLImageElement, width, height, isWide, isBitmap }
  const imageDecodeInFlight = new Set();

  let skin = null;
  let skinGen = 0;
  let currentActionId = null;
  let lastActionOpts = {};
  let activeVideoRef = videoA;
  let videoActiveVisible = false;
  let activeVideoActionId = null;
  let activeImageActionId = null;
  let videoGen = 0;
  let clipGen = 0;
  let loadingVideo = false;
  let loadingVideoEl = null;
  let isPaused = false;
  let playbackRate = 1.0;
  let rateUpdatedDuringSwap = false;
  let fadeOutTimer = null;
  let loadGuardTimer = null;
  let seekTimer = null;
  let imageClipTimer = null;
  let frameTimer = null;
  let prewarmTimer = null;
  let frameIdx = 0;
  let sheetImg = null;
  let activeHoldLoop = null; // [startSec, endSec] | null (ONLY active after reveal!)
  let pendingHoldLoop = null; // [startSec, endSec] | null (queued while incoming decodes)
  let holdCue = null; // { gen, actionId, src, startSec, standby, ready, swapping, targetRate, cleanup } | null
  let hotCue = null; // { gen, skinGen, actionId, src, startSec, standby, ready, swapping, cleanup } | null
  let idleCycleEpoch = 0;
  let preEmptedIdleEpoch = -1;
  const proceduralCache = new Map();
  const blobUrlCache = new Map(); // videoUrl -> { blobUrl, bytes } in LRU order (oldest first)
  let blobCacheBytes = 0;
  const blobInFlight = new Set();

  function nowMs() {
    return typeof performance !== 'undefined' && typeof performance.now === 'function'
      ? performance.now()
      : Date.now();
  }

  function activeVideoEl() {
    return activeVideoRef;
  }

  function inactiveVideoEl() {
    return activeVideoRef === videoA ? videoB : videoA;
  }

  function isSlotDisplayActive(el) {
    if (!el) return false;
    if (isRealBrowserDom) {
      return Boolean(el === activeVideoRef && videoActiveVisible);
    }
    return !el.hidden;
  }

  function resetVideoInlineStyle(el) {
    if (el?.style) {
      el.style.transition = '';
      el.style.opacity = '';
    }
  }

  function retireVideoEl(el) {
    if (!el) return;
    el.classList?.remove('is-front', 'is-back', 'is-fast');
    resetVideoInlineStyle(el);
    el.onended = null;
    if (!isRealBrowserDom) {
      el.hidden = true;
    }
    try { el.pause?.(); } catch { /* ignore */ }
  }

  function applyPlaybackRateTo(el, rateOverride = null) {
    if (!el) return;
    const target = Number.isFinite(rateOverride) ? rateOverride : playbackRate;
    try {
      el.defaultPlaybackRate = target;
      el.playbackRate = target;
    } catch {
      // Ignore playbackRate errors on mock/unready media elements
    }
  }

  function resolveDefaultStartSec(spec) {
    if (!spec) return 0;
    if (Number.isFinite(spec.startSec) && spec.startSec > 0) return spec.startSec;
    if (Number.isFinite(spec.trimStartSec) && spec.trimStartSec > 0) return spec.trimStartSec;
    return 0;
  }

  function getEffectiveEndSec(v, spec) {
    const dur = Number.isFinite(v?.duration) && v.duration > 0 ? v.duration : 0;
    if (!(dur > 0)) return 0;
    const trimOut = Number(spec?.trimOutSec);
    if (Number.isFinite(trimOut) && trimOut > 0.25 && trimOut < dur) {
      return trimOut;
    }
    return dur;
  }

  function clearPrewarmTimer() {
    if (prewarmTimer) {
      clearTimeout(prewarmTimer);
      prewarmTimer = null;
    }
  }

  function isBlobUrlInUse(blobUrl) {
    if (!blobUrl) return false;
    for (const s of videoSlots) {
      if (s?.src === blobUrl) return true;
    }
    return holdCue?.src === blobUrl || hotCue?.src === blobUrl;
  }

  function evictBlobLru(incomingBytes = 0) {
    for (const [key, entry] of blobUrlCache.entries()) {
      if (blobCacheBytes + incomingBytes <= MAX_BLOB_CACHE_BYTES && blobUrlCache.size < MAX_BLOB_CACHE) {
        break;
      }
      if (isBlobUrlInUse(entry.blobUrl)) continue;
      blobUrlCache.delete(key);
      blobCacheBytes = Math.max(0, blobCacheBytes - (entry.bytes || 0));
      try {
        URL.revokeObjectURL(entry.blobUrl);
      } catch {
        // Ignore revoke errors
      }
    }
  }

  function clearBlobCache() {
    clearPrewarmTimer();
    for (const entry of blobUrlCache.values()) {
      if (entry?.blobUrl) {
        try {
          URL.revokeObjectURL(entry.blobUrl);
        } catch {
          // Ignore revoke errors
        }
      }
    }
    blobUrlCache.clear();
    blobCacheBytes = 0;
    blobInFlight.clear();
  }

  function clearDecodedImages() {
    for (const entry of decodedImages.values()) {
      if (entry?.isBitmap && typeof entry.source?.close === 'function') {
        try { entry.source.close(); } catch { /* ignore */ }
      }
    }
    decodedImages.clear();
    imageDecodeInFlight.clear();
    preloadedImages = [];
  }

  function preloadUrls(urls) {
    if (typeof fetch !== 'function' || typeof URL?.createObjectURL !== 'function') return;
    const mySkinGen = skinGen;
    for (const url of urls) {
      if (!url || blobUrlCache.has(url) || blobInFlight.has(url)) continue;
      if (blobUrlCache.size + blobInFlight.size >= MAX_BLOB_CACHE) break;
      if (blobCacheBytes >= MAX_BLOB_CACHE_BYTES) break;
      blobInFlight.add(url);
      fetch(url)
        .then((r) => (r.ok ? r.blob() : null))
        .then((blob) => {
          blobInFlight.delete(url);
          if (!blob || mySkinGen !== skinGen) return;
          const bytes = Number(blob.size) || 0;
          if (bytes <= 0 || bytes > MAX_BLOB_CACHE_BYTES) return;
          evictBlobLru(bytes);
          if (blobCacheBytes + bytes > MAX_BLOB_CACHE_BYTES || blobUrlCache.size >= MAX_BLOB_CACHE) return;
          const blobUrl = URL.createObjectURL(blob);
          blobUrlCache.set(url, { blobUrl, bytes });
          blobCacheBytes += bytes;
        })
        .catch(() => {
          blobInFlight.delete(url);
        });
    }
  }

  function scheduleBackgroundPrewarm(urls, mySkinGen) {
    clearPrewarmTimer();
    if (!Array.isArray(urls) || urls.length === 0) return;
    if (typeof fetch !== 'function' || typeof URL?.createObjectURL !== 'function') return;
    // Skip unsolicited background network fetches in headless Node mocks (no window)
    if (typeof window === 'undefined') return;
    let idx = 0;
    const pump = () => {
      prewarmTimer = null;
      if (mySkinGen !== skinGen || isPaused) return;
      const batch = [];
      while (idx < urls.length && batch.length < PREWARM_BATCH_SIZE) {
        const u = urls[idx++];
        if (u && !blobUrlCache.has(u) && !blobInFlight.has(u)) {
          batch.push(u);
        }
      }
      if (batch.length > 0) {
        preloadUrls(batch);
      }
      if (idx < urls.length && blobUrlCache.size < MAX_BLOB_CACHE && blobCacheBytes < MAX_BLOB_CACHE_BYTES) {
        prewarmTimer = setTimeout(pump, PREWARM_BATCH_DELAY_MS);
        prewarmTimer?.unref?.();
      }
    };
    prewarmTimer = setTimeout(pump, PREWARM_BATCH_DELAY_MS);
    prewarmTimer?.unref?.();
  }

  function preloadImageAsset(url, mySkinGen) {
    if (!url || typeof Image !== 'function' || decodedImages.has(url) || imageDecodeInFlight.has(url)) return;
    imageDecodeInFlight.add(url);
    try {
      const img = new Image();
      img.decoding = 'async';
      const storeDecoded = () => {
        imageDecodeInFlight.delete(url);
        if (mySkinGen !== skinGen) return;
        const w = img.naturalWidth || 0;
        const h = img.naturalHeight || 0;
        if (!(w > 0 && h > 0)) return;
        const isWide = (w / h) > 1.45;
        if (useVideoCanvas && typeof createImageBitmap === 'function') {
          createImageBitmap(img)
            .then((bmp) => {
              if (mySkinGen !== skinGen) {
                try { bmp.close?.(); } catch { /* ignore */ }
                return;
              }
              const prev = decodedImages.get(url);
              if (prev?.isBitmap && typeof prev.source?.close === 'function') {
                try { prev.source.close(); } catch { /* ignore */ }
              }
              decodedImages.set(url, { source: bmp, width: bmp.width || w, height: bmp.height || h, isWide, isBitmap: true });
            })
            .catch(() => {
              if (mySkinGen !== skinGen) return;
              decodedImages.set(url, { source: img, width: w, height: h, isWide, isBitmap: false });
            });
        } else {
          decodedImages.set(url, { source: img, width: w, height: h, isWide, isBitmap: false });
        }
      };
      img.onload = () => {
        if (typeof img.decode === 'function') {
          img.decode().then(storeDecoded).catch(storeDecoded);
        } else {
          storeDecoded();
        }
      };
      img.onerror = () => {
        imageDecodeInFlight.delete(url);
      };
      img.src = url;
      preloadedImages.push(img);
    } catch {
      imageDecodeInFlight.delete(url);
    }
  }

  function resolveVideoSrc(url, { allowLazyCache = true } = {}) {
    const entry = blobUrlCache.get(url);
    if (entry?.blobUrl) {
      // Touch LRU order: move hot clip to most-recently-used tail
      blobUrlCache.delete(url);
      blobUrlCache.set(url, entry);
      return entry.blobUrl;
    }
    if (allowLazyCache && url && typeof window !== 'undefined' && !isPaused) {
      preloadUrls([url]);
    }
    return url;
  }

  function clearActiveBlend({ retireOutgoing = true } = {}) {
    if (!activeBlend) return;
    const prev = activeBlend;
    activeBlend = null;
    if (prev.retireTimer) {
      clearTimeout(prev.retireTimer);
      prev.retireTimer = null;
    }
    if (retireOutgoing && prev.outgoingVideo && prev.outgoingVideo !== activeVideoEl()) {
      retireVideoEl(prev.outgoingVideo);
    }
  }

  function clearHoldCue() {
    if (!holdCue) return;
    const prev = holdCue;
    holdCue = null;
    if (prev.cleanup) {
      try { prev.cleanup(); } catch { /* ignore */ }
    }
    if (prev.standby && prev.standby !== activeVideoEl() && prev.standby !== activeBlend?.outgoingVideo) {
      retireVideoEl(prev.standby);
    }
  }

  function clearHotCue({ preserveIfActive = true } = {}) {
    if (!hotCue) return;
    const prev = hotCue;
    hotCue = null;
    if (prev.cleanup) {
      try { prev.cleanup(); } catch { /* ignore */ }
    }
    if (
      prev.standby &&
      (!preserveIfActive || prev.standby !== activeVideoEl()) &&
      prev.standby !== activeBlend?.outgoingVideo &&
      prev.standby !== holdCue?.standby
    ) {
      retireVideoEl(prev.standby);
    }
  }

  function computeFittedSquareRect(imgW, imgH, canvasW, canvasH) {
    const groundLineRatio = Number.isFinite(skin?.groundLineRatio)
      ? Math.max(0.5, Math.min(1.0, skin.groundLineRatio))
      : 0.92;
    const drawH = canvasH / 1.18;
    const drawW = drawH * (imgW / Math.max(1, imgH));
    const dx = (canvasW - drawW) / 2;
    // Matches CSS img:not(.is-wide-16x9) { translateY((1 - groundLineRatio)*100%) } projected onto
    // canvas.anim-video-canvas { height: 118%; bottom: -7.2% (top: -10.8%) }:
    // hy = 1 - groundLineRatio => cy = ((hy + 0.108) / 1.18) * canvasH (~86.0px at 960x540 & 0.92)
    const dy = (((1 - groundLineRatio) + 0.108) / 1.18) * canvasH;
    return { dx, dy, drawW, drawH };
  }

  function drawSourceToCtx(ctx, source, canvasW, canvasH, { isImage = false, imgW = 0, imgH = 0, isWide = true, flipX = 1, spec = null } = {}) {
    const anchor = spec?.anchor || null;
    const offX = Number.isFinite(anchor?.offsetX) ? anchor.offsetX : 0;
    const offY = Number.isFinite(anchor?.offsetY) ? anchor.offsetY : 0;
    const scale = Number.isFinite(spec?.scale) && spec.scale > 0 ? spec.scale : 1;
    const needTransform = (flipX < 0 || offX !== 0 || offY !== 0 || Math.abs(scale - 1) > 0.0005) &&
      typeof ctx.translate === 'function' && typeof ctx.scale === 'function';

    if (needTransform) {
      ctx.save();
      if (flipX < 0) {
        ctx.translate(canvasW, 0);
        ctx.scale(-1, 1);
      }
      if (offX !== 0 || offY !== 0 || Math.abs(scale - 1) > 0.0005) {
        const px = Number.isFinite(anchor?.cx) ? anchor.cx : canvasW * 0.5;
        const py = Number.isFinite(anchor?.bottomY) ? anchor.bottomY : canvasH * 0.94;
        ctx.translate(px + offX, py + offY);
        ctx.scale(scale, scale);
        ctx.translate(-px, -py);
      }
    }

    if (isImage && !isWide && imgW > 0 && imgH > 0) {
      const { dx, dy, drawW, drawH } = computeFittedSquareRect(imgW, imgH, canvasW, canvasH);
      ctx.drawImage(source, dx, dy, drawW, drawH);
    } else {
      ctx.drawImage(source, 0, 0, canvasW, canvasH);
    }

    if (needTransform) {
      ctx.restore();
    }
  }

  function snapshotImageToPrevCanvas(imgEl, durationMs = LIVE_BLEND_MAX_MS) {
    if (!useVideoCanvas || !prevCanvas || !prevCtx || !(durationMs > 0)) return false;
    if (!imgEl || imgEl.hidden || !imgEl.complete || !(imgEl.naturalWidth > 0) || !(imgEl.naturalHeight > 0)) {
      return false;
    }
    const w = videoCanvas.width || 960;
    const h = videoCanvas.height || 540;
    if (prevCanvas.width !== w || prevCanvas.height !== h) {
      prevCanvas.width = w;
      prevCanvas.height = h;
    }
    try {
      prevCtx.clearRect(0, 0, w, h);
      const isWide = (imgEl.naturalWidth / imgEl.naturalHeight) > 1.45;
      drawSourceToCtx(prevCtx, imgEl, w, h, {
        isImage: true,
        imgW: imgEl.naturalWidth,
        imgH: imgEl.naturalHeight,
        isWide,
        flipX: canvasFlipX
      });
      clearActiveBlend();
      const clampedMs = Math.min(MOTION_BLEND_MAX_MS, durationMs);
      activeBlend = {
        startedAt: nowMs(),
        durationMs: clampedMs,
        initialWeight: clampedMs > LIVE_BLEND_MAX_MS ? MOTION_BLEND_INITIAL_WEIGHT : LIVE_BLEND_INITIAL_WEIGHT,
        outgoingVideo: null,
        outgoingImage: null,
        outgoingFlipX: canvasFlipX,
        outgoingSpec: null,
        usePrevCanvas: true,
        retireTimer: null
      };
      return true;
    } catch {
      activeBlend = null;
      return false;
    }
  }

  function resolveBlendSpec({
    outgoingEl,
    outgoingActId,
    incomingActId,
    incomingSpec,
    outgoingFlipX,
    incomingFlipX,
    instantReveal = false,
    blendMode = null,
    blendDurationMs = null,
    isHoldLoopSwap = false
  }) {
    if (!useVideoCanvas || isHoldLoopSwap) return { mode: 'cut', durationMs: 0 };
    if (outgoingFlipX !== incomingFlipX) return { mode: 'cut', durationMs: 0 };

    const normExplicit = typeof blendMode === 'string' && VALID_BLEND_MODES.has(blendMode) ? blendMode : null;
    const specPolicy = typeof incomingSpec?.blendPolicy === 'string' && VALID_BLEND_MODES.has(incomingSpec.blendPolicy)
      ? incomingSpec.blendPolicy
      : null;
    const chosen = normExplicit || specPolicy;
    if (chosen === 'cut' || chosen === 'kinetic') {
      return { mode: chosen, durationMs: 0 };
    }
    if (chosen === 'live') {
      const durationMs = Number.isFinite(blendDurationMs) && blendDurationMs > 0
        ? Math.min(MOTION_BLEND_MAX_MS, Math.max(1, Math.round(blendDurationMs)))
        : LIVE_BLEND_MAX_MS;
      return { mode: 'live', durationMs };
    }

    // Legacy heuristic (when caller passes neither blendMode nor spec.blendPolicy):
    // - Turning / explicit mid-clip interrupts cut atomically (0ms, zero ghosting)
    // - Natural EOF near-pose chains use <=33ms live-to-live micro-dissolve
    if (outgoingActId === 'turn') return { mode: 'cut', durationMs: 0 };
    const outSpec = outgoingActId ? skin?.actions?.[outgoingActId] : null;
    const effEnd = outgoingEl ? getEffectiveEndSec(outgoingEl, outSpec) : 0;
    const nearEof = Boolean(
      outgoingEl &&
      effEnd > 0 &&
      (outgoingEl.ended || (outgoingEl.currentTime || 0) >= effEnd - 0.30)
    );
    if (instantReveal && !nearEof) {
      return { mode: 'cut', durationMs: 0 };
    }
    if (nearEof) {
      return { mode: 'live', durationMs: LIVE_BLEND_MAX_MS };
    }
    return { mode: 'cut', durationMs: 0 };
  }

  function beginLiveVideoBlend(outgoingEl, outgoingActId, outgoingFlipX, durationMs) {
    clearActiveBlend();
    if (!useVideoCanvas || !outgoingEl || !(durationMs > 0)) return false;
    const hasLiveFrame = outgoingEl.readyState >= 2;
    if (!hasLiveFrame && !hasCanvasFrame) return false;
    const clampedMs = Math.min(MOTION_BLEND_MAX_MS, durationMs);
    let usePrev = false;
    if (!hasLiveFrame && prevCanvas && prevCtx && hasCanvasFrame) {
      const w = videoCanvas.width || 960;
      const h = videoCanvas.height || 540;
      if (prevCanvas.width !== w || prevCanvas.height !== h) {
        prevCanvas.width = w;
        prevCanvas.height = h;
      }
      try {
        prevCtx.clearRect(0, 0, w, h);
        prevCtx.drawImage(videoCanvas, 0, 0, w, h);
        usePrev = true;
      } catch {
        return false;
      }
    }
    outgoingEl.onended = null;
    const blendRef = {
      startedAt: nowMs(),
      durationMs: clampedMs,
      initialWeight: clampedMs > LIVE_BLEND_MAX_MS ? MOTION_BLEND_INITIAL_WEIGHT : LIVE_BLEND_INITIAL_WEIGHT,
      outgoingVideo: usePrev ? null : outgoingEl,
      outgoingImage: null,
      outgoingFlipX,
      outgoingSpec: outgoingActId ? (skin?.actions?.[outgoingActId] || null) : null,
      usePrevCanvas: usePrev,
      retireTimer: null
    };
    if (blendRef.outgoingVideo) {
      blendRef.retireTimer = setTimeout(() => {
        if (activeBlend === blendRef) {
          clearActiveBlend({ retireOutgoing: true });
        }
      }, clampedMs + 16);
      blendRef.retireTimer?.unref?.();
    }
    activeBlend = blendRef;
    return true;
  }

  function beginImageToVideoBlend(outgoingImgState, durationMs) {
    clearActiveBlend();
    if (!useVideoCanvas || !outgoingImgState || !(durationMs > 0)) return false;
    const clampedMs = Math.min(MOTION_BLEND_MAX_MS, durationMs);
    activeBlend = {
      startedAt: nowMs(),
      durationMs: clampedMs,
      initialWeight: clampedMs > LIVE_BLEND_MAX_MS ? MOTION_BLEND_INITIAL_WEIGHT : LIVE_BLEND_INITIAL_WEIGHT,
      outgoingVideo: null,
      outgoingImage: outgoingImgState,
      outgoingFlipX: outgoingImgState.flipX ?? canvasFlipX,
      outgoingSpec: outgoingImgState.spec || null,
      usePrevCanvas: false,
      retireTimer: null
    };
    return true;
  }

  function stopCanvasPump() {
    canvasPumpId += 1;
    if (canvasPumpHandle !== null) {
      if (canvasPumpMode === 'rvfc' && canvasPumpVideo && typeof canvasPumpVideo.cancelVideoFrameCallback === 'function') {
        try { canvasPumpVideo.cancelVideoFrameCallback(canvasPumpHandle); } catch { /* ignore */ }
      } else if (canvasPumpMode === 'raf' && typeof cancelAnimationFrame === 'function') {
        try { cancelAnimationFrame(canvasPumpHandle); } catch { /* ignore */ }
      }
    }
    canvasPumpVideo = null;
    canvasPumpHandle = null;
    canvasPumpMode = null;
  }

  function paintCanvasTarget(target, { isImage = false, imgW = 0, imgH = 0, isWide = true, spec = null, flipX = canvasFlipX } = {}) {
    if (!useVideoCanvas || !target) return false;
    if (!isImage && target.readyState < 2) return false;
    const w = isImage ? (videoCanvas.width || 960) : (target.videoWidth || videoCanvas.width || 960);
    const h = isImage ? (videoCanvas.height || 540) : (target.videoHeight || videoCanvas.height || 540);
    if (videoCanvas.width !== w || videoCanvas.height !== h) {
      videoCanvas.width = w;
      videoCanvas.height = h;
      vCtx.imageSmoothingEnabled = true;
      vCtx.imageSmoothingQuality = 'high';
    }
    try {
      if (activeBlend) {
        const rawT = Math.max(0, (nowMs() - activeBlend.startedAt) / Math.max(1, activeBlend.durationMs));
        if (rawT < 1) {
          const eased = 0.5 * (1 - Math.cos(Math.PI * rawT));
          // Start incoming weight above 0 on frame #0 (0.38 for <=33ms micro-dissolve, 0.16 for motion-coupled blends)
          const initWeight = Number.isFinite(activeBlend.initialWeight)
            ? activeBlend.initialWeight
            : LIVE_BLEND_INITIAL_WEIGHT;
          const wb = initWeight + (1 - initWeight) * eased;
          const wa = 1 - wb;
          vCtx.save();
          vCtx.clearRect(0, 0, w, h);
          vCtx.globalCompositeOperation = 'source-over';
          vCtx.globalAlpha = wa;
          if (activeBlend.outgoingVideo && activeBlend.outgoingVideo.readyState >= 2) {
            drawSourceToCtx(vCtx, activeBlend.outgoingVideo, w, h, {
              isImage: false,
              flipX: activeBlend.outgoingFlipX,
              spec: activeBlend.outgoingSpec
            });
          } else if (activeBlend.outgoingImage?.source) {
            const oi = activeBlend.outgoingImage;
            drawSourceToCtx(vCtx, oi.source, w, h, {
              isImage: true,
              imgW: oi.width,
              imgH: oi.height,
              isWide: oi.isWide,
              flipX: activeBlend.outgoingFlipX,
              spec: activeBlend.outgoingSpec
            });
          } else if (activeBlend.usePrevCanvas && prevCanvas) {
            vCtx.drawImage(prevCanvas, 0, 0, w, h);
          }
          vCtx.globalCompositeOperation = 'lighter';
          vCtx.globalAlpha = wb;
          drawSourceToCtx(vCtx, target, w, h, { isImage, imgW, imgH, isWide, flipX, spec });
          vCtx.restore();
          videoCanvas.hidden = false;
          hasCanvasFrame = true;
          renderedFlipX = flipX;
          canvasFrameVersion += 1;
          return true;
        }
        clearActiveBlend({ retireOutgoing: true });
      }

      vCtx.globalCompositeOperation = 'source-over';
      vCtx.globalAlpha = 1;
      vCtx.clearRect(0, 0, w, h);
      drawSourceToCtx(vCtx, target, w, h, { isImage, imgW, imgH, isWide, flipX, spec });
      videoCanvas.hidden = false;
      hasCanvasFrame = true;
      renderedFlipX = flipX;
      canvasFrameVersion += 1;
      return true;
    } catch {
      clearActiveBlend({ retireOutgoing: true });
      return false;
    }
  }

  function paintVideoToCanvas(v) {
    const spec = activeVideoActionId ? (skin?.actions?.[activeVideoActionId] || null) : null;
    return paintCanvasTarget(v, { isImage: false, spec, flipX: canvasFlipX });
  }

  function startCanvasPump(v) {
    if (!useVideoCanvas || !v) return;
    stopCanvasPump();
    const myPump = canvasPumpId;
    canvasPumpVideo = v;
    paintVideoToCanvas(v);
    const schedule = () => {
      if (myPump !== canvasPumpId || isPaused || v !== activeVideoEl()) return;
      // Drive at 60Hz rAF only during the <=33ms live micro-dissolve, then lock to low-CPU rVFC in steady state
      if (activeBlend && typeof requestAnimationFrame === 'function') {
        canvasPumpMode = 'raf';
        canvasPumpHandle = requestAnimationFrame(() => {
          canvasPumpHandle = null;
          canvasPumpMode = null;
          if (myPump !== canvasPumpId || isPaused || v !== activeVideoEl()) return;
          paintVideoToCanvas(v);
          schedule();
        });
      } else if (typeof v.requestVideoFrameCallback === 'function') {
        canvasPumpMode = 'rvfc';
        canvasPumpHandle = v.requestVideoFrameCallback((_now, meta) => {
          canvasPumpHandle = null;
          canvasPumpMode = null;
          if (myPump !== canvasPumpId || isPaused || v !== activeVideoEl()) return;
          if (meta && Number.isFinite(meta.mediaTime)) {
            presentedMediaTime = meta.mediaTime;
            presentedActionId = activeVideoActionId;
          } else if (Number.isFinite(v.currentTime)) {
            presentedMediaTime = v.currentTime;
            presentedActionId = activeVideoActionId;
          }
          paintVideoToCanvas(v);
          schedule();
        });
      } else if (typeof requestAnimationFrame === 'function') {
        canvasPumpMode = 'raf';
        canvasPumpHandle = requestAnimationFrame(() => {
          canvasPumpHandle = null;
          canvasPumpMode = null;
          if (myPump !== canvasPumpId || isPaused || v !== activeVideoEl()) return;
          if (Number.isFinite(v.currentTime)) {
            presentedMediaTime = v.currentTime;
            presentedActionId = activeVideoActionId;
          }
          paintVideoToCanvas(v);
          schedule();
        });
      }
    };
    schedule();
  }

  function startImageBlendPump(imgState) {
    if (!useVideoCanvas || !imgState?.source) return;
    stopCanvasPump();
    const myPump = canvasPumpId;
    paintCanvasTarget(imgState.source, {
      isImage: true,
      imgW: imgState.width,
      imgH: imgState.height,
      isWide: imgState.isWide,
      spec: imgState.spec,
      flipX: canvasFlipX
    });
    if (!activeBlend || typeof requestAnimationFrame !== 'function') return;
    const step = () => {
      if (myPump !== canvasPumpId || isPaused || activeCanvasImage !== imgState) return;
      paintCanvasTarget(imgState.source, {
        isImage: true,
        imgW: imgState.width,
        imgH: imgState.height,
        isWide: imgState.isWide,
        spec: imgState.spec,
        flipX: canvasFlipX
      });
      if (activeBlend) {
        canvasPumpMode = 'raf';
        canvasPumpHandle = requestAnimationFrame(step);
      } else {
        canvasPumpMode = null;
        canvasPumpHandle = null;
      }
    };
    canvasPumpMode = 'raf';
    canvasPumpHandle = requestAnimationFrame(step);
  }

  function clearSeekTimer() {
    if (seekTimer) {
      clearTimeout(seekTimer);
      seekTimer = null;
    }
  }

  function clearLoadGuard() {
    clearSeekTimer();
    if (loadGuardTimer) {
      clearTimeout(loadGuardTimer);
      loadGuardTimer = null;
    }
  }

  function clearImageClipTimer() {
    if (imageClipTimer) {
      clearTimeout(imageClipTimer);
      imageClipTimer = null;
    }
  }

  function hideAllExcept(keep) {
    clearLoadGuard();
    clearImageClipTimer();
    if (keep !== 'videos' && keep !== 'canvasImage') {
      // Cancel any in-flight video decode so stale loadeddata/rVFC callbacks can NEVER hijack static views!
      videoGen += 1;
      loadingVideo = false;
      loadingVideoEl = null;
    }
    if (fadeOutTimer) {
      clearTimeout(fadeOutTimer);
      fadeOutTimer = null;
    }
    if (keep !== 'videoA' && keep !== 'videoB' && keep !== 'videos') {
      clearActiveBlend({ retireOutgoing: true });
      stopCanvasPump();
      for (const s of videoSlots) {
        if (keep === 'canvasImage' && s === hotCue?.standby) continue;
        retireVideoEl(s);
      }
      videoActiveVisible = false;
      presentedMediaTime = null;
      presentedActionId = null;
      clearHoldCue();
      activeVideoActionId = null;
      activeHoldLoop = null;
      pendingHoldLoop = null;
      if (keep !== 'canvasImage') {
        hasCanvasFrame = false;
        activeCanvasImage = null;
        if (videoCanvas) videoCanvas.hidden = true;
      }
    }
    if (keep !== 'image') {
      imageEl.hidden = true;
      if (keep !== 'canvasImage') {
        activeImageActionId = null;
      }
    }
    if (keep !== 'sheet') sheetCanvas.hidden = true;
    if (keep !== 'procedural') proceduralEl.hidden = true;
  }

  function stopFrameLoop() {
    if (frameTimer) {
      clearInterval(frameTimer);
      frameTimer = null;
    }
  }

  function scheduleStaticClipEnd(myGen, actionId, loop, durationMs) {
    clearImageClipTimer();
    if (loop || isPaused) return;
    const ms = Number.isFinite(durationMs) && durationMs > 0 ? durationMs : 2200;
    imageClipTimer = setTimeout(() => {
      imageClipTimer = null;
      if (myGen !== clipGen || currentActionId !== actionId || isPaused) return;
      onClipEnded?.(actionId);
    }, ms);
  }

  function showProcedural(actionId, { loop = true, durationMs } = {}) {
    hideAllExcept('procedural');
    const myGen = ++clipGen;
    let svg = proceduralCache.get(actionId);
    if (!svg) {
      svg = renderProceduralKotoneSvg(actionId);
      proceduralCache.set(actionId, svg);
    }
    proceduralEl.innerHTML = svg;
    proceduralEl.hidden = false;
    scheduleStaticClipEnd(myGen, actionId, loop, durationMs);
  }

  function showImage(url, fallbackActionId, { loop = true, durationMs, aspect, blendMode = null, blendDurationMs = null, instantReveal = false, flipX } = {}) {
    const prevFlipX = canvasFlipX;
    const nextFlipX = (flipX === 1 || flipX === -1) ? flipX : canvasFlipX;
    if (flipX === 1 || flipX === -1) {
      canvasFlipX = nextFlipX;
    }

    const cached = useVideoCanvas ? decodedImages.get(url) : null;
    if (useVideoCanvas && cached?.source && cached.width > 0 && cached.height > 0) {
      // Unified single-canvas static PNG path (0ms decode flash, consistent alpha filter & hit-testing)
      const prevVid = activeVideoEl();
      const prevVidAct = activeVideoActionId;
      const hadLiveVideo = Boolean(isSlotDisplayActive(prevVid) && prevVidAct);
      const spec = skin?.actions?.[fallbackActionId] || null;
      const blendSpec = hadLiveVideo
        ? resolveBlendSpec({
            outgoingEl: prevVid,
            outgoingActId: prevVidAct,
            incomingActId: fallbackActionId,
            incomingSpec: spec,
            outgoingFlipX: prevFlipX,
            incomingFlipX: nextFlipX,
            instantReveal,
            blendMode,
            blendDurationMs,
            isHoldLoopSwap: false
          })
        : { mode: 'cut', durationMs: 0 };

      clearLoadGuard();
      clearImageClipTimer();
      videoGen += 1;
      loadingVideo = false;
      loadingVideoEl = null;
      if (fadeOutTimer) {
        clearTimeout(fadeOutTimer);
        fadeOutTimer = null;
      }
      clearHoldCue();
      activeHoldLoop = null;
      pendingHoldLoop = null;
      activeVideoActionId = null;
      videoActiveVisible = false;
      presentedMediaTime = null;
      presentedActionId = null;
      imageEl.hidden = true;
      sheetCanvas.hidden = true;
      proceduralEl.hidden = true;

      let keptOutgoing = null;
      if (blendSpec.mode === 'live' && blendSpec.durationMs > 0 && hadLiveVideo) {
        if (beginLiveVideoBlend(prevVid, prevVidAct, prevFlipX, blendSpec.durationMs)) {
          keptOutgoing = prevVid;
        }
      } else {
        clearActiveBlend({ retireOutgoing: true });
      }
      for (const s of videoSlots) {
        if (s === keptOutgoing || s === hotCue?.standby) continue;
        retireVideoEl(s);
      }

      const myGen = ++clipGen;
      const isWide = aspect === '16:9' || cached.isWide || /edge_(peek_rest|cling)/i.test(String(url || ''));
      activeImageActionId = fallbackActionId;
      activeCanvasImage = {
        url,
        source: cached.source,
        width: cached.width,
        height: cached.height,
        isWide,
        actionId: fallbackActionId,
        spec,
        flipX: nextFlipX
      };
      startImageBlendPump(activeCanvasImage);
      onFrameReady?.(fallbackActionId);
      scheduleStaticClipEnd(myGen, fallbackActionId, loop, durationMs);
      return;
    }

    // Safe DOM <img> fallback (headless Node mock tests or uncached PNG still decoding)
    hideAllExcept('image');
    activeImageActionId = fallbackActionId;
    const myGen = ++clipGen;
    const isWide = aspect === '16:9' || /edge_(peek_rest|cling)/i.test(String(url || ''));
    imageEl.classList?.toggle('is-wide-16x9', isWide);
    imageEl.onload = () => {
      if (myGen !== clipGen) return;
      if (imageEl.naturalWidth > 0 && imageEl.naturalHeight > 0) {
        const wideNatural = (imageEl.naturalWidth / imageEl.naturalHeight) > 1.45;
        imageEl.classList?.toggle('is-wide-16x9', wideNatural);
      }
    };
    imageEl.onerror = () => {
      if (myGen !== clipGen) return;
      showProcedural(fallbackActionId, { loop, durationMs });
    };
    if (imageEl.src !== url) {
      imageEl.src = url;
    } else if (imageEl.complete && imageEl.naturalWidth > 0 && imageEl.naturalHeight > 0) {
      imageEl.classList?.toggle('is-wide-16x9', (imageEl.naturalWidth / imageEl.naturalHeight) > 1.45);
    }
    imageEl.hidden = false;
    if (url && skin) {
      preloadImageAsset(url, skinGen);
    }
    scheduleStaticClipEnd(myGen, fallbackActionId, loop, durationMs);
  }

  function showFrames(frames, fps, loop, fallbackActionId) {
    hideAllExcept('image');
    activeImageActionId = fallbackActionId;
    const myGen = ++clipGen;
    frameIdx = 0;
    imageEl.onload = null;
    imageEl.classList?.remove('is-wide-16x9');
    imageEl.onerror = () => {
      if (myGen !== clipGen) return;
      showProcedural(fallbackActionId, { loop });
    };
    imageEl.src = frames[0];
    imageEl.hidden = false;

    const intervalMs = Math.max(30, Math.round(1000 / Math.max(1, fps)));
    frameTimer = setInterval(() => {
      if (myGen !== clipGen || isPaused) return;
      if (frameIdx + 1 >= frames.length) {
        if (!loop) {
          stopFrameLoop();
          onClipEnded?.(fallbackActionId);
          return;
        }
        frameIdx = 0;
      } else {
        frameIdx += 1;
      }
      imageEl.src = frames[frameIdx];
    }, intervalMs);
  }

  function showSpritesheet(sheet, loop, fallbackActionId) {
    hideAllExcept('sheet');
    const myGen = ++clipGen;
    const ctx = sheetCanvas.getContext('2d');
    const img = new Image();
    sheetImg = img;
    frameIdx = 0;

    img.onerror = () => {
      if (myGen !== clipGen) return;
      showProcedural(fallbackActionId, { loop });
    };
    img.onload = () => {
      if (sheetImg !== img || myGen !== clipGen) return;
      const cellW = Math.floor(img.naturalWidth / sheet.cols);
      const cellH = Math.floor(img.naturalHeight / sheet.rows);
      sheetCanvas.width = cellW;
      sheetCanvas.height = cellH;
      sheetCanvas.hidden = false;

      const drawCell = (idx) => {
        const col = idx % sheet.cols;
        const row = Math.floor(idx / sheet.cols);
        ctx.clearRect(0, 0, cellW, cellH);
        ctx.drawImage(img, col * cellW, row * cellH, cellW, cellH, 0, 0, cellW, cellH);
      };

      drawCell(0);
      const intervalMs = Math.max(30, Math.round(1000 / Math.max(1, sheet.fps)));
      frameTimer = setInterval(() => {
        if (myGen !== clipGen || isPaused) return;
        if (frameIdx + 1 >= sheet.count) {
          if (!loop) {
            stopFrameLoop();
            onClipEnded?.(fallbackActionId);
            return;
          }
          frameIdx = 0;
        } else {
          frameIdx += 1;
        }
        drawCell(frameIdx);
      }, intervalMs);
    };
    img.src = sheet.url;
  }

  function pickIncomingSlot(desiredSrc) {
    if (!isRealBrowserDom) {
      return inactiveVideoEl();
    }
    const candidates = videoSlots.filter((s) => s !== activeVideoRef);
    // 1. Prefer an already-warm non-active slot carrying the exact desiredSrc
    const warm = candidates.find((s) => s.src === desiredSrc && s.readyState >= 2 && s !== hotCue?.standby);
    if (warm) return warm;
    // 2. Preserve hotCue slot if another free slot is available
    const free = candidates.find((s) => s !== hotCue?.standby);
    if (free) return free;
    // 3. Last resort: reclaim hotCue slot cleanly
    clearHotCue();
    return candidates[0] || inactiveVideoEl();
  }

  function pickPreCueSlot(desiredSrc, { forHot = false } = {}) {
    if (!isRealBrowserDom) {
      if (forHot) {
        if (holdCue || loadingVideo) return null;
        return inactiveVideoEl();
      }
      return inactiveVideoEl();
    }
    const excluded = new Set([
      videoActiveVisible ? activeVideoRef : null,
      activeBlend?.outgoingVideo,
      loadingVideoEl
    ]);
    if (forHot) {
      if (holdCue?.standby) excluded.add(holdCue.standby);
    } else if (hotCue?.standby) {
      excluded.add(hotCue.standby);
    }
    const candidates = videoSlots.filter((s) => s && !excluded.has(s));
    if (candidates.length === 0) return null;
    const warm = candidates.find((s) => s.src === desiredSrc && s.readyState >= 2);
    return warm || candidates[0];
  }

  function registerPrePlayRvfcAndPlay(v, onFrame, onError) {
    let settled = false;
    let failed = false;
    let handle = null;
    const fire = (_now, meta) => {
      if (settled || failed) return;
      settled = true;
      handle = null;
      onFrame(meta);
    };
    const hasRvfc = typeof v.requestVideoFrameCallback === 'function';
    if (hasRvfc) {
      handle = v.requestVideoFrameCallback(fire);
    }
    let playRes;
    try {
      playRes = v.play?.();
    } catch (err) {
      failed = true;
      if (handle !== null && typeof v.cancelVideoFrameCallback === 'function') {
        try { v.cancelVideoFrameCallback(handle); } catch { /* ignore */ }
      }
      onError?.(err);
      return;
    }
    if (playRes && typeof playRes.then === 'function') {
      playRes
        .then(() => {
          if (!hasRvfc && !settled && !failed) {
            if (typeof requestAnimationFrame === 'function') {
              requestAnimationFrame(() => requestAnimationFrame(() => fire()));
            } else {
              fire();
            }
          }
        })
        .catch((err) => {
          failed = true;
          if (handle !== null && typeof v.cancelVideoFrameCallback === 'function') {
            try { v.cancelVideoFrameCallback(handle); } catch { /* ignore */ }
          }
          onError?.(err);
        });
    } else if (!hasRvfc) {
      fire();
    }
  }

  function showVideo(
    spec,
    fallbackActionId,
    { forceLoop, fastReveal = false, instantReveal = false, startSec, holdLoop, blendMode = null, blendDurationMs = null, flipX, playbackRate: explicitRate } = {}
  ) {
    clearLoadGuard();
    clearImageClipTimer();
    clearHoldCue();
    clearActiveBlend({ retireOutgoing: true });
    const gen = ++videoGen;
    idleCycleEpoch += 1;
    preEmptedIdleEpoch = -1;
    loadingVideo = true;
    rateUpdatedDuringSwap = false;

    const outgoing = activeVideoEl();
    const desiredSrc = resolveVideoSrc(spec.videoUrl);
    const incoming = pickIncomingSlot(desiredSrc);
    loadingVideoEl = incoming;
    if (hotCue?.standby === incoming) {
      clearHotCue();
    }

    const shouldLoop = forceLoop !== undefined ? Boolean(forceLoop) : Boolean(spec.loop);
    const initialSeek = Number.isFinite(startSec) ? startSec : resolveDefaultStartSec(spec);
    // CRITICAL: NEVER touch activeHoldLoop before reveal() swaps slots, or tickHoldLoop() will seek the outgoing video!
    pendingHoldLoop = Array.isArray(holdLoop) && holdLoop.length === 2 ? holdLoop : null;

    // Fast-click anti-flicker for legacy DOM video layering (non-canvas fallback)
    if (fadeOutTimer) {
      clearTimeout(fadeOutTimer);
      fadeOutTimer = null;
    }
    if (!useVideoCanvas && !outgoing.hidden && outgoing.classList.contains('is-front') && outgoing.style) {
      let needSnap = true;
      if (typeof getComputedStyle === 'function') {
        const op = parseFloat(getComputedStyle(outgoing).opacity);
        if (Number.isFinite(op) && op >= 0.99) needSnap = false;
      }
      if (needSnap) {
        outgoing.style.transition = 'none';
        outgoing.style.opacity = '1';
        void outgoing.offsetWidth;
      }
    }

    const reusedWarmDecoder = Boolean(incoming.src === desiredSrc && incoming.readyState >= 2);
    const targetInitialRate = Number.isFinite(explicitRate)
      ? explicitRate
      : (fallbackActionId === 'idle' ? 1.0 : playbackRate);

    incoming.loop = shouldLoop;
    incoming.muted = true;
    incoming.classList?.remove('is-front', 'is-back', 'is-fast');
    resetVideoInlineStyle(incoming);
    if (fastReveal) incoming.classList?.add('is-fast');
    applyPlaybackRateTo(incoming, targetInitialRate);

    incoming.onended = () => {
      if (gen !== videoGen || isPaused) return;
      if (incoming.loop) {
        incoming.currentTime = 0;
        incoming.play().catch(() => {});
        return;
      }
      if (currentActionId === fallbackActionId) {
        onClipEnded?.(fallbackActionId);
      }
    };

    const fallbackToStatic = () => {
      if (gen !== videoGen) return;
      loadingVideo = false;
      loadingVideoEl = null;
      pendingHoldLoop = null;
      if (spec.imageUrl) {
        showImage(spec.imageUrl, fallbackActionId, { loop: shouldLoop, durationMs: spec.durationMs, aspect: spec.aspect, flipX });
      } else {
        showProcedural(fallbackActionId, { loop: shouldLoop, durationMs: spec.durationMs });
      }
    };

    const reveal = (meta) => {
      if (gen !== videoGen || isPaused) return;
      loadingVideo = false;
      loadingVideoEl = null;

      if (meta && Number.isFinite(meta.mediaTime)) {
        presentedMediaTime = meta.mediaTime;
      } else if (Number.isFinite(incoming.currentTime)) {
        presentedMediaTime = incoming.currentTime;
      }
      presentedActionId = fallbackActionId;

      const prevFlipX = canvasFlipX;
      const nextFlipX = (flipX === 1 || flipX === -1) ? flipX : canvasFlipX;
      const prevActId = activeVideoActionId;
      const prevCanvasImg = activeCanvasImage;
      const wasDomImageVisible = Boolean(!hasCanvasFrame && !imageEl.hidden);

      // Snapshot DOM <img> BEFORE hiding imageEl (fixes dead-code ordering bug!)
      let preparedBlend = false;
      let keepOutgoingLive = false;

      if (useVideoCanvas) {
        const blendSpec = resolveBlendSpec({
          outgoingEl: isSlotDisplayActive(outgoing) ? outgoing : null,
          outgoingActId: prevActId || activeImageActionId,
          incomingActId: fallbackActionId,
          incomingSpec: spec,
          outgoingFlipX: prevFlipX,
          incomingFlipX: nextFlipX,
          instantReveal,
          blendMode,
          blendDurationMs,
          isHoldLoopSwap: false
        });
        if (blendSpec.mode === 'live' && blendSpec.durationMs > 0) {
          if (wasDomImageVisible) {
            preparedBlend = snapshotImageToPrevCanvas(imageEl, blendSpec.durationMs);
          } else if (prevCanvasImg?.source) {
            preparedBlend = beginImageToVideoBlend(prevCanvasImg, blendSpec.durationMs);
          } else if (isSlotDisplayActive(outgoing)) {
            preparedBlend = beginLiveVideoBlend(outgoing, prevActId, prevFlipX, blendSpec.durationMs);
            keepOutgoingLive = preparedBlend;
          }
        }
        if (!preparedBlend) {
          clearActiveBlend({ retireOutgoing: true });
        }
      }

      if (flipX === 1 || flipX === -1) {
        canvasFlipX = nextFlipX;
      }
      imageEl.hidden = true;
      activeImageActionId = null;
      activeCanvasImage = null;
      sheetCanvas.hidden = true;
      proceduralEl.hidden = true;

      if (fadeOutTimer) {
        clearTimeout(fadeOutTimer);
        fadeOutTimer = null;
      }

      if (useVideoCanvas) {
        const resetIdleRate = fallbackActionId === 'idle' && !rateUpdatedDuringSwap && !Number.isFinite(explicitRate);
        const commitRate = resetIdleRate ? 1.0 : playbackRate;
        if (resetIdleRate) playbackRate = 1.0;
        applyPlaybackRateTo(incoming, commitRate);
        activeVideoRef = incoming;
        videoActiveVisible = true;
        activeVideoActionId = fallbackActionId;
        activeHoldLoop = pendingHoldLoop;
        startCanvasPump(incoming);
        if (!keepOutgoingLive && outgoing !== incoming) {
          retireVideoEl(outgoing);
        }
        outgoing.onended = null;
        onFrameReady?.(fallbackActionId);
        return;
      }

      if (instantReveal) {
        if (incoming.style) {
          incoming.style.transition = 'none';
          incoming.style.opacity = '1';
        }
        incoming.classList.add('is-front');
        if (incoming.style) {
          void incoming.offsetWidth;
        }
        if (!outgoing.hidden) {
          retireVideoEl(outgoing);
        }
        outgoing.onended = null;
      } else {
        if (!outgoing.hidden) {
          outgoing.classList.remove('is-front', 'is-fast');
          outgoing.classList.add('is-back');
        }
        outgoing.onended = null;
        if (incoming.style) {
          incoming.style.transition = fastReveal ? 'opacity 0.045s ease-out' : 'opacity 0.055s ease-out';
        }
        incoming.classList.add('is-front');

        const retireMs = fastReveal ? 50 : 60;
        fadeOutTimer = setTimeout(() => {
          fadeOutTimer = null;
          if (gen === videoGen && outgoing !== activeVideoEl()) {
            retireVideoEl(outgoing);
          }
        }, retireMs);
      }

      activeVideoRef = incoming;
      videoActiveVisible = true;
      activeVideoActionId = fallbackActionId;
      activeHoldLoop = pendingHoldLoop;
      onFrameReady?.(fallbackActionId);
    };

    const startPlayback = () => {
      if (gen !== videoGen || isPaused) return;
      incoming.hidden = false;
      const playRate = (fallbackActionId === 'idle' && !rateUpdatedDuringSwap && !Number.isFinite(explicitRate))
        ? 1.0
        : playbackRate;
      applyPlaybackRateTo(incoming, playRate);
      registerPrePlayRvfcAndPlay(incoming, reveal, fallbackToStatic);
    };

    let readyHandled = false;
    const onReady = () => {
      if (readyHandled) return;
      readyHandled = true;
      incoming.removeEventListener('loadeddata', onReady);
      incoming.removeEventListener('error', onErr);
      if (gen !== videoGen) return;
      clearLoadGuard();
      if (isPaused) return;

      const curT = Number(incoming.currentTime) || 0;
      const needInitialSeek = Boolean(
        Number.isFinite(incoming.duration) &&
        initialSeek < incoming.duration - 0.15 &&
        (
          (initialSeek > 0 && Math.abs(curT - initialSeek) >= 0.03) ||
          (reusedWarmDecoder && Math.abs(curT - initialSeek) >= 0.04)
        )
      );
      if (needInitialSeek) {
        let seekDone = false;
        const finishSeek = () => {
          if (seekDone) return;
          seekDone = true;
          clearSeekTimer();
          incoming.removeEventListener('seeked', finishSeek);
          if (gen !== videoGen || isPaused) return;
          startPlayback();
        };
        incoming.addEventListener('seeked', finishSeek, { once: true });
        seekTimer = setTimeout(finishSeek, 350);
        incoming.currentTime = initialSeek;
      } else {
        startPlayback();
      }
    };

    const onErr = () => {
      incoming.removeEventListener('loadeddata', onReady);
      incoming.removeEventListener('error', onErr);
      if (gen !== videoGen) return;
      clearLoadGuard();
      const cachedEntry = blobUrlCache.get(spec.videoUrl);
      if (cachedEntry?.blobUrl && incoming.src === cachedEntry.blobUrl) {
        blobUrlCache.delete(spec.videoUrl);
        blobCacheBytes = Math.max(0, blobCacheBytes - (cachedEntry.bytes || 0));
        try { URL.revokeObjectURL(cachedEntry.blobUrl); } catch { /* ignore */ }
      }
      fallbackToStatic();
    };

    loadGuardTimer = setTimeout(() => {
      incoming.removeEventListener('loadeddata', onReady);
      incoming.removeEventListener('error', onErr);
      if (gen !== videoGen) return;
      fallbackToStatic();
    }, VIDEO_LOAD_TIMEOUT_MS);

    if (reusedWarmDecoder) {
      // Reuse already-decoded media pipeline without calling load()!
      onReady();
      return;
    }

    incoming.src = desiredSrc;
    incoming.addEventListener('loadeddata', onReady, { once: true });
    incoming.addEventListener('error', onErr, { once: true });
    incoming.load();
    if (incoming.readyState >= 2) {
      onReady();
    }
  }

  function setSkin(nextSkin) {
    skinGen += 1;
    const mySkinGen = skinGen;
    clearBlobCache();
    clearDecodedImages();
    clearHoldCue();
    clearHotCue();
    clearActiveBlend({ retireOutgoing: true });
    skin = nextSkin;
    activeVideoActionId = null;
    activeCanvasImage = null;
    activeHoldLoop = null;
    pendingHoldLoop = null;
    playbackRate = 1.0;

    // 1. Immediately preload hot interactive WebMs into RAM LRU blob cache (<5ms pickup/click/walk response)
    const hotIds = [
      'idle', 'walk', 'walk_left', 'dangle', 'happy_pat', 'shy_blush', 'idle_wave',
      'pout', 'edge_cling', 'edge_cling_left', 'bounce_dizzy'
    ];
    const warmPriorityIds = [
      'sleep_start', 'sleep_loop', 'sleep_wake', 'whisper_1', 'whisper_2',
      'work_thinking', 'turn', 'edge_peek'
    ];
    const hotUrls = [];
    const coldUrls = [];
    const seenUrls = new Set();
    for (const id of hotIds) {
      const u = skin?.actions?.[id]?.videoUrl;
      if (u && !seenUrls.has(u)) {
        seenUrls.add(u);
        hotUrls.push(u);
      }
    }
    preloadUrls(hotUrls);

    for (const id of warmPriorityIds) {
      const u = skin?.actions?.[id]?.videoUrl;
      if (u && !seenUrls.has(u)) {
        seenUrls.add(u);
        coldUrls.push(u);
      }
    }
    for (const spec of Object.values(skin?.actions || {})) {
      const u = spec?.videoUrl;
      if (u && !seenUrls.has(u)) {
        seenUrls.add(u);
        coldUrls.push(u);
      }
    }
    if (coldUrls.length > 0) {
      scheduleBackgroundPrewarm(coldUrls, mySkinGen);
    }

    // 2. Pre-decode static PNGs into ImageBitmap (with HTMLImageElement fallback) for 0ms canvas PNG swaps
    if (typeof Image === 'function') {
      const seenImg = new Set();
      for (const spec of Object.values(skin?.actions || {})) {
        if (spec?.mode === 'image' && spec?.imageUrl && !seenImg.has(spec.imageUrl)) {
          seenImg.add(spec.imageUrl);
          preloadImageAsset(spec.imageUrl, mySkinGen);
        }
      }
      // Also pre-decode fallback PNGs if present
      for (const spec of Object.values(skin?.actions || {})) {
        if (spec?.imageUrl && !seenImg.has(spec.imageUrl)) {
          seenImg.add(spec.imageUrl);
          preloadImageAsset(spec.imageUrl, mySkinGen);
        }
      }
    }

    const prev = currentActionId;
    currentActionId = null;
    if (prev) setAction(prev, lastActionOpts);
  }

  function setHoldLoop(range) {
    const normalized = Array.isArray(range) && range.length === 2 ? range : null;
    pendingHoldLoop = normalized;
    if (currentActionId && activeVideoActionId === currentActionId && !loadingVideo) {
      const sameRange =
        (!normalized && !activeHoldLoop) ||
        (normalized && activeHoldLoop && activeHoldLoop[0] === normalized[0] && activeHoldLoop[1] === normalized[1]);
      if (!sameRange) {
        clearHoldCue();
      }
      activeHoldLoop = normalized;
    } else if (!normalized) {
      if (activeHoldLoop) {
        clearHoldCue();
      }
      activeHoldLoop = null;
    }
  }

  function cueVideoIntoSlot({ standby, actionId, desiredSrc, startSec, targetRate = null, isHot = false }) {
    const myGen = videoGen;
    const mySkinGen = skinGen;
    const cue = {
      gen: myGen,
      skinGen: mySkinGen,
      actionId,
      src: desiredSrc,
      startSec,
      standby,
      ready: false,
      swapping: false,
      targetRate,
      cleanup: null
    };
    const isCurrentCue = () => (isHot ? hotCue === cue : holdCue === cue);
    const isValid = () => (
      !disposed &&
      isCurrentCue() &&
      !isPaused &&
      (isHot ? mySkinGen === skinGen : myGen === videoGen)
    );

    let disposed = false;
    const onSeeked = () => {
      standby.removeEventListener?.('seeked', onSeeked);
      if (!isValid()) return;
      cue.ready = true;
    };
    const seekStandby = () => {
      standby.removeEventListener?.('loadeddata', onLoaded);
      if (!isValid()) return;
      try { standby.pause?.(); } catch { /* ignore */ }
      standby.loop = false;
      standby.muted = true;
      applyPlaybackRateTo(standby, Number.isFinite(targetRate) ? targetRate : playbackRate);
      if (Math.abs((standby.currentTime || 0) - startSec) < 0.025 && standby.readyState >= 2) {
        cue.ready = true;
        return;
      }
      standby.addEventListener?.('seeked', onSeeked, { once: true });
      try {
        standby.currentTime = startSec;
      } catch {
        standby.removeEventListener?.('seeked', onSeeked);
      }
    };
    const onLoaded = () => seekStandby();

    cue.cleanup = () => {
      disposed = true;
      standby.removeEventListener?.('loadeddata', onLoaded);
      standby.removeEventListener?.('seeked', onSeeked);
    };

    if (isHot) {
      hotCue = cue;
    } else {
      holdCue = cue;
    }

    try { standby.pause?.(); } catch { /* ignore */ }
    standby.loop = false;
    standby.muted = true;
    standby.onended = null;
    if (standby.src !== desiredSrc) {
      standby.addEventListener?.('loadeddata', onLoaded, { once: true });
      standby.src = desiredSrc;
      standby.load?.();
      if (standby.readyState >= 2) {
        seekStandby();
      }
    } else if (standby.readyState >= 2) {
      seekStandby();
    } else {
      standby.addEventListener?.('loadeddata', onLoaded, { once: true });
    }
    return cue;
  }

  function ensureHoldLoopPreCued(cur, startSec, targetActionId = currentActionId, targetSrc = null, { targetRate = null } = {}) {
    if (loadingVideo || fadeOutTimer || isPaused || holdCue?.swapping) return;
    if (!cur || !cur.src) return;
    const desiredSrc = targetSrc || cur.src;
    if (!desiredSrc) return;
    // Wait until current video is cleanly past initial seek / reveal before cueing standby
    if (startSec > 0 && cur.currentTime < Math.min(startSec, 1.5)) return;
    if (
      holdCue &&
      holdCue.gen === videoGen &&
      holdCue.actionId === targetActionId &&
      Math.abs(holdCue.startSec - startSec) < 0.02 &&
      holdCue.src === desiredSrc &&
      holdCue.standby &&
      holdCue.standby !== cur
    ) {
      return;
    }

    const standby = pickPreCueSlot(desiredSrc, { forHot: false });
    if (!standby || standby === cur) return;
    if (!isRealBrowserDom && !standby.hidden) return;

    clearHoldCue();
    cueVideoIntoSlot({
      standby,
      actionId: targetActionId,
      desiredSrc,
      startSec,
      targetRate,
      isHot: false
    });
  }

  function preParkHotAction(actionId, startSec = 0) {
    if (isPaused || !actionId || !skin) return false;
    const spec = skin?.actions?.[actionId];
    if (!spec || spec.mode !== 'video' || !spec.videoUrl) return false;
    const targetStart = Number.isFinite(startSec) && startSec >= 0 ? startSec : resolveDefaultStartSec(spec);
    const desiredSrc = resolveVideoSrc(spec.videoUrl);
    const activeDisplayedVideo = videoActiveVisible ? activeVideoEl() : null;
    if (
      hotCue &&
      hotCue.skinGen === skinGen &&
      hotCue.actionId === actionId &&
      Math.abs(hotCue.startSec - targetStart) < 0.03 &&
      hotCue.src === desiredSrc &&
      hotCue.standby &&
      hotCue.standby !== activeDisplayedVideo
    ) {
      return true;
    }
    const standby = pickPreCueSlot(desiredSrc, { forHot: true });
    if (!standby || standby === activeDisplayedVideo) return false;
    if (!isRealBrowserDom && !standby.hidden) return false;
    clearHotCue();
    cueVideoIntoSlot({
      standby,
      actionId,
      desiredSrc,
      startSec: targetStart,
      targetRate: actionId === 'idle' ? 1.0 : null,
      isHot: true
    });
    return true;
  }

  function performPreCuedSwap(cue, {
    cur,
    actionId,
    shouldLoop = false,
    opts = {},
    isHot = false,
    isHoldLoopSwap = false,
    isLoopRotate = false,
    notifyReady = true,
    onFallback = null
  }) {
    const standby = cue.standby;
    const myGen = videoGen;
    const myAction = actionId;
    const spec = skin?.actions?.[myAction] || null;
    cue.swapping = true;
    rateUpdatedDuringSwap = false;

    const initialRate = Number.isFinite(opts?.playbackRate)
      ? opts.playbackRate
      : (myAction === 'idle' && !isHoldLoopSwap && !isLoopRotate ? 1.0 : playbackRate);

    standby.loop = Boolean(shouldLoop);
    standby.muted = true;
    applyPlaybackRateTo(standby, initialRate);
    standby.classList?.remove('is-front', 'is-back', 'is-fast');
    if (!isRealBrowserDom && standby.style) {
      standby.style.transition = 'none';
      standby.style.opacity = '0';
    }
    standby.onended = () => {
      if (myGen !== videoGen || isPaused) return;
      if (standby.loop) {
        standby.currentTime = 0;
        standby.play().catch(() => {});
        return;
      }
      if (currentActionId === myAction) {
        onClipEnded?.(myAction);
      }
    };

    const isStillActiveCue = () => (isHot ? hotCue === cue : holdCue === cue);

    const finishSwap = (meta) => {
      if (myGen !== videoGen || isPaused || !isStillActiveCue()) return;

      if (meta && Number.isFinite(meta.mediaTime)) {
        presentedMediaTime = meta.mediaTime;
      } else if (Number.isFinite(standby.currentTime)) {
        presentedMediaTime = standby.currentTime;
      }
      presentedActionId = myAction;

      const prevFlipX = canvasFlipX;
      const nextFlipX = (opts?.flipX === 1 || opts?.flipX === -1) ? opts.flipX : canvasFlipX;
      const prevActId = activeVideoActionId;
      const prevCanvasImg = activeCanvasImage;
      let keepOutgoingLive = false;

      if (useVideoCanvas) {
        const blendSpec = resolveBlendSpec({
          outgoingEl: isSlotDisplayActive(cur) ? cur : null,
          outgoingActId: prevActId || activeImageActionId,
          incomingActId: myAction,
          incomingSpec: spec,
          outgoingFlipX: prevFlipX,
          incomingFlipX: nextFlipX,
          instantReveal: Boolean(opts?.instantReveal),
          blendMode: opts?.blendMode || null,
          blendDurationMs: opts?.blendDurationMs ?? null,
          isHoldLoopSwap: isHoldLoopSwap || isLoopRotate
        });
        if (blendSpec.mode === 'live' && blendSpec.durationMs > 0) {
          if (prevCanvasImg?.source) {
            beginImageToVideoBlend(prevCanvasImg, blendSpec.durationMs);
          } else if (isSlotDisplayActive(cur)) {
            keepOutgoingLive = beginLiveVideoBlend(cur, prevActId, prevFlipX, blendSpec.durationMs);
          }
        } else {
          clearActiveBlend({ retireOutgoing: true });
        }
      }

      if (opts?.flipX === 1 || opts?.flipX === -1) {
        canvasFlipX = nextFlipX;
      }
      imageEl.hidden = true;
      activeImageActionId = null;
      activeCanvasImage = null;
      sheetCanvas.hidden = true;
      proceduralEl.hidden = true;

      // Always re-apply current playbackRate on commit so rates updated during swapping are NEVER dropped!
      const resetIdleRate = myAction === 'idle' && !rateUpdatedDuringSwap && !Number.isFinite(opts?.playbackRate) && !isHoldLoopSwap && !isLoopRotate;
      const commitRate = resetIdleRate ? 1.0 : playbackRate;
      if (resetIdleRate) playbackRate = 1.0;
      applyPlaybackRateTo(standby, commitRate);

      activeVideoRef = standby;
      videoActiveVisible = true;
      activeVideoActionId = myAction;
      if (!isHoldLoopSwap) {
        idleCycleEpoch += 1;
        preEmptedIdleEpoch = -1;
      }

      if (useVideoCanvas) {
        startCanvasPump(standby);
      } else {
        if (standby.style) {
          standby.style.transition = 'none';
          standby.style.opacity = '1';
        }
        standby.classList?.add('is-front');
        if (standby.style) {
          void standby.offsetWidth;
        }
      }

      if (cur && cur !== standby) {
        if (keepOutgoingLive) {
          cur.onended = null;
        } else {
          retireVideoEl(cur);
        }
      }

      if (isHot) {
        if (hotCue === cue) {
          if (cue.cleanup) {
            try { cue.cleanup(); } catch { /* ignore */ }
          }
          hotCue = null;
        }
        clearHoldCue();
      } else {
        if (holdCue === cue) {
          if (cue.cleanup) {
            try { cue.cleanup(); } catch { /* ignore */ }
          }
          holdCue = null;
        }
      }

      if (opts?.holdLoop !== undefined) {
        setHoldLoop(opts.holdLoop);
      }
      if (notifyReady) {
        onFrameReady?.(myAction);
      }
    };

    standby.hidden = false;
    // Fast-path for already-decoded, already-seeked hotCue in real Chromium canvas mode:
    // commit frame #0 immediately (0ms latency) instead of stalling 1-2 frames waiting for next 24fps rVFC!
    const canInstantHotCommit = Boolean(
      isHot &&
      isRealBrowserDom &&
      useVideoCanvas &&
      cue.ready &&
      standby.readyState >= 2 &&
      standby.videoWidth > 0 &&
      standby.videoHeight > 0
    );
    if (canInstantHotCommit) {
      let playRes;
      try {
        playRes = standby.play?.();
      } catch {
        if (isStillActiveCue()) clearHotCue();
        onFallback?.();
        return;
      }
      finishSwap({ mediaTime: standby.currentTime });
      if (playRes && typeof playRes.catch === 'function') {
        playRes.catch(() => {
          if (myGen === videoGen && activeVideoRef === standby && currentActionId === myAction && !isPaused) {
            onFallback?.();
          }
        });
      }
      return;
    }
    registerPrePlayRvfcAndPlay(standby, finishSwap, () => {
      if (isStillActiveCue()) {
        if (isHot) clearHotCue();
        else clearHoldCue();
      }
      if (!isRealBrowserDom) standby.hidden = true;
      onFallback?.();
    });
  }

  function tickHoldLoop() {
    if (isPaused) return;
    if (!currentActionId || activeVideoActionId !== currentActionId) return;
    const v = activeVideoEl();
    if (!v || !isSlotDisplayActive(v) || v.paused || !Number.isFinite(v.duration)) return;

    const spec = skin?.actions?.[currentActionId] || null;

    if (!activeHoldLoop) {
      const effectiveEnd = getEffectiveEndSec(v, spec);
      if (!(effectiveEnd > 0)) return;

      const eofLeadSec = EOF_LEAD_SEC * Math.max(0.5, playbackRate);

      // Case 1: Double-buffered zero-stall rotation for looping clips (sleep_loop, work_thinking)
      // Pre-cues standby 1.5s before effectiveEnd and swaps 120ms early so Chromium native <video loop> stall never fires!
      if (v.loop) {
        const loopStart = (Number.isFinite(spec?.trimStartSec) && spec.trimStartSec > 0 && spec.trimStartSec < effectiveEnd - 0.25)
          ? spec.trimStartSec
          : 0;
        if (v.currentTime >= Math.max(0.25, effectiveEnd - 1.5)) {
          ensureHoldLoopPreCued(v, loopStart, currentActionId, v.src);
        }
        if (
          v.currentTime >= effectiveEnd - eofLeadSec &&
          holdCue &&
          holdCue.gen === videoGen &&
          holdCue.actionId === currentActionId &&
          Math.abs(holdCue.startSec - loopStart) < 0.03 &&
          holdCue.ready &&
          !holdCue.swapping
        ) {
          performPreCuedSwap(holdCue, {
            cur: v,
            actionId: currentActionId,
            shouldLoop: true,
            opts: { blendMode: 'cut' },
            isHot: false,
            isHoldLoopSwap: false,
            isLoopRotate: true,
            notifyReady: false
          });
        }
        return;
      }

      // Case 2: Continuous zero-pause predictive pre-cue & pre-emptive EOF / trimOutSec / stayLoop handoff
      // When `spec.stayLoop = [stayStart, stayEnd]` is configured (e.g. idle.webm [1.333, 5.167]):
      //   - If the predicted next action stays on the same clip (idle -> idle), wrap seamlessly at stayEnd -> stayStart,
      //     bypassing the brake-to-halt outro & stiff keyframe intro completely for silky Live2D-like infinite sway.
      //   - If the predicted next action exits to a different clip (idle -> walk / ambient), let the clip play past
      //     stayEnd through its natural upright outro to effectiveEnd before handing off cleanly.
      const stayLoop = Array.isArray(spec?.stayLoop) && spec.stayLoop.length === 2 ? spec.stayLoop : null;
      const hasStayLoop = Boolean(
        stayLoop &&
        Number.isFinite(stayLoop[0]) &&
        Number.isFinite(stayLoop[1]) &&
        stayLoop[0] >= 0 &&
        stayLoop[1] > stayLoop[0] + 0.5 &&
        stayLoop[1] < effectiveEnd - 0.1
      );
      const cueWindowStart = Math.max(0.25, (hasStayLoop ? stayLoop[1] : effectiveEnd) - 1.5);

      if (v.currentTime >= cueWindowStart) {
        let nextActionId = 'idle';
        let nextStartSec = 0;
        if (typeof predictNextAction === 'function') {
          const predicted = predictNextAction(currentActionId);
          if (typeof predicted === 'string') {
            nextActionId = predicted;
          } else if (predicted && typeof predicted === 'object') {
            nextActionId = predicted.action || null;
            if (Number.isFinite(predicted.startSec)) nextStartSec = predicted.startSec;
          } else {
            nextActionId = null;
          }
        }
        const nextSpec = nextActionId ? skin?.actions?.[nextActionId] : null;
        if (nextActionId && nextSpec?.mode === 'video' && nextSpec?.videoUrl) {
          const useStayWrap = Boolean(
            hasStayLoop &&
            nextActionId === currentActionId &&
            v.currentTime <= stayLoop[1] + 0.12
          );
          if (useStayWrap) {
            nextStartSec = stayLoop[0];
          } else if (!Number.isFinite(nextStartSec) || nextStartSec <= 0) {
            nextStartSec = resolveDefaultStartSec(nextSpec);
          }
          const targetSrc = nextActionId === currentActionId ? v.src : resolveVideoSrc(nextSpec.videoUrl);
          ensureHoldLoopPreCued(v, nextStartSec, nextActionId, targetSrc, {
            targetRate: nextActionId === 'idle' ? 1.0 : null
          });
        }
      }

      const stayLeadSec = STAY_LOOP_LEAD_SEC * Math.max(0.5, playbackRate);
      if (
        hasStayLoop &&
        v.currentTime >= stayLoop[1] - stayLeadSec &&
        v.currentTime <= stayLoop[1] + 0.12 &&
        preEmptedIdleEpoch !== idleCycleEpoch &&
        holdCue &&
        holdCue.gen === videoGen &&
        holdCue.actionId === currentActionId &&
        Math.abs(holdCue.startSec - stayLoop[0]) < 0.03 &&
        holdCue.ready &&
        !holdCue.swapping
      ) {
        preEmptedIdleEpoch = idleCycleEpoch;
        v.onended = null;
        onClipEnded?.(currentActionId, { stayLoop: true, nextStartSec: stayLoop[0] });
        return;
      }

      if (
        v.currentTime >= effectiveEnd - eofLeadSec &&
        preEmptedIdleEpoch !== idleCycleEpoch &&
        holdCue &&
        holdCue.gen === videoGen &&
        holdCue.ready &&
        !holdCue.swapping
      ) {
        preEmptedIdleEpoch = idleCycleEpoch;
        v.onended = null;
        onClipEnded?.(currentActionId);
      } else if (
        spec?.trimOutSec &&
        effectiveEnd < v.duration - 0.05 &&
        v.currentTime >= effectiveEnd &&
        preEmptedIdleEpoch !== idleCycleEpoch
      ) {
        // Respect trimOutSec even when no predictive holdCue was ready
        preEmptedIdleEpoch = idleCycleEpoch;
        v.onended = null;
        onClipEnded?.(currentActionId);
      }
      return;
    }

    // Case 3: Mid-air / mid-clip holdLoop [startSec, endSec] zero-stall double-buffered handoff
    const [startSec, endSec] = activeHoldLoop;
    if (!(endSec > startSec)) return;

    ensureHoldLoopPreCued(v, startSec);

    const leadSec = HOLD_LOOP_LEAD_SEC * Math.max(0.5, playbackRate);
    if (
      holdCue &&
      holdCue.gen === videoGen &&
      holdCue.actionId === currentActionId &&
      Math.abs(holdCue.startSec - startSec) < 0.02 &&
      holdCue.ready &&
      !holdCue.swapping &&
      v.currentTime >= endSec - leadSec
    ) {
      performPreCuedSwap(holdCue, {
        cur: v,
        actionId: currentActionId,
        shouldLoop: false,
        opts: { blendMode: 'cut' },
        isHot: false,
        isHoldLoopSwap: true,
        notifyReady: false,
        onFallback: () => {
          if (v.currentTime >= endSec) v.currentTime = startSec;
        }
      });
      return;
    }

    // Fallback (headless mock tests or standby still decoding)
    if (v.currentTime >= endSec && !(holdCue && holdCue.swapping)) {
      v.currentTime = startSec;
    }
  }

  function seekCurrentTo(sec) {
    if (!Number.isFinite(sec) || sec < 0 || isPaused) return false;
    const v = activeVideoEl();
    if (!v || !isSlotDisplayActive(v) || !Number.isFinite(v.duration) || sec >= v.duration - 0.05) return false;

    // Fast path: if hotCue is already parked at this exact action & target sec (e.g. dangle@6.0s landing), swap with 0ms seek!
    if (
      isRealBrowserDom &&
      currentActionId &&
      hotCue &&
      hotCue.skinGen === skinGen &&
      hotCue.actionId === currentActionId &&
      Math.abs(hotCue.startSec - sec) < 0.04 &&
      hotCue.ready &&
      !hotCue.swapping &&
      hotCue.standby &&
      hotCue.standby !== v
    ) {
      performPreCuedSwap(hotCue, {
        cur: v,
        actionId: currentActionId,
        shouldLoop: Boolean(v.loop),
        opts: { blendMode: 'live' },
        isHot: true,
        isHoldLoopSwap: false,
        notifyReady: false,
        onFallback: () => {
          try {
            v.currentTime = sec;
            if (v.paused && !isPaused) v.play?.().catch(() => {});
          } catch { /* ignore */ }
        }
      });
      return true;
    }

    if (v.seeking && Math.abs((v.currentTime || 0) - sec) < 0.2) {
      if (v.paused && !isPaused) {
        v.play?.().catch(() => {});
      }
      return true;
    }
    try {
      v.currentTime = sec;
      if (v.paused && !isPaused) {
        v.play?.().catch(() => {});
      }
      return true;
    } catch {
      return false;
    }
  }

  function setPlaybackRate(rate) {
    const raw = Number(rate);
    const clamped = Number.isFinite(raw) ? Math.max(0.5, Math.min(2.0, raw)) : 1.0;
    playbackRate = clamped;
    const cur = activeVideoEl();
    if (cur && isSlotDisplayActive(cur)) {
      applyPlaybackRateTo(cur);
    }
    if (loadingVideo && loadingVideoEl) {
      rateUpdatedDuringSwap = true;
      applyPlaybackRateTo(loadingVideoEl);
    } else if (loadingVideo) {
      rateUpdatedDuringSwap = true;
      applyPlaybackRateTo(inactiveVideoEl());
    }
    if (holdCue?.swapping && holdCue.standby) {
      rateUpdatedDuringSwap = true;
      applyPlaybackRateTo(holdCue.standby);
    }
    if (hotCue?.swapping && hotCue.standby) {
      rateUpdatedDuringSwap = true;
      applyPlaybackRateTo(hotCue.standby);
    }
    return playbackRate;
  }

  function setCanvasFlipX(flipX) {
    const next = flipX < 0 ? -1 : 1;
    if (next === canvasFlipX) return canvasFlipX;
    canvasFlipX = next;
    if (useVideoCanvas && hasCanvasFrame && !videoCanvas.hidden) {
      if (activeCanvasImage?.source) {
        activeCanvasImage.flipX = next;
        paintCanvasTarget(activeCanvasImage.source, {
          isImage: true,
          imgW: activeCanvasImage.width,
          imgH: activeCanvasImage.height,
          isWide: activeCanvasImage.isWide,
          spec: activeCanvasImage.spec,
          flipX: next
        });
      } else {
        const cur = activeVideoEl();
        if (cur && isSlotDisplayActive(cur) && cur.readyState >= 2) {
          paintVideoToCanvas(cur);
        }
      }
    }
    return canvasFlipX;
  }

  function isNearTransition() {
    if (loadingVideo || activeBlend || holdCue?.swapping || hotCue?.swapping) {
      return true;
    }
    const v = activeVideoEl();
    if (!v || !isSlotDisplayActive(v) || v.paused || !Number.isFinite(v.duration) || v.duration <= 0) {
      return false;
    }
    if (activeHoldLoop && Number.isFinite(activeHoldLoop[1])) {
      if (activeHoldLoop[1] - (v.currentTime || 0) <= 0.65) {
        return true;
      }
    }
    const spec = currentActionId ? skin?.actions?.[currentActionId] : null;
    const effEnd = getEffectiveEndSec(v, spec);
    if (
      Array.isArray(spec?.stayLoop) &&
      spec.stayLoop.length === 2 &&
      Number.isFinite(spec.stayLoop[1]) &&
      spec.stayLoop[1] < effEnd &&
      Math.abs(spec.stayLoop[1] - (v.currentTime || 0)) <= 0.65
    ) {
      return true;
    }
    if (effEnd > 0 && effEnd - (v.currentTime || 0) <= NEAR_TRANSITION_WINDOW_SEC) {
      return true;
    }
    return false;
  }

  function pause() {
    if (isPaused) return;
    isPaused = true;
    stopCanvasPump();
    clearActiveBlend({ retireOutgoing: true });
    clearHoldCue();
    clearHotCue();
    clearPrewarmTimer();
    clearLoadGuard();
    clearImageClipTimer();
    stopFrameLoop();
    for (const s of videoSlots) {
      try { s?.pause(); } catch { /* ignore */ }
    }
  }

  function resume() {
    if (!isPaused) return;
    isPaused = false;
    if (!currentActionId) return;
    const spec = skin?.actions?.[currentActionId] || skin?.actions?.idle;
    const cur = activeVideoEl();
    if (spec?.mode === 'video' && !loadingVideo && cur && isSlotDisplayActive(cur) && activeVideoActionId === currentActionId) {
      applyPlaybackRateTo(cur);
      const effEnd = getEffectiveEndSec(cur, spec);
      const reachedEnd = Boolean(
        cur.ended ||
        (effEnd > 0 && cur.currentTime >= effEnd - 0.03)
      );
      if (reachedEnd && !cur.loop) {
        startCanvasPump(cur);
        onClipEnded?.(currentActionId);
        return;
      }
      if (reachedEnd && cur.loop) {
        cur.currentTime = resolveDefaultStartSec(spec);
      }
      if (!reachedEnd || cur.loop) {
        cur.play().catch(() => {});
      }
      startCanvasPump(cur);
      return;
    }
    const act = currentActionId;
    currentActionId = null;
    setAction(act, lastActionOpts);
  }

  function destroy() {
    isPaused = true;
    stopCanvasPump();
    clearActiveBlend({ retireOutgoing: true });
    videoGen += 1;
    clipGen += 1;
    skinGen += 1;
    playbackRate = 1.0;
    loadingVideo = false;
    loadingVideoEl = null;
    videoActiveVisible = false;
    activeCanvasImage = null;
    clearHoldCue();
    clearHotCue({ preserveIfActive: false });
    activeHoldLoop = null;
    pendingHoldLoop = null;
    clearPrewarmTimer();
    clearLoadGuard();
    clearImageClipTimer();
    stopFrameLoop();
    if (fadeOutTimer) {
      clearTimeout(fadeOutTimer);
      fadeOutTimer = null;
    }
    for (const s of videoSlots) {
      try { s?.pause(); } catch { /* ignore */ }
    }
    if (videoC) {
      try { videoC.remove(); } catch { /* ignore */ }
      videoC = null;
    }
    clearBlobCache();
    clearDecodedImages();
  }

  function setAction(actionId, opts = {}) {
    if (!actionId) return;
    if (Number.isFinite(opts.playbackRate)) {
      setPlaybackRate(opts.playbackRate);
    }
    if (isPaused) {
      currentActionId = actionId;
      lastActionOpts = { ...opts };
      return;
    }
    if (actionId === currentActionId && !opts.forceRestart) {
      if ((opts.flipX === 1 || opts.flipX === -1) && !loadingVideo && !holdCue?.swapping && !hotCue?.swapping) {
        setCanvasFlipX(opts.flipX);
      }
      if (opts.forceLoop !== undefined) {
        const nextLoop = opts.forceLoop === false ? false : Boolean(opts.forceLoop);
        lastActionOpts = { ...lastActionOpts, forceLoop: nextLoop };
        const cur = activeVideoEl();
        if (cur && isSlotDisplayActive(cur) && activeVideoActionId === actionId) {
          cur.loop = nextLoop;
          if (nextLoop && (cur.ended || cur.paused)) {
            cur.currentTime = 0;
            cur.play().catch(() => {});
          }
        } else if (loadingVideo) {
          const inc = loadingVideoEl || inactiveVideoEl();
          if (inc) inc.loop = nextLoop;
        } else if (nextLoop) {
          clearImageClipTimer();
        } else if (!imageClipTimer && !frameTimer && !isCurrentVideoActive()) {
          const spec = skin?.actions?.[actionId] || skin?.actions?.idle;
          scheduleStaticClipEnd(clipGen, actionId, false, spec?.durationMs);
        }
      }
      if (opts.holdLoop !== undefined) {
        setHoldLoop(opts.holdLoop);
      }
      const curSame = activeVideoEl();
      if (curSame && isSlotDisplayActive(curSame) && activeVideoActionId === actionId && curSame.paused && !curSame.ended && !isPaused) {
        curSame.play?.().catch(() => {});
      }
      if (opts.notifyReady && !loadingVideo) {
        onFrameReady?.(actionId);
      }
      return;
    }

    // Same-clip seamless loop restart (e.g. idle -> idle or rapid click replay)
    if (actionId === currentActionId && opts.forceRestart) {
      const cur = activeVideoEl();
      const spec = skin?.actions?.[actionId];
      if (spec?.mode === 'video' && cur && isSlotDisplayActive(cur) && activeVideoActionId === actionId && cur.readyState >= 2) {
        const nextLoop = opts.forceLoop !== undefined ? Boolean(opts.forceLoop) : Boolean(spec?.loop);
        const targetStart = Number.isFinite(opts.startSec) ? opts.startSec : resolveDefaultStartSec(spec);
        lastActionOpts = { ...opts, forceLoop: opts.forceLoop !== undefined ? nextLoop : undefined };

        const matchedHold = Boolean(
          holdCue &&
          holdCue.gen === videoGen &&
          holdCue.actionId === actionId &&
          Math.abs(holdCue.startSec - targetStart) < 0.03 &&
          holdCue.ready &&
          !holdCue.swapping &&
          holdCue.standby &&
          holdCue.standby !== cur
        );
        const matchedHot = !matchedHold && Boolean(
          hotCue &&
          hotCue.skinGen === skinGen &&
          hotCue.actionId === actionId &&
          Math.abs(hotCue.startSec - targetStart) < 0.03 &&
          hotCue.ready &&
          !hotCue.swapping &&
          hotCue.standby &&
          hotCue.standby !== cur
        );

        if (matchedHold || matchedHot) {
          performPreCuedSwap(matchedHold ? holdCue : hotCue, {
            cur,
            actionId,
            shouldLoop: nextLoop,
            opts,
            isHot: matchedHot,
            isHoldLoopSwap: false,
            notifyReady: true,
            onFallback: () => {
              cur.loop = nextLoop;
              applyPlaybackRateTo(cur);
              cur.currentTime = targetStart;
              if (opts.holdLoop !== undefined) setHoldLoop(opts.holdLoop);
              cur.play().catch(() => {});
              onFrameReady?.(actionId);
            }
          });
          return;
        }

        clearHoldCue();
        cur.loop = nextLoop;
        applyPlaybackRateTo(cur);
        cur.currentTime = targetStart;
        if (opts.holdLoop !== undefined) setHoldLoop(opts.holdLoop);
        cur.play().catch(() => {});
        onFrameReady?.(actionId);
        return;
      }
    }

    currentActionId = actionId;
    lastActionOpts = { ...opts };
    activeHoldLoop = null;
    pendingHoldLoop = null;
    stopFrameLoop();
    clearImageClipTimer();
    clipGen += 1;
    sheetImg = null;

    const spec = skin?.actions?.[actionId] || skin?.actions?.idle;
    const shouldLoop = opts.forceLoop !== undefined ? Boolean(opts.forceLoop) : Boolean(spec?.loop);
    if (!spec || spec.mode === 'procedural') {
      showProcedural(actionId, { loop: shouldLoop, durationMs: spec?.durationMs });
      return;
    }

    if (spec.mode === 'video' && spec.videoUrl) {
      const curPrev = activeVideoEl();
      const targetStart = Number.isFinite(opts.startSec) ? opts.startSec : resolveDefaultStartSec(spec);
      const canCrossSwap = Boolean(
        (curPrev && isSlotDisplayActive(curPrev)) || activeCanvasImage
      );

      const matchedHold = Boolean(
        canCrossSwap &&
        holdCue &&
        holdCue.gen === videoGen &&
        holdCue.actionId === actionId &&
        Math.abs(holdCue.startSec - targetStart) < 0.03 &&
        holdCue.ready &&
        !holdCue.swapping &&
        holdCue.standby &&
        holdCue.standby !== curPrev
      );
      const matchedHot = !matchedHold && Boolean(
        hotCue &&
        hotCue.skinGen === skinGen &&
        hotCue.actionId === actionId &&
        Math.abs(hotCue.startSec - targetStart) < 0.04 &&
        hotCue.ready &&
        !hotCue.swapping &&
        hotCue.standby &&
        (!isSlotDisplayActive(curPrev) || hotCue.standby !== curPrev)
      );

      if (matchedHold || matchedHot) {
        performPreCuedSwap(matchedHold ? holdCue : hotCue, {
          cur: isSlotDisplayActive(curPrev) ? curPrev : null,
          actionId,
          shouldLoop,
          opts,
          isHot: matchedHot,
          isHoldLoopSwap: false,
          notifyReady: true,
          onFallback: () => showVideo(spec, actionId, opts)
        });
        return;
      }
      showVideo(spec, actionId, opts);
    } else if (spec.mode === 'frames' && spec.frames?.length > 0) {
      showFrames(spec.frames, spec.fps, shouldLoop, actionId);
    } else if (spec.mode === 'spritesheet' && spec.spritesheet) {
      showSpritesheet(spec.spritesheet, shouldLoop, actionId);
    } else if (spec.imageUrl) {
      showImage(spec.imageUrl, actionId, {
        loop: shouldLoop,
        durationMs: spec.durationMs,
        aspect: spec?.aspect,
        blendMode: opts.blendMode || null,
        blendDurationMs: opts.blendDurationMs ?? null,
        instantReveal: Boolean(opts.instantReveal),
        flipX: opts.flipX
      });
    } else {
      showProcedural(actionId, { loop: shouldLoop, durationMs: spec.durationMs });
    }
  }

  function getActionSpec(actionId) {
    return skin?.actions?.[actionId] || { breathAmp: 0.024, mode: 'procedural', durationMs: 2600 };
  }

  function getVideoProgressFor(actionId) {
    if (!actionId || activeVideoActionId !== actionId) return null;
    const v = activeVideoEl();
    if (!v || !isSlotDisplayActive(v) || v.readyState < 2 || !Number.isFinite(v.duration) || v.duration <= 0) return null;
    return Math.max(0, Math.min(1, (v.currentTime || 0) / v.duration));
  }

  function getVideoProgress(actionId) {
    if (actionId && activeVideoActionId !== actionId) return null;
    const v = activeVideoEl();
    if (!v || !isSlotDisplayActive(v) || v.readyState < 2 || !Number.isFinite(v.duration) || v.duration <= 0) return null;
    return {
      currentTime: v.currentTime || 0,
      duration: v.duration,
      seeking: Boolean(v.seeking),
      paused: Boolean(v.paused),
      ended: Boolean(v.ended)
    };
  }

  function getPresentedMediaTime(actionId = null) {
    if (actionId && activeVideoActionId !== actionId) return null;
    const v = activeVideoEl();
    if (!v || !isSlotDisplayActive(v) || v.readyState < 2) return null;
    if (presentedActionId === activeVideoActionId && Number.isFinite(presentedMediaTime)) {
      return presentedMediaTime;
    }
    return Number.isFinite(v.currentTime) ? v.currentTime : null;
  }

  function isCurrentVideoActive() {
    const v = activeVideoEl();
    return Boolean(
      v &&
      isSlotDisplayActive(v) &&
      !activeCanvasImage &&
      imageEl.hidden &&
      sheetCanvas.hidden &&
      proceduralEl.hidden
    );
  }

  function getDisplayedAction() {
    if (isCurrentVideoActive() && activeVideoActionId) return activeVideoActionId;
    if ((activeCanvasImage || !imageEl.hidden) && activeImageActionId) return activeImageActionId;
    return currentActionId;
  }

  /**
   * Samples opacity (0..255) at normalized videoCanvas coordinates (nx, ny in [0, 1]).
   * Works seamlessly for both WebM video frames AND unified single-canvas PNGs.
   */
  function sampleAlphaAt(nx, ny, { radius = 1 } = {}) {
    if (!Number.isFinite(nx) || !Number.isFinite(ny)) return null;
    if (nx < 0 || nx > 1 || ny < 0 || ny > 1) return 0;

    if (useVideoCanvas && hasCanvasFrame && !videoCanvas.hidden) {
      try {
        if (alphaProbeCtx && alphaProbeCanvas) {
          const now = nowMs();
          if (alphaProbeVersion !== canvasFrameVersion && now - lastAlphaProbeSyncAt >= ALPHA_PROBE_REFRESH_MS) {
            alphaProbeCtx.clearRect(0, 0, ALPHA_PROBE_W, ALPHA_PROBE_H);
            alphaProbeCtx.drawImage(videoCanvas, 0, 0, ALPHA_PROBE_W, ALPHA_PROBE_H);
            alphaProbeVersion = canvasFrameVersion;
            lastAlphaProbeSyncAt = now;
          }
          const px = Math.max(0, Math.min(ALPHA_PROBE_W - 1, Math.floor(nx * ALPHA_PROBE_W)));
          const py = Math.max(0, Math.min(ALPHA_PROBE_H - 1, Math.floor(ny * ALPHA_PROBE_H)));
          const r = Math.max(0, Math.min(4, Math.round(radius)));
          const x0 = Math.max(0, px - r);
          const y0 = Math.max(0, py - r);
          const sw = Math.min(ALPHA_PROBE_W - x0, px + r - x0 + 1);
          const sh = Math.min(ALPHA_PROBE_H - y0, py + r - y0 + 1);
          const data = alphaProbeCtx.getImageData(x0, y0, sw, sh).data;
          let maxA = 0;
          for (let i = 3; i < data.length; i += 4) {
            if (data[i] > maxA) maxA = data[i];
          }
          return maxA;
        }
        if (typeof vCtx?.getImageData === 'function') {
          const w = videoCanvas.width || 960;
          const h = videoCanvas.height || 540;
          const px = Math.max(0, Math.min(w - 1, Math.floor(nx * w)));
          const py = Math.max(0, Math.min(h - 1, Math.floor(ny * h)));
          const data = vCtx.getImageData(px, py, 1, 1).data;
          return data ? data[3] : null;
        }
      } catch {
        return null;
      }
    }
    return null;
  }

  /**
   * Maps hitbox-normalized coords (hx, hy in [0, 1]) into 16:9 videoCanvas space
   * (matching CSS width: 209.78%, height: 118%, bottom: -7.2%) and samples pixel alpha.
   * Note: `flipX` represents external CSS mirroring on `.pet-visual` (pass `1` once mirroring is moved into `setCanvasFlipX`).
   */
  function sampleAlphaAtHitbox(hx, hy, { flipX = 1, radius = 1 } = {}) {
    if (!Number.isFinite(hx) || !Number.isFinite(hy)) return null;
    let nx = (hx - 0.5) / 2.0978 + 0.5;
    if (flipX < 0) nx = 1 - nx;
    const ny = (hy + 0.108) / 1.18;
    return sampleAlphaAt(nx, ny, { radius });
  }

  function getBlobCacheStats() {
    return {
      count: blobUrlCache.size,
      bytes: blobCacheBytes,
      maxBytes: MAX_BLOB_CACHE_BYTES
    };
  }

  return {
    setSkin,
    setAction,
    setHoldLoop,
    tickHoldLoop,
    seekCurrentTo,
    setPlaybackRate,
    getPlaybackRate: () => playbackRate,
    setCanvasFlipX,
    getCanvasFlipX: () => canvasFlipX,
    preParkHotAction,
    isNearTransition,
    getPresentedMediaTime,
    pause,
    resume,
    destroy,
    getActionSpec,
    getVideoProgress,
    getVideoProgressFor,
    isCurrentVideoActive,
    getActiveVideoAction: () => activeVideoActionId,
    getDisplayedAction,
    getCurrentAction: () => currentActionId,
    sampleAlphaAt,
    sampleAlphaAtHitbox,
    getBlobCacheStats
  };
}
