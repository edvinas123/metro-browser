# Metro Browser — P5b (Per-Tenant Isolation) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Route each tenant's browsing to its own labelled workers: workers carry an optional tenant label, principals carry an optional tenant, and the gateway router strictly matches them (shared ↔ unlabelled only) across sessions, screenshot, scrape, and CDP.

**Architecture:** `WorkerInfo.tenant` and `Principal.tenant` are added; the worker surfaces its label via `/healthz` + the redis registrar; both registries read it; `Router.pickWorker(tenant?)` filters candidates before picking; the gateway passes the principal's tenant at every routing site. Async jobs (shared queue) and network policy (the PaaS platform) are out of scope / documented.

**Tech Stack:** TypeScript (strict), Node ≥20, Vitest.

---

## File Structure

```
packages/shared/src/registry.ts   # MODIFY: WorkerInfo.tenant
packages/shared/src/types.ts      # MODIFY: WorkerConfig.workerTenant
apps/browser-worker/src/
├── config.ts                     # MODIFY: workerTenant (WORKER_TENANT)
├── worker-api.ts                 # MODIFY: /healthz reports tenant
├── registrar.ts                  # MODIFY: write tenant to the hash
└── server.ts                     # MODIFY: pass tenant to the Registrar
apps/gateway/src/
├── static-registry.ts            # MODIFY: read tenant from /healthz
├── redis-registry.ts             # MODIFY: read tenant from the hash
├── router.ts                     # MODIFY: pickWorker(tenant?) filter
├── key-store.ts                  # MODIFY: Principal.tenant + ApiKeySeed.tenant
├── auth.ts                       # MODIFY: JWT tenant claim
├── config.ts                     # MODIFY: parseApiKeys tenant segment
└── gateway-api.ts                # MODIFY: pass principal.tenant to pickWorker
apps/browser-worker/README.md, apps/gateway/README.md  # network-policy note
```

---

## Task 1: Worker tenant label (WorkerInfo, config, healthz, registrar)

**Files:**
- Modify: `packages/shared/src/registry.ts`, `packages/shared/src/types.ts`, `apps/browser-worker/src/config.ts`, `apps/browser-worker/src/worker-api.ts`, `apps/browser-worker/src/registrar.ts`
- Test: `apps/browser-worker/test/worker-api.test.ts`, `apps/browser-worker/test/registrar.test.ts` (append)

- [ ] **Step 1: Append failing tests.**

To `apps/browser-worker/test/worker-api.test.ts`:

```ts
describe("worker-api tenant", () => {
  it("reports the configured tenant on /healthz", async () => {
    const cfg = loadConfig({ POOL_SIZE: "1", WORKER_TENANT: "acme" });
    const p = new BrowserPool({ poolSize: cfg.poolSize });
    const s = new SessionManager(p, { sessionTtlMs: cfg.sessionTtlMs });
    const app2 = buildServer({ config: cfg, pool: p, sessions: s });
    try {
      const res = await app2.inject({ method: "GET", url: "/healthz" });
      expect(res.json().tenant).toBe("acme");
    } finally {
      await app2.close();
      await p.close();
    }
  });

  it("omits tenant on /healthz when unset (shared)", async () => {
    const cfg = loadConfig({ POOL_SIZE: "1" });
    const p = new BrowserPool({ poolSize: cfg.poolSize });
    const s = new SessionManager(p, { sessionTtlMs: cfg.sessionTtlMs });
    const app2 = buildServer({ config: cfg, pool: p, sessions: s });
    try {
      const res = await app2.inject({ method: "GET", url: "/healthz" });
      expect(res.json().tenant).toBeUndefined();
    } finally {
      await app2.close();
      await p.close();
    }
  });
});
```

To `apps/browser-worker/test/registrar.test.ts` (inside the existing describe):

```ts
  it("writes the tenant to the worker hash when set", async () => {
    redis = new RedisMock();
    const reg = new Registrar({
      redis,
      workerId: "wt",
      address: "http://127.0.0.1:4000",
      snapshot: () => ({ poolAvailable: 1, poolSize: 4 }),
      ttlSec: 30,
      tenant: "acme",
    });
    await reg.beat();
    const h = await redis.hgetall(workerKey("wt"));
    expect(h.tenant).toBe("acme");
  });
```

- [ ] **Step 2: Run to verify failing**

Run: `npm test -- worker-api registrar`
Expected: FAIL — `tenant` missing on healthz / registrar deps.

- [ ] **Step 3: Add `tenant` to `WorkerInfo` in `packages/shared/src/registry.ts`**

```ts
export interface WorkerInfo {
  id: string;
  address: string;
  poolAvailable: number;
  poolSize: number;
  tenant?: string;
}
```

- [ ] **Step 4: Add `workerTenant` to `WorkerConfig`** (`packages/shared/src/types.ts`, after `ssrfAllowHosts: string[];`)

```ts
  ssrfAllowHosts: string[];
  workerTenant: string;
```

And to `loadConfig` in `apps/browser-worker/src/config.ts` (after `ssrfAllowHosts: list(env, "SSRF_ALLOW_HOSTS"),`):

```ts
    workerTenant: env.WORKER_TENANT ?? "",
```

- [ ] **Step 5: Report tenant on `/healthz` in `apps/browser-worker/src/worker-api.ts`**

In the `/healthz` handler's returned object, add `tenant`:

```ts
  app.get("/healthz", async () => ({
    status: draining() ? "draining" : "ok",
    draining: draining(),
    poolAvailable: draining() ? 0 : pool.available(),
    poolSize: pool.size(),
    sessions: sessions.count(),
    tenant: config.workerTenant || undefined,
  }));
```

- [ ] **Step 6: Write tenant in the registrar** (`apps/browser-worker/src/registrar.ts`)

Add `tenant?: string;` to `RegistrarDeps`. In `beat()`, include it in the `hset` object when set:

```ts
    await this.deps.redis.hset(key, {
      address: this.deps.address,
      poolAvailable: String(poolAvailable),
      poolSize: String(poolSize),
      ts: String(Date.now()),
      ...(this.deps.tenant ? { tenant: this.deps.tenant } : {}),
    });
```

- [ ] **Step 7: Run to verify passing**

Run: `npm test -- worker-api registrar`
Expected: all pass.

- [ ] **Step 8: Run the full suite**

Run: `npm test`
Expected: all pass (WorkerInfo.tenant optional; existing registry consumers unaffected).

- [ ] **Step 9: Commit**

```bash
git add packages/shared/src/registry.ts packages/shared/src/types.ts apps/browser-worker/src/config.ts apps/browser-worker/src/worker-api.ts apps/browser-worker/src/registrar.ts apps/browser-worker/test/worker-api.test.ts apps/browser-worker/test/registrar.test.ts
git commit -m "feat(worker): add tenant label (config, healthz, registrar)"
```

---

## Task 2: Registries read the tenant

**Files:**
- Modify: `apps/gateway/src/static-registry.ts`, `apps/gateway/src/redis-registry.ts`
- Test: `apps/gateway/test/static-registry.test.ts`, `apps/gateway/test/redis-registry.test.ts` (append)

- [ ] **Step 1: Append failing tests.**

To `apps/gateway/test/static-registry.test.ts`:

```ts
  it("reads the worker tenant from /healthz", async () => {
    const a = await stubWorker({ status: "ok", poolAvailable: 2, poolSize: 4, tenant: "acme" });
    const reg = new StaticWorkerRegistry([a]);
    const list = await reg.list();
    expect(list[0].tenant).toBe("acme");
  });
```

To `apps/gateway/test/redis-registry.test.ts` (using the existing `seed` helper — extend it or seed directly):

```ts
  it("reads the worker tenant from the hash", async () => {
    redis = new RedisMock();
    await redis.hset(workerKey("wt"), {
      address: "http://a:4000", poolAvailable: "2", poolSize: "4", ts: String(Date.now()), tenant: "acme",
    });
    const reg = new RedisWorkerRegistry(redis);
    const list = await reg.list();
    expect(list.find((w) => w.id === "wt")?.tenant).toBe("acme");
  });
```

- [ ] **Step 2: Run to verify failing**

Run: `npm test -- static-registry redis-registry`
Expected: FAIL — `tenant` is undefined.

- [ ] **Step 3: Read tenant in `apps/gateway/src/static-registry.ts`**

In `probe()`, include tenant from the healthz body:

```ts
      const h = (await res.json()) as { poolAvailable?: number; poolSize?: number; tenant?: string };
      return {
        id: address,
        address,
        poolAvailable: Number(h.poolAvailable ?? 0),
        poolSize: Number(h.poolSize ?? 0),
        tenant: h.tenant || undefined,
      };
```

- [ ] **Step 4: Read tenant in `apps/gateway/src/redis-registry.ts`**

In `toInfo`, add `tenant`:

```ts
    return {
      id,
      address: h.address,
      poolAvailable: Number(h.poolAvailable ?? 0),
      poolSize: Number(h.poolSize ?? 0),
      tenant: h.tenant || undefined,
    };
```

- [ ] **Step 5: Run to verify passing**

Run: `npm test -- static-registry redis-registry`
Expected: all pass.

- [ ] **Step 6: Commit**

```bash
git add apps/gateway/src/static-registry.ts apps/gateway/src/redis-registry.ts apps/gateway/test/static-registry.test.ts apps/gateway/test/redis-registry.test.ts
git commit -m "feat(gateway): registries read the worker tenant label"
```

---

## Task 3: Router tenant filter

**Files:**
- Modify: `apps/gateway/src/router.ts`
- Test: `apps/gateway/test/router.test.ts` (append)

- [ ] **Step 1: Append failing tests** (the file has `fakeRegistry(workers)` and `W(id, poolAvailable)` helpers; extend `W` usage with a tenant by building `WorkerInfo` objects directly)

```ts
describe("Router tenant filtering", () => {
  const T = (id: string, tenant: string | undefined, poolAvailable = 4): import("@metro/shared").WorkerInfo => ({
    id, address: `http://${id}`, poolAvailable, poolSize: 4, tenant,
  });

  it("routes a tenant request only to that tenant's workers", async () => {
    const reg = fakeRegistry([T("shared", undefined), T("acme", "acme")]);
    const r = new Router(reg, new InMemorySessionMap(1000));
    expect((await r.pickWorker("acme")).id).toBe("acme");
  });

  it("routes a shared request only to unlabelled workers", async () => {
    const reg = fakeRegistry([T("shared", undefined), T("acme", "acme")]);
    const r = new Router(reg, new InMemorySessionMap(1000));
    expect((await r.pickWorker()).id).toBe("shared");
  });

  it("throws NoWorkersError when the tenant has no workers", async () => {
    const reg = fakeRegistry([T("shared", undefined)]);
    const r = new Router(reg, new InMemorySessionMap(1000));
    await expect(r.pickWorker("acme")).rejects.toBeInstanceOf(NoWorkersError);
  });

  it("throws NoCapacityError when the tenant's workers are all full", async () => {
    const reg = fakeRegistry([T("acme", "acme", 0)]);
    const r = new Router(reg, new InMemorySessionMap(1000));
    await expect(r.pickWorker("acme")).rejects.toBeInstanceOf(NoCapacityError);
  });
});
```

(Ensure `NoWorkersError` and `NoCapacityError` are imported in the test file — they are from the P3c tests already; if not, add them to the `../src/router.js` import.)

- [ ] **Step 2: Run to verify failing**

Run: `npm test -- router`
Expected: FAIL — `pickWorker` ignores the tenant argument (routes across tenants).

- [ ] **Step 3: Modify `pickWorker` in `apps/gateway/src/router.ts`**

```ts
  async pickWorker(tenant?: string): Promise<WorkerInfo> {
    const workers = await this.registry.list();
    if (workers.length === 0) throw new NoWorkersError();
    const want = tenant || undefined;
    const matched = workers.filter((w) => (w.tenant || undefined) === want);
    if (matched.length === 0) throw new NoWorkersError();
    const worker = pickFrom(matched);
    if (!worker) throw new NoCapacityError();
    return worker;
  }
```

- [ ] **Step 4: Run to verify passing**

Run: `npm test -- router`
Expected: all pass (existing no-arg `pickWorker()` tests still pass — `want` is undefined, matching unlabelled workers, which the existing fixtures are).

- [ ] **Step 5: Run the full suite**

Run: `npm test`
Expected: all pass (existing gateway tests use unlabelled stub workers and call `pickWorker()` with no tenant).

- [ ] **Step 6: Commit**

```bash
git add apps/gateway/src/router.ts apps/gateway/test/router.test.ts
git commit -m "feat(gateway): filter pickWorker by tenant"
```

---

## Task 4: Principal tenant (auth + config)

**Files:**
- Modify: `apps/gateway/src/key-store.ts`, `apps/gateway/src/auth.ts`, `apps/gateway/src/config.ts`
- Test: `apps/gateway/test/key-store.test.ts`, `apps/gateway/test/auth.test.ts`, `apps/gateway/test/config.test.ts` (append)

- [ ] **Step 1: Append failing tests.**

To `apps/gateway/test/key-store.test.ts`:

```ts
  it("carries the seed tenant", async () => {
    const store = new InMemoryKeyStore([
      { key: "mb_t", principal: "team", maxConcurrent: 1, rps: 1, capabilities: [], tenant: "acme" },
    ]);
    expect((await store.lookup(hashKey("mb_t")))?.tenant).toBe("acme");
  });
```

To `apps/gateway/test/auth.test.ts`:

```ts
  it("reads the tenant claim from a JWT", async () => {
    const v = new JwtVerifier(SECRET, { maxConcurrent: 3, rps: 5 });
    const token = await new SignJWT({ tenant: "acme" })
      .setProtectedHeader({ alg: "HS256" })
      .setSubject("user-t")
      .setExpirationTime("1h")
      .sign(secretBytes);
    expect((await v.authenticate(`Bearer ${token}`))?.tenant).toBe("acme");
  });
```

To `apps/gateway/test/config.test.ts`:

```ts
  it("parses the tenant segment on an API_KEYS entry", () => {
    const c = loadGatewayConfig({ API_KEYS: "team:mb_k:5:10:cdp:acme" });
    expect(c.apiKeys[0].tenant).toBe("acme");
    expect(c.apiKeys[0].capabilities).toEqual(["cdp"]);
  });

  it("leaves tenant undefined when the segment is absent", () => {
    const c = loadGatewayConfig({ API_KEYS: "team:mb_k:5:10" });
    expect(c.apiKeys[0].tenant).toBeUndefined();
  });
```

- [ ] **Step 2: Run to verify failing**

Run: `npm test -- gateway/test/key-store gateway/test/auth gateway/test/config`
Expected: FAIL — `tenant` missing.

- [ ] **Step 3: Add `tenant` to `Principal` + `ApiKeySeed` in `apps/gateway/src/key-store.ts`**

```ts
export interface Principal {
  id: string;
  maxConcurrent: number;
  rps: number;
  capabilities: string[];
  tenant?: string;
}

export interface ApiKeySeed {
  key: string;
  principal: string;
  maxConcurrent: number;
  rps: number;
  capabilities?: string[];
  tenant?: string;
}
```

In `InMemoryKeyStore`'s constructor, set `tenant: s.tenant` on the stored principal:

```ts
      this.byHash.set(hashKey(s.key), {
        id: s.principal,
        maxConcurrent: s.maxConcurrent,
        rps: s.rps,
        capabilities: s.capabilities ?? [],
        tenant: s.tenant,
      });
```

- [ ] **Step 4: Read the tenant claim in `apps/gateway/src/auth.ts`**

In `JwtVerifier.authenticate`, after computing `caps`, include `tenant`:

```ts
      return {
        id: payload.sub,
        maxConcurrent: this.limits.maxConcurrent,
        rps: this.limits.rps,
        capabilities: caps,
        tenant: typeof payload.tenant === "string" ? payload.tenant : undefined,
      };
```

- [ ] **Step 5: Parse the tenant segment in `apps/gateway/src/config.ts`**

Add `tenant?: string` to the `apiKeys` element type in `GatewayConfig`:

```ts
  apiKeys: Array<{ principal: string; key: string; maxConcurrent: number; rps: number; capabilities: string[]; tenant?: string }>;
```

In `parseApiKeys`, capture the 6th segment:

```ts
    .map((entry) => {
      const [principal, key, maxConcurrent, rps, caps, tenant] = entry.split(":").map((x) => x.trim());
      const mc = Number(maxConcurrent);
      const r = Number(rps);
      if (!principal || !key || !Number.isFinite(mc) || !Number.isFinite(r) || mc < 1 || r < 1) {
        throw new Error(`Invalid API_KEYS entry: ${entry}`);
      }
      const capabilities = caps ? caps.split("|").map((c) => c.trim()).filter((c) => c.length > 0) : [];
      return { principal, key, maxConcurrent: mc, rps: r, capabilities, tenant: tenant || undefined };
    });
```

- [ ] **Step 6: Run to verify passing**

Run: `npm test -- gateway/test/key-store gateway/test/auth gateway/test/config`
Expected: all pass.

- [ ] **Step 7: Run the full suite**

Run: `npm test`
Expected: all pass (`tenant` optional; `toEqual` ignores undefined-valued keys, so existing principal-shape assertions still hold).

- [ ] **Step 8: Commit**

```bash
git add apps/gateway/src/key-store.ts apps/gateway/src/auth.ts apps/gateway/src/config.ts apps/gateway/test/key-store.test.ts apps/gateway/test/auth.test.ts apps/gateway/test/config.test.ts
git commit -m "feat(gateway): carry principal tenant (JWT claim + api-key seed)"
```

---

## Task 5: Gateway routes by tenant + worker wiring + docs

**Files:**
- Modify: `apps/gateway/src/gateway-api.ts`, `apps/browser-worker/src/server.ts`, `apps/browser-worker/README.md`, `apps/gateway/README.md`
- Test: `apps/gateway/test/gateway-tenant.test.ts`

- [ ] **Step 1: Write failing test at `apps/gateway/test/gateway-tenant.test.ts`**

```ts
import { describe, it, expect, afterEach } from "vitest";
import { createServer, type Server } from "node:http";
import type { FastifyInstance } from "fastify";
import type { WorkerInfo, WorkerRegistry } from "@metro/shared";
import { buildGateway } from "../src/gateway-api.js";
import { Router } from "../src/router.js";
import { InMemorySessionMap } from "../src/session-map.js";
import { InMemoryKeyStore } from "../src/key-store.js";
import { ApiKeyAuthenticator, CompositeAuthenticator, JwtVerifier } from "../src/auth.js";

const servers: Server[] = [];
let app: FastifyInstance | undefined;
afterEach(async () => { await app?.close(); app = undefined; while (servers.length) servers.pop()?.close(); });

// A stub worker that reports which tenant served the session via the returned id.
function stubWorker(tag: string): Promise<string> {
  return new Promise((resolve) => {
    const srv = createServer((req, res) => {
      if (req.method === "POST" && req.url === "/sessions") {
        res.writeHead(201, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: `sess-${tag}` }));
      } else { res.writeHead(404); res.end(); }
    });
    servers.push(srv);
    srv.listen(0, "127.0.0.1", () => {
      const a = srv.address();
      resolve(`http://127.0.0.1:${typeof a === "object" && a ? a.port : 0}`);
    });
  });
}

function registryOf(workers: WorkerInfo[]): WorkerRegistry {
  return { list: async () => workers, get: async (id) => workers.find((w) => w.id === id), pick: async () => workers[0] };
}

async function gw(workers: WorkerInfo[]): Promise<FastifyInstance> {
  const registry = registryOf(workers);
  const sessions = new InMemorySessionMap(60_000);
  const store = new InMemoryKeyStore([
    { key: "mb_acme", principal: "acme", maxConcurrent: 5, rps: 100, capabilities: [], tenant: "acme" },
    { key: "mb_shared", principal: "sh", maxConcurrent: 5, rps: 100, capabilities: [] },
  ]);
  const authenticator = new CompositeAuthenticator(new JwtVerifier("s", { maxConcurrent: 5, rps: 100 }), new ApiKeyAuthenticator(store));
  return buildGateway({ router: new Router(registry, sessions), registry, sessions, internalToken: "tok", authenticator });
}

describe("gateway tenant routing", () => {
  it("routes a tenant principal to its tenant worker", async () => {
    const acme = await stubWorker("acme");
    const shared = await stubWorker("shared");
    app = await gw([
      { id: "acme", address: acme, poolAvailable: 4, poolSize: 4, tenant: "acme" },
      { id: "shared", address: shared, poolAvailable: 4, poolSize: 4 },
    ]);
    const res = await app.inject({ method: "POST", url: "/sessions", headers: { authorization: "Bearer mb_acme" } });
    expect(res.statusCode).toBe(201);
    expect(res.json().id).toBe("sess-acme");
  });

  it("routes a shared principal to the shared worker", async () => {
    const acme = await stubWorker("acme");
    const shared = await stubWorker("shared");
    app = await gw([
      { id: "acme", address: acme, poolAvailable: 4, poolSize: 4, tenant: "acme" },
      { id: "shared", address: shared, poolAvailable: 4, poolSize: 4 },
    ]);
    const res = await app.inject({ method: "POST", url: "/sessions", headers: { authorization: "Bearer mb_shared" } });
    expect(res.statusCode).toBe(201);
    expect(res.json().id).toBe("sess-shared");
  });

  it("returns 503 when a tenant principal has no tenant worker", async () => {
    const shared = await stubWorker("shared");
    app = await gw([{ id: "shared", address: shared, poolAvailable: 4, poolSize: 4 }]);
    const res = await app.inject({ method: "POST", url: "/sessions", headers: { authorization: "Bearer mb_acme" } });
    expect(res.statusCode).toBe(503);
  });
});
```

- [ ] **Step 2: Run to verify failing**

Run: `npm test -- gateway-tenant`
Expected: FAIL — the gateway ignores the principal tenant, so the acme principal may be routed to the shared worker (or `registryOf.pick` returns the first).

- [ ] **Step 3: Pass the principal tenant at every routing site in `apps/gateway/src/gateway-api.ts`**

Change each `await router.pickWorker()` to `await router.pickWorker(principalOf(req)?.tenant)`. There are routing calls in:
- `POST /sessions`
- `POST /screenshot`
- `POST /scrape`
- `GET /cdp` (the websocket handler)

For example, in `POST /sessions`:

```ts
    try {
      worker = await router.pickWorker(principalOf(req)?.tenant);
    } catch (err) {
      ...
    }
```

Apply the identical change (`pickWorker(principalOf(req)?.tenant)`) in `/screenshot`, `/scrape`, and the `/cdp` handler. (`principalOf` is already defined in `buildGateway` and returns the request's principal or undefined.)

- [ ] **Step 4: Run to verify passing**

Run: `npm test -- gateway-tenant`
Expected: 3 passed.

- [ ] **Step 5: Run existing gateway suites + full suite**

Run: `npm test -- gateway-api gateway-api-auth gateway-api-saturation gateway-api-jobs gateway-api-scrape gateway-cdp`
Expected: all pass (existing tests have no authenticator or use unlabelled workers → tenant is undefined → routes to unlabelled workers as before).

Run: `npm test`
Expected: all pass.

- [ ] **Step 6: Pass the worker tenant to the Registrar in `apps/browser-worker/src/server.ts`**

In the `new Registrar({ ... })` construction, add:

```ts
      tenant: config.workerTenant || undefined,
```

- [ ] **Step 7: Add the network-policy note to both READMEs**

Append to `apps/browser-worker/README.md`:

```markdown
## Network policy

Workers must not be publicly reachable. Deploy them on the internal network with
no public ingress; the gateway is the only client, and every non-`/healthz` route
requires the shared `INTERNAL_TOKEN`. Enforce reachability with a the target PaaS
NetworkPolicy (gateway → worker only). Per-tenant isolation additionally routes a
tenant's traffic only to workers started with a matching `WORKER_TENANT`.
```

Append to `apps/gateway/README.md`:

```markdown
## Tenant isolation & network policy

Set `WORKER_TENANT` on a worker to dedicate it to a tenant; a principal whose
`tenant` (JWT `tenant` claim, or the 6th `API_KEYS` segment
`principal:key:maxConcurrent:rps:caps:tenant`) matches is routed only to those
workers, and shared principals only to unlabelled workers. Workers should be
reachable only from the gateway (the PaaS platform NetworkPolicy); the internal token is the
app-layer backstop.
```

- [ ] **Step 8: Run the full suite + build**

Run: `npm test`
Expected: all pass.

Run: `npm run build`
Expected: clean, exit 0.

- [ ] **Step 9: Commit**

```bash
git add apps/gateway/src/gateway-api.ts apps/browser-worker/src/server.ts apps/gateway/test/gateway-tenant.test.ts apps/browser-worker/README.md apps/gateway/README.md
git commit -m "feat(gateway): route by principal tenant; wire worker tenant; document network policy"
```

---

## Self-Review

- **Spec coverage:** `WorkerInfo.tenant` + worker label (config/healthz/registrar) ✓ (Task 1); registries read it ✓ (Task 2); router filter ✓ (Task 3); `Principal.tenant` (JWT + api-key seed) ✓ (Task 4); gateway routes by tenant at all sites + worker→registrar wiring + network-policy docs ✓ (Task 5). Strict two-way isolation, shared default, 503 for a tenant with no workers — covered. Async jobs + network-policy code are out of scope per the spec.
- **Placeholder scan:** none; complete code each code step; command + expected each run step.
- **Type consistency:** `WorkerInfo.tenant` (Task 1) read by registries (Task 2) and filtered by `Router.pickWorker(tenant?)` (Task 3). `Principal.tenant`/`ApiKeySeed.tenant` (Task 4) supplied to `pickWorker` by the gateway (Task 5). `WorkerConfig.workerTenant` (Task 1) → `/healthz` + registrar (Tasks 1, 5). `RegistrarDeps.tenant` (Task 1) supplied by `server.ts` (Task 5).
- **Backward compatibility:** `tenant` is optional everywhere; `pickWorker()` with no arg matches unlabelled workers (all existing fixtures), so existing router/gateway tests pass unchanged; `toEqual` ignores undefined tenant on principal-shape assertions.

## Notes for the implementer

- Tasks in order: 1 (worker label) → 2 (registries) → 3 (router) → 4 (principal) → 5 (gateway + docs).
- Strict isolation is intentional: a tenant with no provisioned worker gets 503, never a shared worker.
- Async job tenant-isolation is out of scope (shared queue) — do not attempt per-tenant queues here.
- Do not commit `*.tsbuildinfo` (already gitignored).
