#!/usr/bin/env node
/**
 * Incremental offline voice-pack builder for Fujita Kotone (`voice-pack/manifest.json`).
 *
 * Reads every canonical quote exported by `getPrecacheQuoteEntries()` from `src/core/quotes.mjs`,
 * diffs them against `voice-pack/manifest.json`, and incrementally synthesizes missing or
 * revised lines via local Irodori-TTS (`http://127.0.0.1:5000/voice`).
 *
 * Usage:
 *   node scripts/build-voice-pack.mjs --dry-run
 *   node scripts/build-voice-pack.mjs --url http://127.0.0.1:5000 --model fktn --steps 20
 *   node scripts/build-voice-pack.mjs --only welcome,local_whisper,quiet_report
 *   node scripts/build-voice-pack.mjs --format wav
 *   node scripts/build-voice-pack.mjs --force
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getPrecacheQuoteEntries } from '../src/core/quotes.mjs';
import { cleanTextForTts, isValidWavBuffer, mapMoodToIrodoriStyle } from '../src/main/services/voice-service.mjs';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const PROJECT_ROOT = resolve(__dirname, '..');
const VOICE_PACK_DIR = join(PROJECT_ROOT, 'voice-pack');
const MANIFEST_PATH = join(VOICE_PACK_DIR, 'manifest.json');

function parseArgs(argv) {
  const opts = {
    dryRun: false,
    force: false,
    url: process.env.IRODORI_URL || 'http://127.0.0.1:5000',
    model: 'fktn',
    steps: 20,
    length: null, // null = adaptive Kotone pacing by quote length (1.0 / 0.90 / 0.84)
    cfgScale: 5.0,
    format: 'mp3', // 'mp3' | 'wav'
    trimSilence: true,
    only: null, // Set<string> | null
    help: false
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dry-run' || arg === '-n') opts.dryRun = true;
    else if (arg === '--force' || arg === '-f') opts.force = true;
    else if (arg === '--no-trim-silence') opts.trimSilence = false;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--url' && argv[i + 1]) opts.url = String(argv[++i]).replace(/\/+$/, '');
    else if (arg.startsWith('--url=')) opts.url = arg.slice(6).replace(/\/+$/, '');
    else if (arg === '--model' && argv[i + 1]) opts.model = String(argv[++i]).trim() || 'fktn';
    else if (arg.startsWith('--model=')) opts.model = arg.slice(8).trim() || 'fktn';
    else if (arg === '--steps' && argv[i + 1]) opts.steps = Math.max(4, Math.min(100, Number(argv[++i]) || 20));
    else if (arg.startsWith('--steps=')) opts.steps = Math.max(4, Math.min(100, Number(arg.slice(8)) || 20));
    else if (arg === '--length' && argv[i + 1]) opts.length = Math.max(0.5, Math.min(2.0, Number(argv[++i]) || 1.0));
    else if (arg.startsWith('--length=')) opts.length = Math.max(0.5, Math.min(2.0, Number(arg.slice(9)) || 1.0));
    else if (arg === '--cfg' && argv[i + 1]) opts.cfgScale = Math.max(0.5, Math.min(15.0, Number(argv[++i]) || 5.0));
    else if (arg.startsWith('--cfg=')) opts.cfgScale = Math.max(0.5, Math.min(15.0, Number(arg.slice(6)) || 5.0));
    else if (arg === '--format' && argv[i + 1]) opts.format = String(argv[++i]).toLowerCase() === 'wav' ? 'wav' : 'mp3';
    else if (arg.startsWith('--format=')) opts.format = arg.slice(9).toLowerCase() === 'wav' ? 'wav' : 'mp3';
    else if (arg === '--only' && argv[i + 1]) {
      opts.only = new Set(String(argv[++i]).split(',').map((s) => s.trim()).filter(Boolean));
    } else if (arg.startsWith('--only=')) {
      opts.only = new Set(arg.slice(7).split(',').map((s) => s.trim()).filter(Boolean));
    }
  }
  return opts;
}

/**
 * Adaptive natural Kotone pacing so short lines stay unhurried (~5-6s) while
 * longer quotes deliver briskly (~6.5-8.5s) to match 6s/8s WebM animations.
 */
function resolveAdaptiveLength(cleanedText, explicitLength) {
  if (Number.isFinite(explicitLength)) return explicitLength;
  const len = String(cleanedText || '').length;
  if (len <= 34) return 1.0;
  if (len <= 48) return 0.90;
  return 0.84;
}

function normalizeJa(raw) {
  return cleanTextForTts(raw, { language: 'ja' });
}

function shortHash(model, style, cleanedText) {
  return createHash('sha256').update(`${model}|${style}|${cleanedText}`).digest('hex').slice(0, 16);
}

function sanitizeTag(tag) {
  return String(tag || 'quote').replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '') || 'quote';
}

function detectFfmpeg() {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore', windowsHide: true, timeout: 4000 });
    return true;
  } catch {
    return false;
  }
}

// Conservative -45dB filter: collapses multi-second TTS silence stalls (> 0.28s) and dead lead/tail air
// without clipping soft whispered endings or natural breathing rhythm.
const SILENCE_TRIM_FILTER =
  'silenceremove=start_periods=1:start_duration=0.03:start_threshold=-45dB:stop_periods=-1:stop_duration=0.28:stop_threshold=-45dB,' +
  'areverse,silenceremove=start_periods=1:start_duration=0.06:start_threshold=-45dB,areverse';

function encodeWavToMp3(wavBuffer, { trimSilence = true } = {}) {
  const args = ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'wav', '-i', 'pipe:0'];
  if (trimSilence) {
    args.push('-af', SILENCE_TRIM_FILTER);
  }
  args.push('-codec:a', 'libmp3lame', '-b:a', '128k', '-f', 'mp3', 'pipe:1');
  return execFileSync('ffmpeg', args, { input: wavBuffer, maxBuffer: 32 * 1024 * 1024, windowsHide: true });
}

function atomicWriteFile(outPath, content) {
  mkdirSync(dirname(outPath), { recursive: true });
  const tmp = `${outPath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, content);
  try {
    renameSync(tmp, outPath);
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
}

function loadExistingManifest() {
  if (!existsSync(MANIFEST_PATH)) {
    return { version: 2, model: 'fktn', format: 'audio/mpeg', entries: [] };
  }
  const parsed = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'));
  return {
    version: Math.max(2, Number(parsed?.version) || 2),
    model: String(parsed?.model || 'fktn'),
    format: String(parsed?.format || 'audio/mpeg'),
    entries: Array.isArray(parsed?.entries) ? parsed.entries : []
  };
}

function matchesFilter(tag, onlySet) {
  if (!onlySet || onlySet.size === 0) return true;
  for (const prefix of onlySet) {
    if (tag === prefix || tag.startsWith(`${prefix}_`)) return true;
  }
  return false;
}

function buildPlan(manifest, desiredRaw, opts) {
  const existingEntries = manifest.entries;
  const byExactText = new Map();
  const byAliasText = new Map();

  for (let i = 0; i < existingEntries.length; i++) {
    const e = existingEntries[i];
    if (!e || typeof e.text !== 'string') continue;
    const normText = normalizeJa(e.text);
    const normSynth = normalizeJa(e.synthesizedText || e.text);
    const absFile = e.file ? join(VOICE_PACK_DIR, e.file) : '';
    const fileOk = Boolean(absFile && existsSync(absFile) && statSync(absFile).size > 2000);
    const meta = { idx: i, entry: e, normText, normSynth, fileOk };
    if (normText && !byExactText.has(normText)) byExactText.set(normText, meta);
    if (Array.isArray(e.aliases)) {
      for (const alias of e.aliases) {
        const na = normalizeJa(alias);
        if (na && !byAliasText.has(na)) byAliasText.set(na, meta);
      }
    }
  }

  const plan = [];
  for (let i = 0; i < desiredRaw.length; i++) {
    const raw = desiredRaw[i];
    const tag = String(raw.tag || 'quote');
    if (!matchesFilter(tag, opts.only)) continue;

    const style = mapMoodToIrodoriStyle(raw.style, 'Neutral');
    const cleaned = normalizeJa(raw.text);
    if (!cleaned) continue;

    const exact = byExactText.get(cleaned);
    const aliased = !exact ? byAliasText.get(cleaned) : null;

    let status = 'new';
    let reason = 'no native audio file yet';
    let existingRef = null;

    if (exact) {
      existingRef = exact;
      if (!exact.fileOk) {
        status = 'resynth';
        reason = 'missing/corrupt audio file';
      } else if (opts.force) {
        status = 'resynth';
        reason = '--force requested';
      } else if (exact.normSynth !== cleaned) {
        status = 'resynth';
        reason = 'text revised (legacy audio differs from current quote)';
      } else {
        status = 'up_to_date';
        reason = 'native audio matches text';
      }
    } else if (aliased) {
      status = 'new';
      reason = `currently aliased to fallback ${aliased.entry.file}`;
    }

    plan.push({
      order: i + 1,
      tag,
      style,
      text: cleaned,
      status,
      reason,
      existingRef
    });
  }

  return plan;
}

async function checkIrodoriOnline(baseUrl) {
  const res = await fetch(`${baseUrl}/health`, {
    method: 'GET',
    signal: AbortSignal.timeout(5000)
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  if (data?.status !== 'ok') throw new Error(`unexpected status: ${data?.status}`);
  return data;
}

async function synthesizeIrodoriWav({ url, model, style, text, steps, length, cfgScale }) {
  const params = new URLSearchParams({
    text,
    model_name: model,
    style,
    length: String(length),
    num_steps: String(steps),
    cfg_scale_speaker: String(cfgScale)
  });
  const res = await fetch(`${url}/voice?${params.toString()}`, {
    method: 'POST',
    signal: AbortSignal.timeout(60_000)
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`Irodori HTTP ${res.status}: ${detail.slice(0, 160)}`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (!isValidWavBuffer(buf)) {
    throw new Error('Irodori returned invalid WAV buffer');
  }
  return buf;
}

function removeFallbackAlias(entries, cleanedText, keepEntryIndex) {
  for (let i = 0; i < entries.length; i++) {
    if (i === keepEntryIndex) continue;
    const e = entries[i];
    if (!Array.isArray(e?.aliases) || e.aliases.length === 0) continue;
    const filtered = e.aliases.filter((a) => normalizeJa(a) !== cleanedText);
    if (filtered.length !== e.aliases.length) {
      if (filtered.length > 0) e.aliases = filtered;
      else delete e.aliases;
    }
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log([
      'Usage: node scripts/build-voice-pack.mjs [options]',
      '  --dry-run, -n         List up-to-date, revised, and missing quotes without synthesizing',
      '  --url <url>           Irodori-TTS server URL (default: http://127.0.0.1:5000)',
      '  --model <name>        Model name (default: fktn)',
      '  --steps <n>           Inference steps (default: 20)',
      '  --length <f>          Duration multiplier (default: 1.0)',
      '  --cfg <f>             Speaker CFG scale (default: 5.0)',
      '  --format <mp3|wav>    Output audio format (default: mp3 via ffmpeg, auto-fallback to wav)',
      '  --only <tag1,tag2>    Filter by tag or tag prefix',
      '  --force, -f           Re-synthesize even up-to-date entries'
    ].join('\n'));
    return;
  }

  const manifest = loadExistingManifest();
  const desired = getPrecacheQuoteEntries();
  const plan = buildPlan(manifest, desired, opts);

  const upToDate = plan.filter((p) => p.status === 'up_to_date');
  const resynth = plan.filter((p) => p.status === 'resynth');
  const brandNew = plan.filter((p) => p.status === 'new');
  const pending = [...resynth, ...brandNew];

  console.log(`[voice-pack] Quotes scanned: ${plan.length} (total built-in: ${desired.length})`);
  console.log(`[voice-pack]   Up-to-date native : ${upToDate.length}`);
  console.log(`[voice-pack]   Needs re-synth    : ${resynth.length}`);
  console.log(`[voice-pack]   New native needed : ${brandNew.length}`);

  if (opts.dryRun) {
    if (resynth.length > 0) {
      console.log('\n--- RE-SYNTH (text revised since original recording) ---');
      for (const item of resynth) {
        console.log(`  [${item.tag}] (${item.style}) -> ${item.text}`);
        console.log(`      old file: ${item.existingRef?.entry?.file} (${item.reason})`);
      }
    }
    if (brandNew.length > 0) {
      console.log('\n--- NEW (currently fallback-aliased or unsynthesized) ---');
      for (const item of brandNew) {
        console.log(`  [${item.tag}] (${item.style}) -> ${item.text}`);
        console.log(`      note: ${item.reason}`);
      }
    }
    console.log('\n[voice-pack] Dry-run complete. Re-run without --dry-run while Irodori-TTS is running to synthesize.');
    return;
  }

  if (pending.length === 0) {
    console.log('[voice-pack] Everything is already natively synthesized and up-to-date!');
    return;
  }

  const hasFfmpeg = detectFfmpeg();
  const effectiveFormat = opts.format === 'mp3' && hasFfmpeg ? 'mp3' : 'wav';
  if (opts.format === 'mp3' && !hasFfmpeg) {
    console.warn('[voice-pack] ffmpeg not found on PATH; falling back to uncompressed .wav output.');
  }

  console.log(`[voice-pack] Checking Irodori-TTS health at ${opts.url} ...`);
  const health = await checkIrodoriOnline(opts.url);
  console.log(`[voice-pack] Connected: engine=${health.engine || 'irodori'} device=${health.device || 'ready'} models=${(health.models || []).join(',')}`);

  const modelDir = join(VOICE_PACK_DIR, opts.model);
  mkdirSync(modelDir, { recursive: true });

  let nextSeq = manifest.entries.length + 1;
  let synthesizedCount = 0;

  for (const item of pending) {
    const effLength = resolveAdaptiveLength(item.text, opts.length);
    process.stdout.write(`[voice-pack] (${synthesizedCount + 1}/${pending.length}) [${item.tag}] (${item.style}, len=${effLength.toFixed(2)}) ... `);
    const wavBuf = await synthesizeIrodoriWav({
      url: opts.url,
      model: opts.model,
      style: item.style,
      text: item.text,
      steps: opts.steps,
      length: effLength,
      cfgScale: opts.cfgScale
    });

    const audioBuf = effectiveFormat === 'mp3' ? encodeWavToMp3(wavBuf, { trimSilence: opts.trimSilence }) : wavBuf;
    const ext = effectiveFormat === 'mp3' ? 'mp3' : 'wav';
    const hash = shortHash(opts.model, item.style, item.text);
    const seqStr = String(item.existingRef ? item.existingRef.idx + 1 : nextSeq++).padStart(2, '0');
    const relFile = `${opts.model}/${seqStr}_${sanitizeTag(item.tag)}_${hash}.${ext}`;
    const absFile = join(VOICE_PACK_DIR, relFile);
    atomicWriteFile(absFile, audioBuf);

    if (item.existingRef) {
      const target = manifest.entries[item.existingRef.idx];
      // Remove superseded old audio file only when filename changed
      if (target.file && target.file !== relFile) {
        const oldAbs = join(VOICE_PACK_DIR, target.file);
        try {
          if (existsSync(oldAbs)) unlinkSync(oldAbs);
        } catch { /* ignore */ }
      }

      target.tag = item.tag;
      target.model = opts.model;
      target.style = item.style;
      target.text = item.text;
      target.synthesizedText = item.text;
      target.file = relFile;
      target.bytes = audioBuf.length;
      // Strict 1:1 truthfulness: never retain cross-sentence or stale aliases on natively synthesized clips
      delete target.aliases;

      removeFallbackAlias(manifest.entries, item.text, item.existingRef.idx);
    } else {
      const newIdx = manifest.entries.length;
      manifest.entries.push({
        tag: item.tag,
        model: opts.model,
        style: item.style,
        text: item.text,
        synthesizedText: item.text,
        file: relFile,
        bytes: audioBuf.length
      });
      removeFallbackAlias(manifest.entries, item.text, newIdx);
    }

    synthesizedCount += 1;
    console.log(`OK (${audioBuf.length} bytes -> ${relFile})`);

    // Flush manifest periodically so interrupted runs resume cleanly
    if (synthesizedCount % 10 === 0) {
      atomicWriteFile(MANIFEST_PATH, `${JSON.stringify(manifest, null, 2)}\n`);
    }
  }

  if (!opts.only) {
    // Strip any leftover cross-sentence fallback aliases from untouched/legacy entries so
    // Layer 0 never plays an unrelated recording for a different quote.
    for (const entry of manifest.entries) {
      if (entry && Array.isArray(entry.aliases)) {
        delete entry.aliases;
      }
    }
  }

  manifest.version = Math.max(2, manifest.version);
  manifest.format = effectiveFormat === 'mp3' ? 'audio/mpeg' : 'audio/wav';
  atomicWriteFile(MANIFEST_PATH, `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`[voice-pack] Done! Synthesized ${synthesizedCount} clip(s); manifest now has ${manifest.entries.length} entries.`);
}

main().catch((err) => {
  console.error('[voice-pack] Error:', err?.message || err);
  process.exit(1);
});
