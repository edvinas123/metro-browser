import { describe, it, expect, afterEach } from "vitest";
import { createServer, type Server } from "node:http";
import type { FastifyInstance } from "fastify";
import type { WorkerInfo, WorkerRegistry } from "@metro/shared";
import { buildGateway } from "../src/gateway-api.js";
import { Router } from "../src/router.js";
import { InMemorySessionMap } from "../src/session-map.js";
import { InMemoryKeyStore } from "../src/key-store.js";
import { ApiKeyAuthenticator, CompositeAuthenticator, JwtVerifier } from "../src/auth.js";

const servers: Server[] = [];
let app: FastifyInstance | undefined;
afterEach(async () => { await app?.close(); app = undefined; while (servers.length) servers.pop()?.close(); });

function stubWorker(tag: string): Promise<string> {
  return new Promise((resolve) => {
    const srv = createServer((req, res) => {
      if (req.method === "POST" && req.url === "/sessions") {
        res.writeHead(201, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: `sess-${tag}` }));
      } else { res.writeHead(404); res.end(); }
    });
    servers.push(srv);
    srv.listen(0, "127.0.0.1", () => {
      const a = srv.address();
      resolve(`http://127.0.0.1:${typeof a === "object" && a ? a.port : 0}`);
    });
  });
}

function registryOf(workers: WorkerInfo[]): WorkerRegistry {
  return { list: async () => workers, get: async (id) => workers.find((w) => w.id === id), pick: async () => workers[0] };
}

async function gw(workers: WorkerInfo[]): Promise<FastifyInstance> {
  const registry = registryOf(workers);
  const sessions = new InMemorySessionMap(60_000);
  const store = new InMemoryKeyStore([
    { key: "mb_acme", principal: "acme", maxConcurrent: 5, rps: 100, capabilities: [], tenant: "acme" },
    { key: "mb_shared", principal: "sh", maxConcurrent: 5, rps: 100, capabilities: [] },
  ]);
  const authenticator = new CompositeAuthenticator(new JwtVerifier("s", { maxConcurrent: 5, rps: 100 }), new ApiKeyAuthenticator(store));
  return buildGateway({ router: new Router(registry, sessions), registry, sessions, internalToken: "tok", authenticator });
}

describe("gateway tenant routing", () => {
  it("routes a tenant principal to its tenant worker", async () => {
    const acme = await stubWorker("acme");
    const shared = await stubWorker("shared");
    app = await gw([
      { id: "acme", address: acme, poolAvailable: 4, poolSize: 4, tenant: "acme" },
      { id: "shared", address: shared, poolAvailable: 4, poolSize: 4 },
    ]);
    const res = await app.inject({ method: "POST", url: "/sessions", headers: { authorization: "Bearer mb_acme" } });
    expect(res.statusCode).toBe(201);
    expect(res.json().id).toBe("sess-acme");
  });

  it("routes a shared principal to the shared worker", async () => {
    const acme = await stubWorker("acme");
    const shared = await stubWorker("shared");
    app = await gw([
      { id: "acme", address: acme, poolAvailable: 4, poolSize: 4, tenant: "acme" },
      { id: "shared", address: shared, poolAvailable: 4, poolSize: 4 },
    ]);
    const res = await app.inject({ method: "POST", url: "/sessions", headers: { authorization: "Bearer mb_shared" } });
    expect(res.statusCode).toBe(201);
    expect(res.json().id).toBe("sess-shared");
  });

  it("returns 503 when a tenant principal has no tenant worker", async () => {
    const shared = await stubWorker("shared");
    app = await gw([{ id: "shared", address: shared, poolAvailable: 4, poolSize: 4 }]);
    const res = await app.inject({ method: "POST", url: "/sessions", headers: { authorization: "Bearer mb_acme" } });
    expect(res.statusCode).toBe(503);
  });
});
