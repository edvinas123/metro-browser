import { describe, it, expect, afterEach } from "vitest";
import type { FastifyInstance } from "fastify";
import type { WorkerInfo, WorkerRegistry } from "@metro/shared";
import { InMemoryJobQueue } from "@metro/shared";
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

function gw(queue: InMemoryJobQueue): FastifyInstance {
  const registry = registryOf([]);
  const sessions = new InMemorySessionMap(60_000);
  return buildGateway({
    router: new Router(registry, sessions),
    registry, sessions, internalToken: "tok", jobQueue: queue,
  });
}

describe("gateway job routes", () => {
  it("accepts a job, reports status, and serves the result when done", async () => {
    const queue = new InMemoryJobQueue();
    app = gw(queue);

    const submit = await app.inject({
      method: "POST", url: "/jobs",
      payload: { type: "screenshot", url: "https://x" },
    });
    expect(submit.statusCode).toBe(202);
    const id = submit.json().id as string;

    const status = await app.inject({ method: "GET", url: `/jobs/${id}` });
    expect(status.statusCode).toBe(200);
    expect(status.json().state).toBe("queued");

    const early = await app.inject({ method: "GET", url: `/jobs/${id}/result` });
    expect(early.statusCode).toBe(404);

    await queue.dequeue();
    await queue.complete(id, Buffer.from([0x89, 0x50, 0x4e, 0x47]), "image/png");

    const result = await app.inject({ method: "GET", url: `/jobs/${id}/result` });
    expect(result.statusCode).toBe(200);
    expect(result.headers["content-type"]).toContain("image/png");
    expect(result.rawPayload.subarray(0, 4).toString("latin1")).toBe("\x89PNG");
  });

  it("rejects an invalid job type with 400", async () => {
    app = gw(new InMemoryJobQueue());
    const res = await app.inject({ method: "POST", url: "/jobs", payload: { type: "gif", url: "https://x" } });
    expect(res.statusCode).toBe(400);
  });

  it("returns 404 for an unknown job", async () => {
    app = gw(new InMemoryJobQueue());
    const res = await app.inject({ method: "GET", url: "/jobs/nope" });
    expect(res.statusCode).toBe(404);
  });

  it("forwards callbackUrl to the enqueued job", async () => {
    const queue = new InMemoryJobQueue();
    app = gw(queue);
    const submit = await app.inject({
      method: "POST",
      url: "/jobs",
      payload: { type: "screenshot", url: "https://x", callbackUrl: "https://cb.example/hook" },
    });
    expect(submit.statusCode).toBe(202);
    const id = submit.json().id as string;
    expect((await queue.get(id))?.callbackUrl).toBe("https://cb.example/hook");
  });
});
