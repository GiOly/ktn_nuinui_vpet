/**
 * Lightweight Web Audio synthesizer for warm plush/idol SFX.
 * Features:
 *   - Lowpass-filtered noise thumps for tactile plush impacts/pats (gracefully skipped on minimal mock contexts)
 *   - +-4% random pitch humanization + combo pitch progression for repeated headpats
 *   - Optional Skin Pack audio file overrides (wav/mp3/ogg)
 *   - 90ms per-kind anti-stacking throttle & impact intensity scaling (0..1)
 *   - Automatic AudioContext.suspend() after 15s of inactivity to save idle CPU/audio-mixer wakeups
 */

import { DEFAULT_SFX_VOLUME, toPerceptualSfxGain } from '../core/constants.mjs';

const THROTTLE_MS = 90;
const IDLE_SUSPEND_MS = 15_000;
const PITCH_JITTER_RANGE = 0.04;

export function createSfxEngine() {
  let ctx = null;
  let noiseBuffer = null;
  let idleSuspendTimer = null;
  let enabled = true;
  let volume = DEFAULT_SFX_VOLUME;
  let customUrls = {};
  const lastPlayedAt = new Map();

  function nowMs() {
    return typeof performance !== 'undefined' && typeof performance.now === 'function'
      ? performance.now()
      : Date.now();
  }

  function scheduleIdleSuspend() {
    if (idleSuspendTimer) {
      clearTimeout(idleSuspendTimer);
      idleSuspendTimer = null;
    }
    if (!ctx || typeof ctx.suspend !== 'function') return;
    idleSuspendTimer = setTimeout(() => {
      idleSuspendTimer = null;
      if (ctx && ctx.state === 'running') {
        try {
          ctx.suspend().catch(() => {});
        } catch {
          // Ignore suspend errors
        }
      }
    }, IDLE_SUSPEND_MS);
    idleSuspendTimer.unref?.();
  }

  function ensureContext() {
    if (!ctx && typeof AudioContext !== 'undefined') {
      ctx = new AudioContext();
      noiseBuffer = null;
    }
    if (ctx && ctx.state === 'suspended' && typeof ctx.resume === 'function') {
      ctx.resume().catch(() => {});
    }
    if (ctx) {
      scheduleIdleSuspend();
    }
    return ctx;
  }

  function ensureNoiseBuffer(audio) {
    if (!audio || typeof audio.createBuffer !== 'function') return null;
    if (noiseBuffer) return noiseBuffer;
    try {
      const sampleRate = audio.sampleRate || 44100;
      const len = Math.max(1, Math.floor(sampleRate * 0.18));
      const buf = audio.createBuffer(1, len, sampleRate);
      const data = buf.getChannelData(0);
      for (let i = 0; i < len; i++) {
        data[i] = Math.random() * 2 - 1;
      }
      noiseBuffer = buf;
      return noiseBuffer;
    } catch {
      return null;
    }
  }

  function playNoiseThump({ startOffset = 0, duration = 0.08, filterFreq = 420, endFreq = 160, q = 0.9, gainScale = 0.22 } = {}) {
    const audio = ensureContext();
    if (!audio || typeof audio.createBufferSource !== 'function' || typeof audio.createBiquadFilter !== 'function') {
      return;
    }
    const buf = ensureNoiseBuffer(audio);
    if (!buf) return;
    try {
      const now = audio.currentTime + startOffset;
      const src = audio.createBufferSource();
      src.buffer = buf;
      const filter = audio.createBiquadFilter();
      filter.type = 'lowpass';
      filter.Q.value = q;
      filter.frequency.setValueAtTime(Math.max(60, filterFreq), now);
      if (endFreq && endFreq !== filterFreq) {
        filter.frequency.exponentialRampToValueAtTime(Math.max(50, endFreq), now + duration);
      }
      const gain = audio.createGain();
      const effVol = toPerceptualSfxGain(volume);
      const peakGain = Math.min(0.85, Math.max(0.001, effVol * gainScale));
      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.linearRampToValueAtTime(peakGain, now + 0.008);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);
      src.connect(filter);
      filter.connect(gain);
      gain.connect(audio.destination);
      src.start(now);
      src.stop(now + duration + 0.02);
    } catch {
      // Ignore noise synth failures on restricted audio contexts
    }
  }

  function playTone(freq, startOffset, duration, type = 'sine', gainScale = 0.25, slideTo = null) {
    const audio = ensureContext();
    if (!audio) return;
    const now = audio.currentTime + startOffset;
    const osc = audio.createOscillator();
    const gain = audio.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(Math.max(40, freq), now);
    if (slideTo) {
      osc.frequency.exponentialRampToValueAtTime(Math.max(40, slideTo), now + duration);
    }
    const effVol = toPerceptualSfxGain(volume);
    const peakGain = Math.min(0.95, Math.max(0.001, effVol * gainScale));
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(peakGain, now + 0.014);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);
    osc.connect(gain);
    gain.connect(audio.destination);
    osc.start(now);
    osc.stop(now + duration + 0.02);
  }

  function resolveIntensity(opts) {
    if (opts && Number.isFinite(opts.intensity)) {
      return Math.max(0, Math.min(1, opts.intensity));
    }
    if (opts && Number.isFinite(opts.impactSpeed)) {
      return Math.max(0, Math.min(1, (opts.impactSpeed - 260) / (1600 - 260)));
    }
    return null;
  }

  function play(kind, opts = {}) {
    if (!enabled || !kind) return false;

    const now = nowMs();
    const throttleMs = Number.isFinite(opts?.throttleMs) ? Math.max(0, opts.throttleMs) : THROTTLE_MS;
    const prev = lastPlayedAt.get(kind) ?? -Infinity;
    if (!opts?.bypassThrottle && now - prev < throttleMs) {
      return false;
    }
    lastPlayedAt.set(kind, now);

    const intensity = resolveIntensity(opts);
    const hasIntensity = intensity !== null;
    const extraVol = Number.isFinite(opts?.volumeScale) ? Math.max(0, Math.min(1.5, opts.volumeScale)) : 1;
    const volScale = (hasIntensity ? 0.35 + intensity * 0.85 : 1) * extraVol;
    const jitter = opts?.noJitter ? 1 : (1 + (Math.random() * 2 - 1) * PITCH_JITTER_RANGE);
    const comboStep = Number.isFinite(opts?.combo) && opts.combo > 0 ? Math.min(6, Math.floor(opts.combo)) : 0;
    const comboScale = comboStep > 0 ? Math.pow(1.055, comboStep) : 1;
    const pitchScale = (hasIntensity ? 0.78 + intensity * 0.52 : 1) * jitter * comboScale;

    if (customUrls[kind]) {
      const audio = new Audio(customUrls[kind]);
      audio.volume = Math.max(0, Math.min(1, toPerceptualSfxGain(volume) * volScale));
      try {
        audio.playbackRate = Math.max(0.75, Math.min(1.35, pitchScale));
      } catch {
        // Ignore playbackRate errors
      }
      audio.play().catch(() => {});
      return true;
    }

    switch (kind) {
      case 'pat':
        playNoiseThump({ duration: 0.055, filterFreq: 680, endFreq: 260, gainScale: 0.14 * volScale });
        playTone(587.33 * pitchScale, 0, 0.11, 'triangle', 0.22 * volScale, 783.99 * pitchScale);
        playTone(880 * pitchScale, 0.075, 0.14, 'sine', 0.2 * volScale);
        break;
      case 'pout':
        playTone(340 * pitchScale, 0, 0.11, 'triangle', 0.25 * volScale, 255 * pitchScale);
        playTone(270 * pitchScale, 0.1, 0.14, 'triangle', 0.21 * volScale, 205 * pitchScale);
        break;
      case 'cheer':
        playTone(523.25 * pitchScale, 0, 0.09, 'triangle', 0.19 * volScale);
        playTone(659.25 * pitchScale, 0.07, 0.09, 'triangle', 0.19 * volScale);
        playTone(783.99 * pitchScale, 0.14, 0.14, 'triangle', 0.21 * volScale);
        playTone(1046.5 * pitchScale, 0.22, 0.2, 'sine', 0.21 * volScale);
        break;
      case 'bounce': {
        const dur = hasIntensity ? 0.08 + intensity * 0.06 : 0.1;
        const startFreq = 220 * pitchScale;
        const endFreq = 130 * pitchScale;
        // Soft plush fabric thump layered with fundamental body resonance
        playNoiseThump({
          duration: dur * 0.85,
          filterFreq: hasIntensity ? 320 + intensity * 380 : 420,
          endFreq: 130,
          gainScale: 0.26 * volScale
        });
        playTone(startFreq, 0, dur, 'sine', 0.22 * volScale, endFreq);
        if (hasIntensity && intensity > 0.65) {
          playTone(startFreq * 1.6, 0, 0.055, 'triangle', 0.12 * intensity * extraVol, endFreq * 1.2);
        }
        break;
      }
      case 'pickup':
        playNoiseThump({ duration: 0.06, filterFreq: 900, endFreq: 380, gainScale: 0.12 * volScale });
        playTone(392 * pitchScale, 0, 0.1, 'sine', 0.16 * volScale, 622.25 * pitchScale);
        break;
      case 'sling_pull': {
        const tension = Number.isFinite(opts?.tension) ? Math.max(0, Math.min(1, opts.tension)) : 0.5;
        const f0 = (260 + tension * 340) * jitter;
        playTone(f0, 0, 0.055, 'triangle', (0.1 + tension * 0.1) * extraVol, f0 * 1.12);
        break;
      }
      case 'bubble_pop':
        playNoiseThump({ duration: 0.032, filterFreq: 1600, endFreq: 600, gainScale: 0.11 * volScale });
        playTone(440 * pitchScale, 0, 0.065, 'sine', 0.17 * volScale, 920 * pitchScale);
        break;
      case 'edge_peek':
        playTone(659.25 * pitchScale, 0, 0.07, 'sine', 0.13 * volScale, 783.99 * pitchScale);
        playTone(880 * pitchScale, 0.06, 0.1, 'sine', 0.12 * volScale);
        break;
      case 'sleep':
        playTone(523.25 * pitchScale, 0, 0.18, 'sine', 0.16 * volScale, 440 * pitchScale);
        playTone(392 * pitchScale, 0.16, 0.24, 'sine', 0.14 * volScale, 349.23 * pitchScale);
        break;
      case 'wake':
        playTone(440 * pitchScale, 0, 0.12, 'sine', 0.18 * volScale, 523.25 * pitchScale);
        playTone(659.25 * pitchScale, 0.1, 0.18, 'sine', 0.2 * volScale);
        break;
      default:
        return false;
    }
    return true;
  }

  function dispose() {
    if (idleSuspendTimer) {
      clearTimeout(idleSuspendTimer);
      idleSuspendTimer = null;
    }
    if (ctx) {
      const c = ctx;
      ctx = null;
      noiseBuffer = null;
      try {
        c.close?.().catch?.(() => {});
      } catch {
        // Ignore close errors
      }
    }
  }

  return {
    play,
    dispose,
    configure({ enableSfx, sfxVolume, voice } = {}) {
      if (typeof enableSfx === 'boolean') enabled = enableSfx;
      const nextVol = Number.isFinite(sfxVolume)
        ? sfxVolume
        : (Number.isFinite(voice?.sfxVolume) ? voice.sfxVolume : undefined);
      if (Number.isFinite(nextVol)) volume = Math.max(0, Math.min(1, nextVol));
    },
    setCustomSfx(map) {
      customUrls = map && typeof map === 'object' ? { ...map } : {};
    }
  };
}
