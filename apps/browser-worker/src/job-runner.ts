import type { Action, Job, JobQueue } from "@metro/shared";
import type { BrowserPool } from "./browser-pool.js";
import { runAction } from "./actions.js";
import { deliverWebhook as defaultDeliverWebhook, type WebhookPayload } from "./webhook.js";

export interface JobRunnerDeps {
  queue: JobQueue;
  pool: BrowserPool;
  navTimeoutMs: number;
  isDraining?: () => boolean;
  webhookRetries?: number;
  webhookBackoffMs?: number;
  assertUrlAllowed?: (url: string) => Promise<void>;
  deliverWebhook?: (
    url: string,
    payload: WebhookPayload,
    opts: { retries: number; backoffMs: number },
  ) => Promise<void>;
}

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export class JobRunner {
  private timer: NodeJS.Timeout | undefined;

  constructor(private deps: JobRunnerDeps) {}

  private async notify(job: Job, state: "done" | "failed", error?: string): Promise<void> {
    if (!job.callbackUrl) return;
    const deliver = this.deps.deliverWebhook ?? defaultDeliverWebhook;
    await deliver(
      job.callbackUrl,
      { jobId: job.id, type: job.type, state, error },
      { retries: this.deps.webhookRetries ?? 3, backoffMs: this.deps.webhookBackoffMs ?? 500 },
    );
  }

  // Processes at most one job. Returns true if a job was handled.
  async tick(): Promise<boolean> {
    if (this.deps.isDraining?.()) return false;
    const job = await this.deps.queue.dequeue();
    if (!job) return false;

    const failJob = async (msg: string): Promise<true> => {
      await this.deps.queue.fail(job.id, msg);
      await this.notify(job, "failed", msg);
      return true;
    };
    const completeJob = async (bytes: Buffer, contentType: string): Promise<true> => {
      await this.deps.queue.complete(job.id, bytes, contentType);
      await this.notify(job, "done");
      return true;
    };

    let context;
    try {
      context = await this.deps.pool.acquire();
    } catch (err) {
      return failJob(message(err));
    }

    try {
      const opts = { navTimeoutMs: this.deps.navTimeoutMs, assertUrlAllowed: this.deps.assertUrlAllowed };
      const nav = await runAction(context, { type: "navigate", url: job.url }, opts);
      if (!nav.ok) return failJob(nav.error ?? "navigate failed");

      if (job.type === "scrape") {
        const ex = await runAction(
          context,
          { type: "extract", selectors: job.params?.selectors, formats: job.params?.formats },
          opts,
        );
        if (!ex.ok) return failJob(ex.error ?? "extract failed");
        return completeJob(Buffer.from(JSON.stringify(ex.data ?? {})), "application/json");
      }

      const action: Action = job.type === "pdf"
        ? { type: "pdf" }
        : { type: "screenshot", fullPage: job.fullPage ?? false };
      const res = await runAction(context, action, opts);
      if (!res.ok || typeof res.data !== "string") return failJob(res.error ?? "render failed");
      const contentType = job.type === "pdf" ? "application/pdf" : "image/png";
      return completeJob(Buffer.from(res.data, "base64"), contentType);
    } catch (err) {
      return failJob(message(err));
    } finally {
      await this.deps.pool.release(context);
    }
  }

  start(intervalMs: number): void {
    this.timer = setInterval(() => {
      this.tick().catch((err) => {
        // eslint-disable-next-line no-console
        console.error("job runner tick failed", err);
      });
    }, intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }
}
