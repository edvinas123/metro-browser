import type { ActionResult } from "@metro/shared";

export interface ScrapeInput {
  url: string;
  selectors?: Record<string, string>;
  formats?: Array<"text" | "markdown">;
}

export interface GatewayClient {
  createSession(): Promise<string>;
  action(sessionId: string, action: unknown): Promise<ActionResult>;
  scrape(input: ScrapeInput): Promise<unknown>;
  deleteSession(sessionId: string): Promise<void>;
}

export class HttpGatewayClient implements GatewayClient {
  constructor(private baseUrl: string, private key: string) {}

  private async req(method: string, path: string, body?: unknown): Promise<{ status: number; json: unknown }> {
    const headers: Record<string, string> = {};
    if (body !== undefined) headers["content-type"] = "application/json";
    if (this.key) headers["authorization"] = `Bearer ${this.key}`;
    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    const json = text ? JSON.parse(text) : undefined;
    if (res.status < 200 || res.status >= 300) {
      const msg = json && typeof json === "object" && "error" in json ? (json as { error: unknown }).error : text;
      throw new Error(`gateway ${method} ${path} failed: ${res.status} ${String(msg)}`);
    }
    return { status: res.status, json };
  }

  async createSession(): Promise<string> {
    const { json } = await this.req("POST", "/sessions");
    const id = (json as { id?: string } | undefined)?.id;
    if (!id) throw new Error("gateway did not return a session id");
    return id;
  }

  async action(sessionId: string, action: unknown): Promise<ActionResult> {
    const { json } = await this.req("POST", `/sessions/${sessionId}/action`, action);
    return json as ActionResult;
  }

  async scrape(input: ScrapeInput): Promise<unknown> {
    const { json } = await this.req("POST", "/scrape", input);
    return (json as { data?: unknown } | undefined)?.data;
  }

  async deleteSession(sessionId: string): Promise<void> {
    await this.req("DELETE", `/sessions/${sessionId}`);
  }
}
