export interface Session {
  id: string;
  createdAt: number;
  lastUsedAt: number;
}

export type Action =
  | { type: "navigate"; url: string; waitUntil?: "load" | "domcontentloaded" | "networkidle" }
  | { type: "click"; selector: string }
  | { type: "type"; selector: string; text: string }
  | { type: "read"; format?: "text" | "html" }
  | { type: "screenshot"; fullPage?: boolean }
  | { type: "pdf" }
  | { type: "extract"; selectors?: Record<string, string>; formats?: Array<"text" | "markdown"> };

export type ActionType = Action["type"];

export interface ActionResult {
  ok: boolean;
  type: ActionType;
  data?: unknown;
  error?: string;
}

export interface WorkerConfig {
  port: number;
  host: string;
  poolSize: number;
  sessionTtlMs: number;
  reaperIntervalMs: number;
  navTimeoutMs: number;
  internalToken: string;
  registryMode: "static" | "redis";
  workerId: string;
  advertiseAddr: string;
  redisUrl: string;
  heartbeatMs: number;
  drainTimeoutMs: number;
  jobsEnabled: boolean;
  jobPollMs: number;
  jobTtlSec: number;
  maxCdpBrowsers: number;
  cdpTtlMs: number;
  webhookRetries: number;
  webhookBackoffMs: number;
  ssrfAllowPrivate: boolean;
  ssrfDenyHosts: string[];
  ssrfAllowHosts: string[];
  workerTenant: string;
  robotsEnforce: boolean;
  robotsUserAgent: string;
}

const ACTION_TYPES: ReadonlySet<string> = new Set([
  "navigate", "click", "type", "read", "screenshot", "pdf", "extract",
]);

export function isAction(value: unknown): value is Action {
  if (typeof value !== "object" || value === null) return false;
  const t = (value as { type?: unknown }).type;
  return typeof t === "string" && ACTION_TYPES.has(t);
}
