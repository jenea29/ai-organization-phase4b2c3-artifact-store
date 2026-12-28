import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  appendFileSync,
  chmodSync,
  closeSync,
  copyFileSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import {
  APP_ID,
  EMPTY_STATE_ROOT,
  GENESIS_HASH,
  MetadataStore,
  SCHEMA_VERSION,
  SqliteMetadataError,
  TABLES,
} from "../../implementation/storage/sqlite";
import { cleanupTempDirs, dbPath, listSidecars, makeTempDir, tempWorkspace } from "./helpers";

afterEach(() => cleanupTempDirs());

function expectError(
  fn: () => unknown,
  code: string,
  reason?: string,
): SqliteMetadataError {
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

describe("SQLite metadata store initialization", () => {
  test("initialize creates private database with real PRAGMAs and clean header", () => {
    const { dir, path } = tempWorkspace();
    const store = MetadataStore.initialize(path);
    const pragmas = store.pragmas();
    expect(pragmas.journalMode).toBe("delete");
    expect(pragmas.synchronous).toBe(2);
    expect(pragmas.foreignKeys).toBe(1);
    expect(pragmas.trustedSchema).toBe(0);
    expect(pragmas.busyTimeout).toBe(0);
    expect(pragmas.applicationId).toBe(APP_ID);
    expect(pragmas.userVersion).toBe(SCHEMA_VERSION);

    const meta = store.getMeta();
    expect(meta.schemaVersion).toBe(SCHEMA_VERSION);
    expect(meta.schemaFingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(meta.storeId).toMatch(/^store-[0-9a-f]{32}$/);
    expect(meta.writerGeneration).toBe(0);
    expect(meta.ledgerSeq).toBe(0);
    expect(meta.ledgerHash).toBe(GENESIS_HASH);
    expect(meta.stateSeq).toBe(0);
    expect(meta.stateRoot).toBe(EMPTY_STATE_ROOT);
    expect(meta.freezeAll).toBe(false);

    const report = store.verify();
    expect(report.ok).toBe(true);
    expect(report.issues).toEqual([]);
    store.close();

    expect((statSync(path).mode & 0o777).toString(8)).toBe("600");
    expect(statSync(path).size).toBeGreaterThan(0);
    expect(listSidecars(dir)).toEqual([]);

    const header = readFileSync(path).subarray(0, 100);
    expect(header.subarray(0, 16).toString("latin1")).toBe("SQLite format 3\u0000");
    expect(header[18]).toBe(1);
    expect(header[19]).toBe(1);
  });

  test("schema contains strict B.1 foundation tables and seed rows", () => {
    const { path } = tempWorkspace();
    const store = MetadataStore.initialize(path);
    expect([...TABLES]).toEqual([
      "schema_migrations",
      "meta",
      "writer_sessions",
      "operations",
      "journal",
      "ledger_events",
      "incidents",
      "state_items",
      "state_meta",
      "checkpoints",
      "clock_state",
      "artifact_intents",
      "committed_objects",
    ]);
    store.close();

    const raw = new Database(path, { readonly: true });
    const tables = raw
      .query("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all() as { name: string }[];
    expect(tables.map((r) => r.name)).toEqual([...TABLES].sort());
    const triggers = raw
      .query("SELECT count(*) AS n FROM sqlite_master WHERE type='trigger'")
      .get() as { n: number };
    expect(triggers.n).toBeGreaterThanOrEqual(10);
    const migrations = raw
      .query("SELECT version, name, length(checksum) AS len FROM schema_migrations")
      .all() as { version: number; name: string; len: number }[];
    expect(migrations).toEqual([{ version: 1, name: "initial_metadata_schema", len: 64 }]);
    const clock = raw
      .query("SELECT id, status, sequence FROM clock_state")
      .all() as { id: number; status: string; sequence: number }[];
    expect(clock).toEqual([{ id: 1, status: "UNVERIFIED", sequence: 0 }]);
    const metaRows = raw.query("SELECT count(*) AS n FROM meta").get() as { n: number };
    expect(metaRows.n).toBe(1);
    raw.close();
  });

  test("persistence across close/reopen preserves identity and metadata", () => {
    const { dir, path } = tempWorkspace();
    const store = MetadataStore.initialize(path, { storeId: "store-" + "a".repeat(32) });
    const before = store.getMeta();
    const fpBefore = store.pragmas();
    store.close();

    const reopened = MetadataStore.open(path);
    const after = reopened.getMeta();
    expect(after).toEqual(before);
    expect(after.storeId).toBe("store-" + "a".repeat(32));
    expect(reopened.pragmas()).toEqual(fpBefore);
    expect(reopened.verify().ok).toBe(true);
    reopened.close();
    expect(listSidecars(dir)).toEqual([]);
  });

  test("initialize refuses an existing path and open refuses a missing path", () => {
    const { path } = tempWorkspace();
    expectError(() => MetadataStore.open(path), "INVALID_REQUEST", "STORE_NOT_FOUND");
    const store = MetadataStore.initialize(path);
    store.close();
    expectError(() => MetadataStore.initialize(path), "INVALID_REQUEST", "STORE_ALREADY_EXISTS");
    const reopened = MetadataStore.open(path);
    expect(reopened.verify().ok).toBe(true);
    reopened.close();
  });

  test("invalid schema versions and schema drift fail closed on open", () => {
    const base = tempWorkspace();
    const store = MetadataStore.initialize(base.path);
    store.close();

    // Unknown future schema_version in meta.
    const future = dbPath(makeTempDir());
    copyFileSync(base.path, future);
    let raw = new Database(future);
    raw.exec("UPDATE meta SET schema_version = 2 WHERE id = 1");
    raw.close();
    expectError(() => MetadataStore.open(future), "SCHEMA_UNSUPPORTED");

    // Schema fingerprint mismatch in meta.
    const fp = dbPath(makeTempDir());
    copyFileSync(base.path, fp);
    raw = new Database(fp);
    raw.exec("UPDATE meta SET schema_fingerprint = '" + "0".repeat(64) + "' WHERE id = 1");
    raw.close();
    expectError(() => MetadataStore.open(fp), "SCHEMA_UNSUPPORTED");

    // Extra schema object (drift from expected fingerprint).
    const drift = dbPath(makeTempDir());
    copyFileSync(base.path, drift);
    raw = new Database(drift);
    raw.exec("CREATE TABLE injected_extra (id INTEGER PRIMARY KEY)");
    raw.close();
    expectError(() => MetadataStore.open(drift), "SCHEMA_UNSUPPORTED");

    // Missing schema_migrations row.
    const partial = dbPath(makeTempDir());
    copyFileSync(base.path, partial);
    raw = new Database(partial);
    raw.exec("DROP TRIGGER schema_migrations_no_delete");
    raw.exec("DELETE FROM schema_migrations WHERE version = 1");
    raw.close();
    expectError(() => MetadataStore.open(partial), "MIGRATION_INCOMPLETE");
  });

  test("foreign SQLite file and invalid header are rejected", () => {
    const { dir, path } = tempWorkspace();
    const raw = new Database(path, { create: true });
    raw.exec("CREATE TABLE foreign_db (id INTEGER PRIMARY KEY)");
    raw.close();
    expectError(() => MetadataStore.open(path), "SCHEMA_UNSUPPORTED");

    const bad = dbPath(dir, "bad.db");
    writeFileSync(bad, "this is not a sqlite database file at all, just plain text padding....");
    expectError(() => MetadataStore.open(bad), "CORRUPT", "INVALID_SQLITE_HEADER");

    const empty = dbPath(dir, "empty.db");
    writeFileSync(empty, "");
    expectError(() => MetadataStore.open(empty), "CORRUPT", "INVALID_SQLITE_HEADER");
  });

  test("WAL mode and WAL/SHM sidecars are rejected without mode change", () => {
    const { dir, path } = tempWorkspace();
    const store = MetadataStore.initialize(path);
    store.close();
    let raw = new Database(path);
    raw.query("PRAGMA journal_mode=WAL").all();
    raw.exec("CREATE TABLE temp_wal_marker (id INTEGER PRIMARY KEY)");
    raw.close();
    // WAL may leave sidecars or at least persist header write/read version = 2.
    expectError(() => MetadataStore.open(path), "WAL_OR_JOURNAL_UNSUPPORTED");
    const header = readFileSync(path).subarray(0, 100);
    expect(header[18] === 2 || header[19] === 2 || listSidecars(dir).length > 0).toBe(true);

    // Rollback-journal database with a stray -wal sidecar is also rejected.
    const base = tempWorkspace();
    const s2 = MetadataStore.initialize(base.path);
    s2.close();
    writeFileSync(base.path + "-wal", "stray wal");
    expectError(() => MetadataStore.open(base.path), "WAL_OR_JOURNAL_UNSUPPORTED");
    const s2Header = readFileSync(base.path).subarray(0, 100);
    expect(s2Header[18]).toBe(1);
    expect(s2Header[19]).toBe(1);
  });

  test("database is forced back to rollback journal on new initialize only", () => {
    const { path } = tempWorkspace();
    const store = MetadataStore.initialize(path);
    expect(store.pragmas().journalMode).toBe("delete");
    store.close();
    const raw = new Database(path);
    expect((raw.query("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode).toBe("delete");
    raw.close();
  });
});

describe("SQLite metadata store path and privacy validation", () => {
  test("rejects shared-storage FUSE-style paths", () => {
    expectError(
      () => MetadataStore.initialize("/storage/emulated/0/aiorg/store.db"),
      "INVALID_REQUEST",
      "SHARED_STORAGE_REJECTED",
    );
    expectError(
      () => MetadataStore.initialize("/sdcard/aiorg/store.db"),
      "INVALID_REQUEST",
      "SHARED_STORAGE_REJECTED",
    );
    expectError(
      () => MetadataStore.initialize("/mnt/media_rw/aiorg/store.db"),
      "INVALID_REQUEST",
      "SHARED_STORAGE_REJECTED",
    );
  });

  test("rejects relative, traversal, URI and memory paths", () => {
    expectError(() => MetadataStore.initialize("store.db"), "INVALID_REQUEST", "PATH_NOT_ABSOLUTE");
    expectError(() => MetadataStore.initialize(":memory:"), "INVALID_REQUEST", "INVALID_PATH");
    expectError(() => MetadataStore.initialize("file:/tmp/x.db"), "INVALID_REQUEST", "INVALID_PATH");
    expectError(
      () => MetadataStore.initialize("/data/data/com.termux/files/home/../x.db"),
      "INVALID_REQUEST",
      "PATH_TRAVERSAL",
    );
    expectError(
      () => MetadataStore.initialize("/tmp/aiorg-store.db"),
      "INVALID_REQUEST",
      "OUTSIDE_PRIVATE_ROOT",
    );
  });

  test("rejects symlink parent and symlink database file", () => {
    const real = tempWorkspace();
    const store = MetadataStore.initialize(real.path);
    store.close();
    const linkDir = makeTempDir();
    const link = join(linkDir, "link.db");
    symlinkSync(real.path, link);
    expectError(() => MetadataStore.open(link), "INVALID_REQUEST", "SYMLINK_REJECTED");

    const parentLink = join(linkDir, "parentlink");
    symlinkSync(real.dir, parentLink);
    expectError(
      () => MetadataStore.initialize(join(parentLink, "store2.db")),
      "INVALID_REQUEST",
      "SYMLINK_REJECTED",
    );
  });

  test("rejects non-private parent directory permissions", () => {
    const root = makeTempDir();
    const openDir = join(root, "open");
    mkdirSync(openDir, { mode: 0o755 });
    chmodSync(openDir, 0o755);
    expectError(
      () => MetadataStore.initialize(join(openDir, "store.db")),
      "INVALID_REQUEST",
      "INSECURE_PERMISSIONS",
    );
  });

  test("missing parent directory is rejected rather than auto-created", () => {
    const root = makeTempDir();
    expectError(
      () => MetadataStore.initialize(join(root, "missing", "store.db")),
      "INVALID_REQUEST",
      "STORE_NOT_FOUND",
    );
  });
});
