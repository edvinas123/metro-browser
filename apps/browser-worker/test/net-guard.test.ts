import { describe, it, expect } from "vitest";
import { createUrlGuard, BlockedUrlError, isBlockedIp } from "../src/net-guard.js";

const guard = (over = {}) => createUrlGuard({ allowPrivate: false, denyHosts: [], allowHosts: [], ...over });

describe("createUrlGuard", () => {
  it("allows data: and about: (no host)", async () => {
    await expect(guard().assertAllowed("data:text/html,<h1>x</h1>")).resolves.toBeUndefined();
    await expect(guard().assertAllowed("about:blank")).resolves.toBeUndefined();
  });

  it("blocks non-http(s) schemes", async () => {
    await expect(guard().assertAllowed("file:///etc/passwd")).rejects.toBeInstanceOf(BlockedUrlError);
    await expect(guard().assertAllowed("ftp://example.com")).rejects.toBeInstanceOf(BlockedUrlError);
  });

  it("blocks loopback/private/link-local/metadata and localhost and IPv6 loopback", async () => {
    const g = guard();
    for (const u of [
      "http://127.0.0.1/x", "http://10.0.0.1/x", "http://172.16.0.1/x",
      "http://192.168.1.1/x", "http://169.254.169.254/x", "http://localhost/x", "http://[::1]/x",
    ]) {
      await expect(g.assertAllowed(u)).rejects.toBeInstanceOf(BlockedUrlError);
    }
  });

  it("allows public IP literals (v4 and v6)", async () => {
    await expect(guard().assertAllowed("http://93.184.216.34/x")).resolves.toBeUndefined();
    await expect(guard().assertAllowed("http://[2606:4700:4700::1111]/x")).resolves.toBeUndefined();
  });

  it("allowPrivate lets private hosts through", async () => {
    await expect(guard({ allowPrivate: true }).assertAllowed("http://10.0.0.1/x")).resolves.toBeUndefined();
  });

  it("denyHosts blocks a listed host even if public", async () => {
    await expect(guard({ denyHosts: ["93.184.216.34"] }).assertAllowed("http://93.184.216.34/x")).rejects.toBeInstanceOf(BlockedUrlError);
  });

  it("allowHosts bypasses resolution for a listed host", async () => {
    await expect(guard({ allowHosts: ["127.0.0.1"] }).assertAllowed("http://127.0.0.1/x")).resolves.toBeUndefined();
  });

  it("rejects a malformed URL", async () => {
    await expect(guard().assertAllowed("not a url")).rejects.toBeInstanceOf(BlockedUrlError);
  });

  it("blocks IPv4-mapped IPv6 literals (SSRF bypass regression)", async () => {
    const g = guard();
    await expect(g.assertAllowed("http://[::ffff:169.254.169.254]/x")).rejects.toBeInstanceOf(BlockedUrlError);
    await expect(g.assertAllowed("http://[::ffff:10.0.0.1]/x")).rejects.toBeInstanceOf(BlockedUrlError);
    await expect(g.assertAllowed("http://[::ffff:127.0.0.1]/x")).rejects.toBeInstanceOf(BlockedUrlError);
  });

  it("matches denyHosts case-insensitively", async () => {
    await expect(guard({ denyHosts: ["Example.COM"] }).assertAllowed("http://example.com/x")).rejects.toBeInstanceOf(BlockedUrlError);
  });

  it("denyHosts wins over allowHosts", async () => {
    await expect(
      guard({ denyHosts: ["dup.host"], allowHosts: ["dup.host"] }).assertAllowed("http://dup.host/x"),
    ).rejects.toBeInstanceOf(BlockedUrlError);
  });

  it("isBlockedIp catches IPv4-mapped IPv6 forms", () => {
    expect(isBlockedIp("::ffff:10.0.0.1")).toBe(true);
    expect(isBlockedIp("::ffff:a00:1")).toBe(true);          // hex canonical form of ::ffff:10.0.0.1
    expect(isBlockedIp("::ffff:169.254.169.254")).toBe(true);
  });
});
