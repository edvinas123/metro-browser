import { describe, it, expect, afterAll } from "vitest";
import { startGateway } from "../src/server.js";

let gw: { port: number; stop: () => Promise<void> } | undefined;
afterAll(async () => { await gw?.stop(); });

describe("startGateway auth wiring", () => {
  it("requires auth when API_KEYS is configured", async () => {
    gw = await startGateway({
      PORT: "0",
      API_KEYS: "team:mb_key:2:10",
      WORKER_ADDRESSES: "http://127.0.0.1:1",
    });
    const noAuth = await fetch(`http://127.0.0.1:${gw.port}/sessions`, { method: "POST" });
    expect(noAuth.status).toBe(401);

    const healthz = await fetch(`http://127.0.0.1:${gw.port}/healthz`);
    expect(healthz.status).toBe(200);
  });
});
