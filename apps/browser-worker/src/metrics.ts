import { Registry, Gauge, Histogram, collectDefaultMetrics } from "prom-client";

export interface WorkerMetricsSources {
  poolAvailable: () => number;
  poolSize: () => number;
  activeSessions: () => number;
  relaunches: () => number;
  draining: () => boolean;
}

export interface WorkerStats {
  status: string;
  draining: boolean;
  poolAvailable: number;
  poolSize: number;
  activeSessions: number;
  relaunches: number;
}

export interface WorkerMetrics {
  registry: Registry;
  requestDuration: Histogram<string>;
  render(): Promise<string>;
  contentType: string;
  stats(): WorkerStats;
}

export function createWorkerMetrics(sources: WorkerMetricsSources): WorkerMetrics {
  const registry = new Registry();
  collectDefaultMetrics({ register: registry });

  new Gauge({
    name: "metro_pool_available",
    help: "Browser contexts currently available",
    registers: [registry],
    collect() { this.set(sources.poolAvailable()); },
  });
  new Gauge({
    name: "metro_pool_size",
    help: "Maximum browser contexts",
    registers: [registry],
    collect() { this.set(sources.poolSize()); },
  });
  new Gauge({
    name: "metro_active_sessions",
    help: "Active sessions on this worker",
    registers: [registry],
    collect() { this.set(sources.activeSessions()); },
  });
  new Gauge({
    name: "metro_browser_relaunches_total",
    help: "Number of times the browser was relaunched after a disconnect",
    registers: [registry],
    collect() { this.set(sources.relaunches()); },
  });
  new Gauge({
    name: "metro_draining",
    help: "1 when the worker is draining, else 0",
    registers: [registry],
    collect() { this.set(sources.draining() ? 1 : 0); },
  });

  const requestDuration = new Histogram({
    name: "metro_request_duration_seconds",
    help: "Request duration in seconds",
    labelNames: ["route", "status"],
    registers: [registry],
  });

  return {
    registry,
    requestDuration,
    contentType: registry.contentType,
    render: () => registry.metrics(),
    stats: () => ({
      status: sources.draining() ? "draining" : "ok",
      draining: sources.draining(),
      poolAvailable: sources.poolAvailable(),
      poolSize: sources.poolSize(),
      activeSessions: sources.activeSessions(),
      relaunches: sources.relaunches(),
    }),
  };
}
