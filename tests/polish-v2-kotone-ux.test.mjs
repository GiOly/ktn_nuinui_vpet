import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { DEFAULT_KOTONE_PERSONA, isLegacyDefaultPersona } from '../src/core/constants.mjs';
import { createConfigStore } from '../src/main/config-store.mjs';
import { createPlushPhysics } from '../src/core/physics.mjs';
import {
  ACTION_MICRO_QUOTES,
  BIRTHDAY_QUOTES,
  KOTONE_QUOTE_PAIRS,
  STATIC_SYSTEM_VOICES,
  WELCOME_BY_PERIOD,
  getPrecacheQuoteEntries,
  getTimePeriod,
  isEveningSaleWindow,
  normalizeBirthdayMmDd,
  pickActionMicroQuote,
  pickLocalWhisper,
  pickWelcomeQuote
} from '../src/core/quotes.mjs';
import { createStateMachine } from '../src/core/state-machine.mjs';
import { createAiService, parseReplyDirectives } from '../src/main/services/ai-service.mjs';
import { createNotifyService } from '../src/main/services/notify-service.mjs';
import {
  QUIET_REPORT_VOICE_JA,
  createQuietMode,
  evaluateEnvironmentSample
} from '../src/main/services/quiet-mode.mjs';
import {
  IRODORI_STYLES,
  createVoiceService,
  hasJapaneseKana,
  resolveEdgeVoiceName
} from '../src/main/services/voice-service.mjs';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const PROJECT_ROOT = resolve(__dirname, '..');
const VOICE_PACK_DIR = join(PROJECT_ROOT, 'voice-pack');
const CASUAL_SKIN = JSON.parse(readFileSync(join(PROJECT_ROOT, 'skins', 'casual', 'skin.json'), 'utf8'));

function walkFiles(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

function makeMinimalWav(payloadByteLen = 64, tagByte = 0x42) {
  const buf = Buffer.alloc(44 + payloadByteLen);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + payloadByteLen, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(48000, 24);
  buf.writeUInt32LE(96000, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(payloadByteLen, 40);
  buf.fill(tagByte, 44);
  return buf;
}

function listenServer(server) {
  return new Promise((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      const addr = server.address();
      resolveListen({ port: addr.port, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

function closeServer(server) {
  return new Promise((resolveClose) => {
    if (!server.listening) return resolveClose();
    server.close(() => resolveClose());
    server.closeAllConnections?.();
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// ---------------------------------------------------------------------------
// 1. Kotone IP Fidelity Guard (naming, grammar, ～っす ratio cap)
// ---------------------------------------------------------------------------
test('Polish v2 #1: Kotone IP fidelity guard (zero 藤田琴音/琴音酱/くださいっす in src/, ～っす ratio <= 8%)', () => {
  const srcFiles = walkFiles(join(PROJECT_ROOT, 'src')).filter((f) => /\.(?:mjs|cjs|js|html|css|json)$/i.test(f));
  assert.ok(srcFiles.length >= 20, 'expected to scan all source files under src/');

  const forbiddenNameRe = /藤田琴音|琴音酱/;
  const brokenGrammarRe = /くださいっす/;
  const violations = [];

  for (const file of srcFiles) {
    const text = readFileSync(file, 'utf8');
    if (forbiddenNameRe.test(text)) {
      violations.push(`forbidden name in ${file}`);
    }
    if (brokenGrammarRe.test(text)) {
      violations.push(`broken grammar くださいっす in ${file}`);
    }
  }
  assert.deepEqual(violations, [], `IP fidelity violations found: ${violations.join('; ')}`);

  // quotes.mjs: check ～っす ratio across all slimmed built-in JP lines
  const precacheEntries = getPrecacheQuoteEntries();
  assert.equal(precacheEntries.length, 68, 'expected 68 canonical pure-companion built-in JP lines');
  const quotesSsuCount = precacheEntries.filter((e) => /っす/.test(e.text)).length;
  const quotesSsuRatio = quotesSsuCount / precacheEntries.length;
  assert.ok(
    quotesSsuRatio <= 0.08,
    `quotes.mjs ～っす ratio must be <= 8%, got ${(quotesSsuRatio * 100).toFixed(1)}% (${quotesSsuCount}/${precacheEntries.length})`
  );

  // voice-pack/manifest.json: check canonical entry.text ～っす ratio <= 8% and zero くださいっす
  const manifest = JSON.parse(readFileSync(join(VOICE_PACK_DIR, 'manifest.json'), 'utf8'));
  assert.equal(manifest.version, 2, 'manifest must be upgraded to v2');
  assert.ok(manifest.entries.length >= 48, 'manifest must preserve all 48 bundled MP3 entries');

  let manifestSsuCount = 0;
  for (const entry of manifest.entries) {
    assert.ok(!brokenGrammarRe.test(entry.text), `manifest entry.text has broken grammar: ${entry.text}`);
    if (/っす/.test(entry.text)) manifestSsuCount += 1;
  }
  const manifestSsuRatio = manifestSsuCount / manifest.entries.length;
  assert.ok(
    manifestSsuRatio <= 0.08,
    `voice-pack/manifest.json entry.text ～っす ratio must be <= 8%, got ${(manifestSsuRatio * 100).toFixed(1)}%`
  );
});

// ---------------------------------------------------------------------------
// 2. Layer 0 Offline Bundled Voice Pack Closure (68/68 + STATIC_SYSTEM_VOICES.quiet_report)
// ---------------------------------------------------------------------------
test('Polish v2 #2: Layer 0 bundled voice-pack hits 100% offline natively for all 68 quotes + quiet_report system voice', async () => {
  const tmpCache = mkdtempSync(join(tmpdir(), 'ktn-v2-vp-'));
  const voiceService = createVoiceService({
    cacheDir: tmpCache,
    bundledVoiceDir: VOICE_PACK_DIR
  });

  const offlineCfg = {
    provider: 'irodori',
    irodoriUrl: 'http://127.0.0.1:1',
    irodoriModel: 'fktn',
    irodoriStyle: 'Happy',
    offlineFallbackMode: 'bundled-only',
    allowSapiFallback: false,
    irodoriFallbackToEdge: false
  };

  try {
    const entries = getPrecacheQuoteEntries();
    assert.equal(entries.length, 68);

    for (const item of entries) {
      assert.equal(
        voiceService.hasBundledVoice(item.text, { model: 'fktn', style: item.style }),
        true,
        `hasBundledVoice missed [${item.tag}] ${item.text}`
      );
      const res = await voiceService.synthesize(item.text, offlineCfg, { style: item.style });
      assert.equal(res.bundled, true, `expected bundled=true for [${item.tag}]`);
      assert.equal(res.cached, true, `expected cached=true for [${item.tag}]`);
      assert.equal(res.mime, 'audio/mpeg');
      assert.ok(Buffer.isBuffer(res.buffer) && res.buffer.length > 2000);
    }

    // STATIC_SYSTEM_VOICES slimmed to quiet_report and hits Layer 0 100% offline
    const staticKeys = Object.keys(STATIC_SYSTEM_VOICES);
    assert.deepEqual(staticKeys, ['quiet_report']);
    const qrEntry = STATIC_SYSTEM_VOICES.quiet_report;
    const qrRes = await voiceService.synthesize(qrEntry.ja, offlineCfg, { style: qrEntry.style });
    assert.equal(qrRes.bundled, true, 'STATIC_SYSTEM_VOICES.quiet_report must hit bundled voice-pack');
    assert.equal(qrRes.cached, true);
    assert.equal(qrRes.mime, 'audio/mpeg');

    // precacheQuotes offline finishes cleanly with 68/68 cached and 0 failed
    const stats = await voiceService.precacheQuotes(entries, offlineCfg, { yieldMs: 0 });
    assert.deepEqual(stats, { total: 68, cached: 68, synthesized: 0, failed: 0 });
  } finally {
    voiceService.dispose();
    rmSync(tmpCache, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. AI 4-Layer Prompt, World-Info, Whisper Directives, Streaming, Abort & Clear Race
// ---------------------------------------------------------------------------
test('Polish v2 #3: AI 4-layer prompt, World-Info, whisper validActions/validMemes, <think>, SSE stream, abort & clearHistory race', async () => {
  // 3a. Official Kotone profile facts & refined character-card pillars in DEFAULT_KOTONE_PERSONA
  for (const fact of [
    '4月29日', '埼玉', '156cm', '40kg', 'O型', '世界一可愛い私',
    '初星学园女子寮', '【核心灵魂与成熟期心境】', '【条件反射（If-Then 行为脚本）】', '落ち込むのしゅ～りょ～♪'
  ]) {
    assert.ok(DEFAULT_KOTONE_PERSONA.includes(fact), `DEFAULT_KOTONE_PERSONA must include official fact/pillar: ${fact}`);
  }
  // 3a-2. Default persona must NOT contain specific timeline events or other named characters
  for (const forbidden of [
    '星南', '咲季', '手毬', '麻央', '莉波', '雨夜', '燕', 'リーリヤ', '清夏', '佑芽',
    '美鈴', '美铃', '千奈', '広', '白草', 'Re;IRIS', 'N.I.A', 'STEP3', 'H.I.F',
    '一番星', '二冠', '六大试镜', '赤点', '补考', '强制休养', '离家', '100万', '100 Pro',
    '藤田琴音', '琴音酱'
  ]) {
    assert.ok(!DEFAULT_KOTONE_PERSONA.includes(forbidden), `DEFAULT_KOTONE_PERSONA must not contain event/character token: ${forbidden}`);
  }
  // 3a-3. Legacy default persona detection & transparent config-store migration (preserves custom personas)
  const legacyV9Persona =
    '你是《学园偶像大师》的藤田ことね（藤田' + '琴音），住在制作人（プロデューサー）桌面上的 Q 版小偶像。你自称「あたし/我」，称呼用户「制作人」或「プロデューサー」。说话轻快活泼、自然随意、不啰嗦（一般 1~2 句），常用俏皮拉长尾音的半敬语（如「～哦」「～啦♪」「っす」），被吐槽或捉弄时会瞬间切回直球吐槽腔。你自信自己「世界第一可爱」，非常喜欢赚钱和看存折余额，但骨子里是照顾弟妹（ちびども）的可靠长女，打心底信任制作人。不要提自己是 AI。';
  const legacyV10Draft =
    '你是《学园偶像大师》的藤田ことね（ことね）\n【官方档案与时间线锚点】\n不是 Re;IRIS 队长，也未与咲季、手毬合住一室。';
  assert.equal(isLegacyDefaultPersona(''), true);
  assert.equal(isLegacyDefaultPersona(legacyV9Persona), true);
  assert.equal(isLegacyDefaultPersona(legacyV10Draft), true);
  assert.equal(isLegacyDefaultPersona(DEFAULT_KOTONE_PERSONA), false);
  assert.equal(isLegacyDefaultPersona('自定义专属ことね人设：只聊音乐制作与作曲。'), false);

  const migDir = mkdtempSync(join(tmpdir(), 'ktn-persona-mig-'));
  try {
    writeFileSync(join(migDir, 'config.json'), JSON.stringify({
      configVersion: 10,
      ai: { enabled: true, persona: legacyV9Persona }
    }));
    const storeMig = createConfigStore(migDir);
    assert.equal(storeMig.get().ai.persona, DEFAULT_KOTONE_PERSONA);
    const persisted = JSON.parse(readFileSync(join(migDir, 'config.json'), 'utf8'));
    assert.equal(persisted.ai.persona, DEFAULT_KOTONE_PERSONA);
    storeMig.dispose();

    const customPersona = '这是制作人手写的自定义人设，绝对不能被覆盖。';
    writeFileSync(join(migDir, 'config.json'), JSON.stringify({
      configVersion: 10,
      ai: { enabled: true, persona: customPersona }
    }));
    const storeCustom = createConfigStore(migDir);
    assert.equal(storeCustom.get().ai.persona, customPersona);
    storeCustom.dispose();
  } finally {
    rmSync(migDir, { recursive: true, force: true });
  }

  // 3b. Pure <think> & directive parsing guard
  const parsedThink = parseReplyDirectives(
    '<think>内部思考：先夸制作人再卖个萌</think>\n制作人最棒啦♪ [ACTION:peek_passbook] [MEME:coin_sparkle]\n[JA:プロデューサー最高でーす♪] [STYLE:excited]',
    { validActions: ['peek_passbook', 'happy_pat'], validMemes: ['coin_sparkle'] }
  );
  assert.equal(parsedThink.text, '制作人最棒啦♪');
  assert.equal(parsedThink.action, 'peek_passbook');
  assert.equal(parsedThink.meme, 'coin_sparkle');
  assert.equal(parsedThink.jaText, 'プロデューサー最高でーす♪');
  assert.equal(parsedThink.style, 'Excited');

  // Local mock OpenAI server supporting both JSON and SSE streaming + controllable delay
  const seenPayloads = [];
  let nextHandler = null;

  const mockServer = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const json = JSON.parse(body || '{}');
      seenPayloads.push(json);
      if (typeof nextHandler === 'function') {
        const handler = nextHandler;
        nextHandler = null;
        handler(req, res, json);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        id: 'chatcmpl-default',
        choices: [{ index: 0, message: { role: 'assistant', content: '好呀制作人♪' }, finish_reason: 'stop' }]
      }));
    });
  });

  const { baseUrl } = await listenServer(mockServer);
  const dataDir = mkdtempSync(join(tmpdir(), 'ktn-v2-ai-'));
  const mockSkin = {
    memes: Object.fromEntries(
      Object.entries(CASUAL_SKIN.memes).map(([k, desc]) => [k, { description: desc, url: `file:///mock/${k}.png` }])
    ),
    actions: CASUAL_SKIN.actions
  };

  function makeService() {
    return createAiService({
      dataDir,
      getSkin: () => mockSkin,
      getConfig: () => ({
        language: 'zh',
        pets: [{ id: 'main', name: '藤田ことね' }],
        ai: {
          enabled: true,
          baseUrl,
          apiKey: 'sk-kotone-test',
          chatModel: 'deepseek-chat',
          whisperModel: '',
          chatMemoryRounds: 8,
          chatImageEnabled: true,
          chatAnimationEnabled: true,
          whisperImageEnabled: false
        }
      })
    });
  }

  try {
    const ai = makeService();

    // 3c. World-Info keyword injection across 星南 / 咲季 / 手毬 / 麻央 / 家人打工 + Few-shot pairs
    const loreChecks = [
      { prompt: '最近星南会长怎么样？', expect: ['十王星南', '星南先輩'] },
      { prompt: '咲季今天又在特训了吗', expect: ['花海咲季'] },
      { prompt: '手毬好像又闹别扭了', expect: ['月村手毬'] },
      { prompt: '麻央前辈真帅气啊', expect: ['麻央先輩', '三年级前辈'] },
      { prompt: '最近家里弟妹还好吗', expect: ['家庭与弟妹', 'ちびども'] }
    ];

    for (const check of loreChecks) {
      ai.clearHistory('main');
      seenPayloads.length = 0;
      nextHandler = (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          id: 'chatcmpl-lore',
          choices: [{ index: 0, message: { role: 'assistant', content: '嗯嗯我知道哦♪' }, finish_reason: 'stop' }]
        }));
      };
      await ai.chat({ petId: 'main', text: check.prompt, bilingualVoice: true });
      const payload = seenPayloads[0];
      assert.ok(payload && Array.isArray(payload.messages));
      const sys = payload.messages[0].content;
      // Few-shot pairs sit between system message and current user turn
      assert.ok(payload.messages.length >= 10, 'must include 4 canonical few-shot pairs (8 messages) + system + user');
      assert.ok(sys.includes('【当前话题关联原作设定】'), `World-Info section missing for: ${check.prompt}`);
      for (const kw of check.expect) {
        assert.ok(sys.includes(kw), `World-Info for "${check.prompt}" must contain "${kw}"`);
      }
    }

    // Neutral prompt with no lore keywords should NOT bloat prompt with unrelated World-Info
    ai.clearHistory('main');
    seenPayloads.length = 0;
    await ai.chat({ petId: 'main', text: '今天天气不错呢', bilingualVoice: false });
    assert.ok(
      !seenPayloads[0].messages[0].content.includes('【当前话题关联原作设定】'),
      'unrelated prompt must not trigger World-Info injection'
    );

    // 3d. whisper() passes validActions & validMemes and blocks forbidden actions like walk_left / idol_cheer
    nextHandler = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        id: 'chatcmpl-whisper-1',
        choices: [{
          index: 0,
          message: {
            role: 'assistant',
            content: '<think>悄悄偷看存折</think>嘿嘿存折又厚了一点♪ [ACTION:peek_passbook] [MEME:coin_sparkle]\n[JA:通帳チェックしちゃおっかな～♪] [STYLE:Playful]'
          },
          finish_reason: 'stop'
        }]
      }));
    };
    const w1 = await ai.whisper({ petId: 'main', bilingualVoice: true });
    assert.equal(w1.text, '嘿嘿存折又厚了一点♪');
    assert.equal(w1.action, 'peek_passbook');
    assert.equal(w1.meme, 'coin_sparkle');
    assert.equal(w1.memeUrl, 'file:///mock/coin_sparkle.png');
    assert.equal(w1.jaText, '通帳チェックしちゃおっかな～♪');
    assert.equal(w1.style, 'Playful');

    nextHandler = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        id: 'chatcmpl-whisper-blocked',
        choices: [{
          index: 0,
          message: { role: 'assistant', content: '走来走去 [ACTION:walk_left] [MEME:not_a_real_meme]' },
          finish_reason: 'stop'
        }]
      }));
    };
    const wBlocked = await ai.whisper({ petId: 'main' });
    assert.equal(wBlocked.action, null, 'blocked action walk_left must be stripped from whisper');
    assert.equal(wBlocked.meme, null, 'unknown meme must be stripped from whisper');

    // 3e. chat-memory.json persists jaText & style across restarts WITHOUT leaking [JA:]/[STYLE:] into next LLM call
    ai.clearHistory('main');
    nextHandler = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        id: 'chatcmpl-mem-1',
        choices: [{
          index: 0,
          message: {
            role: 'assistant',
            content: '<think>思考中</think>太好啦制作人！[ACTION:happy_pat]\n[JA:やったぁ、プロデューサー！] [STYLE:Happy]'
          },
          finish_reason: 'stop'
        }]
      }));
    };
    const reply1 = await ai.chat({ petId: 'main', text: '今天排练大成功！', bilingualVoice: true });
    assert.equal(reply1.text, '太好啦制作人！');
    assert.equal(reply1.jaText, 'やったぁ、プロデューサー！');
    assert.equal(reply1.style, 'Happy');

    // Reload fresh aiService instance from same dataDir -> jaText & style persisted in chat-memory.json
    const aiReloaded = makeService();
    const restoredHist = aiReloaded.getHistory('main');
    assert.equal(restoredHist.length, 2);
    assert.equal(restoredHist[1].text, '太好啦制作人！');
    assert.equal(restoredHist[1].jaText, 'やったぁ、プロデューサー！');
    assert.equal(restoredHist[1].style, 'Happy');

    // Next turn sent to LLM must NOT re-inject raw [JA:] / [STYLE:] / <think> from history
    seenPayloads.length = 0;
    await aiReloaded.chat({ petId: 'main', text: '接着聊聊吧', bilingualVoice: true });
    const historyAssistantMsg = seenPayloads[0].messages.find(
      (m) => m.role === 'assistant' && m.content.includes('太好啦制作人')
    );
    assert.ok(historyAssistantMsg, 'previous assistant turn should be sent in history');
    assert.ok(!historyAssistantMsg.content.includes('[JA:'), 'history sent to LLM must never leak [JA:]');
    assert.ok(!historyAssistantMsg.content.includes('[STYLE:'), 'history sent to LLM must never leak [STYLE:]');
    assert.ok(!historyAssistantMsg.content.includes('<think>'), 'history sent to LLM must never leak <think>');

    // 3f. chatStream SSE live delta stripping (<think> & directive tags held back) + final parsed directives
    aiReloaded.clearHistory('main');
    nextHandler = (_req, res) => {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive'
      });
      const chunks = [
        '<think>先想一下怎么回制作人',
        '</think>制作人',
        '今天也辛苦啦♪',
        '\n[ACTION:happy_pat]',
        ' [JA:プロデューサー、今日もお疲れ様でーす♪]',
        ' [STYLE:Warm]'
      ];
      let idx = 0;
      const sendNext = () => {
        if (idx >= chunks.length) {
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: chunks[idx++] } }] })}\n\n`);
        setTimeout(sendNext, 12);
      };
      sendNext();
    };

    const deltas = [];
    const streamRes = await aiReloaded.chatStream({
      petId: 'main',
      text: '辛苦啦ことね',
      bilingualVoice: true,
      onDelta: (ev) => deltas.push(ev)
    });
    assert.ok(deltas.length >= 2, 'chatStream must emit incremental visible deltas');
    for (const ev of deltas) {
      assert.ok(!ev.fullText.includes('<think>'), `delta leaked <think>: ${ev.fullText}`);
      assert.ok(!ev.fullText.includes('[JA:'), `delta leaked [JA:]: ${ev.fullText}`);
      assert.ok(!ev.fullText.includes('[ACTION:'), `delta leaked [ACTION:]: ${ev.fullText}`);
      assert.ok(!ev.fullText.includes('[STYLE:'), `delta leaked [STYLE:]: ${ev.fullText}`);
    }
    assert.equal(deltas[deltas.length - 1].fullText, '制作人今天也辛苦啦♪');
    assert.equal(streamRes.text, '制作人今天也辛苦啦♪');
    assert.equal(streamRes.action, 'happy_pat');
    assert.equal(streamRes.jaText, 'プロデューサー、今日もお疲れ様でーす♪');
    assert.equal(streamRes.style, 'Warm');

    // 3g. chatStream AbortSignal cancels mid-stream cleanly without corrupting memory
    const histCountBeforeAbort = aiReloaded.getHistory('main').length;
    nextHandler = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '说到一半……' } }] })}\n\n`);
      const hold = setTimeout(() => {
        try {
          res.write('data: [DONE]\n\n');
          res.end();
        } catch { /* ignore */ }
      }, 1500);
      res.on('close', () => clearTimeout(hold));
    };
    const abortCtrl = new AbortController();
    setTimeout(() => abortCtrl.abort(), 45);
    await assert.rejects(
      () => aiReloaded.chatStream({ petId: 'main', text: '会被取消的对话', signal: abortCtrl.signal }),
      (err) => err?.name === 'AbortError' || /abort/i.test(String(err?.message || ''))
    );
    assert.equal(
      aiReloaded.getHistory('main').length,
      histCountBeforeAbort,
      'aborted stream must NOT write partial turn into chat history'
    );

    // 3h. Concurrent chat() + clearHistory() race: cleared history must NOT resurrect stale in-flight turn
    aiReloaded.clearHistory('main');
    nextHandler = (_req, res) => {
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          id: 'chatcmpl-race',
          choices: [{ index: 0, message: { role: 'assistant', content: '迟到的旧回复' }, finish_reason: 'stop' }]
        }));
      }, 120);
    };
    const inflightPromise = aiReloaded.chat({ petId: 'main', text: '马上会被清空的消息' });
    await sleep(30);
    aiReloaded.clearHistory('main');
    const raceReply = await inflightPromise;
    assert.equal(raceReply.text, '迟到的旧回复');
    assert.equal(aiReloaded.getHistory('main').length, 0, 'in-flight reply must NOT resurrect cleared history');
    const diskMem = JSON.parse(readFileSync(join(dataDir, 'chat-memory.json'), 'utf8'));
    assert.deepEqual(diskMem.main || [], [], 'chat-memory.json must remain empty after clearHistory race');
  } finally {
    await closeServer(mockServer);
    rmSync(dataDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 4. Companion Services Coordination (QuietMode, Voice, Notify) & Slim 3-Tab Settings Guard
// ---------------------------------------------------------------------------
test('Polish v2 #4: QuietMode env/3-tier/persist, Voice abort isolation & Edge routing, Notify dedup & slim 3-tab settings.html', async () => {
  // 4a. QuietMode: evaluateEnvironmentSample, 3-tier presenceMode, quiet-deferred.json persistence & QUIET_REPORT_VOICE_JA
  assert.equal(evaluateEnvironmentSample({ quns: 3, processName: 'game.exe' }).shouldQuiet, true);
  // Win11 Focus Assist / Do Not Disturb (quns=6) is opt-in so fresh desktops don't silently mute Kotone
  assert.equal(evaluateEnvironmentSample({ quns: 6, processName: 'notepad.exe' }).shouldQuiet, false);
  assert.equal(evaluateEnvironmentSample({ quns: 6, processName: 'notepad.exe' }, { respectWindowsQuietTime: true }).shouldQuiet, true);
  assert.equal(evaluateEnvironmentSample({ fullscreen: true, processName: 'vlc.exe' }).shouldQuiet, true);
  assert.equal(evaluateEnvironmentSample({ fullscreen: true, maximizedWindow: true, processName: 'chrome.exe' }).shouldQuiet, false);
  assert.equal(evaluateEnvironmentSample({ processName: 'TencentMeeting.exe' }).shouldQuiet, true);
  assert.equal(evaluateEnvironmentSample({ processName: 'Zoom' }).shouldQuiet, true);
  assert.equal(evaluateEnvironmentSample({ fullscreen: true, processName: 'explorer.exe' }).shouldQuiet, false);
  assert.equal(evaluateEnvironmentSample({ fullscreen: true, pid: process.pid, processName: 'node' }).shouldQuiet, false);

  const quietDir = mkdtempSync(join(tmpdir(), 'ktn-v2-quiet-'));
  const vpQuietCache = mkdtempSync(join(tmpdir(), 'ktn-v2-quiet-vp-'));
  const vpQuiet = createVoiceService({ cacheDir: vpQuietCache, bundledVoiceDir: VOICE_PACK_DIR });
  let qm1 = null;
  let qm2 = null;
  try {
    qm1 = createQuietMode({ dataDir: quietDir, autoRecoverDelayMs: 0 });
    assert.equal(qm1.getPresenceMode(), 'active');
    qm1.setPresenceMode('focus');
    assert.equal(qm1.getPresenceMode(), 'focus');
    assert.equal(qm1.isFocusMode(), true);
    assert.equal(qm1.isQuiet(), false);

    qm1.setPresenceMode('quiet');
    assert.equal(qm1.getPresenceMode(), 'quiet');
    assert.equal(qm1.isQuiet(), true);
    assert.equal(qm1.defer({ key: 'todo:1', category: 'todo', title: '排练提醒', text: '18点排练' }), true);
    assert.equal(existsSync(join(quietDir, 'quiet-deferred.json')), true, 'quiet-deferred.json must be persisted');
    qm1.dispose();
    qm1 = null;

    // Reload quiet-mode -> deferred items restored from quiet-deferred.json
    qm2 = createQuietMode({ dataDir: quietDir, autoRecoverDelayMs: 0 });
    assert.equal(qm2.getDeferred().length, 1);
    const report = qm2.takeReport({ language: 'zh' });
    assert.ok(report, 'takeReport must return pending deferred summary after exit');
    assert.equal(report.count, 1);
    assert.equal(report.voiceText, QUIET_REPORT_VOICE_JA);
    assert.equal(
      vpQuiet.hasBundledVoice(QUIET_REPORT_VOICE_JA, { model: 'fktn', style: report.style }),
      true,
      'QUIET_REPORT_VOICE_JA must hit bundled offline voice-pack'
    );
    assert.equal(qm2.ackReport(report.reportId), true);
    assert.equal(qm2.getDeferred().length, 0);
    assert.equal(qm2.takeReport({ language: 'zh' }), null);
  } finally {
    qm1?.dispose();
    qm2?.dispose();
    vpQuiet.dispose();
    rmSync(quietDir, { recursive: true, force: true });
    rmSync(vpQuietCache, { recursive: true, force: true });
  }

  // 4d. VoiceService: precache abort MUST NOT poison interactive high-priority caller awaiting same cache key + Edge routing
  assert.equal(
    resolveEdgeVoiceName('プロデューサー、お疲れ様でーす', {
      voiceName: 'zh-CN-XiaoyiNeural',
      jaVoiceName: 'ja-JP-NanamiNeural',
      zhVoiceName: 'zh-CN-XiaoyiNeural'
    }),
    'ja-JP-NanamiNeural',
    'Japanese kana text must route to jaVoiceName even when voiceName is zh'
  );
  assert.equal(
    resolveEdgeVoiceName('制作人今天辛苦啦', {
      voiceName: 'ja-JP-NanamiNeural',
      jaVoiceName: 'ja-JP-NanamiNeural',
      zhVoiceName: 'zh-CN-XiaoyiNeural'
    }),
    'zh-CN-XiaoyiNeural',
    'Chinese text must route to zhVoiceName even when voiceName is ja'
  );
  assert.equal(
    resolveEdgeVoiceName('制作人今天辛苦啦', {
      voiceName: 'ja-JP-MayuNeural',
      jaVoiceName: 'ja-JP-NanamiNeural',
      zhVoiceName: 'zh-CN-XiaoyiNeural',
      explicitVoice: true
    }),
    'ja-JP-MayuNeural',
    'explicitVoice: true must honor caller-pinned voiceName'
  );

  let irodoriHits = 0;
  const irodoriServer = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/voice' && req.method === 'POST') {
      irodoriHits += 1;
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'audio/wav' });
        res.end(makeMinimalWav(96, 0x55));
      }, 140);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const { baseUrl: irodoriUrl } = await listenServer(irodoriServer);
  const voiceCacheDir = mkdtempSync(join(tmpdir(), 'ktn-v2-voice-iso-'));
  const voiceSvc = createVoiceService({ cacheDir: voiceCacheDir });
  try {
    const vCfg = {
      provider: 'irodori',
      irodoriUrl,
      irodoriModel: 'fktn',
      irodoriStyle: 'Happy',
      irodoriFallbackToEdge: false
    };
    const sharedText = '排他共有キューのテスト台詞でーす';
    const preAc = new AbortController();
    const pPrecache = voiceSvc.synthesize(sharedText, vCfg, {
      style: 'Happy',
      priority: 'precache',
      signal: preAc.signal
    });
    await sleep(20);
    const pInteractive = voiceSvc.synthesize(sharedText, vCfg, {
      style: 'Happy',
      priority: 'high'
    });
    await sleep(15);
    preAc.abort();

    const [preRes, highRes] = await Promise.all([pPrecache, pInteractive]);
    assert.equal(preRes, null, 'aborted precache caller resolves null cleanly');
    assert.ok(highRes && highRes.buffer && highRes.buffer.length > 44, 'high-priority caller must still receive full WAV');
    assert.equal(irodoriHits, 1, 'shared in-flight job must not duplicate GPU inference');
  } finally {
    voiceSvc.dispose();
    await closeServer(irodoriServer);
    rmSync(voiceCacheDir, { recursive: true, force: true });
  }

  // 4e. NotifyService: isPetVisible anti-double-interruption + urgent/force override + onClick meta forwarding
  const createdNotifs = [];
  class FakeNotification {
    static isSupported() { return true; }
    constructor(opts) {
      this.opts = opts;
      this.handlers = new Map();
      this.shown = false;
      createdNotifs.push(this);
    }
    on(evt, fn) { this.handlers.set(evt, fn); }
    once(evt, fn) { this.handlers.set(evt, fn); }
    show() { this.shown = true; }
    triggerClick() { this.handlers.get('click')?.(); }
  }

  let petVisible = true;
  const clickedMeta = [];
  const notifySvc = createNotifyService({
    getConfig: () => ({ notificationsEnabled: true, notifyWhenFocused: false }),
    isHostFocused: () => false,
    isPetVisible: () => petVisible,
    onClick: (meta) => clickedMeta.push(meta),
    NotificationCtor: FakeNotification
  });

  // Visible pet -> suppress normal non-urgent toast
  assert.equal(notifySvc.notify({ title: '普通提醒', body: '气泡已展示' }), false);
  assert.equal(createdNotifs.length, 0, 'must suppress duplicate OS toast when pet is visible');

  // Visible pet + urgent -> still fires!
  assert.equal(
    notifySvc.notify({ title: '紧急提醒', body: '重要提示', urgent: true, category: 'notice', petId: 'main' }),
    true
  );
  assert.equal(createdNotifs.length, 1);
  createdNotifs[0].triggerClick();
  assert.deepEqual(clickedMeta[0], { category: 'notice', petId: 'main' });

  // Hidden pet -> normal toast fires
  petVisible = false;
  assert.equal(notifySvc.notify({ title: '隐藏提醒', body: '宠物在托盘' }), true);
  assert.equal(createdNotifs.length, 2);

  // 4d. Slim 3-tab settings.html guard (overview / ai / voice only; zero weather/balance/todo/skin/toy/multi-pet/HTTP bloat)
  const settingsHtml = readFileSync(join(PROJECT_ROOT, 'src', 'renderer', 'settings.html'), 'utf8');
  const tabMatches = [...settingsHtml.matchAll(/<button[^>]*\bdata-tab="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(tabMatches, ['overview', 'ai', 'voice'], 'settings.html must expose exactly 3 slim companion tabs');
  const panelMatches = [...settingsHtml.matchAll(/<section[^>]*\bid="tab-([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(panelMatches, ['overview', 'ai', 'voice'], 'settings.html must expose exactly 3 slim panels');
  for (const retiredToken of ['天气', '余额', '待办', '换装', '玩具', '多开', 'httpPort', 'balance', 'weather', 'todo', 'pet-list', 'add-pet']) {
    assert.ok(
      !settingsHtml.includes(retiredToken),
      `slim settings.html must not contain retired feature token: ${retiredToken}`
    );
  }
});

// ---------------------------------------------------------------------------
// 5. Liveliness State Machine, Upward Stretch Squash & Seasonal/Action Easter Eggs
// ---------------------------------------------------------------------------
test('Polish v2 #5: walk_left clear, impulseSquash(-2.4) stretch, drag/impact/shy_blush/sleep-tap & welcome/action micro-theatre', async () => {
  // 5a. walk_left clip end clears oneShot.action === 'walk'
  let now = 50_000;
  const sm = createStateMachine({ skin: CASUAL_SKIN, clock: () => now, random: () => 0.1 });
  sm.setOneShot('walk', 8000, { force: true });
  assert.equal(sm.resolve({ walking: false, hasIdleVideo: true }).action, 'walk');
  assert.equal(sm.onClipEnded('walk_left'), true, 'onClipEnded("walk_left") must clear walk oneShot');
  assert.equal(sm.resolve({ walking: false, hasIdleVideo: true }).action, 'idle');

  // 5b. impulseSquash(-2.4) stretches upward (scaleY > 1, scaleX < 1)
  const phys = createPlushPhysics({
    x: 300,
    y: 400,
    size: 200,
    workArea: { x: 0, y: 0, width: 1000, height: 700 }
  });
  phys.impulseSquash(-2.4);
  const stretched = phys.step(0.032);
  assert.ok(stretched.scaleY > 1.0, `impulseSquash(-2.4) must produce upward stretch scaleY > 1, got ${stretched.scaleY}`);
  assert.ok(stretched.scaleX < 1.0, `volume-preserving upward stretch must slim scaleX < 1, got ${stretched.scaleX}`);

  // 5c. onDragSustained triggers 'dangle' after threshold and respects cooldown
  sm.onDragStart();
  now += 1000;
  assert.equal(sm.onDragSustained().triggered, false, 'brief drag under threshold stays quiet');
  now += 2000; // total 3000ms >= 2500ms
  const sustained = sm.onDragSustained();
  assert.deepEqual(sustained, { triggered: true, quoteKind: 'dangle' });
  now += 2000;
  assert.equal(sm.onDragSustained().triggered, false, 'cooldown prevents spamming dangle quote');
  sm.onDragEnd({ thrown: false, dangleRemainingMs: 0 });

  // 5d. onImpact triggers bounce_dizzy + 'dizzy' quoteKind
  const impactRes = sm.onImpact(1500, ['bounce_dizzy'], true, 1200);
  assert.deepEqual(impactRes, { action: 'bounce_dizzy', quoteKind: 'dizzy' });
  assert.equal(sm.resolve({ hasIdleVideo: true }).action, 'bounce_dizzy');
  sm.onClipEnded('bounce_dizzy');

  // 5e. 3 consecutive gentle head pats (spaced >= 900ms, <= 18s) trigger shy_blush meltdown
  now += 2000;
  const pat1 = sm.onTap(CASUAL_SKIN.pools.clicks, { zone: 'head' });
  assert.equal(pat1.kind, 'pat');
  assert.equal(pat1.streak, 1);
  now += 1500;
  const pat2 = sm.onTap(CASUAL_SKIN.pools.clicks, { zone: 'head' });
  assert.equal(pat2.kind, 'pat');
  assert.equal(pat2.streak, 2);
  now += 1500;
  const pat3 = sm.onTap(CASUAL_SKIN.pools.clicks, { zone: 'head' });
  assert.equal(pat3.kind, 'shy_blush');
  assert.equal(pat3.action, 'shy_blush');
  assert.equal(pat3.quoteKind, 'shy_blush');
  assert.equal(pat3.streak, 3);
  sm.onClipEnded('shy_blush');

  // 5f. Deep sleep: single tap -> sleep_stir (stays asleep); double tap <= 650ms -> sleep_wake
  sm.startSleep();
  sm.onClipEnded('sleep_start');
  assert.equal(sm.resolve().action, 'sleep_loop');
  const firstTap = sm.onTap(CASUAL_SKIN.pools.clicks);
  assert.equal(firstTap.kind, 'sleep_stir');
  assert.equal(firstTap.action, 'sleep_loop');
  assert.equal(firstTap.quoteKind, 'sleep_mumble');
  assert.equal(sm.isSleeping(), true);

  now += 300; // within 650ms double-tap window
  const secondTap = sm.onTap(CASUAL_SKIN.pools.clicks);
  assert.equal(secondTap.kind, 'sleep_wake');
  assert.equal(secondTap.action, 'sleep_wake');
  assert.equal(secondTap.quoteKind, 'wake');
  assert.equal(sm.resolve().action, 'sleep_wake');

  // 5g. pickWelcomeQuote: 5 time periods + 04-29 Kotone birthday + user birthday + 17:30-18:30 supermarket sale
  const periodSamples = [
    { hour: 2, expected: 'late_night' },
    { hour: 7, expected: 'morning' },
    { hour: 13, expected: 'day' },
    { hour: 19, expected: 'evening' },
    { hour: 22, expected: 'night' }
  ];
  for (const s of periodSamples) {
    const d = new Date(2026, 6, 10, s.hour, 10, 0);
    assert.equal(getTimePeriod(d), s.expected);
    const w = pickWelcomeQuote({ date: d, language: 'zh', random: () => 0.99 });
    assert.equal(w.period, s.expected);
    assert.equal(w.special, null);
    assert.ok(w.text && hasJapaneseKana(w.voiceText));
    assert.ok(WELCOME_BY_PERIOD[s.expected].some((e) => e.ja === w.voiceText));
  }

  // 04-29 Kotone birthday
  const ktnBd = pickWelcomeQuote({ date: new Date(2026, 3, 29, 10, 0, 0), language: 'zh' });
  assert.equal(ktnBd.special, 'kotone_birthday');
  assert.ok(BIRTHDAY_QUOTES.kotone.some((e) => e.ja === ktnBd.voiceText));

  // User birthday (supports multiple MM-DD formats)
  assert.equal(normalizeBirthdayMmDd('11月5日'), '11-05');
  assert.equal(normalizeBirthdayMmDd('11/05'), '11-05');
  const userBd = pickWelcomeQuote({ date: new Date(2026, 10, 5, 14, 0, 0), userBirthday: '11-05', language: 'zh' });
  assert.equal(userBd.special, 'user_birthday');
  assert.ok(BIRTHDAY_QUOTES.user.some((e) => e.ja === userBd.voiceText));

  // 17:30-18:30 supermarket sale window
  const saleTime = new Date(2026, 6, 10, 18, 0, 0);
  assert.equal(isEveningSaleWindow(saleTime), true);
  assert.equal(isEveningSaleWindow(new Date(2026, 6, 10, 19, 15, 0)), false);
  const saleWelcome = pickWelcomeQuote({ date: saleTime, language: 'zh', random: () => 0.1 });
  assert.equal(saleWelcome.special, 'evening_sale');
  assert.ok(saleWelcome.text.includes('特卖') || saleWelcome.voiceText.includes('特売'));

  // Local whisper offline helper never crashes & stays valid
  const awakeWhisper = pickLocalWhisper('zh', { sleeping: false, date: new Date(2026, 6, 10, 14, 0, 0), random: () => 0.99 });
  assert.ok(awakeWhisper?.text && hasJapaneseKana(awakeWhisper.voiceText));
  const sleepWhisper = pickLocalWhisper('zh', { sleeping: true });
  assert.ok(KOTONE_QUOTE_PAIRS.sleep_mumble.some((e) => e.ja === sleepWhisper.voiceText));

  // 5h. pickActionMicroQuote covers all 10 daily WebM actions + valid styles + 100% bundled hit
  const tenDailyActions = [
    'idol_wink_kiss',
    'wave_glowstick',
    'peek_passbook',
    'fix_hairpin',
    'big_stretch',
    'music_groove',
    'eat_pudding',
    'eat_onigiri',
    'caught_snacking',
    'wrap_gift'
  ];
  const validStyles = new Set(IRODORI_STYLES);
  const microCache = mkdtempSync(join(tmpdir(), 'ktn-v2-micro-'));
  const microVp = createVoiceService({ cacheDir: microCache, bundledVoiceDir: VOICE_PACK_DIR });
  try {
    assert.deepEqual(Object.keys(ACTION_MICRO_QUOTES).sort(), [...tenDailyActions].sort());
    for (const act of tenDailyActions) {
      const q = pickActionMicroQuote(act, 'zh');
      assert.ok(q, `missing micro-theatre quote for ${act}`);
      assert.equal(q.actionId, act);
      assert.ok(q.text && q.text.length >= 6);
      assert.ok(hasJapaneseKana(q.voiceText), `micro quote for ${act} must include JP voiceText`);
      assert.ok(validStyles.has(q.style), `micro quote style for ${act} must be valid Irodori style`);
      assert.equal(
        microVp.hasBundledVoice(q.voiceText, { model: 'fktn', style: q.style }),
        true,
        `micro quote for ${act} must hit bundled voice-pack`
      );
    }
  } finally {
    microVp.dispose();
    rmSync(microCache, { recursive: true, force: true });
  }
});
