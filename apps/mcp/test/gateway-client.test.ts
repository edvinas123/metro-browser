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
