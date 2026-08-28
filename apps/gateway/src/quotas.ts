export interface Quotas {
  tryAcquireSession(principalId: string, maxConcurrent: number): Promise<boolean>;
  releaseSession(principalId: string): Promise<void>;
  tryConsumeRps(principalId: string, rps: number): Promise<boolean>;
}

interface RpsWindow {
  windowSec: number;
  count: number;
}

export class InMemoryQuotas implements Quotas {
  private concurrent = new Map<string, number>();
  private windows = new Map<string, RpsWindow>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  async tryAcquireSession(principalId: string, maxConcurrent: number): Promise<boolean> {
    const current = this.concurrent.get(principalId) ?? 0;
    if (current >= maxConcurrent) return false;
    this.concurrent.set(principalId, current + 1);
    return true;
  }

  async releaseSession(principalId: string): Promise<void> {
    const current = this.concurrent.get(principalId) ?? 0;
    this.concurrent.set(principalId, Math.max(0, current - 1));
  }

  async tryConsumeRps(principalId: string, rps: number): Promise<boolean> {
    const windowSec = Math.floor(this.now() / 1000);
    const w = this.windows.get(principalId);
    if (!w || w.windowSec !== windowSec) {
      this.windows.set(principalId, { windowSec, count: 1 });
      return true;
    }
    if (w.count >= rps) return false;
    w.count += 1;
    return true;
  }
}
