import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ActionResult } from "@metro/shared";
import type { GatewayClient } from "./gateway-client.js";
import type { SessionContext } from "./session-context.js";

type ToolResult = {
  content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>;
  isError?: boolean;
};

const textResult = (text: string): ToolResult => ({ content: [{ type: "text", text }] });
const errorResult = (text: string): ToolResult => ({ content: [{ type: "text", text }], isError: true });

export function registerTools(server: McpServer, ctx: SessionContext, client: GatewayClient): void {
  const runAction = async (action: Record<string, unknown>): Promise<ActionResult> => {
    const id = await ctx.getSessionId();
    return client.action(id, action);
  };

  server.registerTool(
    "navigate",
    { description: "Navigate the browser session to a URL", inputSchema: { url: z.string() } },
    async ({ url }) => {
      const r = await runAction({ type: "navigate", url });
      return r.ok ? textResult(`navigated to ${url}`) : errorResult(r.error ?? "navigate failed");
    },
  );

  server.registerTool(
    "click",
    { description: "Click an element by selector", inputSchema: { selector: z.string() } },
    async ({ selector }) => {
      const r = await runAction({ type: "click", selector });
      return r.ok ? textResult(`clicked ${selector}`) : errorResult(r.error ?? "click failed");
    },
  );

  server.registerTool(
    "type",
    { description: "Type text into an element by selector", inputSchema: { selector: z.string(), text: z.string() } },
    async ({ selector, text }) => {
      const r = await runAction({ type: "type", selector, text });
      return r.ok ? textResult(`typed into ${selector}`) : errorResult(r.error ?? "type failed");
    },
  );

  server.registerTool(
    "read_page",
    { description: "Read the current page as text or html", inputSchema: { format: z.enum(["text", "html"]).optional() } },
    async ({ format }) => {
      const r = await runAction({ type: "read", format });
      return r.ok ? textResult(String(r.data ?? "")) : errorResult(r.error ?? "read failed");
    },
  );

  server.registerTool(
    "extract",
    {
      description: "Extract fields, readable text, and markdown from the current page",
      inputSchema: {
        selectors: z.record(z.string()).optional(),
        formats: z.array(z.enum(["text", "markdown"])).optional(),
      },
    },
    async ({ selectors, formats }) => {
      const r = await runAction({ type: "extract", selectors, formats });
      return r.ok ? textResult(JSON.stringify(r.data ?? {})) : errorResult(r.error ?? "extract failed");
    },
  );

  server.registerTool(
    "screenshot",
    { description: "Capture a screenshot of the current page (PNG)", inputSchema: { fullPage: z.boolean().optional() } },
    async ({ fullPage }) => {
      const r = await runAction({ type: "screenshot", fullPage });
      if (!r.ok || typeof r.data !== "string") return errorResult(r.error ?? "screenshot failed");
      return { content: [{ type: "image", data: r.data, mimeType: "image/png" }] };
    },
  );

  server.registerTool(
    "scrape",
    {
      description: "One-shot: navigate a URL and extract data without a persistent session",
      inputSchema: {
        url: z.string(),
        selectors: z.record(z.string()).optional(),
        formats: z.array(z.enum(["text", "markdown"])).optional(),
      },
    },
    async ({ url, selectors, formats }) => {
      const data = await client.scrape({ url, selectors, formats });
      return textResult(JSON.stringify(data ?? {}));
    },
  );
}
