import { describe, expect, test } from "bun:test";
import { DefaultDurableWriteCoordinator } from "../implementation/storage/coordinator";
import { DurableWriteCoordinatorLifecycle } from "../implementation/storage/lifecycle";
import { isCommittedAcknowledgment } from "../implementation/storage/result";
import type { CoordinatorResult, StorageResult, TypedStorageOperation } from "../implementation/storage/types";
import {
  measurePayloadBytes,
  validateCoordinatorOperation,
  validateDispatchOptions,
} from "../implementation/storage/validation";
import {
  deferred,
  flushMicrotasks,
  makeCommitted,
  makeFailure,
  makeOperation,
  sleep,
  type Deferred,
} from "./test-helpers";

function opWith(n: number): TypedStorageOperation {
  return makeOperation({
    idempotencyKey: `key-${n}`,
    operationId: `op-${n.toString(16).padStart(32, "0")}`,
    requestHash: n.toString(16).padStart(64, "0"),
    key: `logical-${n}`,
  });
}

function busyWait(ms: number): void {
  const start = performance.now();
  while (performance.now() - start < ms) {
    // deliberate event-loop blocking for overdue timer regression
  }
}

describe("Round-2 review regressions — Important fixes", () => {
  test("lifecycle forwards maxTrackedPayloadBytes and validates invalid quota", async () => {
    let calls = 0;
    const lifecycle = new DurableWriteCoordinatorLifecycle(
      {
        submit(op) {
          calls++;
          return Promise.resolve(makeCommitted(op));
        },
      },
      {
        lifecyclePort: { releaseWriterSession() {} },
        maxTrackedPayloadBytes: 8,
      },
    );
    await lifecycle.start();
    await expect(
      lifecycle.dispatch({
        ...opWith(1),
        payload: new Uint8Array(9),
      }),
    ).rejects.toMatchObject({ code: "PAYLOAD_TOO_LARGE" });
    expect(calls).toBe(0);
    expect(() =>
      new DurableWriteCoordinatorLifecycle(
        { submit: () => Promise.resolve(makeCommitted(opWith(1))) },
        {
          lifecyclePort: { releaseWriterSession() {} },
          maxTrackedPayloadBytes: -1,
        },
      ),
    ).toThrow();
    await lifecycle.shutdown();
  });

  test("reentrant shutdown from synchronous preStartCheck waits for real start and releases once", async () => {
    let releases = 0;
    let lifecycle!: DurableWriteCoordinatorLifecycle;
    lifecycle = new DurableWriteCoordinatorLifecycle(
      {
        submit() {
          throw new Error("must not dispatch");
        },
      },
      {
        lifecyclePort: {
          releaseWriterSession() {
            releases++;
          },
        },
        preStartCheck() {
          void lifecycle.shutdown();
        },
      },
    );
    const startPromise = lifecycle.start();
    const shutdownPromise = lifecycle.shutdown();
    await startPromise;
    await shutdownPromise;
    expect(releases).toBe(1);
    expect(lifecycle.lifecycleState()).toBe("STOPPED");
    await lifecycle.shutdown();
    expect(releases).toBe(1);
  });

  test("malformed Proxy payload rejects with static CoordinatorAdmissionError and no tracking/location leak", async () => {
    let calls = 0;
    const coordinator = new DefaultDurableWriteCoordinator({
      submit(op) {
        calls++;
        return Promise.resolve(makeCommitted(op));
      },
    });
    const canary = "CANARY_SECRET_RAW_TEXT";
    const op = opWith(1);
    const proxyPayload = new Proxy(
      {},
      {
        getPrototypeOf() {
          throw new Error(canary);
        },
      },
    );
    await expect(
      coordinator.dispatch({ ...op, payload: proxyPayload } as never),
    ).rejects.toMatchObject({ code: "SERIALIZATION_ERROR" });
    try {
      await coordinator.dispatch({ ...op, payload: proxyPayload } as never);
    } catch (error) {
      const e = error as Error & { code?: string };
      expect(e.code).toBe("SERIALIZATION_ERROR");
      expect(e.message).not.toContain(canary);
      expect(String(e.stack)).not.toContain("/data/");
      expect(String(e.stack)).not.toContain(canary);
    }
    expect(calls).toBe(0);
    expect(coordinator.status()).toEqual({
      active: false,
      halted: false,
      stopped: false,
      pending: 0,
    });
    const good = await coordinator.dispatch(opWith(2));
    expect(good.transport).toBe("RESOLVED");
    const retryDifferent = await coordinator.dispatch({
      ...op,
      idempotencyKey: "different-key",
      requestHash: "d".repeat(64),
    });
    expect(retryDifferent.transport).toBe("RESOLVED");
    expect(calls).toBe(2);
  });

  test("spoofed or proxied AbortSignal is rejected asynchronously without synchronous throw or tracking leak", async () => {
    const genuine = new AbortController().signal;
    const spoof = Object.create(AbortSignal.prototype) as AbortSignal;
    Object.defineProperty(spoof, "aborted", { value: false, enumerable: true });
    const proxied = new Proxy(genuine, {});
    expect(() => validateDispatchOptions({ signal: spoof })).toThrow();
    expect(() => validateDispatchOptions({ signal: proxied })).toThrow();

    let calls = 0;
    const coordinator = new DefaultDurableWriteCoordinator({
      submit(op) {
        calls++;
        return Promise.resolve(makeCommitted(op));
      },
    });
    const op = opWith(1);
    for (const signal of [spoof, proxied]) {
      const promise = coordinator.dispatch(op, { signal });
      expect(promise).toBeInstanceOf(Promise);
      await expect(promise).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    }
    expect(calls).toBe(0);
    expect(coordinator.status()).toEqual({
      active: false,
      halted: false,
      stopped: false,
      pending: 0,
    });
    const good = await coordinator.dispatch(op);
    expect(good.transport).toBe("RESOLVED");
    const other = await coordinator.dispatch({
      ...op,
      idempotencyKey: "other-key",
      requestHash: "e".repeat(64),
    });
    expect(other.transport).toBe("RESOLVED");
    expect(calls).toBe(2);
  });

  test("queued timeout whose deadline elapsed while event loop was blocked is NOT_DISPATCHED before broker call", async () => {
    const firstGate = deferred<StorageResult>();
    const calls: string[] = [];
    const coordinator = new DefaultDurableWriteCoordinator({
      submit(op) {
        calls.push(op.operationId);
        if (calls.length === 1) return firstGate.promise;
        return Promise.resolve(makeCommitted(op));
      },
    });
    const op1 = opWith(1);
    const op2 = opWith(2);
    const p1 = coordinator.dispatch(op1);
    const p2 = coordinator.dispatch(op2, { timeoutMs: 5 });
    busyWait(15);
    firstGate.resolve(makeCommitted(op1, 1));
    expect(await p1).toEqual({
      transport: "RESOLVED",
      storageResult: makeCommitted(op1, 1),
    });
    expect(await p2).toEqual({
      transport: "NOT_DISPATCHED",
      operationId: op2.operationId,
      reasonCode: "TIMEOUT_BEFORE_DISPATCH",
    });
    expect(calls).toEqual([op1.operationId]);
    await flushMicrotasks();
    expect(coordinator.status()).toEqual({
      active: false,
      halted: false,
      stopped: false,
      pending: 0,
    });
  });

  test("revoked-Proxy StorageResult settles caller, unblocks queue, clears maps, and leaks no unhandled rejection", async () => {
    const unhandled: unknown[] = [];
    const listener = (reason: unknown): void => unhandled.push(reason);
    process.on("unhandledRejection", listener);
    try {
      const gate = deferred<StorageResult>();
      const calls: string[] = [];
      const coordinator = new DefaultDurableWriteCoordinator({
        submit(op) {
          calls.push(op.operationId);
          if (calls.length === 1) return gate.promise;
          return Promise.resolve(makeCommitted(op));
        },
      });
      const op1 = opWith(1);
      const p1 = coordinator.dispatch(op1);
      const p2 = coordinator.dispatch(opWith(2));
      const { proxy, revoke } = Proxy.revocable(
        {
          ok: false,
          status: "ABORTED",
          operationId: op1.operationId,
          code: "ABORTED",
        },
        {},
      );
      gate.resolve(proxy as never);
      revoke();
      expect(await p1).toEqual({
        transport: "INDETERMINATE",
        operationId: op1.operationId,
        reasonCode: "INVALID_STORAGE_RESULT",
      });
      expect(await p2).toEqual({
        transport: "NOT_DISPATCHED",
        operationId: opWith(2).operationId,
        reasonCode: "COORDINATOR_HALTED",
      });
      await coordinator.whenIdle();
      await sleep(15);
      expect(unhandled).toEqual([]);
      expect(coordinator.status()).toEqual({
        active: false,
        halted: false,
        stopped: false,
        pending: 0,
      });
      const next = await coordinator.dispatch({
        ...op1,
        idempotencyKey: "new-key",
        requestHash: "1".repeat(64),
      });
      expect(next.transport).toBe("RESOLVED");
    } finally {
      process.off("unhandledRejection", listener);
    }
  });

  test("resolved StorageResult is frozen; resolved failure cannot be mutated into a false COMMITTED acknowledgment", async () => {
    const op = opWith(1);
    const aborted = makeFailure(op, "ABORTED", "ABORTED");
    const coordinator = new DefaultDurableWriteCoordinator({
      submit() {
        return Promise.resolve(aborted);
      },
    });
    const result = await coordinator.dispatch(op);
    expect(result.transport).toBe("RESOLVED");
    if (result.transport !== "RESOLVED") throw new Error("unexpected");
    expect(Object.isFrozen(result.storageResult)).toBe(true);
    expect(isCommittedAcknowledgment(op.operationId, result)).toBe(false);
    expect(() => {
      (result.storageResult as unknown as Record<string, unknown>).ok = true;
      (result.storageResult as unknown as Record<string, unknown>).status = "COMMITTED";
      (result.storageResult as unknown as Record<string, unknown>).ledgerSeq = 7;
    }).toThrow();
    expect(isCommittedAcknowledgment(op.operationId, result)).toBe(false);
  });

  test("stateful Proxy StorageResult cannot flip from ABORTED to COMMITTED after validation", async () => {
    const op = opWith(1);
    let showCommitted = false;
    const target = {
      ok: false,
      status: "ABORTED",
      operationId: op.operationId,
      code: "ABORTED",
    };
    const proxy = new Proxy(target, {
      ownKeys(t) {
        return showCommitted
          ? ["ok", "status", "operationId", "ledgerSeq"]
          : Reflect.ownKeys(t);
      },
      getOwnPropertyDescriptor(t, property) {
        if (showCommitted) {
          const fake: Record<string, unknown> = {
            ok: true,
            status: "COMMITTED",
            operationId: op.operationId,
            ledgerSeq: 5,
          };
          if (Object.prototype.hasOwnProperty.call(fake, property)) {
            return {
              value: fake[property],
              writable: false,
              enumerable: true,
              configurable: false,
            };
          }
        }
        return Reflect.getOwnPropertyDescriptor(t, property);
      },
    });
    const coordinator = new DefaultDurableWriteCoordinator({
      submit() {
        return Promise.resolve(proxy as unknown as StorageResult);
      },
    });
    const result = await coordinator.dispatch(op);
    expect(result.transport).toBe("RESOLVED");
    expect(isCommittedAcknowledgment(op.operationId, result)).toBe(false);
    showCommitted = true;
    expect(isCommittedAcknowledgment(op.operationId, result)).toBe(false);
  });

  test("isCommittedAcknowledgment returns false for malformed inputs without throwing", () => {
    const op = opWith(1);
    const malformed: unknown[] = [
      null,
      undefined,
      {},
      { transport: "RESOLVED" },
      { transport: "RESOLVED", storageResult: null },
      {
        transport: "RESOLVED",
        storageResult: {
          ok: true,
          status: "COMMITTED",
          operationId: op.operationId,
          ledgerSeq: 0,
        },
      },
      {
        transport: "RESOLVED",
        storageResult: {
          ok: true,
          status: "COMMITTED",
          operationId: op.operationId,
          ledgerSeq: 1,
          extra: true,
        },
      },
    ];
    for (const value of malformed) {
      expect(
        isCommittedAcknowledgment(op.operationId, value as CoordinatorResult),
      ).toBe(false);
    }
  });

  test("non-canonical StorageResult status/code/durableStatus combinations are invalid", async () => {
    const op = opWith(1);
    const invalidResults: unknown[] = [
      { ok: false, status: "FROZEN", operationId: op.operationId, code: "CURRENT_WRITE_FAILED" },
      {
        ok: false,
        status: "RECOVERY_REQUIRED",
        operationId: op.operationId,
        code: "CURRENT_WRITE_FAILED",
      },
      {
        ok: false,
        status: "REJECTED",
        operationId: null,
        code: "WAL_OR_JOURNAL_UNSUPPORTED",
      },
      {
        ok: false,
        status: "REJECTED",
        operationId: op.operationId,
        code: "INVALID_REQUEST",
        durableStatus: "COMMITTED",
      },
      {
        ok: true,
        status: "COMMITTED",
        operationId: op.operationId,
        ledgerSeq: 0,
      },
    ];
    for (const bad of invalidResults) {
      const coordinator = new DefaultDurableWriteCoordinator({
        submit() {
          return Promise.resolve(bad as StorageResult);
        },
      });
      expect(await coordinator.dispatch(op)).toEqual({
        transport: "INDETERMINATE",
        operationId: op.operationId,
        reasonCode: "INVALID_STORAGE_RESULT",
      });
      await coordinator.whenIdle();
    }
  });

  test("payload rejection is fail-fast and stopped dispatch with canonical operationId does not clone a huge payload", async () => {
    const shared = "x".repeat(200_000);
    const hugeArray = Array.from({ length: 2000 }, () => shared);
    const coordinator = new DefaultDurableWriteCoordinator(
      {
        submit(op) {
          return Promise.resolve(makeCommitted(op));
        },
      },
      { maxTrackedPayloadBytes: 1024 },
    );
    const start = performance.now();
    await expect(
      coordinator.dispatch({ ...opWith(1), payload: hugeArray }),
    ).rejects.toMatchObject({ code: "PAYLOAD_TOO_LARGE" });
    expect(performance.now() - start).toBeLessThan(1000);

    coordinator.stopNewDispatch();
    const stopStart = performance.now();
    const stoppedResult = await coordinator.dispatch({
      ...opWith(2),
      payload: hugeArray,
    });
    expect(stoppedResult).toEqual({
      transport: "NOT_DISPATCHED",
      operationId: opWith(2).operationId,
      reasonCode: "STOPPED",
    });
    expect(performance.now() - stopStart).toBeLessThan(500);
  });

  test("payload byte measurement accounts for JSON string escaping and object key enumeration is bounded", () => {
    expect(measurePayloadBytes({ s: "\u0000" })).toBe(14);
    try {
      measurePayloadBytes(
        new Proxy(
          {},
          {
            getPrototypeOf() {
              throw new Error("measure canary");
            },
          },
        ) as never,
      );
      throw new Error("expected measurement rejection");
    } catch (error) {
      const e = error as Error & { code?: string };
      expect(e.code).toBe("SERIALIZATION_ERROR");
      expect(e.message).not.toContain("measure canary");
    }
    const manyKeys: Record<string, number> = {};
    for (let i = 0; i < 10_001; i++) manyKeys[`k${i}`] = i;
    expect(() =>
      validateCoordinatorOperation({ ...opWith(1), payload: manyKeys }),
    ).toThrow();
  });

  test("CoordinatorAdmissionError uses neutral static messages without stack paths", () => {
    const coordinator = new DefaultDurableWriteCoordinator(
      {
        submit(op) {
          return Promise.resolve(makeCommitted(op));
        },
      },
      { maxQueueLength: 0 },
    );
    const p1 = coordinator.dispatch(opWith(1));
    let error: (Error & { code?: string }) | null = null;
    return coordinator
      .dispatch(opWith(2))
      .then(
        () => {
          throw new Error("expected QUEUE_FULL");
        },
        (caught: Error & { code?: string }) => {
          error = caught;
          expect(caught.code).toBe("QUEUE_FULL");
          expect(caught.message).not.toContain("Scheduler");
          expect(String(caught.stack)).not.toContain("/data/");
          return undefined;
        },
      )
      .finally(async () => {
        expect(error).not.toBeNull();
        void p1;
      });
  });

  test("lifecycle rejects dispatch before state validation and stopped dispatch returns quickly with canonical id", async () => {
    let calls = 0;
    const lifecycle = new DurableWriteCoordinatorLifecycle(
      {
        submit(op) {
          calls++;
          return Promise.resolve(makeCommitted(op));
        },
      },
      { lifecyclePort: { releaseWriterSession() {} } },
    );
    await expect(
      lifecycle.dispatch({ nope: true } as never),
    ).rejects.toMatchObject({ code: "SYSTEM_NOT_READY" });
    await lifecycle.shutdown();
    const shared = "y".repeat(200_000);
    const hugeArray = Array.from({ length: 2000 }, () => shared);
    const start = performance.now();
    expect(
      await lifecycle.dispatch({ ...opWith(1), payload: hugeArray }),
    ).toEqual({
      transport: "NOT_DISPATCHED",
      operationId: opWith(1).operationId,
      reasonCode: "STOPPED",
    });
    expect(performance.now() - start).toBeLessThan(500);
    expect(calls).toBe(0);
  });
});
