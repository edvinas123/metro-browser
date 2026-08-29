import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createServer, type Server } from "node:http";
import type { FastifyInstance } from "fastify";
import type { WorkerInfo, WorkerRegistry } from "@metro/shared";
import { buildGateway } from "../src/gateway-api.js";
import { Router } from "../src/router.js";
import { InMemorySessionMap } from "../src/session-map.js";
import type { Authenticator } from "../src/auth.js";
import type { Principal } from "../src/key-store.js";
import type { Quotas } from "../src/quotas.js";

let worker: Server;
let workerBase = "";
let deleteCalled = false;

function startStubWorker(): Promise<string> {
  return new Promise((resolve) => {
    deleteCalled = false;
    worker = createServer((req, res) => {
      if (req.method === "DELETE" && req.url === "/sessions/sess-1") {
        deleteCalled = true;
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(404);
      res.end(JSON.stringify({ error: "nf" }));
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

// Maps distinct bearer tokens to distinct principals, so tests can vary the
// caller's identity/capabilities per request against one app instance.
function stubAuth(): Authenticator {
  const byToken: Record<string, Principal> = {
    alice: { id: "alice", maxConcurrent: 10, rps: 20, capabilities: [] },
    bob: { id: "bob", maxConcurrent: 10, rps: 20, capabilities: [] },
    "admin-carol": { id: "carol", maxConcurrent: 10, rps: 20, capabilities: ["admin"] },
  };
  return {
    authenticate: async (header?: string): Promise<Principal | undefined> => {
      if (!header) return undefined;
      const token = header.replace(/^Bearer\s+/i, "");
      return byToken[token];
    },
  };
}

function stubQuotas(): Quotas & { released: string[] } {
  const released: string[] = [];
  return {
    released,
    tryAcquireSession: async () => true,
    releaseSession: async (principalId: string) => {
      released.push(principalId);
    },
    tryConsumeRps: async () => true,
  };
}

let app: FastifyInstance;
let sessions: InMemorySessionMap;
let quotas: ReturnType<typeof stubQuotas>;

beforeEach(async () => {
  await startStubWorker();
  const workers: WorkerInfo[] = [
    { id: "w1", address: workerBase, poolAvailable: 4, poolSize: 4 },
  ];
  const registry = registryOf(workers);
  sessions = new InMemorySessionMap(60_000);
  quotas = stubQuotas();
  const router = new Router(registry, sessions);
  app = buildGateway({
    router,
    registry,
    sessions,
    internalToken: "tok",
    authenticator: stubAuth(),
    quotas,
  });
});

afterEach(async () => {
  await app.close();
  worker.close();
});

describe("DELETE /sessions/:id owner-or-admin guard", () => {
  it("owner can delete own session", async () => {
    await sessions.set("sess-1", "w1", "alice");
    const res = await app.inject({
      method: "DELETE",
      url: "/sessions/sess-1",
      headers: { authorization: "Bearer alice" },
    });
    expect(res.statusCode).toBe(204);
    expect(deleteCalled).toBe(true);
    expect(quotas.released).toEqual(["alice"]);
  });

  it("non-owner non-admin gets 403 and the session is untouched", async () => {
    await sessions.set("sess-1", "w1", "alice");
    const res = await app.inject({
      method: "DELETE",
      url: "/sessions/sess-1",
      headers: { authorization: "Bearer bob" },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual({ error: "not session owner" });
    expect(deleteCalled).toBe(false);
    expect(quotas.released).toEqual([]);
    expect(await sessions.get("sess-1")).toBe("w1");
  });

  it("admin can delete any session", async () => {
    await sessions.set("sess-1", "w1", "alice");
    const res = await app.inject({
      method: "DELETE",
      url: "/sessions/sess-1",
      headers: { authorization: "Bearer admin-carol" },
    });
    expect(res.statusCode).toBe(204);
    expect(deleteCalled).toBe(true);
  });

  it("unknown/expired session id is a no-op 204", async () => {
    const res = await app.inject({
      method: "DELETE",
      url: "/sessions/sess-1",
      headers: { authorization: "Bearer alice" },
    });
    expect(res.statusCode).toBe(204);
    expect(deleteCalled).toBe(false);
  });
});
