import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { chromium } from "playwright";
import { startWorker } from "@metro/browser-worker/src/server.js";
import { StaticWorkerRegistry } from "../src/static-registry.js";
import { InMemorySessionMap } from "../src/session-map.js";
import { Router } from "../src/router.js";
import { buildGateway } from "../src/gateway-api.js";
import { InMemoryKeyStore } from "../src/key-store.js";
import { ApiKeyAuthenticator, CompositeAuthenticator, JwtVerifier } from "../src/auth.js";
import type { FastifyInstance } from "fastify";

const TOKEN = "cdp-internal";
const KEY = "mb_cdp_e2e";

let workerProc: { port: number; stop: () => Promise<void> };
let app: FastifyInstance;
let gwPort = 0;

beforeAll(async () => {
  workerProc = await startWorker({ PORT: "0", POOL_SIZE: "1", INTERNAL_TOKEN: TOKEN, MAX_CDP_BROWSERS: "1" });
  const registry = new StaticWorkerRegistry([`http://127.0.0.1:${workerProc.port}`]);
  const sessions = new InMemorySessionMap(60_000);
  const store = new InMemoryKeyStore([{ key: KEY, principal: "team", maxConcurrent: 5, rps: 100, capabilities: ["cdp"] }]);
  const authenticator = new CompositeAuthenticator(new JwtVerifier("s", { maxConcurrent: 5, rps: 100 }), new ApiKeyAuthenticator(store));
  app = buildGateway({ router: new Router(registry, sessions), registry, sessions, internalToken: TOKEN, authenticator });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const addr = app.server.address();
  gwPort = typeof addr === "object" && addr ? addr.port : 0;
}, 90_000);

afterAll(async () => {
  await app?.close();
  await workerProc?.stop();
});

describe("cdp e2e (connectOverCDP through the gateway)", () => {
  it("drives a real browser over the tunneled CDP connection", async () => {
    const browser = await chromium.connectOverCDP(`ws://127.0.0.1:${gwPort}/cdp`, {
      headers: { authorization: `Bearer ${KEY}` },
    });
    const page = await browser.newPage();
    await page.goto("data:text/html,<title>E2E-CDP</title><h1>hi</h1>");
    expect(await page.title()).toBe("E2E-CDP");
    await browser.close();
  }, 90_000);

  it("refuses connectOverCDP without the cdp capability", async () => {
    await expect(
      chromium.connectOverCDP(`ws://127.0.0.1:${gwPort}/cdp`, { headers: { authorization: "Bearer no_such_key" } }),
    ).rejects.toThrow();
  }, 30_000);
});
