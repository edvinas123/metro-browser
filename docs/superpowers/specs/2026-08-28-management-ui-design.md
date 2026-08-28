# Metro Browser — Management UI Design Spec

**Date:** 2026-08-28
**Status:** Approved (design), pre-implementation
**Owner:** Metro Browser maintainers
**Depends on:** P1–P5 — all merged to main
**Part of:** Post-roadmap feature. Independent of the S3 ArtifactStore work.

## 1. Summary

A web dashboard for operating a Metro Browser deployment. Two parts shipped
together: (1) a small **admin API** on the gateway exposing fleet/session state,
gated behind a new `admin` capability; (2) a new **`apps/dashboard`** React+Vite
app, built to static assets the gateway serves at `/ui`. Scope is *monitor + light
control*: read-only dashboards for workers and sessions, plus killing a session
and a live action playground. No key/quota/tenant administration in v1.

## 2. Goals & non-goals

**Goals**
- Operators see registered workers, per-worker capacity, tenant labels, active
  sessions, and queue depth at a glance, auto-refreshing.
- Kill an individual session from the UI (light control).
- Run a scrape/screenshot from the UI and see the result (playground).
- Single origin: gateway serves the dashboard; no CORS, no second deployable.
- Fleet visibility is privileged — behind an `admin` capability, off by default.
- Test suite stays green and offline.

**Non-goals (v1)**
- Managing API keys, quotas, or tenants (that is "full admin" — deferred).
- Time-series charts / metric history (needs a store; v1 is current-snapshot +
  client-side live derivation only).
- Artifact gallery (waits on the S3 ArtifactStore + an artifact-list API).
- Worker drain / lifecycle controls from the UI.
- Dashboard-specific login/session system (API key in localStorage is the auth).

## 3. Backend: admin API (gateway)

### 3.1 New `admin` capability

Reuse the existing `Principal.capabilities: string[]`. A new capability string
`"admin"` gates every `/admin/*` route. Not granted unless present in the key's
capabilities (API_KEYS `caps` field, `|`-separated) or the JWT's `caps` claim. A
principal without `admin` gets `403 { error: "admin capability required" }`.

Gate helper mirrors the existing `cdp` check pattern:
```ts
const requireAdmin = (req, reply): boolean => {
  const p = principalOf(req);
  if (!p || !p.capabilities.includes("admin")) {
    reply.code(403).send({ error: "admin capability required" });
    return false;
  }
  return true;
};
```
When no authenticator is configured at all (open mode), `/admin/*` still requires
a principal, so it returns 403 — admin endpoints are unavailable without auth
configured. (Document this: to use the dashboard's fleet views, configure an API
key with the `admin` capability.)

### 3.2 `SessionMap.list()`

Add to the interface and `InMemorySessionMap`:
```ts
export interface SessionSummary {
  id: string;
  workerId: string;
  principalId?: string;
  expiresAt: number;
}
// interface SessionMap gains:
list(): Promise<SessionSummary[]>;
```
`InMemorySessionMap.list()` prunes expired entries (same TTL check as `get`) and
returns the live ones. (No Redis-backed SessionMap exists yet; when one is added
per the deferred backlog, it implements `list()` too.)

### 3.3 Routes

Always registered; each self-gates via `requireAdmin` (so behavior is consistent
whether or not an authenticator is configured — no principal ⇒ 403, never 404).
All require the `admin` capability.

- `GET /admin/overview` →
  ```json
  {
    "workers": [
      { "id": "worker1", "address": "http://worker1:4000",
        "tenant": "shared", "poolAvailable": 3, "poolSize": 4 }
    ],
    "sessions": { "total": 5, "byWorker": { "worker1": 3, "worker2": 2 } },
    "jobsQueued": 0
  }
  ```
  Built from `registry.list()`, `sessions.list()`, and
  `jobQueue?.depth()` (omit `jobsQueued`/report 0 when no queue). `tenant`
  defaults to `"shared"` in the response when a worker has none.
- `GET /admin/sessions` →
  ```json
  [ { "id": "…", "workerId": "worker1", "owner": "dev",
      "ageMs": 12000, "expiresInMs": 48000 } ]
  ```
  `ageMs`/`expiresInMs` computed from `expiresAt` and the session TTL at request
  time (`ageMs = ttlMs - (expiresAt - now)`, floored at 0).
- **Kill**: no new route — the dashboard calls the existing
  `DELETE /sessions/:id`. Documented as the kill path.

Add `/admin/overview` and `/admin/sessions` route labels to the metrics/req-log
naturally (they flow through the existing hooks).

### 3.4 Static serving

- Add `@fastify/static` (v6, matches Fastify v4) to the gateway.
- Register it to serve `apps/dashboard/dist` at prefix `/ui/`. The app is a
  single page — tabs are React state, not client-side routes — so no catch-all/
  SPA fallback is needed: `/ui/` serves `index.html` and `/ui/assets/*` serve the
  bundle. Default `@fastify/static` options suffice.
- The directory may be absent (UI not built). Guard registration: if
  `apps/dashboard/dist/index.html` does not exist, skip static registration and
  register a tiny `GET /ui/` returning `503 { error: "dashboard not built",
  hint: "npm run build:ui" }`. Keeps the gateway (and tests) working with no UI
  build present.
- **Auth**: add `/ui` to the public-path check in the auth `onRequest` hook
  (`path === "/ui" || path.startsWith("/ui/")`). The bundle carries no secrets;
  API calls it makes are individually authed.
- Resolve the dist path relative to the gateway source
  (`fileURLToPath(new URL("../../dashboard/dist", import.meta.url))` from
  `apps/gateway/src/…`), computed in `server.ts` and passed into `buildGateway`
  as an optional `dashboardDir?: string` dep so it stays testable/injectable.

## 4. Frontend: `apps/dashboard`

### 4.1 Stack

- Vite + React 18 + TypeScript. Deps: `react`, `react-dom`; dev:
  `vite`, `@vitejs/plugin-react`, `typescript`, `vitest`, `jsdom`,
  `@testing-library/react`. No UI-component library — hand-rolled CSS keeps the
  bundle small.
- `base: "/ui/"` in `vite.config.ts` so asset URLs resolve under the gateway
  prefix.
- Own `tsconfig.json` (DOM libs, `jsx: react-jsx`); **not** added to the root
  `tsc -b` project references (Vite owns its typecheck/build). Root `tsc -b`
  stays worker/gateway/shared only, so `npm run build` and the test suite are
  unaffected by the browser app.

### 4.2 Files

```
apps/dashboard/
  package.json          # name @metro/dashboard, private, scripts: dev/build/test
  index.html            # Vite entry
  vite.config.ts        # base /ui/, react plugin, dev proxy, vitest jsdom
  tsconfig.json
  src/
    main.tsx            # React root
    App.tsx             # key bar + tab switch (Overview | Sessions | Playground)
    api.ts              # fetch client: injects Bearer, base URL, typed calls
    api.test.ts         # unit: header injection, 401/403 surfacing
    store.ts            # apiKey get/set in localStorage
    components/
      KeyBar.tsx        # API key input, persisted
      Overview.tsx      # worker cards + totals, polls /admin/overview
      Sessions.tsx      # table + Kill button, polls /admin/sessions
      Playground.tsx    # scrape/screenshot form + result view
      WorkerCard.tsx    # single worker capacity card
      Poll.ts           # small setInterval polling hook (usePoll)
    styles.css          # plain CSS, dark-friendly
```

### 4.3 API client (`api.ts`)

- Base URL: `import.meta.env.DEV ? "" : ""` — relative in both (dev uses Vite
  proxy; prod is same origin). Effectively always relative.
- Every request sets `Authorization: Bearer ${getKey()}` when a key is present.
- Typed methods: `overview()`, `sessions()`, `killSession(id)`, `scrape(body)`,
  `screenshot(body)`.
- On `401`/`403`, throw a typed `AuthError` the UI catches to show "enter a valid
  (admin) API key".

### 4.4 Views

- **KeyBar**: text input (password type) + Save; stores to localStorage; shows
  masked current key + a clear button.
- **Overview**: totals row (workers / active sessions / jobs queued) + a grid of
  `WorkerCard`s. Each card: id, address, tenant badge, a used/size capacity bar
  (`poolSize - poolAvailable` used), and a green/amber/red dot (amber when
  `poolAvailable === 0`). Polls every 3s via `usePoll`. Shows an auth hint on
  `AuthError`.
- **Sessions**: table of active sessions with age and time-to-expiry; a **Kill**
  button per row → `DELETE /sessions/:id` then refresh. Empty state message when
  none.
- **Playground**: radio (scrape | screenshot), URL input, format select (scrape)
  / fullPage checkbox (screenshot), Run button. Renders scrape JSON in a `<pre>`
  and screenshots as an `<img src={returnedUrl}>`. Errors shown inline. Works
  with any valid key (no admin needed).

### 4.5 Dev proxy

`vite.config.ts` `server.proxy` forwards `/admin`, `/scrape`, `/screenshot`,
`/sessions`, `/healthz`, `/stats`, `/artifacts` to `http://localhost:3000`, so
`npm run dev` in the dashboard talks to a locally running gateway.

## 5. Build & packaging

- Root `package.json`: add `"build:ui": "npm --workspace @metro/dashboard run build"`
  and `"dev:ui": "npm --workspace @metro/dashboard run dev"`. `@metro/dashboard`
  is already covered by the `apps/*` workspace glob.
- Root `build` stays `tsc -b` (unchanged); UI build is a separate opt-in script so
  the offline test/build path is untouched.
- **Gateway Dockerfile**: add a first build stage that `npm ci` + `npm run
  build:ui` and copies `apps/dashboard/dist` into the runtime image at
  `apps/dashboard/dist`, so `docker compose up` serves the dashboard at
  `http://localhost:3000/ui/`. (Node build stage → copy dist into the existing
  runtime layer.)
- docker-compose: add an API key with the `admin` capability to the gateway's
  `API_KEYS` (e.g. `admin:mb_admin_key:10:20:admin`) so the dashboard's fleet
  views work out of the box in dev. Keep the existing `dev` key for playground.

## 6. Testing

**Backend (vitest, offline — must stay green):**
- `InMemorySessionMap.list()` returns live entries, prunes expired.
- `GET /admin/overview` returns workers + session counts + jobsQueued; shape
  asserted with a stub registry + a populated SessionMap.
- `GET /admin/sessions` returns per-session age/expiry.
- `admin` gating: a key without `admin` → 403 on both admin routes; with `admin`
  → 200. No principal → 403.
- Static: with `dashboardDir` pointing at a temp dir containing `index.html`,
  `GET /ui/` serves it and is reachable without auth; with a missing dist, `GET
  /ui/` returns 503 with the build hint.

**Frontend (vitest + jsdom, minimal):**
- `api.ts`: injects the Bearer header from the stored key; throws `AuthError` on
  401/403 (mock `fetch`).
- `store.ts`: key round-trips through localStorage.
- One render smoke test: `<KeyBar>` saves a key.

## 7. Changes to existing code

- `apps/gateway/src/session-map.ts` — `SessionSummary` + `list()` on interface +
  `InMemorySessionMap`.
- `apps/gateway/src/gateway-api.ts` — `requireAdmin`, `/admin/overview`,
  `/admin/sessions`; `/ui` public-path allowance; `@fastify/static` registration
  (guarded on dist presence); `dashboardDir?` dep.
- `apps/gateway/src/server.ts` — compute `dashboardDir`, pass to `buildGateway`.
- `apps/gateway/package.json` — `@fastify/static`.
- `apps/gateway/Dockerfile` — UI build stage + copy dist.
- root `package.json` — `build:ui`, `dev:ui` scripts.
- `docker-compose.yml` — admin API key.
- `apps/dashboard/**` — new app.
- `apps/gateway/README.md` — admin API + `admin` capability + dashboard usage;
  root `README.md` — mention the dashboard at `/ui`.

## 8. Build phasing (informs the plan)

1. `SessionMap.list()` + `SessionSummary` + tests.
2. `admin` capability gate + `/admin/overview` + `/admin/sessions` + tests.
3. `@fastify/static` serving at `/ui` (guarded) + `dashboardDir` wiring +
   public-path allowance + tests.
4. Scaffold `apps/dashboard` (Vite/React/TS), api client + store + tests.
5. Overview view + WorkerCard + usePoll.
6. Sessions view + kill.
7. Playground view.
8. Build scripts, Dockerfile UI stage, docker-compose admin key, README docs.

## 9. Open items (non-blocking)

- Metric history / charts (needs a time-series store).
- Full admin: key/quota/tenant CRUD, worker drain.
- Artifact gallery once the S3 store + a list API exist.
- WebSocket/SSE live push instead of polling.
