import { describe, expect, test } from "bun:test";
import { PermissionGuard } from "../src/permissions";
import { SingleWriterScheduler } from "../src/scheduler";

const SANDBOX_SCOPE = "test-sandbox-001";

function makeGuard() {
  return new PermissionGuard({
    systemState: "READY",
    testSandboxScopeId: SANDBOX_SCOPE,
  });
}

function readRequest(id = "op-read-1", overrides: Record<string, unknown> = {}) {
  return {
    operationId: id,
    operationType: "CORE_READ",
    requiredLevel: "READ",
    scopeId: "core",
    payload: {},
    ...overrides,
  };
}

function sandboxRequest(id = "op-sbx-1") {
  return {
    operationId: id,
    operationType: "SANDBOX_WRITE_TEST",
    requiredLevel: "SANDBOX_WRITE",
    scopeId: SANDBOX_SCOPE,
    payload: { target: "fixture.txt" },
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

describe("Scheduler: explicit state transitions and ordering", () => {
  test("authorized operation transitions QUEUED→VALIDATING→AUTHORIZED→RUNNING→COMPLETED", async () => {
    const transitions: string[] = [];
    const executionStates: string[] = [];
    let executorCalls = 0;
    const guard = makeGuard();
    const scheduler = new SingleWriterScheduler({
      guard,
      execute: async (operation) => {
        executorCalls++;
        expect(Object.isFrozen(operation)).toBe(true);
        expect(Object.isFrozen(operation.request)).toBe(true);
        expect(operation.signal.aborted).toBe(false);
        executionStates.push(transitions[transitions.length - 1]!);
      },
      onTransition: (event) => {
        transitions.push(event.to);
      },
    });

    const result = await scheduler.submit(readRequest() as any, "idem-read-1");
    expect(executorCalls).toBe(1);
    expect(result.success).toBe(true);
    expect(result.state).toBe("COMPLETED");
    expect(result.error).toBeNull();
    expect(result.operationId).toBe("op-read-1");
    expect(result.idempotencyKey).toBe("idem-read-1");
    expect(result.jobId).toBe("JOB-000001");
    expect(Object.isFrozen(result)).toBe(true);
    expect(executionStates).toEqual(["RUNNING"]);
    expect(transitions).toEqual([
      "QUEUED",
      "VALIDATING",
      "AUTHORIZED",
      "RUNNING",
      "COMPLETED",
    ]);

    const job = scheduler.getJob("idem-read-1");
    expect(job).not.toBeNull();
    expect(job!.state).toBe("COMPLETED");
    expect(job!.transitions.map((t) => t.to)).toEqual(transitions);
    expect(job!.transitions.map((t) => t.from)).toEqual([
      null,
      "QUEUED",
      "VALIDATING",
      "AUTHORIZED",
      "RUNNING",
    ]);
    expect(Object.isFrozen(job)).toBe(true);
    expect(Object.isFrozen(job!.request)).toBe(true);
    expect(scheduler.listJobs().length).toBe(1);
    expect(scheduler.status().state).toBe("IDLE");
  });

  test("PermissionGuard denial rejects job and never executes it", async () => {
    let calls = 0;
    const transitions: string[] = [];
    const scheduler = new SingleWriterScheduler({
      guard: makeGuard(),
      execute: async () => {
        calls++;
      },
      onTransition: (event) => transitions.push(event.to),
    });

    const result = await scheduler.submit(
      {
        operationId: "op-proj-1",
        operationType: "PROJECT_WRITE_OPERATION",
        requiredLevel: "PROJECT_WRITE",
        scopeId: "project",
        payload: {},
      } as any,
      "idem-proj-1",
    );
    expect(calls).toBe(0);
    expect(result.state).toBe("REJECTED");
    expect(result.success).toBe(false);
    expect(result.error!.code).toBe("LEVEL_DISABLED_IN_PLUGIN_FIRST");
    expect(transitions).toEqual(["QUEUED", "VALIDATING", "REJECTED"]);
    expect(transitions).not.toContain("AUTHORIZED");
    expect(transitions).not.toContain("RUNNING");
    expect(scheduler.getJob("idem-proj-1")!.state).toBe("REJECTED");
  });

  test("invalid request is rejected before enqueue and never executed", async () => {
    let calls = 0;
    const scheduler = new SingleWriterScheduler({
      guard: makeGuard(),
      execute: async () => {
        calls++;
      },
    });
    const result = await scheduler.submit(
      { operationId: "op-bad", scopeId: "core", payload: { secret: "canary" } } as any,
      "idem-bad-1",
    );
    expect(calls).toBe(0);
    expect(result.state).toBe("REJECTED");
    expect(result.success).toBe(false);
    expect(result.jobId).toBeNull();
    expect(result.error).not.toBeNull();
    expect(JSON.stringify(result)).not.toContain("canary");
    expect(scheduler.getJob("idem-bad-1")).toBeNull();
    expect(scheduler.listJobs().length).toBe(0);
  });

  test("unknown operation is rejected", async () => {
    let calls = 0;
    const scheduler = new SingleWriterScheduler({
      guard: makeGuard(),
      execute: async () => {
        calls++;
      },
    });
    const result = await scheduler.submit(
      readRequest("op-unknown", { operationType: "MAGIC" }) as any,
      "idem-unknown-1",
    );
    expect(calls).toBe(0);
    expect(result.state).toBe("REJECTED");
    expect(result.error!.code).toBe("UNKNOWN_OPERATION");
  });

  test("sandbox write outside configured test scope is rejected by guard", async () => {
    let calls = 0;
    const scheduler = new SingleWriterScheduler({
      guard: makeGuard(),
      execute: async () => {
        calls++;
      },
    });
    const result = await scheduler.submit(
      sandboxRequest("op-sbx-other").operationType === "SANDBOX_WRITE_TEST"
        ? { ...sandboxRequest("op-sbx-other"), scopeId: "other-scope" }
        : readRequest(),
      "idem-sbx-other",
    );
    expect(calls).toBe(0);
    expect(result.state).toBe("REJECTED");
    expect(result.error!.code).toBe("SCOPE_DENIED");
  });

  test("sandbox write inside configured test scope executes", async () => {
    let calls = 0;
    const scheduler = new SingleWriterScheduler({
      guard: makeGuard(),
      execute: async () => {
        calls++;
      },
    });
    const result = await scheduler.submit(sandboxRequest() as any, "idem-sbx-ok");
    expect(calls).toBe(1);
    expect(result.state).toBe("COMPLETED");
  });
});

describe("Scheduler: idempotency, duplicate ids and queue limits", () => {
  test("same idempotency key in flight executes once and shares result", async () => {
    const gate = deferred();
    let calls = 0;
    const scheduler = new SingleWriterScheduler({
      guard: makeGuard(),
      execute: async () => {
        calls++;
        await gate.promise;
      },
    });
    const p1 = scheduler.submit(sandboxRequest("op-idem-1") as any, "idem-same");
    const p2 = scheduler.submit(sandboxRequest("op-idem-1") as any, "idem-same");
    expect(p2).toBe(p1);
    await Promise.resolve();
    expect(calls).toBe(1);
    expect(scheduler.status().activeJobId).toBe("JOB-000001");
    gate.resolve();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toEqual(r2);
    expect(r1.state).toBe("COMPLETED");
    expect(calls).toBe(1);
    expect(scheduler.listJobs().length).toBe(1);
  });

  test("repeat after completion returns prior result without re-execution", async () => {
    let calls = 0;
    const scheduler = new SingleWriterScheduler({
      guard: makeGuard(),
      execute: async () => {
        calls++;
      },
    });
    const r1 = await scheduler.submit(readRequest("op-repeat") as any, "idem-repeat");
    const p2 = scheduler.submit(readRequest("op-repeat") as any, "idem-repeat");
    const r2 = await p2;
    expect(r1).toEqual(r2);
    expect(calls).toBe(1);
    expect(r2.state).toBe("COMPLETED");
  });

  test("same key with different request returns IDEMPOTENCY_CONFLICT", async () => {
    let calls = 0;
    const scheduler = new SingleWriterScheduler({
      guard: makeGuard(),
      execute: async () => {
        calls++;
      },
    });
    await scheduler.submit(readRequest("op-a") as any, "idem-conflict");
    const conflict = await scheduler.submit(
      readRequest("op-b") as any,
      "idem-conflict",
    );
    expect(calls).toBe(1);
    expect(conflict.state).toBe("REJECTED");
    expect(conflict.success).toBe(false);
    expect(conflict.error!.code).toBe("IDEMPOTENCY_CONFLICT");
    expect(scheduler.listJobs().length).toBe(1);
  });

  test("same key with different payload conflicts even if operationId matches", async () => {
    let calls = 0;
    const scheduler = new SingleWriterScheduler({
      guard: makeGuard(),
      execute: async () => {
        calls++;
      },
    });
    await scheduler.submit(readRequest("op-payload", { payload: { a: 1 } }) as any, "idem-payload");
    const conflict = await scheduler.submit(
      readRequest("op-payload", { payload: { a: 2 } }) as any,
      "idem-payload",
    );
    expect(calls).toBe(1);
    expect(conflict.error!.code).toBe("IDEMPOTENCY_CONFLICT");
  });

  test("duplicate operationId with a different key is rejected", async () => {
    let calls = 0;
    const scheduler = new SingleWriterScheduler({
      guard: makeGuard(),
      execute: async () => {
        calls++;
      },
    });
    await scheduler.submit(readRequest("op-dup") as any, "idem-dup-a");
    const dup = await scheduler.submit(readRequest("op-dup") as any, "idem-dup-b");
    expect(calls).toBe(1);
    expect(dup.state).toBe("REJECTED");
    expect(dup.error!.code).toBe("DUPLICATE_OPERATION_ID");
  });

  test("invalid idempotency key is rejected", async () => {
    let calls = 0;
    const scheduler = new SingleWriterScheduler({
      guard: makeGuard(),
      execute: async () => {
        calls++;
      },
    });
    for (const bad of ["", "../bad", "has space", "x".repeat(81)]) {
      const result = await scheduler.submit(readRequest() as any, bad);
      expect(result.state).toBe("REJECTED");
      expect(result.error!.code).toBe("INVALID_IDENTIFIER");
    }
    expect(calls).toBe(0);
  });

  test("queue backpressure rejects new work when pending limit is reached", async () => {
    const gate = deferred();
    const executed: string[] = [];
    const scheduler = new SingleWriterScheduler({
      guard: makeGuard(),
      execute: async (op) => {
        executed.push(op.request.operationId);
        await gate.promise;
      },
      maxQueueLength: 2,
    });
    const p1 = scheduler.submit(readRequest("op-q-1") as any, "idem-q-1");
    await Promise.resolve();
    const p2 = scheduler.submit(readRequest("op-q-2") as any, "idem-q-2");
    const p3 = scheduler.submit(readRequest("op-q-3") as any, "idem-q-3");
    expect(await p3).toMatchObject({
      state: "REJECTED",
      error: { code: "QUEUE_FULL" },
    });
    gate.resolve();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.state).toBe("COMPLETED");
    expect(r2.state).toBe("COMPLETED");
    expect(executed).toEqual(["op-q-1", "op-q-2"]);
  });
});
