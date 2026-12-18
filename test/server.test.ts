import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { setup } from './helpers.ts';
import { createAppServer } from '../src/server.ts';

const env = setup([{ key: 'W-1', summary: 'web' }]);
env.cfg.server.port = 40000 + Math.floor(Math.random() * 10000);
const server = createAppServer(env.orch);
await new Promise((r) => server.once('listening', r));
after(() => server.close());
const port = env.cfg.server.port;

function req(method: string, path: string, opts: { body?: unknown; headers?: Record<string, string> } = {}): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const r = request({ host: '127.0.0.1', port, method, path, headers: { host: `127.0.0.1:${port}`, 'content-type': 'application/json', ...opts.headers } }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => {
        let body: any = data;
        try { body = JSON.parse(data); } catch {}
        resolve({ status: res.statusCode!, body });
      });
    });
    r.on('error', reject);
    if (opts.body !== undefined) r.write(JSON.stringify(opts.body));
    r.end();
  });
}
const post = (path: string, body: unknown = {}) => req('POST', path, { body, headers: { 'x-auto-engineer': '1' } });

test('serves the dashboard and state', async () => {
  const ui = await req('GET', '/');
  assert.equal(ui.status, 200);
  assert.match(ui.body, /auto-engineer/);
  await env.orch.sync();
  const s = await req('GET', '/api/state');
  assert.equal(s.body.tickets[0].key, 'W-1');
});

test('rejects foreign Host headers (DNS rebinding) and POSTs without the CSRF header', async () => {
  assert.equal((await req('GET', '/api/state', { headers: { host: 'evil.com' } })).status, 403);
  assert.equal((await req('POST', '/api/control', { body: { action: 'pause' } })).status, 403);
  assert.equal(env.store.state.runtime.paused, false);
});

test('controls, ticket actions and answering via the API', async () => {
  assert.equal((await post('/api/control', { action: 'pause' })).status, 200);
  assert.equal(env.store.state.runtime.paused, true);
  assert.equal((await post('/api/control', { action: 'bogus' })).status, 400);
  assert.equal((await post('/api/tickets/W-1/note', { text: 'use the v2 API' })).status, 200);
  assert.equal(env.t('W-1').notes[0].text, 'use the v2 API');
  assert.equal((await post('/api/tickets/NOPE-1/retry')).status, 400);
  const q = env.store.addQuestion({ ticketKey: 'W-1', stage: 'plan', question: 'x?', options: ['a'], blocking: false, kind: 'agent' });
  assert.equal((await post(`/api/questions/${q.id}/answer`, { answer: '' })).status, 400);
  assert.equal((await post(`/api/questions/${q.id}/answer`, { acknowledge: true })).status, 200);
  assert.equal(env.store.state.questions[q.id].answeredAt !== undefined, true);
  const log = await req('GET', '/api/tickets/W-1/log?stage=plan');
  assert.equal(log.status, 200);
});

test('dismiss-questions endpoint and closed questions hidden from the state', async () => {
  const q1 = env.store.addQuestion({ ticketKey: 'W-1', stage: 'plan', question: 'one?', options: [], blocking: false, kind: 'agent' });
  env.store.addQuestion({ ticketKey: 'W-1', stage: 'plan', question: 'two?', options: [], blocking: false, kind: 'agent' });
  const r = await post('/api/tickets/W-1/dismiss-questions');
  assert.equal(r.status, 200);
  assert.equal(r.body.dismissed, 2);
  const s = await req('GET', '/api/state');
  assert.ok(!s.body.questions.some((q: any) => q.id === q1.id), 'dismissed questions are not listed');
});
