# Metro Browser — P3a Async Jobs Design Spec

**Date:** 2026-08-24
**Status:** Approved (design), pre-implementation
**Owner:** Metro Browser maintainers
**Depends on:** P1, P2a, P2b, P3c — all merged to main
**Part of:** P3 (Scale). Sibling sub-projects: P3c (resilience, done), P3b (CDP proxy).

## 1. Summary

P3a adds fire-and-forget async rendering: callers submit a screenshot or PDF job,
get a job id, and poll for status and result. A Redis-backed queue decouples
submission (gateway) from execution (worker), so heavy batches don't block the
synchronous path. Results are stored as blobs behind a `JobQueue` interface
(Redis now, S3 later). PDF rendering is added as a first-class action.

## 2. Goals & non-goals

**Goals**
- `POST /jobs` (screenshot | pdf) → id; `GET /jobs/:id` status; `GET /jobs/:id/result` bytes.
- Redis-backed queue: gateway enqueues, worker `job-runner` dequeues and executes.
- Results stored behind an interface (Redis blob impl; in-memory impl for tests).
- PDF rendering via a new `pdf` action reusing the existing `runAction` path.
- Full flow tested offline (single-process, in-memory queue) and per-module.

**Non-goals (deferred)**
- Reliable/exactly-once queue (P3a is at-most-once via RPOP; reliable variant is a
  fast-follow).
- Webhooks / callbacks on completion (poll only).
- Scrape/markdown jobs (P4), concrete S3 result store, job cancellation, priority
  queues.

## 3. Job model & queue (packages/shared)

`shared` already holds cross-process coordination contracts (worker key helpers),
so the job model and queue live there. `shared` gains an `ioredis` dependency
(both apps already bundle it) and an `ioredis-mock` devDependency.

```ts
export type JobType = "screenshot" | "pdf";
export type JobState = "queued" | "running" | "done" | "failed";

export interface Job {
  id: string;
  type: JobType;
  url: string;
  fullPage?: boolean;
  state: JobState;
  createdAt: number;
  resultContentType?: string; // set when done
  error?: string;             // set when failed
}

export interface JobInput {
  type: JobType;
  url: string;
  fullPage?: boolean;
}

export interface JobResult {
  bytes: Buffer;
  contentType: string;
}

export interface JobQueue {
  enqueue(input: JobInput): Promise<Job>;
  dequeue(): Promise<Job | undefined>;
  get(id: string): Promise<Job | undefined>;
  complete(id: string, bytes: Buffer, contentType: string): Promise<void>;
  fail(id: string, error: string): Promise<void>;
  getResult(id: string): Promise<JobResult | undefined>;
}
```

Implementations:
- **InMemoryJobQueue** — Maps for jobs, a queued-id array, and a results Map.
  Backs unit tests, dev, and the single-process e2e.
- **RedisJobQueue** — `job:{id}` hash (model fields), `jobs:queued` list
  (`LPUSH` enqueue / `RPOP` dequeue), `job:{id}:result` blob (base64 string).
  `dequeue` pops an id, loads the hash, sets `state=running`, returns it. Result
  bytes are stored separately from the record. Job records and result blobs get a
  TTL (`JOB_TTL_SEC`, default 3600) so Redis does not grow unbounded.

Redis key helpers (`jobKey`, `jobResultKey`, `JOBS_QUEUED_KEY`) live alongside the
worker key helpers in shared.

## 4. Worker

**`pdf` action.** Add `{ type: "pdf" }` to the shared `Action` union and handle it
in `actions.ts`: `page.pdf()` → Buffer → base64 in `ActionResult.data`. This lets
PDF jobs reuse `runAction`. Chromium PDF rendering requires headless mode, which is
already the default. (No `fullPage` option — PDF pagination is driven by page CSS.)

**`job-runner`.** A module that, on an interval (`JOB_POLL_MS`, default 500),
calls `queue.dequeue()`; for each job it acquires a pool context, runs
`navigate` then `screenshot` or `pdf`, calls `queue.complete(id, bytes,
contentType)` on success or `queue.fail(id, message)` on error, and always
releases the context. It skips dequeuing while the worker is draining. Exposed as
`start(intervalMs)` / `stop()` with an injected clock-free interval, plus a
`tick()` for tests.

Started from `server.ts` when `JOBS_ENABLED=true` (requires `REGISTRY_MODE=redis`,
since the queue must be shared across processes; enabling jobs without redis is a
config error surfaced at startup). The runner is stopped as part of the drain/stop
sequence.

New worker env: `JOBS_ENABLED` (default false), `JOB_POLL_MS` (default 500),
`JOB_TTL_SEC` (default 3600).

## 5. Gateway API

`buildGateway` gains an optional `jobQueue` dep; the job routes register only when
it is present.

- `POST /jobs` `{ type, url, fullPage? }` → auth + RPS quota → validate
  (`type` ∈ {screenshot, pdf}, non-empty `url`) → `enqueue` → **202** `{ id }`.
- `GET /jobs/:id` → auth → `{ id, type, state, error? }` (200) or 404.
- `GET /jobs/:id/result` → auth → result bytes with `resultContentType`, or 404 if
  the job is not `done`.

Auth applies (jobs are not public). RPS quota applies to `POST /jobs`; concurrent-
session quota does not (jobs are not sessions). The gateway server builds a
`RedisJobQueue` in redis mode.

## 6. Reliability (scoped)

P3a uses `RPOP` = at-most-once delivery: a worker crash mid-job loses that job. A
reliable queue (processing list + stuck-job reaper) is a documented fast-follow,
not in P3a. TTLs bound Redis growth. This is acceptable for the render workloads
P3a targets (re-submit on failure).

## 7. Testing

- `InMemoryJobQueue` and `RedisJobQueue` (ioredis-mock): full lifecycle
  (enqueue → dequeue marks running → complete/fail → get/getResult), and dequeue on
  an empty queue returns undefined.
- `pdf` action: `runAction` on a `data:` page returns base64 beginning with the
  `%PDF` marker (`JVBER` in base64).
- `job-runner`: real pool + `InMemoryJobQueue` — a screenshot job runs to `done`
  with a PNG result; a job with a bad selector/URL ends `failed`; draining pauses
  dequeue.
- Gateway jobs API: `POST /jobs` → 202 + id; `GET /jobs/:id` status; result 404
  before done, bytes after; invalid `type` → 400; unauth → 401.
- **Full e2e (one process, offline):** one shared `InMemoryJobQueue` passed to both
  a real `JobRunner` (real Chromium) and `buildGateway` — enqueue via the gateway,
  let the runner process it, fetch status then result through the gateway; assert a
  PNG comes back.

## 8. Changes to existing code (additive)

- `packages/shared`: new `jobs.ts` (model, `JobQueue`, both impls, key helpers);
  export from index; add `ioredis` dep + `ioredis-mock` devDep.
- `packages/shared/src/types.ts`: add `pdf` to the `Action` union.
- `apps/browser-worker/src/actions.ts`: handle the `pdf` action.
- `apps/browser-worker`: new `job-runner.ts`; `server.ts` wires it when
  `JOBS_ENABLED`; config gains `jobsEnabled`, `jobPollMs`, `jobTtlSec`.
- `apps/gateway/src/gateway-api.ts`: optional `jobQueue` dep + three job routes.
- `apps/gateway/src/server.ts`: build `RedisJobQueue` in redis mode, pass to
  `buildGateway`.

## 9. Build phasing (informs the plan)

1. Shared job model + `JobQueue` interface + `InMemoryJobQueue` + key helpers.
2. `RedisJobQueue` (ioredis-mock tests) + shared deps.
3. `pdf` action (shared union + actions.ts).
4. Worker `job-runner` (real pool + in-memory queue tests).
5. Worker `server.ts` wiring + config (`JOBS_ENABLED`/`JOB_POLL_MS`/`JOB_TTL_SEC`).
6. Gateway job routes (auth + quota + validation).
7. Gateway `server.ts` wiring + full single-process e2e.

## 10. Open items (non-blocking)

- Reliable-queue upgrade (processing list + reaper) — fast-follow.
- Webhooks — deferred.
- Concrete S3 `JobResult` blob store — arrives with the shared object-store work.
