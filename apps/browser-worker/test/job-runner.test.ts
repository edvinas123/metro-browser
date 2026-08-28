import { describe, it, expect, afterEach } from "vitest";
import { InMemoryJobQueue } from "@metro/shared";
import { BrowserPool } from "../src/browser-pool.js";
import { JobRunner } from "../src/job-runner.js";

let pool: BrowserPool;
afterEach(async () => { await pool?.close(); });

const PAGE = "data:text/html,<html><body><h1>Job</h1></body></html>";

describe("JobRunner", () => {
  it("processes a screenshot job to done with a PNG result", async () => {
    pool = new BrowserPool({ poolSize: 1 });
    const queue = new InMemoryJobQueue();
    const runner = new JobRunner({ queue, pool, navTimeoutMs: 10_000 });
    const job = await queue.enqueue({ type: "screenshot", url: PAGE });

    const processed = await runner.tick();
    expect(processed).toBe(true);
    const done = await queue.get(job.id);
    expect(done?.state).toBe("done");
    const result = await queue.getResult(job.id);
    expect(result?.contentType).toBe("image/png");
    expect(result!.bytes.subarray(0, 4).toString("latin1")).toBe("\x89PNG");
  });

  it("fails a job whose navigation fails", async () => {
    pool = new BrowserPool({ poolSize: 1 });
    const queue = new InMemoryJobQueue();
    const runner = new JobRunner({ queue, pool, navTimeoutMs: 500 });
    const job = await queue.enqueue({ type: "screenshot", url: "http://127.0.0.1:1/nope" });

    await runner.tick();
    const failed = await queue.get(job.id);
    expect(failed?.state).toBe("failed");
    expect(failed?.error).toBeTruthy();
  });

  it("does not dequeue while draining", async () => {
    pool = new BrowserPool({ poolSize: 1 });
    const queue = new InMemoryJobQueue();
    const runner = new JobRunner({ queue, pool, navTimeoutMs: 10_000, isDraining: () => true });
    const job = await queue.enqueue({ type: "screenshot", url: PAGE });

    const processed = await runner.tick();
    expect(processed).toBe(false);
    expect((await queue.get(job.id))?.state).toBe("queued");
  });

  it("tick returns false when the queue is empty", async () => {
    pool = new BrowserPool({ poolSize: 1 });
    const runner = new JobRunner({ queue: new InMemoryJobQueue(), pool, navTimeoutMs: 10_000 });
    expect(await runner.tick()).toBe(false);
  });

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
});

describe("JobRunner webhooks", () => {
  it("fires a done webhook after a successful job", async () => {
    pool = new BrowserPool({ poolSize: 1 });
    const queue = new InMemoryJobQueue();
    const calls: unknown[] = [];
    const runner = new JobRunner({
      queue, pool, navTimeoutMs: 10_000,
      deliverWebhook: async (url, payload) => { calls.push({ url, payload }); },
    });
    const job = await queue.enqueue({ type: "screenshot", url: "data:text/html,<h1>ok</h1>", callbackUrl: "https://cb.example/hook" });
    await runner.tick();
    expect((await queue.get(job.id))?.state).toBe("done");
    expect(calls).toContainEqual({ url: "https://cb.example/hook", payload: { jobId: job.id, type: "screenshot", state: "done", error: undefined } });
  }, 30_000);

  it("fires a failed webhook and still fails the job", async () => {
    pool = new BrowserPool({ poolSize: 1 });
    const queue = new InMemoryJobQueue();
    const calls: Array<{ payload: { state: string } }> = [];
    const runner = new JobRunner({
      queue, pool, navTimeoutMs: 500,
      deliverWebhook: async (url, payload) => { calls.push({ payload: payload as { state: string } }); },
    });
    const job = await queue.enqueue({ type: "screenshot", url: "http://127.0.0.1:1/nope", callbackUrl: "https://cb.example/hook" });
    await runner.tick();
    expect((await queue.get(job.id))?.state).toBe("failed");
    expect(calls[0].payload.state).toBe("failed");
  }, 30_000);

  it("does not fire a webhook when the job has no callbackUrl", async () => {
    pool = new BrowserPool({ poolSize: 1 });
    const queue = new InMemoryJobQueue();
    const calls: unknown[] = [];
    const runner = new JobRunner({
      queue, pool, navTimeoutMs: 10_000,
      deliverWebhook: async (url, payload) => { calls.push({ url, payload }); },
    });
    await queue.enqueue({ type: "screenshot", url: "data:text/html,<h1>ok</h1>" });
    await runner.tick();
    expect(calls).toHaveLength(0);
  }, 30_000);
});

describe("JobRunner ssrf guard", () => {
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
});
