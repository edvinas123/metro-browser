# Metro Browser — P3c (Resilience & Scale Signals) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add Prometheus `/metrics` + JSON `/stats` to worker and gateway, graceful worker drain on SIGTERM (finish in-flight sessions, bounded by a timeout), and saturation backpressure on the gateway (429 + Retry-After when all workers are full, 503 when none are registered).

**Architecture:** Additive. A per-app `metrics` module wraps a `prom-client` registry with live-reading gauges. The worker gains a `draining` flag (surfaced via the registrar snapshot and `/healthz`, and enforced by refusing new sessions) plus a drain sequence in `server.ts`. The gateway's `router` splits its no-worker failure into `NoWorkersError` (503) and `NoCapacityError` (429); both subclass the existing `NoWorkerError` for backward compatibility.

**Tech Stack:** TypeScript (strict), Node ≥20, Fastify, prom-client, Vitest.

---

## File Structure

```
apps/browser-worker/src/
├── browser-pool.ts     # MODIFY: relaunch counter + relaunches() accessor
├── metrics.ts          # NEW: createWorkerMetrics(sources)
├── worker-api.ts       # MODIFY: metrics + /stats routes, draining guard, healthz draining, onResponse histogram, auth exemptions
├── config.ts           # MODIFY: drainTimeoutMs
└── server.ts           # MODIFY: draining flag, drain(), SIGTERM drain sequence, wire metrics + registrar snapshot
packages/shared/src/types.ts   # MODIFY: WorkerConfig.drainTimeoutMs
apps/gateway/src/
├── router.ts           # MODIFY: NoWorkersError + NoCapacityError
├── metrics.ts          # NEW: createGatewayMetrics(sources)
└── gateway-api.ts      # MODIFY: saturation 429/503, metrics + /stats routes, onResponse histogram, public set
```

New dependency: `prom-client` (both apps).

---

## Task 1: BrowserPool relaunch counter

**Files:**
- Modify: `apps/browser-worker/src/browser-pool.ts`
- Test: `apps/browser-worker/test/browser-pool.test.ts` (append)

- [ ] **Step 1: Append a failing test to `apps/browser-worker/test/browser-pool.test.ts`** (keep existing tests + imports)

```ts
  it("counts relaunches after a browser disconnect", async () => {
    pool = new BrowserPool({ poolSize: 2 });
    expect(pool.relaunches()).toBe(0);
    const a = await pool.acquire();
    expect(pool.relaunches()).toBe(0); // first launch is not a relaunch
    // Simulate a crash: close the underlying browser out from under the pool.
    await a.browser()!.close();
    await pool.release(a);
    const b = await pool.acquire(); // must relaunch a fresh browser
    expect(b).toBeDefined();
    expect(pool.relaunches()).toBe(1);
  });
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- browser-pool`
Expected: FAIL — `pool.relaunches is not a function`.

- [ ] **Step 3: Modify `apps/browser-worker/src/browser-pool.ts`**

Add a field after `private pending = 0;`:

```ts
  private relaunchCount = 0;
```

Add an accessor after the `available()` method:

```ts
  relaunches(): number {
    return this.relaunchCount;
  }
```

Change `ensureBrowser()` so a relaunch (browser previously existed but is now disconnected) increments the counter:

```ts
  private async ensureBrowser(): Promise<Browser> {
    if (this.browser && this.browser.isConnected()) return this.browser;
    if (this.browser && !this.browser.isConnected()) this.relaunchCount++;
    if (!this.launching) {
      this.launching = chromium
        .launch({ args: ["--no-sandbox", "--disable-dev-shm-usage"] })
        .then((b) => {
          this.browser = b;
          this.launching = undefined;
          return b;
        })
        .catch((err) => {
          this.launching = undefined;
          throw err;
        });
    }
    return this.launching;
  }
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npm test -- browser-pool`
Expected: all browser-pool tests pass (including the new one).

- [ ] **Step 5: Commit**

```bash
git add apps/browser-worker/src/browser-pool.ts apps/browser-worker/test/browser-pool.test.ts
git commit -m "feat(worker): count browser relaunches in the pool"
```

---

## Task 2: Worker metrics module

**Files:**
- Modify: `apps/browser-worker/package.json` (add prom-client)
- Create: `apps/browser-worker/src/metrics.ts`
- Test: `apps/browser-worker/test/metrics.test.ts`

- [ ] **Step 1: Add prom-client to `apps/browser-worker/package.json`**

Add `"prom-client": "^15.1.0"` to `dependencies` (alongside fastify, ioredis, playwright). Then run `npm install` from the repo root (expected: installs prom-client, no errors).

- [ ] **Step 2: Write failing test at `apps/browser-worker/test/metrics.test.ts`**

```ts
import { describe, it, expect } from "vitest";
import { createWorkerMetrics } from "../src/metrics.js";

function sources(over: Partial<Record<string, unknown>> = {}) {
  return {
    poolAvailable: () => 3,
    poolSize: () => 4,
    activeSessions: () => 1,
    relaunches: () => 2,
    draining: () => false,
    ...over,
  } as Parameters<typeof createWorkerMetrics>[0];
}

describe("createWorkerMetrics", () => {
  it("renders Prometheus text with the worker metric names and live values", async () => {
    const m = createWorkerMetrics(sources());
    const text = await m.render();
    expect(text).toContain("metro_pool_available 3");
    expect(text).toContain("metro_pool_size 4");
    expect(text).toContain("metro_active_sessions 1");
    expect(text).toContain("metro_browser_relaunches_total 2");
    expect(text).toContain("metro_draining 0");
  });

  it("reports stats as JSON", () => {
    const m = createWorkerMetrics(sources({ draining: () => true }));
    expect(m.stats()).toEqual({
      status: "draining",
      draining: true,
      poolAvailable: 3,
      poolSize: 4,
      activeSessions: 1,
      relaunches: 2,
    });
  });
});
```

- [ ] **Step 3: Run test to verify it fails**

Run: `npm test -- browser-worker/test/metrics`
Expected: FAIL — cannot find `createWorkerMetrics`.

- [ ] **Step 4: Create `apps/browser-worker/src/metrics.ts`**

```ts
import { Registry, Gauge, Histogram, collectDefaultMetrics } from "prom-client";

export interface WorkerMetricsSources {
  poolAvailable: () => number;
  poolSize: () => number;
  activeSessions: () => number;
  relaunches: () => number;
  draining: () => boolean;
}

export interface WorkerStats {
  status: string;
  draining: boolean;
  poolAvailable: number;
  poolSize: number;
  activeSessions: number;
  relaunches: number;
}

export interface WorkerMetrics {
  registry: Registry;
  requestDuration: Histogram<string>;
  render(): Promise<string>;
  contentType: string;
  stats(): WorkerStats;
}

export function createWorkerMetrics(sources: WorkerMetricsSources): WorkerMetrics {
  const registry = new Registry();
  collectDefaultMetrics({ register: registry });

  new Gauge({
    name: "metro_pool_available",
    help: "Browser contexts currently available",
    registers: [registry],
    collect() { this.set(sources.poolAvailable()); },
  });
  new Gauge({
    name: "metro_pool_size",
    help: "Maximum browser contexts",
    registers: [registry],
    collect() { this.set(sources.poolSize()); },
  });
  new Gauge({
    name: "metro_active_sessions",
    help: "Active sessions on this worker",
    registers: [registry],
    collect() { this.set(sources.activeSessions()); },
  });
  new Gauge({
    name: "metro_browser_relaunches_total",
    help: "Number of times the browser was relaunched after a disconnect",
    registers: [registry],
    collect() { this.set(sources.relaunches()); },
  });
  new Gauge({
    name: "metro_draining",
    help: "1 when the worker is draining, else 0",
    registers: [registry],
    collect() { this.set(sources.draining() ? 1 : 0); },
  });

  const requestDuration = new Histogram({
    name: "metro_request_duration_seconds",
    help: "Request duration in seconds",
    labelNames: ["route", "status"],
    registers: [registry],
  });

  return {
    registry,
    requestDuration,
    contentType: registry.contentType,
    render: () => registry.metrics(),
    stats: () => ({
      status: sources.draining() ? "draining" : "ok",
      draining: sources.draining(),
      poolAvailable: sources.poolAvailable(),
      poolSize: sources.poolSize(),
      activeSessions: sources.activeSessions(),
      relaunches: sources.relaunches(),
    }),
  };
}
```

- [ ] **Step 5: Run test to verify it passes**

Run: `npm test -- browser-worker/test/metrics`
Expected: 2 passed.

- [ ] **Step 6: Commit**

```bash
git add apps/browser-worker/src/metrics.ts apps/browser-worker/test/metrics.test.ts apps/browser-worker/package.json package-lock.json
git commit -m "feat(worker): add prom-client metrics module"
```

---

## Task 3: Wire metrics + draining into the worker API

**Files:**
- Modify: `apps/browser-worker/src/worker-api.ts`
- Test: `apps/browser-worker/test/worker-api.test.ts` (append)

`ServerDeps` gains optional `isDraining?: () => boolean` and `metrics?: WorkerMetrics`. When draining: `POST /sessions` → 503 and `/healthz` reports `poolAvailable: 0` + `draining: true`. When metrics present: register `/metrics` + `/stats`, exempt them from internal-auth, and record request durations. Existing callers that omit these deps behave exactly as before.

- [ ] **Step 1: Append failing tests to `apps/browser-worker/test/worker-api.test.ts`** (keep existing tests + imports; add `import { createWorkerMetrics } from "../src/metrics.js";` to the imports)

```ts
describe("worker-api metrics + draining", () => {
  it("serves /metrics and /stats", async () => {
    const cfg = loadConfig({ POOL_SIZE: "2" });
    const p = new BrowserPool({ poolSize: cfg.poolSize });
    const s = new SessionManager(p, { sessionTtlMs: cfg.sessionTtlMs });
    const metrics = createWorkerMetrics({
      poolAvailable: () => p.available(),
      poolSize: () => p.size(),
      activeSessions: () => s.count(),
      relaunches: () => p.relaunches(),
      draining: () => false,
    });
    const app2 = buildServer({ config: cfg, pool: p, sessions: s, metrics });
    try {
      const m = await app2.inject({ method: "GET", url: "/metrics" });
      expect(m.statusCode).toBe(200);
      expect(m.body).toContain("metro_pool_available");
      const st = await app2.inject({ method: "GET", url: "/stats" });
      expect(st.statusCode).toBe(200);
      expect(st.json().poolSize).toBe(2);
    } finally {
      await app2.close();
      await p.close();
    }
  });

  it("refuses new sessions while draining but still serves existing ones", async () => {
    const cfg = loadConfig({ POOL_SIZE: "2" });
    const p = new BrowserPool({ poolSize: cfg.poolSize });
    const s = new SessionManager(p, { sessionTtlMs: cfg.sessionTtlMs });
    let draining = false;
    const app2 = buildServer({ config: cfg, pool: p, sessions: s, isDraining: () => draining });
    try {
      const created = await app2.inject({ method: "POST", url: "/sessions" });
      expect(created.statusCode).toBe(201);
      const id = created.json().id as string;

      draining = true;
      const health = await app2.inject({ method: "GET", url: "/healthz" });
      expect(health.json().draining).toBe(true);
      expect(health.json().poolAvailable).toBe(0);

      const refused = await app2.inject({ method: "POST", url: "/sessions" });
      expect(refused.statusCode).toBe(503);

      const action = await app2.inject({
        method: "POST",
        url: `/sessions/${id}/action`,
        payload: { type: "navigate", url: "data:text/html,<h1>ok</h1>" },
      });
      expect(action.statusCode).toBe(200);
      expect(action.json().ok).toBe(true);
    } finally {
      await app2.close();
      await p.close();
    }
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- worker-api`
Expected: FAIL — `/metrics` 404 / `buildServer` ignores `isDraining`.

- [ ] **Step 3: Modify `apps/browser-worker/src/worker-api.ts`**

Update the imports and `ServerDeps`:

```ts
import Fastify, { type FastifyInstance } from "fastify";
import { isAction, type WorkerConfig } from "@metro/shared";
import type { BrowserPool } from "./browser-pool.js";
import type { SessionManager } from "./session-mgr.js";
import { runAction } from "./actions.js";
import type { WorkerMetrics } from "./metrics.js";

export interface ServerDeps {
  config: WorkerConfig;
  pool: BrowserPool;
  sessions: SessionManager;
  isDraining?: () => boolean;
  metrics?: WorkerMetrics;
}
```

Replace the destructure line and add the draining helper + auth exemptions + metrics hook. Change the top of `buildServer`:

```ts
export function buildServer(deps: ServerDeps): FastifyInstance {
  const { config, pool, sessions, isDraining, metrics } = deps;
  const app = Fastify({ logger: false });
  const draining = (): boolean => isDraining?.() ?? false;
  const PUBLIC = new Set(["/healthz", "/metrics", "/stats"]);

  if (config.internalToken) {
    app.addHook("onRequest", async (req, reply) => {
      if (PUBLIC.has(req.url.split("?")[0])) return;
      if (req.headers["x-internal-token"] !== config.internalToken) {
        return reply.code(401).send({ error: "unauthorized" });
      }
    });
  }

  if (metrics) {
    app.addHook("onResponse", async (req, reply) => {
      metrics.requestDuration
        .labels(req.routeOptions?.url ?? req.url, String(reply.statusCode))
        .observe(reply.elapsedTime / 1000);
    });
    app.get("/metrics", async (_req, reply) => {
      reply.header("content-type", metrics.contentType);
      return metrics.render();
    });
    app.get("/stats", async () => metrics.stats());
  }
```

Change `/healthz` to be draining-aware:

```ts
  app.get("/healthz", async () => ({
    status: draining() ? "draining" : "ok",
    draining: draining(),
    poolAvailable: draining() ? 0 : pool.available(),
    poolSize: pool.size(),
    sessions: sessions.count(),
  }));
```

Change `POST /sessions` to refuse while draining (add the guard as the first line of the handler):

```ts
  app.post("/sessions", async (_req, reply) => {
    if (draining()) return reply.code(503).send({ error: "draining" });
    try {
      const session = await sessions.create();
      return reply.code(201).send({ id: session.id });
    } catch (err) {
      if (isExhausted(err)) return reply.code(429).send({ error: "pool exhausted" });
      throw err;
    }
  });
```

Leave the action, delete, and screenshot handlers unchanged.

- [ ] **Step 4: Run test to verify it passes**

Run: `npm test -- worker-api`
Expected: all worker-api tests pass (existing + the two new ones).

- [ ] **Step 5: Run the full suite**

Run: `npm test`
Expected: all pass.

- [ ] **Step 6: Commit**

```bash
git add apps/browser-worker/src/worker-api.ts apps/browser-worker/test/worker-api.test.ts
git commit -m "feat(worker): expose metrics/stats and honor draining state"
```

---

## Task 4: Worker drain sequence + config

**Files:**
- Modify: `packages/shared/src/types.ts` (add `drainTimeoutMs`)
- Modify: `apps/browser-worker/src/config.ts`
- Modify: `apps/browser-worker/src/server.ts`
- Test: `apps/browser-worker/test/server.test.ts` (append)

`startWorker` owns a `draining` flag, builds `WorkerMetrics`, passes both into `buildServer`, reports `poolAvailable: 0` from the registrar snapshot while draining, and returns a `drain()` on the handle that flips the flag and waits for in-flight sessions to finish (bounded by `drainTimeoutMs`). The SIGTERM handler drains then stops.

- [ ] **Step 1: Add `drainTimeoutMs` to `WorkerConfig` in `packages/shared/src/types.ts`**

Add as the last field of `WorkerConfig`:

```ts
  heartbeatMs: number;
  drainTimeoutMs: number;
```

- [ ] **Step 2: Add it to `loadConfig` in `apps/browser-worker/src/config.ts`**

After the `heartbeatMs: posInt(env, "HEARTBEAT_MS", 10_000),` line, add:

```ts
    drainTimeoutMs: posInt(env, "DRAIN_TIMEOUT_MS", 20_000),
```

- [ ] **Step 3: Append a failing test to `apps/browser-worker/test/server.test.ts`** (keep existing tests + imports)

```ts
describe("startWorker drain", () => {
  it("drains: flips healthz to draining and resolves when idle", async () => {
    const worker = await startWorker({ PORT: "0", POOL_SIZE: "1", DRAIN_TIMEOUT_MS: "1000" });
    const before = await fetch(`http://127.0.0.1:${worker.port}/healthz`).then((r) => r.json());
    expect(before.draining).toBe(false);

    await worker.drain(); // no active sessions → resolves quickly

    const after = await fetch(`http://127.0.0.1:${worker.port}/healthz`).then((r) => r.json());
    expect(after.draining).toBe(true);
    expect(after.poolAvailable).toBe(0);

    const refused = await fetch(`http://127.0.0.1:${worker.port}/sessions`, { method: "POST" });
    expect(refused.status).toBe(503);

    await worker.stop();
  });
});
```

- [ ] **Step 4: Run test to verify it fails**

Run: `npm test -- server`
Expected: FAIL — `worker.drain is not a function`.

- [ ] **Step 5: Modify `apps/browser-worker/src/server.ts`**

Add imports near the top (with the other imports):

```ts
import { createWorkerMetrics } from "./metrics.js";
```

Add `drain` to the `RunningWorker` interface:

```ts
export interface RunningWorker {
  port: number;
  drain: () => Promise<void>;
  stop: () => Promise<void>;
}
```

Inside `startWorker`, immediately after creating `sessions` (the `const sessions = new SessionManager(...)` line), add the draining flag and metrics, and pass them to `buildServer`:

```ts
  let draining = false;
  const metrics = createWorkerMetrics({
    poolAvailable: () => (draining ? 0 : pool.available()),
    poolSize: () => pool.size(),
    activeSessions: () => sessions.count(),
    relaunches: () => pool.relaunches(),
    draining: () => draining,
  });
  const app = buildServer({ config, pool, sessions, isDraining: () => draining, metrics });
```

(Remove the old `const app = buildServer({ config, pool, sessions });` line this replaces.)

In the redis-registration block, change the registrar's snapshot so it reports zero capacity while draining:

```ts
      snapshot: () => ({ poolAvailable: draining ? 0 : pool.available(), poolSize: pool.size() }),
```

Add a `drain()` function before the `stop` definition:

```ts
  const drain = async (): Promise<void> => {
    draining = true;
    const start = Date.now();
    while (sessions.count() > 0 && Date.now() - start < config.drainTimeoutMs) {
      await new Promise((r) => setTimeout(r, 50));
    }
  };
```

Add `drain` to the returned object:

```ts
  return { port, drain, stop };
```

Update the `isMain` SIGTERM/SIGINT handler so it drains before stopping. Replace the `shutdown` function body:

```ts
      const shutdown = () => {
        if (stopping) return;
        stopping = true;
        worker
          .drain()
          .then(() => worker.stop())
          .then(() => process.exit(0))
          .catch(() => process.exit(1));
      };
```

- [ ] **Step 6: Run test to verify it passes**

Run: `npm test -- server`
Expected: all server tests pass (existing + drain).

- [ ] **Step 7: Run the full suite + build**

Run: `npm test`
Expected: all pass.

Run: `npm run build`
Expected: clean, exit 0.

- [ ] **Step 8: Commit**

```bash
git add apps/browser-worker/src/server.ts apps/browser-worker/src/config.ts packages/shared/src/types.ts apps/browser-worker/test/server.test.ts
git commit -m "feat(worker): graceful drain on SIGTERM with metrics wiring"
```

---

## Task 5: Gateway router error split

**Files:**
- Modify: `apps/gateway/src/router.ts`
- Test: `apps/gateway/test/router.test.ts` (append)

`pickWorker` throws `NoWorkersError` when the registry is empty and `NoCapacityError` when workers exist but none has capacity. Both extend the existing `NoWorkerError` so any current `instanceof NoWorkerError` catch still matches.

- [ ] **Step 1: Append failing tests to `apps/gateway/test/router.test.ts`** (keep existing tests + imports; add `NoWorkersError, NoCapacityError` to the import from `../src/router.js`)

```ts
describe("Router capacity errors", () => {
  it("throws NoWorkersError when the registry is empty", async () => {
    const r = new Router(fakeRegistry([]), new InMemorySessionMap(1000));
    await expect(r.pickWorker()).rejects.toBeInstanceOf(NoWorkersError);
  });

  it("throws NoCapacityError when all workers are full", async () => {
    const r = new Router(fakeRegistry([W("w1", 0), W("w2", 0)]), new InMemorySessionMap(1000));
    await expect(r.pickWorker()).rejects.toBeInstanceOf(NoCapacityError);
  });

  it("capacity errors are also NoWorkerError (backward compatible)", async () => {
    const r = new Router(fakeRegistry([]), new InMemorySessionMap(1000));
    await expect(r.pickWorker()).rejects.toBeInstanceOf(NoWorkerError);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- router`
Expected: FAIL — cannot find `NoWorkersError`.

- [ ] **Step 3: Replace `apps/gateway/src/router.ts`**

```ts
import { pickFrom, type WorkerInfo, type WorkerRegistry } from "@metro/shared";
import type { SessionMap } from "./session-map.js";

export class NoWorkerError extends Error {
  constructor(message = "no worker available") {
    super(message);
    this.name = "NoWorkerError";
  }
}

// No workers registered at all (nothing deployed / all down) → 503.
export class NoWorkersError extends NoWorkerError {
  constructor() {
    super("no workers registered");
    this.name = "NoWorkersError";
  }
}

// Workers exist but all are at capacity → 429 (retry later).
export class NoCapacityError extends NoWorkerError {
  constructor() {
    super("at capacity");
    this.name = "NoCapacityError";
  }
}

export class Router {
  constructor(
    private registry: WorkerRegistry,
    private sessions: SessionMap,
  ) {}

  async pickWorker(): Promise<WorkerInfo> {
    const workers = await this.registry.list();
    if (workers.length === 0) throw new NoWorkersError();
    const worker = pickFrom(workers);
    if (!worker) throw new NoCapacityError();
    return worker;
  }

  async workerForSession(sessionId: string): Promise<WorkerInfo | undefined> {
    const workerId = await this.sessions.get(sessionId);
    if (!workerId) return undefined;
    return this.registry.get(workerId);
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npm test -- router`
Expected: all router tests pass.

- [ ] **Step 5: Commit**

```bash
git add apps/gateway/src/router.ts apps/gateway/test/router.test.ts
git commit -m "feat(gateway): split router no-worker error into no-workers vs no-capacity"
```

---

## Task 6: Gateway metrics module

**Files:**
- Modify: `apps/gateway/package.json` (add prom-client)
- Create: `apps/gateway/src/metrics.ts`
- Test: `apps/gateway/test/metrics.test.ts`

- [ ] **Step 1: Add prom-client to `apps/gateway/package.json`**

Add `"prom-client": "^15.1.0"` to `dependencies`. Run `npm install` from the repo root (expected: no errors; prom-client already in the tree from the worker).

- [ ] **Step 2: Write failing test at `apps/gateway/test/metrics.test.ts`**

```ts
import { describe, it, expect } from "vitest";
import { createGatewayMetrics } from "../src/metrics.js";

describe("createGatewayMetrics", () => {
  it("renders request, saturation, and registered-worker metrics", async () => {
    const m = createGatewayMetrics({ registeredWorkers: async () => 2 });
    m.requests.labels("/sessions", "201").inc();
    m.saturation.inc();
    const text = await m.render();
    expect(text).toContain("metro_gateway_requests_total");
    expect(text).toContain("metro_gateway_saturation_total 1");
    expect(text).toContain("metro_registered_workers 2");
  });

  it("reports stats JSON", async () => {
    const m = createGatewayMetrics({ registeredWorkers: async () => 3 });
    expect(await m.stats()).toEqual({ status: "ok", registeredWorkers: 3 });
  });
});
```

- [ ] **Step 3: Run test to verify it fails**

Run: `npm test -- gateway/test/metrics`
Expected: FAIL — cannot find `createGatewayMetrics`.

- [ ] **Step 4: Create `apps/gateway/src/metrics.ts`**

```ts
import { Registry, Gauge, Counter, Histogram, collectDefaultMetrics } from "prom-client";

export interface GatewayMetricsSources {
  registeredWorkers: () => Promise<number>;
}

export interface GatewayMetrics {
  registry: Registry;
  requests: Counter<string>;
  saturation: Counter<string>;
  requestDuration: Histogram<string>;
  contentType: string;
  render(): Promise<string>;
  stats(): Promise<{ status: string; registeredWorkers: number }>;
}

export function createGatewayMetrics(sources: GatewayMetricsSources): GatewayMetrics {
  const registry = new Registry();
  collectDefaultMetrics({ register: registry });

  new Gauge({
    name: "metro_registered_workers",
    help: "Workers currently registered",
    registers: [registry],
    async collect() { this.set(await sources.registeredWorkers()); },
  });

  const requests = new Counter({
    name: "metro_gateway_requests_total",
    help: "Total gateway requests",
    labelNames: ["route", "status"],
    registers: [registry],
  });
  const saturation = new Counter({
    name: "metro_gateway_saturation_total",
    help: "Requests rejected because all workers were at capacity",
    registers: [registry],
  });
  const requestDuration = new Histogram({
    name: "metro_request_duration_seconds",
    help: "Request duration in seconds",
    labelNames: ["route", "status"],
    registers: [registry],
  });

  return {
    registry,
    requests,
    saturation,
    requestDuration,
    contentType: registry.contentType,
    render: () => registry.metrics(),
    stats: async () => ({ status: "ok", registeredWorkers: await sources.registeredWorkers() }),
  };
}
```

- [ ] **Step 5: Run test to verify it passes**

Run: `npm test -- gateway/test/metrics`
Expected: 2 passed.

- [ ] **Step 6: Commit**

```bash
git add apps/gateway/src/metrics.ts apps/gateway/test/metrics.test.ts apps/gateway/package.json package-lock.json
git commit -m "feat(gateway): add prom-client metrics module"
```

---

## Task 7: Gateway saturation backpressure + metrics wiring

**Files:**
- Modify: `apps/gateway/src/gateway-api.ts`
- Test: `apps/gateway/test/gateway-api-saturation.test.ts`

`buildGateway` builds a `GatewayMetrics` internally (registered-workers gauge reads `registry.list()`), registers `/metrics` + `/stats` (public, no auth), records request durations + counts, and maps `NoCapacityError` → 429 + `Retry-After: 1` (+ saturation counter) and `NoWorkersError` → 503, on both `POST /sessions` and `POST /screenshot`.

- [ ] **Step 1: Write failing test at `apps/gateway/test/gateway-api-saturation.test.ts`**

```ts
import { describe, it, expect, afterEach } from "vitest";
import type { FastifyInstance } from "fastify";
import type { WorkerInfo, WorkerRegistry } from "@metro/shared";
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

function gw(workers: WorkerInfo[]): FastifyInstance {
  const registry = registryOf(workers);
  const sessions = new InMemorySessionMap(60_000);
  return buildGateway({ router: new Router(registry, sessions), registry, sessions, internalToken: "tok" });
}

describe("gateway saturation backpressure", () => {
  it("returns 429 + Retry-After when all workers are full", async () => {
    app = gw([{ id: "w1", address: "http://x", poolAvailable: 0, poolSize: 4 }]);
    const res = await app.inject({ method: "POST", url: "/sessions" });
    expect(res.statusCode).toBe(429);
    expect(res.headers["retry-after"]).toBe("1");
  });

  it("returns 503 when no workers are registered", async () => {
    app = gw([]);
    const res = await app.inject({ method: "POST", url: "/sessions" });
    expect(res.statusCode).toBe(503);
  });

  it("serves /metrics and /stats and counts saturation", async () => {
    app = gw([{ id: "w1", address: "http://x", poolAvailable: 0, poolSize: 4 }]);
    await app.inject({ method: "POST", url: "/sessions" }); // triggers a saturation 429
    const m = await app.inject({ method: "GET", url: "/metrics" });
    expect(m.statusCode).toBe(200);
    expect(m.body).toContain("metro_gateway_saturation_total");
    expect(m.body).toContain("metro_registered_workers 1");
    const st = await app.inject({ method: "GET", url: "/stats" });
    expect(st.statusCode).toBe(200);
    expect(st.json().registeredWorkers).toBe(1);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- gateway-api-saturation`
Expected: FAIL — `/sessions` returns 503 not 429 for the all-full case; `/metrics` 404.

- [ ] **Step 3: Modify `apps/gateway/src/gateway-api.ts`**

Update the router import to include the new error types and add the metrics import:

```ts
import { NoWorkerError, NoWorkersError, NoCapacityError, type Router } from "./router.js";
import { createGatewayMetrics } from "./metrics.js";
```

At the top of `buildGateway`, after `const app = Fastify({ logger: false });`, create the metrics and add them to the public set + hooks/routes:

```ts
  const metrics = createGatewayMetrics({
    registeredWorkers: async () => (await registry.list()).length,
  });

  app.addHook("onResponse", async (req, reply) => {
    const route = req.routeOptions?.url ?? req.url;
    const status = String(reply.statusCode);
    metrics.requests.labels(route, status).inc();
    metrics.requestDuration.labels(route, status).observe(reply.elapsedTime / 1000);
  });

  app.get("/metrics", async (_req, reply) => {
    reply.header("content-type", metrics.contentType);
    return metrics.render();
  });
  app.get("/stats", async () => metrics.stats());
```

Update the auth hook's public set so `/metrics` and `/stats` skip auth. Change the `PUBLIC` set line to:

```ts
  const PUBLIC = new Set<string>(["/healthz", "/metrics", "/stats"]);
```

Add a small helper to map the no-worker errors, before the route definitions:

```ts
  const handleNoWorker = (err: unknown, reply: FastifyReply): boolean => {
    if (err instanceof NoCapacityError) {
      metrics.saturation.inc();
      reply.code(429).header("retry-after", "1").send({ error: "at capacity" });
      return true;
    }
    if (err instanceof NoWorkersError || err instanceof NoWorkerError) {
      reply.code(503).send({ error: "no workers registered" });
      return true;
    }
    return false;
  };
```

In `POST /sessions`, replace the `catch (err)` block that currently checks `NoWorkerError`:

```ts
    let worker;
    try {
      worker = await router.pickWorker();
    } catch (err) {
      if (p && quotas) await quotas.releaseSession(p.id);
      if (handleNoWorker(err, reply)) return;
      throw err;
    }
```

In `POST /screenshot`, replace its `catch (err)` block similarly (no quota release there):

```ts
      let worker;
      try {
        worker = await router.pickWorker();
      } catch (err) {
        if (handleNoWorker(err, reply)) return;
        throw err;
      }
```

- [ ] **Step 4: Run the new test to verify it passes**

Run: `npm test -- gateway-api-saturation`
Expected: 3 passed.

- [ ] **Step 5: Run the existing gateway tests to confirm no regressions**

Run: `npm test -- gateway-api gateway-api-auth gateway.e2e screenshot.e2e`
Expected: all pass (the previous 503-on-no-worker tests in gateway-api.test.ts used an empty registry, which now still returns 503 via `NoWorkersError` — confirm they pass; if any asserted 503 for an all-full registry, update that assertion to 429).

- [ ] **Step 6: Run the full suite + build**

Run: `npm test`
Expected: all pass.

Run: `npm run build`
Expected: clean, exit 0.

- [ ] **Step 7: Commit**

```bash
git add apps/gateway/src/gateway-api.ts apps/gateway/test/gateway-api-saturation.test.ts
git commit -m "feat(gateway): saturation 429 + Retry-After and metrics endpoints"
```

---

## Self-Review

- **Spec coverage:**
  - Prometheus `/metrics` + JSON `/stats` on worker ✓ (Tasks 2, 3) and gateway ✓ (Tasks 6, 7).
  - Worker metrics (pool, sessions, relaunches, draining, request histogram) ✓ (Tasks 1, 2, 3); default process metrics ✓ (collectDefaultMetrics).
  - Gateway metrics (requests, saturation, registered workers, histogram) ✓ (Tasks 6, 7).
  - Graceful drain (draining flag, registrar/healthz zero-capacity, new-session 503, in-flight wait + timeout, SIGTERM) ✓ (Tasks 3, 4).
  - Saturation backpressure (429 + Retry-After vs 503) ✓ (Tasks 5, 7).
  - `DRAIN_TIMEOUT_MS` config ✓ (Task 4).
- **Placeholder scan:** none; each code step is complete; each run step has a command + expected result.
- **Type consistency:** `WorkerMetrics`/`createWorkerMetrics`/`WorkerMetricsSources` (Task 2) used unchanged in Tasks 3, 4. `GatewayMetrics`/`createGatewayMetrics` (Task 6) used in Task 7. `NoWorkersError`/`NoCapacityError` extend `NoWorkerError` (Task 5) and are caught in Task 7. `pool.relaunches()` (Task 1) is read by the metrics sources (Tasks 2/3/4). `ServerDeps` gains optional `isDraining`/`metrics` (Task 3), supplied by `server.ts` (Task 4). `RunningWorker` gains `drain()` (Task 4). `FastifyReply` is already imported where `handleNoWorker` uses it — verify: `gateway-api.ts` imports `FastifyReply` (P2b added `type FastifyReply`); if not present, add it to the fastify import in Task 7 Step 3.
- **Backward compatibility:** worker `buildServer` and gateway `buildGateway` keep new deps optional/internal, so P1/P2 tests calling them unchanged still pass. Task 7 Step 5 explicitly re-runs the prior gateway suites.

## Notes for the implementer

- Run tasks in order. Worker: 1→2→3→4. Gateway: 5→6→7.
- `req.routeOptions?.url` is Fastify v4's route pattern (e.g. `/sessions/:id/action`); the optional chain guards the not-yet-routed case.
- prom-client gauges use a `collect()` callback so values are read at scrape time — never stale.
- Metrics endpoints are intentionally unauthenticated (operational scraping), matching `/healthz`.
- Do not commit `*.tsbuildinfo` (already gitignored).
