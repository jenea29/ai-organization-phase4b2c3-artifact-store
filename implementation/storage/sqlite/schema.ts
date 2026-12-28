import type { Database } from "bun:sqlite";
import {
  APP_ID,
  EMPTY_STATE_ROOT,
  GENESIS_HASH,
  INCIDENT_KINDS,
  LEDGER_EVENT_TYPES,
  LEDGER_SCHEMA,
  MAX_GENERATION,
  MIGRATION_CHECKSUM_DOMAIN,
  OPERATION_KINDS,
  SCHEMA_DOMAIN,
  SCHEMA_VERSION,
  STORE_ID_RE,
} from "./constants";
import {
  canonicalJson,
  newStoreId,
  sha256Hex,
  validateBootId,
  validateDetailCode,
} from "./canonical";
import { SqliteMetadataError, mapSqliteError } from "./errors";
import { TransactionEngine } from "./transaction";

const IN_VALUES = (values: readonly string[]): string =>
  values.map((v) => `'${v.replace(/'/g, "''")}'`).join(", ");

// ---------------------------------------------------------------------------
// Static DDL (schema version 1). Every statement is a compile-time constant.
// ---------------------------------------------------------------------------

export const SCHEMA_STATEMENTS_V1: readonly string[] = Object.freeze([
  `CREATE TABLE schema_migrations (
    version INTEGER PRIMARY KEY NOT NULL CHECK (version >= 1),
    name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 64),
    checksum TEXT NOT NULL CHECK (length(checksum) = 64 AND checksum NOT GLOB '*[^0-9a-f]*'),
    applied_at INTEGER NOT NULL CHECK (applied_at >= 0)
  ) STRICT`,
  `CREATE TABLE meta (
    id INTEGER PRIMARY KEY NOT NULL CHECK (id = 1),
    schema_version INTEGER NOT NULL CHECK (schema_version >= 1),
    schema_fingerprint TEXT NOT NULL CHECK (length(schema_fingerprint) = 64 AND schema_fingerprint NOT GLOB '*[^0-9a-f]*'),
    store_id TEXT NOT NULL CHECK (length(store_id) BETWEEN 6 AND 64),
    writer_generation INTEGER NOT NULL CHECK (writer_generation >= 0),
    ledger_seq INTEGER NOT NULL CHECK (ledger_seq >= 0),
    ledger_hash TEXT NOT NULL CHECK (length(ledger_hash) = 64 AND ledger_hash NOT GLOB '*[^0-9a-f]*'),
    state_seq INTEGER NOT NULL CHECK (state_seq >= 0),
    state_root TEXT NOT NULL CHECK (length(state_root) = 64 AND state_root NOT GLOB '*[^0-9a-f]*'),
    freeze_all INTEGER NOT NULL CHECK (freeze_all IN (0, 1)),
    created_at INTEGER NOT NULL CHECK (created_at >= 0),
    updated_at INTEGER NOT NULL CHECK (updated_at >= 0)
  ) STRICT`,
  `CREATE TABLE writer_sessions (
    generation INTEGER PRIMARY KEY NOT NULL CHECK (generation >= 1),
    writer_id TEXT NOT NULL CHECK (length(writer_id) BETWEEN 1 AND 80),
    boot_id TEXT NOT NULL CHECK (length(boot_id) BETWEEN 1 AND 80),
    pid INTEGER NULL CHECK (pid IS NULL OR pid >= 0),
    state TEXT NOT NULL CHECK (state IN ('active', 'clean', 'abandoned', 'stale')),
    acquired_at INTEGER NOT NULL CHECK (acquired_at >= 0),
    released_at INTEGER NULL CHECK (released_at IS NULL OR released_at >= acquired_at),
    release_code TEXT NULL CHECK (release_code IS NULL OR (length(release_code) BETWEEN 1 AND 64))
  ) STRICT`,
  `CREATE UNIQUE INDEX writer_sessions_one_active ON writer_sessions(state) WHERE state = 'active'`,
  `CREATE TABLE operations (
    operation_id TEXT PRIMARY KEY NOT NULL CHECK (length(operation_id) = 35 AND substr(operation_id, 1, 3) = 'op-' AND substr(operation_id, 4, 32) NOT GLOB '*[^0-9a-f]*'),
    idempotency_key TEXT NOT NULL UNIQUE CHECK (length(idempotency_key) BETWEEN 1 AND 80),
    request_hash TEXT NOT NULL CHECK (length(request_hash) = 64 AND request_hash NOT GLOB '*[^0-9a-f]*'),
    op_type TEXT NOT NULL CHECK (op_type IN (${IN_VALUES(OPERATION_KINDS)})),
    scope_id TEXT NOT NULL CHECK (length(scope_id) BETWEEN 1 AND 100),
    logical_key TEXT NOT NULL CHECK (length(logical_key) BETWEEN 1 AND 80),
    generation INTEGER NOT NULL CHECK (generation >= 1),
    status TEXT NOT NULL CHECK (status IN ('PREPARED', 'COMMITTING', 'COMMITTED', 'ABORTED', 'UNKNOWN', 'CONFLICT')),
    result_code TEXT NULL CHECK (result_code IS NULL OR (length(result_code) BETWEEN 1 AND 64 AND result_code NOT GLOB '*[^A-Z0-9_]*')),
    created_at INTEGER NOT NULL CHECK (created_at >= 0),
    updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
    terminal_at INTEGER NULL CHECK (terminal_at IS NULL OR terminal_at >= 0),
    CHECK ((status IN ('COMMITTED', 'ABORTED') AND terminal_at IS NOT NULL) OR (status NOT IN ('COMMITTED', 'ABORTED') AND terminal_at IS NULL))
  ) STRICT`,
  `CREATE TABLE journal (
    operation_id TEXT PRIMARY KEY NOT NULL REFERENCES operations(operation_id) ON UPDATE RESTRICT ON DELETE RESTRICT,
    state TEXT NOT NULL CHECK (state IN ('PREPARED', 'COMMITTING', 'COMMITTED', 'ABORTED', 'UNKNOWN', 'CONFLICT')),
    generation INTEGER NOT NULL CHECK (generation >= 1),
    intent_hash TEXT NULL CHECK (intent_hash IS NULL OR (length(intent_hash) = 64 AND intent_hash NOT GLOB '*[^0-9a-f]*')),
    temp_name TEXT NULL CHECK (temp_name IS NULL OR (length(temp_name) BETWEEN 1 AND 128 AND temp_name NOT GLOB '*[^A-Za-z0-9._-]*')),
    detail_code TEXT NULL CHECK (detail_code IS NULL OR (length(detail_code) BETWEEN 1 AND 64 AND detail_code NOT GLOB '*[^A-Z0-9_]*')),
    created_at INTEGER NOT NULL CHECK (created_at >= 0),
    updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
    terminal_at INTEGER NULL CHECK (terminal_at IS NULL OR terminal_at >= 0),
    CHECK ((state IN ('COMMITTED', 'ABORTED') AND terminal_at IS NOT NULL) OR (state NOT IN ('COMMITTED', 'ABORTED') AND terminal_at IS NULL))
  ) STRICT`,
  `CREATE TABLE ledger_events (
    seq INTEGER PRIMARY KEY NOT NULL CHECK (seq >= 1),
    ledger_schema TEXT NOT NULL CHECK (ledger_schema = '${LEDGER_SCHEMA}'),
    generation INTEGER NOT NULL CHECK (generation >= 1),
    tx_id TEXT NOT NULL CHECK (length(tx_id) = 64 AND tx_id NOT GLOB '*[^0-9a-f]*'),
    operation_id TEXT NULL REFERENCES operations(operation_id) ON UPDATE RESTRICT ON DELETE RESTRICT,
    scope_id TEXT NULL CHECK (scope_id IS NULL OR (length(scope_id) BETWEEN 1 AND 100)),
    event_type TEXT NOT NULL CHECK (event_type IN (${IN_VALUES(LEDGER_EVENT_TYPES)})),
    parent_seq INTEGER NOT NULL CHECK (parent_seq >= 0 AND parent_seq = seq - 1),
    parent_hash TEXT NOT NULL CHECK (length(parent_hash) = 64 AND parent_hash NOT GLOB '*[^0-9a-f]*'),
    prev_hash TEXT NOT NULL CHECK (length(prev_hash) = 64 AND prev_hash NOT GLOB '*[^0-9a-f]*'),
    request_hash TEXT NULL CHECK (request_hash IS NULL OR (length(request_hash) = 64 AND request_hash NOT GLOB '*[^0-9a-f]*')),
    intent_hash TEXT NULL CHECK (intent_hash IS NULL OR (length(intent_hash) = 64 AND intent_hash NOT GLOB '*[^0-9a-f]*')),
    temp_proof_digest TEXT NULL CHECK (temp_proof_digest IS NULL OR (length(temp_proof_digest) = 64 AND temp_proof_digest NOT GLOB '*[^0-9a-f]*')),
    actor_ref TEXT NULL CHECK (actor_ref IS NULL OR (length(actor_ref) BETWEEN 1 AND 128)),
    state_root_after TEXT NOT NULL CHECK (length(state_root_after) = 64 AND state_root_after NOT GLOB '*[^0-9a-f]*'),
    scope_roots_json TEXT NOT NULL CHECK (length(scope_roots_json) BETWEEN 2 AND 65536),
    payload_json TEXT NOT NULL CHECK (length(payload_json) BETWEEN 2 AND 16384),
    wall_time INTEGER NULL CHECK (wall_time IS NULL OR wall_time >= 0),
    mono_time INTEGER NULL CHECK (mono_time IS NULL OR mono_time >= 0),
    boot_id TEXT NULL CHECK (boot_id IS NULL OR length(boot_id) BETWEEN 1 AND 80),
    clock_status TEXT NULL CHECK (clock_status IS NULL OR clock_status IN ('VALID', 'UNVERIFIED', 'ANOMALY')),
    record_hash TEXT NOT NULL UNIQUE CHECK (length(record_hash) = 64 AND record_hash NOT GLOB '*[^0-9a-f]*'),
    CHECK (parent_hash = prev_hash),
    CHECK (seq > 1 OR (parent_seq = 0 AND prev_hash = '${GENESIS_HASH}'))
  ) STRICT`,
  `CREATE TABLE incidents (
    incident_id TEXT PRIMARY KEY NOT NULL CHECK (length(incident_id) = 36 AND substr(incident_id, 1, 4) = 'inc-' AND substr(incident_id, 5, 32) NOT GLOB '*[^0-9a-f]*'),
    scope_id TEXT NULL CHECK (scope_id IS NULL OR (length(scope_id) BETWEEN 1 AND 100)),
    kind TEXT NOT NULL CHECK (kind IN (${IN_VALUES(INCIDENT_KINDS)})),
    active INTEGER NOT NULL CHECK (active IN (0, 1)),
    reason_code TEXT NOT NULL CHECK (length(reason_code) BETWEEN 1 AND 64 AND reason_code NOT GLOB '*[^A-Z0-9_]*'),
    evidence_ref TEXT NULL CHECK (evidence_ref IS NULL OR length(evidence_ref) BETWEEN 1 AND 128),
    created_seq INTEGER NOT NULL UNIQUE REFERENCES ledger_events(seq) ON UPDATE RESTRICT ON DELETE RESTRICT,
    created_at INTEGER NOT NULL CHECK (created_at >= 0)
  ) STRICT`,
  `CREATE TABLE state_items (
    scope_id TEXT NOT NULL CHECK (length(scope_id) BETWEEN 1 AND 100),
    item_key TEXT NOT NULL CHECK (length(item_key) BETWEEN 1 AND 80),
    value_json TEXT NULL CHECK (value_json IS NULL OR length(value_json) BETWEEN 1 AND 65536),
    blob_sha256 TEXT NULL CHECK (blob_sha256 IS NULL OR (length(blob_sha256) = 64 AND blob_sha256 NOT GLOB '*[^0-9a-f]*')),
    blob_size INTEGER NULL CHECK (blob_size IS NULL OR blob_size >= 0),
    present INTEGER NOT NULL CHECK (present IN (0, 1)),
    version INTEGER NOT NULL CHECK (version >= 1),
    updated_seq INTEGER NOT NULL CHECK (updated_seq >= 1),
    PRIMARY KEY (scope_id, item_key),
    CHECK (present = 1 OR (value_json IS NULL AND blob_sha256 IS NULL AND blob_size IS NULL)),
    CHECK (present = 0 OR value_json IS NOT NULL),
    CHECK ((blob_sha256 IS NULL) = (blob_size IS NULL))
  ) STRICT`,
  `CREATE TABLE state_meta (
    scope_id TEXT PRIMARY KEY NOT NULL CHECK (length(scope_id) BETWEEN 1 AND 100),
    state_seq INTEGER NOT NULL CHECK (state_seq >= 1),
    state_root TEXT NOT NULL CHECK (length(state_root) = 64 AND state_root NOT GLOB '*[^0-9a-f]*'),
    generation INTEGER NOT NULL CHECK (generation >= 1),
    updated_seq INTEGER NOT NULL CHECK (updated_seq >= 1)
  ) STRICT`,
  `CREATE TABLE checkpoints (
    seq INTEGER PRIMARY KEY NOT NULL CHECK (seq >= 1) REFERENCES ledger_events(seq) ON UPDATE RESTRICT ON DELETE RESTRICT,
    record_hash TEXT NOT NULL CHECK (length(record_hash) = 64 AND record_hash NOT GLOB '*[^0-9a-f]*'),
    state_root TEXT NOT NULL CHECK (length(state_root) = 64 AND state_root NOT GLOB '*[^0-9a-f]*'),
    state_seq INTEGER NOT NULL CHECK (state_seq >= 0),
    generation INTEGER NOT NULL CHECK (generation >= 1),
    created_wall INTEGER NULL CHECK (created_wall IS NULL OR created_wall >= 0)
  ) STRICT`,
  `CREATE TABLE clock_state (
    id INTEGER PRIMARY KEY NOT NULL CHECK (id = 1),
    wall_high_water INTEGER NOT NULL CHECK (wall_high_water >= 0),
    mono_high_water INTEGER NOT NULL CHECK (mono_high_water >= 0),
    boot_id TEXT NOT NULL CHECK (length(boot_id) BETWEEN 1 AND 80),
    sequence INTEGER NOT NULL CHECK (sequence >= 0),
    status TEXT NOT NULL CHECK (status IN ('VALID', 'UNVERIFIED', 'ANOMALY')),
    anomaly_flags TEXT NOT NULL CHECK (length(anomaly_flags) <= 256),
    updated_at INTEGER NOT NULL CHECK (updated_at >= 0)
  ) STRICT`,
  `CREATE TABLE artifact_intents (
    operation_id TEXT PRIMARY KEY NOT NULL REFERENCES operations(operation_id) ON UPDATE RESTRICT ON DELETE RESTRICT,
    idempotency_key TEXT NOT NULL CHECK (length(idempotency_key) BETWEEN 1 AND 80),
    request_hash TEXT NOT NULL CHECK (length(request_hash) = 64 AND request_hash NOT GLOB '*[^0-9a-f]*'),
    kind TEXT NOT NULL CHECK (kind IN ('artifact.write', 'artifact.edit', 'artifact.delete')),
    scope_id TEXT NOT NULL CHECK (length(scope_id) BETWEEN 1 AND 100),
    logical_key TEXT NOT NULL CHECK (length(logical_key) BETWEEN 1 AND 80),
    generation INTEGER NOT NULL CHECK (generation >= 1),
    intent_json TEXT NOT NULL CHECK (length(intent_json) BETWEEN 2 AND 65536),
    intent_hash TEXT NOT NULL CHECK (length(intent_hash) = 64 AND intent_hash NOT GLOB '*[^0-9a-f]*'),
    created_seq INTEGER NOT NULL REFERENCES ledger_events(seq) ON UPDATE RESTRICT ON DELETE RESTRICT,
    created_at INTEGER NOT NULL CHECK (created_at >= 0)
  ) STRICT`,
  `CREATE TABLE committed_objects (
    scope_id TEXT NOT NULL CHECK (length(scope_id) BETWEEN 1 AND 100),
    blob_sha256 TEXT NOT NULL CHECK (length(blob_sha256) = 64 AND blob_sha256 NOT GLOB '*[^0-9a-f]*'),
    blob_size INTEGER NOT NULL CHECK (blob_size >= 0),
    first_committed_seq INTEGER NOT NULL REFERENCES ledger_events(seq) ON UPDATE RESTRICT ON DELETE RESTRICT,
    first_operation_id TEXT NOT NULL REFERENCES operations(operation_id) ON UPDATE RESTRICT ON DELETE RESTRICT,
    PRIMARY KEY (scope_id, blob_sha256)
  ) STRICT`,

  // Indexes
  `CREATE INDEX ledger_events_operation_idx ON ledger_events(operation_id, seq)`,
  `CREATE INDEX ledger_events_type_idx ON ledger_events(event_type, seq)`,
  `CREATE INDEX journal_state_idx ON journal(state)`,
  `CREATE INDEX state_items_updated_idx ON state_items(updated_seq)`,
  `CREATE INDEX incidents_scope_idx ON incidents(scope_id, active)`,

  // Immutability / append-only triggers (accidental protection, not OS boundary)
  `CREATE TRIGGER schema_migrations_no_update BEFORE UPDATE ON schema_migrations BEGIN SELECT RAISE(ABORT, 'schema_migrations is append-only'); END`,
  `CREATE TRIGGER schema_migrations_no_delete BEFORE DELETE ON schema_migrations BEGIN SELECT RAISE(ABORT, 'schema_migrations is append-only'); END`,
  `CREATE TRIGGER meta_no_delete BEFORE DELETE ON meta BEGIN SELECT RAISE(ABORT, 'meta row cannot be deleted'); END`,
  `CREATE TRIGGER writer_sessions_no_delete BEFORE DELETE ON writer_sessions BEGIN SELECT RAISE(ABORT, 'writer_sessions is append-only'); END`,
  `CREATE TRIGGER writer_sessions_identity_immutable BEFORE UPDATE OF generation, writer_id, boot_id, pid, acquired_at ON writer_sessions WHEN OLD.generation IS NOT NEW.generation OR OLD.writer_id IS NOT NEW.writer_id OR OLD.boot_id IS NOT NEW.boot_id OR OLD.pid IS NOT NEW.pid OR OLD.acquired_at IS NOT NEW.acquired_at BEGIN SELECT RAISE(ABORT, 'writer session identity is immutable'); END`,
  `CREATE TRIGGER operations_no_delete BEFORE DELETE ON operations BEGIN SELECT RAISE(ABORT, 'operations is append-only'); END`,
  `CREATE TRIGGER operations_identity_immutable BEFORE UPDATE OF operation_id, idempotency_key, request_hash, op_type, scope_id, logical_key, generation, created_at ON operations WHEN OLD.operation_id IS NOT NEW.operation_id OR OLD.idempotency_key IS NOT NEW.idempotency_key OR OLD.request_hash IS NOT NEW.request_hash OR OLD.op_type IS NOT NEW.op_type OR OLD.scope_id IS NOT NEW.scope_id OR OLD.logical_key IS NOT NEW.logical_key OR OLD.generation IS NOT NEW.generation OR OLD.created_at IS NOT NEW.created_at BEGIN SELECT RAISE(ABORT, 'operation identity is immutable'); END`,
  `CREATE TRIGGER operations_terminal_immutable BEFORE UPDATE ON operations WHEN OLD.status IN ('COMMITTED', 'ABORTED', 'UNKNOWN', 'CONFLICT') BEGIN SELECT RAISE(ABORT, 'operation status is immutable'); END`,
  `CREATE TRIGGER journal_no_delete BEFORE DELETE ON journal BEGIN SELECT RAISE(ABORT, 'journal is append-only'); END`,
  `CREATE TRIGGER journal_identity_immutable BEFORE UPDATE OF operation_id, generation, created_at ON journal WHEN OLD.operation_id IS NOT NEW.operation_id OR OLD.generation IS NOT NEW.generation OR OLD.created_at IS NOT NEW.created_at BEGIN SELECT RAISE(ABORT, 'journal identity is immutable'); END`,
  `CREATE TRIGGER journal_terminal_immutable BEFORE UPDATE ON journal WHEN OLD.state IN ('COMMITTED', 'ABORTED', 'UNKNOWN', 'CONFLICT') BEGIN SELECT RAISE(ABORT, 'journal state is terminal'); END`,
  `CREATE TRIGGER journal_transition_guard BEFORE UPDATE OF state ON journal WHEN NOT ((OLD.state = 'PREPARED' AND NEW.state IN ('COMMITTING', 'ABORTED', 'UNKNOWN', 'CONFLICT')) OR (OLD.state = 'COMMITTING' AND NEW.state IN ('COMMITTED', 'ABORTED', 'UNKNOWN', 'CONFLICT'))) BEGIN SELECT RAISE(ABORT, 'journal transition is not allowed'); END`,
  `CREATE TRIGGER ledger_events_no_update BEFORE UPDATE ON ledger_events BEGIN SELECT RAISE(ABORT, 'ledger_events is append-only'); END`,
  `CREATE TRIGGER ledger_events_no_delete BEFORE DELETE ON ledger_events BEGIN SELECT RAISE(ABORT, 'ledger_events is append-only'); END`,
  `CREATE TRIGGER incidents_no_update BEFORE UPDATE ON incidents BEGIN SELECT RAISE(ABORT, 'incidents are immutable'); END`,
  `CREATE TRIGGER incidents_no_delete BEFORE DELETE ON incidents BEGIN SELECT RAISE(ABORT, 'incidents are immutable'); END`,
  `CREATE TRIGGER state_items_no_delete BEFORE DELETE ON state_items BEGIN SELECT RAISE(ABORT, 'state items are tombstoned, not deleted'); END`,
  `CREATE TRIGGER state_meta_no_delete BEFORE DELETE ON state_meta BEGIN SELECT RAISE(ABORT, 'state_meta is append-only'); END`,
  `CREATE TRIGGER checkpoints_no_update BEFORE UPDATE ON checkpoints BEGIN SELECT RAISE(ABORT, 'checkpoints are append-only'); END`,
  `CREATE TRIGGER checkpoints_no_delete BEFORE DELETE ON checkpoints BEGIN SELECT RAISE(ABORT, 'checkpoints are append-only'); END`,
  `CREATE TRIGGER clock_state_no_delete BEFORE DELETE ON clock_state BEGIN SELECT RAISE(ABORT, 'clock_state row cannot be deleted'); END`,
  `CREATE TRIGGER artifact_intents_no_update BEFORE UPDATE ON artifact_intents BEGIN SELECT RAISE(ABORT, 'artifact_intents manifest is immutable'); END`,
  `CREATE TRIGGER artifact_intents_no_delete BEFORE DELETE ON artifact_intents BEGIN SELECT RAISE(ABORT, 'artifact_intents manifest is immutable'); END`,
  `CREATE TRIGGER committed_objects_no_update BEFORE UPDATE ON committed_objects BEGIN SELECT RAISE(ABORT, 'committed_objects is append-only'); END`,
  `CREATE TRIGGER committed_objects_no_delete BEFORE DELETE ON committed_objects BEGIN SELECT RAISE(ABORT, 'committed_objects is append-only'); END`,
]);

export const MIGRATION_V1_NAME = "initial_metadata_schema";

export function computeMigrationChecksum(statements: readonly string[]): string {
  return sha256Hex(MIGRATION_CHECKSUM_DOMAIN + statements.join("\n"));
}

export function computeSchemaFingerprint(db: Database): string {
  const rows = db
    .query(
      "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT GLOB 'sqlite_*' AND type IN ('table', 'index', 'trigger') ORDER BY type, name",
    )
    .all() as { type: string; name: string; tbl_name: string; sql: string | null }[];
  const objects = rows.map((r) => ({
    type: r.type,
    name: r.name,
    tblName: r.tbl_name,
    sql: r.sql ?? "",
  }));
  return sha256Hex(SCHEMA_DOMAIN + canonicalJson(objects));
}

/** Computed once and pinned after initial schema freeze. */
export const EXPECTED_SCHEMA_FINGERPRINT_V1 =
  "5d926e1b527b4ba672320b0e080d7b23901cbc81768395ff0cf4943b84f86f7c";

export interface InitializeOptions {
  readonly storeId?: string;
  readonly now?: number;
  readonly bootId?: string;
  readonly clockStatus?: "VALID" | "UNVERIFIED" | "ANOMALY";
  readonly clockWallHighWater?: number;
  readonly clockMonoHighWater?: number;
}

export interface MetaRecord {
  readonly schemaVersion: number;
  readonly schemaFingerprint: string;
  readonly storeId: string;
  readonly writerGeneration: number;
  readonly ledgerSeq: number;
  readonly ledgerHash: string;
  readonly stateSeq: number;
  readonly stateRoot: string;
  readonly freezeAll: boolean;
  readonly createdAt: number;
  readonly updatedAt: number;
}

const META_SELECT = `SELECT schema_version AS schemaVersion, schema_fingerprint AS schemaFingerprint, store_id AS storeId, writer_generation AS writerGeneration, ledger_seq AS ledgerSeq, ledger_hash AS ledgerHash, state_seq AS stateSeq, state_root AS stateRoot, freeze_all AS freezeAll, created_at AS createdAt, updated_at AS updatedAt FROM meta WHERE id = 1`;

export interface ResolvedInitializeOptions {
  readonly storeId: string;
  readonly now: number;
  readonly bootId: string;
  readonly clockStatus: "VALID" | "UNVERIFIED" | "ANOMALY";
  readonly wall: number;
  readonly mono: number;
}

/**
 * Validate/normalize initialization options BEFORE any database file is
 * created. Exported for store.initialize pre-validation.
 */
export function validateInitializeOptions(options: InitializeOptions): ResolvedInitializeOptions {
  const now = options.now ?? Date.now();
  if (!Number.isSafeInteger(now) || now < 0) {
    throw new SqliteMetadataError("INVALID_REQUEST", "INVALID_NUMBER");
  }
  const storeId = options.storeId ?? newStoreId();
  if (typeof storeId !== "string" || !STORE_ID_RE.test(storeId)) {
    throw new SqliteMetadataError("INVALID_REQUEST", "INVALID_IDENTIFIER");
  }
  const bootId = validateBootId(options.bootId ?? "unverified");
  const clockStatus = options.clockStatus ?? "UNVERIFIED";
  if (clockStatus !== "VALID" && clockStatus !== "UNVERIFIED" && clockStatus !== "ANOMALY") {
    throw new SqliteMetadataError("INVALID_REQUEST", "INVALID_STATE");
  }
  const wall = options.clockWallHighWater ?? 0;
  const mono = options.clockMonoHighWater ?? 0;
  if (!Number.isSafeInteger(wall) || wall < 0 || !Number.isSafeInteger(mono) || mono < 0) {
    throw new SqliteMetadataError("INVALID_REQUEST", "INVALID_NUMBER");
  }
  return { storeId, now, bootId, clockStatus, wall, mono };
}

/**
 * Apply the version-1 schema and seed rows inside the caller's connection.
 * Must only be called for a brand-new private database. Uses TransactionEngine
 * so COMMIT ambiguity is UNKNOWN (never auto-rollback/auto-abort).
 */
export function initializeSchema(db: Database, options: InitializeOptions = {}): MetaRecord {
  const cfg = validateInitializeOptions(options);
  const engine = new TransactionEngine({ exec: (sql) => db.exec(sql) });
  let outcome;
  try {
    outcome = engine.run(() => {
      for (const stmt of SCHEMA_STATEMENTS_V1) {
        db.exec(stmt);
      }
      const fingerprint = computeSchemaFingerprint(db);
      const migrationChecksum = computeMigrationChecksum(SCHEMA_STATEMENTS_V1);
      db.query(
        "INSERT INTO schema_migrations(version, name, checksum, applied_at) VALUES (?, ?, ?, ?)",
      ).run(SCHEMA_VERSION, MIGRATION_V1_NAME, migrationChecksum, cfg.now);
      db.query(
        `INSERT INTO meta(id, schema_version, schema_fingerprint, store_id, writer_generation, ledger_seq, ledger_hash, state_seq, state_root, freeze_all, created_at, updated_at) VALUES (1, ?, ?, ?, 0, 0, ?, 0, ?, 0, ?, ?)`,
      ).run(
        SCHEMA_VERSION,
        fingerprint,
        cfg.storeId,
        GENESIS_HASH,
        EMPTY_STATE_ROOT,
        cfg.now,
        cfg.now,
      );
      db.query(
        `INSERT INTO clock_state(id, wall_high_water, mono_high_water, boot_id, sequence, status, anomaly_flags, updated_at) VALUES (1, ?, ?, ?, 0, ?, '', ?)`,
      ).run(cfg.wall, cfg.mono, cfg.bootId, cfg.clockStatus, cfg.now);
      db.exec("PRAGMA application_id = " + APP_ID);
      db.exec("PRAGMA user_version = " + SCHEMA_VERSION);
    });
  } catch (e) {
    throw mapSqliteError(e);
  }
  if (outcome.status === "COMMITTED") {
    return readMeta(db);
  }
  if (outcome.status === "ROLLED_BACK") {
    throw outcome.error;
  }
  if (outcome.reason === "ROLLBACK_FAILED") {
    throw new SqliteMetadataError("STORAGE_IO_ERROR", "ROLLBACK_FAILED");
  }
  throw new SqliteMetadataError("UNKNOWN", "COMMIT_FAILED");
}

export function readMeta(db: Database): MetaRecord {
  const row = db.query(META_SELECT).get() as
    | {
        schemaVersion: number;
        schemaFingerprint: string;
        storeId: string;
        writerGeneration: number;
        ledgerSeq: number;
        ledgerHash: string;
        stateSeq: number;
        stateRoot: string;
        freezeAll: number;
        createdAt: number;
        updatedAt: number;
      }
    | null;
  if (row === null) {
    throw new SqliteMetadataError("CORRUPT", "SCHEMA_MISSING_META");
  }
  return Object.freeze({
    schemaVersion: row.schemaVersion,
    schemaFingerprint: row.schemaFingerprint,
    storeId: row.storeId,
    writerGeneration: row.writerGeneration,
    ledgerSeq: row.ledgerSeq,
    ledgerHash: row.ledgerHash,
    stateSeq: row.stateSeq,
    stateRoot: row.stateRoot,
    freezeAll: row.freezeAll === 1,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });
}

/** Validate schema version/fingerprint/migration rows without writing. */
export function assertSchemaCompatible(db: Database, meta: MetaRecord): void {
  if (meta.schemaVersion !== SCHEMA_VERSION) {
    throw new SqliteMetadataError("SCHEMA_UNSUPPORTED", "SCHEMA_VERSION_UNSUPPORTED");
  }
  const userVersionRow = db.query("PRAGMA user_version").get() as { user_version: number };
  if (userVersionRow.user_version !== meta.schemaVersion) {
    throw new SqliteMetadataError("MIGRATION_INCOMPLETE", "MIGRATION_NOT_APPLIED");
  }
  const migrations = db
    .query("SELECT version, name, checksum FROM schema_migrations ORDER BY version")
    .all() as { version: number; name: string; checksum: string }[];
  const expectedChecksum = computeMigrationChecksum(SCHEMA_STATEMENTS_V1);
  if (migrations.length !== 1 || migrations[0]?.version !== 1) {
    throw new SqliteMetadataError("MIGRATION_INCOMPLETE", "MIGRATION_NOT_APPLIED");
  }
  const first = migrations[0];
  if (first.name !== MIGRATION_V1_NAME || first.checksum !== expectedChecksum) {
    throw new SqliteMetadataError("MIGRATION_INCOMPLETE", "MIGRATION_CHECKSUM_MISMATCH");
  }
  if (meta.schemaFingerprint !== EXPECTED_SCHEMA_FINGERPRINT_V1) {
    throw new SqliteMetadataError("SCHEMA_UNSUPPORTED", "SCHEMA_FINGERPRINT_MISMATCH");
  }
  const actualFingerprint = computeSchemaFingerprint(db);
  if (actualFingerprint !== meta.schemaFingerprint) {
    throw new SqliteMetadataError("SCHEMA_UNSUPPORTED", "SCHEMA_FINGERPRINT_MISMATCH");
  }
}

export function validateReasonDetailCode(code: unknown): string {
  return validateDetailCode(code);
}

export { MAX_GENERATION };
