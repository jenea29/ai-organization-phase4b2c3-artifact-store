import { describe, expect, test } from "bun:test";
import { DefaultDurableWriteCoordinator } from "../implementation/storage/coordinator";
import type { StorageResult, TypedStorageOperation } from "../implementation/storage/types";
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
  const hex = n.toString(16).padStart(32, "0");
  return makeOperation({
    idempotencyKey: `key-${n}`,
    operationId: `op-${hex}`,
    requestHash: n.toString(16).padStart(64, "0"),
    key: `logical-${n}`,
  });
}

describe("DurableWriteCoordinator cancellation, timeout and failure semantics", () => {
  test("signal already aborted before admission returns NOT_DISPATCHED without broker call or halt", async () => {
    let calls = 0;
    const coordinator = new DefaultDurableWriteCoordinator({
      submit() {
        calls++;
        return Promise.resolve(makeCommitted(opWith(1)));
      },
    });
    const controller = new AbortController();
    controller.abort();
    const op = opWith(1);
    expect(await coordinator.dispatch(op, { signal: controller.signal })).toEqual({
      transport: "NOT_DISPATCHED",
      operationId: op.operationId,
      reasonCode: "SIGNAL_ALREADY_ABORTED",
    });
    expect(calls).toBe(0);
    expect(coordinator.status()).toEqual({
      active: false,
      halted: false,
      stopped: false,
      pending: 0,
    });
  });

  test("timeoutMs 0 before dispatch returns TIMEOUT_BEFORE_DISPATCH without broker call or halt", async () => {
    let calls = 0;
    const coordinator = new DefaultDurableWriteCoordinator({
      submit() {
        calls++;
        return Promise.resolve(makeCommitted(opWith(1)));
      },
    });
    const op = opWith(1);
    expect(await coordinator.dispatch(op, { timeoutMs: 0 })).toEqual({
      transport: "NOT_DISPATCHED",
      operationId: op.operationId,
      reasonCode: "TIMEOUT_BEFORE_DISPATCH",
    });
    expect(calls).toBe(0);
    expect(coordinator.status().halted).toBe(false);
  });

  test("abort while queued removes only that item and does not halt", async () => {
    const firstGate = deferred<StorageResult>();
    const calls: string[] = [];
    const coordinator = new DefaultDurableWriteCoordinator({
      submit(op) {
        calls.push(op.operationId);
        if (calls.length === 1) return firstGate.promise;
        return Promise.resolve(makeCommitted(op));
      },
    });
    const p1 = coordinator.dispatch(opWith(1));
    const controller = new AbortController();
    const op2 = opWith(2);
    const op3 = opWith(3);
    const p2 = coordinator.dispatch(op2, { signal: controller.signal });
    const p3 = coordinator.dispatch(op3);
    expect(coordinator.status().pending).toBe(2);

    controller.abort();
    expect(await p2).toEqual({
      transport: "NOT_DISPATCHED",
      operationId: op2.operationId,
      reasonCode: "SIGNAL_ALREADY_ABORTED",
    });
    expect(coordinator.status()).toEqual({
      active: true,
      halted: false,
      stopped: false,
      pending: 1,
    });
    expect(calls).toEqual([opWith(1).operationId]);

    firstGate.resolve(makeCommitted(opWith(1), 1));
    expect((await p1).transport).toBe("RESOLVED");
    await flushMicrotasks();
    expect(calls).toEqual([opWith(1).operationId, op3.operationId]);
    expect((await p3).transport).toBe("RESOLVED");
  });

  test("queued timeout removes item and returns TIMEOUT_BEFORE_DISPATCH without halt", async () => {
    const firstGate = deferred<StorageResult>();
    const calls: string[] = [];
    const coordinator = new DefaultDurableWriteCoordinator({
      submit(op) {
        calls.push(op.operationId);
        if (calls.length === 1) return firstGate.promise;
        return Promise.resolve(makeCommitted(op));
      },
    });
    const p1 = coordinator.dispatch(opWith(1));
    const p2 = coordinator.dispatch(opWith(2), { timeoutMs: 20 });
    expect(await p2).toEqual({
      transport: "NOT_DISPATCHED",
      operationId: opWith(2).operationId,
      reasonCode: "TIMEOUT_BEFORE_DISPATCH",
    });
    expect(calls).toEqual([opWith(1).operationId]);
    expect(coordinator.status()).toEqual({
      active: true,
      halted: false,
      stopped: false,
      pending: 0,
    });
    firstGate.resolve(makeCommitted(opWith(1), 1));
    expect((await p1).transport).toBe("RESOLVED");
  });

  test("abort after dispatch returns INDETERMINATE, halts new dispatch, rejects queued, and preserves active until settle", async () => {
    const firstGate = deferred<StorageResult>();
    const calls: string[] = [];
    const coordinator = new DefaultDurableWriteCoordinator({
      submit(op) {
        calls.push(op.operationId);
        return firstGate.promise;
      },
    });
    const controller = new AbortController();
    const p1 = coordinator.dispatch(opWith(1), { signal: controller.signal });
    const p2 = coordinator.dispatch(opWith(2));
    expect(coordinator.status()).toEqual({
      active: true,
      halted: false,
      stopped: false,
      pending: 1,
    });

    controller.abort();
    expect(await p1).toEqual({
      transport: "INDETERMINATE",
      operationId: opWith(1).operationId,
      reasonCode: "SIGNAL_ABORTED_AFTER_DISPATCH",
    });
    expect(await p2).toEqual({
      transport: "NOT_DISPATCHED",
      operationId: opWith(2).operationId,
      reasonCode: "COORDINATOR_HALTED",
    });
    expect(coordinator.status()).toEqual({
      active: true,
      halted: true,
      stopped: false,
      pending: 0,
    });
    expect(await coordinator.dispatch(opWith(3))).toEqual({
      transport: "NOT_DISPATCHED",
      operationId: opWith(3).operationId,
      reasonCode: "COORDINATOR_HALTED",
    });

    let idle = false;
    const idlePromise = coordinator.whenIdle().then(() => {
      idle = true;
    });
    await flushMicrotasks();
    expect(idle).toBe(false);

    firstGate.resolve(makeCommitted(opWith(1), 1));
    await flushMicrotasks();
    await idlePromise;
    expect(idle).toBe(true);
    expect(coordinator.status()).toEqual({
      active: false,
      halted: false,
      stopped: false,
      pending: 0,
    });
    expect(calls).toEqual([opWith(1).operationId]);
  });

  test("timeout after dispatch returns INDETERMINATE, halts, and clears halt only after active settles", async () => {
    const firstGate = deferred<StorageResult>();
    const coordinator = new DefaultDurableWriteCoordinator({
      submit() {
        return firstGate.promise;
      },
    });
    const p1 = coordinator.dispatch(opWith(1), { timeoutMs: 20 });
    const p2 = coordinator.dispatch(opWith(2));

    expect(await p1).toEqual({
      transport: "INDETERMINATE",
      operationId: opWith(1).operationId,
      reasonCode: "TIMEOUT_AFTER_DISPATCH",
    });
    expect(await p2).toEqual({
      transport: "NOT_DISPATCHED",
      operationId: opWith(2).operationId,
      reasonCode: "COORDINATOR_HALTED",
    });
    expect(coordinator.status().halted).toBe(true);
    expect(coordinator.status().active).toBe(true);

    firstGate.resolve(makeCommitted(opWith(1), 1));
    await coordinator.whenIdle();
    await flushMicrotasks();
    expect(coordinator.status()).toEqual({
      active: false,
      halted: false,
      stopped: false,
      pending: 0,
    });
  });

  test("cancellation after RESOLVED does not alter the delivered commit result and does not halt", async () => {
    const coordinator = new DefaultDurableWriteCoordinator({
      submit(op) {
        return Promise.resolve(makeCommitted(op, 11));
      },
    });
    const controller = new AbortController();
    const op = opWith(1);
    const result = await coordinator.dispatch(op, { signal: controller.signal });
    controller.abort();
    await flushMicrotasks();
    expect(result).toEqual({
      transport: "RESOLVED",
      storageResult: makeCommitted(op, 11),
    });
    expect(coordinator.status()).toEqual({
      active: false,
      halted: false,
      stopped: false,
      pending: 0,
    });
  });

  test("synchronous executor throw becomes INDETERMINATE EXECUTOR_THREW and rejects queue without unhandled rejection", async () => {
    const coordinator = new DefaultDurableWriteCoordinator({
      submit() {
        throw new Error("sync boom");
      },
    });
    const p1 = coordinator.dispatch(opWith(1));
    const p2 = coordinator.dispatch(opWith(2));
    expect(await p1).toEqual({
      transport: "INDETERMINATE",
      operationId: opWith(1).operationId,
      reasonCode: "EXECUTOR_THREW",
    });
    expect(await p2).toEqual({
      transport: "NOT_DISPATCHED",
      operationId: opWith(2).operationId,
      reasonCode: "COORDINATOR_HALTED",
    });
    await coordinator.whenIdle();
    expect(coordinator.status()).toEqual({
      active: false,
      halted: false,
      stopped: false,
      pending: 0,
    });
  });

  test("rejected executor promise becomes INDETERMINATE EXECUTOR_REJECTED and rejects queue", async () => {
    const coordinator = new DefaultDurableWriteCoordinator({
      submit() {
        return Promise.reject(new Error("async boom"));
      },
    });
    const p1 = coordinator.dispatch(opWith(1));
    const p2 = coordinator.dispatch(opWith(2));
    expect(await p1).toEqual({
      transport: "INDETERMINATE",
      operationId: opWith(1).operationId,
      reasonCode: "EXECUTOR_REJECTED",
    });
    expect(await p2).toEqual({
      transport: "NOT_DISPATCHED",
      operationId: opWith(2).operationId,
      reasonCode: "COORDINATOR_HALTED",
    });
    await coordinator.whenIdle();
  });

  test("UNKNOWN and CONFLICT StorageResults are returned verbatim and never converted or auto-replayed", async () => {
    const op1 = opWith(1);
    const op2 = opWith(2);
    const op3 = opWith(3);
    const unknown = makeFailure(op1, "UNKNOWN", "UNKNOWN");
    const conflict = makeFailure(op2, "CONFLICT", "CONFLICT");
    const committed = makeCommitted(op3, 4);
    const queue: StorageResult[] = [unknown, conflict, committed];
    let calls = 0;
    const coordinator = new DefaultDurableWriteCoordinator({
      submit() {
        calls++;
        return Promise.resolve(queue.shift()!);
      },
    });

    const r1 = await coordinator.dispatch(op1);
    expect(r1).toEqual({ transport: "RESOLVED", storageResult: unknown });
    if (r1.transport !== "RESOLVED") throw new Error("unexpected");
    expect(r1.storageResult).toEqual(unknown);
    expect(Object.isFrozen(r1.storageResult)).toBe(true);
    expect(calls).toBe(1);
    expect(coordinator.status().halted).toBe(false);

    const r2 = await coordinator.dispatch(op2);
    expect(r2).toEqual({ transport: "RESOLVED", storageResult: conflict });
    if (r2.transport !== "RESOLVED") throw new Error("unexpected");
    expect(r2.storageResult).toEqual(conflict);
    expect(calls).toBe(2);

    const r3 = await coordinator.dispatch(op3);
    expect(r3).toEqual({ transport: "RESOLVED", storageResult: committed });
    expect(calls).toBe(3);
  });

  test("post-commit CURRENT failure is returned verbatim and never becomes COMMITTED acknowledgment", async () => {
    const op = opWith(1);
    const recovery: StorageResult = {
      ok: false,
      status: "RECOVERY_REQUIRED",
      operationId: op.operationId,
      code: "CURRENT_WRITE_FAILED",
      durableStatus: "COMMITTED",
    };
    const coordinator = new DefaultDurableWriteCoordinator({
      submit() {
        return Promise.resolve(recovery);
      },
    });
    const result = await coordinator.dispatch(op);
    expect(result).toEqual({ transport: "RESOLVED", storageResult: recovery });
    if (result.transport !== "RESOLVED") throw new Error("unexpected");
    expect(result.storageResult).toEqual(recovery);
    expect(Object.isFrozen(result.storageResult)).toBe(true);
    expect("status" in result.storageResult && result.storageResult.status).toBe(
      "RECOVERY_REQUIRED",
    );
  });

  test("COMMITTED with mismatched operationId is rejected as INDETERMINATE, never a false COMMITTED acknowledgment", async () => {
    const op = opWith(1);
    const bad = {
      ok: true,
      status: "COMMITTED",
      operationId: opWith(99).operationId,
      ledgerSeq: 1,
    } as StorageResult;
    const coordinator = new DefaultDurableWriteCoordinator({
      submit() {
        return Promise.resolve(bad);
      },
    });
    const p1 = coordinator.dispatch(op);
    const p2 = coordinator.dispatch(opWith(2));
    expect(await p1).toEqual({
      transport: "INDETERMINATE",
      operationId: op.operationId,
      reasonCode: "OPERATION_ID_MISMATCH",
    });
    expect((await p2).transport).toBe("NOT_DISPATCHED");
    await coordinator.whenIdle();
  });

  test("malformed executor result becomes INDETERMINATE INVALID_STORAGE_RESULT", async () => {
    const op = opWith(1);
    const coordinator = new DefaultDurableWriteCoordinator({
      submit() {
        return Promise.resolve({ nope: true } as unknown as StorageResult);
      },
    });
    expect(await coordinator.dispatch(op)).toEqual({
      transport: "INDETERMINATE",
      operationId: op.operationId,
      reasonCode: "INVALID_STORAGE_RESULT",
    });
    await coordinator.whenIdle();
  });

  test("never-settling executor keeps coordinator active after stop and shutdown drain waits", async () => {
    const never = deferred<StorageResult>();
    const coordinator = new DefaultDurableWriteCoordinator({
      submit() {
        return never.promise;
      },
    });
    const p1 = coordinator.dispatch(opWith(1));
    const p2 = coordinator.dispatch(opWith(2));
    coordinator.stopNewDispatch();
    expect(await p2).toEqual({
      transport: "NOT_DISPATCHED",
      operationId: opWith(2).operationId,
      reasonCode: "STOPPED",
    });
    expect(coordinator.status()).toEqual({
      active: true,
      halted: false,
      stopped: true,
      pending: 0,
    });
    let idle = false;
    const idlePromise = coordinator.whenIdle().then(() => {
      idle = true;
    });
    await sleep(15);
    expect(idle).toBe(false);
    never.resolve(makeCommitted(opWith(1), 1));
    expect((await p1).transport).toBe("RESOLVED");
    await idlePromise;
    expect(idle).toBe(true);
    expect(coordinator.status().active).toBe(false);
  });
});
