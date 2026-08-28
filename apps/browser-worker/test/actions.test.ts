import { describe, it, expect, afterEach } from "vitest";
import { BrowserPool } from "../src/browser-pool.js";
import { runAction } from "../src/actions.js";

let pool: BrowserPool;
afterEach(async () => { await pool?.close(); });

async function ctx() {
  pool = new BrowserPool({ poolSize: 1 });
  return pool.acquire();
}

const PAGE = "data:text/html,<html><body><h1 id=t>Hello</h1><input id=i></body></html>";

describe("runAction", () => {
  it("navigates successfully", async () => {
    const c = await ctx();
    const r = await runAction(c, { type: "navigate", url: PAGE }, { navTimeoutMs: 10_000 });
    expect(r.ok).toBe(true);
    expect(r.type).toBe("navigate");
  });

  it("reads page text after navigation", async () => {
    const c = await ctx();
    await runAction(c, { type: "navigate", url: PAGE }, { navTimeoutMs: 10_000 });
    const r = await runAction(c, { type: "read", format: "text" }, { navTimeoutMs: 10_000 });
    expect(r.ok).toBe(true);
    expect(String(r.data)).toContain("Hello");
  });

  it("types into an input", async () => {
    const c = await ctx();
    await runAction(c, { type: "navigate", url: PAGE }, { navTimeoutMs: 10_000 });
    const r = await runAction(c, { type: "type", selector: "#i", text: "abc" }, { navTimeoutMs: 10_000 });
    expect(r.ok).toBe(true);
  });

  it("captures a screenshot as base64 png", async () => {
    const c = await ctx();
    await runAction(c, { type: "navigate", url: PAGE }, { navTimeoutMs: 10_000 });
    const r = await runAction(c, { type: "screenshot" }, { navTimeoutMs: 10_000 });
    expect(r.ok).toBe(true);
    expect(typeof r.data).toBe("string");
    expect(String(r.data).startsWith("iVBORw0KGgo")).toBe(true);
  });

  it("returns ok:false for a bad selector instead of throwing", async () => {
    const c = await ctx();
    await runAction(c, { type: "navigate", url: PAGE }, { navTimeoutMs: 10_000 });
    const r = await runAction(c, { type: "click", selector: "#nope" }, { navTimeoutMs: 1000 });
    expect(r.ok).toBe(false);
    expect(r.error).toBeTruthy();
  });

  it("renders a pdf as base64", async () => {
    const c = await ctx();
    await runAction(c, { type: "navigate", url: PAGE }, { navTimeoutMs: 10_000 });
    const r = await runAction(c, { type: "pdf" }, { navTimeoutMs: 10_000 });
    expect(r.ok).toBe(true);
    expect(typeof r.data).toBe("string");
    // PDF files begin with "%PDF" → base64 "JVBER"
    expect(String(r.data).startsWith("JVBER")).toBe(true);
  });

  it("extracts fields, text, and markdown", async () => {
    const c = await ctx();
    const PAGE = "data:text/html,<html><head><title>Doc</title></head><body><article><h1 id=t>Heading</h1><p>Body text here that is reasonably long for extraction.</p></article><span class=v>value-x</span></body></html>";
    await runAction(c, { type: "navigate", url: PAGE }, { navTimeoutMs: 10_000 });
    const r = await runAction(
      c,
      { type: "extract", selectors: { heading: "#t", val: ".v", missing: "#none" } },
      { navTimeoutMs: 10_000 },
    );
    expect(r.ok).toBe(true);
    const data = r.data as { title: string; text?: string; markdown?: string; fields?: Record<string, string | null> };
    expect(data.fields?.heading).toBe("Heading");
    expect(data.fields?.val).toBe("value-x");
    expect(data.fields?.missing).toBeNull();
    expect(String(data.text)).toContain("Body text");
    expect(typeof data.markdown).toBe("string");
  });

  it("fails a navigate the guard rejects", async () => {
    const c = await ctx();
    const r = await runAction(
      c,
      { type: "navigate", url: "http://internal.example/x" },
      { navTimeoutMs: 5000, assertUrlAllowed: async () => { throw new Error("blocked by guard"); } },
    );
    expect(r.ok).toBe(false);
    expect(r.type).toBe("navigate");
    expect(String(r.error)).toContain("blocked by guard");
  });

  it("allows a data: navigate even with a guard present", async () => {
    const c = await ctx();
    const r = await runAction(
      c,
      { type: "navigate", url: PAGE },
      { navTimeoutMs: 10_000, assertUrlAllowed: async (u) => { if (!u.startsWith("data:")) throw new Error("blocked"); } },
    );
    expect(r.ok).toBe(true);
  });
});
