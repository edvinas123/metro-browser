# Management UI Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship an operator dashboard for Metro Browser — a gateway admin API plus a React+Vite app served at `/ui` — for monitoring workers/sessions and light control (kill session, run scrape/screenshot).

**Architecture:** Additive. Gateway gains `SessionMap.list()`, an `admin` capability, and `/admin/overview` + `/admin/sessions`, plus `@fastify/static` serving `apps/dashboard/dist` at `/ui`. A new `apps/dashboard` workspace (React 18 + Vite 5 + TS) builds to static assets; it authenticates by sending an API key from localStorage as a Bearer token. Backend tests stay offline-green; the browser app has its own vitest+jsdom run, excluded from the root suite.

**Tech Stack:** TypeScript, Fastify v4, `@fastify/static` v7, React 18, Vite 5, vitest.

**Spec:** `docs/superpowers/specs/2026-08-28-management-ui-design.md`

---

## Task 1: `SessionMap.list()` + `SessionSummary`

**Files:**
- Modify: `apps/gateway/src/session-map.ts`
- Test: `apps/gateway/test/session-map.test.ts` (create if absent; else append)

- [ ] **Step 1: Write the failing test**

Append to `apps/gateway/test/session-map.test.ts` (create the file with this content if it does not exist):

```ts
import { describe, it, expect } from "vitest";
import { InMemorySessionMap } from "../src/session-map.js";

describe("InMemorySessionMap.list", () => {
  it("returns live entries with createdAt/expiresAt and prunes expired", async () => {
    let now = 1000;
    const map = new InMemorySessionMap(5000, () => now);
    await map.set("a", "worker1", "alice");
    await map.set("b", "worker2");
    const live = await map.list();
    expect(live).toHaveLength(2);
    const a = live.find((s) => s.id === "a")!;
    expect(a).toMatchObject({ id: "a", workerId: "worker1", principalId: "alice" });
    expect(a.createdAt).toBe(1000);
    expect(a.expiresAt).toBe(6000);

    now = 7000; // past ttl for both
    expect(await map.list()).toHaveLength(0);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- session-map`
Expected: FAIL — `list` is not a function / property missing.

- [ ] **Step 3: Implement**

In `apps/gateway/src/session-map.ts`:

Add the exported type above the interface:
```ts
export interface SessionSummary {
  id: string;
  workerId: string;
  principalId?: string;
  createdAt: number;
  expiresAt: number;
}
```
Add to the `SessionMap` interface:
```ts
  list(): Promise<SessionSummary[]>;
```
Add `createdAt` to the internal `Entry`:
```ts
interface Entry {
  workerId: string;
  principalId?: string;
  createdAt: number;
  expiresAt: number;
}
```
Set it in `set(...)`:
```ts
  async set(sessionId: string, workerId: string, principalId?: string): Promise<void> {
    const now = this.now();
    this.entries.set(sessionId, { workerId, principalId, createdAt: now, expiresAt: now + this.ttlMs });
  }
```
Add the method (prunes expired as it scans):
```ts
  async list(): Promise<SessionSummary[]> {
    const now = this.now();
    const out: SessionSummary[] = [];
    for (const [id, e] of this.entries) {
      if (e.expiresAt <= now) {
        this.entries.delete(id);
        continue;
      }
      out.push({ id, workerId: e.workerId, principalId: e.principalId, createdAt: e.createdAt, expiresAt: e.expiresAt });
    }
    return out;
  }
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npm test -- session-map`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/gateway/src/session-map.ts apps/gateway/test/session-map.test.ts
git commit -m "feat(gateway): SessionMap.list() + SessionSummary with createdAt"
```

---

## Task 2: `admin` capability + `/admin/overview` + `/admin/sessions`

**Files:**
- Modify: `apps/gateway/src/gateway-api.ts`
- Test: `apps/gateway/test/admin-api.test.ts` (create)

- [ ] **Step 1: Write the failing test**

Create `apps/gateway/test/admin-api.test.ts`:

```ts
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { buildGateway } from "../src/gateway-api.js";
import { InMemorySessionMap } from "../src/session-map.js";
import type { WorkerRegistry, WorkerInfo } from "@metro/shared";
import type { Router } from "../src/router.js";
import type { Authenticator } from "../src/auth.js";
import type { Principal } from "../src/key-store.js";

function stubRegistry(workers: WorkerInfo[]): WorkerRegistry {
  return {
    list: async () => workers,
    get: async (id) => workers.find((w) => w.id === id),
    pick: async () => workers[0],
  };
}

// Authenticator that maps the bearer token to a principal with those capabilities.
function stubAuth(caps: string[]): Authenticator {
  return {
    authenticate: async (header?: string): Promise<Principal | undefined> => {
      if (!header) return undefined;
      return { id: "p1", maxConcurrent: 10, rps: 20, capabilities: caps };
    },
  };
}

const workers: WorkerInfo[] = [
  { id: "worker1", address: "http://w1:4000", poolAvailable: 3, poolSize: 4, tenant: "acme" },
  { id: "worker2", address: "http://w2:4000", poolAvailable: 4, poolSize: 4 },
];

describe("admin API", () => {
  let app: ReturnType<typeof buildGateway>;
  let sessions: InMemorySessionMap;

  beforeEach(async () => {
    sessions = new InMemorySessionMap(60_000);
    await sessions.set("s1", "worker1", "alice");
    await sessions.set("s2", "worker1", "bob");
    await sessions.set("s3", "worker2", "carol");
    app = buildGateway({
      router: {} as Router,
      registry: stubRegistry(workers),
      sessions,
      internalToken: "t",
      authenticator: stubAuth(["admin"]),
    });
  });
  afterEach(async () => { await app.close(); });

  it("overview returns workers, session counts, jobsQueued", async () => {
    const res = await app.inject({ method: "GET", url: "/admin/overview", headers: { authorization: "Bearer k" } });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.workers).toHaveLength(2);
    expect(body.workers[0]).toMatchObject({ id: "worker1", tenant: "acme", poolAvailable: 3, poolSize: 4 });
    expect(body.workers[1].tenant).toBe("shared"); // default
    expect(body.sessions).toEqual({ total: 3, byWorker: { worker1: 2, worker2: 1 } });
    expect(body.jobsQueued).toBe(0);
  });

  it("sessions returns per-session age/expiry", async () => {
    const res = await app.inject({ method: "GET", url: "/admin/sessions", headers: { authorization: "Bearer k" } });
    expect(res.statusCode).toBe(200);
    const rows = res.json();
    expect(rows).toHaveLength(3);
    expect(rows[0]).toHaveProperty("workerId");
    expect(rows[0]).toHaveProperty("ageMs");
    expect(rows[0]).toHaveProperty("expiresInMs");
  });

  it("403 without admin capability", async () => {
    const noAdmin = buildGateway({
      router: {} as Router, registry: stubRegistry(workers), sessions,
      internalToken: "t", authenticator: stubAuth(["cdp"]),
    });
    const res = await noAdmin.inject({ method: "GET", url: "/admin/overview", headers: { authorization: "Bearer k" } });
    expect(res.statusCode).toBe(403);
    await noAdmin.close();
  });

  it("401 when authenticator configured but no credentials given", async () => {
    // The global auth hook rejects before requireAdmin runs.
    const res = await app.inject({ method: "GET", url: "/admin/overview" });
    expect(res.statusCode).toBe(401);
  });

  it("403 when no authenticator is configured (no principal ever attached)", async () => {
    const open = buildGateway({
      router: {} as Router, registry: stubRegistry(workers), sessions, internalToken: "t",
      // no authenticator
    });
    const res = await open.inject({ method: "GET", url: "/admin/overview" });
    expect(res.statusCode).toBe(403);
    await open.close();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- admin-api`
Expected: FAIL — routes 404 (not registered).

- [ ] **Step 3: Implement**

In `apps/gateway/src/gateway-api.ts`, after `principalOf` is defined and before the `/healthz` route, add the guard:

```ts
  const requireAdmin = (req: FastifyRequest, reply: FastifyReply): boolean => {
    const p = principalOf(req);
    if (!p || !p.capabilities.includes("admin")) {
      reply.code(403).send({ error: "admin capability required" });
      return false;
    }
    return true;
  };

  app.get("/admin/overview", async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const workers = await registry.list();
    const sessionList = await sessions.list();
    const byWorker: Record<string, number> = {};
    for (const s of sessionList) byWorker[s.workerId] = (byWorker[s.workerId] ?? 0) + 1;
    return reply.send({
      workers: workers.map((w) => ({
        id: w.id, address: w.address, tenant: w.tenant ?? "shared",
        poolAvailable: w.poolAvailable, poolSize: w.poolSize,
      })),
      sessions: { total: sessionList.length, byWorker },
      jobsQueued: jobQueue ? await jobQueue.depth() : 0,
    });
  });

  app.get("/admin/sessions", async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const now = Date.now();
    const list = await sessions.list();
    return reply.send(
      list.map((s) => ({
        id: s.id, workerId: s.workerId, owner: s.principalId,
        ageMs: Math.max(0, now - s.createdAt),
        expiresInMs: Math.max(0, s.expiresAt - now),
      })),
    );
  });
```

Note: `/admin/*` is not in the `PUBLIC` set, so the existing auth `onRequest` hook already attaches a principal (or 401s). `requireAdmin` handles the capability layer. When no authenticator is configured, no principal is attached and `requireAdmin` returns 403 — consistent.

- [ ] **Step 4: Run test to verify it passes**

Run: `npm test -- admin-api`
Expected: PASS (4 tests).

- [ ] **Step 5: Commit**

```bash
git add apps/gateway/src/gateway-api.ts apps/gateway/test/admin-api.test.ts
git commit -m "feat(gateway): admin capability + /admin/overview + /admin/sessions"
```

---

## Task 3: Serve the dashboard at `/ui` via `@fastify/static`

**Files:**
- Modify: `apps/gateway/package.json` (dep)
- Modify: `apps/gateway/src/gateway-api.ts` (register static + public path)
- Modify: `apps/gateway/src/server.ts` (compute + pass `dashboardDir`)
- Test: `apps/gateway/test/ui-serving.test.ts` (create)

- [ ] **Step 1: Add the dependency**

Run:
```bash
npm install --workspace @metro/gateway @fastify/static@^7
```
Expected: adds `@fastify/static` to `apps/gateway/package.json` (Fastify v4 compatible).

- [ ] **Step 2: Write the failing test**

Create `apps/gateway/test/ui-serving.test.ts`:

```ts
import { describe, it, expect, afterEach, beforeAll } from "vitest";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildGateway } from "../src/gateway-api.js";
import { InMemorySessionMap } from "../src/session-map.js";
import type { Router } from "../src/router.js";
import type { WorkerRegistry } from "@metro/shared";

const registry: WorkerRegistry = { list: async () => [], get: async () => undefined, pick: async () => undefined };
const base = () => ({ router: {} as Router, registry, sessions: new InMemorySessionMap(1000), internalToken: "t" });

describe("dashboard serving", () => {
  let apps: Array<{ close: () => Promise<void> }> = [];
  afterEach(async () => { for (const a of apps) await a.close(); apps = []; });

  it("serves index.html at /ui/ without auth when dist exists", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mb-ui-"));
    writeFileSync(join(dir, "index.html"), "<!doctype html><title>dash</title>");
    const app = buildGateway({ ...base(), dashboardDir: dir });
    apps.push(app);
    const res = await app.inject({ method: "GET", url: "/ui/" });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain("dash");
  });

  it("503 with build hint when dist is missing", async () => {
    const app = buildGateway({ ...base(), dashboardDir: join(tmpdir(), "does-not-exist-xyz") });
    apps.push(app);
    const res = await app.inject({ method: "GET", url: "/ui/" });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ error: "dashboard not built" });
  });
});
```

- [ ] **Step 3: Run test to verify it fails**

Run: `npm test -- ui-serving`
Expected: FAIL — `dashboardDir` unknown / route 404.

- [ ] **Step 4: Implement**

In `apps/gateway/src/gateway-api.ts`:

Add imports at the top:
```ts
import { existsSync } from "node:fs";
import { join } from "node:path";
import fastifyStatic from "@fastify/static";
```
Add `dashboardDir?: string;` to `GatewayDeps` and destructure it in `buildGateway`.

Extend the public-path allowance in the auth `onRequest` hook — change:
```ts
      if (PUBLIC.has(path) || path.startsWith("/artifacts/")) return;
```
to:
```ts
      if (PUBLIC.has(path) || path.startsWith("/artifacts/") || path === "/ui" || path.startsWith("/ui/")) return;
```

Register serving near the end of `buildGateway`, before `return app;`:
```ts
  if (dashboardDir && existsSync(join(dashboardDir, "index.html"))) {
    void app.register(fastifyStatic, { root: dashboardDir, prefix: "/ui/", redirect: true });
  } else {
    app.get("/ui/", async (_req, reply) =>
      reply.code(503).send({ error: "dashboard not built", hint: "npm run build:ui" }),
    );
  }
```

In `apps/gateway/src/server.ts`, compute the dir and pass it. Add import:
```ts
import { fileURLToPath } from "node:url";
```
Before `buildGateway({...})`:
```ts
  const dashboardDir = fileURLToPath(new URL("../../dashboard/dist", import.meta.url));
```
Add `dashboardDir,` to the `buildGateway({...})` deps object.

- [ ] **Step 5: Run test to verify it passes**

Run: `npm test -- ui-serving`
Expected: PASS (2 tests).

- [ ] **Step 6: Full backend suite green**

Run: `npm test`
Expected: all pass (existing 232 + new).

- [ ] **Step 7: Commit**

```bash
git add apps/gateway/src/gateway-api.ts apps/gateway/src/server.ts apps/gateway/package.json apps/gateway/test/ui-serving.test.ts package-lock.json
git commit -m "feat(gateway): serve dashboard at /ui via @fastify/static (guarded)"
```

---

## Task 4: Scaffold `apps/dashboard` + API client + store (+ tests)

**Files (all create):**
- `apps/dashboard/package.json`
- `apps/dashboard/index.html`
- `apps/dashboard/vite.config.ts`
- `apps/dashboard/tsconfig.json`
- `apps/dashboard/src/store.ts`
- `apps/dashboard/src/api.ts`
- `apps/dashboard/src/api.test.ts`
- `apps/dashboard/src/store.test.ts`
- `apps/dashboard/src/vitest.setup.ts`

- [ ] **Step 1: Create package + config files**

`apps/dashboard/package.json`:
```json
{
  "name": "@metro/dashboard",
  "private": true,
  "version": "0.0.0",
  "type": "module",
  "scripts": {
    "dev": "vite",
    "build": "tsc -p tsconfig.json --noEmit && vite build",
    "preview": "vite preview",
    "test": "vitest run"
  },
  "dependencies": {
    "react": "^18.3.1",
    "react-dom": "^18.3.1"
  },
  "devDependencies": {
    "@testing-library/jest-dom": "^6.4.0",
    "@testing-library/react": "^16.0.0",
    "@types/react": "^18.3.3",
    "@types/react-dom": "^18.3.0",
    "@vitejs/plugin-react": "^4.3.1",
    "jsdom": "^25.0.0",
    "typescript": "^5.5.0",
    "vite": "^5.4.0",
    "vitest": "^2.0.0"
  }
}
```

`apps/dashboard/index.html`:
```html
<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Metro Browser — Console</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/src/main.tsx"></script>
  </body>
</html>
```

`apps/dashboard/vite.config.ts`:
```ts
import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

const proxied = ["/admin", "/scrape", "/screenshot", "/sessions", "/healthz", "/stats", "/artifacts"];

export default defineConfig({
  base: "/ui/",
  plugins: [react()],
  server: {
    proxy: Object.fromEntries(proxied.map((p) => [p, "http://localhost:3000"])),
  },
  test: {
    environment: "jsdom",
    globals: true,
    setupFiles: ["src/vitest.setup.ts"],
  },
});
```

`apps/dashboard/tsconfig.json`:
```json
{
  "compilerOptions": {
    "target": "ES2020",
    "lib": ["ES2020", "DOM", "DOM.Iterable"],
    "module": "ESNext",
    "moduleResolution": "Bundler",
    "jsx": "react-jsx",
    "strict": true,
    "skipLibCheck": true,
    "noEmit": true,
    "esModuleInterop": true,
    "types": ["vitest/globals", "@testing-library/jest-dom"]
  },
  "include": ["src"]
}
```

`apps/dashboard/src/vitest.setup.ts`:
```ts
import "@testing-library/jest-dom/vitest";
```

- [ ] **Step 2: Install workspace deps**

Run: `npm install`
Expected: installs the new workspace's deps; `@metro/dashboard` picked up by the `apps/*` glob.

- [ ] **Step 3: Write store + its test**

`apps/dashboard/src/store.ts`:
```ts
const KEY = "metro.apiKey";
export const getKey = (): string => localStorage.getItem(KEY) ?? "";
export const setKey = (k: string): void => localStorage.setItem(KEY, k);
export const clearKey = (): void => localStorage.removeItem(KEY);
```

`apps/dashboard/src/store.test.ts`:
```ts
import { describe, it, expect, beforeEach } from "vitest";
import { getKey, setKey, clearKey } from "./store";

describe("store", () => {
  beforeEach(() => localStorage.clear());
  it("round-trips the api key", () => {
    expect(getKey()).toBe("");
    setKey("abc");
    expect(getKey()).toBe("abc");
    clearKey();
    expect(getKey()).toBe("");
  });
});
```

- [ ] **Step 4: Write API client + its test**

`apps/dashboard/src/api.ts`:
```ts
import { getKey } from "./store";

export class AuthError extends Error {}

export interface WorkerRow {
  id: string;
  address: string;
  tenant: string;
  poolAvailable: number;
  poolSize: number;
}
export interface Overview {
  workers: WorkerRow[];
  sessions: { total: number; byWorker: Record<string, number> };
  jobsQueued: number;
}
export interface SessionRow {
  id: string;
  workerId: string;
  owner?: string;
  ageMs: number;
  expiresInMs: number;
}
export interface ScrapeResult {
  url: string;
  title: string;
  text: string;
  markdown?: string;
}

async function req<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  const key = getKey();
  if (key) headers.set("authorization", `Bearer ${key}`);
  const res = await fetch(path, { ...init, headers });
  if (res.status === 401 || res.status === 403) {
    throw new AuthError(`authentication failed (${res.status})`);
  }
  if (!res.ok) throw new Error(`${res.status}: ${await res.text()}`);
  const ct = res.headers.get("content-type") ?? "";
  return (ct.includes("application/json") ? await res.json() : await res.text()) as T;
}

function postJson<T>(path: string, body: unknown): Promise<T> {
  return req<T>(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

export const overview = (): Promise<Overview> => req<Overview>("/admin/overview");
export const listSessions = (): Promise<SessionRow[]> => req<SessionRow[]>("/admin/sessions");
export const killSession = (id: string): Promise<void> =>
  req<void>(`/sessions/${encodeURIComponent(id)}`, { method: "DELETE" });
export const scrape = (url: string, format: "text" | "markdown"): Promise<ScrapeResult> =>
  postJson<ScrapeResult>("/scrape", { url, format });
export const screenshot = (url: string, fullPage: boolean): Promise<{ url: string }> =>
  postJson<{ url: string }>("/screenshot", { url, fullPage });
```

`apps/dashboard/src/api.test.ts`:
```ts
import { describe, it, expect, beforeEach, vi, afterEach } from "vitest";
import { overview, AuthError } from "./api";
import { setKey } from "./store";

describe("api client", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => vi.restoreAllMocks());

  it("injects the Bearer header from the stored key", async () => {
    setKey("secret");
    const spy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ workers: [], sessions: { total: 0, byWorker: {} }, jobsQueued: 0 }), {
        headers: { "content-type": "application/json" },
      }),
    );
    await overview();
    const init = spy.mock.calls[0][1] as RequestInit;
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer secret");
  });

  it("throws AuthError on 403", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("nope", { status: 403 }));
    await expect(overview()).rejects.toBeInstanceOf(AuthError);
  });
});
```

- [ ] **Step 5: Run the dashboard tests**

Run: `npm --workspace @metro/dashboard run test`
Expected: PASS (store + api tests).

- [ ] **Step 6: Commit**

```bash
git add apps/dashboard package.json package-lock.json
git commit -m "feat(dashboard): scaffold Vite/React app + api client + store"
```

---

## Task 5: Overview view (worker cards + totals + polling)

**Files (create):**
- `apps/dashboard/src/components/Poll.ts`
- `apps/dashboard/src/components/WorkerCard.tsx`
- `apps/dashboard/src/components/Overview.tsx`
- `apps/dashboard/src/styles.css`

- [ ] **Step 1: Polling hook**

`apps/dashboard/src/components/Poll.ts`:
```ts
import { useEffect, useState, useCallback } from "react";

export function usePoll<T>(fn: () => Promise<T>, intervalMs: number) {
  const [data, setData] = useState<T | undefined>();
  const [error, setError] = useState<Error | undefined>();
  const run = useCallback(async () => {
    try {
      setData(await fn());
      setError(undefined);
    } catch (e) {
      setError(e as Error);
    }
  }, [fn]);
  useEffect(() => {
    let alive = true;
    void run();
    const t = setInterval(() => { if (alive) void run(); }, intervalMs);
    return () => { alive = false; clearInterval(t); };
  }, [run, intervalMs]);
  return { data, error, refresh: run };
}
```

- [ ] **Step 2: WorkerCard**

`apps/dashboard/src/components/WorkerCard.tsx`:
```tsx
import type { WorkerRow } from "../api";

export function WorkerCard({ w }: { w: WorkerRow }) {
  const used = w.poolSize - w.poolAvailable;
  const pct = w.poolSize > 0 ? Math.round((used / w.poolSize) * 100) : 0;
  const dot = w.poolAvailable === 0 ? "amber" : "green";
  return (
    <div className="card">
      <div className="card-head">
        <span className={`dot ${dot}`} />
        <strong>{w.id}</strong>
        <span className="badge">{w.tenant}</span>
      </div>
      <div className="muted">{w.address}</div>
      <div className="bar"><div className="bar-fill" style={{ width: `${pct}%` }} /></div>
      <div className="muted">{used}/{w.poolSize} in use</div>
    </div>
  );
}
```

- [ ] **Step 3: Overview**

`apps/dashboard/src/components/Overview.tsx`:
```tsx
import { useCallback } from "react";
import { overview, AuthError } from "../api";
import { usePoll } from "./Poll";
import { WorkerCard } from "./WorkerCard";

export function Overview() {
  const fn = useCallback(() => overview(), []);
  const { data, error } = usePoll(fn, 3000);

  if (error instanceof AuthError) return <p className="auth-hint">Enter an API key with the <code>admin</code> capability.</p>;
  if (error) return <p className="error">{error.message}</p>;
  if (!data) return <p className="muted">Loading…</p>;

  return (
    <div>
      <div className="totals">
        <Stat label="Workers" value={data.workers.length} />
        <Stat label="Active sessions" value={data.sessions.total} />
        <Stat label="Jobs queued" value={data.jobsQueued} />
      </div>
      <div className="grid">
        {data.workers.map((w) => <WorkerCard key={w.id} w={w} />)}
        {data.workers.length === 0 && <p className="muted">No workers registered.</p>}
      </div>
    </div>
  );
}

function Stat({ label, value }: { label: string; value: number }) {
  return <div className="stat"><div className="stat-value">{value}</div><div className="muted">{label}</div></div>;
}
```

- [ ] **Step 4: Styles**

`apps/dashboard/src/styles.css`:
```css
:root { color-scheme: dark; --bg:#0f1115; --panel:#181b21; --line:#282d36; --fg:#e6e8eb; --muted:#8b929c; --accent:#4f9cff; --green:#3fb950; --amber:#d29922; }
* { box-sizing: border-box; }
body { margin:0; background:var(--bg); color:var(--fg); font:14px/1.5 system-ui, sans-serif; }
.wrap { max-width:1000px; margin:0 auto; padding:20px; }
.tabs { display:flex; gap:4px; border-bottom:1px solid var(--line); margin:16px 0; }
.tabs button { background:none; border:none; color:var(--muted); padding:8px 14px; cursor:pointer; border-bottom:2px solid transparent; }
.tabs button.active { color:var(--fg); border-bottom-color:var(--accent); }
.keybar { display:flex; gap:8px; align-items:center; }
.keybar input { flex:1; background:var(--panel); border:1px solid var(--line); color:var(--fg); padding:6px 10px; border-radius:6px; }
button.primary { background:var(--accent); border:none; color:#fff; padding:6px 12px; border-radius:6px; cursor:pointer; }
.totals { display:flex; gap:12px; margin-bottom:16px; }
.stat { background:var(--panel); border:1px solid var(--line); border-radius:8px; padding:12px 16px; }
.stat-value { font-size:24px; font-weight:600; }
.grid { display:grid; grid-template-columns:repeat(auto-fill,minmax(240px,1fr)); gap:12px; }
.card { background:var(--panel); border:1px solid var(--line); border-radius:8px; padding:12px; }
.card-head { display:flex; align-items:center; gap:8px; }
.badge { margin-left:auto; font-size:11px; background:#22262e; padding:2px 8px; border-radius:10px; color:var(--muted); }
.dot { width:8px; height:8px; border-radius:50%; }
.dot.green { background:var(--green); } .dot.amber { background:var(--amber); }
.bar { height:6px; background:#22262e; border-radius:3px; margin:8px 0 4px; overflow:hidden; }
.bar-fill { height:100%; background:var(--accent); }
.muted { color:var(--muted); } .error { color:#f85149; } .auth-hint { color:var(--amber); }
table { width:100%; border-collapse:collapse; }
th, td { text-align:left; padding:8px; border-bottom:1px solid var(--line); }
.form-row { display:flex; gap:8px; align-items:center; margin:8px 0; flex-wrap:wrap; }
input[type=text], select { background:var(--panel); border:1px solid var(--line); color:var(--fg); padding:6px 10px; border-radius:6px; }
pre { background:var(--panel); border:1px solid var(--line); border-radius:8px; padding:12px; overflow:auto; max-height:400px; }
img.shot { max-width:100%; border:1px solid var(--line); border-radius:8px; }
```

- [ ] **Step 5: Commit** (App wires these in Task 8's precursor — but commit the pieces now)

```bash
git add apps/dashboard/src/components apps/dashboard/src/styles.css
git commit -m "feat(dashboard): overview view, worker cards, polling hook, styles"
```

---

## Task 6: Sessions view + kill

**Files (create):** `apps/dashboard/src/components/Sessions.tsx`

- [ ] **Step 1: Implement**

`apps/dashboard/src/components/Sessions.tsx`:
```tsx
import { useCallback, useState } from "react";
import { listSessions, killSession, AuthError } from "../api";
import { usePoll } from "./Poll";

const secs = (ms: number) => `${Math.round(ms / 1000)}s`;

export function Sessions() {
  const fn = useCallback(() => listSessions(), []);
  const { data, error, refresh } = usePoll(fn, 3000);
  const [busy, setBusy] = useState<string | undefined>();

  const kill = async (id: string) => {
    setBusy(id);
    try { await killSession(id); await refresh(); }
    finally { setBusy(undefined); }
  };

  if (error instanceof AuthError) return <p className="auth-hint">Enter an API key with the <code>admin</code> capability.</p>;
  if (error) return <p className="error">{error.message}</p>;
  if (!data) return <p className="muted">Loading…</p>;
  if (data.length === 0) return <p className="muted">No active sessions.</p>;

  return (
    <table>
      <thead><tr><th>Session</th><th>Worker</th><th>Owner</th><th>Age</th><th>Expires in</th><th /></tr></thead>
      <tbody>
        {data.map((s) => (
          <tr key={s.id}>
            <td><code>{s.id.slice(0, 8)}</code></td>
            <td>{s.workerId}</td>
            <td>{s.owner ?? "—"}</td>
            <td>{secs(s.ageMs)}</td>
            <td>{secs(s.expiresInMs)}</td>
            <td><button className="primary" disabled={busy === s.id} onClick={() => kill(s.id)}>Kill</button></td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
```

- [ ] **Step 2: Commit**

```bash
git add apps/dashboard/src/components/Sessions.tsx
git commit -m "feat(dashboard): sessions view with kill"
```

---

## Task 7: Playground view

**Files (create):** `apps/dashboard/src/components/Playground.tsx`

- [ ] **Step 1: Implement**

`apps/dashboard/src/components/Playground.tsx`:
```tsx
import { useState } from "react";
import { scrape, screenshot, AuthError, type ScrapeResult } from "../api";

type Mode = "scrape" | "screenshot";

export function Playground() {
  const [mode, setMode] = useState<Mode>("scrape");
  const [url, setUrl] = useState("https://example.com");
  const [format, setFormat] = useState<"text" | "markdown">("markdown");
  const [fullPage, setFullPage] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | undefined>();
  const [scrapeOut, setScrapeOut] = useState<ScrapeResult | undefined>();
  const [shotUrl, setShotUrl] = useState<string | undefined>();

  const run = async () => {
    setBusy(true); setErr(undefined); setScrapeOut(undefined); setShotUrl(undefined);
    try {
      if (mode === "scrape") setScrapeOut(await scrape(url, format));
      else setShotUrl((await screenshot(url, fullPage)).url);
    } catch (e) {
      setErr(e instanceof AuthError ? "Enter a valid API key." : (e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div>
      <div className="form-row">
        <label><input type="radio" checked={mode === "scrape"} onChange={() => setMode("scrape")} /> Scrape</label>
        <label><input type="radio" checked={mode === "screenshot"} onChange={() => setMode("screenshot")} /> Screenshot</label>
      </div>
      <div className="form-row">
        <input type="text" style={{ flex: 1 }} value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://…" />
        {mode === "scrape" ? (
          <select value={format} onChange={(e) => setFormat(e.target.value as "text" | "markdown")}>
            <option value="markdown">markdown</option>
            <option value="text">text</option>
          </select>
        ) : (
          <label><input type="checkbox" checked={fullPage} onChange={(e) => setFullPage(e.target.checked)} /> full page</label>
        )}
        <button className="primary" disabled={busy || !url} onClick={run}>{busy ? "Running…" : "Run"}</button>
      </div>
      {err && <p className="error">{err}</p>}
      {scrapeOut && <pre>{JSON.stringify(scrapeOut, null, 2)}</pre>}
      {shotUrl && <img className="shot" src={shotUrl} alt="screenshot" />}
    </div>
  );
}
```

- [ ] **Step 2: Commit**

```bash
git add apps/dashboard/src/components/Playground.tsx
git commit -m "feat(dashboard): action playground (scrape/screenshot)"
```

---

## Task 8: App shell, KeyBar, entry, and build/packaging

**Files:**
- Create: `apps/dashboard/src/components/KeyBar.tsx`
- Create: `apps/dashboard/src/App.tsx`
- Create: `apps/dashboard/src/App.test.tsx`
- Create: `apps/dashboard/src/main.tsx`
- Modify: root `package.json` (scripts)
- Modify: `apps/gateway/Dockerfile` (UI build stage)
- Modify: `docker-compose.yml` (admin key)
- Modify: `apps/gateway/README.md`, root `README.md`

- [ ] **Step 1: KeyBar**

`apps/dashboard/src/components/KeyBar.tsx`:
```tsx
import { useState } from "react";
import { getKey, setKey, clearKey } from "../store";

export function KeyBar({ onChange }: { onChange: () => void }) {
  const [value, setValue] = useState(getKey());
  const save = () => { setKey(value.trim()); onChange(); };
  const clear = () => { clearKey(); setValue(""); onChange(); };
  return (
    <div className="keybar">
      <input type="password" placeholder="API key" value={value} onChange={(e) => setValue(e.target.value)} />
      <button className="primary" onClick={save}>Save</button>
      <button onClick={clear}>Clear</button>
    </div>
  );
}
```

- [ ] **Step 2: App shell**

`apps/dashboard/src/App.tsx`:
```tsx
import { useState } from "react";
import { KeyBar } from "./components/KeyBar";
import { Overview } from "./components/Overview";
import { Sessions } from "./components/Sessions";
import { Playground } from "./components/Playground";

type Tab = "overview" | "sessions" | "playground";

export function App() {
  const [tab, setTab] = useState<Tab>("overview");
  const [rev, setRev] = useState(0); // bump to remount views after key change

  return (
    <div className="wrap">
      <h1>Metro Browser — Console</h1>
      <KeyBar onChange={() => setRev((r) => r + 1)} />
      <nav className="tabs">
        {(["overview", "sessions", "playground"] as Tab[]).map((t) => (
          <button key={t} className={tab === t ? "active" : ""} onClick={() => setTab(t)}>
            {t[0].toUpperCase() + t.slice(1)}
          </button>
        ))}
      </nav>
      <div key={rev}>
        {tab === "overview" && <Overview />}
        {tab === "sessions" && <Sessions />}
        {tab === "playground" && <Playground />}
      </div>
    </div>
  );
}
```

- [ ] **Step 3: Entry**

`apps/dashboard/src/main.tsx`:
```tsx
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import "./styles.css";

createRoot(document.getElementById("root")!).render(
  <StrictMode><App /></StrictMode>,
);
```

- [ ] **Step 4: App render smoke test**

`apps/dashboard/src/App.test.tsx`:
```tsx
import { describe, it, expect, beforeEach, vi, afterEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { App } from "./App";
import { getKey } from "./store";

describe("App", () => {
  beforeEach(() => {
    localStorage.clear();
    // Avoid real network from the mounted Overview poll.
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ workers: [], sessions: { total: 0, byWorker: {} }, jobsQueued: 0 }), {
        headers: { "content-type": "application/json" },
      }),
    );
  });
  afterEach(() => vi.restoreAllMocks());

  it("renders tabs and saves an API key", () => {
    render(<App />);
    expect(screen.getByText("Metro Browser — Console")).toBeInTheDocument();
    fireEvent.change(screen.getByPlaceholderText("API key"), { target: { value: "mykey" } });
    fireEvent.click(screen.getByText("Save"));
    expect(getKey()).toBe("mykey");
  });
});
```

- [ ] **Step 5: Run dashboard tests + build**

Run: `npm --workspace @metro/dashboard run test`
Expected: PASS (store, api, App).
Run: `npm run build:ui` (added next step) — defer to Step 6 after the root script exists; for now: `npm --workspace @metro/dashboard run build`
Expected: `apps/dashboard/dist/index.html` produced.

- [ ] **Step 6: Root scripts**

In root `package.json` `scripts`, add:
```json
    "build:ui": "npm --workspace @metro/dashboard run build",
    "dev:ui": "npm --workspace @metro/dashboard run dev"
```

- [ ] **Step 7: Manual end-to-end check (documented, not automated)**

```bash
npm run build:ui
npm run build            # gateway/worker/shared
# start redis + a worker + gateway (or docker compose), then:
npm run dev:gateway
```
Open `http://localhost:3000/ui/`, enter an `admin`-capable key, confirm Overview lists workers, Sessions updates, Playground renders a screenshot.

- [ ] **Step 8: Gateway Dockerfile — build the UI**

In `apps/gateway/Dockerfile`, add a UI build stage before the runtime stage and copy the dist in. Insert at the top:
```dockerfile
# --- UI build stage: compile the React dashboard to static assets ---
FROM node:20-bookworm-slim AS ui
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/package.json
COPY apps/dashboard/package.json apps/dashboard/package.json
RUN npm ci
COPY packages/shared packages/shared
COPY apps/dashboard apps/dashboard
RUN npm run build:ui
```
Then, in the existing runtime stage, after the app source is copied, add:
```dockerfile
# Bring in the pre-built dashboard so the gateway can serve it at /ui.
COPY --from=ui /app/apps/dashboard/dist apps/dashboard/dist
```
(Place this COPY after the `COPY apps/gateway apps/gateway` line so it is not overwritten.)

- [ ] **Step 9: docker-compose — admin key**

In `docker-compose.yml`, change the gateway `API_KEYS` to add an admin-capable key:
```yaml
      API_KEYS: "dev:mb_dev_key:10:20;admin:mb_admin_key:10:20:admin"
```

- [ ] **Step 10: Docs**

- `apps/gateway/README.md`: document the `admin` capability, `GET /admin/overview`, `GET /admin/sessions`, and that the dashboard is served at `/ui` (build with `npm run build:ui`).
- root `README.md`: under Features/Quickstart, mention the dashboard at `http://localhost:3000/ui/` (use an `admin`-capable key) and the `npm run dev:ui` dev workflow. Move "Management UI" from the Roadmap "Next up" list to Features.

- [ ] **Step 11: Full verification**

Run: `npm test` (backend suite, offline) — Expected: all pass.
Run: `npm --workspace @metro/dashboard run test` — Expected: all pass.
Run: `npm run build && npm run build:ui` — Expected: both succeed.

- [ ] **Step 12: Commit**

```bash
git add apps/dashboard/src package.json apps/gateway/Dockerfile docker-compose.yml apps/gateway/README.md README.md package-lock.json
git commit -m "feat(dashboard): app shell + KeyBar + build/packaging + docs"
```

---

## Notes for the executor

- The dashboard's tests live under `apps/dashboard/src/**` and run via the workspace's own `vitest` (jsdom). The root `vitest.config.ts` only includes `**/test/**/*.test.ts`, so these are intentionally excluded from `npm test` — keep it that way (the root suite stays offline and DOM-free).
- Do **not** add `apps/dashboard` to the root `tsconfig.json` project references; Vite owns its typecheck/build.
- `@fastify/static` must be v7 for Fastify v4. If `npm install` resolves v8+, pin `@fastify/static@^7`.
- Keep the default `LocalArtifactStore` behavior; the Playground screenshot relies on the existing `/screenshot` → artifact URL flow.
- After all tasks: the branch is `feat/management-ui`. Finish via superpowers:finishing-a-development-branch (PR or merge), then decide on pushing to the public repo.
```
