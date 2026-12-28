import { describe, expect, test } from "bun:test";
import { PermissionGuard } from "../src/permissions";
import {
  SingleWriterScheduler,
  isAllowedSchedulerTransition,
} from "../src/scheduler";

const SANDBOX_SCOPE = "test-sandbox-001";

function makeGuard(state: any = "READY") {
  return new PermissionGuard({
    systemState: state,
    testSandboxScopeId: SANDBOX_SCOPE,
  });
}

function readRequest(id: string, overrides: Record<string, unknown> = {}) {
  return {
    operationId: id,
    operationType: "CORE_READ",
    requiredLevel: "READ",
    scopeId: "core",
    payload: {},
    ...overrides,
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

async function waitFor(predicate: () => boolean, maxTicks = 200): Promise<void> {
  for (let i = 0; i < maxTicks; i++) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error("waitFor timed out");
}

describe("Scheduler failure injection: operation errors and guard denial", () => {
  test("error inside active operation fails job safely and next job still runs", async () => {
    const secret = "FAILURE-SECRET-CANARY";
    let active = 0;
    let maxActive = 0;
    const started: string[] = [];
    const scheduler = new SingleWriterScheduler({
      guard: makeGuard(),
      execute: async (operation) => {
        active++;
        maxActive = Math.max(maxActive, active);
        started.push(operation.request.operationId);
        await Promise.resolve();
        active--;
        if (operation.request.operationId === "op-fail") {
          throw new Error(`exploded with ${secret}`);
        }
      },
    });

    const p1 = scheduler.submit(readRequest("op-fail") as any, "idem-fail");
    const p2 = scheduler.submit(readRequest("op-ok") as any, "idem-ok");
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.state).toBe("FAILED");
    expect(r1.success).toBe(false);
    expect(r1.error!.code).toBe("OPERATION_FAILED");
    expect(JSON.stringify(r1)).not.toContain(secret);
    expect(JSON.stringify(scheduler.getJob("idem-fail"))).not.toContain(secret);
    expect(r2.state).toBe("COMPLETED");
    expect(started).toEqual(["op-fail", "op-ok"]);
    expect(maxActive).toBe(1);
    expect(scheduler.status().state).toBe("IDLE");
  });

  test("synchronous throw inside executor is handled and releases writer", async () => {
    let calls = 0;
    const scheduler = new SingleWriterScheduler({
      guard: makeGuard(),
      execute: (operation) => {
        calls++;
        if (operation.request.operationId === "op-sync-throw") {
          throw new Error("sync boom");
        }
      },
    });
    const r1 = await scheduler.submit(
      readRequest("op-sync-throw") as any,
      "idem-sync-throw",
    );
    const r2 = await scheduler.submit(
      readRequest("op-after-sync") as any,
      "idem-after-sync",
    );
    expect(r1.state).toBe("FAILED");
    expect(r1.error!.code).toBe("OPERATION_FAILED");
    expect(r2.state).toBe("COMPLETED");
    expect(calls).toBe(2);
  });

  test("PermissionGuard denial from frozen state rejects without execution", async () => {
    let calls = 0;
    const scheduler = new SingleWriterScheduler({
      guard: makeGuard("FROZEN"),
      execute: async () => {
        calls++;
      },
    });
    const result = await scheduler.submit(
      readRequest("op-frozen") as any,
      "idem-frozen",
    );
    expect(calls).toBe(0);
    expect(result.state).toBe("REJECTED");
    expect(result.error!.code).toBe("SYSTEM_NOT_READY");
    expect(scheduler.getJob("idem-frozen")!.state).toBe("REJECTED");
  });

  test("validation failure cannot execute and errors are safe", async () => {
    let calls = 0;
    const scheduler = new SingleWriterScheduler({
      guard: makeGuard(),
      execute: async () => {
        calls++;
      },
    });
    const secret = "VALIDATION-SECRET-CANARY";
    const result = await scheduler.submit(
      readRequest("op-invalid", {
        approved: true,
        payload: { nested: { secret, bad: "x".repeat(9000) } },
      }) as any,
      "idem-invalid",
    );
    expect(calls).toBe(0);
    expect(result.state).toBe("REJECTED");
    expect(result.error!.code).toBe("UNKNOWN_FIELD");
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(scheduler.listJobs().length).toBe(0);
  });
});

describe("Scheduler failure injection: cancellation", () => {
  test("cancelling a queued job prevents execution and keeps active job running", async () => {
    const gate = deferred();
    const started: string[] = [];
    let callsSecond = 0;
    const scheduler = new SingleWriterScheduler({
      guard: makeGuard(),
      execute: async (operation) => {
        started.push(operation.request.operationId);
        if (operation.request.operationId === "op-c-1") {
          await gate.promise;
        } else if (operation.request.operationId === "op-c-2") {
          callsSecond++;
        }
      },
    });

    const p1 = scheduler.submit(readRequest("op-c-1") as any, "idem-c-1");
    await waitFor(() => scheduler.status().activeJobId === "JOB-000001");
    const p2 = scheduler.submit(readRequest("op-c-2") as any, "idem-c-2");
    const p3 = scheduler.submit(readRequest("op-c-3") as any, "idem-c-3");
    expect(scheduler.status().queued).toBe(2);
    expect(scheduler.cancel("idem-c-2")).toBe(true);
    expect(scheduler.cancel("idem-c-2")).toBe(false);
    const r2 = await p2;
    expect(r2.state).toBe("CANCELLED");
    expect(r2.error!.code).toBe("JOB_CANCELLED");
    expect(scheduler.getJob("idem-c-2")!.state).toBe("CANCELLED");
    gate.resolve();
    const [r1, r3] = await Promise.all([p1, p3]);
    expect(r1.state).toBe("COMPLETED");
    expect(r3.state).toBe("COMPLETED");
    expect(callsSecond).toBe(0);
    expect(started).toEqual(["op-c-1", "op-c-3"]);
  });

  test("cancelling an active cooperative job aborts it and serializes next job after settlement", async () => {
    const started: string[] = [];
    let active = 0;
    let maxActive = 0;
    let sawAbort = false;
    const scheduler = new SingleWriterScheduler({
      guard: makeGuard(),
      execute: async (operation) => {
        active++;
        maxActive = Math.max(maxActive, active);
        started.push(operation.request.operationId);
        if (operation.request.operationId === "op-abort-1") {
          await new Promise<void>((_, reject) => {
            operation.signal.addEventListener(
              "abort",
              () => {
                sawAbort = true;
                active--;
                reject(new Error("aborted"));
              },
              { once: true },
            );
          });
          return;
        }
        await Promise.resolve();
        active--;
      },
    });

    const p1 = scheduler.submit(readRequest("op-abort-1") as any, "idem-abort-1");
    await waitFor(() => scheduler.status().activeJobId === "JOB-000001");
    const p2 = scheduler.submit(readRequest("op-abort-2") as any, "idem-abort-2");
    expect(scheduler.cancel("idem-abort-1")).toBe(true);
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(sawAbort).toBe(true);
    expect(r1.state).toBe("CANCELLED");
    expect(r1.error!.code).toBe("JOB_CANCELLED");
    expect(r2.state).toBe("COMPLETED");
    expect(maxActive).toBe(1);
    expect(started).toEqual(["op-abort-1", "op-abort-2"]);
    expect(scheduler.status().state).toBe("IDLE");
  });

  test("active job that ignores abort is still reported CANCELLED after it settles", async () => {
    const gate = deferred();
    let calls = 0;
    const scheduler = new SingleWriterScheduler({
      guard: makeGuard(),
      execute: async () => {
        calls++;
        await gate.promise;
      },
    });
    const p = scheduler.submit(readRequest("op-ignore") as any, "idem-ignore");
    await waitFor(() => scheduler.status().activeJobId === "JOB-000001");
    expect(scheduler.cancel("idem-ignore")).toBe(true);
    // State stays RUNNING until executor actually settles (no false CANCELLED).
    expect(scheduler.getJob("idem-ignore")!.state).toBe("RUNNING");
    gate.resolve();
    const result = await p;
    expect(result.state).toBe("CANCELLED");
    expect(result.error!.code).toBe("JOB_CANCELLED");
    expect(calls).toBe(1);
  });

  test("restore is refused while scheduler is busy", async () => {
    const gate = deferred();
    const scheduler = new SingleWriterScheduler({
      guard: makeGuard(),
      execute: async () => {
        await gate.promise;
      },
    });
    const p = scheduler.submit(readRequest("op-busy") as any, "idem-busy");
    await waitFor(() => scheduler.status().activeJobId === "JOB-000001");
    const outcome = scheduler.restore(
      scheduler.snapshot() as any,
    );
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.error.code).toBe("RESTORE_NOT_ALLOWED");
    gate.resolve();
    expect((await p).state).toBe("COMPLETED");
  });
});

describe("Scheduler failure injection: hung jobs, transitions and queue corruption", () => {
  test("hung active job times out, halts scheduler, never overlaps and rejects new work", async () => {
    let calls = 0;
    const scheduler = new SingleWriterScheduler({
      guard: makeGuard(),
      execute: async () => {
        calls++;
        await new Promise(() => undefined);
      },
      jobTimeoutMs: 25,
    });

    const p1 = scheduler.submit(readRequest("op-hung") as any, "idem-hung");
    await waitFor(() => scheduler.status().activeJobId === "JOB-000001");
    const p2 = scheduler.submit(readRequest("op-behind-hung") as any, "idem-behind");
    await Promise.resolve();
    const r1 = await p1;
    expect(r1.state).toBe("FAILED");
    expect(r1.error!.code).toBe("JOB_TIMEOUT");
    expect(scheduler.status().state).toBe("HALTED");
    expect(calls).toBe(1);
    expect(scheduler.getJob("idem-behind")!.state).toBe("QUEUED");

    const rejected = await scheduler.submit(
      readRequest("op-after-hung") as any,
      "idem-after-hung",
    );
    expect(rejected.state).toBe("REJECTED");
    expect(rejected.error!.code).toBe("SCHEDULER_HALTED");
    expect(calls).toBe(1);

    expect(scheduler.cancel("idem-behind")).toBe(true);
    const r2 = await p2;
    expect(r2.state).toBe("CANCELLED");
    expect(calls).toBe(1);
  });

  test("transition observer exception is contained and cannot corrupt scheduler", async () => {
    let active = 0;
    let maxActive = 0;
    const order: string[] = [];
    const secret = "OBSERVER-SECRET-CANARY";
    const scheduler = new SingleWriterScheduler({
      guard: makeGuard(),
      execute: async (operation) => {
        active++;
        maxActive = Math.max(maxActive, active);
        order.push(operation.request.operationId);
        await Promise.resolve();
        active--;
      },
      onTransition: (event) => {
        if (event.to === "VALIDATING") {
          throw new Error(`observer failed ${secret}`);
        }
      },
    });
    const [r1, r2] = await Promise.all([
      scheduler.submit(readRequest("op-obs-1") as any, "idem-obs-1"),
      scheduler.submit(readRequest("op-obs-2") as any, "idem-obs-2"),
    ]);
    expect(r1.state).toBe("COMPLETED");
    expect(r2.state).toBe("COMPLETED");
    expect(maxActive).toBe(1);
    expect(order).toEqual(["op-obs-1", "op-obs-2"]);
    expect(JSON.stringify(scheduler.snapshot())).not.toContain(secret);
  });

  test("illegal state transitions are explicitly rejected", () => {
    expect(isAllowedSchedulerTransition(null, "QUEUED")).toBe(true);
    expect(isAllowedSchedulerTransition(null, "RUNNING")).toBe(false);
    expect(isAllowedSchedulerTransition("QUEUED", "RUNNING")).toBe(false);
    expect(isAllowedSchedulerTransition("QUEUED", "VALIDATING")).toBe(true);
    expect(isAllowedSchedulerTransition("VALIDATING", "RUNNING")).toBe(false);
    expect(isAllowedSchedulerTransition("VALIDATING", "AUTHORIZED")).toBe(true);
    expect(isAllowedSchedulerTransition("AUTHORIZED", "COMPLETED")).toBe(false);
    expect(isAllowedSchedulerTransition("AUTHORIZED", "RUNNING")).toBe(true);
    expect(isAllowedSchedulerTransition("RUNNING", "QUEUED")).toBe(false);
    expect(isAllowedSchedulerTransition("RUNNING", "COMPLETED")).toBe(true);
    expect(isAllowedSchedulerTransition("COMPLETED", "RUNNING")).toBe(false);
    expect(isAllowedSchedulerTransition("FAILED", "COMPLETED")).toBe(false);
    expect(isAllowedSchedulerTransition("CANCELLED", "QUEUED")).toBe(false);
    expect(isAllowedSchedulerTransition("REJECTED", "VALIDATING")).toBe(false);
  });

  test("corrupted queue snapshots are rejected atomically without execution", async () => {
    let calls = 0;
    const scheduler = new SingleWriterScheduler({
      guard: makeGuard(),
      execute: async () => {
        calls++;
      },
    });
    const corruptions: any[] = [
      { version: "wrong", jobs: [] },
      { version: "phase4b1-scheduler-v1", jobs: "bad" },
      {
        version: "phase4b1-scheduler-v1",
        jobs: [
          {
            jobId: "JOB-000001",
            idempotencyKey: "idem-corrupt",
            request: readRequest("op-corrupt"),
            state: "COMPLETED",
            transitions: [{ from: null, to: "QUEUED", at: 1 }],
            result: null,
          },
        ],
      },
      {
        version: "phase4b1-scheduler-v1",
        jobs: [
          {
            jobId: "JOB-000001",
            idempotencyKey: "idem-corrupt",
            request: readRequest("op-corrupt"),
            state: "QUEUED",
            transitions: [{ from: null, to: "RUNNING", at: 1 }],
            result: null,
          },
        ],
      },
      {
        version: "phase4b1-scheduler-v1",
        jobs: [
          {
            jobId: "JOB-000001",
            idempotencyKey: "idem-corrupt",
            request: readRequest("op-corrupt"),
            state: "QUEUED",
            transitions: [{ from: null, to: "QUEUED", at: 1 }],
            result: null,
            extra: "unexpected",
          },
        ],
      },
      {
        version: "phase4b1-scheduler-v1",
        jobs: [
          {
            jobId: "JOB-000001",
            idempotencyKey: "idem-corrupt",
            request: readRequest("op-corrupt"),
            state: "QUEUED",
            transitions: [{ from: null, to: "QUEUED", at: 1 }],
            result: null,
          },
          {
            jobId: "JOB-000002",
            idempotencyKey: "idem-corrupt",
            request: readRequest("op-corrupt-2"),
            state: "QUEUED",
            transitions: [{ from: null, to: "QUEUED", at: 1 }],
            result: null,
          },
        ],
      },
    ];
    for (const bad of corruptions) {
      const outcome = scheduler.restore(bad);
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) expect(outcome.error.code).toBe("QUEUE_CORRUPTED");
      expect(scheduler.listJobs().length).toBe(0);
    }
    await Promise.resolve();
    expect(calls).toBe(0);
    // Atomic failure left the scheduler usable.
    const ok = await scheduler.submit(readRequest("op-good") as any, "idem-good");
    expect(ok.state).toBe("COMPLETED");
    expect(calls).toBe(1);
  });

  test("restore marks in-flight job FAILED without replay and restores terminal idempotency", async () => {
    let aCalls = 0;
    let bCalls = 0;
    const schedulerA = new SingleWriterScheduler({
      guard: makeGuard(),
      execute: async (operation) => {
        aCalls++;
        await new Promise<void>((_, reject) => {
          operation.signal.addEventListener(
            "abort",
            () => reject(new Error("aborted")),
            { once: true },
          );
        });
      },
    });
    const pA = schedulerA.submit(readRequest("op-inflight") as any, "idem-inflight");
    await waitFor(() => schedulerA.status().activeJobId === "JOB-000001");
    const snapA = schedulerA.snapshot();

    const schedulerB = new SingleWriterScheduler({
      guard: makeGuard(),
      execute: async () => {
        bCalls++;
      },
    });
    const restored = schedulerB.restore(snapA);
    expect(restored.ok).toBe(true);
    if (restored.ok) {
      expect(restored.restored).toBe(1);
      expect(restored.interrupted).toBe(1);
    }
    const jobB = schedulerB.getJob("idem-inflight")!;
    expect(jobB.state).toBe("FAILED");
    expect(jobB.result!.error!.code).toBe("INTERRUPTED_ON_RESTORE");
    const replayAttempt = await schedulerB.submit(
      readRequest("op-inflight") as any,
      "idem-inflight",
    );
    expect(replayAttempt.state).toBe("FAILED");
    expect(replayAttempt.error!.code).toBe("INTERRUPTED_ON_RESTORE");
    expect(bCalls).toBe(0);

    schedulerA.cancel("idem-inflight");
    await pA;
    expect(aCalls).toBe(1);

    const schedulerC = new SingleWriterScheduler({
      guard: makeGuard(),
      execute: async () => {
        bCalls++;
      },
    });
    await schedulerC.submit(readRequest("op-term") as any, "idem-term");
    const snapC = schedulerC.snapshot();
    const schedulerD = new SingleWriterScheduler({
      guard: makeGuard(),
      execute: async () => {
        bCalls++;
      },
    });
    expect(schedulerD.restore(snapC).ok).toBe(true);
    const prior = await schedulerD.submit(
      readRequest("op-term") as any,
      "idem-term",
    );
    expect(prior.state).toBe("COMPLETED");
    expect(bCalls).toBe(1);
  });
});
