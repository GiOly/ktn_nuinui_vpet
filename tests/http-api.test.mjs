import assert from 'node:assert/strict';
import test from 'node:test';
import { createHttpApiServer } from '../src/main/http-api.mjs';

test('local HTTP API serves health, state, action, say, toy, and hook endpoints', async () => {
  const calls = [];
  const api = createHttpApiServer({
    host: '127.0.0.1',
    port: 0, // ephemeral port
    handlers: {
      getState: () => ({ action: 'idle', skin: 'casual', activeToy: 'none' }),
      triggerAction: (p) => calls.push(['action', p]),
      say: (p) => calls.push(['say', p]),
      setToy: (t) => calls.push(['toy', t]),
      selectSkin: (s) => {
        calls.push(['skin', s]);
        return { id: s };
      },
      handleHook: (m) => calls.push(['hook', m])
    }
  });

  const { port } = await api.start();
  const base = `http://127.0.0.1:${port}`;

  try {
    const health = await fetch(`${base}/api/health`).then(r => r.json());
    assert.equal(health.ok, true);

    const state = await fetch(`${base}/api/state`).then(r => r.json());
    assert.equal(state.state.skin, 'casual');

    const toyRes = await fetch(`${base}/api/toy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ toy: 'coin' })
    }).then(r => r.json());
    assert.equal(toyRes.ok, true);
    assert.equal(toyRes.toy, 'coin');

    const hookRes = await fetch(`${base}/api/hook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ event: 'done', message: '完成啦！' })
    }).then(r => r.json());
    assert.equal(hookRes.ok, true);
    assert.equal(hookRes.mapped.action, 'happy_pat');

    const badToy = await fetch(`${base}/api/toy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ toy: 'invalid' })
    });
    assert.equal(badToy.status, 400);

    assert.equal(calls.length, 2);
  } finally {
    await api.stop();
  }
});
