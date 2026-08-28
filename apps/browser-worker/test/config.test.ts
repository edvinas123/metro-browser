import { describe, it, expect } from "vitest";
import { loadConfig } from "../src/config.js";

describe("loadConfig", () => {
  it("uses defaults when env is empty", () => {
    const c = loadConfig({});
    expect(c.port).toBe(4000);
    expect(c.poolSize).toBe(4);
    expect(c.sessionTtlMs).toBe(60_000);
  });

  it("parses overrides from env", () => {
    const c = loadConfig({ PORT: "8080", POOL_SIZE: "2" });
    expect(c.port).toBe(8080);
    expect(c.poolSize).toBe(2);
  });

  it("throws on non-numeric numeric env", () => {
    expect(() => loadConfig({ POOL_SIZE: "abc" })).toThrow(/POOL_SIZE/);
  });

  it("rejects a non-positive or fractional pool size", () => {
    expect(() => loadConfig({ POOL_SIZE: "0" })).toThrow(/POOL_SIZE/);
    expect(() => loadConfig({ POOL_SIZE: "-3" })).toThrow(/POOL_SIZE/);
    expect(() => loadConfig({ POOL_SIZE: "2.5" })).toThrow(/POOL_SIZE/);
  });
});

describe("loadConfig ssrf", () => {
  it("defaults to blocking private (allowPrivate false) with empty lists", () => {
    const c = loadConfig({});
    expect(c.ssrfAllowPrivate).toBe(false);
    expect(c.ssrfDenyHosts).toEqual([]);
    expect(c.ssrfAllowHosts).toEqual([]);
  });

  it("parses the ssrf env", () => {
    const c = loadConfig({ SSRF_ALLOW_PRIVATE: "true", SSRF_DENY_HOSTS: "a.evil, b.evil", SSRF_ALLOW_HOSTS: "ok.internal" });
    expect(c.ssrfAllowPrivate).toBe(true);
    expect(c.ssrfDenyHosts).toEqual(["a.evil", "b.evil"]);
    expect(c.ssrfAllowHosts).toEqual(["ok.internal"]);
  });
});
