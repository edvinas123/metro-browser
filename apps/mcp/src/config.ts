type Env = Record<string, string | undefined>;

export interface McpConfig {
  host: string;
  port: number;
  gatewayUrl: string;
  gatewayKey: string;
  authToken: string;
  sessionTtlMs: number;
}

function num(env: Env, key: string, def: number): number {
  const raw = env[key];
  if (raw === undefined || raw === "") return def;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new Error(`Invalid numeric env ${key}=${raw}`);
  return n;
}

export function loadMcpConfig(env: Env = process.env): McpConfig {
  return {
    host: env.HOST ?? "0.0.0.0",
    port: num(env, "PORT", 5000),
    gatewayUrl: env.GATEWAY_URL ?? "http://127.0.0.1:3000",
    gatewayKey: env.MCP_GATEWAY_KEY ?? "",
    authToken: env.MCP_AUTH_TOKEN ?? "",
    sessionTtlMs: num(env, "MCP_SESSION_TTL_MS", 300_000),
  };
}
