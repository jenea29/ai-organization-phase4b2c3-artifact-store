import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  closeSync,
  openSync,
  readFileSync,
  statSync,
  truncateSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import {
  MetadataStore,
  SqliteMetadataError,
  canonicalJson,
  deriveOperationId,
} from "../../implementation/storage/sqlite";
import { cleanupTempDirs, tempWorkspace } from "./helpers";

afterEach(() => cleanupTempDirs());

const HASH = "e".repeat(64);

function openWithWriter() {
  const { dir, path } = tempWorkspace();
  const store = MetadataStore.initialize(path);
  const out = store.transaction((tx) =>
    tx.acquireWriterSession({ writerId: "w", bootId: "b", at: 1 }),
  );
  expect(out.status).toBe("COMMITTED");
  return { dir, path, store };
}

describe("Real SQLite commit failure and poisoned fail-closed state", () => {
  test("reader-held SHARED lock makes COMMIT fail with STORAGE_BUSY => UNKNOWN, no auto rollback/replay", () => {
    const { path, store } = openWithWriter();
    const reader = new Database(path, { readonly: false });
    reader.exec("BEGIN DEFERRED");
    // Acquire SHARED lock by reading.
    reader.query("SELECT count(*) AS n FROM meta").get();

    const opId = deriveOperationId("commit-fail-key", "scope-1");
    const outcome = store.transaction((tx) =>
      tx.reserveOperation({
        operationId: opId,
        idempotencyKey: "commit-fail-key",
        requestHash: HASH,
        opType: "state.put",
        scopeId: "scope-1",
        logicalKey: "k",
        generation: 1,
        at: 2,
      }),
    );
    expect(outcome.status).toBe("UNKNOWN");
    if (outcome.status === "UNKNOWN") {
      expect(outcome.reason).toBe("COMMIT_FAILED");
      expect(outcome.error).toBeInstanceOf(SqliteMetadataError);
      expect(outcome.error.code).toBe("STORAGE_BUSY");
    }

    // Poisoned store is fail-closed for reads and writes.
    let readErr: unknown;
    try {
      store.getMeta();
    } catch (e) {
      readErr = e;
    }
    expect(readErr).toBeInstanceOf(SqliteMetadataError);
    expect((readErr as SqliteMetadataError).code).toBe("RECOVERY_REQUIRED");
    expect((readErr as SqliteMetadataError).reason).toBe("CONNECTION_POISONED");
    let txErr: unknown;
    try {
      store.transaction(() => 1);
    } catch (e) {
      txErr = e;
    }
    expect((txErr as SqliteMetadataError).reason).toBe("CONNECTION_POISONED");

    // Connection still holds failed transaction; closing SQLite rolls it back.
    reader.exec("ROLLBACK");
    reader.close();
    store.close();

    // Reopen: the failed transaction is absent; a retry would be a new explicit
    // decision by the caller, never automatic (UNKNOWN is not replayed here).
    const reopened = MetadataStore.open(path);
    expect(reopened.verify().ok).toBe(true);
    expect(reopened.getOperation(opId)).toBeNull();
    expect(reopened.getLedgerHead().seq).toBe(1);
    reopened.close();
  });
});

describe("Corruption detection and persistence", () => {
  test("truncated or byte-corrupted database fails closed on open", () => {
    const a = openWithWriter();
    a.store.close();
    const originalSize = statSync(a.path).size;
    expect(originalSize).toBeGreaterThanOrEqual(8192);

    // Byte-corrupt a data page after header (offset 5000 inside page 2).
    const corrupted = tempWorkspace();
    writeFileSync(corrupted.path, readFileSync(a.path));
    const fd = openSync(corrupted.path, "r+");
    const page2 = Buffer.alloc(512, 0xff);
    writeSync(fd, page2, 0, page2.length, 4096);
    closeSync(fd);
    let err: unknown;
    try {
      MetadataStore.open(corrupted.path);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(SqliteMetadataError);
    expect((err as SqliteMetadataError).code).toBe("CORRUPT");

    const truncated = tempWorkspace();
    writeFileSync(truncated.path, readFileSync(a.path));
    truncateSync(truncated.path, 1024);
    let terr: unknown;
    try {
      MetadataStore.open(truncated.path);
    } catch (e) {
      terr = e;
    }
    expect(terr).toBeInstanceOf(SqliteMetadataError);
    expect(["CORRUPT", "SCHEMA_UNSUPPORTED"]).toContain((terr as SqliteMetadataError).code);
  });

  test("operations, journal, projection, clock and ledger persist across reopen", () => {
    const { path, store } = openWithWriter();
    const opId = deriveOperationId("persist-key", "persist-scope");
    const out = store.transaction((tx) => {
      const r = tx.reserveOperation({
        operationId: opId,
        idempotencyKey: "persist-key",
        requestHash: HASH,
        opType: "state.put",
        scopeId: "persist-scope",
        logicalKey: "item",
        generation: 1,
        at: 2,
      });
      tx.applyStateProjectionChange({
        scopeId: "persist-scope",
        itemKey: "item",
        present: true,
        value: { persisted: true },
        generation: 1,
        at: 2,
      });
      tx.appendLedgerEvent({ eventType: "recovery.completed", generation: 1, payload: { persisted: true }, wallTime: 2 });
      tx.updateClockState({ wallTime: 10, monoTime: 10, bootId: "b", sourceStatus: "VALID", at: 2 });
      return r;
    });
    expect(out.status).toBe("COMMITTED");
    const headBefore = store.getLedgerHead();
    const stateRootBefore = store.getMeta().stateRoot;
    store.close();

    const reopened = MetadataStore.open(path);
    expect(reopened.verify().ok).toBe(true);
    expect(reopened.getOperation(opId)?.status).toBe("PREPARED");
    expect(reopened.getJournalEntry(opId)?.state).toBe("PREPARED");
    expect(reopened.getStateItem("persist-scope", "item")?.valueJson).toBe('{"persisted":true}');
    expect(reopened.getMeta().stateRoot).toBe(stateRootBefore);
    expect(reopened.getLedgerHead()).toEqual(headBefore);
    expect(reopened.getClockState().wallHighWater).toBe(10);
    reopened.close();
  });
});



describe("Adversarial JSON, SQL injection and resource bounds", () => {
  test("strict JSON rejection: cycle, accessor, depth, non-finite, lone surrogate, bigint", () => {
    const { store } = openWithWriter();
    const cases: [unknown, string][] = [];
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    cases.push([cyclic, "INVALID_OBJECT"]);
    const accessor = {};
    Object.defineProperty(accessor, "x", { enumerable: true, get: () => 1 });
    cases.push([accessor, "INVALID_OBJECT"]);
    let deep: unknown = 1;
    for (let i = 0; i < 40; i += 1) deep = { a: deep };
    cases.push([deep, "LIMIT_EXCEEDED"]);
    cases.push([Number.NaN, "INVALID_NUMBER"]);
    cases.push([Number.POSITIVE_INFINITY, "INVALID_NUMBER"]);
    cases.push(["\ud800", "INVALID_STRING"]);
    cases.push([1n, "INVALID_OBJECT"]);
    cases.push([{ [Symbol("s")]: 1 }, "INVALID_OBJECT"]);
    cases.push([{ u: undefined }, "INVALID_OBJECT"]);

    for (const [value, reason] of cases) {
      const outcome = store.transaction((tx) =>
        tx.applyStateProjectionChange({
          scopeId: "s",
          itemKey: "k",
          present: true,
          value,
          generation: 1,
          at: 2,
        }),
      );
      expect(outcome.status).toBe("ROLLED_BACK");
      if (outcome.status === "ROLLED_BACK") {
        expect(outcome.error.reason).toBe(reason as never);
      }
    }
    // canonicalJson itself sorts and normalizes -0 and escapes safely.
    expect(canonicalJson({ b: 1, a: -0, s: "\u2028" })).toBe('{"a":0,"b":1,"s":"\u2028"}');
    expect(store.getMeta().stateSeq).toBe(0);
    store.close();
  });

  test("SQL injection strings are rejected as identifiers or stored safely as data", () => {
    const { path, store } = openWithWriter();
    const inject = "x'; DROP TABLE ledger_events; --";
    const out = store.transaction((tx) => {
      const change = tx.applyStateProjectionChange({
        scopeId: "safe-scope",
        itemKey: "item",
        present: true,
        value: { query: inject },
        generation: 1,
        at: 3,
      });
      tx.appendLedgerEvent({
        eventType: "recovery.completed",
        generation: 1,
        payload: { note: inject, nested: { sql: "SELECT * FROM meta WHERE 1=1; --" } },
        wallTime: 3,
      });
      return change;
    });
    expect(out.status).toBe("COMMITTED");
    const bad = store.transaction((tx) =>
      tx.reserveOperation({
        idempotencyKey: inject,
        requestHash: HASH,
        opType: "state.put",
        scopeId: "safe-scope",
        logicalKey: "item",
        generation: 1,
        at: 4,
      }),
    );
    expect(bad.status).toBe("ROLLED_BACK");
    if (bad.status === "ROLLED_BACK") {
      expect(bad.error.reason).toBe("INVALID_IDENTIFIER");
    }
    expect(store.verify().ok).toBe(true);
    const raw = new Database(path, { readonly: true });
    const tables = raw
      .query("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('ledger_events','meta','operations') ORDER BY name")
      .all() as { name: string }[];
    expect(tables.map((t) => t.name)).toEqual(["ledger_events", "meta", "operations"]);
    const payload = raw.query("SELECT payload_json FROM ledger_events WHERE event_type='recovery.completed'").get() as { payload_json: string };
    expect(JSON.parse(payload.payload_json).note).toBe(inject);
    raw.close();
    store.close();
  });

  test("identifier and numeric limits reject oversized or malformed values", () => {
    const { store } = openWithWriter();
    const longKey = "k".repeat(81);
    const r1 = store.transaction((tx) =>
      tx.reserveOperation({
        idempotencyKey: longKey,
        requestHash: HASH,
        opType: "state.put",
        scopeId: "s",
        logicalKey: "k",
        generation: 1,
        at: 2,
      }),
    );
    expect(r1.status).toBe("ROLLED_BACK");
    const r2 = store.transaction((tx) =>
      tx.reserveOperation({
        idempotencyKey: "ok",
        requestHash: HASH.slice(0, 63) + "g",
        opType: "state.put",
        scopeId: "s",
        logicalKey: "k",
        generation: 1,
        at: 2,
      }),
    );
    expect(r2.status).toBe("ROLLED_BACK");
    if (r2.status === "ROLLED_BACK") expect(r2.error.reason).toBe("INVALID_HASH");
    const r3 = store.transaction((tx) => tx.acquireWriterSession({ writerId: "w", bootId: "b", pid: -1, at: 2 }));
    expect(r3.status).toBe("ROLLED_BACK");
    const r4 = store.transaction((tx) =>
      tx.updateClockState({ wallTime: -1, monoTime: 0, bootId: "b", at: 2 }),
    );
    expect(r4.status).toBe("ROLLED_BACK");
    store.close();
  });

  test("bounded batch of state items and ledger events commits once and verifies", () => {
    const { store } = openWithWriter();
    const COUNT = 200;
    const out = store.transaction((tx) => {
      for (let i = 0; i < COUNT; i += 1) {
        tx.applyStateProjectionChange({
          scopeId: "batch-scope",
          itemKey: "item-" + String(i).padStart(4, "0"),
          present: true,
          value: { i },
          generation: 1,
          at: 5,
        });
        if (i % 2 === 0) {
          tx.appendLedgerEvent({
            eventType: "recovery.completed",
            generation: 1,
            payload: { i },
            wallTime: 5,
          });
        }
      }
      return tx.recordCheckpoint({ generation: 1, at: 5 }).checkpoint;
    });
    expect(out.status).toBe("COMMITTED");
    expect(store.listStateItems("batch-scope").length).toBe(COUNT);
    expect(store.listLedgerEvents().length).toBe(1 + COUNT / 2 + 1);
    expect(store.verify().ok).toBe(true);
    store.close();
  });
});
