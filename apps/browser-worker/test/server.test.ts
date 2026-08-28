import { describe, it, expect } from "vitest";
import RedisMock from "ioredis-mock";
import { startWorker } from "../src/server.js";
import { workerKey } from "@metro/shared";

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

describe("startWorker redis registration", () => {
  it("registers the worker in the injected redis when REGISTRY_MODE=redis", async () => {
    const redis = new RedisMock();
    const worker = await startWorker(
      {
        PORT: "0",
        POOL_SIZE: "1",
        REGISTRY_MODE: "redis",
        WORKER_ID: "wtest",
        ADVERTISE_ADDR: "http://127.0.0.1:9999",
        HEARTBEAT_MS: "50",
      },
      { redis },
    );
    await new Promise((r) => setTimeout(r, 20));
    const h = await redis.hgetall(workerKey("wtest"));
    expect(h.address).toBe("http://127.0.0.1:9999");
    await worker.stop();
    expect(await redis.exists(workerKey("wtest"))).toBe(0);
    await redis.quit();
  });

  it("reports zero capacity to redis immediately on drain", async () => {
    const redis = new RedisMock();
    const worker = await startWorker(
      { PORT: "0", POOL_SIZE: "2", REGISTRY_MODE: "redis", WORKER_ID: "wdrain", HEARTBEAT_MS: "100000", DRAIN_TIMEOUT_MS: "500" },
      { redis },
    );
    const before = await redis.hgetall(workerKey("wdrain"));
    expect(before.poolAvailable).toBe("2");
    await worker.drain();
    const after = await redis.hgetall(workerKey("wdrain"));
    expect(after.poolAvailable).toBe("0"); // immediate beat, not waiting for the 100s heartbeat
    await worker.stop();
    await redis.quit();
  });
});

describe("startWorker drain", () => {
  it("drains: flips healthz to draining and resolves when idle", async () => {
    const worker = await startWorker({ PORT: "0", POOL_SIZE: "1", DRAIN_TIMEOUT_MS: "1000" });
    const before = await fetch(`http://127.0.0.1:${worker.port}/healthz`).then((r) => r.json());
    expect(before.draining).toBe(false);

    await worker.drain(); // no active sessions → resolves quickly

    const after = await fetch(`http://127.0.0.1:${worker.port}/healthz`).then((r) => r.json());
    expect(after.draining).toBe(true);
    expect(after.poolAvailable).toBe(0);

    const refused = await fetch(`http://127.0.0.1:${worker.port}/sessions`, { method: "POST" });
    expect(refused.status).toBe(503);

    await worker.stop();
  });
});

describe("startWorker jobs", () => {
  it("throws when JOBS_ENABLED without redis mode", async () => {
    await expect(
      startWorker({ PORT: "0", POOL_SIZE: "1", JOBS_ENABLED: "true" }),
    ).rejects.toThrow(/redis/i);
  });

  it("processes an enqueued job when jobs are enabled (redis mode)", async () => {
    const redis = new RedisMock();
    const { RedisJobQueue } = await import("@metro/shared");
    const worker = await startWorker(
      {
        PORT: "0", POOL_SIZE: "1", REGISTRY_MODE: "redis",
        WORKER_ID: "wjob", JOBS_ENABLED: "true", JOB_POLL_MS: "50", HEARTBEAT_MS: "100000",
      },
      { redis },
    );
    const queue = new RedisJobQueue(redis, 3600);
    const job = await queue.enqueue({ type: "screenshot", url: "data:text/html,<h1>J</h1>" });
    const deadline = Date.now() + 20_000;
    let state = "queued";
    while (Date.now() < deadline) {
      state = (await queue.get(job.id))?.state ?? "queued";
      if (state === "done" || state === "failed") break;
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(state).toBe("done");
    await worker.stop();
    await redis.quit();
  }, 30_000);
});

describe("startWorker cdp", () => {
  it("exposes /cdp and serves a created browser id", async () => {
    const worker = await startWorker({ PORT: "0", POOL_SIZE: "1", MAX_CDP_BROWSERS: "1" });
    const res = await fetch(`http://127.0.0.1:${worker.port}/cdp`, { method: "POST" });
    expect(res.status).toBe(201);
    const { id } = await res.json();
    expect(id).toMatch(/.+/);
    await fetch(`http://127.0.0.1:${worker.port}/cdp/${id}`, { method: "DELETE" });
    await worker.stop();
  }, 60_000);
});
