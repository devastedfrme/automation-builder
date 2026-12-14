'use strict';
// HTTP server: JSON API for the editor, webhook endpoint, and static files.
// No dependencies — Node 18+ only.

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Engine } = require('./engine');

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '127.0.0.1';
const PUBLIC_DIR = path.join(__dirname, 'public');
const engine = new Engine(process.env.DATA_DIR || path.join(__dirname, 'data'), {
  githubToken: process.env.GITHUB_TOKEN,
  githubApiUrl: process.env.GITHUB_API_URL,
  mqttUrl: process.env.MQTT_URL,
});

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

function send(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 1_000_000) {
        reject(Object.assign(new Error('Request body too large'), { status: 413 }));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function jsonBody(req) {
  const text = await readBody(req);
  if (!text.trim()) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw Object.assign(new Error('Body must be valid JSON'), { status: 400 });
  }
}

// Webhook bodies may be JSON, form data or plain text.
async function webhookBody(req) {
  const text = await readBody(req);
  if (!text.trim()) return {};
  const type = String(req.headers['content-type'] || '');
  if (type.includes('application/x-www-form-urlencoded')) return Object.fromEntries(new URLSearchParams(text));
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? 'index.html' : decodeURIComponent(pathname).replace(/^\/+/, '');
  const file = path.resolve(PUBLIC_DIR, rel);
  if (!file.startsWith(PUBLIC_DIR + path.sep)) return send(res, 403, { error: 'Forbidden' });
  fs.readFile(file, (err, data) => {
    if (err) return send(res, 404, { error: 'Not found' });
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(data);
  });
}

async function handle(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const p = url.pathname;
  const m = req.method;
  let match;

  // ---- webhook trigger ----
  if ((match = p.match(/^\/hooks\/([\w-]+)$/))) {
    if (!['POST', 'GET', 'PUT'].includes(m)) return send(res, 405, { error: 'Use POST' });
    const a = engine.get(match[1]);
    const token = url.searchParams.get('token') || req.headers['x-automation-token'] || '';
    if (!a || a.trigger.type !== 'webhook' || !safeEqual(token, a.trigger.token)) {
      return send(res, 404, { error: 'Unknown webhook' });
    }
    if (!a.enabled) return send(res, 409, { error: 'Automation is disabled' });
    const body = m === 'GET' ? {} : await webhookBody(req);
    const query = Object.fromEntries(url.searchParams);
    delete query.token;
    const { trace } = engine.run(a.id, { type: 'webhook', data: { body, query, method: m } });
    return send(res, 202, { accepted: true, traceId: trace.id });
  }

  // ---- GitHub webhook trigger (verified with X-Hub-Signature-256) ----
  if ((match = p.match(/^\/github\/([\w-]+)$/))) {
    if (m !== 'POST') return send(res, 405, { error: 'Use POST' });
    const raw = await readBody(req);
    const a = engine.get(match[1]);
    const sig = String(req.headers['x-hub-signature-256'] || '');
    if (!a || a.trigger.type !== 'github') return send(res, 404, { error: 'Unknown webhook' });
    const expected = 'sha256=' + crypto.createHmac('sha256', a.trigger.secret).update(raw).digest('hex');
    if (!safeEqual(sig, expected)) return send(res, 401, { error: 'Bad or missing signature — check the webhook secret' });
    const event = String(req.headers['x-github-event'] || '');
    if (event === 'ping') return send(res, 200, { pong: true });
    if (!a.enabled) return send(res, 200, { ignored: 'automation is disabled' });
    let payload;
    try {
      const type = String(req.headers['content-type'] || '');
      payload = JSON.parse(type.includes('x-www-form-urlencoded') ? new URLSearchParams(raw).get('payload') || '{}' : raw || '{}');
    } catch {
      return send(res, 400, { error: 'Payload is not valid JSON' });
    }
    const result = engine.githubTrigger(a, event, payload, String(req.headers['x-github-delivery'] || ''));
    if (result.ignored) return send(res, 200, { ignored: result.ignored });
    const { trace } = engine.run(a.id, { type: 'github', data: result.data });
    return send(res, 202, { accepted: true, traceId: trace.id });
  }

  // ---- API ----
  if (p === '/api/status' && m === 'GET') return send(res, 200, engine.status());
  if (p === '/api/automations' && m === 'GET') return send(res, 200, engine.list());
  if (p === '/api/automations' && m === 'POST') return send(res, 201, engine.create(await jsonBody(req)));
  if (p === '/api/notifications' && m === 'GET') return send(res, 200, engine.notifications());
  if (p === '/api/notifications' && m === 'DELETE') {
    engine.clearNotifications();
    return send(res, 200, { ok: true });
  }

  if ((match = p.match(/^\/api\/automations\/([\w-]+)(\/[\w-]+)?$/))) {
    const [, id, sub] = match;
    if (!sub) {
      if (m === 'GET') {
        const a = engine.get(id);
        return a ? send(res, 200, a) : send(res, 404, { error: 'Not found' });
      }
      if (m === 'PUT') {
        const a = engine.update(id, await jsonBody(req));
        return a ? send(res, 200, a) : send(res, 404, { error: 'Not found' });
      }
      if (m === 'DELETE') return engine.remove(id) ? send(res, 200, { ok: true }) : send(res, 404, { error: 'Not found' });
    }
    if (sub === '/run' && m === 'POST') {
      const payload = await jsonBody(req);
      const { done } = engine.run(id, { type: 'manual', data: { body: payload } });
      return send(res, 200, await done);
    }
    if (sub === '/traces' && m === 'GET') return send(res, 200, engine.traces(id));
    return send(res, 405, { error: 'Method not allowed' });
  }

  if (p.startsWith('/api/')) return send(res, 404, { error: 'Not found' });
  if (m !== 'GET') return send(res, 405, { error: 'Method not allowed' });
  return serveStatic(req, res, p);
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((e) => {
    const status = e.status || 500;
    if (status === 500) console.error(e);
    if (!res.headersSent) send(res, status, { error: e.message || 'Server error' });
  });
});

engine.start();
server.listen(PORT, HOST, () => {
  console.log(`Automation Builder running at http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`);
});

function shutdown() {
  engine.stop();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
