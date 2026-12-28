import type { Database } from "bun:sqlite";
import {
  APP_ID,
  GENESIS_HASH,
  LEDGER_SCHEMA,
  LEDGER_TX_DOMAIN,
  MAX_SAFE_INTEGER,
  MIGRATION_CHECKSUM_DOMAIN,
  SCHEMA_VERSION,
} from "./constants";
import { canonicalJson, sha256Hex } from "./canonical";
import { SqliteMetadataError, mapSqliteError } from "./errors";
import { computeLedgerRecordHash, type ScopeRoot } from "./ledger";
import {
  MIGRATION_V1_NAME,
  computeSchemaFingerprint,
  readMeta,
} from "./schema";
import { TransactionEngine } from "./transaction";
import { readLedgerHeadRow } from "./tx";
import { verifyDatabase } from "./verify";

export interface MigrationStep {
  readonly version: number;
  readonly name: string;
  readonly statements: readonly string[];
}

export interface MigrationOptions {
  readonly backupVerified: boolean;
  readonly at?: number;
}

export interface AppliedMigration {
  readonly version: number;
  readonly name: string;
  readonly checksum: string;
  readonly ledgerSeq: number;
}

export interface MigrationReport {
  readonly status: "MIGRATED" | "UP_TO_DATE";
  readonly fromVersion: number;
  readonly toVersion: number;
  readonly applied: readonly AppliedMigration[];
  readonly ledgerSeq: number;
}

/** Built-in production registry. C.0 has no pending future migrations. */
export const MIGRATION_REGISTRY: readonly MigrationStep[] = Object.freeze([]);

export function computeStepChecksum(step: MigrationStep): string {
  return sha256Hex(
    MIGRATION_CHECKSUM_DOMAIN +
      canonicalJson({
        version: step.version,
        name: step.name,
        statements: [...step.statements],
      }),
  );
}

const ALLOWED_SQL_LEADING = new Set([
  "CREATE",
  "ALTER",
  "DROP",
  "INSERT",
  "UPDATE",
  "DELETE",
]);

function validateStep(step: unknown): MigrationStep {
  if (typeof step !== "object" || step === null) {
    throw new SqliteMetadataError("INVALID_REQUEST", "MIGRATION_UNKNOWN_STEP");
  }
  const rec = step as Record<string, unknown>;
  const version = rec.version;
  const name = rec.name;
  const statements = rec.statements;
  if (
    typeof version !== "number" ||
    !Number.isSafeInteger(version) ||
    version < 2 ||
    version > MAX_SAFE_INTEGER
  ) {
    throw new SqliteMetadataError("INVALID_REQUEST", "MIGRATION_UNKNOWN_STEP");
  }
  if (typeof name !== "string" || !/^[a-z][a-z0-9_]{0,63}$/.test(name)) {
    throw new SqliteMetadataError("INVALID_REQUEST", "MIGRATION_UNKNOWN_STEP");
  }
  if (
    !Array.isArray(statements) ||
    statements.length === 0 ||
    statements.some((s) => typeof s !== "string" || s.trim().length === 0)
  ) {
    throw new SqliteMetadataError("INVALID_REQUEST", "MIGRATION_UNKNOWN_STEP");
  }
  for (const stmt of statements as string[]) {
    if (stmt.includes("\u0000")) {
      throw new SqliteMetadataError("INVALID_REQUEST", "MIGRATION_UNKNOWN_STEP");
    }
    const trimmed = stmt.trim();
    const first = trimmed.split(/\s+/)[0]?.toUpperCase() ?? "";
    if (!ALLOWED_SQL_LEADING.has(first)) {
      throw new SqliteMetadataError("INVALID_REQUEST", "MIGRATION_UNKNOWN_STEP");
    }
    // C.0 migration plans allow single DDL/DML statements only. Trigger
    // definitions (which contain internal semicolons) are intentionally
    // rejected so no multi-statement/trailing-COMMIT bypass is possible.
    if (/^CREATE\s+(?:TEMP\s+|TEMPORARY\s+)?TRIGGER\b/i.test(trimmed)) {
      throw new SqliteMetadataError("INVALID_REQUEST", "MIGRATION_UNKNOWN_STEP");
    }
    const body = trimmed.replace(/;+\s*$/, "");
    if (body.includes(";")) {
      throw new SqliteMetadataError("INVALID_REQUEST", "MIGRATION_UNKNOWN_STEP");
    }
  }
  return Object.freeze({
    version,
    name,
    statements: Object.freeze([...(statements as string[])]),
  });
}

interface MigrationPrecheck {
  version: number;
  ledgerSeq: number;
  ledgerHash: string;
  stateRoot: string;
  generation: number;
  bootId: string;
}

function precheckDatabase(db: Database): MigrationPrecheck {
  try {
    db.exec("PRAGMA busy_timeout = 0");
    db.exec("PRAGMA foreign_keys = ON");
    db.exec("PRAGMA synchronous = FULL");
    db.exec("PRAGMA trusted_schema = OFF");
    const jm = db.query("PRAGMA journal_mode").get() as { journal_mode: string };
    if (jm.journal_mode !== "delete") {
      throw new SqliteMetadataError("WAL_OR_JOURNAL_UNSUPPORTED", "WAL_MODE_DETECTED");
    }
    const appId = db.query("PRAGMA application_id").get() as { application_id: number };
    if (appId.application_id !== APP_ID) {
      throw new SqliteMetadataError("SCHEMA_UNSUPPORTED", "SCHEMA_MISSING_META");
    }
    // Full read-only verification: schema compatibility/fingerprint, full
    // ledger chain, state roots, freeze/clock/writer consistency, integrity.
    const report = verifyDatabase(db);
    if (!report.ok) {
      const first = report.issues[0]!;
      throw new SqliteMetadataError(first.code, first.reason);
    }
    const meta = readMeta(db);
    const active = db
      .query(
        "SELECT generation, boot_id AS bootId FROM writer_sessions WHERE state = 'active' LIMIT 1",
      )
      .get() as { generation: number; bootId: string } | null;
    if (active === null || active.generation !== meta.writerGeneration) {
      throw new SqliteMetadataError("WRITER_LOCKED", "WRITER_NOT_ACTIVE");
    }
    const head = readLedgerHeadRow(db);
    if (meta.ledgerSeq === 0) {
      if (head !== null || meta.ledgerHash !== GENESIS_HASH) {
        throw new SqliteMetadataError("LEDGER_CORRUPT", "LEDGER_HEAD_MISMATCH");
      }
    } else if (
      head === null ||
      head.seq !== meta.ledgerSeq ||
      head.recordHash !== meta.ledgerHash
    ) {
      throw new SqliteMetadataError("LEDGER_CORRUPT", "LEDGER_HEAD_MISMATCH");
    }
    return {
      version: meta.schemaVersion,
      ledgerSeq: meta.ledgerSeq,
      ledgerHash: meta.ledgerHash,
      stateRoot: meta.stateRoot,
      generation: active.generation,
      bootId: active.bootId,
    };
  } catch (e) {
    throw mapSqliteError(e);
  }
}

/**
 * Internal forward-only migration runner. Not part of the public package
 * index; production callers use MetadataStore.migrate() with the built-in
 * static registry. Each step runs through TransactionEngine (one SQLite
 * transaction per step) and requires backupVerified === true.
 */
export function applyMigrationPlan(
  db: Database,
  plan: readonly MigrationStep[],
  options: MigrationOptions,
): MigrationReport {
  if (options.backupVerified !== true) {
    throw new SqliteMetadataError("RECOVERY_REQUIRED", "MIGRATION_REQUIRES_BACKUP");
  }
  const steps = plan.map(validateStep);
  const at = options.at ?? Date.now();
  if (!Number.isSafeInteger(at) || at < 0) {
    throw new SqliteMetadataError("INVALID_REQUEST", "INVALID_NUMBER");
  }
  const pre = precheckDatabase(db);
  if (steps.length === 0) {
    return Object.freeze({
      status: "UP_TO_DATE",
      fromVersion: pre.version,
      toVersion: pre.version,
      applied: Object.freeze([]),
      ledgerSeq: pre.ledgerSeq,
    });
  }
  let expected = pre.version;
  for (const step of steps) {
    if (step.version <= pre.version) {
      throw new SqliteMetadataError("INVALID_REQUEST", "MIGRATION_NO_DOWNGRADE");
    }
    if (step.version !== expected + 1) {
      throw new SqliteMetadataError("INVALID_REQUEST", "MIGRATION_VERSION_GAP");
    }
    expected = step.version;
  }

  let currentVersion = pre.version;
  let ledgerSeq = pre.ledgerSeq;
  let ledgerHash = pre.ledgerHash;
  const applied: AppliedMigration[] = [];
  const engine = new TransactionEngine({ exec: (sql) => db.exec(sql) });

  for (const step of steps) {
    const checksum = computeStepChecksum(step);
    let outcome;
    try {
      outcome = engine.run(() => {
        for (const stmt of step.statements) {
          db.exec(stmt);
        }
        const newFingerprint = computeSchemaFingerprint(db);
        db.query(
          "INSERT INTO schema_migrations(version, name, checksum, applied_at) VALUES (?, ?, ?, ?)",
        ).run(step.version, step.name, checksum, at);
        const mUpd = db
          .query(
            "UPDATE meta SET schema_version = ?, schema_fingerprint = ?, updated_at = ? WHERE id = 1 AND schema_version = ?",
          )
          .run(step.version, newFingerprint, at, currentVersion);
        if (mUpd.changes !== 1) {
          throw new SqliteMetadataError("MIGRATION_INCOMPLETE", "MIGRATION_NOT_APPLIED");
        }
        db.exec("PRAGMA user_version = " + step.version);

        // Append schema.migrated ledger event in the same transaction.
        const seq = ledgerSeq + 1;
        const scopeRoots = (
          db
            .query("SELECT scope_id AS scopeId, state_root AS root FROM state_meta ORDER BY scope_id ASC")
            .all() as ScopeRoot[]
        ).map((r) => Object.freeze({ scopeId: r.scopeId, root: r.root }));
        const payload = {
          fromVersion: currentVersion,
          toVersion: step.version,
          stepName: step.name,
        };
        const payloadJson = canonicalJson(payload);
        const txId = sha256Hex(
          LEDGER_TX_DOMAIN +
            canonicalJson({
              eventType: "schema.migrated",
              generation: pre.generation,
              seq,
              operationId: null,
              requestHash: null,
            }),
        );
        const material = {
          ledgerSchema: LEDGER_SCHEMA,
          seq,
          generation: pre.generation,
          txId,
          operationId: null,
          scopeId: null,
          eventType: "schema.migrated" as const,
          parentSeq: ledgerSeq,
          parentHash: ledgerHash,
          prevHash: ledgerHash,
          requestHash: null,
          intentHash: null,
          tempProofDigest: null,
          actorRef: null,
          stateRootAfter: pre.stateRoot,
          scopeRoots: Object.freeze(scopeRoots),
          payload,
          wallTime: at,
          monoTime: null,
          bootId: pre.bootId,
          clockStatus: null,
        };
        const recordHash = computeLedgerRecordHash(material);
        db.query(
          `INSERT INTO ledger_events(seq, ledger_schema, generation, tx_id, operation_id, scope_id, event_type, parent_seq, parent_hash, prev_hash, request_hash, intent_hash, temp_proof_digest, actor_ref, state_root_after, scope_roots_json, payload_json, wall_time, mono_time, boot_id, clock_status, record_hash)
           VALUES (?, ?, ?, ?, NULL, NULL, 'schema.migrated', ?, ?, ?, NULL, NULL, NULL, NULL, ?, ?, ?, ?, NULL, ?, NULL, ?)`,
        ).run(
          seq,
          LEDGER_SCHEMA,
          pre.generation,
          txId,
          ledgerSeq,
          ledgerHash,
          ledgerHash,
          pre.stateRoot,
          canonicalJson(scopeRoots),
          payloadJson,
          at,
          pre.bootId,
          recordHash,
        );
        const hUpd = db
          .query(
            "UPDATE meta SET ledger_seq = ?, ledger_hash = ?, updated_at = ? WHERE id = 1 AND ledger_seq = ? AND ledger_hash = ?",
          )
          .run(seq, recordHash, at, ledgerSeq, ledgerHash);
        if (hUpd.changes !== 1) {
          throw new SqliteMetadataError("LEDGER_CORRUPT", "LEDGER_HEAD_MISMATCH");
        }
        return Object.freeze({ seq, recordHash, version: step.version });
      });
    } catch (e) {
      throw mapSqliteError(e);
    }
    if (outcome.status === "ROLLED_BACK") {
      throw outcome.error;
    }
    if (outcome.status === "UNKNOWN") {
      // Ambiguous commit/rollback: never auto-rollback/retry. Close connection
      // so the caller cannot continue on an unknown transaction state.
      try {
        db.close();
      } catch {
        // already closed/unusable
      }
      if (outcome.reason === "ROLLBACK_FAILED") {
        throw new SqliteMetadataError("STORAGE_IO_ERROR", "ROLLBACK_FAILED");
      }
      throw new SqliteMetadataError("UNKNOWN", "COMMIT_FAILED");
    }
    ledgerSeq = outcome.value.seq;
    ledgerHash = outcome.value.recordHash;
    currentVersion = outcome.value.version;
    applied.push(
      Object.freeze({ version: step.version, name: step.name, checksum, ledgerSeq }),
    );
  }
  return Object.freeze({
    status: "MIGRATED",
    fromVersion: pre.version,
    toVersion: currentVersion,
    applied: Object.freeze(applied),
    ledgerSeq,
  });
}

export function migrateWithRegistry(
  db: Database,
  registry: readonly MigrationStep[],
  options: MigrationOptions,
): MigrationReport {
  if (registry.length === 0) {
    // No pending migrations: read-only UP_TO_DATE; no writer precheck needed.
    return Object.freeze({
      status: "UP_TO_DATE",
      fromVersion: SCHEMA_VERSION,
      toVersion: SCHEMA_VERSION,
      applied: Object.freeze([]),
      ledgerSeq: readMeta(db).ledgerSeq,
    });
  }
  return applyMigrationPlan(db, registry, options);
}

export { MIGRATION_V1_NAME };
