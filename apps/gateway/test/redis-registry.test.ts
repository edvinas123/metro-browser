import { describe, it, expect, afterEach } from "vitest";
import RedisMock from "ioredis-mock";
import { workerKey } from "@metro/shared";
import { RedisWorkerRegistry } from "../src/redis-registry.js";

let redis: InstanceType<typeof RedisMock>;
afterEach(async () => { await redis?.quit(); });

async function seed(id: string, address: string, avail: number, size = 4) {
  await redis.hset(workerKey(id), {
    address,
    poolAvailable: String(avail),
    poolSize: String(size),
    ts: String(Date.now()),
  });
}

describe("RedisWorkerRegistry", () => {
  it("lists workers from heartbeat hashes", async () => {
    redis = new RedisMock();
    await seed("w1", "http://a:4000", 2);
    await seed("w2", "http://b:4000", 0);
    const reg = new RedisWorkerRegistry(redis);
    const list = await reg.list();
    expect(list.map((w) => w.id).sort()).toEqual(["w1", "w2"]);
    const w1 = list.find((w) => w.id === "w1");
    expect(w1).toMatchObject({ address: "http://a:4000", poolAvailable: 2, poolSize: 4 });
  });

  it("pick skips zero-capacity workers; get finds by id", async () => {
    redis = new RedisMock();
    await seed("w1", "http://a:4000", 0);
    await seed("w2", "http://b:4000", 3);
    const reg = new RedisWorkerRegistry(redis);
    expect((await reg.pick())?.id).toBe("w2");
    expect((await reg.get("w2"))?.address).toBe("http://b:4000");
    expect(await reg.get("nope")).toBeUndefined();
  });

  it("reads the worker tenant from the hash", async () => {
    redis = new RedisMock();
    await redis.hset(workerKey("wt"), {
      address: "http://a:4000", poolAvailable: "2", poolSize: "4", ts: String(Date.now()), tenant: "acme",
    });
    const reg = new RedisWorkerRegistry(redis);
    const list = await reg.list();
    expect(list.find((w) => w.id === "wt")?.tenant).toBe("acme");
  });
});
