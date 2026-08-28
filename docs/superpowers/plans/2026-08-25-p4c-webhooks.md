# Metro Browser — P4c (Webhooks) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver best-effort job-completion webhooks: a job may carry a `callbackUrl`; on `done`/`failed` the worker POSTs `{ jobId, type, state, error? }` there with retries, guarded by a minimal callback-URL SSRF check.

**Architecture:** `callbackUrl` is added to the job model (both queue impls). A pure `callback-guard` blocks private/link-local/loopback/metadata destinations; `webhook.deliverWebhook` guards then POSTs with retries (never throws). The job-runner fires it after terminal queue ops; the gateway `POST /jobs` accepts `callbackUrl`.

**Tech Stack:** TypeScript (strict), Node ≥20 (`dns/promises`, `net.isIP`, global `fetch`), Vitest.

---

## File Structure

```
packages/shared/src/jobs.ts         # MODIFY: callbackUrl on Job/JobInput (both impls)
apps/browser-worker/src/
├── callback-guard.ts               # NEW: assertSafeCallbackUrl + UnsafeCallbackError
├── webhook.ts                      # NEW: deliverWebhook (guard + retries)
├── job-runner.ts                   # MODIFY: fire webhook on done/failed
├── config.ts                       # MODIFY: webhookRetries, webhookBackoffMs
└── server.ts                       # MODIFY: thread webhook config into JobRunner
packages/shared/src/types.ts        # MODIFY: WorkerConfig webhook fields
apps/gateway/src/gateway-api.ts     # MODIFY: POST /jobs accepts callbackUrl
```

---

## Task 1: callbackUrl on the job model

**Files:**
- Modify: `packages/shared/src/jobs.ts`
- Test: `packages/shared/test/jobs.test.ts`, `packages/shared/test/jobs-redis.test.ts` (append)

- [ ] **Step 1: Append failing tests.**

To `packages/shared/test/jobs.test.ts` (inside `describe("InMemoryJobQueue", ...)`):

```ts
  it("preserves callbackUrl through the queue", async () => {
    const q = new InMemoryJobQueue();
    const job = await q.enqueue({ type: "screenshot", url: "https://x", callbackUrl: "https://cb.example/hook" });
    expect((await q.get(job.id))?.callbackUrl).toBe("https://cb.example/hook");
  });
```

To `packages/shared/test/jobs-redis.test.ts` (inside `describe("RedisJobQueue", ...)`):

```ts
  it("round-trips callbackUrl through redis", async () => {
    redis = new RedisMock();
    const q = new RedisJobQueue(redis, 3600);
    const job = await q.enqueue({ type: "pdf", url: "https://x", callbackUrl: "https://cb.example/hook" });
    expect((await q.get(job.id))?.callbackUrl).toBe("https://cb.example/hook");
  });
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm test -- shared/test/jobs jobs-redis`
Expected: FAIL — `callbackUrl` dropped.

- [ ] **Step 3: Modify `packages/shared/src/jobs.ts`**

Add `callbackUrl?: string;` to both the `Job` and `JobInput` interfaces (after `params?`).

In `InMemoryJobQueue.enqueue`, add `callbackUrl: input.callbackUrl,` to the constructed job object (alongside `params`).

In `RedisJobQueue.enqueue`, extend the `hset` object to persist it when present:

```ts
    await this.redis.hset(jobKey(job.id), {
      type: job.type,
      url: job.url,
      fullPage: job.fullPage ? "true" : "false",
      state: job.state,
      createdAt: String(job.createdAt),
      ...(job.params ? { params: JSON.stringify(job.params) } : {}),
      ...(job.callbackUrl ? { callbackUrl: job.callbackUrl } : {}),
    });
```

In `toJob`, restore it (add after the `params` line):

```ts
    callbackUrl: h.callbackUrl || undefined,
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm test -- shared/test/jobs jobs-redis`
Expected: all pass.

- [ ] **Step 5: Run the full suite**

Run: `npm test`
Expected: all pass (existing job tests unaffected; `callbackUrl` optional).

- [ ] **Step 6: Commit**

```bash
git add packages/shared/src/jobs.ts packages/shared/test/jobs.test.ts packages/shared/test/jobs-redis.test.ts
git commit -m "feat(shared): add callbackUrl to the job model"
```

---

## Task 2: Callback SSRF guard

**Files:**
- Create: `apps/browser-worker/src/callback-guard.ts`
- Test: `apps/browser-worker/test/callback-guard.test.ts`

- [ ] **Step 1: Write failing test at `apps/browser-worker/test/callback-guard.test.ts`**

```ts
import { describe, it, expect } from "vitest";
import { assertSafeCallbackUrl, UnsafeCallbackError } from "../src/callback-guard.js";

describe("assertSafeCallbackUrl", () => {
  it("allows a public http(s) URL (IP literal, no DNS)", async () => {
    await expect(assertSafeCallbackUrl("http://93.184.216.34/hook")).resolves.toBeUndefined();
  });

  it("rejects non-http(s) schemes", async () => {
    await expect(assertSafeCallbackUrl("ftp://example.com/x")).rejects.toBeInstanceOf(UnsafeCallbackError);
    await expect(assertSafeCallbackUrl("file:///etc/passwd")).rejects.toBeInstanceOf(UnsafeCallbackError);
  });

  it("blocks loopback, private, link-local, and metadata addresses", async () => {
    await expect(assertSafeCallbackUrl("http://127.0.0.1/x")).rejects.toBeInstanceOf(UnsafeCallbackError);
    await expect(assertSafeCallbackUrl("http://10.0.0.5/x")).rejects.toBeInstanceOf(UnsafeCallbackError);
    await expect(assertSafeCallbackUrl("http://172.16.0.1/x")).rejects.toBeInstanceOf(UnsafeCallbackError);
    await expect(assertSafeCallbackUrl("http://192.168.1.1/x")).rejects.toBeInstanceOf(UnsafeCallbackError);
    await expect(assertSafeCallbackUrl("http://169.254.169.254/latest/meta-data")).rejects.toBeInstanceOf(UnsafeCallbackError);
  });

  it("blocks localhost (resolves to loopback)", async () => {
    await expect(assertSafeCallbackUrl("http://localhost:9000/x")).rejects.toBeInstanceOf(UnsafeCallbackError);
  });

  it("rejects a malformed URL", async () => {
    await expect(assertSafeCallbackUrl("not a url")).rejects.toBeInstanceOf(UnsafeCallbackError);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- callback-guard`
Expected: FAIL — cannot find `assertSafeCallbackUrl`.

- [ ] **Step 3: Create `apps/browser-worker/src/callback-guard.ts`**

```ts
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

export class UnsafeCallbackError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsafeCallbackError";
  }
}

function isBlockedIp(ip: string): boolean {
  if (isIP(ip) === 4) {
    const [a, b] = ip.split(".").map(Number);
    if (a === 127) return true;                       // loopback 127/8
    if (a === 10) return true;                        // private 10/8
    if (a === 172 && b >= 16 && b <= 31) return true; // private 172.16/12
    if (a === 192 && b === 168) return true;          // private 192.168/16
    if (a === 169 && b === 254) return true;          // link-local + metadata 169.254/16
    if (a === 0) return true;                         // 0.0.0.0/8
    return false;
  }
  const lower = ip.toLowerCase();
  if (lower === "::1" || lower === "::") return true;         // loopback / unspecified
  if (lower.startsWith("fe80")) return true;                 // link-local fe80::/10
  if (lower.startsWith("fc") || lower.startsWith("fd")) return true; // ULA fc00::/7
  return false;
}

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
  const host = parsed.hostname;
  const addrs = isIP(host) ? [host] : (await lookup(host, { all: true })).map((a) => a.address);
  if (addrs.length === 0) {
    throw new UnsafeCallbackError(`callback host did not resolve: ${host}`);
  }
  for (const ip of addrs) {
    if (isBlockedIp(ip)) {
      throw new UnsafeCallbackError(`callback host resolves to a blocked address: ${host} -> ${ip}`);
    }
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npm test -- callback-guard`
Expected: all pass. (`localhost` resolves via local `dns.lookup` to `127.0.0.1`; no network.)

- [ ] **Step 5: Commit**

```bash
git add apps/browser-worker/src/callback-guard.ts apps/browser-worker/test/callback-guard.test.ts
git commit -m "feat(worker): add minimal callback-URL SSRF guard"
```

---

## Task 3: Webhook delivery

**Files:**
- Create: `apps/browser-worker/src/webhook.ts`
- Test: `apps/browser-worker/test/webhook.test.ts`

`deliverWebhook` guards the URL, then POSTs with retries; it never throws.

- [ ] **Step 1: Write failing test at `apps/browser-worker/test/webhook.test.ts`**

```ts
import { describe, it, expect, afterEach } from "vitest";
import { createServer, type Server } from "node:http";
import { deliverWebhook } from "../src/webhook.js";

let server: Server | undefined;
const hits: Array<{ body: unknown }> = [];
afterEach(() => { server?.close(); server = undefined; hits.length = 0; });

async function stub(statusSequence: number[]): Promise<string> {
  let i = 0;
  return new Promise((resolve) => {
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        hits.push({ body: body ? JSON.parse(body) : undefined });
        const status = statusSequence[Math.min(i, statusSequence.length - 1)];
        i += 1;
        res.writeHead(status).end();
      });
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server!.address();
      resolve(`http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`);
    });
  });
}

const payload = { jobId: "j1", type: "screenshot", state: "done" as const };

describe("deliverWebhook", () => {
  it("delivers the payload on a 2xx", async () => {
    const url = await stub([200]);
    await deliverWebhook(url, payload, { retries: 3, backoffMs: 1 });
    expect(hits).toHaveLength(1);
    expect(hits[0].body).toEqual(payload);
  });

  it("retries a 5xx then succeeds", async () => {
    const url = await stub([500, 200]);
    await deliverWebhook(url, payload, { retries: 3, backoffMs: 1 });
    expect(hits).toHaveLength(2);
  });

  it("gives up after retries without throwing", async () => {
    const url = await stub([500]);
    await expect(deliverWebhook(url, payload, { retries: 2, backoffMs: 1 })).resolves.toBeUndefined();
    expect(hits).toHaveLength(2);
  });

  it("skips a blocked (loopback) URL without POSTing", async () => {
    // A guaranteed-refused loopback port; the guard should block before any fetch.
    await deliverWebhook("http://127.0.0.1:1/hook", payload, { retries: 3, backoffMs: 1 });
    expect(hits).toHaveLength(0);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- webhook`
Expected: FAIL — cannot find `deliverWebhook`.

- [ ] **Step 3: Create `apps/browser-worker/src/webhook.ts`**

```ts
import { assertSafeCallbackUrl, UnsafeCallbackError } from "./callback-guard.js";

export interface WebhookPayload {
  jobId: string;
  type: string;
  state: "done" | "failed";
  error?: string;
}

export interface DeliverOptions {
  retries: number;
  backoffMs: number;
}

export async function deliverWebhook(url: string, payload: WebhookPayload, opts: DeliverOptions): Promise<void> {
  try {
    await assertSafeCallbackUrl(url);
  } catch (err) {
    // Blocked or invalid URL: skip entirely (do not retry). Best-effort.
    // eslint-disable-next-line no-console
    console.error(`webhook skipped for ${url}:`, err instanceof UnsafeCallbackError ? err.message : err);
    return;
  }

  const attempts = Math.max(1, opts.retries);
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (res.status >= 200 && res.status < 300) return;
    } catch {
      // network error → retry
    }
    if (attempt < attempts) {
      await new Promise((r) => setTimeout(r, opts.backoffMs * attempt));
    }
  }
  // eslint-disable-next-line no-console
  console.error(`webhook delivery failed after ${attempts} attempts: ${url}`);
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npm test -- webhook`
Expected: 4 passed.

- [ ] **Step 5: Commit**

```bash
git add apps/browser-worker/src/webhook.ts apps/browser-worker/test/webhook.test.ts
git commit -m "feat(worker): add best-effort webhook delivery with retries"
```

---

## Task 4: Fire the webhook from the job-runner

**Files:**
- Modify: `packages/shared/src/types.ts` (WorkerConfig)
- Modify: `apps/browser-worker/src/config.ts`
- Modify: `apps/browser-worker/src/job-runner.ts`
- Modify: `apps/browser-worker/src/server.ts`
- Test: `apps/browser-worker/test/job-runner.test.ts` (append)

- [ ] **Step 1: Add webhook fields to `WorkerConfig` in `packages/shared/src/types.ts`** (after `cdpTtlMs: number;`)

```ts
  cdpTtlMs: number;
  webhookRetries: number;
  webhookBackoffMs: number;
```

- [ ] **Step 2: Add them to `loadConfig` in `apps/browser-worker/src/config.ts`** (after `cdpTtlMs: posInt(env, "CDP_TTL_MS", 300_000),`)

```ts
    webhookRetries: posInt(env, "WEBHOOK_RETRIES", 3),
    webhookBackoffMs: posInt(env, "WEBHOOK_BACKOFF_MS", 500),
```

- [ ] **Step 3: Append a failing test to `apps/browser-worker/test/job-runner.test.ts`** (keep existing tests + imports; add `import { createServer, type Server } from "node:http";`)

```ts
describe("JobRunner webhooks", () => {
  let hookServer: Server | undefined;
  const hookHits: unknown[] = [];
  afterEach(() => { hookServer?.close(); hookServer = undefined; hookHits.length = 0; });

  async function hookStub(status = 200): Promise<string> {
    return new Promise((resolve) => {
      hookServer = createServer((req, res) => {
        let body = "";
        req.on("data", (c) => (body += c));
        req.on("end", () => { hookHits.push(body ? JSON.parse(body) : undefined); res.writeHead(status).end(); });
      });
      hookServer.listen(0, "127.0.0.1", () => {
        const addr = hookServer!.address();
        resolve(`http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`);
      });
    });
  }

  it("POSTs a done webhook after a successful job", async () => {
    pool = new BrowserPool({ poolSize: 1 });
    const queue = new InMemoryJobQueue();
    const url = await hookStub(200);
    const runner = new JobRunner({ queue, pool, navTimeoutMs: 10_000, webhookRetries: 2, webhookBackoffMs: 1 });
    const job = await queue.enqueue({ type: "screenshot", url: "data:text/html,<h1>ok</h1>", callbackUrl: url });
    await runner.tick();
    expect((await queue.get(job.id))?.state).toBe("done");
    expect(hookHits).toContainEqual({ jobId: job.id, type: "screenshot", state: "done" });
  }, 30_000);

  it("POSTs a failed webhook and still fails the job when the hook 500s", async () => {
    pool = new BrowserPool({ poolSize: 1 });
    const queue = new InMemoryJobQueue();
    const url = await hookStub(500);
    const runner = new JobRunner({ queue, pool, navTimeoutMs: 500, webhookRetries: 1, webhookBackoffMs: 1 });
    const job = await queue.enqueue({ type: "screenshot", url: "http://127.0.0.1:1/nope", callbackUrl: url });
    await runner.tick();
    expect((await queue.get(job.id))?.state).toBe("failed");
    expect((hookHits[0] as { state: string }).state).toBe("failed");
  }, 30_000);
});
```

- [ ] **Step 4: Run test to verify it fails**

Run: `npm test -- job-runner`
Expected: FAIL — no webhook fired (`hookHits` empty) / `JobRunnerDeps` lacks webhook fields.

- [ ] **Step 5: Modify `apps/browser-worker/src/job-runner.ts`**

Add imports:

```ts
import type { Job } from "@metro/shared";
import { deliverWebhook } from "./webhook.js";
```

(If `Job` is already imported from `@metro/shared` alongside `Action`, merge it into that import instead of duplicating.)

Add two fields to `JobRunnerDeps`:

```ts
  webhookRetries?: number;
  webhookBackoffMs?: number;
```

Add a private `notify` method to the `JobRunner` class:

```ts
  private async notify(job: Job, state: "done" | "failed", error?: string): Promise<void> {
    if (!job.callbackUrl) return;
    await deliverWebhook(
      job.callbackUrl,
      { jobId: job.id, type: job.type, state, error },
      { retries: this.deps.webhookRetries ?? 3, backoffMs: this.deps.webhookBackoffMs ?? 500 },
    );
  }
```

Replace the entire `tick()` method body so every terminal outcome routes through local helpers that also fire the webhook:

```ts
  async tick(): Promise<boolean> {
    if (this.deps.isDraining?.()) return false;
    const job = await this.deps.queue.dequeue();
    if (!job) return false;

    const failJob = async (msg: string): Promise<true> => {
      await this.deps.queue.fail(job.id, msg);
      await this.notify(job, "failed", msg);
      return true;
    };
    const completeJob = async (bytes: Buffer, contentType: string): Promise<true> => {
      await this.deps.queue.complete(job.id, bytes, contentType);
      await this.notify(job, "done");
      return true;
    };

    let context;
    try {
      context = await this.deps.pool.acquire();
    } catch (err) {
      return failJob(message(err));
    }

    try {
      const opts = { navTimeoutMs: this.deps.navTimeoutMs };
      const nav = await runAction(context, { type: "navigate", url: job.url }, opts);
      if (!nav.ok) return failJob(nav.error ?? "navigate failed");

      if (job.type === "scrape") {
        const ex = await runAction(
          context,
          { type: "extract", selectors: job.params?.selectors, formats: job.params?.formats },
          opts,
        );
        if (!ex.ok) return failJob(ex.error ?? "extract failed");
        return completeJob(Buffer.from(JSON.stringify(ex.data ?? {})), "application/json");
      }

      const action: Action = job.type === "pdf"
        ? { type: "pdf" }
        : { type: "screenshot", fullPage: job.fullPage ?? false };
      const res = await runAction(context, action, opts);
      if (!res.ok || typeof res.data !== "string") return failJob(res.error ?? "render failed");
      const contentType = job.type === "pdf" ? "application/pdf" : "image/png";
      return completeJob(Buffer.from(res.data, "base64"), contentType);
    } catch (err) {
      return failJob(message(err));
    } finally {
      await this.deps.pool.release(context);
    }
  }
```

(This preserves the exact existing behavior — same actions, same content types, context always released — and adds the webhook fire at each terminal point. `message` and `runAction` are already in scope.)

- [ ] **Step 6: Thread config into the runner in `apps/browser-worker/src/server.ts`**

In the redis-mode job-runner construction, add the two webhook options to the `JobRunner` deps:

```ts
      jobRunner = new JobRunner({
        queue,
        pool,
        navTimeoutMs: config.navTimeoutMs,
        isDraining: () => draining,
        webhookRetries: config.webhookRetries,
        webhookBackoffMs: config.webhookBackoffMs,
      });
```

- [ ] **Step 7: Run tests to verify they pass**

Run: `npm test -- job-runner`
Expected: all job-runner tests pass, including the two webhook tests.

- [ ] **Step 8: Run the full suite + build**

Run: `npm test`
Expected: all pass.

Run: `npm run build`
Expected: clean, exit 0.

- [ ] **Step 9: Commit**

```bash
git add apps/browser-worker/src/job-runner.ts apps/browser-worker/src/config.ts apps/browser-worker/src/server.ts packages/shared/src/types.ts apps/browser-worker/test/job-runner.test.ts
git commit -m "feat(worker): fire completion webhooks from the job-runner"
```

---

## Task 5: Gateway accepts callbackUrl

**Files:**
- Modify: `apps/gateway/src/gateway-api.ts`
- Test: `apps/gateway/test/gateway-api-jobs.test.ts` (append)

- [ ] **Step 1: Append a failing test to `apps/gateway/test/gateway-api-jobs.test.ts`** (keep existing tests + helpers; the file has `gw(queue)` building a gateway with an `InMemoryJobQueue`)

```ts
  it("forwards callbackUrl to the enqueued job", async () => {
    const queue = new InMemoryJobQueue();
    app = gw(queue);
    const submit = await app.inject({
      method: "POST",
      url: "/jobs",
      payload: { type: "screenshot", url: "https://x", callbackUrl: "https://cb.example/hook" },
    });
    expect(submit.statusCode).toBe(202);
    const id = submit.json().id as string;
    expect((await queue.get(id))?.callbackUrl).toBe("https://cb.example/hook");
  });
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- gateway-api-jobs`
Expected: FAIL — `callbackUrl` is `undefined` on the stored job (not forwarded).

- [ ] **Step 3: Modify the `POST /jobs` handler in `apps/gateway/src/gateway-api.ts`**

Add `callbackUrl` to the route's `Body` generic:

```ts
    app.post<{ Body: { type?: string; url?: string; fullPage?: boolean; selectors?: Record<string, string>; formats?: Array<"text" | "markdown">; callbackUrl?: string } }>("/jobs", async (req, reply) => {
```

Pass it to `enqueue` (add `callbackUrl: req.body?.callbackUrl` to the enqueue object):

```ts
      const job = await jobQueue.enqueue({ type: type as JobType, url, fullPage: req.body?.fullPage, params, callbackUrl: req.body?.callbackUrl });
      return reply.code(202).send({ id: job.id });
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npm test -- gateway-api-jobs`
Expected: all pass.

- [ ] **Step 5: Run the full suite + build**

Run: `npm test`
Expected: all pass.

Run: `npm run build`
Expected: clean, exit 0.

- [ ] **Step 6: Commit**

```bash
git add apps/gateway/src/gateway-api.ts apps/gateway/test/gateway-api-jobs.test.ts
git commit -m "feat(gateway): accept callbackUrl on POST /jobs"
```

---

## Self-Review

- **Spec coverage:** `callbackUrl` on the job model + both impls ✓ (Task 1); callback SSRF guard ✓ (Task 2); best-effort delivery with retries ✓ (Task 3); job-runner fires on done/failed + config + server threading ✓ (Task 4); gateway `POST /jobs` accepts `callbackUrl` ✓ (Task 5). Payload shape `{ jobId, type, state, error? }` ✓ (Tasks 3, 4).
- **Placeholder scan:** none; complete code each code step; command + expected each run step.
- **Type consistency:** `callbackUrl` added to `Job`/`JobInput` (Task 1) is read by the job-runner's `notify` (Task 4) and set by the gateway (Task 5). `UnsafeCallbackError`/`assertSafeCallbackUrl` (Task 2) used by `deliverWebhook` (Task 3), which the job-runner calls (Task 4). `WebhookPayload` shape matches what `notify` constructs and the tests assert. `WorkerConfig` gains `webhookRetries`/`webhookBackoffMs` (Task 4), threaded from `server.ts`.
- **Backward compatibility:** all additions optional; the job-runner `tick()` rewrite preserves the exact prior behavior (verified branch-by-branch: same actions, content types, release-in-finally) and only adds the webhook fire; screenshot/pdf/scrape jobs without a `callbackUrl` are unchanged.

## Notes for the implementer

- Tasks in order: 1 (model) → 2 (guard) → 3 (deliver) → 4 (fire) → 5 (gateway).
- `deliverWebhook` never throws — awaiting it in the job path is safe and keeps tests deterministic.
- The guard uses only local `dns.lookup` for `localhost`/IP-literal test hosts — no network. Do not add real external hostnames to the guard tests.
- Do not commit `*.tsbuildinfo` (already gitignored).
