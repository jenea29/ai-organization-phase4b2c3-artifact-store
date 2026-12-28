import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { MetadataStore, SqliteMetadataError } from "../../implementation/storage/sqlite";
import { applyMigrationPlan } from "../../implementation/storage/sqlite/migrations";
import { cleanupTempDirs, tempWorkspace } from "./helpers";

afterEach(() => cleanupTempDirs());

const HASH = "f".repeat(64);

describe("Review round 2 regressions", () => {
  test("migration SQL rejects CREATE TRIGGER ...; COMMIT multi-statement bypass", () => {
    const { path } = tempWorkspace();
    const store = MetadataStore.initialize(path);
    const acq = store.transaction((tx) =>
      tx.acquireWriterSession({ writerId: "w", bootId: "b", at: 1 }),
    );
    expect(acq.status).toBe("COMMITTED");
    store.close();
    const raw = new Database(path);
    let err: unknown;
    try {
      applyMigrationPlan(
        raw,
        [
          {
            version: 2,
            name: "trigger_bypass_attempt",
            statements: [
              "CREATE TRIGGER evil AFTER INSERT ON meta BEGIN SELECT 1; END; COMMIT",
            ],
          },
        ],
        { backupVerified: true, at: 5 },
      );
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(SqliteMetadataError);
    if (err instanceof SqliteMetadataError) {
      expect(err.reason).toBe("MIGRATION_UNKNOWN_STEP");
    }
    // Connection still usable; no trigger/table was created and version stays 1.
    const uv = raw.query("PRAGMA user_version").get() as { user_version: number };
    expect(uv.user_version).toBe(1);
    const evil = raw
      .query("SELECT name FROM sqlite_master WHERE type='trigger' AND name='evil'")
      .get();
    expect(evil).toBeNull();
    raw.close();
  });

  test("bootId validation is consistent across writer session, clock and ledger", () => {
    const { path } = tempWorkspace();
    const store = MetadataStore.initialize(path, { bootId: "boot with space:#1" });
    const acq = store.transaction((tx) =>
      tx.acquireWriterSession({ writerId: "w", bootId: "boot with space:#1", at: 1 }),
    );
    expect(acq.status).toBe("COMMITTED");
    const clock = store.transaction((tx) =>
      tx.updateClockState({
        wallTime: 2,
        monoTime: 2,
        bootId: "boot with space:#1",
        sourceStatus: "VALID",
        at: 2,
      }),
    );
    expect(clock.status).toBe("COMMITTED");
    const led = store.transaction((tx) =>
      tx.appendLedgerEvent({
        eventType: "recovery.completed",
        generation: 1,
        payload: {},
        bootId: "boot with space:#1",
        wallTime: 3,
      }),
    );
    expect(led.status).toBe("COMMITTED");
    expect(store.verify().ok).toBe(true);
    store.close();

    // Control characters remain rejected consistently.
    const s2 = MetadataStore.initialize(tempWorkspace().path);
    const bad = s2.transaction((tx) =>
      tx.acquireWriterSession({ writerId: "w", bootId: "bad\u0000boot", at: 1 }),
    );
    expect(bad.status).toBe("ROLLED_BACK");
    if (bad.status === "ROLLED_BACK") {
      expect(bad.error.reason).toBe("INVALID_STRING");
    }
    s2.close();
  });

  test("rejected async callback does not leave an unhandled rejection", async () => {
    const { path } = tempWorkspace();
    const store = MetadataStore.initialize(path);
    const unhandled: unknown[] = [];
    const listener = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", listener);
    try {
      const outcome = store.transaction((async () => {
        throw new Error("async failure");
      }) as unknown as () => string);
      expect(outcome.status).toBe("ROLLED_BACK");
      if (outcome.status === "ROLLED_BACK") {
        expect(outcome.error.reason).toBe("ASYNC_CALLBACK_NOT_ALLOWED");
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled.length).toBe(0);
    } finally {
      process.off("unhandledRejection", listener);
      store.close();
    }
  });

  test("incidents.created_seq uniqueness is enforced at schema level", () => {
    const { path } = tempWorkspace();
    const store = MetadataStore.initialize(path);
    const acq = store.transaction((tx) =>
      tx.acquireWriterSession({ writerId: "w", bootId: "b", at: 1 }),
    );
    expect(acq.status).toBe("COMMITTED");
    const inc = store.transaction((tx) =>
      tx.activateIncident({
        incidentId: "inc-" + "c".repeat(32),
        kind: "UNKNOWN",
        reasonCode: "UNKNOWN",
        generation: 1,
        at: 2,
      }),
    );
    expect(inc.status).toBe("COMMITTED");
    store.close();
    const raw = new Database(path);
    const sql = raw
      .query("SELECT sql FROM sqlite_master WHERE type='table' AND name='incidents'")
      .get() as { sql: string };
    expect(sql.sql.toUpperCase()).toContain("CREATED_SEQ INTEGER NOT NULL UNIQUE");
    raw.close();
  });

  test("HASH fixture is well-formed", () => {
    expect(HASH).toHaveLength(64);
  });
});
