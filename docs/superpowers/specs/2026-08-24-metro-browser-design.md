# Metro Browser — Design Spec

**Date:** 2026-08-24
**Status:** Approved (design), pre-implementation
**Owner:** Metro Browser maintainers

## 1. Summary

Metro Browser is a headless-browser-as-a-service platform hosted on the target PaaS
(internal PaaS). It exposes browser automation to internal callers and AI agents
through multiple interfaces (REST, WebSocket/CDP, MCP, async jobs) backed by a
horizontally scalable pool of Chromium instances.

It serves four workloads on one shared engine:

1. **Agent/LLM browsing** — expose browser control to AI agents (navigate, click,
   read, act).
2. **Scraping / extraction** — fetch pages, return structured data / LLM-ready text.
3. **Screenshots / PDF** — render pages to images or PDFs.
4. **Automated testing** — drive web apps for E2E / synthetic checks (remote CDP).

## 2. Goals & non-goals

**Goals**
- One deployable platform, multiple interfaces on a shared browser pool.
- Horizontal scalability as an explicit day-one target (split control-plane /
  workers).
- Isolation between callers; safe against SSRF and abuse.
- Clean phased build with independently testable modules.

**Non-goals (YAGNI for now)**
- Public/external multi-tenant SaaS billing.
- Non-Chromium engines in P1–P4 (Playwright allows Firefox/WebKit later; not
  required initially).
- Human-facing UI / dashboard beyond `/healthz` + `/metrics`.

## 3. Architecture

Chosen approach: **split control-plane / browser-workers** ("Option B"),
implemented from the start for maximum scalability.

```
                    ┌──────────────────────────────────┐
  callers ────────► │        API Gateway (pod pool)     │
 HTTP / WS / MCP    │  auth · quotas · router · MCP srv │
                    └───────┬──────────────────┬────────┘
                            │ session→worker    │ enqueue
                            │ map (Redis)       │
              ┌─────────────▼───────┐     ┌─────▼──────┐
              │  Browser-Worker pod │ ... │ Job runner │ (workers pull)
              │  Playwright pool    │     └─────┬──────┘
              │  CDP endpoint       │           │
              └─────────┬───────────┘           │
                        │                        │
          Redis (sessions, jobs, quotas)  Object store (artifacts, S3-compatible)
```

### Deployables (monorepo, shared types package)

- **gateway** — stateless. Terminates HTTP/WS/MCP. AuthN/Z, quota enforcement,
  request validation. **Router** picks a worker for new sessions and sticky-routes
  existing sessions to their owning worker (lookup in Redis). Proxies CDP/WS
  gateway↔worker. Enqueues async jobs.
- **browser-worker** — owns the Playwright browser pool. Launches/recycles
  Chromium, one `BrowserContext` per session, exposes an internal control API +
  CDP endpoint, reports capacity/health, and pulls async jobs from the queue.

### Shared infrastructure

- **Redis** — session registry, job queue, quota counters, worker
  heartbeats/registry.
- **Object store** — S3-compatible bucket for artifacts (screenshots, PDFs,
  scrape output), served via presigned URLs.
- **Metrics** — Prometheus `/metrics` endpoint on both deployables.

## 4. Modules (each testable in isolation)

| Module        | Home    | Responsibility                                   | Depends on              |
|---------------|---------|--------------------------------------------------|-------------------------|
| `browser-pool`| worker  | launch/recycle/health browsers, vend contexts    | Playwright              |
| `session-mgr` | worker  | context lifecycle per session, TTL, cleanup      | browser-pool, Redis     |
| `worker-api`  | worker  | internal HTTP/WS: actions, CDP, capacity report  | session-mgr             |
| `router`      | gateway | choose worker, sticky map, health-aware routing  | Redis, worker registry  |
| `auth`        | gateway | API key + platform JWT verify, quota check         | Redis                   |
| `public-api`  | gateway | REST + WS endpoints, request validation          | router, auth            |
| `mcp-server`  | gateway | MCP tools → session actions                      | public-api core         |
| `job-runner`  | worker  | async job execution, write artifacts             | session-mgr, artifacts  |
| `artifacts`   | both    | put/get object store, presign URLs               | object store            |
| `shared`      | pkg     | types, protocol contracts, config, logging       | —                       |

Each module has a documented interface: what it does, how to use it, what it
depends on. Boundaries chosen so internals can change without breaking consumers
(e.g., the pool can move from in-process to networked without changing the API
surface).

## 5. Session & data flow

**Sync action (agent / testing)**
1. `POST /sessions` → gateway auth + quota → router picks worker
   (least-loaded, healthy) → worker creates `BrowserContext` → returns session id,
   map stored in Redis.
2. `POST /sessions/:id/action` (navigate / click / type / read / eval) → router
   looks up owning worker → proxies to `worker-api` → result returned.
3. Idle TTL or `DELETE /sessions/:id` → worker destroys context, frees slot,
   Redis entry cleared.

**One-shot (screenshot / pdf / scrape)**
- Single `POST /screenshot` (etc.) → router → worker creates an ephemeral context,
  performs the work, returns an artifact URL, destroys the context. No session id.

**Async batch**
- `POST /jobs` → enqueue in Redis → worker pulls → executes → writes artifact →
  status via `GET /jobs/:id` or an optional callback webhook.

**CDP passthrough**
- `GET /sessions/:id/cdp` (WS upgrade) → gateway proxies raw CDP to the worker's
  browser → remote Playwright/Puppeteer via `connectOverCDP`.

## 6. API surface

**REST**
- `POST /screenshot` — render URL/HTML to PNG/JPEG.
- `POST /pdf` — render URL/HTML to PDF.
- `POST /scrape` — extract via CSS/XPath selectors, readability text, and optional
  LLM-ready markdown.
- `POST /sessions`, `POST /sessions/:id/action`, `DELETE /sessions/:id` — stateful
  session control.
- `POST /jobs`, `GET /jobs/:id` — async batch.
- `GET /healthz`, `GET /metrics`.

**MCP tools**
- `navigate`, `click`, `type`, `read_page` (a11y tree / markdown), `extract`,
  `screenshot`, `eval_js`.

**WebSocket**
- CDP proxy (`/sessions/:id/cdp`) + live session action stream.

## 7. Cross-cutting concerns

**Isolation**
- Context-per-session by default.
- Per-tenant dedicated-worker mode as a config flag (hard isolation for
  sensitive/untrusted workloads).

**Security**
- **SSRF guard** — block private/link-local ranges and cloud metadata endpoints
  (e.g. 169.254.169.254). Critical: the service fetches arbitrary URLs.
- URL allow/deny lists per key.
- `eval_js` sandboxed and gated per API key (off by default).
- Resource caps: max page size, navigation timeout, downloads off by default.

**Limits**
- Per-key quotas: RPS, concurrent sessions, monthly volume.
- Global backpressure → HTTP 429 when the worker pool is saturated.

**Reliability**
- Worker heartbeat + drain-on-shutdown protocol.
- Browser crash auto-restart within a worker.
- Session reaper for orphaned contexts.
- Gateway reroutes away from unhealthy/draining workers.

**Observability**
- Structured JSON logs with a request/trace id propagated gateway→worker.
- Prometheus metrics: pool utilization, active session count, action latency,
  browser crash rate, queue depth.

## 8. Auth model (default)

- API keys per client with per-key quotas (default).
- Accept the target PaaS-native identity (mTLS or signed JWT from the mesh) when
  available, to avoid a separate key store.
- Fresh browser context per request/session for soft isolation.

## 9. Phasing (build order)

- **P1 — Core worker:** `browser-pool` + `session-mgr` + `worker-api`. Runs local,
  single worker. Sync actions + screenshot working end to end.
- **P2 — Gateway + Redis:** `auth`, `router`, sticky sessions, public REST API,
  artifact store. Multi-worker routing.
- **P3 — Scale features:** async job queue, CDP proxy, quotas/backpressure, worker
  autoscale signals, drain protocol.
- **P4 — MCP + extraction:** MCP server, scrape/markdown extraction, webhooks.
- **P5 — Hardening:** SSRF/security, per-tenant isolation mode, full observability,
  load test to the target scale.

**Scale target:** medium (10–100 concurrent) with a clear horizontal path to large
(100s–1000s) via replica count on both pools.

## 10. Open questions (need the target PaaS docs)

1. **Deploy contract** — OCI image push, buildpack, or a manifest format? Affects
   packaging in P1.
2. **Managed dependencies** — does the PaaS platform provide managed Redis + object store, or
   do we bring our own?
3. **the PaaS platform-native identity** — is there platform mTLS/JWT to lean on for `auth`,
   or must we ship an API-key store?

## 11. Tech stack

- **Language:** TypeScript (Node.js).
- **Browser automation:** Playwright (Chromium first; Firefox/WebKit available
  later without API changes).
- **State/queue:** Redis.
- **Artifacts:** S3-compatible object store.
- **Metrics:** Prometheus.
- **Repo layout:** monorepo with `gateway`, `browser-worker`, and shared `packages/shared`.
