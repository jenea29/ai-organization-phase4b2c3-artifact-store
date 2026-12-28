import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  EMPTY_STATE_ROOT,
  MetadataStore,
  STATE_DOMAIN,
  SqliteMetadataError,
  canonicalJson,
  sha256Hex,
} from "../../implementation/storage/sqlite";
import { applyMigrationPlan, type MigrationStep } from "../../implementation/storage/sqlite/migrations";
import { cleanupTempDirs, tempWorkspace } from "./helpers";

afterEach(() => cleanupTempDirs());

const HASH = "d".repeat(64);

function setup(options: Record<string, unknown> = {}) {
  const { dir, path } = tempWorkspace();
  const store = MetadataStore.initialize(path, options as never);
  const acquired = store.transaction((tx) =>
    tx.acquireWriterSession({ writerId: "writer-1", bootId: "boot-1", at: 1 }),
  );
  expect(acquired.status).toBe("COMMITTED");
  return { dir, path, store };
}

function outcomeError(fn: () => unknown): SqliteMetadataError {
  const out = fn() as { status: string; error?: SqliteMetadataError };
  expect(out.status).toBe("ROLLED_BACK");
  const err = out.error as SqliteMetadataError;
  expect(err).toBeInstanceOf(SqliteMetadataError);
  return err;
}

function scopeRoot(_scopeId: string, items: unknown[]): string {
  const sorted = [...(items as { key: string }[])].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return sha256Hex(STATE_DOMAIN + canonicalJson(sorted));
}

function expectedItem(scopeId: string, key: string, present: boolean, value: unknown, version: number, blob?: { sha256: string; size: number }) {
  return {
    scopeId,
    key,
    present,
    value: present ? value : null,
    artifactRef: blob ? { sha256: blob.sha256, size: blob.size } : null,
    version,
  };
}

describe("StateStore projection metadata", () => {
  test("canonical scope/global roots match B.1 formula and update per item version", () => {
    const { store } = setup();
    const out1 = store.transaction((tx) => {
      const change = tx.applyStateProjectionChange({
        scopeId: "scope-1",
        itemKey: "item-a",
        present: true,
        value: { b: 2, a: 1 },
        generation: 1,
        at: 5,
      });
      tx.appendLedgerEvent({
        eventType: "recovery.completed",
        generation: 1,
        payload: { projection: "item-a" },
        wallTime: 5,
      });
      return change;
    });
    expect(out1.status).toBe("COMMITTED");
    const itemA = expectedItem("scope-1", "item-a", true, { a: 1, b: 2 }, 1);
    const root1 = scopeRoot("scope-1", [itemA]);
    const global1 = sha256Hex(STATE_DOMAIN + canonicalJson([{ scopeId: "scope-1", root: root1 }]));
    if (out1.status === "COMMITTED") {
      expect(out1.value.scopeRoot).toBe(root1);
      expect(out1.value.stateRoot).toBe(global1);
      expect(out1.value.stateSeq).toBe(1);
      expect(out1.value.item.version).toBe(1);
    }
    expect(store.getStateMeta("scope-1")?.stateRoot).toBe(root1);
    expect(store.getStateMeta("scope-1")?.stateSeq).toBe(1);
    expect(store.getMeta().stateRoot).toBe(global1);
    expect(store.getMeta().stateSeq).toBe(1);
    expect(store.getLedgerHead().seq).toBe(2);
    expect(store.listLedgerEvents()[1]?.stateRootAfter).toBe(global1);
    expect(store.listLedgerEvents()[1]?.scopeRoots).toEqual([{ scopeId: "scope-1", root: root1 }]);
    expect(store.verify().ok).toBe(true);

    // second item in same scope + item in second scope, then tombstone
    const out2 = store.transaction((tx) => {
      tx.applyStateProjectionChange({
        scopeId: "scope-1",
        itemKey: "item-b",
        present: true,
        value: "hello",
        blobSha256: HASH,
        blobSize: 12,
        generation: 1,
        at: 6,
      });
      tx.applyStateProjectionChange({
        scopeId: "scope-2",
        itemKey: "item-c",
        present: true,
        value: [1, 2, 3],
        generation: 1,
        at: 6,
      });
      tx.appendLedgerEvent({ eventType: "recovery.completed", generation: 1, payload: {}, wallTime: 6 });
      return true;
    });
    expect(out2.status).toBe("COMMITTED");
    const itemsScope1 = [
      expectedItem("scope-1", "item-a", true, { a: 1, b: 2 }, 1),
      expectedItem("scope-1", "item-b", true, "hello", 1, { sha256: HASH, size: 12 }),
    ];
    const s1root = scopeRoot("scope-1", itemsScope1);
    const s2root = scopeRoot("scope-2", [expectedItem("scope-2", "item-c", true, [1, 2, 3], 1)]);
    const global2 = sha256Hex(
      STATE_DOMAIN +
        canonicalJson([
          { scopeId: "scope-1", root: s1root },
          { scopeId: "scope-2", root: s2root },
        ]),
    );
    expect(store.getMeta().stateRoot).toBe(global2);
    expect(store.getMeta().stateSeq).toBe(3);
    expect(store.getStateItem("scope-1", "item-b")?.version).toBe(1);
    expect(store.listStateItems("scope-1").length).toBe(2);
    expect(store.listStateItems().length).toBe(3);
    expect(store.getStateItem("scope-1", "missing")).toBeNull();

    // tombstone item-a: version increments, tombstone participates in root
    const tomb = store.transaction((tx) => {
      const change = tx.applyStateProjectionChange({
        scopeId: "scope-1",
        itemKey: "item-a",
        present: false,
        generation: 1,
        at: 7,
      });
      tx.appendLedgerEvent({ eventType: "recovery.completed", generation: 1, payload: {}, wallTime: 7 });
      return change;
    });
    expect(tomb.status).toBe("COMMITTED");
    if (tomb.status === "COMMITTED") {
      expect(tomb.value.item.present).toBe(false);
      expect(tomb.value.item.valueJson).toBeNull();
      expect(tomb.value.item.version).toBe(2);
      const items = [
        expectedItem("scope-1", "item-a", false, null, 2),
        expectedItem("scope-1", "item-b", true, "hello", 1, { sha256: HASH, size: 12 }),
      ];
      expect(tomb.value.scopeRoot).toBe(scopeRoot("scope-1", items));
    }
    expect(store.verify().ok).toBe(true);
    store.close();
  });

  test("invalid projection inputs and oversized value are rejected", () => {
    const { store } = setup();
    const big = outcomeError(() =>
      store.transaction((tx) =>
        tx.applyStateProjectionChange({
          scopeId: "scope-1",
          itemKey: "big",
          present: true,
          value: "x".repeat(70_000),
          generation: 1,
          at: 2,
        }),
      ),
    );
    expect(big.code).toBe("PAYLOAD_TOO_LARGE");

    const blobMismatch = outcomeError(() =>
      store.transaction((tx) =>
        tx.applyStateProjectionChange({
          scopeId: "scope-1",
          itemKey: "blob",
          present: true,
          value: "v",
          blobSha256: HASH,
          generation: 1,
          at: 2,
        }),
      ),
    );
    expect(blobMismatch.code).toBe("INVALID_REQUEST");

    const tombWithValue = outcomeError(() =>
      store.transaction((tx) =>
        tx.applyStateProjectionChange({
          scopeId: "scope-1",
          itemKey: "t",
          present: false,
          value: "should-not-exist",
          generation: 1,
          at: 2,
        }),
      ),
    );
    expect(tombWithValue.code).toBe("INVALID_REQUEST");
    expect(store.getMeta().stateSeq).toBe(0);
    store.close();
  });

  test("projection without ledger event and raw projection tamper are detected by verify", () => {
    const { path, store } = setup();
    const noEvent = store.transaction((tx) =>
      tx.applyStateProjectionChange({
        scopeId: "scope-1",
        itemKey: "item-a",
        present: true,
        value: { x: 1 },
        generation: 1,
        at: 5,
      }),
    );
    expect(noEvent.status).toBe("COMMITTED");
    const report = store.verify();
    expect(report.ok).toBe(false);
    expect(report.issues.some((i) => i.check === "ledger.state_root")).toBe(true);
    store.close();

    // Raw tamper of projection value while keeping meta/ledger untouched.
    const raw = new Database(path);
    raw.exec("UPDATE state_items SET value_json = '{\"x\":2}' WHERE scope_id = 'scope-1' AND item_key = 'item-a'");
    raw.close();
    let err: unknown;
    try {
      MetadataStore.open(path);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(SqliteMetadataError);
    expect((err as SqliteMetadataError).code).toBe("STATE_ROOT_MISMATCH");
  });

  test("empty state root constant matches formula", () => {
    expect(EMPTY_STATE_ROOT).toBe(sha256Hex(STATE_DOMAIN + "[]"));
  });
});

describe("Freeze and incident metadata", () => {
  test("incident activation freezes store, persists, blocks writes, and cannot be cleared", () => {
    const { path, store } = setup();
    const incidentId = "inc-" + "a".repeat(32);
    const acq = store.transaction((tx) =>
      tx.activateIncident({
        incidentId,
        kind: "CONFLICT",
        reasonCode: "LEDGER_CORRUPT",
        eventType: "conflict.detected",
        generation: 1,
        at: 10,
      }),
    );
    expect(acq.status).toBe("COMMITTED");
    if (acq.status === "COMMITTED") {
      expect(acq.value.incident.incidentId).toBe(incidentId);
      expect(acq.value.incident.kind).toBe("CONFLICT");
      expect(acq.value.incident.active).toBe(true);
      expect(acq.value.incident.scopeId).toBeNull();
      expect(acq.value.incident.createdSeq).toBe(acq.value.event.seq);
      expect(acq.value.event.eventType).toBe("conflict.detected");
      expect(acq.value.event.payload).toEqual({
        incidentId,
        kind: "CONFLICT",
        reasonCode: "LEDGER_CORRUPT",
        scopeId: null,
      });
    }
    expect(store.isFrozen()).toBe(true);
    expect(store.getMeta().freezeAll).toBe(true);
    expect(store.getIncident(incidentId)?.active).toBe(true);
    expect(store.listIncidents().length).toBe(1);
    expect(store.verify().ok).toBe(true);

    // Business mutations blocked while frozen.
    const reserveFrozen = outcomeError(() =>
      store.transaction((tx) =>
        tx.reserveOperation({
          idempotencyKey: "k-freeze",
          requestHash: HASH,
          opType: "state.put",
          scopeId: "scope-1",
          logicalKey: "x",
          generation: 1,
          at: 11,
        }),
      ),
    );
    expect(reserveFrozen.code).toBe("FROZEN");
    expect(reserveFrozen.reason).toBe("FREEZE_ACTIVE");

    const projFrozen = outcomeError(() =>
      store.transaction((tx) =>
        tx.applyStateProjectionChange({
          scopeId: "scope-1",
          itemKey: "x",
          present: true,
          value: 1,
          generation: 1,
          at: 11,
        }),
      ),
    );
    expect(projFrozen.code).toBe("FROZEN");

    const checkpointFrozen = outcomeError(() =>
      store.transaction((tx) => tx.recordCheckpoint({ generation: 1, at: 11 })),
    );
    expect(checkpointFrozen.code).toBe("FROZEN");

    // Persistence across reopen
    store.close();
    const reopened = MetadataStore.open(path);
    expect(reopened.isFrozen()).toBe(true);
    expect(reopened.getMeta().freezeAll).toBe(true);
    expect(reopened.getIncident(incidentId)?.reasonCode).toBe("LEDGER_CORRUPT");
    reopened.close();

    // Raw unfreeze/delete attempts are blocked by triggers / detected as inconsistency.
    const raw = new Database(path);
    expect(() => raw.exec("UPDATE incidents SET active = 0")).toThrow();
    expect(() => raw.exec("DELETE FROM incidents")).toThrow();
    raw.exec("UPDATE meta SET freeze_all = 0 WHERE id = 1");
    raw.close();
    let err: unknown;
    try {
      MetadataStore.open(path);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(SqliteMetadataError);
  });

  test("scope incident also freezes all writes fail-closed and records evidence ref", () => {
    const { store } = setup();
    const out = store.transaction((tx) =>
      tx.activateIncident({
        kind: "UNKNOWN",
        scopeId: "scope-7",
        reasonCode: "UNKNOWN",
        evidenceRef: "evidence/run-1",
        eventType: "freeze.activated",
        generation: 1,
        at: 3,
      }),
    );
    expect(out.status).toBe("COMMITTED");
    if (out.status === "COMMITTED") {
      expect(out.value.incident.scopeId).toBe("scope-7");
      expect(out.value.incident.evidenceRef).toBe("evidence/run-1");
      expect(out.value.event.scopeId).toBe("scope-7");
    }
    expect(store.isFrozen()).toBe(true);
    expect(store.isFrozen("any-scope")).toBe(true);
    expect(store.getMeta().freezeAll).toBe(true);
    expect(store.verify().ok).toBe(true);
    store.close();
  });
});

describe("Clock state persistence", () => {
  test("clock high-water persists, detects rollbacks, and status never downgrades", () => {
    const { path, store } = setup({
      bootId: "boot-a",
      clockStatus: "VALID",
      clockWallHighWater: 100,
      clockMonoHighWater: 10,
    });
    expect(store.getClockState()).toEqual({
      wallHighWater: 100,
      monoHighWater: 10,
      bootId: "boot-a",
      sequence: 0,
      status: "VALID",
      anomalyFlags: "",
      updatedAt: expect.any(Number),
    });
    const ok = store.transaction((tx) =>
      tx.updateClockState({ wallTime: 110, monoTime: 20, bootId: "boot-a", sourceStatus: "VALID", at: 5 }),
    );
    expect(ok.status).toBe("COMMITTED");
    if (ok.status === "COMMITTED") {
      expect(ok.value.clock.wallHighWater).toBe(110);
      expect(ok.value.clock.monoHighWater).toBe(20);
      expect(ok.value.clock.sequence).toBe(1);
      expect(ok.value.clock.status).toBe("VALID");
      expect(ok.value.anomalyFlags).toEqual([]);
    }
    store.close();

    const reopened = MetadataStore.open(path);
    expect(reopened.getClockState().wallHighWater).toBe(110);
    expect(reopened.getClockState().bootId).toBe("boot-a");
    expect(reopened.getClockState().sequence).toBe(1);

    const rollback = reopened.transaction((tx) =>
      tx.updateClockState({ wallTime: 90, monoTime: 21, bootId: "boot-a", sourceStatus: "VALID", at: 6 }),
    );
    expect(rollback.status).toBe("COMMITTED");
    if (rollback.status === "COMMITTED") {
      expect(rollback.value.clock.wallHighWater).toBe(110);
      expect(rollback.value.clock.status).toBe("ANOMALY");
      expect(rollback.value.clock.sequence).toBe(2);
      expect(rollback.value.anomalyFlags).toContain("CLOCK_ROLLBACK");
    }
    const afterAnomaly = reopened.transaction((tx) =>
      tx.updateClockState({ wallTime: 120, monoTime: 30, bootId: "boot-a", sourceStatus: "VALID", at: 7 }),
    );
    expect(afterAnomaly.status).toBe("COMMITTED");
    if (afterAnomaly.status === "COMMITTED") {
      expect(afterAnomaly.value.clock.wallHighWater).toBe(120);
      expect(afterAnomaly.value.clock.status).toBe("ANOMALY");
      expect(afterAnomaly.value.clock.anomalyFlags).toContain("CLOCK_ROLLBACK");
      expect(afterAnomaly.value.anomalyFlags).toEqual([]);
      expect(afterAnomaly.value.clock.sequence).toBe(3);
    }
    expect(reopened.verify().ok).toBe(true);
    reopened.close();
  });

  test("monotonic rollback within same boot is flagged; boot change resets mono epoch", () => {
    const { store } = setup({
      bootId: "boot-b",
      clockStatus: "VALID",
      clockWallHighWater: 500,
      clockMonoHighWater: 50,
    });
    const monoRollback = store.transaction((tx) =>
      tx.updateClockState({ wallTime: 510, monoTime: 40, bootId: "boot-b", sourceStatus: "VALID", at: 5 }),
    );
    expect(monoRollback.status).toBe("COMMITTED");
    if (monoRollback.status === "COMMITTED") {
      expect(monoRollback.value.clock.monoHighWater).toBe(50);
      expect(monoRollback.value.anomalyFlags).toContain("CLOCK_MONOTONIC_ROLLBACK");
      expect(monoRollback.value.clock.status).toBe("ANOMALY");
    }
    store.close();

    const second = setup({
      bootId: "boot-c",
      clockStatus: "VALID",
      clockWallHighWater: 500,
      clockMonoHighWater: 50,
    });
    const bootChange = second.store.transaction((tx) =>
      tx.updateClockState({ wallTime: 520, monoTime: 5, bootId: "boot-d", sourceStatus: "VALID", at: 6 }),
    );
    expect(bootChange.status).toBe("COMMITTED");
    if (bootChange.status === "COMMITTED") {
      expect(bootChange.value.clock.bootId).toBe("boot-d");
      expect(bootChange.value.clock.monoHighWater).toBe(5);
      expect(bootChange.value.clock.wallHighWater).toBe(520);
      expect(bootChange.value.clock.status).toBe("VALID");
      expect(bootChange.value.anomalyFlags).toEqual([]);
    }
    expect(second.store.verify().ok).toBe(true);
    second.store.close();
  });

  test("clock anomaly can be linked to a clock.anomaly ledger event", () => {
    const { store } = setup({
      bootId: "boot-e",
      clockStatus: "VALID",
      clockWallHighWater: 100,
      clockMonoHighWater: 10,
    });
    const out = store.transaction((tx) => {
      const upd = tx.updateClockState({ wallTime: 50, monoTime: 11, bootId: "boot-e", at: 9 });
      if (upd.anomalyFlags.length > 0) {
        tx.appendLedgerEvent({
          eventType: "clock.anomaly",
          generation: 1,
          payload: { flags: upd.anomalyFlags },
          wallTime: 9,
        });
      }
      return upd;
    });
    expect(out.status).toBe("COMMITTED");
    const events = store.listLedgerEvents();
    expect(events[events.length - 1]?.eventType).toBe("clock.anomaly");
    expect(events[events.length - 1]?.payload).toEqual({ flags: ["CLOCK_ROLLBACK"] });
    expect(store.verify().ok).toBe(true);
    store.close();
  });
});

describe("Migration framework", () => {
  const planV2: readonly MigrationStep[] = [
    {
      version: 2,
      name: "add_notes_table",
      statements: ["CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL)"],
    },
  ];

  test("migrate() reports UP_TO_DATE when no future migrations are registered", () => {
    const { store } = setup();
    const res = store.migrate();
    expect(res).toEqual({ status: "UP_TO_DATE", version: 1 });
    store.close();
  });

  test("forward migration requires verified backup, applies in one transaction, records version and ledger event", () => {
    const { path, store } = setup();
    store.close();

    // backup not verified -> reject with zero changes
    const raw1 = new Database(path);
    let rejected: unknown;
    try {
      applyMigrationPlan(raw1, planV2, { backupVerified: false, at: 20 });
    } catch (e) {
      rejected = e;
    }
    raw1.close();
    expect(rejected).toBeInstanceOf(SqliteMetadataError);
    expect((rejected as SqliteMetadataError).reason).toBe("MIGRATION_REQUIRES_BACKUP");
    const check1 = MetadataStore.open(path);
    expect(check1.getMeta().schemaVersion).toBe(1);
    check1.close();

    // verified backup -> step applies
    const raw = new Database(path);
    const report = applyMigrationPlan(raw, planV2, { backupVerified: true, at: 20 });
    expect(report.status).toBe("MIGRATED");
    expect(report.fromVersion).toBe(1);
    expect(report.toVersion).toBe(2);
    expect(report.applied.map((a) => a.version)).toEqual([2]);
    expect(report.ledgerSeq).toBe(2);
    const userVersion = raw.query("PRAGMA user_version").get() as { user_version: number };
    expect(userVersion.user_version).toBe(2);
    const meta = raw.query("SELECT schema_version, ledger_seq FROM meta WHERE id = 1").get() as {
      schema_version: number;
      ledger_seq: number;
    };
    expect(meta.schema_version).toBe(2);
    expect(meta.ledger_seq).toBe(2);
    const migrations = raw.query("SELECT version, name, length(checksum) AS len FROM schema_migrations ORDER BY version").all();
    expect(migrations).toEqual([
      { version: 1, name: "initial_metadata_schema", len: 64 },
      { version: 2, name: "add_notes_table", len: 64 },
    ]);
    const event = raw
      .query("SELECT event_type, generation, seq, parent_seq, prev_hash, record_hash, payload_json FROM ledger_events WHERE seq = 2")
      .get() as {
      event_type: string;
      generation: number;
      seq: number;
      parent_seq: number;
      prev_hash: string;
      record_hash: string;
      payload_json: string;
    };
    expect(event.event_type).toBe("schema.migrated");
    expect(event.generation).toBe(1);
    expect(event.seq).toBe(2);
    expect(event.parent_seq).toBe(1);
    expect(JSON.parse(event.payload_json)).toEqual({
      fromVersion: 1,
      toVersion: 2,
      stepName: "add_notes_table",
    });
    const notes = raw.query("SELECT name FROM sqlite_master WHERE type='table' AND name='notes'").get();
    expect(notes).not.toBeNull();
    raw.close();
  });

  test("downgrade and version gaps are rejected; failed step SQL rolls back completely", () => {
    const { path, store } = setup();
    store.close();

    const raw = new Database(path);
    expect(() =>
      applyMigrationPlan(
        raw,
        [{ version: 1, name: "downgrade_attempt", statements: ["SELECT 1"] }],
        { backupVerified: true, at: 21 },
      ),
    ).toThrow(SqliteMetadataError);
    const gap = (() => {
      try {
        applyMigrationPlan(
          raw,
          [{ version: 3, name: "gap", statements: ["CREATE TABLE gap (id INTEGER)"] }],
          { backupVerified: true, at: 21 },
        );
      } catch (e) {
        return e;
      }
      return null;
    })();
    expect(gap).toBeInstanceOf(SqliteMetadataError);
    expect((gap as SqliteMetadataError).reason).toBe("MIGRATION_VERSION_GAP");

    let failed: unknown;
    try {
      applyMigrationPlan(
        raw,
        [
          {
            version: 2,
            name: "broken_step",
            statements: [
              "CREATE TABLE partial_table (id INTEGER)",
              "THIS IS NOT VALID SQL",
            ],
          },
        ],
        { backupVerified: true, at: 22 },
      );
    } catch (e) {
      failed = e;
    }
    expect(failed).toBeInstanceOf(SqliteMetadataError);
    const partial = raw.query("SELECT name FROM sqlite_master WHERE type='table' AND name='partial_table'").get();
    expect(partial).toBeNull();
    const meta = raw.query("SELECT schema_version, ledger_seq FROM meta WHERE id = 1").get() as {
      schema_version: number;
      ledger_seq: number;
    };
    expect(meta).toEqual({ schema_version: 1, ledger_seq: 1 });
    const uv = raw.query("PRAGMA user_version").get() as { user_version: number };
    expect(uv.user_version).toBe(1);
    raw.close();
  });
});
