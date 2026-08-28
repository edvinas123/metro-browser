# Metro Browser — P3b CDP Proxy Design Spec

**Date:** 2026-08-25
**Status:** Approved (design), pre-implementation
**Owner:** Metro Browser maintainers
**Depends on:** P1, P2a, P2b, P3c, P3a — all merged to main
**Part of:** P3 (Scale). Final P3 sub-project (siblings P3c and P3a are done).

## 1. Summary

P3b lets remote Playwright/Puppeteer clients drive a browser over raw Chrome
DevTools Protocol via `connectOverCDP`, tunneled through the gateway. Each CDP
session gets a **dedicated** headless Chromium (its own process + profile),
isolated from the Playwright pool and from other sessions, reached over a
two-hop WebSocket relay (client → gateway → worker → Chromium's CDP socket).
Raw CDP is full browser control, so it is gated behind a per-principal `cdp`
capability that is off by default.

## 2. Goals & non-goals

**Goals**
- `connectOverCDP("ws(s)://gateway/cdp", { headers })` works for Playwright and
  generic CDP clients, tunneled to a dedicated worker-side Chromium.
- Full isolation per CDP session (own browser + user-data-dir), torn down on
  disconnect or idle TTL.
- Authorization via a per-principal `cdp` capability, off by default, preferring
  JWT-claim grants over API-key grants.
- Resource caps: max concurrent CDP browsers per worker, idle TTL.

**Non-goals (deferred)**
- CDP command filtering/allowlisting, sub-target routing, reconnection/resume.
- Per-tenant dedicated-worker CDP mode.
- SSRF / network hardening at the CDP layer (P5).
- eval_js gating (reuses the same capability pattern later; not built here).

## 3. Core mechanism

`connectOverCDP` requires Chromium's raw DevTools WebSocket. Playwright's pool
vends `BrowserContext`s and does not expose that socket, so CDP sessions use a
separate path that does not touch `BrowserPool`:

1. The worker spawns a dedicated Chromium child process using Playwright's
   installed binary (`chromium.executablePath()`) with
   `--headless=new --no-sandbox --disable-dev-shm-usage --remote-debugging-port=<p>`
   and a fresh temp `--user-data-dir`.
2. The worker polls `http://127.0.0.1:<p>/json/version` until it returns, and
   reads `webSocketDebuggerUrl` — the browser-level CDP endpoint.
3. The worker relays that socket to the gateway, which relays it to the client.
4. On disconnect or idle TTL, the worker kills the process and removes the temp
   profile directory.

Port allocation: the worker asks the OS for a free TCP port (bind `:0`, read the
port, close) and passes it as `--remote-debugging-port`. A short bounded retry on
`/json/version` covers the brief startup window.

## 4. Authorization (capabilities)

Authorization is a property of the authenticated **principal**, not of the
transport. The `/cdp` gate reads only `Principal.capabilities`.

- `Principal.capabilities: string[]` — the sole authorization source the gate
  reads.
- **JWT (preferred grant path):** capabilities come from a signed `caps` claim
  (array of strings) minted by the identity provider; empty if the claim is
  absent. Centrally governed, revocable, rotates with the token — the right place
  to grant something as powerful as raw CDP.
- **API key (fallback):** capabilities come from the key-store seed, for callers
  with no identity token. The seed format extends to
  `principal:key:maxConcurrent:rps:cap1|cap2` (capabilities segment optional).
- `cdp` is off by default in both paths. `GET /cdp` without the `cdp` capability
  returns 403.

## 5. Components

| Module | Home | Responsibility |
|---|---|---|
| `cdp-browser` | apps/browser-worker | Spawn/track/kill dedicated Chromium processes; discover the CDP ws; enforce `MAX_CDP_BROWSERS` + `CDP_TTL_MS` |
| worker CDP routes | apps/browser-worker | `POST /cdp` → `{ id }` (429 when at cap); `GET /cdp/:id` (WS) relays to the local Chromium ws; `DELETE /cdp/:id`. Internal-token gated |
| capabilities | packages/shared + apps/gateway | `Principal.capabilities`; JWT `caps` claim; API-key seed caps; auth attaches them |
| gateway `GET /cdp` | apps/gateway | WS upgrade → auth + `cdp` capability (403 else) → pickWorker → `POST` worker `/cdp` → pipe client WS ↔ worker WS → `DELETE` on close |

New dependency: `@fastify/websocket` (both apps), which brings `ws`.

## 6. Data flow

1. Client opens `ws(s)://gateway/cdp` with its bearer credential (as a header).
2. Gateway authenticates the principal and checks `capabilities` includes `cdp`
   (else 403, close).
3. Gateway `pickWorker()`; `POST {worker}/cdp` (internal token) → worker spawns a
   dedicated Chromium, returns `{ id }` (or 429 at cap → gateway 429).
4. Gateway upgrades the client and opens a WS to `{worker}/cdp/:id`; frames pipe
   both directions (client ↔ gateway ↔ worker ↔ Chromium CDP).
5. On either side closing, or idle TTL, the gateway calls `DELETE {worker}/cdp/:id`;
   the worker kills the browser and removes its temp profile.

## 7. Safety caps

- `MAX_CDP_BROWSERS` per worker (default 2): `POST /cdp` returns 429 when full.
- `CDP_TTL_MS` idle reap (default 300000) for abandoned browsers.
- `--no-sandbox --disable-dev-shm-usage`, fresh user-data-dir per browser.
- Raw CDP is full browser control by design; the capability gate + dedicated
  isolation + caps are the containment. Network-level SSRF hardening is P5.

## 8. Testing

- `cdp-browser`: spawn → `webSocketDebuggerUrl` discovered → a real
  `chromium.connectOverCDP(ws)` opens a page and reads a `data:` title →
  `release()` kills the process (pid no longer alive); `MAX_CDP_BROWSERS`
  enforced.
- capabilities: auth attaches `caps` from JWT and from the key seed; the gateway
  `/cdp` gate returns 403 without `cdp` and proceeds with it (unit-level with a
  fake worker WS).
- **e2e:** real worker + gateway; `chromium.connectOverCDP("ws://127.0.0.1:{gwPort}/cdp",
  { headers: { authorization: "Bearer <key-with-cdp>" } })`, open a page, `goto`
  a `data:` URL, assert the title, disconnect; assert the worker's CDP browser
  count returns to 0.

## 9. Changes to existing code (additive)

- `apps/gateway/src/key-store.ts`: add `capabilities: string[]` to `Principal`
  and an optional `capabilities` to `ApiKeySeed`; `InMemoryKeyStore` propagates
  seed capabilities. `apps/gateway/src/auth.ts`: `JwtVerifier` reads a `caps`
  claim into `capabilities`; `ApiKeyAuthenticator` passes them through;
  `CompositeAuthenticator` unchanged. `apps/gateway/src/config.ts`: `parseApiKeys`
  parses the optional `:cap1|cap2` segment; existing 4-field entries still parse
  (empty capabilities).
- `apps/browser-worker`: new `cdp-browser.ts`; worker-api CDP routes (with
  `@fastify/websocket`); config `maxCdpBrowsers`, `cdpTtlMs`; worker registers the
  websocket plugin.
- `apps/gateway`: `GET /cdp` WS route (with `@fastify/websocket`); capability
  check; WS pipe to the worker; config unchanged beyond capability parsing.
- `WorkerConfig` gains `maxCdpBrowsers`, `cdpTtlMs`.

## 10. Build phasing (informs the plan)

1. `Principal.capabilities` + JWT `caps` claim + API-key seed caps + config
   parsing (auth changes, no CDP yet).
2. Worker `cdp-browser` manager (spawn/discover/kill/caps/TTL) — real Chromium
   tests via `connectOverCDP` to the local ws.
3. Worker CDP routes + `@fastify/websocket` (create/relay/delete), internal-token
   gated.
4. Worker `server.ts`/config wiring for the CDP manager lifecycle (reap + shutdown).
5. Gateway `GET /cdp` WS route: capability gate + pickWorker + `POST`/`DELETE` +
   WS pipe.
6. Full e2e: real `connectOverCDP` through the gateway end to end.

## 11. Open items (non-blocking)

- CDP command allowlisting and SSRF at the CDP layer — P5 hardening.
- Draining interaction: a draining worker should refuse new `POST /cdp` (mirror
  the sessions/screenshot guard) — include in the worker route (Task 3/4).
- Reconnection/resume and sub-target routing — deferred.
