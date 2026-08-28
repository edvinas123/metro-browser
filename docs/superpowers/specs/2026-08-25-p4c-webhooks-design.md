# Metro Browser — P4c Webhooks Design Spec

**Date:** 2026-08-25
**Status:** Approved (design), pre-implementation
**Owner:** Metro Browser maintainers
**Depends on:** P1, P2, P3, P4a, P4b — all merged to main
**Part of:** P4 (MCP + extraction). Final P4 sub-project (P4a, P4b done). Finishes the
P3a webhook deferral.

## 1. Summary

P4c delivers job-completion webhooks: a job may carry a `callbackUrl`, and when it
reaches `done` or `failed` the worker POSTs a small status payload there,
best-effort with retries. The callback URL is caller-controlled outbound, so a
minimal SSRF guard blocks private/link-local/loopback/metadata destinations now;
the full SSRF policy (browsing URLs) remains P5.

## 2. Goals & non-goals

**Goals**
- Optional `callbackUrl` on a job; POST `{ jobId, type, state, error? }` on
  done/failed.
- Best-effort delivery from the worker job-runner: retries with backoff, then give
  up (logged); never fails the job.
- Minimal callback-URL SSRF guard (block private/link-local/loopback/metadata,
  non-http(s)).

**Non-goals (deferred)**
- Signed/HMAC payloads, dead-letter queue, per-job retry config, delivery status on
  the job record.
- Full browsing-URL SSRF policy (P5).
- A separate webhook-dispatcher service.

## 3. Model

`Job` and `JobInput` (packages/shared/src/jobs.ts) gain an optional top-level
`callbackUrl?: string`. Both queue implementations persist it: `InMemoryJobQueue`
copies it; `RedisJobQueue` stores it as a hash field when present and restores it
in `toJob`. Gateway `POST /jobs` accepts `callbackUrl` in the body and forwards it
to `enqueue`.

## 4. Callback SSRF guard (`apps/browser-worker/src/callback-guard.ts`)

```ts
export class UnsafeCallbackError extends Error {}
export async function assertSafeCallbackUrl(url: string): Promise<void>
```

- Parse the URL; reject non-`http:`/`https:` schemes.
- Resolve the host with `dns.lookup(host, { all: true })`; reject if any resolved
  address is loopback (`127.0.0.0/8`, `::1`), private (`10/8`, `172.16/12`,
  `192.168/16`, `fc00::/7`), link-local (`169.254/16`, `fe80::/10`), or the
  cloud-metadata address (`169.254.169.254`). `localhost` resolves to loopback and
  is thereby blocked.
- Otherwise return. Throws `UnsafeCallbackError` on any block.

This is the minimal guard for the outbound-callback surface introduced here; the
full SSRF policy is P5. Testable with IP-literal hosts and `localhost` (no
network I/O beyond local `dns.lookup`).

## 5. Delivery (`apps/browser-worker/src/webhook.ts`)

```ts
export interface WebhookPayload { jobId: string; type: string; state: "done" | "failed"; error?: string }
export interface DeliverOptions { retries: number; backoffMs: number }
export async function deliverWebhook(url: string, payload: WebhookPayload, opts: DeliverOptions): Promise<void>
```

1. `assertSafeCallbackUrl(url)` — on `UnsafeCallbackError`, log and return (skip;
   do not retry a blocked URL).
2. `POST` the JSON payload. Retry on network error or non-2xx up to `retries`
   attempts with linear backoff (`backoffMs × attempt`), then give up (logged).
3. Best-effort: `deliverWebhook` never throws — all failures are swallowed after
   logging so the job path is unaffected.

## 6. Wiring

- **job-runner** (`apps/browser-worker/src/job-runner.ts`): after `queue.complete`
  or `queue.fail`, if `job.callbackUrl` is set, `await deliverWebhook(job.callbackUrl,
  { jobId: job.id, type: job.type, state, error }, { retries, backoffMs })`. The
  `state` is `"done"` after complete, `"failed"` after fail. Delivery never affects
  the job outcome. `JobRunner`'s deps gain `webhookRetries` and `webhookBackoffMs`.
- **config** (`apps/browser-worker/src/config.ts` + `WorkerConfig`):
  `webhookRetries` (`WEBHOOK_RETRIES`, default 3), `webhookBackoffMs`
  (`WEBHOOK_BACKOFF_MS`, default 500); `server.ts` threads them into the
  `JobRunner`.
- **gateway** (`apps/gateway/src/gateway-api.ts`): `POST /jobs` accepts
  `callbackUrl` and passes it to `enqueue`.

## 7. Payload

`POST {callbackUrl}` body: `{ jobId, type, state: "done" | "failed", error? }`.
Not the result bytes — the caller then `GET /jobs/:id/result`.

## 8. Testing

- `callback-guard`: blocks `http://127.0.0.1`, `http://10.0.0.1`,
  `http://169.254.169.254`, `http://localhost`, and non-http schemes; allows a
  public IP literal (e.g. `http://93.184.216.34`). Offline.
- `webhook.deliverWebhook`: against a `node:http` stub — delivers the payload;
  retries a 5xx once then succeeds; gives up after `retries` (stub always 500) and
  does not throw; a blocked URL results in no POST.
- `job-runner`: a `done` job with `callbackUrl` → the stub receives
  `{ state: "done", jobId, type }`; a `failed` job → `{ state: "failed", error }`;
  the job still reaches its terminal state even when the webhook endpoint 500s.
- `jobs.ts`: `callbackUrl` round-trips through `InMemoryJobQueue` and
  `RedisJobQueue` (ioredis-mock).
- gateway `/jobs`: `callbackUrl` in the body is forwarded to `enqueue` (stub
  queue / assertion).

## 9. Build phasing (informs the plan)

1. `callbackUrl` on `Job`/`JobInput` + both queue impls (round-trip tests).
2. `callback-guard.ts` (SSRF guard) — offline tests.
3. `webhook.ts` (`deliverWebhook` with guard + retries) — stub-server tests.
4. job-runner fires the webhook + worker config (`WEBHOOK_RETRIES`/
   `WEBHOOK_BACKOFF_MS`) + `server.ts` threading + gateway `/jobs` `callbackUrl`
   passthrough.

## 10. Open items (non-blocking)

- Signed/HMAC webhook payloads and delivery-status visibility — follow-ups.
- Full SSRF policy (browsing URLs + a shared guard the callback guard folds into) —
  P5.
