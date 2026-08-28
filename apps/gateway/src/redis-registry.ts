import {
  pickFrom,
  WORKER_KEY_PREFIX,
  workerKey,
  type WorkerInfo,
  type WorkerRegistry,
} from "@metro/shared";

// Minimal Redis surface needed for reads — satisfied by ioredis and ioredis-mock.
export interface RedisReader {
  keys(pattern: string): Promise<string[]>;
  hgetall(key: string): Promise<Record<string, string>>;
}

export class RedisWorkerRegistry implements WorkerRegistry {
  constructor(private redis: RedisReader) {}

  private toInfo(id: string, h: Record<string, string>): WorkerInfo | undefined {
    if (!h.address) return undefined;
    return {
      id,
      address: h.address,
      poolAvailable: Number(h.poolAvailable ?? 0),
      poolSize: Number(h.poolSize ?? 0),
      tenant: h.tenant || undefined,
    };
  }

  async list(): Promise<WorkerInfo[]> {
    const keys = await this.redis.keys(`${WORKER_KEY_PREFIX}*`);
    const out: WorkerInfo[] = [];
    for (const key of keys) {
      const info = this.toInfo(key.slice(WORKER_KEY_PREFIX.length), await this.redis.hgetall(key));
      if (info) out.push(info);
    }
    return out;
  }

  async get(id: string): Promise<WorkerInfo | undefined> {
    return this.toInfo(id, await this.redis.hgetall(workerKey(id)));
  }

  async pick(): Promise<WorkerInfo | undefined> {
    return pickFrom(await this.list());
  }
}
