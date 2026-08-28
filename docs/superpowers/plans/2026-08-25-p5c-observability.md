# Metro Browser — P5c (Observability & Load) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a trace id propagated gateway→worker with a JSON request-log line on each side, an MCP idle-session reaper, a documented crash-rate metric, and a committed manual load-test script.

**Architecture:** A shared `logLine` helper emits one-line JSON logs. The gateway assigns/forwards an `x-trace-id` (via `proxyJson`) and logs each request; the worker logs each request with the inbound/generated trace id — same id correlates both. The MCP server reaps idle sessions on a timer. A standalone Node script drives load.

**Tech Stack:** TypeScript (strict), Node ≥20, Fastify hooks, Vitest.

---

## File Structure

```
packages/shared/src/log.ts        # NEW: logLine(obj) → console.log(JSON.stringify)
packages/shared/src/index.ts      # MODIFY: export log
apps/gateway/src/proxy.ts         # MODIFY: proxyJson traceId param → x-trace-id
apps/gateway/src/gateway-api.ts   # MODIFY: onRequest traceId, onResponse log, thread traceId
apps/browser-worker/src/worker-api.ts  # MODIFY: onResponse request log with trace id
apps/mcp/src/config.ts            # MODIFY: MCP_SESSION_TTL_MS
apps/mcp/src/server.ts            # MODIFY: lastActivity + idle reaper
scripts/loadtest.mjs              # NEW: manual load driver
apps/browser-worker/README.md, apps/gateway/README.md  # docs
```

---

## Task 1: Shared logLine helper

**Files:**
- Create: `packages/shared/src/log.ts`
- Modify: `packages/shared/src/index.ts`
- Test: `packages/shared/test/log.test.ts`

- [ ] **Step 1: Write failing test at `packages/shared/test/log.test.ts`**

```ts
import { describe, it, expect, vi } from "vitest";
import { logLine } from "../src/index.js";

describe("logLine", () => {
  it("emits a single JSON line with the given fields", () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      logLine({ t: "req", app: "gateway", traceId: "abc", status: 200 });
      expect(spy).toHaveBeenCalledTimes(1);
      const parsed = JSON.parse(spy.mock.calls[0][0] as string);
      expect(parsed).toEqual({ t: "req", app: "gateway", traceId: "abc", status: 200 });
    } finally {
      spy.mockRestore();
    }
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- shared/test/log`
Expected: FAIL — cannot find `logLine`.

- [ ] **Step 3: Create `packages/shared/src/log.ts`**

```ts
export function logLine(obj: Record<string, unknown>): void {
  // eslint-disable-next-line no-console
  console.log(JSON.stringify(obj));
}
```

- [ ] **Step 4: Update `packages/shared/src/index.ts`**

Add:

```ts
export * from "./log.js";
```

- [ ] **Step 5: Run test to verify it passes**

Run: `npm test -- shared/test/log`
Expected: 1 passed.

- [ ] **Step 6: Commit**

```bash
git add packages/shared/src/log.ts packages/shared/src/index.ts packages/shared/test/log.test.ts
git commit -m "feat(shared): add logLine JSON log helper"
```

---

## Task 2: proxyJson forwards a trace id

**Files:**
- Modify: `apps/gateway/src/proxy.ts`
- Test: `apps/gateway/test/proxy.test.ts` (append)

- [ ] **Step 1: Append a failing test to `apps/gateway/test/proxy.test.ts`** (the file has a `node:http` echo stub that returns `{ method, url, token, body }`; extend it to also echo the trace header, or add a dedicated stub — below uses a fresh capture)

```ts
  it("forwards x-trace-id when a trace id is given", async () => {
    let seen: string | undefined;
    const srv = createServer((req, res) => {
      seen = req.headers["x-trace-id"] as string | undefined;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const addr = srv.address();
    const base = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
    try {
      await proxyJson(base, "POST", "/x", { a: 1 }, "tok", "trace-123");
      expect(seen).toBe("trace-123");
    } finally {
      srv.close();
    }
  });
```

(Add `import { createServer } from "node:http";` if not already imported in the file.)

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- gateway/test/proxy`
Expected: FAIL — `proxyJson` has no 6th param; `x-trace-id` is undefined.

- [ ] **Step 3: Modify `apps/gateway/src/proxy.ts`**

Add a `traceId` parameter and send the header when set:

```ts
export async function proxyJson(
  address: string,
  method: string,
  path: string,
  body: unknown,
  internalToken: string,
  traceId?: string,
): Promise<ProxyResult> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (internalToken) headers["x-internal-token"] = internalToken;
  if (traceId) headers["x-trace-id"] = traceId;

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

Run: `npm test -- gateway/test/proxy`
Expected: all proxy tests pass (existing calls omit `traceId` → no header, unchanged).

- [ ] **Step 5: Commit**

```bash
git add apps/gateway/src/proxy.ts apps/gateway/test/proxy.test.ts
git commit -m "feat(gateway): proxyJson forwards an x-trace-id header"
```

---

## Task 3: Gateway trace id + request log

**Files:**
- Modify: `apps/gateway/src/gateway-api.ts`
- Test: `apps/gateway/test/gateway-trace.test.ts`

`buildGateway` assigns a trace id per request, threads it through every
`proxyJson` call, and logs each request.

- [ ] **Step 1: Write failing test at `apps/gateway/test/gateway-trace.test.ts`**

```ts
import { describe, it, expect, afterEach } from "vitest";
import { createServer, type Server } from "node:http";
import type { FastifyInstance } from "fastify";
import type { WorkerInfo, WorkerRegistry } from "@metro/shared";
import { buildGateway } from "../src/gateway-api.js";
import { Router } from "../src/router.js";
import { InMemorySessionMap } from "../src/session-map.js";

let worker: Server | undefined;
let app: FastifyInstance | undefined;
let seenTrace: string | undefined;
afterEach(async () => { await app?.close(); app = undefined; worker?.close(); worker = undefined; seenTrace = undefined; });

async function startWorker(): Promise<string> {
  worker = createServer((req, res) => {
    seenTrace = req.headers["x-trace-id"] as string | undefined;
    if (req.method === "POST" && req.url === "/sessions") {
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "s1" }));
    } else { res.writeHead(404); res.end(); }
  });
  await new Promise<void>((r) => worker!.listen(0, "127.0.0.1", r));
  const a = worker.address();
  return `http://127.0.0.1:${typeof a === "object" && a ? a.port : 0}`;
}

function registryOf(w: WorkerInfo[]): WorkerRegistry {
  return { list: async () => w, get: async (id) => w.find((x) => x.id === id), pick: async () => w[0] };
}

async function gw(base: string): Promise<FastifyInstance> {
  const registry = registryOf([{ id: "w1", address: base, poolAvailable: 4, poolSize: 4 }]);
  const sessions = new InMemorySessionMap(60_000);
  return buildGateway({ router: new Router(registry, sessions), registry, sessions, internalToken: "tok" });
}

describe("gateway trace id", () => {
  it("forwards an inbound x-trace-id to the worker", async () => {
    const base = await startWorker();
    app = await gw(base);
    await app.inject({ method: "POST", url: "/sessions", headers: { "x-trace-id": "inbound-9" } });
    expect(seenTrace).toBe("inbound-9");
  });

  it("generates a trace id when none is supplied", async () => {
    const base = await startWorker();
    app = await gw(base);
    await app.inject({ method: "POST", url: "/sessions" });
    expect(seenTrace).toBeTruthy();
    expect(String(seenTrace).length).toBeGreaterThan(0);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- gateway-trace`
Expected: FAIL — no trace header is forwarded (`seenTrace` undefined).

- [ ] **Step 3: Modify `apps/gateway/src/gateway-api.ts`**

Add imports:

```ts
import { randomUUID } from "node:crypto";
import { logLine } from "@metro/shared";
```

Add a trace-id `onRequest` hook and a `traceOf` helper near the top of `buildGateway` (after `const app = ...`), and extend the existing metrics `onResponse` hook to log the line. First, the trace id:

```ts
  app.addHook("onRequest", async (req) => {
    (req as typeof req & { traceId?: string }).traceId =
      (req.headers["x-trace-id"] as string) || randomUUID();
  });

  const traceOf = (req: FastifyRequest): string | undefined =>
    (req as FastifyRequest & { traceId?: string }).traceId;
```

In the existing metrics `onResponse` hook, add the log line (keep the metrics calls):

```ts
  app.addHook("onResponse", async (req, reply) => {
    const route = req.routeOptions?.url ?? "unmatched";
    const status = String(reply.statusCode);
    metrics.requests.labels(route, status).inc();
    metrics.requestDuration.labels(route, status).observe(reply.elapsedTime / 1000);
    logLine({ t: "req", app: "gateway", traceId: traceOf(req), method: req.method, route, status: reply.statusCode, ms: Math.round(reply.elapsedTime) });
  });
```

Thread `traceOf(req)` into **every** `proxyJson(...)` call as the 6th argument. The call sites are in: `POST /sessions`, `POST /sessions/:id/action`, `DELETE /sessions/:id`, `POST /screenshot`, `POST /scrape`, and the `/cdp` handler (`POST /cdp` create and `DELETE /cdp/:id`). For example:

```ts
    const result = await proxyJson(worker.address, "POST", "/sessions", undefined, internalToken, traceOf(req));
```

Apply the same `, traceOf(req)` final argument to each `proxyJson` call. (Read the file and update every call site — leave all other arguments unchanged.)

- [ ] **Step 4: Run test to verify it passes**

Run: `npm test -- gateway-trace`
Expected: 2 passed.

- [ ] **Step 5: Run existing gateway suites + full suite**

Run: `npm test -- gateway-api gateway-api-auth gateway-api-saturation gateway-api-jobs gateway-api-scrape gateway-cdp gateway-tenant`
Expected: all pass (the extra hook + trace arg don't change responses).

Run: `npm test`
Expected: all pass.

- [ ] **Step 6: Commit**

```bash
git add apps/gateway/src/gateway-api.ts apps/gateway/test/gateway-trace.test.ts
git commit -m "feat(gateway): assign + propagate a trace id and log each request"
```

---

## Task 4: Worker request log with trace id

**Files:**
- Modify: `apps/browser-worker/src/worker-api.ts`
- Test: `apps/browser-worker/test/worker-api.test.ts` (append)

- [ ] **Step 1: Append a failing test to `apps/browser-worker/test/worker-api.test.ts`**

```ts
describe("worker-api request log", () => {
  it("logs a JSON line carrying the inbound trace id", async () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    const cfg = loadConfig({ POOL_SIZE: "1" });
    const p = new BrowserPool({ poolSize: cfg.poolSize });
    const s = new SessionManager(p, { sessionTtlMs: cfg.sessionTtlMs });
    const app2 = buildServer({ config: cfg, pool: p, sessions: s });
    try {
      await app2.inject({ method: "GET", url: "/healthz", headers: { "x-trace-id": "tw-7" } });
      const lines = spy.mock.calls
        .map((c) => { try { return JSON.parse(c[0] as string); } catch { return undefined; } })
        .filter((o): o is Record<string, unknown> => !!o && o.t === "req");
      expect(lines.some((o) => o.app === "worker" && o.traceId === "tw-7")).toBe(true);
    } finally {
      spy.mockRestore();
      await app2.close();
      await p.close();
    }
  });
});
```

(Add `import { vi } from "vitest";` to the file's imports if not present.)

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- worker-api`
Expected: FAIL — no worker request log line.

- [ ] **Step 3: Modify `apps/browser-worker/src/worker-api.ts`**

Add imports:

```ts
import { randomUUID } from "node:crypto";
import { logLine } from "@metro/shared";
```

Add an always-on `onResponse` hook near the top of `buildServer` (after `const app = Fastify(...)`, before or after the internal-auth hook — order doesn't matter for logging):

```ts
  app.addHook("onResponse", async (req, reply) => {
    const traceId = (req.headers["x-trace-id"] as string) || randomUUID();
    logLine({
      t: "req",
      app: "worker",
      traceId,
      method: req.method,
      route: req.routeOptions?.url ?? "unmatched",
      status: reply.statusCode,
      ms: Math.round(reply.elapsedTime),
    });
  });
```

(This is independent of the optional metrics `onResponse` hook; both may run.)

- [ ] **Step 4: Run test to verify it passes**

Run: `npm test -- worker-api`
Expected: all worker-api tests pass including the new log test.

- [ ] **Step 5: Run the full suite**

Run: `npm test`
Expected: all pass.

- [ ] **Step 6: Commit**

```bash
git add apps/browser-worker/src/worker-api.ts apps/browser-worker/test/worker-api.test.ts
git commit -m "feat(worker): log each request with the propagated trace id"
```

---

## Task 5: MCP idle-session reaper

**Files:**
- Modify: `apps/mcp/src/config.ts`, `apps/mcp/src/server.ts`
- Test: `apps/mcp/test/reaper.test.ts`

The reaper logic is extracted into a pure, testable function so it needs no HTTP/transport.

- [ ] **Step 1: Write failing test at `apps/mcp/test/reaper.test.ts`**

```ts
import { describe, it, expect } from "vitest";
import { reapIdleSessions, type Reapable } from "../src/server.js";

function entry(lastActivity: number) {
  const released: string[] = [];
  const closed: string[] = [];
  const e: Reapable = {
    lastActivity,
    release: async () => { released.push("r"); },
    close: () => { closed.push("c"); },
  };
  return { e, released, closed };
}

describe("reapIdleSessions", () => {
  it("releases + closes sessions idle past the ttl and drops them from the map", async () => {
    const map = new Map<string, Reapable>();
    const idle = entry(0);
    const fresh = entry(9_000);
    map.set("idle", idle.e);
    map.set("fresh", fresh.e);
    await reapIdleSessions(map, 5_000, () => 10_000); // now=10s, ttl=5s → idle(0) is 10s old, fresh(9s) is 1s old
    expect(map.has("idle")).toBe(false);
    expect(idle.released).toEqual(["r"]);
    expect(idle.closed).toEqual(["c"]);
    expect(map.has("fresh")).toBe(true);
    expect(fresh.released).toEqual([]);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- mcp/test/reaper`
Expected: FAIL — cannot find `reapIdleSessions`/`Reapable`.

- [ ] **Step 3: Add `MCP_SESSION_TTL_MS` to `apps/mcp/src/config.ts`**

Add `sessionTtlMs: number;` to `McpConfig`, and in `loadMcpConfig` (reuse the existing `num` helper):

```ts
    sessionTtlMs: num(env, "MCP_SESSION_TTL_MS", 300_000),
```

- [ ] **Step 4: Modify `apps/mcp/src/server.ts`**

Add the reapable interface + pure reaper (export both), give `Live` a `lastActivity`, bump it on each request, and run the reaper on a timer.

Add near the top (after imports):

```ts
export interface Reapable {
  lastActivity: number;
  release(): Promise<void>;
  close(): void;
}

export async function reapIdleSessions(
  map: Map<string, Reapable>,
  ttlMs: number,
  now: () => number = Date.now,
): Promise<void> {
  const cutoff = now() - ttlMs;
  for (const [id, live] of [...map.entries()]) {
    if (live.lastActivity <= cutoff) {
      map.delete(id);
      try { live.close(); } catch { /* ignore */ }
      await live.release().catch(() => { /* best-effort */ });
    }
  }
}
```

Change the `Live` interface to include `lastActivity: number` and a `close`/`release` shape compatible with `Reapable` — the stored object already has `transport` and `ctx`; add:

```ts
interface Live extends Reapable {
  transport: StreamableHTTPServerTransport;
  ctx: SessionContext;
}
```

When creating a session, set `lastActivity` and wire `release`/`close`:

```ts
      const live: Live = {
        transport,
        ctx,
        lastActivity: Date.now(),
        release: () => ctx.release(),
        close: () => { void transport.close?.(); },
      };
      // ...store live in the map on onsessioninitialized/here as before...
```

(Adapt to the existing session-storage flow: wherever `sessions.set(sid, { transport, ctx })` was, store the `live` object instead. Keep the existing `onclose` cleanup.)

On each `/mcp` request for an existing session, bump activity:

```ts
    if (live) live.lastActivity = Date.now();
```

Start the reaper after the map is created and clear it in `stop()`:

```ts
  const reaper = setInterval(() => {
    void reapIdleSessions(sessions as Map<string, Reapable>, config.sessionTtlMs);
  }, Math.min(Math.floor(config.sessionTtlMs / 2), 60_000));
  reaper.unref();
```

In `stop()`, add `clearInterval(reaper);` before releasing sessions.

- [ ] **Step 5: Run test to verify it passes**

Run: `npm test -- mcp/test/reaper`
Expected: 1 passed.

- [ ] **Step 6: Run the full suite + build**

Run: `npm test`
Expected: all pass (existing MCP server test — the 401/200 initialize case — still passes).

Run: `npm run build`
Expected: clean, exit 0.

- [ ] **Step 7: Commit**

```bash
git add apps/mcp/src/config.ts apps/mcp/src/server.ts apps/mcp/test/reaper.test.ts
git commit -m "feat(mcp): reap idle sessions to release orphaned gateway sessions"
```

---

## Task 6: Load-test script + docs

**Files:**
- Create: `scripts/loadtest.mjs`
- Test: `scripts/loadtest.test.ts` (smoke)
- Modify: `apps/browser-worker/README.md`, `apps/gateway/README.md`

- [ ] **Step 1: Create `scripts/loadtest.mjs`**

```js
#!/usr/bin/env node
// Manual load driver for the Metro Browser gateway. Not part of the test suite.
// Usage: node scripts/loadtest.mjs --url http://127.0.0.1:3000 --key mb_dev --conc 20 --secs 30

function parseArgs(argv) {
  const args = { url: "http://127.0.0.1:3000", key: "", conc: 20, secs: 30, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") args.help = true;
    else if (a === "--url") args.url = argv[++i];
    else if (a === "--key") args.key = argv[++i];
    else if (a === "--conc") args.conc = Number(argv[++i]);
    else if (a === "--secs") args.secs = Number(argv[++i]);
  }
  return args;
}

const USAGE = `Metro Browser load test
Usage: node scripts/loadtest.mjs [--url URL] [--key KEY] [--conc N] [--secs N]
  --url   gateway base URL (default http://127.0.0.1:3000)
  --key   API key sent as Authorization: Bearer <key>
  --conc  concurrent workers (default 20)
  --secs  duration in seconds (default 30)`;

function pct(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) { console.log(USAGE); process.exit(0); }

  const headers = { "content-type": "application/json" };
  if (args.key) headers["authorization"] = `Bearer ${args.key}`;
  const deadline = Date.now() + args.secs * 1000;
  const latencies = [];
  let ok = 0;
  let failed = 0;

  const worker = async () => {
    while (Date.now() < deadline) {
      const start = Date.now();
      try {
        const res = await fetch(`${args.url}/scrape`, {
          method: "POST",
          headers,
          body: JSON.stringify({ url: "data:text/html,<title>load</title><body>ok</body>" }),
        });
        latencies.push(Date.now() - start);
        if (res.ok) ok++; else failed++;
        await res.text();
      } catch {
        failed++;
        latencies.push(Date.now() - start);
      }
    }
  };

  const started = Date.now();
  await Promise.all(Array.from({ length: args.conc }, () => worker()));
  const elapsed = (Date.now() - started) / 1000;
  latencies.sort((a, b) => a - b);
  const total = ok + failed;

  console.log(JSON.stringify({
    url: args.url, conc: args.conc, secs: args.secs,
    total, ok, failed,
    throughputPerSec: Math.round(total / elapsed),
    p50ms: pct(latencies, 50), p95ms: pct(latencies, 95),
    errorRate: total ? Number((failed / total).toFixed(4)) : 0,
  }, null, 2));
}

main();
```

- [ ] **Step 2: Write a smoke test at `scripts/loadtest.test.ts`**

```ts
import { describe, it, expect } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

describe("loadtest.mjs", () => {
  it("prints usage and exits 0 on --help (no network)", async () => {
    const { stdout } = await run("node", ["scripts/loadtest.mjs", "--help"]);
    expect(stdout).toContain("Metro Browser load test");
    expect(stdout).toContain("--conc");
  }, 15_000);
});
```

- [ ] **Step 3: Run the smoke test**

Run: `npm test -- loadtest`
Expected: 1 passed.

- [ ] **Step 4: Confirm the vitest include picks up `scripts/loadtest.test.ts`**

The root `vitest.config.ts` uses `include: ["**/test/**/*.test.ts"]` — `scripts/loadtest.test.ts` is NOT under a `test/` dir, so it will not be collected. Move the smoke test to `scripts/test/loadtest.test.ts` instead (create the dir), keeping the same content, so vitest picks it up. Re-run: `npm test -- loadtest` → 1 passed.

- [ ] **Step 5: Document in the READMEs**

Append to `apps/gateway/README.md`:

```markdown

## Load test

A manual load driver lives at `scripts/loadtest.mjs` (Node, no deps). It fires
concurrent `POST /scrape` (a `data:` URL) at the gateway and reports throughput,
p50/p95 latency, and error rate:

    node scripts/loadtest.mjs --url http://127.0.0.1:3000 --key mb_dev_key --conc 20 --secs 30

Target scale is medium concurrency (10–100 concurrent). It is not part of the
automated test suite.

## Request tracing

Every request carries an `x-trace-id` (inbound header honored, else generated) that
the gateway forwards to the worker. Both emit a one-line JSON log
`{ t:"req", app, traceId, method, route, status, ms }`, so a gateway line and its
worker line share the same `traceId`.
```

Append to `apps/browser-worker/README.md`:

```markdown

## Crash rate & tracing

Browser crash rate is exposed via `metro_browser_relaunches_total` (Prometheus):
each post-disconnect relaunch increments it, so `rate(metro_browser_relaunches_total[5m])`
is the crash rate. Every request is logged as
`{ t:"req", app:"worker", traceId, method, route, status, ms }`, correlated with
the gateway via the propagated `x-trace-id`.
```

- [ ] **Step 6: Run the full suite + build**

Run: `npm test`
Expected: all pass (including the loadtest smoke test).

Run: `npm run build`
Expected: clean, exit 0.

- [ ] **Step 7: Commit**

```bash
git add scripts/loadtest.mjs scripts/test/loadtest.test.ts apps/gateway/README.md apps/browser-worker/README.md
git commit -m "feat: add manual load-test script and document tracing + crash-rate"
```

---

## Self-Review

- **Spec coverage:** `logLine` ✓ (Task 1); `proxyJson` trace forwarding ✓ (Task 2); gateway trace id assign/propagate/log ✓ (Task 3); worker request log ✓ (Task 4); MCP idle reaper + config ✓ (Task 5); load script + crash-rate/tracing docs ✓ (Task 6). Crash-rate documented (no new code) per spec §5.
- **Placeholder scan:** none; complete code each code step; command + expected each run step.
- **Type consistency:** `logLine` (Task 1) used by gateway (Task 3) + worker (Task 4). `proxyJson`'s new `traceId` param (Task 2) supplied by `traceOf(req)` at every gateway call site (Task 3). `Reapable`/`reapIdleSessions` (Task 5) exported from `server.ts` and unit-tested; `Live extends Reapable`. `McpConfig.sessionTtlMs` (Task 5). `req.traceId` decoration mirrors the existing `principal` cast.
- **Backward compatibility:** `proxyJson`'s `traceId` is optional (existing callers unaffected until updated in Task 3). The added `onResponse`/`onRequest` hooks don't change responses. The MCP reaper only releases genuinely idle sessions; the existing initialize test is unaffected. Vitest include path handled in Task 6 Step 4 (script test under `scripts/test/`).

## Notes for the implementer

- Tasks in order: 1 (logLine) → 2 (proxy) → 3 (gateway) → 4 (worker) → 5 (MCP) → 6 (load+docs).
- Thread `traceOf(req)` into EVERY gateway `proxyJson` call (7 sites incl. `/cdp`) so worker logs correlate on all routes.
- The MCP reaper logic is a pure exported function so it's tested without HTTP; wiring it onto a timer in `startMcp` is the only non-pure part.
- The load script and its smoke test live under `scripts/` (test under `scripts/test/` so vitest collects it).
- Do not commit `*.tsbuildinfo` (already gitignored).
