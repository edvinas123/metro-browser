# Metro Browser

**Headless-browser-as-a-service.** One horizontally scalable pool of Chromium
instances behind a stateless control plane, serving browser automation over REST,
MCP, and remote CDP. Built for agents, scraping, screenshots/PDFs, and automated
testing.

> Status: all core phases (P1–P5) complete and tested. Runs as a containerized
> stack today. See [Roadmap](#roadmap) for what's next.

---

## Why

Running a browser per caller does not scale — Chromium is heavy, leaks, and
crashes under load. Metro Browser separates a **stateless gateway** (auth, quotas,
routing) from a **pool of browser-workers** (the Playwright/Chromium fleet), so
API throughput and browser RAM scale independently. Isolation is per-session
(fresh `BrowserContext`), and the service ships with an SSRF guard because it
fetches arbitrary URLs.

## Features

- **Four workloads, one engine** — agent browsing (navigate/click/read/act),
  scraping/extraction (readability → text + markdown), screenshots/PDFs, and
  remote CDP for test frameworks.
- **Scales horizontally** — stateless gateway, worker pool, all shared state in
  Redis. Sticky session routing; load-balanced new sessions.
- **Isolated by default** — a fresh browser context per session/request; no
  cookie/storage sharing across callers. Per-tenant dedicated-worker mode.
- **Secure** — mandatory SSRF guard (blocks private/link-local/loopback + cloud
  metadata, incl. IPv4-mapped IPv6), auth via JWT or API key with per-key
  capabilities, `eval_js`/downloads off by default, per-key quotas → `429` under
  saturation (never OOM).
- **Resilient** — auto-restart crashed browsers, recycle contexts, reap orphaned
  sessions, graceful drain on shutdown.
- **Async jobs** — enqueue screenshot/PDF jobs, poll results, optional completion
  webhooks.
- **MCP server** — Streamable-HTTP MCP with 7 browser tools for LLM clients.
- **Observable** — Prometheus metrics, trace id propagated gateway→worker,
  structured JSON request logs.
- **Management dashboard at `/ui`** — fleet overview, session list, and a
  request playground, served straight from the gateway.

## Architecture

Two deployables from one monorepo, sharing Redis + an object store.

```
                 ┌─────────────────────────────────────────┐
   REST / MCP    │                 GATEWAY                  │
   CDP (WS)  ───▶│  auth · quotas · router · CDP proxy      │
                 │  (stateless — scale on request volume)   │
                 └───────────────┬──────────────┬───────────┘
                                 │ internal HTTP │ sticky route (Redis)
                        ┌────────▼───┐     ┌─────▼──────┐
                        │  worker 1  │ ... │  worker N  │   Playwright pool
                        │  Chromium  │     │  Chromium  │   (scale on browser RAM)
                        └────────────┘     └────────────┘
                                 │                 │
                        ┌────────▼─────────────────▼────────┐
                        │   Redis  ·  S3-compatible object   │
                        │  (sessions, jobs, quotas, workers) │
                        └────────────────────────────────────┘
```

- **gateway** — terminates HTTP/WS/MCP; authenticates, enforces quotas, validates,
  picks a worker for new sessions and sticky-routes existing ones, proxies CDP,
  enqueues jobs. Holds no browser state.
- **browser-worker** — owns the Playwright pool; one `BrowserContext` per session,
  internal control API + CDP endpoint, reports capacity/health, pulls async jobs.

Full design docs live in [`docs/superpowers/specs/`](docs/superpowers/specs/).

## Quickstart (Docker)

Requires Docker (or a compatible runtime such as colima).

```bash
docker compose up --build
```

Brings up Redis, MinIO, two workers, and the gateway on `:3000`. Then:

```bash
# health
curl -s localhost:3000/healthz

# scrape → text + markdown  (dev API key from docker-compose.yml)
curl -s -X POST localhost:3000/scrape \
  -H 'authorization: Bearer mb_dev_key' -H 'content-type: application/json' \
  -d '{"url":"https://example.com","format":"markdown"}'

# screenshot → artifact URL
curl -s -X POST localhost:3000/screenshot \
  -H 'authorization: Bearer mb_dev_key' -H 'content-type: application/json' \
  -d '{"url":"https://example.com","fullPage":true}'
```

> The API key, internal token, and MinIO credentials in `docker-compose.yml` are
> **dev-only placeholders**. Set your own for anything beyond local use.

Once the stack is up, the management dashboard is at
`http://localhost:3000/ui/` — sign in with an `admin`-capable key (e.g.
`mb_admin_key` from `docker-compose.yml`) to see the fleet overview and
session list.

## Local development (no containers)

```bash
npm install
npm test                 # full test suite (offline)
npm run build            # tsc -b, all workspaces

npm run dev:worker       # browser-worker on :4000
npm run dev:gateway      # gateway on :3000
npm run dev:mcp          # MCP server
npm run dev:ui           # dashboard dev server (Vite, proxies to the gateway)
```

A worker runs standalone (`REGISTRY_MODE=static`); the gateway needs Redis
(`REGISTRY_MODE=redis`) for worker discovery, sticky sessions, and jobs.

## API

All non-public routes require `Authorization: Bearer <key-or-jwt>`.

| Method | Path | Purpose |
|--------|------|---------|
| GET  | `/healthz` | Liveness + registered worker count (public) |
| GET  | `/stats` | Registered workers / capacity |
| GET  | `/metrics` | Prometheus metrics (public) |
| POST | `/sessions` | Create a session |
| POST | `/sessions/:id/action` | Run an action (navigate/click/type/read/screenshot/pdf/extract) |
| DELETE | `/sessions/:id` | Close a session |
| POST | `/scrape` | One-shot scrape → `{ok,data:{url,title,text?,markdown?}}` |
| POST | `/screenshot` | One-shot screenshot → artifact URL |
| GET  | `/artifacts/:id` | Fetch a stored artifact (public) |
| POST | `/jobs` | Enqueue an async job (screenshot/pdf) |
| GET  | `/jobs/:id` · `/jobs/:id/result` | Poll job status / fetch result |
| WS   | `/cdp` | Remote CDP proxy (per-key `cdp` capability) |

Per-app configuration is documented in
[`apps/gateway/README.md`](apps/gateway/README.md) and
[`apps/browser-worker/README.md`](apps/browser-worker/README.md).

## MCP

The MCP server (`apps/mcp`) exposes browser tools over Streamable HTTP for LLM
clients. Run with `npm run dev:mcp`; it proxies to the gateway.

## Security

- **SSRF guard** on every browsing surface — blocks private, link-local,
  loopback, and cloud-metadata addresses (including `::ffff:` IPv4-mapped IPv6).
  Block-by-default; override per-host or globally via env.
- **Auth** — JWT (HS256) or API key; per-key capabilities gate sensitive features
  (`cdp`, `eval_js`), which are off by default. Downloads off by default.
- **Backpressure** — per-key quotas + global caps; returns `429` with
  `Retry-After` under saturation.

Never commit real secrets — configure via env vars (see `.gitignore`).

## Project layout

```
apps/
  gateway/          stateless control plane (REST/WS/MCP termination, routing)
  browser-worker/   Playwright pool + control API + CDP endpoint
  mcp/              MCP (Streamable HTTP) server
packages/
  shared/           shared contract types (no duplication across deployables)
scripts/
  loadtest.mjs      manual load-test driver
docs/superpowers/   design specs + implementation plans
```

## Testing

```bash
npm test             # vitest, entire suite, offline
node scripts/loadtest.mjs --url http://localhost:3000 --key mb_dev_key --conc 20 --secs 20
```

Each module is testable in isolation with its dependencies mocked.

## Roadmap

Core P1–P5 shipped. Next up (see `docs/superpowers/`):

- Concrete S3/MinIO `ArtifactStore` (design approved).
- Redis-backed key/quota/session stores; reliable job queue.
- Signed webhooks; MCP per-caller credential passthrough.

## License

[MIT](LICENSE) © 2026 Edvinas Bakanas
