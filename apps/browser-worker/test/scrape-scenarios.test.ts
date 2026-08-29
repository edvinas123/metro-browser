import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { chromium, type Browser } from "playwright";
import { looksLikeInterstitial } from "../src/interstitial.js";
import { extractReadable } from "../src/extract.js";

// Real-Chromium fixture tests for the QA scrape matrix. All content is served
// via page.route() — no live network — so these are deterministic and offline.
// They exercise the actual navigate → response → extract path the worker uses.

let browser: Browser;
beforeAll(async () => { browser = await chromium.launch(); });
afterAll(async () => { await browser?.close(); });

const CF_CHALLENGE = `<!doctype html><html lang="en-US"><head><title>Just a moment...</title></head>
<body><div class="cf-browser-verification"></div>
<script src="/cdn-cgi/challenge-platform/h/g/orchestrate/chl_page/v1"></script></body></html>`;

const REAL_PAGE = `<!doctype html><html><head><title>IPXO | IPv4 Leasing</title></head>
<body><main><h1>The leading IP Leasing platform</h1>
<p>${"IPXO drives innovation and transparency in internet resource management. ".repeat(12)}</p>
</main></body></html>`;

describe("scrape scenarios (real Chromium, routed fixtures)", () => {
  // §1.2 / §1.3 — the same URL: challenge on the fetch layer, cleared after render.
  it("§1.2 challenge response is classified as blocked, not success", async () => {
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    await page.route("**/*", (route) =>
      route.fulfill({
        status: 403,
        headers: { server: "cloudflare", "cf-mitigated": "challenge", "content-type": "text/html" },
        body: CF_CHALLENGE,
      }),
    );
    const resp = await page.goto("https://protected.test/");
    const verdict = looksLikeInterstitial({
      status: resp?.status(),
      headers: resp?.headers(),
      html: await page.content(),
      title: await page.title(),
    });
    expect(verdict.blocked).toBe(true);
    expect(verdict.reason).toMatch(/cf-mitigated|cf-status|challenge/);
    await ctx.close();
  });

  it("§1.3 rendered real content passes and extracts", async () => {
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    await page.route("**/*", (route) =>
      route.fulfill({ status: 200, headers: { server: "cloudflare", "content-type": "text/html" }, body: REAL_PAGE }),
    );
    const resp = await page.goto("https://protected.test/");
    const html = await page.content();
    const verdict = looksLikeInterstitial({ status: resp?.status(), headers: resp?.headers(), html, title: await page.title() });
    expect(verdict.blocked).toBe(false);
    const readable = extractReadable(html, page.url());
    expect(readable.title).toContain("IPXO");
    expect(readable.text).toContain("leading IP Leasing platform");
    await ctx.close();
  });

  // §1.5 — client-rendered SPA: content only exists after JS runs. Extracting too
  // early (domcontentloaded) misses it; waiting for load captures it.
  it("§1.5 JS-rendered SPA content is captured after load", async () => {
    const SPA = `<!doctype html><html><head><title>App</title></head><body><div id="root"></div>
<script>window.addEventListener('DOMContentLoaded',()=>{document.getElementById('root').innerHTML=
'<main><h1>Dashboard</h1><p>'+'Rendered client-side content that only exists after hydration. '.repeat(12)+'</p></main>';});</script>
</body></html>`;
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    await page.route("**/*", (route) => route.fulfill({ status: 200, headers: { "content-type": "text/html" }, body: SPA }));
    await page.goto("https://spa.test/", { waitUntil: "load" });
    const readable = extractReadable(await page.content(), page.url());
    expect(readable.text).toContain("Rendered client-side content");
    await ctx.close();
  });

  // §4.6 — non-ASCII / CJK content survives extraction without mojibake.
  it("§4.6 preserves CJK characters", async () => {
    const CJK = `<!doctype html><html><head><meta charset="utf-8"><title>网络</title></head>
<body><main><h1>IP 地址租赁</h1><p>${"这是一段用于可读性检测的中文正文内容。".repeat(20)}</p></main></body></html>`;
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    await page.route("**/*", (route) => route.fulfill({ status: 200, headers: { "content-type": "text/html; charset=utf-8" }, body: CJK }));
    await page.goto("https://cjk.test/");
    const readable = extractReadable(await page.content(), page.url());
    expect(readable.text).toContain("中文正文内容");
    expect(readable.text).not.toContain("�"); // replacement char = mojibake
    await ctx.close();
  });

  // §4.3 — extractReadable strips consent/cookie containers before Readability,
  // so a banner above the article no longer wins as "main content".
  it("§4.3 main article extracted despite a cookie banner", async () => {
    const WITH_BANNER = `<!doctype html><html><head><title>Post</title></head><body>
<div id="cookie"><p>This website uses cookies to provide our services.</p>
<button>Accept All</button><button>Reject All</button></div>
<article><h1>Real Article</h1><p>${"Substantive article body that readability should select as the main content. ".repeat(20)}</p></article>
</body></html>`;
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    await page.route("**/*", (route) => route.fulfill({ status: 200, headers: { "content-type": "text/html" }, body: WITH_BANNER }));
    await page.goto("https://banner.test/");
    const readable = extractReadable(await page.content(), page.url());
    expect(readable.text).toContain("Substantive article body");
    expect(readable.text).not.toContain("uses cookies");
    await ctx.close();
  });

  // §5.1 — two contexts do not share cookies/storage.
  it("§5.1 sessions are isolated (no cookie bleed)", async () => {
    const a = await browser.newContext();
    const b = await browser.newContext();
    const pa = await a.newPage();
    await pa.route("**/*", (r) => r.fulfill({ status: 200, headers: { "content-type": "text/html" }, body: "<html><body>a</body></html>" }));
    await pa.goto("https://iso.test/");
    await pa.evaluate(() => localStorage.setItem("k", "v"));
    const pb = await b.newPage();
    await pb.route("**/*", (r) => r.fulfill({ status: 200, headers: { "content-type": "text/html" }, body: "<html><body>b</body></html>" }));
    await pb.goto("https://iso.test/");
    const leaked = await pb.evaluate(() => localStorage.getItem("k"));
    expect(leaked).toBeNull();
    await a.close();
    await b.close();
  });
});
