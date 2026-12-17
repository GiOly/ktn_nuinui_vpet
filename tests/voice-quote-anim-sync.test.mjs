import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { DEFAULT_CONFIG } from '../src/core/constants.mjs';
import {
  KOTONE_QUOTE_PAIRS,
  getPrecacheQuoteEntries
} from '../src/core/quotes.mjs';
import {
  VOICE_SYNC_MAX_RATE,
  VOICE_SYNC_MIN_RATE,
  computeVoiceSyncPlaybackRate,
  createStateMachine,
  pickActionForSpeakingStyle
} from '../src/core/state-machine.mjs';
import { cleanTextForTts } from '../src/main/services/voice-service.mjs';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const PROJECT_ROOT = resolve(__dirname, '..');
const VOICE_PACK_DIR = join(PROJECT_ROOT, 'voice-pack');
const CASUAL_SKIN = JSON.parse(readFileSync(join(PROJECT_ROOT, 'skins', 'casual', 'skin.json'), 'utf8'));

test('Sync #1: voice-pack/manifest.json has ZERO cross-sentence aliases and 100% exact native MP3 match for all 100 built-in quotes', () => {
  const manifest = JSON.parse(readFileSync(join(VOICE_PACK_DIR, 'manifest.json'), 'utf8'));
  assert.ok(Array.isArray(manifest.entries) && manifest.entries.length >= 100);

  const byCleaned = new Map();
  for (const entry of manifest.entries) {
    assert.ok(
      !Array.isArray(entry.aliases) || entry.aliases.length === 0,
      `cross-sentence fallback alias must not exist on ${entry.file}: ${JSON.stringify(entry.aliases)}`
    );
    const absFile = join(VOICE_PACK_DIR, entry.file);
    assert.ok(existsSync(absFile) && statSync(absFile).size > 2000, `missing/corrupt MP3: ${entry.file}`);
    const normText = cleanTextForTts(entry.text, { language: 'ja' });
    const normSynth = cleanTextForTts(entry.synthesizedText || entry.text, { language: 'ja' });
    if (normText === normSynth) {
      byCleaned.set(normText, entry);
    }
  }

  const expected = getPrecacheQuoteEntries();
  assert.equal(expected.length, 100);
  for (const item of expected) {
    const norm = cleanTextForTts(item.text, { language: 'ja' });
    const matched = byCleaned.get(norm);
    assert.ok(matched, `missing exact 1:1 native MP3 recording for [${item.tag}] ${item.text}`);
    assert.equal(
      cleanTextForTts(matched.synthesizedText, { language: 'ja' }),
      norm,
      `synthesizedText mismatch on ${matched.file} for [${item.tag}]`
    );
  }
});

test('Sync #2: quote pools and speaking style mapper enforce strict emotion-to-animation alignment', () => {
  // Head-pat pool (happy_pat) must NEVER contain Shy lines
  for (const entry of KOTONE_QUOTE_PAIRS.pat) {
    assert.notEqual(entry.style, 'Shy', `happy_pat pool must not include Shy line: ${entry.zh}`);
    assert.ok(['Happy', 'Playful'].includes(entry.style), `unexpected pat style ${entry.style}`);
  }

  // shy_blush pool must contain ONLY Shy lines (including the 2 shy head-pat lines moved out of pat)
  assert.ok(KOTONE_QUOTE_PAIRS.shy_blush.length >= 5, 'shy_blush should include all 5 shy lines');
  for (const entry of KOTONE_QUOTE_PAIRS.shy_blush) {
    assert.equal(entry.style, 'Shy', `shy_blush pool must only hold Shy lines, got ${entry.style}`);
    assert.ok(!/（ちらっ）/.test(entry.ja), 'spoken ja line must not pronounce stage direction （ちらっ）');
  }

  // Emotion-matched speaking gestures (prop-free, emotion-faithful)
  const opts = { actions: CASUAL_SKIN.actions, pools: CASUAL_SKIN.pools, random: () => 0 };
  assert.equal(pickActionForSpeakingStyle('Shy', opts), 'shy_blush');
  assert.equal(pickActionForSpeakingStyle('Angry', opts), 'pout');
  assert.ok(['happy_pat', 'idle_wave'].includes(pickActionForSpeakingStyle('Happy', opts)));
  assert.ok(['idle_wave', 'idol_wink_kiss', 'happy_pat'].includes(pickActionForSpeakingStyle('Excited', opts)));
  assert.ok(['whisper_1', 'idle_wave'].includes(pickActionForSpeakingStyle('Warm', opts)));
  assert.ok(['whisper_1', 'whisper_2'].includes(pickActionForSpeakingStyle('Whisper', opts)));
  assert.ok(['whisper_1', 'whisper_2'].includes(pickActionForSpeakingStyle('Inner', opts)));
  assert.ok(['whisper_1', 'whisper_2'].includes(pickActionForSpeakingStyle('Sad', opts)));
});

test('Sync #3: single-animation-per-quote invariant prevents double animations across oneShot, ambient, speakingAction, and late TTS', () => {
  let now = 10_000;
  const sm = createStateMachine({ clock: () => now, random: () => 0.1, skin: CASUAL_SKIN });

  // 3a. oneShot (e.g. shy_blush tap) finishing while voice audio is STILL playing must return to idle, NOT a 2nd speakingAction!
  sm.setOneShot('shy_blush', 14_000, { force: true });
  assert.equal(sm.resolve({ speaking: true, speakingStyle: 'Shy', hasIdleVideo: true }).action, 'shy_blush');
  sm.onClipEnded('shy_blush');
  assert.equal(
    sm.resolve({ speaking: true, speakingStyle: 'Shy', hasIdleVideo: true }).action,
    'idle',
    'finishing oneShot while audio is still playing must return to idle instead of firing a 2nd animation'
  );

  // Once silence arrives, a new utterance without a pre-triggered oneShot plays ONE emotion-matched speakingAction
  assert.equal(sm.resolve({ speaking: false, hasIdleVideo: true }).action, 'idle');
  const shySpeak = sm.resolve({ speaking: true, speakingStyle: 'Shy', hasIdleVideo: true });
  assert.equal(shySpeak.action, 'shy_blush', 'pure-voice Shy quote must pick shy_blush');

  // Peek before EOF of speakingAction must predict idle (NOT a 2nd whisper clip!)
  const pred = sm.peekNextAfterClip('shy_blush', { speaking: true, speakingStyle: 'Shy' });
  assert.equal(pred?.action, 'idle');

  // Finishing speakingAction while audio tail continues must return calmly to idle
  sm.onClipEnded('shy_blush');
  assert.equal(
    sm.resolve({ speaking: true, speakingStyle: 'Shy', hasIdleVideo: true }).action,
    'idle',
    'finishing speakingAction while audio tail plays must NOT chain a 2nd animation'
  );

  // 3b. Bubble-owned lock (suppressSpeakingGesture: true) blocks late-arriving TTS from starting a 2nd animation even after oneShot already ended
  assert.equal(sm.resolve({ speaking: false, hasIdleVideo: true }).action, 'idle');
  assert.equal(
    sm.resolve({ speaking: true, speakingStyle: 'Happy', suppressSpeakingGesture: true, hasIdleVideo: true }).action,
    'idle',
    'suppressSpeakingGesture must prevent late TTS from triggering a redundant second animation'
  );

  // 3c. Voiced autonomous ambientAction finishing while voice still plays must return calmly to idle
  sm.onClipEnded('idle');
  const amb = sm.resolve({
    speaking: false,
    hasIdleVideo: true,
    weights: { idle: 0, turn: 0, move: 0 }
  });
  assert.notEqual(amb.action, 'idle');
  assert.equal(sm.resolve({ speaking: true, hasIdleVideo: true }).action, amb.action);
  sm.onClipEnded(amb.action);
  assert.equal(
    sm.resolve({ speaking: true, hasIdleVideo: true }).action,
    'idle',
    'finishing voiced ambientAction must return to idle instead of firing a 2nd speakingAction'
  );
});

test('Sync #4: voice completeness wiring across sleep refusal, sleep drop, auto-whisper, manual actions, and hoverStroke guard', () => {
  assert.equal(DEFAULT_CONFIG.voice.voiceWhisperEnabled, true, 'auto-whisper voice should be enabled by default');
  assert.ok(KOTONE_QUOTE_PAIRS.sleep_refuse.length >= 2, 'sleep_refuse quotes must exist in KOTONE_QUOTE_PAIRS');
  assert.ok(KOTONE_QUOTE_PAIRS.coin.length >= 4, 'coin quotes must exist for coin_sparkle manual actions');

  const mainSrc = readFileSync(join(PROJECT_ROOT, 'src', 'main', 'index.mjs'), 'utf8');
  assert.match(mainSrc, /pickQuotePair\('sleep_refuse'/, 'refuseWhileSleeping must use paired sleep_refuse quotes');
  assert.match(mainSrc, /mood:\s*'sleep_refuse'/, 'refuseWhileSleeping must dispatch bundled whisper voice');
  assert.match(mainSrc, /pickActionForSpeakingStyle\(style/, 'runWhisper must pick emotion-matched fallback action');
  assert.match(mainSrc, /pickActionForSpeakingStyle\(replyStyle/, 'emitChatReplyToPet must pick emotion-matched fallback action');
  assert.match(mainSrc, /llmAction\s*=\s*res\?\.action/, 'runWhisper must honor LLM [ACTION:] instead of discarding it');

  const appSrc = readFileSync(join(PROJECT_ROOT, 'src', 'renderer', 'app.mjs'), 'utf8');
  assert.match(appSrc, /MANUAL_ACTION_QUOTE_KIND/, 'app.mjs must map manual actions to matching quote categories');
  assert.match(appSrc, /suppressSpeakingGesture:\s*activeBubbleHasAnim/, 'app.mjs must pass bubble-owned single-animation lock');
  assert.match(appSrc, /speakingStyle:\s*activeBubbleStyle/, 'app.mjs must forward bubble emotion style to state machine');
  assert.match(appSrc, /!smFlags\.oneShot\s*&&\s*!smFlags\.speakingAction/, 'hoverStroke must never interrupt active quote animations');
  assert.match(appSrc, /computeVoiceSyncPlaybackRate\(/, 'app.mjs must dynamically pace voiced animations to match audio duration');
  assert.match(appSrc, /deferSayAction\?\.\(/, 'app.mjs must defer async say action until voice arrives for zero-gap start sync');
  assert.match(appSrc, /firePendingSayAction\(bubbleId\)/, 'onBubbleAudio must fire deferred say action on the same turn as audio playback');
  assert.doesNotMatch(
    appSrc,
    /prog\.currentTime\s*<\s*3\.2/,
    'finishPointer must NOT drop the dangle put-down landing animation for normal <2s drags'
  );
  assert.doesNotMatch(
    appSrc,
    /sayQuote\('sleep_mumble',\s*\{\s*force:\s*true\s*\}\)/,
    'every sleep_mumble call must include allowSleepVoice: true'
  );
});

test('Sync #5: computeVoiceSyncPlaybackRate smoothly paces finite animations within natural [0.86x, 1.15x] bounds', () => {
  assert.equal(VOICE_SYNC_MIN_RATE, 0.86);
  assert.equal(VOICE_SYNC_MAX_RATE, 1.15);

  // Initial sync frame eases smoothly from 1.0x toward ideal (no instantaneous velocity jump!)
  const rFirstLong = computeVoiceSyncPlaybackRate({
    videoDuration: 6.04,
    videoTime: 0,
    audioDuration: 7.6,
    audioTime: 0,
    prevRate: 1.0,
    wasVoiceSynced: false
  });
  assert.ok(rFirstLong < 1.0 && rFirstLong > VOICE_SYNC_MIN_RATE, `initial sync must ease gently below 1.0x without snapping to floor, got ${rFirstLong}`);

  // Repeated ticks converge smoothly to clamped ideal (6.04 / 7.6 = 0.795 -> clamped to 0.86x)
  let rConv = rFirstLong;
  for (let i = 0; i < 40; i++) {
    rConv = computeVoiceSyncPlaybackRate({
      videoDuration: 6.04,
      videoTime: 0,
      audioDuration: 7.6,
      audioTime: 0,
      prevRate: rConv,
      wasVoiceSynced: true
    });
  }
  assert.ok(Math.abs(rConv - VOICE_SYNC_MIN_RATE) < 0.005, `long voice must converge to VOICE_SYNC_MIN_RATE (${VOICE_SYNC_MIN_RATE}), got ${rConv}`);

  // 8.04s daily action clip + 9.20s voice -> ideal ~0.874x (inside [0.86, 1.15])
  let r8 = 1.0;
  for (let i = 0; i < 40; i++) {
    r8 = computeVoiceSyncPlaybackRate({
      videoDuration: 8.04,
      videoTime: 0,
      audioDuration: 9.2,
      audioTime: 0,
      prevRate: r8,
      wasVoiceSynced: i > 0
    });
  }
  assert.ok(Math.abs(r8 - (8.04 / 9.2)) < 0.005, `expected convergence to ~0.874x, got ${r8}`);

  // Extreme short audio converges to VOICE_SYNC_MAX_RATE (1.15x) without initial jump
  const rFirstShort = computeVoiceSyncPlaybackRate({
    videoDuration: 6.04,
    videoTime: 0,
    audioDuration: 2.0,
    audioTime: 0,
    prevRate: 1.0,
    wasVoiceSynced: false
  });
  assert.ok(rFirstShort > 1.0 && rFirstShort < VOICE_SYNC_MAX_RATE, `initial short-voice sync must ramp smoothly without snapping to ceiling, got ${rFirstShort}`);
  let rShortConv = rFirstShort;
  for (let i = 0; i < 40; i++) {
    rShortConv = computeVoiceSyncPlaybackRate({
      videoDuration: 6.04,
      videoTime: 0,
      audioDuration: 2.0,
      audioTime: 0,
      prevRate: rShortConv,
      wasVoiceSynced: true
    });
  }
  assert.ok(Math.abs(rShortConv - VOICE_SYNC_MAX_RATE) < 0.005, `short voice must converge to VOICE_SYNC_MAX_RATE (${VOICE_SYNC_MAX_RATE}), got ${rShortConv}`);

  // Final 0.45s of clip holds locked rate steadily into idle pre-cue handoff
  const rEnd = computeVoiceSyncPlaybackRate({
    videoDuration: 6.04,
    videoTime: 5.75,
    audioDuration: 7.6,
    audioTime: 7.5,
    prevRate: 0.90,
    wasVoiceSynced: true
  });
  assert.equal(rEnd, 0.90);

  // Voice ended early -> smoothly breezes upward toward 1.12x to finish back to idle without abrupt cut
  const rEarlyEnd = computeVoiceSyncPlaybackRate({
    videoDuration: 6.04,
    videoTime: 4.0,
    audioDuration: NaN,
    prevRate: 0.88,
    wasVoiceSynced: true
  });
  assert.ok(rEarlyEnd > 0.88 && rEarlyEnd < 1.12, `expected gentle breeze-out toward 1.12x, got ${rEarlyEnd}`);

  // Unsynced silent animation stays crisp 1.0x
  assert.equal(
    computeVoiceSyncPlaybackRate({ videoDuration: 6.04, videoTime: 1.0, audioDuration: NaN, wasVoiceSynced: false }),
    1.0
  );
});
