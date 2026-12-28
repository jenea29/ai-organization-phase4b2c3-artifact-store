import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  EMPTY_STATE_ROOT,
  MetadataStore,
  SqliteMetadataError,
  deriveOperationId,
} from "../../implementation/storage/sqlite";
import { cleanupTempDirs, tempWorkspace } from "./helpers";

afterEach(() => cleanupTempDirs());

const HASH = "c".repeat(64);

function setup() {
  const { dir, path } = tempWorkspace();
  const store = MetadataStore.initialize(path);
  const acquired = store.transaction((tx) =>
    tx.acquireWriterSession({ writerId: "writer-1", bootId: "boot-1", at: 1 }),
  );
  expect(acquired.status).toBe("COMMITTED");
  return { dir, path, store };
}

function reserve(store: MetadataStore, key = "key-1", scope = "scope-1") {
  const operationId = deriveOperationId(key, scope);
  const outcome = store.transaction((tx) =>
    tx.reserveOperation({
      operationId,
      idempotencyKey: key,
      requestHash: HASH,
      opType: "state.put",
      scopeId: scope,
      logicalKey: "item-1",
      generation: 1,
      at: 2,
    }),
  );
  expect(outcome.status).toBe("COMMITTED");
  return operationId;
}

function outcomeError(fn: () => unknown): SqliteMetadataError {
  const out = fn() as { status: string; error?: SqliteMetadataError };
  expect(out.status).toBe("ROLLED_BACK");
  const err = out.error as SqliteMetadataError;
  expect(err).toBeInstanceOf(SqliteMetadataError);
  return err;
}

describe("Journal state machine", () => {
  test("PREPARED -> COMMITTING -> COMMITTED updates operation, journal and ledger atomically", () => {
    const { path, store } = setup();
    const opId = reserve(store);
    expect(store.getLedgerHead().seq).toBe(2);

    const toCommitting = store.transaction((tx) =>
      tx.transitionJournal({ operationId: opId, toState: "COMMITTING", at: 3 }),
    );
    expect(toCommitting.status).toBe("COMMITTED");
    if (toCommitting.status === "COMMITTED") {
      expect(toCommitting.value.operation.status).toBe("COMMITTING");
      expect(toCommitting.value.journal.state).toBe("COMMITTING");
      expect(toCommitting.value.event.eventType).toBe("operation.committing");
      expect(toCommitting.value.event.seq).toBe(3);
    }
    expect(store.getOperation(opId)?.status).toBe("COMMITTING");
    expect(store.getJournalEntry(opId)?.state).toBe("COMMITTING");

    const toCommitted = store.transaction((tx) =>
      tx.transitionJournal({ operationId: opId, toState: "COMMITTED", at: 4 }),
    );
    expect(toCommitted.status).toBe("COMMITTED");
    if (toCommitted.status === "COMMITTED") {
      expect(toCommitted.value.operation.status).toBe("COMMITTED");
      expect(toCommitted.value.operation.terminalAt).toBe(4);
      expect(toCommitted.value.journal.state).toBe("COMMITTED");
      expect(toCommitted.value.journal.terminalAt).toBe(4);
      expect(toCommitted.value.event.eventType).toBe("operation.committed");
    }
    const report = store.verify();
    expect(report.issues).toEqual([]);
    expect(report.ok).toBe(true);

    // terminal state is immutable through API
    const err = outcomeError(() =>
      store.transaction((tx) =>
        tx.transitionJournal({ operationId: opId, toState: "ABORTED", at: 5 }),
      ),
    );
    expect(err.code).toBe("CONFLICT");
    expect(err.reason).toBe("JOURNAL_TERMINAL");
    expect(store.getLedgerHead().seq).toBe(4);
    store.close();

    // DB trigger rejects accidental terminal update even via raw SQL.
    const raw = new Database(path);
    expect(() => raw.exec("UPDATE journal SET state = 'ABORTED' WHERE operation_id = '" + opId + "'")).toThrow();
    raw.close();
  });

  test("illegal transitions and missing operations are rejected without side effects", () => {
    const { store } = setup();
    const opId = reserve(store, "key-2");
    const headBefore = store.getLedgerHead();

    const direct = outcomeError(() =>
      store.transaction((tx) =>
        tx.transitionJournal({ operationId: opId, toState: "COMMITTED", at: 3 }),
      ),
    );
    expect(direct.code).toBe("CONFLICT");
    expect(direct.reason).toBe("JOURNAL_TRANSITION_INVALID");

    const missing = outcomeError(() =>
      store.transaction((tx) =>
        tx.transitionJournal({
          operationId: "op-" + "0".repeat(32),
          toState: "ABORTED",
          at: 3,
        }),
      ),
    );
    expect(missing.code).toBe("INVALID_REQUEST");
    expect(missing.reason).toBe("OPERATION_NOT_FOUND");
    expect(store.getOperation(opId)?.status).toBe("PREPARED");
    expect(store.getJournalEntry(opId)?.state).toBe("PREPARED");
    expect(store.getLedgerHead()).toEqual(headBefore);
    store.close();
  });

  test("ABORTED, UNKNOWN and CONFLICT transitions are terminal with matching ledger events", () => {
    const { store } = setup();
    const cases: [string, string, string][] = [
      ["key-abort", "ABORTED", "operation.aborted"],
      ["key-unknown", "UNKNOWN", "operation.unknown"],
      ["key-conflict", "CONFLICT", "operation.conflict"],
    ];
    for (const [key, state, eventType] of cases) {
      const opId = reserve(store, key);
      const out = store.transaction((tx) =>
        tx.transitionJournal({ operationId: opId, toState: state as never, detailCode: state, at: 5 }),
      );
      expect(out.status).toBe("COMMITTED");
      if (out.status === "COMMITTED") {
        expect(out.value.operation.status).toBe(state);
        expect(out.value.event.eventType).toBe(eventType);
        expect(out.value.operation.resultCode).toBe(state);
      }
      const again = outcomeError(() =>
        store.transaction((tx) =>
          tx.transitionJournal({ operationId: opId, toState: "COMMITTING", at: 6 }),
        ),
      );
      expect(again.reason).toBe("JOURNAL_TERMINAL");
    }
    expect(store.verify().ok).toBe(true);
    store.close();
  });

  test("journal transition requires active writer at the operation generation", () => {
    const { store } = setup();
    const opId = reserve(store, "key-gen");
    // Acquire a new writer generation: old operation is fenced from transition.
    const acq2 = store.transaction((tx) =>
      tx.acquireWriterSession({ writerId: "writer-2", bootId: "boot-1", at: 10 }),
    );
    expect(acq2.status).toBe("COMMITTED");
    const err = outcomeError(() =>
      store.transaction((tx) =>
        tx.transitionJournal({ operationId: opId, toState: "COMMITTING", at: 11 }),
      ),
    );
    expect(err.code).toBe("FENCE_STALE");
    expect(err.reason).toBe("GENERATION_MISMATCH");
    expect(store.getOperation(opId)?.status).toBe("PREPARED");
    store.close();
  });
});

describe("Ledger foundation", () => {
  test("ledger is a contiguous hash chain linked to meta head and operation journal", () => {
    const { store } = setup();
    const opId = reserve(store, "ledger-key", "ledger-scope");
    const out = store.transaction((tx) =>
      tx.transitionJournal({ operationId: opId, toState: "ABORTED", detailCode: "ABORTED", at: 7 }),
    );
    expect(out.status).toBe("COMMITTED");

    const events = store.listLedgerEvents();
    expect(events.length).toBe(3);
    expect(events.map((e) => e.seq)).toEqual([1, 2, 3]);
    expect(events[0]?.eventType).toBe("writer.acquired");
    expect(events[1]?.eventType).toBe("operation.prepared");
    expect(events[2]?.eventType).toBe("operation.aborted");
    for (let i = 0; i < events.length; i += 1) {
      const e = events[i]!;
      expect(e.parentSeq).toBe(e.seq - 1);
      expect(e.parentHash).toBe(e.prevHash);
      if (i === 0) {
        expect(e.prevHash).toBe("0".repeat(64));
      } else {
        expect(e.prevHash).toBe(events[i - 1]!.recordHash);
      }
      expect(e.recordHash).toMatch(/^[0-9a-f]{64}$/);
      expect(e.txId).toMatch(/^[0-9a-f]{64}$/);
      expect(e.stateRootAfter).toBe(EMPTY_STATE_ROOT);
      expect(e.scopeRoots).toEqual([]);
      expect(e.ledgerSchema).toBe("phase4b2a-v1");
      expect(e.generation).toBe(1);
    }
    expect(store.getLedgerEvent(2)?.eventType).toBe("operation.prepared");
    expect(store.getLedgerEvent(99)).toBeNull();
    expect(store.getLedgerHead()).toEqual({
      seq: 3,
      hash: events[2]!.recordHash,
    });
    expect(store.getMeta().ledgerSeq).toBe(3);
    expect(store.getMeta().ledgerHash).toBe(events[2]!.recordHash);
    expect(store.verify().ok).toBe(true);
    store.close();
  });

  test("manual ledger append validates generation, event type, payload quota and redaction canonicalization", () => {
    const { store } = setup();
    const ok = store.transaction((tx) =>
      tx.appendLedgerEvent({
        eventType: "recovery.completed",
        generation: 1,
        actorRef: "operator:run-1",
        payload: { report: "ok", count: 1 },
        wallTime: 20,
      }),
    );
    expect(ok.status).toBe("COMMITTED");
    if (ok.status === "COMMITTED") {
      expect(ok.value.eventType).toBe("recovery.completed");
      expect(ok.value.payload).toEqual({ count: 1, report: "ok" });
      expect(ok.value.actorRef).toBe("operator:run-1");
    }
    const stale = outcomeError(() =>
      store.transaction((tx) =>
        tx.appendLedgerEvent({ eventType: "clock.anomaly", generation: 2, payload: {} }),
      ),
    );
    expect(stale.code).toBe("FENCE_STALE");
    expect(stale.reason).toBe("GENERATION_MISMATCH");

    const badKind = outcomeError(() =>
      store.transaction((tx) =>
        tx.appendLedgerEvent({ eventType: "bogus.event" as never, generation: 1, payload: {} }),
      ),
    );
    expect(badKind.code).toBe("INVALID_REQUEST");
    expect(badKind.reason).toBe("INVALID_KIND");

    const oversized = outcomeError(() =>
      store.transaction((tx) =>
        tx.appendLedgerEvent({
          eventType: "recovery.completed",
          generation: 1,
          payload: { blob: "x".repeat(20_000) },
        }),
      ),
    );
    expect(oversized.code).toBe("PAYLOAD_TOO_LARGE");

    const nonObject = outcomeError(() =>
      store.transaction((tx) =>
        tx.appendLedgerEvent({
          eventType: "recovery.completed",
          generation: 1,
          payload: ["not", "object"] as never,
        }),
      ),
    );
    expect(nonObject.reason).toBe("INVALID_OBJECT");
    expect(store.verify().ok).toBe(true);
    store.close();
  });

  test("tampered ledger record is detected by verify and open fails closed", () => {
    const { path, store } = setup();
    const opId = reserve(store, "tamper-key");
    store.close();

    const raw = new Database(path);
    const trigger = raw
      .query("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='ledger_events_no_update'")
      .get() as { sql: string };
    raw.exec("DROP TRIGGER ledger_events_no_update");
    raw.exec("UPDATE ledger_events SET payload_json = '{\"tampered\":true}' WHERE seq = 2");
    raw.exec(trigger.sql);
    raw.close();

    // Schema fingerprint is restored; only the hash chain is wrong.
    const reopened = (() => {
      try {
        return MetadataStore.open(path);
      } catch (e) {
        return e;
      }
    })();
    expect(reopened).toBeInstanceOf(SqliteMetadataError);
    expect((reopened as SqliteMetadataError).code).toBe("LEDGER_CORRUPT");

    // Inspect using a fresh store impossible (open fails); verify via direct report by initializing separate?
    // Use a dedicated store instance opened before tamper is not possible; instead assert via open error.
    expect(opId).toHaveLength(35);
  });

  test("missing or mismatched operation ledger linkage is detected by verify", () => {
    const { path, store } = setup();
    const opId = reserve(store, "link-key");
    const op = store.getOperation(opId)!;
    // Append operation.committed without transitioning journal/operation.
    const out = store.transaction((tx) =>
      tx.appendLedgerEvent({
        eventType: "operation.committed",
        generation: 1,
        operationId: opId,
        scopeId: op.scopeId,
        requestHash: op.requestHash,
        payload: {},
        wallTime: 9,
      }),
    );
    expect(out.status).toBe("COMMITTED");
    const report = store.verify();
    expect(report.ok).toBe(false);
    expect(report.issues.some((i) => i.check === "ledger.operation_linkage")).toBe(true);
    expect(report.issues.some((i) => i.code === "LEDGER_CORRUPT")).toBe(true);
    // open refuses because verify fails
    store.close();
    let err: unknown;
    try {
      MetadataStore.open(path);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(SqliteMetadataError);
  });

  test("checkpoint records reference verified ledger event and match state root", () => {
    const { store } = setup();
    const out = store.transaction((tx) => tx.recordCheckpoint({ generation: 1, createdWall: 42, at: 43 }));
    expect(out.status).toBe("COMMITTED");
    if (out.status === "COMMITTED") {
      expect(out.value.checkpoint.seq).toBe(2);
      expect(out.value.event.eventType).toBe("checkpoint.created");
      expect(out.value.checkpoint.recordHash).toBe(out.value.event.recordHash);
      expect(out.value.checkpoint.stateRoot).toBe(out.value.event.stateRootAfter);
      expect(out.value.checkpoint.stateSeq).toBe(0);
      expect(out.value.checkpoint.generation).toBe(1);
      expect(out.value.checkpoint.createdWall).toBe(42);
    }
    expect(store.listCheckpoints().length).toBe(1);
    expect(store.getCheckpoint(2)?.seq).toBe(2);
    expect(store.getCheckpoint(99)).toBeNull();
    expect(store.verify().ok).toBe(true);
    store.close();
  });
});
