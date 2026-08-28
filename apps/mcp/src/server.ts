import { randomUUID } from "node:crypto";
import { createServer, type Server, type IncomingMessage } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { loadMcpConfig, type McpConfig } from "./config.js";
import { HttpGatewayClient } from "./gateway-client.js";
import { createMcpServer } from "./create-server.js";
import type { SessionContext } from "./session-context.js";

export interface RunningMcp {
  port: number;
  stop: () => Promise<void>;
}

export interface Reapable {
  lastActivity: number;
  release(): Promise<void>;
  close(): void;
}

export async function reapIdleSessions(
  map: Map<string, Reapable>,
  ttlMs: number,
  now: () => number = Date.now,
): Promise<void> {
  const cutoff = now() - ttlMs;
  for (const [id, live] of [...map.entries()]) {
    if (live.lastActivity <= cutoff) {
      map.delete(id);
      try {
        live.close();
      } catch {
        /* ignore */
      }
      await live.release().catch(() => {
        /* best-effort */
      });
    }
  }
}

interface Live extends Reapable {
  transport: StreamableHTTPServerTransport;
  ctx: SessionContext;
}

function readBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => {
      try {
        resolve(data ? JSON.parse(data) : undefined);
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

export async function startMcp(env: Record<string, string | undefined> = process.env): Promise<RunningMcp> {
  const config: McpConfig = loadMcpConfig(env);
  const gatewayClient = new HttpGatewayClient(config.gatewayUrl, config.gatewayKey);
  const sessions = new Map<string, Live>();
  const reaper = setInterval(() => {
    void reapIdleSessions(sessions as Map<string, Reapable>, config.sessionTtlMs);
  }, Math.min(Math.floor(config.sessionTtlMs / 2), 60_000));
  reaper.unref();

  const authOk = (req: IncomingMessage): boolean => {
    if (!config.authToken) return true;
    return req.headers.authorization === `Bearer ${config.authToken}`;
  };

  const http: Server = createServer((req, res) => {
    void (async () => {
      if (!req.url || !req.url.startsWith("/mcp")) {
        res.writeHead(404).end();
        return;
      }
      if (!authOk(req)) {
        res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: "unauthorized" }));
        return;
      }

      let body: unknown;
      try {
        body = req.method === "POST" ? await readBody(req) : undefined;
      } catch {
        res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: "invalid json" }));
        return;
      }

      const sessionId = req.headers["mcp-session-id"] as string | undefined;
      let live = sessionId ? sessions.get(sessionId) : undefined;
      if (live) live.lastActivity = Date.now();

      const isInit = !!body && typeof body === "object" && (body as { method?: string }).method === "initialize";
      if (!live && isInit) {
        const { server, ctx } = createMcpServer(gatewayClient);
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (sid: string) => {
            sessions.set(sid, live!);
          },
        });
        transport.onclose = () => {
          const sid = transport.sessionId;
          if (sid) sessions.delete(sid);
          void ctx.release();
        };
        await server.connect(transport);
        live = {
          transport,
          ctx,
          lastActivity: Date.now(),
          release: () => ctx.release(),
          close: () => {
            void transport.close?.();
          },
        };
      }

      if (!live) {
        res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: "no session" }));
        return;
      }

      await live.transport.handleRequest(req, res, body);
    })().catch(() => {
      if (!res.headersSent) res.writeHead(500).end();
      else res.end();
    });
  });

  await new Promise<void>((resolve) => http.listen(config.port, config.host, resolve));
  const address = http.address();
  const port = typeof address === "object" && address ? address.port : config.port;

  const stop = async (): Promise<void> => {
    clearInterval(reaper);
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
      const shutdown = () => {
        mcp
          .stop()
          .then(() => process.exit(0))
          .catch(() => process.exit(1));
      };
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
