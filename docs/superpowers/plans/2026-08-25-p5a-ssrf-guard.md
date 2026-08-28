# Metro Browser — P5a (SSRF Guard) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Block SSRF to internal targets on every platform-driven navigation (session actions, one-shot screenshot/scrape, async jobs) via a single URL guard that resolves and rejects private/link-local/loopback/metadata hosts by default, with a global override and deny/allow lists.

**Architecture:** A `net-guard` module owns the one true host-safety check; the P4c callback guard is reimplemented on top of it. Enforcement is centralized in `runAction`'s `navigate` case through an injected `assertUrlAllowed` option, and the worker threads one config-built guard into every `runAction` call site.

**Tech Stack:** TypeScript (strict), Node ≥20 (`dns/promises`, `net.isIP`), Vitest.

---

## File Structure

```
apps/browser-worker/src/
├── net-guard.ts        # NEW: createUrlGuard, assertHostAllowed, isBlockedIp, BlockedUrlError
├── callback-guard.ts   # MODIFY: reimplement assertSafeCallbackUrl over net-guard
├── actions.ts          # MODIFY: ActionOptions.assertUrlAllowed; guard navigate
├── worker-api.ts       # MODIFY: build guard from config; actionOpts() for all routes
├── job-runner.ts       # MODIFY: accept guard in deps; apply in runAction options
├── config.ts           # MODIFY: ssrfAllowPrivate/ssrfDenyHosts/ssrfAllowHosts
└── server.ts           # MODIFY: build + thread the guard into the JobRunner
packages/shared/src/types.ts   # MODIFY: WorkerConfig ssrf fields
```

---

## Task 1: net-guard + fold in callback-guard

**Files:**
- Create: `apps/browser-worker/src/net-guard.ts`
- Modify: `apps/browser-worker/src/callback-guard.ts`
- Test: `apps/browser-worker/test/net-guard.test.ts`

- [ ] **Step 1: Write failing test at `apps/browser-worker/test/net-guard.test.ts`**

```ts
import { describe, it, expect } from "vitest";
import { createUrlGuard, BlockedUrlError } from "../src/net-guard.js";

const guard = (over = {}) => createUrlGuard({ allowPrivate: false, denyHosts: [], allowHosts: [], ...over });

describe("createUrlGuard", () => {
  it("allows data: and about: (no host)", async () => {
    await expect(guard().assertAllowed("data:text/html,<h1>x</h1>")).resolves.toBeUndefined();
    await expect(guard().assertAllowed("about:blank")).resolves.toBeUndefined();
  });

  it("blocks non-http(s) schemes", async () => {
    await expect(guard().assertAllowed("file:///etc/passwd")).rejects.toBeInstanceOf(BlockedUrlError);
    await expect(guard().assertAllowed("ftp://example.com")).rejects.toBeInstanceOf(BlockedUrlError);
  });

  it("blocks loopback/private/link-local/metadata and localhost and IPv6 loopback", async () => {
    const g = guard();
    for (const u of [
      "http://127.0.0.1/x", "http://10.0.0.1/x", "http://172.16.0.1/x",
      "http://192.168.1.1/x", "http://169.254.169.254/x", "http://localhost/x", "http://[::1]/x",
    ]) {
      await expect(g.assertAllowed(u)).rejects.toBeInstanceOf(BlockedUrlError);
    }
  });

  it("allows public IP literals (v4 and v6)", async () => {
    await expect(guard().assertAllowed("http://93.184.216.34/x")).resolves.toBeUndefined();
    await expect(guard().assertAllowed("http://[2606:4700:4700::1111]/x")).resolves.toBeUndefined();
  });

  it("allowPrivate lets private hosts through", async () => {
    await expect(guard({ allowPrivate: true }).assertAllowed("http://10.0.0.1/x")).resolves.toBeUndefined();
  });

  it("denyHosts blocks a listed host even if public", async () => {
    await expect(guard({ denyHosts: ["93.184.216.34"] }).assertAllowed("http://93.184.216.34/x")).rejects.toBeInstanceOf(BlockedUrlError);
  });

  it("allowHosts bypasses resolution for a listed host", async () => {
    // 127.0.0.1 would normally be blocked; allowHosts lets it through.
    await expect(guard({ allowHosts: ["127.0.0.1"] }).assertAllowed("http://127.0.0.1/x")).resolves.toBeUndefined();
  });

  it("rejects a malformed URL", async () => {
    await expect(guard().assertAllowed("not a url")).rejects.toBeInstanceOf(BlockedUrlError);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- net-guard`
Expected: FAIL — cannot find `createUrlGuard`.

- [ ] **Step 3: Create `apps/browser-worker/src/net-guard.ts`**

```ts
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

export class BlockedUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BlockedUrlError";
  }
}

export interface SsrfPolicy {
  allowPrivate: boolean;
  denyHosts: string[];
  allowHosts: string[];
}

export interface UrlGuard {
  assertAllowed(url: string): Promise<void>;
}

export function isBlockedIp(ip: string): boolean {
  if (isIP(ip) === 4) {
    const [a, b] = ip.split(".").map(Number);
    if (a === 127) return true;
    if (a === 10) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true;
    if (a === 0) return true;
    return false;
  }
  const lower = ip.toLowerCase();
  if (lower === "::1" || lower === "::") return true;
  if (lower.startsWith("fe80")) return true;
  if (lower.startsWith("fc") || lower.startsWith("fd")) return true;
  return false;
}

// The single source of truth for "is this host safe to reach".
export async function assertHostAllowed(host: string, policy: SsrfPolicy): Promise<void> {
  if (policy.allowHosts.includes(host)) return;
  if (policy.denyHosts.includes(host)) {
    throw new BlockedUrlError(`host is denied: ${host}`);
  }
  const addrs = isIP(host) ? [host] : (await lookup(host, { all: true })).map((a) => a.address);
  if (addrs.length === 0) {
    throw new BlockedUrlError(`host did not resolve: ${host}`);
  }
  if (!policy.allowPrivate) {
    for (const ip of addrs) {
      if (isBlockedIp(ip)) {
        throw new BlockedUrlError(`host resolves to a blocked address: ${host} -> ${ip}`);
      }
    }
  }
}

export function createUrlGuard(policy: SsrfPolicy): UrlGuard {
  return {
    async assertAllowed(url: string): Promise<void> {
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        throw new BlockedUrlError(`invalid url: ${url}`);
      }
      if (parsed.protocol === "data:" || parsed.protocol === "about:") return;
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new BlockedUrlError(`scheme not allowed: ${url}`);
      }
      const host = parsed.hostname.replace(/^\[/, "").replace(/\]$/, "");
      await assertHostAllowed(host, policy);
    },
  };
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npm test -- net-guard`
Expected: all pass.

- [ ] **Step 5: Reimplement `apps/browser-worker/src/callback-guard.ts` over net-guard** (keep its exported name + `UnsafeCallbackError` so `webhook.ts` and its tests are unaffected)

```ts
import { assertHostAllowed, BlockedUrlError } from "./net-guard.js";

export class UnsafeCallbackError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsafeCallbackError";
  }
}

// Webhook callbacks may never reach internal hosts, regardless of the browsing
// SSRF override. http(s) only.
export async function assertSafeCallbackUrl(url: string): Promise<void> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new UnsafeCallbackError(`invalid callback url: ${url}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new UnsafeCallbackError(`callback url must be http(s): ${url}`);
  }
  const host = parsed.hostname.replace(/^\[/, "").replace(/\]$/, "");
  try {
    await assertHostAllowed(host, { allowPrivate: false, denyHosts: [], allowHosts: [] });
  } catch (err) {
    if (err instanceof BlockedUrlError) throw new UnsafeCallbackError(err.message);
    throw err;
  }
}
```

- [ ] **Step 6: Run the callback-guard + webhook tests to confirm the refactor is behavior-preserving**

Run: `npm test -- callback-guard webhook`
Expected: all pass unchanged.

- [ ] **Step 7: Commit**

```bash
git add apps/browser-worker/src/net-guard.ts apps/browser-worker/src/callback-guard.ts apps/browser-worker/test/net-guard.test.ts
git commit -m "feat(worker): add unified SSRF url-guard and fold callback-guard onto it"
```

---

## Task 2: SSRF config

**Files:**
- Modify: `packages/shared/src/types.ts`
- Modify: `apps/browser-worker/src/config.ts`
- Test: `apps/browser-worker/test/config.test.ts` (append)

- [ ] **Step 1: Append a failing test to `apps/browser-worker/test/config.test.ts`**

```ts
describe("loadConfig ssrf", () => {
  it("defaults to blocking private (allowPrivate false) with empty lists", () => {
    const c = loadConfig({});
    expect(c.ssrfAllowPrivate).toBe(false);
    expect(c.ssrfDenyHosts).toEqual([]);
    expect(c.ssrfAllowHosts).toEqual([]);
  });

  it("parses the ssrf env", () => {
    const c = loadConfig({ SSRF_ALLOW_PRIVATE: "true", SSRF_DENY_HOSTS: "a.evil, b.evil", SSRF_ALLOW_HOSTS: "ok.internal" });
    expect(c.ssrfAllowPrivate).toBe(true);
    expect(c.ssrfDenyHosts).toEqual(["a.evil", "b.evil"]);
    expect(c.ssrfAllowHosts).toEqual(["ok.internal"]);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- browser-worker/test/config`
Expected: FAIL — fields missing.

- [ ] **Step 3: Add the fields to `WorkerConfig` in `packages/shared/src/types.ts`** (after `webhookBackoffMs: number;`)

```ts
  webhookBackoffMs: number;
  ssrfAllowPrivate: boolean;
  ssrfDenyHosts: string[];
  ssrfAllowHosts: string[];
```

- [ ] **Step 4: Add to `loadConfig` in `apps/browser-worker/src/config.ts`**

Add a comma-list helper near `num`/`posInt`:

```ts
function list(env: Env, key: string): string[] {
  return (env[key] ?? "").split(",").map((s) => s.trim()).filter((s) => s.length > 0);
}
```

Add to the returned object (after `webhookBackoffMs`):

```ts
    ssrfAllowPrivate: env.SSRF_ALLOW_PRIVATE === "true",
    ssrfDenyHosts: list(env, "SSRF_DENY_HOSTS"),
    ssrfAllowHosts: list(env, "SSRF_ALLOW_HOSTS"),
```

- [ ] **Step 5: Run test to verify it passes**

Run: `npm test -- browser-worker/test/config`
Expected: all pass.

- [ ] **Step 6: Commit**

```bash
git add packages/shared/src/types.ts apps/browser-worker/src/config.ts apps/browser-worker/test/config.test.ts
git commit -m "feat(worker): add SSRF policy config (allow-private, deny/allow lists)"
```

---

## Task 3: Guard the navigate action

**Files:**
- Modify: `apps/browser-worker/src/actions.ts`
- Test: `apps/browser-worker/test/actions.test.ts` (append)

- [ ] **Step 1: Append failing tests to `apps/browser-worker/test/actions.test.ts`** (keep existing tests + `ctx()` + `PAGE`)

```ts
  it("fails a navigate the guard rejects", async () => {
    const c = await ctx();
    const r = await runAction(
      c,
      { type: "navigate", url: "http://internal.example/x" },
      { navTimeoutMs: 5000, assertUrlAllowed: async () => { throw new Error("blocked by guard"); } },
    );
    expect(r.ok).toBe(false);
    expect(r.type).toBe("navigate");
    expect(String(r.error)).toContain("blocked by guard");
  });

  it("allows a data: navigate even with a guard present", async () => {
    const c = await ctx();
    const r = await runAction(
      c,
      { type: "navigate", url: PAGE },
      { navTimeoutMs: 10_000, assertUrlAllowed: async (u) => { if (!u.startsWith("data:")) throw new Error("blocked"); } },
    );
    expect(r.ok).toBe(true);
  });
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- actions`
Expected: FAIL — `assertUrlAllowed` ignored; the blocked navigate still returns `ok:true` (it navigates to the URL and errors differently, or succeeds).

- [ ] **Step 3: Modify `apps/browser-worker/src/actions.ts`**

Add `assertUrlAllowed` to `ActionOptions`:

```ts
export interface ActionOptions {
  navTimeoutMs: number;
  assertUrlAllowed?: (url: string) => Promise<void>;
}
```

In the `case "navigate"`, call the guard before `page.goto` (a throw is caught by `runAction`'s existing outer try/catch and returned as `{ ok:false, type:"navigate", error }`):

```ts
      case "navigate": {
        if (opts.assertUrlAllowed) await opts.assertUrlAllowed(action.url);
        await page.goto(action.url, {
          waitUntil: action.waitUntil ?? "load",
          timeout: opts.navTimeoutMs,
        });
        return { ok: true, type: "navigate" };
      }
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npm test -- actions`
Expected: all actions tests pass (existing + 2 new).

- [ ] **Step 5: Run the full suite**

Run: `npm test`
Expected: all pass (existing callers omit `assertUrlAllowed`, so behavior is unchanged for them).

- [ ] **Step 6: Commit**

```bash
git add apps/browser-worker/src/actions.ts apps/browser-worker/test/actions.test.ts
git commit -m "feat(worker): enforce the url guard in the navigate action"
```

---

## Task 4: Wire the guard into worker-api routes

**Files:**
- Modify: `apps/browser-worker/src/worker-api.ts`
- Test: `apps/browser-worker/test/worker-api.test.ts` (append)

`buildServer` builds one guard from `config` and applies it to every `runAction` call (session action, screenshot, scrape) via an `actionOpts()` helper.

- [ ] **Step 1: Append failing tests to `apps/browser-worker/test/worker-api.test.ts`**

```ts
describe("worker-api SSRF guard", () => {
  it("blocks /scrape to a private host by default", async () => {
    const cfg = loadConfig({ POOL_SIZE: "1" });
    const p = new BrowserPool({ poolSize: cfg.poolSize });
    const s = new SessionManager(p, { sessionTtlMs: cfg.sessionTtlMs });
    const app2 = buildServer({ config: cfg, pool: p, sessions: s });
    try {
      const res = await app2.inject({ method: "POST", url: "/scrape", payload: { url: "http://127.0.0.1/x" } });
      expect(res.statusCode).toBe(502);
    } finally {
      await app2.close();
      await p.close();
    }
  });

  it("allows /scrape to a data: url", async () => {
    const cfg = loadConfig({ POOL_SIZE: "1" });
    const p = new BrowserPool({ poolSize: cfg.poolSize });
    const s = new SessionManager(p, { sessionTtlMs: cfg.sessionTtlMs });
    const app2 = buildServer({ config: cfg, pool: p, sessions: s });
    try {
      const res = await app2.inject({ method: "POST", url: "/scrape", payload: { url: "data:text/html,<title>S</title><body>ok</body>" } });
      expect(res.statusCode).toBe(200);
    } finally {
      await app2.close();
      await p.close();
    }
  });

  it("blocks a session navigate to a private host", async () => {
    const cfg = loadConfig({ POOL_SIZE: "1" });
    const p = new BrowserPool({ poolSize: cfg.poolSize });
    const s = new SessionManager(p, { sessionTtlMs: cfg.sessionTtlMs });
    const app2 = buildServer({ config: cfg, pool: p, sessions: s });
    try {
      const created = await app2.inject({ method: "POST", url: "/sessions" });
      const id = created.json().id as string;
      const nav = await app2.inject({ method: "POST", url: `/sessions/${id}/action`, payload: { type: "navigate", url: "http://10.0.0.1/x" } });
      expect(nav.statusCode).toBe(200); // action endpoint returns 200 with the ActionResult
      expect(nav.json().ok).toBe(false);
      expect(String(nav.json().error)).toMatch(/blocked|denied/i);
    } finally {
      await app2.close();
      await p.close();
    }
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- worker-api`
Expected: FAIL — `/scrape` to `127.0.0.1` returns 502 only if guarded (currently it would attempt the fetch and 502 with a connection error, OR pass — confirm the new session-navigate test fails: `ok` is `true`/connection error, not a guard block).

- [ ] **Step 3: Modify `apps/browser-worker/src/worker-api.ts`**

Add the import:

```ts
import { createUrlGuard } from "./net-guard.js";
```

At the top of `buildServer` (after destructuring `deps`), build the guard and an options helper:

```ts
  const urlGuard = createUrlGuard({
    allowPrivate: config.ssrfAllowPrivate,
    denyHosts: config.ssrfDenyHosts,
    allowHosts: config.ssrfAllowHosts,
  });
  const actionOpts = () => ({
    navTimeoutMs: config.navTimeoutMs,
    assertUrlAllowed: (url: string) => urlGuard.assertAllowed(url),
  });
```

Replace the three `{ navTimeoutMs: config.navTimeoutMs }` option objects passed to `runAction` — in `POST /sessions/:id/action`, `POST /screenshot`, and `POST /scrape` — with `actionOpts()`. (Search for `navTimeoutMs: config.navTimeoutMs` and replace each `runAction(...)` options argument with `actionOpts()`.)

- [ ] **Step 4: Run test to verify it passes**

Run: `npm test -- worker-api`
Expected: all worker-api tests pass (existing + 3 new).

- [ ] **Step 5: Run the full suite**

Run: `npm test`
Expected: all pass (existing worker-api tests use `data:` URLs → allowed).

- [ ] **Step 6: Commit**

```bash
git add apps/browser-worker/src/worker-api.ts apps/browser-worker/test/worker-api.test.ts
git commit -m "feat(worker): apply the SSRF guard to session/screenshot/scrape routes"
```

---

## Task 5: Wire the guard into the job-runner

**Files:**
- Modify: `apps/browser-worker/src/job-runner.ts`
- Modify: `apps/browser-worker/src/server.ts`
- Test: `apps/browser-worker/test/job-runner.test.ts` (append)

- [ ] **Step 1: Append a failing test to `apps/browser-worker/test/job-runner.test.ts`**

```ts
  it("fails a job whose url the guard blocks", async () => {
    pool = new BrowserPool({ poolSize: 1 });
    const queue = new InMemoryJobQueue();
    const runner = new JobRunner({
      queue, pool, navTimeoutMs: 5000,
      assertUrlAllowed: async () => { throw new Error("blocked by guard"); },
    });
    const job = await queue.enqueue({ type: "screenshot", url: "http://internal.example/x" });
    await runner.tick();
    const failed = await queue.get(job.id);
    expect(failed?.state).toBe("failed");
    expect(String(failed?.error)).toContain("blocked by guard");
  }, 30_000);
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- job-runner`
Expected: FAIL — `JobRunnerDeps` has no `assertUrlAllowed`; the job doesn't fail via the guard.

- [ ] **Step 3: Modify `apps/browser-worker/src/job-runner.ts`**

Add to `JobRunnerDeps`:

```ts
  assertUrlAllowed?: (url: string) => Promise<void>;
```

In `tick()`, change the `opts` construction to include the guard:

```ts
      const opts = { navTimeoutMs: this.deps.navTimeoutMs, assertUrlAllowed: this.deps.assertUrlAllowed };
```

(The `navigate` runAction inside `tick` already uses `opts`, so the guard now applies to job navigations; a block returns `nav.ok === false` → the existing `failJob(nav.error ...)` path fires, which also notifies the webhook.)

- [ ] **Step 4: Run test to verify it passes**

Run: `npm test -- job-runner`
Expected: all job-runner tests pass (existing + the guard test).

- [ ] **Step 5: Thread the guard into the runner in `apps/browser-worker/src/server.ts`**

Add the import:

```ts
import { createUrlGuard } from "./net-guard.js";
```

Build one guard from config near the top of `startWorker` (after `loadConfig`):

```ts
  const urlGuard = createUrlGuard({
    allowPrivate: config.ssrfAllowPrivate,
    denyHosts: config.ssrfDenyHosts,
    allowHosts: config.ssrfAllowHosts,
  });
```

Pass it into the `JobRunner` construction (in the redis/jobsEnabled block):

```ts
      jobRunner = new JobRunner({
        queue,
        pool,
        navTimeoutMs: config.navTimeoutMs,
        isDraining: () => draining,
        webhookRetries: config.webhookRetries,
        webhookBackoffMs: config.webhookBackoffMs,
        assertUrlAllowed: (url) => urlGuard.assertAllowed(url),
      });
```

(The worker's HTTP routes build their own guard inside `buildServer` from the same config — this `server.ts` guard is only for the job-runner. Both read identical policy.)

- [ ] **Step 6: Run the full suite + build**

Run: `npm test`
Expected: all pass.

Run: `npm run build`
Expected: clean, exit 0.

- [ ] **Step 7: Commit**

```bash
git add apps/browser-worker/src/job-runner.ts apps/browser-worker/src/server.ts apps/browser-worker/test/job-runner.test.ts
git commit -m "feat(worker): apply the SSRF guard to async jobs"
```

---

## Self-Review

- **Spec coverage:** unified guard + fold callback ✓ (Task 1); config ✓ (Task 2); navigate enforcement ✓ (Task 3); session/screenshot/scrape routes ✓ (Task 4); jobs ✓ (Task 5). Block-by-default, allowPrivate override, deny/allow lists, data:/about: allowed, non-http(s) blocked — all covered. CDP + rebinding explicitly out of scope per the spec.
- **Placeholder scan:** none; complete code each code step; command + expected each run step.
- **Type consistency:** `createUrlGuard`/`SsrfPolicy`/`BlockedUrlError`/`assertHostAllowed`/`isBlockedIp` (Task 1) used by `callback-guard` (Task 1), `worker-api` (Task 4), and `server.ts` (Task 5). `ActionOptions.assertUrlAllowed` (Task 3) supplied by `worker-api`'s `actionOpts()` (Task 4) and the `job-runner` (Task 5). `WorkerConfig` gains `ssrf*` (Task 2), read by Tasks 4 + 5. `UnsafeCallbackError` kept (Task 1) so `webhook.ts` is untouched.
- **Backward compatibility:** `ActionOptions.assertUrlAllowed` and `JobRunnerDeps.assertUrlAllowed` are optional → existing direct `runAction`/`JobRunner` tests unaffected. `buildServer` builds the guard from config with safe defaults; every browser navigation in the existing suite uses `data:` (allowed), so block-by-default causes no regressions. `callback-guard` keeps its public API.

## Notes for the implementer

- Tasks in order: 1 (guard) → 2 (config) → 3 (navigate) → 4 (routes) → 5 (jobs).
- `data:` and `about:` must always pass — the whole test suite and inline-HTML rendering depend on it.
- A blocked navigate is a clean `{ ok:false }` ActionResult (caught by `runAction`), which surfaces as 502 on one-shot routes, `ok:false` on the session-action route, and a failed job.
- CDP navigations remain unguarded by design (documented); do not attempt to guard them here.
- Do not commit `*.tsbuildinfo` (already gitignored).
