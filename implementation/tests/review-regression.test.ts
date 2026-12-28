import { describe, expect, test } from "bun:test";
import { PermissionGuard } from "../src/permissions";
import {
  SingleWriterScheduler,
  isAllowedSchedulerTransition,
} from "../src/scheduler";
import {
  validateCompetency,
  validateOperationRequest,
  validateOrganizationProfile,
} from "../src/validation";

const SANDBOX_SCOPE = "test-sandbox-001";

function guard(scope: any = SANDBOX_SCOPE) {
  return new PermissionGuard({
    systemState: "READY",
    ...(scope === null ? {} : { testSandboxScopeId: scope }),
  });
}

function req(id: string, overrides: Record<string, unknown> = {}) {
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

async function waitFor(predicate: () => boolean, maxTicks = 300): Promise<void> {
  for (let i = 0; i < maxTicks; i++) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error("waitFor timed out");
}

function completedJobRecord(overrides: Record<string, unknown> = {}) {
  return {
    jobId: "JOB-000001",
    idempotencyKey: "idem-base-1",
    request: req("op-base-1"),
    state: "COMPLETED",
    transitions: [
      { from: null, to: "QUEUED", at: 1 },
      { from: "QUEUED", to: "VALIDATING", at: 2 },
      { from: "VALIDATING", to: "AUTHORIZED", at: 3 },
      { from: "AUTHORIZED", to: "RUNNING", at: 4 },
      { from: "RUNNING", to: "COMPLETED", at: 5 },
    ],
    result: {
      operationId: "op-base-1",
      idempotencyKey: "idem-base-1",
      jobId: "JOB-000001",
      state: "COMPLETED",
      success: true,
      error: null,
    },
    ...overrides,
  };
}

function queuedJobRecord(
  jobId = "JOB-000001",
  key = "idem-q-1",
  opId = "op-q-1",
  at = 1,
) {
  return {
    jobId,
    idempotencyKey: key,
    request: req(opId),
    state: "QUEUED",
    transitions: [{ from: null, to: "QUEUED", at }],
    result: null,
  };
}

describe("Review regression: identifier namespace and job-id boundaries", () => {
  test("reserved JOB- prefix is rejected for idempotencyKey and operationId", async () => {
    let calls = 0;
    const s = new SingleWriterScheduler({
      guard: guard(),
      execute: async () => {
        calls++;
      },
    });
    const reservedKey = await s.submit(req("op-reserved-key") as any, "JOB-000002");
    expect(reservedKey.state).toBe("REJECTED");
    expect(reservedKey.error!.code).toBe("RESERVED_IDENTIFIER");
    const reservedOp = await s.submit(req("JOB-000001") as any, "idem-reserved-op");
    expect(reservedOp.state).toBe("REJECTED");
    expect(reservedOp.error!.code).toBe("RESERVED_IDENTIFIER");
    expect(calls).toBe(0);
    expect(s.listJobs().length).toBe(0);
  });

  test("typed jobId/operationId lookup and cancellation are unambiguous", async () => {
    const gate = deferred();
    const s = new SingleWriterScheduler({
      guard: guard(),
      execute: async (op) => {
        if (op.request.operationId === "op-running") await gate.promise;
      },
    });
    const p = s.submit(req("op-running") as any, "idem-running");
    await waitFor(() => s.status().activeJobId === "JOB-000001");
    expect(s.getJobByJobId("JOB-000001")!.idempotencyKey).toBe("idem-running");
    expect(s.getJobByOperationId("op-running")!.jobId).toBe("JOB-000001");
    // Passing a jobId to key-only APIs must not address the job.
    expect(s.getJob("JOB-000001")).toBeNull();
    expect(s.cancel("JOB-000001")).toBe(false);
    expect(s.cancelByJobId("JOB-000001")).toBe(true);
    gate.resolve();
    const result = await p;
    expect(result.state).toBe("CANCELLED");
  });

  test("restore rejects reserved JOB- keys/operationIds in snapshot", async () => {
    let calls = 0;
    const s = new SingleWriterScheduler({
      guard: guard(),
      execute: async () => {
        calls++;
      },
    });
    const badKey = {
      version: "phase4b1-scheduler-v1",
      jobs: [queuedJobRecord("JOB-000001", "JOB-000005", "op-ok")],
    };
    const badOp = {
      version: "phase4b1-scheduler-v1",
      jobs: [queuedJobRecord("JOB-000001", "idem-ok", "JOB-000005")],
    };
    for (const snap of [badKey, badOp]) {
      const r = s.restore(snap);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.code).toBe("QUEUE_CORRUPTED");
    }
    expect(calls).toBe(0);
  });

  test("job-id boundary is consistent and restorable; overflow is rejected", async () => {
    const make = () =>
      new SingleWriterScheduler({
        guard: guard(),
        execute: async () => undefined,
      });
    // JOB-999999 is accepted by restore, and no new ID is generated beyond range.
    const s999 = make();
    const snap999 = {
      version: "phase4b1-scheduler-v1",
      jobs: [
        {
          ...completedJobRecord(),
          jobId: "JOB-999999",
          idempotencyKey: "idem-999999",
          request: req("op-999999"),
          result: {
            operationId: "op-999999",
            idempotencyKey: "idem-999999",
            jobId: "JOB-999999",
            state: "COMPLETED",
            success: true,
            error: null,
          },
        },
      ],
    };
    const r999 = s999.restore(snap999);
    expect(r999.ok).toBe(true);
    const exhausted = await s999.submit(req("op-overflow") as any, "idem-overflow");
    expect(exhausted.state).toBe("REJECTED");
    expect(exhausted.error!.code).toBe("JOB_ID_EXHAUSTED");
    // Scheduler's own snapshot remains restorable.
    const re999 = make().restore(s999.snapshot());
    expect(re999.ok).toBe(true);

    // JOB-999998 can generate JOB-999999 exactly once, then exhausts.
    const s998 = make();
    const snap998 = {
      version: "phase4b1-scheduler-v1",
      jobs: [
        {
          ...completedJobRecord(),
          jobId: "JOB-999998",
          idempotencyKey: "idem-999998",
          request: req("op-999998"),
          result: {
            operationId: "op-999998",
            idempotencyKey: "idem-999998",
            jobId: "JOB-999998",
            state: "COMPLETED",
            success: true,
            error: null,
          },
        },
      ],
    };
    expect(s998.restore(snap998).ok).toBe(true);
    const r999999 = await s998.submit(req("op-999999") as any, "idem-gen-999999");
    expect(r999999.state).toBe("COMPLETED");
    expect(r999999.jobId).toBe("JOB-999999");
    const overflow = await s998.submit(req("op-1000000") as any, "idem-overflow2");
    expect(overflow.error!.code).toBe("JOB_ID_EXHAUSTED");
    expect(make().restore(s998.snapshot()).ok).toBe(true);

    // JOB-1000000 is out of schema.
    const out = make().restore({
      version: "phase4b1-scheduler-v1",
      jobs: [
        {
          ...completedJobRecord(),
          jobId: "JOB-1000000",
          idempotencyKey: "idem-1000000",
          request: req("op-1000000"),
          result: {
            operationId: "op-1000000",
            idempotencyKey: "idem-1000000",
            jobId: "JOB-1000000",
            state: "COMPLETED",
            success: true,
            error: null,
          },
        },
      ],
    });
    expect(out.ok).toBe(false);
  });
});

describe("Review regression: payload byte accounting and array keys", () => {
  test("nested boolean arrays and scalar-heavy payloads hit PAYLOAD_TOO_LARGE", () => {
    const makeBoolTree = () =>
      Array.from({ length: 32 }, () =>
        Array.from({ length: 32 }, () =>
          Array.from({ length: 32 }, () => false),
        ),
      );
    const result = validateOperationRequest(
      req("op-bool-bomb", { payload: { a: makeBoolTree() } }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("PAYLOAD_TOO_LARGE");

    const numbers = Array.from({ length: 32 }, () =>
      Array.from({ length: 32 }, () => 123456789),
    );
    const numeric = validateOperationRequest(
      req("op-num-bomb", { payload: { a: numbers } }),
    );
    expect(numeric.ok).toBe(false);
    if (!numeric.ok) expect(numeric.error.code).toBe("PAYLOAD_TOO_LARGE");

    const makeNullTree = () =>
      Array.from({ length: 32 }, () =>
        Array.from({ length: 32 }, () =>
          Array.from({ length: 32 }, () => null),
        ),
      );
    const nullBomb = validateOperationRequest(
      req("op-null-bomb", { payload: { a: makeNullTree() } }),
    );
    expect(nullBomb.ok).toBe(false);
    if (!nullBomb.ok) expect(nullBomb.error.code).toBe("PAYLOAD_TOO_LARGE");
  });

  test("extra numeric-named array properties outside array length are rejected", () => {
    const skills: any = ["brainstorming"];
    skills["4294967295"] = "smuggled";
    expect(validateCompetency({
      competencyId: "SWE-TYPESCRIPT",
      displayName: "TypeScript",
      skillIds: skills,
      requiresCommandExecution: false,
    }).ok).toBe(false);

    const authority: any = ["READ"];
    authority["999999999999"] = "PLAN";
    expect(validateOrganizationProfile({
      profileId: "D04-SPEC-AUD",
      kind: "department",
      departmentId: "D04",
      role: "specialist_auditor",
      displayName: "Software Engineering Specialist-Auditor",
      reportsTo: "D04-LEAD",
      runtimeTemplatePreferences: ["org-engineer"],
      defaultAuthority: authority,
      competencyIds: [],
      status: "active",
    }).ok).toBe(false);
  });

  test("dense empty-array nesting is rejected by structural budget", () => {
    // 3 levels of 32 empty arrays = 32 + 1024 + 32768 arrays; serialized > 100KB.
    const l1 = Array.from({ length: 32 }, () =>
      Array.from({ length: 32 }, () =>
        Array.from({ length: 32 }, () => []),
      ),
    );
    const result = validateOperationRequest(
      req("op-array-bomb", { payload: { a: l1 } }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("PAYLOAD_TOO_LARGE");
  });
});

describe("Review regression: snapshot validation hardening", () => {
  test("duplicate jobId, extra snapshot array props and inconsistent errors are rejected", () => {
    const make = () =>
      new SingleWriterScheduler({
        guard: guard(),
        execute: async () => undefined,
      });
    const duplicateJobId = {
      version: "phase4b1-scheduler-v1",
      jobs: [
        queuedJobRecord("JOB-000001", "idem-dup-a", "op-dup-a"),
        queuedJobRecord("JOB-000001", "idem-dup-b", "op-dup-b"),
      ],
    };
    const rDup = make().restore(duplicateJobId);
    expect(rDup.ok).toBe(false);
    if (!rDup.ok) expect(rDup.error.code).toBe("QUEUE_CORRUPTED");

    const jobsWithExtra: any = [queuedJobRecord()];
    jobsWithExtra.extra = "smuggled";
    const rJobsExtra = make().restore({
      version: "phase4b1-scheduler-v1",
      jobs: jobsWithExtra,
    });
    expect(rJobsExtra.ok).toBe(false);

    const transitionsWithExtra: any = [{ from: null, to: "QUEUED", at: 1 }];
    transitionsWithExtra.extra = "smuggled";
    const jobTransitionsExtra = queuedJobRecord();
    (jobTransitionsExtra as any).transitions = transitionsWithExtra;
    const rTransExtra = make().restore({
      version: "phase4b1-scheduler-v1",
      jobs: [jobTransitionsExtra],
    });
    expect(rTransExtra.ok).toBe(false);

    const inconsistentError: any = {
      version: "phase4b1-scheduler-v1",
      jobs: [
        {
          jobId: "JOB-000001",
          idempotencyKey: "idem-failed",
          request: req("op-failed"),
          state: "FAILED",
          transitions: [
            { from: null, to: "QUEUED", at: 1 },
            { from: "QUEUED", to: "VALIDATING", at: 2 },
            { from: "VALIDATING", to: "AUTHORIZED", at: 3 },
            { from: "AUTHORIZED", to: "RUNNING", at: 4 },
            { from: "RUNNING", to: "FAILED", at: 5 },
          ],
          result: {
            operationId: "op-failed",
            idempotencyKey: "idem-failed",
            jobId: "JOB-000001",
            state: "FAILED",
            success: false,
            error: {
              code: "JOB_CANCELLED",
              message: "Scheduler job was cancelled.",
              retryable: false,
            },
          },
        },
      ],
    };
    const rErr = make().restore(inconsistentError);
    expect(rErr.ok).toBe(false);
    if (!rErr.ok) expect(rErr.error.code).toBe("QUEUE_CORRUPTED");

    const retryableTrue = structuredClone(inconsistentError);
    retryableTrue.jobs[0].result.error = {
      code: "OPERATION_FAILED",
      message: "Operation execution failed.",
      retryable: true,
    };
    expect(make().restore(retryableTrue).ok).toBe(false);

    const cancelledWrongError: any = {
      version: "phase4b1-scheduler-v1",
      jobs: [
        {
          jobId: "JOB-000001",
          idempotencyKey: "idem-cancel",
          request: req("op-cancel"),
          state: "CANCELLED",
          transitions: [
            { from: null, to: "QUEUED", at: 1 },
            { from: "QUEUED", to: "CANCELLED", at: 2 },
          ],
          result: {
            operationId: "op-cancel",
            idempotencyKey: "idem-cancel",
            jobId: "JOB-000001",
            state: "CANCELLED",
            success: false,
            error: {
              code: "OPERATION_FAILED",
              message: "Operation execution failed.",
              retryable: false,
            },
          },
        },
      ],
    };
    expect(make().restore(cancelledWrongError).ok).toBe(false);
  });

  test("future transition timestamps are rejected and interrupted transition is monotonic", async () => {
    const make = (now?: () => number) =>
      new SingleWriterScheduler({
        guard: guard(),
        execute: async () => undefined,
        ...(now ? { now } : {}),
      });
    const future = {
      version: "phase4b1-scheduler-v1",
      jobs: [queuedJobRecord("JOB-000001", "idem-future", "op-future", 9_999_999_999_999)],
    };
    const rFuture = make().restore(future);
    expect(rFuture.ok).toBe(false);
    if (!rFuture.ok) expect(rFuture.error.code).toBe("QUEUE_CORRUPTED");

    const runningSnapshot = {
      version: "phase4b1-scheduler-v1",
      jobs: [
        {
          jobId: "JOB-000001",
          idempotencyKey: "idem-run-restore",
          request: req("op-run-restore"),
          state: "RUNNING",
          transitions: [
            { from: null, to: "QUEUED", at: 100 },
            { from: "QUEUED", to: "VALIDATING", at: 101 },
            { from: "VALIDATING", to: "AUTHORIZED", at: 102 },
            { from: "AUTHORIZED", to: "RUNNING", at: 103 },
          ],
          result: null,
        },
      ],
    };
    const s = make(() => 103);
    const restored = s.restore(runningSnapshot);
    expect(restored.ok).toBe(true);
    if (restored.ok) expect(restored.interrupted).toBe(1);
    const job = s.getJob("idem-run-restore")!;
    expect(job.state).toBe("FAILED");
    expect(job.transitions[job.transitions.length - 1]!.at).toBeGreaterThanOrEqual(103);
    expect(make(() => 103).restore(s.snapshot()).ok).toBe(true);
  });
});

describe("Review regression: observer/scheduler/scope hardening", () => {
  test("async observer rejection is contained and does not break later jobs", async () => {
    let unhandled = 0;
    const onUnhandled = () => {
      unhandled++;
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const secret = "ASYNC-OBSERVER-SECRET-CANARY";
      const s = new SingleWriterScheduler({
        guard: guard(),
        execute: async () => undefined,
        onTransition: (async () => {
          throw new Error(secret);
        }) as any,
      });
      const r1 = await s.submit(req("op-async-obs-1") as any, "idem-async-obs-1");
      const r2 = await s.submit(req("op-async-obs-2") as any, "idem-async-obs-2");
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(r1.state).toBe("COMPLETED");
      expect(r2.state).toBe("COMPLETED");
      expect(unhandled).toBe(0);
      expect(JSON.stringify(s.snapshot())).not.toContain(secret);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  test("throwing Proxy traps and prototype-named keys fail closed without raw exceptions", async () => {
    const secret = "PROXY-SECRET-TRAP";
    const proxy = new Proxy(
      {},
      {
        getPrototypeOf() {
          throw new Error(secret);
        },
        ownKeys() {
          throw new Error(secret);
        },
        get() {
          throw new Error(secret);
        },
        getOwnPropertyDescriptor() {
          throw new Error(secret);
        },
      },
    );
    const v = validateOperationRequest(proxy);
    expect(v.ok).toBe(false);
    expect(JSON.stringify(v)).not.toContain(secret);

    const g = guard();
    const d = g.evaluate(proxy);
    expect(d.allowed).toBe(false);
    expect(JSON.stringify(d)).not.toContain(secret);

    const s = new SingleWriterScheduler({
      guard: g,
      execute: async () => undefined,
    });
    const submitted = await s.submit(proxy as any, "idem-proxy");
    expect(submitted.state).toBe("REJECTED");
    expect(JSON.stringify(submitted)).not.toContain(secret);

    const restored = s.restore(proxy);
    expect(restored.ok).toBe(false);
    if (!restored.ok) expect(restored.error.code).toBe("QUEUE_CORRUPTED");
    expect(JSON.stringify(restored)).not.toContain(secret);

    expect(isAllowedSchedulerTransition("toString" as any, "QUEUED")).toBe(false);
    expect(isAllowedSchedulerTransition("QUEUED", "toString" as any)).toBe(false);
  });

  test("timeout halt is committed before timeout transition observers run", async () => {
    let observerStatus: string | null = null;
    let observerSubmit: Promise<any> | null = null;
    let reentrantJobBefore: number | null = null;
    let scheduler!: SingleWriterScheduler;
    scheduler = new SingleWriterScheduler({
      guard: guard(),
      execute: async () => {
        await new Promise(() => undefined);
      },
      jobTimeoutMs: 25,
      onTransition: (event) => {
        if (event.to === "FAILED" && event.operationId === "op-hung-timeout" && observerStatus === null) {
          observerStatus = scheduler.status().state;
          observerSubmit = scheduler.submit(
            req("op-reentrant-timeout") as any,
            "idem-reentrant-timeout",
          );
          reentrantJobBefore = scheduler.listJobs().length;
        }
      },
    });
    const r1 = await scheduler.submit(req("op-hung-timeout") as any, "idem-hung-timeout");
    expect(r1.error!.code).toBe("JOB_TIMEOUT");
    expect(observerStatus).toBe("HALTED");
    expect(reentrantJobBefore).toBe(1);
    const r2 = await observerSubmit!;
    expect(r2.state).toBe("REJECTED");
    expect(r2.error!.code).toBe("SCHEDULER_HALTED");
    expect(scheduler.getJob("idem-reentrant-timeout")).toBeNull();
    expect(scheduler.listJobs().length).toBe(1);
  });

  test("testSandboxScopeId cannot be the reserved core scope", () => {
    const g = guard("core");
    expect(g.enabledLevels()).toEqual(["READ", "PLAN"]);
    const decision = g.evaluate(
      req("op-sbx-core", {
        operationType: "SANDBOX_WRITE_TEST",
        requiredLevel: "SANDBOX_WRITE",
        scopeId: "core",
      }),
    );
    expect(decision.allowed).toBe(false);
    expect(decision.code).toBe("SCOPE_DENIED");
  });
});
