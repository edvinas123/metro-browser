import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { chromium, type Browser } from "playwright";
import { looksLikeInterstitial } from "../../apps/browser-worker/src/interstitial.js";

// LIVE reproduction of the 2026-08-29 finding against a real Cloudflare-protected
// site. Hits the network, so it is OFF by default. Enable explicitly:
//
//   LIVE_E2E=1 npx vitest run test/live/cloudflare-ipxo.e2e.test.ts
//
// Override the target with LIVE_TARGET=<url> (default: your own domain). Only run
// against sites you own or are authorized to test. This asserts the difference in
// behavior between a plain fetch and a real browser — it does not defeat any
// control; the browser simply loads the page as a normal visitor would.
const TARGET = process.env.LIVE_TARGET ?? "https://www.ipxo.com/";
const enabled = process.env.LIVE_E2E === "1";

describe.skipIf(!enabled)("LIVE: Cloudflare-protected site", () => {
  let browser: Browser;
  beforeAll(async () => { browser = await chromium.launch(); });
  afterAll(async () => { await browser?.close(); });

  it("plain fetch is challenged (no JS engine)", async () => {
    const res = await fetch(TARGET, { headers: { "user-agent": "MetroBrowser/1.0" } });
    const body = await res.text();
    const headers: Record<string, string> = {};
    res.headers.forEach((v, k) => (headers[k] = v));
    const verdict = looksLikeInterstitial({ status: res.status, headers, html: body });
    // Expect a challenge. If the site is allowlisted for this egress, it may pass
    // instead — log so the run is self-explaining either way.
    console.log(`[live] plain fetch status=${res.status} verdict=${JSON.stringify(verdict)}`);
    expect(verdict.blocked || res.ok).toBe(true);
  }, 30_000);

  // Whether a browser clears a managed challenge depends on headless mode AND
  // egress IP reputation — NOT just "is it a real browser". Observed 2026-08-29
  // (Mac, residential IP, ipxo.com): legacy headless & --headless=new are BOTH
  // challenged (403); only headful (real display / xvfb) clears it. So this test
  // records the verdict rather than asserting a fixed outcome; set HEADFUL=1 to
  // run with a display and expect a clear.
  it("browser outcome recorded (headless vs headful, IP-dependent)", async () => {
    const headful = process.env.HEADFUL === "1";
    const b = headful ? await chromium.launch({ headless: false }) : browser;
    const ctx = await b.newContext();
    const page = await ctx.newPage();
    const resp = await page.goto(TARGET, { waitUntil: "load", timeout: 30_000 });
    await page.waitForTimeout(5_000); // let a managed challenge attempt to resolve
    const verdict = looksLikeInterstitial({
      status: resp?.status(),
      headers: resp?.headers(),
      html: await page.content(),
      title: await page.title(),
    });
    console.log(`[live] browser headful=${headful} title="${await page.title()}" verdict=${JSON.stringify(verdict)}`);
    expect(resp).toBeTruthy(); // navigation completed
    if (headful) expect(verdict.blocked).toBe(false); // headful is expected to clear
    await ctx.close();
    if (headful) await b.close();
  }, 60_000);
});
