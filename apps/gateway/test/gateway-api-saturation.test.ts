import { describe, it, expect, afterEach } from "vitest";
import type { FastifyInstance } from "fastify";
import type { WorkerInfo, WorkerRegistry } from "@metro/shared";
import { buildGateway } from "../src/gateway-api.js";
import { Router } from "../src/router.js";
import { InMemorySessionMap } from "../src/session-map.js";

let app: FastifyInstance | undefined;
afterEach(async () => { await app?.close(); app = undefined; });

function registryOf(workers: WorkerInfo[]): WorkerRegistry {
  return {
    list: async () => workers,
    get: async (id) => workers.find((w) => w.id === id),
    pick: async () => workers.find((w) => w.poolAvailable > 0),
  };
}

function gw(workers: WorkerInfo[]): FastifyInstance {
  const registry = registryOf(workers);
  const sessions = new InMemorySessionMap(60_000);
  return buildGateway({ router: new Router(registry, sessions), registry, sessions, internalToken: "tok" });
}

describe("gateway saturation backpressure", () => {
  it("returns 429 + Retry-After when all workers are full", async () => {
    app = gw([{ id: "w1", address: "http://x", poolAvailable: 0, poolSize: 4 }]);
    const res = await app.inject({ method: "POST", url: "/sessions" });
    expect(res.statusCode).toBe(429);
    expect(res.headers["retry-after"]).toBe("1");
  });

  it("returns 503 when no workers are registered", async () => {
    app = gw([]);
    const res = await app.inject({ method: "POST", url: "/sessions" });
    expect(res.statusCode).toBe(503);
  });

  it("serves /metrics and /stats and counts saturation", async () => {
    app = gw([{ id: "w1", address: "http://x", poolAvailable: 0, poolSize: 4 }]);
    await app.inject({ method: "POST", url: "/sessions" }); // triggers a saturation 429
    const m = await app.inject({ method: "GET", url: "/metrics" });
    expect(m.statusCode).toBe(200);
    expect(m.body).toContain("metro_gateway_saturation_total");
    expect(m.body).toContain("metro_registered_workers 1");
    const st = await app.inject({ method: "GET", url: "/stats" });
    expect(st.statusCode).toBe(200);
    expect(st.json().registeredWorkers).toBe(1);
  });
});
