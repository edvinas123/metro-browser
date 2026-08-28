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
