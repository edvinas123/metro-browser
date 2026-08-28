# Metro Browser — P3a (Async Jobs) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add async render jobs: callers `POST /jobs` (screenshot | pdf), get an id, and poll `GET /jobs/:id` + `GET /jobs/:id/result`. A `JobQueue` (in-memory + Redis) decouples the gateway (enqueue) from a worker `job-runner` (execute), with results stored as blobs behind the queue interface. PDF is added as a first-class action.

**Architecture:** The job model + `JobQueue` interface + both impls live in `packages/shared` (already the home of cross-process coordination). The worker gains a `pdf` action and a `job-runner` that polls the queue, renders on a pool context, and stores the result. The gateway gains three job routes gated on an optional `jobQueue` dep. Full flow is provable in one process with a shared `InMemoryJobQueue`.

**Tech Stack:** TypeScript (strict), Node ≥20, Fastify, Playwright, ioredis + ioredis-mock, Vitest.

---

## File Structure

```
packages/shared/
├── package.json            # MODIFY: add ioredis dep + ioredis-mock devDep
└── src/
    ├── jobs.ts             # NEW: Job model, JobQueue, InMemoryJobQueue, RedisJobQueue, key helpers
    ├── types.ts            # MODIFY: add "pdf" to Action union + ACTION_TYPES
    └── index.ts            # MODIFY: export jobs.ts
apps/browser-worker/src/
├── actions.ts              # MODIFY: handle "pdf" action
├── job-runner.ts           # NEW: JobRunner (poll → render → complete/fail)
├── config.ts               # MODIFY: jobsEnabled, jobPollMs, jobTtlSec
└── server.ts               # MODIFY: build queue + runner in redis mode when JOBS_ENABLED
packages/shared/src/types.ts  # (WorkerConfig gains the three job fields)
apps/gateway/src/
├── gateway-api.ts          # MODIFY: optional jobQueue dep + /jobs routes
└── server.ts               # MODIFY: build RedisJobQueue in redis mode
```

---

## Task 1: Job model + in-memory queue

**Files:**
- Create: `packages/shared/src/jobs.ts`
- Modify: `packages/shared/src/index.ts`
- Test: `packages/shared/test/jobs.test.ts`

- [ ] **Step 1: Write failing test at `packages/shared/test/jobs.test.ts`**

```ts
import { describe, it, expect } from "vitest";
import { InMemoryJobQueue } from "../src/index.js";

describe("InMemoryJobQueue", () => {
  it("runs a job through its full lifecycle", async () => {
    const q = new InMemoryJobQueue(() => 1000);
    const job = await q.enqueue({ type: "screenshot", url: "https://x", fullPage: true });
    expect(job.state).toBe("queued");
    expect(job.id).toMatch(/.+/);
    expect(job.createdAt).toBe(1000);

    const dq = await q.dequeue();
    expect(dq?.id).toBe(job.id);
    expect(dq?.state).toBe("running");
    expect((await q.get(job.id))?.state).toBe("running");

    await q.complete(job.id, Buffer.from([1, 2, 3]), "image/png");
    const done = await q.get(job.id);
    expect(done?.state).toBe("done");
    expect(done?.resultContentType).toBe("image/png");
    const result = await q.getResult(job.id);
    expect(result?.contentType).toBe("image/png");
    expect(Array.from(result!.bytes)).toEqual([1, 2, 3]);
  });

  it("dequeue returns undefined when empty; fail records the error", async () => {
    const q = new InMemoryJobQueue();
    expect(await q.dequeue()).toBeUndefined();
    const job = await q.enqueue({ type: "pdf", url: "https://x" });
    await q.dequeue();
    await q.fail(job.id, "boom");
    const j = await q.get(job.id);
    expect(j?.state).toBe("failed");
    expect(j?.error).toBe("boom");
    expect(await q.getResult(job.id)).toBeUndefined();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- shared/test/jobs`
Expected: FAIL — cannot find `InMemoryJobQueue`.

- [ ] **Step 3: Create `packages/shared/src/jobs.ts`**

```ts
import { randomUUID } from "node:crypto";

export type JobType = "screenshot" | "pdf";
export type JobState = "queued" | "running" | "done" | "failed";

export interface Job {
  id: string;
  type: JobType;
  url: string;
  fullPage?: boolean;
  state: JobState;
  createdAt: number;
  resultContentType?: string;
  error?: string;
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

export const JOBS_QUEUED_KEY = "jobs:queued";
export const jobKey = (id: string): string => `job:${id}`;
export const jobResultKey = (id: string): string => `job:${id}:result`;

export class InMemoryJobQueue implements JobQueue {
  private jobs = new Map<string, Job>();
  private results = new Map<string, JobResult>();
  private queued: string[] = [];
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  async enqueue(input: JobInput): Promise<Job> {
    const job: Job = {
      id: randomUUID(),
      type: input.type,
      url: input.url,
      fullPage: input.fullPage,
      state: "queued",
      createdAt: this.now(),
    };
    this.jobs.set(job.id, job);
    this.queued.push(job.id);
    return { ...job };
  }

  async dequeue(): Promise<Job | undefined> {
    const id = this.queued.shift();
    if (!id) return undefined;
    const job = this.jobs.get(id);
    if (!job) return undefined;
    job.state = "running";
    return { ...job };
  }

  async get(id: string): Promise<Job | undefined> {
    const job = this.jobs.get(id);
    return job ? { ...job } : undefined;
  }

  async complete(id: string, bytes: Buffer, contentType: string): Promise<void> {
    const job = this.jobs.get(id);
    if (!job) return;
    job.state = "done";
    job.resultContentType = contentType;
    this.results.set(id, { bytes, contentType });
  }

  async fail(id: string, error: string): Promise<void> {
    const job = this.jobs.get(id);
    if (!job) return;
    job.state = "failed";
    job.error = error;
  }

  async getResult(id: string): Promise<JobResult | undefined> {
    return this.results.get(id);
  }
}
```

- [ ] **Step 4: Update `packages/shared/src/index.ts`**

```ts
export const SHARED_VERSION = "0.0.0";
export * from "./types.js";
export * from "./registry.js";
export * from "./jobs.js";
```

- [ ] **Step 5: Run test to verify it passes**

Run: `npm test -- shared/test/jobs`
Expected: 2 passed.

- [ ] **Step 6: Commit**

```bash
git add packages/shared/src/jobs.ts packages/shared/src/index.ts packages/shared/test/jobs.test.ts
git commit -m "feat(shared): add Job model, JobQueue, and in-memory impl"
```

---

## Task 2: Redis job queue

**Files:**
- Modify: `packages/shared/package.json` (add ioredis + ioredis-mock)
- Modify: `packages/shared/src/jobs.ts` (add `RedisJobQueue`)
- Test: `packages/shared/test/jobs-redis.test.ts`

- [ ] **Step 1: Add deps to `packages/shared/package.json`**

Add a `dependencies` block with `"ioredis": "^5.4.1"` and a `devDependencies` block with `"ioredis-mock": "^8.9.0"`. The file currently has no dependency blocks; add them:

```json
{
  "name": "@metro/shared",
  "version": "0.0.0",
  "type": "module",
  "main": "./src/index.ts",
  "types": "./src/index.ts",
  "exports": { ".": "./src/index.ts" },
  "dependencies": {
    "ioredis": "^5.4.1"
  },
  "devDependencies": {
    "ioredis-mock": "^8.9.0"
  }
}
```

Run `npm install` from the repo root (expected: no errors; both already resolved in the tree).

- [ ] **Step 2: Write failing test at `packages/shared/test/jobs-redis.test.ts`**

```ts
import { describe, it, expect, afterEach } from "vitest";
import RedisMock from "ioredis-mock";
import { RedisJobQueue } from "../src/index.js";

let redis: InstanceType<typeof RedisMock>;
afterEach(async () => { await redis?.quit(); });

describe("RedisJobQueue", () => {
  it("runs a job through its full lifecycle", async () => {
    redis = new RedisMock();
    const q = new RedisJobQueue(redis, 3600);
    const job = await q.enqueue({ type: "screenshot", url: "https://x", fullPage: true });
    expect(job.state).toBe("queued");

    const dq = await q.dequeue();
    expect(dq?.id).toBe(job.id);
    expect(dq?.state).toBe("running");
    expect(dq?.url).toBe("https://x");
    expect(dq?.fullPage).toBe(true);

    await q.complete(job.id, Buffer.from([9, 8, 7]), "image/png");
    const done = await q.get(job.id);
    expect(done?.state).toBe("done");
    const result = await q.getResult(job.id);
    expect(result?.contentType).toBe("image/png");
    expect(Array.from(result!.bytes)).toEqual([9, 8, 7]);
  });

  it("dequeue returns undefined when empty; fail records the error", async () => {
    redis = new RedisMock();
    const q = new RedisJobQueue(redis, 3600);
    expect(await q.dequeue()).toBeUndefined();
    const job = await q.enqueue({ type: "pdf", url: "https://y" });
    await q.dequeue();
    await q.fail(job.id, "nope");
    expect((await q.get(job.id))?.state).toBe("failed");
    expect((await q.get(job.id))?.error).toBe("nope");
    expect(await q.getResult(job.id)).toBeUndefined();
  });
});
```

- [ ] **Step 3: Run test to verify it fails**

Run: `npm test -- jobs-redis`
Expected: FAIL — cannot find `RedisJobQueue`.

- [ ] **Step 4: Add `RedisJobQueue` to `packages/shared/src/jobs.ts`** (append; add the import at the top of the file)

At the top of the file, after the existing `import { randomUUID }` line, add nothing new for redis typing — define a minimal interface instead. Append to the end of the file:

```ts
// Minimal Redis surface RedisJobQueue needs (satisfied by ioredis and ioredis-mock).
export interface JobRedis {
  hset(key: string, obj: Record<string, string>): Promise<number>;
  hgetall(key: string): Promise<Record<string, string>>;
  lpush(key: string, value: string): Promise<number>;
  rpop(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<unknown>;
  get(key: string): Promise<string | null>;
  expire(key: string, seconds: number): Promise<number>;
}

function toJob(id: string, h: Record<string, string>): Job | undefined {
  if (!h.type) return undefined;
  return {
    id,
    type: h.type as JobType,
    url: h.url,
    fullPage: h.fullPage === "true",
    state: h.state as JobState,
    createdAt: Number(h.createdAt),
    resultContentType: h.resultContentType || undefined,
    error: h.error || undefined,
  };
}

export class RedisJobQueue implements JobQueue {
  constructor(private redis: JobRedis, private ttlSec: number) {}

  async enqueue(input: JobInput): Promise<Job> {
    const job: Job = {
      id: randomUUID(),
      type: input.type,
      url: input.url,
      fullPage: input.fullPage,
      state: "queued",
      createdAt: Date.now(),
    };
    await this.redis.hset(jobKey(job.id), {
      type: job.type,
      url: job.url,
      fullPage: job.fullPage ? "true" : "false",
      state: job.state,
      createdAt: String(job.createdAt),
    });
    await this.redis.expire(jobKey(job.id), this.ttlSec);
    await this.redis.lpush(JOBS_QUEUED_KEY, job.id);
    return job;
  }

  async dequeue(): Promise<Job | undefined> {
    const id = await this.redis.rpop(JOBS_QUEUED_KEY);
    if (!id) return undefined;
    const job = toJob(id, await this.redis.hgetall(jobKey(id)));
    if (!job) return undefined;
    await this.redis.hset(jobKey(id), { state: "running" });
    job.state = "running";
    return job;
  }

  async get(id: string): Promise<Job | undefined> {
    return toJob(id, await this.redis.hgetall(jobKey(id)));
  }

  async complete(id: string, bytes: Buffer, contentType: string): Promise<void> {
    await this.redis.set(jobResultKey(id), bytes.toString("base64"));
    await this.redis.expire(jobResultKey(id), this.ttlSec);
    await this.redis.hset(jobKey(id), { state: "done", resultContentType: contentType });
  }

  async fail(id: string, error: string): Promise<void> {
    await this.redis.hset(jobKey(id), { state: "failed", error });
  }

  async getResult(id: string): Promise<JobResult | undefined> {
    const h = await this.redis.hgetall(jobKey(id));
    if (h.state !== "done") return undefined;
    const b64 = await this.redis.get(jobResultKey(id));
    if (b64 === null) return undefined;
    return { bytes: Buffer.from(b64, "base64"), contentType: h.resultContentType || "application/octet-stream" };
  }
}
```

- [ ] **Step 5: Run test to verify it passes**

Run: `npm test -- jobs-redis`
Expected: 2 passed.

- [ ] **Step 6: Commit**

```bash
git add packages/shared/src/jobs.ts packages/shared/package.json packages/shared/test/jobs-redis.test.ts package-lock.json
git commit -m "feat(shared): add Redis-backed job queue"
```

---

## Task 3: PDF action

**Files:**
- Modify: `packages/shared/src/types.ts` (Action union + ACTION_TYPES)
- Modify: `apps/browser-worker/src/actions.ts`
- Test: `apps/browser-worker/test/actions.test.ts` (append)

- [ ] **Step 1: Append a failing test to `apps/browser-worker/test/actions.test.ts`** (keep existing tests + imports; the file has a `ctx()` helper that returns a context from a poolSize-1 pool and a `PAGE` data URL)

```ts
  it("renders a pdf as base64", async () => {
    const c = await ctx();
    await runAction(c, { type: "navigate", url: PAGE }, { navTimeoutMs: 10_000 });
    const r = await runAction(c, { type: "pdf" }, { navTimeoutMs: 10_000 });
    expect(r.ok).toBe(true);
    expect(typeof r.data).toBe("string");
    // PDF files begin with "%PDF" → base64 "JVBER"
    expect(String(r.data).startsWith("JVBER")).toBe(true);
  });
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- actions`
Expected: FAIL — the `pdf` action falls into the exhaustive default / type error (pdf not in the union yet), or returns `ok:false`.

- [ ] **Step 3: Add `pdf` to the `Action` union and `ACTION_TYPES` in `packages/shared/src/types.ts`**

Add `| { type: "pdf" }` to the `Action` union (after the `screenshot` member):

```ts
export type Action =
  | { type: "navigate"; url: string; waitUntil?: "load" | "domcontentloaded" | "networkidle" }
  | { type: "click"; selector: string }
  | { type: "type"; selector: string; text: string }
  | { type: "read"; format?: "text" | "html" }
  | { type: "screenshot"; fullPage?: boolean }
  | { type: "pdf" };
```

Add `"pdf"` to the `ACTION_TYPES` set:

```ts
const ACTION_TYPES: ReadonlySet<string> = new Set([
  "navigate", "click", "type", "read", "screenshot", "pdf",
]);
```

- [ ] **Step 4: Handle the `pdf` action in `apps/browser-worker/src/actions.ts`**

Add a `case "pdf"` before the `default` branch:

```ts
      case "pdf": {
        const buf = await page.pdf();
        return { ok: true, type: "pdf", data: buf.toString("base64") };
      }
```

- [ ] **Step 5: Run test to verify it passes**

Run: `npm test -- actions`
Expected: all actions tests pass, including the new pdf test.

- [ ] **Step 6: Run the full suite**

Run: `npm test`
Expected: all pass (the `isAction` guard test in shared still passes; `pdf` is additive).

- [ ] **Step 7: Commit**

```bash
git add packages/shared/src/types.ts apps/browser-worker/src/actions.ts apps/browser-worker/test/actions.test.ts
git commit -m "feat(worker): add pdf render action"
```

---

## Task 4: Worker job-runner

**Files:**
- Create: `apps/browser-worker/src/job-runner.ts`
- Test: `apps/browser-worker/test/job-runner.test.ts`

`JobRunner.tick()` dequeues one job (unless draining), renders it on a pool context, and completes or fails it. `start(intervalMs)` polls; `stop()` clears the timer.

- [ ] **Step 1: Write failing test at `apps/browser-worker/test/job-runner.test.ts`**

```ts
import { describe, it, expect, afterEach } from "vitest";
import { InMemoryJobQueue } from "@metro/shared";
import { BrowserPool } from "../src/browser-pool.js";
import { JobRunner } from "../src/job-runner.js";

let pool: BrowserPool;
afterEach(async () => { await pool?.close(); });

const PAGE = "data:text/html,<html><body><h1>Job</h1></body></html>";

describe("JobRunner", () => {
  it("processes a screenshot job to done with a PNG result", async () => {
    pool = new BrowserPool({ poolSize: 1 });
    const queue = new InMemoryJobQueue();
    const runner = new JobRunner({ queue, pool, navTimeoutMs: 10_000 });
    const job = await queue.enqueue({ type: "screenshot", url: PAGE });

    const processed = await runner.tick();
    expect(processed).toBe(true);
    const done = await queue.get(job.id);
    expect(done?.state).toBe("done");
    const result = await queue.getResult(job.id);
    expect(result?.contentType).toBe("image/png");
    expect(result!.bytes.subarray(0, 4).toString("latin1")).toBe("\x89PNG");
  });

  it("fails a job whose navigation fails", async () => {
    pool = new BrowserPool({ poolSize: 1 });
    const queue = new InMemoryJobQueue();
    const runner = new JobRunner({ queue, pool, navTimeoutMs: 500 });
    const job = await queue.enqueue({ type: "screenshot", url: "http://127.0.0.1:1/nope" });

    await runner.tick();
    const failed = await queue.get(job.id);
    expect(failed?.state).toBe("failed");
    expect(failed?.error).toBeTruthy();
  });

  it("does not dequeue while draining", async () => {
    pool = new BrowserPool({ poolSize: 1 });
    const queue = new InMemoryJobQueue();
    const runner = new JobRunner({ queue, pool, navTimeoutMs: 10_000, isDraining: () => true });
    const job = await queue.enqueue({ type: "screenshot", url: PAGE });

    const processed = await runner.tick();
    expect(processed).toBe(false);
    expect((await queue.get(job.id))?.state).toBe("queued");
  });

  it("tick returns false when the queue is empty", async () => {
    pool = new BrowserPool({ poolSize: 1 });
    const runner = new JobRunner({ queue: new InMemoryJobQueue(), pool, navTimeoutMs: 10_000 });
    expect(await runner.tick()).toBe(false);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- job-runner`
Expected: FAIL — cannot find `JobRunner`.

- [ ] **Step 3: Create `apps/browser-worker/src/job-runner.ts`**

```ts
import type { Action, JobQueue } from "@metro/shared";
import type { BrowserPool } from "./browser-pool.js";
import { runAction } from "./actions.js";

export interface JobRunnerDeps {
  queue: JobQueue;
  pool: BrowserPool;
  navTimeoutMs: number;
  isDraining?: () => boolean;
}

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export class JobRunner {
  private timer: NodeJS.Timeout | undefined;

  constructor(private deps: JobRunnerDeps) {}

  // Processes at most one job. Returns true if a job was handled.
  async tick(): Promise<boolean> {
    if (this.deps.isDraining?.()) return false;
    const job = await this.deps.queue.dequeue();
    if (!job) return false;

    let context;
    try {
      context = await this.deps.pool.acquire();
    } catch (err) {
      await this.deps.queue.fail(job.id, message(err));
      return true;
    }

    try {
      const opts = { navTimeoutMs: this.deps.navTimeoutMs };
      const nav = await runAction(context, { type: "navigate", url: job.url }, opts);
      if (!nav.ok) {
        await this.deps.queue.fail(job.id, nav.error ?? "navigate failed");
        return true;
      }
      const action: Action = job.type === "pdf"
        ? { type: "pdf" }
        : { type: "screenshot", fullPage: job.fullPage ?? false };
      const res = await runAction(context, action, opts);
      if (!res.ok || typeof res.data !== "string") {
        await this.deps.queue.fail(job.id, res.error ?? "render failed");
        return true;
      }
      const contentType = job.type === "pdf" ? "application/pdf" : "image/png";
      await this.deps.queue.complete(job.id, Buffer.from(res.data, "base64"), contentType);
      return true;
    } catch (err) {
      await this.deps.queue.fail(job.id, message(err));
      return true;
    } finally {
      await this.deps.pool.release(context);
    }
  }

  start(intervalMs: number): void {
    this.timer = setInterval(() => {
      this.tick().catch((err) => {
        // eslint-disable-next-line no-console
        console.error("job runner tick failed", err);
      });
    }, intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npm test -- job-runner`
Expected: 4 passed (launches real Chromium; may take seconds).

- [ ] **Step 5: Commit**

```bash
git add apps/browser-worker/src/job-runner.ts apps/browser-worker/test/job-runner.test.ts
git commit -m "feat(worker): add JobRunner that renders queued screenshot/pdf jobs"
```

---

## Task 5: Worker server + config wiring

**Files:**
- Modify: `packages/shared/src/types.ts` (WorkerConfig job fields)
- Modify: `apps/browser-worker/src/config.ts`
- Modify: `apps/browser-worker/src/server.ts`
- Test: `apps/browser-worker/test/server.test.ts` (append)

`startWorker` builds a `RedisJobQueue` (using the already-built redis client) and a `JobRunner`, started when `jobsEnabled`. Jobs require redis mode; enabling them without it throws at startup. The runner is stopped in `stop()`.

- [ ] **Step 1: Add job fields to `WorkerConfig` in `packages/shared/src/types.ts`**

Add after `drainTimeoutMs: number;`:

```ts
  drainTimeoutMs: number;
  jobsEnabled: boolean;
  jobPollMs: number;
  jobTtlSec: number;
```

- [ ] **Step 2: Add them to `loadConfig` in `apps/browser-worker/src/config.ts`**

After `drainTimeoutMs: posInt(env, "DRAIN_TIMEOUT_MS", 20_000),`:

```ts
    jobsEnabled: env.JOBS_ENABLED === "true",
    jobPollMs: posInt(env, "JOB_POLL_MS", 500),
    jobTtlSec: posInt(env, "JOB_TTL_SEC", 3600),
```

- [ ] **Step 3: Append a failing test to `apps/browser-worker/test/server.test.ts`** (keep existing tests + imports; the file imports RedisMock and workerKey already for the redis tests)

```ts
describe("startWorker jobs", () => {
  it("throws when JOBS_ENABLED without redis mode", async () => {
    await expect(
      startWorker({ PORT: "0", POOL_SIZE: "1", JOBS_ENABLED: "true" }),
    ).rejects.toThrow(/redis/i);
  });

  it("processes an enqueued job when jobs are enabled (redis mode)", async () => {
    const redis = new RedisMock();
    const { RedisJobQueue } = await import("@metro/shared");
    const worker = await startWorker(
      {
        PORT: "0", POOL_SIZE: "1", REGISTRY_MODE: "redis",
        WORKER_ID: "wjob", JOBS_ENABLED: "true", JOB_POLL_MS: "50", HEARTBEAT_MS: "100000",
      },
      { redis },
    );
    const queue = new RedisJobQueue(redis, 3600);
    const job = await queue.enqueue({ type: "screenshot", url: "data:text/html,<h1>J</h1>" });
    // wait for the runner to pick it up
    const deadline = Date.now() + 20_000;
    let state = "queued";
    while (Date.now() < deadline) {
      state = (await queue.get(job.id))?.state ?? "queued";
      if (state === "done" || state === "failed") break;
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(state).toBe("done");
    await worker.stop();
    await redis.quit();
  }, 30_000);
});
```

- [ ] **Step 4: Run test to verify it fails**

Run: `npm test -- server`
Expected: FAIL — no redis-mode guard / runner not started.

- [ ] **Step 5: Modify `apps/browser-worker/src/server.ts`**

Add imports:

```ts
import { RedisJobQueue } from "@metro/shared";
import { JobRunner } from "./job-runner.js";
```

Immediately after `const config = loadConfig(env);`, add the guard:

```ts
  if (config.jobsEnabled && config.registryMode !== "redis") {
    throw new Error("JOBS_ENABLED requires REGISTRY_MODE=redis");
  }
```

In the redis block (`if (config.registryMode === "redis") { ... }`), after `registrar.start(config.heartbeatMs);`, add the job runner (the `redis` binding in that scope is the client — reuse it):

```ts
    if (config.jobsEnabled) {
      const queue = new RedisJobQueue(redis as unknown as ConstructorParameters<typeof RedisJobQueue>[0], config.jobTtlSec);
      jobRunner = new JobRunner({
        queue,
        pool,
        navTimeoutMs: config.navTimeoutMs,
        isDraining: () => draining,
      });
      jobRunner.start(config.jobPollMs);
    }
```

Declare `jobRunner` alongside `registrar`/`ownedRedis` (before the redis block):

```ts
  let jobRunner: JobRunner | undefined;
```

In `stop()`, stop the runner first (best-effort), before the registrar deregister:

```ts
        clearInterval(reaper);
        if (jobRunner) jobRunner.stop();
        if (registrar) await safe("registrar.deregister", () => registrar!.deregister());
```

- [ ] **Step 6: Run test to verify it passes**

Run: `npm test -- server`
Expected: all server tests pass, including the two new job tests.

- [ ] **Step 7: Run the full suite + build**

Run: `npm test`
Expected: all pass.

Run: `npm run build`
Expected: clean, exit 0.

- [ ] **Step 8: Commit**

```bash
git add apps/browser-worker/src/server.ts apps/browser-worker/src/config.ts packages/shared/src/types.ts apps/browser-worker/test/server.test.ts
git commit -m "feat(worker): start JobRunner in redis mode when JOBS_ENABLED"
```

---

## Task 6: Gateway job routes

**Files:**
- Modify: `apps/gateway/src/gateway-api.ts`
- Test: `apps/gateway/test/gateway-api-jobs.test.ts`

`buildGateway` gains an optional `jobQueue` dep. When present, register `POST /jobs`, `GET /jobs/:id`, `GET /jobs/:id/result`. Auth applies; RPS quota applies to `POST /jobs`.

- [ ] **Step 1: Write failing test at `apps/gateway/test/gateway-api-jobs.test.ts`**

```ts
import { describe, it, expect, afterEach } from "vitest";
import type { FastifyInstance } from "fastify";
import type { WorkerInfo, WorkerRegistry } from "@metro/shared";
import { InMemoryJobQueue } from "@metro/shared";
import { buildGateway } from "../src/gateway-api.js";
import { Router } from "../src/router.js";
import { InMemorySessionMap } from "../src/session-map.js";

let app: FastifyInstance | undefined;
afterEach(async () => { await app?.close(); app = undefined; });

function registryOf(workers: WorkerInfo[]): WorkerRegistry {
  return {
    list: async () => workers,
    get: async (id) => workers.find((w) => w.id === id),
    pick: async () => workers.find((w) => w.poolAvailable > 0),
  };
}

function gw(queue: InMemoryJobQueue): FastifyInstance {
  const registry = registryOf([]);
  const sessions = new InMemorySessionMap(60_000);
  return buildGateway({
    router: new Router(registry, sessions),
    registry, sessions, internalToken: "tok", jobQueue: queue,
  });
}

describe("gateway job routes", () => {
  it("accepts a job, reports status, and serves the result when done", async () => {
    const queue = new InMemoryJobQueue();
    app = gw(queue);

    const submit = await app.inject({
      method: "POST", url: "/jobs",
      payload: { type: "screenshot", url: "https://x" },
    });
    expect(submit.statusCode).toBe(202);
    const id = submit.json().id as string;

    const status = await app.inject({ method: "GET", url: `/jobs/${id}` });
    expect(status.statusCode).toBe(200);
    expect(status.json().state).toBe("queued");

    // result not ready yet
    const early = await app.inject({ method: "GET", url: `/jobs/${id}/result` });
    expect(early.statusCode).toBe(404);

    // simulate the worker finishing the job
    await queue.dequeue();
    await queue.complete(id, Buffer.from([0x89, 0x50, 0x4e, 0x47]), "image/png");

    const result = await app.inject({ method: "GET", url: `/jobs/${id}/result` });
    expect(result.statusCode).toBe(200);
    expect(result.headers["content-type"]).toContain("image/png");
    expect(result.rawPayload.subarray(0, 4).toString("latin1")).toBe("\x89PNG");
  });

  it("rejects an invalid job type with 400", async () => {
    app = gw(new InMemoryJobQueue());
    const res = await app.inject({ method: "POST", url: "/jobs", payload: { type: "gif", url: "https://x" } });
    expect(res.statusCode).toBe(400);
  });

  it("returns 404 for an unknown job", async () => {
    app = gw(new InMemoryJobQueue());
    const res = await app.inject({ method: "GET", url: "/jobs/nope" });
    expect(res.statusCode).toBe(404);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- gateway-api-jobs`
Expected: FAIL — `buildGateway` ignores `jobQueue` / `/jobs` 404.

- [ ] **Step 3: Modify `apps/gateway/src/gateway-api.ts`**

Add the import:

```ts
import type { JobQueue, JobType } from "@metro/shared";
```

Add `jobQueue` to `GatewayDeps`:

```ts
export interface GatewayDeps {
  router: Router;
  registry: WorkerRegistry;
  sessions: SessionMap;
  internalToken: string;
  authenticator?: Authenticator;
  quotas?: Quotas;
  artifactStore?: ArtifactStore;
  jobQueue?: JobQueue;
}
```

Destructure it: change `const { router, registry, sessions, internalToken, authenticator, quotas, artifactStore } = deps;` to include `jobQueue`.

After the `if (artifactStore) { ... }` block (before `return app;`), add the job routes:

```ts
  if (jobQueue) {
    app.post<{ Body: { type?: string; url?: string; fullPage?: boolean } }>("/jobs", async (req, reply) => {
      if (!(await consumeRps(req, reply))) return;
      const type = req.body?.type;
      if (type !== "screenshot" && type !== "pdf") {
        return reply.code(400).send({ error: "invalid job type" });
      }
      const url = req.body?.url;
      if (typeof url !== "string" || url.length === 0) {
        return reply.code(400).send({ error: "url required" });
      }
      const job = await jobQueue.enqueue({ type: type as JobType, url, fullPage: req.body?.fullPage });
      return reply.code(202).send({ id: job.id });
    });

    app.get<{ Params: { id: string } }>("/jobs/:id", async (req, reply) => {
      const job = await jobQueue.get(req.params.id);
      if (!job) return reply.code(404).send({ error: "job not found" });
      return reply.code(200).send({ id: job.id, type: job.type, state: job.state, error: job.error });
    });

    app.get<{ Params: { id: string } }>("/jobs/:id/result", async (req, reply) => {
      const job = await jobQueue.get(req.params.id);
      if (!job || job.state !== "done") return reply.code(404).send({ error: "result not ready" });
      const result = await jobQueue.getResult(req.params.id);
      if (!result) return reply.code(404).send({ error: "result not found" });
      return reply.header("content-type", result.contentType).send(result.bytes);
    });
  }
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npm test -- gateway-api-jobs`
Expected: 3 passed.

- [ ] **Step 5: Run existing gateway suites to confirm no regressions**

Run: `npm test -- gateway-api gateway-api-auth gateway-api-saturation`
Expected: all pass (jobQueue is optional; existing callers omit it).

- [ ] **Step 6: Commit**

```bash
git add apps/gateway/src/gateway-api.ts apps/gateway/test/gateway-api-jobs.test.ts
git commit -m "feat(gateway): add async job submit/status/result routes"
```

---

## Task 7: Gateway server wiring + full e2e

**Files:**
- Modify: `apps/gateway/src/server.ts`
- Test: `apps/gateway/test/jobs.e2e.test.ts`

`startGateway` builds a `RedisJobQueue` in redis mode and passes it to `buildGateway`. The e2e shares one `InMemoryJobQueue` between a real `JobRunner` (real Chromium) and the gateway to prove the whole path offline.

- [ ] **Step 1: Write the e2e test at `apps/gateway/test/jobs.e2e.test.ts`**

```ts
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { InMemoryJobQueue } from "@metro/shared";
import { startWorker } from "@metro/browser-worker/src/server.js";
import { JobRunner } from "@metro/browser-worker/src/job-runner.js";
import { BrowserPool } from "@metro/browser-worker/src/browser-pool.js";
import { StaticWorkerRegistry } from "../src/static-registry.js";
import { InMemorySessionMap } from "../src/session-map.js";
import { Router } from "../src/router.js";
import { buildGateway } from "../src/gateway-api.js";
import type { FastifyInstance } from "fastify";

const PAGE = "data:text/html,<html><body><h1>Async</h1></body></html>";

let pool: BrowserPool;
let runner: JobRunner;
let app: FastifyInstance;

beforeAll(async () => {
  const queue = new InMemoryJobQueue();
  pool = new BrowserPool({ poolSize: 1 });
  runner = new JobRunner({ queue, pool, navTimeoutMs: 15_000 });
  runner.start(100);

  const registry = new StaticWorkerRegistry([]); // no live workers needed for jobs
  const sessions = new InMemorySessionMap(60_000);
  app = buildGateway({
    router: new Router(registry, sessions),
    registry, sessions, internalToken: "tok", jobQueue: queue,
  });
}, 60_000);

afterAll(async () => {
  runner.stop();
  await app?.close();
  await pool?.close();
});

describe("jobs e2e (gateway + real runner, shared in-memory queue)", () => {
  it("submits a screenshot job and gets a PNG result", async () => {
    const submit = await app.inject({
      method: "POST", url: "/jobs",
      payload: { type: "screenshot", url: PAGE },
    });
    expect(submit.statusCode).toBe(202);
    const id = submit.json().id as string;

    const deadline = Date.now() + 30_000;
    let state = "queued";
    while (Date.now() < deadline) {
      const s = await app.inject({ method: "GET", url: `/jobs/${id}` });
      state = s.json().state;
      if (state === "done" || state === "failed") break;
      await new Promise((r) => setTimeout(r, 150));
    }
    expect(state).toBe("done");

    const result = await app.inject({ method: "GET", url: `/jobs/${id}/result` });
    expect(result.statusCode).toBe(200);
    expect(result.headers["content-type"]).toContain("image/png");
    expect(result.rawPayload.subarray(0, 4).toString("latin1")).toBe("\x89PNG");
  }, 40_000);
});
```

- [ ] **Step 2: Run the e2e**

Run: `npm test -- jobs.e2e`
Expected: 1 passed (launches real Chromium; may take 10-30s).

- [ ] **Step 3: Modify `apps/gateway/src/server.ts`** to build the queue in redis mode

Add the import:

```ts
import { RedisJobQueue, type JobQueue } from "@metro/shared";
```

In the redis branch (`if (config.registryMode === "redis") { ... }`), after constructing `registry = new RedisWorkerRegistry(redis);`, also build a job queue and remember it. First declare near the top of `startGateway` (with the other `let`s):

```ts
  let jobQueue: JobQueue | undefined;
```

Inside the redis branch, after `registry = new RedisWorkerRegistry(redis);`:

```ts
    jobQueue = new RedisJobQueue(
      redis as unknown as ConstructorParameters<typeof RedisJobQueue>[0],
      3600,
    );
```

Pass it into `buildGateway`:

```ts
  const app = buildGateway({
    router,
    registry,
    sessions,
    internalToken: config.internalToken,
    authenticator,
    quotas,
    artifactStore,
    jobQueue,
  });
```

(The gateway enqueues; workers with `JOBS_ENABLED` consume the same Redis queue. In static/dev mode `jobQueue` is undefined and the job routes are simply not registered.)

- [ ] **Step 4: Run the full suite + build**

Run: `npm test`
Expected: all pass.

Run: `npm run build`
Expected: clean, exit 0.

- [ ] **Step 5: Commit**

```bash
git add apps/gateway/src/server.ts apps/gateway/test/jobs.e2e.test.ts
git commit -m "feat(gateway): wire Redis job queue and prove async flow end to end"
```

---

## Self-Review

- **Spec coverage:**
  - Job model + `JobQueue` interface + in-memory impl ✓ (Task 1); Redis impl ✓ (Task 2).
  - `pdf` action ✓ (Task 3).
  - Worker `job-runner` (render, complete/fail, draining pause) ✓ (Task 4); server wiring + config + redis-required guard ✓ (Task 5).
  - Gateway `POST /jobs` / `GET /jobs/:id` / `GET /jobs/:id/result` with auth + RPS quota + validation ✓ (Task 6); redis wiring + full e2e ✓ (Task 7).
  - Results behind the queue interface (Redis blob + in-memory) ✓; TTLs on redis records/results ✓ (Task 2).
  - Poll-only (no webhooks), at-most-once (RPOP) — matches the scoped spec.
- **Placeholder scan:** none; every code step is complete; every run step has a command + expected result.
- **Type consistency:** `Job`/`JobQueue`/`JobInput`/`JobResult`/`InMemoryJobQueue` (Task 1) and `RedisJobQueue`/`JobRedis` (Task 2) are used unchanged in Tasks 4-7. `JobType` used in the gateway validation (Task 6). `Action` union gains `pdf` (Task 3) handled in `actions.ts` and produced by `JobRunner` (Task 4). `WorkerConfig` gains `jobsEnabled`/`jobPollMs`/`jobTtlSec` (Task 5). `buildGateway` `GatewayDeps` gains optional `jobQueue` (Task 6), supplied by `server.ts` (Task 7). Existing gateway/worker tests that omit the new optional deps still compile and pass.
- **Backward compatibility:** worker `buildServer` unchanged; `startWorker` gains behavior only under `JOBS_ENABLED`; gateway `buildGateway` job routes register only when `jobQueue` is passed.

## Notes for the implementer

- Run tasks in order: 1→2 (shared), 3 (pdf), 4→5 (worker), 6→7 (gateway).
- Chromium `page.pdf()` works in headless Chromium (the pool launches headless by default).
- The `RedisJobQueue` cast in `server.ts` bridges the `ioredis` client to the minimal `JobRedis` interface — `ioredis` satisfies all its methods at runtime.
- `RPOP` delivery is at-most-once (documented scope); do not add a reliable-queue mechanism here.
- Do not commit `*.tsbuildinfo` (already gitignored).
