# Metro Browser — P1 Core Worker Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build the `browser-worker` — a standalone Node service that manages a pool of Chromium browsers, vends isolated sessions, executes browser actions, and renders screenshots, exposed over an internal HTTP API. Single worker, runs locally, end-to-end tested.

**Architecture:** Playwright drives Chromium. A `browser-pool` launches/recycles browsers and vends `BrowserContext`s. A `session-mgr` maps session ids to contexts with TTL cleanup. An `actions` module performs work on a context (navigate/click/type/read/screenshot). A `worker-api` (Fastify) exposes REST routes. Everything runs in one process for P1; module boundaries keep the pool extractable into networked worker pods later.

**Tech Stack:** TypeScript (strict), Node.js ≥20, Playwright (Chromium), Fastify, Vitest, npm workspaces (monorepo), tsx for dev.

---

## File Structure

```
metro-browser/
├── package.json                      # root, npm workspaces
├── tsconfig.base.json                # shared TS config
├── vitest.config.ts                  # root test config
├── packages/shared/
│   ├── package.json
│   └── src/
│       ├── index.ts                  # re-exports
│       └── types.ts                  # Session, Action, ActionResult, config types
└── apps/browser-worker/
    ├── package.json
    ├── tsconfig.json
    ├── Dockerfile
    ├── README.md
    └── src/
        ├── config.ts                 # env → typed WorkerConfig
        ├── browser-pool.ts           # BrowserPool: acquire/release contexts, health
        ├── session-mgr.ts            # SessionManager: id→context, TTL reaper
        ├── actions.ts                # runAction(context, action) → ActionResult
        ├── worker-api.ts             # buildServer(deps) → Fastify instance
        └── server.ts                 # bootstrap + graceful shutdown
    └── test/
        ├── config.test.ts
        ├── browser-pool.test.ts
        ├── session-mgr.test.ts
        ├── actions.test.ts
        └── worker-api.test.ts
```

Tests use `data:text/html` URLs so they need no network and trigger no SSRF concerns.

---

## Task 1: Monorepo scaffold + tooling

**Files:**
- Create: `package.json`
- Create: `tsconfig.base.json`
- Create: `vitest.config.ts`
- Create: `packages/shared/package.json`
- Create: `packages/shared/src/index.ts`
- Create: `apps/browser-worker/package.json`
- Create: `apps/browser-worker/tsconfig.json`
- Test: `apps/browser-worker/test/smoke.test.ts`

- [ ] **Step 1: Create root `package.json`**

```json
{
  "name": "metro-browser",
  "private": true,
  "type": "module",
  "workspaces": ["packages/*", "apps/*"],
  "engines": { "node": ">=20" },
  "scripts": {
    "build": "tsc -b",
    "test": "vitest run",
    "test:watch": "vitest",
    "dev:worker": "tsx watch apps/browser-worker/src/server.ts"
  },
  "devDependencies": {
    "typescript": "^5.5.0",
    "tsx": "^4.16.0",
    "vitest": "^2.0.0",
    "@types/node": "^20.14.0"
  }
}
```

- [ ] **Step 2: Create `tsconfig.base.json`**

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "strict": true,
    "esModuleInterop": true,
    "skipLibCheck": true,
    "declaration": true,
    "composite": true,
    "sourceMap": true,
    "forceConsistentCasingInFileNames": true
  }
}
```

- [ ] **Step 3: Create `vitest.config.ts`**

```ts
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["**/test/**/*.test.ts"],
    testTimeout: 30_000, // browser launches are slow
    hookTimeout: 30_000,
  },
});
```

- [ ] **Step 4: Create `packages/shared/package.json`**

```json
{
  "name": "@metro/shared",
  "version": "0.0.0",
  "type": "module",
  "main": "./src/index.ts",
  "types": "./src/index.ts",
  "exports": { ".": "./src/index.ts" }
}
```

- [ ] **Step 5: Create `packages/shared/src/index.ts`**

```ts
export const SHARED_VERSION = "0.0.0";
```

- [ ] **Step 6: Create `apps/browser-worker/package.json`**

```json
{
  "name": "@metro/browser-worker",
  "version": "0.0.0",
  "type": "module",
  "main": "./src/server.ts",
  "dependencies": {
    "@metro/shared": "*",
    "fastify": "^4.28.0",
    "playwright": "^1.45.0"
  }
}
```

- [ ] **Step 7: Create `apps/browser-worker/tsconfig.json`**

```json
{
  "extends": "../../tsconfig.base.json",
  "compilerOptions": { "outDir": "dist", "rootDir": "src" },
  "include": ["src"]
}
```

- [ ] **Step 8: Write smoke test at `apps/browser-worker/test/smoke.test.ts`**

```ts
import { describe, it, expect } from "vitest";
import { SHARED_VERSION } from "@metro/shared";

describe("smoke", () => {
  it("imports shared package", () => {
    expect(SHARED_VERSION).toBe("0.0.0");
  });
});
```

- [ ] **Step 9: Install deps and Chromium**

Run:
```bash
npm install
npx playwright install chromium
```
Expected: installs complete, no errors.

- [ ] **Step 10: Run smoke test**

Run: `npm test -- smoke`
Expected: 1 passed.

- [ ] **Step 11: Commit**

```bash
git add -A
git commit -m "chore: scaffold monorepo with workspaces, vitest, worker skeleton"
```

---

## Task 2: Shared types

**Files:**
- Create: `packages/shared/src/types.ts`
- Modify: `packages/shared/src/index.ts`
- Test: `packages/shared/test/types.test.ts`

- [ ] **Step 1: Write failing test at `packages/shared/test/types.test.ts`**

```ts
import { describe, it, expect } from "vitest";
import { isAction, type Action } from "../src/index.js";

describe("isAction", () => {
  it("accepts a valid navigate action", () => {
    const a: Action = { type: "navigate", url: "data:text/html,<p>hi</p>" };
    expect(isAction(a)).toBe(true);
  });

  it("rejects an unknown action type", () => {
    expect(isAction({ type: "teleport" })).toBe(false);
  });

  it("rejects non-objects", () => {
    expect(isAction(null)).toBe(false);
    expect(isAction("navigate")).toBe(false);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- types`
Expected: FAIL — cannot find `isAction`.

- [ ] **Step 3: Create `packages/shared/src/types.ts`**

```ts
export interface Session {
  id: string;
  createdAt: number;
  lastUsedAt: number;
}

export type Action =
  | { type: "navigate"; url: string; waitUntil?: "load" | "domcontentloaded" | "networkidle" }
  | { type: "click"; selector: string }
  | { type: "type"; selector: string; text: string }
  | { type: "read"; format?: "text" | "html" }
  | { type: "screenshot"; fullPage?: boolean };

export type ActionType = Action["type"];

export interface ActionResult {
  ok: boolean;
  type: ActionType;
  data?: unknown;      // text/html string, or base64 png for screenshot
  error?: string;
}

export interface WorkerConfig {
  port: number;
  host: string;
  poolSize: number;          // max concurrent browsers
  sessionTtlMs: number;      // idle session lifetime
  reaperIntervalMs: number;
  navTimeoutMs: number;
}

const ACTION_TYPES: ReadonlySet<string> = new Set([
  "navigate", "click", "type", "read", "screenshot",
]);

export function isAction(value: unknown): value is Action {
  if (typeof value !== "object" || value === null) return false;
  const t = (value as { type?: unknown }).type;
  return typeof t === "string" && ACTION_TYPES.has(t);
}
```

- [ ] **Step 4: Update `packages/shared/src/index.ts`**

```ts
export const SHARED_VERSION = "0.0.0";
export * from "./types.js";
```

- [ ] **Step 5: Run test to verify it passes**

Run: `npm test -- types`
Expected: 3 passed.

- [ ] **Step 6: Commit**

```bash
git add -A
git commit -m "feat(shared): add session, action, and config types with isAction guard"
```

---

## Task 3: Config module

**Files:**
- Create: `apps/browser-worker/src/config.ts`
- Test: `apps/browser-worker/test/config.test.ts`

- [ ] **Step 1: Write failing test at `apps/browser-worker/test/config.test.ts`**

```ts
import { describe, it, expect } from "vitest";
import { loadConfig } from "../src/config.js";

describe("loadConfig", () => {
  it("uses defaults when env is empty", () => {
    const c = loadConfig({});
    expect(c.port).toBe(4000);
    expect(c.poolSize).toBe(4);
    expect(c.sessionTtlMs).toBe(60_000);
  });

  it("parses overrides from env", () => {
    const c = loadConfig({ PORT: "8080", POOL_SIZE: "2" });
    expect(c.port).toBe(8080);
    expect(c.poolSize).toBe(2);
  });

  it("throws on non-numeric numeric env", () => {
    expect(() => loadConfig({ POOL_SIZE: "abc" })).toThrow(/POOL_SIZE/);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- config`
Expected: FAIL — cannot find `loadConfig`.

- [ ] **Step 3: Create `apps/browser-worker/src/config.ts`**

```ts
import type { WorkerConfig } from "@metro/shared";

type Env = Record<string, string | undefined>;

function num(env: Env, key: string, def: number): number {
  const raw = env[key];
  if (raw === undefined || raw === "") return def;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new Error(`Invalid numeric env ${key}=${raw}`);
  return n;
}

export function loadConfig(env: Env = process.env): WorkerConfig {
  return {
    host: env.HOST ?? "0.0.0.0",
    port: num(env, "PORT", 4000),
    poolSize: num(env, "POOL_SIZE", 4),
    sessionTtlMs: num(env, "SESSION_TTL_MS", 60_000),
    reaperIntervalMs: num(env, "REAPER_INTERVAL_MS", 15_000),
    navTimeoutMs: num(env, "NAV_TIMEOUT_MS", 15_000),
  };
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npm test -- config`
Expected: 3 passed.

- [ ] **Step 5: Commit**

```bash
git add -A
git commit -m "feat(worker): add typed config loader with env parsing"
```

---

## Task 4: Browser pool

**Files:**
- Create: `apps/browser-worker/src/browser-pool.ts`
- Test: `apps/browser-worker/test/browser-pool.test.ts`

The pool launches one shared Chromium browser (P1) and vends isolated `BrowserContext`s up to `poolSize`. Each context is isolated (no shared cookies/storage). Exposes `acquire()`, `release(context)`, `size()`, `available()`, and `close()`. Auto-relaunches the browser if it has crashed/disconnected on the next `acquire`.

- [ ] **Step 1: Write failing test at `apps/browser-worker/test/browser-pool.test.ts`**

```ts
import { describe, it, expect, afterEach } from "vitest";
import { BrowserPool } from "../src/browser-pool.js";

let pool: BrowserPool | undefined;

afterEach(async () => {
  await pool?.close();
  pool = undefined;
});

describe("BrowserPool", () => {
  it("acquires an isolated context and reports availability", async () => {
    pool = new BrowserPool({ poolSize: 2 });
    expect(pool.available()).toBe(2);
    const ctx = await pool.acquire();
    expect(ctx).toBeDefined();
    expect(pool.available()).toBe(1);
    await pool.release(ctx);
    expect(pool.available()).toBe(2);
  });

  it("rejects acquire when pool is exhausted", async () => {
    pool = new BrowserPool({ poolSize: 1 });
    await pool.acquire();
    await expect(pool.acquire()).rejects.toThrow(/exhausted/i);
  });

  it("gives contexts that do not share storage", async () => {
    pool = new BrowserPool({ poolSize: 2 });
    const a = await pool.acquire();
    const b = await pool.acquire();
    const pa = await a.newPage();
    await pa.goto("data:text/html,<html></html>");
    await pa.evaluate(() => localStorage.setItem("k", "v"));
    const pb = await b.newPage();
    await pb.goto("data:text/html,<html></html>");
    const val = await pb.evaluate(() => localStorage.getItem("k"));
    expect(val).toBeNull();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- browser-pool`
Expected: FAIL — cannot find `BrowserPool`.

- [ ] **Step 3: Create `apps/browser-worker/src/browser-pool.ts`**

```ts
import { chromium, type Browser, type BrowserContext } from "playwright";

export interface BrowserPoolOptions {
  poolSize: number;
}

export class BrowserPool {
  private browser: Browser | undefined;
  private inUse = new Set<BrowserContext>();
  private readonly poolSize: number;

  constructor(opts: BrowserPoolOptions) {
    this.poolSize = opts.poolSize;
  }

  size(): number {
    return this.poolSize;
  }

  available(): number {
    return this.poolSize - this.inUse.size;
  }

  private async ensureBrowser(): Promise<Browser> {
    if (this.browser && this.browser.isConnected()) return this.browser;
    this.browser = await chromium.launch({
      args: ["--no-sandbox", "--disable-dev-shm-usage"],
    });
    return this.browser;
  }

  async acquire(): Promise<BrowserContext> {
    if (this.available() <= 0) {
      throw new Error("Browser pool exhausted");
    }
    const browser = await this.ensureBrowser();
    const ctx = await browser.newContext();
    this.inUse.add(ctx);
    return ctx;
  }

  async release(ctx: BrowserContext): Promise<void> {
    this.inUse.delete(ctx);
    try {
      await ctx.close();
    } catch {
      // context may already be gone after a crash; ignore
    }
  }

  async close(): Promise<void> {
    for (const ctx of this.inUse) {
      try { await ctx.close(); } catch { /* ignore */ }
    }
    this.inUse.clear();
    if (this.browser) {
      try { await this.browser.close(); } catch { /* ignore */ }
      this.browser = undefined;
    }
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npm test -- browser-pool`
Expected: 3 passed.

- [ ] **Step 5: Commit**

```bash
git add -A
git commit -m "feat(worker): add BrowserPool with isolated contexts and exhaustion guard"
```

---

## Task 5: Session manager

**Files:**
- Create: `apps/browser-worker/src/session-mgr.ts`
- Test: `apps/browser-worker/test/session-mgr.test.ts`

Maps session ids to acquired contexts. `create()` acquires a context and returns a `Session`. `get(id)` returns the context or undefined and bumps `lastUsedAt`. `destroy(id)` releases it. `reapExpired(now)` destroys sessions idle longer than `sessionTtlMs`. Uses an injected clock for deterministic tests.

- [ ] **Step 1: Write failing test at `apps/browser-worker/test/session-mgr.test.ts`**

```ts
import { describe, it, expect, afterEach } from "vitest";
import { BrowserPool } from "../src/browser-pool.js";
import { SessionManager } from "../src/session-mgr.js";

let pool: BrowserPool;
afterEach(async () => { await pool?.close(); });

function makeMgr(ttlMs: number, now: () => number) {
  pool = new BrowserPool({ poolSize: 3 });
  return new SessionManager(pool, { sessionTtlMs: ttlMs, now });
}

describe("SessionManager", () => {
  it("creates and retrieves a session", async () => {
    const mgr = makeMgr(1000, () => 0);
    const s = await mgr.create();
    expect(s.id).toMatch(/.+/);
    expect(mgr.get(s.id)).toBeDefined();
  });

  it("destroy removes the session and frees the pool slot", async () => {
    const mgr = makeMgr(1000, () => 0);
    const s = await mgr.create();
    expect(pool.available()).toBe(2);
    await mgr.destroy(s.id);
    expect(mgr.get(s.id)).toBeUndefined();
    expect(pool.available()).toBe(3);
  });

  it("reaps idle sessions past TTL", async () => {
    let t = 0;
    const mgr = makeMgr(1000, () => t);
    const s = await mgr.create();
    t = 1500; // advance past TTL
    await mgr.reapExpired();
    expect(mgr.get(s.id)).toBeUndefined();
    expect(pool.available()).toBe(3);
  });

  it("get bumps lastUsedAt so active sessions survive reaping", async () => {
    let t = 0;
    const mgr = makeMgr(1000, () => t);
    const s = await mgr.create();
    t = 800; mgr.get(s.id);       // refresh
    t = 1500; await mgr.reapExpired();
    expect(mgr.get(s.id)).toBeDefined();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- session-mgr`
Expected: FAIL — cannot find `SessionManager`.

- [ ] **Step 3: Create `apps/browser-worker/src/session-mgr.ts`**

```ts
import { randomUUID } from "node:crypto";
import type { BrowserContext } from "playwright";
import type { Session } from "@metro/shared";
import type { BrowserPool } from "./browser-pool.js";

export interface SessionManagerOptions {
  sessionTtlMs: number;
  now?: () => number;
}

interface Entry {
  session: Session;
  context: BrowserContext;
}

export class SessionManager {
  private entries = new Map<string, Entry>();
  private readonly ttl: number;
  private readonly now: () => number;

  constructor(private pool: BrowserPool, opts: SessionManagerOptions) {
    this.ttl = opts.sessionTtlMs;
    this.now = opts.now ?? Date.now;
  }

  async create(): Promise<Session> {
    const context = await this.pool.acquire();
    const t = this.now();
    const session: Session = { id: randomUUID(), createdAt: t, lastUsedAt: t };
    this.entries.set(session.id, { session, context });
    return session;
  }

  get(id: string): BrowserContext | undefined {
    const entry = this.entries.get(id);
    if (!entry) return undefined;
    entry.session.lastUsedAt = this.now();
    return entry.context;
  }

  count(): number {
    return this.entries.size;
  }

  async destroy(id: string): Promise<void> {
    const entry = this.entries.get(id);
    if (!entry) return;
    this.entries.delete(id);
    await this.pool.release(entry.context);
  }

  async reapExpired(): Promise<void> {
    const cutoff = this.now() - this.ttl;
    const expired = [...this.entries.values()]
      .filter((e) => e.session.lastUsedAt <= cutoff)
      .map((e) => e.session.id);
    for (const id of expired) {
      await this.destroy(id);
    }
  }

  async closeAll(): Promise<void> {
    for (const id of [...this.entries.keys()]) {
      await this.destroy(id);
    }
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npm test -- session-mgr`
Expected: 4 passed.

- [ ] **Step 5: Commit**

```bash
git add -A
git commit -m "feat(worker): add SessionManager with TTL reaping and injected clock"
```

---

## Task 6: Actions

**Files:**
- Create: `apps/browser-worker/src/actions.ts`
- Test: `apps/browser-worker/test/actions.test.ts`

`runAction(context, action, opts)` opens (or reuses) a page in the context and performs the action, returning an `ActionResult`. Handles navigate, click, type, read (text/html), screenshot (base64 png). Errors are caught and returned as `{ ok: false, error }` — never thrown.

- [ ] **Step 1: Write failing test at `apps/browser-worker/test/actions.test.ts`**

```ts
import { describe, it, expect, afterEach } from "vitest";
import { BrowserPool } from "../src/browser-pool.js";
import { runAction } from "../src/actions.js";

let pool: BrowserPool;
afterEach(async () => { await pool?.close(); });

async function ctx() {
  pool = new BrowserPool({ poolSize: 1 });
  return pool.acquire();
}

const PAGE = "data:text/html,<html><body><h1 id=t>Hello</h1><input id=i></body></html>";

describe("runAction", () => {
  it("navigates successfully", async () => {
    const c = await ctx();
    const r = await runAction(c, { type: "navigate", url: PAGE }, { navTimeoutMs: 10_000 });
    expect(r.ok).toBe(true);
    expect(r.type).toBe("navigate");
  });

  it("reads page text after navigation", async () => {
    const c = await ctx();
    await runAction(c, { type: "navigate", url: PAGE }, { navTimeoutMs: 10_000 });
    const r = await runAction(c, { type: "read", format: "text" }, { navTimeoutMs: 10_000 });
    expect(r.ok).toBe(true);
    expect(String(r.data)).toContain("Hello");
  });

  it("types into an input", async () => {
    const c = await ctx();
    await runAction(c, { type: "navigate", url: PAGE }, { navTimeoutMs: 10_000 });
    const r = await runAction(c, { type: "type", selector: "#i", text: "abc" }, { navTimeoutMs: 10_000 });
    expect(r.ok).toBe(true);
  });

  it("captures a screenshot as base64 png", async () => {
    const c = await ctx();
    await runAction(c, { type: "navigate", url: PAGE }, { navTimeoutMs: 10_000 });
    const r = await runAction(c, { type: "screenshot" }, { navTimeoutMs: 10_000 });
    expect(r.ok).toBe(true);
    expect(typeof r.data).toBe("string");
    // PNG magic bytes 0x89 'P' 'N' 'G' → base64 begins with "iVBORw0KGgo"
    expect(String(r.data).startsWith("iVBORw0KGgo")).toBe(true);
  });

  it("returns ok:false for a bad selector instead of throwing", async () => {
    const c = await ctx();
    await runAction(c, { type: "navigate", url: PAGE }, { navTimeoutMs: 10_000 });
    const r = await runAction(c, { type: "click", selector: "#nope" }, { navTimeoutMs: 1000 });
    expect(r.ok).toBe(false);
    expect(r.error).toBeTruthy();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- actions`
Expected: FAIL — cannot find `runAction`.

- [ ] **Step 3: Create `apps/browser-worker/src/actions.ts`**

```ts
import type { BrowserContext, Page } from "playwright";
import type { Action, ActionResult } from "@metro/shared";

export interface ActionOptions {
  navTimeoutMs: number;
}

async function currentPage(context: BrowserContext): Promise<Page> {
  const pages = context.pages();
  return pages.length > 0 ? pages[0] : await context.newPage();
}

export async function runAction(
  context: BrowserContext,
  action: Action,
  opts: ActionOptions,
): Promise<ActionResult> {
  try {
    const page = await currentPage(context);
    switch (action.type) {
      case "navigate": {
        await page.goto(action.url, {
          waitUntil: action.waitUntil ?? "load",
          timeout: opts.navTimeoutMs,
        });
        return { ok: true, type: "navigate" };
      }
      case "click": {
        await page.click(action.selector, { timeout: opts.navTimeoutMs });
        return { ok: true, type: "click" };
      }
      case "type": {
        await page.fill(action.selector, action.text, { timeout: opts.navTimeoutMs });
        return { ok: true, type: "type" };
      }
      case "read": {
        const data =
          action.format === "html"
            ? await page.content()
            : await page.evaluate(() => document.body.innerText);
        return { ok: true, type: "read", data };
      }
      case "screenshot": {
        const buf = await page.screenshot({ fullPage: action.fullPage ?? false });
        return { ok: true, type: "screenshot", data: buf.toString("base64") };
      }
      default: {
        const _exhaustive: never = action;
        return { ok: false, type: (_exhaustive as Action).type, error: "unknown action" };
      }
    }
  } catch (err) {
    return {
      ok: false,
      type: action.type,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npm test -- actions`
Expected: 5 passed.

- [ ] **Step 5: Commit**

```bash
git add -A
git commit -m "feat(worker): add runAction for navigate/click/type/read/screenshot"
```

---

## Task 7: Worker HTTP API

**Files:**
- Create: `apps/browser-worker/src/worker-api.ts`
- Test: `apps/browser-worker/test/worker-api.test.ts`

`buildServer(deps)` returns a Fastify instance wired to a `SessionManager`, config, and pool. Routes:
- `GET /healthz` → `{ status, poolAvailable, sessions }`
- `POST /sessions` → `{ id }` (201); 429 when pool exhausted
- `POST /sessions/:id/action` → `ActionResult`; 404 unknown session; 400 invalid action
- `DELETE /sessions/:id` → 204
- `POST /screenshot` → one-shot: `{ url }` body → `{ image }` base64; ephemeral context

Uses Fastify's `.inject()` for tests — no real socket needed.

- [ ] **Step 1: Write failing test at `apps/browser-worker/test/worker-api.test.ts`**

```ts
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { BrowserPool } from "../src/browser-pool.js";
import { SessionManager } from "../src/session-mgr.js";
import { buildServer } from "../src/worker-api.js";
import { loadConfig } from "../src/config.js";
import type { FastifyInstance } from "fastify";

let app: FastifyInstance;
let pool: BrowserPool;

const config = loadConfig({ POOL_SIZE: "2", NAV_TIMEOUT_MS: "10000" });
const PAGE = "data:text/html,<html><body><h1>Hi</h1></body></html>";

beforeEach(async () => {
  pool = new BrowserPool({ poolSize: config.poolSize });
  const sessions = new SessionManager(pool, { sessionTtlMs: config.sessionTtlMs });
  app = buildServer({ config, pool, sessions });
});

afterEach(async () => {
  await app.close();
  await pool.close();
});

describe("worker-api", () => {
  it("GET /healthz reports pool availability", async () => {
    const res = await app.inject({ method: "GET", url: "/healthz" });
    expect(res.statusCode).toBe(200);
    expect(res.json().poolAvailable).toBe(2);
  });

  it("creates a session, runs an action, then deletes it", async () => {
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

    const del = await app.inject({ method: "DELETE", url: `/sessions/${id}` });
    expect(del.statusCode).toBe(204);
  });

  it("returns 404 for an unknown session", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/sessions/does-not-exist/action",
      payload: { type: "read" },
    });
    expect(res.statusCode).toBe(404);
  });

  it("returns 400 for an invalid action", async () => {
    const create = await app.inject({ method: "POST", url: "/sessions" });
    const id = create.json().id as string;
    const res = await app.inject({
      method: "POST",
      url: `/sessions/${id}/action`,
      payload: { type: "teleport" },
    });
    expect(res.statusCode).toBe(400);
  });

  it("returns 429 when the pool is exhausted", async () => {
    await app.inject({ method: "POST", url: "/sessions" });
    await app.inject({ method: "POST", url: "/sessions" });
    const third = await app.inject({ method: "POST", url: "/sessions" });
    expect(third.statusCode).toBe(429);
  });

  it("POST /screenshot returns a base64 image", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/screenshot",
      payload: { url: PAGE },
    });
    expect(res.statusCode).toBe(200);
    expect(String(res.json().image).startsWith("iVBORw0KGgo")).toBe(true);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- worker-api`
Expected: FAIL — cannot find `buildServer`.

- [ ] **Step 3: Create `apps/browser-worker/src/worker-api.ts`**

```ts
import Fastify, { type FastifyInstance } from "fastify";
import { isAction, type WorkerConfig } from "@metro/shared";
import type { BrowserPool } from "./browser-pool.js";
import type { SessionManager } from "./session-mgr.js";
import { runAction } from "./actions.js";

export interface ServerDeps {
  config: WorkerConfig;
  pool: BrowserPool;
  sessions: SessionManager;
}

export function buildServer(deps: ServerDeps): FastifyInstance {
  const { config, pool, sessions } = deps;
  const app = Fastify({ logger: false });

  app.get("/healthz", async () => ({
    status: "ok",
    poolAvailable: pool.available(),
    poolSize: pool.size(),
    sessions: sessions.count(),
  }));

  app.post("/sessions", async (_req, reply) => {
    if (pool.available() <= 0) {
      return reply.code(429).send({ error: "pool exhausted" });
    }
    const session = await sessions.create();
    return reply.code(201).send({ id: session.id });
  });

  app.post<{ Params: { id: string }; Body: unknown }>(
    "/sessions/:id/action",
    async (req, reply) => {
      const context = sessions.get(req.params.id);
      if (!context) return reply.code(404).send({ error: "session not found" });
      if (!isAction(req.body)) {
        return reply.code(400).send({ error: "invalid action" });
      }
      const result = await runAction(context, req.body, {
        navTimeoutMs: config.navTimeoutMs,
      });
      return reply.code(200).send(result);
    },
  );

  app.delete<{ Params: { id: string } }>("/sessions/:id", async (req, reply) => {
    await sessions.destroy(req.params.id);
    return reply.code(204).send();
  });

  app.post<{ Body: { url?: string; fullPage?: boolean } }>(
    "/screenshot",
    async (req, reply) => {
      const url = req.body?.url;
      if (typeof url !== "string" || url.length === 0) {
        return reply.code(400).send({ error: "url required" });
      }
      if (pool.available() <= 0) {
        return reply.code(429).send({ error: "pool exhausted" });
      }
      const context = await pool.acquire();
      try {
        const nav = await runAction(context, { type: "navigate", url }, {
          navTimeoutMs: config.navTimeoutMs,
        });
        if (!nav.ok) return reply.code(502).send({ error: nav.error });
        const shot = await runAction(
          context,
          { type: "screenshot", fullPage: req.body?.fullPage ?? false },
          { navTimeoutMs: config.navTimeoutMs },
        );
        if (!shot.ok) return reply.code(502).send({ error: shot.error });
        return reply.code(200).send({ image: shot.data });
      } finally {
        await pool.release(context);
      }
    },
  );

  return app;
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npm test -- worker-api`
Expected: 6 passed.

- [ ] **Step 5: Commit**

```bash
git add -A
git commit -m "feat(worker): add Fastify HTTP API for sessions, actions, and screenshots"
```

---

## Task 8: Server bootstrap + graceful shutdown

**Files:**
- Create: `apps/browser-worker/src/server.ts`
- Test: `apps/browser-worker/test/server.test.ts`

Wires config → pool → session manager → server, starts a TTL reaper interval, listens, and installs SIGTERM/SIGINT handlers that drain (close server, close all sessions, close pool). Exports `startWorker()` returning a `stop()` handle so it is testable without process signals.

- [ ] **Step 1: Write failing test at `apps/browser-worker/test/server.test.ts`**

```ts
import { describe, it, expect } from "vitest";
import { startWorker } from "../src/server.js";

describe("startWorker", () => {
  it("boots, serves healthz, and stops cleanly", async () => {
    const worker = await startWorker(loadEnv());
    const res = await fetch(`http://127.0.0.1:${worker.port}/healthz`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.status).toBe("ok");
    await worker.stop();
  });
});

function loadEnv() {
  return { PORT: "0", POOL_SIZE: "1", REAPER_INTERVAL_MS: "1000" };
}
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- server`
Expected: FAIL — cannot find `startWorker`.

- [ ] **Step 3: Create `apps/browser-worker/src/server.ts`**

```ts
import { loadConfig } from "./config.js";
import { BrowserPool } from "./browser-pool.js";
import { SessionManager } from "./session-mgr.js";
import { buildServer } from "./worker-api.js";

export interface RunningWorker {
  port: number;
  stop: () => Promise<void>;
}

export async function startWorker(
  env: Record<string, string | undefined> = process.env,
): Promise<RunningWorker> {
  const config = loadConfig(env);
  const pool = new BrowserPool({ poolSize: config.poolSize });
  const sessions = new SessionManager(pool, { sessionTtlMs: config.sessionTtlMs });
  const app = buildServer({ config, pool, sessions });

  const reaper = setInterval(() => {
    void sessions.reapExpired();
  }, config.reaperIntervalMs);
  reaper.unref();

  await app.listen({ host: config.host, port: config.port });
  const address = app.server.address();
  const port = typeof address === "object" && address ? address.port : config.port;

  const stop = async (): Promise<void> => {
    clearInterval(reaper);
    await app.close();
    await sessions.closeAll();
    await pool.close();
  };

  return { port, stop };
}

// Direct execution: start and wire signal handlers.
const isMain = process.argv[1]?.endsWith("server.ts") || process.argv[1]?.endsWith("server.js");
if (isMain) {
  startWorker()
    .then((worker) => {
      const shutdown = () => {
        worker.stop().then(() => process.exit(0)).catch(() => process.exit(1));
      };
      process.on("SIGTERM", shutdown);
      process.on("SIGINT", shutdown);
      // eslint-disable-next-line no-console
      console.log(`browser-worker listening on ${worker.port}`);
    })
    .catch((err) => {
      // eslint-disable-next-line no-console
      console.error("failed to start worker", err);
      process.exit(1);
    });
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npm test -- server`
Expected: 1 passed.

- [ ] **Step 5: Run the full test suite**

Run: `npm test`
Expected: all tasks' tests pass (smoke, types, config, browser-pool, session-mgr, actions, worker-api, server).

- [ ] **Step 6: Commit**

```bash
git add -A
git commit -m "feat(worker): add bootstrap with TTL reaper and graceful shutdown"
```

---

## Task 9: Container packaging + README

**Files:**
- Create: `apps/browser-worker/Dockerfile`
- Create: `apps/browser-worker/README.md`
- Modify: `.dockerignore` (create if absent)

Packaging is provisional until the the target PaaS deploy contract is confirmed (see spec open questions). Uses Playwright's official image so Chromium + system deps are preinstalled.

- [ ] **Step 1: Create `.dockerignore`**

```
node_modules
**/node_modules
**/dist
.git
*.log
```

- [ ] **Step 2: Create `apps/browser-worker/Dockerfile`**

```dockerfile
# Pin to a Playwright image whose bundled browsers match the playwright dep version.
FROM mcr.microsoft.com/playwright:v1.45.0-jammy

WORKDIR /app
ENV NODE_ENV=production

# Install workspace deps from the repo root context.
COPY package.json ./
COPY packages/shared/package.json packages/shared/package.json
COPY apps/browser-worker/package.json apps/browser-worker/package.json
RUN npm install --omit=dev

COPY packages/shared packages/shared
COPY apps/browser-worker apps/browser-worker

ENV HOST=0.0.0.0 PORT=4000
EXPOSE 4000

# tsx runs TS directly; a tsc build step can replace this once bundling is decided.
RUN npm install -g tsx@4.16.0
CMD ["tsx", "apps/browser-worker/src/server.ts"]
```

- [ ] **Step 3: Create `apps/browser-worker/README.md`**

```markdown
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
```

- [ ] **Step 4: Build the image to verify it is valid**

Run: `docker build -f apps/browser-worker/Dockerfile -t metro-browser-worker .`
Expected: build succeeds. (Skip if Docker unavailable in the dev environment; note it.)

- [ ] **Step 5: Commit**

```bash
git add -A
git commit -m "chore(worker): add Dockerfile and README for browser-worker"
```

---

## Self-Review

- **Spec coverage (P1 scope):** browser-pool ✓ (Task 4), session-mgr ✓ (Task 5),
  worker-api ✓ (Task 7), sync actions ✓ (Task 6), one-shot screenshot ✓ (Task 7),
  context-per-session isolation ✓ (Task 4 test), session reaper/reliability ✓
  (Tasks 5, 8), config ✓ (Task 3), shared types ✓ (Task 2), packaging ✓ (Task 9).
  Out of P1 scope by design (later phases): gateway/router/auth (P2), Redis +
  artifacts store (P2), async jobs + CDP proxy + quotas (P3), MCP + extraction (P4),
  SSRF/security hardening + per-tenant isolation (P5). Screenshots persist as base64
  in P1; object-store artifacts arrive in P2.
- **Placeholder scan:** no TBD/TODO; every code step has complete code; every run
  step has a command and expected output.
- **Type consistency:** `Action`, `ActionResult`, `Session`, `WorkerConfig`,
  `isAction` defined in Task 2 and used unchanged in Tasks 3–8. `BrowserPool`
  (`acquire`/`release`/`available`/`size`/`close`), `SessionManager`
  (`create`/`get`/`destroy`/`count`/`reapExpired`/`closeAll`), `runAction`,
  `buildServer`, `startWorker` names match across all tasks.

## Notes for the implementer

- Run `npx playwright install chromium` once before Task 4 or browser tests fail to launch.
- Tests use `data:` URLs — no network, no SSRF exposure. Keep it that way in P1.
- If `--no-sandbox` is undesirable in your environment, it is required inside most
  container/PaaS sandboxes; revisit when the the PaaS platform runtime is known.
- P1 keeps one shared browser with many contexts. Per-tenant dedicated browsers are
  a P5 concern; the `BrowserPool` interface does not change when that lands.
