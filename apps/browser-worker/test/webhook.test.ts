import { describe, it, expect, afterEach } from "vitest";
import { createServer, type Server } from "node:http";
import { deliverWebhook } from "../src/webhook.js";

let server: Server | undefined;
const hits: Array<{ body: unknown }> = [];
afterEach(() => { server?.close(); server = undefined; hits.length = 0; });

async function stub(statusSequence: number[]): Promise<string> {
  let i = 0;
  return new Promise((resolve) => {
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        hits.push({ body: body ? JSON.parse(body) : undefined });
        const status = statusSequence[Math.min(i, statusSequence.length - 1)];
        i += 1;
        res.writeHead(status).end();
      });
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server!.address();
      resolve(`http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`);
    });
  });
}

const payload = { jobId: "j1", type: "screenshot", state: "done" as const };
const passGuard = async () => {};

describe("deliverWebhook", () => {
  it("delivers the payload on a 2xx", async () => {
    const url = await stub([200]);
    await deliverWebhook(url, payload, { retries: 3, backoffMs: 1 }, passGuard);
    expect(hits).toHaveLength(1);
    expect(hits[0].body).toEqual(payload);
  });

  it("retries a 5xx then succeeds", async () => {
    const url = await stub([500, 200]);
    await deliverWebhook(url, payload, { retries: 3, backoffMs: 1 }, passGuard);
    expect(hits).toHaveLength(2);
  });

  it("gives up after retries without throwing", async () => {
    const url = await stub([500]);
    await expect(deliverWebhook(url, payload, { retries: 2, backoffMs: 1 }, passGuard)).resolves.toBeUndefined();
    expect(hits).toHaveLength(2);
  });

  it("skips a blocked (loopback) URL without POSTing", async () => {
    await deliverWebhook("http://127.0.0.1:1/hook", payload, { retries: 3, backoffMs: 1 });
    expect(hits).toHaveLength(0);
  });
});
