import { randomUUID } from "node:crypto";
import type { BrowserContext } from "playwright";
import type { Session } from "@metro/shared";
import type { BrowserPool } from "./browser-pool.js";

export interface SessionManagerOptions {
  sessionTtlMs: number;
  now?: () => number;
}

interface Entry {
  session: Session;
  context: BrowserContext;
}

export class SessionManager {
  private entries = new Map<string, Entry>();
  private readonly ttl: number;
  private readonly now: () => number;

  constructor(private pool: BrowserPool, opts: SessionManagerOptions) {
    this.ttl = opts.sessionTtlMs;
    this.now = opts.now ?? Date.now;
  }

  async create(): Promise<Session> {
    const context = await this.pool.acquire();
    const t = this.now();
    const session: Session = { id: randomUUID(), createdAt: t, lastUsedAt: t };
    this.entries.set(session.id, { session, context });
    return session;
  }

  get(id: string): BrowserContext | undefined {
    const entry = this.entries.get(id);
    if (!entry) return undefined;
    entry.session.lastUsedAt = this.now();
    return entry.context;
  }

  count(): number {
    return this.entries.size;
  }

  async destroy(id: string): Promise<void> {
    const entry = this.entries.get(id);
    if (!entry) return;
    this.entries.delete(id);
    await this.pool.release(entry.context);
  }

  async reapExpired(): Promise<void> {
    const cutoff = this.now() - this.ttl;
    const expired = [...this.entries.values()]
      .filter((e) => e.session.lastUsedAt <= cutoff)
      .map((e) => e.session.id);
    for (const id of expired) {
      await this.destroy(id);
    }
  }

  async closeAll(): Promise<void> {
    for (const id of [...this.entries.keys()]) {
      await this.destroy(id);
    }
  }
}
