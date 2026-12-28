import { describe, expect, test } from "bun:test";
import { DefaultDurableWriteCoordinator } from "../implementation/storage/coordinator";
import type { StorageResult } from "../implementation/storage/types";
import {
  deferred,
  flushMicrotasks,
  makeCommitted,
  makeOperation,
} from "./test-helpers";

describe("DurableWriteCoordinator completion/cancellation and shutdown races", () => {
  test("broker result already resolved before synchronous abort wins as RESOLVED", async () => {
    const gate = deferred<StorageResult>();
    const coordinator = new DefaultDurableWriteCoordinator({
      submit() {
        return gate.promise;
      },
    });
    const controller = new AbortController();
    const op = makeOperation();
    const promise = coordinator.dispatch(op, { signal: controller.signal });
    gate.resolve(makeCommitted(op, 8));
    controller.abort();
    expect(await promise).toEqual({
      transport: "RESOLVED",
      storageResult: makeCommitted(op, 8),
    });
    await flushMicrotasks();
    expect(coordinator.status()).toEqual({
      active: false,
      halted: false,
      stopped: false,
      pending: 0,
    });
  });

  test("broker result already resolved before synchronous stopNewDispatch still returns RESOLVED", async () => {
    const gate = deferred<StorageResult>();
    const coordinator = new DefaultDurableWriteCoordinator({
      submit() {
        return gate.promise;
      },
    });
    const op = makeOperation();
    const promise = coordinator.dispatch(op);
    gate.resolve(makeCommitted(op, 9));
    coordinator.stopNewDispatch();
    expect(await promise).toEqual({
      transport: "RESOLVED",
      storageResult: makeCommitted(op, 9),
    });
    expect(coordinator.status()).toEqual({
      active: false,
      halted: false,
      stopped: true,
      pending: 0,
    });
  });

  test("coordinator exposes no public snapshot or restore methods", () => {
    const coordinator = new DefaultDurableWriteCoordinator({
      submit() {
        throw new Error("unused");
      },
    }) as unknown as Record<string, unknown>;
    expect("snapshot" in coordinator).toBe(false);
    expect("restore" in coordinator).toBe(false);
  });

  test("preconditions are preserved in the validated operation snapshot and frozen", async () => {
    let seenPreconditions: unknown;
    let seenFrozen = false;
    const coordinator = new DefaultDurableWriteCoordinator({
      submit(op) {
        seenPreconditions = op.preconditions;
        seenFrozen = Object.isFrozen(op.preconditions);
        return Promise.resolve(makeCommitted(op, 1));
      },
    });
    const op = makeOperation({
      preconditions: {
        expectedVersion: 2,
        expectedExists: true,
        expectedBlobSha256: "a".repeat(64),
        expectedSize: 10,
      },
    });
    const result = await coordinator.dispatch(op);
    expect(result.transport).toBe("RESOLVED");
    expect(seenPreconditions).toEqual({
      expectedVersion: 2,
      expectedExists: true,
      expectedBlobSha256: "a".repeat(64),
      expectedSize: 10,
    });
    expect(seenFrozen).toBe(true);
  });

  test("maxQueueLength 0 permits the single active dispatch and rejects any queued admission", async () => {
    const gate = deferred<StorageResult>();
    const coordinator = new DefaultDurableWriteCoordinator(
      {
        submit() {
          return gate.promise;
        },
      },
      { maxQueueLength: 0 },
    );
    const op1 = makeOperation();
    const p1 = coordinator.dispatch(op1);
    await expect(
      coordinator.dispatch(
        makeOperation({
          idempotencyKey: "key-2",
          operationId: `op-${"2".repeat(32)}`,
          requestHash: "2".repeat(64),
          key: "logical-2",
        }),
      ),
    ).rejects.toMatchObject({ code: "QUEUE_FULL" });
    gate.resolve(makeCommitted(op1, 1));
    expect((await p1).transport).toBe("RESOLVED");
    await coordinator.whenIdle();
  });
});
