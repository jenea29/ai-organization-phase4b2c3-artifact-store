import { describe, expect, test } from "bun:test";
import { DurableWriteCoordinatorLifecycle } from "../implementation/storage/lifecycle";
import type { StorageResult, TypedStorageOperation } from "../implementation/storage/types";
import {
  deferred,
  flushMicrotasks,
  makeCommitted,
  makeOperation,
  sleep,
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

function lifecyclePort(options: { failRelease?: boolean } = {}) {
  let releases = 0;
  return {
    port: {
      releaseWriterSession() {
        releases++;
        if (options.failRelease) {
          return Promise.reject(new Error("release failed"));
        }
        return Promise.resolve();
      },
    },
    releases: () => releases,
  };
}

describe("DurableWriteCoordinatorLifecycle", () => {
  test("starts in CREATED, refuses dispatch before start, and enters STARTING then RUNNING only after pre-start check", async () => {
    let preStartCalls = 0;
    let brokerCalls = 0;
    const gate = deferred<void>();
    const { port } = lifecyclePort();
    const lifecycle = new DurableWriteCoordinatorLifecycle(
      {
        submit(op) {
          brokerCalls++;
          return Promise.resolve(makeCommitted(op, 1));
        },
      },
      {
        lifecyclePort: port,
        async preStartCheck() {
          preStartCalls++;
          await gate.promise;
        },
      },
    );

    expect(lifecycle.lifecycleState()).toBe("CREATED");
    await expect(lifecycle.dispatch(opWith(1))).rejects.toMatchObject({
      code: "SYSTEM_NOT_READY",
    });
    expect(brokerCalls).toBe(0);

    const startPromise = lifecycle.start();
    expect(lifecycle.lifecycleState()).toBe("STARTING");
    expect(preStartCalls).toBe(1);
    await expect(lifecycle.dispatch(opWith(1))).rejects.toMatchObject({
      code: "SYSTEM_NOT_READY",
    });
    await expect(lifecycle.start()).rejects.toMatchObject({
      code: "INVALID_TRANSITION",
    });
    expect(brokerCalls).toBe(0);

    gate.resolve();
    await startPromise;
    expect(lifecycle.lifecycleState()).toBe("RUNNING");
    const result = await lifecycle.dispatch(opWith(1));
    expect(result.transport).toBe("RESOLVED");
    expect(brokerCalls).toBe(1);
  });

  test("double start while RUNNING and start after STOPPED are refused permanently", async () => {
    const { port } = lifecyclePort();
    const lifecycle = new DurableWriteCoordinatorLifecycle(
      {
        submit(op) {
          return Promise.resolve(makeCommitted(op, 1));
        },
      },
      { lifecyclePort: port },
    );
    await lifecycle.start();
    expect(lifecycle.lifecycleState()).toBe("RUNNING");
    await expect(lifecycle.start()).rejects.toMatchObject({
      code: "INVALID_TRANSITION",
    });
    expect(lifecycle.lifecycleState()).toBe("RUNNING");
    await lifecycle.shutdown();
    expect(lifecycle.lifecycleState()).toBe("STOPPED");
    await expect(lifecycle.start()).rejects.toMatchObject({
      code: "INVALID_TRANSITION",
    });
    expect(lifecycle.lifecycleState()).toBe("STOPPED");
  });

  test("pre-start check failure enters HALTED and prevents dispatch", async () => {
    const { port } = lifecyclePort();
    const lifecycle = new DurableWriteCoordinatorLifecycle(
      {
        submit() {
          throw new Error("must not be called");
        },
      },
      {
        lifecyclePort: port,
        preStartCheck() {
          throw new Error("pre-start failed");
        },
      },
    );
    await expect(lifecycle.start()).rejects.toMatchObject({
      code: "SYSTEM_NOT_READY",
    });
    expect(lifecycle.lifecycleState()).toBe("HALTED");
    expect(await lifecycle.dispatch(opWith(1))).toEqual({
      transport: "NOT_DISPATCHED",
      operationId: opWith(1).operationId,
      reasonCode: "COORDINATOR_HALTED",
    });
  });

  test("graceful shutdown drains active, rejects queued, releases only after idle, and is idempotent", async () => {
    const gate = deferred<StorageResult>();
    const { port, releases } = lifecyclePort();
    let calls = 0;
    const lifecycle = new DurableWriteCoordinatorLifecycle(
      {
        submit(op) {
          calls++;
          if (calls === 1) return gate.promise;
          return Promise.resolve(makeCommitted(op, 1));
        },
      },
      { lifecyclePort: port },
    );
    await lifecycle.start();
    const p1 = lifecycle.dispatch(opWith(1));
    const p2 = lifecycle.dispatch(opWith(2));
    expect(lifecycle.status().pending).toBe(1);

    const shutdown1 = lifecycle.shutdown();
    const shutdown2 = lifecycle.shutdown();
    expect(shutdown1).toBe(shutdown2);
    expect(lifecycle.lifecycleState()).toBe("DRAINING");
    expect(await p2).toEqual({
      transport: "NOT_DISPATCHED",
      operationId: opWith(2).operationId,
      reasonCode: "STOPPED",
    });
    expect(await lifecycle.dispatch(opWith(3))).toEqual({
      transport: "NOT_DISPATCHED",
      operationId: opWith(3).operationId,
      reasonCode: "STOPPED",
    });
    expect(calls).toBe(1);
    expect(releases()).toBe(0);
    expect(lifecycle.status()).toEqual({
      active: true,
      halted: false,
      stopped: true,
      pending: 0,
    });

    gate.resolve(makeCommitted(opWith(1), 5));
    expect(await p1).toEqual({
      transport: "RESOLVED",
      storageResult: makeCommitted(opWith(1), 5),
    });
    await Promise.all([shutdown1, shutdown2]);
    expect(releases()).toBe(1);
    expect(lifecycle.lifecycleState()).toBe("STOPPED");

    const shutdown3 = lifecycle.shutdown();
    await shutdown3;
    expect(releases()).toBe(1);
    expect(lifecycle.lifecycleState()).toBe("STOPPED");
  });

  test("shutdown before start transitions CREATED to STOPPED without calling releaseWriterSession", async () => {
    const { port, releases } = lifecyclePort();
    const lifecycle = new DurableWriteCoordinatorLifecycle(
      {
        submit() {
          throw new Error("must not be called");
        },
      },
      { lifecyclePort: port },
    );
    expect(lifecycle.lifecycleState()).toBe("CREATED");
    await lifecycle.shutdown();
    await lifecycle.shutdown();
    expect(releases()).toBe(0);
    expect(lifecycle.lifecycleState()).toBe("STOPPED");
    expect(await lifecycle.dispatch(opWith(1))).toEqual({
      transport: "NOT_DISPATCHED",
      operationId: opWith(1).operationId,
      reasonCode: "STOPPED",
    });
  });

  test("shutdown after HALTED waits for hung active; no release or STOPPED while executor never settles", async () => {
    const gate = deferred<StorageResult>();
    const { port, releases } = lifecyclePort();
    const lifecycle = new DurableWriteCoordinatorLifecycle(
      {
        submit() {
          return gate.promise;
        },
      },
      { lifecyclePort: port },
    );
    await lifecycle.start();
    const op = opWith(1);
    const p1 = lifecycle.dispatch(op, { timeoutMs: 15 });
    expect(await p1).toEqual({
      transport: "INDETERMINATE",
      operationId: op.operationId,
      reasonCode: "TIMEOUT_AFTER_DISPATCH",
    });
    expect(lifecycle.lifecycleState()).toBe("HALTED");
    let shutdownResolved = false;
    const shutdown = lifecycle.shutdown().then(() => {
      shutdownResolved = true;
    });
    await sleep(15);
    expect(shutdownResolved).toBe(false);
    expect(releases()).toBe(0);
    expect(lifecycle.lifecycleState()).toBe("HALTED");
    expect(lifecycle.status().active).toBe(true);
    expect(lifecycle.status().stopped).toBe(true);

    gate.resolve(makeCommitted(op, 1));
    await shutdown;
    expect(shutdownResolved).toBe(true);
    expect(releases()).toBe(1);
    expect(lifecycle.lifecycleState()).toBe("STOPPED");
    expect(lifecycle.status()).toEqual({
      active: false,
      halted: false,
      stopped: true,
      pending: 0,
    });
  });

  test("releaseWriterSession failure is fail-stop HALTED and repeated shutdown does not retry release", async () => {
    const { port, releases } = lifecyclePort({ failRelease: true });
    const lifecycle = new DurableWriteCoordinatorLifecycle(
      {
        submit(op) {
          return Promise.resolve(makeCommitted(op, 1));
        },
      },
      { lifecyclePort: port },
    );
    await lifecycle.start();
    const p = lifecycle.dispatch(opWith(1));
    expect((await p).transport).toBe("RESOLVED");
    const shutdown1 = lifecycle.shutdown();
    await expect(shutdown1).rejects.toMatchObject({ code: "INTERNAL_ERROR" });
    expect(lifecycle.lifecycleState()).toBe("HALTED");
    expect(releases()).toBe(1);
    const shutdown2 = lifecycle.shutdown();
    expect(shutdown2).toBe(shutdown1);
    await expect(shutdown2).rejects.toMatchObject({ code: "INTERNAL_ERROR" });
    expect(releases()).toBe(1);
    expect(lifecycle.lifecycleState()).toBe("HALTED");
  });

  test("stopNewDispatch in RUNNING enters DRAINING and does not release until shutdown is requested", async () => {
    const { port, releases } = lifecyclePort();
    const lifecycle = new DurableWriteCoordinatorLifecycle(
      {
        submit(op) {
          return Promise.resolve(makeCommitted(op, 1));
        },
      },
      { lifecyclePort: port },
    );
    await lifecycle.start();
    lifecycle.stopNewDispatch();
    await flushMicrotasks();
    expect(lifecycle.lifecycleState()).toBe("DRAINING");
    expect(releases()).toBe(0);
    await lifecycle.shutdown();
    expect(releases()).toBe(1);
    expect(lifecycle.lifecycleState()).toBe("STOPPED");
  });
});
