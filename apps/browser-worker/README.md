# browser-worker

Owns the Playwright browser pool and executes browser actions. Part of Metro Browser P1.

## Run locally

    npm install
    npx playwright install chromium
    npm run dev:worker

Health check: `curl localhost:4000/healthz`

## API

| Method | Path                     | Body                          | Result                     |
|--------|--------------------------|-------------------------------|----------------------------|
| GET    | /healthz                 | —                             | pool + session status      |
| POST   | /sessions                | —                             | `{ id }` (429 if full)     |
| POST   | /sessions/:id/action     | `Action` JSON                 | `ActionResult`             |
| DELETE | /sessions/:id            | —                             | 204                        |
| POST   | /screenshot              | `{ url, fullPage? }`          | `{ image }` base64 png     |

`Action` types: `navigate`, `click`, `type`, `read`, `screenshot` (see `@metro/shared`).

## Config (env)

| Var                | Default | Meaning                     |
|--------------------|---------|-----------------------------|
| PORT               | 4000    | listen port                 |
| HOST               | 0.0.0.0 | listen host                 |
| POOL_SIZE          | 4       | max concurrent browsers     |
| SESSION_TTL_MS     | 60000   | idle session lifetime       |
| REAPER_INTERVAL_MS | 15000   | reaper sweep interval       |
| NAV_TIMEOUT_MS     | 15000   | navigation/action timeout   |

## Build container

    docker build -f apps/browser-worker/Dockerfile -t metro-browser-worker .

> Deploy packaging is provisional pending the the target PaaS deploy contract.

## Network policy

Workers must not be publicly reachable. Deploy them on the internal network with
no public ingress; the gateway is the only client, and every non-`/healthz` route
requires the shared `INTERNAL_TOKEN`. Enforce reachability with a the target PaaS
NetworkPolicy (gateway → worker only). Per-tenant isolation additionally routes a
tenant's traffic only to workers started with a matching `WORKER_TENANT`.

## Crash rate & tracing

Browser crash rate is exposed via `metro_browser_relaunches_total` (Prometheus):
each post-disconnect relaunch increments it, so `rate(metro_browser_relaunches_total[5m])`
is the crash rate. Every request is logged as
`{ t:"req", app:"worker", traceId, method, route, status, ms }`, correlated with
the gateway via the propagated `x-trace-id`.
