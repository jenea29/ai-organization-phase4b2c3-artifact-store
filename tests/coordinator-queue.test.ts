import { describe, expect, test } from "bun:test";
import { DefaultDurableWriteCoordinator } from "../implementation/storage/coordinator";
import type { StorageResult, TypedStorageOperation } from "../implementation/storage/types";
import {
  deferred,
  flushMicrotasks,
  makeCommitted,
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

describe("DurableWriteCoordinator queue semantics", () => {
  test("dispatches FIFO with at most one active broker call", async () => {
    const gates = new Map<string, Deferred<StorageResult>>();
    const calls: string[] = [];
    let activeCalls = 0;
    let maxActive = 0;
    const coordinator = new DefaultDurableWriteCoordinator({
      submit(op) {
        calls.push(op.operationId);
        activeCalls++;
        maxActive = Math.max(maxActive, activeCalls);
        const gate = deferred<StorageResult>();
        gates.set(op.operationId, gate);
        return gate.promise.finally(() => {
          activeCalls--;
        });
      },
    });

    const ops = [opWith(1), opWith(2), opWith(3)];
    const promises = ops.map((op) => coordinator.dispatch(op));
    expect(calls).toEqual([ops[0]!.operationId]);
    expect(coordinator.status()).toEqual({
      active: true,
      halted: false,
      stopped: false,
      pending: 2,
    });

    gates.get(ops[0]!.operationId)!.resolve(makeCommitted(ops[0]!, 1));
    await flushMicrotasks();
    expect(calls).toEqual([ops[0]!.operationId, ops[1]!.operationId]);
    expect(coordinator.status().pending).toBe(1);

    gates.get(ops[1]!.operationId)!.resolve(makeCommitted(ops[1]!, 2));
    await flushMicrotasks();
    expect(calls).toEqual([ops[0]!.operationId, ops[1]!.operationId, ops[2]!.operationId]);

    gates.get(ops[2]!.operationId)!.resolve(makeCommitted(ops[2]!, 3));
    const results = await Promise.all(promises);
    for (const result of results) expect(result.transport).toBe("RESOLVED");
    expect(maxActive).toBe(1);
    expect(calls).toEqual([ops[0]!.operationId, ops[1]!.operationId, ops[2]!.operationId]);
    expect(coordinator.status()).toEqual({
      active: false,
      halted: false,
      stopped: false,
      pending: 0,
    });
  });

  test("rejects admission with QUEUE_FULL without inserting or dispatching when pending capacity is full", async () => {
    const firstGate = deferred<StorageResult>();
    const calls: string[] = [];
    const coordinator = new DefaultDurableWriteCoordinator(
      {
        submit(op) {
          calls.push(op.operationId);
          if (calls.length === 1) return firstGate.promise;
          return Promise.resolve(makeCommitted(op));
        },
      },
      { maxQueueLength: 2 },
    );

    const p1 = coordinator.dispatch(opWith(1));
    const p2 = coordinator.dispatch(opWith(2));
    const p3 = coordinator.dispatch(opWith(3));
    expect(coordinator.status().pending).toBe(2);

    await expect(coordinator.dispatch(opWith(4))).rejects.toMatchObject({
      code: "QUEUE_FULL",
    });
    expect(calls).toEqual([opWith(1).operationId]);
    expect(coordinator.status().pending).toBe(2);

    coordinator.stopNewDispatch();
    const r2 = await p2;
    const r3 = await p3;
    expect(r2.transport).toBe("NOT_DISPATCHED");
    expect(r3.transport).toBe("NOT_DISPATCHED");
    firstGate.resolve(makeCommitted(opWith(1)));
    expect((await p1).transport).toBe("RESOLVED");
    await coordinator.whenIdle();
  });

  test("stopNewDispatch rejects pending and future dispatch permanently while active result is preserved", async () => {
    const firstGate = deferred<StorageResult>();
    const calls: string[] = [];
    const coordinator = new DefaultDurableWriteCoordinator({
      submit(op) {
        calls.push(op.operationId);
        return calls.length === 1 ? firstGate.promise : Promise.resolve(makeCommitted(op));
      },
    });

    const p1 = coordinator.dispatch(opWith(1));
    const p2 = coordinator.dispatch(opWith(2));
    const p3 = coordinator.dispatch(opWith(3));

    let idleResolved = false;
    const idle = coordinator.whenIdle().then(() => {
      idleResolved = true;
    });

    coordinator.stopNewDispatch();
    coordinator.stopNewDispatch();
    expect(coordinator.status()).toEqual({
      active: true,
      halted: false,
      stopped: true,
      pending: 0,
    });

    expect(await p2).toEqual({
      transport: "NOT_DISPATCHED",
      operationId: opWith(2).operationId,
      reasonCode: "STOPPED",
    });
    expect(await p3).toEqual({
      transport: "NOT_DISPATCHED",
      operationId: opWith(3).operationId,
      reasonCode: "STOPPED",
    });
    expect(await coordinator.dispatch(opWith(4))).toEqual({
      transport: "NOT_DISPATCHED",
      operationId: opWith(4).operationId,
      reasonCode: "STOPPED",
    });
    expect(calls).toEqual([opWith(1).operationId]);

    await flushMicrotasks();
    expect(idleResolved).toBe(false);
    firstGate.resolve(makeCommitted(opWith(1), 9));
    expect(await p1).toEqual({
      transport: "RESOLVED",
      storageResult: makeCommitted(opWith(1), 9),
    });
    await idle;
    expect(idleResolved).toBe(true);
    expect(coordinator.status()).toEqual({
      active: false,
      halted: false,
      stopped: true,
      pending: 0,
    });
    expect(await coordinator.dispatch(opWith(5))).toEqual({
      transport: "NOT_DISPATCHED",
      operationId: opWith(5).operationId,
      reasonCode: "STOPPED",
    });
  });

  test("stopNewDispatch before start leaves coordinator stopped and idle", async () => {
    let calls = 0;
    const coordinator = new DefaultDurableWriteCoordinator({
      submit() {
        calls++;
        return Promise.resolve(makeCommitted(opWith(1)));
      },
    });
    coordinator.stopNewDispatch();
    await coordinator.whenIdle();
    expect(coordinator.status()).toEqual({
      active: false,
      halted: false,
      stopped: true,
      pending: 0,
    });
    expect(await coordinator.dispatch(opWith(1))).toEqual({
      transport: "NOT_DISPATCHED",
      operationId: opWith(1).operationId,
      reasonCode: "STOPPED",
    });
    expect(calls).toBe(0);
  });
});
