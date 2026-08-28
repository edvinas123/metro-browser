export interface SessionSummary {
  id: string;
  workerId: string;
  principalId?: string;
  createdAt: number;
  expiresAt: number;
}

export interface SessionMap {
  set(sessionId: string, workerId: string, principalId?: string): Promise<void>;
  get(sessionId: string): Promise<string | undefined>;
  owner(sessionId: string): Promise<string | undefined>;
  delete(sessionId: string): Promise<void>;
  list(): Promise<SessionSummary[]>;
}

interface Entry {
  workerId: string;
  principalId?: string;
  createdAt: number;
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
    const now = this.now();
    this.entries.set(sessionId, { workerId, principalId, createdAt: now, expiresAt: now + this.ttlMs });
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

  async list(): Promise<SessionSummary[]> {
    const now = this.now();
    const out: SessionSummary[] = [];
    for (const [id, e] of this.entries) {
      if (e.expiresAt <= now) {
        this.entries.delete(id);
        continue;
      }
      out.push({ id, workerId: e.workerId, principalId: e.principalId, createdAt: e.createdAt, expiresAt: e.expiresAt });
    }
    return out;
  }
}
