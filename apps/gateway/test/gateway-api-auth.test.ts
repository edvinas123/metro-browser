import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createServer, type Server } from "node:http";
import type { FastifyInstance } from "fastify";
import type { WorkerInfo, WorkerRegistry } from "@metro/shared";
import { buildGateway } from "../src/gateway-api.js";
import { Router } from "../src/router.js";
import { InMemorySessionMap } from "../src/session-map.js";
import { InMemoryQuotas } from "../src/quotas.js";
import { ApiKeyAuthenticator, CompositeAuthenticator, JwtVerifier } from "../src/auth.js";
import { InMemoryKeyStore } from "../src/key-store.js";

let worker: Server;
let workerBase = "";
let app: FastifyInstance;

function startStubWorker(): Promise<string> {
  return new Promise((resolve) => {
    worker = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        if (req.method === "POST" && req.url === "/sessions") {
          res.writeHead(201, { "content-type": "application/json" });
          res.end(JSON.stringify({ id: "sess-1" }));
        } else if (req.method === "DELETE" && req.url === "/sessions/sess-1") {
          res.writeHead(204); res.end();
        } else {
          res.writeHead(404); res.end(JSON.stringify({ error: "nf" }));
        }
      });
    });
    worker.listen(0, "127.0.0.1", () => {
      const addr = worker.address();
      workerBase = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
      resolve(workerBase);
    });
  });
}

function registryOf(workers: WorkerInfo[]): WorkerRegistry {
  return {
    list: async () => workers,
    get: async (id) => workers.find((w) => w.id === id),
    pick: async () => workers.find((w) => w.poolAvailable > 0),
  };
}

const KEY = "mb_team";

beforeEach(async () => {
  await startStubWorker();
  const registry = registryOf([{ id: "w1", address: workerBase, poolAvailable: 4, poolSize: 4 }]);
  const sessions = new InMemorySessionMap(60_000);
  const store = new InMemoryKeyStore([{ key: KEY, principal: "team", maxConcurrent: 1, rps: 100 }]);
  const authenticator = new CompositeAuthenticator(
    new JwtVerifier("s", { maxConcurrent: 1, rps: 100 }),
    new ApiKeyAuthenticator(store),
  );
  app = buildGateway({
    router: new Router(registry, sessions),
    registry,
    sessions,
    internalToken: "tok",
    authenticator,
    quotas: new InMemoryQuotas(() => 0),
  });
});

afterEach(async () => {
  await app.close();
  worker.close();
});

describe("gateway-api auth + quotas", () => {
  it("rejects an unauthenticated request with 401", async () => {
    const res = await app.inject({ method: "POST", url: "/sessions" });
    expect(res.statusCode).toBe(401);
  });

  it("allows /healthz without auth", async () => {
    const res = await app.inject({ method: "GET", url: "/healthz" });
    expect(res.statusCode).toBe(200);
  });

  it("accepts a valid api key", async () => {
    const res = await app.inject({
      method: "POST", url: "/sessions",
      headers: { authorization: `Bearer ${KEY}` },
    });
    expect(res.statusCode).toBe(201);
  });

  it("enforces the concurrent-session cap with 429", async () => {
    const h = { authorization: `Bearer ${KEY}` };
    const first = await app.inject({ method: "POST", url: "/sessions", headers: h });
    expect(first.statusCode).toBe(201);
    const second = await app.inject({ method: "POST", url: "/sessions", headers: h });
    expect(second.statusCode).toBe(429);
    await app.inject({ method: "DELETE", url: "/sessions/sess-1", headers: h });
    const third = await app.inject({ method: "POST", url: "/sessions", headers: h });
    expect(third.statusCode).toBe(201);
  });

  it("does not free a concurrent slot when deleting an unknown session id", async () => {
    const h = { authorization: `Bearer ${KEY}` };
    const first = await app.inject({ method: "POST", url: "/sessions", headers: h });
    expect(first.statusCode).toBe(201); // cap is 1, slot now held
    // Deleting a session id that was never created must NOT free the held slot.
    const delUnknown = await app.inject({ method: "DELETE", url: "/sessions/ghost-id", headers: h });
    expect(delUnknown.statusCode).toBe(204);
    const second = await app.inject({ method: "POST", url: "/sessions", headers: h });
    expect(second.statusCode).toBe(429); // still at cap — bypass is closed
  });
});
