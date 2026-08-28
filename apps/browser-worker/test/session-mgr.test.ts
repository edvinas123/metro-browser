import { describe, it, expect, afterEach } from "vitest";
import { BrowserPool } from "../src/browser-pool.js";
import { SessionManager } from "../src/session-mgr.js";

let pool: BrowserPool;
afterEach(async () => { await pool?.close(); });

function makeMgr(ttlMs: number, now: () => number) {
  pool = new BrowserPool({ poolSize: 3 });
  return new SessionManager(pool, { sessionTtlMs: ttlMs, now });
}

describe("SessionManager", () => {
  it("creates and retrieves a session", async () => {
    const mgr = makeMgr(1000, () => 0);
    const s = await mgr.create();
    expect(s.id).toMatch(/.+/);
    expect(mgr.get(s.id)).toBeDefined();
  });

  it("destroy removes the session and frees the pool slot", async () => {
    const mgr = makeMgr(1000, () => 0);
    const s = await mgr.create();
    expect(pool.available()).toBe(2);
    await mgr.destroy(s.id);
    expect(mgr.get(s.id)).toBeUndefined();
    expect(pool.available()).toBe(3);
  });

  it("reaps idle sessions past TTL", async () => {
    let t = 0;
    const mgr = makeMgr(1000, () => t);
    const s = await mgr.create();
    t = 1500;
    await mgr.reapExpired();
    expect(mgr.get(s.id)).toBeUndefined();
    expect(pool.available()).toBe(3);
  });

  it("get bumps lastUsedAt so active sessions survive reaping", async () => {
    let t = 0;
    const mgr = makeMgr(1000, () => t);
    const s = await mgr.create();
    t = 800; mgr.get(s.id);
    t = 1500; await mgr.reapExpired();
    expect(mgr.get(s.id)).toBeDefined();
  });
});
