import { describe, it, expect, vi } from "vitest";
import { logLine } from "../src/index.js";

describe("logLine", () => {
  it("emits a single JSON line with the given fields", () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      logLine({ t: "req", app: "gateway", traceId: "abc", status: 200 });
      expect(spy).toHaveBeenCalledTimes(1);
      const parsed = JSON.parse(spy.mock.calls[0][0] as string);
      expect(parsed).toEqual({ t: "req", app: "gateway", traceId: "abc", status: 200 });
    } finally {
      spy.mockRestore();
    }
  });
});
