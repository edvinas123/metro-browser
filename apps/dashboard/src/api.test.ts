import { describe, it, expect, beforeEach, vi, afterEach } from "vitest";
import { overview, scrape, AuthError } from "./api";
import { setKey } from "./store";

describe("api client", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => vi.restoreAllMocks());

  it("injects the Bearer header from the stored key", async () => {
    setKey("secret");
    const spy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ workers: [], sessions: { total: 0, byWorker: {} }, jobsQueued: 0 }), {
        headers: { "content-type": "application/json" },
      }),
    );
    await overview();
    const init = spy.mock.calls[0][1] as RequestInit;
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer secret");
  });

  it("throws AuthError on 403", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("nope", { status: 403 }));
    await expect(overview()).rejects.toBeInstanceOf(AuthError);
  });

  it("scrape sends formats array and unwraps the data envelope", async () => {
    const spy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({ ok: true, data: { url: "https://x", title: "T", markdown: "# T" } }),
        { headers: { "content-type": "application/json" } },
      ),
    );
    const result = await scrape("https://x", "markdown");
    // request body carries formats: ["markdown"]
    const init = spy.mock.calls[0][1] as RequestInit;
    expect(JSON.parse(init.body as string)).toEqual({ url: "https://x", formats: ["markdown"] });
    // response is unwrapped from { ok, data }
    expect(result).toEqual({ url: "https://x", title: "T", markdown: "# T" });
  });
});
