# Metro Browser — P4b (MCP Server) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A standalone `apps/mcp` MCP server exposing browser tools (`navigate`, `click`, `type`, `read_page`, `extract`, `screenshot`, `scrape`) to LLM agents over the SDK's Streamable HTTP transport, driving the gateway's REST API under the hood.

**Architecture:** `apps/mcp` holds no browser state. A `GatewayClient` (fetch + service credential) talks to the gateway; a per-MCP-session `SessionContext` lazily creates/deletes a gateway browser session; `tools.ts` registers MCP tools bound to those; `server.ts` hosts the Streamable HTTP transport, one `McpServer` instance per MCP session.

**Tech Stack:** TypeScript (strict), Node ≥20, `@modelcontextprotocol/sdk`, zod, Vitest.

**⚠️ SDK version note:** `@modelcontextprotocol/sdk`'s `McpServer` / `registerTool` / `StreamableHTTPServerTransport` / `InMemoryTransport` / `Client` APIs vary across versions. This plan targets the current 1.x high-level API. Verify against the installed version's types and adapt call shapes if needed — keep behavior identical. The acceptance bar is the in-memory-transport tool tests (Task 4) passing.

---

## File Structure

```
apps/mcp/
├── package.json          # NEW: @metro/shared, @modelcontextprotocol/sdk, zod
├── tsconfig.json         # NEW
└── src/
    ├── config.ts         # NEW: loadMcpConfig(env)
    ├── gateway-client.ts # NEW: GatewayClient interface + HttpGatewayClient
    ├── session-context.ts# NEW: SessionContext (lazy gateway session + release)
    ├── tools.ts          # NEW: registerTools(server, ctx, client)
    ├── create-server.ts  # NEW: createMcpServer(client) → { server, ctx }
    └── server.ts         # NEW: Streamable HTTP host + bootstrap
tsconfig.json (root)      # MODIFY: add apps/mcp reference
```

---

## Task 1: Scaffold `apps/mcp` + config

**Files:**
- Create: `apps/mcp/package.json`, `apps/mcp/tsconfig.json`, `apps/mcp/src/config.ts`
- Modify: root `tsconfig.json`
- Test: `apps/mcp/test/config.test.ts`

- [ ] **Step 1: Create `apps/mcp/package.json`**

```json
{
  "name": "@metro/mcp",
  "version": "0.0.0",
  "type": "module",
  "main": "./src/server.ts",
  "dependencies": {
    "@metro/shared": "*",
    "@modelcontextprotocol/sdk": "^1.0.0",
    "zod": "^3.23.0"
  }
}
```

- [ ] **Step 2: Create `apps/mcp/tsconfig.json`**

```json
{
  "extends": "../../tsconfig.base.json",
  "compilerOptions": { "outDir": "dist", "rootDir": "src" },
  "include": ["src"],
  "references": [{ "path": "../../packages/shared" }]
}
```

- [ ] **Step 3: Add the reference to the root `tsconfig.json`**

```json
{
  "files": [],
  "references": [
    { "path": "./packages/shared" },
    { "path": "./apps/browser-worker" },
    { "path": "./apps/gateway" },
    { "path": "./apps/mcp" }
  ]
}
```

- [ ] **Step 4: Install deps**

Run: `npm install`
Expected: installs `@modelcontextprotocol/sdk` + `zod`, links `@metro/mcp`. Report the exact `@modelcontextprotocol/sdk` version installed (needed for the SDK-version note).

- [ ] **Step 5: Write failing test at `apps/mcp/test/config.test.ts`**

```ts
import { describe, it, expect } from "vitest";
import { loadMcpConfig } from "../src/config.js";

describe("loadMcpConfig", () => {
  it("uses defaults", () => {
    const c = loadMcpConfig({});
    expect(c.port).toBe(5000);
    expect(c.gatewayUrl).toBe("http://127.0.0.1:3000");
    expect(c.gatewayKey).toBe("");
    expect(c.authToken).toBe("");
  });

  it("parses overrides", () => {
    const c = loadMcpConfig({ PORT: "5100", GATEWAY_URL: "http://gw:3000", MCP_GATEWAY_KEY: "k", MCP_AUTH_TOKEN: "t" });
    expect(c.port).toBe(5100);
    expect(c.gatewayUrl).toBe("http://gw:3000");
    expect(c.gatewayKey).toBe("k");
    expect(c.authToken).toBe("t");
  });
});
```

- [ ] **Step 6: Run test to verify it fails**

Run: `npm test -- mcp/test/config`
Expected: FAIL — cannot find `loadMcpConfig`.

- [ ] **Step 7: Create `apps/mcp/src/config.ts`**

```ts
type Env = Record<string, string | undefined>;

export interface McpConfig {
  host: string;
  port: number;
  gatewayUrl: string;
  gatewayKey: string;
  authToken: string;
}

function num(env: Env, key: string, def: number): number {
  const raw = env[key];
  if (raw === undefined || raw === "") return def;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new Error(`Invalid numeric env ${key}=${raw}`);
  return n;
}

export function loadMcpConfig(env: Env = process.env): McpConfig {
  return {
    host: env.HOST ?? "0.0.0.0",
    port: num(env, "PORT", 5000),
    gatewayUrl: env.GATEWAY_URL ?? "http://127.0.0.1:3000",
    gatewayKey: env.MCP_GATEWAY_KEY ?? "",
    authToken: env.MCP_AUTH_TOKEN ?? "",
  };
}
```

- [ ] **Step 8: Run test to verify it passes**

Run: `npm test -- mcp/test/config`
Expected: 2 passed.

- [ ] **Step 9: Commit**

```bash
git add apps/mcp/package.json apps/mcp/tsconfig.json apps/mcp/src/config.ts apps/mcp/test/config.test.ts tsconfig.json package.json package-lock.json
git commit -m "feat(mcp): scaffold apps/mcp package and config"
```

---

## Task 2: GatewayClient

**Files:**
- Create: `apps/mcp/src/gateway-client.ts`
- Test: `apps/mcp/test/gateway-client.test.ts`

`GatewayClient` wraps the gateway REST API. `HttpGatewayClient(baseUrl, key)` sends the `Authorization` header, parses JSON, throws on non-2xx.

- [ ] **Step 1: Write failing test at `apps/mcp/test/gateway-client.test.ts`**

```ts
import { describe, it, expect, afterEach } from "vitest";
import { createServer, type Server } from "node:http";
import { HttpGatewayClient } from "../src/gateway-client.js";

let server: Server | undefined;
const calls: Array<{ method?: string; url?: string; auth?: string; body: unknown }> = [];
afterEach(() => { server?.close(); server = undefined; calls.length = 0; });

async function stub(handler: (path: string, method: string, body: unknown) => { status: number; json: unknown }): Promise<string> {
  return new Promise((resolve) => {
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const parsed = body ? JSON.parse(body) : undefined;
        calls.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: parsed });
        const r = handler(req.url ?? "", req.method ?? "", parsed);
        res.writeHead(r.status, { "content-type": "application/json" });
        res.end(r.json === undefined ? "" : JSON.stringify(r.json));
      });
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server!.address();
      resolve(`http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`);
    });
  });
}

describe("HttpGatewayClient", () => {
  it("creates a session with the auth header", async () => {
    const base = await stub(() => ({ status: 201, json: { id: "sess-9" } }));
    const client = new HttpGatewayClient(base, "secret");
    const id = await client.createSession();
    expect(id).toBe("sess-9");
    expect(calls[0].method).toBe("POST");
    expect(calls[0].url).toBe("/sessions");
    expect(calls[0].auth).toBe("Bearer secret");
  });

  it("runs an action and returns the ActionResult", async () => {
    const base = await stub(() => ({ status: 200, json: { ok: true, type: "read", data: "hi" } }));
    const client = new HttpGatewayClient(base, "secret");
    const r = await client.action("sess-9", { type: "read" });
    expect(r).toEqual({ ok: true, type: "read", data: "hi" });
    expect(calls[0].url).toBe("/sessions/sess-9/action");
  });

  it("scrapes and returns the data", async () => {
    const base = await stub(() => ({ status: 200, json: { ok: true, data: { title: "T" } } }));
    const client = new HttpGatewayClient(base, "secret");
    const data = await client.scrape({ url: "https://x" });
    expect(data).toEqual({ title: "T" });
  });

  it("deletes a session", async () => {
    const base = await stub(() => ({ status: 204, json: undefined }));
    const client = new HttpGatewayClient(base, "secret");
    await client.deleteSession("sess-9");
    expect(calls[0].method).toBe("DELETE");
    expect(calls[0].url).toBe("/sessions/sess-9");
  });

  it("throws on a non-2xx status", async () => {
    const base = await stub(() => ({ status: 503, json: { error: "no worker" } }));
    const client = new HttpGatewayClient(base, "secret");
    await expect(client.createSession()).rejects.toThrow(/503/);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- gateway-client`
Expected: FAIL — cannot find `HttpGatewayClient`.

- [ ] **Step 3: Create `apps/mcp/src/gateway-client.ts`**

```ts
import type { ActionResult } from "@metro/shared";

export interface ScrapeInput {
  url: string;
  selectors?: Record<string, string>;
  formats?: Array<"text" | "markdown">;
}

export interface GatewayClient {
  createSession(): Promise<string>;
  action(sessionId: string, action: unknown): Promise<ActionResult>;
  scrape(input: ScrapeInput): Promise<unknown>;
  deleteSession(sessionId: string): Promise<void>;
}

export class HttpGatewayClient implements GatewayClient {
  constructor(private baseUrl: string, private key: string) {}

  private async req(method: string, path: string, body?: unknown): Promise<{ status: number; json: unknown }> {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (this.key) headers["authorization"] = `Bearer ${this.key}`;
    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    const json = text ? JSON.parse(text) : undefined;
    if (res.status < 200 || res.status >= 300) {
      const msg = json && typeof json === "object" && "error" in json ? (json as { error: unknown }).error : text;
      throw new Error(`gateway ${method} ${path} failed: ${res.status} ${String(msg)}`);
    }
    return { status: res.status, json };
  }

  async createSession(): Promise<string> {
    const { json } = await this.req("POST", "/sessions");
    const id = (json as { id?: string } | undefined)?.id;
    if (!id) throw new Error("gateway did not return a session id");
    return id;
  }

  async action(sessionId: string, action: unknown): Promise<ActionResult> {
    const { json } = await this.req("POST", `/sessions/${sessionId}/action`, action);
    return json as ActionResult;
  }

  async scrape(input: ScrapeInput): Promise<unknown> {
    const { json } = await this.req("POST", "/scrape", input);
    return (json as { data?: unknown } | undefined)?.data;
  }

  async deleteSession(sessionId: string): Promise<void> {
    await this.req("DELETE", `/sessions/${sessionId}`);
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npm test -- gateway-client`
Expected: 5 passed.

- [ ] **Step 5: Commit**

```bash
git add apps/mcp/src/gateway-client.ts apps/mcp/test/gateway-client.test.ts
git commit -m "feat(mcp): add GatewayClient over the gateway REST API"
```

---

## Task 3: SessionContext

**Files:**
- Create: `apps/mcp/src/session-context.ts`
- Test: `apps/mcp/test/session-context.test.ts`

Holds a lazily-created gateway session id for one MCP session; `getSessionId()` creates on first call and caches; `release()` deletes and clears.

- [ ] **Step 1: Write failing test at `apps/mcp/test/session-context.test.ts`**

```ts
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
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- session-context`
Expected: FAIL — cannot find `SessionContext`.

- [ ] **Step 3: Create `apps/mcp/src/session-context.ts`**

```ts
import type { GatewayClient } from "./gateway-client.js";

export class SessionContext {
  private sessionId: string | undefined;
  private creating: Promise<string> | undefined;

  constructor(private client: GatewayClient) {}

  async getSessionId(): Promise<string> {
    if (this.sessionId) return this.sessionId;
    if (!this.creating) {
      this.creating = this.client.createSession().then((id) => {
        this.sessionId = id;
        this.creating = undefined;
        return id;
      }).catch((err) => {
        this.creating = undefined;
        throw err;
      });
    }
    return this.creating;
  }

  async release(): Promise<void> {
    const id = this.sessionId;
    this.sessionId = undefined;
    if (id) {
      await this.client.deleteSession(id).catch(() => { /* best-effort */ });
    }
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npm test -- session-context`
Expected: 3 passed.

- [ ] **Step 5: Commit**

```bash
git add apps/mcp/src/session-context.ts apps/mcp/test/session-context.test.ts
git commit -m "feat(mcp): add SessionContext for per-MCP-session gateway sessions"
```

---

## Task 4: Tools

**Files:**
- Create: `apps/mcp/src/tools.ts`
- Create: `apps/mcp/src/create-server.ts`
- Test: `apps/mcp/test/tools.test.ts`

`registerTools(server, ctx, client)` registers the seven tools. `createMcpServer(client)` returns a fresh `{ server, ctx }` per MCP session. Tests drive the server via the SDK in-memory transport with a stub gateway client.

- [ ] **Step 1: Write failing test at `apps/mcp/test/tools.test.ts`**

```ts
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
      action: async () => ({ ok: true, type: "screenshot", data: "iVBORw0KGgoBASE64" }),
    });
    const mcp = await connect(client);
    const res = await mcp.callTool({ name: "screenshot", arguments: {} });
    const block = (res.content as Array<{ type: string; data?: string; mimeType?: string }>)[0];
    expect(block.type).toBe("image");
    expect(block.mimeType).toBe("image/png");
    expect(block.data).toBe("iVBORw0KGgoBASE64");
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
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- mcp/test/tools`
Expected: FAIL — cannot find `createMcpServer`.

- [ ] **Step 3: Create `apps/mcp/src/tools.ts`**

```ts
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
```

- [ ] **Step 4: Create `apps/mcp/src/create-server.ts`**

```ts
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
```

- [ ] **Step 5: Run test to verify it passes**

Run: `npm test -- mcp/test/tools`
Expected: 6 passed. If the SDK's `registerTool` signature, tool-handler argument shape, or `callTool`/`listTools` result shape differs in the installed version, adapt these calls to the installed API (keep the same tools, inputs, and returned content shapes); the test assertions define the contract.

- [ ] **Step 6: Run build + full suite**

Run: `npm run build`
Expected: clean, exit 0.

Run: `npm test`
Expected: all pass.

- [ ] **Step 7: Commit**

```bash
git add apps/mcp/src/tools.ts apps/mcp/src/create-server.ts apps/mcp/test/tools.test.ts
git commit -m "feat(mcp): register browser tools (navigate/click/type/read/extract/screenshot/scrape)"
```

---

## Task 5: Streamable HTTP server

**Files:**
- Create: `apps/mcp/src/server.ts`
- Test: `apps/mcp/test/server.test.ts`

`startMcp(env)` hosts the Streamable HTTP transport at `/mcp`: a new `McpServer` + `SessionContext` per MCP session, optional `MCP_AUTH_TOKEN` bearer gate, and `SessionContext.release()` on the transport's `onclose`. Returns `{ port, stop }`.

- [ ] **Step 1: Write failing test at `apps/mcp/test/server.test.ts`**

```ts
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
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- mcp/test/server`
Expected: FAIL — cannot find `startMcp`.

- [ ] **Step 3: Create `apps/mcp/src/server.ts`**

```ts
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { loadMcpConfig, type McpConfig } from "./config.js";
import { HttpGatewayClient } from "./gateway-client.js";
import { createMcpServer } from "./create-server.js";
import type { SessionContext } from "./session-context.js";

export interface RunningMcp {
  port: number;
  stop: () => Promise<void>;
}

interface Live {
  transport: StreamableHTTPServerTransport;
  ctx: SessionContext;
}

function readBody(req: import("node:http").IncomingMessage): Promise<unknown> {
  return new Promise((resolve) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => resolve(data ? JSON.parse(data) : undefined));
  });
}

export async function startMcp(env: Record<string, string | undefined> = process.env): Promise<RunningMcp> {
  const config: McpConfig = loadMcpConfig(env);
  const gatewayClient = new HttpGatewayClient(config.gatewayUrl, config.gatewayKey);
  const sessions = new Map<string, Live>();

  const authOk = (req: import("node:http").IncomingMessage): boolean => {
    if (!config.authToken) return true;
    return req.headers.authorization === `Bearer ${config.authToken}`;
  };

  const http: Server = createServer(async (req, res) => {
    if (!req.url || !req.url.startsWith("/mcp")) {
      res.writeHead(404).end();
      return;
    }
    if (!authOk(req)) {
      res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    const sessionId = req.headers["mcp-session-id"] as string | undefined;
    const body = req.method === "POST" ? await readBody(req) : undefined;

    let live = sessionId ? sessions.get(sessionId) : undefined;

    // New session on an initialize request (no existing session id).
    const isInit = !!body && typeof body === "object" && (body as { method?: string }).method === "initialize";
    if (!live && isInit) {
      const { server, ctx } = createMcpServer(gatewayClient);
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (sid: string) => { sessions.set(sid, { transport, ctx }); },
      });
      transport.onclose = () => {
        const sid = transport.sessionId;
        if (sid) sessions.delete(sid);
        void ctx.release();
      };
      await server.connect(transport);
      live = { transport, ctx };
    }

    if (!live) {
      res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: "no session" }));
      return;
    }
    await live.transport.handleRequest(req, res, body);
  });

  await new Promise<void>((resolve) => http.listen(config.port, config.host, resolve));
  const address = http.address();
  const port = typeof address === "object" && address ? address.port : config.port;

  const stop = async (): Promise<void> => {
    for (const { ctx } of sessions.values()) await ctx.release();
    sessions.clear();
    await new Promise<void>((resolve) => http.close(() => resolve()));
  };

  return { port, stop };
}

const isMain = process.argv[1]?.endsWith("server.ts") || process.argv[1]?.endsWith("server.js");
if (isMain) {
  startMcp()
    .then((mcp) => {
      const shutdown = () => { mcp.stop().then(() => process.exit(0)).catch(() => process.exit(1)); };
      process.on("SIGTERM", shutdown);
      process.on("SIGINT", shutdown);
      // eslint-disable-next-line no-console
      console.log(`mcp listening on ${mcp.port}`);
    })
    .catch((err) => {
      // eslint-disable-next-line no-console
      console.error("failed to start mcp", err);
      process.exit(1);
    });
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npm test -- mcp/test/server`
Expected: 2 passed. The Streamable HTTP transport API (`StreamableHTTPServerTransport` constructor options, `handleRequest`, `onclose`, `sessionId`, `onsessioninitialized`) is the most version-sensitive surface — adapt these to the installed SDK version; the acceptance is: initialize without the token → 401, with the token → 200 and a session created.

- [ ] **Step 5: Add a `dev:mcp` script to the root `package.json` scripts**

```json
    "dev:mcp": "tsx watch apps/mcp/src/server.ts",
```

- [ ] **Step 6: Run build + full suite**

Run: `npm run build`
Expected: clean, exit 0.

Run: `npm test`
Expected: all pass.

- [ ] **Step 7: Commit**

```bash
git add apps/mcp/src/server.ts apps/mcp/test/server.test.ts package.json
git commit -m "feat(mcp): host the MCP server over Streamable HTTP with per-session lifecycle"
```

---

## Task 6: Full e2e (real gateway + worker + MCP tools)

**Files:**
- Test: `apps/mcp/test/mcp.e2e.test.ts`

Drives the MCP tools through the in-memory transport against a **real** gateway + worker, proving `navigate` → `read_page`/`extract` returns real content and `screenshot` returns an image, with session cleanup.

- [ ] **Step 1: Write the e2e at `apps/mcp/test/mcp.e2e.test.ts`**

```ts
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
```

- [ ] **Step 2: Run the e2e**

Run: `npm test -- mcp.e2e`
Expected: 1 passed (launches real Chromium; may take 20-40s).

- [ ] **Step 3: Run the full suite + build**

Run: `npm test`
Expected: all pass.

Run: `npm run build`
Expected: clean, exit 0.

- [ ] **Step 4: Commit**

```bash
git add apps/mcp/test/mcp.e2e.test.ts
git commit -m "test(mcp): end-to-end MCP tools over a real gateway and worker"
```

---

## Self-Review

- **Spec coverage:** scaffold + config ✓ (Task 1); `GatewayClient` ✓ (Task 2); per-session `SessionContext` lazy create + release ✓ (Task 3); seven tools with correct content shapes incl. image + error mapping ✓ (Task 4); Streamable HTTP host + optional bearer + onclose cleanup ✓ (Task 5); full e2e ✓ (Task 6). Auth model (service credential to gateway, optional MCP bearer) ✓ (Tasks 2, 5).
- **Placeholder scan:** none; complete code each code step; command + expected each run step. The two SDK-version adaptation notes (Tasks 4, 5) give concrete v1.x code and a clear acceptance bar — not placeholders.
- **Type consistency:** `GatewayClient`/`HttpGatewayClient`/`ScrapeInput` (Task 2) used by `SessionContext` (Task 3), `tools` (Task 4), and `server` (Task 5). `SessionContext` (`getSessionId`/`release`) consumed by tools + server onclose. `createMcpServer` (Task 4) used by `server` (Task 5) and the e2e (Task 6). `McpConfig`/`loadMcpConfig` (Task 1) used by `server`. Tool content shapes (`text`/`image`/`isError`) asserted identically in Task 4 and Task 6.
- **Backward compatibility:** entirely new `apps/mcp`; no existing package changes except the root `tsconfig.json` reference and a `dev:mcp` script. No other app touched.

## Notes for the implementer

- Tasks in order: 1→2→3→4→5→6.
- **SDK version is the main risk** (Tasks 4, 5). Pin the installed `@modelcontextprotocol/sdk`, verify `registerTool`/`McpServer`/`StreamableHTTPServerTransport`/`InMemoryTransport`/`Client` against its types, and adapt call shapes while keeping the tool contract (names, inputs, content) the tests assert.
- The MCP server never launches Chromium; it only calls the gateway. The e2e's Chromium comes from the real worker it starts.
- `@metro/mcp` imports `@metro/browser-worker` and `@metro/gateway` src only in the e2e test (dev dependency-free workspace resolution, as the gateway's own e2e already does). Add them to `apps/mcp/package.json` devDependencies if the test runner cannot resolve them: `"@metro/browser-worker": "*"`, `"@metro/gateway": "*"`.
- Do not commit `*.tsbuildinfo` (already gitignored).
