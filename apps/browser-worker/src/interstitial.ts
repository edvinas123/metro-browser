// Detects bot-protection interstitials and empty/unrendered shells so the
// scrape/extract path never reports a challenge page as successful content.
//
// Motivation (2026-08-29): a plain fetch of a Cloudflare-protected site returns
// HTTP 403 with `cf-mitigated: challenge` and a "Just a moment..." body. A real
// Chromium render clears it. The navigate action discards the response, so a
// challenged page would otherwise be extracted and returned as a 200 success.
// This module gives the pipeline a single, testable place to say "blocked".

export interface PageSignals {
  /** HTTP status of the main document response, if captured. */
  status?: number;
  /** Response headers (case-insensitive lookup applied internally). */
  headers?: Record<string, string | undefined>;
  /** Full page HTML (post-render `page.content()` or raw fetch body). */
  html?: string;
  /** Extracted visible text, if already computed. */
  text?: string;
  /** Document title, if already computed. */
  title?: string;
}

export interface InterstitialVerdict {
  blocked: boolean;
  /** Machine-readable reason, present when blocked. */
  reason?: string;
}

const CHALLENGE_TITLES = [
  "just a moment",
  "attention required",
  "checking your browser",
  "please wait",
  "verifying you are human",
];

// Body markers specific to the *challenge/interstitial*, not to Cloudflare in
// general. Deliberately excludes "challenges.cloudflare.com" and "turnstile":
// a successfully cleared page (and ordinary pages with a Turnstile login widget)
// still reference those, so they cause false positives. These markers are only
// trusted when the page has no real content title (see looksLikeInterstitial).
const CHALLENGE_MARKERS = [
  "__cf_chl",
  "cf_chl_opt",
  "/cdn-cgi/challenge-platform",
  "cf-browser-verification",
];

function lc(v: string | undefined): string {
  return (v ?? "").toLowerCase();
}

function headerLookup(headers: Record<string, string | undefined> | undefined, name: string): string {
  if (!headers) return "";
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) return lc(v);
  }
  return "";
}

/**
 * Classify a fetched/rendered page. Order matters: explicit challenge signals
 * win over the empty-shell heuristic so the reason is specific.
 */
export function looksLikeInterstitial(signals: PageSignals): InterstitialVerdict {
  const { status, headers } = signals;
  const html = lc(signals.html);
  const title = lc(signals.title);

  // 1. Cloudflare mitigation header — the strongest single signal.
  const mitigated = headerLookup(headers, "cf-mitigated");
  if (mitigated) return { blocked: true, reason: `cf-mitigated:${mitigated}` };

  // 2. Challenge status from a Cloudflare edge.
  const server = headerLookup(headers, "server");
  if ((status === 403 || status === 503 || status === 429) && server.includes("cloudflare")) {
    return { blocked: true, reason: `cf-status:${status}` };
  }

  // 3. Interstitial title (works even when status/headers were not captured).
  for (const t of CHALLENGE_TITLES) {
    if (title.includes(t)) return { blocked: true, reason: `challenge-title:${t}` };
  }

  // 4. Challenge platform markers in the body — only when there is no real
  //    content title. A cleared page keeps CF references in CSP/scripts, so a
  //    genuine title (checked against challenge titles in step 3) means the page
  //    rendered and the markers are residual, not an active challenge.
  if (!title) {
    for (const m of CHALLENGE_MARKERS) {
      if (html.includes(m)) return { blocked: true, reason: `challenge-marker:${m}` };
    }
  }

  // 5. Empty / unrendered shell: a "success" with effectively no content is not
  //    a usable scrape (SPA that never hydrated, blocked resource, blank page).
  const text = (signals.text ?? "").trim();
  if (signals.text !== undefined && text.length < 16 && !title) {
    return { blocked: true, reason: "empty-shell" };
  }

  return { blocked: false };
}
