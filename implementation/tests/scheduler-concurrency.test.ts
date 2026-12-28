import { describe, expect, test } from "bun:test";
import { PermissionGuard } from "../src/permissions";
import { SingleWriterScheduler } from "../src/scheduler";

function makeGuard() {
  return new PermissionGuard({
    systemState: "READY",
    testSandboxScopeId: "test-sandbox-001",
  });
}

function req(id: string) {
  return {
    operationId: id,
    operationType: "CORE_READ",
    requiredLevel: "READ",
    scopeId: "core",
    payload: {},
  };
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("Scheduler concurrency: single active writer", () => {
  test("two simultaneous submissions never overlap and preserve FIFO order", async () => {
    let active = 0;
    let maxActive = 0;
    const order: string[] = [];
    const scheduler = new SingleWriterScheduler({
      guard: makeGuard(),
      execute: async (operation) => {
        active++;
        maxActive = Math.max(maxActive, active);
        order.push(operation.request.operationId);
        await Promise.resolve();
        await Promise.resolve();
        active--;
      },
    });

    const p1 = scheduler.submit(req("op-2a") as any, "idem-2a");
    const p2 = scheduler.submit(req("op-2b") as any, "idem-2b");
    const results = await Promise.all([p1, p2]);
    expect(results.every((r) => r.state === "COMPLETED")).toBe(true);
    expect(maxActive).toBe(1);
    expect(order).toEqual(["op-2a", "op-2b"]);
    expect(scheduler.status().state).toBe("IDLE");
  });

  test("ten simultaneous submissions execute one at a time in deterministic insertion order", async () => {
    let active = 0;
    let maxActive = 0;
    const order: string[] = [];
    const scheduler = new SingleWriterScheduler({
      guard: makeGuard(),
      execute: async (operation) => {
        active++;
        maxActive = Math.max(maxActive, active);
        order.push(operation.request.operationId);
        await new Promise((resolve) => setTimeout(resolve, 1));
        active--;
      },
    });

    const promises = [];
    for (let i = 1; i <= 10; i++) {
      promises.push(
        scheduler.submit(req(`op-10-${i}`) as any, `idem-10-${i}`),
      );
    }
    const results = await Promise.all(promises);
    expect(results.every((r) => r.state === "COMPLETED")).toBe(true);
    expect(maxActive).toBe(1);
    expect(order).toEqual(
      Array.from({ length: 10 }, (_, i) => `op-10-${i + 1}`),
    );
    expect(scheduler.status()).toMatchObject({
      state: "IDLE",
      activeJobId: null,
      queued: 0,
      completed: 10,
    });
  });

  test("a slow first operation blocks the next until it settles", async () => {
    const gate = deferred();
    let active = 0;
    let maxActive = 0;
    const started: string[] = [];
    const scheduler = new SingleWriterScheduler({
      guard: makeGuard(),
      execute: async (operation) => {
        active++;
        maxActive = Math.max(maxActive, active);
        started.push(operation.request.operationId);
        if (operation.request.operationId === "op-slow") await gate.promise;
        active--;
      },
    });

    const p1 = scheduler.submit(req("op-slow") as any, "idem-slow");
    const p2 = scheduler.submit(req("op-next") as any, "idem-next");
    await Promise.resolve();
    await Promise.resolve();
    expect(started).toEqual(["op-slow"]);
    expect(scheduler.status().activeJobId).toBe("JOB-000001");
    expect(scheduler.status().queued).toBe(1);
    gate.resolve();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.state).toBe("COMPLETED");
    expect(r2.state).toBe("COMPLETED");
    expect(maxActive).toBe(1);
    expect(started).toEqual(["op-slow", "op-next"]);
  });

  test("reentrant submit from a transition observer is queued, not executed concurrently", async () => {
    let active = 0;
    let maxActive = 0;
    const order: string[] = [];
    let scheduler!: SingleWriterScheduler;
    let injected = false;
    scheduler = new SingleWriterScheduler({
      guard: makeGuard(),
      execute: async (operation) => {
        active++;
        maxActive = Math.max(maxActive, active);
        order.push(operation.request.operationId);
        await Promise.resolve();
        active--;
      },
      onTransition: (event) => {
        if (event.to === "VALIDATING" && !injected && event.operationId === "op-re-1") {
          injected = true;
          void scheduler.submit(req("op-re-2") as any, "idem-re-2");
        }
      },
    });

    const r1 = await scheduler.submit(req("op-re-1") as any, "idem-re-1");
    // Wait for reentrant queued job to complete.
    for (let i = 0; i < 20; i++) {
      if (scheduler.status().state === "IDLE" && order.length === 2) break;
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    expect(r1.state).toBe("COMPLETED");
    expect(maxActive).toBe(1);
    expect(order).toEqual(["op-re-1", "op-re-2"]);
  });

  test("reentrant cancel from RUNNING transition prevents executor call", async () => {
    let calls = 0;
    let scheduler!: SingleWriterScheduler;
    scheduler = new SingleWriterScheduler({
      guard: makeGuard(),
      execute: async () => {
        calls++;
      },
      onTransition: (event) => {
        if (event.to === "RUNNING") {
          scheduler.cancel(event.idempotencyKey);
        }
      },
    });
    const result = await scheduler.submit(req("op-cancel-reentrant") as any, "idem-cr");
    expect(calls).toBe(0);
    expect(result.state).toBe("CANCELLED");
    expect(result.error!.code).toBe("JOB_CANCELLED");
  });
});
