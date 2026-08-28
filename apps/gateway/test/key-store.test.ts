import { describe, it, expect } from "vitest";
import { InMemoryKeyStore, hashKey } from "../src/key-store.js";

describe("hashKey", () => {
  it("is deterministic and hides the raw key", () => {
    const h = hashKey("mb_secret");
    expect(h).toBe(hashKey("mb_secret"));
    expect(h).not.toContain("mb_secret");
    expect(h).toHaveLength(64);
  });
});

describe("InMemoryKeyStore", () => {
  it("looks up a principal by raw key", async () => {
    const store = new InMemoryKeyStore([
      { key: "mb_a", principal: "team-a", maxConcurrent: 5, rps: 10 },
    ]);
    const p = await store.lookup(hashKey("mb_a"));
    expect(p).toEqual({ id: "team-a", maxConcurrent: 5, rps: 10, capabilities: [] });
  });

  it("returns undefined for an unknown key", async () => {
    const store = new InMemoryKeyStore([]);
    expect(await store.lookup(hashKey("nope"))).toBeUndefined();
  });

  it("carries seed capabilities", async () => {
    const store = new InMemoryKeyStore([
      { key: "mb_c", principal: "team-c", maxConcurrent: 1, rps: 1, capabilities: ["cdp"] },
    ]);
    const p = await store.lookup(hashKey("mb_c"));
    expect(p?.capabilities).toEqual(["cdp"]);
  });

  it("carries the seed tenant", async () => {
    const store = new InMemoryKeyStore([
      { key: "mb_t", principal: "team", maxConcurrent: 1, rps: 1, capabilities: [], tenant: "acme" },
    ]);
    expect((await store.lookup(hashKey("mb_t")))?.tenant).toBe("acme");
  });
});
