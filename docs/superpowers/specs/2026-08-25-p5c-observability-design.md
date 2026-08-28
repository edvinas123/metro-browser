# Metro Browser — P5c Observability & Load Design Spec

**Date:** 2026-08-25
**Status:** Approved (design), pre-implementation
**Owner:** Metro Browser maintainers
**Depends on:** P1–P4, P5a, P5b — all merged to main
**Part of:** P5 (Hardening). Final planned sub-project (P5a, P5b done). Completes the roadmap.

## 1. Summary

P5c closes the remaining observability gaps: a trace id propagated gateway→worker
with a JSON request-log line on each side, an MCP idle-session reaper (the P4b
leak fast-follow), documentation that browser crash rate is already exposed via
the relaunch metric, and a committed manual load-test script.

## 2. Goals & non-goals

**Goals**
- Trace id assigned/forwarded gateway→worker; one JSON request-log line per side,
  correlated by trace id (CLAUDE.md principle 7).
- MCP idle-session reaper: release gateway sessions for MCP clients that vanished.
- Document crash-rate observability (existing `metro_browser_relaunches_total`).
- A committed load-test script (manual; not in the test suite).

**Non-goals (deferred)**
- Full OpenTelemetry tracing/spans, log shipping/aggregation, dashboards, alerts.
- Per-request logging inside the MCP app.
- Load-testing CI automation.

## 3. Trace id + request logging

- A tiny helper `logLine(obj: Record<string, unknown>): void` = `console.log(JSON.stringify(obj))`, added to each app (gateway + worker). Existing `console.error` diagnostics remain.
- **Gateway** (`apps/gateway/src/gateway-api.ts`):
  - `onRequest` hook: `req.traceId = (req.headers["x-trace-id"] as string) || randomUUID()`.
  - `proxyJson(...)` gains a `traceId` parameter and sends it as the `x-trace-id`
    header; every routing call passes `req.traceId`.
  - `onResponse` hook: `logLine({ t:"req", app:"gateway", traceId: req.traceId, method: req.method, route: req.routeOptions?.url ?? "unmatched", status: reply.statusCode, ms: reply.elapsedTime })`.
- **Worker** (`apps/browser-worker/src/worker-api.ts`):
  - `onResponse` hook: read `x-trace-id` (or generate one), then
    `logLine({ t:"req", app:"worker", traceId, method, route, status, ms })`.
- A request that flows gateway→worker carries the same trace id on both log lines.

`req.traceId` is stored via a typed cast (`(req as FastifyRequest & { traceId?: string })`), matching the existing `principal` decoration pattern.

## 4. MCP idle-session reaper

`apps/mcp/src/server.ts` currently releases a session only on the transport's
`onclose`. A crashed/partitioned client leaks its gateway session + map entry.
Add:
- The `Live` record gains `lastActivity: number`.
- Every `/mcp` request for a session bumps `live.lastActivity = Date.now()`.
- A `setInterval` reaper (unref'd, interval `min(MCP_SESSION_TTL_MS/2, 60000)`)
  sweeps sessions whose `lastActivity` is older than `MCP_SESSION_TTL_MS` (config,
  default 300000): for each, `await ctx.release()`, close the transport, and delete
  the map entry.
- `stop()` clears the reaper interval.
- New config: `MCP_SESSION_TTL_MS` (via `loadMcpConfig`).

## 5. Crash-rate (documentation)

Browser crash rate is already observable: `metro_browser_relaunches_total`
(worker metrics) increments on each post-disconnect relaunch, so
`rate(metro_browser_relaunches_total[5m])` is the crash rate. P5c documents this
in the worker README; no new counter.

## 6. Load-test script

`scripts/loadtest.mjs` — Node, no new dependency (global `fetch` + a bounded
concurrency loop). Drives the gateway: for a duration, `--conc` concurrent workers
each loop `POST /scrape` (a `data:` URL) and occasionally `GET /healthz`, sending
`Authorization: Bearer <key>`. Prints total requests, throughput (req/s), p50/p95
latency, and error rate. Flags: `--url`, `--key`, `--conc` (default 20), `--secs`
(default 30), `--help`. Run manually; documented in the gateway README with the
medium-scale target (10–100 concurrent). Not in the test suite.

## 7. Testing

- `proxyJson`: given a `traceId`, forwards it as `x-trace-id` (node:http stub
  captures the header); given none, sends no trace header (or the code always
  requires it — assert the passed value appears).
- gateway trace id: an inbound `x-trace-id` is forwarded to the worker unchanged
  (stub worker captures it); with no inbound header, the forwarded value is a
  non-empty string (generated). Assert via a stub worker recording the received
  `x-trace-id`.
- `logLine`: unit test that it emits valid JSON containing the given keys (spy on
  `console.log`, parse the argument) — avoids brittle full-stdout capture.
- MCP reaper: with an injected `now`/clock, a session idle past
  `MCP_SESSION_TTL_MS` is released (`ctx.release()` called, map entry removed) on a
  sweep; a session bumped within the window survives.
- `loadtest.mjs`: `--help` parses and exits 0 without network (smoke).

## 8. Changes to existing code

- `apps/gateway/src/proxy.ts`: `proxyJson(address, method, path, body, internalToken, traceId?)` sends `x-trace-id` when `traceId` is set.
- `apps/gateway/src/gateway-api.ts`: `onRequest` trace id, `onResponse` log line, pass `req.traceId` to every `proxyJson` call, a `logLine` helper.
- `apps/browser-worker/src/worker-api.ts`: `onResponse` log line with the inbound/generated trace id, a `logLine` helper.
- `apps/mcp/src/server.ts`: `lastActivity` + reaper + `stop()` clears it.
- `apps/mcp/src/config.ts`: `MCP_SESSION_TTL_MS`.
- `scripts/loadtest.mjs` (new).
- READMEs: crash-rate note (worker), load-test usage (gateway).

## 9. Build phasing (informs the plan)

1. `proxyJson` trace-id param + test.
2. Gateway trace id (onRequest/onResponse + logLine) + pass to proxy calls + test.
3. Worker request log line + trace id + test.
4. MCP idle-session reaper + config + test.
5. Load-test script + README docs (crash-rate + load usage).

## 10. Open items (non-blocking)

- OpenTelemetry spans + a real tracing backend.
- Log aggregation/dashboards/alerting.
- CI load-testing.
