import { workerKey } from "@metro/shared";

// Minimal Redis surface the registrar needs — satisfied by ioredis and ioredis-mock.
export interface RedisLike {
  hset(key: string, obj: Record<string, string>): Promise<number>;
  expire(key: string, seconds: number): Promise<number>;
  del(key: string): Promise<number>;
}

export interface RegistrarDeps {
  redis: RedisLike;
  workerId: string;
  address: string;
  snapshot: () => { poolAvailable: number; poolSize: number };
  ttlSec: number;
  tenant?: string;
}

export class Registrar {
  private timer: NodeJS.Timeout | undefined;

  constructor(private deps: RegistrarDeps) {}

  async beat(): Promise<void> {
    const { poolAvailable, poolSize } = this.deps.snapshot();
    const key = workerKey(this.deps.workerId);
    await this.deps.redis.hset(key, {
      address: this.deps.address,
      poolAvailable: String(poolAvailable),
      poolSize: String(poolSize),
      ts: String(Date.now()),
      tenant: this.deps.tenant ?? "",
    });
    await this.deps.redis.expire(key, this.deps.ttlSec);
  }

  start(intervalMs: number): void {
    this.timer = setInterval(() => {
      this.beat().catch((err) => {
        // eslint-disable-next-line no-console
        console.error("registrar heartbeat failed", err);
      });
    }, intervalMs);
    this.timer.unref();
  }

  async deregister(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    await this.deps.redis.del(workerKey(this.deps.workerId));
  }
}
