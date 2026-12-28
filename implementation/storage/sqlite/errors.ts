import type { StorageErrorCode } from "../types";

/**
 * Closed reason vocabulary. Messages are static and never contain paths,
 * payloads, SQL text, identifiers or secrets.
 */
export const METADATA_FAILURE_REASONS = Object.freeze([
  "INVALID_PATH",
  "PATH_NOT_ABSOLUTE",
  "PATH_TRAVERSAL",
  "SHARED_STORAGE_REJECTED",
  "OUTSIDE_PRIVATE_ROOT",
  "SYMLINK_REJECTED",
  "STORE_NOT_FOUND",
  "STORE_ALREADY_EXISTS",
  "PARENT_NOT_DIRECTORY",
  "NON_REGULAR_FILE",
  "INSECURE_PERMISSIONS",
  "WAL_OR_SHM_PRESENT",
  "WAL_MODE_DETECTED",
  "INVALID_SQLITE_HEADER",
  "SQLITE_BUSY",
  "SQLITE_CONSTRAINT",
  "SQLITE_CORRUPT",
  "SQLITE_NOTADB",
  "SQLITE_IO_ERROR",
  "SQLITE_FULL",
  "SQLITE_READONLY",
  "SQLITE_OTHER",
  "SCHEMA_VERSION_UNSUPPORTED",
  "SCHEMA_FINGERPRINT_MISMATCH",
  "SCHEMA_MISSING_META",
  "SCHEMA_META_INVALID",
  "MIGRATION_NOT_APPLIED",
  "MIGRATION_VERSION_GAP",
  "MIGRATION_CHECKSUM_MISMATCH",
  "MIGRATION_UNKNOWN_STEP",
  "MIGRATION_REQUIRES_BACKUP",
  "MIGRATION_NO_DOWNGRADE",
  "INTEGRITY_CHECK_FAILED",
  "FOREIGN_KEY_CHECK_FAILED",
  "META_INVALID",
  "LEDGER_HEAD_MISMATCH",
  "LEDGER_HASH_MISMATCH",
  "LEDGER_SEQ_GAP",
  "LEDGER_PARENT_MISMATCH",
  "LEDGER_SCHEMA_INVALID",
  "LEDGER_EVENT_INVALID",
  "LEDGER_OPERATION_MISMATCH",
  "LEDGER_STATE_ROOT_MISMATCH",
  "LEDGER_WRITE_WITHOUT_EVENT",
  "OPERATION_JOURNAL_MISMATCH",
  "JOURNAL_NOT_FOUND",
  "JOURNAL_TRANSITION_INVALID",
  "JOURNAL_TERMINAL",
  "OPERATION_NOT_FOUND",
  "OPERATION_ID_MISMATCH",
  "IDEMPOTENCY_CONFLICT",
  "PAYLOAD_COLLISION",
  "OPERATION_ID_CONFLICT",
  "WRITER_NOT_ACTIVE",
  "WRITER_SESSION_MISMATCH",
  "GENERATION_MISMATCH",
  "GENERATION_EXHAUSTED",
  "GENERATION_INVALID",
  "FREEZE_ACTIVE",
  "FREEZE_INCONSISTENT",
  "STATE_META_MISMATCH",
  "STATE_ROOT_MISMATCH",
  "STATE_ITEM_INVALID",
  "CLOCK_STATE_MISSING",
  "CLOCK_STATE_INVALID",
  "INCIDENT_INVALID",
  "CHECKPOINT_MISMATCH",
  "CHECKPOINT_NOT_FOUND",
  "INVALID_IDENTIFIER",
  "INVALID_HASH",
  "INVALID_KIND",
  "INVALID_STATE",
  "INVALID_NUMBER",
  "INVALID_STRING",
  "INVALID_OBJECT",
  "INVALID_JSON",
  "NON_CANONICAL_JSON",
  "PAYLOAD_TOO_LARGE",
  "LIMIT_EXCEEDED",
  "TRANSACTION_CALLBACK_FAILED",
  "NESTED_TRANSACTION",
  "ASYNC_CALLBACK_NOT_ALLOWED",
  "NO_ACTIVE_TRANSACTION",
  "OPERATION_REQUIRED",
  "CONNECTION_POISONED",
  "COMMIT_FAILED",
  "ROLLBACK_FAILED",
  "STORE_CLOSED",
  "UNEXPECTED",
] as const);
export type MetadataFailureReason = (typeof METADATA_FAILURE_REASONS)[number];

/** Canonical error carrying B.1 StorageErrorCode plus a closed detail reason. */
export class SqliteMetadataError extends Error {
  readonly code: StorageErrorCode;
  readonly reason: MetadataFailureReason;

  constructor(code: StorageErrorCode, reason: MetadataFailureReason) {
    super(`SQLite metadata error: ${reason}`);
    this.name = "SqliteMetadataError";
    this.code = code;
    this.reason = reason;
  }
}

function sqliteCodeOf(err: unknown): string {
  if (typeof err === "object" && err !== null) {
    const rec = err as { code?: unknown; errno?: unknown };
    if (typeof rec.code === "string") return rec.code;
  }
  return "";
}

/** Map a raw SQLite/bun error to a static safe error without leaking SQL. */
export function mapSqliteError(err: unknown): SqliteMetadataError {
  if (err instanceof SqliteMetadataError) return err;
  const code = sqliteCodeOf(err);
  if (code === "SQLITE_BUSY" || code === "SQLITE_LOCKED") {
    return new SqliteMetadataError("STORAGE_BUSY", "SQLITE_BUSY");
  }
  if (code === "SQLITE_CONSTRAINT" || code.startsWith("SQLITE_CONSTRAINT_")) {
    return new SqliteMetadataError("CONFLICT", "SQLITE_CONSTRAINT");
  }
  if (code === "SQLITE_CORRUPT" || code.startsWith("SQLITE_CORRUPT_")) {
    return new SqliteMetadataError("CORRUPT", "SQLITE_CORRUPT");
  }
  switch (code) {
    case "SQLITE_NOTADB":
      return new SqliteMetadataError("CORRUPT", "SQLITE_NOTADB");
    case "SQLITE_FULL":
      return new SqliteMetadataError("STORAGE_FULL", "SQLITE_FULL");
    case "SQLITE_READONLY":
      return new SqliteMetadataError("STORAGE_IO_ERROR", "SQLITE_READONLY");
    case "SQLITE_IOERR":
    case "SQLITE_IOERR_READ":
    case "SQLITE_IOERR_WRITE":
    case "SQLITE_IOERR_FSYNC":
      return new SqliteMetadataError("STORAGE_IO_ERROR", "SQLITE_IO_ERROR");
    default:
      return new SqliteMetadataError("STORAGE_IO_ERROR", "SQLITE_OTHER");
  }
}

export function wrapCallbackError(err: unknown): SqliteMetadataError {
  if (err instanceof SqliteMetadataError) return err;
  if (typeof err === "object" && err !== null && "code" in err) {
    const mapped = mapSqliteError(err);
    if (mapped.reason !== "SQLITE_OTHER") return mapped;
  }
  return new SqliteMetadataError("STORAGE_IO_ERROR", "TRANSACTION_CALLBACK_FAILED");
}
