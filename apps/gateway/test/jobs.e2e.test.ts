import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { InMemoryJobQueue } from "@metro/shared";
import { JobRunner } from "@metro/browser-worker/src/job-runner.js";
import { BrowserPool } from "@metro/browser-worker/src/browser-pool.js";
import { StaticWorkerRegistry } from "../src/static-registry.js";
import { InMemorySessionMap } from "../src/session-map.js";
import { Router } from "../src/router.js";
import { buildGateway } from "../src/gateway-api.js";
import type { FastifyInstance } from "fastify";

const PAGE = "data:text/html,<html><body><h1>Async</h1></body></html>";

let pool: BrowserPool;
let runner: JobRunner;
let app: FastifyInstance;

beforeAll(async () => {
  const queue = new InMemoryJobQueue();
  pool = new BrowserPool({ poolSize: 1 });
  runner = new JobRunner({ queue, pool, navTimeoutMs: 15_000 });
  runner.start(100);

  const registry = new StaticWorkerRegistry([]);
  const sessions = new InMemorySessionMap(60_000);
  app = buildGateway({
    router: new Router(registry, sessions),
    registry, sessions, internalToken: "tok", jobQueue: queue,
  });
}, 60_000);

afterAll(async () => {
  runner.stop();
  await app?.close();
  await pool?.close();
});

describe("jobs e2e (gateway + real runner, shared in-memory queue)", () => {
  it("submits a screenshot job and gets a PNG result", async () => {
    const submit = await app.inject({
      method: "POST", url: "/jobs",
      payload: { type: "screenshot", url: PAGE },
    });
    expect(submit.statusCode).toBe(202);
    const id = submit.json().id as string;

    const deadline = Date.now() + 30_000;
    let state = "queued";
    while (Date.now() < deadline) {
      const s = await app.inject({ method: "GET", url: `/jobs/${id}` });
      state = s.json().state;
      if (state === "done" || state === "failed") break;
      await new Promise((r) => setTimeout(r, 150));
    }
    expect(state).toBe("done");

    const result = await app.inject({ method: "GET", url: `/jobs/${id}/result` });
    expect(result.statusCode).toBe(200);
    expect(result.headers["content-type"]).toContain("image/png");
    expect(result.rawPayload.subarray(0, 4).toString("latin1")).toBe("\x89PNG");
  }, 40_000);
});
