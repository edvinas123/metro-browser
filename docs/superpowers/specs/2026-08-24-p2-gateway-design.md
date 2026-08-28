# Metro Browser — P2 Gateway Design Spec

**Date:** 2026-08-24
**Status:** Approved (design), pre-implementation
**Owner:** Metro Browser maintainers
**Depends on:** P1 core-worker (merged to main)

## 1. Summary

P2 puts a horizontally scalable **gateway** in front of N P1 browser-workers. The
gateway authenticates callers, enforces quotas, routes each stateful browser
session to the exact worker that holds it, proxies requests, and persists
one-shot artifacts (screenshots) to an object store. Workers gain
self-registration and internal auth.

All external infrastructure (worker discovery, artifact storage) sits behind
interfaces: in-memory/static implementations back the test suite and local dev;
Redis and S3-compatible implementations back production. This keeps the design
agnostic to unresolved the target PaaS decisions (managed vs BYO Redis/object store,
deploy contract).

## 2. Goals & non-goals

**Goals**
- Single authenticated entry point in front of many workers.
- Correct sticky routing for stateful sessions (a session's live BrowserContext
  lives in one worker process and must always be reached there).
- Auth via JWT or API key; per-principal quotas with 429 backpressure.
- Artifacts persisted to an object store, returned as URLs (not inline base64).
- Test suite runs fully offline (no Redis/S3 required).

**Non-goals (deferred)**
- Async job queue, CDP proxy, autoscale-driven backpressure (P3).
- MCP server, scrape/markdown extraction (P4).
- SSRF guard, per-tenant isolation, network policy, metrics, API-key management
  UI, load testing (P5).

## 3. Central architectural decision

**Chosen: registry behind an interface, two implementations ("Option C").**

Browser sessions are stateful — the session's `BrowserContext` lives inside one
worker process — so the gateway must pin each session to that worker and address
it individually (not through a round-robin load balancer). Routing is therefore
built against a `WorkerRegistry` interface:

- **static** impl: worker addresses from env/config (dev, tests).
- **redis** impl: workers self-register with a heartbeat TTL; supports autoscaling.

**Caveat (open, flagged):** this assumes the target PaaS lets the gateway reach
individual worker instances directly (pod IP / instance address). If the PaaS platform only
exposes a service-level load balancer, sticky sessions cannot work as designed —
a networking question for the the PaaS platform team. Stateless one-shot calls
(`/screenshot`, and future `/pdf`, `/scrape`) work either way.

## 4. Architecture

```
 callers ──(JWT | API key)──► ┌──────── Gateway (Fastify) ─────────┐
                              │ auth · quotas · router · proxy     │
                              │        · artifact store            │
                              └───┬───────────────┬────────────────┘
                    session→worker│ (Redis)       │ proxy + internal token
                                  ▼               ▼
                            WorkerRegistry   Browser-Worker A / B / C ...
                            (Redis heartbeat)  (P1 worker-api routes)
                                  │               │ screenshot bytes
                              Redis            Object store (S3/MinIO) ──► URL
```

New deployable: `apps/gateway` (Fastify). Workers are P1's `browser-worker` plus
two additive modules (registrar, internal-auth).

## 5. Modules

| Module | Home | Responsibility | Impls |
|---|---|---|---|
| `worker-registry` | packages/shared (interface) + impls | `list()`, `pick()` healthy least-loaded | static (env), redis (heartbeat TTL) |
| `registrar` | apps/browser-worker | periodic heartbeat of `{id,address,poolAvailable,poolSize}`; no-op in static mode | — |
| `internal-auth` | apps/browser-worker | require shared `INTERNAL_TOKEN` header on all routes except `/healthz` | — |
| `router` | apps/gateway | `pickWorker()` for new session; `workerForSession(id)` via session map | — |
| `session-map` | apps/gateway | Redis `session:{id}→workerId` with TTL | redis + in-memory |
| `proxy` | apps/gateway | forward request to worker address + internal token | — |
| `auth` | apps/gateway | verify JWT or API key; attach principal | — |
| `quotas` | apps/gateway | per-principal counters (concurrent sessions, RPS) → 429 | redis + in-memory |
| `artifact-store` | packages/shared (interface) + impls | `put(bytes, contentType) → { url }` | local/in-memory, S3 |
| `public-api` | apps/gateway | auth'd routes mirroring worker + `/healthz` | — |
| `gateway server` | apps/gateway | wire modules, graceful shutdown | — |

Each module has a documented interface (what it does, how to use it, what it
depends on) and is testable with fakes for its collaborators.

## 6. Data flow

**Create session**
caller → gateway `POST /sessions` → auth + quota check → `router.pickWorker()` →
proxy `POST {worker}/sessions` → store `session:{id} → workerId` in the session
map → return `{ id }`. 503 if no healthy worker; 429 if quota exceeded.

**Action**
`POST /sessions/:id/action` → auth → `router.workerForSession(id)` → proxy to that
worker → return `ActionResult`. 404 if the session map has no entry.

**Delete**
`DELETE /sessions/:id` → auth → proxy delete to owning worker → clear map entry →
decrement the principal's concurrent-session quota.

**One-shot screenshot**
`POST /screenshot` → auth + quota → `router.pickWorker()` → proxy → receive base64
→ `artifactStore.put(bytes, "image/png")` → return `{ url }` (never inline base64).

## 7. Auth & quotas

- **JWT:** verify signature against configured `JWT_PUBLIC_KEY` (asymmetric) or
  `JWT_SECRET` (HMAC); validate `exp` and, if configured, `aud`. Principal = `sub`.
- **API key:** `Authorization: Bearer mb_...`; hash the key and look up
  `apikey:{hash}` in Redis → principal id + limits. Key creation/rotation is out
  of P2 scope — keys are seeded via config/admin script; management UI is later.
- **Selection:** if the bearer value parses as a JWT, verify as JWT; otherwise
  treat it as an API key. 401 if neither validates.
- **Quotas (per principal, Redis):** concurrent-session cap and a simple
  fixed-window RPS limit → 429 when exceeded. In-memory impl for tests.
- **Internal hop:** gateway → worker requests carry `INTERNAL_TOKEN`; workers
  reject requests without it on every route except `/healthz`. This is a partial
  mitigation (a leaked token still grants access) until network policy lands in
  P5.

## 8. Redis key layout (redis impls)

- `worker:{id}` — hash `{address, poolAvailable, poolSize, ts}`, TTL = heartbeat ×
  a small multiple; the set of live workers is the set of non-expired keys.
- `session:{id}` — string `workerId`, TTL aligned to the worker's session TTL.
- `apikey:{hash}` — hash `{principal, maxConcurrent, rps}`.
- `quota:sessions:{principal}` — integer counter (incr on create, decr on
  delete/expire).
- `quota:rps:{principal}:{windowSec}` — integer counter with short TTL.

## 9. Testing strategy

- Interface modules (`worker-registry`, `artifact-store`, `quotas`, `session-map`)
  are unit-tested against **in-memory implementations** — no Redis/S3 needed.
- Gateway routing/proxy is tested end-to-end with **two real local workers** on
  different ports + the static registry + in-memory artifact store. This exercises
  real HTTP proxying and real sticky routing without external services.
- Redis and S3 implementations get **thin integration tests gated by env**
  (`REDIS_URL`, `S3_ENDPOINT`); skipped when the env is absent so `npm test`
  passes offline.
- `docker-compose.yml` (dev only) runs redis + minio + two workers + the gateway
  for manual full-stack verification.

## 10. Changes to the P1 worker (additive only)

- Add `registrar` started from `server.ts`, gated by `REGISTRY_MODE=static|redis`.
- Add `internal-auth` guard on all worker routes except `/healthz`.
- New worker env: `WORKER_ID`, `ADVERTISE_ADDR`, `REDIS_URL`, `INTERNAL_TOKEN`,
  `REGISTRY_MODE`.
- Existing worker route behavior and tests are unchanged; P2 only adds code and
  tests.

## 11. New dependencies

- `ioredis` — Redis client (redis impls).
- `jose` (or `jsonwebtoken`) — JWT verification.
- `@aws-sdk/client-s3` (or `minio`) — object store (S3 impl).
- Test fakes require no new dependencies.

## 12. Build phasing (informs the implementation plan)

1. Shared types + `worker-registry` interface + static impl + redis impl.
2. Worker `registrar` + `internal-auth` (worker changes).
3. Gateway skeleton + `proxy` + `router` + `session-map` + session/action/delete
   routes (static registry, in-memory map — real 2-worker e2e test).
4. `auth` (JWT + API key) + `quotas`.
5. `artifact-store` interface + local + S3 impls; wire `/screenshot` → URL.
6. Gateway bootstrap + graceful shutdown + dev `docker-compose.yml`.

## 13. Open items (non-blocking for build/test)

1. the PaaS platform individual-worker addressability (see §3 caveat) — needed before the
   redis registry is useful in production; the static impl and all tests work
   regardless.
2. Managed vs BYO Redis and object store — hidden behind interfaces; decided at
   deploy time.
3. Deploy contract (OCI image default) — packaging finalized when the PaaS platform confirms.
