import { describe, expect, test } from "bun:test";
import {
  DefaultDurableWriteCoordinator,
  type WriteBrokerPort,
} from "../implementation/storage/coordinator";
import type { StorageResult, TypedStorageOperation } from "../implementation/storage/types";
import { makeCommitted, makeOperation } from "./test-helpers";

function brokerReturning(result: StorageResult): {
  broker: WriteBrokerPort;
  seen: TypedStorageOperation[];
} {
  const seen: TypedStorageOperation[] = [];
  return {
    broker: {
      submit(op) {
        seen.push(op);
        return Promise.resolve(result);
      },
    },
    seen,
  };
}

describe("DurableWriteCoordinator v2 contract", () => {
  test("dispatch resolves RESOLVED with the storage result verbatim and preserves identity fields", async () => {
    const op = makeOperation();
    const expected = makeCommitted(op, 7);
    const { broker, seen } = brokerReturning(expected);
    const coordinator = new DefaultDurableWriteCoordinator(broker);

    const result = await coordinator.dispatch(op);

    expect(result.transport).toBe("RESOLVED");
    if (result.transport !== "RESOLVED") throw new Error("unexpected transport");
    expect(result.storageResult).toEqual(expected);
    expect(Object.isFrozen(result.storageResult)).toBe(true);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.operationId).toBe(op.operationId);
    expect(seen[0]!.idempotencyKey).toBe(op.idempotencyKey);
    expect(seen[0]!.requestHash).toBe(op.requestHash);
    expect(seen[0]!.payload).toEqual(op.payload);
  });

  test("invalid operation is rejected before queue admission and never reaches the broker", async () => {
    let calls = 0;
    const coordinator = new DefaultDurableWriteCoordinator({
      submit() {
        calls++;
        return Promise.resolve(makeCommitted(makeOperation()));
      },
    });

    const bad = { ...makeOperation(), sql: "DELETE FROM operations" };
    await expect(coordinator.dispatch(bad as never)).rejects.toMatchObject({
      code: "INVALID_REQUEST",
    });

    expect(calls).toBe(0);
    expect(coordinator.status()).toEqual({
      active: false,
      halted: false,
      stopped: false,
      pending: 0,
    });
  });

  test("initial status is idle and whenIdle resolves immediately", async () => {
    const coordinator = new DefaultDurableWriteCoordinator({
      submit() {
        throw new Error("must not be called");
      },
    });

    expect(coordinator.status()).toEqual({
      active: false,
      halted: false,
      stopped: false,
      pending: 0,
    });
    await coordinator.whenIdle();
  });
});
