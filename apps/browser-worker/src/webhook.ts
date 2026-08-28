import { assertSafeCallbackUrl, UnsafeCallbackError } from "./callback-guard.js";

const WEBHOOK_TIMEOUT_MS = 10_000;

export interface WebhookPayload {
  jobId: string;
  type: string;
  state: "done" | "failed";
  error?: string;
}

export interface DeliverOptions {
  retries: number;
  backoffMs: number;
}

export type CallbackGuard = (url: string) => Promise<void>;

export async function deliverWebhook(
  url: string,
  payload: WebhookPayload,
  opts: DeliverOptions,
  guard: CallbackGuard = assertSafeCallbackUrl,
): Promise<void> {
  try {
    await guard(url);
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error(`webhook skipped for ${url}:`, err instanceof UnsafeCallbackError ? err.message : err);
    return;
  }

  const attempts = Math.max(1, opts.retries);
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
      });
      if (res.status >= 200 && res.status < 300) return;
    } catch {
      // network error → retry
    }
    if (attempt < attempts) {
      await new Promise((r) => setTimeout(r, opts.backoffMs * attempt));
    }
  }
  // eslint-disable-next-line no-console
  console.error(`webhook delivery failed after ${attempts} attempts: ${url}`);
}
