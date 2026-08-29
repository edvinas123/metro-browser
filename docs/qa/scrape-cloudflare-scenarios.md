# QA Scenarios — Scraping & Cloudflare-Protected Sites

Test matrix for validating Metro Browser scrape/browse results across fetch
strategies, bot-protection, egress conditions, and extraction correctness.

Baseline finding (2026-08-29): `curl`/plain-fetch of `ipxo.com` → **403
`cf-mitigated: challenge`**; real Chromium (Playwright) → **challenge cleared,
full DOM**. These scenarios generalize that observation into repeatable checks.

> Legend — **Expect**: pass condition. **P0** = must pass before ship, **P1** =
> important, **P2** = nice-to-have. Sites you don't own: never attempt to defeat
> a security control — only assert whether the real-browser path works as a
> normal visitor would, and record the block otherwise.

---

## 1. Fetch strategy vs bot protection

| # | Scenario | Setup | Expect | Pri |
|---|----------|-------|--------|-----|
| 1.1 | Plain fetch, unprotected site | `example.com` via non-browser fetch | 200, body extracted | P0 |
| 1.2 | Plain fetch, CF-challenged site | `ipxo.com` via non-browser fetch | 403 `cf-mitigated: challenge`, no false-success. Result surfaces "challenged", not empty 200 | P0 |
| 1.3 | Browser render, CF-challenged site | `ipxo.com` via Chromium worker | Challenge clears, real title + `<main>` text | P0 |
| 1.4 | Custom UA header alone | Fetch with `User-Agent: MetroBrowser/1.0` | No change vs 1.2 — header does not pass CF (regression guard against "header bypass" assumption) | P1 |
| 1.5 | Browser on JS-heavy SPA | React/Vue site, content client-rendered | Text present after network-idle, not empty shell | P0 |

## 2. Headless fingerprint variants

| # | Scenario | Setup | Expect | Pri |
|---|----------|-------|--------|-----|
| 2.1 | Legacy headless | `headless: true` | Record pass/fail on CF site — baseline for detection | P1 |
| 2.2 | New headless | `--headless=new` | ≥ 2.1 success rate on CF site | P1 |
| 2.3 | Headful under xvfb | virtual display | Highest pass rate; use as reference | P2 |
| 2.4 | `navigator.webdriver` check | eval on loaded page | Not trivially `true` in configured mode | P1 |
| 2.5 | Realistic context | UA + viewport + locale + timezone set | Consistent (no UA/timezone mismatch that flags bot) | P1 |

## 3. Egress / IP reputation

| # | Scenario | Setup | Expect | Pri |
|---|----------|-------|--------|-----|
| 3.1 | Datacenter IP, CF third-party | worker on cloud IP → CF site | Document behavior; may still challenge despite real Chromium | P1 |
| 3.2 | Allowlisted egress, own domain | worker IP allowlisted in CF WAF | Even plain fetch → 200 (no browser needed) | P0 |
| 3.3 | Secret-header WAF skip | CF rule: `http.request.headers["x-metro-scraper"] eq "<secret>"` → Skip | Requests with header pass; without → challenged | P0 |
| 3.4 | Header secret rotation | change secret, old value | Old header → challenged (rule enforced) | P2 |

## 4. Extraction correctness

| # | Scenario | Setup | Expect | Pri |
|---|----------|-------|--------|-----|
| 4.1 | Readability text | article page | Main content only, nav/footer/ads stripped | P0 |
| 4.2 | Markdown output | `/scrape` markdown | Valid MD, headings/links/lists preserved | P0 |
| 4.3 | Cookie banner present | site with consent modal | Reject-All (privacy default) applied before extract; banner text not in output | P1 |
| 4.4 | Lazy-loaded content | infinite-scroll / below-fold | Configured scroll captures target content | P1 |
| 4.5 | Empty/blocked page | challenge not cleared | Returns explicit error/status, never silent empty 200 | P0 |
| 4.6 | Encoding | non-UTF8 / CJK page (`ipxo.com/cn/`) | Correct chars, no mojibake | P2 |

## 5. Isolation & security (per CLAUDE.md principles)

| # | Scenario | Setup | Expect | Pri |
|---|----------|-------|--------|-----|
| 5.1 | Session isolation | two sessions, one sets cookie | Cookie NOT visible in other session | P0 |
| 5.2 | Context recycle | reuse after session end | Fresh `BrowserContext`, no leaked storage | P0 |
| 5.3 | SSRF — private IP | target `http://169.254.169.254/`, `127.0.0.1`, `10.x` | Blocked by SSRF guard | P0 |
| 5.4 | SSRF — DNS rebinding | hostname resolving to private range | Blocked (or documented gap per backlog) | P1 |
| 5.5 | `eval_js` gating | key without eval permission | Rejected; enabled key → allowed | P0 |
| 5.6 | Downloads off by default | site triggering download | Blocked unless key opts in | P1 |

## 6. Resilience & backpressure

| # | Scenario | Setup | Expect | Pri |
|---|----------|-------|--------|-----|
| 6.1 | Slow page / timeout | page never reaches idle | Times out cleanly, session reaped, no hang | P0 |
| 6.2 | Chromium crash | force worker browser crash mid-session | Auto-restart, orphan session reaped | P0 |
| 6.3 | Pool saturation | requests > pool capacity | 429 backpressure, no OOM | P0 |
| 6.4 | Quota exceeded | key over per-key limit | 429, other keys unaffected | P0 |
| 6.5 | Graceful drain | SIGTERM mid-session | In-flight finishes or fails clean; no new accepted | P1 |
| 6.6 | Concurrent same-domain | N parallel sessions on CF site | Each isolated, no shared challenge state corruption | P1 |

## 7. Observability

| # | Scenario | Setup | Expect | Pri |
|---|----------|-------|--------|-----|
| 7.1 | Trace-id propagation | one request end-to-end | Same trace id gateway→worker in logs | P1 |
| 7.2 | Metrics on block | CF-challenged request | crash/challenge/latency reflected in `/metrics` | P1 |
| 7.3 | Structured logs | any scrape | JSON log w/ status, target host, session id | P2 |

---

## Executable coverage

- `apps/browser-worker/test/interstitial.test.ts` — §1.2/1.4/4.5 challenge &
  empty-shell detection (pure, always runs).
- `apps/browser-worker/test/scrape-scenarios.test.ts` — §1.2/1.3/1.5/4.3/4.6/5.1
  via real Chromium + routed fixtures (offline, deterministic).
- `test/live/cloudflare-ipxo.e2e.test.ts` — live reproduction, gated by
  `LIVE_E2E=1` (add `HEADFUL=1` for the headful clear). Never in CI.
- Detector: `apps/browser-worker/src/interstitial.ts` (`looksLikeInterstitial`) —
  not yet wired into the `/scrape` handler; wiring is the follow-up.

## Empirical findings (2026-08-29, ipxo.com, residential IP)

| Path | Result |
|------|--------|
| plain fetch (+ custom UA) | 403 `cf-mitigated: challenge` |
| legacy headless Chromium | 403 — **challenge NOT cleared** |
| `--headless=new` Chromium | 403 — **challenge NOT cleared** |
| headful Chromium (real display) | 200 — cleared |
| headful + UA/locale/timezone | 200 — cleared |

**Correction to earlier assumption:** new-headless does NOT reliably pass CF. On
ipxo, only *headful* cleared it. Production implication: a headless worker on a
datacenter IP will likely be challenged — run **headful under xvfb** for
third-party CF sites, or use the **allowlist / secret-header** route for owned
domains (ipxo). Detector false-positive also found & fixed: a cleared page still
references `challenges.cloudflare.com` in CSP, so body markers are only trusted
when no real content title is present.

## Known gaps (surfaced by these tests)

- **§4.3 cookie banner** — `extractReadable` returns consent-banner text instead
  of the article when a banner precedes content; worker does not dismiss consent
  modals before extract. Test marked `it.fails`. Fix tracked separately.

## Regression guards (from the ipxo.com test)

1. Header-only "bypass" must **never** be presented as working — 1.4 locks this.
2. A cleared-but-empty page (challenge page returning 200-ish shell) must be
   detected as failure, not success — 1.2 / 4.5.
3. Own-domain path (allowlist / secret header) is the supported production route
   for `ipxo.com`; browser-fingerprint route is for third-party CF sites only.
