import { describe, expect, test } from "bun:test";
import { PermissionGuard } from "../src/permissions";
import { SingleWriterScheduler } from "../src/scheduler";
import { validateOperationRequest } from "../src/validation";

function guard() {
  return new PermissionGuard({
    systemState: "READY",
    testSandboxScopeId: "test-sandbox-001",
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

describe("Residual review-2 polish", () => {
  test("payload budget charges JSON escape expansion exactly for control/quote strings", () => {
    const controlTooBig = "\u0000".repeat(1365);
    const rejectedControl = validateOperationRequest(
      req("op-escape-control-big", { payload: { s: controlTooBig } }),
    );
    expect(rejectedControl.ok).toBe(false);
    if (!rejectedControl.ok) {
      expect(rejectedControl.error.code).toBe("PAYLOAD_TOO_LARGE");
    }

    const controlAtLimit = "\u0000".repeat(1364);
    const acceptedControl = validateOperationRequest(
      req("op-escape-control-ok", { payload: { s: controlAtLimit } }),
    );
    expect(acceptedControl.ok).toBe(true);
    if (acceptedControl.ok) {
      const encoded = JSON.stringify(acceptedControl.value.payload);
      expect(Buffer.byteLength(encoded, "utf8")).toBeLessThanOrEqual(8192);
    }

    const quotesTooBig = '"'.repeat(4093);
    const rejectedQuotes = validateOperationRequest(
      req("op-escape-quote-big", { payload: { s: quotesTooBig } }),
    );
    expect(rejectedQuotes.ok).toBe(false);
    if (!rejectedQuotes.ok) {
      expect(rejectedQuotes.error.code).toBe("PAYLOAD_TOO_LARGE");
    }

    const quotesAtLimit = '"'.repeat(4092);
    const acceptedQuotes = validateOperationRequest(
      req("op-escape-quote-ok", { payload: { s: quotesAtLimit } }),
    );
    expect(acceptedQuotes.ok).toBe(true);
    if (acceptedQuotes.ok) {
      const encoded = JSON.stringify(acceptedQuotes.value.payload);
      expect(Buffer.byteLength(encoded, "utf8")).toBeLessThanOrEqual(8192);
    }
  });

  test("live transition timestamps are clamped monotonic under clock rollback and rollback restore fails closed", async () => {
    const sequence = [100, 200, 150, 140, 130];
    let call = 0;
    const scheduler = new SingleWriterScheduler({
      guard: guard(),
      execute: async () => undefined,
      now: () => sequence[Math.min(call++, sequence.length - 1)]!,
    });
    const result = await scheduler.submit(req("op-clock") as any, "idem-clock");
    expect(result.state).toBe("COMPLETED");
    const times = scheduler
      .getJob("idem-clock")!
      .transitions.map((t) => t.at);
    expect(times).toEqual([100, 200, 200, 200, 200]);

    const fresh = new SingleWriterScheduler({
      guard: guard(),
      execute: async () => undefined,
      now: () => 1000,
    });
    expect(fresh.restore(scheduler.snapshot()).ok).toBe(true);

    const rolledBackClock = new SingleWriterScheduler({
      guard: guard(),
      execute: async () => undefined,
      now: () => 130,
    });
    const rejected = rolledBackClock.restore(scheduler.snapshot());
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) expect(rejected.error.code).toBe("QUEUE_CORRUPTED");
  });

  test("timeout abort-listener reentrant cancel cannot relabel timeout as JOB_CANCELLED", async () => {
    let scheduler!: SingleWriterScheduler;
    let abortListenerCancelResult: boolean | null = null;
    scheduler = new SingleWriterScheduler({
      guard: guard(),
      jobTimeoutMs: 25,
      execute: async (operation) => {
        operation.signal.addEventListener("abort", () => {
          abortListenerCancelResult = scheduler.cancelByJobId(operation.jobId);
        });
        await new Promise(() => undefined);
      },
    });
    const result = await scheduler.submit(
      req("op-timeout-abort") as any,
      "idem-timeout-abort",
    );
    expect(abortListenerCancelResult).toBe(true);
    expect(result.state).toBe("FAILED");
    expect(result.error!.code).toBe("JOB_TIMEOUT");
    expect(scheduler.status().state).toBe("HALTED");
  });
});
