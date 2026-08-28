import { describe, it, expect, afterEach } from "vitest";
import { createServer, type Server } from "node:http";
import { WebSocketServer, WebSocket } from "ws";
import type { WorkerInfo, WorkerRegistry } from "@metro/shared";
import { buildGateway } from "../src/gateway-api.js";
import { Router } from "../src/router.js";
import { InMemorySessionMap } from "../src/session-map.js";
import { InMemoryKeyStore } from "../src/key-store.js";
import { ApiKeyAuthenticator, CompositeAuthenticator, JwtVerifier } from "../src/auth.js";
import type { FastifyInstance } from "fastify";

let gateway: FastifyInstance | undefined;
let worker: Server | undefined;
afterEach(async () => {
  await gateway?.close(); gateway = undefined;
  worker?.close(); worker = undefined;
});

function registryOf(w: WorkerInfo[]): WorkerRegistry {
  return { list: async () => w, get: async (id) => w.find((x) => x.id === id), pick: async () => w.find((x) => x.poolAvailable > 0) };
}

async function startStubWorker(): Promise<string> {
  worker = createServer((req, res) => {
    if (req.method === "POST" && req.url === "/cdp") { res.writeHead(201, { "content-type": "application/json" }); res.end(JSON.stringify({ id: "c1" })); return; }
    if (req.method === "DELETE" && req.url === "/cdp/c1") { res.writeHead(204); res.end(); return; }
    res.writeHead(404); res.end();
  });
  const wss = new WebSocketServer({ server: worker, path: "/cdp/c1" });
  wss.on("connection", (ws) => { ws.on("message", () => ws.send("pong")); });
  await new Promise<void>((r) => worker!.listen(0, "127.0.0.1", r));
  const addr = worker.address();
  return `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
}

const KEY_CDP = "mb_cdp";
const KEY_PLAIN = "mb_plain";
const KEY_CDP_TENANT = "mb_cdp_acme";

async function startGatewayWith(workerBase: string): Promise<number> {
  const registry = registryOf([{ id: "w1", address: workerBase, poolAvailable: 4, poolSize: 4 }]);
  const sessions = new InMemorySessionMap(60_000);
  const store = new InMemoryKeyStore([
    { key: KEY_CDP, principal: "team", maxConcurrent: 5, rps: 100, capabilities: ["cdp"] },
    { key: KEY_PLAIN, principal: "team2", maxConcurrent: 5, rps: 100 },
    { key: KEY_CDP_TENANT, principal: "acme", maxConcurrent: 5, rps: 100, capabilities: ["cdp"], tenant: "acme" },
  ]);
  const authenticator = new CompositeAuthenticator(new JwtVerifier("s", { maxConcurrent: 5, rps: 100 }), new ApiKeyAuthenticator(store));
  gateway = buildGateway({ router: new Router(registry, sessions), registry, sessions, internalToken: "tok", authenticator });
  await gateway.listen({ host: "127.0.0.1", port: 0 });
  const addr = gateway.server.address();
  return typeof addr === "object" && addr ? addr.port : 0;
}

function openWs(url: string, key?: string): Promise<WebSocket> {
  const ws = new WebSocket(url, key ? { headers: { authorization: `Bearer ${key}` } } : undefined);
  return new Promise((resolve, reject) => {
    ws.on("open", () => resolve(ws));
    ws.on("error", reject);
    ws.on("unexpected-response", (_req, res) => reject(new Error(`http ${res.statusCode}`)));
  });
}

describe("gateway /cdp", () => {
  it("pipes a capability-granted client through to the worker", async () => {
    const base = await startStubWorker();
    const port = await startGatewayWith(base);
    const ws = await openWs(`ws://127.0.0.1:${port}/cdp`, KEY_CDP);
    const reply = await new Promise<string>((resolve) => {
      ws.on("message", (d) => resolve(String(d)));
      ws.send("ping");
    });
    expect(reply).toBe("pong");
    ws.close();
  }, 30_000);

  it("rejects a client without the cdp capability", async () => {
    const base = await startStubWorker();
    const port = await startGatewayWith(base);
    await expect(openWs(`ws://127.0.0.1:${port}/cdp`, KEY_PLAIN)).rejects.toThrow();
  }, 30_000);

  it("rejects an unauthenticated client", async () => {
    const base = await startStubWorker();
    const port = await startGatewayWith(base);
    await expect(openWs(`ws://127.0.0.1:${port}/cdp`)).rejects.toThrow();
  }, 30_000);

  it("does not tunnel a cdp client whose tenant has no matching worker", async () => {
    const base = await startStubWorker();
    const port = await startGatewayWith(base);
    const ws = await openWs(`ws://127.0.0.1:${port}/cdp`, KEY_CDP_TENANT);
    const code = await new Promise<number>((resolve) => ws.on("close", (c) => resolve(c)));
    expect(code).toBe(1011);
  }, 30_000);
});
