import { describe, it, expect, afterEach } from "vitest";
import { createServer, type Server } from "node:http";
import { StaticWorkerRegistry } from "../src/static-registry.js";

const servers: Server[] = [];

function stubWorker(body: object | null, status = 200): Promise<string> {
  return new Promise((resolve) => {
    const srv = createServer((_req, res) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(body === null ? "" : JSON.stringify(body));
    });
    servers.push(srv);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      resolve(`http://127.0.0.1:${port}`);
    });
  });
}

afterEach(() => {
  while (servers.length) servers.pop()?.close();
});

describe("StaticWorkerRegistry", () => {
  it("lists healthy workers from their /healthz", async () => {
    const a = await stubWorker({ status: "ok", poolAvailable: 3, poolSize: 4 });
    const b = await stubWorker({ status: "ok", poolAvailable: 1, poolSize: 4 });
    const reg = new StaticWorkerRegistry([a, b]);
    const list = await reg.list();
    expect(list).toHaveLength(2);
    expect(list.map((w) => w.address).sort()).toEqual([a, b].sort());
  });

  it("drops unreachable workers", async () => {
    const a = await stubWorker({ status: "ok", poolAvailable: 2, poolSize: 4 });
    const reg = new StaticWorkerRegistry([a, "http://127.0.0.1:1"]);
    const list = await reg.list();
    expect(list).toHaveLength(1);
    expect(list[0].address).toBe(a);
  });

  it("pick returns the most-available worker; get finds by id", async () => {
    const a = await stubWorker({ status: "ok", poolAvailable: 1, poolSize: 4 });
    const b = await stubWorker({ status: "ok", poolAvailable: 3, poolSize: 4 });
    const reg = new StaticWorkerRegistry([a, b]);
    const picked = await reg.pick();
    expect(picked?.address).toBe(b);
    const byId = await reg.get(picked!.id);
    expect(byId?.address).toBe(b);
  });

  it("reads the worker tenant from /healthz", async () => {
    const a = await stubWorker({ status: "ok", poolAvailable: 2, poolSize: 4, tenant: "acme" });
    const reg = new StaticWorkerRegistry([a]);
    const list = await reg.list();
    expect(list[0].tenant).toBe("acme");
  });
});
