import { describe, it, expect } from "vitest";
import { createGatewayMetrics } from "../src/metrics.js";

describe("createGatewayMetrics", () => {
  it("renders request, saturation, and registered-worker metrics", async () => {
    const m = createGatewayMetrics({ registeredWorkers: async () => 2 });
    m.requests.labels("/sessions", "201").inc();
    m.saturation.inc();
    const text = await m.render();
    expect(text).toContain("metro_gateway_requests_total");
    expect(text).toContain("metro_gateway_saturation_total 1");
    expect(text).toContain("metro_registered_workers 2");
  });

  it("reports stats JSON", async () => {
    const m = createGatewayMetrics({ registeredWorkers: async () => 3 });
    expect(await m.stats()).toEqual({ status: "ok", registeredWorkers: 3 });
  });

  it("renders a jobs-queued gauge when a source is provided", async () => {
    const m = createGatewayMetrics({ registeredWorkers: async () => 0, jobsQueued: async () => 5 });
    const text = await m.render();
    expect(text).toContain("metro_jobs_queued 5");
  });
});
