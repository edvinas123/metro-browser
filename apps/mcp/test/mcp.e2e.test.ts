import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { startWorker } from "@metro/browser-worker/src/server.js";
import { StaticWorkerRegistry } from "@metro/gateway/src/static-registry.js";
import { InMemorySessionMap } from "@metro/gateway/src/session-map.js";
import { Router } from "@metro/gateway/src/router.js";
import { buildGateway } from "@metro/gateway/src/gateway-api.js";
import { HttpGatewayClient } from "../src/gateway-client.js";
import { createMcpServer } from "../src/create-server.js";
import type { FastifyInstance } from "fastify";

const TOKEN = "mcp-e2e-internal";
const PAGE = "data:text/html,<title>MCP</title><body><article><h1 id=h>Hello MCP</h1><p>Some readable body content for extraction.</p></article></body>";

let workerProc: { port: number; stop: () => Promise<void> };
let gateway: FastifyInstance;
let gwPort = 0;

beforeAll(async () => {
  workerProc = await startWorker({ PORT: "0", POOL_SIZE: "2", INTERNAL_TOKEN: TOKEN });
  const registry = new StaticWorkerRegistry([`http://127.0.0.1:${workerProc.port}`]);
  const sessions = new InMemorySessionMap(60_000);
  gateway = buildGateway({ router: new Router(registry, sessions), registry, sessions, internalToken: TOKEN });
  await gateway.listen({ host: "127.0.0.1", port: 0 });
  const addr = gateway.server.address();
  gwPort = typeof addr === "object" && addr ? addr.port : 0;
}, 60_000);

afterAll(async () => { await gateway?.close(); await workerProc?.stop(); });

async function connect() {
  const client = new HttpGatewayClient(`http://127.0.0.1:${gwPort}`, "");
  const { server, ctx } = createMcpServer(client);
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  const mcp = new Client({ name: "e2e", version: "0" });
  await Promise.all([server.connect(serverT), mcp.connect(clientT)]);
  return { mcp, ctx };
}

describe("mcp e2e", () => {
  it("navigates then reads and extracts real content, and screenshots", async () => {
    const { mcp, ctx } = await connect();
    const nav = await mcp.callTool({ name: "navigate", arguments: { url: PAGE } });
    expect(nav.isError).toBeFalsy();

    const read = await mcp.callTool({ name: "read_page", arguments: { format: "text" } });
    expect((read.content as Array<{ text: string }>)[0].text).toContain("Hello MCP");

    const extract = await mcp.callTool({ name: "extract", arguments: { selectors: { h: "#h" } } });
    const data = JSON.parse((extract.content as Array<{ text: string }>)[0].text);
    expect(data.fields.h).toBe("Hello MCP");

    const shot = await mcp.callTool({ name: "screenshot", arguments: {} });
    const block = (shot.content as Array<{ type: string; data?: string }>)[0];
    expect(block.type).toBe("image");
    expect(String(block.data).startsWith("iVBORw0KGgo")).toBe(true);

    await ctx.release();
  }, 60_000);
});
