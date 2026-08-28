import { describe, it, expect, afterEach } from "vitest";
import { startMcp } from "../src/server.js";

let mcp: { port: number; stop: () => Promise<void> } | undefined;
afterEach(async () => { await mcp?.stop(); mcp = undefined; });

describe("startMcp", () => {
  it("boots and rejects an initialize without the auth token when one is set", async () => {
    mcp = await startMcp({ PORT: "0", MCP_AUTH_TOKEN: "secret", GATEWAY_URL: "http://127.0.0.1:1" });
    const res = await fetch(`http://127.0.0.1:${mcp.port}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "0" } } }),
    });
    expect(res.status).toBe(401);
  });

  it("accepts an initialize with the auth token", async () => {
    mcp = await startMcp({ PORT: "0", MCP_AUTH_TOKEN: "secret", GATEWAY_URL: "http://127.0.0.1:1" });
    const res = await fetch(`http://127.0.0.1:${mcp.port}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer secret" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "0" } } }),
    });
    expect(res.status).toBe(200);
  });
});
