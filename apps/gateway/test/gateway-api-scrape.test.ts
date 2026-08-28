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

function startStub(): Promise<string> {
  return new Promise((resolve) => {
    worker = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        if (req.method === "POST" && req.url === "/scrape") {
          const parsed = body ? JSON.parse(body) : {};
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, data: { url: parsed.url, title: "T", text: "hi", fields: {} } }));
        } else {
          res.writeHead(404); res.end();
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

function registryOf(w: WorkerInfo[]): WorkerRegistry {
  return { list: async () => w, get: async (id) => w.find((x) => x.id === id), pick: async () => w.find((x) => x.poolAvailable > 0) };
}

beforeEach(async () => {
  await startStub();
  const registry = registryOf([{ id: "w1", address: workerBase, poolAvailable: 4, poolSize: 4 }]);
  const sessions = new InMemorySessionMap(60_000);
  app = buildGateway({ router: new Router(registry, sessions), registry, sessions, internalToken: "tok" });
});

afterEach(async () => { await app.close(); worker.close(); });

describe("gateway /scrape", () => {
  it("proxies a scrape and returns data", async () => {
    const res = await app.inject({ method: "POST", url: "/scrape", payload: { url: "https://x", selectors: { a: "#a" } } });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.title).toBe("T");
  });

  it("returns 400 when url is missing", async () => {
    const res = await app.inject({ method: "POST", url: "/scrape", payload: {} });
    expect(res.statusCode).toBe(400);
  });
});
