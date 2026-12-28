import { describe, expect, test } from "bun:test";
import { DefaultDurableWriteCoordinator } from "../implementation/storage/coordinator";
import type { StorageResult, TypedStorageOperation } from "../implementation/storage/types";
import {
  deferred,
  flushMicrotasks,
  makeCommitted,
  makeFailure,
  makeOperation,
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

function withHex(n: number): string {
  return n.toString(16).padStart(32, "0");
}

describe("DurableWriteCoordinator idempotency and concurrency", () => {
  test("rejects reuse of an in-flight Operation ID for a different operation before queue admission", async () => {
    const firstGate = deferred<StorageResult>();
    const calls: string[] = [];
    const coordinator = new DefaultDurableWriteCoordinator({
      submit(op) {
        calls.push(op.operationId);
        return firstGate.promise;
      },
    });
    const op1 = opWith(1);
    const p1 = coordinator.dispatch(op1);
    const collision = {
      ...op1,
      idempotencyKey: "different-key",
      requestHash: "c".repeat(64),
    };
    await expect(coordinator.dispatch(collision)).rejects.toMatchObject({
      code: "DUPLICATE_OPERATION_ID",
    });
    expect(calls).toEqual([op1.operationId]);
    expect(coordinator.status().pending).toBe(0);
    firstGate.resolve(makeCommitted(op1, 1));
    expect((await p1).transport).toBe("RESOLVED");
  });

  test("rejects reuse of an in-flight idempotency key with a different Operation ID", async () => {
    const firstGate = deferred<StorageResult>();
    let calls = 0;
    const coordinator = new DefaultDurableWriteCoordinator({
      submit() {
        calls++;
        return firstGate.promise;
      },
    });
    const op1 = opWith(1);
    const p1 = coordinator.dispatch(op1);
    const collision = {
      ...op1,
      operationId: `op-${withHex(2)}`,
      requestHash: "d".repeat(64),
    };
    await expect(coordinator.dispatch(collision)).rejects.toMatchObject({
      code: "IDEMPOTENCY_CONFLICT",
    });
    expect(calls).toBe(1);
    firstGate.resolve(makeCommitted(op1, 1));
    expect((await p1).transport).toBe("RESOLVED");
  });

  test("rejects reused Operation ID plus key with a different requestHash", async () => {
    const firstGate = deferred<StorageResult>();
    const coordinator = new DefaultDurableWriteCoordinator({
      submit() {
        return firstGate.promise;
      },
    });
    const op1 = opWith(1);
    const p1 = coordinator.dispatch(op1);
    await expect(
      coordinator.dispatch({ ...op1, requestHash: "e".repeat(64) }),
    ).rejects.toMatchObject({ code: "DUPLICATE_OPERATION_ID" });
    firstGate.resolve(makeCommitted(op1, 1));
    expect((await p1).transport).toBe("RESOLVED");
  });

  test("after completion the coordinator does not cache or replay: retry reaches WriteBroker and conflict result is verbatim", async () => {
    const op1 = opWith(1);
    const conflict = makeFailure(op1, "REJECTED", "IDEMPOTENCY_CONFLICT");
    let calls = 0;
    const coordinator = new DefaultDurableWriteCoordinator({
      submit(op) {
        calls++;
        if (calls === 1) return Promise.resolve(makeCommitted(op, 1));
        return Promise.resolve(conflict);
      },
    });
    const first = await coordinator.dispatch(op1);
    expect(first.transport).toBe("RESOLVED");
    const retry = await coordinator.dispatch({ ...op1, requestHash: "f".repeat(64) });
    expect(calls).toBe(2);
    expect(retry).toEqual({ transport: "RESOLVED", storageResult: conflict });
    if (retry.transport !== "RESOLVED") throw new Error("unexpected");
    expect(retry.storageResult).toEqual(conflict);
  });

  test("multiple callers with the same operation are serialized and receive the durable idempotent result", async () => {
    const op1 = opWith(1);
    const stored = makeCommitted(op1, 3);
    const gate = deferred<void>();
    let calls = 0;
    let active = 0;
    let maxActive = 0;
    const coordinator = new DefaultDurableWriteCoordinator({
      async submit() {
        calls++;
        active++;
        maxActive = Math.max(maxActive, active);
        try {
          if (calls === 1) await gate.promise;
          return stored;
        } finally {
          active--;
        }
      },
    });

    const p1 = coordinator.dispatch(op1);
    const p2 = coordinator.dispatch(op1);
    const p3 = coordinator.dispatch(op1);
    expect(coordinator.status().pending).toBe(2);
    gate.resolve();
    const results = await Promise.all([p1, p2, p3]);
    expect(calls).toBe(3);
    expect(maxActive).toBe(1);
    for (const result of results) {
      expect(result.transport).toBe("RESOLVED");
      if (result.transport !== "RESOLVED") throw new Error("unexpected");
      expect(result.storageResult).toEqual(stored);
      expect(Object.isFrozen(result.storageResult)).toBe(true);
    }
    expect(coordinator.status().pending).toBe(0);
  });

  test("concurrent admissions are FIFO with one active execution and no lost items", async () => {
    const ops = Array.from({ length: 20 }, (_, i) => opWith(i + 1));
    const order: string[] = [];
    let active = 0;
    let maxActive = 0;
    const coordinator = new DefaultDurableWriteCoordinator({
      async submit(op) {
        order.push(op.operationId);
        active++;
        maxActive = Math.max(maxActive, active);
        await Promise.resolve();
        active--;
        return makeCommitted(op, order.length);
      },
    });
    const results = await Promise.all(ops.map((op) => coordinator.dispatch(op)));
    expect(maxActive).toBe(1);
    expect(order).toEqual(ops.map((op) => op.operationId));
    expect(results.every((r) => r.transport === "RESOLVED")).toBe(true);
    expect(coordinator.status()).toEqual({
      active: false,
      halted: false,
      stopped: false,
      pending: 0,
    });
  });

  test("bounded queue saturates at maxQueueLength without dispatching the rejected item", async () => {
    const firstGate = deferred<StorageResult>();
    const order: string[] = [];
    const coordinator = new DefaultDurableWriteCoordinator(
      {
        submit(op) {
          order.push(op.operationId);
          if (order.length === 1) return firstGate.promise;
          return Promise.resolve(makeCommitted(op, order.length));
        },
      },
      { maxQueueLength: 100 },
    );
    const ops = Array.from({ length: 102 }, (_, i) => opWith(i + 1));
    const first = coordinator.dispatch(ops[0]!);
    const queuedPromises = ops.slice(1, 101).map((op) => coordinator.dispatch(op));
    expect(coordinator.status().pending).toBe(100);
    await expect(coordinator.dispatch(ops[101]!)).rejects.toMatchObject({
      code: "QUEUE_FULL",
    });
    expect(order).toEqual([ops[0]!.operationId]);

    firstGate.resolve(makeCommitted(ops[0]!, 1));
    const all = await Promise.all([first, ...queuedPromises]);
    expect(all.every((r) => r.transport === "RESOLVED")).toBe(true);
    expect(order).toHaveLength(101);
    expect(order).toEqual(ops.slice(0, 101).map((op) => op.operationId));
    await coordinator.whenIdle();
  });

  test("cancellation during shutdown resolves active as INDETERMINATE and preserves permanent stopped state", async () => {
    const gate = deferred<StorageResult>();
    const coordinator = new DefaultDurableWriteCoordinator({
      submit() {
        return gate.promise;
      },
    });
    const controller = new AbortController();
    const op1 = opWith(1);
    const p1 = coordinator.dispatch(op1, { signal: controller.signal });
    const p2 = coordinator.dispatch(opWith(2));
    coordinator.stopNewDispatch();
    expect((await p2).transport).toBe("NOT_DISPATCHED");
    controller.abort();
    expect(await p1).toEqual({
      transport: "INDETERMINATE",
      operationId: op1.operationId,
      reasonCode: "SIGNAL_ABORTED_AFTER_DISPATCH",
    });
    expect(coordinator.status()).toEqual({
      active: true,
      halted: true,
      stopped: true,
      pending: 0,
    });
    gate.resolve(makeCommitted(op1, 1));
    await coordinator.whenIdle();
    await flushMicrotasks();
    expect(coordinator.status()).toEqual({
      active: false,
      halted: false,
      stopped: true,
      pending: 0,
    });
    expect(await coordinator.dispatch(opWith(3))).toEqual({
      transport: "NOT_DISPATCHED",
      operationId: opWith(3).operationId,
      reasonCode: "STOPPED",
    });
  });

  test("repeated abort events do not double-settle or corrupt queue state", async () => {
    const gate = deferred<StorageResult>();
    let calls = 0;
    const coordinator = new DefaultDurableWriteCoordinator({
      submit(op) {
        calls++;
        if (calls === 1) return gate.promise;
        return Promise.resolve(makeCommitted(op));
      },
    });
    const controller = new AbortController();
    const p1 = coordinator.dispatch(opWith(1), { signal: controller.signal });
    const p2 = coordinator.dispatch(opWith(2));
    controller.abort();
    controller.abort();
    expect((await p1).transport).toBe("INDETERMINATE");
    expect((await p2).transport).toBe("NOT_DISPATCHED");
    gate.resolve(makeCommitted(opWith(1), 1));
    await coordinator.whenIdle();
    const r3 = await coordinator.dispatch(opWith(3));
    expect(r3.transport).toBe("RESOLVED");
  });
});
