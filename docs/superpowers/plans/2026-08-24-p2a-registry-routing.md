# Metro Browser — P2a (Registry + Worker Changes + Gateway Routing) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Stand up the gateway's routing layer: a `WorkerRegistry` abstraction (static + redis), additive worker changes (internal-auth + self-registration), and a `gateway` service that authenticates the internal hop, picks/pins workers, and proxies stateful session traffic to the correct worker. End-to-end proven with two real browser-workers.

**Architecture:** New `apps/gateway` (Fastify) sits in front of N P1 `browser-worker`s. Routing is built against a `WorkerRegistry` interface with a static impl (polls `/healthz`) for dev/tests and a redis impl (reads heartbeat hashes) for prod. Session→worker stickiness is held in an in-memory `SessionMap` (redis impl deferred to P2b). Workers gain a `registrar` (heartbeat to redis) and an `internal-auth` guard. Auth of external callers, quotas, and artifact storage are P2b — not in this plan.

**Tech Stack:** TypeScript (strict), Node ≥20, Fastify, Playwright (via existing worker), ioredis + ioredis-mock (redis impls/tests), Vitest, npm workspaces.

---

## File Structure

```
metro-browser/
├── packages/shared/src/
│   ├── registry.ts                 # NEW: WorkerInfo, WorkerRegistry, pickFrom, key helpers
│   └── index.ts                    # export registry.ts
├── apps/browser-worker/src/
│   ├── config.ts                   # MODIFY: add internalToken + registry env
│   ├── worker-api.ts               # MODIFY: internal-auth onRequest hook
│   ├── registrar.ts                # NEW: heartbeat to redis
│   └── server.ts                   # MODIFY: start registrar in redis mode
└── apps/gateway/                   # NEW package
    ├── package.json
    ├── tsconfig.json
    └── src/
        ├── config.ts               # GatewayConfig loader
        ├── static-registry.ts      # StaticWorkerRegistry (polls /healthz)
        ├── redis-registry.ts       # RedisWorkerRegistry (reads heartbeat hashes)
        ├── session-map.ts          # SessionMap interface + InMemorySessionMap
        ├── router.ts               # Router: pickWorker / workerForSession
        ├── proxy.ts                # proxyJson()
        ├── gateway-api.ts          # buildGateway(deps) → Fastify
        └── server.ts               # startGateway(env)
    └── test/                       # matching *.test.ts per module + gateway.e2e.test.ts
```

Note: `StaticWorkerRegistry` lives in `apps/gateway` (not shared) because only the
gateway consumes it; the interface and pure helpers live in `packages/shared`.

---

## Task 1: Shared registry interface + pickFrom + key helpers

**Files:**
- Create: `packages/shared/src/registry.ts`
- Modify: `packages/shared/src/index.ts`
- Test: `packages/shared/test/registry.test.ts`

- [ ] **Step 1: Write failing test at `packages/shared/test/registry.test.ts`**

```ts
import { describe, it, expect } from "vitest";
import { pickFrom, workerKey, WORKER_KEY_PREFIX, type WorkerInfo } from "../src/index.js";

const w = (id: string, poolAvailable: number, poolSize = 4): WorkerInfo => ({
  id,
  address: `http://127.0.0.1:40${id}`,
  poolAvailable,
  poolSize,
});

describe("pickFrom", () => {
  it("returns undefined when no worker has capacity", () => {
    expect(pickFrom([w("1", 0), w("2", 0)])).toBeUndefined();
  });

  it("returns the worker with the most available capacity", () => {
    const chosen = pickFrom([w("1", 1), w("2", 3), w("3", 2)]);
    expect(chosen?.id).toBe("2");
  });

  it("ignores workers at zero capacity", () => {
    const chosen = pickFrom([w("1", 0), w("2", 1)]);
    expect(chosen?.id).toBe("2");
  });
});

describe("key helpers", () => {
  it("builds and matches worker keys", () => {
    expect(workerKey("abc")).toBe("worker:abc");
    expect(workerKey("abc").startsWith(WORKER_KEY_PREFIX)).toBe(true);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- registry`
Expected: FAIL — cannot find `pickFrom`.

- [ ] **Step 3: Create `packages/shared/src/registry.ts`**

```ts
export interface WorkerInfo {
  id: string;
  address: string; // origin, e.g. "http://127.0.0.1:4000"
  poolAvailable: number;
  poolSize: number;
}

export interface WorkerRegistry {
  list(): Promise<WorkerInfo[]>;
  get(id: string): Promise<WorkerInfo | undefined>;
  pick(): Promise<WorkerInfo | undefined>;
}

// Healthy = has capacity. Choose the most-available worker (least loaded).
export function pickFrom(workers: WorkerInfo[]): WorkerInfo | undefined {
  const healthy = workers.filter((w) => w.poolAvailable > 0);
  if (healthy.length === 0) return undefined;
  return healthy.reduce((best, w) => (w.poolAvailable > best.poolAvailable ? w : best));
}

export const WORKER_KEY_PREFIX = "worker:";
export const workerKey = (id: string): string => `${WORKER_KEY_PREFIX}${id}`;
```

- [ ] **Step 4: Update `packages/shared/src/index.ts`**

```ts
export const SHARED_VERSION = "0.0.0";
export * from "./types.js";
export * from "./registry.js";
```

- [ ] **Step 5: Run test to verify it passes**

Run: `npm test -- registry`
Expected: 4 passed.

- [ ] **Step 6: Commit**

```bash
git add packages/shared
git commit -m "feat(shared): add WorkerRegistry interface, pickFrom, and key helpers"
```

---

## Task 2: StaticWorkerRegistry (polls /healthz)

**Files:**
- Create: `apps/gateway/package.json`
- Create: `apps/gateway/tsconfig.json`
- Create: `apps/gateway/src/static-registry.ts`
- Test: `apps/gateway/test/static-registry.test.ts`

The gateway package is scaffolded here (first module to land in it). `StaticWorkerRegistry` takes a list of worker addresses and, on `list()`, fetches `GET {address}/healthz` from each; healthy responses become `WorkerInfo`, unreachable/failed ones are dropped.

- [ ] **Step 1: Create `apps/gateway/package.json`**

```json
{
  "name": "@metro/gateway",
  "version": "0.0.0",
  "type": "module",
  "main": "./src/server.ts",
  "dependencies": {
    "@metro/shared": "*",
    "fastify": "^4.28.0",
    "ioredis": "^5.4.1"
  },
  "devDependencies": {
    "@metro/browser-worker": "*",
    "ioredis-mock": "^8.9.0"
  }
}
```

- [ ] **Step 2: Create `apps/gateway/tsconfig.json`**

```json
{
  "extends": "../../tsconfig.base.json",
  "compilerOptions": { "outDir": "dist", "rootDir": "src" },
  "include": ["src"],
  "references": [{ "path": "../../packages/shared" }]
}
```

- [ ] **Step 3: Add the gateway to the root build references. Modify `tsconfig.json` (repo root)**

```json
{
  "files": [],
  "references": [
    { "path": "./packages/shared" },
    { "path": "./apps/browser-worker" },
    { "path": "./apps/gateway" }
  ]
}
```

- [ ] **Step 4: Install new deps**

Run: `npm install`
Expected: installs `ioredis`, `ioredis-mock`; links `@metro/gateway`. No errors.

- [ ] **Step 5: Write failing test at `apps/gateway/test/static-registry.test.ts`**

```ts
import { describe, it, expect, afterEach } from "vitest";
import { createServer, type Server } from "node:http";
import { StaticWorkerRegistry } from "../src/static-registry.js";

const servers: Server[] = [];

function stubWorker(body: object | null, status = 200): Promise<string> {
  return new Promise((resolve) => {
    const srv = createServer((_req, res) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(body === null ? "" : JSON.stringify(body));
    });
    servers.push(srv);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      resolve(`http://127.0.0.1:${port}`);
    });
  });
}

afterEach(() => {
  while (servers.length) servers.pop()?.close();
});

describe("StaticWorkerRegistry", () => {
  it("lists healthy workers from their /healthz", async () => {
    const a = await stubWorker({ status: "ok", poolAvailable: 3, poolSize: 4 });
    const b = await stubWorker({ status: "ok", poolAvailable: 1, poolSize: 4 });
    const reg = new StaticWorkerRegistry([a, b]);
    const list = await reg.list();
    expect(list).toHaveLength(2);
    expect(list.map((w) => w.address).sort()).toEqual([a, b].sort());
  });

  it("drops unreachable workers", async () => {
    const a = await stubWorker({ status: "ok", poolAvailable: 2, poolSize: 4 });
    const reg = new StaticWorkerRegistry([a, "http://127.0.0.1:1"]); // :1 refused
    const list = await reg.list();
    expect(list).toHaveLength(1);
    expect(list[0].address).toBe(a);
  });

  it("pick returns the most-available worker; get finds by id", async () => {
    const a = await stubWorker({ status: "ok", poolAvailable: 1, poolSize: 4 });
    const b = await stubWorker({ status: "ok", poolAvailable: 3, poolSize: 4 });
    const reg = new StaticWorkerRegistry([a, b]);
    const picked = await reg.pick();
    expect(picked?.address).toBe(b);
    const byId = await reg.get(picked!.id);
    expect(byId?.address).toBe(b);
  });
});
```

- [ ] **Step 6: Run test to verify it fails**

Run: `npm test -- static-registry`
Expected: FAIL — cannot find `StaticWorkerRegistry`.

- [ ] **Step 7: Create `apps/gateway/src/static-registry.ts`**

```ts
import { pickFrom, type WorkerInfo, type WorkerRegistry } from "@metro/shared";

// The worker id in static mode is its address (stable and unique per config entry).
export class StaticWorkerRegistry implements WorkerRegistry {
  private readonly addresses: string[];
  private readonly timeoutMs: number;

  constructor(addresses: string[], timeoutMs = 2000) {
    this.addresses = addresses;
    this.timeoutMs = timeoutMs;
  }

  private async probe(address: string): Promise<WorkerInfo | undefined> {
    try {
      const res = await fetch(`${address}/healthz`, {
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!res.ok) return undefined;
      const h = (await res.json()) as { poolAvailable?: number; poolSize?: number };
      return {
        id: address,
        address,
        poolAvailable: Number(h.poolAvailable ?? 0),
        poolSize: Number(h.poolSize ?? 0),
      };
    } catch {
      return undefined;
    }
  }

  async list(): Promise<WorkerInfo[]> {
    const results = await Promise.all(this.addresses.map((a) => this.probe(a)));
    return results.filter((w): w is WorkerInfo => w !== undefined);
  }

  async get(id: string): Promise<WorkerInfo | undefined> {
    return (await this.list()).find((w) => w.id === id);
  }

  async pick(): Promise<WorkerInfo | undefined> {
    return pickFrom(await this.list());
  }
}
```

- [ ] **Step 8: Run test to verify it passes**

Run: `npm test -- static-registry`
Expected: 3 passed.

- [ ] **Step 9: Commit**

```bash
git add apps/gateway tsconfig.json package-lock.json package.json
git commit -m "feat(gateway): scaffold package and add StaticWorkerRegistry"
```

---

## Task 3: Worker internal-auth guard

**Files:**
- Modify: `apps/browser-worker/src/config.ts`
- Modify: `apps/browser-worker/src/worker-api.ts`
- Modify: `packages/shared/src/types.ts` (add `internalToken` to `WorkerConfig`)
- Test: `apps/browser-worker/test/worker-api.test.ts` (append cases)

When `config.internalToken` is non-empty, every route except `/healthz` requires header `x-internal-token` to match; otherwise 401. Empty token (default) disables the check (local dev).

- [ ] **Step 1: Add the field to `WorkerConfig` in `packages/shared/src/types.ts`**

Change the `WorkerConfig` interface to add `internalToken`:

```ts
export interface WorkerConfig {
  port: number;
  host: string;
  poolSize: number;
  sessionTtlMs: number;
  reaperIntervalMs: number;
  navTimeoutMs: number;
  internalToken: string;
}
```

- [ ] **Step 2: Write failing tests — append to `apps/browser-worker/test/worker-api.test.ts`**

Add a new `describe` block at the end of the file (keep existing tests as-is):

```ts
describe("worker-api internal-auth", () => {
  it("rejects non-healthz routes without the token when one is configured", async () => {
    const secured = loadConfig({ POOL_SIZE: "1", INTERNAL_TOKEN: "s3cret" });
    const p = new BrowserPool({ poolSize: secured.poolSize });
    const s = new SessionManager(p, { sessionTtlMs: secured.sessionTtlMs });
    const app2 = buildServer({ config: secured, pool: p, sessions: s });
    try {
      const noTok = await app2.inject({ method: "POST", url: "/sessions" });
      expect(noTok.statusCode).toBe(401);

      const health = await app2.inject({ method: "GET", url: "/healthz" });
      expect(health.statusCode).toBe(200); // healthz never requires the token

      const withTok = await app2.inject({
        method: "POST",
        url: "/sessions",
        headers: { "x-internal-token": "s3cret" },
      });
      expect(withTok.statusCode).toBe(201);
    } finally {
      await app2.close();
      await p.close();
    }
  });
});
```

- [ ] **Step 3: Run test to verify it fails**

Run: `npm test -- worker-api`
Expected: FAIL — the no-token request returns 201, not 401 (guard not implemented).

- [ ] **Step 4: Add `internalToken` to the worker config loader. Modify `apps/browser-worker/src/config.ts`**

Add to the returned object in `loadConfig` (after `navTimeoutMs`):

```ts
    navTimeoutMs: num(env, "NAV_TIMEOUT_MS", 15_000),
    internalToken: env.INTERNAL_TOKEN ?? "",
```

- [ ] **Step 5: Add the guard hook in `apps/browser-worker/src/worker-api.ts`**

Immediately after `const app = Fastify({ logger: false });`, insert:

```ts
  if (config.internalToken) {
    app.addHook("onRequest", async (req, reply) => {
      if (req.url === "/healthz") return;
      if (req.headers["x-internal-token"] !== config.internalToken) {
        return reply.code(401).send({ error: "unauthorized" });
      }
    });
  }
```

- [ ] **Step 6: Run test to verify it passes**

Run: `npm test -- worker-api`
Expected: all worker-api tests pass, including the new internal-auth block.

- [ ] **Step 7: Run the full suite to confirm no regressions**

Run: `npm test`
Expected: all pass.

- [ ] **Step 8: Commit**

```bash
git add apps/browser-worker/src/config.ts apps/browser-worker/src/worker-api.ts packages/shared/src/types.ts apps/browser-worker/test/worker-api.test.ts
git commit -m "feat(worker): add internal-token guard on non-healthz routes"
```

---

## Task 4: Worker registrar (redis heartbeat)

**Files:**
- Create: `apps/browser-worker/src/registrar.ts`
- Modify: `apps/browser-worker/package.json` (add ioredis + ioredis-mock dev dep)
- Test: `apps/browser-worker/test/registrar.test.ts`

The `Registrar` writes a `worker:{id}` hash (address, poolAvailable, poolSize, ts) with a TTL each heartbeat, so the redis registry can read live workers. It depends only on a minimal `RedisLike` interface so tests use `ioredis-mock`.

- [ ] **Step 1: Add deps to `apps/browser-worker/package.json`**

Add `"ioredis": "^5.4.1"` to `dependencies` and a `devDependencies` block:

```json
  "dependencies": {
    "@metro/shared": "*",
    "fastify": "^4.28.0",
    "ioredis": "^5.4.1",
    "playwright": "^1.45.0"
  },
  "devDependencies": {
    "ioredis-mock": "^8.9.0"
  }
```

Then run `npm install` (expected: installs ioredis + ioredis-mock, no errors).

- [ ] **Step 2: Write failing test at `apps/browser-worker/test/registrar.test.ts`**

```ts
import { describe, it, expect, afterEach } from "vitest";
import RedisMock from "ioredis-mock";
import { workerKey } from "@metro/shared";
import { Registrar } from "../src/registrar.js";

let redis: InstanceType<typeof RedisMock>;
afterEach(async () => { await redis?.quit(); });

describe("Registrar", () => {
  it("writes a worker hash with capacity on beat", async () => {
    redis = new RedisMock();
    const reg = new Registrar({
      redis,
      workerId: "w1",
      address: "http://127.0.0.1:4000",
      snapshot: () => ({ poolAvailable: 2, poolSize: 4 }),
      ttlSec: 30,
    });
    await reg.beat();
    const h = await redis.hgetall(workerKey("w1"));
    expect(h.address).toBe("http://127.0.0.1:4000");
    expect(h.poolAvailable).toBe("2");
    expect(h.poolSize).toBe("4");
    const ttl = await redis.ttl(workerKey("w1"));
    expect(ttl).toBeGreaterThan(0);
  });

  it("removes the worker hash on deregister", async () => {
    redis = new RedisMock();
    const reg = new Registrar({
      redis,
      workerId: "w2",
      address: "http://127.0.0.1:4001",
      snapshot: () => ({ poolAvailable: 4, poolSize: 4 }),
      ttlSec: 30,
    });
    await reg.beat();
    expect(await redis.exists(workerKey("w2"))).toBe(1);
    await reg.deregister();
    expect(await redis.exists(workerKey("w2"))).toBe(0);
  });
});
```

- [ ] **Step 3: Run test to verify it fails**

Run: `npm test -- registrar`
Expected: FAIL — cannot find `Registrar`.

- [ ] **Step 4: Create `apps/browser-worker/src/registrar.ts`**

```ts
import { workerKey } from "@metro/shared";

// Minimal Redis surface the registrar needs — satisfied by ioredis and ioredis-mock.
export interface RedisLike {
  hset(key: string, obj: Record<string, string>): Promise<number>;
  expire(key: string, seconds: number): Promise<number>;
  del(key: string): Promise<number>;
}

export interface RegistrarDeps {
  redis: RedisLike;
  workerId: string;
  address: string;
  snapshot: () => { poolAvailable: number; poolSize: number };
  ttlSec: number;
}

export class Registrar {
  private timer: NodeJS.Timeout | undefined;

  constructor(private deps: RegistrarDeps) {}

  async beat(): Promise<void> {
    const { poolAvailable, poolSize } = this.deps.snapshot();
    const key = workerKey(this.deps.workerId);
    await this.deps.redis.hset(key, {
      address: this.deps.address,
      poolAvailable: String(poolAvailable),
      poolSize: String(poolSize),
      ts: String(Date.now()),
    });
    await this.deps.redis.expire(key, this.deps.ttlSec);
  }

  start(intervalMs: number): void {
    this.timer = setInterval(() => {
      this.beat().catch((err) => {
        // eslint-disable-next-line no-console
        console.error("registrar heartbeat failed", err);
      });
    }, intervalMs);
    this.timer.unref();
  }

  async deregister(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    await this.deps.redis.del(workerKey(this.deps.workerId));
  }
}
```

- [ ] **Step 5: Run test to verify it passes**

Run: `npm test -- registrar`
Expected: 2 passed.

- [ ] **Step 6: Commit**

```bash
git add apps/browser-worker/src/registrar.ts apps/browser-worker/test/registrar.test.ts apps/browser-worker/package.json package.json package-lock.json
git commit -m "feat(worker): add Registrar heartbeat for redis worker registry"
```

---

## Task 5: Wire registrar + registry env into the worker server

**Files:**
- Modify: `apps/browser-worker/src/config.ts` (add registry env)
- Modify: `packages/shared/src/types.ts` (extend `WorkerConfig`)
- Modify: `apps/browser-worker/src/server.ts`
- Test: `apps/browser-worker/test/server.test.ts` (append a redis-mode case)

In `REGISTRY_MODE=redis`, `startWorker` creates a redis client, a `Registrar` (snapshotting the pool), starts heartbeats, and `deregister()`s on stop. In `static` mode (default) no registrar runs. To keep the test offline, `startWorker` accepts an optional injected redis client.

- [ ] **Step 1: Extend `WorkerConfig` in `packages/shared/src/types.ts`**

Add these fields to `WorkerConfig`:

```ts
  internalToken: string;
  registryMode: "static" | "redis";
  workerId: string;
  advertiseAddr: string;
  redisUrl: string;
  heartbeatMs: number;
```

(Keep the previously added `internalToken`; the block now ends with the six lines above.)

- [ ] **Step 2: Extend `loadConfig` in `apps/browser-worker/src/config.ts`**

Add after `internalToken`:

```ts
    internalToken: env.INTERNAL_TOKEN ?? "",
    registryMode: env.REGISTRY_MODE === "redis" ? "redis" : "static",
    workerId: env.WORKER_ID ?? "",
    advertiseAddr: env.ADVERTISE_ADDR ?? "",
    redisUrl: env.REDIS_URL ?? "redis://127.0.0.1:6379",
    heartbeatMs: num(env, "HEARTBEAT_MS", 10_000),
```

- [ ] **Step 3: Write failing test — append to `apps/browser-worker/test/server.test.ts`**

```ts
import RedisMock from "ioredis-mock";
import { workerKey } from "@metro/shared";

describe("startWorker redis registration", () => {
  it("registers the worker in the injected redis when REGISTRY_MODE=redis", async () => {
    const redis = new RedisMock();
    const worker = await startWorker(
      {
        PORT: "0",
        POOL_SIZE: "1",
        REGISTRY_MODE: "redis",
        WORKER_ID: "wtest",
        ADVERTISE_ADDR: "http://127.0.0.1:9999",
        HEARTBEAT_MS: "50",
      },
      { redis },
    );
    // give the immediate first beat a tick
    await new Promise((r) => setTimeout(r, 20));
    const h = await redis.hgetall(workerKey("wtest"));
    expect(h.address).toBe("http://127.0.0.1:9999");
    await worker.stop();
    expect(await redis.exists(workerKey("wtest"))).toBe(0); // deregistered on stop
    await redis.quit();
  });
});
```

- [ ] **Step 4: Run test to verify it fails**

Run: `npm test -- server`
Expected: FAIL — `startWorker` does not accept a second arg / does not register.

- [ ] **Step 5: Modify `apps/browser-worker/src/server.ts`**

Add the import at the top:

```ts
import { Registrar, type RedisLike } from "./registrar.js";
```

Change the `startWorker` signature and body to support injected redis + registrar. Replace the existing function signature line and add registrar wiring:

```ts
export interface StartWorkerOverrides {
  redis?: RedisLike & { quit: () => Promise<unknown> };
}

export async function startWorker(
  env: Record<string, string | undefined> = process.env,
  overrides: StartWorkerOverrides = {},
): Promise<RunningWorker> {
  const config = loadConfig(env);
  const pool = new BrowserPool({ poolSize: config.poolSize });
  const sessions = new SessionManager(pool, { sessionTtlMs: config.sessionTtlMs });
  const app = buildServer({ config, pool, sessions });

  const reaper = setInterval(() => {
    sessions.reapExpired().catch((err) => {
      // eslint-disable-next-line no-console
      console.error("session reaper failed", err);
    });
  }, config.reaperIntervalMs);
  reaper.unref();

  await app.listen({ host: config.host, port: config.port });
  const address = app.server.address();
  const port = typeof address === "object" && address ? address.port : config.port;

  // Optional redis self-registration.
  let registrar: Registrar | undefined;
  let ownedRedis: (RedisLike & { quit: () => Promise<unknown> }) | undefined;
  if (config.registryMode === "redis") {
    let redis = overrides.redis;
    if (!redis) {
      const { default: IORedis } = await import("ioredis");
      redis = new IORedis(config.redisUrl) as unknown as RedisLike & {
        quit: () => Promise<unknown>;
      };
      ownedRedis = redis;
    }
    const advertise = config.advertiseAddr || `http://127.0.0.1:${port}`;
    registrar = new Registrar({
      redis,
      workerId: config.workerId || `worker-${port}`,
      address: advertise,
      snapshot: () => ({ poolAvailable: pool.available(), poolSize: pool.size() }),
      ttlSec: Math.max(1, Math.ceil((config.heartbeatMs * 3) / 1000)),
    });
    await registrar.beat();
    registrar.start(config.heartbeatMs);
  }

  let stopped: Promise<void> | undefined;
  const stop = (): Promise<void> => {
    if (!stopped) {
      stopped = (async () => {
        clearInterval(reaper);
        if (registrar) await registrar.deregister();
        await app.close();
        await sessions.closeAll();
        await pool.close();
        if (ownedRedis) await ownedRedis.quit();
      })();
    }
    return stopped;
  };

  return { port, stop };
}
```

(Leave the `RunningWorker` interface and the `isMain` direct-run block unchanged.)

- [ ] **Step 6: Run test to verify it passes**

Run: `npm test -- server`
Expected: all server tests pass, including the redis registration case.

- [ ] **Step 7: Run the full suite**

Run: `npm test`
Expected: all pass.

- [ ] **Step 8: Commit**

```bash
git add apps/browser-worker/src/server.ts apps/browser-worker/src/config.ts packages/shared/src/types.ts apps/browser-worker/test/server.test.ts
git commit -m "feat(worker): self-register in redis when REGISTRY_MODE=redis"
```

---

## Task 6: Gateway config loader

**Files:**
- Create: `apps/gateway/src/config.ts`
- Test: `apps/gateway/test/config.test.ts`

- [ ] **Step 1: Write failing test at `apps/gateway/test/config.test.ts`**

```ts
import { describe, it, expect } from "vitest";
import { loadGatewayConfig } from "../src/config.js";

describe("loadGatewayConfig", () => {
  it("defaults to static mode with no workers", () => {
    const c = loadGatewayConfig({});
    expect(c.port).toBe(3000);
    expect(c.registryMode).toBe("static");
    expect(c.workerAddresses).toEqual([]);
  });

  it("parses a comma-separated worker list", () => {
    const c = loadGatewayConfig({
      WORKER_ADDRESSES: "http://a:4000, http://b:4000 ,http://c:4000",
    });
    expect(c.workerAddresses).toEqual(["http://a:4000", "http://b:4000", "http://c:4000"]);
  });

  it("selects redis mode", () => {
    const c = loadGatewayConfig({ REGISTRY_MODE: "redis", REDIS_URL: "redis://x:6379" });
    expect(c.registryMode).toBe("redis");
    expect(c.redisUrl).toBe("redis://x:6379");
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- gateway/test/config`
Expected: FAIL — cannot find `loadGatewayConfig`.

- [ ] **Step 3: Create `apps/gateway/src/config.ts`**

```ts
type Env = Record<string, string | undefined>;

export interface GatewayConfig {
  host: string;
  port: number;
  registryMode: "static" | "redis";
  workerAddresses: string[];
  redisUrl: string;
  internalToken: string;
  sessionTtlMs: number;
}

function num(env: Env, key: string, def: number): number {
  const raw = env[key];
  if (raw === undefined || raw === "") return def;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new Error(`Invalid numeric env ${key}=${raw}`);
  return n;
}

export function loadGatewayConfig(env: Env = process.env): GatewayConfig {
  const list = (env.WORKER_ADDRESSES ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  return {
    host: env.HOST ?? "0.0.0.0",
    port: num(env, "PORT", 3000),
    registryMode: env.REGISTRY_MODE === "redis" ? "redis" : "static",
    workerAddresses: list,
    redisUrl: env.REDIS_URL ?? "redis://127.0.0.1:6379",
    internalToken: env.INTERNAL_TOKEN ?? "",
    sessionTtlMs: num(env, "SESSION_TTL_MS", 60_000),
  };
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npm test -- gateway/test/config`
Expected: 3 passed.

- [ ] **Step 5: Commit**

```bash
git add apps/gateway/src/config.ts apps/gateway/test/config.test.ts
git commit -m "feat(gateway): add config loader"
```

---

## Task 7: SessionMap interface + InMemorySessionMap

**Files:**
- Create: `apps/gateway/src/session-map.ts`
- Test: `apps/gateway/test/session-map.test.ts`

- [ ] **Step 1: Write failing test at `apps/gateway/test/session-map.test.ts`**

```ts
import { describe, it, expect } from "vitest";
import { InMemorySessionMap } from "../src/session-map.js";

describe("InMemorySessionMap", () => {
  it("stores, reads, and deletes a mapping", async () => {
    const map = new InMemorySessionMap(1000, () => 0);
    await map.set("s1", "w1");
    expect(await map.get("s1")).toBe("w1");
    await map.delete("s1");
    expect(await map.get("s1")).toBeUndefined();
  });

  it("expires entries past the ttl", async () => {
    let t = 0;
    const map = new InMemorySessionMap(1000, () => t);
    await map.set("s1", "w1");
    t = 1500;
    expect(await map.get("s1")).toBeUndefined();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- session-map`
Expected: FAIL — cannot find `InMemorySessionMap`.

- [ ] **Step 3: Create `apps/gateway/src/session-map.ts`**

```ts
export interface SessionMap {
  set(sessionId: string, workerId: string): Promise<void>;
  get(sessionId: string): Promise<string | undefined>;
  delete(sessionId: string): Promise<void>;
}

interface Entry {
  workerId: string;
  expiresAt: number;
}

export class InMemorySessionMap implements SessionMap {
  private entries = new Map<string, Entry>();
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(ttlMs: number, now: () => number = Date.now) {
    this.ttlMs = ttlMs;
    this.now = now;
  }

  async set(sessionId: string, workerId: string): Promise<void> {
    this.entries.set(sessionId, { workerId, expiresAt: this.now() + this.ttlMs });
  }

  async get(sessionId: string): Promise<string | undefined> {
    const e = this.entries.get(sessionId);
    if (!e) return undefined;
    if (e.expiresAt <= this.now()) {
      this.entries.delete(sessionId);
      return undefined;
    }
    return e.workerId;
  }

  async delete(sessionId: string): Promise<void> {
    this.entries.delete(sessionId);
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npm test -- session-map`
Expected: 2 passed.

- [ ] **Step 5: Commit**

```bash
git add apps/gateway/src/session-map.ts apps/gateway/test/session-map.test.ts
git commit -m "feat(gateway): add SessionMap interface and in-memory impl"
```

---

## Task 8: RedisWorkerRegistry (reads heartbeat hashes)

**Files:**
- Create: `apps/gateway/src/redis-registry.ts`
- Test: `apps/gateway/test/redis-registry.test.ts`

Reads all `worker:*` hashes written by the worker `Registrar` (Task 4) and maps them to `WorkerInfo`. Tested with `ioredis-mock`, seeding hashes in the exact format the registrar writes.

- [ ] **Step 1: Write failing test at `apps/gateway/test/redis-registry.test.ts`**

```ts
import { describe, it, expect, afterEach } from "vitest";
import RedisMock from "ioredis-mock";
import { workerKey } from "@metro/shared";
import { RedisWorkerRegistry } from "../src/redis-registry.js";

let redis: InstanceType<typeof RedisMock>;
afterEach(async () => { await redis?.quit(); });

async function seed(id: string, address: string, avail: number, size = 4) {
  await redis.hset(workerKey(id), {
    address,
    poolAvailable: String(avail),
    poolSize: String(size),
    ts: String(Date.now()),
  });
}

describe("RedisWorkerRegistry", () => {
  it("lists workers from heartbeat hashes", async () => {
    redis = new RedisMock();
    await seed("w1", "http://a:4000", 2);
    await seed("w2", "http://b:4000", 0);
    const reg = new RedisWorkerRegistry(redis);
    const list = await reg.list();
    expect(list.map((w) => w.id).sort()).toEqual(["w1", "w2"]);
    const w1 = list.find((w) => w.id === "w1");
    expect(w1).toMatchObject({ address: "http://a:4000", poolAvailable: 2, poolSize: 4 });
  });

  it("pick skips zero-capacity workers; get finds by id", async () => {
    redis = new RedisMock();
    await seed("w1", "http://a:4000", 0);
    await seed("w2", "http://b:4000", 3);
    const reg = new RedisWorkerRegistry(redis);
    expect((await reg.pick())?.id).toBe("w2");
    expect((await reg.get("w2"))?.address).toBe("http://b:4000");
    expect(await reg.get("nope")).toBeUndefined();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- redis-registry`
Expected: FAIL — cannot find `RedisWorkerRegistry`.

- [ ] **Step 3: Create `apps/gateway/src/redis-registry.ts`**

```ts
import {
  pickFrom,
  WORKER_KEY_PREFIX,
  workerKey,
  type WorkerInfo,
  type WorkerRegistry,
} from "@metro/shared";

// Minimal Redis surface needed for reads — satisfied by ioredis and ioredis-mock.
export interface RedisReader {
  keys(pattern: string): Promise<string[]>;
  hgetall(key: string): Promise<Record<string, string>>;
}

export class RedisWorkerRegistry implements WorkerRegistry {
  constructor(private redis: RedisReader) {}

  private toInfo(id: string, h: Record<string, string>): WorkerInfo | undefined {
    if (!h.address) return undefined;
    return {
      id,
      address: h.address,
      poolAvailable: Number(h.poolAvailable ?? 0),
      poolSize: Number(h.poolSize ?? 0),
    };
  }

  async list(): Promise<WorkerInfo[]> {
    const keys = await this.redis.keys(`${WORKER_KEY_PREFIX}*`);
    const out: WorkerInfo[] = [];
    for (const key of keys) {
      const info = this.toInfo(key.slice(WORKER_KEY_PREFIX.length), await this.redis.hgetall(key));
      if (info) out.push(info);
    }
    return out;
  }

  async get(id: string): Promise<WorkerInfo | undefined> {
    return this.toInfo(id, await this.redis.hgetall(workerKey(id)));
  }

  async pick(): Promise<WorkerInfo | undefined> {
    return pickFrom(await this.list());
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npm test -- redis-registry`
Expected: 2 passed.

- [ ] **Step 5: Commit**

```bash
git add apps/gateway/src/redis-registry.ts apps/gateway/test/redis-registry.test.ts
git commit -m "feat(gateway): add RedisWorkerRegistry reading heartbeat hashes"
```

---

## Task 9: Router

**Files:**
- Create: `apps/gateway/src/router.ts`
- Test: `apps/gateway/test/router.test.ts`

`Router` combines a `WorkerRegistry` and a `SessionMap`. `pickWorker()` returns a worker or throws `NoWorkerError`; `workerForSession(id)` resolves the pinned worker (or undefined). Tested with fakes — no HTTP, no redis.

- [ ] **Step 1: Write failing test at `apps/gateway/test/router.test.ts`**

```ts
import { describe, it, expect } from "vitest";
import type { WorkerInfo, WorkerRegistry } from "@metro/shared";
import { Router, NoWorkerError } from "../src/router.js";
import { InMemorySessionMap } from "../src/session-map.js";

function fakeRegistry(workers: WorkerInfo[]): WorkerRegistry {
  return {
    list: async () => workers,
    get: async (id) => workers.find((w) => w.id === id),
    pick: async () => (workers.find((w) => w.poolAvailable > 0)),
  };
}

const W = (id: string, poolAvailable = 4): WorkerInfo => ({
  id, address: `http://${id}`, poolAvailable, poolSize: 4,
});

describe("Router", () => {
  it("pickWorker returns a healthy worker", async () => {
    const r = new Router(fakeRegistry([W("w1")]), new InMemorySessionMap(1000));
    expect((await r.pickWorker()).id).toBe("w1");
  });

  it("pickWorker throws NoWorkerError when none available", async () => {
    const r = new Router(fakeRegistry([W("w1", 0)]), new InMemorySessionMap(1000));
    await expect(r.pickWorker()).rejects.toBeInstanceOf(NoWorkerError);
  });

  it("workerForSession resolves the pinned worker", async () => {
    const map = new InMemorySessionMap(1000);
    await map.set("s1", "w2");
    const r = new Router(fakeRegistry([W("w1"), W("w2")]), map);
    expect((await r.workerForSession("s1"))?.id).toBe("w2");
  });

  it("workerForSession returns undefined for an unknown session", async () => {
    const r = new Router(fakeRegistry([W("w1")]), new InMemorySessionMap(1000));
    expect(await r.workerForSession("nope")).toBeUndefined();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- router`
Expected: FAIL — cannot find `Router`.

- [ ] **Step 3: Create `apps/gateway/src/router.ts`**

```ts
import type { WorkerInfo, WorkerRegistry } from "@metro/shared";
import type { SessionMap } from "./session-map.js";

export class NoWorkerError extends Error {
  constructor() {
    super("no healthy worker available");
    this.name = "NoWorkerError";
  }
}

export class Router {
  constructor(
    private registry: WorkerRegistry,
    private sessions: SessionMap,
  ) {}

  async pickWorker(): Promise<WorkerInfo> {
    const worker = await this.registry.pick();
    if (!worker) throw new NoWorkerError();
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
Expected: 4 passed.

- [ ] **Step 5: Commit**

```bash
git add apps/gateway/src/router.ts apps/gateway/test/router.test.ts
git commit -m "feat(gateway): add Router for worker selection and session pinning"
```

---

## Task 10: Proxy helper

**Files:**
- Create: `apps/gateway/src/proxy.ts`
- Test: `apps/gateway/test/proxy.test.ts`

`proxyJson` forwards a JSON request to a worker, attaching the internal token, and returns `{ status, json }`. Handles empty bodies (204). Tested against a `node:http` stub that echoes method, path, body, and the received token.

- [ ] **Step 1: Write failing test at `apps/gateway/test/proxy.test.ts`**

```ts
import { describe, it, expect, afterEach } from "vitest";
import { createServer, type Server } from "node:http";
import { proxyJson } from "../src/proxy.js";

let server: Server | undefined;
let base = "";

afterEach(() => { server?.close(); server = undefined; });

async function startEcho(): Promise<string> {
  return new Promise((resolve) => {
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        if (req.url === "/empty") {
          res.writeHead(204);
          res.end();
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          method: req.method,
          url: req.url,
          token: req.headers["x-internal-token"] ?? null,
          body: body ? JSON.parse(body) : null,
        }));
      });
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server!.address();
      base = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
      resolve(base);
    });
  });
}

describe("proxyJson", () => {
  it("forwards method, path, body, and internal token", async () => {
    await startEcho();
    const { status, json } = await proxyJson(base, "POST", "/sessions/x/action", { type: "read" }, "tok");
    expect(status).toBe(200);
    expect(json.method).toBe("POST");
    expect(json.url).toBe("/sessions/x/action");
    expect(json.token).toBe("tok");
    expect(json.body).toEqual({ type: "read" });
  });

  it("handles empty (204) responses", async () => {
    await startEcho();
    const { status, json } = await proxyJson(base, "DELETE", "/empty", undefined, "tok");
    expect(status).toBe(204);
    expect(json).toBeUndefined();
  });

  it("omits the token header when the token is empty", async () => {
    await startEcho();
    const { json } = await proxyJson(base, "GET", "/whatever", undefined, "");
    expect(json.token).toBeNull();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- proxy`
Expected: FAIL — cannot find `proxyJson`.

- [ ] **Step 3: Create `apps/gateway/src/proxy.ts`**

```ts
export interface ProxyResult {
  status: number;
  json: unknown;
}

export async function proxyJson(
  address: string,
  method: string,
  path: string,
  body: unknown,
  internalToken: string,
): Promise<ProxyResult> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (internalToken) headers["x-internal-token"] = internalToken;

  const res = await fetch(`${address}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : undefined };
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npm test -- proxy`
Expected: 3 passed.

- [ ] **Step 5: Commit**

```bash
git add apps/gateway/src/proxy.ts apps/gateway/test/proxy.test.ts
git commit -m "feat(gateway): add proxyJson helper for the internal worker hop"
```

---

## Task 11: Gateway API routes

**Files:**
- Create: `apps/gateway/src/gateway-api.ts`
- Test: `apps/gateway/test/gateway-api.test.ts`

`buildGateway(deps)` returns a Fastify instance. Routes:
- `GET /healthz` → `{ status, workers }` (count from `registry.list()`)
- `POST /sessions` → pick worker, proxy create, pin `session→worker`, return proxied status/body; `NoWorkerError` → 503
- `POST /sessions/:id/action` → resolve pinned worker (404 if none), proxy
- `DELETE /sessions/:id` → resolve worker; if none, 204; else proxy delete, unpin, return 204

Tested against one `node:http` stub worker (no real browser needed) plus a fake registry pointing at it.

- [ ] **Step 1: Write failing test at `apps/gateway/test/gateway-api.test.ts`**

```ts
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createServer, type Server } from "node:http";
import type { FastifyInstance } from "fastify";
import type { WorkerInfo, WorkerRegistry } from "@metro/shared";
import { buildGateway } from "../src/gateway-api.js";
import { Router } from "../src/router.js";
import { InMemorySessionMap } from "../src/session-map.js";

let worker: Server;
let workerBase = "";
let app: FastifyInstance;

// Minimal stub worker: creates sessions, echoes actions, deletes.
function startStubWorker(): Promise<string> {
  return new Promise((resolve) => {
    worker = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        if (req.method === "POST" && req.url === "/sessions") {
          res.writeHead(201, { "content-type": "application/json" });
          res.end(JSON.stringify({ id: "sess-1" }));
        } else if (req.method === "POST" && req.url === "/sessions/sess-1/action") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, type: JSON.parse(body).type }));
        } else if (req.method === "DELETE" && req.url === "/sessions/sess-1") {
          res.writeHead(204);
          res.end();
        } else {
          res.writeHead(404);
          res.end(JSON.stringify({ error: "nf" }));
        }
      });
    });
    worker.listen(0, "127.0.0.1", () => {
      const addr = worker.address();
      workerBase = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
      resolve(workerBase);
    });
  });
}

function registryOf(workers: WorkerInfo[]): WorkerRegistry {
  return {
    list: async () => workers,
    get: async (id) => workers.find((w) => w.id === id),
    pick: async () => workers.find((w) => w.poolAvailable > 0),
  };
}

beforeEach(async () => {
  await startStubWorker();
  const workers: WorkerInfo[] = [
    { id: "w1", address: workerBase, poolAvailable: 4, poolSize: 4 },
  ];
  const registry = registryOf(workers);
  const sessions = new InMemorySessionMap(60_000);
  const router = new Router(registry, sessions);
  app = buildGateway({ router, registry, sessions, internalToken: "tok" });
});

afterEach(async () => {
  await app.close();
  worker.close();
});

describe("gateway-api", () => {
  it("GET /healthz reports worker count", async () => {
    const res = await app.inject({ method: "GET", url: "/healthz" });
    expect(res.statusCode).toBe(200);
    expect(res.json().workers).toBe(1);
  });

  it("routes a full session lifecycle to the pinned worker", async () => {
    const create = await app.inject({ method: "POST", url: "/sessions" });
    expect(create.statusCode).toBe(201);
    expect(create.json().id).toBe("sess-1");

    const action = await app.inject({
      method: "POST",
      url: "/sessions/sess-1/action",
      payload: { type: "read" },
    });
    expect(action.statusCode).toBe(200);
    expect(action.json()).toEqual({ ok: true, type: "read" });

    const del = await app.inject({ method: "DELETE", url: "/sessions/sess-1" });
    expect(del.statusCode).toBe(204);
  });

  it("returns 404 for an action on an unknown session", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/sessions/ghost/action",
      payload: { type: "read" },
    });
    expect(res.statusCode).toBe(404);
  });

  it("returns 503 when no worker is available", async () => {
    const registry = registryOf([]); // none
    const sessions = new InMemorySessionMap(60_000);
    const empty = buildGateway({
      router: new Router(registry, sessions),
      registry,
      sessions,
      internalToken: "tok",
    });
    try {
      const res = await empty.inject({ method: "POST", url: "/sessions" });
      expect(res.statusCode).toBe(503);
    } finally {
      await empty.close();
    }
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- gateway-api`
Expected: FAIL — cannot find `buildGateway`.

- [ ] **Step 3: Create `apps/gateway/src/gateway-api.ts`**

```ts
import Fastify, { type FastifyInstance } from "fastify";
import type { WorkerRegistry } from "@metro/shared";
import { NoWorkerError, type Router } from "./router.js";
import type { SessionMap } from "./session-map.js";
import { proxyJson } from "./proxy.js";

export interface GatewayDeps {
  router: Router;
  registry: WorkerRegistry;
  sessions: SessionMap;
  internalToken: string;
}

export function buildGateway(deps: GatewayDeps): FastifyInstance {
  const { router, registry, sessions, internalToken } = deps;
  const app = Fastify({ logger: false });

  app.get("/healthz", async () => ({
    status: "ok",
    workers: (await registry.list()).length,
  }));

  app.post("/sessions", async (_req, reply) => {
    let worker;
    try {
      worker = await router.pickWorker();
    } catch (err) {
      if (err instanceof NoWorkerError) {
        return reply.code(503).send({ error: "no worker available" });
      }
      throw err;
    }
    const result = await proxyJson(worker.address, "POST", "/sessions", undefined, internalToken);
    if (result.status === 201 && result.json && typeof result.json === "object") {
      const id = (result.json as { id?: string }).id;
      if (id) await sessions.set(id, worker.id);
    }
    return reply.code(result.status).send(result.json);
  });

  app.post<{ Params: { id: string }; Body: unknown }>(
    "/sessions/:id/action",
    async (req, reply) => {
      const worker = await router.workerForSession(req.params.id);
      if (!worker) return reply.code(404).send({ error: "session not found" });
      const result = await proxyJson(
        worker.address,
        "POST",
        `/sessions/${req.params.id}/action`,
        req.body,
        internalToken,
      );
      return reply.code(result.status).send(result.json);
    },
  );

  app.delete<{ Params: { id: string } }>("/sessions/:id", async (req, reply) => {
    const worker = await router.workerForSession(req.params.id);
    if (!worker) return reply.code(204).send();
    await proxyJson(worker.address, "DELETE", `/sessions/${req.params.id}`, undefined, internalToken);
    await sessions.delete(req.params.id);
    return reply.code(204).send();
  });

  return app;
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npm test -- gateway-api`
Expected: 4 passed.

- [ ] **Step 5: Commit**

```bash
git add apps/gateway/src/gateway-api.ts apps/gateway/test/gateway-api.test.ts
git commit -m "feat(gateway): add public API routing sessions/actions to pinned workers"
```

---

## Task 12: Gateway bootstrap + full end-to-end with two real workers

**Files:**
- Create: `apps/gateway/src/server.ts`
- Test: `apps/gateway/test/gateway.e2e.test.ts`

`startGateway(env)` wires config → registry (static or redis) → in-memory session map → router → server, listens, returns `{ port, stop }`. The e2e test launches **two real browser-workers** (with an internal token) via the worker's `startWorker`, points a static registry at them, and drives a real session + navigate + read + delete through the gateway.

- [ ] **Step 1: Write failing test at `apps/gateway/test/gateway.e2e.test.ts`**

```ts
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { startWorker } from "@metro/browser-worker/src/server.js";
import { StaticWorkerRegistry } from "../src/static-registry.js";
import { InMemorySessionMap } from "../src/session-map.js";
import { Router } from "../src/router.js";
import { buildGateway } from "../src/gateway-api.js";
import type { FastifyInstance } from "fastify";

const TOKEN = "e2e-secret";
const PAGE = "data:text/html,<html><body><h1>Gate</h1></body></html>";

let workers: Array<{ port: number; stop: () => Promise<void> }> = [];
let app: FastifyInstance;

beforeAll(async () => {
  workers = await Promise.all([
    startWorker({ PORT: "0", POOL_SIZE: "1", INTERNAL_TOKEN: TOKEN }),
    startWorker({ PORT: "0", POOL_SIZE: "1", INTERNAL_TOKEN: TOKEN }),
  ]);
  const addresses = workers.map((w) => `http://127.0.0.1:${w.port}`);
  const registry = new StaticWorkerRegistry(addresses);
  const sessions = new InMemorySessionMap(60_000);
  app = buildGateway({
    router: new Router(registry, sessions),
    registry,
    sessions,
    internalToken: TOKEN,
  });
}, 60_000);

afterAll(async () => {
  await app?.close();
  await Promise.all(workers.map((w) => w.stop()));
});

describe("gateway e2e (two real workers)", () => {
  it("sees both workers via healthz", async () => {
    const res = await app.inject({ method: "GET", url: "/healthz" });
    expect(res.json().workers).toBe(2);
  });

  it("creates a session, navigates, reads, and deletes through the gateway", async () => {
    const create = await app.inject({ method: "POST", url: "/sessions" });
    expect(create.statusCode).toBe(201);
    const id = create.json().id as string;

    const nav = await app.inject({
      method: "POST",
      url: `/sessions/${id}/action`,
      payload: { type: "navigate", url: PAGE },
    });
    expect(nav.statusCode).toBe(200);
    expect(nav.json().ok).toBe(true);

    const read = await app.inject({
      method: "POST",
      url: `/sessions/${id}/action`,
      payload: { type: "read", format: "text" },
    });
    expect(read.statusCode).toBe(200);
    expect(String(read.json().data)).toContain("Gate");

    const del = await app.inject({ method: "DELETE", url: `/sessions/${id}` });
    expect(del.statusCode).toBe(204);
  }, 60_000);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- gateway.e2e`
Expected: FAIL — the test imports `startGateway`? No — it uses `buildGateway`. It should fail only if a referenced module is missing. Since `server.ts` is created in Step 3, first run the e2e to confirm the wiring compiles and passes against real workers (it does not import `server.ts`). If it already passes, proceed; the server bootstrap is still required for running the gateway as a process.

Note: this test exercises real Chromium in two workers — it may take 10-30s.

- [ ] **Step 3: Create `apps/gateway/src/server.ts`**

```ts
import IORedis from "ioredis";
import type { WorkerRegistry } from "@metro/shared";
import { loadGatewayConfig } from "./config.js";
import { StaticWorkerRegistry } from "./static-registry.js";
import { RedisWorkerRegistry } from "./redis-registry.js";
import { InMemorySessionMap } from "./session-map.js";
import { Router } from "./router.js";
import { buildGateway } from "./gateway-api.js";

export interface RunningGateway {
  port: number;
  stop: () => Promise<void>;
}

export async function startGateway(
  env: Record<string, string | undefined> = process.env,
): Promise<RunningGateway> {
  const config = loadGatewayConfig(env);

  let registry: WorkerRegistry;
  let redis: IORedis | undefined;
  if (config.registryMode === "redis") {
    redis = new IORedis(config.redisUrl);
    registry = new RedisWorkerRegistry(redis);
  } else {
    registry = new StaticWorkerRegistry(config.workerAddresses);
  }

  const sessions = new InMemorySessionMap(config.sessionTtlMs);
  const router = new Router(registry, sessions);
  const app = buildGateway({ router, registry, sessions, internalToken: config.internalToken });

  await app.listen({ host: config.host, port: config.port });
  const address = app.server.address();
  const port = typeof address === "object" && address ? address.port : config.port;

  let stopped: Promise<void> | undefined;
  const stop = (): Promise<void> => {
    if (!stopped) {
      stopped = (async () => {
        await app.close();
        if (redis) await redis.quit();
      })();
    }
    return stopped;
  };

  return { port, stop };
}

const isMain =
  process.argv[1]?.endsWith("server.ts") || process.argv[1]?.endsWith("server.js");
if (isMain) {
  startGateway()
    .then((gw) => {
      let stopping = false;
      const shutdown = () => {
        if (stopping) return;
        stopping = true;
        gw.stop().then(() => process.exit(0)).catch(() => process.exit(1));
      };
      process.on("SIGTERM", shutdown);
      process.on("SIGINT", shutdown);
      // eslint-disable-next-line no-console
      console.log(`gateway listening on ${gw.port}`);
    })
    .catch((err) => {
      // eslint-disable-next-line no-console
      console.error("failed to start gateway", err);
      process.exit(1);
    });
}
```

- [ ] **Step 4: Add a `dev:gateway` script. Modify root `package.json` scripts**

Add to the `scripts` block:

```json
    "dev:gateway": "tsx watch apps/gateway/src/server.ts",
```

- [ ] **Step 5: Run the e2e and the full suite**

Run: `npm test -- gateway.e2e`
Expected: e2e passes (2 workers seen, session lifecycle works).

Run: `npm test`
Expected: ALL tests pass across shared, browser-worker, and gateway.

- [ ] **Step 6: Verify the build**

Run: `npm run build`
Expected: `tsc -b` clean, exit 0.

- [ ] **Step 7: Commit**

```bash
git add apps/gateway/src/server.ts apps/gateway/test/gateway.e2e.test.ts package.json
git commit -m "feat(gateway): add bootstrap and end-to-end routing over two real workers"
```

---

## Self-Review

- **Spec coverage (P2a scope = batches 1-3):**
  - Worker registry interface + static impl + redis impl ✓ (Tasks 1, 2, 8)
  - Worker self-registration (registrar) ✓ (Tasks 4, 5)
  - Worker internal-auth ✓ (Task 3)
  - Gateway router + session-map + proxy ✓ (Tasks 7, 9, 10)
  - Gateway public session/action/delete routes ✓ (Task 11)
  - Gateway bootstrap + real multi-worker e2e ✓ (Task 12)
  - Deferred to P2b (correctly absent here): external auth (JWT/API key), quotas,
    artifact store + `/screenshot` → URL, redis session-map, docker-compose.
- **Placeholder scan:** no TBD/TODO; every code step shows complete code; every run
  step has a command + expected result.
- **Type consistency:** `WorkerInfo`/`WorkerRegistry`/`pickFrom`/`workerKey`/
  `WORKER_KEY_PREFIX` defined in Task 1 and used unchanged in Tasks 2, 8, 9.
  `RedisLike` (registrar) and `RedisReader` (registry) are distinct minimal
  interfaces by design (write vs read). `Router`/`NoWorkerError`,
  `SessionMap`/`InMemorySessionMap`, `proxyJson`/`ProxyResult`, `buildGateway`/
  `GatewayDeps`, `startGateway`/`RunningGateway` names are consistent across tasks.
  `WorkerConfig` gains `internalToken` (Task 3) then the registry fields (Task 5) —
  additive, no rename.

## Notes for the implementer

- Run order matters: Tasks 1→2 (shared before gateway pkg), 3→4→5 (worker), then
  6-12 (gateway). Follow the task order.
- The gateway package uses global `fetch` (Node ≥20) — no HTTP client dependency.
- `@metro/browser-worker/src/server.js` is imported by the e2e test; this works
  because the worker package's `exports`/`main` resolve `src` under tsx/vitest. If
  Node ESM resolution complains under a compiled run, prefer importing from the
  package root once a proper `exports` map is added (out of scope here; tests run
  under vitest).
- redis impls are unit-tested with `ioredis-mock` — no Redis server needed; the
  suite stays fully offline.
- Do not commit `*.tsbuildinfo` (already gitignored).
