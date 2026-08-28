# Metro Browser — P4b MCP Server Design Spec

**Date:** 2026-08-25
**Status:** Approved (design), pre-implementation
**Owner:** Metro Browser maintainers
**Depends on:** P1, P2, P3, P4a — all merged to main
**Part of:** P4 (MCP + extraction). Sibling sub-projects: P4a (extraction, done), P4c (webhooks).

## 1. Summary

P4b adds an MCP (Model Context Protocol) server as a standalone deployable
(`apps/mcp`) that exposes browser tools to LLM agents over the SDK's Streamable
HTTP transport. It holds no browser state — it is a protocol adapter that calls
the gateway's REST API as an authenticated client, so all browser state stays in
the workers. Tools are session-oriented (a per-MCP-session gateway browser
session, lazily created) plus a stateless one-shot `scrape`.

## 2. Goals & non-goals

**Goals**
- A new `apps/mcp` service speaking MCP over Streamable HTTP at `/mcp`.
- Tools: `navigate`, `click`, `type`, `read_page`, `extract`, `screenshot`
  (stateful, on an MCP-managed gateway session) and `scrape` (one-shot).
- MCP→gateway calls via a thin, tested `gateway-client`; gateway auth via a
  single configured service credential.
- Per-MCP-session gateway session lifecycle (lazy create, delete on close).
- Offline-testable via the SDK in-memory transport + a stub gateway.

**Non-goals (deferred)**
- Per-end-caller credential passthrough (MCP client identity → distinct gateway
  principal).
- MCP resources/prompts (tools only), streaming partial results, tool-level rate
  limiting beyond the gateway's quotas.
- SSRF hardening (P5), webhooks (P4c).

## 3. Architecture

```
 MCP agent ──MCP / Streamable HTTP──► apps/mcp ──REST + service key──► gateway ──► workers
```

`apps/mcp` is stateless w.r.t. browsers; it keeps only an in-memory
MCP-session→gateway-session map. It never launches Chromium.

## 4. Components

| Module | Home | Responsibility |
|---|---|---|
| `gateway-client.ts` | apps/mcp | `fetch` wrapper: `createSession()`, `action(id, action)`, `scrape(body)`, `deleteSession(id)`, all with the configured `Authorization` header and gateway base URL |
| `session-store.ts` | apps/mcp | MCP-session → gateway-session id map; `resolve(mcpSessionId)` lazily creates; `release(mcpSessionId)` deletes |
| `tools.ts` | apps/mcp | registers the MCP tools on an `McpServer`, wiring them to the gateway client + session store |
| `server.ts` | apps/mcp | Streamable HTTP transport at `/mcp`, config, bootstrap, session onclose cleanup |
| `config.ts` | apps/mcp | `MCP_PORT`, `GATEWAY_URL`, `MCP_GATEWAY_KEY`, optional `MCP_AUTH_TOKEN` |

New dependency: `@modelcontextprotocol/sdk` (apps/mcp). Reuses `fastify` or Node
`http` for the transport host per the SDK's guidance.

## 5. Tools

**Stateful** — operate on the MCP session's gateway session (auto-created on first
stateful call via `session-store.resolve`):

- `navigate({ url })` → `POST /sessions/:id/action` `{type:"navigate",url}` → text ok.
- `click({ selector })` → action `click` → text ok.
- `type({ selector, text })` → action `type` → text ok.
- `read_page({ format? })` → action `read` (`text`|`html`) → text content.
- `extract({ selectors?, formats? })` → action `extract` → JSON text content.
- `screenshot({ fullPage? })` → action `screenshot` → **image content** (base64 PNG).

**One-shot** — stateless, never touches the session store:

- `scrape({ url, selectors?, formats? })` → `POST /scrape` → JSON text content.

Each tool returns MCP `content` (a `text` block, or an `image` block for
screenshot). Gateway non-2xx / `ok:false` becomes an MCP tool error
(`isError: true` with a text message).

## 6. Auth model

- **MCP → gateway:** a single configured service credential `MCP_GATEWAY_KEY`
  (API key or JWT) sent as `Authorization: Bearer …`. All MCP callers share this
  gateway principal's quota in P4b. Per-end-caller passthrough is a documented
  follow-up.
- **Client → MCP (optional):** if `MCP_AUTH_TOKEN` is set, the `/mcp` endpoint
  requires `Authorization: Bearer <token>`; otherwise the endpoint is open
  (dev). This is a coarse gate, not per-principal.

## 7. Session lifecycle

Streamable HTTP assigns each client an MCP session (`Mcp-Session-Id`). The
`session-store`:
- `resolve(mcpSessionId)`: returns the mapped gateway session id, creating one via
  `gatewayClient.createSession()` on first call and caching it.
- `release(mcpSessionId)`: calls `gatewayClient.deleteSession(id)` and drops the
  mapping; invoked from the transport's `onclose` for that session.
One-shot `scrape` bypasses the store entirely.

## 8. Testing

- `gateway-client`: against a `node:http` stub gateway — each method targets the
  correct path/verb and includes the `Authorization` header; a non-2xx status maps
  to a thrown error the caller can surface.
- `session-store`: `resolve` creates exactly once then reuses; `release` deletes
  and a subsequent `resolve` creates anew (fake gateway client).
- tools: register on an `McpServer`, drive via the SDK **in-memory transport**
  (client↔server in-process) with a stub gateway client; assert each tool issues
  the right gateway call and returns the right content shape (text vs image);
  `screenshot` returns an image block; a gateway `ok:false` yields an MCP tool
  error. No Chromium.
- **e2e:** real gateway + worker in-process + the MCP server; drive tools through
  the SDK transport: `navigate` a `data:` URL then `read_page`/`extract` returns
  real content; `screenshot` returns a PNG image block; releasing the MCP session
  deletes the gateway session.

## 9. Build phasing (informs the plan)

1. `apps/mcp` scaffold + `config.ts` + `@modelcontextprotocol/sdk` dep.
2. `gateway-client.ts` (create/action/scrape/delete) — stub-gateway tests.
3. `session-store.ts` (lazy resolve + release) — fake-client tests.
4. `tools.ts` — register tools, in-memory-transport tests with a stub gateway
   client (all tool shapes, including image + error).
5. `server.ts` — Streamable HTTP transport, config, session onclose cleanup.
6. Full e2e: real gateway + worker + MCP tools end to end.

## 10. Risks & open items

- **SDK version sensitivity:** `@modelcontextprotocol/sdk`'s `McpServer` /
  tool-registration / `StreamableHTTPServerTransport` API varies across versions.
  Implementers pin the installed version and adapt registration/transport calls to
  its actual API; the acceptance bar is the in-memory-transport tool tests passing.
- Per-end-caller credential passthrough — follow-up.
- SSRF at the browsing layer — P5 (the MCP `navigate`/`scrape` inherit the same
  unguarded-fetch surface as the gateway's; carried into P5).
