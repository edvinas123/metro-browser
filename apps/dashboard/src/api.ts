import { getKey } from "./store";

export class AuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AuthError";
  }
}

export interface WorkerRow {
  id: string;
  address: string;
  tenant: string;
  poolAvailable: number;
  poolSize: number;
}
export interface Overview {
  workers: WorkerRow[];
  sessions: { total: number; byWorker: Record<string, number> };
  jobsQueued: number;
}
export interface SessionRow {
  id: string;
  workerId: string;
  owner?: string;
  ageMs: number;
  expiresInMs: number;
}
export interface ScrapeResult {
  url: string;
  title: string;
  text?: string;
  markdown?: string;
}

interface ScrapeResponse {
  ok: boolean;
  data: ScrapeResult;
}

async function req<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  const key = getKey();
  if (key) headers.set("authorization", `Bearer ${key}`);
  const res = await fetch(path, { ...init, headers });
  if (res.status === 401 || res.status === 403) {
    throw new AuthError(`authentication failed (${res.status})`);
  }
  if (!res.ok) throw new Error(`${res.status}: ${await res.text()}`);
  const ct = res.headers.get("content-type") ?? "";
  return (ct.includes("application/json") ? await res.json() : await res.text()) as T;
}

function postJson<T>(path: string, body: unknown): Promise<T> {
  return req<T>(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

export const overview = (): Promise<Overview> => req<Overview>("/admin/overview");
export const listSessions = (): Promise<SessionRow[]> => req<SessionRow[]>("/admin/sessions");
export const killSession = (id: string): Promise<void> =>
  req<void>(`/sessions/${encodeURIComponent(id)}`, { method: "DELETE" });
export const scrape = (url: string, format: "text" | "markdown"): Promise<ScrapeResult> =>
  postJson<ScrapeResponse>("/scrape", { url, formats: [format] }).then((r) => r.data);
export const screenshot = (url: string, fullPage: boolean): Promise<{ url: string }> =>
  postJson<{ url: string }>("/screenshot", { url, fullPage });
