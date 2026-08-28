export interface WorkerInfo {
  id: string;
  address: string; // origin, e.g. "http://127.0.0.1:4000"
  poolAvailable: number;
  poolSize: number;
  tenant?: string;
}

export interface WorkerRegistry {
  list(): Promise<WorkerInfo[]>;
  get(id: string): Promise<WorkerInfo | undefined>;
  pick(): Promise<WorkerInfo | undefined>;
}

// Healthy = has capacity. Choose the most-available worker (least loaded).
export function pickFrom(workers: WorkerInfo[]): WorkerInfo | undefined {
  const healthy = workers.filter((w) => w.poolAvailable > 0);
  if (healthy.length === 0) return undefined;
  return healthy.reduce((best, w) => (w.poolAvailable > best.poolAvailable ? w : best));
}

export const WORKER_KEY_PREFIX = "worker:";
export const workerKey = (id: string): string => `${WORKER_KEY_PREFIX}${id}`;
