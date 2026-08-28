import { describe, it, expect, afterEach } from "vitest";
import { chromium } from "playwright";
import { CdpBrowserManager } from "../src/cdp-browser.js";

let mgr: CdpBrowserManager | undefined;
afterEach(async () => { await mgr?.close(); mgr = undefined; });

describe("CdpBrowserManager", () => {
  it("spawns a browser reachable via connectOverCDP, then releases it", async () => {
    mgr = new CdpBrowserManager({ maxBrowsers: 2, ttlMs: 60_000 });
    const { id } = await mgr.create();
    const wsUrl = mgr.wsUrl(id);
    expect(wsUrl).toMatch(/^ws:\/\//);
    expect(mgr.count()).toBe(1);

    const browser = await chromium.connectOverCDP(wsUrl!);
    const page = await browser.newPage();
    await page.goto("data:text/html,<title>CDP</title><h1>ok</h1>");
    expect(await page.title()).toBe("CDP");
    await browser.close();

    await mgr.release(id);
    expect(mgr.count()).toBe(0);
    expect(mgr.wsUrl(id)).toBeUndefined();
  }, 60_000);

  it("enforces the max-browsers cap", async () => {
    mgr = new CdpBrowserManager({ maxBrowsers: 1, ttlMs: 60_000 });
    await mgr.create();
    await expect(mgr.create()).rejects.toThrow(/capacity/i);
  }, 60_000);

  it("reaps browsers idle past the ttl", async () => {
    let t = 0;
    mgr = new CdpBrowserManager({ maxBrowsers: 2, ttlMs: 1000, now: () => t });
    await mgr.create();
    expect(mgr.count()).toBe(1);
    t = 1500;
    await mgr.reapExpired();
    expect(mgr.count()).toBe(0);
  }, 60_000);

  it("does not exceed the cap under concurrent create()", async () => {
    mgr = new CdpBrowserManager({ maxBrowsers: 1, ttlMs: 60_000 });
    const results = await Promise.allSettled([mgr.create(), mgr.create()]);
    const fulfilled = results.filter((r) => r.status === "fulfilled").length;
    const rejected = results.filter((r) => r.status === "rejected").length;
    expect(fulfilled).toBe(1);
    expect(rejected).toBe(1);
    expect(mgr.count()).toBe(1);
  }, 60_000);
});
