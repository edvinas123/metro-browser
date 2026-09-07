import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { BrowserPool } from "../src/browser-pool.js";
import { SessionManager } from "../src/session-mgr.js";
import { buildServer } from "../src/worker-api.js";
import { loadConfig } from "../src/config.js";
import { createWorkerMetrics } from "../src/metrics.js";
import type { FastifyInstance } from "fastify";

let app: FastifyInstance;
let pool: BrowserPool;

const config = loadConfig({ POOL_SIZE: "2", NAV_TIMEOUT_MS: "10000" });
const PAGE = "data:text/html,<html><body><h1>Hi</h1></body></html>";

beforeEach(async () => {
  pool = new BrowserPool({ poolSize: config.poolSize });
  const sessions = new SessionManager(pool, { sessionTtlMs: config.sessionTtlMs });
  app = buildServer({ config, pool, sessions });
});

afterEach(async () => {
  await app.close();
  await pool.close();
});

describe("worker-api", () => {
  it("GET /healthz reports pool availability", async () => {
    const res = await app.inject({ method: "GET", url: "/healthz" });
    expect(res.statusCode).toBe(200);
    expect(res.json().poolAvailable).toBe(2);
  });

  it("creates a session, runs an action, then deletes it", async () => {
    const create = await app.inject({ method: "POST", url: "/sessions" });
    expect(create.statusCode).toBe(201);
    const id = create.json().id as string;

    const nav = await app.inject({
      method: "POST",
      url: `/sessions/${id}/action`,
      payload: { type: "navigate", url: PAGE },
    });
    expect(nav.statusCode).toBe(200);
    expect(nav.json().ok).toBe(true);

    const del = await app.inject({ method: "DELETE", url: `/sessions/${id}` });
    expect(del.statusCode).toBe(204);
  });

  it("returns 404 for an unknown session", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/sessions/does-not-exist/action",
      payload: { type: "read" },
    });
    expect(res.statusCode).toBe(404);
  });

  it("returns 400 for an invalid action", async () => {
    const create = await app.inject({ method: "POST", url: "/sessions" });
    const id = create.json().id as string;
    const res = await app.inject({
      method: "POST",
      url: `/sessions/${id}/action`,
      payload: { type: "teleport" },
    });
    expect(res.statusCode).toBe(400);
  });

  it("returns 429 when the pool is exhausted", async () => {
    await app.inject({ method: "POST", url: "/sessions" });
    await app.inject({ method: "POST", url: "/sessions" });
    const third = await app.inject({ method: "POST", url: "/sessions" });
    expect(third.statusCode).toBe(429);
  });

  it("POST /screenshot returns a base64 image", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/screenshot",
      payload: { url: PAGE },
    });
    expect(res.statusCode).toBe(200);
    expect(String(res.json().image).startsWith("iVBORw0KGgo")).toBe(true);
  });
});

describe("worker-api internal-auth", () => {
  it("rejects non-healthz routes without the token when one is configured", async () => {
    const secured = loadConfig({ POOL_SIZE: "1", INTERNAL_TOKEN: "s3cret" });
    const p = new BrowserPool({ poolSize: secured.poolSize });
    const s = new SessionManager(p, { sessionTtlMs: secured.sessionTtlMs });
    const app2 = buildServer({ config: secured, pool: p, sessions: s });
    try {
      const noTok = await app2.inject({ method: "POST", url: "/sessions" });
      expect(noTok.statusCode).toBe(401);

      const health = await app2.inject({ method: "GET", url: "/healthz" });
      expect(health.statusCode).toBe(200);

      const withTok = await app2.inject({
        method: "POST",
        url: "/sessions",
        headers: { "x-internal-token": "s3cret" },
      });
      expect(withTok.statusCode).toBe(201);
    } finally {
      await app2.close();
      await p.close();
    }
  });
});

describe("worker-api metrics + draining", () => {
  it("serves /metrics and /stats", async () => {
    const cfg = loadConfig({ POOL_SIZE: "2" });
    const p = new BrowserPool({ poolSize: cfg.poolSize });
    const s = new SessionManager(p, { sessionTtlMs: cfg.sessionTtlMs });
    const metrics = createWorkerMetrics({
      poolAvailable: () => p.available(),
      poolSize: () => p.size(),
      activeSessions: () => s.count(),
      relaunches: () => p.relaunches(),
      draining: () => false,
    });
    const app2 = buildServer({ config: cfg, pool: p, sessions: s, metrics });
    try {
      const m = await app2.inject({ method: "GET", url: "/metrics" });
      expect(m.statusCode).toBe(200);
      expect(m.body).toContain("metro_pool_available");
      const st = await app2.inject({ method: "GET", url: "/stats" });
      expect(st.statusCode).toBe(200);
      expect(st.json().poolSize).toBe(2);
    } finally {
      await app2.close();
      await p.close();
    }
  });

  it("refuses new sessions while draining but still serves existing ones", async () => {
    const cfg = loadConfig({ POOL_SIZE: "2" });
    const p = new BrowserPool({ poolSize: cfg.poolSize });
    const s = new SessionManager(p, { sessionTtlMs: cfg.sessionTtlMs });
    let draining = false;
    const app2 = buildServer({ config: cfg, pool: p, sessions: s, isDraining: () => draining });
    try {
      const created = await app2.inject({ method: "POST", url: "/sessions" });
      expect(created.statusCode).toBe(201);
      const id = created.json().id as string;

      draining = true;
      const health = await app2.inject({ method: "GET", url: "/healthz" });
      expect(health.json().draining).toBe(true);
      expect(health.json().poolAvailable).toBe(0);

      const refused = await app2.inject({ method: "POST", url: "/sessions" });
      expect(refused.statusCode).toBe(503);

      const action = await app2.inject({
        method: "POST",
        url: `/sessions/${id}/action`,
        payload: { type: "navigate", url: "data:text/html,<h1>ok</h1>" },
      });
      expect(action.statusCode).toBe(200);
      expect(action.json().ok).toBe(true);
    } finally {
      await app2.close();
      await p.close();
    }
  });

  it("refuses new screenshots while draining", async () => {
    const cfg = loadConfig({ POOL_SIZE: "1" });
    const p = new BrowserPool({ poolSize: cfg.poolSize });
    const s = new SessionManager(p, { sessionTtlMs: cfg.sessionTtlMs });
    let draining = false;
    const app2 = buildServer({ config: cfg, pool: p, sessions: s, isDraining: () => draining });
    try {
      draining = true;
      const res = await app2.inject({
        method: "POST",
        url: "/screenshot",
        payload: { url: "data:text/html,<h1>x</h1>" },
      });
      expect(res.statusCode).toBe(503);
    } finally {
      await app2.close();
      await p.close();
    }
  });
});

describe("worker /scrape", () => {
  it("scrapes a page and returns extracted data", async () => {
    const cfg = loadConfig({ POOL_SIZE: "1" });
    const p = new BrowserPool({ poolSize: cfg.poolSize });
    const s = new SessionManager(p, { sessionTtlMs: cfg.sessionTtlMs });
    const app2 = buildServer({ config: cfg, pool: p, sessions: s });
    try {
      const res = await app2.inject({
        method: "POST",
        url: "/scrape",
        payload: { url: "data:text/html,<title>S</title><body><h1 id=h>Hello</h1></body>", selectors: { h: "#h" } },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().ok).toBe(true);
      expect(res.json().data.fields.h).toBe("Hello");
    } finally {
      await app2.close();
      await p.close();
    }
  });

  it("returns 400 when url is missing", async () => {
    const cfg = loadConfig({ POOL_SIZE: "1" });
    const p = new BrowserPool({ poolSize: cfg.poolSize });
    const s = new SessionManager(p, { sessionTtlMs: cfg.sessionTtlMs });
    const app2 = buildServer({ config: cfg, pool: p, sessions: s });
    try {
      const res = await app2.inject({ method: "POST", url: "/scrape", payload: {} });
      expect(res.statusCode).toBe(400);
    } finally {
      await app2.close();
      await p.close();
    }
  });

  // With robots enforcement on, a data: URL has no host/robots.txt and must
  // pass straight through (the guard no-ops on non-http(s) URLs).
  it("robots enforcement does not block data: URLs", async () => {
    const cfg = loadConfig({ POOL_SIZE: "1", ROBOTS_ENFORCE: "true" });
    const p = new BrowserPool({ poolSize: cfg.poolSize });
    const s = new SessionManager(p, { sessionTtlMs: cfg.sessionTtlMs });
    const app2 = buildServer({ config: cfg, pool: p, sessions: s });
    try {
      const res = await app2.inject({
        method: "POST",
        url: "/scrape",
        payload: { url: "data:text/html,<title>S</title><body><h1>ok</h1></body>" },
      });
      expect(res.statusCode).toBe(200);
    } finally {
      await app2.close();
      await p.close();
    }
  });

  // A bot-protection challenge must be surfaced as an error, not a 200 with the
  // "Just a moment..." interstitial masquerading as scraped content.
  it("returns 502 interstitial for a challenge page", async () => {
    const cfg = loadConfig({ POOL_SIZE: "1" });
    const p = new BrowserPool({ poolSize: cfg.poolSize });
    const s = new SessionManager(p, { sessionTtlMs: cfg.sessionTtlMs });
    const app2 = buildServer({ config: cfg, pool: p, sessions: s });
    try {
      const res = await app2.inject({
        method: "POST",
        url: "/scrape",
        payload: { url: "data:text/html,<title>Just a moment...</title><body><div class=cf-browser-verification></div></body>" },
      });
      expect(res.statusCode).toBe(502);
      expect(res.json().error).toBe("interstitial");
      expect(res.json().reason).toMatch(/challenge/);
    } finally {
      await app2.close();
      await p.close();
    }
  });
});

describe("worker-api tenant", () => {
  it("reports the configured tenant on /healthz", async () => {
    const cfg = loadConfig({ POOL_SIZE: "1", WORKER_TENANT: "acme" });
    const p = new BrowserPool({ poolSize: cfg.poolSize });
    const s = new SessionManager(p, { sessionTtlMs: cfg.sessionTtlMs });
    const app2 = buildServer({ config: cfg, pool: p, sessions: s });
    try {
      const res = await app2.inject({ method: "GET", url: "/healthz" });
      expect(res.json().tenant).toBe("acme");
    } finally { await app2.close(); await p.close(); }
  });

  it("omits tenant on /healthz when unset (shared)", async () => {
    const cfg = loadConfig({ POOL_SIZE: "1" });
    const p = new BrowserPool({ poolSize: cfg.poolSize });
    const s = new SessionManager(p, { sessionTtlMs: cfg.sessionTtlMs });
    const app2 = buildServer({ config: cfg, pool: p, sessions: s });
    try {
      const res = await app2.inject({ method: "GET", url: "/healthz" });
      expect(res.json().tenant).toBeUndefined();
    } finally { await app2.close(); await p.close(); }
  });
});

describe("worker-api SSRF guard", () => {
  it("blocks /scrape to a private host by default", async () => {
    const cfg = loadConfig({ POOL_SIZE: "1" });
    const p = new BrowserPool({ poolSize: cfg.poolSize });
    const s = new SessionManager(p, { sessionTtlMs: cfg.sessionTtlMs });
    const app2 = buildServer({ config: cfg, pool: p, sessions: s });
    try {
      const res = await app2.inject({ method: "POST", url: "/scrape", payload: { url: "http://127.0.0.1/x" } });
      expect(res.statusCode).toBe(502);
    } finally {
      await app2.close();
      await p.close();
    }
  });

  it("allows /scrape to a data: url", async () => {
    const cfg = loadConfig({ POOL_SIZE: "1" });
    const p = new BrowserPool({ poolSize: cfg.poolSize });
    const s = new SessionManager(p, { sessionTtlMs: cfg.sessionTtlMs });
    const app2 = buildServer({ config: cfg, pool: p, sessions: s });
    try {
      const res = await app2.inject({ method: "POST", url: "/scrape", payload: { url: "data:text/html,<title>S</title><body>ok</body>" } });
      expect(res.statusCode).toBe(200);
    } finally {
      await app2.close();
      await p.close();
    }
  });

  it("blocks a session navigate to a private host", async () => {
    const cfg = loadConfig({ POOL_SIZE: "1" });
    const p = new BrowserPool({ poolSize: cfg.poolSize });
    const s = new SessionManager(p, { sessionTtlMs: cfg.sessionTtlMs });
    const app2 = buildServer({ config: cfg, pool: p, sessions: s });
    try {
      const created = await app2.inject({ method: "POST", url: "/sessions" });
      const id = created.json().id as string;
      const nav = await app2.inject({ method: "POST", url: `/sessions/${id}/action`, payload: { type: "navigate", url: "http://10.0.0.1/x" } });
      expect(nav.statusCode).toBe(200);
      expect(nav.json().ok).toBe(false);
      expect(String(nav.json().error)).toMatch(/blocked|denied/i);
    } finally {
      await app2.close();
      await p.close();
    }
  });
});

describe("worker-api request log", () => {
  it("logs a JSON line carrying the inbound trace id", async () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    const cfg = loadConfig({ POOL_SIZE: "1" });
    const p = new BrowserPool({ poolSize: cfg.poolSize });
    const s = new SessionManager(p, { sessionTtlMs: cfg.sessionTtlMs });
    const app2 = buildServer({ config: cfg, pool: p, sessions: s });
    try {
      await app2.inject({ method: "GET", url: "/healthz", headers: { "x-trace-id": "tw-7" } });
      const lines = spy.mock.calls
        .map((c) => { try { return JSON.parse(c[0] as string); } catch { return undefined; } })
        .filter((o): o is Record<string, unknown> => !!o && o.t === "req");
      expect(lines.some((o) => o.app === "worker" && o.traceId === "tw-7")).toBe(true);
    } finally {
      spy.mockRestore();
      await app2.close();
      await p.close();
    }
  });
});
