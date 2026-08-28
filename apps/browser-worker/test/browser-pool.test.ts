import { describe, it, expect, afterEach, vi } from "vitest";
import { chromium } from "playwright";
import { BrowserPool } from "../src/browser-pool.js";

let pool: BrowserPool | undefined;

afterEach(async () => {
  await pool?.close();
  pool = undefined;
});

describe("BrowserPool", () => {
  it("acquires an isolated context and reports availability", async () => {
    pool = new BrowserPool({ poolSize: 2 });
    expect(pool.available()).toBe(2);
    const ctx = await pool.acquire();
    expect(ctx).toBeDefined();
    expect(pool.available()).toBe(1);
    await pool.release(ctx);
    expect(pool.available()).toBe(2);
  });

  it("rejects acquire when pool is exhausted", async () => {
    pool = new BrowserPool({ poolSize: 1 });
    await pool.acquire();
    await expect(pool.acquire()).rejects.toThrow(/exhausted/i);
  });

  it("gives contexts that do not share storage", async () => {
    pool = new BrowserPool({ poolSize: 2 });
    const a = await pool.acquire();
    const b = await pool.acquire();
    const pa = await a.newPage();
    await pa.route("**/*", (route) =>
      route.fulfill({ body: "<html></html>", contentType: "text/html" }),
    );
    await pa.goto("http://local.test/page");
    await pa.evaluate(() => localStorage.setItem("k", "v"));
    const pb = await b.newPage();
    await pb.route("**/*", (route) =>
      route.fulfill({ body: "<html></html>", contentType: "text/html" }),
    );
    await pb.goto("http://local.test/page");
    const val = await pb.evaluate(() => localStorage.getItem("k"));
    expect(val).toBeNull();
  });

  it("does not over-provision under concurrent acquire", async () => {
    pool = new BrowserPool({ poolSize: 1 });
    const results = await Promise.allSettled([pool.acquire(), pool.acquire()]);
    const fulfilled = results.filter((r) => r.status === "fulfilled").length;
    const rejected = results.filter((r) => r.status === "rejected").length;
    expect(fulfilled).toBe(1);
    expect(rejected).toBe(1);
    expect(pool.available()).toBe(0);
  });

  it("launches the browser only once under concurrent cold-start acquire", async () => {
    pool = new BrowserPool({ poolSize: 2 });
    const launchSpy = vi.spyOn(chromium, "launch");
    try {
      const [a, b] = await Promise.all([pool.acquire(), pool.acquire()]);
      expect(a).toBeDefined();
      expect(b).toBeDefined();
      expect(launchSpy).toHaveBeenCalledTimes(1);
    } finally {
      launchSpy.mockRestore();
    }
  });

  it("counts relaunches after a browser disconnect", async () => {
    pool = new BrowserPool({ poolSize: 2 });
    expect(pool.relaunches()).toBe(0);
    const a = await pool.acquire();
    expect(pool.relaunches()).toBe(0); // first launch is not a relaunch
    // Simulate a crash: close the underlying browser out from under the pool.
    await a.browser()!.close();
    await pool.release(a);
    const b = await pool.acquire(); // must relaunch a fresh browser
    expect(b).toBeDefined();
    expect(pool.relaunches()).toBe(1);
  });
});
