import { describe, it, expect } from "vitest";
import { InMemoryQuotas } from "../src/quotas.js";

describe("InMemoryQuotas", () => {
  it("enforces the concurrent-session cap", async () => {
    const q = new InMemoryQuotas(() => 0);
    expect(await q.tryAcquireSession("p", 2)).toBe(true);
    expect(await q.tryAcquireSession("p", 2)).toBe(true);
    expect(await q.tryAcquireSession("p", 2)).toBe(false);
    await q.releaseSession("p");
    expect(await q.tryAcquireSession("p", 2)).toBe(true);
  });

  it("does not decrement below zero", async () => {
    const q = new InMemoryQuotas(() => 0);
    await q.releaseSession("p");
    expect(await q.tryAcquireSession("p", 1)).toBe(true);
  });

  it("enforces rps within a window and resets next second", async () => {
    let t = 0;
    const q = new InMemoryQuotas(() => t);
    expect(await q.tryConsumeRps("p", 2)).toBe(true);
    expect(await q.tryConsumeRps("p", 2)).toBe(true);
    expect(await q.tryConsumeRps("p", 2)).toBe(false);
    t = 1000;
    expect(await q.tryConsumeRps("p", 2)).toBe(true);
  });

  it("isolates counters per principal", async () => {
    const q = new InMemoryQuotas(() => 0);
    expect(await q.tryAcquireSession("a", 1)).toBe(true);
    expect(await q.tryAcquireSession("b", 1)).toBe(true);
  });
});
