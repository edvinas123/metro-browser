import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { startWorker } from "@metro/browser-worker/src/server.js";
import { StaticWorkerRegistry } from "../src/static-registry.js";
import { InMemorySessionMap } from "../src/session-map.js";
import { Router } from "../src/router.js";
import { buildGateway } from "../src/gateway-api.js";
import { LocalArtifactStore } from "../src/artifact-store.js";
import type { FastifyInstance } from "fastify";

const TOKEN = "shot-secret";
const PAGE = "data:text/html,<html><body><h1>Shot</h1></body></html>";

let workerProc: { port: number; stop: () => Promise<void> };
let app: FastifyInstance;

beforeAll(async () => {
  workerProc = await startWorker({ PORT: "0", POOL_SIZE: "1", INTERNAL_TOKEN: TOKEN });
  const registry = new StaticWorkerRegistry([`http://127.0.0.1:${workerProc.port}`]);
  const sessions = new InMemorySessionMap(60_000);
  app = buildGateway({
    router: new Router(registry, sessions),
    registry,
    sessions,
    internalToken: TOKEN,
    artifactStore: new LocalArtifactStore("http://gw.local"),
  });
}, 60_000);

afterAll(async () => {
  await app?.close();
  await workerProc?.stop();
});

describe("screenshot e2e", () => {
  it("renders via a real worker, stores the artifact, and serves it", async () => {
    const shot = await app.inject({
      method: "POST",
      url: "/screenshot",
      payload: { url: PAGE },
    });
    expect(shot.statusCode).toBe(200);
    const url = shot.json().url as string;
    expect(url).toMatch(/^http:\/\/gw\.local\/artifacts\/.+/);

    const id = url.split("/artifacts/")[1];
    const got = await app.inject({ method: "GET", url: `/artifacts/${id}` });
    expect(got.statusCode).toBe(200);
    expect(got.headers["content-type"]).toContain("image/png");
    expect(got.rawPayload.subarray(0, 4).toString("latin1")).toBe("\x89PNG");
  }, 60_000);
});
