import type { WorkerConfig } from "@metro/shared";

type Env = Record<string, string | undefined>;

function num(env: Env, key: string, def: number): number {
  const raw = env[key];
  if (raw === undefined || raw === "") return def;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new Error(`Invalid numeric env ${key}=${raw}`);
  return n;
}

// A positive integer (>= 1). Used for counts that make no sense as zero,
// fractional, or negative (e.g. pool size — a non-positive value would make
// the worker permanently return 429).
function posInt(env: Env, key: string, def: number): number {
  const raw = env[key];
  if (raw === undefined || raw === "") return def;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    throw new Error(`Invalid positive-integer env ${key}=${raw}`);
  }
  return n;
}

function list(env: Env, key: string): string[] {
  return (env[key] ?? "").split(",").map((s) => s.trim()).filter((s) => s.length > 0);
}

export function loadConfig(env: Env = process.env): WorkerConfig {
  return {
    host: env.HOST ?? "0.0.0.0",
    port: num(env, "PORT", 4000),
    poolSize: posInt(env, "POOL_SIZE", 4),
    sessionTtlMs: num(env, "SESSION_TTL_MS", 60_000),
    reaperIntervalMs: num(env, "REAPER_INTERVAL_MS", 15_000),
    navTimeoutMs: num(env, "NAV_TIMEOUT_MS", 15_000),
    internalToken: env.INTERNAL_TOKEN ?? "",
    registryMode: env.REGISTRY_MODE === "redis" ? "redis" : "static",
    workerId: env.WORKER_ID ?? "",
    advertiseAddr: env.ADVERTISE_ADDR ?? "",
    redisUrl: env.REDIS_URL ?? "redis://127.0.0.1:6379",
    heartbeatMs: posInt(env, "HEARTBEAT_MS", 10_000),
    drainTimeoutMs: posInt(env, "DRAIN_TIMEOUT_MS", 20_000),
    jobsEnabled: env.JOBS_ENABLED === "true",
    jobPollMs: posInt(env, "JOB_POLL_MS", 500),
    jobTtlSec: posInt(env, "JOB_TTL_SEC", 3600),
    maxCdpBrowsers: posInt(env, "MAX_CDP_BROWSERS", 2),
    cdpTtlMs: posInt(env, "CDP_TTL_MS", 300_000),
    webhookRetries: posInt(env, "WEBHOOK_RETRIES", 3),
    webhookBackoffMs: posInt(env, "WEBHOOK_BACKOFF_MS", 500),
    ssrfAllowPrivate: env.SSRF_ALLOW_PRIVATE === "true",
    ssrfDenyHosts: list(env, "SSRF_DENY_HOSTS"),
    ssrfAllowHosts: list(env, "SSRF_ALLOW_HOSTS"),
    workerTenant: env.WORKER_TENANT ?? "",
    robotsEnforce: env.ROBOTS_ENFORCE === "true",
    robotsUserAgent: env.ROBOTS_UA ?? "MetroBrowser",
  };
}
