import { describe, it, expect } from "vitest";
import { createWorkerMetrics } from "../src/metrics.js";

function sources(over: Partial<Record<string, unknown>> = {}) {
  return {
    poolAvailable: () => 3,
    poolSize: () => 4,
    activeSessions: () => 1,
    relaunches: () => 2,
    draining: () => false,
    ...over,
  } as Parameters<typeof createWorkerMetrics>[0];
}

describe("createWorkerMetrics", () => {
  it("renders Prometheus text with the worker metric names and live values", async () => {
    const m = createWorkerMetrics(sources());
    const text = await m.render();
    expect(text).toContain("metro_pool_available 3");
    expect(text).toContain("metro_pool_size 4");
    expect(text).toContain("metro_active_sessions 1");
    expect(text).toContain("metro_browser_relaunches_total 2");
    expect(text).toContain("metro_draining 0");
  });

  it("reports stats as JSON", () => {
    const m = createWorkerMetrics(sources({ draining: () => true }));
    expect(m.stats()).toEqual({
      status: "draining",
      draining: true,
      poolAvailable: 3,
      poolSize: 4,
      activeSessions: 1,
      relaunches: 2,
    });
  });
});
