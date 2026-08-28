import { describe, it, expect } from "vitest";
import { pickFrom, workerKey, WORKER_KEY_PREFIX, type WorkerInfo } from "../src/index.js";

const w = (id: string, poolAvailable: number, poolSize = 4): WorkerInfo => ({
  id,
  address: `http://127.0.0.1:40${id}`,
  poolAvailable,
  poolSize,
});

describe("pickFrom", () => {
  it("returns undefined when no worker has capacity", () => {
    expect(pickFrom([w("1", 0), w("2", 0)])).toBeUndefined();
  });

  it("returns the worker with the most available capacity", () => {
    const chosen = pickFrom([w("1", 1), w("2", 3), w("3", 2)]);
    expect(chosen?.id).toBe("2");
  });

  it("ignores workers at zero capacity", () => {
    const chosen = pickFrom([w("1", 0), w("2", 1)]);
    expect(chosen?.id).toBe("2");
  });
});

describe("key helpers", () => {
  it("builds and matches worker keys", () => {
    expect(workerKey("abc")).toBe("worker:abc");
    expect(workerKey("abc").startsWith(WORKER_KEY_PREFIX)).toBe(true);
  });
});
