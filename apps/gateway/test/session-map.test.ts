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
