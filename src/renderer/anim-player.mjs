/**
 * Dual-track animation player (dsh-pet seamless double-buffered video + PNG/frames/SVG fallback).
 * Supports:
 *   - Seamless clip-end callbacks (`onClipEnded`) for weighted video chaining
 *   - 10s `loadGuard` decode timeout fallback (dsh-pet playback.js parity)
 *   - Truncated-loop `restartLoop` self-healing
 *   - Optional `startSec` seek-on-load & `holdLoop: [start, end]` mid-air segment loop (fixes dangle liftoff/drop!)
 *   - Live video currentTime/duration for move-animation horizontal travel sync
 */

import { renderProceduralKotoneSvg } from './procedural-kotone.mjs';

const VIDEO_LOAD_TIMEOUT_MS = 10_000;
const MAX_BLOB_CACHE = 42;
const PREWARM_BATCH_SIZE = 2;
const PREWARM_INITIAL_DELAY_MS = 900;
const PREWARM_BATCH_INTERVAL_MS = 450;

export function createAnimPlayer({ videoA, videoB, videoCanvas = null, imageEl, sheetCanvas, proceduralEl, onClipEnded, onFrameReady, predictNextAction = null }) {
  const vCtx = videoCanvas?.getContext?.('2d') || null;
  const useVideoCanvas = Boolean(videoCanvas && vCtx);
  const prevCanvas = (useVideoCanvas && typeof document !== 'undefined' && typeof document.createElement === 'function')
    ? document.createElement('canvas')
    : null;
  const prevCtx = prevCanvas?.getContext?.('2d') || null;
  let hasCanvasFrame = false;
  let activeBlend = null; // { startedAt, durationMs } | null
  let canvasPumpId = 0;
  let canvasPumpVideo = null;
  let canvasPumpHandle = null;
  let canvasPumpMode = null; // 'rvfc' | 'raf' | null
  let preloadedImages = [];

  let skin = null;
  let skinGen = 0;
  let currentActionId = null;
  let lastActionOpts = {};
  let activeVideoSlot = 'a';
  let activeVideoActionId = null;
  let activeImageActionId = null;
  let videoGen = 0;
  let clipGen = 0;
  let loadingVideo = false;
  let isPaused = false;
  let playbackRate = 1.0;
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
  let holdCue = null; // { gen, actionId, src, startSec, standby, ready, swapping } | null
  let idleCycleEpoch = 0;
  let preEmptedIdleEpoch = -1;
  const proceduralCache = new Map();
  const blobUrlCache = new Map(); // videoUrl -> in-memory blob: URL for <5ms instant drag/click decode!
  const blobInFlight = new Set();

  function clearPrewarmTimer() {
    if (prewarmTimer) {
      clearTimeout(prewarmTimer);
      prewarmTimer = null;
    }
  }

  function clearBlobCache() {
    clearPrewarmTimer();
    for (const blobUrl of blobUrlCache.values()) {
      if (blobUrl) {
        try {
          URL.revokeObjectURL(blobUrl);
        } catch {
          // Ignore revoke errors
        }
      }
    }
    blobUrlCache.clear();
    blobInFlight.clear();
  }

  function preloadUrls(urls) {
    if (typeof fetch !== 'function' || typeof URL?.createObjectURL !== 'function') return;
    const mySkinGen = skinGen;
    for (const url of urls) {
      if (blobUrlCache.size + blobInFlight.size >= MAX_BLOB_CACHE) break;
      if (!url || blobUrlCache.has(url) || blobInFlight.has(url)) continue;
      blobInFlight.add(url);
      fetch(url)
        .then((r) => (r.ok ? r.blob() : null))
        .then((blob) => {
          blobInFlight.delete(url);
          if (!blob || mySkinGen !== skinGen) return;
          if (blobUrlCache.size >= MAX_BLOB_CACHE) return;
          blobUrlCache.set(url, URL.createObjectURL(blob));
        })
        .catch(() => {
          blobInFlight.delete(url);
        });
    }
  }

  function startBackgroundPrewarm(mySkinGen, remainingUrls) {
    clearPrewarmTimer();
    if (!remainingUrls.length || isPaused) return;
    let idx = 0;

    const tick = () => {
      prewarmTimer = null;
      if (mySkinGen !== skinGen || isPaused) return;
      if (blobUrlCache.size >= MAX_BLOB_CACHE || idx >= remainingUrls.length) return;
      const batch = [];
      while (idx < remainingUrls.length && batch.length < PREWARM_BATCH_SIZE) {
        const u = remainingUrls[idx++];
        if (u && !blobUrlCache.has(u) && !blobInFlight.has(u)) {
          batch.push(u);
        }
      }
      if (batch.length > 0) {
        preloadUrls(batch);
      }
      if (idx < remainingUrls.length && blobUrlCache.size + blobInFlight.size < MAX_BLOB_CACHE) {
        prewarmTimer = setTimeout(tick, PREWARM_BATCH_INTERVAL_MS);
      }
    };

    prewarmTimer = setTimeout(tick, PREWARM_INITIAL_DELAY_MS);
  }

  function resetVideoInlineStyle(el) {
    if (el?.style) {
      el.style.transition = '';
      el.style.opacity = '';
    }
  }

  function applyPlaybackRateTo(el) {
    if (!el) return;
    try {
      el.defaultPlaybackRate = playbackRate;
      el.playbackRate = playbackRate;
    } catch {
      // Ignore playbackRate errors on mock/unready media elements
    }
  }

  function resolveVideoSrc(url) {
    return blobUrlCache.get(url) || url;
  }

  function activeVideoEl() {
    return activeVideoSlot === 'a' ? videoA : videoB;
  }

  function inactiveVideoEl() {
    return activeVideoSlot === 'a' ? videoB : videoA;
  }

  function nowMs() {
    return typeof performance !== 'undefined' && typeof performance.now === 'function'
      ? performance.now()
      : Date.now();
  }

  function computeCanvasBlendMs(outgoingEl, outgoingActId, incomingActId, isHoldLoopSwap = false) {
    if (!useVideoCanvas || !prevCanvas || !prevCtx || !hasCanvasFrame || isHoldLoopSwap) return 0;
    if (!outgoingEl || outgoingEl.hidden) return 0;
    const nearEof = Boolean(
      Number.isFinite(outgoingEl.duration) &&
      outgoingEl.duration > 0 &&
      (outgoingEl.ended || (outgoingEl.currentTime || 0) >= outgoingEl.duration - 0.25)
    );
    if (outgoingActId === incomingActId && nearEof) return 65;
    if (nearEof) return 90;
    return 140;
  }

  function snapshotCanvasForBlend(durationMs) {
    if (!useVideoCanvas || !prevCanvas || !prevCtx || !hasCanvasFrame || !(durationMs > 0) || videoCanvas.hidden) {
      activeBlend = null;
      return;
    }
    const w = videoCanvas.width || 960;
    const h = videoCanvas.height || 540;
    if (prevCanvas.width !== w || prevCanvas.height !== h) {
      prevCanvas.width = w;
      prevCanvas.height = h;
    }
    try {
      prevCtx.clearRect(0, 0, w, h);
      prevCtx.drawImage(videoCanvas, 0, 0, w, h);
      activeBlend = { startedAt: nowMs(), durationMs };
    } catch {
      activeBlend = null;
    }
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

  function paintVideoToCanvas(v) {
    if (!useVideoCanvas || !v || v.readyState < 2) return false;
    const w = v.videoWidth || videoCanvas.width || 960;
    const h = v.videoHeight || videoCanvas.height || 540;
    if (videoCanvas.width !== w || videoCanvas.height !== h) {
      videoCanvas.width = w;
      videoCanvas.height = h;
    }
    try {
      if (activeBlend && prevCanvas && prevCtx) {
        const rawT = (nowMs() - activeBlend.startedAt) / activeBlend.durationMs;
        if (rawT < 1) {
          const clamped = Math.max(0, Math.min(1, rawT));
          const wb = 0.5 * (1 - Math.cos(Math.PI * clamped));
          const wa = 1 - wb;
          // Atomic single-canvas premultiplied cross-dissolve (Porter-Duff 'lighter'):
          // (1-w)*A + w*B keeps opaque interior alpha at 1.000 throughout the transition -> ZERO alpha dip & ZERO halo!
          vCtx.save();
          vCtx.clearRect(0, 0, videoCanvas.width, videoCanvas.height);
          vCtx.globalCompositeOperation = 'source-over';
          vCtx.globalAlpha = wa;
          vCtx.drawImage(prevCanvas, 0, 0, videoCanvas.width, videoCanvas.height);
          vCtx.globalCompositeOperation = 'lighter';
          vCtx.globalAlpha = wb;
          vCtx.drawImage(v, 0, 0, videoCanvas.width, videoCanvas.height);
          vCtx.restore();
          videoCanvas.hidden = false;
          hasCanvasFrame = true;
          return true;
        }
        activeBlend = null;
      }
      vCtx.clearRect(0, 0, videoCanvas.width, videoCanvas.height);
      vCtx.drawImage(v, 0, 0, videoCanvas.width, videoCanvas.height);
      videoCanvas.hidden = false;
      hasCanvasFrame = true;
      return true;
    } catch {
      activeBlend = null;
      return false;
    }
  }

  function startCanvasPump(v) {
    if (!useVideoCanvas || !v) return;
    stopCanvasPump();
    const myPump = canvasPumpId;
    canvasPumpVideo = v;
    paintVideoToCanvas(v);
    const schedule = () => {
      if (myPump !== canvasPumpId || isPaused || v !== activeVideoEl()) return;
      // Drive at full monitor refresh rate (rAF) during active crossfade, then drop to low-CPU rVFC in steady state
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
        canvasPumpHandle = v.requestVideoFrameCallback(() => {
          canvasPumpHandle = null;
          canvasPumpMode = null;
          if (myPump !== canvasPumpId || isPaused || v !== activeVideoEl()) return;
          paintVideoToCanvas(v);
          schedule();
        });
      } else if (typeof requestAnimationFrame === 'function') {
        canvasPumpMode = 'raf';
        canvasPumpHandle = requestAnimationFrame(() => {
          canvasPumpHandle = null;
          canvasPumpMode = null;
          if (myPump !== canvasPumpId || isPaused || v !== activeVideoEl()) return;
          paintVideoToCanvas(v);
          schedule();
        });
      }
    };
    schedule();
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
    if (keep !== 'videos') loadingVideo = false;
    if (fadeOutTimer) {
      clearTimeout(fadeOutTimer);
      fadeOutTimer = null;
    }
    if (keep !== 'videoA' && keep !== 'videos') {
      videoA.classList.remove('is-front', 'is-back', 'is-fast');
      resetVideoInlineStyle(videoA);
      videoA.hidden = true;
      videoA.pause();
    }
    if (keep !== 'videoB' && keep !== 'videos') {
      videoB.classList.remove('is-front', 'is-back', 'is-fast');
      resetVideoInlineStyle(videoB);
      videoB.hidden = true;
      videoB.pause();
    }
    if (keep !== 'videoA' && keep !== 'videoB' && keep !== 'videos') {
      stopCanvasPump();
      activeBlend = null;
      hasCanvasFrame = false;
      if (videoCanvas) videoCanvas.hidden = true;
      clearHoldCue();
      activeVideoActionId = null;
      activeHoldLoop = null;
      pendingHoldLoop = null;
    }
    if (keep !== 'image') {
      imageEl.hidden = true;
      activeImageActionId = null;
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

  function showImage(url, fallbackActionId, { loop = true, durationMs, aspect } = {}) {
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

  function showVideo(spec, fallbackActionId, { forceLoop, fastReveal = false, instantReveal = false, startSec, holdLoop } = {}) {
    clearLoadGuard();
    clearImageClipTimer();
    clearHoldCue();
    const gen = ++videoGen;
    idleCycleEpoch += 1;
    preEmptedIdleEpoch = -1;
    loadingVideo = true;
    const incoming = activeVideoSlot === 'a' ? videoB : videoA;
    const outgoing = activeVideoSlot === 'a' ? videoA : videoB;

    const shouldLoop = forceLoop !== undefined ? Boolean(forceLoop) : Boolean(spec.loop);
    const initialSeek = Number.isFinite(startSec) ? startSec : (Number.isFinite(spec.startSec) ? spec.startSec : 0);
    // CRITICAL: NEVER touch activeHoldLoop before reveal() swaps slots, or tickHoldLoop() will seek the outgoing video!
    pendingHoldLoop = Array.isArray(holdLoop) && holdLoop.length === 2 ? holdLoop : null;

    // Fast-click anti-flicker: if outgoing is still mid-fade-in (opacity < 1) while we reuse its backing slot (incoming),
    // immediately force outgoing to full opacity before clearing incoming so total alpha NEVER dips below 100%!
    if (fadeOutTimer) {
      clearTimeout(fadeOutTimer);
      fadeOutTimer = null;
    }
    if (!outgoing.hidden && outgoing.classList.contains('is-front') && outgoing.style) {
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

    incoming.loop = shouldLoop;
    incoming.classList.remove('is-front', 'is-back', 'is-fast');
    resetVideoInlineStyle(incoming);
    if (fastReveal) incoming.classList.add('is-fast');
    applyPlaybackRateTo(incoming);
    incoming.src = resolveVideoSrc(spec.videoUrl);
    incoming.currentTime = 0;

    incoming.onended = () => {
      if (gen !== videoGen || isPaused) return;
      if (incoming.loop) {
        // Exact dsh-pet restartLoop: self-heal truncated looping clips in-place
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
      pendingHoldLoop = null;
      if (spec.imageUrl) {
        showImage(spec.imageUrl, fallbackActionId, { loop: shouldLoop, durationMs: spec.durationMs, aspect: spec.aspect });
      } else {
        showProcedural(fallbackActionId, { loop: shouldLoop, durationMs: spec.durationMs });
      }
    };

    const reveal = () => {
      if (gen !== videoGen || isPaused) return;
      loadingVideo = false;
      imageEl.hidden = true;
      activeImageActionId = null;
      sheetCanvas.hidden = true;
      proceduralEl.hidden = true;

      if (fadeOutTimer) {
        clearTimeout(fadeOutTimer);
        fadeOutTimer = null;
      }

      if (useVideoCanvas) {
        // Single-canvas atomic zero-flash compositor with Porter-Duff 'lighter' premultiplied crossfade:
        // ZERO blank frame, ZERO alpha dip, ZERO 2-video double-alpha halo, ZERO Chromium compositor flash!
        snapshotCanvasForBlend(computeCanvasBlendMs(outgoing, activeVideoActionId, fallbackActionId, false));
        activeVideoSlot = activeVideoSlot === 'a' ? 'b' : 'a';
        activeVideoActionId = fallbackActionId;
        activeHoldLoop = pendingHoldLoop;
        startCanvasPump(incoming);
        if (!outgoing.hidden) {
          outgoing.classList.remove('is-front', 'is-back', 'is-fast');
          resetVideoInlineStyle(outgoing);
          outgoing.hidden = true;
          outgoing.pause();
        }
        outgoing.onended = null;
        onFrameReady?.(fallbackActionId);
        return;
      }

      if (instantReveal) {
        // Zero-overlap instant reveal (e.g. turn -> next): snap incoming opaque & hide outgoing immediately (0ms ghosting!)
        if (incoming.style) {
          incoming.style.transition = 'none';
          incoming.style.opacity = '1';
        }
        incoming.classList.add('is-front');
        if (incoming.style) {
          void incoming.offsetWidth;
        }
        if (!outgoing.hidden) {
          outgoing.classList.remove('is-front', 'is-back', 'is-fast');
          resetVideoInlineStyle(outgoing);
          outgoing.hidden = true;
          outgoing.pause();
        }
        outgoing.onended = null;
      } else {
        // Zero-flicker opaque-backing layering: keep outgoing at opacity:1 (z-index:1) until
        // incoming (z-index:2) finishes fading 0->1 within 55ms, then retire outgoing cleanly at 60ms!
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
            outgoing.classList.remove('is-back', 'is-front', 'is-fast');
            resetVideoInlineStyle(outgoing);
            outgoing.hidden = true;
            outgoing.pause();
          }
        }, retireMs);
      }

      activeVideoSlot = activeVideoSlot === 'a' ? 'b' : 'a';
      activeVideoActionId = fallbackActionId;
      activeHoldLoop = pendingHoldLoop;
      onFrameReady?.(fallbackActionId);
    };

    const startPlayback = () => {
      if (gen !== videoGen || isPaused) return;
      incoming.hidden = false;
      applyPlaybackRateTo(incoming);
      incoming.play().then(() => {
        if (gen !== videoGen || isPaused) return;
        if (typeof incoming.requestVideoFrameCallback === 'function') {
          incoming.requestVideoFrameCallback(() => reveal());
        } else {
          requestAnimationFrame(() => requestAnimationFrame(() => reveal()));
        }
      }).catch(() => fallbackToStatic());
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

      if (initialSeek > 0 && Number.isFinite(incoming.duration) && initialSeek < incoming.duration - 0.15) {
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
      // If a preloaded blob: URL failed (e.g. revoked or transient error), drop cached blob so future retries use ktn-skin:// directly
      const cachedBlob = blobUrlCache.get(spec.videoUrl);
      if (cachedBlob && incoming.src === cachedBlob) {
        blobUrlCache.delete(spec.videoUrl);
        try { URL.revokeObjectURL(cachedBlob); } catch { /* ignore */ }
      }
      fallbackToStatic();
    };

    // dsh-pet 10s loadGuard: never leave playback deadlocked if a video stalls during decode
    loadGuardTimer = setTimeout(() => {
      incoming.removeEventListener('loadeddata', onReady);
      incoming.removeEventListener('error', onErr);
      if (gen !== videoGen) return;
      fallbackToStatic();
    }, VIDEO_LOAD_TIMEOUT_MS);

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
    clearHoldCue();
    skin = nextSkin;
    activeVideoActionId = null;
    activeHoldLoop = null;
    pendingHoldLoop = null;
    playbackRate = 1.0;

    // Pre-warm hot interactive videos into memory immediately (<5ms pickup/click/sleep response)
    const hotIds = [
      'idle', 'walk', 'walk_left', 'dangle', 'happy_pat', 'shy_blush', 'idle_wave',
      'pout', 'edge_peek', 'edge_cling', 'bounce_dizzy',
      'wave_glowstick', 'sleep_start', 'sleep_loop', 'sleep_wake'
    ];
    const hotUrls = [];
    const seenUrls = new Set();
    for (const id of hotIds) {
      const u = skin?.actions?.[id]?.videoUrl;
      if (u && !seenUrls.has(u)) {
        seenUrls.add(u);
        hotUrls.push(u);
      }
    }
    preloadUrls(hotUrls);

    // Low-priority progressive idle prewarm for remaining daily WebM clips (2 per batch, max 42 cached)
    const remainingUrls = [];
    for (const spec of Object.values(skin?.actions || {})) {
      const u = spec?.videoUrl;
      if (u && !seenUrls.has(u)) {
        seenUrls.add(u);
        remainingUrls.push(u);
      }
    }
    startBackgroundPrewarm(mySkinGen, remainingUrls);

    // Pre-decode static image actions (e.g. edge_cling_open/blink, edge_peek_rest) so video <-> image swaps have 0ms blank decode
    preloadedImages = [];
    if (typeof Image === 'function') {
      const seenImg = new Set();
      for (const spec of Object.values(skin?.actions || {})) {
        if (spec?.mode === 'image' && spec?.imageUrl && !seenImg.has(spec.imageUrl)) {
          seenImg.add(spec.imageUrl);
          try {
            const img = new Image();
            img.decoding = 'async';
            img.src = spec.imageUrl;
            preloadedImages.push(img);
          } catch { /* ignore */ }
        }
      }
    }

    const prev = currentActionId;
    currentActionId = null;
    if (prev) setAction(prev, lastActionOpts);
  }

  function clearHoldCue() {
    if (!holdCue) return;
    const prev = holdCue;
    holdCue = null;
    if (prev.cleanup) {
      try { prev.cleanup(); } catch { /* ignore */ }
    }
    if (prev.standby && prev.standby !== activeVideoEl()) {
      try { prev.standby.pause?.(); } catch { /* ignore */ }
      prev.standby.onended = null;
      prev.standby.classList?.remove('is-front', 'is-back', 'is-fast');
      resetVideoInlineStyle(prev.standby);
      prev.standby.hidden = true;
    }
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

  function ensureHoldLoopPreCued(cur, startSec, targetActionId = currentActionId, targetSrc = null) {
    if (loadingVideo || fadeOutTimer || isPaused || holdCue?.swapping) return;
    if (!cur || !cur.src) return;
    const desiredSrc = targetSrc || cur.src;
    if (!desiredSrc) return;
    const standby = inactiveVideoEl();
    if (!standby || standby === cur || !standby.hidden) return;
    // Wait until current video is cleanly past initial seek / reveal before cueing standby
    if (startSec > 0 && cur.currentTime < Math.min(startSec, 1.5)) return;
    if (
      holdCue &&
      holdCue.gen === videoGen &&
      holdCue.actionId === targetActionId &&
      holdCue.startSec === startSec &&
      holdCue.standby === standby &&
      holdCue.src === desiredSrc
    ) {
      return;
    }

    clearHoldCue();
    const myGen = videoGen;
    const cue = {
      gen: myGen,
      actionId: targetActionId,
      src: desiredSrc,
      startSec,
      standby,
      ready: false,
      swapping: false,
      cleanup: null
    };
    holdCue = cue;

    let disposed = false;
    const onSeeked = () => {
      standby.removeEventListener?.('seeked', onSeeked);
      if (disposed || holdCue !== cue || myGen !== videoGen || isPaused) return;
      cue.ready = true;
    };
    const seekStandby = () => {
      standby.removeEventListener?.('loadeddata', onLoaded);
      if (disposed || holdCue !== cue || myGen !== videoGen || isPaused) return;
      try { standby.pause?.(); } catch { /* ignore */ }
      standby.loop = false;
      standby.muted = true;
      applyPlaybackRateTo(standby);
      if (Math.abs((standby.currentTime || 0) - startSec) < 0.02 && standby.readyState >= 2) {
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

    try { standby.pause?.(); } catch { /* ignore */ }
    standby.loop = false;
    standby.muted = true;
    standby.onended = null;
    if (standby.src !== desiredSrc) {
      standby.addEventListener?.('loadeddata', onLoaded, { once: true });
      standby.src = desiredSrc;
      standby.load?.();
    } else if (standby.readyState >= 2) {
      seekStandby();
    } else {
      standby.addEventListener?.('loadeddata', onLoaded, { once: true });
    }
  }

  function tickHoldLoop() {
    if (isPaused) return;
    if (!currentActionId || activeVideoActionId !== currentActionId) return;
    const v = activeVideoEl();
    if (!v || v.hidden || v.paused || !Number.isFinite(v.duration)) return;

    // Continuous zero-pause predictive pre-cue & pre-emptive EOF handoff for ALL transitions:
    //   1. ~1.5s before EOF of ANY non-looping clip, ask state-machine predictor for the exact next clip
    //      (idle -> action, idle -> walk/walk_left, idle -> idle, action -> idle, sleep_start -> sleep_loop, whisper -> whisper!)
    //      and pre-decode THAT exact WebM onto standby at startSec (0.00s).
    //   2. Fire onClipEnded(currentActionId) ~90ms (~2 frames @ 24fps) BEFORE EOF while v is still smoothly advancing,
    //      so standby.play() + first rVFC completes BEFORE v can ever hit EOF and freeze!
    if (!activeHoldLoop) {
      if (!v.loop && v.duration > 0) {
        if (v.currentTime >= Math.max(0.25, v.duration - 1.5)) {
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
            if (!Number.isFinite(nextStartSec) || nextStartSec <= 0) {
              nextStartSec = Number.isFinite(nextSpec.startSec) ? nextSpec.startSec : 0;
            }
            const targetSrc = nextActionId === currentActionId ? v.src : resolveVideoSrc(nextSpec.videoUrl);
            ensureHoldLoopPreCued(v, nextStartSec, nextActionId, targetSrc);
          }
        }
        const eofLeadSec = 0.090 * Math.max(0.5, playbackRate);
        if (
          v.currentTime >= v.duration - eofLeadSec &&
          preEmptedIdleEpoch !== idleCycleEpoch &&
          holdCue &&
          holdCue.gen === videoGen &&
          holdCue.ready &&
          !holdCue.swapping
        ) {
          preEmptedIdleEpoch = idleCycleEpoch;
          v.onended = null;
          onClipEnded?.(currentActionId);
        }
      }
      return;
    }
    const [startSec, endSec] = activeHoldLoop;
    if (!(endSec > startSec)) return;

    ensureHoldLoopPreCued(v, startSec);

    // Zero-stall double-buffered handoff: swap to pre-decoded standby at endSec (1 frame lead for rVFC)
    const leadSec = 0.042 * Math.max(0.5, playbackRate);
    if (
      holdCue &&
      holdCue.gen === videoGen &&
      holdCue.actionId === currentActionId &&
      holdCue.startSec === startSec &&
      holdCue.ready &&
      !holdCue.swapping &&
      v.currentTime >= endSec - leadSec
    ) {
      const cue = holdCue;
      const standby = cue.standby;
      const myGen = videoGen;
      const myAction = currentActionId;
      cue.swapping = true;
      standby.loop = false;
      standby.muted = true;
      applyPlaybackRateTo(standby);
      standby.classList.remove('is-front', 'is-back', 'is-fast');
      if (standby.style) {
        standby.style.transition = 'none';
        standby.style.opacity = '0';
      }
      standby.onended = () => {
        if (myGen !== videoGen || isPaused) return;
        if (currentActionId === myAction) {
          onClipEnded?.(myAction);
        }
      };

      const finishSwap = () => {
        if (myGen !== videoGen || isPaused || holdCue !== cue) return;
        activeVideoSlot = standby === videoA ? 'a' : 'b';
        if (useVideoCanvas) {
          startCanvasPump(standby);
        } else {
          if (standby.style) {
            standby.style.transition = 'none';
            standby.style.opacity = '1';
          }
          standby.classList.add('is-front');
          if (standby.style) {
            void standby.offsetWidth;
          }
        }
        v.classList.remove('is-front', 'is-back', 'is-fast');
        resetVideoInlineStyle(v);
        v.onended = null;
        v.hidden = true;
        try { v.pause(); } catch { /* ignore */ }
        clearHoldCue();
      };

      standby.hidden = false;
      const playRes = standby.play?.();
      const onStarted = () => {
        if (myGen !== videoGen || isPaused || holdCue !== cue) return;
        if (typeof standby.requestVideoFrameCallback === 'function') {
          standby.requestVideoFrameCallback(() => finishSwap());
        } else {
          finishSwap();
        }
      };
      if (playRes && typeof playRes.then === 'function') {
        playRes.then(onStarted).catch(() => {
          if (holdCue === cue) clearHoldCue();
          standby.hidden = true;
          if (v.currentTime >= endSec) v.currentTime = startSec;
        });
      } else {
        onStarted();
      }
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
    if (!v || v.hidden || !Number.isFinite(v.duration) || sec >= v.duration - 0.05) return false;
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
    if (cur && !cur.hidden) {
      applyPlaybackRateTo(cur);
    }
    if (loadingVideo) {
      applyPlaybackRateTo(inactiveVideoEl());
    }
    return playbackRate;
  }

  function pause() {
    if (isPaused) return;
    isPaused = true;
    stopCanvasPump();
    clearHoldCue();
    clearPrewarmTimer();
    clearLoadGuard();
    clearImageClipTimer();
    stopFrameLoop();
    try { videoA?.pause(); } catch { /* ignore */ }
    try { videoB?.pause(); } catch { /* ignore */ }
  }

  function resume() {
    if (!isPaused) return;
    isPaused = false;
    if (!currentActionId) return;
    const spec = skin?.actions?.[currentActionId] || skin?.actions?.idle;
    const cur = activeVideoEl();
    if (spec?.mode === 'video' && !loadingVideo && cur && !cur.hidden && activeVideoActionId === currentActionId) {
      applyPlaybackRateTo(cur);
      if (cur.ended && cur.loop) {
        cur.currentTime = 0;
      }
      if (!cur.ended || cur.loop) {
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
    videoGen += 1;
    clipGen += 1;
    skinGen += 1;
    playbackRate = 1.0;
    clearHoldCue();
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
    try { videoA?.pause(); } catch { /* ignore */ }
    try { videoB?.pause(); } catch { /* ignore */ }
    clearBlobCache();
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
      if (opts.forceLoop !== undefined) {
        const nextLoop = opts.forceLoop === false ? false : Boolean(opts.forceLoop);
        lastActionOpts = { ...lastActionOpts, forceLoop: nextLoop };
        const cur = activeVideoEl();
        if (cur && !cur.hidden && activeVideoActionId === actionId) {
          cur.loop = nextLoop;
          if (nextLoop && (cur.ended || cur.paused)) {
            cur.currentTime = 0;
            cur.play().catch(() => {});
          }
        } else if (loadingVideo) {
          const inc = inactiveVideoEl();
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
      if (curSame && !curSame.hidden && activeVideoActionId === actionId && curSame.paused && !curSame.ended && !isPaused) {
        curSame.play?.().catch(() => {});
      }
      if (opts.notifyReady && !loadingVideo) {
        onFrameReady?.(actionId);
      }
      return;
    }
    // Same-clip seamless loop restart (e.g. idle -> idle or rapid click replay):
    // Prefer pre-cued double-buffered standby swap (0ms seek pause & 0ms fade stutter); fallback to in-place rewind.
    if (actionId === currentActionId && opts.forceRestart) {
      const cur = activeVideoEl();
      const spec = skin?.actions?.[actionId];
      if (spec?.mode === 'video' && cur && !cur.hidden && activeVideoActionId === actionId && cur.readyState >= 2) {
        const nextLoop = opts.forceLoop !== undefined ? Boolean(opts.forceLoop) : Boolean(spec?.loop);
        const targetStart = Number.isFinite(opts.startSec) ? opts.startSec : 0;
        lastActionOpts = { ...opts, forceLoop: opts.forceLoop !== undefined ? nextLoop : undefined };

        if (
          holdCue &&
          holdCue.gen === videoGen &&
          holdCue.actionId === actionId &&
          Math.abs(holdCue.startSec - targetStart) < 0.02 &&
          holdCue.ready &&
          !holdCue.swapping &&
          holdCue.standby === inactiveVideoEl()
        ) {
          const cue = holdCue;
          const standby = cue.standby;
          const myGen = videoGen;
          const myAction = actionId;
          cue.swapping = true;
          standby.loop = nextLoop;
          standby.muted = true;
          applyPlaybackRateTo(standby);
          standby.classList.remove('is-front', 'is-back', 'is-fast');
          if (standby.style) {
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

          const finishSwap = () => {
            if (myGen !== videoGen || isPaused || holdCue !== cue) return;
            if (useVideoCanvas) {
              snapshotCanvasForBlend(computeCanvasBlendMs(cur, myAction, myAction, false));
            }
            activeVideoSlot = standby === videoA ? 'a' : 'b';
            activeVideoActionId = myAction;
            idleCycleEpoch += 1;
            preEmptedIdleEpoch = -1;
            if (useVideoCanvas) {
              startCanvasPump(standby);
            } else {
              if (standby.style) {
                standby.style.transition = 'none';
                standby.style.opacity = '1';
              }
              standby.classList.add('is-front');
              if (standby.style) {
                void standby.offsetWidth;
              }
            }
            cur.classList.remove('is-front', 'is-back', 'is-fast');
            resetVideoInlineStyle(cur);
            cur.onended = null;
            cur.hidden = true;
            try { cur.pause(); } catch { /* ignore */ }
            if (opts.holdLoop !== undefined) setHoldLoop(opts.holdLoop);
            clearHoldCue();
            onFrameReady?.(myAction);
          };

          standby.hidden = false;
          const playRes = standby.play?.();
          const onStarted = () => {
            if (myGen !== videoGen || isPaused || holdCue !== cue) return;
            if (typeof standby.requestVideoFrameCallback === 'function') {
              standby.requestVideoFrameCallback(() => finishSwap());
            } else {
              finishSwap();
            }
          };
          if (playRes && typeof playRes.then === 'function') {
            playRes.then(onStarted).catch(() => {
              if (holdCue === cue) clearHoldCue();
              standby.hidden = true;
              cur.loop = nextLoop;
              applyPlaybackRateTo(cur);
              cur.currentTime = targetStart;
              if (opts.holdLoop !== undefined) setHoldLoop(opts.holdLoop);
              cur.play().catch(() => {});
              onFrameReady?.(myAction);
            });
          } else {
            onStarted();
          }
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
      // Cross-action pre-cued zero-pause handoff (e.g. happy_pat/walk/walk_left -> pre-decoded idle.webm on standby!):
      const curPrev = activeVideoEl();
      const targetStart = Number.isFinite(opts.startSec) ? opts.startSec : (Number.isFinite(spec.startSec) ? spec.startSec : 0);
      if (
        curPrev &&
        !curPrev.hidden &&
        holdCue &&
        holdCue.gen === videoGen &&
        holdCue.actionId === actionId &&
        Math.abs(holdCue.startSec - targetStart) < 0.02 &&
        holdCue.ready &&
        !holdCue.swapping &&
        holdCue.standby === inactiveVideoEl()
      ) {
        const cue = holdCue;
        const standby = cue.standby;
        const myGen = videoGen;
        const myAction = actionId;
        cue.swapping = true;
        standby.loop = shouldLoop;
        standby.muted = true;
        applyPlaybackRateTo(standby);
        standby.classList.remove('is-front', 'is-back', 'is-fast');
        if (standby.style) {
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
        const finishCrossSwap = () => {
          if (myGen !== videoGen || isPaused || holdCue !== cue) return;
          imageEl.hidden = true;
          activeImageActionId = null;
          sheetCanvas.hidden = true;
          proceduralEl.hidden = true;
          if (useVideoCanvas) {
            snapshotCanvasForBlend(computeCanvasBlendMs(curPrev, activeVideoActionId, myAction, false));
          }
          activeVideoSlot = standby === videoA ? 'a' : 'b';
          activeVideoActionId = myAction;
          idleCycleEpoch += 1;
          preEmptedIdleEpoch = -1;
          if (useVideoCanvas) {
            startCanvasPump(standby);
          } else {
            if (standby.style) {
              standby.style.transition = 'none';
              standby.style.opacity = '1';
            }
            standby.classList.add('is-front');
            if (standby.style) {
              void standby.offsetWidth;
            }
          }
          curPrev.classList.remove('is-front', 'is-back', 'is-fast');
          resetVideoInlineStyle(curPrev);
          curPrev.onended = null;
          curPrev.hidden = true;
          try { curPrev.pause(); } catch { /* ignore */ }
          if (opts.holdLoop !== undefined) setHoldLoop(opts.holdLoop);
          clearHoldCue();
          onFrameReady?.(myAction);
        };
        standby.hidden = false;
        const playRes = standby.play?.();
        const onStarted = () => {
          if (myGen !== videoGen || isPaused || holdCue !== cue) return;
          if (typeof standby.requestVideoFrameCallback === 'function') {
            standby.requestVideoFrameCallback(() => finishCrossSwap());
          } else {
            finishCrossSwap();
          }
        };
        if (playRes && typeof playRes.then === 'function') {
          playRes.then(onStarted).catch(() => {
            if (holdCue === cue) clearHoldCue();
            standby.hidden = true;
            showVideo(spec, actionId, opts);
          });
        } else {
          onStarted();
        }
        return;
      }
      showVideo(spec, actionId, opts);
    } else if (spec.mode === 'frames' && spec.frames?.length > 0) {
      showFrames(spec.frames, spec.fps, shouldLoop, actionId);
    } else if (spec.mode === 'spritesheet' && spec.spritesheet) {
      showSpritesheet(spec.spritesheet, shouldLoop, actionId);
    } else if (spec.imageUrl) {
      showImage(spec.imageUrl, actionId, { loop: shouldLoop, durationMs: spec.durationMs, aspect: spec?.aspect });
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
    if (!v || v.hidden || v.readyState < 2 || !Number.isFinite(v.duration) || v.duration <= 0) return null;
    return Math.max(0, Math.min(1, (v.currentTime || 0) / v.duration));
  }

  function getVideoProgress(actionId) {
    if (actionId && activeVideoActionId !== actionId) return null;
    const v = activeVideoEl();
    if (!v || v.hidden || v.readyState < 2 || !Number.isFinite(v.duration) || v.duration <= 0) return null;
    return {
      currentTime: v.currentTime || 0,
      duration: v.duration,
      seeking: Boolean(v.seeking),
      paused: Boolean(v.paused),
      ended: Boolean(v.ended)
    };
  }

  function isCurrentVideoActive() {
    const v = activeVideoEl();
    return Boolean(v && !v.hidden && imageEl.hidden && sheetCanvas.hidden && proceduralEl.hidden);
  }

  function getDisplayedAction() {
    if (isCurrentVideoActive() && activeVideoActionId) return activeVideoActionId;
    if (!imageEl.hidden && activeImageActionId) return activeImageActionId;
    return currentActionId;
  }

  return {
    setSkin,
    setAction,
    setHoldLoop,
    tickHoldLoop,
    seekCurrentTo,
    setPlaybackRate,
    getPlaybackRate: () => playbackRate,
    pause,
    resume,
    destroy,
    getActionSpec,
    getVideoProgress,
    getVideoProgressFor,
    isCurrentVideoActive,
    getActiveVideoAction: () => activeVideoActionId,
    getDisplayedAction,
    getCurrentAction: () => currentActionId
  };
}
