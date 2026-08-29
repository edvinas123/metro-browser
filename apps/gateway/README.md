# gateway

Public entry point for Metro Browser. Authenticates callers (JWT or API key),
enforces per-principal quotas, routes stateful sessions to the worker that holds
them, and stores one-shot artifacts.

## Run locally

Static mode (point at running workers):

    WORKER_ADDRESSES=http://127.0.0.1:4000 INTERNAL_TOKEN=dev npm run dev:gateway

Full stack (redis discovery + 2 workers + minio):

    docker compose up --build

## API

| Method | Path                 | Auth | Result                          |
|--------|----------------------|------|---------------------------------|
| GET    | /healthz             | no   | `{ status, workers }`           |
| POST   | /sessions            | yes* | `{ id }` (429 on quota, 503)    |
| POST   | /sessions/:id/action | yes* | `ActionResult`                  |
| DELETE | /sessions/:id        | yes* | 204 (403 if not owner/admin)    |
| POST   | /screenshot          | yes* | `{ url }` artifact URL          |
| GET    | /artifacts/:id       | no   | artifact bytes (local store)    |

\* Auth is enforced only when `JWT_SECRET` or `API_KEYS` is configured.

`DELETE /sessions/:id` additionally requires the caller to be the session's
owning principal or hold the `admin` capability; any other authenticated
caller gets `403 { error: "not session owner" }`. An unknown/expired session
id still returns a no-op 204 regardless of caller. When no authenticator is
configured (auth off), sessions have no recorded owner and this check is
skipped.

## Config (env)

| Var                    | Default              | Meaning                                    |
|------------------------|----------------------|--------------------------------------------|
| PORT                   | 3000                 | listen port                                |
| REGISTRY_MODE          | static               | `static` or `redis`                        |
| WORKER_ADDRESSES       | (empty)              | comma-separated worker origins (static)    |
| REDIS_URL              | redis://127.0.0.1:6379 | redis (redis mode)                       |
| INTERNAL_TOKEN         | (empty)              | token sent to workers                      |
| JWT_SECRET             | (empty)              | HS256 secret for JWT auth                  |
| API_KEYS               | (empty)              | `principal:key:maxConcurrent:rps;...`      |
| DEFAULT_MAX_CONCURRENT | 10                   | JWT principals' concurrent-session cap     |
| DEFAULT_RPS            | 20                   | JWT principals' requests/sec               |
| PUBLIC_BASE_URL        | (empty)              | base URL used in artifact URLs             |
| SESSION_TTL_MS         | 60000                | session-to-worker pin TTL                  |

## Artifact store

By default artifacts are held in gateway memory (`LocalArtifactStore`) and
served at `GET /artifacts/:id`. Set `ARTIFACT_STORE=s3` to persist them to an
S3-compatible store instead:

| Var                   | Default          | Meaning                                              |
|-----------------------|------------------|-------------------------------------------------------|
| ARTIFACT_STORE        | local            | `local` or `s3`                                       |
| S3_BUCKET             | metro-artifacts  | bucket name (created on startup if missing)           |
| S3_ENDPOINT           | (empty)          | e.g. `http://minio:9000` for MinIO; omit for real AWS |
| S3_REGION             | us-east-1        | AWS region                                            |
| S3_ACCESS_KEY_ID      | (empty)          | credentials                                           |
| S3_SECRET_ACCESS_KEY  | (empty)          | credentials                                           |
| S3_FORCE_PATH_STYLE   | true if endpoint set | path-style addressing; required for MinIO         |

The URL shape is unchanged (`/artifacts/:id`, gateway-served); the bucket is
auto-created on startup. Validation: with `ARTIFACT_STORE=s3`, `S3_BUCKET`
must be non-empty, and setting `S3_ENDPOINT` requires both credentials.

Run the gated integration test locally against a real MinIO:

    docker compose up -d minio
    S3_ENDPOINT=http://localhost:9000 S3_ACCESS_KEY_ID=minio \
      S3_SECRET_ACCESS_KEY=minio123 S3_BUCKET=metro-artifacts-test \
      npm test -- s3-artifact-store.integration

## Notes

Auth uses an in-memory API-key store seeded from `API_KEYS`; a redis-backed
key store and key-management flow are later work.

Session ids are bearer capabilities: any caller presenting a valid credential can
act on a session id it knows. Per-tenant session isolation is deferred to P5.

## Tenant isolation & network policy

Set `WORKER_TENANT` on a worker to dedicate it to a tenant; a principal whose
`tenant` (JWT `tenant` claim, or the 6th `API_KEYS` segment
`principal:key:maxConcurrent:rps:caps:tenant`) matches is routed only to those
workers, and shared principals only to unlabelled workers. Workers should be
reachable only from the gateway (the PaaS platform NetworkPolicy); the internal token is the
app-layer backstop.

## Load test

A manual load driver lives at `scripts/loadtest.mjs` (Node, no deps). It fires
concurrent `POST /scrape` (a `data:` URL) at the gateway and reports throughput,
p50/p95 latency, and error rate:

    node scripts/loadtest.mjs --url http://127.0.0.1:3000 --key mb_dev_key --conc 20 --secs 30

Target scale is medium concurrency (10–100 concurrent). It is not part of the
automated test suite.

## Management dashboard

A React dashboard (fleet overview, session list, request playground) is served
at `/ui` when built. Build it with `npm run build:ui` from the repo root (writes
`apps/dashboard/dist`); in `docker compose` it is built into the image
automatically. The dashboard talks to the `/admin/*` and public API routes
using an API key you paste into it (stored in `localStorage`, never sent
anywhere but this gateway).

An API key with the `admin` capability (5th `API_KEYS` segment) unlocks two
read-only routes the dashboard uses:

| Method | Path              | Auth        | Result                                   |
|--------|-------------------|-------------|-------------------------------------------|
| GET    | /admin/overview   | admin-only  | worker list + session/job totals          |
| GET    | /admin/sessions   | admin-only  | flat list of active sessions, all workers |

## Request tracing

Every request carries an `x-trace-id` (inbound header honored, else generated) that
the gateway forwards to the worker. Both emit a one-line JSON log
`{ t:"req", app, traceId, method, route, status, ms }`, so a gateway line and its
worker line share the same `traceId`.
