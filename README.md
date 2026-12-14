# Automation Builder

A visual **When → Only if → Then do** automation builder with step-by-step run traces. It's modelled on the automation editors that were most requested in GitHub PRs (Home Assistant-style triggers, conditions, actions and tracing).

No dependencies. Node 18 or newer is all you need.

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

Run the end-to-end tests with `npm test`.

## What it does

**Triggers (When)**
- **Manual**: the *Run now* button, with a JSON test payload.
- **Webhook**: `POST /hooks/<id>?token=<secret>` (JSON, form or text body). The URL and a ready-made `curl` command appear in the editor after you save.
- **Every N seconds**: minimum 5.
- **Daily at HH:MM**: uses the server's local time.

**Conditions (Only if)**: compare any value (`trigger.body.temp`, `vars.x`, …) using equals, not equal, greater or less than, contains, has a value, or is empty. All conditions must pass.

**Actions (Then do)**, run top to bottom:
- Send notification (shown in the Notifications tab)
- HTTP request (any method, JSON headers and body, 15 s timeout)
- Write to log (server console)
- Set variable
- Wait (0–300 s)
- Continue only if… (a condition partway through the action list)

Each action can be moved up or down, duplicated or deleted, and can be set to *keep going if this step fails*.

**Templates.** Text fields accept `{{ … }}`:
`{{trigger.body.field}}`, `{{trigger.query.x}}`, `{{steps.1.status}}`, `{{steps.1.body.name}}`, `{{vars.my_var}}`, `{{now}}`, `{{automation.name}}`.

**Run traces.** Every run records each condition and action: whether it passed or failed, how long it took, its output and any error. The last 50 runs per automation are kept.

**Other features:** enable or disable automations, single or parallel run mode, JSON import and export, duplicate, search, an unsaved-changes guard, Ctrl+S to save, and light and dark themes.

## Files

```
server.js        HTTP server: API, webhook endpoint, static files
engine.js        storage, scheduler, conditions, actions, traces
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

## Security notes

- By default the server listens on `127.0.0.1` only. The editor API has **no login**, so don't expose it to the internet without putting authentication in front of it, for example a reverse proxy with basic auth.
- Webhook tokens are generated on the server, compared in constant time, and never taken from imported files.
- HTTP actions can call any URL you give them. Only add automations you trust.
