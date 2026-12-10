# Pulseboard

A small uptime monitor for APIs and services. It polls your endpoints on a schedule, records latency and status history, opens incidents when something goes down, and shows it all on a dashboard. The backend is plain TypeScript on Node's built-in modules, and the frontend is vanilla HTML, CSS and JS. There are no runtime dependencies.

Built by [@Reemesh123](https://github.com/Reemesh123).

## Quick start

Requires Node.js 20 or newer.

```bash
git clone https://github.com/Reemesh123/pulseboard.git
cd pulseboard
npm install && npm start
```

Open <http://localhost:3000>, add an endpoint, and the first check runs right away.

`npm start` compiles the TypeScript before launching. Configuration is via environment variables:

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `3000` | HTTP port |
| `PULSEBOARD_DATA` | `data/pulseboard.json` | Path of the JSON data file |
| `CHECK_INTERVAL_MS` | `30000` | How often all targets are checked |

## Architecture

```
src/
  store.ts     JSON-file persistence: targets, checks, incidents, stats
  monitor.ts   health-check runner, retries, status transitions, scheduler
  server.ts    REST API + static file server
public/
  index.html   dashboard markup
  styles.css   dark theme
  app.js       talks to the API, renders the dashboard
tests/
  monitor.test.ts
```

- **Store.** State lives in memory and is mirrored to a single JSON file. Every write goes through a promise queue, so concurrent requests can't interleave. Each save writes a temp file and renames it, so a crash can't leave a half-written file. History is capped at 1000 checks per target.
- **Monitor.** `runCheck` makes an HTTP(S) `GET` with a timeout, measures latency with `performance.now()`, and retries failed attempts. A 2xx or 3xx response counts as UP, and redirects aren't followed. The scheduler runs every target on an interval and skips a tick if the previous one is still running.
- **Status transitions and incidents.** Each recorded check is compared with the target's previous status. Any move to `DOWN` opens an incident, and the next `UP` resolves it. A new target starts as `UNKNOWN`, shown as "Pending" in the UI until its first check finishes.
- **Server.** A small router over `node:http`. Anything outside `/api/` is served from `public/`, with path traversal blocked.
- **Dashboard.** It fetches `/api/targets` and `/api/stats` every 10 seconds, and polls faster while any target is still pending. If the server is unreachable it keeps the last data on screen and shows an offline indicator.

## API

All request and response bodies are JSON. Errors look like `{ "error": "message" }`.

| Method | Endpoint | Description | Success |
| --- | --- | --- | --- |
| `GET` | `/api/targets` | List all targets with their current status | `200` array of targets |
| `POST` | `/api/targets` | Add a target. Body: `url` (required), `name`, `timeoutMs` (100–60000, default 5000), `retries` (0–5, default 1) | `201` the new target |
| `DELETE` | `/api/targets/:id` | Remove a target with its history and incidents | `204` |
| `POST` | `/api/check-now` | Check every target now, or one with `?id=<targetId>` | `200` `{ checked, results }` |
| `GET` | `/api/stats` | Totals, per-target uptime and latency (avg, p95, min, max), and the 20 most recent incidents | `200` |

Failures return `400` for validation errors, `404` for an unknown target or path, and `405` for a wrong method.

```bash
curl -X POST localhost:3000/api/targets \
  -H 'content-type: application/json' \
  -d '{"name":"Example","url":"https://example.com","timeoutMs":3000,"retries":1}'

curl localhost:3000/api/stats
curl -X POST localhost:3000/api/check-now
```

## Tests

```bash
npm test
```

This builds the project and runs the suite with `node:test`. The tests start a local mock HTTP server and cover healthy, failing, flaky, slow and hanging endpoints, retry behavior, timeouts, latency measurement, status transitions and incidents, and store persistence.

## Notes

- **No authentication.** Anyone who can reach the server can add or delete targets, so keep it on localhost or behind a reverse proxy with auth.
- **Latency bars are browser-side.** The API exposes aggregate stats and the latest latency, not per-check history. The dashboard records each new check it sees in `localStorage`, up to the last 30 per target, so a fresh browser starts with empty bars.
- **Single process.** The JSON store is meant for one server instance with a modest number of targets.
- Add `node_modules/`, `dist/` and `data/` to your `.gitignore`.