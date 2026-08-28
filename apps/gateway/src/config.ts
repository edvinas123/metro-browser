type Env = Record<string, string | undefined>;

export interface GatewayConfig {
  host: string;
  port: number;
  registryMode: "static" | "redis";
  workerAddresses: string[];
  redisUrl: string;
  internalToken: string;
  sessionTtlMs: number;
  jwtSecret: string;
  apiKeys: Array<{ principal: string; key: string; maxConcurrent: number; rps: number; capabilities: string[]; tenant?: string }>;
  defaultMaxConcurrent: number;
  defaultRps: number;
  publicBaseUrl: string;
}

function num(env: Env, key: string, def: number): number {
  const raw = env[key];
  if (raw === undefined || raw === "") return def;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new Error(`Invalid numeric env ${key}=${raw}`);
  return n;
}

function parseApiKeys(raw: string | undefined): GatewayConfig["apiKeys"] {
  if (!raw) return [];
  return raw
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
    .map((entry) => {
      const [principal, key, maxConcurrent, rps, caps, tenant] = entry.split(":").map((x) => x.trim());
      const mc = Number(maxConcurrent);
      const r = Number(rps);
      if (!principal || !key || !Number.isFinite(mc) || !Number.isFinite(r) || mc < 1 || r < 1) {
        throw new Error(`Invalid API_KEYS entry: ${entry}`);
      }
      const capabilities = caps ? caps.split("|").map((c) => c.trim()).filter((c) => c.length > 0) : [];
      return { principal, key, maxConcurrent: mc, rps: r, capabilities, tenant: tenant || undefined };
    });
}

export function loadGatewayConfig(env: Env = process.env): GatewayConfig {
  const list = (env.WORKER_ADDRESSES ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  return {
    host: env.HOST ?? "0.0.0.0",
    port: num(env, "PORT", 3000),
    registryMode: env.REGISTRY_MODE === "redis" ? "redis" : "static",
    workerAddresses: list,
    redisUrl: env.REDIS_URL ?? "redis://127.0.0.1:6379",
    internalToken: env.INTERNAL_TOKEN ?? "",
    sessionTtlMs: num(env, "SESSION_TTL_MS", 60_000),
    jwtSecret: env.JWT_SECRET ?? "",
    apiKeys: parseApiKeys(env.API_KEYS),
    defaultMaxConcurrent: num(env, "DEFAULT_MAX_CONCURRENT", 10),
    defaultRps: num(env, "DEFAULT_RPS", 20),
    publicBaseUrl: env.PUBLIC_BASE_URL ?? "",
  };
}
