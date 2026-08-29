import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import Fastify, { type FastifyInstance, type FastifyRequest, type FastifyReply } from "fastify";
import websocket from "@fastify/websocket";
import fastifyStatic from "@fastify/static";
import { WebSocket as WsClient } from "ws";
import type { WorkerRegistry } from "@metro/shared";
import { NoWorkerError, NoWorkersError, NoCapacityError, type Router } from "./router.js";
import type { SessionMap } from "./session-map.js";
import { proxyJson } from "./proxy.js";
import type { Authenticator } from "./auth.js";
import type { Quotas } from "./quotas.js";
import type { Principal } from "./key-store.js";
import type { ArtifactStore } from "./artifact-store.js";
import { createGatewayMetrics } from "./metrics.js";
import { logLine, type JobQueue, type JobType } from "@metro/shared";

export interface GatewayDeps {
  router: Router;
  registry: WorkerRegistry;
  sessions: SessionMap;
  internalToken: string;
  authenticator?: Authenticator;
  quotas?: Quotas;
  artifactStore?: ArtifactStore;
  jobQueue?: JobQueue;
  dashboardDir?: string;
}

interface WithPrincipal {
  principal?: Principal;
}

export function buildGateway(deps: GatewayDeps): FastifyInstance {
  const { router, registry, sessions, internalToken, authenticator, quotas, artifactStore, jobQueue, dashboardDir } = deps;
  const app = Fastify({ logger: false, forceCloseConnections: true });

  const metrics = createGatewayMetrics({
    registeredWorkers: async () => (await registry.list()).length,
    jobsQueued: jobQueue ? () => jobQueue.depth() : undefined,
  });

  app.addHook("onRequest", async (req) => {
    (req as typeof req & { traceId?: string }).traceId =
      (req.headers["x-trace-id"] as string) || randomUUID();
  });

  const traceOf = (req: FastifyRequest): string | undefined =>
    (req as FastifyRequest & { traceId?: string }).traceId;

  app.addHook("onResponse", async (req, reply) => {
    const route = req.routeOptions?.url ?? "unmatched";
    const status = String(reply.statusCode);
    metrics.requests.labels(route, status).inc();
    metrics.requestDuration.labels(route, status).observe(reply.elapsedTime / 1000);
    logLine({ t: "req", app: "gateway", traceId: traceOf(req), method: req.method, route, status: reply.statusCode, ms: Math.round(reply.elapsedTime) });
  });

  app.get("/metrics", async (_req, reply) => {
    reply.header("content-type", metrics.contentType);
    return metrics.render();
  });
  app.get("/stats", async () => metrics.stats());

  const PUBLIC = new Set<string>(["/healthz", "/metrics", "/stats"]);

  // A websocket upgrade request that gets rejected before the 101 handshake
  // (401 here, or 403 from a route's preHandler below) leaves a raw socket
  // that Node's normal keep-alive bookkeeping never attaches to — it was
  // handed to fastify.routing() by @fastify/websocket's manual 'upgrade'
  // listener, not through the ordinary request/response cycle. A client
  // library that doesn't proactively abort on an unexpected response (e.g.
  // `ws`, once something is listening for 'unexpected-response') leaves its
  // end of the TCP connection open too, so a graceful "Connection: close"
  // half-close never completes and app.close() hangs waiting for the socket.
  // Destroying the raw socket once the response has flushed closes our side
  // immediately (a hard reset), which is enough for Node to consider it gone.
  const isWsUpgrade = (req: FastifyRequest): boolean =>
    req.headers.upgrade?.toLowerCase() === "websocket";

  const rejectWsUpgrade = (reply: FastifyReply): void => {
    reply.raw.once("finish", () => reply.raw.socket?.destroy());
  };

  if (authenticator) {
    app.addHook("onRequest", async (req, reply) => {
      const path = req.url.split("?")[0];
      if (PUBLIC.has(path) || path.startsWith("/artifacts/") || path === "/ui" || path.startsWith("/ui/")) return;
      const principal = await authenticator.authenticate(req.headers.authorization);
      if (!principal) {
        if (isWsUpgrade(req)) {
          reply.header("connection", "close");
          rejectWsUpgrade(reply);
        }
        return reply.code(401).send({ error: "unauthorized" });
      }
      (req as FastifyRequest & WithPrincipal).principal = principal;
    });
  }

  const principalOf = (req: FastifyRequest): Principal | undefined =>
    (req as FastifyRequest & WithPrincipal).principal;

  const consumeRps = async (req: FastifyRequest, reply: FastifyReply): Promise<boolean> => {
    const p = principalOf(req);
    if (!quotas || !p) return true;
    if (!(await quotas.tryConsumeRps(p.id, p.rps))) {
      reply.code(429).send({ error: "rate limit exceeded" });
      return false;
    }
    return true;
  };

  const handleNoWorker = (err: unknown, reply: FastifyReply): boolean => {
    if (err instanceof NoCapacityError) {
      metrics.saturation.inc();
      reply.code(429).header("retry-after", "1").send({ error: "at capacity" });
      return true;
    }
    if (err instanceof NoWorkersError || err instanceof NoWorkerError) {
      reply.code(503).send({ error: "no workers registered" });
      return true;
    }
    return false;
  };

  const requireAdmin = (req: FastifyRequest, reply: FastifyReply): boolean => {
    const p = principalOf(req);
    if (!p || !p.capabilities.includes("admin")) {
      reply.code(403).send({ error: "admin capability required" });
      return false;
    }
    return true;
  };

  app.get("/admin/overview", async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const workers = await registry.list();
    const sessionList = await sessions.list();
    const byWorker: Record<string, number> = {};
    for (const s of sessionList) byWorker[s.workerId] = (byWorker[s.workerId] ?? 0) + 1;
    return reply.send({
      workers: workers.map((w) => ({
        id: w.id, address: w.address, tenant: w.tenant ?? "shared",
        poolAvailable: w.poolAvailable, poolSize: w.poolSize,
      })),
      sessions: { total: sessionList.length, byWorker },
      jobsQueued: jobQueue ? await jobQueue.depth() : 0,
    });
  });

  app.get("/admin/sessions", async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const now = Date.now();
    const list = await sessions.list();
    return reply.send(
      list.map((s) => ({
        id: s.id, workerId: s.workerId, owner: s.principalId,
        ageMs: Math.max(0, now - s.createdAt),
        expiresInMs: Math.max(0, s.expiresAt - now),
      })),
    );
  });

  app.get("/healthz", async () => ({
    status: "ok",
    workers: (await registry.list()).length,
  }));

  app.post("/sessions", async (req, reply) => {
    if (!(await consumeRps(req, reply))) return;
    const p = principalOf(req);
    if (quotas && p) {
      if (!(await quotas.tryAcquireSession(p.id, p.maxConcurrent))) {
        return reply.code(429).send({ error: "concurrent session limit reached" });
      }
    }
    let worker;
    try {
      worker = await router.pickWorker(principalOf(req)?.tenant);
    } catch (err) {
      if (p && quotas) await quotas.releaseSession(p.id);
      if (handleNoWorker(err, reply)) return;
      throw err;
    }
    const result = await proxyJson(worker.address, "POST", "/sessions", undefined, internalToken, traceOf(req));
    if (result.status === 201 && result.json && typeof result.json === "object") {
      const id = (result.json as { id?: string }).id;
      if (id) await sessions.set(id, worker.id, p?.id);
    } else if (p && quotas) {
      await quotas.releaseSession(p.id);
    }
    return reply.code(result.status).send(result.json);
  });

  app.post<{ Params: { id: string }; Body: unknown }>(
    "/sessions/:id/action",
    async (req, reply) => {
      if (!(await consumeRps(req, reply))) return;
      const worker = await router.workerForSession(req.params.id);
      if (!worker) return reply.code(404).send({ error: "session not found" });
      const result = await proxyJson(
        worker.address, "POST", `/sessions/${req.params.id}/action`, req.body, internalToken, traceOf(req),
      );
      return reply.code(result.status).send(result.json);
    },
  );

  app.delete<{ Params: { id: string } }>("/sessions/:id", async (req, reply) => {
    const worker = await router.workerForSession(req.params.id);
    if (!worker) {
      // Unknown/expired session: no quota change (prevents slot-release abuse).
      return reply.code(204).send();
    }
    const owner = await sessions.owner(req.params.id);
    const p = principalOf(req);
    // Only the owning principal (or an admin) may terminate a known session.
    // When auth is off there is no recorded owner, so this stays permissive.
    if (owner !== undefined) {
      const isAdmin = p?.capabilities.includes("admin") ?? false;
      if (!isAdmin && p?.id !== owner) {
        return reply.code(403).send({ error: "not session owner" });
      }
    }
    await proxyJson(worker.address, "DELETE", `/sessions/${req.params.id}`, undefined, internalToken, traceOf(req));
    await sessions.delete(req.params.id);
    if (quotas && owner) await quotas.releaseSession(owner);
    return reply.code(204).send();
  });

  app.post<{ Body: { url?: string; selectors?: Record<string, string>; formats?: Array<"text" | "markdown"> } }>(
    "/scrape",
    async (req, reply) => {
      if (!(await consumeRps(req, reply))) return;
      const url = req.body?.url;
      if (typeof url !== "string" || url.length === 0) {
        return reply.code(400).send({ error: "url required" });
      }
      let worker;
      try {
        worker = await router.pickWorker(principalOf(req)?.tenant);
      } catch (err) {
        if (handleNoWorker(err, reply)) return;
        throw err;
      }
      const result = await proxyJson(worker.address, "POST", "/scrape", req.body, internalToken, traceOf(req));
      return reply.code(result.status).send(result.json);
    },
  );

  if (artifactStore) {
    app.post<{ Body: { url?: string; fullPage?: boolean } }>("/screenshot", async (req, reply) => {
      if (!(await consumeRps(req, reply))) return;
      const url = req.body?.url;
      if (typeof url !== "string" || url.length === 0) {
        return reply.code(400).send({ error: "url required" });
      }
      let worker;
      try {
        worker = await router.pickWorker(principalOf(req)?.tenant);
      } catch (err) {
        if (handleNoWorker(err, reply)) return;
        throw err;
      }
      const result = await proxyJson(
        worker.address, "POST", "/screenshot",
        { url, fullPage: req.body?.fullPage ?? false }, internalToken, traceOf(req),
      );
      if (result.status !== 200 || !result.json || typeof result.json !== "object") {
        return reply.code(result.status).send(result.json);
      }
      const image = (result.json as { image?: string }).image;
      if (!image) return reply.code(502).send({ error: "worker returned no image" });
      const stored = await artifactStore.put(Buffer.from(image, "base64"), "image/png");
      return reply.code(200).send({ url: stored.url });
    });

    app.get<{ Params: { id: string } }>("/artifacts/:id", async (req, reply) => {
      if (!artifactStore.get) return reply.code(404).send({ error: "not found" });
      const art = await artifactStore.get(req.params.id);
      if (!art) return reply.code(404).send({ error: "not found" });
      return reply.header("content-type", art.contentType).send(art.bytes);
    });
  }

  if (jobQueue) {
    app.post<{ Body: { type?: string; url?: string; fullPage?: boolean; selectors?: Record<string, string>; formats?: Array<"text" | "markdown">; callbackUrl?: string } }>("/jobs", async (req, reply) => {
      if (!(await consumeRps(req, reply))) return;
      const type = req.body?.type;
      if (type !== "screenshot" && type !== "pdf" && type !== "scrape") {
        return reply.code(400).send({ error: "invalid job type" });
      }
      const url = req.body?.url;
      if (typeof url !== "string" || url.length === 0) {
        return reply.code(400).send({ error: "url required" });
      }
      const params = type === "scrape" ? { selectors: req.body?.selectors, formats: req.body?.formats } : undefined;
      const job = await jobQueue.enqueue({ type: type as JobType, url, fullPage: req.body?.fullPage, params, callbackUrl: req.body?.callbackUrl });
      return reply.code(202).send({ id: job.id });
    });

    app.get<{ Params: { id: string } }>("/jobs/:id", async (req, reply) => {
      const job = await jobQueue.get(req.params.id);
      if (!job) return reply.code(404).send({ error: "job not found" });
      return reply.code(200).send({ id: job.id, type: job.type, state: job.state, error: job.error });
    });

    app.get<{ Params: { id: string } }>("/jobs/:id/result", async (req, reply) => {
      const job = await jobQueue.get(req.params.id);
      if (!job || job.state !== "done") return reply.code(404).send({ error: "result not ready" });
      const result = await jobQueue.getResult(req.params.id);
      if (!result) return reply.code(404).send({ error: "result not found" });
      return reply.header("content-type", result.contentType).send(result.bytes);
    });
  }

  // Registered as a nested plugin (rather than `void app.register(websocket)`
  // followed by sibling route calls) so that `@fastify/websocket`'s `onRoute`
  // hook is guaranteed to be installed before this route is declared. Without
  // the `await`, the route would be invoked as a plain (request, reply) HTTP
  // handler instead of the special wsHandler(socket, request) dispatch.
  // The parent's auth onRequest hook is inherited by this child plugin, so
  // unauthenticated requests are already 401'd before reaching this plugin.
  void app.register(async (instance) => {
    await instance.register(websocket);

    instance.get(
      "/cdp",
      {
        websocket: true,
        // The capability check MUST run in preHandler, not inside the ws
        // handler below. By the time @fastify/websocket invokes the ws
        // handler, it has already completed the 101 handshake (the client's
        // 'open' event has already fired) — closing the socket there is a
        // clean disconnect, not a rejected handshake. preHandler runs before
        // the handler is ever reached, so reply.send() here short-circuits
        // the request with a normal (non-upgraded) HTTP response and the
        // upgrade never happens.
        preHandler: async (req, reply) => {
          const principal = principalOf(req);
          if (!principal || !principal.capabilities.includes("cdp")) {
            if (isWsUpgrade(req)) {
              reply.header("connection", "close");
              rejectWsUpgrade(reply);
            }
            reply.code(403).send({ error: "cdp capability required" });
          }
        },
      },
      async (socket, req) => {
        // Client->upstream message pipe, close/error cleanup, and worker
        // release are all wired up synchronously below, before any `await`.
        // The client can send its first frame — or disconnect — the instant
        // it sees the 101 response, i.e. before router.pickWorker()/
        // proxyJson() below resolve. If those listeners were only attached
        // after those awaits, an early message would fire on an unlistened
        // EventEmitter and be lost forever (ws does not buffer/replay past
        // events), and an early disconnect would leave the worker-side
        // browser leaked until its TTL reaps it (cleanup would never run,
        // since it only existed inside the post-await closure). `workerAddr`
        // and `cdpId` are filled in once known, so releaseWorker() is a no-op
        // until both are set, and effective (even from a disconnect that
        // happened during the create-await window) as soon as they are.
        let workerAddr: string | undefined;
        let cdpId: string | undefined;
        let upstream: WsClient | undefined;
        let released = false;
        let clientClosed = false;
        const pending: string[] = [];

        const releaseWorker = () => {
          if (released || !workerAddr || !cdpId) return;
          released = true;
          void proxyJson(workerAddr, "DELETE", `/cdp/${cdpId}`, undefined, internalToken, traceOf(req)).catch(() => {});
        };
        const cleanup = () => {
          try { socket.close(); } catch { /* ignore */ }
          if (upstream) { try { upstream.close(); } catch { /* ignore */ } }
          releaseWorker();
        };

        // Attach client listeners synchronously so a disconnect during the
        // create-await window is not lost.
        socket.on("message", (data: unknown) => {
          const text = String(data);
          if (upstream && upstream.readyState === WsClient.OPEN) upstream.send(text);
          else pending.push(text);
        });
        socket.on("close", () => { clientClosed = true; cleanup(); });
        socket.on("error", () => { clientClosed = true; cleanup(); });

        let worker;
        try {
          worker = await router.pickWorker(principalOf(req)?.tenant);
        } catch {
          socket.close(1011, "no worker");
          return;
        }
        workerAddr = worker.address;
        const created = await proxyJson(worker.address, "POST", "/cdp", undefined, internalToken, traceOf(req));
        if (created.status !== 201 || !created.json || typeof created.json !== "object") {
          socket.close(1011, "cdp create failed");
          return;
        }
        const id = (created.json as { id?: string }).id;
        if (!id) {
          socket.close(1011);
          return;
        }
        cdpId = id;

        // If the client already went away while we were creating the browser,
        // release it immediately instead of leaking it until the TTL reap.
        if (clientClosed) {
          releaseWorker();
          return;
        }

        const wsBase = worker.address.replace(/^http/, "ws");
        upstream = new WsClient(`${wsBase}/cdp/${id}`, {
          headers: { "x-internal-token": internalToken },
          maxPayload: 256 * 1024 * 1024,
        });
        upstream.on("open", () => {
          for (const m of pending) upstream!.send(m);
          pending.length = 0;
        });
        upstream.on("message", (data: unknown) => {
          socket.send(String(data));
        });
        upstream.on("close", cleanup);
        upstream.on("error", cleanup);
      },
    );
  });

  // @fastify/static's redirect option is a no-op when the prefix already ends
  // in "/"; register the bare-path redirect explicitly so /ui → /ui/ works.
  app.get("/ui", async (_req, reply) => reply.code(301).redirect("/ui/"));

  if (dashboardDir && existsSync(join(dashboardDir, "index.html"))) {
    void app.register(fastifyStatic, { root: dashboardDir, prefix: "/ui/" });
  } else {
    app.get("/ui/", async (_req, reply) =>
      reply.code(503).send({ error: "dashboard not built", hint: "npm run build:ui" }),
    );
  }

  return app;
}
