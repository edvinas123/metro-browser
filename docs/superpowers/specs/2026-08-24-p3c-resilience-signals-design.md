# Metro Browser — P3c Resilience & Scale Signals Design Spec

**Date:** 2026-08-24
**Status:** Approved (design), pre-implementation
**Owner:** Metro Browser maintainers
**Depends on:** P1 (worker), P2a + P2b (gateway) — all merged to main
**Part of:** P3 (Scale). Sibling sub-projects: P3a (async jobs), P3b (CDP proxy).

## 1. Summary

P3c makes the cluster observable and safe to scale down. It adds Prometheus
metrics + a JSON stats endpoint to both deployables, graceful drain on the worker
(finish in-flight sessions before exit), and saturation backpressure on the
gateway (429 + Retry-After when every worker is full, distinct from 503 when none
are registered). All additive; no existing behavior changes except the
gateway's no-capacity status code.

## 2. Goals & non-goals

**Goals**
- Prometheus `/metrics` (for the PaaS platform autoscaling) and JSON `/stats` (for humans) on
  worker and gateway.
- Graceful worker drain on SIGTERM: stop taking new sessions, let active sessions
  finish (bounded by a timeout), then shut down.
- Distinguish cluster saturation (429 + Retry-After) from no-workers (503).

**Non-goals (deferred)**
- Redis-backed global in-flight cap (chosen approach is saturation-429, not a hard
  global counter).
- Distributed tracing spans, dashboards, alerting rules, crash-rate SLOs (P5).
- Async job queue and CDP proxy (P3a, P3b).

## 3. Components

| Module | Home | Responsibility |
|---|---|---|
| `metrics` | apps/browser-worker | prom-client registry; pool/session gauges, relaunch counter, draining gauge, request histogram; renders `/metrics` + `/stats` |
| `metrics` | apps/gateway | prom-client registry; request + saturation counters, request histogram, registered-workers gauge |
| drain state | apps/browser-worker | `draining` flag surfaced to registrar + `/healthz`; new-session refusal; drain sequence in `server.ts` |
| capacity distinction | apps/gateway (`router`) | `NoWorkersError` (503) vs `NoCapacityError` (429) |

New dependency: `prom-client` (both apps).

## 4. Metrics

Both apps expose `GET /metrics` (Prometheus text/plain exposition) and
`GET /stats` (JSON). Both are unauthenticated; the gateway adds them to its
public route set alongside `/healthz`.

**Worker metrics**
- `metro_pool_available` (gauge) — `pool.available()`
- `metro_pool_size` (gauge) — `pool.size()`
- `metro_active_sessions` (gauge) — `sessions.count()`
- `metro_browser_relaunches_total` (counter) — incremented when `BrowserPool`
  relaunches a disconnected/crashed browser
- `metro_draining` (gauge, 0/1)
- `metro_request_duration_seconds` (histogram, labeled by route + status)

**Gateway metrics**
- `metro_gateway_requests_total{route,status}` (counter)
- `metro_request_duration_seconds` (histogram, route + status)
- `metro_gateway_saturation_total` (counter) — incremented on a 429-saturation
- `metro_registered_workers` (gauge) — `registry.list().length` at scrape time

Both include prom-client default process metrics (event-loop lag, memory, GC).
The gauges that reflect live state (pool, sessions, workers, draining) are read at
scrape time via a collect callback so they never go stale.

`/stats` returns the same numbers as a small JSON object for human inspection,
e.g. worker: `{ status, draining, poolAvailable, poolSize, activeSessions }`.

## 5. Graceful drain (worker)

`startWorker` tracks a `draining` boolean and exposes it (and a `drain()` method)
on the returned handle. The drain sequence, triggered by SIGTERM in the `isMain`
block (replacing the direct `stop()` call), is:

1. Set `draining = true`.
2. Stop advertising capacity:
   - redis mode: the registrar's snapshot reports `poolAvailable: 0` while draining
     (so gateway `pickFrom` skips this worker).
   - static mode: `/healthz` reports `poolAvailable: 0` and `draining: true`.
3. `worker-api` rejects new `POST /sessions` with 503 `{ error: "draining" }`
   while draining (guard in the handler).
4. Poll `sessions.count()` until it reaches 0 or `DRAIN_TIMEOUT_MS` (default
   20000) elapses, using the injected clock/timer.
5. Call the existing fault-isolated `stop()`.

Actions on existing sessions (`POST /sessions/:id/action`, `DELETE`) continue to
be served throughout drain. Only new-session creation is refused.

New worker env: `DRAIN_TIMEOUT_MS` (default 20000).

## 6. Saturation backpressure (gateway)

The router distinguishes two no-worker conditions:
- `registry.list()` is empty → throw `NoWorkersError` → gateway returns **503**
  `{ error: "no workers registered" }`.
- Workers exist but `pick()` returns undefined (all at zero capacity) → throw
  `NoCapacityError` → gateway returns **429** with header `Retry-After: 1` and
  `{ error: "at capacity" }`, and increments `metro_gateway_saturation_total`.

Applies to `POST /sessions` and `POST /screenshot`. This coexists with P2b's
per-key 429 (different `error` body). `NoWorkerError` (P2a/P2b) is replaced by
these two subtypes; call sites that caught `NoWorkerError` now catch both.

## 7. Testing

- `metrics` (both apps): scraping `/metrics` returns the expected metric names;
  `/stats` returns the documented JSON shape; live gauges reflect injected
  pool/session/registry state.
- Drain (worker): with a fake pool/sessions + injected clock — entering drain sets
  `poolAvailable: 0` on `/healthz` and `draining: true`; `POST /sessions` → 503;
  an existing session's action still succeeds; drain resolves once
  `sessions.count()` hits 0; drain resolves after the timeout even if sessions
  remain.
- Backpressure (gateway): router unit tests for both failure modes; gateway-api
  tests that all-full → 429 + `Retry-After`, none-registered → 503.
- All tests run offline with fakes (no real Chromium required for P3c logic).

## 8. Changes to existing code (additive)

- `BrowserPool`: increment a relaunch counter (or emit a hook) when `ensureBrowser`
  relaunches after a disconnect, so the worker metric can read it. Public interface
  unchanged except an added read-only `relaunches()` accessor.
- `router`: replace `NoWorkerError` with `NoWorkersError` + `NoCapacityError`;
  update gateway-api catch sites. Keep a shared base so existing behavior for the
  "none available" case is preserved but split by cause.
- `worker-api`: draining guard on `POST /sessions`; `draining` in `/healthz`;
  register `/metrics` + `/stats`.
- `server.ts` (worker): drain sequence on SIGTERM; `DRAIN_TIMEOUT_MS` config.
- `gateway-api` / gateway `server.ts`: `/metrics` + `/stats`; saturation handling;
  public-route set includes `/metrics` and `/stats`.

## 9. Build phasing (informs the plan)

1. `metrics` module + `/metrics` + `/stats` on the worker (with pool/session gauges
   + relaunch counter).
2. `metrics` module + `/metrics` + `/stats` on the gateway (request histogram +
   registered-workers gauge).
3. Worker drain: draining state, registrar/healthz reporting, new-session refusal,
   drain sequence + timeout, SIGTERM wiring.
4. Gateway saturation: router error split, 429 + Retry-After + saturation metric.

## 10. Open items (non-blocking)

- the PaaS platform HPA scrape config (which metrics drive scaling) — decided at deploy time;
  the metrics are exposed regardless.
- Crash-rate SLOs and dashboards — P5.
