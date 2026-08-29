import { describe, it, expect } from "vitest";
import { InMemorySessionMap } from "../src/session-map.js";

describe("InMemorySessionMap", () => {
  it("stores, reads, and deletes a mapping", async () => {
    const map = new InMemorySessionMap(1000, () => 0);
    await map.set("s1", "w1");
    expect(await map.get("s1")).toBe("w1");
    await map.delete("s1");
    expect(await map.get("s1")).toBeUndefined();
  });

  it("expires entries past the ttl", async () => {
    let t = 0;
    const map = new InMemorySessionMap(1000, () => t);
    await map.set("s1", "w1");
    t = 1500;
    expect(await map.get("s1")).toBeUndefined();
  });

  it("tracks and expires the owning principal", async () => {
    let t = 0;
    const map = new InMemorySessionMap(1000, () => t);
    await map.set("s1", "w1", "principal-1");
    expect(await map.owner("s1")).toBe("principal-1");
    t = 1500;
    expect(await map.owner("s1")).toBeUndefined();
  });
});

describe("InMemorySessionMap.list", () => {
  it("returns live entries with createdAt/expiresAt and prunes expired", async () => {
    let now = 1000;
    const map = new InMemorySessionMap(5000, () => now);
    await map.set("a", "worker1", "alice");
    await map.set("b", "worker2");
    const live = await map.list();
    expect(live).toHaveLength(2);
    const a = live.find((s) => s.id === "a")!;
    expect(a).toMatchObject({ id: "a", workerId: "worker1", principalId: "alice" });
    expect(a.createdAt).toBe(1000);
    expect(a.expiresAt).toBe(6000);

    now = 7000; // past ttl for both
    expect(await map.list()).toHaveLength(0);
  });
});
