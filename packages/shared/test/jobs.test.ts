import { describe, it, expect } from "vitest";
import { InMemoryJobQueue } from "../src/index.js";

describe("InMemoryJobQueue", () => {
  it("runs a job through its full lifecycle", async () => {
    const q = new InMemoryJobQueue(() => 1000);
    const job = await q.enqueue({ type: "screenshot", url: "https://x", fullPage: true });
    expect(job.state).toBe("queued");
    expect(job.id).toMatch(/.+/);
    expect(job.createdAt).toBe(1000);

    const dq = await q.dequeue();
    expect(dq?.id).toBe(job.id);
    expect(dq?.state).toBe("running");
    expect((await q.get(job.id))?.state).toBe("running");

    await q.complete(job.id, Buffer.from([1, 2, 3]), "image/png");
    const done = await q.get(job.id);
    expect(done?.state).toBe("done");
    expect(done?.resultContentType).toBe("image/png");
    const result = await q.getResult(job.id);
    expect(result?.contentType).toBe("image/png");
    expect(Array.from(result!.bytes)).toEqual([1, 2, 3]);
  });

  it("dequeue returns undefined when empty; fail records the error", async () => {
    const q = new InMemoryJobQueue();
    expect(await q.dequeue()).toBeUndefined();
    const job = await q.enqueue({ type: "pdf", url: "https://x" });
    await q.dequeue();
    await q.fail(job.id, "boom");
    const j = await q.get(job.id);
    expect(j?.state).toBe("failed");
    expect(j?.error).toBe("boom");
    expect(await q.getResult(job.id)).toBeUndefined();
  });

  it("reports queue depth", async () => {
    const q = new InMemoryJobQueue();
    expect(await q.depth()).toBe(0);
    await q.enqueue({ type: "screenshot", url: "https://a" });
    await q.enqueue({ type: "pdf", url: "https://b" });
    expect(await q.depth()).toBe(2);
    await q.dequeue();
    expect(await q.depth()).toBe(1);
  });

  it("preserves scrape params through the queue", async () => {
    const q = new InMemoryJobQueue();
    const job = await q.enqueue({ type: "scrape", url: "https://x", params: { selectors: { a: "#a" }, formats: ["markdown"] } });
    const got = await q.get(job.id);
    expect(got?.type).toBe("scrape");
    expect(got?.params).toEqual({ selectors: { a: "#a" }, formats: ["markdown"] });
  });

  it("preserves callbackUrl through the queue", async () => {
    const q = new InMemoryJobQueue();
    const job = await q.enqueue({ type: "screenshot", url: "https://x", callbackUrl: "https://cb.example/hook" });
    expect((await q.get(job.id))?.callbackUrl).toBe("https://cb.example/hook");
  });
});
