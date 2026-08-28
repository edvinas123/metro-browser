import { pickFrom, type WorkerInfo, type WorkerRegistry } from "@metro/shared";

// The worker id in static mode is its address (stable and unique per config entry).
export class StaticWorkerRegistry implements WorkerRegistry {
  private readonly addresses: string[];
  private readonly timeoutMs: number;

  constructor(addresses: string[], timeoutMs = 2000) {
    this.addresses = addresses;
    this.timeoutMs = timeoutMs;
  }

  private async probe(address: string): Promise<WorkerInfo | undefined> {
    try {
      const res = await fetch(`${address}/healthz`, {
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!res.ok) return undefined;
      const h = (await res.json()) as { poolAvailable?: number; poolSize?: number; tenant?: string };
      return {
        id: address,
        address,
        poolAvailable: Number(h.poolAvailable ?? 0),
        poolSize: Number(h.poolSize ?? 0),
        tenant: h.tenant || undefined,
      };
    } catch {
      return undefined;
    }
  }

  async list(): Promise<WorkerInfo[]> {
    const results = await Promise.all(this.addresses.map((a) => this.probe(a)));
    return results.filter((w): w is WorkerInfo => w !== undefined);
  }

  async get(id: string): Promise<WorkerInfo | undefined> {
    return (await this.list()).find((w) => w.id === id);
  }

  async pick(): Promise<WorkerInfo | undefined> {
    return pickFrom(await this.list());
  }
}
