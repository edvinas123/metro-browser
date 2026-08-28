export interface SessionMap {
  set(sessionId: string, workerId: string, principalId?: string): Promise<void>;
  get(sessionId: string): Promise<string | undefined>;
  owner(sessionId: string): Promise<string | undefined>;
  delete(sessionId: string): Promise<void>;
}

interface Entry {
  workerId: string;
  principalId?: string;
  expiresAt: number;
}

export class InMemorySessionMap implements SessionMap {
  private entries = new Map<string, Entry>();
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(ttlMs: number, now: () => number = Date.now) {
    this.ttlMs = ttlMs;
    this.now = now;
  }

  async set(sessionId: string, workerId: string, principalId?: string): Promise<void> {
    this.entries.set(sessionId, { workerId, principalId, expiresAt: this.now() + this.ttlMs });
  }

  async get(sessionId: string): Promise<string | undefined> {
    const e = this.entries.get(sessionId);
    if (!e) return undefined;
    if (e.expiresAt <= this.now()) {
      this.entries.delete(sessionId);
      return undefined;
    }
    return e.workerId;
  }

  async owner(sessionId: string): Promise<string | undefined> {
    const e = this.entries.get(sessionId);
    if (!e) return undefined;
    if (e.expiresAt <= this.now()) {
      this.entries.delete(sessionId);
      return undefined;
    }
    return e.principalId;
  }

  async delete(sessionId: string): Promise<void> {
    this.entries.delete(sessionId);
  }
}
