import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DefaultDurableWriteCoordinator } from "../implementation/storage/coordinator";
import { isCommittedAcknowledgment } from "../implementation/storage/result";
import type { CoordinatorResult, StorageResult, TypedStorageOperation } from "../implementation/storage/types";
import {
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
} from "./test-helpers";

function expectRejectCode(promise: Promise<unknown>, code: string): Promise<void> {
  return expect(promise).rejects.toMatchObject({ code });
}

describe("Coordinator pre-start validation and security boundaries", () => {
  test("rejects unknown fields, path-like scopes, reserved JOB identifiers, spoofed IDs and bad options before broker call", async () => {
    let calls = 0;
    const coordinator = new DefaultDurableWriteCoordinator({
      submit(op) {
        calls++;
        return Promise.resolve(makeCommitted(op));
      },
    });
    const valid = makeOperation();
    const cases: Array<[unknown, string]> = [
      [{ ...valid, path: "/data/escape" }, "INVALID_REQUEST"],
      [{ ...valid, sql: "DELETE FROM meta" }, "INVALID_REQUEST"],
      [{ ...valid, approved: true }, "INVALID_REQUEST"],
      [{ ...valid, scopeId: "sandbox/../escape" }, "INVALID_IDENTIFIER"],
      [{ ...valid, scopeId: "sandbox\\escape" }, "INVALID_IDENTIFIER"],
      [{ ...valid, operationId: "op-1234" }, "INVALID_IDENTIFIER"],
      [{ ...valid, operationId: "JOB-000001" }, "RESERVED_IDENTIFIER"],
      [{ ...valid, idempotencyKey: "JOB-000001" }, "RESERVED_IDENTIFIER"],
      [{ ...valid, key: "" }, "INVALID_IDENTIFIER"],
      [{ ...valid, requestHash: "A".repeat(64) }, "INVALID_IDENTIFIER"],
      [{ ...valid, requestHash: "a".repeat(63) }, "INVALID_IDENTIFIER"],
      [{ ...valid, kind: "artifact.chmod" }, "INVALID_REQUEST"],
      [{ ...valid, idempotencyKey: undefined }, "INVALID_TYPE"],
      [{ ...valid, payload: undefined }, "INVALID_TYPE"],
      [{ ...valid, preconditions: { expectedVersion: -1 } }, "INVALID_TYPE"],
      [{ ...valid, preconditions: { expectedBlobSha256: "xyz" } }, "INVALID_IDENTIFIER"],
    ];
    for (const [candidate, code] of cases) {
      await expectRejectCode(coordinator.dispatch(candidate as never), code);
    }
    await expectRejectCode(
      coordinator.dispatch(valid, { timeoutMs: -1 } as never),
      "INVALID_REQUEST",
    );
    await expectRejectCode(
      coordinator.dispatch(valid, { timeoutMs: 1.5 } as never),
      "INVALID_REQUEST",
    );
    await expectRejectCode(
      coordinator.dispatch(valid, { signal: {} } as never),
      "INVALID_REQUEST",
    );
    await expectRejectCode(
      coordinator.dispatch(valid, { extra: true } as never),
      "INVALID_REQUEST",
    );
    expect(calls).toBe(0);
    expect(coordinator.status().pending).toBe(0);
  });

  test("rejects accessors, proxies, custom prototypes, cycles, sparse arrays, NaN, -0 and forbidden JSON keys", () => {
    const valid = makeOperation();
    const getterOp = { ...valid } as Record<string, unknown>;
    Object.defineProperty(getterOp, "operationId", {
      enumerable: true,
      get() {
        return valid.operationId;
      },
    });
    expect(() => validateCoordinatorOperation(getterOp)).toThrow();

    const proxyOp = new Proxy(valid, {
      ownKeys() {
        throw new Error("trap");
      },
    });
    expect(() => validateCoordinatorOperation(proxyOp)).toThrow();

    class CustomOp {
      idempotencyKey = valid.idempotencyKey;
      operationId = valid.operationId;
      requestHash = valid.requestHash;
      kind = valid.kind;
      scopeId = valid.scopeId;
      key = valid.key;
      payload = valid.payload;
    }
    expect(() => validateCoordinatorOperation(new CustomOp())).toThrow();

    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const sparse = new Array(2);
    sparse[1] = 1;
    const protoKey = JSON.parse('{"__proto__":{"polluted":true}}');
    const badPayloads: unknown[] = [
      cyclic,
      sparse,
      { n: Number.NaN },
      { n: Number.POSITIVE_INFINITY },
      { n: -0 },
      protoKey,
      ["\uD800"],
      new Date(),
    ];
    for (const payload of badPayloads) {
      expect(() =>
        validateCoordinatorOperation({ ...valid, payload }),
      ).toThrow();
    }
  });

  test("validated operation is a frozen snapshot; caller mutation cannot alter queued operation or Uint8Array bytes", async () => {
    const firstGate = deferred<StorageResult>();
    const seen: TypedStorageOperation[] = [];
    const coordinator = new DefaultDurableWriteCoordinator({
      submit(op) {
        seen.push(op);
        if (seen.length === 1) return firstGate.promise;
        return Promise.resolve(makeCommitted(op));
      },
    });
    const firstOp = makeOperation();
    const p1 = coordinator.dispatch(firstOp);

    const payload = { nested: { value: 1 } };
    const bytes = new Uint8Array([1, 2, 3]);
    const op2 = makeOperation({
      idempotencyKey: "key-2",
      operationId: `op-${"2".padStart(32, "0")}`,
      requestHash: "2".padStart(64, "0"),
      key: "logical-2",
      payload: bytes,
    });
    const p2 = coordinator.dispatch(op2);
    bytes[0] = 99;
    const op3 = makeOperation({
      idempotencyKey: "key-3",
      operationId: `op-${"3".padStart(32, "0")}`,
      requestHash: "3".padStart(64, "0"),
      key: "logical-3",
      payload,
    });
    const p3 = coordinator.dispatch(op3);
    payload.nested.value = 99;

    firstGate.resolve(makeCommitted(firstOp));
    await Promise.all([p1, p2, p3]);
    expect(seen).toHaveLength(3);
    expect(Object.isFrozen(seen[0])).toBe(true);
    expect(seen[1]!.payload).toBeInstanceOf(Uint8Array);
    expect(Array.from(seen[1]!.payload as Uint8Array)).toEqual([1, 2, 3]);
    expect((seen[2]!.payload as { nested: { value: number } }).nested.value).toBe(1);
  });

  test("dispatch options validation accepts a valid AbortSignal and timeout boundary values", () => {
    const controller = new AbortController();
    const options = validateDispatchOptions({
      signal: controller.signal,
      timeoutMs: 0,
    });
    expect(options.signal).toBe(controller.signal);
    expect(options.timeoutMs).toBe(0);
    expect(validateDispatchOptions(undefined)).toEqual({});
  });
});

describe("Durable acknowledgment and StorageResult boundary rules", () => {
  test("isCommittedAcknowledgment is true only for matching RESOLVED COMMITTED and false for every uncertainty/failure", () => {
    const op = makeOperation();
    const committed = makeCommitted(op, 2);
    const resolvedCommitted: CoordinatorResult = {
      transport: "RESOLVED",
      storageResult: committed,
    };
    expect(isCommittedAcknowledgment(op.operationId, resolvedCommitted)).toBe(true);

    const falseCases: CoordinatorResult[] = [
      {
        transport: "RESOLVED",
        storageResult: {
          ...committed,
          operationId: `op-${"9".repeat(32)}`,
        },
      },
      {
        transport: "RESOLVED",
        storageResult: makeFailure(op, "UNKNOWN", "UNKNOWN"),
      },
      {
        transport: "RESOLVED",
        storageResult: makeFailure(op, "CONFLICT", "CONFLICT"),
      },
      {
        transport: "RESOLVED",
        storageResult: {
          ok: false,
          status: "RECOVERY_REQUIRED",
          operationId: op.operationId,
          code: "CURRENT_WRITE_FAILED",
          durableStatus: "COMMITTED",
        },
      },
      {
        transport: "INDETERMINATE",
        operationId: op.operationId,
        reasonCode: "TIMEOUT_AFTER_DISPATCH",
      },
      {
        transport: "NOT_DISPATCHED",
        operationId: op.operationId,
        reasonCode: "COORDINATOR_HALTED",
      },
    ];
    for (const candidate of falseCases) {
      expect(isCommittedAcknowledgment(op.operationId, candidate)).toBe(false);
    }
  });

  test("validates StorageResult variants strictly and never repairs malformed results", async () => {
    const op = makeOperation();
    const rejectedNull: StorageResult = {
      ok: false,
      status: "REJECTED",
      operationId: null,
      code: "INVALID_REQUEST",
    };
    let resultToReturn: unknown = rejectedNull;
    const coordinator = new DefaultDurableWriteCoordinator({
      submit() {
        return Promise.resolve(resultToReturn as StorageResult);
      },
    });
    const r1 = await coordinator.dispatch(op);
    expect(r1).toEqual({ transport: "RESOLVED", storageResult: rejectedNull });

    const badResults: unknown[] = [
      { ...makeCommitted(op), extra: true },
      {
        ok: false,
        status: "UNKNOWN",
        operationId: null,
        code: "UNKNOWN",
      },
      {
        ok: false,
        status: "RECOVERY_REQUIRED",
        operationId: op.operationId,
        code: "CURRENT_WRITE_FAILED",
        durableStatus: "ABORTED",
      },
      {
        ok: false,
        status: "REJECTED",
        operationId: op.operationId,
        code: "INVALID_REQUEST",
        incidentId: "",
      },
      {
        ok: true,
        status: "COMMITTED",
        operationId: op.operationId,
        ledgerSeq: -1,
      },
      {
        ok: true,
        status: "COMMITTED",
        operationId: op.operationId,
        ledgerSeq: 1.5,
      },
    ];
    for (const bad of badResults) {
      resultToReturn = bad;
      expect(await coordinator.dispatch(op)).toEqual({
        transport: "INDETERMINATE",
        operationId: op.operationId,
        reasonCode: "INVALID_STORAGE_RESULT",
      });
      await coordinator.whenIdle();
    }
  });

  test("no unhandled promise rejection leaks from executor throws/rejections or cancellation races", async () => {
    const unhandled: unknown[] = [];
    const listener = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", listener);
    try {
      for (let i = 0; i < 20; i++) {
        const coordinator = new DefaultDurableWriteCoordinator({
          submit() {
            if (i % 3 === 0) throw new Error("sync");
            if (i % 3 === 1) return Promise.reject(new Error("async"));
            return deferred<StorageResult>().promise;
          },
        });
        const op = makeOperation({
          idempotencyKey: `key-${i}`,
          operationId: `op-${i.toString(16).padStart(32, "0")}`,
          requestHash: i.toString(16).padStart(64, "0"),
          key: `logical-${i}`,
        });
        const controller = new AbortController();
        const p1 = coordinator.dispatch(op, {
          signal: controller.signal,
          timeoutMs: 5,
        });
        const p2 = coordinator.dispatch({
          ...op,
          idempotencyKey: `key-${i}-b`,
          operationId: `op-${(i + 100).toString(16).padStart(32, "0")}`,
        });
        controller.abort();
        await Promise.all([p1, p2]);
      }
      await flushMicrotasks();
      await sleep(20);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", listener);
    }
  });
});

describe("Source isolation and Phase 4B.1 preservation checks", () => {
  const STORAGE_DIR = join(import.meta.dir, "..", "implementation", "storage");
  const CORE_SRC_DIR = join(import.meta.dir, "..", "implementation", "src");
  const CORE_TESTS_DIR = join(import.meta.dir, "..", "implementation", "tests");

  test("storage coordinator sources have no fs/network/process/plugin/Scheduler implementation imports", () => {
    const files = readdirSync(STORAGE_DIR).filter((name) => name.endsWith(".ts"));
    expect(files.sort()).toEqual([
      "coordinator.ts",
      "errors.ts",
      "index.ts",
      "lifecycle.ts",
      "result.ts",
      "types.ts",
      "validation.ts",
    ]);
    const forbidden: Array<[string, RegExp]> = [
      ["node builtin", /from\s+["']node:/],
      ["fs/process/network", /from\s+["'](fs|fs\/promises|child_process|net|http|https|worker_threads)["']/],
      ["Scheduler import", /from\s+["'][^"']*scheduler[^"']*["']/],
      ["OpenCode plugin", /@opencode|ctx\.(tool|storage|session|shell|event|rpc|plugin)\b/],
      ["network", /\bfetch\s*\(/],
      ["eval", /\beval\s*\(|new\s+Function\s*\(/],
      ["require", /\brequire\s*\(/],
      ["Bun APIs", /\bBun\s*\.\s*(spawn|spawnSync|\$|file|write|open|serve)\b/],
      ["process.env", /process\.env/],
    ];
    for (const file of files) {
      const text = readFileSync(join(STORAGE_DIR, file), "utf8");
      for (const [label, pattern] of forbidden) {
        expect({ file, label, match: pattern.test(text) }).toEqual({
          file,
          label,
          match: false,
        });
      }
    }
  });

  test("Core src still contains exactly the five frozen top-level modules and ten test files", () => {
    expect(readdirSync(CORE_SRC_DIR).sort()).toEqual([
      "index.ts",
      "permissions.ts",
      "scheduler.ts",
      "types.ts",
      "validation.ts",
    ]);
    const coreTests = readdirSync(CORE_TESTS_DIR).filter((name) =>
      name.endsWith(".test.ts"),
    );
    expect(coreTests).toHaveLength(10);
  });
});
