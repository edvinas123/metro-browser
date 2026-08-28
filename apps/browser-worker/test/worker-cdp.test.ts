import { describe, it, expect, afterEach } from "vitest";
import { chromium } from "playwright";
import { loadConfig } from "../src/config.js";
import { BrowserPool } from "../src/browser-pool.js";
import { SessionManager } from "../src/session-mgr.js";
import { CdpBrowserManager } from "../src/cdp-browser.js";
import { buildServer } from "../src/worker-api.js";
import type { FastifyInstance } from "fastify";

let app: FastifyInstance | undefined;
let pool: BrowserPool | undefined;
let cdp: CdpBrowserManager | undefined;
afterEach(async () => { await app?.close(); await cdp?.close(); await pool?.close(); app = undefined; });

describe("worker CDP routes", () => {
  it("creates a CDP browser and drives it via connectOverCDP through the worker WS", async () => {
    const cfg = loadConfig({ POOL_SIZE: "1" });
    pool = new BrowserPool({ poolSize: cfg.poolSize });
    const sessions = new SessionManager(pool, { sessionTtlMs: cfg.sessionTtlMs });
    cdp = new CdpBrowserManager({ maxBrowsers: 1, ttlMs: 60_000 });
    app = buildServer({ config: cfg, pool, sessions, cdp });
    await app.listen({ host: "127.0.0.1", port: 0 });
    const addr = app.server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    const created = await app.inject({ method: "POST", url: "/cdp" });
    expect(created.statusCode).toBe(201);
    const id = created.json().id as string;

    const browser = await chromium.connectOverCDP(`ws://127.0.0.1:${port}/cdp/${id}`);
    const page = await browser.newPage();
    await page.goto("data:text/html,<title>WSCDP</title>");
    expect(await page.title()).toBe("WSCDP");
    await browser.close();

    const deleted = await app.inject({ method: "DELETE", url: `/cdp/${id}` });
    expect(deleted.statusCode).toBe(204);
    expect(cdp.count()).toBe(0);
  }, 60_000);

  it("returns 429 when the CDP manager is at capacity", async () => {
    const cfg = loadConfig({ POOL_SIZE: "1" });
    pool = new BrowserPool({ poolSize: cfg.poolSize });
    const sessions = new SessionManager(pool, { sessionTtlMs: cfg.sessionTtlMs });
    cdp = new CdpBrowserManager({ maxBrowsers: 1, ttlMs: 60_000 });
    app = buildServer({ config: cfg, pool, sessions, cdp });
    const first = await app.inject({ method: "POST", url: "/cdp" });
    expect(first.statusCode).toBe(201);
    const second = await app.inject({ method: "POST", url: "/cdp" });
    expect(second.statusCode).toBe(429);
  }, 60_000);
});
