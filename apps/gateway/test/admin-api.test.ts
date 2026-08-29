import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { buildGateway } from "../src/gateway-api.js";
import { InMemorySessionMap } from "../src/session-map.js";
import type { WorkerRegistry, WorkerInfo } from "@metro/shared";
import type { Router } from "../src/router.js";
import type { Authenticator } from "../src/auth.js";
import type { Principal } from "../src/key-store.js";

function stubRegistry(workers: WorkerInfo[]): WorkerRegistry {
  return {
    list: async () => workers,
    get: async (id) => workers.find((w) => w.id === id),
    pick: async () => workers[0],
  };
}

// Authenticator that maps the bearer token to a principal with those capabilities.
function stubAuth(caps: string[]): Authenticator {
  return {
    authenticate: async (header?: string): Promise<Principal | undefined> => {
      if (!header) return undefined;
      return { id: "p1", maxConcurrent: 10, rps: 20, capabilities: caps };
    },
  };
}

const workers: WorkerInfo[] = [
  { id: "worker1", address: "http://w1:4000", poolAvailable: 3, poolSize: 4, tenant: "acme" },
  { id: "worker2", address: "http://w2:4000", poolAvailable: 4, poolSize: 4 },
];

describe("admin API", () => {
  let app: ReturnType<typeof buildGateway>;
  let sessions: InMemorySessionMap;

  beforeEach(async () => {
    sessions = new InMemorySessionMap(60_000);
    await sessions.set("s1", "worker1", "alice");
    await sessions.set("s2", "worker1", "bob");
    await sessions.set("s3", "worker2", "carol");
    app = buildGateway({
      router: {} as Router,
      registry: stubRegistry(workers),
      sessions,
      internalToken: "t",
      authenticator: stubAuth(["admin"]),
    });
  });
  afterEach(async () => { await app.close(); });

  it("overview returns workers, session counts, jobsQueued", async () => {
    const res = await app.inject({ method: "GET", url: "/admin/overview", headers: { authorization: "Bearer k" } });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.workers).toHaveLength(2);
    expect(body.workers[0]).toMatchObject({ id: "worker1", tenant: "acme", poolAvailable: 3, poolSize: 4 });
    expect(body.workers[1].tenant).toBe("shared"); // default
    expect(body.sessions).toEqual({ total: 3, byWorker: { worker1: 2, worker2: 1 } });
    expect(body.jobsQueued).toBe(0);
  });

  it("sessions returns per-session age/expiry", async () => {
    const res = await app.inject({ method: "GET", url: "/admin/sessions", headers: { authorization: "Bearer k" } });
    expect(res.statusCode).toBe(200);
    const rows = res.json();
    expect(rows).toHaveLength(3);
    expect(rows[0]).toHaveProperty("workerId");
    expect(rows[0]).toHaveProperty("ageMs");
    expect(rows[0]).toHaveProperty("expiresInMs");
  });

  it("403 without admin capability", async () => {
    const noAdmin = buildGateway({
      router: {} as Router, registry: stubRegistry(workers), sessions,
      internalToken: "t", authenticator: stubAuth(["cdp"]),
    });
    const res = await noAdmin.inject({ method: "GET", url: "/admin/overview", headers: { authorization: "Bearer k" } });
    expect(res.statusCode).toBe(403);
    await noAdmin.close();
  });

  it("401 when authenticator configured but no credentials given", async () => {
    // The global auth hook rejects before requireAdmin runs.
    const res = await app.inject({ method: "GET", url: "/admin/overview" });
    expect(res.statusCode).toBe(401);
  });

  it("403 when no authenticator is configured (no principal ever attached)", async () => {
    const open = buildGateway({
      router: {} as Router, registry: stubRegistry(workers), sessions, internalToken: "t",
      // no authenticator
    });
    const res = await open.inject({ method: "GET", url: "/admin/overview" });
    expect(res.statusCode).toBe(403);
    await open.close();
  });
});
