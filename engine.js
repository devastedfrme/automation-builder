'use strict';
// Automation engine: stores automations, schedules triggers, runs
// conditions + actions, and records a step-by-step trace for every run.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { MqttClient, topicMatches, validFilter, validTopic } = require('./mqtt');

const MAX_TRACES = 50;
const MAX_NOTIFICATIONS = 100;
const TRIGGER_TYPES = ['manual', 'interval', 'daily', 'webhook', 'github', 'mqtt'];
const ACTION_TYPES = ['log', 'notify', 'http', 'delay', 'set_var', 'condition', 'github', 'mqtt_publish'];
const OPS = ['==', '!=', '>', '>=', '<', '<=', 'contains', 'exists', 'not_exists'];
const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];
const GITHUB_OPS = ['comment', 'close', 'reopen', 'add_labels', 'remove_label', 'create_issue'];

// "issues, pull_request" → ["issues", "pull_request"]
const csv = (s) => String(s || '').split(',').map((x) => x.trim()).filter(Boolean);

const newId = () => crypto.randomBytes(6).toString('hex');
const newToken = () => crypto.randomBytes(16).toString('hex');
const now = () => new Date().toISOString();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const str = (v, max = 5000) => (v == null ? '' : String(v)).slice(0, max);

function badRequest(msg) {
  return Object.assign(new Error(msg), { status: 400 });
}

// ---------- templating & conditions ----------

function lookup(ctx, p) {
  return String(p || '')
    .trim()
    .split('.')
    .filter(Boolean)
    .reduce((o, k) => (o == null ? undefined : o[k]), ctx);
}

// Replaces {{ path.to.value }} with values from the run context.
function render(tpl, ctx) {
  if (typeof tpl !== 'string') return tpl;
  return tpl.replace(/\{\{\s*([\w.\-]+)\s*\}\}/g, (_, p) => {
    const v = lookup(ctx, p);
    if (v === undefined || v === null) return '';
    return typeof v === 'object' ? JSON.stringify(v) : String(v);
  });
}

function compare(left, op, right) {
  const num = (x) =>
    x !== '' && x !== null && x !== undefined && typeof x !== 'object' && !isNaN(Number(x)) ? Number(x) : null;
  const ln = num(left);
  const rn = num(right);
  const bothNum = ln !== null && rn !== null;
  const empty = left === undefined || left === null || left === '';
  switch (op) {
    case 'exists': return !empty;
    case 'not_exists': return empty;
    case '==': return bothNum ? ln === rn : String(left ?? '') === String(right);
    case '!=': return bothNum ? ln !== rn : String(left ?? '') !== String(right);
    case '>': return bothNum && ln > rn;
    case '>=': return bothNum && ln >= rn;
    case '<': return bothNum && ln < rn;
    case '<=': return bothNum && ln <= rn;
    case 'contains':
      if (empty) return false;
      if (Array.isArray(left)) return left.map(String).includes(String(right));
      return (typeof left === 'object' ? JSON.stringify(left) : String(left)).includes(String(right));
    default:
      throw new Error(`Unknown operator "${op}"`);
  }
}

function evalCondition(c, ctx) {
  const field = c.field || '';
  const left = field.includes('{{') ? render(field, ctx) : lookup(ctx, field);
  const right = render(c.value ?? '', ctx);
  return { field, left: left === undefined ? null : left, op: c.op, right, passed: compare(left, c.op, right) };
}

// ---------- validation ----------

function normalizeCondition(c, where) {
  c = c || {};
  if (!OPS.includes(c.op)) throw badRequest(`${where}: unknown operator "${c.op}"`);
  if (!str(c.field).trim()) throw badRequest(`${where}: field is required`);
  return { field: str(c.field, 500).trim(), op: c.op, value: str(c.value, 1000) };
}

function normalizeAction(a, i) {
  a = a || {};
  const where = `Action ${i + 1}`;
  if (!ACTION_TYPES.includes(a.type)) throw badRequest(`${where}: unknown type "${a.type}"`);
  const out = { type: a.type };
  if (a.note) out.note = str(a.note, 200);
  if (a.continue_on_error) out.continue_on_error = true;
  switch (a.type) {
    case 'log':
      out.message = str(a.message);
      break;
    case 'notify':
      out.title = str(a.title, 200);
      out.message = str(a.message);
      break;
    case 'http': {
      const method = String(a.method || 'GET').toUpperCase();
      if (!HTTP_METHODS.includes(method)) throw badRequest(`${where}: unsupported method ${method}`);
      if (!str(a.url).trim()) throw badRequest(`${where}: URL is required`);
      out.method = method;
      out.url = str(a.url, 2000).trim();
      out.headers = str(a.headers, 5000);
      out.body = str(a.body, 20000);
      break;
    }
    case 'delay': {
      const s = Number(a.seconds);
      if (!(s >= 0 && s <= 300)) throw badRequest(`${where}: wait must be 0–300 seconds`);
      out.seconds = s;
      break;
    }
    case 'set_var':
      if (!/^[A-Za-z_][\w]*$/.test(a.name || '')) throw badRequest(`${where}: variable name must be letters, digits or _`);
      out.name = a.name;
      out.value = str(a.value);
      break;
    case 'condition':
      Object.assign(out, normalizeCondition(a, where));
      break;
    case 'github': {
      if (!GITHUB_OPS.includes(a.op)) throw badRequest(`${where}: unknown GitHub operation "${a.op}"`);
      out.op = a.op;
      out.repo = str(a.repo, 200).trim() || '{{trigger.repo}}';
      out.number = a.op === 'create_issue' ? '' : str(a.number, 100).trim() || '{{trigger.number}}';
      out.text = str(a.text, 20000);
      out.body = a.op === 'create_issue' ? str(a.body, 20000) : '';
      if (['comment', 'add_labels', 'remove_label', 'create_issue'].includes(a.op) && !out.text.trim()) {
        throw badRequest(`${where}: ${a.op === 'create_issue' ? 'title' : a.op === 'comment' ? 'comment text' : 'label'} is required`);
      }
      break;
    }
    case 'mqtt_publish': {
      out.topic = str(a.topic, 500).trim();
      if (!out.topic) throw badRequest(`${where}: topic is required`);
      if (!out.topic.includes('{{') && !validTopic(out.topic)) throw badRequest(`${where}: publish topics can't contain + or #`);
      out.payload = str(a.payload, 20000);
      out.retain = !!a.retain;
      break;
    }
  }
  return out;
}

function normalize(input, existing) {
  const a = input || {};
  const t = a.trigger || {};
  if (!TRIGGER_TYPES.includes(t.type)) throw badRequest(`Unknown trigger type "${t.type}"`);
  const trigger = { type: t.type };
  if (t.type === 'interval') {
    const s = Math.floor(Number(t.seconds));
    if (!(s >= 5)) throw badRequest('Interval must be at least 5 seconds');
    trigger.seconds = s;
  } else if (t.type === 'daily') {
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(t.at || '')) throw badRequest('Daily time must be HH:MM (24-hour)');
    trigger.at = t.at;
  } else if (t.type === 'webhook') {
    // Never trust a token sent by the client; keep the stored one or mint a new one.
    trigger.token = existing?.trigger?.token || newToken();
  } else if (t.type === 'github') {
    const events = csv(t.events);
    if (!events.length) throw badRequest('GitHub trigger: list at least one event, e.g. issues');
    if (!events.every((e) => e === '*' || /^[a-z_]+$/.test(e))) throw badRequest('GitHub trigger: event names look like issues, pull_request, push');
    trigger.events = events.join(', ');
    trigger.actions = csv(t.actions).join(', ');
    trigger.repo = str(t.repo, 200).trim();
    if (trigger.repo && !/^[\w.-]+\/[\w.-]+$/.test(trigger.repo)) throw badRequest('GitHub trigger: repository must look like owner/name');
    // Server-generated secret used to verify GitHub's signature; never taken from the client.
    trigger.secret = existing?.trigger?.type === 'github' && existing.trigger.secret ? existing.trigger.secret : newToken();
  } else if (t.type === 'mqtt') {
    trigger.topic = str(t.topic, 500).trim();
    if (!validFilter(trigger.topic)) throw badRequest('MQTT trigger: enter a topic such as home/+/temperature ("#" only at the end)');
    trigger.ignore_retained = t.ignore_retained !== false;
  }
  if (!Array.isArray(a.conditions || [])) throw badRequest('conditions must be a list');
  if (!Array.isArray(a.actions || [])) throw badRequest('actions must be a list');
  if ((a.actions || []).length > 50) throw badRequest('At most 50 actions');
  const actions = (a.actions || []).map(normalizeAction);
  // Publishing to the topic you listen on would re-trigger forever.
  if (trigger.type === 'mqtt') {
    actions.forEach((act, i) => {
      if (act.type === 'mqtt_publish' && !act.topic.includes('{{') && topicMatches(trigger.topic, act.topic)) {
        throw badRequest(`Action ${i + 1} publishes to "${act.topic}", which this automation listens to — that would loop forever`);
      }
    });
  }
  return {
    name: str(a.name, 100).trim() || 'Untitled automation',
    description: str(a.description, 1000),
    enabled: a.enabled !== false,
    mode: a.mode === 'parallel' ? 'parallel' : 'single',
    trigger,
    conditions: (a.conditions || []).map((c, i) => normalizeCondition(c, `Condition ${i + 1}`)),
    actions,
  };
}

// Turns a GitHub webhook delivery into trigger data, or returns { ignored } when filters don't match.
function githubTriggerData(trigger, event, payload, delivery) {
  const events = csv(trigger.events);
  if (!events.includes('*') && !events.includes(event)) return { ignored: `event "${event}" not selected` };
  const action = payload && typeof payload === 'object' ? payload.action || '' : '';
  const actions = csv(trigger.actions);
  if (actions.length && !actions.includes(action)) return { ignored: `action "${action}" not selected` };
  const repo = payload?.repository?.full_name || '';
  if (trigger.repo && trigger.repo.toLowerCase() !== repo.toLowerCase()) return { ignored: `repository "${repo}" not selected` };
  const item = payload?.issue || payload?.pull_request || {};
  return {
    data: {
      event,
      action,
      delivery,
      repo,
      number: item.number ?? null,
      title: item.title ?? null,
      url: item.html_url ?? null,
      label: payload?.label?.name ?? null,
      labels: (item.labels || []).map((l) => l.name),
      sender: payload?.sender?.login ?? null,
      payload,
    },
  };
}

// ---------- engine ----------

function seed() {
  const t = now();
  const base = { createdAt: t, updatedAt: t, mode: 'single' };
  return [
    {
      ...base,
      id: newId(),
      name: 'Hot room alert',
      description: 'Send a notification when a sensor posts a temperature above 28°C.',
      enabled: true,
      trigger: { type: 'webhook', token: newToken() },
      conditions: [{ field: 'trigger.body.temp', op: '>', value: '28' }],
      actions: [
        { type: 'notify', title: 'Room is hot', message: '{{trigger.body.room}} is at {{trigger.body.temp}}°C' },
        { type: 'log', message: 'Alert sent for {{trigger.body.room}}' },
      ],
    },
    {
      ...base,
      id: newId(),
      name: 'Morning summary',
      description: 'Every morning, post a greeting notification.',
      enabled: false,
      trigger: { type: 'daily', at: '08:00' },
      conditions: [],
      actions: [
        { type: 'set_var', name: 'greeting', value: 'Good morning! It is {{now}}' },
        { type: 'notify', title: 'Morning summary', message: '{{vars.greeting}}' },
      ],
    },
    {
      ...base,
      id: newId(),
      name: 'API health check',
      description: 'Call an API every 5 minutes and log what it returns.',
      enabled: false,
      trigger: { type: 'interval', seconds: 300 },
      conditions: [],
      actions: [
        { type: 'http', method: 'GET', url: 'https://api.github.com/zen', headers: '', body: '' },
        { type: 'condition', field: 'steps.1.status', op: '==', value: '200' },
        { type: 'log', message: 'API is up: {{steps.1.body}}' },
      ],
    },
  ];
}

class Engine {
  constructor(dataDir, opts = {}) {
    this.opts = {
      githubToken: opts.githubToken || '',
      githubApiUrl: (opts.githubApiUrl || 'https://api.github.com').replace(/\/+$/, ''),
      mqttUrl: opts.mqttUrl || '',
    };
    this.mqtt = null;
    this.mqttError = null;
    this.dataDir = dataDir;
    this.file = path.join(dataDir, 'db.json');
    this.db = { automations: [], traces: {}, notifications: [] };
    this.timers = new Map();
    this.running = new Map();
    this.dailyFired = new Map();
    this.tickTimer = null;
    this.load();
  }

  load() {
    if (!fs.existsSync(this.file)) {
      this.db.automations = seed();
      this.save();
      return;
    }
    const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    this.db = {
      automations: raw.automations || [],
      traces: raw.traces || {},
      notifications: raw.notifications || [],
    };
    // Runs that were in progress when the server stopped can't finish now.
    for (const list of Object.values(this.db.traces)) {
      for (const tr of list) {
        if (tr.status === 'running') {
          tr.status = 'error';
          tr.error = 'Server stopped during this run';
        }
      }
    }
  }

  save() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.db, null, 2));
    fs.renameSync(tmp, this.file);
  }

  get(id) {
    return this.db.automations.find((a) => a.id === id) || null;
  }

  list() {
    return this.db.automations.map((a) => {
      const last = (this.db.traces[a.id] || [])[0];
      return {
        ...a,
        running: (this.running.get(a.id) || 0) > 0,
        lastRun: last ? { status: last.status, startedAt: last.startedAt } : null,
      };
    });
  }

  create(input) {
    const t = now();
    const a = { id: newId(), ...normalize(input), createdAt: t, updatedAt: t };
    this.db.automations.push(a);
    this.save();
    this.schedule(a);
    return a;
  }

  update(id, input) {
    const i = this.db.automations.findIndex((a) => a.id === id);
    if (i === -1) return null;
    const prev = this.db.automations[i];
    const a = { id, ...normalize(input, prev), createdAt: prev.createdAt, updatedAt: now() };
    this.db.automations[i] = a;
    this.save();
    this.schedule(a);
    return a;
  }

  remove(id) {
    const i = this.db.automations.findIndex((a) => a.id === id);
    if (i === -1) return false;
    this.unschedule(id);
    this.db.automations.splice(i, 1);
    this.syncMqttSubscriptions();
    delete this.db.traces[id];
    this.save();
    return true;
  }

  traces(id) {
    return this.db.traces[id] || [];
  }

  notifications() {
    return this.db.notifications;
  }

  clearNotifications() {
    this.db.notifications = [];
    this.save();
  }

  // ----- scheduling -----

  start() {
    if (this.opts.mqttUrl) {
      try {
        this.mqtt = new MqttClient(this.opts.mqttUrl);
        this.mqtt.on('message', (topic, payload, info) => this.onMqttMessage(topic, payload, info));
        this.mqtt.on('connect', () => console.log(`MQTT connected to ${this.mqtt.broker}`));
        this.mqtt.connect();
      } catch (e) {
        this.mqttError = e.message;
        console.error('MQTT disabled:', e.message);
      }
    }
    for (const a of this.db.automations) this.schedule(a);
    this.tickTimer = setInterval(() => this.tickDaily(), 10_000);
    this.tickDaily();
  }

  stop() {
    clearInterval(this.tickTimer);
    for (const id of [...this.timers.keys()]) this.unschedule(id);
    if (this.mqtt) this.mqtt.close();
  }

  unschedule(id) {
    clearInterval(this.timers.get(id));
    this.timers.delete(id);
    this.syncMqttSubscriptions();
  }

  schedule(a) {
    this.unschedule(a.id);
    if (a.enabled && a.trigger.type === 'interval') {
      const timer = setInterval(() => this.run(a.id, { type: 'interval' }), a.trigger.seconds * 1000);
      this.timers.set(a.id, timer);
    }
    this.syncMqttSubscriptions();
  }

  // Subscribe to exactly the topics that enabled MQTT automations listen on.
  syncMqttSubscriptions() {
    if (!this.mqtt) return;
    const wanted = new Set(
      this.db.automations.filter((a) => a.enabled && a.trigger.type === 'mqtt').map((a) => a.trigger.topic),
    );
    for (const f of [...this.mqtt.subs]) if (!wanted.has(f)) this.mqtt.unsubscribe(f);
    for (const f of wanted) this.mqtt.subscribe(f);
  }

  onMqttMessage(topic, buf, info) {
    const raw = buf.toString('utf8');
    let payload = raw;
    try {
      payload = JSON.parse(raw);
    } catch { /* plain text payload */ }
    for (const a of this.db.automations) {
      if (!a.enabled || a.trigger.type !== 'mqtt' || !topicMatches(a.trigger.topic, topic)) continue;
      if (info.retain && a.trigger.ignore_retained) continue;
      this.run(a.id, { type: 'mqtt', data: { topic, payload, raw: raw.slice(0, 5000), retained: info.retain } });
    }
  }

  status() {
    return {
      mqtt: this.mqtt
        ? this.mqtt.status()
        : { configured: false, error: this.mqttError || 'Set MQTT_URL to connect to a broker' },
      github: {
        tokenConfigured: !!this.opts.githubToken,
        apiUrl: this.opts.githubApiUrl,
      },
    };
  }

  githubTrigger(a, event, payload, delivery) {
    return githubTriggerData(a.trigger, event, payload, delivery);
  }

  async githubApi(method, apiPath, body) {
    if (!this.opts.githubToken) throw new Error('GITHUB_TOKEN is not set on the server');
    const res = await fetch(this.opts.githubApiUrl + apiPath, {
      method,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${this.opts.githubToken}`,
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'automation-builder',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15_000),
    });
    const text = await res.text();
    let data;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text.slice(0, 2000);
    }
    if (!res.ok) {
      const msg = data && data.message ? data.message : res.statusText;
      throw Object.assign(new Error(`GitHub API ${res.status}: ${msg}`), { output: { status: res.status, body: data } });
    }
    return { status: res.status, data };
  }

  tickDaily() {
    const d = new Date();
    const hhmm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    const key = `${d.toDateString()} ${hhmm}`;
    for (const a of this.db.automations) {
      if (!a.enabled || a.trigger.type !== 'daily' || a.trigger.at !== hhmm) continue;
      if (this.dailyFired.get(a.id) === key) continue;
      this.dailyFired.set(a.id, key);
      this.run(a.id, { type: 'daily' });
    }
  }

  // ----- running -----

  // Starts a run and returns { trace, done } right away. `trace` is updated as the run goes.
  run(id, trigger) {
    const a = this.get(id);
    if (!a) throw Object.assign(new Error('Automation not found'), { status: 404 });
    const trace = {
      id: newId(),
      automationId: id,
      automationName: a.name,
      status: 'running',
      startedAt: now(),
      trigger: { type: trigger.type, data: trigger.data || {} },
      steps: [],
    };
    const list = (this.db.traces[id] = this.db.traces[id] || []);
    list.unshift(trace);
    if (list.length > MAX_TRACES) list.length = MAX_TRACES;

    if (a.mode !== 'parallel' && (this.running.get(id) || 0) > 0) {
      trace.status = 'skipped';
      trace.error = 'Already running (mode: single)';
      trace.finishedAt = now();
      trace.durationMs = 0;
      this.save();
      return { trace, done: Promise.resolve(trace) };
    }

    this.running.set(id, (this.running.get(id) || 0) + 1);
    const done = this.execute(a, trace).finally(() => {
      this.running.set(id, (this.running.get(id) || 1) - 1);
      trace.finishedAt = now();
      trace.durationMs = Date.parse(trace.finishedAt) - Date.parse(trace.startedAt);
      try {
        this.save();
      } catch (e) {
        console.error('Could not save run:', e.message);
      }
    });
    return { trace, done: done.then(() => trace) };
  }

  async execute(a, trace) {
    const ctx = {
      trigger: { type: trace.trigger.type, ...trace.trigger.data },
      vars: {},
      steps: {},
      automation: { id: a.id, name: a.name },
      now: new Date().toLocaleString(),
    };
    try {
      for (const [i, c] of a.conditions.entries()) {
        const t0 = Date.now();
        const step = { kind: 'condition', index: i + 1, type: 'condition', status: 'running' };
        trace.steps.push(step);
        try {
          step.output = evalCondition(c, ctx);
          step.status = step.output.passed ? 'passed' : 'failed';
        } catch (e) {
          step.status = 'error';
          step.error = e.message;
        }
        step.ms = Date.now() - t0;
        if (step.status === 'error') {
          trace.status = 'error';
          trace.error = `Condition ${i + 1}: ${step.error}`;
          return;
        }
        if (!step.output.passed) {
          trace.status = 'stopped';
          trace.error = `Condition ${i + 1} not met`;
          return;
        }
      }

      for (const [i, action] of a.actions.entries()) {
        const t0 = Date.now();
        const step = { kind: 'action', index: i + 1, type: action.type, status: 'running' };
        trace.steps.push(step);
        try {
          step.output = await this.exec(action, ctx);
          ctx.steps[i + 1] = step.output;
          step.status = 'success';
          if (action.type === 'condition' && !step.output.passed) {
            step.status = 'failed';
            step.ms = Date.now() - t0;
            trace.status = 'stopped';
            trace.error = `Action ${i + 1} condition not met`;
            return;
          }
        } catch (e) {
          step.status = 'error';
          step.error = e.message;
          if (e.output) {
            step.output = e.output;
            ctx.steps[i + 1] = e.output;
          }
          if (!action.continue_on_error) {
            step.ms = Date.now() - t0;
            trace.status = 'error';
            trace.error = `Action ${i + 1} (${action.type}): ${e.message}`;
            return;
          }
        }
        step.ms = Date.now() - t0;
      }
      trace.status = 'success';
    } catch (e) {
      trace.status = 'error';
      trace.error = e.message;
    } finally {
      trace.vars = ctx.vars;
    }
  }

  async exec(action, ctx) {
    switch (action.type) {
      case 'log': {
        const message = render(action.message, ctx);
        console.log(`[${ctx.automation.name}] ${message}`);
        return { message };
      }
      case 'notify': {
        const n = {
          id: newId(),
          at: now(),
          automationId: ctx.automation.id,
          automationName: ctx.automation.name,
          title: render(action.title, ctx),
          message: render(action.message, ctx),
        };
        this.db.notifications.unshift(n);
        if (this.db.notifications.length > MAX_NOTIFICATIONS) this.db.notifications.length = MAX_NOTIFICATIONS;
        return { title: n.title, message: n.message };
      }
      case 'http': {
        const url = render(action.url, ctx);
        if (!/^https?:\/\//i.test(url)) throw new Error('URL must start with http:// or https://');
        let headers = {};
        if (action.headers && action.headers.trim()) {
          try {
            headers = JSON.parse(render(action.headers, ctx));
          } catch {
            throw new Error('Headers must be a JSON object, e.g. {"Authorization": "Bearer …"}');
          }
        }
        const method = action.method || 'GET';
        const body = ['GET', 'HEAD'].includes(method) ? undefined : render(action.body || '', ctx) || undefined;
        if (body && !Object.keys(headers).some((h) => h.toLowerCase() === 'content-type')) {
          headers['Content-Type'] = /^\s*[\[{]/.test(body) ? 'application/json' : 'text/plain';
        }
        const res = await fetch(url, { method, headers, body, signal: AbortSignal.timeout(15_000) });
        const text = await res.text();
        let parsed;
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = text.slice(0, 5000);
        }
        const output = { status: res.status, ok: res.ok, body: parsed };
        if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { output });
        return output;
      }
      case 'delay':
        await sleep(action.seconds * 1000);
        return { waitedSeconds: action.seconds };
      case 'set_var': {
        const value = render(action.value, ctx);
        ctx.vars[action.name] = value;
        return { name: action.name, value };
      }
      case 'condition':
        return evalCondition(action, ctx);
      case 'github': {
        const repo = render(action.repo, ctx).trim();
        if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error(`Repository "${repo}" must look like owner/name`);
        const base = `/repos/${repo}`;
        if (action.op === 'create_issue') {
          const r = await this.githubApi('POST', `${base}/issues`, { title: render(action.text, ctx), body: render(action.body, ctx) });
          return { op: action.op, repo, number: r.data.number, url: r.data.html_url };
        }
        const number = render(action.number, ctx).trim();
        if (!/^\d+$/.test(number)) throw new Error(`Issue/PR number "${number}" is not a number`);
        const issue = `${base}/issues/${number}`;
        let r;
        switch (action.op) {
          case 'comment':
            r = await this.githubApi('POST', `${issue}/comments`, { body: render(action.text, ctx) });
            return { op: action.op, repo, number: Number(number), url: r.data.html_url };
          case 'close':
          case 'reopen':
            r = await this.githubApi('PATCH', issue, { state: action.op === 'close' ? 'closed' : 'open' });
            return { op: action.op, repo, number: Number(number), state: r.data.state };
          case 'add_labels': {
            const labels = csv(render(action.text, ctx));
            r = await this.githubApi('POST', `${issue}/labels`, { labels });
            return { op: action.op, repo, number: Number(number), labels: (r.data || []).map((l) => l.name) };
          }
          case 'remove_label': {
            const label = render(action.text, ctx).trim();
            await this.githubApi('DELETE', `${issue}/labels/${encodeURIComponent(label)}`);
            return { op: action.op, repo, number: Number(number), removed: label };
          }
        }
        throw new Error(`Unknown GitHub operation ${action.op}`);
      }
      case 'mqtt_publish': {
        if (!this.mqtt) throw new Error(this.mqttError || 'MQTT is not configured (set MQTT_URL)');
        const topic = render(action.topic, ctx).trim();
        if (!validTopic(topic)) throw new Error(`"${topic}" is not a valid topic to publish to`);
        if (ctx.trigger.type === 'mqtt' && ctx.trigger.topic === topic) {
          throw new Error(`Refusing to publish to "${topic}": it is the topic that triggered this run`);
        }
        const payload = render(action.payload, ctx);
        this.mqtt.publish(topic, payload, { retain: action.retain });
        return { topic, payload, retain: action.retain };
      }
      default:
        throw new Error(`Unknown action type ${action.type}`);
    }
  }
}

module.exports = { Engine, render, compare, normalize, githubTriggerData, TRIGGER_TYPES, ACTION_TYPES, OPS };
