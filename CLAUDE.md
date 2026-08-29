# Metro Browser

Headless-browser-as-a-service platform hosted on **the target PaaS** (internal PaaS).
Exposes browser automation to internal callers and AI agents over multiple
interfaces, backed by a horizontally scalable pool of Chromium instances.

**Full design:** [docs/superpowers/specs/2026-08-24-metro-browser-design.md](docs/superpowers/specs/2026-08-24-metro-browser-design.md)

## What it does

One shared browser engine serving four workloads:

1. Agent/LLM browsing (navigate, click, read, act)
2. Scraping / extraction (structured data, LLM-ready text/markdown)
3. Screenshots / PDF rendering
4. Automated testing (remote CDP)

## Tech stack

- **Language:** TypeScript (Node.js)
- **Browser:** Playwright (Chromium first; Firefox/WebKit later, no API change)
- **State/queue:** Redis
- **Artifacts:** S3-compatible object store
- **Metrics:** Prometheus
- **Repo:** monorepo — `gateway`, `browser-worker`, `packages/shared`

## Architecture (split control-plane / workers)

Two deployables from a shared monorepo:

- **gateway** — stateless. Terminates HTTP/WS/MCP. Auth, quotas, request
  validation, routing. Picks a worker for new sessions and sticky-routes existing
  sessions (map in Redis). Proxies CDP/WS. Enqueues async jobs.
- **browser-worker** — owns the Playwright pool. Launches/recycles Chromium, one
  `BrowserContext` per session, internal control API + CDP endpoint, reports
  capacity/health, pulls async jobs.

Shared infra: Redis (sessions, jobs, quotas, worker registry) + object store
(artifacts, presigned URLs).

## Core principles

1. **Scalability first.** Control-plane and browser-workers scale independently.
   Never couple API throughput to browser RAM. Gateway stateless; all shared state
   in Redis.
2. **Isolation by default.** Fresh `BrowserContext` per session/request. Never
   share cookies/storage across callers. Per-tenant dedicated-worker mode exists
   for sensitive workloads.
3. **Security is not optional.** The service fetches arbitrary URLs — SSRF guard
   (block private/link-local + cloud metadata endpoints) is mandatory. `eval_js`
   off by default, gated per key. Downloads off by default. Resource caps enforced.
4. **Modules over monolith.** Each module (`browser-pool`, `session-mgr`, `router`,
   `auth`, etc.) has a documented interface — what it does, how to use it, what it
   depends on. Internals change without breaking consumers. Keep files focused; a
   large file signals it does too much.
5. **Every browser leaks.** Assume Chromium crashes and leaks under load. Recycle
   contexts, auto-restart crashed browsers, reap orphaned sessions, drain workers
   gracefully on shutdown.
6. **Fail with backpressure, not OOM.** Enforce per-key quotas and global limits.
   Return 429 under saturation; never let load cascade into worker OOM.
7. **Observable by default.** Structured JSON logs, a trace id propagated
   gateway→worker, Prometheus metrics on pool utilization, sessions, latency,
   crash rate, queue depth.

## Build phasing — all phases complete (merged to main)

- **P1 ✅** Core worker: `browser-pool` + `session-mgr` + `worker-api` (sync actions +
  screenshot).
- **P2 ✅** Gateway + Redis: auth (JWT + API key), router, sticky sessions, REST API,
  quotas, artifacts. (P2a routing, P2b auth/quotas/artifacts.)
- **P3 ✅** Scale: resilience (metrics `/metrics`+`/stats`, graceful drain, saturation
  backpressure), async jobs (Redis queue, screenshot/pdf), CDP proxy. (P3c, P3a, P3b.)
- **P4 ✅** MCP + extraction: `extract`/`/scrape` (readability + markdown), MCP server
  (Streamable HTTP), completion webhooks. (P4a, P4b, P4c.)
- **P5 ✅** Hardening: SSRF guard (all browsing surfaces), per-tenant isolation
  (worker labels + router filter), observability (trace-id, request logs, MCP idle
  reaper, load-test script). (P5a, P5b, P5c.)

Specs in `docs/superpowers/specs/`, plans in `docs/superpowers/plans/`.

## Deferred backlog (behind interfaces / documented; not yet built)

- Concrete job-result store (Redis blob today). S3 `ArtifactStore` — done (gateway-served, config-selected via `ARTIFACT_STORE=s3`).
- Presigned-direct artifact URLs + routing async job results to S3 (S3 store is gateway-served today; job results still in `RedisJobQueue`).
- Redis-backed `KeyStore` / `Quotas` / `SessionMap` (in-memory today).
- Reliable job queue (RPOP is at-most-once); per-tenant job queues.
- IP-pinning forward proxy for full DNS-rebinding + CDP-navigation SSRF coverage.
- Signed/HMAC webhooks; MCP per-caller credential passthrough.

## Open questions (need the target PaaS docs)

Individual-worker addressability (sticky routing depends on it), managed vs BYO
Redis/object-store, deploy contract (OCI image assumed).

## Conventions

- TypeScript strict mode. Explicit interfaces at module boundaries.
- Tests alongside modules; each module testable in isolation (mock its deps).
- Shared types live in `packages/shared` — no duplicated contract types across
  deployables.
- Config via env vars; secrets never committed.

## Open questions (need the target PaaS docs)

1. Deploy contract — OCI image, buildpack, or manifest?
2. Does the PaaS platform provide managed Redis + object store, or bring our own?
3. the PaaS platform-native identity (mTLS/JWT) for auth, or ship an API-key store?
