import { describe, it, expect } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../src/create-server.js";
import type { GatewayClient } from "../src/gateway-client.js";

function stubClient(over: Partial<GatewayClient> = {}): { client: GatewayClient; calls: unknown[] } {
  const calls: unknown[] = [];
  const client: GatewayClient = {
    createSession: async () => "sess-1",
    action: async (id, action) => { calls.push({ id, action }); return { ok: true, type: (action as { type: string }).type, data: "DATA" }; },
    scrape: async (input) => { calls.push({ scrape: input }); return { title: "T" }; },
    deleteSession: async () => {},
    ...over,
  };
  return { client, calls };
}

async function connect(client: GatewayClient) {
  const { server } = createMcpServer(client);
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  const mcp = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(serverT), mcp.connect(clientT)]);
  return mcp;
}

describe("mcp tools", () => {
  it("lists the expected tools", async () => {
    const { client } = stubClient();
    const mcp = await connect(client);
    const { tools } = await mcp.listTools();
    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual(["click", "extract", "navigate", "read_page", "scrape", "screenshot", "type"].sort());
  });

  it("navigate runs a navigate action on the session", async () => {
    const { client, calls } = stubClient();
    const mcp = await connect(client);
    const res = await mcp.callTool({ name: "navigate", arguments: { url: "https://x" } });
    expect(res.isError).toBeFalsy();
    expect(calls).toContainEqual({ id: "sess-1", action: { type: "navigate", url: "https://x" } });
  });

  it("read_page returns text content", async () => {
    const { client } = stubClient();
    const mcp = await connect(client);
    const res = await mcp.callTool({ name: "read_page", arguments: {} });
    expect((res.content as Array<{ type: string; text?: string }>)[0]).toMatchObject({ type: "text", text: "DATA" });
  });

  it("screenshot returns image content", async () => {
    const { client } = stubClient({
      action: async () => ({ ok: true, type: "screenshot", data: "iVBORw0KGgo=" }),
    });
    const mcp = await connect(client);
    const res = await mcp.callTool({ name: "screenshot", arguments: {} });
    const block = (res.content as Array<{ type: string; data?: string; mimeType?: string }>)[0];
    expect(block.type).toBe("image");
    expect(block.mimeType).toBe("image/png");
    expect(block.data).toBe("iVBORw0KGgo=");
  });

  it("scrape (one-shot) returns json text and never creates a session", async () => {
    const created: number[] = [];
    const { client, calls } = stubClient({ createSession: async () => { created.push(1); return "sess-x"; } });
    const mcp = await connect(client);
    const res = await mcp.callTool({ name: "scrape", arguments: { url: "https://x" } });
    expect(created).toHaveLength(0);
    expect(calls).toContainEqual({ scrape: { url: "https://x", selectors: undefined, formats: undefined } });
    expect(JSON.parse((res.content as Array<{ text: string }>)[0].text)).toEqual({ title: "T" });
  });

  it("maps a gateway ok:false action to an MCP tool error", async () => {
    const { client } = stubClient({ action: async () => ({ ok: false, type: "navigate", error: "boom" }) });
    const mcp = await connect(client);
    const res = await mcp.callTool({ name: "navigate", arguments: { url: "https://x" } });
    expect(res.isError).toBe(true);
  });
});
