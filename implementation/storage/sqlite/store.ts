import { Database } from "bun:sqlite";
import { chmodSync, unlinkSync } from "node:fs";
import { APP_ID, SCHEMA_VERSION } from "./constants";
import {
  validateIdentifier,
  validateIncidentId,
  validateNonNegativeInteger,
  validateOperationId,
} from "./canonical";
import { SqliteMetadataError, mapSqliteError } from "./errors";
import { assertPrivateFileMode, inspectSqliteHeader, validateDatabasePath } from "./path";
import {
  type InitializeOptions,
  type MetaRecord,
  assertSchemaCompatible,
  initializeSchema,
  readMeta,
  validateInitializeOptions,
} from "./schema";
import { TransactionEngine, type TransactionOutcome } from "./transaction";
import { MIGRATION_REGISTRY, migrateWithRegistry } from "./migrations";
import {
  MetadataTx,
  isFrozenFor,
  listCheckpoints,
  listIncidents,
  listLedgerEvents,
  readActiveWriterSession,
  readCheckpoint,
  readClockState,
  readIncident,
  readJournalEntry,
  readLedgerEvent,
  readOperation,
  readOperationByKey,
  readWriterSession,
  type CheckpointRecord,
  type ClockStateRecord,
  type IncidentRecord,
  type JournalEntryRecord,
  type LedgerEventRecord,
  type OperationRecord,
  type WriterSessionRecord,
} from "./tx";
import {
  listStateItems,
  listStateMeta,
  readStateItem,
  readStateMeta,
  type StateItemRecord,
  type StateMetaRecord,
} from "./state";
import { assertVerifyClean, verifyDatabase, type VerificationReport } from "./verify";

export interface PragmaSnapshot {
  readonly journalMode: string;
  readonly synchronous: number;
  readonly foreignKeys: number;
  readonly trustedSchema: number;
  readonly busyTimeout: number;
  readonly applicationId: number;
  readonly userVersion: number;
}

export interface OpenOptions {
  // Reserved for future lifecycle integration; opening never writes schema.
}

function configureNewConnection(db: Database): void {
  try {
    const jm = db.query("PRAGMA journal_mode = DELETE").get() as {
      journal_mode: string;
    };
    if (jm.journal_mode !== "delete") {
      throw new SqliteMetadataError("WAL_OR_JOURNAL_UNSUPPORTED", "WAL_MODE_DETECTED");
    }
    db.exec("PRAGMA synchronous = FULL");
    db.exec("PRAGMA foreign_keys = ON");
    db.exec("PRAGMA trusted_schema = OFF");
    db.exec("PRAGMA busy_timeout = 0");
  } catch (e) {
    throw mapSqliteError(e);
  }
}

function configureExistingConnection(db: Database): void {
  try {
    // Connection-local settings only; no persistent mode-changing PRAGMA.
    db.exec("PRAGMA busy_timeout = 0");
    db.exec("PRAGMA synchronous = FULL");
    db.exec("PRAGMA foreign_keys = ON");
    db.exec("PRAGMA trusted_schema = OFF");
    const jm = db.query("PRAGMA journal_mode").get() as { journal_mode: string };
    if (jm.journal_mode !== "delete") {
      throw new SqliteMetadataError("WAL_OR_JOURNAL_UNSUPPORTED", "WAL_MODE_DETECTED");
    }
  } catch (e) {
    throw mapSqliteError(e);
  }
}

export class MetadataStore {
  private db: Database | null;
  private readonly path: string;
  private readonly engine: TransactionEngine;

  private constructor(db: Database, path: string) {
    this.db = db;
    this.path = path;
    this.engine = new TransactionEngine({
      exec: (sql: string) => {
        if (this.db === null) {
          throw new SqliteMetadataError("STORAGE_UNHEALTHY", "STORE_CLOSED");
        }
        this.db.exec(sql);
      },
    });
  }

  /** Explicit new-store path. Never falls back to opening an existing store. */
  static initialize(path: unknown, options: InitializeOptions = {}): MetadataStore {
    // Validate options BEFORE creating any database file.
    validateInitializeOptions(options);
    const validated = validateDatabasePath(path, "create");
    let db: Database | null = null;
    try {
      db = new Database(validated, { create: true, readwrite: true });
      configureNewConnection(db);
      initializeSchema(db, options);
      try {
        chmodSync(validated, 0o600);
      } catch {
        throw new SqliteMetadataError("INVALID_REQUEST", "INSECURE_PERMISSIONS");
      }
      assertPrivateFileMode(validated);
      const store = new MetadataStore(db, validated);
      const report = store.verify();
      assertVerifyClean(report);
      return store;
    } catch (e) {
      if (db !== null) {
        try {
          db.close();
        } catch {
          // ignore close failure on failed init
        }
      }
      const mapped = mapSqliteError(e);
      // Deterministic rollback/verification failures leave no state; remove the
      // newly created artifact. Ambiguous COMMIT (UNKNOWN) is preserved for
      // inspection rather than deleted.
      if (!(mapped.code === "UNKNOWN" && mapped.reason === "COMMIT_FAILED")) {
        for (const suffix of ["", "-journal", "-wal", "-shm"]) {
          try {
            unlinkSync(validated + suffix);
          } catch {
            // best effort cleanup only for the just-created path
          }
        }
      }
      throw mapped;
    }
  }

  /** Open an existing verified store. Any incompatible state fails closed. */
  static open(path: unknown, _options: OpenOptions = {}): MetadataStore {
    const validated = validateDatabasePath(path, "open");
    inspectSqliteHeader(validated);
    let db: Database | null = null;
    try {
      db = new Database(validated, { create: false, readwrite: true });
      configureExistingConnection(db);
      const appId = db.query("PRAGMA application_id").get() as {
        application_id: number;
      };
      if (appId.application_id !== APP_ID) {
        throw new SqliteMetadataError("SCHEMA_UNSUPPORTED", "SCHEMA_MISSING_META");
      }
      const integrity = db.query("PRAGMA integrity_check").all() as {
        integrity_check: string;
      }[];
      if (integrity.length !== 1 || integrity[0]?.integrity_check !== "ok") {
        throw new SqliteMetadataError("CORRUPT", "INTEGRITY_CHECK_FAILED");
      }
      const metaTable = db
        .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'meta'")
        .get() as { name: string } | null;
      if (metaTable === null) {
        throw new SqliteMetadataError("SCHEMA_UNSUPPORTED", "SCHEMA_MISSING_META");
      }
      const meta = readMeta(db);
      assertSchemaCompatible(db, meta);
      const store = new MetadataStore(db, validated);
      const report = store.verify();
      assertVerifyClean(report);
      return store;
    } catch (e) {
      if (db !== null) {
        try {
          db.close();
        } catch {
          // ignore close failure on failed open
        }
      }
      throw mapSqliteError(e);
    }
  }

  private requireDb(): Database {
    if (this.db === null) {
      throw new SqliteMetadataError("STORAGE_UNHEALTHY", "STORE_CLOSED");
    }
    if (this.engine.isPoisoned) {
      throw new SqliteMetadataError("RECOVERY_REQUIRED", "CONNECTION_POISONED");
    }
    return this.db;
  }

  /**
   * Run one explicit mutation transaction. Callbacks must be synchronous.
   * The returned outcome distinguishes COMMITTED / ROLLED_BACK / UNKNOWN;
   * callers must not treat UNKNOWN as rollback or retry automatically.
   */
  transaction<T>(fn: (tx: MetadataTx) => T): TransactionOutcome<T> {
    const db = this.requireDb();
    return this.engine.run((ctx) => fn(new MetadataTx(db, this.engine, ctx.token)));
  }

  getLedgerHead(): { readonly seq: number; readonly hash: string } {
    const meta = this.getMeta();
    return Object.freeze({ seq: meta.ledgerSeq, hash: meta.ledgerHash });
  }

  getWriterSession(generation: number): WriterSessionRecord | null {
    const db = this.requireDb();
    try {
      return readWriterSession(db, generation);
    } catch (e) {
      throw mapSqliteError(e);
    }
  }

  getActiveWriterSession(): WriterSessionRecord | null {
    const db = this.requireDb();
    try {
      return readActiveWriterSession(db);
    } catch (e) {
      throw mapSqliteError(e);
    }
  }

  getOperation(operationId: string): OperationRecord | null {
    const db = this.requireDb();
    try {
      return readOperation(db, validateOperationId(operationId));
    } catch (e) {
      throw mapSqliteError(e);
    }
  }

  getOperationByIdempotencyKey(key: string): OperationRecord | null {
    const db = this.requireDb();
    try {
      return readOperationByKey(db, validateIdentifier(key, 80, { forbidJobPrefix: true }));
    } catch (e) {
      throw mapSqliteError(e);
    }
  }

  getJournalEntry(operationId: string): JournalEntryRecord | null {
    const db = this.requireDb();
    try {
      return readJournalEntry(db, validateOperationId(operationId));
    } catch (e) {
      throw mapSqliteError(e);
    }
  }

  isClosed(): boolean {
    return this.db === null;
  }

  close(): void {
    if (this.db === null) return;
    const db = this.db;
    this.db = null;
    try {
      db.close();
    } catch (e) {
      throw mapSqliteError(e);
    }
  }

  pragmas(): PragmaSnapshot {
    const db = this.requireDb();
    try {
      const jm = db.query("PRAGMA journal_mode").get() as { journal_mode: string };
      const sync = db.query("PRAGMA synchronous").get() as { synchronous: number };
      const fk = db.query("PRAGMA foreign_keys").get() as { foreign_keys: number };
      const ts = db.query("PRAGMA trusted_schema").get() as { trusted_schema: number };
      const bt = db.query("PRAGMA busy_timeout").get() as { timeout: number };
      const app = db.query("PRAGMA application_id").get() as {
        application_id: number;
      };
      const uv = db.query("PRAGMA user_version").get() as { user_version: number };
      return Object.freeze({
        journalMode: jm.journal_mode,
        synchronous: sync.synchronous,
        foreignKeys: fk.foreign_keys,
        trustedSchema: ts.trusted_schema,
        busyTimeout: bt.timeout,
        applicationId: app.application_id,
        userVersion: uv.user_version,
      });
    } catch (e) {
      throw mapSqliteError(e);
    }
  }

  getMeta(): MetaRecord {
    const db = this.requireDb();
    try {
      return readMeta(db);
    } catch (e) {
      throw mapSqliteError(e);
    }
  }

  verify(): VerificationReport {
    const db = this.requireDb();
    try {
      return verifyDatabase(db);
    } catch {
      return Object.freeze({
        ok: false,
        issues: Object.freeze([
          Object.freeze({
            check: "verify.unexpected",
            code: "CORRUPT" as const,
            reason: "UNEXPECTED" as const,
          }),
        ]),
        checks: Object.freeze(["verify.unexpected"]),
      });
    }
  }

  getLedgerEvent(seq: number): LedgerEventRecord | null {
    const db = this.requireDb();
    try {
      return readLedgerEvent(db, validateNonNegativeInteger(seq));
    } catch (e) {
      throw mapSqliteError(e);
    }
  }

  listLedgerEvents(): LedgerEventRecord[] {
    const db = this.requireDb();
    try {
      return listLedgerEvents(db);
    } catch (e) {
      throw mapSqliteError(e);
    }
  }

  getStateItem(scopeId: string, itemKey: string): StateItemRecord | null {
    const db = this.requireDb();
    try {
      return readStateItem(
        db,
        validateIdentifier(scopeId, 100, { allowColon: true }),
        validateIdentifier(itemKey, 80),
      );
    } catch (e) {
      throw mapSqliteError(e);
    }
  }

  listStateItems(scopeId?: string): StateItemRecord[] {
    const db = this.requireDb();
    try {
      if (scopeId === undefined) return listStateItems(db);
      return listStateItems(db, validateIdentifier(scopeId, 100, { allowColon: true }));
    } catch (e) {
      throw mapSqliteError(e);
    }
  }

  getStateMeta(scopeId: string): StateMetaRecord | null {
    const db = this.requireDb();
    try {
      return readStateMeta(db, validateIdentifier(scopeId, 100, { allowColon: true }));
    } catch (e) {
      throw mapSqliteError(e);
    }
  }

  listStateMeta(): StateMetaRecord[] {
    const db = this.requireDb();
    try {
      return listStateMeta(db);
    } catch (e) {
      throw mapSqliteError(e);
    }
  }

  isFrozen(scopeId?: string): boolean {
    const db = this.requireDb();
    try {
      return isFrozenFor(db, scopeId);
    } catch (e) {
      throw mapSqliteError(e);
    }
  }

  getIncident(incidentId: string): IncidentRecord | null {
    const db = this.requireDb();
    try {
      return readIncident(db, validateIncidentId(incidentId));
    } catch (e) {
      throw mapSqliteError(e);
    }
  }

  listIncidents(): IncidentRecord[] {
    const db = this.requireDb();
    try {
      return listIncidents(db);
    } catch (e) {
      throw mapSqliteError(e);
    }
  }

  getClockState(): ClockStateRecord {
    const db = this.requireDb();
    try {
      const row = readClockState(db);
      if (row === null) {
        throw new SqliteMetadataError("CORRUPT", "CLOCK_STATE_MISSING");
      }
      return row;
    } catch (e) {
      throw mapSqliteError(e);
    }
  }

  getCheckpoint(seq: number): CheckpointRecord | null {
    const db = this.requireDb();
    try {
      return readCheckpoint(db, validateNonNegativeInteger(seq));
    } catch (e) {
      throw mapSqliteError(e);
    }
  }

  listCheckpoints(): CheckpointRecord[] {
    const db = this.requireDb();
    try {
      return listCheckpoints(db);
    } catch (e) {
      throw mapSqliteError(e);
    }
  }

  migrate(options: { backupVerified?: boolean } = {}): {
    status: "UP_TO_DATE" | "MIGRATED";
    version: number;
  } {
    const db = this.requireDb();
    try {
      const report = migrateWithRegistry(db, MIGRATION_REGISTRY, {
        backupVerified: options.backupVerified === true,
        at: Date.now(),
      });
      return Object.freeze({
        status: report.status,
        version: report.toVersion,
      });
    } catch (e) {
      throw mapSqliteError(e);
    }
  }
}
