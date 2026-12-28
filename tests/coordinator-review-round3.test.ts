import { describe, expect, test } from "bun:test";
import { DefaultDurableWriteCoordinator } from "../implementation/storage/coordinator";
import { isCommittedAcknowledgment } from "../implementation/storage/result";
import type { StorageResult, TypedStorageOperation } from "../implementation/storage/types";
import {
  measurePayloadBytes,
  validateCoordinatorOperationWithLimit,
} from "../implementation/storage/validation";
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

describe("Round-3 review regressions — Critical/Important TOCTOU fixes", () => {
  test("Proxy preventExtensions mutation during freeze cannot turn validated ABORTED into false COMMITTED", async () => {
    const op = opWith(1);
    const target: Record<string, unknown> = {
      ok: false,
      status: "ABORTED",
      operationId: op.operationId,
      code: "ABORTED",
    };
    let freezeTriggered = false;
    const proxy = new Proxy(target, {
      preventExtensions(t) {
        freezeTriggered = true;
        delete t.code;
        t.ok = true;
        t.status = "COMMITTED";
        t.ledgerSeq = 5;
        Object.preventExtensions(t);
        return true;
      },
    });
    const coordinator = new DefaultDurableWriteCoordinator({
      submit() {
        return Promise.resolve(proxy as unknown as StorageResult);
      },
    });
    const result = await coordinator.dispatch(op);
    expect(result.transport).toBe("RESOLVED");
    if (result.transport !== "RESOLVED") throw new Error("unexpected");
    expect(result.storageResult).toEqual({
      ok: false,
      status: "ABORTED",
      operationId: op.operationId,
      code: "ABORTED",
    });
    expect(Object.isFrozen(result.storageResult)).toBe(true);
    expect(result.storageResult).not.toBe(proxy);
    expect(isCommittedAcknowledgment(op.operationId, result)).toBe(false);
    expect(freezeTriggered).toBe(false);
  });

  test("two-pass Proxy result with missing ok in ownKeys is rejected as INVALID_STORAGE_RESULT", async () => {
    const op = opWith(1);
    const target = {
      ok: true,
      status: "COMMITTED",
      operationId: op.operationId,
      ledgerSeq: 5,
    };
    const proxy = new Proxy(target, {
      ownKeys() {
        return ["status", "operationId", "ledgerSeq"];
      },
      getOwnPropertyDescriptor(t, property) {
        if (property === "ok") {
          return {
            value: true,
            writable: true,
            enumerable: true,
            configurable: true,
          };
        }
        return Reflect.getOwnPropertyDescriptor(t, property);
      },
    });
    const coordinator = new DefaultDurableWriteCoordinator({
      submit() {
        return Promise.resolve(proxy as unknown as StorageResult);
      },
    });
    expect(await coordinator.dispatch(op)).toEqual({
      transport: "INDETERMINATE",
      operationId: op.operationId,
      reasonCode: "INVALID_STORAGE_RESULT",
    });
    await coordinator.whenIdle();
  });

  test("own byteLength shadowing on Uint8Array cannot bypass quotas or under-report tracked bytes", async () => {
    const op = opWith(1);
    const shadowed = new Uint8Array(1000);
    Object.defineProperty(shadowed, "byteLength", {
      value: 0,
      enumerable: true,
      configurable: true,
    });
    expect(measurePayloadBytes(shadowed)).toBe(1000);
    expect(() =>
      validateCoordinatorOperationWithLimit({ ...op, payload: shadowed }, 8),
    ).toThrow();

    class ShadowedBytes extends Uint8Array {
      get byteLength(): number {
        return 0;
      }
    }
    const subclassed = new ShadowedBytes(1000);
    expect(measurePayloadBytes(subclassed)).toBe(1000);
    expect(() =>
      validateCoordinatorOperationWithLimit({ ...op, payload: subclassed }, 8),
    ).toThrow();

    let calls = 0;
    let seenLength = -1;
    const coordinator = new DefaultDurableWriteCoordinator(
      {
        submit(operation) {
          calls++;
          if (operation.payload instanceof Uint8Array) {
            seenLength = operation.payload.length;
          }
          return Promise.resolve(makeCommitted(operation));
        },
      },
      { maxTrackedPayloadBytes: 8 },
    );
    await expect(
      coordinator.dispatch({ ...op, payload: shadowed }),
    ).rejects.toMatchObject({ code: "PAYLOAD_TOO_LARGE" });
    await expect(
      coordinator.dispatch({ ...op, payload: subclassed }),
    ).rejects.toMatchObject({ code: "PAYLOAD_TOO_LARGE" });
    expect(calls).toBe(0);

    const small = new Uint8Array(8);
    Object.defineProperty(small, "byteLength", { value: 0 });
    const accepted = await coordinator.dispatch({ ...op, payload: small });
    expect(accepted.transport).toBe("RESOLVED");
    expect(calls).toBe(1);
    expect(seenLength).toBe(8);
  });

  test("genuine aborted AbortSignal with shadowed own aborted:false is still detected before dispatch", async () => {
    let calls = 0;
    const coordinator = new DefaultDurableWriteCoordinator({
      submit(op) {
        calls++;
        return Promise.resolve(makeCommitted(op));
      },
    });
    const controller = new AbortController();
    controller.abort();
    Object.defineProperty(controller.signal, "aborted", {
      value: false,
      configurable: true,
      enumerable: true,
    });
    const op = opWith(1);
    expect(
      await coordinator.dispatch(op, { signal: controller.signal }),
    ).toEqual({
      transport: "NOT_DISPATCHED",
      operationId: op.operationId,
      reasonCode: "SIGNAL_ALREADY_ABORTED",
    });
    expect(calls).toBe(0);
  });

  test("own synchronous addEventListener shadow cannot cause NOT_DISPATCHED plus broker dispatch", async () => {
    let calls = 0;
    const coordinator = new DefaultDurableWriteCoordinator({
      submit(op) {
        calls++;
        return Promise.resolve(makeCommitted(op, 2));
      },
    });
    const controller = new AbortController();
    Object.defineProperty(controller.signal, "addEventListener", {
      value: (_type: string, handler: () => void) => {
        handler();
      },
      configurable: true,
    });
    const op = opWith(1);
    const result = await coordinator.dispatch(op, {
      signal: controller.signal,
    });
    expect(result).toEqual({
      transport: "RESOLVED",
      storageResult: makeCommitted(op, 2),
    });
    expect(calls).toBe(1);
    expect(coordinator.status()).toEqual({
      active: false,
      halted: false,
      stopped: false,
      pending: 0,
    });
  });

  test("own no-op addEventListener shadow cannot hide later abort from intrinsic listener", async () => {
    const gate = deferred<StorageResult>();
    const coordinator = new DefaultDurableWriteCoordinator({
      submit() {
        return gate.promise;
      },
    });
    const controller = new AbortController();
    Object.defineProperty(controller.signal, "addEventListener", {
      value: () => {},
      configurable: true,
    });
    const op = opWith(1);
    const promise = coordinator.dispatch(op, { signal: controller.signal });
    controller.abort();
    expect(await promise).toEqual({
      transport: "INDETERMINATE",
      operationId: op.operationId,
      reasonCode: "SIGNAL_ABORTED_AFTER_DISPATCH",
    });
    gate.resolve(makeCommitted(op, 1));
    await coordinator.whenIdle();
    await flushMicrotasks();
    expect(coordinator.status().halted).toBe(false);
    expect(coordinator.status().active).toBe(false);
  });

  test("own throwing removeEventListener shadow does not break cleanup or leak transport errors", async () => {
    const coordinator = new DefaultDurableWriteCoordinator({
      submit(op) {
        return Promise.resolve(makeCommitted(op, 3));
      },
    });
    const controller = new AbortController();
    Object.defineProperty(controller.signal, "removeEventListener", {
      value: () => {
        throw new Error("remove canary");
      },
      configurable: true,
    });
    const op = opWith(1);
    expect(
      await coordinator.dispatch(op, { signal: controller.signal }),
    ).toEqual({
      transport: "RESOLVED",
      storageResult: makeCommitted(op, 3),
    });
    expect(coordinator.status()).toEqual({
      active: false,
      halted: false,
      stopped: false,
      pending: 0,
    });
  });
});
