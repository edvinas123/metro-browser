import { describe, it, expect } from "vitest";
import type { WorkerInfo, WorkerRegistry } from "@metro/shared";
import { Router, NoWorkerError, NoWorkersError, NoCapacityError } from "../src/router.js";
import { InMemorySessionMap } from "../src/session-map.js";

function fakeRegistry(workers: WorkerInfo[]): WorkerRegistry {
  return {
    list: async () => workers,
    get: async (id) => workers.find((w) => w.id === id),
    pick: async () => (workers.find((w) => w.poolAvailable > 0)),
  };
}

const W = (id: string, poolAvailable = 4): WorkerInfo => ({
  id, address: `http://${id}`, poolAvailable, poolSize: 4,
});

describe("Router", () => {
  it("pickWorker returns a healthy worker", async () => {
    const r = new Router(fakeRegistry([W("w1")]), new InMemorySessionMap(1000));
    expect((await r.pickWorker()).id).toBe("w1");
  });

  it("pickWorker throws NoWorkerError when none available", async () => {
    const r = new Router(fakeRegistry([W("w1", 0)]), new InMemorySessionMap(1000));
    await expect(r.pickWorker()).rejects.toBeInstanceOf(NoWorkerError);
  });

  it("workerForSession resolves the pinned worker", async () => {
    const map = new InMemorySessionMap(1000);
    await map.set("s1", "w2");
    const r = new Router(fakeRegistry([W("w1"), W("w2")]), map);
    expect((await r.workerForSession("s1"))?.id).toBe("w2");
  });

  it("workerForSession returns undefined for an unknown session", async () => {
    const r = new Router(fakeRegistry([W("w1")]), new InMemorySessionMap(1000));
    expect(await r.workerForSession("nope")).toBeUndefined();
  });
});

describe("Router capacity errors", () => {
  it("throws NoWorkersError when the registry is empty", async () => {
    const r = new Router(fakeRegistry([]), new InMemorySessionMap(1000));
    await expect(r.pickWorker()).rejects.toBeInstanceOf(NoWorkersError);
  });

  it("throws NoCapacityError when all workers are full", async () => {
    const r = new Router(fakeRegistry([W("w1", 0), W("w2", 0)]), new InMemorySessionMap(1000));
    await expect(r.pickWorker()).rejects.toBeInstanceOf(NoCapacityError);
  });

  it("capacity errors are also NoWorkerError (backward compatible)", async () => {
    const r = new Router(fakeRegistry([]), new InMemorySessionMap(1000));
    await expect(r.pickWorker()).rejects.toBeInstanceOf(NoWorkerError);
  });
});

describe("Router tenant filtering", () => {
  const T = (id: string, tenant: string | undefined, poolAvailable = 4): import("@metro/shared").WorkerInfo => ({
    id, address: `http://${id}`, poolAvailable, poolSize: 4, tenant,
  });

  it("routes a tenant request only to that tenant's workers", async () => {
    const reg = fakeRegistry([T("shared", undefined), T("acme", "acme")]);
    const r = new Router(reg, new InMemorySessionMap(1000));
    expect((await r.pickWorker("acme")).id).toBe("acme");
  });

  it("routes a shared request only to unlabelled workers", async () => {
    const reg = fakeRegistry([T("shared", undefined), T("acme", "acme")]);
    const r = new Router(reg, new InMemorySessionMap(1000));
    expect((await r.pickWorker()).id).toBe("shared");
  });

  it("throws NoWorkersError when the tenant has no workers", async () => {
    const reg = fakeRegistry([T("shared", undefined)]);
    const r = new Router(reg, new InMemorySessionMap(1000));
    await expect(r.pickWorker("acme")).rejects.toBeInstanceOf(NoWorkersError);
  });

  it("throws NoCapacityError when the tenant's workers are all full", async () => {
    const reg = fakeRegistry([T("acme", "acme", 0)]);
    const r = new Router(reg, new InMemorySessionMap(1000));
    await expect(r.pickWorker("acme")).rejects.toBeInstanceOf(NoCapacityError);
  });
});
