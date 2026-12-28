import { describe, expect, test } from "bun:test";
import { DefaultDurableWriteCoordinator } from "../implementation/storage/coordinator";
import type { StorageResult, TypedStorageOperation } from "../implementation/storage/types";
import {
  deferred,
  flushMicrotasks,
  makeCommitted,
  makeOperation,
} from "./test-helpers";

function opWith(n: number): TypedStorageOperation {
  return makeOperation({
    idempotencyKey: `key-${n}`,
    operationId: `op-${n.toString(16).padStart(32, "0")}`,
    requestHash: n.toString(16).padStart(64, "0"),
    key: `logical-${n}`,
  });
}

describe("DurableWriteCoordinator bounded resource behavior", () => {
  test("bounded large queue (250 pending) saturates predictably and drains in FIFO order", async () => {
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
      { maxQueueLength: 250 },
    );
    const first = coordinator.dispatch(opWith(1));
    const queued: Promise<unknown>[] = [];
    for (let i = 2; i <= 251; i++) {
      queued.push(coordinator.dispatch(opWith(i)));
    }
    expect(coordinator.status()).toEqual({
      active: true,
      halted: false,
      stopped: false,
      pending: 250,
    });
    await expect(coordinator.dispatch(opWith(252))).rejects.toMatchObject({
      code: "QUEUE_FULL",
    });
    expect(order).toEqual([opWith(1).operationId]);

    firstGate.resolve(makeCommitted(opWith(1), 1));
    const results = await Promise.all([first, ...queued]);
    expect(results.every((r: any) => r.transport === "RESOLVED")).toBe(true);
    expect(order).toHaveLength(251);
    expect(order).toEqual(Array.from({ length: 251 }, (_, i) => opWith(i + 1).operationId));
    await coordinator.whenIdle();
    expect(coordinator.status().pending).toBe(0);
  });

  test("tracked payload byte quota rejects oversized single operations and bounds total queued snapshots", async () => {
    const gate = deferred<StorageResult>();
    const calls: string[] = [];
    const coordinator = new DefaultDurableWriteCoordinator(
      {
        submit(op) {
          calls.push(op.operationId);
          if (calls.length === 1) return gate.promise;
          return Promise.resolve(makeCommitted(op));
        },
      },
      { maxQueueLength: 10, maxTrackedPayloadBytes: 8 },
    );
    const oversized = makeOperation({
      idempotencyKey: "oversized",
      operationId: `op-${"a".repeat(32)}`,
      requestHash: "a".repeat(64),
      key: "oversized-key",
      payload: new Uint8Array(9),
    });
    await expect(coordinator.dispatch(oversized)).rejects.toMatchObject({
      code: "PAYLOAD_TOO_LARGE",
    });
    expect(calls).toEqual([]);

    const op1 = makeOperation({
      idempotencyKey: "quota-1",
      operationId: `op-${"b".repeat(32)}`,
      requestHash: "b".repeat(64),
      key: "quota-key-1",
      payload: new Uint8Array(8),
    });
    const p1 = coordinator.dispatch(op1);
    await expect(
      coordinator.dispatch(
        makeOperation({
          idempotencyKey: "quota-2",
          operationId: `op-${"c".repeat(32)}`,
          requestHash: "c".repeat(64),
          key: "quota-key-2",
          payload: new Uint8Array(1),
        }),
      ),
    ).rejects.toMatchObject({ code: "QUEUE_FULL" });
    expect(calls).toEqual([op1.operationId]);
    gate.resolve(makeCommitted(op1, 1));
    expect((await p1).transport).toBe("RESOLVED");

    const op3 = makeOperation({
      idempotencyKey: "quota-3",
      operationId: `op-${"d".repeat(32)}`,
      requestHash: "d".repeat(64),
      key: "quota-key-3",
      payload: new Uint8Array(8),
    });
    expect((await coordinator.dispatch(op3)).transport).toBe("RESOLVED");
  });

  test("repeated pre-dispatch abort storm removes only cancelled queued items and keeps FIFO survivors", async () => {
    const firstGate = deferred<StorageResult>();
    const order: string[] = [];
    const coordinator = new DefaultDurableWriteCoordinator(
      {
        submit(op) {
          order.push(op.operationId);
          if (order.length === 1) return firstGate.promise;
          return Promise.resolve(makeCommitted(op));
        },
      },
      { maxQueueLength: 200 },
    );
    const first = coordinator.dispatch(opWith(1));
    const controllersToAbort: AbortController[] = [];
    const promises: Promise<unknown>[] = [];
    const expectedSurvivors: string[] = [];
    for (let i = 2; i <= 101; i++) {
      const controller = new AbortController();
      const op = opWith(i);
      promises.push(coordinator.dispatch(op, { signal: controller.signal }));
      if (i % 2 === 0) {
        controllersToAbort.push(controller);
      } else {
        expectedSurvivors.push(op.operationId);
      }
    }
    for (const controller of controllersToAbort) controller.abort();
    expect(coordinator.status()).toEqual({
      active: true,
      halted: false,
      stopped: false,
      pending: 50,
    });
    firstGate.resolve(makeCommitted(opWith(1), 1));
    const results = await Promise.all([first, ...promises]);
    const notDispatched = results.filter((r: any) => r.transport === "NOT_DISPATCHED");
    expect(notDispatched).toHaveLength(50);
    expect(order).toEqual([opWith(1).operationId, ...expectedSurvivors]);
    await flushMicrotasks();
    expect(coordinator.status().pending).toBe(0);
  });
});
