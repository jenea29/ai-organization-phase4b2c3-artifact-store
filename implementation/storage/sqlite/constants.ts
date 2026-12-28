/**
 * Phase 4B.2-C.0 SQLite Metadata Store Foundation - immutable constants.
 *
 * No runtime I/O and no external dependencies. Values follow Phase 4B.2-B.1
 * STORAGE-CONTRACTS where applicable.
 */

/** SQLite application_id = 0x41494F52 ("AIOR"). */
export const APP_ID = 1095323474;

/** Current metadata schema version. */
export const SCHEMA_VERSION = 1;

/** Ledger schema allowlist. */
export const LEDGER_SCHEMA = "phase4b2a-v1" as const;

/** 64 lowercase hex zeroes: predecessor of seq=1 and ledger_hash at seq=0. */
export const GENESIS_HASH = "0".repeat(64);

export const LEDGER_DOMAIN = "ai-org-phase4b2-ledger-v1\n";
export const LEDGER_TX_DOMAIN = "ai-org-phase4b2-tx-v1\n";
export const STATE_DOMAIN = "ai-org-phase4b2-state-v1\n";
export const SCHEMA_DOMAIN = "ai-org-phase4b2-schema-v1\n";
export const OPERATION_ID_DOMAIN = "ai-org-phase4b2-operation-id-v1\n";
export const MIGRATION_CHECKSUM_DOMAIN = "ai-org-phase4b2-migration-v1\n";

/** SHA-256(STATE_DOMAIN + "[]") - canonical root of an empty projection. */
export const EMPTY_STATE_ROOT =
  "1833f278391cde4d03b11de85c49ae3559c3c49eec7c3234d179837db76e9f95";

export const MAX_SAFE_INTEGER = Number.MAX_SAFE_INTEGER;
export const MAX_GENERATION = Number.MAX_SAFE_INTEGER;
export const MAX_IDEMPOTENCY_KEY_LENGTH = 80;
export const MAX_SCOPE_ID_LENGTH = 100;
export const MAX_LOGICAL_KEY_LENGTH = 80;
export const MAX_WRITER_ID_LENGTH = 80;
export const MAX_BOOT_ID_LENGTH = 80;
export const MAX_ACTOR_REF_LENGTH = 128;
export const MAX_DETAIL_CODE_LENGTH = 64;
export const MAX_LEDGER_PAYLOAD_BYTES = 16_384;
export const MAX_STATE_VALUE_BYTES = 65_536;
export const MAX_SCOPE_ROOTS_JSON_BYTES = 65_536;
export const MAX_INTENT_JSON_BYTES = 65_536;
export const MAX_JSON_DEPTH = 32;
export const MAX_JSON_NODES = 20_000;

export const IDENTIFIER_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
export const SCOPE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
export const HASH_RE = /^[0-9a-f]{64}$/;
export const OPERATION_ID_RE = /^op-[0-9a-f]{32}$/;
export const STORE_ID_RE = /^store-[0-9a-f]{32}$/;
export const INCIDENT_ID_RE = /^inc-[0-9a-f]{32}$/;
export const DETAIL_CODE_RE = /^[A-Z][A-Z0-9_]{0,63}$/;
export const BLOB_SHA256_RE = HASH_RE;

export const OPERATION_KINDS = Object.freeze([
  "state.put",
  "artifact.write",
  "artifact.edit",
  "artifact.delete",
  "checkpoint.create",
] as const);
export type OperationKind = (typeof OPERATION_KINDS)[number];

export const JOURNAL_STATES = Object.freeze([
  "PREPARED",
  "COMMITTING",
  "COMMITTED",
  "ABORTED",
  "UNKNOWN",
  "CONFLICT",
] as const);
export type JournalState = (typeof JOURNAL_STATES)[number];

export const TERMINAL_JOURNAL_STATES = Object.freeze([
  "COMMITTED",
  "ABORTED",
] as const);

export const FROZEN_JOURNAL_STATES = Object.freeze([
  "COMMITTED",
  "ABORTED",
  "UNKNOWN",
  "CONFLICT",
] as const);

export const JOURNAL_TRANSITIONS: Readonly<Record<JournalState, readonly JournalState[]>> =
  Object.freeze({
    PREPARED: Object.freeze(["COMMITTING", "ABORTED", "UNKNOWN", "CONFLICT"] as const),
    COMMITTING: Object.freeze(["COMMITTED", "ABORTED", "UNKNOWN", "CONFLICT"] as const),
    COMMITTED: Object.freeze([] as const),
    ABORTED: Object.freeze([] as const),
    UNKNOWN: Object.freeze([] as const),
    CONFLICT: Object.freeze([] as const),
  });

export const LEDGER_EVENT_TYPES = Object.freeze([
  "operation.prepared",
  "operation.committing",
  "operation.committed",
  "operation.aborted",
  "operation.unknown",
  "operation.conflict",
  "writer.acquired",
  "writer.released",
  "recovery.completed",
  "conflict.detected",
  "freeze.activated",
  "clock.anomaly",
  "checkpoint.created",
  "schema.migrated",
  "restore.activated",
] as const);
export type LedgerEventType = (typeof LEDGER_EVENT_TYPES)[number];

export const WORKER_STATES = Object.freeze([
  "active",
  "clean",
  "abandoned",
  "stale",
] as const);
export type WriterSessionState = (typeof WORKER_STATES)[number];

export const CLOCK_STATUSES = Object.freeze(["VALID", "UNVERIFIED", "ANOMALY"] as const);
export type ClockStatus = (typeof CLOCK_STATUSES)[number];

export const INCIDENT_KINDS = Object.freeze([
  "CONFLICT",
  "UNKNOWN",
  "CORRUPT",
  "CLOCK_ANOMALY",
  "INTEGRITY_FAILURE",
  "MIGRATION_INCOMPLETE",
] as const);
export type IncidentKind = (typeof INCIDENT_KINDS)[number];

export const TABLE_NAMES = Object.freeze([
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
] as const);
export const TABLES = TABLE_NAMES;
