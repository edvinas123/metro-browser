import type { GatewayClient } from "./gateway-client.js";

export class SessionContext {
  private sessionId: string | undefined;
  private creating: Promise<string> | undefined;

  constructor(private client: GatewayClient) {}

  async getSessionId(): Promise<string> {
    if (this.sessionId) return this.sessionId;
    if (!this.creating) {
      this.creating = this.client.createSession().then((id) => {
        this.sessionId = id;
        this.creating = undefined;
        return id;
      }).catch((err) => {
        this.creating = undefined;
        throw err;
      });
    }
    return this.creating;
  }

  async release(): Promise<void> {
    const inflight = this.creating;
    if (inflight) {
      try { await inflight; } catch { /* ignore creation failure */ }
    }
    const id = this.sessionId;
    this.sessionId = undefined;
    this.creating = undefined;
    if (id) {
      await this.client.deleteSession(id).catch(() => { /* best-effort */ });
    }
  }
}
