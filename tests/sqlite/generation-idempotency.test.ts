import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  MAX_GENERATION,
  MetadataStore,
  SqliteMetadataError,
  deriveOperationId,
} from "../../implementation/storage/sqlite";
import { cleanupTempDirs, tempWorkspace } from "./helpers";

afterEach(() => cleanupTempDirs());

const REQUEST_HASH = "a".repeat(64);
const REQUEST_HASH_2 = "b".repeat(64);

function expectErr(fn: () => unknown, code: string, reason?: string): SqliteMetadataError {
  let caught: unknown;
  try {
    fn();
  } catch (e) {
    caught = e;
  }
  expect(caught).toBeInstanceOf(SqliteMetadataError);
  const err = caught as SqliteMetadataError;
  expect(err.code).toBe(code as never);
  if (reason) expect(err.reason).toBe(reason as never);
  return err;
}

function committed<T>(outcome: { status: string; value?: T }): T {
  expect(outcome.status).toBe("COMMITTED");
  return outcome.value as T;
}

function opInput(overrides: Record<string, unknown> = {}) {
  const idempotencyKey = (overrides.idempotencyKey as string) ?? "key-1";
  const scopeId = (overrides.scopeId as string) ?? "scope-1";
  return {
    idempotencyKey,
    requestHash: REQUEST_HASH,
    opType: "state.put",
    scopeId,
    logicalKey: "item-1",
    ...overrides,
    ...(overrides.operationId !== undefined
      ? { operationId: overrides.operationId }
      : { operationId: deriveOperationId(idempotencyKey, scopeId) }),
  };
}

describe("writer sessions and generation metadata", () => {
  test("generation increments monotonically and prior active session is abandoned", () => {
    const { path } = tempWorkspace();
    const store = MetadataStore.initialize(path);
    expect(store.getMeta().writerGeneration).toBe(0);
    expect(store.getActiveWriterSession()).toBeNull();

    const s1 = committed(
      store.transaction((tx) =>
        tx.acquireWriterSession({ writerId: "writer-a", bootId: "boot-1", pid: 100, at: 10 }),
      ),
    );
    expect(s1.generation).toBe(1);
    expect(s1.state).toBe("active");
    expect(s1.writerId).toBe("writer-a");
    expect(s1.bootId).toBe("boot-1");
    expect(s1.pid).toBe(100);
    expect(s1.acquiredAt).toBe(10);
    expect(s1.releasedAt).toBeNull();
    expect(store.getMeta().writerGeneration).toBe(1);

    const s2 = committed(
      store.transaction((tx) =>
        tx.acquireWriterSession({ writerId: "writer-b", bootId: "boot-1", at: 20 }),
      ),
    );
    expect(s2.generation).toBe(2);
    expect(s2.state).toBe("active");
    expect(store.getMeta().writerGeneration).toBe(2);
    const old = store.getWriterSession(1);
    expect(old?.state).toBe("abandoned");
    const active = store.getActiveWriterSession();
    expect(active?.generation).toBe(2);
    expect(store.getWriterSession(2)?.state).toBe("active");
    // Ledger writer.acquired events are linked to each generation.
    const head = store.getLedgerHead();
    expect(head.seq).toBe(2);
    expect(head.hash).toMatch(/^[0-9a-f]{64}$/);
    store.close();
  });

  test("releaseWriterSession marks clean and rejects second release or stale generation", () => {
    const { path } = tempWorkspace();
    const store = MetadataStore.initialize(path);
    committed(
      store.transaction((tx) => tx.acquireWriterSession({ writerId: "w", bootId: "b", at: 1 })),
    );
    const released = committed(
      store.transaction((tx) =>
        tx.releaseWriterSession({ generation: 1, releaseCode: "CLEAN_SHUTDOWN", at: 5 }),
      ),
    );
    expect(released.state).toBe("clean");
    expect(released.releasedAt).toBe(5);
    expect(released.releaseCode).toBe("CLEAN_SHUTDOWN");
    expect(store.getActiveWriterSession()).toBeNull();

    const secondRelease = store.transaction((tx) =>
      tx.releaseWriterSession({ generation: 1, at: 6 }),
    );
    expect(secondRelease.status).toBe("ROLLED_BACK");
    if (secondRelease.status === "ROLLED_BACK") {
      expect(secondRelease.error.code).toBe("WRITER_LOCKED");
      expect(secondRelease.error.reason).toBe("WRITER_NOT_ACTIVE");
    }
    const staleRelease = store.transaction((tx) =>
      tx.releaseWriterSession({ generation: 99, at: 6 }),
    );
    expect(staleRelease.status).toBe("ROLLED_BACK");
    if (staleRelease.status === "ROLLED_BACK") {
      expect(staleRelease.error.code).toBe("FENCE_STALE");
      expect(staleRelease.error.reason).toBe("GENERATION_MISMATCH");
    }
    const editor = store.getWriterSession(1);
    expect(editor?.state).toBe("clean");
    expect(store.getMeta().writerGeneration).toBe(1);
    store.close();
  });

  test("generation overflow fails closed without mutation", () => {
    const { path } = tempWorkspace();
    const store = MetadataStore.initialize(path);
    store.close();
    const raw = new Database(path);
    raw.query("UPDATE meta SET writer_generation = ? WHERE id = 1").run(MAX_GENERATION);
    raw.query(
      "INSERT INTO writer_sessions(generation, writer_id, boot_id, pid, state, acquired_at, released_at, release_code) VALUES (?, 'w', 'b', NULL, 'active', 1, NULL, NULL)",
    ).run(MAX_GENERATION);
    raw.close();

    const reopened = MetadataStore.open(path);
    const outcome = reopened.transaction((tx) =>
      tx.acquireWriterSession({ writerId: "next", bootId: "b", at: 2 }),
    );
    expect(outcome.status).toBe("ROLLED_BACK");
    if (outcome.status === "ROLLED_BACK") {
      expect(outcome.error.code).toBe("FENCE_STALE");
      expect(outcome.error.reason).toBe("GENERATION_EXHAUSTED");
    }
    expect(reopened.getMeta().writerGeneration).toBe(MAX_GENERATION);
    reopened.close();
  });

  test("writer session and generation persist across reopen", () => {
    const { path } = tempWorkspace();
    const store = MetadataStore.initialize(path);
    committed(
      store.transaction((tx) => tx.acquireWriterSession({ writerId: "w", bootId: "b", at: 1 })),
    );
    store.close();
    const reopened = MetadataStore.open(path);
    expect(reopened.getMeta().writerGeneration).toBe(1);
    expect(reopened.getActiveWriterSession()?.writerId).toBe("w");
    expect(reopened.verify().ok).toBe(true);
    reopened.close();
  });
});

describe("idempotency metadata and payload collision detection", () => {
  test("reserveOperation creates PREPARED operation + journal + ledger event atomically", () => {
    const { path } = tempWorkspace();
    const store = MetadataStore.initialize(path);
    committed(
      store.transaction((tx) => tx.acquireWriterSession({ writerId: "w", bootId: "b", at: 1 })),
    );
    const input = opInput();
    const result = committed(
      store.transaction((tx) => tx.reserveOperation({ ...input, generation: 1, at: 2 })),
    );
    expect(result.created).toBe(true);
    expect(result.operation.operationId).toBe(input.operationId);
    expect(result.operation.operationId).toBe(deriveOperationId("key-1", "scope-1"));
    expect(result.operation.operationId).toMatch(/^op-[0-9a-f]{32}$/);
    expect(result.operation.idempotencyKey).toBe("key-1");
    expect(result.operation.requestHash).toBe(REQUEST_HASH);
    expect(result.operation.status).toBe("PREPARED");
    expect(result.operation.generation).toBe(1);
    const journal = store.getJournalEntry(input.operationId as string);
    expect(journal?.state).toBe("PREPARED");
    expect(journal?.generation).toBe(1);
    expect(store.getLedgerHead().seq).toBe(2);
    expect(store.getOperationByIdempotencyKey("key-1")?.operationId).toBe(input.operationId);
    expect(store.getOperation(input.operationId as string)?.status).toBe("PREPARED");
    store.close();
  });

  test("duplicate identical reserve returns stored operation without new row or ledger event", () => {
    const { path } = tempWorkspace();
    const store = MetadataStore.initialize(path);
    committed(
      store.transaction((tx) => tx.acquireWriterSession({ writerId: "w", bootId: "b", at: 1 })),
    );
    const input = opInput();
    const first = committed(
      store.transaction((tx) => tx.reserveOperation({ ...input, generation: 1, at: 2 })),
    );
    const headAfterFirst = store.getLedgerHead();
    const second = committed(
      store.transaction((tx) => tx.reserveOperation({ ...input, generation: 1, at: 3 })),
    );
    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(second.operation).toEqual(first.operation);
    expect(store.getLedgerHead()).toEqual(headAfterFirst);
    store.close();

    const raw = new Database(path, { readonly: true });
    const count = raw.query("SELECT count(*) AS n FROM operations").get() as { n: number };
    expect(count.n).toBe(1);
    raw.close();
  });

  test("same idempotency key with different requestHash is a payload collision", () => {
    const { path } = tempWorkspace();
    const store = MetadataStore.initialize(path);
    committed(
      store.transaction((tx) => tx.acquireWriterSession({ writerId: "w", bootId: "b", at: 1 })),
    );
    committed(
      store.transaction((tx) => tx.reserveOperation({ ...opInput(), generation: 1, at: 2 })),
    );
    const outcome = store.transaction((tx) =>
      tx.reserveOperation({
        ...opInput({ requestHash: REQUEST_HASH_2 }),
        generation: 1,
        at: 3,
      }),
    );
    expect(outcome.status).toBe("ROLLED_BACK");
    if (outcome.status === "ROLLED_BACK") {
      expect(outcome.error.code).toBe("CONFLICT");
      expect(outcome.error.reason).toBe("PAYLOAD_COLLISION");
    }
    expect(store.getOperationByIdempotencyKey("key-1")?.requestHash).toBe(REQUEST_HASH);
    store.close();
  });

  test("same key and hash with different operationId is rejected as idempotency conflict", () => {
    const { path } = tempWorkspace();
    const store = MetadataStore.initialize(path);
    committed(
      store.transaction((tx) => tx.acquireWriterSession({ writerId: "w", bootId: "b", at: 1 })),
    );
    committed(
      store.transaction((tx) => tx.reserveOperation({ ...opInput(), generation: 1, at: 2 })),
    );
    const otherOpId = "op-" + "f".repeat(32);
    const outcome = store.transaction((tx) =>
      tx.reserveOperation({
        ...opInput(),
        operationId: otherOpId,
        generation: 1,
        at: 3,
      }),
    );
    expect(outcome.status).toBe("ROLLED_BACK");
    if (outcome.status === "ROLLED_BACK") {
      expect(outcome.error.code).toBe("CONFLICT");
      expect(outcome.error.reason).toBe("IDEMPOTENCY_CONFLICT");
    }
    store.close();
  });

  test("non-derived operationId and identifier injection patterns are rejected", () => {
    const { path } = tempWorkspace();
    const store = MetadataStore.initialize(path);
    committed(
      store.transaction((tx) => tx.acquireWriterSession({ writerId: "w", bootId: "b", at: 1 })),
    );
    const badId = store.transaction((tx) =>
      tx.reserveOperation({
        ...opInput(),
        operationId: "op-" + "1".repeat(32),
        generation: 1,
        at: 2,
      }),
    );
    expect(badId.status).toBe("ROLLED_BACK");
    if (badId.status === "ROLLED_BACK") {
      expect(badId.error.code).toBe("INVALID_REQUEST");
      expect(badId.error.reason).toBe("OPERATION_ID_MISMATCH");
    }

    const badKey = store.transaction((tx) =>
      tx.reserveOperation({
        ...opInput({ idempotencyKey: "x'; DROP TABLE operations; --" }),
        operationId: undefined,
        generation: 1,
        at: 2,
      } as never),
    );
    expect(badKey.status).toBe("ROLLED_BACK");
    if (badKey.status === "ROLLED_BACK") {
      expect(badKey.error.code).toBe("INVALID_REQUEST");
      expect(badKey.error.reason).toBe("INVALID_IDENTIFIER");
    }

    const reservedKey = store.transaction((tx) =>
      tx.reserveOperation({
        ...opInput({ idempotencyKey: "JOB-000001" }),
        operationId: undefined,
        generation: 1,
        at: 2,
      } as never),
    );
    expect(reservedKey.status).toBe("ROLLED_BACK");
    if (reservedKey.status === "ROLLED_BACK") {
      expect(reservedKey.error.reason).toBe("INVALID_IDENTIFIER");
    }
    const raw = new Database(path, { readonly: true });
    const tables = raw
      .query("SELECT name FROM sqlite_master WHERE type='table' AND name='operations'")
      .all();
    expect(tables.length).toBe(1);
    raw.close();
    store.close();
  });

  test("reserve requires active writer at current generation and blocks while frozen", () => {
    const { path } = tempWorkspace();
    const store = MetadataStore.initialize(path);
    const noWriter = store.transaction((tx) =>
      tx.reserveOperation({ ...opInput(), generation: 1, at: 2 }),
    );
    expect(noWriter.status).toBe("ROLLED_BACK");
    if (noWriter.status === "ROLLED_BACK") {
      expect(noWriter.error.code).toBe("WRITER_LOCKED");
      expect(noWriter.error.reason).toBe("WRITER_NOT_ACTIVE");
    }
    committed(
      store.transaction((tx) => tx.acquireWriterSession({ writerId: "w", bootId: "b", at: 1 })),
    );
    const stale = store.transaction((tx) =>
      tx.reserveOperation({ ...opInput(), generation: 2, at: 2 }),
    );
    expect(stale.status).toBe("ROLLED_BACK");
    if (stale.status === "ROLLED_BACK") {
      expect(stale.error.code).toBe("FENCE_STALE");
      expect(stale.error.reason).toBe("GENERATION_MISMATCH");
    }
    committed(
      store.transaction((tx) => tx.reserveOperation({ ...opInput(), generation: 1, at: 2 })),
    );
    store.close();
  });

  test("transaction handle used after commit fails with NO_ACTIVE_TRANSACTION", () => {
    const { path } = tempWorkspace();
    const store = MetadataStore.initialize(path);
    let leaked: unknown;
    committed(
      store.transaction((tx) => {
        leaked = tx;
      }),
    );
    expect(leaked).toBeDefined();
    const err = expectErr(
      () =>
        (leaked as { reserveOperation: (x: unknown) => unknown }).reserveOperation({
          ...opInput(),
          generation: 1,
        }),
      "INVALID_REQUEST",
      "NO_ACTIVE_TRANSACTION",
    );
    expect(err).toBeInstanceOf(SqliteMetadataError);
    store.close();
  });
});

describe("concurrent access and busy handling", () => {
  test("second writer gets STORAGE_BUSY and can retry idempotently after first commit", () => {
    const { path } = tempWorkspace();
    const store1 = MetadataStore.initialize(path);
    const store2 = MetadataStore.open(path);
    committed(
      store1.transaction((tx) => tx.acquireWriterSession({ writerId: "w1", bootId: "b", at: 1 })),
    );
    // store2 opens before generation changes; verify it sees durable state on demand.
    const input = opInput({ idempotencyKey: "race-key", scopeId: "race-scope" });
    let busyError: SqliteMetadataError | null = null;
    let innerAttempted = false;
    const outcome = store1.transaction((tx1) => {
      tx1.reserveOperation({ ...input, generation: 1, at: 2 });
      innerAttempted = true;
      try {
        store2.transaction((tx2) => tx2.reserveOperation({ ...input, generation: 1, at: 2 }));
      } catch (e) {
        if (e instanceof SqliteMetadataError) busyError = e;
      }
      return "held";
    });
    expect(innerAttempted).toBe(true);
    expect(outcome.status).toBe("COMMITTED");
    expect(busyError).not.toBeNull();
    expect(busyError?.code).toBe("STORAGE_BUSY");
    expect(busyError?.reason).toBe("SQLITE_BUSY");

    const retry = store2.transaction((tx2) =>
      tx2.reserveOperation({ ...input, generation: 1, at: 3 }),
    );
    expect(retry.status).toBe("COMMITTED");
    if (retry.status === "COMMITTED") {
      expect(retry.value.created).toBe(false);
      expect(retry.value.operation.operationId).toBe(input.operationId);
    }
    expect(store2.verify().ok).toBe(true);
    store1.close();
    store2.close();
  });
});
