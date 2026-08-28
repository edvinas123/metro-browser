import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createServer, type Server } from "node:http";
import type { FastifyInstance } from "fastify";
import type { WorkerInfo, WorkerRegistry } from "@metro/shared";
import { buildGateway } from "../src/gateway-api.js";
import { Router } from "../src/router.js";
import { InMemorySessionMap } from "../src/session-map.js";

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
        } else if (req.method === "POST" && req.url === "/sessions/sess-1/action") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, type: JSON.parse(body).type }));
        } else if (req.method === "DELETE" && req.url === "/sessions/sess-1") {
          res.writeHead(204);
          res.end();
        } else {
          res.writeHead(404);
          res.end(JSON.stringify({ error: "nf" }));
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

beforeEach(async () => {
  await startStubWorker();
  const workers: WorkerInfo[] = [
    { id: "w1", address: workerBase, poolAvailable: 4, poolSize: 4 },
  ];
  const registry = registryOf(workers);
  const sessions = new InMemorySessionMap(60_000);
  const router = new Router(registry, sessions);
  app = buildGateway({ router, registry, sessions, internalToken: "tok" });
});

afterEach(async () => {
  await app.close();
  worker.close();
});

describe("gateway-api", () => {
  it("GET /healthz reports worker count", async () => {
    const res = await app.inject({ method: "GET", url: "/healthz" });
    expect(res.statusCode).toBe(200);
    expect(res.json().workers).toBe(1);
  });

  it("routes a full session lifecycle to the pinned worker", async () => {
    const create = await app.inject({ method: "POST", url: "/sessions" });
    expect(create.statusCode).toBe(201);
    expect(create.json().id).toBe("sess-1");

    const action = await app.inject({
      method: "POST",
      url: "/sessions/sess-1/action",
      payload: { type: "read" },
    });
    expect(action.statusCode).toBe(200);
    expect(action.json()).toEqual({ ok: true, type: "read" });

    const del = await app.inject({ method: "DELETE", url: "/sessions/sess-1" });
    expect(del.statusCode).toBe(204);
  });

  it("returns 404 for an action on an unknown session", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/sessions/ghost/action",
      payload: { type: "read" },
    });
    expect(res.statusCode).toBe(404);
  });

  it("returns 503 when no worker is available", async () => {
    const registry = registryOf([]);
    const sessions = new InMemorySessionMap(60_000);
    const empty = buildGateway({
      router: new Router(registry, sessions),
      registry,
      sessions,
      internalToken: "tok",
    });
    try {
      const res = await empty.inject({ method: "POST", url: "/sessions" });
      expect(res.statusCode).toBe(503);
    } finally {
      await empty.close();
    }
  });
});
