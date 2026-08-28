# Metro Browser — P4a Extraction Design Spec

**Date:** 2026-08-25
**Status:** Approved (design), pre-implementation
**Owner:** Metro Browser maintainers
**Depends on:** P1, P2a, P2b, P3c, P3a, P3b — all merged to main
**Part of:** P4 (MCP + extraction). Sibling sub-projects: P4b (MCP server), P4c (webhooks).

## 1. Summary

P4a adds content extraction: structured field extraction via CSS/XPath selectors,
readability main-article text, and LLM-ready HTML→markdown. It ships as an
`extract` browser action, a synchronous gateway `POST /scrape` endpoint, and a
`scrape` async job type reusing the P3a queue. The readability/markdown logic is a
pure Node-side function, unit-testable without a browser.

## 2. Goals & non-goals

**Goals**
- `extract` action producing `{ url, title, text?, markdown?, fields? }`.
- Selector fields via Playwright locators (CSS and `xpath=` both supported).
- Readability article text + markdown via a pure, offline-testable function.
- Sync `POST /scrape` (gateway + worker one-shot) and a `scrape` async job type.

**Non-goals (deferred)**
- Pagination / crawling, JS-wait heuristics beyond `waitUntil`.
- Screenshot-in-scrape, per-field transforms/regex, table→CSV.
- MCP server (P4b), webhooks (P4c).

## 3. Extraction core (`apps/browser-worker/src/extract.ts`)

A pure function, no browser dependency:

```ts
export interface Readable { title: string; text: string; markdown: string }
export function extractReadable(html: string, url: string): Readable
```

- `linkedom` parses `html` into a DOM `Document` (with `url` as the base).
- `@mozilla/readability`'s `Readability(document).parse()` extracts the main
  article → `{ title, textContent, content }`.
- `turndown` converts the article `content` (HTML) → markdown.
- Fallback when readability returns null (no article detected): `title` from
  `document.title`, `text` from `document.body.textContent`, `markdown` from
  turndown on `document.body.innerHTML`.

This isolates the heavy libraries and is unit-tested against canned HTML strings.

## 4. `extract` action (`apps/browser-worker/src/actions.ts`)

Add to the shared `Action` union:

```ts
| { type: "extract"; selectors?: Record<string, string>; formats?: Array<"text" | "markdown"> }
```

Add `"extract"` to the `ACTION_TYPES` set. The `runAction` case:

- `fields`: when `selectors` is provided, for each `[field, sel]` run
  `await page.locator(sel).first().textContent()` (trimmed; `null` if not found).
  Locators accept CSS and `xpath=…`.
- `text` / `markdown`: from `extractReadable(await page.content(), page.url())`,
  included according to `formats` (default `["text", "markdown"]`).
- Always includes `url` (`page.url()`) and `title`.

Result:

```ts
ActionResult.data = {
  url: string;
  title: string;
  text?: string;
  markdown?: string;
  fields?: Record<string, string | null>;
}
```

Errors are caught by the existing `runAction` try/catch (→ `{ ok:false, error }`).

## 5. Sync `/scrape`

**Worker** `POST /scrape` (mirrors `/screenshot`): refuse while draining (503);
body `{ url, selectors?, formats? }`; acquire an ephemeral pool context (429 on
pool exhaustion), `navigate` then `extract`, always release the context, return
`{ ok, data }` (502 on nav/extract failure). Internal-token gated.

**Gateway** `POST /scrape`: auth + RPS quota → `pickWorker` (429 saturation / 503
none) → proxy to worker `/scrape` → return the result. 400 on missing url.

## 6. `scrape` async job

- `JobType` gains `"scrape"`.
- `JobInput`/`Job` gain optional `params?: { selectors?: Record<string,string>;
  formats?: Array<"text"|"markdown"> }`. In `RedisJobQueue` the params are stored
  as a single JSON string hash field (`params`) and parsed back in `toJob`;
  `InMemoryJobQueue` stores the object directly.
- The worker `job-runner` handles `scrape`: `navigate` + `extract` →
  `complete(id, Buffer.from(JSON.stringify(data)), "application/json")`. Failures
  → `fail(id, message)`.
- Gateway `POST /jobs` accepts `type: "scrape"` with optional `selectors`/
  `formats` in the body (mapped into `params`); `GET /jobs/:id/result` serves the
  stored `application/json` bytes.
- Screenshot/pdf jobs are unchanged; `params` is optional and ignored for them.

## 7. Components & dependencies

| Module | Home | Responsibility |
|---|---|---|
| `extract.ts` | apps/browser-worker | `extractReadable(html, url)` (readability + markdown), pure |
| `actions.ts` | apps/browser-worker | `extract` action (selectors + readable) |
| worker `/scrape` | apps/browser-worker | one-shot ephemeral-context scrape |
| gateway `/scrape` | apps/gateway | auth + quota + proxy |
| `jobs.ts` | packages/shared | `scrape` job type + `params` field (both impls) |
| `job-runner.ts` | apps/browser-worker | execute `scrape` jobs |
| gateway `/jobs` | apps/gateway | accept `scrape` + params |

New dependencies: `@mozilla/readability`, `linkedom`, `turndown`, and
`@types/turndown` (devDependency), added to `apps/browser-worker`.

## 8. Testing

- `extractReadable` unit tests on canned HTML: an article page → non-empty
  `title`/`text`/`markdown` with expected substrings; a no-article page →
  fallback path. No Chromium.
- `extract` action: real pool context on a `data:` URL with a couple of elements
  → `fields` populated, `text`/`markdown` present, missing selector → `null`.
- Worker + gateway `/scrape`: 200 with `data`, 400 on missing url, auth + quota on
  the gateway.
- `scrape` job: `InMemoryJobQueue` round-trip (params preserved) + `RedisJobQueue`
  (ioredis-mock) params round-trip; `job-runner` executes a `scrape` job to `done`
  with an `application/json` result; single-process e2e via the shared queue
  (real runner) enqueues a `scrape` job through the gateway and fetches JSON.

## 9. Changes to existing code (additive)

- `packages/shared/src/types.ts`: add `extract` to the `Action` union +
  `ACTION_TYPES`.
- `packages/shared/src/jobs.ts`: `JobType` gains `"scrape"`; `Job`/`JobInput` gain
  optional `params`; both queue impls persist/restore it.
- `apps/browser-worker`: new `extract.ts`; `actions.ts` `extract` case; worker
  `/scrape` route; `job-runner` `scrape` branch; `package.json` deps.
- `apps/gateway/src/gateway-api.ts`: `POST /scrape` route; `POST /jobs` accepts
  `scrape` + `params`.

## 10. Build phasing (informs the plan)

1. `extract.ts` (`extractReadable`) + deps.
2. `extract` action (shared union + actions.ts).
3. Worker `POST /scrape` one-shot.
4. Gateway `POST /scrape` (auth + quota + proxy).
5. `scrape` job type + `params` in the shared queue (both impls).
6. Worker `job-runner` `scrape` branch + gateway `POST /jobs` scrape support +
   single-process e2e.

## 11. Open items (non-blocking)

- Per-field transforms/regex and table→CSV — later if demanded.
- Extraction fidelity tuning (readability options) — iterate on real pages.
