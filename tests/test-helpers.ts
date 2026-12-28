import type {
  StorageResult,
  TypedStorageOperation,
} from "../implementation/storage/types";

export const HEX32_A = "a".repeat(32);
export const HEX64_A = "a".repeat(64);
export const HEX64_B = "b".repeat(64);

export function makeOperation(
  overrides: Partial<TypedStorageOperation> = {},
): TypedStorageOperation {
  return {
    idempotencyKey: "key-1",
    operationId: `op-${HEX32_A}`,
    requestHash: HEX64_A,
    kind: "state.put",
    scopeId: "sandbox:test",
    key: "logical-key",
    payload: { value: 1 },
    ...overrides,
  };
}

export function makeCommitted(op: TypedStorageOperation, ledgerSeq = 1): StorageResult {
  return {
    ok: true,
    status: "COMMITTED",
    operationId: op.operationId,
    ledgerSeq,
  };
}

export function makeFailure(
  op: TypedStorageOperation,
  status:
    | "REJECTED"
    | "ABORTED"
    | "UNKNOWN"
    | "CONFLICT"
    | "FROZEN"
    | "RECOVERY_REQUIRED"
    | "WRITER_LOCKED"
    | "FENCE_STALE",
  code: string,
  extra: Record<string, unknown> = {},
): StorageResult {
  return {
    ok: false,
    status,
    operationId: op.operationId,
    code,
    ...extra,
  } as StorageResult;
}

export interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(reason: unknown): void;
}

export function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export async function flushMicrotasks(count = 5): Promise<void> {
  for (let i = 0; i < count; i++) {
    await Promise.resolve();
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
