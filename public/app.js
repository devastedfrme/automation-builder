'use strict';
// Visual editor for automations. Plain JavaScript, no build step.

// ---------- definitions ----------

const TRIGGERS = {
  manual: { label: 'Manual (Run now button)' },
  webhook: { label: 'Webhook (HTTP call)' },
  interval: { label: 'Every N seconds' },
  daily: { label: 'Daily at a time' },
  github: { label: 'GitHub event' },
  mqtt: { label: 'MQTT message' },
};

const GITHUB_OPS = [
  ['comment', 'Comment on issue/PR'], ['close', 'Close issue/PR'], ['reopen', 'Reopen issue/PR'],
  ['add_labels', 'Add labels'], ['remove_label', 'Remove a label'], ['create_issue', 'Create an issue'],
];

function githubFields(a) {
  const repo = { key: 'repo', label: 'Repository (owner/name)', placeholder: '{{trigger.repo}}' };
  const number = { key: 'number', label: 'Issue/PR number', placeholder: '{{trigger.number}}', width: 'narrow' };
  const op = { key: 'op', label: 'Operation', type: 'select', options: GITHUB_OPS, rerender: true };
  switch (a.op) {
    case 'create_issue':
      return [[op, repo], [{ key: 'text', label: 'Title' }], [{ key: 'body', label: 'Body (Markdown)', type: 'textarea' }]];
    case 'comment':
      return [[op, repo, number], [{ key: 'text', label: 'Comment (Markdown)', type: 'textarea', placeholder: 'Thanks @{{trigger.sender}}!' }]];
    case 'add_labels':
      return [[op, repo, number], [{ key: 'text', label: 'Labels (comma-separated)', placeholder: 'triage, needs-info' }]];
    case 'remove_label':
      return [[op, repo, number], [{ key: 'text', label: 'Label', placeholder: 'in-progress' }]];
    default:
      return [[op, repo, number]];
  }
}

const OPS = [
  ['==', 'equals'], ['!=', 'does not equal'], ['>', 'greater than'], ['>=', 'at least'],
  ['<', 'less than'], ['<=', 'at most'], ['contains', 'contains'], ['exists', 'has a value'], ['not_exists', 'is empty'],
];

const ACTIONS = {
  notify: {
    label: 'Send notification',
    defaults: { title: 'Heads up', message: '' },
    fields: [
      { key: 'title', label: 'Title' },
      { key: 'message', label: 'Message', type: 'textarea', placeholder: 'Temperature is {{trigger.body.temp}}' },
    ],
  },
  http: {
    label: 'HTTP request',
    defaults: { method: 'POST', url: 'https://', headers: '', body: '' },
    fields: [
      { key: 'method', label: 'Method', type: 'select', options: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'], width: 'narrow' },
      { key: 'url', label: 'URL', placeholder: 'https://example.com/api' },
      { key: 'headers', label: 'Headers (JSON)', type: 'textarea', placeholder: '{"Authorization": "Bearer …"}' },
      { key: 'body', label: 'Body', type: 'textarea', placeholder: '{"text": "{{trigger.body.message}}"}' },
    ],
  },
  log: {
    label: 'Write to log',
    defaults: { message: '' },
    fields: [{ key: 'message', label: 'Message', placeholder: 'Ran at {{now}}' }],
  },
  set_var: {
    label: 'Set variable',
    defaults: { name: 'my_var', value: '' },
    fields: [
      { key: 'name', label: 'Name (use as {{vars.name}})', width: 'narrow' },
      { key: 'value', label: 'Value', placeholder: '{{trigger.body.user}}' },
    ],
  },
  delay: {
    label: 'Wait',
    defaults: { seconds: 5 },
    fields: [{ key: 'seconds', label: 'Seconds (0–300)', type: 'number', min: 0, max: 300 }],
  },
  condition: {
    label: 'Continue only if…',
    defaults: { field: 'steps.1.status', op: '==', value: '200' },
    fields: 'condition',
  },
  github: {
    label: 'GitHub: issue / PR action',
    defaults: { op: 'comment', repo: '{{trigger.repo}}', number: '{{trigger.number}}', text: '', body: '' },
    fields: githubFields,
  },
  mqtt_publish: {
    label: 'MQTT: publish message',
    defaults: { topic: 'home/alerts', payload: '', retain: false },
    fields: () => [
      [{ key: 'topic', label: 'Topic', placeholder: 'home/{{trigger.body.room}}/alert' }],
      [{ key: 'payload', label: 'Payload', type: 'textarea', placeholder: '{"temp": {{trigger.payload.temp}}}' }],
      [{ key: 'retain', label: 'Retain (broker keeps the last message for new subscribers)', type: 'checkbox' }],
    ],
  },
};

// ---------- state ----------

const state = {
  automations: [],
  currentId: null,
  draft: null,
  dirty: false,
  traces: [],
  openTraceId: null,
  tab: 'runs',
  notifications: [],
  filter: '',
  testPayload: '{\n  "room": "Office",\n  "temp": 31\n}',
  running: false,
  status: { mqtt: { configured: false }, github: { tokenConfigured: false } },
};

const $ = (sel) => document.querySelector(sel);
const clone = (x) => JSON.parse(JSON.stringify(x));

function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  let value, checked;
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'class') el.className = v;
    else if (k === 'value') value = v;
    else if (k === 'checked') checked = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of kids.flat(Infinity)) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  if (value !== undefined) el.value = value;
  if (checked !== undefined) el.checked = checked;
  return el;
}

async function api(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { error: text }; }
  if (!res.ok) throw new Error((data && data.error) || res.statusText);
  return data;
}

let toastTimer;
function toast(msg, isError) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = 'toast show' + (isError ? ' error' : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.className = 'toast'), isError ? 4500 : 2200);
}

function timeAgo(iso) {
  const s = Math.round((Date.now() - Date.parse(iso)) / 1000);
  if (s < 5) return 'just now';
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return new Date(iso).toLocaleString();
}

function triggerSummary(t) {
  if (!t) return '';
  if (t.type === 'interval') {
    const s = t.seconds;
    return s % 3600 === 0 ? `Every ${s / 3600} h` : s % 60 === 0 ? `Every ${s / 60} min` : `Every ${s}s`;
  }
  if (t.type === 'daily') return `Daily at ${t.at}`;
  if (t.type === 'webhook') return 'Webhook';
  if (t.type === 'github') return `GitHub: ${t.events || ''}`;
  if (t.type === 'mqtt') return `MQTT: ${t.topic || ''}`;
  return 'Manual';
}

// ---------- data loading ----------

async function loadList() {
  state.automations = await api('GET', '/api/automations');
  renderList();
}

async function loadTraces() {
  if (!state.currentId) { state.traces = []; return; }
  state.traces = await api('GET', `/api/automations/${state.currentId}/traces`);
}

async function loadNotifications() {
  state.notifications = await api('GET', '/api/notifications');
}

async function loadStatus() {
  state.status = await api('GET', '/api/status');
}

function mqttStatusLine() {
  const m = state.status.mqtt;
  if (!m.configured) return h('div', { class: 'warn-note' }, `Broker not set up: ${m.error || 'set MQTT_URL'}. Example: MQTT_URL=mqtt://user:pass@192.168.1.10:1883`);
  return h('div', { class: m.connected ? 'ok-note' : 'warn-note' },
    m.connected ? `Connected to ${m.broker}` : `Not connected to ${m.broker}${m.error ? ` — ${m.error}` : ' (retrying)'}`);
}

function confirmDiscard() {
  return !state.dirty || confirm('You have unsaved changes. Discard them?');
}

async function select(id) {
  if (id === state.currentId) return;
  if (!confirmDiscard()) return;
  const a = state.automations.find((x) => x.id === id);
  state.currentId = a ? a.id : null;
  state.draft = a ? toDraft(a) : null;
  state.dirty = false;
  state.openTraceId = null;
  location.hash = a ? a.id : '';
  await loadTraces();
  renderAll();
}

function toDraft(a) {
  const { id, name, description, enabled, mode, trigger, conditions, actions } = clone(a);
  return { id, name, description, enabled, mode, trigger, conditions, actions };
}

// ---------- sidebar ----------

function renderList() {
  const ul = $('#list');
  ul.replaceChildren();
  const f = state.filter.toLowerCase();
  const items = state.automations.filter((a) => !f || a.name.toLowerCase().includes(f));
  if (!items.length) ul.append(h('li', { class: 'muted' }, state.automations.length ? 'No matches' : 'No automations yet'));
  for (const a of items) {
    const status = a.running ? 'running' : a.lastRun ? a.lastRun.status : '';
    ul.append(
      h('li', {
        class: [a.id === state.currentId && 'active', !a.enabled && 'disabled'].filter(Boolean).join(' '),
        onclick: () => select(a.id),
        title: a.lastRun ? `Last run: ${a.lastRun.status}, ${timeAgo(a.lastRun.startedAt)}` : 'Never run',
      },
        h('span', { class: `dot ${status}` }),
        h('span', { class: 'item-name' }, a.name),
        h('span', { class: 'item-sub' }, triggerSummary(a.trigger), a.enabled ? '' : ' · off'),
      ),
    );
  }
}

// ---------- editor ----------

function markDirty() {
  if (!state.dirty) {
    state.dirty = true;
    renderToolbarState();
  }
}

function renderToolbarState() {
  const save = $('#save-btn');
  const note = $('#dirty-note');
  if (save) save.disabled = !state.dirty;
  if (note) note.textContent = state.dirty ? 'Unsaved changes' : '';
}

// A labelled input bound to obj[key]. `rerender` redraws the editor after a change (for selects that change layout).
function field(obj, f, rerender) {
  const set = (v) => { obj[f.key] = v; markDirty(); if (rerender || f.rerender) renderEditor(); };
  let input;
  if (f.type === 'checkbox') {
    return h('label', { class: 'check' },
      h('input', { type: 'checkbox', checked: !!obj[f.key], onchange: (e) => set(e.target.checked) }), f.label);
  }
  if (f.type === 'textarea') {
    input = h('textarea', { rows: 3, placeholder: f.placeholder || '', value: obj[f.key] ?? '', oninput: (e) => set(e.target.value) });
  } else if (f.type === 'select') {
    input = h('select', { value: obj[f.key], onchange: (e) => set(e.target.value) },
      f.options.map((o) => (Array.isArray(o) ? h('option', { value: o[0] }, o[1]) : h('option', { value: o }, o))));
  } else {
    input = h('input', {
      type: f.type || 'text', placeholder: f.placeholder || '', value: obj[f.key] ?? '', min: f.min, max: f.max, step: f.step,
      oninput: (e) => set(f.type === 'number' ? (e.target.value === '' ? '' : Number(e.target.value)) : e.target.value),
    });
  }
  return h('label', { class: 'field', style: f.width === 'narrow' ? 'flex: 0 1 150px' : null }, f.label, input);
}

function conditionFields(c) {
  const showValue = !['exists', 'not_exists'].includes(c.op);
  return h('div', { class: 'row' },
    field(c, { key: 'field', label: 'Value at', placeholder: 'trigger.body.temp' }),
    field(c, { key: 'op', label: 'Is', type: 'select', options: OPS, width: 'narrow' }, true),
    showValue ? field(c, { key: 'value', label: 'Compared to', placeholder: '28' }) : null,
  );
}

function renderTrigger(d) {
  const t = d.trigger;
  const typeSelect = h('select', {
    class: 'input', value: t.type,
    onchange: (e) => {
      const type = e.target.value;
      d.trigger = { type };
      if (type === 'interval') d.trigger.seconds = 60;
      if (type === 'daily') d.trigger.at = '08:00';
      if (type === 'github') Object.assign(d.trigger, { events: 'issues', actions: 'labeled', repo: '' });
      if (type === 'mqtt') Object.assign(d.trigger, { topic: 'home/+/temperature', ignore_retained: true });
      markDirty();
      renderEditor();
    },
  }, Object.entries(TRIGGERS).map(([k, v]) => h('option', { value: k }, v.label)));

  const body = [];
  if (t.type === 'interval') body.push(h('div', { class: 'row' }, field(t, { key: 'seconds', label: 'Every (seconds, min 5)', type: 'number', min: 5, width: 'narrow' })));
  if (t.type === 'daily') body.push(h('div', { class: 'row' }, field(t, { key: 'at', label: 'Time (server local time)', type: 'time', width: 'narrow' })));
  if (t.type === 'mqtt') {
    body.push(h('div', { class: 'row' }, field(t, { key: 'topic', label: 'Topic (+ = one level, # = everything below)', placeholder: 'home/+/temperature' })));
    body.push(field(t, { key: 'ignore_retained', label: 'Ignore retained messages (old values the broker replays on connect)', type: 'checkbox' }));
    body.push(h('div', { class: 'muted' }, 'The message is available as trigger.payload (parsed JSON, or text) and its topic as trigger.topic.'));
    body.push(mqttStatusLine());
  }
  if (t.type === 'github') {
    body.push(h('div', { class: 'row' },
      field(t, { key: 'events', label: 'Events (comma-separated, * = all)', placeholder: 'issues, pull_request' }),
      field(t, { key: 'actions', label: 'Only these actions (optional)', placeholder: 'opened, labeled, closed' }),
      field(t, { key: 'repo', label: 'Only this repository (optional)', placeholder: 'owner/name' }),
    ));
    if (t.secret && d.id) {
      const url = `${location.origin}/github/${d.id}`;
      body.push(h('div', { class: 'webhook-box' },
        h('div', { class: 'muted' }, 'In your repository: Settings → Webhooks → Add webhook. Use these values, choose the events you listed, and save. GitHub must be able to reach this server (deploy it, or use a tunnel such as cloudflared or ngrok).'),
        h('div', { class: 'copy-row' }, h('span', { class: 'muted', style: 'width:110px' }, 'Payload URL'), h('code', {}, url), copyBtn(url)),
        h('div', { class: 'copy-row' }, h('span', { class: 'muted', style: 'width:110px' }, 'Content type'), h('code', {}, 'application/json')),
        h('div', { class: 'copy-row' }, h('span', { class: 'muted', style: 'width:110px' }, 'Secret'), h('code', {}, t.secret), copyBtn(t.secret)),
      ));
    } else {
      body.push(h('div', { class: 'muted' }, 'Save to generate the webhook URL and secret.'));
    }
    body.push(h('div', { class: 'muted' }, 'Useful values: trigger.event, trigger.action, trigger.repo, trigger.number, trigger.title, trigger.label, trigger.labels, trigger.sender, trigger.payload.…'));
  }
  if (t.type === 'manual') body.push(h('div', { class: 'muted' }, 'Runs only when you press Run now. Your test payload is available as trigger.body.'));
  if (t.type === 'webhook') {
    if (t.token && d.id) {
      const url = `${location.origin}/hooks/${d.id}?token=${t.token}`;
      const curl = `curl -X POST "${url}" -H "Content-Type: application/json" -d '{"room":"Office","temp":31}'`;
      body.push(h('div', { class: 'webhook-box' },
        h('div', { class: 'muted' }, 'POST JSON, form data or text to this URL. The body is available as trigger.body, query params as trigger.query. Keep the token secret.'),
        h('div', { class: 'copy-row' }, h('code', {}, url), copyBtn(url)),
        h('div', { class: 'copy-row' }, h('code', {}, curl), copyBtn(curl)),
      ));
    } else {
      body.push(h('div', { class: 'muted' }, 'Save to generate the webhook URL.'));
    }
  }

  return h('section', { class: 'section trigger' },
    h('div', { class: 'section-head' }, h('h2', {}, 'When'), h('span', { class: 'hint' }, 'What starts this automation')),
    h('div', { class: 'card' }, h('div', { class: 'card-head' }, typeSelect), body),
  );
}

function copyBtn(text) {
  return h('button', {
    class: 'btn small',
    onclick: async () => {
      try { await navigator.clipboard.writeText(text); toast('Copied'); } catch { toast('Copy failed — select the text instead', true); }
    },
  }, 'Copy');
}

function renderConditions(d) {
  const cards = d.conditions.map((c, i) =>
    h('div', { class: 'card' },
      h('div', { class: 'card-head' },
        h('span', { class: 'num' }, i + 1),
        h('strong', {}, 'Condition'),
        h('span', { class: 'spacer' }),
        h('button', { class: 'icon-btn', title: 'Remove', onclick: () => { d.conditions.splice(i, 1); markDirty(); renderEditor(); } }, '✕'),
      ),
      conditionFields(c),
    ));
  return h('section', { class: 'section conditions' },
    h('div', { class: 'section-head' }, h('h2', {}, 'Only if'), h('span', { class: 'hint' }, 'All must pass, otherwise the run stops')),
    cards.length ? h('div', { class: 'stack' }, cards) : h('div', { class: 'empty-hint' }, 'No conditions — every trigger runs the actions.'),
    h('div', { class: 'add-row' },
      h('button', { class: 'btn small', onclick: () => { d.conditions.push({ field: 'trigger.body.', op: '==', value: '' }); markDirty(); renderEditor(); } }, '+ Add condition')),
  );
}

function moveAction(d, i, delta) {
  const j = i + delta;
  if (j < 0 || j >= d.actions.length) return;
  [d.actions[i], d.actions[j]] = [d.actions[j], d.actions[i]];
  markDirty();
  renderEditor();
}

function renderActions(d) {
  const nodes = [];
  d.actions.forEach((a, i) => {
    const def = ACTIONS[a.type];
    const typeSelect = h('select', {
      class: 'input', value: a.type,
      onchange: (e) => { d.actions[i] = { type: e.target.value, ...clone(ACTIONS[e.target.value].defaults) }; markDirty(); renderEditor(); },
    }, Object.entries(ACTIONS).map(([k, v]) => h('option', { value: k }, v.label)));

    let fields;
    if (def.fields === 'condition') fields = conditionFields(a);
    else if (typeof def.fields === 'function') {
      fields = def.fields(a).map((row) => h('div', { class: 'row' }, row.map((f) => field(a, f))));
      if (a.type === 'github' && !state.status.github.tokenConfigured) {
        fields.push(h('div', { class: 'warn-note' }, 'Set GITHUB_TOKEN on the server (a token with Issues/Pull requests write access) before this action can run.'));
      }
      if (a.type === 'mqtt_publish' && !state.status.mqtt.configured) {
        fields.push(h('div', { class: 'warn-note' }, 'Set MQTT_URL on the server (e.g. mqtt://user:pass@broker:1883) before this action can run.'));
      }
    } else {
      const ff = def.fields.map((f) => field(a, f));
      fields = a.type === 'http'
        ? [h('div', { class: 'row' }, ff[0], ff[1]), h('div', { class: 'row' }, ff[2], ff[3])]
        : h('div', { class: 'row' }, ff);
    }

    if (i > 0) nodes.push(h('div', { class: 'connector' }));
    nodes.push(h('div', { class: 'card' + (a.type === 'condition' ? ' cond-action' : '') },
      h('div', { class: 'card-head' },
        h('span', { class: 'num' }, i + 1),
        typeSelect,
        h('span', { class: 'spacer' }),
        h('button', { class: 'icon-btn', title: 'Move up', disabled: i === 0, onclick: () => moveAction(d, i, -1) }, '↑'),
        h('button', { class: 'icon-btn', title: 'Move down', disabled: i === d.actions.length - 1, onclick: () => moveAction(d, i, 1) }, '↓'),
        h('button', { class: 'icon-btn', title: 'Duplicate', onclick: () => { d.actions.splice(i + 1, 0, clone(a)); markDirty(); renderEditor(); } }, '⧉'),
        h('button', { class: 'icon-btn', title: 'Remove', onclick: () => { d.actions.splice(i, 1); markDirty(); renderEditor(); } }, '✕'),
      ),
      fields,
      a.type !== 'condition'
        ? h('label', { class: 'check' },
          h('input', { type: 'checkbox', checked: !!a.continue_on_error, onchange: (e) => { a.continue_on_error = e.target.checked; markDirty(); } }),
          'Keep going if this step fails')
        : null,
    ));
  });

  const addSelect = h('select', { class: 'input' },
    h('option', { value: '' }, 'Choose an action…'),
    Object.entries(ACTIONS).map(([k, v]) => h('option', { value: k }, v.label)));
  addSelect.addEventListener('change', () => {
    if (!addSelect.value) return;
    d.actions.push({ type: addSelect.value, ...clone(ACTIONS[addSelect.value].defaults) });
    markDirty();
    renderEditor();
  });

  return h('section', { class: 'section actions' },
    h('div', { class: 'section-head' }, h('h2', {}, 'Then do'), h('span', { class: 'hint' }, 'Runs top to bottom')),
    nodes.length ? h('div', {}, nodes) : h('div', { class: 'empty-hint' }, 'No actions yet.'),
    h('div', { class: 'add-row' }, h('span', { class: 'muted' }, '+ Add'), addSelect),
  );
}

function renderHelp() {
  const item = (code, text) => h('li', {}, h('code', {}, code), ' — ', text);
  return h('details', { class: 'help' },
    h('summary', {}, 'Using values in fields'),
    h('p', { class: 'muted' }, 'Text fields accept {{ … }} placeholders. Condition "Value at" fields take a path without braces.'),
    h('ul', {},
      item('{{trigger.body.temp}}', 'a field from the webhook body or test payload'),
      item('{{trigger.query.x}}', 'a webhook query parameter'),
      item('{{trigger.type}}', 'manual, webhook, interval or daily'),
      item('{{steps.1.status}}', 'output of action 1 (an HTTP step gives status, ok and body)'),
      item('{{steps.1.body.name}}', 'a field from an HTTP JSON response'),
      item('{{vars.my_var}}', 'a value set by a Set variable action'),
      item('{{trigger.number}}', 'GitHub issue/PR number (also trigger.repo, trigger.action, trigger.label, trigger.sender)'),
      item('{{trigger.payload.issue.title}}', 'anything from the GitHub event or MQTT message'),
      item('{{trigger.topic}}', 'the MQTT topic that matched'),
      item('{{now}}', 'current date and time'),
      item('{{automation.name}}', 'this automation’s name'),
    ),
  );
}

function renderEditor() {
  const root = $('#editor');
  const scroll = root.scrollTop;
  const d = state.draft;
  if (!d) {
    root.replaceChildren(h('div', { class: 'empty-state' },
      h('div', {},
        h('h2', {}, 'Build an automation'),
        h('p', {}, 'Pick one on the left, or start a new one.'),
        h('button', { class: 'btn primary', onclick: newAutomation }, '+ New automation'))));
    return;
  }

  const toolbar = h('div', { class: 'toolbar' },
    h('input', { class: 'title-input', value: d.name, 'aria-label': 'Automation name', oninput: (e) => { d.name = e.target.value; markDirty(); } }),
    h('span', { id: 'dirty-note', class: 'dirty-note' }),
    h('button', { id: 'save-btn', class: 'btn primary', onclick: save, title: 'Ctrl+S' }, 'Save'),
    h('div', { class: 'controls' },
      h('label', { class: 'switch' },
        h('input', { type: 'checkbox', checked: d.enabled, onchange: (e) => { d.enabled = e.target.checked; markDirty(); } }), 'Enabled'),
      h('select', {
        class: 'input', style: 'width:auto', value: d.mode, title: 'What happens if it triggers while already running',
        onchange: (e) => { d.mode = e.target.value; markDirty(); },
      }, h('option', { value: 'single' }, 'One run at a time'), h('option', { value: 'parallel' }, 'Allow overlapping runs')),
      h('span', { class: 'push' }),
      h('button', { class: 'btn small', onclick: exportCurrent, title: 'Download as JSON' }, 'Export'),
      h('button', { class: 'btn small', onclick: duplicateCurrent }, 'Duplicate'),
      h('button', { class: 'btn small danger', onclick: deleteCurrent }, 'Delete'),
    ),
  );

  root.replaceChildren(
    toolbar,
    h('textarea', {
      class: 'desc', rows: Math.min(4, Math.max(1, Math.ceil((d.description || '').length / 95))), placeholder: 'Add a description (optional)', value: d.description || '',
      oninput: (e) => { d.description = e.target.value; markDirty(); },
    }),
    renderTrigger(d),
    renderConditions(d),
    renderActions(d),
    renderHelp(),
  );
  renderToolbarState();
  root.scrollTop = scroll;
}

// ---------- panel (runs & notifications) ----------

function renderPanel() {
  const root = $('#panel');
  const tab = (id, label) => h('button', { class: state.tab === id ? 'active' : '', onclick: async () => {
    state.tab = id;
    if (id === 'notifications') await loadNotifications().catch(() => {});
    renderPanel();
  } }, label);

  const body = h('div', { class: 'panel-body' });
  if (state.tab === 'runs') body.append(...renderRuns());
  else body.append(...renderNotifications());

  root.replaceChildren(h('div', { class: 'tabs' }, tab('runs', 'Runs'), tab('notifications', `Notifications${state.notifications.length ? ` (${state.notifications.length})` : ''}`)), body);
}

function renderRuns() {
  if (!state.draft) return [h('p', { class: 'muted' }, 'Select an automation to test it and see its run history.')];
  if (!state.draft.id) return [h('p', { class: 'muted' }, 'Save this automation to run it.')];

  const ta = h('textarea', { spellcheck: 'false', value: state.testPayload, oninput: (e) => (state.testPayload = e.target.value) });
  const runBtn = h('button', { class: 'btn primary', disabled: state.running, onclick: runNow }, state.running ? 'Running…' : '▶ Run now');
  const out = [h('div', { class: 'test-box' },
    h('span', { class: 'lbl' }, 'Test payload (JSON) — available as trigger.body'),
    ta, h('div', {}, runBtn),
  )];

  if (!state.traces.length) {
    out.push(h('p', { class: 'muted' }, 'No runs yet.'));
    return out;
  }
  out.push(h('ul', { class: 'runs' }, state.traces.map(renderTrace)));
  return out;
}

function stepLabel(step) {
  if (step.kind === 'condition') return `Condition ${step.index}`;
  return `${step.index}. ${ACTIONS[step.type] ? ACTIONS[step.type].label : step.type}`;
}

function renderTrace(tr) {
  const open = tr.id === state.openTraceId;
  const head = h('div', { class: 'run-head', onclick: () => { state.openTraceId = open ? null : tr.id; renderPanel(); } },
    h('span', { class: `pill ${tr.status}` }, tr.status),
    h('span', { class: 'when', title: new Date(tr.startedAt).toLocaleString() }, `${timeAgo(tr.startedAt)} · ${tr.trigger.type}`),
    h('span', { class: 'muted' }, tr.durationMs != null ? `${tr.durationMs} ms` : ''),
    h('span', { class: 'muted' }, open ? '▾' : '▸'),
  );
  if (!open) return h('li', { class: 'run' }, head);

  const steps = tr.steps.map((s) => h('li', { class: s.status },
    h('div', { class: 'step-head' }, h('strong', {}, stepLabel(s)), h('span', { class: `pill ${s.status}` }, s.status), h('span', { class: 'ms' }, s.ms != null ? `${s.ms} ms` : '')),
    s.error ? h('div', { class: 'run-error' }, s.error) : null,
    s.output !== undefined ? h('pre', { class: 'out' }, JSON.stringify(s.output, null, 2)) : null,
  ));

  return h('li', { class: 'run' }, head, h('div', { class: 'run-body' },
    tr.error ? h('div', { class: tr.status === 'error' ? 'run-error' : 'muted' }, tr.error) : null,
    h('details', {}, h('summary', { class: 'muted' }, 'Trigger data'), h('pre', { class: 'out' }, JSON.stringify(tr.trigger, null, 2))),
    steps.length ? h('ul', { class: 'timeline' }, steps) : h('div', { class: 'muted' }, 'No steps ran.'),
    tr.vars && Object.keys(tr.vars).length
      ? h('details', {}, h('summary', { class: 'muted' }, 'Variables'), h('pre', { class: 'out' }, JSON.stringify(tr.vars, null, 2)))
      : null,
  ));
}

function renderNotifications() {
  const out = [];
  if (!state.notifications.length) {
    out.push(h('p', { class: 'muted' }, 'Notifications sent by your automations appear here.'));
    return out;
  }
  out.push(h('div', {}, h('button', {
    class: 'btn small', onclick: async () => { await api('DELETE', '/api/notifications'); state.notifications = []; renderPanel(); },
  }, 'Clear all')));
  for (const n of state.notifications) {
    out.push(h('div', { class: 'notif' },
      h('div', { class: 't' }, n.title || '(no title)'),
      n.message ? h('div', { class: 'm' }, n.message) : null,
      h('div', { class: 'meta' }, `${n.automationName} · ${timeAgo(n.at)}`),
    ));
  }
  return out;
}

function renderAll() {
  renderList();
  renderEditor();
  renderPanel();
}

// ---------- commands ----------

function newAutomation() {
  if (!confirmDiscard()) return;
  state.currentId = null;
  state.draft = {
    name: 'New automation', description: '', enabled: true, mode: 'single',
    trigger: { type: 'manual' }, conditions: [],
    actions: [{ type: 'notify', title: 'Hello', message: 'It works! Triggered by {{trigger.type}}' }],
  };
  state.dirty = true;
  state.traces = [];
  location.hash = '';
  renderAll();
}

async function save() {
  const d = state.draft;
  if (!d) return false;
  try {
    const saved = d.id ? await api('PUT', `/api/automations/${d.id}`, d) : await api('POST', '/api/automations', d);
    state.currentId = saved.id;
    state.draft = toDraft(saved);
    state.dirty = false;
    location.hash = saved.id;
    await loadList();
    renderEditor();
    renderPanel();
    toast('Saved');
    return true;
  } catch (e) {
    toast(e.message, true);
    return false;
  }
}

async function runNow() {
  let payload = {};
  if (state.testPayload.trim()) {
    try { payload = JSON.parse(state.testPayload); } catch { return toast('Test payload must be valid JSON', true); }
  }
  if (state.dirty && !(await save())) return;
  state.running = true;
  renderPanel();
  try {
    const trace = await api('POST', `/api/automations/${state.currentId}/run`, payload);
    state.openTraceId = trace.id;
    toast(`Run ${trace.status}`, trace.status === 'error');
  } catch (e) {
    toast(e.message, true);
  } finally {
    state.running = false;
    await Promise.all([loadTraces(), loadList(), loadNotifications()]).catch(() => {});
    renderPanel();
  }
}

async function deleteCurrent() {
  const d = state.draft;
  if (!d) return;
  if (!d.id) { state.draft = null; state.dirty = false; return renderAll(); }
  if (!confirm(`Delete "${d.name}" and its run history? This can't be undone.`)) return;
  try {
    await api('DELETE', `/api/automations/${d.id}`);
    state.currentId = null;
    state.draft = null;
    state.dirty = false;
    state.traces = [];
    location.hash = '';
    await loadList();
    renderAll();
    toast('Deleted');
  } catch (e) { toast(e.message, true); }
}

function portable(d) {
  const { id, ...rest } = clone(d);
  if (rest.trigger) { delete rest.trigger.token; delete rest.trigger.secret; }
  return rest;
}

function duplicateCurrent() {
  if (!state.draft || !confirmDiscard()) return;
  const copy = portable(state.draft);
  copy.name = `${copy.name} (copy)`;
  state.currentId = null;
  state.draft = copy;
  state.dirty = true;
  state.traces = [];
  renderAll();
  toast('Duplicated — press Save to keep it');
}

function exportCurrent() {
  if (!state.draft) return;
  const data = JSON.stringify(portable(state.draft), null, 2);
  const a = h('a', {
    href: URL.createObjectURL(new Blob([data], { type: 'application/json' })),
    download: `${(state.draft.name || 'automation').replace(/[^\w\- ]+/g, '').trim() || 'automation'}.json`,
  });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

async function importFile(file) {
  try {
    const parsed = JSON.parse(await file.text());
    const items = Array.isArray(parsed) ? parsed : [parsed];
    let last;
    for (const item of items) last = await api('POST', '/api/automations', portable(item));
    await loadList();
    state.dirty = false;
    if (last) { state.currentId = null; await select(last.id); }
    toast(`Imported ${items.length} automation${items.length === 1 ? '' : 's'}`);
  } catch (e) {
    toast(`Import failed: ${e.message}`, true);
  }
}

// ---------- wiring ----------

$('#new-btn').addEventListener('click', newAutomation);
$('#search').addEventListener('input', (e) => { state.filter = e.target.value; renderList(); });
$('#import-btn').addEventListener('click', () => $('#import-file').click());
$('#import-file').addEventListener('change', (e) => {
  const f = e.target.files[0];
  e.target.value = '';
  if (f) importFile(f);
});
document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
    e.preventDefault();
    if (state.dirty) save();
  }
});
window.addEventListener('beforeunload', (e) => {
  if (state.dirty) { e.preventDefault(); e.returnValue = ''; }
});

// Refresh status and runs in the background (webhooks and schedules run without the UI).
async function poll() {
  try {
    const before = state.traces.length ? `${state.traces[0].id}:${state.traces[0].status}` : '';
    await Promise.all([loadList(), state.running ? null : loadTraces(), loadNotifications(), loadStatus()]);
    const after = state.traces.length ? `${state.traces[0].id}:${state.traces[0].status}` : '';
    if (before !== after && !state.running) renderPanel();
    else if (state.tab === 'notifications') renderPanel();
  } catch { /* server unreachable; try again later */ }
}

(async function init() {
  try {
    await Promise.all([loadList(), loadNotifications(), loadStatus()]);
  } catch (e) {
    toast(`Could not reach the server: ${e.message}`, true);
  }
  const fromHash = location.hash.slice(1);
  const first = state.automations.find((a) => a.id === fromHash) || state.automations[0];
  if (first) await select(first.id);
  else renderAll();
  setInterval(poll, 4000);
})();
