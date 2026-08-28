# Metro Browser — P5b Per-Tenant Isolation Design Spec

**Date:** 2026-08-25
**Status:** Approved (design), pre-implementation
**Owner:** Metro Browser maintainers
**Depends on:** P1–P4, P5a — all merged to main
**Part of:** P5 (Hardening). Sibling sub-projects: P5a (SSRF, done), P5c (observability + load).

## 1. Summary

P5b adds dedicated-worker-per-tenant isolation via worker tenant labels and a
router filter. A principal carries an optional tenant; it routes only to workers
labelled with that tenant, and shared (untenanted) principals route only to
unlabelled workers — strict two-way separation. Network isolation of workers is a
the PaaS platform deploy concern (documented); the existing internal token is the app-layer
backstop.

## 2. Goals & non-goals

**Goals**
- `WorkerInfo.tenant` + `Principal.tenant`; strict two-way routing isolation.
- Worker `WORKER_TENANT` label surfaced via `/healthz` and the redis registrar.
- Router filters candidate workers by the request's tenant before picking.
- Auth carries the tenant (JWT `tenant` claim; API-key seed 6th segment).
- Gateway applies it at every routing site (sessions, screenshot, scrape, CDP).
- Document the network-policy expectation (workers reachable only via gateway).

**Non-goals (deferred)**
- Per-tenant async job queues (jobs use a shared queue; see §7).
- Per-tenant quotas / artifacts, dynamic tenant→worker reassignment.
- Cross-tenant session-action enforcement (session ids are bearer capabilities).

## 3. Model

- `WorkerInfo` (packages/shared) gains `tenant?: string` — undefined means the
  shared pool.
- `Principal` (apps/gateway/src/key-store.ts) gains `tenant?: string` — undefined
  means shared.
- Isolation is strict and symmetric: a request with tenant `T` may only use
  workers whose tenant is exactly `T`; a shared request may only use workers with
  no tenant. Neither ever crosses.

## 4. Worker side

- Config `WORKER_TENANT` (`WORKER_TENANT` env, default `""` = shared) added to
  `WorkerConfig`.
- `/healthz` includes `tenant: config.workerTenant || undefined` so the static
  registry can read it.
- The `Registrar` writes `tenant` into its Redis hash when set (constant per
  worker), so the redis registry reads it.
- `StaticWorkerRegistry` (from `/healthz`) and `RedisWorkerRegistry` (from the
  hash) both populate `WorkerInfo.tenant`.

## 5. Router filter

`Router.pickWorker(tenant?: string)`:
1. `list()` all workers; if empty → `NoWorkersError` (503).
2. Filter to workers where `(w.tenant || undefined) === (tenant || undefined)`.
3. Filtered set empty → `NoWorkersError` (503) — this tenant has no workers
   provisioned (or a shared request found only tenant workers).
4. `pickFrom(filtered)`; none with capacity → `NoCapacityError` (429).

`workerForSession(id)` is unchanged: the session was pinned to a tenant-correct
worker at create time.

## 6. Auth + gateway wiring

- `Principal.tenant`: `JwtVerifier` reads a `tenant` claim (string) into it;
  `ApiKeyAuthenticator`/`InMemoryKeyStore` carry a seed `tenant`. The API-key seed
  format extends to `principal:key:maxConcurrent:rps:caps:tenant` (tenant optional,
  6th `:`-segment; `caps` may be empty). `config.ts` `parseApiKeys` parses it.
- The gateway passes `principalOf(req)?.tenant` to `router.pickWorker(...)` at every
  routing site: `POST /sessions`, `POST /screenshot`, `POST /scrape`, and the
  `GET /cdp` handler.

## 7. Async jobs (scope note)

Async jobs are pulled by workers off a shared Redis queue (`jobs:queued`), not
gateway-routed, so tenant isolation for jobs would require per-tenant queues
(`jobs:queued:{tenant}` and workers pulling their own). That is a separate
mechanism and a documented follow-up. **P5b covers the gateway-routed surfaces
only** (sessions, screenshot, scrape, CDP).

## 8. Network policy (documentation)

Enforcing "workers are only reachable via the gateway" is a the PaaS platform NetworkPolicy
at deploy time, not application code. The `INTERNAL_TOKEN` guard is the existing
app-layer backstop. P5b documents the expectation in the worker + gateway READMEs
and this spec: workers bind on the internal network with no public ingress; the
gateway is the sole client; the internal token is required on every non-healthz
worker route. No new code for this part.

## 9. Testing

- `router`: a tenant-`T` request picks only `T` workers; a shared request picks
  only unlabelled workers; a tenant with zero workers → `NoWorkersError`; a tenant
  whose workers are all full → `NoCapacityError`.
- registries: `tenant` round-trips — `StaticWorkerRegistry` from a `/healthz` stub
  reporting `tenant`, `RedisWorkerRegistry` from a seeded hash.
- worker: `/healthz` reports the configured tenant; the `Registrar` writes it
  (ioredis-mock).
- auth: a JWT with a `tenant` claim and an API-key seed with a tenant segment both
  yield `principal.tenant`.
- gateway: with two stub workers (one labelled `acme`, one shared), an `acme`
  principal's `POST /sessions` is routed to the `acme` worker; a shared principal's
  to the shared worker; an `acme` principal with no `acme` worker → 503.

## 10. Changes to existing code

- `packages/shared/src/registry.ts`: `WorkerInfo.tenant?`.
- `packages/shared/src/types.ts` + `apps/browser-worker/src/config.ts`:
  `workerTenant` (`WORKER_TENANT`).
- `apps/browser-worker/src/worker-api.ts`: `/healthz` reports `tenant`.
- `apps/browser-worker/src/registrar.ts`: write `tenant`; `server.ts` passes it.
- `apps/gateway/src/redis-registry.ts` + `static-registry.ts`: read `tenant`.
- `apps/gateway/src/router.ts`: `pickWorker(tenant?)` filter.
- `apps/gateway/src/key-store.ts`: `Principal.tenant` + `ApiKeySeed.tenant`.
- `apps/gateway/src/auth.ts`: JWT `tenant` claim.
- `apps/gateway/src/config.ts`: `parseApiKeys` tenant segment.
- `apps/gateway/src/gateway-api.ts`: pass `principal.tenant` to `pickWorker` at all
  routing sites.
- READMEs: network-policy note.

## 11. Build phasing (informs the plan)

1. `WorkerInfo.tenant` + worker `WORKER_TENANT` config + `/healthz` tenant +
   registrar tenant.
2. Registries read `tenant` (static + redis).
3. `router.pickWorker(tenant?)` filter.
4. `Principal.tenant` + JWT claim + API-key seed segment + config parse.
5. Gateway routing sites pass `principal.tenant`; server passes worker tenant to
   the registrar; READMEs network-policy note; e2e.

## 12. Open items (non-blocking)

- Per-tenant async job queues.
- Per-tenant quotas and artifact stores.
- Cross-tenant session-action enforcement (bearer-capability model today).
