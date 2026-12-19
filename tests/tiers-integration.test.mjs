import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { DEFAULT_CONFIG } from '../src/core/constants.mjs';
import { buildPetMenuTemplate } from '../src/core/menu-builder.mjs';
import {
  KOTONE_QUOTE_PAIRS,
  KOTONE_QUOTES,
  STATIC_SYSTEM_VOICES,
  createQuotePicker,
  getPrecacheQuoteEntries,
  pickQuote,
  pickQuotePair
} from '../src/core/quotes.mjs';
import { createConfigStore } from '../src/main/config-store.mjs';
import { createAiService, parseReplyDirectives } from '../src/main/services/ai-service.mjs';
import { createIrodoriManager } from '../src/main/services/irodori-manager.mjs';
import { MAX_DEFERRED_ITEMS, createQuietMode } from '../src/main/services/quiet-mode.mjs';
import {
  IRODORI_STYLES,
  cleanTextForTts,
  createVoiceService,
  hasJapaneseKana,
  isValidWavBuffer,
  mapMoodToIrodoriStyle
} from '../src/main/services/voice-service.mjs';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const PROJECT_ROOT = resolve(__dirname, '..');

function makeMinimalWav(payloadByteLen = 64, tagByte = 0x33) {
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

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function findAvailablePython() {
  const candidates = [
    resolve(PROJECT_ROOT, '..', 'Gakumas', 'Irodori-TTS', '.venv', 'Scripts', 'python.exe'),
    'D:\\Data\\miniforge3\\python.exe',
    'python',
    'python3'
  ];
  for (const cand of candidates) {
    if (cand.includes('\\') || cand.includes('/')) {
      if (existsSync(cand)) return cand;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// 1. Bilingual quotes & 10 Chinese daily action styles
// ---------------------------------------------------------------------------
test('Tier S #1: bilingual companion quote pairs, deduplicated 100 precache entries & 10 Chinese daily action styles', () => {
  const validStyles = new Set(IRODORI_STYLES);
  const expectedCategories = [
    'welcome', 'pat', 'shy_blush', 'idle_wave', 'pout', 'coin', 'dangle', 'dizzy',
    'sleep', 'sleep_mumble', 'sleep_refuse', 'wake', 'edge_peek', 'local_whisper', 'quiet_report'
  ];

  for (const cat of expectedCategories) {
    const pairs = KOTONE_QUOTE_PAIRS[cat];
    assert.ok(Array.isArray(pairs) && pairs.length > 0, `category ${cat} must have paired entries`);
    assert.equal(KOTONE_QUOTES[cat].zh.length, pairs.length);
    assert.equal(KOTONE_QUOTES[cat].ja.length, pairs.length);

    const pZh = pickQuotePair(cat, 'zh');
    assert.ok(pZh, `pickQuotePair(${cat}, 'zh') should return a pair`);
    assert.equal(pZh.text, pairs[pZh.idx].zh, `zh text must match exact index for ${cat}`);
    assert.equal(pZh.voiceText, pairs[pZh.idx].ja, `voiceText must match exact paired ja for ${cat}`);
    assert.equal(pZh.style, pairs[pZh.idx].style);
    assert.ok(validStyles.has(pZh.style), `style ${pZh.style} must be a valid Irodori style`);
    assert.ok(hasJapaneseKana(pZh.voiceText), `voiceText for ${cat} must contain Japanese kana`);

    const pJa = pickQuotePair(cat, 'ja');
    assert.equal(pJa.text, pJa.voiceText);
    assert.equal(typeof pickQuote(cat, 'zh'), 'string');
  }

  // Shuffled bag picker avoids immediate repeat across bag boundary
  const picker = createQuotePicker({ minIntervalMs: 0 });
  let prevIdx = -1;
  for (let i = 0; i < 16; i++) {
    const res = picker.pickPair('pat', 'zh', { force: true });
    assert.notEqual(res.idx, prevIdx, 'shuffled bag must avoid consecutive A-A repetition');
    prevIdx = res.idx;
  }

  // Static system voice retained for quiet_report
  assert.deepEqual(Object.keys(STATIC_SYSTEM_VOICES), ['quiet_report']);
  assert.ok(hasJapaneseKana(STATIC_SYSTEM_VOICES.quiet_report.ja));
  assert.ok(validStyles.has(STATIC_SYSTEM_VOICES.quiet_report.style));

  // Precache entries deduplicated and valid (100 pure companion lines incl. 32 PC-context whispers)
  const precacheEntries = getPrecacheQuoteEntries();
  assert.equal(precacheEntries.length, 100, 'precache entries should expose 100 pure companion quotes');
  const seenKeys = new Set();
  for (const item of precacheEntries) {
    assert.ok(item.text && hasJapaneseKana(item.text));
    assert.ok(validStyles.has(item.style));
    const key = `${item.style}|${item.text}`;
    assert.ok(!seenKeys.has(key), `duplicate precache key detected: ${key}`);
    seenKeys.add(key);
  }
  assert.equal(precacheEntries[0].tag, 'welcome', 'welcome quotes should be precached first');

  // All 10 Kotone daily actions map to non-Neutral dedicated styles
  const tenDailyActions = [
    ['idol_wink_kiss', 'Happy'],
    ['wave_glowstick', 'Excited'],
    ['peek_passbook', 'Playful'],
    ['fix_hairpin', 'Shy'],
    ['big_stretch', 'Warm'],
    ['music_groove', 'Happy'],
    ['eat_pudding', 'Happy'],
    ['eat_onigiri', 'Warm'],
    ['caught_snacking', 'Surprised'],
    ['wrap_gift', 'Warm']
  ];
  for (const [actionName, expectedStyle] of tenDailyActions) {
    const mapped = mapMoodToIrodoriStyle(actionName);
    assert.notEqual(mapped, 'Neutral', `${actionName} must not fall back to Neutral`);
    assert.equal(mapped, expectedStyle, `${actionName} should map to ${expectedStyle}`);
  }
});

// ---------------------------------------------------------------------------
// 2. Irodori priority queue + expiry + WAV validation + precache + AbortSignal
// ---------------------------------------------------------------------------
test('Tier S #2: cleanTextForTts, hasJapaneseKana, WAV validation, priority queue, expiry & abortable precache', async () => {
  // cleanTextForTts & hasJapaneseKana
  assert.equal(hasJapaneseKana('纯中文句子测试'), false);
  assert.equal(hasJapaneseKana('Hello World 123'), false);
  assert.equal(hasJapaneseKana('プロデューサー最高っす'), true);
  assert.equal(hasJapaneseKana('カタカナ'), true);

  const cleanedJa = cleanTextForTts(
    '## **最高**っす！\n```js\nconsole.log("hi");\n```\n見てね https://example.com/demo ♪ [STYLE:Happy] [JA:test]',
    { language: 'ja' }
  );
  assert.ok(cleanedJa.includes('コードは省略でーす'), `expected JA code placeholder, got: ${cleanedJa}`);
  assert.ok(!cleanedJa.includes('コードは省略っす'), 'JA code placeholder must not use OOC っす');
  assert.ok(!cleanedJa.includes('https://'), 'URL must be stripped');
  assert.ok(!cleanedJa.includes('**') && !cleanedJa.includes('##'), 'Markdown must be stripped');
  assert.ok(!cleanedJa.includes('[STYLE:') && !cleanedJa.includes('[JA:'), 'directives must be stripped');

  const cleanedZh = cleanTextForTts('看这段代码：\n```py\nx = 1\n```\n详情 [文档](https://a.b/c) **加粗**', { language: 'zh' });
  assert.ok(cleanedZh.includes('代码略'), `expected ZH code placeholder, got: ${cleanedZh}`);
  assert.ok(cleanedZh.includes('文档') && !cleanedZh.includes('https://'));

  // WAV validation helper
  assert.equal(isValidWavBuffer(makeMinimalWav(64)), true);
  assert.equal(isValidWavBuffer(Buffer.alloc(44)), false);
  assert.equal(isValidWavBuffer(Buffer.from('NOT_A_WAV_HEADER_DATA_LONG_ENOUGH_BUFFER_1234567890')), false);

  // Local mock Irodori HTTP server
  const requests = [];
  let mode = 'ok';
  const delayByText = new Map();
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', models: ['fktn'], device: 'cuda' }));
      return;
    }
    if (u.pathname === '/voice' && req.method === 'POST') {
      const text = u.searchParams.get('text') || '';
      const style = u.searchParams.get('style') || 'Neutral';
      requests.push({ text, style, at: Date.now() });

      const waitMs = delayByText.get(text) || 0;
      setTimeout(() => {
        if (mode === 'corrupt') {
          res.writeHead(200, { 'Content-Type': 'audio/wav' });
          res.end(Buffer.from('CORRUPT_WAV_BYTES'));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'audio/wav' });
        res.end(makeMinimalWav(80, text.length & 0xff));
      }, waitMs);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const { baseUrl } = await listenServer(server);
  const cacheDir = mkdtempSync(join(tmpdir(), 'ktn-tiers-voice-'));
  try {
    const voiceService = createVoiceService({ cacheDir });
    const voiceCfg = { provider: 'irodori', irodoriUrl: baseUrl, irodoriModel: 'fktn', irodoriStyle: 'Neutral' };

    // 2a. Corrupt/truncated WAV is rejected and NEVER cached to disk
    mode = 'corrupt';
    await assert.rejects(
      () => voiceService.synthesize('テスト音声っす', voiceCfg, { style: 'Happy', priority: 'high' }),
      /invalid WAV/i
    );
    const cacheFilesAfterCorrupt = readdirSync(cacheDir).filter((f) => f.endsWith('.audio'));
    assert.equal(cacheFilesAfterCorrupt.length, 0, 'corrupt WAV must never be written to cache');

    // 2b. Priority queue: high jumps ahead of normal and precache
    mode = 'ok';
    requests.length = 0;
    delayByText.set('スロット0', 220);
    delayByText.set('プレキャッシュ1', 30);
    delayByText.set('ノーマル1', 30);
    delayByText.set('ハイ優先1', 30);

    const p0 = voiceService.synthesize('スロット0', voiceCfg, { priority: 'normal' });
    await sleep(25); // ensure p0 is actively running in slot 0
    const pPrecache = voiceService.synthesize('プレキャッシュ1', voiceCfg, { priority: 'precache', maxQueueWaitMs: 5000 });
    const pNormal = voiceService.synthesize('ノーマル1', voiceCfg, { priority: 'normal', maxQueueWaitMs: 5000 });
    const pHigh = voiceService.synthesize('ハイ優先1', voiceCfg, { priority: 'high', maxQueueWaitMs: 5000 });

    const [r0, rHigh, rNormal, rPre] = await Promise.all([p0, pHigh, pNormal, pPrecache]);
    assert.ok(r0?.audioDataUrl && rHigh?.audioDataUrl && rNormal?.audioDataUrl && rPre?.audioDataUrl);
    assert.deepEqual(
      requests.map((r) => r.text),
      ['スロット0', 'ハイ優先1', 'ノーマル1', 'プレキャッシュ1'],
      'queue must serve high > normal > precache'
    );

    // 2c. maxQueueWaitMs expiry drops stale queued request cleanly with null (zero wasted GPU call)
    requests.length = 0;
    delayByText.set('ブロッカー', 260);
    const pBlock = voiceService.synthesize('ブロッカー', voiceCfg, { priority: 'normal' });
    await sleep(20);
    const pExpired = voiceService.synthesize('期限切れテキスト', voiceCfg, { priority: 'normal', maxQueueWaitMs: 60 });
    const expiredRes = await pExpired;
    assert.equal(expiredRes, null, 'expired queued request must return null');
    await pBlock;
    assert.ok(
      !requests.some((r) => r.text === '期限切れテキスト'),
      'expired request must never hit mock Irodori server'
    );

    // 2d. precacheQuotes hits cache on repeat and supports AbortSignal
    requests.length = 0;
    delayByText.clear();
    const entries = [
      { text: 'プリキャッシュ一回目っす！', style: 'Happy', tag: 'welcome' },
      { text: 'プリキャッシュ二回目っす！', style: 'Excited', tag: 'coin' }
    ];
    const firstStats = await voiceService.precacheQuotes(entries, voiceCfg, { yieldMs: 5 });
    assert.deepEqual(firstStats, { total: 2, cached: 0, synthesized: 2, failed: 0 });
    assert.equal(requests.length, 2);

    const secondStats = await voiceService.precacheQuotes(entries, voiceCfg, { yieldMs: 5 });
    assert.deepEqual(secondStats, { total: 2, cached: 2, synthesized: 0, failed: 0 });
    assert.equal(requests.length, 2, 'cached entries must make 0 additional HTTP requests');

    // AbortSignal cancels remaining precache entries immediately
    const abortEntries = [
      { text: '中止テスト1っす', style: 'Warm', tag: 't1' },
      { text: '中止テスト2っす', style: 'Warm', tag: 't2' },
      { text: '中止テスト3っす', style: 'Warm', tag: 't3' }
    ];
    delayByText.set('中止テスト1っす', 120);
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 40);
    const abortStats = await voiceService.precacheQuotes(abortEntries, voiceCfg, { signal: ac.signal, yieldMs: 5 });
    assert.ok(abortStats.synthesized < 3, 'aborted precache must stop before completing all entries');
    assert.ok(!requests.some((r) => r.text === '中止テスト3っす'), 'later entries must not run after abort');
  } finally {
    await closeServer(server);
    rmSync(cacheDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. AI bilingual [JA:...] / [STYLE:...] parsing & zero leakage to memory
// ---------------------------------------------------------------------------
test('Tier S #3: AI bilingual [JA:...]/[STYLE:...] parsing, colon variants & zero leakage in chat-memory.json', async () => {
  // Pure parser checks (both ASCII ':' and fullwidth '：', case-insensitive style normalization)
  const parsedAscii = parseReplyDirectives(
    '太棒啦制作人！[ACTION:idol_cheer]\n[JA:やったぁプロデューサー！] [STYLE:excited]',
    { validActions: ['idol_cheer'] }
  );
  assert.equal(parsedAscii.text, '太棒啦制作人！');
  assert.equal(parsedAscii.action, 'idol_cheer');
  assert.equal(parsedAscii.jaText, 'やったぁプロデューサー！');
  assert.equal(parsedAscii.style, 'Excited');

  const parsedFullwidth = parseReplyDirectives(
    '哼，才不是特意等你的呢！[JA：べ、別に待ってたわけじゃないっすよ！][STYLE：shy]'
  );
  assert.equal(parsedFullwidth.text, '哼，才不是特意等你的呢！');
  assert.equal(parsedFullwidth.jaText, 'べ、別に待ってたわけじゃないっすよ！');
  assert.equal(parsedFullwidth.style, 'Shy');

  const parsedInvalidStyle = parseReplyDirectives('哈哈[JA:ははっ][STYLE:NotAValidStyle]');
  assert.equal(parsedInvalidStyle.text, '哈哈');
  assert.equal(parsedInvalidStyle.jaText, 'ははっ');
  assert.equal(parsedInvalidStyle.style, null);

  // Local mock OpenAI server integration
  const seenPayloads = [];
  let replyQueue = [
    '制作人今天超厉害的嘛～♪\n[JA：プロデューサー、今日も最高っすよぉ～♪] [STYLE：excited]',
    '唔嗯……稍微休息一下也好啦。\n[JA:ちょっと休憩しよっか♪] [STYLE:warm]'
  ];
  const openaiServer = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const json = JSON.parse(body || '{}');
      seenPayloads.push(json);
      const content = replyQueue.shift() || '好的！';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        id: 'chatcmpl-tiers',
        object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }]
      }));
    });
  });

  const { baseUrl } = await listenServer(openaiServer);
  const dataDir = mkdtempSync(join(tmpdir(), 'ktn-tiers-ai-'));
  try {
    const aiService = createAiService({
      dataDir,
      getConfig: () => ({
        language: 'zh',
        pets: [{ id: 'main', name: '藤田ことね' }],
        ai: {
          enabled: true,
          baseUrl,
          apiKey: 'sk-test-key',
          chatModel: 'deepseek-chat',
          whisperModel: '',
          chatMemoryRounds: 6,
          chatImageEnabled: false,
          chatAnimationEnabled: false,
          whisperImageEnabled: false
        }
      })
    });

    const chatRes = await aiService.chat({
      petId: 'main',
      text: '今天排练好累呀',
      context: { bilingualVoice: true }
    });
    assert.equal(chatRes.text, '制作人今天超厉害的嘛～♪');
    assert.equal(chatRes.jaText, 'プロデューサー、今日も最高っすよぉ～♪');
    assert.equal(chatRes.style, 'Excited');
    assert.equal(chatRes.reply.jaText, 'プロデューサー、今日も最高っすよぉ～♪');
    assert.equal(chatRes.reply.style, 'Excited');
    assert.ok(!chatRes.text.includes('[JA') && !chatRes.text.includes('[STYLE'));

    // Verify outgoing user prompt had bilingual directive hint, while persisted memory does NOT
    const sentUserMsg = seenPayloads[0].messages.at(-1).content;
    assert.ok(sentUserMsg.includes('[JA:') && sentUserMsg.includes('[STYLE:'), 'outgoing prompt should request bilingual tags');

    const memoryFile = join(dataDir, 'chat-memory.json');
    assert.ok(existsSync(memoryFile), 'chat-memory.json must be written');
    const rawMemory = readFileSync(memoryFile, 'utf8');
    assert.ok(!rawMemory.includes('[JA:') && !rawMemory.includes('[JA：'), 'chat-memory.json must never leak [JA:]');
    assert.ok(!rawMemory.includes('[STYLE:') && !rawMemory.includes('[STYLE：'), 'chat-memory.json must never leak [STYLE:]');
    assert.ok(!rawMemory.includes('语音轨标记'), 'chat-memory.json must never leak bilingual prompt directive');

    // Whisper bilingual support
    const whisperRes = await aiService.whisper({ petId: 'main', context: { bilingualVoice: true } });
    assert.equal(whisperRes.text, '唔嗯……稍微休息一下也好啦。');
    assert.equal(whisperRes.jaText, 'ちょっと休憩しよっか♪');
    assert.equal(whisperRes.style, 'Warm');
  } finally {
    await closeServer(openaiServer);
    rmSync(dataDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 4. Irodori manager onReady callback + REAL Windows Python parent-guard subprocess test
// ---------------------------------------------------------------------------
test('Tier S #4: irodori-manager onReady fires once + real Windows Python parent-guard prevents orphan GPU process', async () => {
  // 4a. onReady fires exactly once for external-running server
  const healthServer = http.createServer((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', models: ['fktn'], device: 'cuda' }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const { baseUrl: extUrl } = await listenServer(healthServer);
  try {
    let readyCount = 0;
    let readyStatus = null;
    const mgr = createIrodoriManager({
      baseDir: PROJECT_ROOT,
      logger: { info() {}, warn() {} },
      onReady: (st) => {
        readyCount += 1;
        readyStatus = st;
      },
      probeTimeoutMs: 500
    });
    const st1 = await mgr.ensureStarted({ irodoriUrl: extUrl });
    assert.equal(st1.state, 'external-running');
    assert.equal(readyCount, 1);
    assert.equal(readyStatus?.state, 'external-running');

    // Subsequent ensureStarted / noteHealthCheck must NOT trigger onReady a second time
    await mgr.ensureStarted({ irodoriUrl: extUrl });
    mgr.noteHealthCheck(extUrl, { ok: true, models: ['fktn'], device: 'cuda' });
    assert.equal(readyCount, 1, 'onReady must trigger only once');
  } finally {
    await closeServer(healthServer);
  }

  // 4b. Real Windows Python parent-process guard test (when Python is available)
  const pythonExe = process.platform === 'win32' ? findAvailablePython() : null;
  if (!pythonExe) return;

  const tempDir = mkdtempSync(join(tmpdir(), 'ktn-tiers-pyguard-'));
  let simParent = null;
  let pyPid = null;
  try {
    // Pick an ephemeral free port
    const probeSrv = http.createServer();
    const { port } = await listenServer(probeSrv);
    await closeServer(probeSrv);

    const pyScriptPath = join(tempDir, 'mock_irodori_server.py');
    writeFileSync(
      pyScriptPath,
      [
        'import http.server, json, os, socketserver, sys',
        'host = os.environ.get("IRODORI_HOST", "127.0.0.1")',
        'port = int(os.environ.get("IRODORI_PORT", "18765"))',
        'class H(http.server.BaseHTTPRequestHandler):',
        '    def do_GET(self):',
        '        if self.path == "/health":',
        '            body = json.dumps({"status": "ok", "models": ["fktn"], "device": "cpu", "pid": os.getpid()}).encode()',
        '            self.send_response(200)',
        '            self.send_header("Content-Type", "application/json")',
        '            self.end_headers()',
        '            self.wfile.write(body)',
        '        else:',
        '            self.send_response(404)',
        '            self.end_headers()',
        '    def log_message(self, *args): pass',
        'srv = socketserver.TCPServer((host, port), H)',
        'srv.serve_forever()'
      ].join('\n'),
      'utf8'
    );

    const irodoriMgrUrl = pathToFileURL(resolve(PROJECT_ROOT, 'src/main/services/irodori-manager.mjs')).href;
    const simParentScript = join(tempDir, 'sim_parent.mjs');
    writeFileSync(
      simParentScript,
      [
        `import { createIrodoriManager } from ${JSON.stringify(irodoriMgrUrl)};`,
        `let readyFired = 0;`,
        `const mgr = createIrodoriManager({`,
        `  baseDir: ${JSON.stringify(PROJECT_ROOT)},`,
        `  logger: { info() {}, warn() {} },`,
        `  onReady: () => { readyFired += 1; },`,
        `  probeTimeoutMs: 500,`,
        `  pollIntervalMs: 120,`,
        `  startupTimeoutMs: 10000`,
        `});`,
        `const st = await mgr.ensureStarted({`,
        `  irodoriUrl: ${JSON.stringify(`http://127.0.0.1:${port}`)},`,
        `  irodoriPythonPath: ${JSON.stringify(pythonExe)},`,
        `  irodoriServerScript: ${JSON.stringify(pyScriptPath)}`,
        `});`,
        `process.stdout.write(JSON.stringify({ state: st.state, pid: st.pid, readyFired }) + "\\n");`,
        `setInterval(() => {}, 1000);`
      ].join('\n'),
      'utf8'
    );

    simParent = spawn(process.execPath, [simParentScript], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });

    const readyInfo = await new Promise((resolveReady, rejectReady) => {
      let stdoutBuf = '';
      let stderrBuf = '';
      const timeout = setTimeout(() => {
        rejectReady(new Error(`sim_parent startup timeout; stdout=${stdoutBuf} stderr=${stderrBuf}`));
      }, 12_000);
      simParent.stdout.setEncoding('utf8');
      simParent.stderr.setEncoding('utf8');
      simParent.stdout.on('data', (chunk) => {
        stdoutBuf += chunk;
        const nl = stdoutBuf.indexOf('\n');
        if (nl !== -1) {
          clearTimeout(timeout);
          try {
            resolveReady(JSON.parse(stdoutBuf.slice(0, nl).trim()));
          } catch (err) {
            rejectReady(err);
          }
        }
      });
      simParent.stderr.on('data', (chunk) => { stderrBuf += chunk; });
      simParent.once('exit', (code) => {
        clearTimeout(timeout);
        rejectReady(new Error(`sim_parent exited early (code=${code}); stderr=${stderrBuf}`));
      });
    });

    assert.equal(readyInfo.state, 'running', 'managed Python server should reach running state');
    assert.equal(readyInfo.readyFired, 1, 'managed startup should invoke onReady once');
    pyPid = readyInfo.pid;
    assert.ok(Number.isInteger(pyPid) && pyPid > 0, 'Python child PID should be recorded');
    assert.equal(isPidAlive(pyPid), true, 'Python child must be alive before killing simulated parent');

    // Force-kill ONLY the simulated parent process (simulating Electron crash / Task Manager kill)
    simParent.kill('SIGKILL');
    await new Promise((r) => simParent.once('exit', r));
    simParent = null;

    // Wait up to 3 seconds for the guarded Python child to self-terminate
    const deadline = Date.now() + 3000;
    let exitedInTime = false;
    while (Date.now() < deadline) {
      if (!isPidAlive(pyPid)) {
        exitedInTime = true;
        break;
      }
      await sleep(50);
    }
    assert.equal(exitedInTime, true, `Guarded Python process (pid=${pyPid}) must self-exit within 3s after parent SIGKILL`);
  } finally {
    if (simParent && simParent.exitCode === null) {
      try { simParent.kill('SIGKILL'); } catch { /* ignore */ }
    }
    if (pyPid && isPidAlive(pyPid)) {
      try { process.kill(pyPid, 'SIGKILL'); } catch { /* ignore */ }
    }
    try { rmSync(tempDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 120 }); } catch { /* ignore transient Win32 handle release */ }
  }
});

// ---------------------------------------------------------------------------
// 5. Quiet Mode (timed auto-expiry, indefinite, dedup, 20-cap, ack-based delivery)
// ---------------------------------------------------------------------------
test('Tier S #5: quiet-mode timed auto-expiry, indefinite mode, key dedup, 20-item cap & idempotent ack delivery', async () => {
  const events = [];
  const qm = createQuietMode({
    onChange: (state, meta) => events.push({ state, meta })
  });

  // 5a. defer ignored when not quiet
  assert.equal(qm.isQuiet(), false);
  assert.equal(qm.defer({ key: 'k0', title: 'Ignored', text: 'Should not defer' }), false);

  // 5b. Timed quiet mode auto-expires
  const sTimed = qm.setQuiet(90);
  assert.equal(sTimed.active, true);
  assert.equal(sTimed.indefinite, false);
  assert.ok(sTimed.remainingMs > 0);
  assert.equal(qm.defer({ key: 't1', category: 'todo', title: '待办提醒', text: '开会啦' }), true);
  assert.equal(qm.takeReport(), null, 'takeReport must return null while still in quiet mode');

  await sleep(140);
  assert.equal(qm.isQuiet(), false, 'timed quiet mode must auto-expire');
  assert.ok(events.some((e) => e.meta?.exited && e.meta?.autoExpired), 'auto-expiry must emit exited+autoExpired');

  const rAuto = qm.takeReport({ language: 'zh' });
  assert.ok(rAuto && rAuto.reportId);
  assert.equal(rAuto.count, 1);
  assert.equal(rAuto.style, 'Warm');
  assert.ok(hasJapaneseKana(rAuto.voiceText));
  assert.equal(qm.ackReport(rAuto.reportId), true);
  assert.equal(qm.takeReport(), null);

  // 5c. Indefinite mode + key dedup + 20-item cap + idempotent takeReport / ackReport
  const sInf = qm.setQuiet(Infinity);
  assert.equal(sInf.active, true);
  assert.equal(sInf.indefinite, true);
  assert.equal(sInf.until, null);
  assert.equal(sInf.remainingMs, 0);

  // Deduplication by key updates existing entry without growing count
  assert.equal(qm.defer({ key: 'dup', title: '任务', text: 'v1' }), true);
  assert.equal(qm.defer({ key: 'dup', title: '任务', text: 'v2' }), true);
  assert.equal(qm.getState().deferredCount, 1);

  // Push 25 unique keys -> capped at MAX_DEFERRED_ITEMS (20), oldest evicted
  for (let i = 1; i <= 25; i++) {
    assert.equal(qm.defer({ key: `item_${i}`, category: 'work-status', title: `事项${i}`, text: `内容${i}` }), true);
  }
  assert.equal(qm.getState().deferredCount, MAX_DEFERRED_ITEMS);

  // Exit indefinite quiet mode
  const sOff = qm.setQuiet(0);
  assert.equal(sOff.active, false);

  const rep1 = qm.takeReport({ language: 'zh' });
  const rep2 = qm.takeReport({ language: 'zh' });
  assert.ok(rep1 && rep2);
  assert.equal(rep1.reportId, rep2.reportId, 'repeated takeReport must be idempotent with same reportId');
  assert.equal(rep1.count, 20);
  assert.equal(rep1.items[0].key, 'item_6', 'oldest items beyond 20 must be evicted');
  assert.equal(rep1.items[19].key, 'item_25');
  assert.ok(rep1.summaryText.includes('共 20 项'), 'summary should cap preview lines and report total count');

  // Wrong reportId must NOT clear queue
  assert.equal(qm.ackReport('wrong_report_id'), false);
  assert.equal(qm.getState().deferredCount, 20);
  assert.equal(qm.takeReport().reportId, rep1.reportId);

  // Correct reportId clears queue
  assert.equal(qm.ackReport(rep1.reportId), true);
  assert.equal(qm.getState().deferredCount, 0);
  assert.equal(qm.takeReport(), null);

  qm.dispose();
});

// ---------------------------------------------------------------------------
// 6. Config Store (hotkeys deep merge + preserveSecrets reset) & Menu Builder
// ---------------------------------------------------------------------------
test('Tier S #6: config-store v12 defaults (AI whisper default OFF), preserveSecrets reset (7 fields) & menu-builder quiet/volume/clickThrough', () => {
  // Default schema check (Config v12 single-pet pure companion)
  assert.equal(DEFAULT_CONFIG.configVersion, 12);
  assert.equal(DEFAULT_CONFIG.ai.enabled, false);
  assert.equal(DEFAULT_CONFIG.ai.whisperEnabled, false);
  assert.equal(DEFAULT_CONFIG.pets[0].whisperEnabled, false);
  assert.equal(DEFAULT_CONFIG.skin, 'casual');
  assert.equal(DEFAULT_CONFIG.balance, undefined);
  assert.equal(DEFAULT_CONFIG.environment, undefined);
  assert.equal(DEFAULT_CONFIG.httpApiEnabled, undefined);
  assert.equal(DEFAULT_CONFIG.hotkeys, undefined);
  assert.deepEqual(DEFAULT_CONFIG.animationWeights, { idle: 97, move: 2, ambient: 1 });
  assert.equal(DEFAULT_CONFIG.voice.bilingualVoice, true);
  assert.equal(DEFAULT_CONFIG.voice.precacheEnabled, true);
  assert.equal(DEFAULT_CONFIG.voice.quoteVoiceEnabled, true);
  assert.equal(DEFAULT_CONFIG.voice.irodoriLength, 1.04);

  const cfgDir = mkdtempSync(join(tmpdir(), 'ktn-tiers-cfg-'));
  try {
    const store = createConfigStore(cfgDir);

    // Populate all 7 preserved secret/path fields + custom appearance/physics
    store.update({
      language: 'ja',
      scale: 1.5,
      clickThrough: true,
      physics: { gravity: 999, bounceRestitution: 0.42 },
      ai: {
        apiKey: 'sk-ai-secret-1',
        baseUrl: 'https://custom.llm.local/v1',
        chatModel: 'my-chat-model',
        whisperModel: 'my-whisper-model'
      },
      voice: {
        irodoriUrl: 'http://127.0.0.1:5999',
        irodoriPythonPath: 'C:\\venv\\python.exe',
        irodoriServerScript: 'C:\\irodori\\server_fastapi.py'
      }
    });

    // Reset with preserveSecrets: true (default)
    const kept = store.reset({ preserveSecrets: true });
    assert.equal(kept.language, DEFAULT_CONFIG.language);
    assert.equal(kept.scale, DEFAULT_CONFIG.scale);
    assert.equal(kept.clickThrough, false);
    assert.equal(kept.physics.gravity, DEFAULT_CONFIG.physics.gravity);
    // All 7 active fields preserved
    assert.equal(kept.ai.apiKey, 'sk-ai-secret-1');
    assert.equal(kept.ai.baseUrl, 'https://custom.llm.local/v1');
    assert.equal(kept.ai.chatModel, 'my-chat-model');
    assert.equal(kept.ai.whisperModel, 'my-whisper-model');
    assert.equal(kept.voice.irodoriUrl, 'http://127.0.0.1:5999');
    assert.equal(kept.voice.irodoriPythonPath, 'C:\\venv\\python.exe');
    assert.equal(kept.voice.irodoriServerScript, 'C:\\irodori\\server_fastapi.py');

    // Legacy quiet.presenceMode='focus' normalizes cleanly to 'active'
    const normalizedFocus = store.update({ quiet: { presenceMode: 'focus' } });
    assert.equal(normalizedFocus.quiet.presenceMode, 'active');

    // Reset with preserveSecrets: false wipes everything
    const wiped = store.reset({ preserveSecrets: false });
    assert.equal(wiped.ai.apiKey, '');
    assert.equal(wiped.ai.baseUrl, DEFAULT_CONFIG.ai.baseUrl);
    assert.equal(wiped.ai.chatModel, DEFAULT_CONFIG.ai.chatModel);
    assert.equal(wiped.ai.whisperModel, '');
    assert.equal(wiped.voice.irodoriUrl, DEFAULT_CONFIG.voice.irodoriUrl);
    assert.equal(wiped.voice.irodoriPythonPath, '');
    assert.equal(wiped.voice.irodoriServerScript, '');
  } finally {
    rmSync(cfgDir, { recursive: true, force: true });
  }

  // Menu builder: quiet submenu, volume submenu & click-through state
  const dispatchedQuiet = [];
  const dispatchedVolumes = [];
  const handlers = {
    openChat() {},
    triggerWhisper() {},
    toggleSleep() {},
    triggerAction() {},
    setScale() {},
    setLanguage() {},
    setVolume(val) { dispatchedVolumes.push(val); },
    openSettings() {},
    toggleConfig() {},
    toggleVisibility() {},
    resetPosition() {},
    quit() {},
    handleQuietAction(action, ms) { dispatchedQuiet.push({ action, ms }); }
  };

  const menuActive = buildPetMenuTemplate({
    config: { ...structuredClone(DEFAULT_CONFIG), clickThrough: true },
    runtime: { sleeping: false },
    quietState: { active: true, indefinite: true, remainingMs: 0, deferredCount: 3 },
    activeSkin: null,
    visible: true,
    handlers
  });

  const quietItem = menuActive.find((i) => i.id === 'quiet-menu');
  assert.ok(quietItem && Array.isArray(quietItem.submenu));
  assert.equal(
    quietItem.submenu.some((i) => i.id === 'presence-focus'),
    false,
    'quiet submenu must not expose retired presence-focus item'
  );
  assert.ok(quietItem.label.includes('免打扰中'));
  const quietOffItem = quietItem.submenu.find((i) => i.id === 'quiet-off');
  assert.ok(quietOffItem && quietOffItem.label.includes('3 条消息'));
  const quietOnItem = quietItem.submenu.find((i) => i.id === 'quiet-on');
  assert.equal(quietOnItem.checked, true);
  quietOnItem.click();
  assert.equal(dispatchedQuiet.at(-1).action, 'quiet-off');
  quietItem.submenu.find((i) => i.id === 'quiet-15m').click();
  assert.equal(dispatchedQuiet.at(-1).action, 'quiet-15m');

  const volumeItem = menuActive.find((i) => i.id === 'volume-menu');
  assert.ok(volumeItem && Array.isArray(volumeItem.submenu));
  assert.ok(volumeItem.label.includes('60%'));
  volumeItem.submenu.find((i) => i.id === 'volume-0').click();
  assert.equal(dispatchedVolumes.at(-1), 0);
  volumeItem.submenu.find((i) => i.id === 'volume-60').click();
  assert.equal(dispatchedVolumes.at(-1), 0.6);

  const clickThroughItem = menuActive.find((i) => i.id === 'click-through');
  assert.ok(clickThroughItem, 'click-through menu item must exist');
  assert.equal(clickThroughItem.checked, true);
});

// ---------------------------------------------------------------------------
// 7. Tier S cross-layer static contract guard
// ---------------------------------------------------------------------------
test('Tier S #7: cross-layer contract guard (WS_EX_NOACTIVATE, 400ms fallback, full IPC closure)', () => {
  const readSrc = (rel) => readFileSync(resolve(PROJECT_ROOT, rel), 'utf8');

  const winMgr = readSrc('src/main/window-manager.mjs');
  const preload = readSrc('src/main/preload.cjs');
  const mainIndex = readSrc('src/main/index.mjs');
  const appJs = readSrc('src/renderer/app.mjs');
  const chatJs = readSrc('src/renderer/chat.mjs');
  const settingsJs = readSrc('src/renderer/settings.mjs');
  const settingsHtml = readSrc('src/renderer/settings.html');
  const quickChatJs = readSrc('src/renderer/quick-chat.mjs');

  // 7a. Window manager: focusable: false default + 400ms did-finish-load fallback + audio/quiet broadcasts
  assert.match(winMgr, /createPetWindow[\s\S]*?focusable:\s*false/, 'pet BrowserWindow must default to focusable: false');
  assert.match(winMgr, /did-finish-load[\s\S]*?400\)/, 'pet window must have 400ms did-finish-load showInactive fallback');
  assert.ok(winMgr.includes('setPetFocusable'), 'window-manager must expose setPetFocusable');
  assert.ok(winMgr.includes('broadcastAudioStop'), 'window-manager must expose broadcastAudioStop');
  assert.ok(winMgr.includes("'audio:stop'"), 'window-manager must emit audio:stop');
  assert.ok(winMgr.includes("'quiet:state'"), 'window-manager must emit quiet:state');

  // 7b. Bidirectional IPC closure across preload.cjs <-> index.mjs <-> renderers
  const requiredChannels = [
    'pet:set-focusable',
    'audio:claim',
    'audio:stop',
    'voice:speak-quote',
    'voice:set-volume',
    'quiet:set',
    'quiet:get',
    'quiet:ack',
    'quiet:state'
  ];
  for (const ch of requiredChannels) {
    assert.ok(preload.includes(`'${ch}'`), `preload.cjs must wire channel ${ch}`);
    const inMain = mainIndex.includes(`'${ch}'`) || winMgr.includes(`'${ch}'`);
    assert.ok(inMain, `main process must handle/emit channel ${ch}`);
  }

  // Command types: open-quick-chat, quiet-report, recovery-hint
  for (const cmdType of ['open-quick-chat', 'quiet-report', 'recovery-hint']) {
    assert.ok(mainIndex.includes(`'${cmdType}'`), `index.mjs must emit command ${cmdType}`);
    assert.ok(appJs.includes(`'${cmdType}'`), `app.mjs must handle command ${cmdType}`);
  }

  // Renderer wiring checks
  assert.ok(appJs.includes('api.setFocusable'), 'app.mjs must call api.setFocusable');
  assert.ok(appJs.includes('api.claimAudioChannel') && appJs.includes('api.onAudioStop'), 'app.mjs must enforce single audio channel');
  assert.ok(appJs.includes('api.speakQuote'), 'app.mjs must call api.speakQuote for interactive quotes');
  assert.ok(appJs.includes('api.ackQuietReport'), 'app.mjs must acknowledge quiet-report delivery');
  assert.ok(quickChatJs.includes('onFocusRequest') || quickChatJs.includes('api.setFocusable'), 'quick-chat must request focusable');

  assert.ok(chatJs.includes('api.claimAudioChannel') && chatJs.includes('api.onAudioStop'), 'chat.mjs must enforce single audio channel');
  assert.ok(chatJs.includes('jaText'), 'chat.mjs must propagate bilingual jaText for single-message speech');

  assert.ok(settingsJs.includes('api.setVolume') && settingsJs.includes('api.setQuietMode') && settingsJs.includes('api.onQuietState'));
  assert.ok(settingsJs.includes('deferredCount'), 'settings.mjs must read quiet-mode deferredCount');
  assert.ok(settingsJs.includes('bilingualVoice') && settingsJs.includes('precacheEnabled') && settingsJs.includes('quoteVoiceEnabled'));
  assert.ok(settingsHtml.includes('v-bilingual') && settingsHtml.includes('v-precache') && settingsHtml.includes('v-quote-voice'));
  assert.ok(settingsHtml.includes('mute-all-btn') && settingsHtml.includes('aw-move') && settingsHtml.includes('aw-ambient') && settingsHtml.includes('aw-idle-val'));
  assert.ok(settingsHtml.includes('ai-whisper-enabled') && settingsHtml.includes('ai-quota-banner') && settingsHtml.includes('消耗 API 额度'), 'settings.html must expose opt-in AI whisper switch and quota warnings');
  assert.ok(settingsJs.includes('aiSwitchQuotaToast') && settingsJs.includes('whisperSwitchQuotaToast') && settingsJs.includes('syncAiWhisperUiState'), 'settings.mjs must warn on enabling AI switches');
  assert.ok(settingsJs.includes('保留'), 'settings reset confirm must mention preserved secrets');

  // 7d. AI whisper opt-in gating in main process (default OFF, never burns quota unless enabled)
  const mainIndexSrc = readSrc('src/main/index.mjs');
  assert.match(mainIndexSrc, /const aiWhisperOn = cfg\.ai\?\.whisperEnabled === true/, 'runWhisper must require opt-in ai.whisperEnabled === true before invoking LLM');
  assert.match(mainIndexSrc, /const useAiNow = Boolean\(cur\.ai\?\.enabled && cur\.ai\?\.apiKey && curAiWhisperOn\);[\s\S]{0,80}runWhisper\(\{\s*manual:\s*false,\s*localOnly:\s*!useAiNow\s*\}\)/, 'whisperTimer must stay 100% localOnly (zero API quota) unless curAiWhisperOn is explicitly enabled');

  // 7c. Fast local Irodori TTS defaults & spawn env hints
  const irodoriMgrSrc = readSrc('src/main/services/irodori-manager.mjs');
  const voiceSvcSrc = readSrc('src/main/services/voice-service.mjs');
  assert.equal(DEFAULT_CONFIG.voice.irodoriSteps, 16, 'DEFAULT_CONFIG.voice.irodoriSteps should default to fast 16 steps');
  assert.match(voiceSvcSrc, /DEFAULT_IRODORI_STEPS\s*=\s*16/, 'voice-service default steps should be 16');
  assert.ok(irodoriMgrSrc.includes('IRODORI_DISABLE_WATERMARK'), 'irodori-manager must configure IRODORI_DISABLE_WATERMARK');
  assert.ok(irodoriMgrSrc.includes('IRODORI_MERGE_LORA'), 'irodori-manager must configure IRODORI_MERGE_LORA');
  assert.ok(irodoriMgrSrc.includes('IRODORI_PRELOAD_MODEL'), 'irodori-manager must configure IRODORI_PRELOAD_MODEL');
  assert.ok(irodoriMgrSrc.includes('IRODORI_NUM_STEPS'), 'irodori-manager must configure IRODORI_NUM_STEPS');
});
