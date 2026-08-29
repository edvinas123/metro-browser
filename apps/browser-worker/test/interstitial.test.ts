import { describe, it, expect } from "vitest";
import { looksLikeInterstitial } from "../src/interstitial.js";

// Fixtures mirror the real 2026-08-29 ipxo.com observation.
const CF_CHALLENGE_HTML = `<!doctype html><html lang="en-US"><head><title>Just a moment...</title>
<meta http-equiv="content-security-policy" content="script-src 'nonce-x' https://challenges.cloudflare.com">
</head><body><div class="cf-browser-verification"></div>
<script src="/cdn-cgi/challenge-platform/h/g/orchestrate/chl_page/v1"></script></body></html>`;

const REAL_HTML = `<!doctype html><html><head><title>IPXO | Global IPv4 Leasing</title></head>
<body><main><h1>The leading IP Leasing platform</h1>
<p>${"IPXO keeps driving innovation and transparency in internet resource management. ".repeat(10)}</p>
</main></body></html>`;

describe("looksLikeInterstitial — QA §1 fetch strategy vs bot protection", () => {
  // §1.2 — plain fetch of a CF site must be surfaced as blocked, not empty 200.
  it("flags cf-mitigated header regardless of body", () => {
    const v = looksLikeInterstitial({ status: 403, headers: { "cf-mitigated": "challenge", server: "cloudflare" } });
    expect(v.blocked).toBe(true);
    expect(v.reason).toBe("cf-mitigated:challenge");
  });

  it("flags 403/503/429 from a cloudflare edge", () => {
    for (const status of [403, 503, 429]) {
      expect(looksLikeInterstitial({ status, headers: { server: "cloudflare" } }).blocked).toBe(true);
    }
  });

  it("does NOT flag a 403 from a non-cloudflare origin as a challenge", () => {
    // A genuine 403 from an app origin is an auth error, not a bot challenge.
    const v = looksLikeInterstitial({ status: 403, headers: { server: "nginx" }, title: "Forbidden", text: "Access denied to this resource" });
    expect(v.blocked).toBe(false);
  });

  // §Regression guard — a challenge page must never pass as content even when
  // status/headers were not captured (navigate currently discards them).
  it("flags the challenge by title alone", () => {
    expect(looksLikeInterstitial({ html: CF_CHALLENGE_HTML, title: "Just a moment..." }).reason)
      .toBe("challenge-title:just a moment");
  });

  it("flags the challenge by body markers alone", () => {
    // Title stripped — only the challenge-platform script remains.
    expect(looksLikeInterstitial({ html: CF_CHALLENGE_HTML }).blocked).toBe(true);
  });

  // §1.4 — custom UA header alone changes nothing; still a challenge.
  it("does not treat a custom scraper UA as clearing the challenge", () => {
    const v = looksLikeInterstitial({
      status: 403,
      headers: { server: "cloudflare", "cf-mitigated": "challenge", "user-agent": "MetroBrowser/1.0" },
    });
    expect(v.blocked).toBe(true);
  });
});

describe("looksLikeInterstitial — QA §4 extraction correctness", () => {
  // §1.3 / §1.5 — a genuinely rendered page passes.
  it("passes real rendered content", () => {
    const v = looksLikeInterstitial({
      status: 200,
      headers: { server: "cloudflare" },
      html: REAL_HTML,
      title: "IPXO | Global IPv4 Leasing",
      text: "The leading IP Leasing platform. IPXO keeps driving innovation...",
    });
    expect(v.blocked).toBe(false);
  });

  // §4.5 — empty/unrendered shell must be a failure, not a silent 200.
  it("flags an empty shell (SPA that never hydrated)", () => {
    const v = looksLikeInterstitial({ status: 200, html: "<html><body><div id=root></div></body></html>", text: "", title: "" });
    expect(v.blocked).toBe(true);
    expect(v.reason).toBe("empty-shell");
  });

  it("does not flag short-but-titled content as empty", () => {
    expect(looksLikeInterstitial({ status: 200, text: "Hi", title: "Home" }).blocked).toBe(false);
  });
});
