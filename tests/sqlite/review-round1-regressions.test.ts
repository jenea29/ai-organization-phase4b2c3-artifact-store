import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { closeSync, openSync, writeSync } from "node:fs";
import {
  EMPTY_STATE_ROOT,
  MetadataStore,
  SqliteMetadataError,
  deriveOperationId,
  computeLedgerRecordHash,
} from "../../implementation/storage/sqlite";
import { METADATA_FAILURE_REASONS } from "../../implementation/storage/sqlite/errors";
import { STORAGE_ERROR_CODES } from "../../implementation/storage/types";
import { applyMigrationPlan, type MigrationStep } from "../../implementation/storage/sqlite/migrations";
import { cleanupTempDirs, tempWorkspace } from "./helpers";

afterEach(() => cleanupTempDirs());

const HASH = "a".repeat(64);

function setup() {
  const { path } = tempWorkspace();
  const store = MetadataStore.initialize(path);
  const out = store.transaction((tx) =>
    tx.acquireWriterSession({ writerId: "w", bootId: "b", at: 10 }),
  );
  expect(out.status).toBe("COMMITTED");
  return { path, store };
}

describe("Review round 1 - schema and fingerprint regressions", () => {
  test("scalar JSON values 0..9 are accepted in state projection (CHECK length >= 1)", () => {
    const { store } = setup();
    const out = store.transaction((tx) => {
      const results = [];
      for (let i = 0; i <= 9; i += 1) {
        results.push(
          tx.applyStateProjectionChange({
            scopeId: "scalar-scope",
            itemKey: "n-" + i,
            present: true,
            value: i,
            generation: 1,
            at: 5,
          }).item.valueJson,
        );
      }
      tx.appendLedgerEvent({ eventType: "recovery.completed", generation: 1, payload: {}, wallTime: 5 });
      return results;
    });
    expect(out.status).toBe("COMMITTED");
    if (out.status === "COMMITTED") {
      expect(out.value).toEqual(["0", "1", "2", "3", "4", "5", "6", "7", "8", "9"]);
    }
    expect(store.verify().ok).toBe(true);
    store.close();
  });

  test("extra object named sqliteXevil is detected on open", () => {
    const a = tempWorkspace();
    const s = MetadataStore.initialize(a.path);
    s.close();
    const b = tempWorkspace();
    writeFileSync(b.path, readFileSync(a.path));
    const raw = new Database(b.path);
    raw.exec("CREATE TABLE sqliteXevil (id INTEGER PRIMARY KEY)");
    raw.close();
    let err: unknown;
    try {
      MetadataStore.open(b.path);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(SqliteMetadataError);
    expect((err as SqliteMetadataError).code).toBe("SCHEMA_UNSUPPORTED");
  });

  test("tables are STRICT and text primary keys reject NULL", () => {
    const a = tempWorkspace();
    const s = MetadataStore.initialize(a.path);
    s.close();
    const raw = new Database(a.path);
    expect(() => raw.exec("UPDATE clock_state SET wall_high_water = 'not-an-int' WHERE id = 1")).toThrow();
    expect(() =>
      raw.exec(
        "INSERT INTO state_meta(scope_id, state_seq, state_root, generation, updated_seq) VALUES (NULL, 1, '" +
          "a".repeat(64) +
          "', 1, 1)",
      ),
    ).toThrow();
    // STRICT markers present in sqlite_master SQL.
    const sql = raw
      .query("SELECT sql FROM sqlite_master WHERE type='table' AND name='meta'")
      .get() as { sql: string };
    expect(sql.sql.toUpperCase()).toContain("STRICT");
    raw.close();
  });

  test("invalid initialization options are validated before file creation", () => {
    const a = tempWorkspace();
    let err: unknown;
    try {
      MetadataStore.initialize(a.path, { storeId: "bad-id" });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(SqliteMetadataError);
    expect((err as SqliteMetadataError).code).toBe("INVALID_REQUEST");
    expect(existsSync(a.path)).toBe(false);
    // Same path can now be initialized cleanly.
    const s = MetadataStore.initialize(a.path);
    s.close();
  });

  test("invalid header page size is rejected before SQLite open", () => {
    const a = tempWorkspace();
    const s = MetadataStore.initialize(a.path);
    s.close();
    const copy = tempWorkspace();
    writeFileSync(copy.path, readFileSync(a.path));
    const fd = openSync(copy.path, "r+");
    writeSync(fd, Buffer.from([0x02, 0x01]), 0, 2, 16);
    closeSync(fd);
    let err: unknown;
    try {
      MetadataStore.open(copy.path);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(SqliteMetadataError);
    expect((err as SqliteMetadataError).code).toBe("CORRUPT");
    expect((err as SqliteMetadataError).reason).toBe("INVALID_SQLITE_HEADER");
  });
});

describe("Review round 1 - transaction handle and async regressions", () => {
  test("leaked transaction handle cannot mutate a later transaction", () => {
    const { store } = setup();
    let leaked: unknown;
    const first = store.transaction((tx) => {
      leaked = tx;
      return 1;
    });
    expect(first.status).toBe("COMMITTED");
    let leakedError: unknown;
    const second = store.transaction((tx2) => {
      try {
        (leaked as { acquireWriterSession: (x: unknown) => unknown }).acquireWriterSession({
          writerId: "evil",
          bootId: "b",
          at: 11,
        });
      } catch (e) {
        leakedError = e;
      }
      return "outer-ok";
    });
    expect(second).toEqual({ status: "COMMITTED", value: "outer-ok" });
    expect(leakedError).toBeInstanceOf(SqliteMetadataError);
    expect((leakedError as SqliteMetadataError).reason).toBe("NO_ACTIVE_TRANSACTION");
    expect(store.getMeta().writerGeneration).toBe(1);
    store.close();
  });

  test("async callback is rejected, rolled back and never committed", () => {
    const { store } = setup();
    const before = store.getMeta();
    const outcome = store.transaction((async () => {
      return "nope";
    }) as unknown as () => string);
    expect(outcome.status).toBe("ROLLED_BACK");
    if (outcome.status === "ROLLED_BACK") {
      expect(outcome.error.reason).toBe("ASYNC_CALLBACK_NOT_ALLOWED");
    }
    expect(store.getMeta().ledgerSeq).toBe(before.ledgerSeq);
    // Store remains healthy and usable.
    const ok = store.transaction(() => 5);
    expect(ok).toEqual({ status: "COMMITTED", value: 5 });
    store.close();
  });

  test("async callback mutating inside transaction is rolled back with sync prefix", () => {
    const { store } = setup();
    const outcome = store.transaction((tx) => {
      tx.acquireWriterSession({ writerId: "w2", bootId: "b", at: 20 });
      return Promise.resolve("late");
    });
    expect(outcome.status).toBe("ROLLED_BACK");
    expect(store.getMeta().writerGeneration).toBe(1);
    expect(store.verify().ok).toBe(true);
    store.close();
  });
});

describe("Review round 1 - public append and verification linkage", () => {
  test("public append rejects system-owned event types and operation events without operationId", () => {
    const { store } = setup();
    for (const eventType of [
      "writer.acquired",
      "checkpoint.created",
      "freeze.activated",
      "conflict.detected",
      "schema.migrated",
      "restore.activated",
    ]) {
      const out = store.transaction((tx) =>
        tx.appendLedgerEvent({ eventType, generation: 1, payload: {}, wallTime: 12 }),
      );
      expect(out.status).toBe("ROLLED_BACK");
      if (out.status === "ROLLED_BACK") {
        expect(out.error.code).toBe("INVALID_REQUEST");
        expect(out.error.reason).toBe("INVALID_KIND");
      }
    }
    const noOp = store.transaction((tx) =>
      tx.appendLedgerEvent({
        eventType: "operation.committed",
        generation: 1,
        payload: {},
        wallTime: 12,
      }),
    );
    expect(noOp.status).toBe("ROLLED_BACK");
    if (noOp.status === "ROLLED_BACK") {
      expect(noOp.error.reason).toBe("OPERATION_REQUIRED");
    }
    expect(store.verify().ok).toBe(true);
    store.close();
  });

  test("orphan checkpoint event or freeze event is detected by verify", () => {
    const { path, store } = setup();
    const cp = store.transaction((tx) => tx.recordCheckpoint({ generation: 1, at: 5 }));
    expect(cp.status).toBe("COMMITTED");
    store.close();
    // Remove checkpoints row via raw SQL by dropping its delete trigger and
    // restoring it afterward to keep schema fingerprint intact.
    const raw = new Database(path);
    const trigger = raw
      .query("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='checkpoints_no_delete'")
      .get() as { sql: string };
    raw.exec("DROP TRIGGER checkpoints_no_delete");
    raw.exec("DELETE FROM checkpoints");
    raw.exec(trigger.sql);
    raw.close();
    let err: unknown;
    try {
      MetadataStore.open(path);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(SqliteMetadataError);
    expect((err as SqliteMetadataError).code).toBe("INTEGRITY_FAILURE");
  });

  test("freeze event without incident row is detected by verify", () => {
    const { path, store } = setup();
    // Close store, inject a freeze.activated ledger event manually with valid
    // hash chain is hard; instead use raw delete of incident after activation
    // and restore trigger to preserve fingerprint.
    const inc = store.transaction((tx) =>
      tx.activateIncident({
        incidentId: "inc-" + "b".repeat(32),
        kind: "UNKNOWN",
        reasonCode: "UNKNOWN",
        generation: 1,
        at: 20,
      }),
    );
    expect(inc.status).toBe("COMMITTED");
    store.close();
    const raw = new Database(path);
    const trigger = raw
      .query("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='incidents_no_delete'")
      .get() as { sql: string };
    raw.exec("DROP TRIGGER incidents_no_delete");
    raw.exec("DELETE FROM incidents");
    raw.exec(trigger.sql);
    raw.close();
    let err: unknown;
    try {
      MetadataStore.open(path);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(SqliteMetadataError);
  });
});

describe("Review round 1 - clock, writer release and migrate regressions", () => {
  test("frozen store still permits diagnostic clock anomaly recording but remains frozen", () => {
    const { store } = setup();
    const inc = store.transaction((tx) =>
      tx.activateIncident({ kind: "CLOCK_ANOMALY", reasonCode: "CLOCK_ANOMALY", generation: 1, at: 20 }),
    );
    expect(inc.status).toBe("COMMITTED");
    const clock = store.transaction((tx) =>
      tx.updateClockState({ wallTime: 100, monoTime: 5, bootId: "b", sourceStatus: "VALID", at: 21 }),
    );
    expect(clock.status).toBe("COMMITTED");
    expect(store.isFrozen()).toBe(true);
    const blocked = store.transaction((tx) =>
      tx.applyStateProjectionChange({
        scopeId: "s",
        itemKey: "k",
        present: true,
        value: 1,
        generation: 1,
        at: 22,
      }),
    );
    expect(blocked.status).toBe("ROLLED_BACK");
    expect(store.verify().ok).toBe(true);
    store.close();
  });

  test("releaseWriterSession rejects released_at before acquired_at as input validation", () => {
    const { store } = setup();
    const out = store.transaction((tx) =>
      tx.releaseWriterSession({ generation: 1, at: 5 }),
    );
    expect(out.status).toBe("ROLLED_BACK");
    if (out.status === "ROLLED_BACK") {
      expect(out.error.code).toBe("INVALID_REQUEST");
      expect(out.error.reason).toBe("INVALID_NUMBER");
    }
    expect(store.getActiveWriterSession()?.generation).toBe(1);
    store.close();
  });

  test("migrate() returns UP_TO_DATE without an active writer", () => {
    const a = tempWorkspace();
    const s = MetadataStore.initialize(a.path);
    expect(s.migrate()).toEqual({ status: "UP_TO_DATE", version: 1 });
    s.close();
  });
});

describe("Review round 1 - migration regressions", () => {
  const planMulti: readonly MigrationStep[] = [
    {
      version: 2,
      name: "add_notes_table",
      statements: ["CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL)"],
    },
    {
      version: 3,
      name: "add_notes_index",
      statements: ["CREATE INDEX notes_body_idx ON notes(body)"],
    },
  ];

  function readyForMigration() {
    const { path, store } = setup();
    store.close();
    return path;
  }

  test("multi-step forward migration applies both steps with sequential ledger events", () => {
    const path = readyForMigration();
    const raw = new Database(path);
    const report = applyMigrationPlan(raw, planMulti, { backupVerified: true, at: 30 });
    expect(report.status).toBe("MIGRATED");
    expect(report.fromVersion).toBe(1);
    expect(report.toVersion).toBe(3);
    expect(report.applied.map((a) => a.version)).toEqual([2, 3]);
    expect(report.ledgerSeq).toBe(3);
    const metas = raw
      .query("SELECT seq, event_type, prev_hash, record_hash FROM ledger_events ORDER BY seq")
      .all() as { seq: number; event_type: string; prev_hash: string; record_hash: string }[];
    expect(metas.map((m) => m.event_type)).toEqual(["writer.acquired", "schema.migrated", "schema.migrated"]);
    expect(metas[2]!.prev_hash).toBe(metas[1]!.record_hash);
    raw.close();
  });

  test("partial multi-step failure keeps earlier committed step (forward-only)", () => {
    const path = readyForMigration();
    const raw = new Database(path);
    const failingPlan: MigrationStep[] = [
      planMulti[0]!,
      {
        version: 3,
        name: "broken_sql",
        statements: ["CREATE TABLE broken_syntax ("],
      },
    ];
    let failed: unknown;
    try {
      applyMigrationPlan(raw, failingPlan, { backupVerified: true, at: 31 });
    } catch (e) {
      failed = e;
    }
    expect(failed).toBeInstanceOf(SqliteMetadataError);
    const meta = raw.query("SELECT schema_version, ledger_seq FROM meta WHERE id = 1").get() as {
      schema_version: number;
      ledger_seq: number;
    };
    expect(meta).toEqual({ schema_version: 2, ledger_seq: 2 });
    const notes = raw.query("SELECT name FROM sqlite_master WHERE type='table' AND name='notes'").get();
    expect(notes).not.toBeNull();
    const broken = raw.query("SELECT name FROM sqlite_master WHERE type='table' AND name='broken_syntax'").get();
    expect(broken).toBeNull();
    raw.close();
  });

  test("migration precheck rejects schema drift/extra object before writing", () => {
    const path = readyForMigration();
    const raw = new Database(path);
    raw.exec("CREATE TABLE drift_extra (id INTEGER PRIMARY KEY)");
    let err: unknown;
    try {
      applyMigrationPlan(raw, [planMulti[0]!], { backupVerified: true, at: 32 });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(SqliteMetadataError);
    expect((err as SqliteMetadataError).code).toBe("SCHEMA_UNSUPPORTED");
    const meta = raw.query("SELECT schema_version FROM meta WHERE id = 1").get() as {
      schema_version: number;
    };
    expect(meta.schema_version).toBe(1);
    raw.close();
  });

  test("migration SQL rejects transaction control/PRAGMA/ATTACH statements", () => {
    const path = readyForMigration();
    const raw = new Database(path);
    for (const stmt of [
      "COMMIT",
      "ROLLBACK",
      "BEGIN IMMEDIATE",
      "PRAGMA journal_mode=WAL",
      "ATTACH DATABASE '/data/data/com.termux/files/usr/tmp/x.db' AS x",
    ]) {
      let err: unknown;
      try {
        applyMigrationPlan(
          raw,
          [{ version: 2, name: "forbidden_sql", statements: [stmt] }],
          { backupVerified: true, at: 33 },
        );
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(SqliteMetadataError);
      if (err instanceof SqliteMetadataError) {
        expect(err.reason).toBe("MIGRATION_UNKNOWN_STEP");
      }
    }
    const meta = raw.query("SELECT schema_version FROM meta WHERE id = 1").get() as {
      schema_version: number;
    };
    expect(meta.schema_version).toBe(1);
    raw.close();
  });

  test("migration COMMIT failure is UNKNOWN, not auto-rollback, and connection is closed fail-closed", () => {
    const path = readyForMigration();
    const raw = new Database(path);
    const reader = new Database(path, { readonly: false });
    reader.exec("BEGIN DEFERRED");
    reader.query("SELECT count(*) AS n FROM meta").get();
    let err: unknown;
    try {
      applyMigrationPlan(raw, [planMulti[0]!], { backupVerified: true, at: 34 });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(SqliteMetadataError);
    if (err instanceof SqliteMetadataError) {
      expect(err.code).toBe("UNKNOWN");
      expect(err.reason).toBe("COMMIT_FAILED");
    }
    // Runner must have closed raw on ambiguous commit; further use fails.
    expect(() => raw.query("SELECT 1").get()).toThrow();
    reader.exec("ROLLBACK");
    reader.close();
    const reopened = MetadataStore.open(path);
    expect(reopened.verify().ok).toBe(true);
    expect(reopened.getMeta().schemaVersion).toBe(1);
    reopened.close();
  });
});

describe("Review round 1 - static reason/code closure and pinned vectors", () => {
  test("all static SqliteMetadataError literals use closed code/reason vocabularies", () => {
    const dir = new URL("../../implementation/storage/sqlite/", import.meta.url);
    const fs = require("node:fs") as typeof import("node:fs");
    const path = require("node:path") as typeof import("node:path");
    const codes = new Set<string>(STORAGE_ERROR_CODES as readonly string[]);
    const reasons = new Set<string>(METADATA_FAILURE_REASONS as readonly string[]);
    let checked = 0;
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith(".ts")) continue;
      const src = fs.readFileSync(new URL(name, dir), "utf8");
      const re = /new SqliteMetadataError\(\s*"([A-Z0-9_]+)"\s*,\s*"([A-Z0-9_]+)"/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(src)) !== null) {
        checked += 1;
        expect(codes.has(m[1]!)).toBe(true);
        expect(reasons.has(m[2]!)).toBe(true);
      }
    }
    expect(checked).toBeGreaterThan(50);
  });

  test("pinned operationId and ledger record hash vectors", () => {
    expect(deriveOperationId("key-vector", "scope-vector")).toBe(
      "op-f6650b8d890bf8daaab7aafc9fde957d",
    );
    const zero = "0".repeat(64);
    const hash = computeLedgerRecordHash({
      ledgerSchema: "phase4b2a-v1",
      seq: 1,
      generation: 1,
      txId: "1".repeat(64),
      operationId: null,
      scopeId: null,
      eventType: "writer.acquired",
      parentSeq: 0,
      parentHash: zero,
      prevHash: zero,
      requestHash: null,
      intentHash: null,
      tempProofDigest: null,
      actorRef: null,
      stateRootAfter: EMPTY_STATE_ROOT,
      scopeRoots: [],
      payload: { writerId: "writer-vector" },
      wallTime: 1,
      monoTime: null,
      bootId: "boot-vector",
      clockStatus: null,
    });
    expect(hash).toBe("6848e46718c614acdcf41e5be024d8fae3d473caea356704016d9d2328ee11e5");
  });
});
