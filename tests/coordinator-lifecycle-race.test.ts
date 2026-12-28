import { describe, expect, test } from "bun:test";
import { DurableWriteCoordinatorLifecycle } from "../implementation/storage/lifecycle";
import type { StorageResult, TypedStorageOperation } from "../implementation/storage/types";
import { deferred, makeCommitted, makeOperation } from "./test-helpers";

function opWith(n: number): TypedStorageOperation {
  return makeOperation({
    idempotencyKey: `key-${n}`,
    operationId: `op-${n.toString(16).padStart(32, "0")}`,
    requestHash: n.toString(16).padStart(64, "0"),
    key: `logical-${n}`,
  });
}

describe("DurableWriteCoordinatorLifecycle startup/shutdown races", () => {
  test("shutdown requested during asynchronous pre-start check waits for it, refuses dispatch, then releases once and stops", async () => {
    const preStartGate = deferred<void>();
    let releases = 0;
    let brokerCalls = 0;
    const lifecycle = new DurableWriteCoordinatorLifecycle(
      {
        submit(op) {
          brokerCalls++;
          return Promise.resolve(makeCommitted(op, 1));
        },
      },
      {
        lifecyclePort: {
          async releaseWriterSession() {
            releases++;
          },
        },
        async preStartCheck() {
          await preStartGate.promise;
        },
      },
    );
    const startPromise = lifecycle.start();
    expect(lifecycle.lifecycleState()).toBe("STARTING");
    const shutdownPromise = lifecycle.shutdown();
    expect(lifecycle.lifecycleState()).toBe("STARTING");
    await expect(lifecycle.dispatch(opWith(1))).rejects.toMatchObject({
      code: "SYSTEM_NOT_READY",
    });
    expect(releases).toBe(0);

    preStartGate.resolve();
    await startPromise;
    await shutdownPromise;
    expect(releases).toBe(1);
    expect(brokerCalls).toBe(0);
    expect(lifecycle.lifecycleState()).toBe("STOPPED");
    await lifecycle.shutdown();
    expect(releases).toBe(1);
  });

  test("pre-start failure followed by shutdown ends STOPPED without release and start remains refused", async () => {
    let releases = 0;
    const lifecycle = new DurableWriteCoordinatorLifecycle(
      {
        submit() {
          throw new Error("must not run");
        },
      },
      {
        lifecyclePort: {
          releaseWriterSession() {
            releases++;
          },
        },
        preStartCheck() {
          return Promise.reject(new Error("bad startup"));
        },
      },
    );
    await expect(lifecycle.start()).rejects.toMatchObject({
      code: "SYSTEM_NOT_READY",
    });
    expect(lifecycle.lifecycleState()).toBe("HALTED");
    await lifecycle.shutdown();
    expect(lifecycle.lifecycleState()).toBe("STOPPED");
    expect(releases).toBe(0);
    await expect(lifecycle.start()).rejects.toMatchObject({
      code: "INVALID_TRANSITION",
    });
  });

  test("active result is retained during shutdown and never replaced by STOPPED early", async () => {
    const gate = deferred<StorageResult>();
    let releases = 0;
    const lifecycle = new DurableWriteCoordinatorLifecycle(
      {
        submit() {
          return gate.promise;
        },
      },
      {
        lifecyclePort: {
          releaseWriterSession() {
            releases++;
          },
        },
      },
    );
    await lifecycle.start();
    const op = opWith(1);
    const active = lifecycle.dispatch(op);
    const shutdown = lifecycle.shutdown();
    expect(releases).toBe(0);
    expect(lifecycle.lifecycleState()).toBe("DRAINING");
    gate.resolve(makeCommitted(op, 4));
    expect(await active).toEqual({
      transport: "RESOLVED",
      storageResult: makeCommitted(op, 4),
    });
    await shutdown;
    expect(releases).toBe(1);
    expect(lifecycle.lifecycleState()).toBe("STOPPED");
  });
});
