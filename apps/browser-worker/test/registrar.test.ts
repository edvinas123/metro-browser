import { describe, it, expect, afterEach } from "vitest";
import RedisMock from "ioredis-mock";
import { workerKey } from "@metro/shared";
import { Registrar } from "../src/registrar.js";

let redis: InstanceType<typeof RedisMock>;
afterEach(async () => { await redis?.quit(); });

describe("Registrar", () => {
  it("writes a worker hash with capacity on beat", async () => {
    redis = new RedisMock();
    const reg = new Registrar({
      redis,
      workerId: "w1",
      address: "http://127.0.0.1:4000",
      snapshot: () => ({ poolAvailable: 2, poolSize: 4 }),
      ttlSec: 30,
    });
    await reg.beat();
    const h = await redis.hgetall(workerKey("w1"));
    expect(h.address).toBe("http://127.0.0.1:4000");
    expect(h.poolAvailable).toBe("2");
    expect(h.poolSize).toBe("4");
    const ttl = await redis.ttl(workerKey("w1"));
    expect(ttl).toBeGreaterThan(0);
  });

  it("writes the tenant to the worker hash when set", async () => {
    redis = new RedisMock();
    const reg = new Registrar({
      redis, workerId: "wt", address: "http://127.0.0.1:4000",
      snapshot: () => ({ poolAvailable: 1, poolSize: 4 }), ttlSec: 30, tenant: "acme",
    });
    await reg.beat();
    const h = await redis.hgetall(workerKey("wt"));
    expect(h.tenant).toBe("acme");
  });

  it("overwrites a stale tenant with empty when unset", async () => {
    redis = new RedisMock();
    // Simulate a prior process that left a tenant label on this worker id.
    await redis.hset(workerKey("w-reuse"), { tenant: "old" });
    const reg = new Registrar({
      redis, workerId: "w-reuse", address: "http://127.0.0.1:4000",
      snapshot: () => ({ poolAvailable: 1, poolSize: 4 }), ttlSec: 30,
      // no tenant → shared
    });
    await reg.beat();
    const h = await redis.hgetall(workerKey("w-reuse"));
    expect(h.tenant).toBe("");
  });

  it("removes the worker hash on deregister", async () => {
    redis = new RedisMock();
    const reg = new Registrar({
      redis,
      workerId: "w2",
      address: "http://127.0.0.1:4001",
      snapshot: () => ({ poolAvailable: 4, poolSize: 4 }),
      ttlSec: 30,
    });
    await reg.beat();
    expect(await redis.exists(workerKey("w2"))).toBe(1);
    await reg.deregister();
    expect(await redis.exists(workerKey("w2"))).toBe(0);
  });
});
