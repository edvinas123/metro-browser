import { describe, it, expect, afterEach } from "vitest";
import { createServer, type Server } from "node:http";
import { proxyJson } from "../src/proxy.js";

let server: Server | undefined;
let base = "";

afterEach(() => { server?.close(); server = undefined; });

async function startEcho(): Promise<string> {
  return new Promise((resolve) => {
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        if (req.url === "/empty") {
          res.writeHead(204);
          res.end();
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          method: req.method,
          url: req.url,
          token: req.headers["x-internal-token"] ?? null,
          body: body ? JSON.parse(body) : null,
        }));
      });
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server!.address();
      base = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
      resolve(base);
    });
  });
}

describe("proxyJson", () => {
  it("forwards method, path, body, and internal token", async () => {
    await startEcho();
    const { status, json } = await proxyJson(base, "POST", "/sessions/x/action", { type: "read" }, "tok");
    expect(status).toBe(200);
    expect(json.method).toBe("POST");
    expect(json.url).toBe("/sessions/x/action");
    expect(json.token).toBe("tok");
    expect(json.body).toEqual({ type: "read" });
  });

  it("handles empty (204) responses", async () => {
    await startEcho();
    const { status, json } = await proxyJson(base, "DELETE", "/empty", undefined, "tok");
    expect(status).toBe(204);
    expect(json).toBeUndefined();
  });

  it("omits the token header when the token is empty", async () => {
    await startEcho();
    const { json } = await proxyJson(base, "GET", "/whatever", undefined, "");
    expect(json.token).toBeNull();
  });

  it("forwards x-trace-id when a trace id is given", async () => {
    let seen: string | undefined;
    const srv = createServer((req, res) => {
      seen = req.headers["x-trace-id"] as string | undefined;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const addr = srv.address();
    const base = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
    try {
      await proxyJson(base, "POST", "/x", { a: 1 }, "tok", "trace-123");
      expect(seen).toBe("trace-123");
    } finally {
      srv.close();
    }
  });
});
