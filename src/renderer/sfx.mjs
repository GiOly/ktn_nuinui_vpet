/**
 * Lightweight Web Audio synthesizer for gentle idol/plush SFX.
 * Supports optional Skin Pack audio file overrides (wav/mp3/ogg),
 * 90ms per-kind anti-stacking throttle, and impact intensity scaling (0..1).
 */

const THROTTLE_MS = 90;

export function createSfxEngine() {
  let ctx = null;
  let enabled = true;
  let volume = 0.45;
  let customUrls = {};
  const lastPlayedAt = new Map();

  function nowMs() {
    return typeof performance !== 'undefined' && typeof performance.now === 'function'
      ? performance.now()
      : Date.now();
  }

  function ensureContext() {
    if (!ctx && typeof AudioContext !== 'undefined') {
      ctx = new AudioContext();
    }
    if (ctx && ctx.state === 'suspended') {
      ctx.resume().catch(() => {});
    }
    return ctx;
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
    const peakGain = Math.min(0.95, Math.max(0.001, volume * gainScale));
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
    const prev = lastPlayedAt.get(kind) ?? -Infinity;
    if (!opts?.bypassThrottle && now - prev < THROTTLE_MS) {
      return false;
    }
    lastPlayedAt.set(kind, now);

    const intensity = resolveIntensity(opts);
    const hasIntensity = intensity !== null;
    const extraVol = Number.isFinite(opts?.volumeScale) ? Math.max(0, Math.min(1.5, opts.volumeScale)) : 1;
    const volScale = (hasIntensity ? 0.35 + intensity * 0.85 : 1) * extraVol;
    const pitchScale = hasIntensity ? 0.78 + intensity * 0.52 : 1;

    if (customUrls[kind]) {
      const audio = new Audio(customUrls[kind]);
      audio.volume = Math.max(0, Math.min(1, volume * volScale));
      if (hasIntensity) {
        try {
          audio.playbackRate = Math.max(0.75, Math.min(1.35, pitchScale));
        } catch {
          // Ignore playbackRate errors
        }
      }
      audio.play().catch(() => {});
      return true;
    }

    switch (kind) {
      case 'pat':
        playTone(587.33 * pitchScale, 0, 0.12, 'triangle', 0.24 * volScale, 783.99 * pitchScale);
        playTone(880 * pitchScale, 0.08, 0.16, 'sine', 0.22 * volScale);
        break;
      case 'pout':
        playTone(340 * pitchScale, 0, 0.11, 'triangle', 0.26 * volScale, 260 * pitchScale);
        playTone(270 * pitchScale, 0.1, 0.14, 'triangle', 0.22 * volScale, 210 * pitchScale);
        break;
      case 'coin':
        playTone(987.77 * pitchScale, 0, 0.08, 'sine', 0.24 * volScale);
        playTone(1318.51 * pitchScale, 0.07, 0.24, 'sine', 0.26 * volScale);
        break;
      case 'cheer':
        playTone(523.25 * pitchScale, 0, 0.09, 'triangle', 0.2 * volScale);
        playTone(659.25 * pitchScale, 0.07, 0.09, 'triangle', 0.2 * volScale);
        playTone(783.99 * pitchScale, 0.14, 0.14, 'triangle', 0.22 * volScale);
        playTone(1046.5 * pitchScale, 0.22, 0.2, 'sine', 0.22 * volScale);
        break;
      case 'bounce': {
        const dur = hasIntensity ? 0.08 + intensity * 0.06 : 0.1;
        const startFreq = 220 * pitchScale;
        const endFreq = 130 * pitchScale;
        playTone(startFreq, 0, dur, 'sine', 0.22 * volScale, endFreq);
        if (hasIntensity && intensity > 0.65) {
          playTone(startFreq * 1.6, 0, 0.055, 'triangle', 0.12 * intensity * extraVol, endFreq * 1.2);
        }
        break;
      }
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

  return {
    play,
    configure({ enableSfx, sfxVolume } = {}) {
      if (typeof enableSfx === 'boolean') enabled = enableSfx;
      if (Number.isFinite(sfxVolume)) volume = Math.max(0, Math.min(1, sfxVolume));
    },
    setCustomSfx(map) {
      customUrls = map && typeof map === 'object' ? { ...map } : {};
    }
  };
}
