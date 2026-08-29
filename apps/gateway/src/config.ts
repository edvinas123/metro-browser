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
  artifactStore: "local" | "s3";
  s3Bucket: string;
  s3Endpoint: string;
  s3Region: string;
  s3AccessKeyId: string;
  s3SecretAccessKey: string;
  s3ForcePathStyle: boolean;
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
  const artifactStore = env.ARTIFACT_STORE === "s3" ? "s3" : "local";
  const s3Bucket = env.S3_BUCKET ?? "metro-artifacts";
  const s3Endpoint = env.S3_ENDPOINT ?? "";
  const s3AccessKeyId = env.S3_ACCESS_KEY_ID ?? "";
  const s3SecretAccessKey = env.S3_SECRET_ACCESS_KEY ?? "";
  const s3ForcePathStyle =
    env.S3_FORCE_PATH_STYLE !== undefined && env.S3_FORCE_PATH_STYLE !== ""
      ? env.S3_FORCE_PATH_STYLE === "true"
      : s3Endpoint !== "";
  if (artifactStore === "s3") {
    if (!s3Bucket) throw new Error("ARTIFACT_STORE=s3 requires S3_BUCKET");
    if (s3Endpoint && (!s3AccessKeyId || !s3SecretAccessKey)) {
      throw new Error("S3_ENDPOINT requires S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY (credentials)");
    }
  }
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
    artifactStore,
    s3Bucket,
    s3Endpoint,
    s3Region: env.S3_REGION ?? "us-east-1",
    s3AccessKeyId,
    s3SecretAccessKey,
    s3ForcePathStyle,
  };
}
