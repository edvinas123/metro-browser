import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildGateway } from "../src/gateway-api.js";
import { InMemorySessionMap } from "../src/session-map.js";
import type { Router } from "../src/router.js";
import type { WorkerRegistry } from "@metro/shared";
import type { Authenticator } from "../src/auth.js";
import type { Principal } from "../src/key-store.js";

const registry: WorkerRegistry = { list: async () => [], get: async () => undefined, pick: async () => undefined };
const base = () => ({ router: {} as Router, registry, sessions: new InMemorySessionMap(1000), internalToken: "t" });

describe("dashboard serving", () => {
  let apps: Array<{ close: () => Promise<void> }> = [];
  afterEach(async () => { for (const a of apps) await a.close(); apps = []; });

  it("serves index.html at /ui/ without auth when dist exists", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mb-ui-"));
    writeFileSync(join(dir, "index.html"), "<!doctype html><title>dash</title>");
    const app = buildGateway({ ...base(), dashboardDir: dir });
    apps.push(app);
    const res = await app.inject({ method: "GET", url: "/ui/" });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain("dash");
  });

  it("503 with build hint when dist is missing", async () => {
    const app = buildGateway({ ...base(), dashboardDir: join(tmpdir(), "does-not-exist-xyz") });
    apps.push(app);
    const res = await app.inject({ method: "GET", url: "/ui/" });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ error: "dashboard not built" });
  });

  it("bypasses auth for /ui paths while still protecting other routes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mb-ui-"));
    writeFileSync(join(dir, "index.html"), "<!doctype html><title>dash</title>");
    const auth: Authenticator = {
      authenticate: async (header?: string): Promise<Principal | undefined> =>
        header ? { id: "p1", maxConcurrent: 10, rps: 20, capabilities: ["admin"] } : undefined,
    };
    const app = buildGateway({ ...base(), dashboardDir: dir, authenticator: auth });
    apps.push(app);

    // /ui/ served without credentials
    expect((await app.inject({ method: "GET", url: "/ui/" })).statusCode).toBe(200);
    // a protected route still requires auth
    expect((await app.inject({ method: "GET", url: "/admin/overview" })).statusCode).toBe(401);
    // bare /ui redirects to /ui/
    const bare = await app.inject({ method: "GET", url: "/ui" });
    expect(bare.statusCode).toBe(301);
    expect(bare.headers.location).toBe("/ui/");
  });
});
