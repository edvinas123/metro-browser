# Metro Browser — P4a (Extraction) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add content extraction — selector fields, readability text, and HTML→markdown — as an `extract` action, a synchronous gateway `POST /scrape`, and a `scrape` async job type.

**Architecture:** A pure `extractReadable(html, url)` (linkedom + @mozilla/readability + turndown) does the heavy lifting Node-side, offline-testable. The `extract` action combines it with Playwright-locator field extraction. `/scrape` is a one-shot ephemeral-context flow mirroring `/screenshot`; the `scrape` job type reuses the P3a queue with an added `params` field, storing JSON results.

**Tech Stack:** TypeScript (strict), Node ≥20, Playwright, linkedom, @mozilla/readability, turndown, Vitest.

---

## File Structure

```
apps/browser-worker/
├── package.json          # MODIFY: add @mozilla/readability, linkedom, turndown, @types/turndown
└── src/
    ├── extract.ts        # NEW: extractReadable(html,url) — readability + markdown (pure)
    ├── actions.ts        # MODIFY: "extract" action case
    ├── worker-api.ts     # MODIFY: POST /scrape one-shot
    └── job-runner.ts     # MODIFY: "scrape" branch
packages/shared/src/
├── types.ts              # MODIFY: "extract" in Action union + ACTION_TYPES
└── jobs.ts               # MODIFY: "scrape" JobType + params (both impls)
apps/gateway/src/
└── gateway-api.ts        # MODIFY: POST /scrape; POST /jobs accepts scrape + params
```

---

## Task 1: extractReadable (pure readability + markdown)

**Files:**
- Modify: `apps/browser-worker/package.json`
- Create: `apps/browser-worker/src/extract.ts`
- Test: `apps/browser-worker/test/extract.test.ts`

- [ ] **Step 1: Add deps to `apps/browser-worker/package.json`**

Add to `dependencies`: `"@mozilla/readability": "^0.5.0"`, `"linkedom": "^0.18.0"`, `"turndown": "^7.2.0"`. Add to `devDependencies`: `"@types/turndown": "^5.0.4"`. Run `npm install` from the repo root (expected: installs cleanly).

- [ ] **Step 2: Write failing test at `apps/browser-worker/test/extract.test.ts`**

```ts
import { describe, it, expect } from "vitest";
import { extractReadable } from "../src/extract.js";

const ARTICLE = `<!doctype html><html><head><title>The Title</title></head><body>
<article>
  <h1>Main Heading</h1>
  <p>${"This is a substantial paragraph of article content. ".repeat(20)}</p>
  <p>${"A second meaningful paragraph so readability detects an article. ".repeat(20)}</p>
</article>
</body></html>`;

describe("extractReadable", () => {
  it("extracts title, text, and markdown from an article", () => {
    const r = extractReadable(ARTICLE, "https://example.com/post");
    expect(r.title).toContain("Title");
    expect(r.text).toContain("substantial paragraph");
    expect(r.markdown).toContain("Main Heading");
    expect(r.markdown.length).toBeGreaterThan(0);
  });

  it("falls back to the body when there is no article", () => {
    const r = extractReadable("<html><head><title>T</title></head><body><div>hello world</div></body></html>", "https://x");
    expect(r.title).toBe("T");
    expect(r.text).toContain("hello world");
    expect(typeof r.markdown).toBe("string");
  });
});
```

- [ ] **Step 3: Run test to verify it fails**

Run: `npm test -- extract`
Expected: FAIL — cannot find `extractReadable`.

- [ ] **Step 4: Create `apps/browser-worker/src/extract.ts`**

```ts
import { parseHTML } from "linkedom";
import { Readability } from "@mozilla/readability";
import TurndownService from "turndown";

export interface Readable {
  title: string;
  text: string;
  markdown: string;
}

const turndown = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced" });

// Pure extraction: parse HTML, pull the main article via readability, and
// convert it to markdown. `url` is reserved for future base-URL resolution.
export function extractReadable(html: string, url: string): Readable {
  void url;
  const { document } = parseHTML(html);
  try {
    // Readability mutates the document; clone-free single parse is fine here.
    const article = new Readability(document as unknown as Document).parse();
    if (article && article.content) {
      return {
        title: (article.title ?? document.title ?? "").trim(),
        text: (article.textContent ?? "").trim(),
        markdown: turndown.turndown(article.content).trim(),
      };
    }
  } catch {
    // fall through to the body fallback
  }
  const bodyHtml = document.body?.innerHTML ?? "";
  return {
    title: (document.title ?? "").trim(),
    text: (document.body?.textContent ?? "").trim(),
    markdown: turndown.turndown(bodyHtml).trim(),
  };
}
```

- [ ] **Step 5: Run test to verify it passes**

Run: `npm test -- extract`
Expected: 2 passed. If readability does not detect the article (returns null) and the first test fails, increase the paragraph repetition in the test's `ARTICLE` fixture — readability has a minimum content-length threshold — but do not change `extract.ts`.

- [ ] **Step 6: Run build to confirm types resolve**

Run: `npm run build`
Expected: clean, exit 0. (linkedom's document is cast to `Document` for Readability.)

- [ ] **Step 7: Commit**

```bash
git add apps/browser-worker/src/extract.ts apps/browser-worker/test/extract.test.ts apps/browser-worker/package.json package-lock.json
git commit -m "feat(worker): add extractReadable (readability text + markdown)"
```

---

## Task 2: extract action

**Files:**
- Modify: `packages/shared/src/types.ts`
- Modify: `apps/browser-worker/src/actions.ts`
- Test: `apps/browser-worker/test/actions.test.ts` (append)

- [ ] **Step 1: Append a failing test to `apps/browser-worker/test/actions.test.ts`** (keep existing tests + the `ctx()` helper)

```ts
  it("extracts fields, text, and markdown", async () => {
    const c = await ctx();
    const PAGE = "data:text/html,<html><head><title>Doc</title></head><body><article><h1 id=t>Heading</h1><p>Body text here that is reasonably long for extraction.</p></article><span class=v>value-x</span></body></html>";
    await runAction(c, { type: "navigate", url: PAGE }, { navTimeoutMs: 10_000 });
    const r = await runAction(
      c,
      { type: "extract", selectors: { heading: "#t", val: ".v", missing: "#none" } },
      { navTimeoutMs: 10_000 },
    );
    expect(r.ok).toBe(true);
    const data = r.data as { title: string; text?: string; markdown?: string; fields?: Record<string, string | null> };
    expect(data.fields?.heading).toBe("Heading");
    expect(data.fields?.val).toBe("value-x");
    expect(data.fields?.missing).toBeNull();
    expect(String(data.text)).toContain("Body text");
    expect(typeof data.markdown).toBe("string");
  });
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- actions`
Expected: FAIL — `extract` falls into the exhaustive default (`ok:false`).

- [ ] **Step 3: Add `extract` to the `Action` union and `ACTION_TYPES` in `packages/shared/src/types.ts`**

Add this member to the `Action` union (after `pdf`):

```ts
  | { type: "pdf" }
  | { type: "extract"; selectors?: Record<string, string>; formats?: Array<"text" | "markdown"> };
```

Add `"extract"` to the `ACTION_TYPES` set:

```ts
const ACTION_TYPES: ReadonlySet<string> = new Set([
  "navigate", "click", "type", "read", "screenshot", "pdf", "extract",
]);
```

- [ ] **Step 4: Handle `extract` in `apps/browser-worker/src/actions.ts`**

Add the import at the top:

```ts
import { extractReadable } from "./extract.js";
```

Add a `case "extract"` before the `default` branch:

```ts
      case "extract": {
        const formats = action.formats ?? ["text", "markdown"];
        const readable = extractReadable(await page.content(), page.url());
        const data: {
          url: string;
          title: string;
          text?: string;
          markdown?: string;
          fields?: Record<string, string | null>;
        } = { url: page.url(), title: readable.title };
        if (formats.includes("text")) data.text = readable.text;
        if (formats.includes("markdown")) data.markdown = readable.markdown;
        if (action.selectors) {
          const fields: Record<string, string | null> = {};
          for (const [field, sel] of Object.entries(action.selectors)) {
            const loc = page.locator(sel).first();
            fields[field] = (await loc.count()) > 0 ? ((await loc.textContent())?.trim() ?? null) : null;
          }
          data.fields = fields;
        }
        return { ok: true, type: "extract", data };
      }
```

- [ ] **Step 5: Run test to verify it passes**

Run: `npm test -- actions`
Expected: all actions tests pass including the extract test.

- [ ] **Step 6: Run the full suite**

Run: `npm test`
Expected: all pass (the shared `isAction` test still passes; `extract` is additive).

- [ ] **Step 7: Commit**

```bash
git add packages/shared/src/types.ts apps/browser-worker/src/actions.ts apps/browser-worker/test/actions.test.ts
git commit -m "feat(worker): add extract action (selectors + readable text/markdown)"
```

---

## Task 3: Worker one-shot /scrape

**Files:**
- Modify: `apps/browser-worker/src/worker-api.ts`
- Test: `apps/browser-worker/test/worker-api.test.ts` (append)

- [ ] **Step 1: Append a failing test to `apps/browser-worker/test/worker-api.test.ts`** (keep existing tests + imports)

```ts
describe("worker /scrape", () => {
  it("scrapes a page and returns extracted data", async () => {
    const cfg = loadConfig({ POOL_SIZE: "1" });
    const p = new BrowserPool({ poolSize: cfg.poolSize });
    const s = new SessionManager(p, { sessionTtlMs: cfg.sessionTtlMs });
    const app2 = buildServer({ config: cfg, pool: p, sessions: s });
    try {
      const res = await app2.inject({
        method: "POST",
        url: "/scrape",
        payload: { url: "data:text/html,<title>S</title><body><h1 id=h>Hello</h1></body>", selectors: { h: "#h" } },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().ok).toBe(true);
      expect(res.json().data.fields.h).toBe("Hello");
    } finally {
      await app2.close();
      await p.close();
    }
  });

  it("returns 400 when url is missing", async () => {
    const cfg = loadConfig({ POOL_SIZE: "1" });
    const p = new BrowserPool({ poolSize: cfg.poolSize });
    const s = new SessionManager(p, { sessionTtlMs: cfg.sessionTtlMs });
    const app2 = buildServer({ config: cfg, pool: p, sessions: s });
    try {
      const res = await app2.inject({ method: "POST", url: "/scrape", payload: {} });
      expect(res.statusCode).toBe(400);
    } finally {
      await app2.close();
      await p.close();
    }
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- worker-api`
Expected: FAIL — `/scrape` 404.

- [ ] **Step 3: Add the `/scrape` route in `apps/browser-worker/src/worker-api.ts`**

Add after the `/screenshot` route (it uses the same `draining()`, `pool`, `isExhausted`, `runAction`, `config` in scope):

```ts
  app.post<{ Body: { url?: string; selectors?: Record<string, string>; formats?: Array<"text" | "markdown"> } }>(
    "/scrape",
    async (req, reply) => {
      if (draining()) return reply.code(503).send({ error: "draining" });
      const url = req.body?.url;
      if (typeof url !== "string" || url.length === 0) {
        return reply.code(400).send({ error: "url required" });
      }
      let context;
      try {
        context = await pool.acquire();
      } catch (err) {
        if (isExhausted(err)) return reply.code(429).send({ error: "pool exhausted" });
        throw err;
      }
      try {
        const nav = await runAction(context, { type: "navigate", url }, { navTimeoutMs: config.navTimeoutMs });
        if (!nav.ok) return reply.code(502).send({ error: nav.error });
        const ex = await runAction(
          context,
          { type: "extract", selectors: req.body?.selectors, formats: req.body?.formats },
          { navTimeoutMs: config.navTimeoutMs },
        );
        if (!ex.ok) return reply.code(502).send({ error: ex.error });
        return reply.code(200).send({ ok: true, data: ex.data });
      } finally {
        await pool.release(context);
      }
    },
  );
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npm test -- worker-api`
Expected: all worker-api tests pass including the two new scrape tests.

- [ ] **Step 5: Run the full suite**

Run: `npm test`
Expected: all pass.

- [ ] **Step 6: Commit**

```bash
git add apps/browser-worker/src/worker-api.ts apps/browser-worker/test/worker-api.test.ts
git commit -m "feat(worker): add one-shot /scrape endpoint"
```

---

## Task 4: Gateway /scrape

**Files:**
- Modify: `apps/gateway/src/gateway-api.ts`
- Test: `apps/gateway/test/gateway-api-scrape.test.ts`

- [ ] **Step 1: Write failing test at `apps/gateway/test/gateway-api-scrape.test.ts`**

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

function startStub(): Promise<string> {
  return new Promise((resolve) => {
    worker = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        if (req.method === "POST" && req.url === "/scrape") {
          const parsed = body ? JSON.parse(body) : {};
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, data: { url: parsed.url, title: "T", text: "hi", fields: {} } }));
        } else {
          res.writeHead(404); res.end();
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

function registryOf(w: WorkerInfo[]): WorkerRegistry {
  return { list: async () => w, get: async (id) => w.find((x) => x.id === id), pick: async () => w.find((x) => x.poolAvailable > 0) };
}

beforeEach(async () => {
  await startStub();
  const registry = registryOf([{ id: "w1", address: workerBase, poolAvailable: 4, poolSize: 4 }]);
  const sessions = new InMemorySessionMap(60_000);
  app = buildGateway({ router: new Router(registry, sessions), registry, sessions, internalToken: "tok" });
});

afterEach(async () => { await app.close(); worker.close(); });

describe("gateway /scrape", () => {
  it("proxies a scrape and returns data", async () => {
    const res = await app.inject({ method: "POST", url: "/scrape", payload: { url: "https://x", selectors: { a: "#a" } } });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.title).toBe("T");
  });

  it("returns 400 when url is missing", async () => {
    const res = await app.inject({ method: "POST", url: "/scrape", payload: {} });
    expect(res.statusCode).toBe(400);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- gateway-api-scrape`
Expected: FAIL — `/scrape` 404.

- [ ] **Step 3: Add the `/scrape` route in `apps/gateway/src/gateway-api.ts`**

Add after the `/screenshot` route (uses `consumeRps`, `router`, `handleNoWorker`, `proxyJson`, `internalToken` already in scope):

```ts
  app.post<{ Body: { url?: string; selectors?: Record<string, string>; formats?: Array<"text" | "markdown"> } }>(
    "/scrape",
    async (req, reply) => {
      if (!(await consumeRps(req, reply))) return;
      const url = req.body?.url;
      if (typeof url !== "string" || url.length === 0) {
        return reply.code(400).send({ error: "url required" });
      }
      let worker;
      try {
        worker = await router.pickWorker();
      } catch (err) {
        if (handleNoWorker(err, reply)) return;
        throw err;
      }
      const result = await proxyJson(worker.address, "POST", "/scrape", req.body, internalToken);
      return reply.code(result.status).send(result.json);
    },
  );
```

Note: this route is created unconditionally (like `/sessions`), so it is covered by the auth hook (not in the PUBLIC set). The test omits an authenticator, so auth is disabled there — matching the existing `/screenshot`/`/sessions` test pattern.

- [ ] **Step 4: Run test to verify it passes**

Run: `npm test -- gateway-api-scrape`
Expected: 2 passed.

- [ ] **Step 5: Run existing gateway suites + full suite**

Run: `npm test -- gateway-api gateway-api-auth gateway-api-saturation gateway-api-jobs`
Expected: all pass.

Run: `npm test`
Expected: all pass.

- [ ] **Step 6: Commit**

```bash
git add apps/gateway/src/gateway-api.ts apps/gateway/test/gateway-api-scrape.test.ts
git commit -m "feat(gateway): add /scrape endpoint proxying to the worker"
```

---

## Task 5: scrape job type + params in the queue

**Files:**
- Modify: `packages/shared/src/jobs.ts`
- Test: `packages/shared/test/jobs.test.ts` and `packages/shared/test/jobs-redis.test.ts` (append)

- [ ] **Step 1: Append failing tests.**

To `packages/shared/test/jobs.test.ts` (inside `describe("InMemoryJobQueue", ...)`):

```ts
  it("preserves scrape params through the queue", async () => {
    const q = new InMemoryJobQueue();
    const job = await q.enqueue({ type: "scrape", url: "https://x", params: { selectors: { a: "#a" }, formats: ["markdown"] } });
    const got = await q.get(job.id);
    expect(got?.type).toBe("scrape");
    expect(got?.params).toEqual({ selectors: { a: "#a" }, formats: ["markdown"] });
  });
```

To `packages/shared/test/jobs-redis.test.ts` (inside `describe("RedisJobQueue", ...)`):

```ts
  it("round-trips scrape params through redis", async () => {
    redis = new RedisMock();
    const q = new RedisJobQueue(redis, 3600);
    const job = await q.enqueue({ type: "scrape", url: "https://x", params: { selectors: { a: "#a" }, formats: ["text"] } });
    const got = await q.get(job.id);
    expect(got?.type).toBe("scrape");
    expect(got?.params).toEqual({ selectors: { a: "#a" }, formats: ["text"] });
  });
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm test -- shared/test/jobs jobs-redis`
Expected: FAIL — `scrape` not an allowed `JobType` / `params` missing.

- [ ] **Step 3: Modify `packages/shared/src/jobs.ts`**

Change `JobType` and add `params` to `Job` and `JobInput`:

```ts
export type JobType = "screenshot" | "pdf" | "scrape";

export interface JobParams {
  selectors?: Record<string, string>;
  formats?: Array<"text" | "markdown">;
}

export interface Job {
  id: string;
  type: JobType;
  url: string;
  fullPage?: boolean;
  params?: JobParams;
  state: JobState;
  createdAt: number;
  resultContentType?: string;
  error?: string;
}

export interface JobInput {
  type: JobType;
  url: string;
  fullPage?: boolean;
  params?: JobParams;
}
```

In `InMemoryJobQueue.enqueue`, copy `params`:

```ts
    const job: Job = {
      id: randomUUID(),
      type: input.type,
      url: input.url,
      fullPage: input.fullPage,
      params: input.params,
      state: "queued",
      createdAt: this.now(),
    };
```

In `RedisJobQueue`:
- In `enqueue`, after the existing `hset`, persist params when present:

```ts
    await this.redis.hset(jobKey(job.id), {
      type: job.type,
      url: job.url,
      fullPage: job.fullPage ? "true" : "false",
      state: job.state,
      createdAt: String(job.createdAt),
      ...(job.params ? { params: JSON.stringify(job.params) } : {}),
    });
```

- In `toJob`, parse params when present:

```ts
function toJob(id: string, h: Record<string, string>): Job | undefined {
  if (!h.type) return undefined;
  return {
    id,
    type: h.type as JobType,
    url: h.url,
    fullPage: h.fullPage === "true",
    params: h.params ? (JSON.parse(h.params) as JobParams) : undefined,
    state: h.state as JobState,
    createdAt: Number(h.createdAt),
    resultContentType: h.resultContentType || undefined,
    error: h.error || undefined,
  };
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm test -- shared/test/jobs jobs-redis`
Expected: all pass.

- [ ] **Step 5: Run the full suite**

Run: `npm test`
Expected: all pass (existing job tests unaffected; `params` optional).

- [ ] **Step 6: Commit**

```bash
git add packages/shared/src/jobs.ts packages/shared/test/jobs.test.ts packages/shared/test/jobs-redis.test.ts
git commit -m "feat(shared): add scrape job type and params to the queue"
```

---

## Task 6: job-runner scrape + gateway /jobs scrape + e2e

**Files:**
- Modify: `apps/browser-worker/src/job-runner.ts`
- Modify: `apps/gateway/src/gateway-api.ts`
- Test: `apps/browser-worker/test/job-runner.test.ts` (append), `apps/gateway/test/scrape-job.e2e.test.ts`

- [ ] **Step 1: Append a failing test to `apps/browser-worker/test/job-runner.test.ts`** (keep existing tests)

```ts
  it("processes a scrape job to done with a JSON result", async () => {
    pool = new BrowserPool({ poolSize: 1 });
    const queue = new InMemoryJobQueue();
    const runner = new JobRunner({ queue, pool, navTimeoutMs: 10_000 });
    const job = await queue.enqueue({
      type: "scrape",
      url: "data:text/html,<title>J</title><body><h1 id=h>Hey</h1></body>",
      params: { selectors: { h: "#h" }, formats: ["text"] },
    });
    await runner.tick();
    const done = await queue.get(job.id);
    expect(done?.state).toBe("done");
    const result = await queue.getResult(job.id);
    expect(result?.contentType).toBe("application/json");
    const data = JSON.parse(result!.bytes.toString("utf8"));
    expect(data.fields.h).toBe("Hey");
  }, 30_000);
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- job-runner`
Expected: FAIL — scrape job produces no valid result (runner treats it as screenshot).

- [ ] **Step 3: Add a `scrape` branch in `apps/browser-worker/src/job-runner.ts`**

In `tick()`, after the `nav` success check and before the existing screenshot/pdf `action` construction, add:

```ts
      if (job.type === "scrape") {
        const ex = await runAction(
          context,
          { type: "extract", selectors: job.params?.selectors, formats: job.params?.formats },
          opts,
        );
        if (!ex.ok) {
          await this.deps.queue.fail(job.id, ex.error ?? "extract failed");
          return true;
        }
        await this.deps.queue.complete(job.id, Buffer.from(JSON.stringify(ex.data ?? {})), "application/json");
        return true;
      }
```

(The `Action` import already exists; `extract` is now a valid `Action` variant.)

- [ ] **Step 4: Run test to verify it passes**

Run: `npm test -- job-runner`
Expected: all job-runner tests pass including the scrape one.

- [ ] **Step 5: Update `POST /jobs` in `apps/gateway/src/gateway-api.ts` to accept `scrape` + params**

Replace the type-validation + enqueue portion of the `POST /jobs` handler:

```ts
      const type = req.body?.type;
      if (type !== "screenshot" && type !== "pdf" && type !== "scrape") {
        return reply.code(400).send({ error: "invalid job type" });
      }
      const url = req.body?.url;
      if (typeof url !== "string" || url.length === 0) {
        return reply.code(400).send({ error: "url required" });
      }
      const params =
        type === "scrape"
          ? { selectors: req.body?.selectors, formats: req.body?.formats }
          : undefined;
      const job = await jobQueue.enqueue({ type, url, fullPage: req.body?.fullPage, params });
      return reply.code(202).send({ id: job.id });
```

Update the route's `Body` generic to include the scrape fields:

```ts
    app.post<{ Body: { type?: string; url?: string; fullPage?: boolean; selectors?: Record<string, string>; formats?: Array<"text" | "markdown"> } }>("/jobs", async (req, reply) => {
```

- [ ] **Step 6: Write the e2e at `apps/gateway/test/scrape-job.e2e.test.ts`**

```ts
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { InMemoryJobQueue } from "@metro/shared";
import { JobRunner } from "@metro/browser-worker/src/job-runner.js";
import { BrowserPool } from "@metro/browser-worker/src/browser-pool.js";
import { StaticWorkerRegistry } from "../src/static-registry.js";
import { InMemorySessionMap } from "../src/session-map.js";
import { Router } from "../src/router.js";
import { buildGateway } from "../src/gateway-api.js";
import type { FastifyInstance } from "fastify";

let pool: BrowserPool;
let runner: JobRunner;
let app: FastifyInstance;

beforeAll(async () => {
  const queue = new InMemoryJobQueue();
  pool = new BrowserPool({ poolSize: 1 });
  runner = new JobRunner({ queue, pool, navTimeoutMs: 15_000 });
  runner.start(100);
  const registry = new StaticWorkerRegistry([]);
  const sessions = new InMemorySessionMap(60_000);
  app = buildGateway({ router: new Router(registry, sessions), registry, sessions, internalToken: "tok", jobQueue: queue });
}, 60_000);

afterAll(async () => { runner.stop(); await app?.close(); await pool?.close(); });

describe("scrape job e2e", () => {
  it("enqueues a scrape job and returns JSON extracted data", async () => {
    const submit = await app.inject({
      method: "POST",
      url: "/jobs",
      payload: { type: "scrape", url: "data:text/html,<title>E</title><body><h1 id=h>Yo</h1></body>", selectors: { h: "#h" } },
    });
    expect(submit.statusCode).toBe(202);
    const id = submit.json().id as string;

    const deadline = Date.now() + 30_000;
    let state = "queued";
    while (Date.now() < deadline) {
      state = (await app.inject({ method: "GET", url: `/jobs/${id}` })).json().state;
      if (state === "done" || state === "failed") break;
      await new Promise((r) => setTimeout(r, 150));
    }
    expect(state).toBe("done");

    const result = await app.inject({ method: "GET", url: `/jobs/${id}/result` });
    expect(result.statusCode).toBe(200);
    expect(result.headers["content-type"]).toContain("application/json");
    expect(JSON.parse(result.rawPayload.toString("utf8")).fields.h).toBe("Yo");
  }, 40_000);
});
```

- [ ] **Step 7: Run the new tests + full suite + build**

Run: `npm test -- job-runner scrape-job.e2e gateway-api-jobs`
Expected: all pass.

Run: `npm test`
Expected: all pass.

Run: `npm run build`
Expected: clean, exit 0.

- [ ] **Step 8: Commit**

```bash
git add apps/browser-worker/src/job-runner.ts apps/gateway/src/gateway-api.ts apps/browser-worker/test/job-runner.test.ts apps/gateway/test/scrape-job.e2e.test.ts
git commit -m "feat: run scrape as an async job end to end"
```

---

## Self-Review

- **Spec coverage:** `extractReadable` ✓ (Task 1); `extract` action with selectors + text + markdown ✓ (Task 2); sync `/scrape` worker ✓ (Task 3) + gateway ✓ (Task 4); `scrape` job type + `params` ✓ (Task 5); job-runner scrape + gateway `/jobs` scrape + e2e ✓ (Task 6). All three outputs, both surfaces, Node-side libs — covered.
- **Placeholder scan:** none; each code step has complete code; each run step a command + expected result. (Task 6 Step 8 has an explicit correction note for the commit command.)
- **Type consistency:** `Readable`/`extractReadable` (Task 1) used by the `extract` action (Task 2) and reused by `/scrape` (Task 3) and the job-runner (Task 6). `Action` gains `extract` (Task 2) consumed everywhere it's produced. `JobType` gains `scrape`, `Job`/`JobInput` gain `params: JobParams` (Task 5), produced by the gateway `/jobs` handler (Task 6) and consumed by the job-runner (Task 6). Result content types: `application/json` for scrape, unchanged `image/png`/`application/pdf` for screenshot/pdf.
- **Backward compatibility:** all additions optional; `/scrape` and `/jobs` scrape support don't change existing routes; existing job/action tests unaffected.

## Notes for the implementer

- Tasks in order: 1→2 (extract), 3→4 (sync scrape), 5→6 (async scrape).
- `extractReadable` is pure and offline — if readability's article threshold makes the Task 1 fixture flaky, enlarge the fixture text, never the implementation.
- Selector extraction uses `page.locator(sel).first()`; `count()` first avoids long waits for missing selectors.
- Do not commit `*.tsbuildinfo` (already gitignored).
