import { describe, it, expect, afterEach } from "vitest";
import RedisMock from "ioredis-mock";
import { RedisJobQueue } from "../src/index.js";

let redis: InstanceType<typeof RedisMock>;
afterEach(async () => { await redis?.quit(); });

describe("RedisJobQueue", () => {
  it("runs a job through its full lifecycle", async () => {
    redis = new RedisMock();
    const q = new RedisJobQueue(redis, 3600);
    const job = await q.enqueue({ type: "screenshot", url: "https://x", fullPage: true });
    expect(job.state).toBe("queued");

    const dq = await q.dequeue();
    expect(dq?.id).toBe(job.id);
    expect(dq?.state).toBe("running");
    expect(dq?.url).toBe("https://x");
    expect(dq?.fullPage).toBe(true);

    await q.complete(job.id, Buffer.from([9, 8, 7]), "image/png");
    const done = await q.get(job.id);
    expect(done?.state).toBe("done");
    const result = await q.getResult(job.id);
    expect(result?.contentType).toBe("image/png");
    expect(Array.from(result!.bytes)).toEqual([9, 8, 7]);
  });

  it("dequeue returns undefined when empty; fail records the error", async () => {
    redis = new RedisMock();
    const q = new RedisJobQueue(redis, 3600);
    expect(await q.dequeue()).toBeUndefined();
    const job = await q.enqueue({ type: "pdf", url: "https://y" });
    await q.dequeue();
    await q.fail(job.id, "nope");
    expect((await q.get(job.id))?.state).toBe("failed");
    expect((await q.get(job.id))?.error).toBe("nope");
    expect(await q.getResult(job.id)).toBeUndefined();
  });

  it("reports queue depth", async () => {
    redis = new RedisMock();
    const q = new RedisJobQueue(redis, 3600);
    expect(await q.depth()).toBe(0);
    await q.enqueue({ type: "screenshot", url: "https://a" });
    expect(await q.depth()).toBe(1);
    await q.dequeue();
    expect(await q.depth()).toBe(0);
  });

  it("round-trips scrape params through redis", async () => {
    redis = new RedisMock();
    const q = new RedisJobQueue(redis, 3600);
    const job = await q.enqueue({ type: "scrape", url: "https://x", params: { selectors: { a: "#a" }, formats: ["text"] } });
    const got = await q.get(job.id);
    expect(got?.type).toBe("scrape");
    expect(got?.params).toEqual({ selectors: { a: "#a" }, formats: ["text"] });
  });

  it("round-trips callbackUrl through redis", async () => {
    redis = new RedisMock();
    const q = new RedisJobQueue(redis, 3600);
    const job = await q.enqueue({ type: "pdf", url: "https://x", callbackUrl: "https://cb.example/hook" });
    expect((await q.get(job.id))?.callbackUrl).toBe("https://cb.example/hook");
  });
});
