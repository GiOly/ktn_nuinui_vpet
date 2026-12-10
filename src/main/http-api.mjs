/**
 * Localhost-only HTTP & Hook integration API aligned with dsh-pet's HTTP contract.
 * Supports:
 *   - GET  /api/health
 *   - GET  /api/state (?since=<counter>&timeout=<ms> long-polling up to 10s)
 *   - POST /api/lock?pet=       & POST /api/lock/release?pet=
 *   - POST /api/say             & POST /api/broadcast?pet= (& ?lock=)
 *   - POST /api/whisper?pet=
 *   - GET/POST/DELETE /api/chat?pet=
 *   - POST /api/action & POST /api/anim?pet=
 *   - POST /api/position?pet=   & POST /api/throw?pet=
 *   - POST /api/sleep?pet=      & POST /api/wake?pet=
 *   - POST /api/toy             & POST /api/skin
 *   - POST/DELETE /api/work-status
 *   - POST /api/balance         & POST /api/environment
 *   - GET/POST/PATCH/DELETE /api/todos
 *   - POST /api/voice/speak     & GET /api/voice/voices
 *   - GET/PUT /api/config
 *   - POST /api/hook            (Antigravity / agent lifecycle adapter)
 */

import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { DEFAULT_HTTP_HOST, DEFAULT_HTTP_PORT, WORK_STATUS_LEVELS } from '../core/constants.mjs';

const MAX_BODY_BYTES = 512 * 1024;

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error('Payload too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function maskSecret(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed) return '';
  if (trimmed.length <= 6) return '***';
  return `${trimmed.slice(0, 3)}***${trimmed.slice(-3)}`;
}

export function redactConfigSecrets(cfg) {
  if (!cfg || typeof cfg !== 'object') return cfg;
  const copy = structuredClone(cfg);
  if (copy.ai && typeof copy.ai === 'object' && 'apiKey' in copy.ai) {
    copy.ai.apiKey = maskSecret(copy.ai.apiKey);
  }
  if (copy.balance && typeof copy.balance === 'object') {
    if ('apiKey' in copy.balance) copy.balance.apiKey = maskSecret(copy.balance.apiKey);
    if ('customToken' in copy.balance) copy.balance.customToken = maskSecret(copy.balance.customToken);
  }
  return copy;
}

export function normalizeWorkStatusLevel(raw) {
  const val = String(raw || '').trim().toLowerCase();
  if (!val) return 'working';
  if (WORK_STATUS_LEVELS.includes(val)) return val;
  switch (val) {
    case 'idle':
    case 'reset':
    case 'clear':
      return 'idle';
    case 'turn_start':
      return 'thinking';
    case 'coding':
    case 'tool_start':
    case 'tool_call':
    case 'running':
    case 'busy':
      return 'working';
    case 'tool_result':
      return 'result';
    case 'approval':
    case 'confirm':
      return 'waiting';
    case 'done':
    case 'completed':
    case 'ok':
      return 'success';
    case 'failed':
    case 'fail':
    case 'err':
      return 'error';
    default:
      return 'working';
  }
}

export function mapHookEventToCommand(body = {}) {
  const event = String(body.event || body.state || '').toLowerCase();
  const message =
    (typeof body.message === 'string' && body.message.trim() ? body.message.trim() : null) ||
    (typeof body.task === 'string' && body.task.trim() ? body.task.trim() : null);

  switch (event) {
    case 'thinking':
    case 'turn_start':
      return { level: 'thinking', levelIdx: 0, action: 'work_focus', oneShot: false, durationMs: Number(body.durationMs) || 8000, text: message };
    case 'coding':
    case 'working':
    case 'tool_start':
    case 'tool_call':
      return { level: 'working', levelIdx: 1, action: 'work_focus', oneShot: false, durationMs: Number(body.durationMs) || 8000, text: message };
    case 'result':
    case 'tool_result':
      return { level: 'result', levelIdx: 2, action: 'idle_wave', oneShot: false, durationMs: Number(body.durationMs) || 5000, text: message };
    case 'waiting':
    case 'approval':
      return { level: 'waiting', levelIdx: 3, action: 'edge_peek', oneShot: false, durationMs: Number(body.durationMs) || 12000, text: message };
    case 'done':
    case 'completed':
    case 'success':
      return { level: 'success', levelIdx: 4, action: 'happy_pat', oneShot: true, durationMs: Number(body.durationMs) || 4000, text: message };
    case 'error':
    case 'failed':
      return { level: 'error', levelIdx: 5, action: 'pout', oneShot: true, durationMs: Number(body.durationMs) || 4000, text: message };
    case 'idle':
    case 'reset':
      return { level: 'idle', levelIdx: -1, action: 'idle', oneShot: false, clearWorkStatus: true, text: message };
    default:
      return {
        level: 'external',
        levelIdx: -1,
        action: typeof body.action === 'string' ? body.action : 'happy_pat',
        oneShot: body.oneShot !== false,
        durationMs: Number(body.durationMs) || 3000,
        text: message
      };
  }
}

export function createHttpApiServer({
  host = DEFAULT_HTTP_HOST,
  port = DEFAULT_HTTP_PORT,
  handlers
}) {
  let stateCounter = 1;
  const waiters = new Set();
  const locks = new Map(); // petId -> { id, expiresAt, cause }

  function bumpState() {
    stateCounter += 1;
    for (const wake of waiters) wake();
    waiters.clear();
  }

  function clearLockTimer(lk) {
    if (lk?.timer) {
      clearTimeout(lk.timer);
      lk.timer = null;
    }
  }

  function expireLock(petId, lk) {
    if (!lk || lk.released) return;
    clearLockTimer(lk);
    lk.expired = true;
    lk.released = true;
    lk.cause = 'expired';
    handlers.setLock?.(petId, null);
    bumpState();
  }

  function getActiveLock(petId) {
    const lk = locks.get(petId);
    if (!lk) return null;
    if (lk.released) return null;
    if (Date.now() >= lk.expiresAt) {
      expireLock(petId, lk);
      return null;
    }
    return lk;
  }

  function verifyLock(petId, providedLock) {
    const active = getActiveLock(petId);
    if (!active) {
      if (providedLock) {
        const prev = locks.get(petId);
        return { ok: false, status: 409, error: 'lock-lost', cause: prev?.cause || 'expired' };
      }
      return { ok: true };
    }
    if (!providedLock) {
      return { ok: false, status: 423, error: 'lock-required' };
    }
    if (providedLock !== active.id) {
      return { ok: false, status: 409, error: 'lock-lost', cause: 'mismatch' };
    }
    return { ok: true };
  }

  function releaseLock(petId, cause = 'released', providedLock = null) {
    const active = getActiveLock(petId);
    if (providedLock) {
      if (!active) {
        const prev = locks.get(petId);
        return { ok: false, status: 409, error: 'lock-lost', cause: prev?.cause || 'expired' };
      }
      if (providedLock !== active.id) {
        return { ok: false, status: 409, error: 'lock-lost', cause: 'mismatch' };
      }
    }
    if (active && !active.released) {
      clearLockTimer(active);
      active.released = true;
      active.cause = cause;
      handlers.setLock?.(petId, null);
      bumpState();
    }
    return { ok: true };
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${host}:${port}`);
    const pathname = url.pathname.replace(/\/+$/, '') || '/';
    const explicitPetId = url.searchParams.get('pet') || null;
    const petId = explicitPetId || handlers.getDefaultPetId?.() || 'main';
    const lockParam = url.searchParams.get('lock') || null;

    try {
      if (req.method === 'GET' && (pathname === '/api/health' || pathname === '/health')) {
        return sendJson(res, 200, { ok: true, app: 'ktn-nuinui-vpet', version: '0.2.0' });
      }

      if (req.method === 'GET' && pathname === '/api/state') {
        const since = Number(url.searchParams.get('since'));
        const timeout = Math.min(10_000, Math.max(0, Number(url.searchParams.get('timeout')) || 0));
        if (Number.isFinite(since) && since >= stateCounter && timeout > 0) {
          await new Promise((resolve) => {
            let settled = false;
            const onResClose = () => {
              if (!res.writableEnded) done();
            };
            const onReqClose = () => {
              if (req.aborted || req.destroyed || req.socket?.destroyed) done();
            };
            const done = () => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              waiters.delete(done);
              res.removeListener('close', onResClose);
              req.removeListener('aborted', onResClose);
              req.removeListener('close', onReqClose);
              resolve();
            };
            const timer = setTimeout(done, timeout);
            waiters.add(done);
            res.once('close', onResClose);
            req.once('aborted', onResClose);
            req.once('close', onReqClose);
          });
          if (res.writableEnded || req.aborted || req.destroyed) return;
        }
        return sendJson(res, 200, {
          ok: true,
          counter: stateCounter,
          state: handlers.getState()
        });
      }

      // Occupancy lock
      if (req.method === 'POST' && pathname === '/api/lock') {
        const body = await readJsonBody(req);
        const existing = getActiveLock(petId);
        if (existing) {
          return sendJson(res, 409, { ok: false, error: 'already-locked' });
        }
        const ttlMs = Math.min(120_000, Math.max(1000, Number(body.ttlMs) || 30_000));
        const id = randomUUID();
        const expiresAt = Date.now() + ttlMs;
        const lk = { id, expiresAt, released: false, expired: false, cause: null, timer: null };
        lk.timer = setTimeout(() => {
          if (locks.get(petId) === lk) {
            expireLock(petId, lk);
          }
        }, ttlMs);
        lk.timer.unref?.();
        locks.set(petId, lk);
        handlers.setLock?.(petId, id);
        bumpState();
        return sendJson(res, 200, { ok: true, lock: id, expiresAt });
      }

      if (req.method === 'POST' && pathname === '/api/lock/release') {
        const body = await readJsonBody(req);
        const providedLock = lockParam || (typeof body.lock === 'string' && body.lock.trim() ? body.lock.trim() : null);
        const released = releaseLock(petId, 'released', providedLock);
        if (!released.ok) {
          return sendJson(res, released.status, { ok: false, error: released.error, cause: released.cause });
        }
        return sendJson(res, 200, { ok: true });
      }

      // Actions / animations
      if (req.method === 'POST' && (pathname === '/api/action' || pathname === '/api/anim')) {
        const check = verifyLock(petId, lockParam);
        if (!check.ok) return sendJson(res, check.status, { ok: false, error: check.error, cause: check.cause });
        const body = await readJsonBody(req);
        const action = body.action || body.name;
        if (!action || typeof action !== 'string') {
          return sendJson(res, 400, { ok: false, error: 'Missing string field: action' });
        }
        handlers.triggerAction({
          petId,
          action,
          oneShot: body.oneShot !== false,
          durationMs: Number.isFinite(body.durationMs) ? body.durationMs : undefined
        });
        bumpState();
        return sendJson(res, 200, { ok: true });
      }

      // Position & native throw
      if (req.method === 'POST' && pathname === '/api/position') {
        const check = verifyLock(petId, lockParam);
        if (!check.ok) return sendJson(res, check.status, { ok: false, error: check.error, cause: check.cause });
        const body = await readJsonBody(req);
        if (!Number.isFinite(body.x) || !Number.isFinite(body.y)) {
          return sendJson(res, 400, { ok: false, error: 'Numeric x and y are required' });
        }
        handlers.setPosition?.({ petId, x: body.x, y: body.y });
        bumpState();
        return sendJson(res, 200, { ok: true });
      }

      if (req.method === 'POST' && pathname === '/api/throw') {
        const check = verifyLock(petId, lockParam);
        if (!check.ok) return sendJson(res, check.status, { ok: false, error: check.error, cause: check.cause });
        const body = await readJsonBody(req);
        handlers.throwPet?.({ petId, vx: Number(body.vx) || 600, vy: Number(body.vy) || -800 });
        bumpState();
        return sendJson(res, 200, { ok: true });
      }

      // Sleep / wake
      if (req.method === 'POST' && pathname === '/api/sleep') {
        handlers.setSleep?.({ petId, sleeping: true });
        bumpState();
        return sendJson(res, 200, { ok: true });
      }
      if (req.method === 'POST' && pathname === '/api/wake') {
        handlers.setSleep?.({ petId, sleeping: false });
        bumpState();
        return sendJson(res, 200, { ok: true });
      }

      // Speech / broadcast
      if (req.method === 'POST' && (pathname === '/api/say' || pathname === '/api/broadcast')) {
        const check = verifyLock(petId, lockParam);
        if (!check.ok) return sendJson(res, check.status, { ok: false, error: check.error, cause: check.cause });
        const body = await readJsonBody(req);
        if (!body.text || typeof body.text !== 'string') {
          return sendJson(res, 400, { ok: false, error: 'Missing string field: text' });
        }
        await handlers.say({
          petId,
          text: body.text,
          durationMs: Number.isFinite(body.durationMs) ? body.durationMs : 4200,
          action: typeof body.action === 'string' ? body.action : undefined,
          speak: Boolean(body.speak),
          style: typeof body.style === 'string' ? body.style : undefined,
          mood: typeof body.mood === 'string' ? body.mood : undefined
        });
        bumpState();
        return sendJson(res, 200, { ok: true });
      }

      // AI Whisper & Chat
      if (req.method === 'POST' && pathname === '/api/whisper') {
        if (!handlers.whisper) return sendJson(res, 501, { ok: false, error: 'not-implemented' });
        const result = await handlers.whisper({ petId });
        bumpState();
        return sendJson(res, 200, { ok: true, ...result });
      }

      if (pathname === '/api/chat') {
        if (req.method === 'GET') {
          return sendJson(res, 200, { ok: true, history: handlers.getChatHistory?.(petId) || [] });
        }
        if (req.method === 'DELETE') {
          const history = handlers.clearChatHistory?.(petId) || [];
          bumpState();
          return sendJson(res, 200, { ok: true, history });
        }
        if (req.method === 'POST') {
          const body = await readJsonBody(req);
          if (!body.text && !body.imageDataUrl) {
            return sendJson(res, 400, { ok: false, error: 'Missing text or imageDataUrl' });
          }
          const result = await handlers.chat({ petId, text: body.text || '', imageDataUrl: body.imageDataUrl || null });
          if (result?.error) {
            return sendJson(res, 400, { ok: false, error: result.error });
          }
          bumpState();
          return sendJson(res, 200, { ok: true, ...result });
        }
      }

      // Toys & Skins
      if (req.method === 'POST' && pathname === '/api/toy') {
        const body = await readJsonBody(req);
        const toy = body.toy;
        if (!['coin', 'glowstick', 'none'].includes(toy)) {
          return sendJson(res, 400, { ok: false, error: 'toy must be "coin", "glowstick", or "none"' });
        }
        handlers.setToy(toy);
        bumpState();
        return sendJson(res, 200, { ok: true, toy });
      }

      if (req.method === 'POST' && pathname === '/api/skin') {
        const body = await readJsonBody(req);
        if (!body.skin || typeof body.skin !== 'string') {
          return sendJson(res, 400, { ok: false, error: 'Missing string field: skin' });
        }
        const loaded = handlers.selectSkin(body.skin, petId);
        bumpState();
        return sendJson(res, 200, { ok: true, skin: loaded.id });
      }

      // Work status & generic Hook
      if (pathname === '/api/work-status') {
        if (req.method === 'DELETE') {
          await handlers.handleWorkStatus?.({ petId: explicitPetId, level: 'idle', text: null });
          bumpState();
          return sendJson(res, 200, { ok: true });
        }
        if (req.method === 'POST') {
          const body = await readJsonBody(req);
          const rawLevel = body.level !== undefined ? body.level : body.state;
          const level = normalizeWorkStatusLevel(rawLevel);
          const text =
            (typeof body.text === 'string' && body.text.trim() ? body.text : null) ||
            (typeof body.task === 'string' && body.task.trim() ? body.task : null);
          await handlers.handleWorkStatus?.({
            petId: explicitPetId,
            level,
            text,
            notify: body.notify !== false
          });
          bumpState();
          return sendJson(res, 200, { ok: true, level });
        }
      }

      if (req.method === 'POST' && pathname === '/api/hook') {
        const body = await readJsonBody(req);
        const mapped = mapHookEventToCommand(body);
        await handlers.handleHook?.({ ...mapped, petId: explicitPetId });
        bumpState();
        return sendJson(res, 200, { ok: true, mapped });
      }

      // Weather & Balance
      if (req.method === 'POST' && pathname === '/api/environment') {
        const body = await readJsonBody(req);
        const result = await handlers.queryWeather?.(body.city ?? null, petId);
        bumpState();
        return sendJson(res, 200, { ok: true, environment: result });
      }

      if (req.method === 'POST' && pathname === '/api/balance') {
        const provider = url.searchParams.get('provider') || null;
        const result = await handlers.queryBalance?.(provider, petId);
        bumpState();
        return sendJson(res, 200, { ok: true, balance: result });
      }

      // Todos CRUD
      if (pathname === '/api/todos') {
        if (req.method === 'GET') {
          return sendJson(res, 200, { ok: true, todos: handlers.todos?.list() || [] });
        }
        if (req.method === 'POST') {
          const body = await readJsonBody(req);
          const created = handlers.todos?.add({ text: body.text, dueAt: body.dueAt || null });
          handlers.onTodosChanged?.();
          bumpState();
          return sendJson(res, 200, { ok: true, todo: created });
        }
      }

      if (pathname.startsWith('/api/todos/')) {
        const todoId = decodeURIComponent(pathname.slice('/api/todos/'.length));
        if (req.method === 'PATCH') {
          const body = await readJsonBody(req);
          const updated = handlers.todos?.update(todoId, body);
          if (!updated) return sendJson(res, 404, { ok: false, error: 'Todo not found' });
          handlers.onTodosChanged?.();
          bumpState();
          return sendJson(res, 200, { ok: true, todo: updated });
        }
        if (req.method === 'DELETE') {
          handlers.todos?.remove(todoId);
          handlers.onTodosChanged?.();
          bumpState();
          return sendJson(res, 200, { ok: true });
        }
      }

      // Voice
      if (req.method === 'GET' && pathname === '/api/voice/voices') {
        return sendJson(res, 200, { ok: true, voices: handlers.listVoices?.() || [] });
      }
      if (req.method === 'POST' && pathname === '/api/voice/speak') {
        const body = await readJsonBody(req);
        if (!body.text) return sendJson(res, 400, { ok: false, error: 'Missing text' });
        const audio = await handlers.speakVoice?.({
          text: body.text,
          voiceName: body.voiceName,
          provider: body.provider,
          style: body.style,
          mood: body.mood
        });
        if (!audio) {
          return sendJson(res, 503, { ok: false, error: 'Voice synthesis unavailable' });
        }
        const mime = audio.mimeType || audio.mime || 'audio/wav';
        const dataUrl = audio.audioDataUrl || audio.dataUrl || null;
        let bytes = audio.buffer?.length || 0;
        if (!bytes && typeof dataUrl === 'string') {
          const comma = dataUrl.indexOf(',');
          if (comma >= 0) bytes = Buffer.from(dataUrl.slice(comma + 1), 'base64').length;
        }
        return sendJson(res, 200, {
          ok: true,
          cached: Boolean(audio.cached),
          mime,
          provider: audio.provider || null,
          bytes
        });
      }

      // Config
      if (pathname === '/api/config') {
        if (req.method === 'GET') {
          return sendJson(res, 200, { ok: true, config: redactConfigSecrets(handlers.getConfig?.()) });
        }
        if (req.method === 'PUT') {
          const body = await readJsonBody(req);
          const next = await handlers.updateConfig?.(body);
          bumpState();
          return sendJson(res, 200, { ok: true, config: redactConfigSecrets(next) });
        }
      }

      return sendJson(res, 404, { ok: false, error: 'Not found' });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err?.message || 'Bad request' });
    }
  });

  return {
    server,
    bumpState,
    releaseLock,
    start() {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.removeListener('error', reject);
          const addr = server.address();
          resolve({ host, port: typeof addr === 'object' && addr ? addr.port : port });
        });
      });
    },
    stop() {
      return new Promise((resolve) => {
        for (const wake of waiters) wake();
        waiters.clear();
        for (const lk of locks.values()) {
          clearLockTimer(lk);
        }
        if (!server.listening) return resolve();
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    }
  };
}
