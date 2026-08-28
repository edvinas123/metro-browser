# Metro Browser — P2b (Auth + Quotas + Artifacts) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Secure the gateway's external edge (JWT + API-key auth), enforce per-principal quotas (concurrent sessions + RPS → 429), persist screenshots to an artifact store and return URLs instead of base64, and wire it all into the gateway bootstrap plus a dev docker-compose.

**Architecture:** Additive to P2a. `buildGateway` gains OPTIONAL `authenticator`, `quotas`, and `artifactStore` deps — when present they enforce auth/quotas and enable `/screenshot`→URL; when absent, P2a behavior (and its tests) are unchanged. Auth is a composite of a JWT verifier (`jose`, HS256) and an in-memory API-key store. Quotas and the artifact store are interfaces with in-memory/local impls (offline-testable); the S3 artifact impl is a deliberate follow-up (object store not yet chosen).

**Tech Stack:** TypeScript (strict), Node ≥20, Fastify, jose (JWT), Vitest, npm workspaces. No new AWS deps in this plan.

---

## File Structure

```
apps/gateway/src/
├── auth.ts               # NEW: Principal, Authenticator, JwtVerifier, ApiKeyAuthenticator, CompositeAuthenticator
├── key-store.ts          # NEW: KeyStore interface + InMemoryKeyStore + hashKey
├── quotas.ts             # NEW: Quotas interface + InMemoryQuotas
├── artifact-store.ts     # NEW: ArtifactStore interface + LocalArtifactStore
├── gateway-api.ts        # MODIFY: optional auth/quota preHandler; /screenshot; GET /artifacts/:id
├── config.ts             # MODIFY: jwtSecret, apiKeys, quota defaults, publicBaseUrl
└── server.ts             # MODIFY: build authenticator/quotas/store and pass to buildGateway
docker-compose.yml        # NEW (repo root, dev only)
```

---

## Task 1: Key store + hashing

**Files:**
- Create: `apps/gateway/src/key-store.ts`
- Test: `apps/gateway/test/key-store.test.ts`

Defines `Principal`, a `KeyStore` interface, `hashKey` (sha256 hex), and `InMemoryKeyStore` seeded from `{ key, principal }` records (keys stored hashed).

- [ ] **Step 1: Write failing test at `apps/gateway/test/key-store.test.ts`**

```ts
import { describe, it, expect } from "vitest";
import { InMemoryKeyStore, hashKey } from "../src/key-store.js";

describe("hashKey", () => {
  it("is deterministic and hides the raw key", () => {
    const h = hashKey("mb_secret");
    expect(h).toBe(hashKey("mb_secret"));
    expect(h).not.toContain("mb_secret");
    expect(h).toHaveLength(64); // sha256 hex
  });
});

describe("InMemoryKeyStore", () => {
  it("looks up a principal by raw key", async () => {
    const store = new InMemoryKeyStore([
      { key: "mb_a", principal: "team-a", maxConcurrent: 5, rps: 10 },
    ]);
    const p = await store.lookup(hashKey("mb_a"));
    expect(p).toEqual({ id: "team-a", maxConcurrent: 5, rps: 10 });
  });

  it("returns undefined for an unknown key", async () => {
    const store = new InMemoryKeyStore([]);
    expect(await store.lookup(hashKey("nope"))).toBeUndefined();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- key-store`
Expected: FAIL — cannot find `InMemoryKeyStore`.

- [ ] **Step 3: Create `apps/gateway/src/key-store.ts`**

```ts
import { createHash } from "node:crypto";

export interface Principal {
  id: string;
  maxConcurrent: number;
  rps: number;
}

export interface KeyStore {
  lookup(hashedKey: string): Promise<Principal | undefined>;
}

export interface ApiKeySeed {
  key: string;
  principal: string;
  maxConcurrent: number;
  rps: number;
}

export function hashKey(raw: string): string {
  return createHash("sha256").update(raw).digest("hex");
}

export class InMemoryKeyStore implements KeyStore {
  private byHash = new Map<string, Principal>();

  constructor(seeds: ApiKeySeed[]) {
    for (const s of seeds) {
      this.byHash.set(hashKey(s.key), {
        id: s.principal,
        maxConcurrent: s.maxConcurrent,
        rps: s.rps,
      });
    }
  }

  async lookup(hashedKey: string): Promise<Principal | undefined> {
    return this.byHash.get(hashedKey);
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npm test -- key-store`
Expected: 3 passed.

- [ ] **Step 5: Commit**

```bash
git add apps/gateway/src/key-store.ts apps/gateway/test/key-store.test.ts
git commit -m "feat(gateway): add Principal, KeyStore, and in-memory key store"
```

---

## Task 2: Authenticator (JWT + API key)

**Files:**
- Create: `apps/gateway/src/auth.ts`
- Modify: `apps/gateway/package.json` (add `jose`)
- Test: `apps/gateway/test/auth.test.ts`

`Authenticator.authenticate(header)` returns a `Principal` or `undefined`. `JwtVerifier` (jose HS256) maps a valid token's `sub` to a principal using default limits. `ApiKeyAuthenticator` hashes the bearer and looks it up. `CompositeAuthenticator` tries JWT when the bearer has three dot-separated segments, else the API key.

- [ ] **Step 1: Add `jose` to `apps/gateway/package.json`**

Add `"jose": "^5.6.0"` to `dependencies`, then run `npm install` (expected: installs jose, no errors).

- [ ] **Step 2: Write failing test at `apps/gateway/test/auth.test.ts`**

```ts
import { describe, it, expect, beforeAll } from "vitest";
import { SignJWT } from "jose";
import {
  JwtVerifier,
  ApiKeyAuthenticator,
  CompositeAuthenticator,
} from "../src/auth.js";
import { InMemoryKeyStore } from "../src/key-store.js";

const SECRET = "test-secret";
const secretBytes = new TextEncoder().encode(SECRET);

async function makeJwt(sub: string, expDelta = "1h"): Promise<string> {
  return new SignJWT({})
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(sub)
    .setExpirationTime(expDelta)
    .sign(secretBytes);
}

describe("JwtVerifier", () => {
  it("accepts a valid token and maps sub to principal", async () => {
    const v = new JwtVerifier(SECRET, { maxConcurrent: 3, rps: 5 });
    const token = await makeJwt("user-1");
    const p = await v.authenticate(`Bearer ${token}`);
    expect(p).toEqual({ id: "user-1", maxConcurrent: 3, rps: 5 });
  });

  it("rejects a token signed with the wrong secret", async () => {
    const v = new JwtVerifier("other-secret", { maxConcurrent: 3, rps: 5 });
    const token = await makeJwt("user-1");
    expect(await v.authenticate(`Bearer ${token}`)).toBeUndefined();
  });

  it("returns undefined without a bearer header", async () => {
    const v = new JwtVerifier(SECRET, { maxConcurrent: 3, rps: 5 });
    expect(await v.authenticate(undefined)).toBeUndefined();
  });
});

describe("ApiKeyAuthenticator", () => {
  it("resolves a known key", async () => {
    const store = new InMemoryKeyStore([
      { key: "mb_a", principal: "team-a", maxConcurrent: 2, rps: 4 },
    ]);
    const a = new ApiKeyAuthenticator(store);
    const p = await a.authenticate("Bearer mb_a");
    expect(p?.id).toBe("team-a");
  });

  it("rejects an unknown key", async () => {
    const a = new ApiKeyAuthenticator(new InMemoryKeyStore([]));
    expect(await a.authenticate("Bearer nope")).toBeUndefined();
  });
});

describe("CompositeAuthenticator", () => {
  let composite: CompositeAuthenticator;
  beforeAll(() => {
    const jwt = new JwtVerifier(SECRET, { maxConcurrent: 3, rps: 5 });
    const store = new InMemoryKeyStore([
      { key: "mb_a", principal: "team-a", maxConcurrent: 2, rps: 4 },
    ]);
    composite = new CompositeAuthenticator(jwt, new ApiKeyAuthenticator(store));
  });

  it("routes a JWT to the verifier", async () => {
    const token = await makeJwt("user-1");
    expect((await composite.authenticate(`Bearer ${token}`))?.id).toBe("user-1");
  });

  it("routes a non-JWT bearer to the api-key authenticator", async () => {
    expect((await composite.authenticate("Bearer mb_a"))?.id).toBe("team-a");
  });

  it("returns undefined when neither matches", async () => {
    expect(await composite.authenticate("Bearer mb_unknown")).toBeUndefined();
  });
});
```

- [ ] **Step 3: Run test to verify it fails**

Run: `npm test -- auth`
Expected: FAIL — cannot find `JwtVerifier`.

- [ ] **Step 4: Create `apps/gateway/src/auth.ts`**

```ts
import { jwtVerify } from "jose";
import type { KeyStore, Principal } from "./key-store.js";
import { hashKey } from "./key-store.js";

export interface Authenticator {
  authenticate(authHeader: string | undefined): Promise<Principal | undefined>;
}

export interface DefaultLimits {
  maxConcurrent: number;
  rps: number;
}

function bearer(header: string | undefined): string | undefined {
  if (!header) return undefined;
  const [scheme, value] = header.split(" ");
  if (scheme?.toLowerCase() !== "bearer" || !value) return undefined;
  return value;
}

function looksLikeJwt(token: string): boolean {
  return token.split(".").length === 3;
}

export class JwtVerifier implements Authenticator {
  private readonly secret: Uint8Array;
  constructor(secret: string, private limits: DefaultLimits) {
    this.secret = new TextEncoder().encode(secret);
  }

  async authenticate(header: string | undefined): Promise<Principal | undefined> {
    const token = bearer(header);
    if (!token || !looksLikeJwt(token)) return undefined;
    try {
      const { payload } = await jwtVerify(token, this.secret);
      if (!payload.sub) return undefined;
      return { id: payload.sub, maxConcurrent: this.limits.maxConcurrent, rps: this.limits.rps };
    } catch {
      return undefined;
    }
  }
}

export class ApiKeyAuthenticator implements Authenticator {
  constructor(private store: KeyStore) {}

  async authenticate(header: string | undefined): Promise<Principal | undefined> {
    const token = bearer(header);
    if (!token) return undefined;
    return this.store.lookup(hashKey(token));
  }
}

export class CompositeAuthenticator implements Authenticator {
  constructor(private jwt: JwtVerifier, private apiKey: ApiKeyAuthenticator) {}

  async authenticate(header: string | undefined): Promise<Principal | undefined> {
    const token = bearer(header);
    if (!token) return undefined;
    return looksLikeJwt(token)
      ? this.jwt.authenticate(header)
      : this.apiKey.authenticate(header);
  }
}
```

- [ ] **Step 5: Run test to verify it passes**

Run: `npm test -- auth`
Expected: 8 passed.

- [ ] **Step 6: Commit**

```bash
git add apps/gateway/src/auth.ts apps/gateway/test/auth.test.ts apps/gateway/package.json package-lock.json
git commit -m "feat(gateway): add JWT + API-key authenticators"
```

---

## Task 3: Quotas

**Files:**
- Create: `apps/gateway/src/quotas.ts`
- Test: `apps/gateway/test/quotas.test.ts`

`Quotas` tracks per-principal concurrent sessions and a fixed-window RPS counter. `tryAcquireSession` increments concurrent only if under `maxConcurrent`; `releaseSession` decrements (never below 0); `tryConsumeRps` increments the current 1-second window only if under `rps`. In-memory impl with an injected clock.

- [ ] **Step 1: Write failing test at `apps/gateway/test/quotas.test.ts`**

```ts
import { describe, it, expect } from "vitest";
import { InMemoryQuotas } from "../src/quotas.js";

describe("InMemoryQuotas", () => {
  it("enforces the concurrent-session cap", async () => {
    const q = new InMemoryQuotas(() => 0);
    expect(await q.tryAcquireSession("p", 2)).toBe(true);
    expect(await q.tryAcquireSession("p", 2)).toBe(true);
    expect(await q.tryAcquireSession("p", 2)).toBe(false); // at cap
    await q.releaseSession("p");
    expect(await q.tryAcquireSession("p", 2)).toBe(true); // freed one
  });

  it("does not decrement below zero", async () => {
    const q = new InMemoryQuotas(() => 0);
    await q.releaseSession("p");
    expect(await q.tryAcquireSession("p", 1)).toBe(true);
  });

  it("enforces rps within a window and resets next second", async () => {
    let t = 0;
    const q = new InMemoryQuotas(() => t);
    expect(await q.tryConsumeRps("p", 2)).toBe(true);
    expect(await q.tryConsumeRps("p", 2)).toBe(true);
    expect(await q.tryConsumeRps("p", 2)).toBe(false); // window full
    t = 1000; // next second
    expect(await q.tryConsumeRps("p", 2)).toBe(true);
  });

  it("isolates counters per principal", async () => {
    const q = new InMemoryQuotas(() => 0);
    expect(await q.tryAcquireSession("a", 1)).toBe(true);
    expect(await q.tryAcquireSession("b", 1)).toBe(true);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- quotas`
Expected: FAIL — cannot find `InMemoryQuotas`.

- [ ] **Step 3: Create `apps/gateway/src/quotas.ts`**

```ts
export interface Quotas {
  tryAcquireSession(principalId: string, maxConcurrent: number): Promise<boolean>;
  releaseSession(principalId: string): Promise<void>;
  tryConsumeRps(principalId: string, rps: number): Promise<boolean>;
}

interface RpsWindow {
  windowSec: number;
  count: number;
}

export class InMemoryQuotas implements Quotas {
  private concurrent = new Map<string, number>();
  private windows = new Map<string, RpsWindow>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  async tryAcquireSession(principalId: string, maxConcurrent: number): Promise<boolean> {
    const current = this.concurrent.get(principalId) ?? 0;
    if (current >= maxConcurrent) return false;
    this.concurrent.set(principalId, current + 1);
    return true;
  }

  async releaseSession(principalId: string): Promise<void> {
    const current = this.concurrent.get(principalId) ?? 0;
    this.concurrent.set(principalId, Math.max(0, current - 1));
  }

  async tryConsumeRps(principalId: string, rps: number): Promise<boolean> {
    const windowSec = Math.floor(this.now() / 1000);
    const w = this.windows.get(principalId);
    if (!w || w.windowSec !== windowSec) {
      this.windows.set(principalId, { windowSec, count: 1 });
      return true;
    }
    if (w.count >= rps) return false;
    w.count += 1;
    return true;
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npm test -- quotas`
Expected: 4 passed.

- [ ] **Step 5: Commit**

```bash
git add apps/gateway/src/quotas.ts apps/gateway/test/quotas.test.ts
git commit -m "feat(gateway): add per-principal quotas (concurrent + rps)"
```

---

## Task 4: Artifact store

**Files:**
- Create: `apps/gateway/src/artifact-store.ts`
- Test: `apps/gateway/test/artifact-store.test.ts`

`ArtifactStore.put(bytes, contentType)` returns `{ id, url }`. `LocalArtifactStore` keeps bytes in memory and builds a URL as `${baseUrl}/artifacts/${id}`; it also implements `get(id)` so the gateway can serve them.

- [ ] **Step 1: Write failing test at `apps/gateway/test/artifact-store.test.ts`**

```ts
import { describe, it, expect } from "vitest";
import { LocalArtifactStore } from "../src/artifact-store.js";

describe("LocalArtifactStore", () => {
  it("stores bytes and returns an id + url under the base", async () => {
    const store = new LocalArtifactStore("http://gw.local");
    const { id, url } = await store.put(Buffer.from("hello"), "text/plain");
    expect(id).toMatch(/.+/);
    expect(url).toBe(`http://gw.local/artifacts/${id}`);
  });

  it("serves stored bytes via get", async () => {
    const store = new LocalArtifactStore("http://gw.local");
    const { id } = await store.put(Buffer.from([1, 2, 3]), "image/png");
    const got = await store.get(id);
    expect(got?.contentType).toBe("image/png");
    expect(Array.from(got!.bytes)).toEqual([1, 2, 3]);
  });

  it("returns undefined for an unknown id", async () => {
    const store = new LocalArtifactStore("http://gw.local");
    expect(await store.get("missing")).toBeUndefined();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- artifact-store`
Expected: FAIL — cannot find `LocalArtifactStore`.

- [ ] **Step 3: Create `apps/gateway/src/artifact-store.ts`**

```ts
import { randomUUID } from "node:crypto";

export interface PutResult {
  id: string;
  url: string;
}

export interface StoredArtifact {
  bytes: Buffer;
  contentType: string;
}

export interface ArtifactStore {
  put(bytes: Buffer, contentType: string): Promise<PutResult>;
  // Optional: present when the gateway itself serves the bytes (local store).
  get?(id: string): Promise<StoredArtifact | undefined>;
}

export class LocalArtifactStore implements ArtifactStore {
  private items = new Map<string, StoredArtifact>();

  constructor(private baseUrl: string) {}

  async put(bytes: Buffer, contentType: string): Promise<PutResult> {
    const id = randomUUID();
    this.items.set(id, { bytes, contentType });
    return { id, url: `${this.baseUrl}/artifacts/${id}` };
  }

  async get(id: string): Promise<StoredArtifact | undefined> {
    return this.items.get(id);
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npm test -- artifact-store`
Expected: 3 passed.

- [ ] **Step 5: Commit**

```bash
git add apps/gateway/src/artifact-store.ts apps/gateway/test/artifact-store.test.ts
git commit -m "feat(gateway): add ArtifactStore interface and local impl"
```

---

## Task 5: Wire auth + quotas into the gateway API

**Files:**
- Modify: `apps/gateway/src/gateway-api.ts`
- Test: `apps/gateway/test/gateway-api-auth.test.ts`

`GatewayDeps` gains OPTIONAL `authenticator?`, `quotas?`, `quotaLimitsFallback` is derived from the principal. When `authenticator` is set: every route except `/healthz` and `/artifacts/:id` requires a valid principal (else 401); `POST /sessions` and `/screenshot` and `/sessions/:id/action` consume RPS (429 if exceeded); `POST /sessions` also acquires a concurrent slot (429 if at cap), released on `DELETE`. When `authenticator` is absent, behavior is exactly P2a (existing tests stay green).

- [ ] **Step 1: Write failing test at `apps/gateway/test/gateway-api-auth.test.ts`**

```ts
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createServer, type Server } from "node:http";
import type { FastifyInstance } from "fastify";
import type { WorkerInfo, WorkerRegistry } from "@metro/shared";
import { buildGateway } from "../src/gateway-api.js";
import { Router } from "../src/router.js";
import { InMemorySessionMap } from "../src/session-map.js";
import { InMemoryQuotas } from "../src/quotas.js";
import { ApiKeyAuthenticator, CompositeAuthenticator, JwtVerifier } from "../src/auth.js";
import { InMemoryKeyStore } from "../src/key-store.js";

let worker: Server;
let workerBase = "";
let app: FastifyInstance;

function startStubWorker(): Promise<string> {
  return new Promise((resolve) => {
    worker = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        if (req.method === "POST" && req.url === "/sessions") {
          res.writeHead(201, { "content-type": "application/json" });
          res.end(JSON.stringify({ id: "sess-1" }));
        } else if (req.method === "DELETE" && req.url === "/sessions/sess-1") {
          res.writeHead(204); res.end();
        } else {
          res.writeHead(404); res.end(JSON.stringify({ error: "nf" }));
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

const KEY = "mb_team";

beforeEach(async () => {
  await startStubWorker();
  const registry = registryOf([{ id: "w1", address: workerBase, poolAvailable: 4, poolSize: 4 }]);
  const sessions = new InMemorySessionMap(60_000);
  const store = new InMemoryKeyStore([{ key: KEY, principal: "team", maxConcurrent: 1, rps: 100 }]);
  const authenticator = new CompositeAuthenticator(
    new JwtVerifier("s", { maxConcurrent: 1, rps: 100 }),
    new ApiKeyAuthenticator(store),
  );
  app = buildGateway({
    router: new Router(registry, sessions),
    registry,
    sessions,
    internalToken: "tok",
    authenticator,
    quotas: new InMemoryQuotas(() => 0),
  });
});

afterEach(async () => {
  await app.close();
  worker.close();
});

describe("gateway-api auth + quotas", () => {
  it("rejects an unauthenticated request with 401", async () => {
    const res = await app.inject({ method: "POST", url: "/sessions" });
    expect(res.statusCode).toBe(401);
  });

  it("allows /healthz without auth", async () => {
    const res = await app.inject({ method: "GET", url: "/healthz" });
    expect(res.statusCode).toBe(200);
  });

  it("accepts a valid api key", async () => {
    const res = await app.inject({
      method: "POST", url: "/sessions",
      headers: { authorization: `Bearer ${KEY}` },
    });
    expect(res.statusCode).toBe(201);
  });

  it("enforces the concurrent-session cap with 429", async () => {
    const h = { authorization: `Bearer ${KEY}` };
    const first = await app.inject({ method: "POST", url: "/sessions", headers: h });
    expect(first.statusCode).toBe(201); // cap is 1
    const second = await app.inject({ method: "POST", url: "/sessions", headers: h });
    expect(second.statusCode).toBe(429);
    // deleting frees the slot
    await app.inject({ method: "DELETE", url: "/sessions/sess-1", headers: h });
    const third = await app.inject({ method: "POST", url: "/sessions", headers: h });
    expect(third.statusCode).toBe(201);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- gateway-api-auth`
Expected: FAIL — `buildGateway` does not accept `authenticator`/`quotas` or does not enforce them.

- [ ] **Step 3: Modify `apps/gateway/src/gateway-api.ts`**

Replace the entire file with:

```ts
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import type { WorkerRegistry } from "@metro/shared";
import { NoWorkerError, type Router } from "./router.js";
import type { SessionMap } from "./session-map.js";
import { proxyJson } from "./proxy.js";
import type { Authenticator } from "./auth.js";
import type { Quotas } from "./quotas.js";
import type { Principal } from "./key-store.js";
import type { ArtifactStore } from "./artifact-store.js";

export interface GatewayDeps {
  router: Router;
  registry: WorkerRegistry;
  sessions: SessionMap;
  internalToken: string;
  authenticator?: Authenticator;
  quotas?: Quotas;
  artifactStore?: ArtifactStore;
}

// Fastify request decorated with the resolved principal.
interface WithPrincipal {
  principal?: Principal;
}

export function buildGateway(deps: GatewayDeps): FastifyInstance {
  const { router, registry, sessions, internalToken, authenticator, quotas, artifactStore } = deps;
  const app = Fastify({ logger: false });

  const PUBLIC = new Set<string>(["/healthz"]);

  if (authenticator) {
    app.addHook("onRequest", async (req, reply) => {
      // Public routes and artifact fetches skip auth.
      if (PUBLIC.has(req.url) || req.url.startsWith("/artifacts/")) return;
      const principal = await authenticator.authenticate(req.headers.authorization);
      if (!principal) return reply.code(401).send({ error: "unauthorized" });
      (req as FastifyRequest & WithPrincipal).principal = principal;
    });
  }

  const principalOf = (req: FastifyRequest): Principal | undefined =>
    (req as FastifyRequest & WithPrincipal).principal;

  // Returns true if allowed; on false it has already sent a 429.
  const consumeRps = async (req: FastifyRequest, reply: import("fastify").FastifyReply): Promise<boolean> => {
    const p = principalOf(req);
    if (!quotas || !p) return true;
    if (!(await quotas.tryConsumeRps(p.id, p.rps))) {
      reply.code(429).send({ error: "rate limit exceeded" });
      return false;
    }
    return true;
  };

  app.get("/healthz", async () => ({
    status: "ok",
    workers: (await registry.list()).length,
  }));

  app.post("/sessions", async (req, reply) => {
    if (!(await consumeRps(req, reply))) return;
    const p = principalOf(req);
    if (quotas && p) {
      if (!(await quotas.tryAcquireSession(p.id, p.maxConcurrent))) {
        return reply.code(429).send({ error: "concurrent session limit reached" });
      }
    }
    let worker;
    try {
      worker = await router.pickWorker();
    } catch (err) {
      if (p && quotas) await quotas.releaseSession(p.id); // roll back the slot
      if (err instanceof NoWorkerError) return reply.code(503).send({ error: "no worker available" });
      throw err;
    }
    const result = await proxyJson(worker.address, "POST", "/sessions", undefined, internalToken);
    if (result.status === 201 && result.json && typeof result.json === "object") {
      const id = (result.json as { id?: string }).id;
      if (id) await sessions.set(id, worker.id);
    } else if (p && quotas) {
      await quotas.releaseSession(p.id); // create failed downstream; release the slot
    }
    return reply.code(result.status).send(result.json);
  });

  app.post<{ Params: { id: string }; Body: unknown }>(
    "/sessions/:id/action",
    async (req, reply) => {
      if (!(await consumeRps(req, reply))) return;
      const worker = await router.workerForSession(req.params.id);
      if (!worker) return reply.code(404).send({ error: "session not found" });
      const result = await proxyJson(
        worker.address, "POST", `/sessions/${req.params.id}/action`, req.body, internalToken,
      );
      return reply.code(result.status).send(result.json);
    },
  );

  app.delete<{ Params: { id: string } }>("/sessions/:id", async (req, reply) => {
    const worker = await router.workerForSession(req.params.id);
    const p = principalOf(req);
    if (!worker) {
      if (p && quotas) await quotas.releaseSession(p.id);
      return reply.code(204).send();
    }
    await proxyJson(worker.address, "DELETE", `/sessions/${req.params.id}`, undefined, internalToken);
    await sessions.delete(req.params.id);
    if (p && quotas) await quotas.releaseSession(p.id);
    return reply.code(204).send();
  });

  if (artifactStore) {
    app.post<{ Body: { url?: string; fullPage?: boolean } }>("/screenshot", async (req, reply) => {
      if (!(await consumeRps(req, reply))) return;
      const url = req.body?.url;
      if (typeof url !== "string" || url.length === 0) {
        return reply.code(400).send({ error: "url required" });
      }
      let worker;
      try {
        worker = await router.pickWorker();
      } catch (err) {
        if (err instanceof NoWorkerError) return reply.code(503).send({ error: "no worker available" });
        throw err;
      }
      const result = await proxyJson(
        worker.address, "POST", "/screenshot",
        { url, fullPage: req.body?.fullPage ?? false }, internalToken,
      );
      if (result.status !== 200 || !result.json || typeof result.json !== "object") {
        return reply.code(result.status).send(result.json);
      }
      const image = (result.json as { image?: string }).image;
      if (!image) return reply.code(502).send({ error: "worker returned no image" });
      const stored = await artifactStore.put(Buffer.from(image, "base64"), "image/png");
      return reply.code(200).send({ url: stored.url });
    });

    app.get<{ Params: { id: string } }>("/artifacts/:id", async (req, reply) => {
      if (!artifactStore.get) return reply.code(404).send({ error: "not found" });
      const art = await artifactStore.get(req.params.id);
      if (!art) return reply.code(404).send({ error: "not found" });
      return reply.header("content-type", art.contentType).send(art.bytes);
    });
  }

  return app;
}
```

- [ ] **Step 4: Run the new auth test to verify it passes**

Run: `npm test -- gateway-api-auth`
Expected: 4 passed.

- [ ] **Step 5: Run the existing P2a gateway-api + e2e tests to confirm no regressions**

Run: `npm test -- gateway-api gateway.e2e`
Expected: all pass (no-auth path unchanged).

- [ ] **Step 6: Run the full suite**

Run: `npm test`
Expected: all pass.

- [ ] **Step 7: Commit**

```bash
git add apps/gateway/src/gateway-api.ts apps/gateway/test/gateway-api-auth.test.ts
git commit -m "feat(gateway): enforce auth + quotas and add screenshot/artifacts routes"
```

---

## Task 6: Screenshot → URL end-to-end (real worker)

**Files:**
- Test: `apps/gateway/test/screenshot.e2e.test.ts`

Proves the full one-shot path with a real worker: gateway `/screenshot` → worker renders → gateway stores → returns a URL → `GET` that URL returns a PNG. No auth/quotas here (keep the path focused); uses `LocalArtifactStore`.

- [ ] **Step 1: Write the test at `apps/gateway/test/screenshot.e2e.test.ts`**

```ts
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { startWorker } from "@metro/browser-worker/src/server.js";
import { StaticWorkerRegistry } from "../src/static-registry.js";
import { InMemorySessionMap } from "../src/session-map.js";
import { Router } from "../src/router.js";
import { buildGateway } from "../src/gateway-api.js";
import { LocalArtifactStore } from "../src/artifact-store.js";
import type { FastifyInstance } from "fastify";

const TOKEN = "shot-secret";
const PAGE = "data:text/html,<html><body><h1>Shot</h1></body></html>";

let workerProc: { port: number; stop: () => Promise<void> };
let app: FastifyInstance;

beforeAll(async () => {
  workerProc = await startWorker({ PORT: "0", POOL_SIZE: "1", INTERNAL_TOKEN: TOKEN });
  const registry = new StaticWorkerRegistry([`http://127.0.0.1:${workerProc.port}`]);
  const sessions = new InMemorySessionMap(60_000);
  app = buildGateway({
    router: new Router(registry, sessions),
    registry,
    sessions,
    internalToken: TOKEN,
    artifactStore: new LocalArtifactStore("http://gw.local"),
  });
}, 60_000);

afterAll(async () => {
  await app?.close();
  await workerProc?.stop();
});

describe("screenshot e2e", () => {
  it("renders via a real worker, stores the artifact, and serves it", async () => {
    const shot = await app.inject({
      method: "POST",
      url: "/screenshot",
      payload: { url: PAGE },
    });
    expect(shot.statusCode).toBe(200);
    const url = shot.json().url as string;
    expect(url).toMatch(/^http:\/\/gw\.local\/artifacts\/.+/);

    // Fetch the stored artifact back through the gateway.
    const id = url.split("/artifacts/")[1];
    const got = await app.inject({ method: "GET", url: `/artifacts/${id}` });
    expect(got.statusCode).toBe(200);
    expect(got.headers["content-type"]).toContain("image/png");
    // PNG magic bytes
    expect(got.rawPayload.subarray(0, 4).toString("latin1")).toBe("\x89PNG");
  }, 60_000);
});
```

- [ ] **Step 2: Run the test**

Run: `npm test -- screenshot.e2e`
Expected: 1 passed (launches real Chromium; may take 10-30s).

- [ ] **Step 3: Run the full suite**

Run: `npm test`
Expected: all pass.

- [ ] **Step 4: Commit**

```bash
git add apps/gateway/test/screenshot.e2e.test.ts
git commit -m "test(gateway): end-to-end screenshot to artifact URL over a real worker"
```

---

## Task 7: Gateway config for auth/quotas/artifacts

**Files:**
- Modify: `apps/gateway/src/config.ts`
- Test: `apps/gateway/test/config.test.ts` (append cases)

Add: `jwtSecret` (`JWT_SECRET`), `apiKeys` parsed from `API_KEYS` (format `principal:key:maxConcurrent:rps` entries separated by `;`), `defaultMaxConcurrent` (`DEFAULT_MAX_CONCURRENT`, 10), `defaultRps` (`DEFAULT_RPS`, 20), `publicBaseUrl` (`PUBLIC_BASE_URL`, "").

- [ ] **Step 1: Append failing tests to `apps/gateway/test/config.test.ts`**

```ts
describe("loadGatewayConfig auth/quota fields", () => {
  it("defaults auth/quota fields", () => {
    const c = loadGatewayConfig({});
    expect(c.jwtSecret).toBe("");
    expect(c.apiKeys).toEqual([]);
    expect(c.defaultMaxConcurrent).toBe(10);
    expect(c.defaultRps).toBe(20);
    expect(c.publicBaseUrl).toBe("");
  });

  it("parses API_KEYS entries", () => {
    const c = loadGatewayConfig({ API_KEYS: "team-a:mb_a:5:10; team-b:mb_b:2:4" });
    expect(c.apiKeys).toEqual([
      { principal: "team-a", key: "mb_a", maxConcurrent: 5, rps: 10 },
      { principal: "team-b", key: "mb_b", maxConcurrent: 2, rps: 4 },
    ]);
  });
});
```

(Ensure `loadGatewayConfig` is imported at the top of the file — it already is.)

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- gateway/test/config`
Expected: FAIL — new fields missing.

- [ ] **Step 3: Modify `apps/gateway/src/config.ts`**

Add these fields to the `GatewayConfig` interface (after `sessionTtlMs`):

```ts
  jwtSecret: string;
  apiKeys: Array<{ principal: string; key: string; maxConcurrent: number; rps: number }>;
  defaultMaxConcurrent: number;
  defaultRps: number;
  publicBaseUrl: string;
```

Add a parser helper above `loadGatewayConfig`:

```ts
function parseApiKeys(raw: string | undefined): GatewayConfig["apiKeys"] {
  if (!raw) return [];
  return raw
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
    .map((entry) => {
      const [principal, key, maxConcurrent, rps] = entry.split(":").map((x) => x.trim());
      return {
        principal,
        key,
        maxConcurrent: Number(maxConcurrent),
        rps: Number(rps),
      };
    });
}
```

Add to the returned object in `loadGatewayConfig` (after `sessionTtlMs`):

```ts
    jwtSecret: env.JWT_SECRET ?? "",
    apiKeys: parseApiKeys(env.API_KEYS),
    defaultMaxConcurrent: num(env, "DEFAULT_MAX_CONCURRENT", 10),
    defaultRps: num(env, "DEFAULT_RPS", 20),
    publicBaseUrl: env.PUBLIC_BASE_URL ?? "",
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npm test -- gateway/test/config`
Expected: all config tests pass.

- [ ] **Step 5: Commit**

```bash
git add apps/gateway/src/config.ts apps/gateway/test/config.test.ts
git commit -m "feat(gateway): config for jwt secret, api keys, quota defaults, base url"
```

---

## Task 8: Bootstrap wiring

**Files:**
- Modify: `apps/gateway/src/server.ts`
- Test: `apps/gateway/test/server-auth.e2e.test.ts`

`startGateway` builds the authenticator (only when `jwtSecret` or `apiKeys` are configured), an `InMemoryQuotas`, and a `LocalArtifactStore` (base URL = `publicBaseUrl` or `http://127.0.0.1:${port}`), and passes them to `buildGateway`. When no auth is configured, the gateway stays open (dev). The artifact base URL must reflect the actual bound port when `publicBaseUrl` is empty, so the store is created after `listen`.

- [ ] **Step 1: Write failing test at `apps/gateway/test/server-auth.e2e.test.ts`**

```ts
import { describe, it, expect, afterAll } from "vitest";
import { startGateway } from "../src/server.js";

let gw: { port: number; stop: () => Promise<void> } | undefined;
afterAll(async () => { await gw?.stop(); });

describe("startGateway auth wiring", () => {
  it("requires auth when API_KEYS is configured", async () => {
    gw = await startGateway({
      PORT: "0",
      API_KEYS: "team:mb_key:2:10",
      WORKER_ADDRESSES: "http://127.0.0.1:1", // unreachable; auth is checked first
    });
    const noAuth = await fetch(`http://127.0.0.1:${gw.port}/sessions`, { method: "POST" });
    expect(noAuth.status).toBe(401);

    const healthz = await fetch(`http://127.0.0.1:${gw.port}/healthz`);
    expect(healthz.status).toBe(200);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- server-auth.e2e`
Expected: FAIL — `POST /sessions` returns 503/500 (no auth wired), not 401.

- [ ] **Step 3: Modify `apps/gateway/src/server.ts`**

Add imports near the top:

```ts
import { CompositeAuthenticator, JwtVerifier, ApiKeyAuthenticator, type Authenticator } from "./auth.js";
import { InMemoryKeyStore } from "./key-store.js";
import { InMemoryQuotas } from "./quotas.js";
import { LocalArtifactStore } from "./artifact-store.js";
```

After `const port = ...` (the bound port) and before building `stop`, replace the current `buildGateway`/`app` setup so the gateway is built AFTER the port is known. Specifically, restructure `startGateway` so the section from creating `sessions` onward becomes:

```ts
  const sessions = new InMemorySessionMap(config.sessionTtlMs);
  const router = new Router(registry, sessions);

  // Auth is enabled only when a secret or API keys are configured.
  let authenticator: Authenticator | undefined;
  if (config.jwtSecret || config.apiKeys.length > 0) {
    const limits = { maxConcurrent: config.defaultMaxConcurrent, rps: config.defaultRps };
    const jwt = new JwtVerifier(config.jwtSecret, limits);
    const apiKey = new ApiKeyAuthenticator(new InMemoryKeyStore(config.apiKeys));
    authenticator = new CompositeAuthenticator(jwt, apiKey);
  }
  const quotas = new InMemoryQuotas();

  // The app is built first without the artifact store, then listens so we can
  // learn the bound port for the artifact base URL, then... — but Fastify needs
  // the store at build time. Resolve the base URL before building instead:
  const provisionalBase =
    config.publicBaseUrl || `http://127.0.0.1:${config.port}`;
  const artifactStore = new LocalArtifactStore(provisionalBase);

  const app = buildGateway({
    router, registry, sessions,
    internalToken: config.internalToken,
    authenticator, quotas, artifactStore,
  });

  await app.listen({ host: config.host, port: config.port });
  const address = app.server.address();
  const port = typeof address === "object" && address ? address.port : config.port;
```

Then update the `LocalArtifactStore` base URL for the ephemeral-port case: immediately after computing `port`, add:

```ts
  // If no explicit public base URL was set and the port was ephemeral (0),
  // rebuild artifact URLs against the actual bound port.
  if (!config.publicBaseUrl && config.port === 0) {
    (artifactStore as LocalArtifactStore).setBaseUrl(`http://127.0.0.1:${port}`);
  }
```

And add a `setBaseUrl` method to `LocalArtifactStore` in `apps/gateway/src/artifact-store.ts`:

```ts
  setBaseUrl(baseUrl: string): void {
    this.baseUrl = baseUrl;
  }
```

(Change the constructor parameter from `private baseUrl: string` — it is already a private field, so `setBaseUrl` can reassign it.)

Remove the old `const sessions`/`router`/`app`/`listen`/`port` lines that this replaces so they are not duplicated. Keep the redis-registry branch, the `stop()` (fault-isolated) block, and the `isMain` block unchanged.

- [ ] **Step 4: Run test to verify it passes**

Run: `npm test -- server-auth.e2e`
Expected: 1 passed.

- [ ] **Step 5: Run the full suite + build**

Run: `npm test`
Expected: all pass.

Run: `npm run build`
Expected: clean, exit 0.

- [ ] **Step 6: Commit**

```bash
git add apps/gateway/src/server.ts apps/gateway/src/artifact-store.ts apps/gateway/test/server-auth.e2e.test.ts
git commit -m "feat(gateway): wire authenticator, quotas, and artifact store into bootstrap"
```

---

## Task 9: Dev docker-compose + README

**Files:**
- Create: `docker-compose.yml` (repo root)
- Create: `apps/gateway/README.md`

Dev-only stack: redis + minio + two workers (redis registry mode) + gateway (redis registry mode). This is documentation/orchestration; it is not exercised by the test suite.

- [ ] **Step 1: Create `docker-compose.yml`**

```yaml
# Dev-only full stack for Metro Browser P2. Not used by the test suite.
# Bring up: docker compose up --build
services:
  redis:
    image: redis:7-alpine
    ports: ["6379:6379"]

  minio:
    image: minio/minio:latest
    command: server /data --console-address ":9001"
    environment:
      MINIO_ROOT_USER: minio
      MINIO_ROOT_PASSWORD: minio123
    ports: ["9000:9000", "9001:9001"]

  worker1:
    build:
      context: .
      dockerfile: apps/browser-worker/Dockerfile
    environment:
      PORT: "4000"
      REGISTRY_MODE: redis
      REDIS_URL: redis://redis:6379
      WORKER_ID: worker1
      ADVERTISE_ADDR: http://worker1:4000
      INTERNAL_TOKEN: dev-internal-token
    depends_on: [redis]

  worker2:
    build:
      context: .
      dockerfile: apps/browser-worker/Dockerfile
    environment:
      PORT: "4000"
      REGISTRY_MODE: redis
      REDIS_URL: redis://redis:6379
      WORKER_ID: worker2
      ADVERTISE_ADDR: http://worker2:4000
      INTERNAL_TOKEN: dev-internal-token
    depends_on: [redis]

  gateway:
    build:
      context: .
      dockerfile: apps/gateway/Dockerfile
    environment:
      PORT: "3000"
      REGISTRY_MODE: redis
      REDIS_URL: redis://redis:6379
      INTERNAL_TOKEN: dev-internal-token
      API_KEYS: "dev:mb_dev_key:10:20"
      PUBLIC_BASE_URL: http://localhost:3000
    ports: ["3000:3000"]
    depends_on: [redis, worker1, worker2]
```

- [ ] **Step 2: Create `apps/gateway/Dockerfile`** (mirrors the worker's provisional Dockerfile)

```dockerfile
FROM node:20-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/package.json
COPY apps/gateway/package.json apps/gateway/package.json
RUN npm ci --omit=dev --ignore-scripts

COPY packages/shared packages/shared
COPY apps/gateway apps/gateway

ENV HOST=0.0.0.0 PORT=3000
EXPOSE 3000
RUN npm install -g tsx@4.16.0
CMD ["tsx", "apps/gateway/src/server.ts"]

# Deploy packaging is provisional pending the the target PaaS deploy contract.
```

- [ ] **Step 3: Create `apps/gateway/README.md`**

```markdown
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
| DELETE | /sessions/:id        | yes* | 204                             |
| POST   | /screenshot          | yes* | `{ url }` artifact URL          |
| GET    | /artifacts/:id       | no   | artifact bytes (local store)    |

\* Auth is enforced only when `JWT_SECRET` or `API_KEYS` is configured.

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
| SESSION_TTL_MS         | 60000                | session→worker pin TTL                     |

## Notes

The S3 artifact backend is a planned follow-up; P2b ships an in-gateway
`LocalArtifactStore` served at `/artifacts/:id`. Auth uses an in-memory API-key
store seeded from `API_KEYS`; a redis-backed key store and key-management flow
are later work.
```

- [ ] **Step 4: Validate the compose file syntax (if docker is available)**

Run: `docker compose config >/dev/null && echo OK`
Expected: `OK`. If docker is unavailable, note it and skip — do not block.

- [ ] **Step 5: Commit**

```bash
git add docker-compose.yml apps/gateway/Dockerfile apps/gateway/README.md
git commit -m "chore(gateway): add dev docker-compose, Dockerfile, and README"
```

---

## Self-Review

- **Spec coverage (P2b scope = batches 4-6):**
  - Auth JWT + API key ✓ (Tasks 1, 2) with selection ✓ (CompositeAuthenticator)
  - Quotas concurrent + RPS → 429 ✓ (Tasks 3, 5)
  - Artifact store interface + local impl ✓ (Task 4); `/screenshot` → URL ✓ (Tasks 5, 6); served at `/artifacts/:id` ✓
  - Config + bootstrap wiring ✓ (Tasks 7, 8)
  - Dev docker-compose ✓ (Task 9)
  - Deliberately deferred (documented): concrete S3 `ArtifactStore` impl, redis-backed `KeyStore`, redis-backed `Quotas`, redis-backed `SessionMap` (P2a left this in-memory), API-key management flow. These are isolated follow-ups behind existing interfaces.
- **Placeholder scan:** no TBD/TODO; each code step has complete code; each run step has a command + expected result.
- **Type consistency:** `Principal` (key-store) is used by `auth`, `quotas` (by id/limits), and `gateway-api`. `Authenticator`, `Quotas`, `ArtifactStore` are the interface names used consistently in `gateway-api` and `server`. `buildGateway`'s `GatewayDeps` extends P2a's with optional fields, so P2a's existing `gateway-api` and `gateway.e2e` tests (which omit them) still compile and pass. `LocalArtifactStore.setBaseUrl` is defined in Task 8 (artifact-store.ts) and used in Task 8 (server.ts).
- **Backward compatibility check:** Task 5 keeps auth/quotas/artifact optional; P2a tests call `buildGateway` without them and must remain green (Step 5 of Task 5 verifies this explicitly).

## Notes for the implementer

- Run tasks in order. Task 5 depends on Tasks 1-4; Task 8 depends on 1-4 + 7.
- Auth uses HS256 via `jose`; tests sign their own tokens — no external key material.
- The `/artifacts/:id` and `/healthz` routes are intentionally unauthenticated.
- Quota release is best-effort on session-create failure paths — verify the rollback logic in Task 5 matches the tests (acquire on create, release on delete AND on downstream create failure).
- Do not commit `*.tsbuildinfo` (already gitignored).
- The S3 artifact impl is intentionally out of scope; keep the `ArtifactStore` interface stable so it can be added without touching `gateway-api`.
