# Automation Builder

A visual **When → Only if → Then do** automation builder with step-by-step run traces. It reacts to **webhooks, GitHub events, MQTT messages and schedules**. It's modelled on the automation editors that were most requested in GitHub PRs (Home Assistant-style triggers, conditions, actions and tracing).

No runtime dependencies. Node 18 or newer is all you need.

![Automation Builder editor with a run trace](docs/screenshot.png)

## Run it

```bash
npm start            # or: node server.js
```

Open http://localhost:3000. Three sample automations are created on the first start.

| Setting | Default | Example |
|---|---|---|
| `PORT` | `3000` | `PORT=8080 npm start` |
| `HOST` | `127.0.0.1` (this computer only) | `HOST=0.0.0.0` to accept webhooks from other machines |
| `DATA_DIR` | `./data` | where `db.json` is stored |
| `GITHUB_TOKEN` | – | token used by **GitHub** actions (needs Issues / Pull requests: write) |
| `GITHUB_API_URL` | `https://api.github.com` | for GitHub Enterprise |
| `MQTT_URL` | – | broker for MQTT triggers and actions, e.g. `mqtt://user:pass@192.168.1.10:1883` or `mqtts://…:8883` |

Run the end-to-end tests with `npm install && npm test`. The install only adds a test MQTT broker; the app itself needs nothing.

## What it does

**Triggers (When)**
- **Manual**: the *Run now* button, with a JSON test payload.
- **Webhook**: `POST /hooks/<id>?token=<secret>` (JSON, form or text body). The URL and a ready-made `curl` command appear in the editor after you save.
- **Every N seconds**: minimum 5.
- **Daily at HH:MM**: uses the server's local time.
- **GitHub event**: issues, pull requests, pushes, comments and more. Filter by event, action (for example `opened` or `labeled`) and repository. Deliveries are verified with a signing secret, so forged calls are rejected.
- **MQTT message**: listens on a topic with `+` and `#` wildcards. JSON payloads are parsed automatically, and retained messages the broker replays on connect are ignored unless you turn that off.

**Conditions (Only if)**: compare any value (`trigger.body.temp`, `vars.x`, …) using equals, not equal, greater or less than, contains, has a value, or is empty. All conditions must pass.

**Actions (Then do)**, run top to bottom:
- Send notification (shown in the Notifications tab)
- HTTP request (any method, JSON headers and body, 15 s timeout)
- Write to log (server console)
- Set variable
- Wait (0–300 s)
- Continue only if… (a condition partway through the action list)
- **GitHub**: comment, close, reopen, add labels, remove a label, or create an issue
- **MQTT: publish message** (optionally retained)

Each action can be moved up or down, duplicated or deleted, and can be set to *keep going if this step fails*.

**Templates.** Text fields accept `{{ … }}`:
`{{trigger.body.field}}`, `{{trigger.query.x}}`, `{{steps.1.status}}`, `{{steps.1.body.name}}`, `{{vars.my_var}}`, `{{now}}`, `{{automation.name}}`.
GitHub events add `{{trigger.repo}}`, `{{trigger.number}}`, `{{trigger.title}}`, `{{trigger.action}}`, `{{trigger.label}}`, `{{trigger.labels}}`, `{{trigger.sender}}` and the full `{{trigger.payload.…}}`. MQTT messages add `{{trigger.topic}}` and `{{trigger.payload.…}}`.

**Run traces.** Every run records each condition and action: whether it passed or failed, how long it took, its output and any error. The last 50 runs per automation are kept.

**Other features:** enable or disable automations, single or parallel run mode, JSON import and export, duplicate, search, an unsaved-changes guard, Ctrl+S to save, and light and dark themes.

## Connecting GitHub

1. Start the server with `GITHUB_TOKEN` set, if your automation uses GitHub actions.
2. Create an automation with the **GitHub event** trigger and save it. The editor then shows a **Payload URL** and a **Secret**.
3. In your repository, go to **Settings → Webhooks → Add webhook**. Paste both values, set the content type to `application/json`, and pick the same events.
4. GitHub has to be able to reach the server. Deploy it, or use a tunnel such as `cloudflared tunnel --url http://localhost:3000` or `ngrok http 3000`.

![GitHub trigger](docs/github-trigger.png)

## Connecting MQTT

Start the server with `MQTT_URL=mqtt://user:pass@broker:1883`. Mosquitto, the Home Assistant add-on, EMQX, HiveMQ and others all work. The MQTT trigger card shows whether the broker is connected. The built-in client uses MQTT 3.1.1 with QoS 0 and reconnects automatically.

![MQTT trigger](docs/mqtt-trigger.png)

## Examples

Import these from the editor with **Import JSON**:

- `examples/github-close-issues-labeled-done.json`: comment on an issue and close it when it gets the `done` label
- `examples/github-triage-new-issues.json`: label new issues `triage` and send a notification
- `examples/mqtt-temperature-alert.json`: publish an alert when any room sensor reads above 28°C

## Files

```
server.js        HTTP server: API, webhook endpoint, static files
engine.js        storage, scheduler, conditions, actions, traces
mqtt.js          dependency-free MQTT 3.1.1 client
examples/        importable sample automations
public/          the visual editor (plain HTML/CSS/JS)
test.js          end-to-end API tests
data/db.json     created on first run
```

## API

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/automations` | list (with last run status) |
| POST | `/api/automations` | create |
| GET/PUT/DELETE | `/api/automations/:id` | read / update / delete |
| POST | `/api/automations/:id/run` | run now; body = test payload; returns the trace |
| GET | `/api/automations/:id/traces` | run history |
| GET/DELETE | `/api/notifications` | list / clear notifications |
| POST | `/hooks/:id?token=…` | webhook trigger (returns 202 + traceId) |
| POST | `/github/:id` | GitHub webhook (checked against `X-Hub-Signature-256`) |
| GET | `/api/status` | MQTT connection and GitHub token status |

## Security notes

- By default the server listens on `127.0.0.1` only. The editor API has **no login**, so don't expose it to the internet without putting authentication in front of it, for example a reverse proxy with basic auth.
- Webhook tokens are generated on the server, compared in constant time, and never taken from imported files.
- GitHub webhooks are rejected unless their HMAC-SHA256 signature matches the automation's secret.
- `GITHUB_TOKEN` and the MQTT password come from the server's environment. They're never stored with automations and never included in exports.
- To stop loops, an MQTT automation can't publish to the topic it listens on. Also take care with GitHub automations that react to their own changes, for example commenting on every `issue_comment`.
- HTTP actions can call any URL you give them. Only add automations you trust.
