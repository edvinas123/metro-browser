import { describe, it, expect } from "vitest";
import { parseRobots, evaluateRobots, createRobotsGuard } from "../src/robots-guard.js";

// Mirrors the real ipxo.com/robots.txt structure (captured 2026-09-07).
const IPXO = `# Content Signals
Content-Signal: search=yes, ai-train=yes, ai-input=yes

User-agent: Yandex
Disallow: /

User-agent: CCBot
Disallow: /

User-agent: ClaudeBot
Allow: /wp/wp-admin/admin-ajax.php
Allow: /
Disallow: /wp/wp-admin/
Crawl-delay: 5

User-agent: *
Disallow: /wp/wp-admin/
Allow: /wp/wp-admin/admin-ajax.php

Sitemap: https://www.ipxo.com/sitemap_index.xml`;

describe("parseRobots", () => {
  it("parses groups, crawl-delay, sitemap, and content-signal", () => {
    const p = parseRobots(IPXO);
    expect(p.sitemaps).toEqual(["https://www.ipxo.com/sitemap_index.xml"]);
    expect(p.contentSignal).toEqual({ search: "yes", "ai-train": "yes", "ai-input": "yes" });
    const claude = p.groups.find((g) => g.agents.includes("claudebot"));
    expect(claude?.crawlDelay).toBe(5);
  });

  it("groups consecutive user-agent lines together", () => {
    const p = parseRobots("User-agent: A\nUser-agent: B\nDisallow: /x");
    expect(p.groups).toHaveLength(1);
    expect(p.groups[0].agents).toEqual(["a", "b"]);
  });
});

describe("evaluateRobots — REP longest-match", () => {
  const p = parseRobots(IPXO);

  it("allows a normal page for a browser UA (matches *)", () => {
    expect(evaluateRobots(p, "MetroBrowser/1.0", "/market-stats/").allowed).toBe(true);
    expect(evaluateRobots(p, "MetroBrowser/1.0", "/").allowed).toBe(true);
  });

  it("disallows /wp/wp-admin/ for * but allows the admin-ajax exception (longest-match)", () => {
    expect(evaluateRobots(p, "Mozilla/5.0", "/wp/wp-admin/").allowed).toBe(false);
    // Allow pattern is longer than the Disallow prefix → Allow wins.
    expect(evaluateRobots(p, "Mozilla/5.0", "/wp/wp-admin/admin-ajax.php").allowed).toBe(true);
  });

  it("fully blocks a named blocked crawler", () => {
    const v = evaluateRobots(p, "CCBot/2.0", "/anything");
    expect(v.allowed).toBe(false);
    expect(v.matchedAgent).toBe("ccbot");
  });

  it("prefers the specific group over the wildcard, carrying its crawl-delay", () => {
    const v = evaluateRobots(p, "ClaudeBot", "/market-stats/");
    expect(v.matchedAgent).toBe("claudebot");
    expect(v.crawlDelay).toBe(5);
    expect(v.allowed).toBe(true);
  });

  it("treats an empty Disallow as allow-all", () => {
    const p2 = parseRobots("User-agent: *\nDisallow:");
    expect(evaluateRobots(p2, "x", "/anything").allowed).toBe(true);
  });

  it("honors the $ end-anchor and * wildcard", () => {
    const p2 = parseRobots("User-agent: *\nDisallow: /*.pdf$");
    expect(evaluateRobots(p2, "x", "/files/report.pdf").allowed).toBe(false);
    expect(evaluateRobots(p2, "x", "/files/report.pdf?v=1").allowed).toBe(true);
  });
});

describe("createRobotsGuard", () => {
  const mkFetch = (body: string, ok = true): typeof fetch =>
    (async () => ({ ok, text: async () => body })) as unknown as typeof fetch;

  it("allows data: URLs without fetching", async () => {
    const g = createRobotsGuard({ userAgent: "MetroBrowser", fetchImpl: mkFetch(IPXO) });
    const v = await g.check("data:text/html,<h1>x</h1>");
    expect(v).toMatchObject({ allowed: true, fetched: false });
  });

  it("blocks a disallowed path and allows a permitted one", async () => {
    const g = createRobotsGuard({ userAgent: "Mozilla/5.0", fetchImpl: mkFetch(IPXO) });
    expect((await g.check("https://ipxo.com/wp/wp-admin/")).allowed).toBe(false);
    expect((await g.check("https://ipxo.com/market-stats/")).allowed).toBe(true);
  });

  it("allows all when robots.txt is unreachable", async () => {
    const failing: typeof fetch = (async () => { throw new Error("network"); }) as unknown as typeof fetch;
    const g = createRobotsGuard({ userAgent: "x", fetchImpl: failing });
    const v = await g.check("https://ipxo.com/wp/wp-admin/");
    expect(v.allowed).toBe(true);
  });

  it("caches robots.txt per origin (one fetch for repeated checks)", async () => {
    let calls = 0;
    const counting: typeof fetch = (async () => { calls++; return { ok: true, text: async () => IPXO }; }) as unknown as typeof fetch;
    const g = createRobotsGuard({ userAgent: "x", fetchImpl: counting });
    await g.check("https://ipxo.com/a");
    await g.check("https://ipxo.com/b");
    expect(calls).toBe(1);
  });
});
