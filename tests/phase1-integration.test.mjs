import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import tls from 'node:tls';

import { createPlushPhysics, slingshotVelocity } from '../src/core/physics.mjs';
import { createStateMachine } from '../src/core/state-machine.mjs';
import { createConfigStore } from '../src/main/config-store.mjs';
import { buildDesktopGeometry, clampHullPosition } from '../src/main/display-geometry.mjs';
import { createHttpApiServer } from '../src/main/http-api.mjs';
import { createAiService, parseReplyDirectives } from '../src/main/services/ai-service.mjs';
import { synthesizeEdgeNative } from '../src/main/services/edge-tts-native.mjs';
import { createIrodoriManager, resolveDefaultIrodoriPaths } from '../src/main/services/irodori-manager.mjs';
import { createTodoService } from '../src/main/services/todo-service.mjs';
import { createVoiceService, mapMoodToIrodoriStyle } from '../src/main/services/voice-service.mjs';
import { createAnimPlayer } from '../src/renderer/anim-player.mjs';
import { createParticleSystem } from '../src/renderer/particles.mjs';

/**
 * Builds a valid minimal 48kHz 16-bit mono PCM WAV buffer (44-byte header + PCM payload).
 */
function makeMinimalWav(payloadByteLen = 64, tagByte = 0x2a) {
  const buf = Buffer.alloc(44 + payloadByteLen);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + payloadByteLen, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16); // PCM chunk size
  buf.writeUInt16LE(1, 20); // PCM format
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(48000, 24); // sample rate
  buf.writeUInt32LE(96000, 28); // byte rate
  buf.writeUInt16LE(2, 32); // block align
  buf.writeUInt16LE(16, 34); // bits per sample
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(payloadByteLen, 40);
  buf.fill(tagByte, 44);
  return buf;
}

/**
 * Encodes an unmasked server-to-client RFC 6455 WebSocket frame.
 */
function encodeServerWsFrame({ fin = true, opcode = 0x02, payload = Buffer.alloc(0) }) {
  const b0 = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.from([b0, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = b0;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = b0;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

/**
 * Decodes masked client-to-server RFC 6455 WebSocket frames from a raw buffer.
 */
function decodeClientWsFrames(buf) {
  const frames = [];
  let offset = 0;
  while (offset + 2 <= buf.length) {
    const b0 = buf[offset];
    const b1 = buf[offset + 1];
    const fin = (b0 & 0x80) !== 0;
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let payloadLen = b1 & 0x7f;
    let cursor = offset + 2;
    if (payloadLen === 126) {
      if (cursor + 2 > buf.length) break;
      payloadLen = buf.readUInt16BE(cursor);
      cursor += 2;
    } else if (payloadLen === 127) {
      if (cursor + 8 > buf.length) break;
      payloadLen = Number(buf.readBigUInt64BE(cursor));
      cursor += 8;
    }
    const maskLen = masked ? 4 : 0;
    if (cursor + maskLen + payloadLen > buf.length) break;
    const payload = Buffer.from(buf.subarray(cursor + maskLen, cursor + maskLen + payloadLen));
    if (masked) {
      const mask = buf.subarray(cursor, cursor + 4);
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
    }
    frames.push({ fin, opcode, payload });
    offset = cursor + maskLen + payloadLen;
  }
  return frames;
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

// ============================================================================
// 1. Irodori-TTS Real HTTP Integration Test
// ============================================================================
test('Irodori-TTS HTTP integration: health, models, style mapping, serial queue, cache isolation & LRU', async () => {
  const voiceCalls = [];
  let activeVoice = 0;
  let maxConcurrentVoice = 0;
  let delayMs = 0;

  const mockIrodori = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'GET' && u.pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        status: 'ok',
        engine: 'irodori-tts-v5-small',
        device: 'cuda',
        models: ['fktn']
      }));
      return;
    }
    if (req.method === 'GET' && u.pathname === '/models/info') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        fktn: {
          model_name: 'fktn',
          display_name: '藤田ことね',
          engine: 'irodori-tts-v5-small',
          device: 'cuda',
          language: 'JP',
          style2id: { Neutral: 0, Happy: 1, Excited: 2, Angry: 3, Troubled: 10 }
        }
      }));
      return;
    }
    if (req.method === 'POST' && u.pathname === '/voice') {
      activeVoice += 1;
      maxConcurrentVoice = Math.max(maxConcurrentVoice, activeVoice);
      const query = Object.fromEntries(u.searchParams.entries());
      voiceCalls.push(query);
      const respond = () => {
        activeVoice -= 1;
        const wav = makeMinimalWav(96, voiceCalls.length & 0xff);
        res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': String(wav.length) });
        res.end(wav);
      };
      if (delayMs > 0) setTimeout(respond, delayMs);
      else respond();
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });

  const { baseUrl } = await listenServer(mockIrodori);
  const cacheDir = mkdtempSync(join(tmpdir(), 'ktn-irodori-cache-'));

  try {
    const voiceSvc = createVoiceService({ cacheDir, maxCacheFiles: 2 });

    // 1a. Health & model discovery
    const health = await voiceSvc.checkIrodoriHealth(baseUrl);
    assert.equal(health.ok, true);
    assert.equal(health.device, 'cuda');
    assert.deepEqual(health.models, ['fktn']);
    assert.equal(health.modelDetails[0].id, 'fktn');
    assert.equal(health.modelDetails[0].name, '藤田ことね');

    const models = await voiceSvc.listIrodoriModels(baseUrl);
    assert.equal(models.length, 1);
    assert.equal(models[0].id, 'fktn');
    assert.ok(models[0].styles.includes('Happy'));

    // 1b. Synthesize with model_name=fktn & mood -> style mapping
    assert.equal(mapMoodToIrodoriStyle('happy'), 'Happy');
    assert.equal(mapMoodToIrodoriStyle('pout'), 'Angry');
    assert.equal(mapMoodToIrodoriStyle('work_error'), 'Troubled');

    const voiceCfg = {
      provider: 'irodori',
      irodoriUrl: baseUrl,
      irodoriModel: 'fktn',
      irodoriStyle: 'Neutral',
      irodoriSteps: 28,
      irodoriLength: 1.05,
      irodoriCfgScale: 5.0
    };

    const r1 = await voiceSvc.synthesize('プロデューサー、ありがとう♪', voiceCfg, { mood: 'happy' });
    assert.equal(r1.provider, 'irodori');
    assert.equal(r1.cached, false);
    assert.equal(r1.mimeType, 'audio/wav');
    assert.ok(r1.audioDataUrl.startsWith('data:audio/wav;base64,'));
    assert.equal(voiceCalls.length, 1);
    assert.equal(voiceCalls[0].model_name, 'fktn');
    assert.equal(voiceCalls[0].style, 'Happy');
    assert.equal(voiceCalls[0].num_steps, '28');

    // Second identical call hits disk cache (no extra HTTP call)
    const r1Cached = await voiceSvc.synthesize('プロデューサー、ありがとう♪', voiceCfg, { mood: 'happy' });
    assert.equal(r1Cached.cached, true);
    assert.equal(r1Cached.audioDataUrl, r1.audioDataUrl);
    assert.equal(voiceCalls.length, 1);

    // Pout mood maps to Angry
    const r2 = await voiceSvc.synthesize('もう、ばかっ！', voiceCfg, { mood: 'pout' });
    assert.equal(r2.cached, false);
    assert.equal(voiceCalls.length, 2);
    assert.equal(voiceCalls[1].style, 'Angry');

    // 1c. LRU pruning (maxCacheFiles = 2): a 3rd unique entry evicts oldest cached file
    const r3 = await voiceSvc.synthesize('三人目のセリフです', voiceCfg, { mood: 'excited' });
    assert.equal(r3.cached, false);
    const cachedFiles = readdirSync(cacheDir).filter((n) => n.endsWith('.audio'));
    assert.equal(cachedFiles.length, 2, `expected LRU prune to keep at most 2 files, got ${cachedFiles.length}`);

    // 1d. Serial concurrency queue (concurrency = 1, max pending = 3 -> 5th simultaneous rejects)
    delayMs = 80;
    maxConcurrentVoice = 0;
    const queueCacheDir = mkdtempSync(join(tmpdir(), 'ktn-irodori-q-'));
    const queueVoiceSvc = createVoiceService({ cacheDir: queueCacheDir });
    try {
      const results = await Promise.allSettled([
        queueVoiceSvc.synthesize('キューテスト1', voiceCfg, { style: 'Neutral' }),
        queueVoiceSvc.synthesize('キューテスト2', voiceCfg, { style: 'Neutral' }),
        queueVoiceSvc.synthesize('キューテスト3', voiceCfg, { style: 'Neutral' }),
        queueVoiceSvc.synthesize('キューテスト4', voiceCfg, { style: 'Neutral' }),
        queueVoiceSvc.synthesize('キューテスト5', voiceCfg, { style: 'Neutral' })
      ]);
      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter((r) => r.status === 'rejected');
      assert.equal(fulfilled.length, 4, 'expected 1 active + 3 queued = 4 fulfilled');
      assert.equal(rejected.length, 1, 'expected 5th concurrent request rejected by queue limit');
      assert.match(rejected[0].reason.message, /队列已满/);
      assert.equal(maxConcurrentVoice, 1, `Irodori concurrency must be strictly 1, saw ${maxConcurrentVoice}`);
    } finally {
      delayMs = 0;
      rmSync(queueCacheDir, { recursive: true, force: true });
    }

    // 1e. Cache isolation when Irodori server is down: NEVER write fallback/error into irodori_* cache key
    await closeServer(mockIrodori);
    const isoDir = mkdtempSync(join(tmpdir(), 'ktn-irodori-iso-'));
    try {
      const isoSvc = createVoiceService({ cacheDir: isoDir });
      await assert.rejects(
        () => isoSvc.synthesize('オフラインテスト', { ...voiceCfg, irodoriUrl: baseUrl }),
        /Irodori-TTS 合成失败/
      );
      const leakedIrodoriFiles = readdirSync(isoDir).filter((n) => n.startsWith('irodori_') && n.endsWith('.audio'));
      assert.equal(leakedIrodoriFiles.length, 0, 'failed Irodori request must never write to irodori_* cache');

      const offlineHealth = await isoSvc.checkIrodoriHealth(baseUrl);
      assert.equal(offlineHealth.ok, false);
    } finally {
      rmSync(isoDir, { recursive: true, force: true });
    }
  } finally {
    await closeServer(mockIrodori);
    rmSync(cacheDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 2. Edge-TTS Frame Parsing (Fragmented Continuation + Ping) & Timestamp Fix
// ============================================================================
test('Edge-TTS native client fixes X-Timestamp GMTZ bug and reassembles fragmented WS continuation frames', async () => {
  const originalConnect = tls.connect;
  const sentRawChunks = [];

  class FakeTlsSocket extends EventEmitter {
    constructor() {
      super();
      this.destroyed = false;
      this.upgraded = false;
    }
    write(chunk) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      sentRawChunks.push(buf);
      if (!this.upgraded && buf.toString('utf8').startsWith('GET ')) {
        this.upgraded = true;
        queueMicrotask(() => {
          this.emit('data', Buffer.from('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n'));
          // Once client writes config + ssml frames, feed fragmented binary audio + interleaved ping + turn.end
          setTimeout(() => {
            const audioHeader = Buffer.from('X-RequestId:req1\r\nContent-Type:audio/mpeg\r\nPath:audio\r\n\r\n', 'utf8');
            const headerLenBuf = Buffer.alloc(2);
            headerLenBuf.writeUInt16BE(audioHeader.length, 0);
            const fullBinaryPayload = Buffer.concat([
              headerLenBuf,
              audioHeader,
              Buffer.from('MP3_PART_ONE_'),
              Buffer.from('MP3_PART_TWO_'),
              Buffer.from('MP3_PART_THREE')
            ]);

            // Split across 3 RFC 6455 fragments (FIN=0 op=0x02 -> Ping op=0x09 -> FIN=0 op=0x00 -> FIN=1 op=0x00)
            const split1 = headerLenBuf.length + audioHeader.length + 13;
            const split2 = split1 + 13;
            const frag1 = encodeServerWsFrame({ fin: false, opcode: 0x02, payload: fullBinaryPayload.subarray(0, split1) });
            const ping = encodeServerWsFrame({ fin: true, opcode: 0x09, payload: Buffer.from('ping-body') });
            const frag2 = encodeServerWsFrame({ fin: false, opcode: 0x00, payload: fullBinaryPayload.subarray(split1, split2) });
            const frag3 = encodeServerWsFrame({ fin: true, opcode: 0x00, payload: fullBinaryPayload.subarray(split2) });
            const turnEnd = encodeServerWsFrame({ fin: true, opcode: 0x01, payload: Buffer.from('X-RequestId:req1\r\nPath:turn.end\r\n\r\n') });

            this.emit('data', Buffer.concat([frag1, ping, frag2, frag3, turnEnd]));
          }, 15);
        });
      }
      return true;
    }
    destroy() {
      this.destroyed = true;
    }
  }

  tls.connect = () => {
    const sock = new FakeTlsSocket();
    queueMicrotask(() => sock.emit('secureConnect'));
    return sock;
  };

  try {
    const audioBuf = await synthesizeEdgeNative({
      text: 'テスト音声です',
      voice: 'ja-JP-NanamiNeural',
      rate: '+5%',
      timeoutMs: 3000
    });

    assert.equal(audioBuf.toString('utf8'), 'MP3_PART_ONE_MP3_PART_TWO_MP3_PART_THREE');

    // Decode all WS frames sent by client (after the initial HTTP upgrade request)
    const wsBytes = Buffer.concat(sentRawChunks.slice(1));
    const clientFrames = decodeClientWsFrames(wsBytes);
    const textPayloads = clientFrames.filter((f) => f.opcode === 0x01).map((f) => f.payload.toString('utf8'));
    const pongFrames = clientFrames.filter((f) => f.opcode === 0x0a);

    assert.ok(textPayloads.length >= 2, 'expected speech.config and ssml text frames');
    for (const msg of textPayloads) {
      assert.match(msg, /X-Timestamp:[^\r\n]+GMT\r\n/, `expected valid GMT X-Timestamp, got:\n${msg}`);
      assert.ok(!msg.includes('GMTZ'), `X-Timestamp must NEVER contain malformed GMTZ:\n${msg}`);
    }
    assert.equal(pongFrames.length, 1, 'expected Pong reply to interleaved server Ping');
    assert.equal(pongFrames[0].payload.toString('utf8'), 'ping-body');
  } finally {
    tls.connect = originalConnect;
  }
});

// ============================================================================
// 3. AI Service Real HTTP Integration Test
// ============================================================================
test('AI service HTTP integration: whisperModel fallback, validActions filter, bilingual directive stripping & deleteRound', async () => {
  const requests = [];
  let nextReplyContent = '制作人今天也很棒哦♪ [MEME：idol_cheer] [ACTION：happy_pat]';

  const mockOpenAi = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        requests.push(body);
        if (body.model === 'broken-whisper-model') {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'model unavailable' } }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          choices: [{ message: { role: 'assistant', content: nextReplyContent } }]
        }));
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const { baseUrl } = await listenServer(mockOpenAi);
  const dataDir = mkdtempSync(join(tmpdir(), 'ktn-ai-int-'));

  const fakeSkin = {
    memes: {
      idol_cheer: { description: '比耶营业', url: 'ktn-skin://casual/memes/idol_cheer.png' },
      pout: { description: '鼓腮吐槽', url: 'ktn-skin://casual/memes/pout.png' }
    },
    actions: {
      idle: {},
      idle_blink: {},
      walk: {},
      crab_walk: {},
      dangle: {},
      edge_peek: {},
      sleep_start: {},
      sleep_loop: {},
      sleep_wake: {},
      work_focus: {},
      work_error: {},
      balance_0: {},
      happy_pat: {},
      idol_cheer: {},
      pout: {}
    }
  };

  try {
    const aiCfg = {
      language: 'zh',
      pets: [{ id: 'main', name: '藤田ことね' }],
      ai: {
        enabled: true,
        baseUrl: `${baseUrl}/v1`,
        apiKey: 'sk-mock-key',
        chatModel: 'chat-fallback-model',
        whisperModel: 'broken-whisper-model',
        chatMemoryRounds: 10,
        whisperImageEnabled: false,
        chatImageEnabled: true,
        chatAnimationEnabled: true
      }
    };

    const aiSvc = createAiService({
      dataDir,
      getConfig: () => aiCfg,
      getWeatherSummary: () => '当前天气：东京 22°C 晴',
      getSkin: () => fakeSkin
    });

    // 3a. whisperModel fails -> automatically retries with chatModel
    nextReplyContent = '制作人别忘记喝水っす！';
    const wRes = await aiSvc.whisper({ petId: 'main', sleeping: false });
    assert.equal(wRes.text, '制作人别忘记喝水っす！');
    assert.equal(requests.length, 2);
    assert.equal(requests[0].model, 'broken-whisper-model');
    assert.equal(requests[1].model, 'chat-fallback-model');

    // 3b. validActions filtering + full-width colon directive parsing
    nextReplyContent = ' [MEME：idol_cheer] [ACTION：happy_pat] ';
    const chat1 = await aiSvc.chat({ petId: 'main', text: '表演一个动作！' });
    const sysPrompt = requests[2].messages[0].content;
    assert.ok(sysPrompt.includes('happy_pat'), 'interactive action must be allowed');
    assert.ok(sysPrompt.includes('idol_cheer'), 'interactive action must be allowed');
    for (const forbidden of ['sleep_start', 'sleep_loop', 'sleep_wake', 'walk', 'crab_walk', 'work_focus', 'work_error', 'balance_0', 'dangle', 'edge_peek']) {
      assert.ok(!sysPrompt.includes(forbidden), `system prompt must filter out ${forbidden}`);
    }
    // Stripped body is empty -> MUST NOT leak raw `[MEME：...]` tag!
    assert.equal(chat1.reply.text, '');
    assert.equal(chat1.reply.meme, 'idol_cheer');
    assert.equal(chat1.reply.action, 'happy_pat');

    // Direct parser test for both ASCII and full-width colons with empty body
    const parsedEmpty = parseReplyDirectives('[MEME:pout][ACTION：pout]', {
      validMemes: ['pout'],
      validActions: ['pout']
    });
    assert.equal(parsedEmpty.text, '');
    assert.equal(parsedEmpty.meme, 'pout');
    assert.equal(parsedEmpty.action, 'pout');

    // 3c. deleteRound keeps strict user/assistant alternation and persists
    nextReplyContent = '第一轮回答';
    await aiSvc.chat({ petId: 'main', text: '问题二' });
    nextReplyContent = '第三轮回答';
    await aiSvc.chat({ petId: 'main', text: '问题三' });

    const beforeDel = aiSvc.getHistory('main');
    assert.equal(beforeDel.length, 6);

    const afterDel = aiSvc.deleteRound('main', 1); // delete middle round ("问题二" + "第一轮回答")
    assert.equal(afterDel.length, 4);
    assert.deepEqual(afterDel.map((m) => m.role), ['user', 'assistant', 'user', 'assistant']);
    assert.equal(afterDel[0].text, '表演一个动作！');
    assert.equal(afterDel[2].text, '问题三');

    // Verify persistence across reload
    const reloadedAi = createAiService({ dataDir, getConfig: () => aiCfg, getSkin: () => fakeSkin });
    assert.equal(reloadedAi.getHistory('main').length, 4);
    assert.deepEqual(reloadedAi.getHistory('main').map((m) => m.role), ['user', 'assistant', 'user', 'assistant']);
  } finally {
    await closeServer(mockOpenAi);
    rmSync(dataDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 4. Todo Service Persistence & Single-Tick Anti-Drop Test
// ============================================================================
test('Todo service real persistence: 3 simultaneously due items pop one per tick without dropping, reopen resets reminders', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ktn-todo-int-'));
  try {
    const svc = createTodoService({ dataDir: dir });
    const base = Date.now();
    const t1 = svc.add({ text: '第一条最紧急', dueAt: new Date(base + 10 * 60_000).toISOString() });
    const t2 = svc.add({ text: '第二条次紧急', dueAt: new Date(base + 11 * 60_000).toISOString() });
    const t3 = svc.add({ text: '第三条再次之', dueAt: new Date(base + 12 * 60_000).toISOString() });

    // All 3 become due by base + 6m (each has 5m interval from createdAt)
    const dueTick = base + 6 * 60_000;

    // Tick 1: picks & marks ONLY t1
    const r1 = svc.pickNextDueReminder(dueTick, true);
    assert.equal(r1?.todo.id, t1.id);
    const snap1 = svc.list();
    assert.equal(snap1.find((t) => t.id === t1.id).lastRemindedAt, dueTick);
    assert.equal(snap1.find((t) => t.id === t2.id).lastRemindedAt, 0);
    assert.equal(snap1.find((t) => t.id === t3.id).lastRemindedAt, 0);

    // Reload from disk to verify real persistence
    const svcReloaded = createTodoService({ dataDir: dir });
    const r2 = svcReloaded.pickNextDueReminder(dueTick + 1000, true);
    assert.equal(r2?.todo.id, t2.id);

    const r3 = svcReloaded.pickNextDueReminder(dueTick + 2000, true);
    assert.equal(r3?.todo.id, t3.id);

    // Tick 4: all 3 reminded recently -> none due
    assert.equal(svcReloaded.pickNextDueReminder(dueTick + 3000, true), null);

    // Complete then reopen t1 -> reminder metadata cleared and persisted
    svcReloaded.update(t1.id, { done: true });
    svcReloaded.update(t1.id, { done: false });
    const svcFinal = createTodoService({ dataDir: dir });
    const reopened = svcFinal.list().find((t) => t.id === t1.id);
    assert.equal(reopened.done, false);
    assert.equal(reopened.lastRemindedAt, 0);
    assert.equal(reopened.lastRemindedTier, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// 5. Config Disaster Recovery & Multi-Monitor Coordinate Clamp Test
// ============================================================================
test('Config disaster recovery backs up corrupt config, blocks background overwrite, and clampHullPosition rescues unplugged monitor coords', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ktn-cfg-recover-'));
  try {
    const cfgPath = join(dir, 'config.json');
    const brokenContent = '{ "language": "zh", broken json !!!';
    writeFileSync(cfgPath, brokenContent, 'utf8');

    const store = createConfigStore(dir);
    assert.equal(store.isCorruptLoad(), true);

    // Backup file created with original corrupt content
    const backups = readdirSync(dir).filter((f) => f.startsWith('config.json.corrupt.'));
    assert.equal(backups.length, 1, 'expected config.json.corrupt.* backup file');
    assert.equal(readFileSync(join(dir, backups[0]), 'utf8'), brokenContent);

    // Background position update MUST NOT overwrite corrupt config.json
    store.update({ position: { space: 'hull', x: 320, y: 240 } }, { background: true });
    assert.equal(store.isCorruptLoad(), true);
    assert.equal(readFileSync(cfgPath, 'utf8'), brokenContent, 'background write must refuse to overwrite corrupt config.json');

    // Explicit user save clears corruptLoad and writes valid JSON
    store.update({ language: 'ja' });
    assert.equal(store.isCorruptLoad(), false);
    const saved = JSON.parse(readFileSync(cfgPath, 'utf8'));
    assert.equal(saved.language, 'ja');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // Multi-monitor unplug rescue: only primary display remains after left/top monitors unplugged
  const singleGeo = buildDesktopGeometry([
    {
      id: 1,
      scaleFactor: 1,
      bounds: { x: 0, y: 0, width: 1920, height: 1080 },
      workArea: { x: 0, y: 0, width: 1920, height: 1040 }
    }
  ], 1, 1);

  const fromLeftUnplugged = clampHullPosition(-1600, 420, 220, singleGeo);
  assert.deepEqual(fromLeftUnplugged, { x: 0, y: 420 });

  const fromTopUnplugged = clampHullPosition(640, -900, 220, singleGeo);
  assert.deepEqual(fromTopUnplugged, { x: 640, y: 0 });

  const fromFarBottomRight = clampHullPosition(3800, 2200, 220, singleGeo);
  assert.deepEqual(fromFarBottomRight, { x: 1700, y: 820 });
});

// ============================================================================
// 6. HTTP API + Lock TTL + Work Status + Redaction + Long-Poll Cleanup Test
// ============================================================================
test('HTTP API integration: lock TTL auto-release, token verification, work-status {state,task}, hook reset, waiter cleanup, secret redaction & todos sync', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ktn-http-int-'));
  const todoSvc = createTodoService({ dataDir: dir });

  const lockCalls = [];
  const workStatusCalls = [];
  const hookCalls = [];
  let todosChangedCount = 0;

  const secretConfig = {
    language: 'zh',
    ai: { apiKey: 'sk-supersecret123456', chatModel: 'deepseek-chat' },
    balance: { apiKey: 'bal-key987654321', customToken: 'tok-abcdef987654' }
  };

  const api = createHttpApiServer({
    host: '127.0.0.1',
    port: 0,
    handlers: {
      getState: () => ({ action: 'idle' }),
      setLock: (petId, lockId) => lockCalls.push({ petId, lockId }),
      triggerAction: () => {},
      say: () => {},
      setToy: () => {},
      selectSkin: (s) => ({ id: s }),
      handleWorkStatus: (payload) => workStatusCalls.push(payload),
      handleHook: (mapped) => hookCalls.push(mapped),
      todos: todoSvc,
      onTodosChanged: () => { todosChangedCount += 1; },
      getConfig: () => secretConfig,
      updateConfig: (patch) => ({ ...secretConfig, ...patch })
    }
  });

  const { port } = await api.start();
  const base = `http://127.0.0.1:${port}`;

  try {
    // 6a. /api/lock TTL expiry proactively invokes setLock(petId, null)
    const lockShort = await fetch(`${base}/api/lock?pet=pet_ttl`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ttlMs: 1000 })
    }).then((r) => r.json());
    assert.equal(lockShort.ok, true);
    assert.equal(lockCalls[lockCalls.length - 1].lockId, lockShort.lock);

    await new Promise((r) => setTimeout(r, 1180));
    const expiredCall = lockCalls.find((c) => c.petId === 'pet_ttl' && c.lockId === null);
    assert.ok(expiredCall, 'expected TTL timer to proactively call setLock(pet_ttl, null)');

    // 6b. /api/lock/release token verification
    const lockMain = await fetch(`${base}/api/lock?pet=main`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ttlMs: 10000 })
    }).then((r) => r.json());

    const badRelease = await fetch(`${base}/api/lock/release?pet=main&lock=wrong-token`, {
      method: 'POST',
      body: '{}'
    });
    assert.equal(badRelease.status, 409);
    const badJson = await badRelease.json();
    assert.equal(badJson.cause, 'mismatch');

    const goodRelease = await fetch(`${base}/api/lock/release?pet=main`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lock: lockMain.lock })
    });
    assert.equal(goodRelease.status, 200);
    assert.ok(lockCalls.some((c) => c.petId === 'main' && c.lockId === null));

    // 6c. /api/work-status supports dsh-pet { state: "error", task } without coercing to working
    const wsRes = await fetch(`${base}/api/work-status?pet=pet_2`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ state: 'error', task: '构建失败：缺少依赖' })
    });
    assert.equal(wsRes.status, 200);
    const wsJson = await wsRes.json();
    assert.equal(wsJson.level, 'error');
    assert.equal(workStatusCalls[0].level, 'error');
    assert.equal(workStatusCalls[0].text, '构建失败：缺少依赖');
    assert.equal(workStatusCalls[0].petId, 'pet_2');

    // 6d. /api/hook idle & reset set clearWorkStatus: true
    for (const ev of ['idle', 'reset']) {
      const hRes = await fetch(`${base}/api/hook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ event: ev })
      }).then((r) => r.json());
      assert.equal(hRes.ok, true);
      assert.equal(hRes.mapped.clearWorkStatus, true);
    }
    assert.equal(hookCalls[0].clearWorkStatus, true);
    assert.equal(hookCalls[1].clearWorkStatus, true);

    // 6e. /api/state long-poll disconnect cleans up waiter cleanly
    await new Promise((resolveDone) => {
      const req = http.request(
        { hostname: '127.0.0.1', port, path: '/api/state?since=99999&timeout=10000', method: 'GET' },
        () => {}
      );
      req.on('error', () => resolveDone());
      req.end();
      setTimeout(() => {
        req.destroy();
        setTimeout(resolveDone, 40);
      }, 40);
    });

    // 6f. GET /api/config redacts apiKey & customToken
    const cfgRes = await fetch(`${base}/api/config`).then((r) => r.json());
    assert.equal(cfgRes.ok, true);
    assert.ok(!cfgRes.config.ai.apiKey.includes('supersecret'));
    assert.ok(cfgRes.config.ai.apiKey.includes('***'));
    assert.ok(!cfgRes.config.balance.apiKey.includes('987654321'));
    assert.ok(cfgRes.config.balance.apiKey.includes('***'));
    assert.ok(!cfgRes.config.balance.customToken.includes('abcdef'));
    assert.ok(cfgRes.config.balance.customToken.includes('***'));

    // 6g. /api/todos POST / PATCH / DELETE all trigger onTodosChanged
    const created = await fetch(`${base}/api/todos`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'HTTP待办同步测试' })
    }).then((r) => r.json());
    assert.equal(todosChangedCount, 1);

    await fetch(`${base}/api/todos/${encodeURIComponent(created.todo.id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ done: true })
    });
    assert.equal(todosChangedCount, 2);

    await fetch(`${base}/api/todos/${encodeURIComponent(created.todo.id)}`, { method: 'DELETE' });
    assert.equal(todosChangedCount, 3);
  } finally {
    const t0 = Date.now();
    await api.stop();
    assert.ok(Date.now() - t0 < 1500, 'api.stop() should close promptly even after aborted long-poll');
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// 7. Animation / Physics / Particles P0 Regression Test
// ============================================================================
test('P0 regressions: particles clear on 0 count, animPlayer getVideoProgressFor & PNG timer, sm onTap force & glowstick loop, physics stopThrow/throwPower=0/collision', async () => {
  // 7a. particles.stepAndRender clears canvas even with 0 particles
  let clearCount = 0;
  const fakeCtx = {
    setTransform() {},
    save() {},
    restore() {},
    clearRect(x, y, w, h) {
      clearCount += 1;
      assert.equal(x, 0);
      assert.equal(y, 0);
      assert.equal(w, 400);
      assert.equal(h, 300);
    }
  };
  const fakeCanvas = { width: 400, height: 300, style: {}, getContext: () => fakeCtx };
  const ps = createParticleSystem(fakeCanvas);
  ps.stepAndRender(0.016);
  assert.equal(clearCount, 1, 'stepAndRender must clear canvas even when particles.length === 0');

  // 7b. animPlayer.getVideoProgressFor(actionId) returns null until front video actually reveals
  const makeMockClassList = () => {
    const set = new Set();
    return {
      add: (...cls) => cls.forEach((c) => set.add(c)),
      remove: (...cls) => cls.forEach((c) => set.delete(c)),
      contains: (c) => set.has(c)
    };
  };
  const makeMockVideo = () => {
    const listeners = new Map();
    return {
      hidden: true,
      loop: false,
      src: '',
      currentTime: 0,
      duration: 6,
      readyState: 0,
      paused: true,
      ended: false,
      classList: makeMockClassList(),
      addEventListener(type, fn) {
        listeners.set(type, fn);
      },
      removeEventListener(type, fn) {
        if (listeners.get(type) === fn) listeners.delete(type);
      },
      emit(type) {
        const fn = listeners.get(type);
        if (fn) fn();
      },
      load() {},
      pause() { this.paused = true; },
      play() { this.paused = false; return Promise.resolve(); },
      requestVideoFrameCallback(cb) { this._vfc = cb; }
    };
  };

  const videoA = makeMockVideo();
  const videoB = makeMockVideo();
  const imageEl = { hidden: true, src: '', onerror: null };
  const sheetCanvas = { hidden: true, getContext: () => ({}) };
  const proceduralEl = { hidden: true, innerHTML: '' };
  const endedActions = [];

  const animPlayer = createAnimPlayer({
    videoA,
    videoB,
    imageEl,
    sheetCanvas,
    proceduralEl,
    onClipEnded: (id) => endedActions.push(id)
  });

  // Skin with video 'walk' and PNG non-looping 'happy_pat'
  animPlayer.setSkin({
    id: 'test-skin',
    actions: {
      idle: { mode: 'video', videoUrl: 'ktn-skin://test/idle.webm', loop: false },
      walk: { mode: 'video', videoUrl: 'ktn-skin://test/walk.webm', loop: false },
      happy_pat: { mode: 'image', imageUrl: 'ktn-skin://test/happy_pat.png', loop: false, durationMs: 55 }
    }
  });

  // Start walk -> incoming is videoB (since activeVideoSlot starts as 'a'), not yet revealed!
  animPlayer.setAction('walk');
  assert.equal(animPlayer.getVideoProgressFor('walk'), null, 'must return null before walk video reveals to front');

  // Reveal videoB
  videoB.readyState = 4;
  videoB.currentTime = 3;
  videoB.duration = 6;
  videoB.emit('loadeddata');
  await new Promise((r) => setTimeout(r, 10));
  videoB._vfc?.();
  assert.equal(animPlayer.getVideoProgressFor('walk'), 0.5);
  assert.equal(animPlayer.getVideoProgressFor('idle'), null);

  // 7c. PNG durationMs fires onClipEnded automatically
  animPlayer.setAction('happy_pat');
  assert.equal(endedActions.includes('happy_pat'), false);
  await new Promise((r) => setTimeout(r, 95));
  assert.equal(endedActions.includes('happy_pat'), true, 'non-looping PNG action must trigger onClipEnded after durationMs');
  animPlayer.destroy();

  // 7d. State machine: onTap force-preempts bounce_dizzy & happy_pat; glowstick returns forceLoop: true
  let now = 10_000;
  const sm = createStateMachine({ clock: () => now, random: () => 0.1 });
  sm.onImpact(1500, ['bounce_dizzy'], true, 1200);
  assert.equal(sm.resolve().action, 'bounce_dizzy');

  const tapRes = sm.onTap(['happy_pat']);
  assert.equal(tapRes.kind, 'pat');
  assert.equal(sm.resolve().action, 'happy_pat', 'onTap must force-preempt higher-priority bounce_dizzy');
  sm.onClipEnded('happy_pat');

  sm.setToy('glowstick');
  sm.setToyEngaged(true);
  const glowRes = sm.resolve({ actions: { wave_glowstick: {} } });
  assert.equal(glowRes.action, 'wave_glowstick');
  assert.equal(glowRes.forceLoop, true, 'engaged glowstick must request forceLoop: true');

  // 7e. Physics: stopThrow, throwPower = 0, applyCollisionImpulse (fixed/dragging immunity + full separation)
  const phys = createPlushPhysics({
    x: 400,
    y: 300,
    size: 200,
    workArea: { x: 0, y: 0, width: 1280, height: 720 },
    physics: { throwPower: 1.0 }
  });
  phys.launch(900, -500);
  assert.equal(phys.getState().mode, 'throw');
  assert.equal(phys.stopThrow(), true);
  assert.equal(phys.getState().mode, 'idle');
  assert.equal(phys.getState().vx, 0);
  assert.equal(phys.getState().vy, 0);

  // throwPower = 0 must NOT be overwritten by `|| 1.0`
  const zeroPowerSling = slingshotVelocity(150, 0, 220, 0);
  assert.equal(zeroPowerSling.speed, 0);
  const zeroPhys = createPlushPhysics({
    x: 400,
    y: 300,
    size: 200,
    workArea: { x: 0, y: 0, width: 1280, height: 720 },
    physics: { throwPower: 0, throwThreshold: 100 }
  });
  assert.equal(zeroPhys.launch(900, -500).thrown, false);
  zeroPhys.beginDrag(500, 400, 1000);
  zeroPhys.updateDrag(700, 350, 1040);
  zeroPhys.updateDrag(900, 300, 1080);
  assert.equal(zeroPhys.endDrag(1090).thrown, false, 'throwPower=0 must prevent throwing on endDrag');

  // applyCollisionImpulse: fixedEnabled & dragging immunity + full separation
  zeroPhys.setFixedEnabled(true);
  const fixedRes = zeroPhys.applyCollisionImpulse(500, -200, 40, 0, { impactSpeed: 700 });
  assert.equal(fixedRes.applied, false);
  assert.equal(fixedRes.reason, 'fixed');

  zeroPhys.setFixedEnabled(false);
  zeroPhys.beginDrag(500, 400, 2000);
  const dragRes = zeroPhys.applyCollisionImpulse(500, -200, 40, 0, { impactSpeed: 700 });
  assert.equal(dragRes.applied, false);
  assert.equal(dragRes.reason, 'dragging');
  zeroPhys.endDrag(2050);

  const beforeX = zeroPhys.getState().x;
  const applied = zeroPhys.applyCollisionImpulse(420, -180, 48, 0, { impactSpeed: 800 });
  assert.equal(applied.applied, true);
  assert.equal(zeroPhys.getState().x, beforeX + 48);
  assert.equal(zeroPhys.getState().vx, 420);
  assert.equal(zeroPhys.getState().mode, 'throw');
});

// ============================================================================
// 8. Cross-Layer IPC / Preload Contract Static Consistency & Red-Line Guard
// ============================================================================
test('Cross-layer IPC/Preload contract is bidirectionally wired and casual edge_peek/turn red-line is untouched', () => {
  const preloadSrc = readFileSync(resolve('src/main/preload.cjs'), 'utf8');
  const indexSrc = readFileSync(resolve('src/main/index.mjs'), 'utf8');
  const wmSrc = readFileSync(resolve('src/main/window-manager.mjs'), 'utf8');
  const appSrc = readFileSync(resolve('src/renderer/app.mjs'), 'utf8');
  const chatSrc = readFileSync(resolve('src/renderer/chat.mjs'), 'utf8');
  const settingsSrc = readFileSync(resolve('src/renderer/settings.mjs'), 'utf8');

  // Preload exposes all required Phase 1 API methods & channels
  const requiredPreloadTokens = [
    'onBubbleAudio',
    'pet:bubble-audio',
    'onPowerPause',
    'pet:power-pause',
    'notifyChatReady',
    'chat:ready',
    'deleteChatRound',
    'chat:delete-round',
    'checkIrodoriHealth',
    'voice:irodori-health',
    'listIrodoriModels',
    'voice:irodori-models'
  ];
  for (const token of requiredPreloadTokens) {
    assert.ok(preloadSrc.includes(token), `preload.cjs missing required wiring token: ${token}`);
  }

  // Main process registers all new IPC channels
  for (const chan of ['chat:ready', 'chat:delete-round', 'voice:irodori-health', 'voice:irodori-models']) {
    assert.ok(indexSrc.includes(`'${chan}'`), `src/main/index.mjs missing IPC handler for ${chan}`);
  }

  // Window manager emits bubble-audio & power-pause and relays full collision payload
  assert.ok(wmSrc.includes("'pet:bubble-audio'"), 'window-manager.mjs missing pet:bubble-audio emitter');
  assert.ok(wmSrc.includes("'pet:power-pause'"), 'window-manager.mjs missing pet:power-pause emitter');
  assert.ok(
    /function relayCollision\(\{[^}]*sourcePetId[^}]*dx[^}]*dy/.test(wmSrc),
    'window-manager.mjs relayCollision must forward sourcePetId, dx, and dy'
  );

  // Renderers consume every new API method
  assert.ok(appSrc.includes('onBubbleAudio'), 'app.mjs must subscribe to onBubbleAudio');
  assert.ok(appSrc.includes('onPowerPause'), 'app.mjs must subscribe to onPowerPause');
  assert.ok(chatSrc.includes('notifyChatReady'), 'chat.mjs must call notifyChatReady');
  assert.ok(chatSrc.includes('deleteChatRound'), 'chat.mjs must call deleteChatRound');
  assert.ok(settingsSrc.includes('checkIrodoriHealth'), 'settings.mjs must call checkIrodoriHealth');
  assert.ok(settingsSrc.includes('listIrodoriModels'), 'settings.mjs must call listIrodoriModels');

  // Dedicated turn.webm asset & seamless turn flip wiring verification
  const casualSkin = JSON.parse(readFileSync(resolve('skins/casual/skin.json'), 'utf8'));
  assert.deepEqual(casualSkin.pools.turn, ['turn'], 'casual skin pools.turn must use dedicated ["turn"]');
  assert.equal(casualSkin.actions.turn.video, 'turn.webm');
  assert.equal(existsSync(resolve('skins/casual/assets/turn.webm')), true, 'turn.webm asset must exist on disk');
  assert.equal(casualSkin.actions.edge_peek.video, 'edge_peek.webm');
  assert.equal(casualSkin.actions.edge_peek.image, 'edge_peek.png');
  assert.ok(
    appSrc.includes('holdTurnFlip'),
    'app.mjs must defer visual flip while turn.webm last frame is still swapping to next video'
  );
  assert.equal(existsSync(resolve('skins/casual/skin.json')), true);
});

// ============================================================================
// 9. Irodori-Manager Real-Process Lifecycle & Auto-Start Integration Test
// ============================================================================
test('Irodori-Manager real-process integration: external-running guard, non-blocking spawn, re-entrancy dedup, clean stop & IPC wiring', async () => {
  // 9a. Default sibling path resolution & environment variable overrides
  const fakeBase = resolve('d:/fake-root/ktn_nuinui_vpet');
  const prevEnvPy = process.env.IRODORI_PYTHON;
  const prevEnvScript = process.env.IRODORI_SERVER_SCRIPT;
  try {
    delete process.env.IRODORI_PYTHON;
    delete process.env.IRODORI_SERVER_SCRIPT;
    const defPaths = resolveDefaultIrodoriPaths(fakeBase);
    assert.ok(
      defPaths.pythonPath.replace(/\\/g, '/').endsWith('/Gakumas/Irodori-TTS/.venv/Scripts/python.exe') ||
      defPaths.pythonPath.replace(/\\/g, '/').endsWith('/Gakumas/Irodori-TTS/.venv/bin/python'),
      `unexpected default pythonPath: ${defPaths.pythonPath}`
    );
    assert.ok(
      defPaths.serverScript.replace(/\\/g, '/').endsWith('/Gakumas/tools/irodori_tts/server_fastapi.py'),
      `unexpected default serverScript: ${defPaths.serverScript}`
    );

    process.env.IRODORI_PYTHON = 'C:/custom/python.exe';
    process.env.IRODORI_SERVER_SCRIPT = 'C:/custom/server_fastapi.py';
    const envPaths = resolveDefaultIrodoriPaths(fakeBase);
    assert.equal(envPaths.pythonPath, 'C:/custom/python.exe');
    assert.equal(envPaths.serverScript, 'C:/custom/server_fastapi.py');
  } finally {
    if (prevEnvPy === undefined) delete process.env.IRODORI_PYTHON;
    else process.env.IRODORI_PYTHON = prevEnvPy;
    if (prevEnvScript === undefined) delete process.env.IRODORI_SERVER_SCRIPT;
    else process.env.IRODORI_SERVER_SCRIPT = prevEnvScript;
  }

  const tmpDir = mkdtempSync(join(tmpdir(), 'ktn-irodori-mgr-'));
  const silentLogger = { info() {}, warn() {}, error() {} };

  // 9b. Existing healthy external server -> external-running, never spawn, stop() leaves it alive
  const externalServer = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', engine: 'irodori-tts-v5-small', device: 'cuda', models: ['fktn'] }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const { baseUrl: extUrl } = await listenServer(externalServer);
  const sentinelFile = join(tmpDir, 'should-not-spawn.flag');
  const trapScript = join(tmpDir, 'trap-spawn.mjs');
  writeFileSync(
    trapScript,
    `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(sentinelFile)}, 'SPAWNED');\n`,
    'utf8'
  );

  try {
    const extManager = createIrodoriManager({
      baseDir: tmpDir,
      logger: silentLogger,
      probeTimeoutMs: 1500,
      pollIntervalMs: 100,
      startupTimeoutMs: 5000
    });

    const extStatus = await extManager.ensureStarted({
      irodoriUrl: extUrl,
      irodoriPythonPath: process.execPath,
      irodoriServerScript: trapScript
    });
    assert.equal(extStatus.state, 'external-running');
    assert.equal(extStatus.managedByApp, false);
    assert.equal(extStatus.pid, null);
    assert.deepEqual(extStatus.models, ['fktn']);
    assert.equal(existsSync(sentinelFile), false, 'must NEVER spawn child when /health is already ok');

    await extManager.stop();
    const stillAliveRes = await fetch(`${extUrl}/health`, { signal: AbortSignal.timeout(1500) });
    assert.equal(stillAliveRes.status, 200);
    const stillAliveJson = await stillAliveRes.json();
    assert.equal(stillAliveJson.status, 'ok', 'stop() must NOT kill externally started server');
  } finally {
    await closeServer(externalServer);
  }

  // 9c. Real spawned child process: non-blocking start, concurrent re-entrancy dedup, running, and full process kill on stop()
  const probePortServer = http.createServer();
  const { port: freePort } = await listenServer(probePortServer);
  await closeServer(probePortServer);
  const managedUrl = `http://127.0.0.1:${freePort}`;

  const mockServerScript = join(tmpDir, 'mock-irodori-server.mjs');
  writeFileSync(
    mockServerScript,
    [
      "import http from 'node:http';",
      "const host = process.env.IRODORI_HOST || '127.0.0.1';",
      "const port = Number(process.env.IRODORI_PORT || 0);",
      "console.log('[mock-irodori] booting on ' + host + ':' + port);",
      "const srv = http.createServer((req, res) => {",
      "  if (req.method === 'GET' && req.url === '/health') {",
      "    res.writeHead(200, { 'Content-Type': 'application/json' });",
      "    res.end(JSON.stringify({ status: 'ok', engine: 'irodori-tts-v5-small', device: 'cpu', models: ['fktn', 'hski'] }));",
      "    return;",
      "  }",
      "  res.writeHead(404); res.end();",
      "});",
      "setTimeout(() => {",
      "  srv.listen(port, host, () => console.log('[mock-irodori] ready'));",
      "}, 120);"
    ].join('\n'),
    'utf8'
  );

  const mgr = createIrodoriManager({
    baseDir: tmpDir,
    logger: silentLogger,
    probeTimeoutMs: 1000,
    pollIntervalMs: 100,
    startupTimeoutMs: 10_000
  });

  try {
    const voiceCfg = {
      irodoriUrl: managedUrl,
      irodoriPythonPath: process.execPath,
      irodoriServerScript: mockServerScript
    };

    // Concurrent calls share the exact same startup Promise (re-entrancy dedup)
    const p1 = mgr.ensureStarted(voiceCfg);
    const p2 = mgr.ensureStarted(voiceCfg);
    assert.strictEqual(p1, p2, 'concurrent ensureStarted calls must reuse the same Promise');

    const started = await p1;
    assert.equal(started.state, 'running');
    assert.equal(started.managedByApp, true);
    assert.ok(Number.isInteger(started.pid) && started.pid > 0, `expected positive pid, got ${started.pid}`);
    assert.deepEqual(started.models, ['fktn', 'hski']);
    assert.ok(started.recentLogs.some((line) => line.includes('[mock-irodori] ready')));

    const spawnedPid = started.pid;

    // Re-calling ensureStarted while running keeps managed state and same PID
    const secondCall = await mgr.ensureStarted(voiceCfg);
    assert.equal(secondCall.state, 'running');
    assert.equal(secondCall.managedByApp, true);
    assert.equal(secondCall.pid, spawnedPid);

    // Stop kills managed child cleanly
    const stopped = await mgr.stop();
    assert.equal(stopped.state, 'stopped');
    assert.equal(stopped.managedByApp, false);
    assert.equal(stopped.pid, null);

    // Confirm process is dead and port no longer responds
    let pidAlive = false;
    try {
      process.kill(spawnedPid, 0);
      pidAlive = true;
    } catch (err) {
      pidAlive = err?.code === 'EPERM';
    }
    assert.equal(pidAlive, false, `managed child PID ${spawnedPid} must be terminated after stop()`);
    await assert.rejects(() => fetch(`${managedUrl}/health`, { signal: AbortSignal.timeout(800) }));

    // 9d. Missing script yields clear error status without crashing
    const missingRes = await mgr.ensureStarted({
      irodoriUrl: managedUrl,
      irodoriPythonPath: process.execPath,
      irodoriServerScript: join(tmpDir, 'does-not-exist.py')
    });
    assert.equal(missingRes.state, 'error');
    assert.equal(missingRes.managedByApp, false);
    assert.match(String(missingRes.lastError || ''), /未找到/);

    // 9e. Static IPC & config wiring checks for auto-start feature
    const constantsSrc = readFileSync(resolve('src/core/constants.mjs'), 'utf8');
    const preloadSrc = readFileSync(resolve('src/main/preload.cjs'), 'utf8');
    const indexSrc = readFileSync(resolve('src/main/index.mjs'), 'utf8');
    const settingsHtml = readFileSync(resolve('src/renderer/settings.html'), 'utf8');
    const settingsJs = readFileSync(resolve('src/renderer/settings.mjs'), 'utf8');

    assert.ok(constantsSrc.includes('autoStartIrodori: true'));
    assert.ok(constantsSrc.includes('irodoriPythonPath'));
    assert.ok(constantsSrc.includes('irodoriServerScript'));
    assert.ok(preloadSrc.includes('startIrodoriServer'));
    assert.ok(preloadSrc.includes('voice:irodori-start'));
    assert.ok(preloadSrc.includes('getIrodoriStatus'));
    assert.ok(preloadSrc.includes('voice:irodori-status'));
    assert.ok(indexSrc.includes("'voice:irodori-start'"));
    assert.ok(indexSrc.includes("'voice:irodori-status'"));
    assert.ok(indexSrc.includes('managerStatus'));
    assert.ok(settingsHtml.includes('v-irodori-autostart'));
    assert.ok(settingsHtml.includes('start-irodori-btn'));
    assert.ok(settingsJs.includes('startIrodoriServer'));
    assert.ok(settingsJs.includes('getIrodoriStatus'));
  } finally {
    await mgr.stop();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
