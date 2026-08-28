import { Registry, Gauge, Counter, Histogram, collectDefaultMetrics } from "prom-client";

export interface GatewayMetricsSources {
  registeredWorkers: () => Promise<number>;
  jobsQueued?: () => Promise<number>;
}

export interface GatewayMetrics {
  registry: Registry;
  requests: Counter<string>;
  saturation: Counter<string>;
  requestDuration: Histogram<string>;
  contentType: string;
  render(): Promise<string>;
  stats(): Promise<{ status: string; registeredWorkers: number }>;
}

export function createGatewayMetrics(sources: GatewayMetricsSources): GatewayMetrics {
  const registry = new Registry();
  collectDefaultMetrics({ register: registry });

  new Gauge({
    name: "metro_registered_workers",
    help: "Workers currently registered",
    registers: [registry],
    async collect() { this.set(await sources.registeredWorkers()); },
  });

  new Gauge({
    name: "metro_jobs_queued",
    help: "Jobs currently waiting in the queue",
    registers: [registry],
    async collect() { this.set(sources.jobsQueued ? await sources.jobsQueued() : 0); },
  });

  const requests = new Counter({
    name: "metro_gateway_requests_total",
    help: "Total gateway requests",
    labelNames: ["route", "status"],
    registers: [registry],
  });
  const saturation = new Counter({
    name: "metro_gateway_saturation_total",
    help: "Requests rejected because all workers were at capacity",
    registers: [registry],
  });
  const requestDuration = new Histogram({
    name: "metro_request_duration_seconds",
    help: "Request duration in seconds",
    labelNames: ["route", "status"],
    registers: [registry],
  });

  return {
    registry,
    requests,
    saturation,
    requestDuration,
    contentType: registry.contentType,
    render: () => registry.metrics(),
    stats: async () => ({ status: "ok", registeredWorkers: await sources.registeredWorkers() }),
  };
}
