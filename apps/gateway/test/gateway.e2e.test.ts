import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { startWorker } from "@metro/browser-worker/src/server.js";
import { StaticWorkerRegistry } from "../src/static-registry.js";
import { InMemorySessionMap } from "../src/session-map.js";
import { Router } from "../src/router.js";
import { buildGateway } from "../src/gateway-api.js";
import type { FastifyInstance } from "fastify";

const TOKEN = "e2e-secret";
const PAGE = "data:text/html,<html><body><h1>Gate</h1></body></html>";

let workers: Array<{ port: number; stop: () => Promise<void> }> = [];
let app: FastifyInstance;

beforeAll(async () => {
  workers = await Promise.all([
    startWorker({ PORT: "0", POOL_SIZE: "1", INTERNAL_TOKEN: TOKEN }),
    startWorker({ PORT: "0", POOL_SIZE: "1", INTERNAL_TOKEN: TOKEN }),
  ]);
  const addresses = workers.map((w) => `http://127.0.0.1:${w.port}`);
  const registry = new StaticWorkerRegistry(addresses);
  const sessions = new InMemorySessionMap(60_000);
  app = buildGateway({
    router: new Router(registry, sessions),
    registry,
    sessions,
    internalToken: TOKEN,
  });
}, 60_000);

afterAll(async () => {
  await app?.close();
  await Promise.all(workers.map((w) => w.stop()));
});

describe("gateway e2e (two real workers)", () => {
  it("sees both workers via healthz", async () => {
    const res = await app.inject({ method: "GET", url: "/healthz" });
    expect(res.json().workers).toBe(2);
  });

  it("creates a session, navigates, reads, and deletes through the gateway", async () => {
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

    const read = await app.inject({
      method: "POST",
      url: `/sessions/${id}/action`,
      payload: { type: "read", format: "text" },
    });
    expect(read.statusCode).toBe(200);
    expect(String(read.json().data)).toContain("Gate");

    const del = await app.inject({ method: "DELETE", url: `/sessions/${id}` });
    expect(del.statusCode).toBe(204);
  }, 60_000);
});
