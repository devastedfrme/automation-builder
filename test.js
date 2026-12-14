'use strict';
// End-to-end check: starts the server on a temp data dir and exercises the API.
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const http = require('http');
const net = require('net');
const crypto = require('crypto');

const PORT = 3999;
const BASE = `http://127.0.0.1:${PORT}`;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'automation-test-'));
const GH_PORT = 3998;
const MQTT_PORT = 18830;
let server;
let ghMock;
let broker;
let brokerServer;
const ghCalls = [];

// Fake GitHub REST API that records calls.
function startGithubMock() {
  ghMock = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      ghCalls.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: body ? JSON.parse(body) : null });
      res.writeHead(req.url.endsWith('/labels') ? 200 : 201, { 'Content-Type': 'application/json' });
      if (req.url.endsWith('/labels')) return res.end(JSON.stringify([{ name: 'triage' }]));
      res.end(JSON.stringify({ number: 7, html_url: 'https://github.com/o/r/issues/7#c', state: req.method === 'PATCH' ? 'closed' : 'open' }));
    });
  });
  return new Promise((r) => ghMock.listen(GH_PORT, '127.0.0.1', r));
}

// Real MQTT broker (aedes, dev dependency). MQTT tests are skipped if it isn't installed.
function startBroker() {
  try {
    broker = require('aedes')();
  } catch {
    return Promise.resolve(false);
  }
  brokerServer = net.createServer(broker.handle);
  return new Promise((r) => brokerServer.listen(MQTT_PORT, '127.0.0.1', () => r(true)));
}

function brokerPublish(topic, payload, retain = false) {
  return new Promise((r) => broker.publish({ topic, payload: Buffer.from(payload), qos: 0, retain, cmd: 'publish', dup: false }, r));
}

function waitForBrokerMessage(topic) {
  return new Promise((resolve) => {
    const fn = (packet) => {
      if (packet.topic === topic) {
        broker.removeListener('publish', fn);
        resolve(packet.payload.toString());
      }
    };
    broker.on('publish', fn);
  });
}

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
  await startGithubMock();
  const haveBroker = await startBroker();
  server = spawn(process.execPath, [path.join(__dirname, 'server.js')], {
    env: {
      ...process.env, PORT: String(PORT), DATA_DIR: dataDir,
      GITHUB_TOKEN: 'test-token', GITHUB_API_URL: `http://127.0.0.1:${GH_PORT}`,
      MQTT_URL: haveBroker ? `mqtt://127.0.0.1:${MQTT_PORT}` : '',
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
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

  // ---------- GitHub trigger + actions ----------
  const { data: gh } = await call('POST', '/api/automations', {
    name: 'gh', trigger: { type: 'github', events: 'issues', actions: 'labeled', repo: 'o/r', secret: 'client-chosen' },
    conditions: [{ field: 'trigger.label', op: '==', value: 'done' }],
    actions: [
      { type: 'github', op: 'comment', text: 'Closing, thanks @{{trigger.sender}}' },
      { type: 'github', op: 'close' },
      { type: 'github', op: 'add_labels', text: 'triage, x' },
    ],
  });
  assert.notStrictEqual(gh.trigger.secret, 'client-chosen', 'secret generated by server');
  const ghSend = (event, payload, secret = gh.trigger.secret) => {
    const raw = JSON.stringify(payload);
    const sig = 'sha256=' + crypto.createHmac('sha256', secret).update(raw).digest('hex');
    return fetch(`${BASE}/github/${gh.id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-GitHub-Event': event, 'X-Hub-Signature-256': sig, 'X-GitHub-Delivery': 'd1' },
      body: raw,
    });
  };
  const issuePayload = (action, label, repo = 'o/r') => ({
    action, label: { name: label }, sender: { login: 'dev' }, repository: { full_name: repo },
    issue: { number: 7, title: 'Bug', html_url: 'https://github.com/o/r/issues/7', labels: [{ name: label }] },
  });
  r = await ghSend('issues', issuePayload('labeled', 'done'), 'wrong-secret');
  assert.strictEqual(r.status, 401, 'bad signature rejected');
  r = await ghSend('ping', { zen: 'hi' });
  assert.strictEqual(r.status, 200, 'ping ok');
  r = await ghSend('push', {});
  assert.ok((await r.json()).ignored, 'unselected event ignored');
  r = await ghSend('issues', issuePayload('opened', 'done'));
  assert.ok((await r.json()).ignored, 'unselected action ignored');
  r = await ghSend('issues', issuePayload('labeled', 'done', 'other/repo'));
  assert.ok((await r.json()).ignored, 'other repo ignored');
  r = await ghSend('issues', issuePayload('labeled', 'done'));
  assert.strictEqual(r.status, 202);
  await sleep(300);
  ({ data: traces } = await call('GET', `/api/automations/${gh.id}/traces`));
  assert.strictEqual(traces[0].status, 'success', JSON.stringify(traces[0]));
  assert.deepStrictEqual(ghCalls.map((c) => `${c.method} ${c.url}`), [
    'POST /repos/o/r/issues/7/comments', 'PATCH /repos/o/r/issues/7', 'POST /repos/o/r/issues/7/labels',
  ]);
  assert.strictEqual(ghCalls[0].body.body, 'Closing, thanks @dev');
  assert.strictEqual(ghCalls[0].auth, 'Bearer test-token');
  assert.deepStrictEqual(ghCalls[2].body.labels, ['triage', 'x']);
  r = await ghSend('issues', issuePayload('labeled', 'bug'));
  await sleep(200);
  ({ data: traces } = await call('GET', `/api/automations/${gh.id}/traces`));
  assert.strictEqual(traces[0].status, 'stopped', 'label condition stops run');

  // ---------- MQTT trigger + publish ----------
  if (haveBroker) {
    for (let i = 0; i < 50; i++) {
      const { data: st } = await call('GET', '/api/status');
      if (st.mqtt.connected) break;
      await sleep(100);
    }
    let { data: st } = await call('GET', '/api/status');
    assert.ok(st.mqtt.connected, 'connected to broker');
    r = await call('POST', '/api/automations', {
      name: 'loop', trigger: { type: 'mqtt', topic: 'home/#' },
      actions: [{ type: 'mqtt_publish', topic: 'home/alerts', payload: 'x' }],
    });
    assert.strictEqual(r.status, 400, 'self-loop rejected');
    const { data: mq } = await call('POST', '/api/automations', {
      name: 'mqtt', mode: 'parallel', trigger: { type: 'mqtt', topic: 'home/+/temperature' },
      conditions: [{ field: 'trigger.payload.value', op: '>', value: '28' }],
      actions: [{ type: 'mqtt_publish', topic: 'alerts/{{trigger.topic}}', payload: '{"v": {{trigger.payload.value}}}' }],
    });
    await sleep(300); // let the subscription reach the broker
    const got = waitForBrokerMessage('alerts/home/office/temperature');
    await brokerPublish('home/office/temperature', JSON.stringify({ value: 31 }));
    assert.strictEqual(await Promise.race([got, sleep(3000).then(() => 'timeout')]), '{"v": 31}', 'published alert');
    await brokerPublish('home/hall/temperature', JSON.stringify({ value: 20 }));
    await brokerPublish('home/hall/humidity', JSON.stringify({ value: 99 }));
    await brokerPublish('home/attic/temperature', JSON.stringify({ value: 40 }), true);
    await sleep(400);
    ({ data: traces } = await call('GET', `/api/automations/${mq.id}/traces`));
    assert.deepStrictEqual(traces.map((t) => t.status).sort(), ['stopped', 'success', 'success'], 'cold reading stops, humidity ignored');
    // A new subscription gets the broker's retained replay — ignored by default…
    const { data: ret } = await call('POST', '/api/automations', {
      name: 'retained', trigger: { type: 'mqtt', topic: 'home/attic/temperature' }, actions: [{ type: 'log', message: 'x' }],
    });
    await sleep(400);
    ({ data: traces } = await call('GET', `/api/automations/${ret.id}/traces`));
    assert.strictEqual(traces.length, 0, 'retained replay ignored');
    // …but used when ignore_retained is off.
    await call('PUT', `/api/automations/${ret.id}`, { ...ret, enabled: false });
    await sleep(200);
    await call('PUT', `/api/automations/${ret.id}`, { ...ret, trigger: { ...ret.trigger, ignore_retained: false } });
    await sleep(400);
    ({ data: traces } = await call('GET', `/api/automations/${ret.id}/traces`));
    assert.strictEqual(traces.length, 1, 'retained replay used when allowed');
    assert.strictEqual(traces[0].trigger.data.retained, true);
    // Disabling unsubscribes
    await call('PUT', `/api/automations/${mq.id}`, { ...mq, enabled: false });
    ({ data: st } = await call('GET', '/api/status'));
    assert.ok(!st.mqtt.subscriptions.includes('home/+/temperature'), 'unsubscribed when disabled');
  } else {
    console.log('(MQTT tests skipped: run npm install to get the test broker)');
  }

  console.log('All tests passed');
}

main()
  .then(() => { cleanup(); process.exit(0); })
  .catch((e) => { console.error('FAILED:', e.message); cleanup(); process.exit(1); });

function cleanup() {
  if (server) server.kill();
  if (ghMock) ghMock.close();
  if (brokerServer) brokerServer.close();
  if (broker) broker.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
}
