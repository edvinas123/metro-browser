import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { GatewayClient } from "./gateway-client.js";
import { SessionContext } from "./session-context.js";
import { registerTools } from "./tools.js";

export function createMcpServer(client: GatewayClient): { server: McpServer; ctx: SessionContext } {
  const server = new McpServer({ name: "metro-browser", version: "0.1.0" });
  const ctx = new SessionContext(client);
  registerTools(server, ctx, client);
  return { server, ctx };
}
