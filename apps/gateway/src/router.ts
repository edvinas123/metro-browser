import { pickFrom, type WorkerInfo, type WorkerRegistry } from "@metro/shared";
import type { SessionMap } from "./session-map.js";

export class NoWorkerError extends Error {
  constructor(message = "no worker available") {
    super(message);
    this.name = "NoWorkerError";
  }
}

// No workers registered at all (nothing deployed / all down) → 503.
export class NoWorkersError extends NoWorkerError {
  constructor() {
    super("no workers registered");
    this.name = "NoWorkersError";
  }
}

// Workers exist but all are at capacity → 429 (retry later).
export class NoCapacityError extends NoWorkerError {
  constructor() {
    super("at capacity");
    this.name = "NoCapacityError";
  }
}

export class Router {
  constructor(
    private registry: WorkerRegistry,
    private sessions: SessionMap,
  ) {}

  async pickWorker(tenant?: string): Promise<WorkerInfo> {
    const workers = await this.registry.list();
    if (workers.length === 0) throw new NoWorkersError();
    const want = tenant || undefined;
    const matched = workers.filter((w) => (w.tenant || undefined) === want);
    if (matched.length === 0) throw new NoWorkersError();
    const worker = pickFrom(matched);
    if (!worker) throw new NoCapacityError();
    return worker;
  }

  async workerForSession(sessionId: string): Promise<WorkerInfo | undefined> {
    const workerId = await this.sessions.get(sessionId);
    if (!workerId) return undefined;
    return this.registry.get(workerId);
  }
}
