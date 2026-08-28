import { describe, it, expect, afterEach } from "vitest";
import { createServer, type Server } from "node:http";
import type { FastifyInstance } from "fastify";
import type { WorkerInfo, WorkerRegistry } from "@metro/shared";
import { buildGateway } from "../src/gateway-api.js";
import { Router } from "../src/router.js";
import { InMemorySessionMap } from "../src/session-map.js";

let worker: Server | undefined;
let app: FastifyInstance | undefined;
let seenTrace: string | undefined;
afterEach(async () => { await app?.close(); app = undefined; worker?.close(); worker = undefined; seenTrace = undefined; });

async function startWorker(): Promise<string> {
  worker = createServer((req, res) => {
    seenTrace = req.headers["x-trace-id"] as string | undefined;
    if (req.method === "POST" && req.url === "/sessions") {
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "s1" }));
    } else { res.writeHead(404); res.end(); }
  });
  await new Promise<void>((r) => worker!.listen(0, "127.0.0.1", r));
  const a = worker.address();
  return `http://127.0.0.1:${typeof a === "object" && a ? a.port : 0}`;
}

function registryOf(w: WorkerInfo[]): WorkerRegistry {
  return { list: async () => w, get: async (id) => w.find((x) => x.id === id), pick: async () => w[0] };
}

async function gw(base: string): Promise<FastifyInstance> {
  const registry = registryOf([{ id: "w1", address: base, poolAvailable: 4, poolSize: 4 }]);
  const sessions = new InMemorySessionMap(60_000);
  return buildGateway({ router: new Router(registry, sessions), registry, sessions, internalToken: "tok" });
}

describe("gateway trace id", () => {
  it("forwards an inbound x-trace-id to the worker", async () => {
    const base = await startWorker();
    app = await gw(base);
    await app.inject({ method: "POST", url: "/sessions", headers: { "x-trace-id": "inbound-9" } });
    expect(seenTrace).toBe("inbound-9");
  });

  it("generates a trace id when none is supplied", async () => {
    const base = await startWorker();
    app = await gw(base);
    await app.inject({ method: "POST", url: "/sessions" });
    expect(seenTrace).toBeTruthy();
    expect(String(seenTrace).length).toBeGreaterThan(0);
  });
});
