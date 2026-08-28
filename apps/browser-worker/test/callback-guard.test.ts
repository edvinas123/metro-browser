import { describe, it, expect } from "vitest";
import { assertSafeCallbackUrl, UnsafeCallbackError } from "../src/callback-guard.js";

describe("assertSafeCallbackUrl", () => {
  it("allows a public http(s) URL (IP literal, no DNS)", async () => {
    await expect(assertSafeCallbackUrl("http://93.184.216.34/hook")).resolves.toBeUndefined();
  });

  it("rejects non-http(s) schemes", async () => {
    await expect(assertSafeCallbackUrl("ftp://example.com/x")).rejects.toBeInstanceOf(UnsafeCallbackError);
    await expect(assertSafeCallbackUrl("file:///etc/passwd")).rejects.toBeInstanceOf(UnsafeCallbackError);
  });

  it("blocks loopback, private, link-local, and metadata addresses", async () => {
    await expect(assertSafeCallbackUrl("http://127.0.0.1/x")).rejects.toBeInstanceOf(UnsafeCallbackError);
    await expect(assertSafeCallbackUrl("http://10.0.0.5/x")).rejects.toBeInstanceOf(UnsafeCallbackError);
    await expect(assertSafeCallbackUrl("http://172.16.0.1/x")).rejects.toBeInstanceOf(UnsafeCallbackError);
    await expect(assertSafeCallbackUrl("http://192.168.1.1/x")).rejects.toBeInstanceOf(UnsafeCallbackError);
    await expect(assertSafeCallbackUrl("http://169.254.169.254/latest/meta-data")).rejects.toBeInstanceOf(UnsafeCallbackError);
  });

  it("blocks localhost (resolves to loopback)", async () => {
    await expect(assertSafeCallbackUrl("http://localhost:9000/x")).rejects.toBeInstanceOf(UnsafeCallbackError);
  });

  it("rejects a malformed URL", async () => {
    await expect(assertSafeCallbackUrl("not a url")).rejects.toBeInstanceOf(UnsafeCallbackError);
  });

  it("blocks an IPv6 loopback literal", async () => {
    await expect(assertSafeCallbackUrl("http://[::1]:9000/x")).rejects.toBeInstanceOf(UnsafeCallbackError);
  });

  it("allows a public IPv6 literal", async () => {
    await expect(assertSafeCallbackUrl("http://[2606:4700:4700::1111]/x")).resolves.toBeUndefined();
  });
});
