import { describe, it, expect } from "vitest";
import { reapIdleSessions, type Reapable } from "../src/server.js";

function entry(lastActivity: number) {
  const released: string[] = [];
  const closed: string[] = [];
  const e: Reapable = {
    lastActivity,
    release: async () => { released.push("r"); },
    close: () => { closed.push("c"); },
  };
  return { e, released, closed };
}

describe("reapIdleSessions", () => {
  it("releases + closes sessions idle past the ttl and drops them from the map", async () => {
    const map = new Map<string, Reapable>();
    const idle = entry(0);
    const fresh = entry(9_000);
    map.set("idle", idle.e);
    map.set("fresh", fresh.e);
    await reapIdleSessions(map, 5_000, () => 10_000);
    expect(map.has("idle")).toBe(false);
    expect(idle.released).toEqual(["r"]);
    expect(idle.closed).toEqual(["c"]);
    expect(map.has("fresh")).toBe(true);
    expect(fresh.released).toEqual([]);
  });

  it("keeps a session exactly at the cutoff boundary if newer than cutoff", async () => {
    const map = new Map<string, Reapable>();
    const e = entry(5_001);
    map.set("s", e.e);
    await reapIdleSessions(map, 5_000, () => 10_000); // cutoff = 5000; 5001 > 5000 → keep
    expect(map.has("s")).toBe(true);
  });
});
