import { randomUUID } from "node:crypto";
import Fastify, { type FastifyInstance } from "fastify";
import websocket from "@fastify/websocket";
import { WebSocket as WsClient } from "ws";
import { isAction, logLine, type WorkerConfig } from "@metro/shared";
import type { BrowserPool } from "./browser-pool.js";
import type { SessionManager } from "./session-mgr.js";
import { runAction } from "./actions.js";
import { looksLikeInterstitial } from "./interstitial.js";
import type { WorkerMetrics } from "./metrics.js";
import type { CdpBrowserManager } from "./cdp-browser.js";
import { createUrlGuard } from "./net-guard.js";
import { createRobotsGuard } from "./robots-guard.js";

export interface ServerDeps {
  config: WorkerConfig;
  pool: BrowserPool;
  sessions: SessionManager;
  isDraining?: () => boolean;
  metrics?: WorkerMetrics;
  cdp?: CdpBrowserManager;
}

function isExhausted(err: unknown): boolean {
  return err instanceof Error && /exhausted/i.test(err.message);
}

export function buildServer(deps: ServerDeps): FastifyInstance {
  const { config, pool, sessions, isDraining, metrics, cdp } = deps;
  const app = Fastify({ logger: false, forceCloseConnections: true });
  const draining = (): boolean => isDraining?.() ?? false;

  app.addHook("onResponse", async (req, reply) => {
    const traceId = (req.headers["x-trace-id"] as string) || randomUUID();
    logLine({
      t: "req",
      app: "worker",
      traceId,
      method: req.method,
      route: req.routeOptions?.url ?? "unmatched",
      status: reply.statusCode,
      ms: Math.round(reply.elapsedTime),
    });
  });
  const PUBLIC = new Set(["/healthz", "/metrics", "/stats"]);
  const urlGuard = createUrlGuard({
    allowPrivate: config.ssrfAllowPrivate,
    denyHosts: config.ssrfDenyHosts,
    allowHosts: config.ssrfAllowHosts,
  });
  const actionOpts = () => ({
    navTimeoutMs: config.navTimeoutMs,
    assertUrlAllowed: (url: string) => urlGuard.assertAllowed(url),
  });
  const robotsGuard = config.robotsEnforce
    ? createRobotsGuard({ userAgent: config.robotsUserAgent })
    : undefined;

  if (config.internalToken) {
    app.addHook("onRequest", async (req, reply) => {
      if (PUBLIC.has(req.url.split("?")[0])) return;
      if (req.headers["x-internal-token"] !== config.internalToken) {
        return reply.code(401).send({ error: "unauthorized" });
      }
    });
  }

  if (metrics) {
    app.addHook("onResponse", async (req, reply) => {
      metrics.requestDuration
        .labels(req.routeOptions?.url ?? "unmatched", String(reply.statusCode))
        .observe(reply.elapsedTime / 1000);
    });
    app.get("/metrics", async (_req, reply) => {
      reply.header("content-type", metrics.contentType);
      return metrics.render();
    });
    app.get("/stats", async () => metrics.stats());
  }

  app.get("/healthz", async () => ({
    status: draining() ? "draining" : "ok",
    draining: draining(),
    poolAvailable: draining() ? 0 : pool.available(),
    poolSize: pool.size(),
    sessions: sessions.count(),
    tenant: config.workerTenant || undefined,
  }));

  app.post("/sessions", async (_req, reply) => {
    if (draining()) return reply.code(503).send({ error: "draining" });
    try {
      const session = await sessions.create();
      return reply.code(201).send({ id: session.id });
    } catch (err) {
      if (isExhausted(err)) return reply.code(429).send({ error: "pool exhausted" });
      throw err;
    }
  });

  app.post<{ Params: { id: string }; Body: unknown }>(
    "/sessions/:id/action",
    async (req, reply) => {
      const context = sessions.get(req.params.id);
      if (!context) return reply.code(404).send({ error: "session not found" });
      if (!isAction(req.body)) {
        return reply.code(400).send({ error: "invalid action" });
      }
      const result = await runAction(context, req.body, actionOpts());
      return reply.code(200).send(result);
    },
  );

  app.delete<{ Params: { id: string } }>("/sessions/:id", async (req, reply) => {
    await sessions.destroy(req.params.id);
    return reply.code(204).send();
  });

  app.post<{ Body: { url?: string; fullPage?: boolean } }>(
    "/screenshot",
    async (req, reply) => {
      if (draining()) return reply.code(503).send({ error: "draining" });
      const url = req.body?.url;
      if (typeof url !== "string" || url.length === 0) {
        return reply.code(400).send({ error: "url required" });
      }
      let context;
      try {
        context = await pool.acquire();
      } catch (err) {
        if (isExhausted(err)) return reply.code(429).send({ error: "pool exhausted" });
        throw err;
      }
      try {
        const nav = await runAction(context, { type: "navigate", url }, actionOpts());
        if (!nav.ok) return reply.code(502).send({ error: nav.error });
        const shot = await runAction(
          context,
          { type: "screenshot", fullPage: req.body?.fullPage ?? false },
          actionOpts(),
        );
        if (!shot.ok) return reply.code(502).send({ error: shot.error });
        return reply.code(200).send({ image: shot.data });
      } finally {
        await pool.release(context);
      }
    },
  );

  app.post<{ Body: { url?: string; selectors?: Record<string, string>; formats?: Array<"text" | "markdown"> } }>(
    "/scrape",
    async (req, reply) => {
      if (draining()) return reply.code(503).send({ error: "draining" });
      const url = req.body?.url;
      if (typeof url !== "string" || url.length === 0) {
        return reply.code(400).send({ error: "url required" });
      }
      // Respect the target's robots.txt before spending a browser context.
      if (robotsGuard) {
        const robots = await robotsGuard.check(url);
        // Audit every decision that actually consulted a robots.txt. `fetched`
        // is false for data:/about: (no host) — nothing to audit there.
        if (robots.fetched) {
          logLine({
            t: robots.allowed ? "robots.check" : "robots.block",
            app: "worker",
            traceId: (req.headers["x-trace-id"] as string) || "",
            url,
            ua: config.robotsUserAgent,
            verdict: robots.allowed ? "allowed" : "disallowed",
            matchedAgent: robots.matchedAgent,
            rule: robots.matchedRule ?? null,
            crawlDelay: robots.crawlDelay ?? null,
          });
        }
        if (!robots.allowed) {
          return reply.code(403).send({
            error: "robots_disallow",
            matchedAgent: robots.matchedAgent,
            rule: robots.matchedRule,
          });
        }
      }
      let context;
      try {
        context = await pool.acquire();
      } catch (err) {
        if (isExhausted(err)) return reply.code(429).send({ error: "pool exhausted" });
        throw err;
      }
      try {
        const nav = await runAction(context, { type: "navigate", url }, actionOpts());
        if (!nav.ok) return reply.code(502).send({ error: nav.error });
        const navMeta = nav.data as
          | { status?: number; headers?: Record<string, string | undefined> }
          | undefined;
        const ex = await runAction(
          context,
          { type: "extract", selectors: req.body?.selectors, formats: req.body?.formats },
          actionOpts(),
        );
        if (!ex.ok) return reply.code(502).send({ error: ex.error });
        const exData = ex.data as { title?: string; text?: string } | undefined;
        // Do not report a bot-protection challenge (or an empty shell) as a
        // successful scrape. 502 = upstream did not serve usable content.
        const verdict = looksLikeInterstitial({
          status: navMeta?.status,
          headers: navMeta?.headers,
          title: exData?.title,
          text: exData?.text,
        });
        if (verdict.blocked) {
          return reply.code(502).send({ error: "interstitial", reason: verdict.reason });
        }
        return reply.code(200).send({ ok: true, data: ex.data });
      } finally {
        await pool.release(context);
      }
    },
  );

  if (cdp) {
    // Registered as a nested plugin (rather than `void app.register(websocket)`
    // followed by sibling route calls) so that `@fastify/websocket`'s `onRoute`
    // hook is guaranteed to be installed before these routes are declared.
    // Without the `await`, the plugin body — and the hook it adds that turns
    // `{ websocket: true }` into the special wsHandler(socket, request) dispatch
    // — runs later in the boot queue than synchronous app.get/post/delete calls,
    // so the route would be invoked as a plain (request, reply) HTTP handler.
    app.register(async (instance) => {
      await instance.register(websocket);

      instance.post("/cdp", async (_req, reply) => {
        if (draining()) return reply.code(503).send({ error: "draining" });
        try {
          const { id } = await cdp.create();
          return reply.code(201).send({ id });
        } catch (err) {
          if (err instanceof Error && /capacity/i.test(err.message)) {
            return reply.code(429).send({ error: "cdp capacity reached" });
          }
          throw err;
        }
      });

      instance.delete<{ Params: { id: string } }>("/cdp/:id", async (req, reply) => {
        await cdp.release(req.params.id);
        return reply.code(204).send();
      });

      instance.get<{ Params: { id: string } }>("/cdp/:id", { websocket: true }, (socket, req) => {
        const url = cdp.wsUrl(req.params.id);
        if (!url) { socket.close(); return; }
        const upstream = new WsClient(url, { maxPayload: 256 * 1024 * 1024 });
        const queue: string[] = [];
        upstream.on("open", () => { for (const m of queue) upstream.send(m); queue.length = 0; });
        socket.on("message", (data: unknown) => {
          cdp.touch(req.params.id);
          const text = String(data);
          if (upstream.readyState === WsClient.OPEN) upstream.send(text);
          else queue.push(text);
        });
        upstream.on("message", (data: unknown) => { socket.send(String(data)); });
        const closeBoth = () => {
          try { socket.close(); } catch { /* ignore */ }
          try { upstream.close(); } catch { /* ignore */ }
        };
        socket.on("close", closeBoth);
        socket.on("error", closeBoth);
        upstream.on("close", closeBoth);
        upstream.on("error", closeBoth);
      });
    });
  }

  return app;
}
