import { afterEach, describe, expect, test } from "bun:test";
import { MetadataStore, SqliteMetadataError } from "../../implementation/storage/sqlite";
import { TransactionEngine } from "../../implementation/storage/sqlite/transaction";
import { cleanupTempDirs, tempWorkspace } from "./helpers";

afterEach(() => cleanupTempDirs());

function fakeExecutor(options: { failOn?: string[] } = {}) {
  const log: string[] = [];
  const fail = new Set(options.failOn ?? []);
  return {
    log,
    exec(sql: string) {
      log.push(sql);
      if (fail.has(sql)) {
        const err = Object.assign(new Error("injected failure"), {
          code: sql === "COMMIT" ? "SQLITE_IOERR" : "SQLITE_IOERR",
        });
        throw err;
      }
    },
  };
}

describe("TransactionEngine explicit boundaries", () => {
  test("successful transaction issues BEGIN IMMEDIATE then COMMIT and returns value", () => {
    const ex = fakeExecutor();
    const engine = new TransactionEngine(ex);
    const seenStates: string[] = [];
    const outcome = engine.run((tx) => {
      seenStates.push(engine.state);
      expect(tx).toBeDefined();
      return 42;
    });
    expect(outcome).toEqual({ status: "COMMITTED", value: 42 });
    expect(seenStates).toEqual(["ACTIVE"]);
    expect(ex.log).toEqual(["BEGIN IMMEDIATE", "COMMIT"]);
    expect(engine.state).toBe("COMMITTED");
    expect(engine.isPoisoned).toBe(false);
  });

  test("callback error triggers ROLLBACK and returns ROLLED_BACK without hiding code", () => {
    const ex = fakeExecutor();
    const engine = new TransactionEngine(ex);
    const boom = new SqliteMetadataError("FROZEN", "FREEZE_ACTIVE");
    const outcome = engine.run(() => {
      throw boom;
    });
    expect(outcome.status).toBe("ROLLED_BACK");
    if (outcome.status === "ROLLED_BACK") {
      expect(outcome.error).toBe(boom);
      expect(outcome.error.code).toBe("FROZEN");
      expect(outcome.error.reason).toBe("FREEZE_ACTIVE");
    }
    expect(ex.log).toEqual(["BEGIN IMMEDIATE", "ROLLBACK"]);
    expect(engine.state).toBe("ROLLED_BACK");
    expect(engine.isPoisoned).toBe(false);

    const retry = engine.run(() => "ok");
    expect(retry).toEqual({ status: "COMMITTED", value: "ok" });
  });

  test("COMMIT error yields UNKNOWN, never auto-rollback or auto-abort, and poisons connection", () => {
    const ex = fakeExecutor({ failOn: ["COMMIT"] });
    const engine = new TransactionEngine(ex);
    const outcome = engine.run(() => "value");
    expect(outcome.status).toBe("UNKNOWN");
    if (outcome.status === "UNKNOWN") {
      expect(outcome.reason).toBe("COMMIT_FAILED");
      expect(outcome.error).toBeInstanceOf(SqliteMetadataError);
      expect(outcome.error.code).toBe("STORAGE_IO_ERROR");
    }
    expect(ex.log).toEqual(["BEGIN IMMEDIATE", "COMMIT"]);
    expect(ex.log).not.toContain("ROLLBACK");
    expect(engine.state).toBe("UNKNOWN");
    expect(engine.isPoisoned).toBe(true);

    let caught: unknown;
    try {
      engine.run(() => 1);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(SqliteMetadataError);
    expect((caught as SqliteMetadataError).code).toBe("RECOVERY_REQUIRED");
    expect((caught as SqliteMetadataError).reason).toBe("CONNECTION_POISONED");
    // No further SQL was issued, no automatic replay.
    expect(ex.log).toEqual(["BEGIN IMMEDIATE", "COMMIT"]);
  });

  test("ROLLBACK error yields UNKNOWN poison and retains callback error reference", () => {
    const ex = fakeExecutor({ failOn: ["ROLLBACK"] });
    const engine = new TransactionEngine(ex);
    const original = new SqliteMetadataError("CONFLICT", "IDEMPOTENCY_CONFLICT");
    const outcome = engine.run(() => {
      throw original;
    });
    expect(outcome.status).toBe("UNKNOWN");
    if (outcome.status === "UNKNOWN") {
      expect(outcome.reason).toBe("ROLLBACK_FAILED");
      expect(outcome.error.code).toBe("STORAGE_IO_ERROR");
      expect(outcome.error.reason).toBe("ROLLBACK_FAILED");
      expect(outcome.callbackError).toBe(original);
    }
    expect(ex.log).toEqual(["BEGIN IMMEDIATE", "ROLLBACK"]);
    expect(engine.state).toBe("UNKNOWN");
    expect(engine.isPoisoned).toBe(true);
  });

  test("nested transaction is rejected before issuing SQL", () => {
    const ex = fakeExecutor();
    const engine = new TransactionEngine(ex);
    let nestedError: unknown;
    const outcome = engine.run(() => {
      try {
        engine.run(() => "inner");
      } catch (e) {
        nestedError = e;
      }
      return "outer";
    });
    expect(outcome).toEqual({ status: "COMMITTED", value: "outer" });
    expect(nestedError).toBeInstanceOf(SqliteMetadataError);
    expect((nestedError as SqliteMetadataError).reason).toBe("NESTED_TRANSACTION");
    expect(ex.log).toEqual(["BEGIN IMMEDIATE", "COMMIT"]);
  });

  test("BEGIN failure is mapped and leaves engine reusable", () => {
    let failBegin = true;
    const log: string[] = [];
    const engine = new TransactionEngine({
      exec(sql) {
        log.push(sql);
        if (sql === "BEGIN IMMEDIATE" && failBegin) {
          throw Object.assign(new Error("locked"), { code: "SQLITE_BUSY" });
        }
      },
    });
    let caught: unknown;
    try {
      engine.run(() => 1);
    } catch (e) {
      caught = e;
    }
    expect((caught as SqliteMetadataError).code).toBe("STORAGE_BUSY");
    expect((caught as SqliteMetadataError).reason).toBe("SQLITE_BUSY");
    expect(engine.state).toBe("IDLE");
    expect(engine.isPoisoned).toBe(false);
    failBegin = false;
    expect(engine.run(() => 2)).toEqual({ status: "COMMITTED", value: 2 });
    expect(log).toEqual(["BEGIN IMMEDIATE", "BEGIN IMMEDIATE", "COMMIT"]);
  });

  test("non-domain callback exception is wrapped as static error and rolled back", () => {
    const ex = fakeExecutor();
    const engine = new TransactionEngine(ex);
    const outcome = engine.run(() => {
      throw new TypeError("secret internal detail should not leak");
    });
    expect(outcome.status).toBe("ROLLED_BACK");
    if (outcome.status === "ROLLED_BACK") {
      expect(outcome.error).toBeInstanceOf(SqliteMetadataError);
      expect(outcome.error.code).toBe("STORAGE_IO_ERROR");
      expect(outcome.error.reason).toBe("TRANSACTION_CALLBACK_FAILED");
      expect(outcome.error.message).not.toContain("secret internal detail");
    }
    expect(ex.log).toEqual(["BEGIN IMMEDIATE", "ROLLBACK"]);
  });
});

describe("MetadataStore transaction integration", () => {
  test("commits and rolls back real SQLite transactions and remains healthy", () => {
    const { path } = tempWorkspace();
    const store = MetadataStore.initialize(path);
    const ok = store.transaction(() => ({ value: 7 }));
    expect(ok).toEqual({ status: "COMMITTED", value: { value: 7 } });
    expect(store.verify().ok).toBe(true);

    const boom = new SqliteMetadataError("INVALID_REQUEST", "INVALID_IDENTIFIER");
    const failed = store.transaction(() => {
      throw boom;
    });
    expect(failed.status).toBe("ROLLED_BACK");
    if (failed.status === "ROLLED_BACK") {
      expect(failed.error).toBe(boom);
    }
    expect(store.verify().ok).toBe(true);
    expect(store.pragmas().journalMode).toBe("delete");
    store.close();
  });

  test("nested store.transaction is rejected and outer transaction commits", () => {
    const { path } = tempWorkspace();
    const store = MetadataStore.initialize(path);
    let nested: unknown;
    const outcome = store.transaction(() => {
      try {
        store.transaction(() => 1);
      } catch (e) {
        nested = e;
      }
      return "outer";
    });
    expect(outcome).toEqual({ status: "COMMITTED", value: "outer" });
    expect(nested).toBeInstanceOf(SqliteMetadataError);
    expect((nested as SqliteMetadataError).reason).toBe("NESTED_TRANSACTION");
    store.close();
  });

  test("closed store rejects transactions fail-closed", () => {
    const { path } = tempWorkspace();
    const store = MetadataStore.initialize(path);
    store.close();
    let caught: unknown;
    try {
      store.transaction(() => 1);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(SqliteMetadataError);
    expect((caught as SqliteMetadataError).code).toBe("STORAGE_UNHEALTHY");
    expect((caught as SqliteMetadataError).reason).toBe("STORE_CLOSED");
  });
});
