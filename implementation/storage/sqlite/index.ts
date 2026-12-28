export {
  APP_ID,
  SCHEMA_VERSION,
  GENESIS_HASH,
  EMPTY_STATE_ROOT,
  LEDGER_SCHEMA,
  TABLES,
  TABLE_NAMES,
  OPERATION_KINDS,
  JOURNAL_STATES,
  LEDGER_EVENT_TYPES,
  MAX_GENERATION,
  IDENTIFIER_RE,
  SCOPE_ID_RE,
  STATE_DOMAIN,
  LEDGER_DOMAIN,
  OPERATION_ID_DOMAIN,
  CLOCK_STATUSES,
  INCIDENT_KINDS,
} from "./constants";
export {
  SqliteMetadataError,
  mapSqliteError,
  type MetadataFailureReason,
} from "./errors";
export {
  MetadataStore,
  type PragmaSnapshot,
  type OpenOptions,
} from "./store";
export { MetadataTx } from "./tx";
export type { MetaRecord, InitializeOptions } from "./schema";
export type { VerificationReport, VerificationIssue } from "./verify";
export { deriveOperationId, canonicalJson, sha256Hex } from "./canonical";
export {
  TransactionEngine,
  type TransactionOutcome,
  type TransactionState,
  type TransactionContext,
  type SqlExecutor,
} from "./transaction";
export type {
  WriterSessionRecord,
  OperationRecord,
  JournalEntryRecord,
  LedgerEventRecord,
  JournalTransitionResult,
  StateProjectionResult,
  IncidentRecord,
  ClockStateRecord,
  ClockUpdateResult,
  CheckpointRecord,
} from "./tx";
export type { StateItemRecord, StateMetaRecord } from "./state";
export { computeScopeRoot, computeStateRoot, verifyProjection } from "./state";
export { computeLedgerRecordHash } from "./ledger";
