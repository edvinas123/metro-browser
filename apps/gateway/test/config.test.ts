import { describe, it, expect } from "vitest";
import { loadGatewayConfig } from "../src/config.js";

describe("loadGatewayConfig", () => {
  it("defaults to static mode with no workers", () => {
    const c = loadGatewayConfig({});
    expect(c.port).toBe(3000);
    expect(c.registryMode).toBe("static");
    expect(c.workerAddresses).toEqual([]);
  });

  it("parses a comma-separated worker list", () => {
    const c = loadGatewayConfig({
      WORKER_ADDRESSES: "http://a:4000, http://b:4000 ,http://c:4000",
    });
    expect(c.workerAddresses).toEqual(["http://a:4000", "http://b:4000", "http://c:4000"]);
  });

  it("selects redis mode", () => {
    const c = loadGatewayConfig({ REGISTRY_MODE: "redis", REDIS_URL: "redis://x:6379" });
    expect(c.registryMode).toBe("redis");
    expect(c.redisUrl).toBe("redis://x:6379");
  });
});

describe("loadGatewayConfig auth/quota fields", () => {
  it("defaults auth/quota fields", () => {
    const c = loadGatewayConfig({});
    expect(c.jwtSecret).toBe("");
    expect(c.apiKeys).toEqual([]);
    expect(c.defaultMaxConcurrent).toBe(10);
    expect(c.defaultRps).toBe(20);
    expect(c.publicBaseUrl).toBe("");
  });

  it("parses API_KEYS entries", () => {
    const c = loadGatewayConfig({ API_KEYS: "team-a:mb_a:5:10; team-b:mb_b:2:4" });
    expect(c.apiKeys).toEqual([
      { principal: "team-a", key: "mb_a", maxConcurrent: 5, rps: 10, capabilities: [] },
      { principal: "team-b", key: "mb_b", maxConcurrent: 2, rps: 4, capabilities: [] },
    ]);
  });

  it("throws on a malformed API_KEYS entry", () => {
    expect(() => loadGatewayConfig({ API_KEYS: "team:key:notanumber:5" })).toThrow(/API_KEYS/);
  });

  it("parses capabilities on an API_KEYS entry", () => {
    const c = loadGatewayConfig({ API_KEYS: "team:mb_k:5:10:cdp|foo" });
    expect(c.apiKeys[0].capabilities).toEqual(["cdp", "foo"]);
  });

  it("parses the tenant segment on an API_KEYS entry", () => {
    const c = loadGatewayConfig({ API_KEYS: "team:mb_k:5:10:cdp:acme" });
    expect(c.apiKeys[0].tenant).toBe("acme");
    expect(c.apiKeys[0].capabilities).toEqual(["cdp"]);
  });

  it("leaves tenant undefined when the segment is absent", () => {
    const c = loadGatewayConfig({ API_KEYS: "team:mb_k:5:10" });
    expect(c.apiKeys[0].tenant).toBeUndefined();
  });
});
