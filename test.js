'use strict';
// End-to-end check: starts the server on a temp data dir and exercises the API.
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const PORT = 3999;
const BASE = `http://127.0.0.1:${PORT}`;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'automation-test-'));
const server = spawn(process.execPath, [path.join(__dirname, 'server.js')], {
  env: { ...process.env, PORT: String(PORT), DATA_DIR: dataDir },
  stdio: ['ignore', 'pipe', 'inherit'],
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function call(method, url, body) {
  const res = await fetch(BASE + url, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json() };
}

async function main() {
  for (let i = 0; i < 50; i++) {
    try { await fetch(BASE + '/'); break; } catch { await sleep(100); }
  }

  // Seeded automations
  const { data: list } = await call('GET', '/api/automations');
  assert.strictEqual(list.length, 3, 'three sample automations are seeded');
  const hot = list.find((a) => a.name === 'Hot room alert');

  // Webhook: wrong token is rejected
  let r = await fetch(`${BASE}/hooks/${hot.id}?token=wrong`, { method: 'POST' });
  assert.strictEqual(r.status, 404, 'bad token rejected');

  // Webhook: condition passes
  r = await fetch(`${BASE}/hooks/${hot.id}?token=${hot.trigger.token}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ room: 'Office', temp: 31 }),
  });
  assert.strictEqual(r.status, 202);
  await sleep(200);
  let { data: traces } = await call('GET', `/api/automations/${hot.id}/traces`);
  assert.strictEqual(traces[0].status, 'success', 'hot webhook succeeds');
  const { data: notes } = await call('GET', '/api/notifications');
  assert.strictEqual(notes[0].message, 'Office is at 31°C', 'template rendered');

  // Manual run: condition fails → stopped
  let { data: tr } = await call('POST', `/api/automations/${hot.id}/run`, { room: 'Hall', temp: 20 });
  assert.strictEqual(tr.status, 'stopped', 'cold reading stops at condition');

  // Create: variables, condition action, step outputs, error handling
  const { status, data: a } = await call('POST', '/api/automations', {
    name: 'Test flow', trigger: { type: 'manual' },
    actions: [
      { type: 'set_var', name: 'who', value: '{{trigger.body.user}}' },
      { type: 'condition', field: 'vars.who', op: '==', value: 'dev' },
      { type: 'http', method: 'GET', url: 'not-a-url', continue_on_error: true },
      { type: 'log', message: 'hi {{vars.who}} {{steps.1.value}}' },
    ],
  });
  assert.strictEqual(status, 201);
  ({ data: tr } = await call('POST', `/api/automations/${a.id}/run`, { user: 'dev' }));
  assert.strictEqual(tr.status, 'success', JSON.stringify(tr));
  assert.strictEqual(tr.steps[2].status, 'error', 'bad URL errors but continues');
  assert.strictEqual(tr.steps[3].output.message, 'hi dev dev');
  ({ data: tr } = await call('POST', `/api/automations/${a.id}/run`, { user: 'sam' }));
  assert.strictEqual(tr.status, 'stopped');

  // Validation
  r = await call('POST', '/api/automations', { trigger: { type: 'interval', seconds: 1 } });
  assert.strictEqual(r.status, 400);
  r = await call('POST', '/api/automations', { trigger: { type: 'manual' }, actions: [{ type: 'nope' }] });
  assert.strictEqual(r.status, 400);

  // Update keeps webhook token; client cannot set it
  const upd = await call('PUT', `/api/automations/${hot.id}`, { ...hot, name: 'Renamed', trigger: { type: 'webhook', token: 'hack' } });
  assert.strictEqual(upd.data.trigger.token, hot.trigger.token);

  // Interval trigger fires
  const { data: iv } = await call('POST', '/api/automations', {
    name: 'tick', trigger: { type: 'interval', seconds: 5 }, actions: [{ type: 'log', message: 'tick' }],
  });
  await sleep(5600);
  ({ data: traces } = await call('GET', `/api/automations/${iv.id}/traces`));
  assert.ok(traces.length >= 1 && traces[0].trigger.type === 'interval', 'interval fired');

  // Static files and path traversal
  r = await fetch(BASE + '/app.js');
  assert.strictEqual(r.status, 200);
  r = await fetch(BASE + '/..%2Fserver.js');
  assert.notStrictEqual(r.status, 200, 'no path traversal');

  // Delete
  r = await call('DELETE', `/api/automations/${iv.id}`);
  assert.strictEqual(r.status, 200);

  console.log('All tests passed');
}

main()
  .then(() => { server.kill(); fs.rmSync(dataDir, { recursive: true, force: true }); })
  .catch((e) => { console.error('FAILED:', e.message); server.kill(); process.exit(1); });
