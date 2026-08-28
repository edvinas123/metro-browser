# Metro Browser — P5a SSRF Guard Design Spec

**Date:** 2026-08-25
**Status:** Approved (design), pre-implementation
**Owner:** Metro Browser maintainers
**Depends on:** P1–P4 — all merged to main
**Part of:** P5 (Hardening). Sibling sub-projects: P5b (per-tenant isolation + network policy), P5c (observability + load).

## 1. Summary

P5a adds a mandatory SSRF guard to every browsing URL the platform controls. A
single URL guard resolves the target host before navigation and blocks
private/link-local/loopback/cloud-metadata destinations by default; a global
override re-enables them for trusted deployments. Enforcement is centralized at
`runAction`'s `navigate` case, so all four browsing surfaces (session actions,
one-shot screenshot, one-shot scrape, async jobs) are covered by one check. The
P4c callback guard folds into the same core.

## 2. Goals & non-goals

**Goals**
- Block private/link-local/loopback/metadata targets for navigate/screenshot/
  scrape/jobs by default; `SSRF_ALLOW_PRIVATE` re-enables them.
- Optional `SSRF_DENY_HOSTS` / `SSRF_ALLOW_HOSTS` lists.
- Allow `data:`/`about:` (no host fetch); block non-http(s) schemes.
- One guard implementation reused by browsing and by the webhook callback guard.
- Existing tests stay green (all browser navigations in tests use `data:`).

**Non-goals (deferred)**
- IP-pinning forward proxy (true DNS-rebinding protection + CDP coverage).
- Per-principal `allow_private` capability.
- Redirect-hop re-checking (Chromium follows redirects internally).
- Guarding raw CDP navigations (the worker never sees those URLs).

## 3. The guard (`apps/browser-worker/src/net-guard.ts`)

```ts
export class BlockedUrlError extends Error {}

export interface SsrfPolicy {
  allowPrivate: boolean;
  denyHosts: string[];
  allowHosts: string[];
}

export interface UrlGuard {
  assertAllowed(url: string): Promise<void>;
}

export function createUrlGuard(policy: SsrfPolicy): UrlGuard;
```

`assertAllowed(url)`:
1. Parse with `new URL`; on failure → `BlockedUrlError`.
2. `data:` or `about:` scheme → allow (no network host).
3. Neither `http:` nor `https:` → `BlockedUrlError` (blocks `file:`, `ftp:`, etc.).
4. Extract host = `url.hostname` with surrounding IPv6 brackets stripped.
   - host in `allowHosts` → allow.
   - host in `denyHosts` → block.
   - else resolve: if `isIP(host)` use it directly, else `dns.lookup(host, { all:true })`.
     Block if any resolved address is loopback (`127/8`, `::1`), private (`10/8`,
     `172.16/12`, `192.168/16`, `fc00::/7`), link-local (`169.254/16`, `fe80::/10`),
     unspecified (`0.0.0.0`, `::`), or cloud-metadata (`169.254.169.254`) — unless
     `allowPrivate` is true. Empty resolution → block.

The IP classification + resolution is the single source of truth. The P4c
`callback-guard` (`assertSafeCallbackUrl`) is reimplemented as a thin wrapper over
this core with a fixed `allowPrivate: false` policy (callbacks never reach
internal hosts regardless of the browsing override).

## 4. Enforcement point

All platform-driven navigations pass through `runAction`'s `navigate` case, so the
guard is injected there:
- `ActionOptions` gains `assertUrlAllowed?: (url: string) => Promise<void>`.
- In `case "navigate"`: if `opts.assertUrlAllowed` is set, `await
  opts.assertUrlAllowed(action.url)` before `page.goto`; a thrown `BlockedUrlError`
  is caught by `runAction`'s existing try/catch → `{ ok:false, type:"navigate",
  error }`. (Explicitly catch and return so a block is a clean action failure, not
  an exception.)

The worker constructs one `UrlGuard` from config and passes `assertUrlAllowed:
guard.assertAllowed` in the `ActionOptions` for every `runAction` call site:
- `worker-api` `POST /sessions/:id/action` (guards session navigations),
- `worker-api` `POST /screenshot` (the internal navigate),
- `worker-api` `POST /scrape` (the internal navigate),
- `job-runner` (screenshot/pdf/scrape jobs).

`worker-api` centralizes this via a small `actionOpts()` helper returning
`{ navTimeoutMs, assertUrlAllowed }`; the `job-runner` receives the guard through
its deps and builds the same options.

## 5. Config

`WorkerConfig` gains:
- `ssrfAllowPrivate: boolean` (`SSRF_ALLOW_PRIVATE`, default `false`).
- `ssrfDenyHosts: string[]` (`SSRF_DENY_HOSTS`, comma-separated).
- `ssrfAllowHosts: string[]` (`SSRF_ALLOW_HOSTS`, comma-separated).

`server.ts` builds the guard from these and threads it into `buildServer` and the
`JobRunner`. `buildServer` builds the guard (or accepts it) and uses it for the
`runAction` option construction.

## 6. Scope & documented gaps

- **CDP navigations are not guarded** — raw CDP drives `Page.navigate` inside
  Chromium; the worker never sees the URL. CDP remains contained by its capability
  gate + dedicated browser. Full CDP coverage needs the IP-pinning proxy.
- **DNS rebinding** — the pre-navigation resolve is best-effort; Chromium
  re-resolves independently, so a rebinding attacker could slip between check and
  fetch. The IP-pinning forward proxy is the real fix (tracked follow-up). Shipping
  the resolve-and-block guard now closes the direct-internal-URL hole, which is the
  common case.

## 7. Testing

- `net-guard`: allows `data:`/`about:`; blocks `file:`; blocks
  `http://127.0.0.1`, `http://10.0.0.1`, `http://169.254.169.254`,
  `http://localhost`, `http://[::1]`; allows a public IP literal
  (`http://93.184.216.34`, `http://[2606:4700:4700::1111]`); `allowPrivate:true`
  allows a private host; `denyHosts:["evil.example"]` blocks it; `allowHosts` lets
  a listed host through without resolution. Offline.
- `runAction` navigate: with a guard that always throws → `ok:false`; a `data:`
  URL is always allowed even under a blocking guard (scheme short-circuit).
- worker `/scrape` and `/screenshot`: navigating `http://127.0.0.1/...` under the
  default (block-private) guard → 502 with the block error; a `data:` URL → 200.
- `callback-guard`: existing tests still pass (now backed by the shared core).
- Full suite stays green: every browser navigation in existing tests uses `data:`,
  which the guard allows, so block-by-default introduces no regressions.

## 8. Changes to existing code

- `apps/browser-worker/src/net-guard.ts` (new): the guard + policy.
- `apps/browser-worker/src/callback-guard.ts`: reimplement `assertSafeCallbackUrl`
  over `net-guard` (shared IP classification); keep its exported name/behavior.
- `apps/browser-worker/src/actions.ts`: `ActionOptions.assertUrlAllowed`; guard the
  `navigate` case.
- `apps/browser-worker/src/worker-api.ts`: build the guard from config; add an
  `actionOpts()` helper and use it for session-action / screenshot / scrape.
- `apps/browser-worker/src/job-runner.ts`: accept the guard in deps; pass
  `assertUrlAllowed` in its `runAction` options.
- `apps/browser-worker/src/config.ts` + `packages/shared/src/types.ts`
  (`WorkerConfig`): the three `ssrf*` fields.
- `apps/browser-worker/src/server.ts`: build + thread the guard.

## 9. Build phasing (informs the plan)

1. `net-guard.ts` (`createUrlGuard` + `BlockedUrlError`) + tests; refactor
   `callback-guard` onto it (its tests still pass).
2. Config: `ssrfAllowPrivate`/`ssrfDenyHosts`/`ssrfAllowHosts`.
3. `actions.ts` `navigate` guard via `ActionOptions.assertUrlAllowed` + tests.
4. `worker-api` builds the guard + `actionOpts()` for all routes + tests
   (blocked host → 502, `data:` → ok).
5. `job-runner` receives + applies the guard; `server.ts` threads it; full suite.

## 10. Open items (non-blocking)

- IP-pinning forward proxy — the real DNS-rebinding + CDP-navigation fix.
- Per-principal `allow_private` capability.
- Redirect-hop re-validation.
