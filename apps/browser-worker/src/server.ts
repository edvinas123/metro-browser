import { loadConfig } from "./config.js";
import { BrowserPool } from "./browser-pool.js";
import { SessionManager } from "./session-mgr.js";
import { buildServer } from "./worker-api.js";
import { Registrar, type RedisLike } from "./registrar.js";
import { createWorkerMetrics } from "./metrics.js";
import { CdpBrowserManager } from "./cdp-browser.js";
import { RedisJobQueue } from "@metro/shared";
import { JobRunner } from "./job-runner.js";
import { createUrlGuard } from "./net-guard.js";

export interface RunningWorker {
  port: number;
  drain: () => Promise<void>;
  stop: () => Promise<void>;
}

export interface StartWorkerOverrides {
  redis?: RedisLike & { quit: () => Promise<unknown> };
}

export async function startWorker(
  env: Record<string, string | undefined> = process.env,
  overrides: StartWorkerOverrides = {},
): Promise<RunningWorker> {
  const config = loadConfig(env);
  if (config.jobsEnabled && config.registryMode !== "redis") {
    throw new Error("JOBS_ENABLED requires REGISTRY_MODE=redis");
  }
  const pool = new BrowserPool({ poolSize: config.poolSize });
  const sessions = new SessionManager(pool, { sessionTtlMs: config.sessionTtlMs });

  let draining = false;
  const metrics = createWorkerMetrics({
    poolAvailable: () => (draining ? 0 : pool.available()),
    poolSize: () => pool.size(),
    activeSessions: () => sessions.count(),
    relaunches: () => pool.relaunches(),
    draining: () => draining,
  });
  const cdp = new CdpBrowserManager({ maxBrowsers: config.maxCdpBrowsers, ttlMs: config.cdpTtlMs });
  const app = buildServer({ config, pool, sessions, isDraining: () => draining, metrics, cdp });

  const reaper = setInterval(() => {
    sessions.reapExpired().catch((err) => {
      // eslint-disable-next-line no-console
      console.error("session reaper failed", err);
    });
  }, config.reaperIntervalMs);
  reaper.unref();

  const cdpReaper = setInterval(() => {
    cdp.reapExpired().catch((err) => {
      // eslint-disable-next-line no-console
      console.error("cdp reaper failed", err);
    });
  }, Math.max(1000, Math.floor(config.cdpTtlMs / 2)));
  cdpReaper.unref();

  await app.listen({ host: config.host, port: config.port });
  const address = app.server.address();
  const port = typeof address === "object" && address ? address.port : config.port;

  // Optional redis self-registration.
  let registrar: Registrar | undefined;
  let ownedRedis: (RedisLike & { quit: () => Promise<unknown> }) | undefined;
  let jobRunner: JobRunner | undefined;
  if (config.registryMode === "redis") {
    let redis = overrides.redis;
    if (!redis) {
      const { default: IORedis } = await import("ioredis");
      const RedisCtor = IORedis as unknown as new (url: string) => RedisLike & {
        quit: () => Promise<unknown>;
        on: (event: "error", cb: (err: Error) => void) => unknown;
      };
      const client = new RedisCtor(config.redisUrl);
      // ioredis emits "error" on connectivity blips; without a listener Node
      // throws and crashes the process. Log instead.
      client.on("error", (err) => {
        // eslint-disable-next-line no-console
        console.error("worker redis error", err);
      });
      redis = client;
      ownedRedis = client;
    }
    const advertise = config.advertiseAddr || `http://127.0.0.1:${port}`;
    registrar = new Registrar({
      redis,
      workerId: config.workerId || `worker-${port}`,
      address: advertise,
      snapshot: () => ({ poolAvailable: draining ? 0 : pool.available(), poolSize: pool.size() }),
      ttlSec: Math.max(1, Math.ceil((config.heartbeatMs * 3) / 1000)),
      tenant: config.workerTenant || undefined,
    });
    await registrar.beat();
    registrar.start(config.heartbeatMs);

    if (config.jobsEnabled) {
      const urlGuard = createUrlGuard({
        allowPrivate: config.ssrfAllowPrivate,
        denyHosts: config.ssrfDenyHosts,
        allowHosts: config.ssrfAllowHosts,
      });
      const queue = new RedisJobQueue(
        redis as unknown as ConstructorParameters<typeof RedisJobQueue>[0],
        config.jobTtlSec,
      );
      jobRunner = new JobRunner({
        queue,
        pool,
        navTimeoutMs: config.navTimeoutMs,
        isDraining: () => draining,
        webhookRetries: config.webhookRetries,
        webhookBackoffMs: config.webhookBackoffMs,
        assertUrlAllowed: (url) => urlGuard.assertAllowed(url),
      });
      jobRunner.start(config.jobPollMs);
    }
  }

  const drain = async (): Promise<void> => {
    draining = true;
    if (registrar) await registrar.beat().catch(() => {});
    const start = Date.now();
    while ((sessions.count() > 0 || cdp.count() > 0) && Date.now() - start < config.drainTimeoutMs) {
      await new Promise((r) => setTimeout(r, 50));
    }
  };

  let stopped: Promise<void> | undefined;
  const stop = (): Promise<void> => {
    if (!stopped) {
      stopped = (async () => {
        const safe = async (label: string, fn: () => Promise<unknown>) => {
          try {
            await fn();
          } catch (err) {
            // eslint-disable-next-line no-console
            console.error(`worker shutdown step failed: ${label}`, err);
          }
        };
        clearInterval(reaper);
        clearInterval(cdpReaper);
        if (jobRunner) jobRunner.stop();
        if (registrar) await safe("registrar.deregister", () => registrar!.deregister());
        await safe("app.close", () => app.close());
        await safe("sessions.closeAll", () => sessions.closeAll());
        await safe("cdp.close", () => cdp.close());
        await safe("pool.close", () => pool.close());
        if (ownedRedis) await safe("redis.quit", () => ownedRedis!.quit());
      })();
    }
    return stopped;
  };

  return { port, drain, stop };
}

const isMain = process.argv[1]?.endsWith("server.ts") || process.argv[1]?.endsWith("server.js");
if (isMain) {
  startWorker()
    .then((worker) => {
      let stopping = false;
      const shutdown = () => {
        if (stopping) return;
        stopping = true;
        worker
          .drain()
          .then(() => worker.stop())
          .then(() => process.exit(0))
          .catch(() => process.exit(1));
      };
      process.on("SIGTERM", shutdown);
      process.on("SIGINT", shutdown);
      // eslint-disable-next-line no-console
      console.log(`browser-worker listening on ${worker.port}`);
    })
    .catch((err) => {
      // eslint-disable-next-line no-console
      console.error("failed to start worker", err);
      process.exit(1);
    });
}
