import { describe, it, expect } from "vitest";
import { SessionContext } from "../src/session-context.js";
import type { GatewayClient } from "../src/gateway-client.js";

function fakeClient() {
  const state = { created: 0, deleted: [] as string[] };
  const client: GatewayClient = {
    createSession: async () => { state.created += 1; return `sess-${state.created}`; },
    action: async () => ({ ok: true, type: "read" }),
    scrape: async () => ({}),
    deleteSession: async (id) => { state.deleted.push(id); },
  };
  return { client, state };
}

describe("SessionContext", () => {
  it("creates the gateway session once and reuses it", async () => {
    const { client, state } = fakeClient();
    const ctx = new SessionContext(client);
    const a = await ctx.getSessionId();
    const b = await ctx.getSessionId();
    expect(a).toBe("sess-1");
    expect(b).toBe("sess-1");
    expect(state.created).toBe(1);
  });

  it("release deletes the session; a later getSessionId creates a new one", async () => {
    const { client, state } = fakeClient();
    const ctx = new SessionContext(client);
    const a = await ctx.getSessionId();
    await ctx.release();
    expect(state.deleted).toEqual([a]);
    const b = await ctx.getSessionId();
    expect(b).toBe("sess-2");
  });

  it("release is a no-op when no session was created", async () => {
    const { client, state } = fakeClient();
    const ctx = new SessionContext(client);
    await ctx.release();
    expect(state.deleted).toEqual([]);
  });

  it("release awaits an in-flight creation then deletes the session", async () => {
    let resolveCreate: (id: string) => void = () => {};
    const gate = new Promise<string>((r) => { resolveCreate = r; });
    const deleted: string[] = [];
    const client = {
      createSession: () => gate,
      action: async () => ({ ok: true, type: "read" }),
      scrape: async () => ({}),
      deleteSession: async (id: string) => { deleted.push(id); },
    } as unknown as import("../src/gateway-client.js").GatewayClient;

    const ctx = new SessionContext(client);
    const getP = ctx.getSessionId();      // creation in flight
    const relP = ctx.release();           // release called BEFORE creation resolves
    resolveCreate("sess-1");
    await getP;
    await relP;
    expect(deleted).toEqual(["sess-1"]);  // the created session was cleaned up, not leaked
  });
});
