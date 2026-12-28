import type { Database } from "bun:sqlite";
import {
  CLOCK_STATUSES,
  EMPTY_STATE_ROOT,
  GENESIS_HASH,
  INCIDENT_KINDS,
  JOURNAL_STATES,
  JOURNAL_TRANSITIONS,
  LEDGER_EVENT_TYPES,
  LEDGER_SCHEMA,
  LEDGER_TX_DOMAIN,
  MAX_ACTOR_REF_LENGTH,
  MAX_BOOT_ID_LENGTH,
  MAX_GENERATION,
  MAX_LEDGER_PAYLOAD_BYTES,
  MAX_STATE_VALUE_BYTES,
  OPERATION_KINDS,
  type ClockStatus,
  type IncidentKind,
  type JournalState,
  type LedgerEventType,
  type OperationKind,
} from "./constants";
import {
  canonicalJson,
  deriveOperationId,
  isPlainRecord,
  newIncidentId,
  requirePlainRecord,
  sha256Hex,
  validateBootId,
  validateDetailCode,
  validateGeneration,
  validateHash,
  validateIdentifier,
  validateIncidentId,
  validateNonNegativeInteger,
  validateOperationId,
} from "./canonical";
import { SqliteMetadataError } from "./errors";
import {
  computeLedgerRecordHash,
  type LedgerRecordMaterial,
  type ScopeRoot,
} from "./ledger";
import { readMeta } from "./schema";
import {
  computeScopeRoot,
  computeStateRoot,
  listStateItems,
  listStateMeta,
  readStateItem,
  readStateMeta,
  type StateItemRecord,
  type StateMetaRecord,
} from "./state";
import type { TransactionEngine } from "./transaction";

export interface WriterSessionRecord {
  readonly generation: number;
  readonly writerId: string;
  readonly bootId: string;
  readonly pid: number | null;
  readonly state: "active" | "clean" | "abandoned" | "stale";
  readonly acquiredAt: number;
  readonly releasedAt: number | null;
  readonly releaseCode: string | null;
}

export interface OperationRecord {
  readonly operationId: string;
  readonly idempotencyKey: string;
  readonly requestHash: string;
  readonly opType: OperationKind;
  readonly scopeId: string;
  readonly logicalKey: string;
  readonly generation: number;
  readonly status: JournalState;
  readonly resultCode: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly terminalAt: number | null;
}

export interface JournalEntryRecord {
  readonly operationId: string;
  readonly state: JournalState;
  readonly generation: number;
  readonly intentHash: string | null;
  readonly tempName: string | null;
  readonly detailCode: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly terminalAt: number | null;
}

export interface AppendLedgerInput {
  readonly eventType: LedgerEventType;
  readonly generation: number;
  readonly operationId?: string | null;
  readonly scopeId?: string | null;
  readonly requestHash?: string | null;
  readonly intentHash?: string | null;
  readonly tempProofDigest?: string | null;
  readonly actorRef?: string | null;
  readonly payload: Record<string, unknown>;
  readonly wallTime?: number | null;
  readonly monoTime?: number | null;
  readonly bootId?: string | null;
  readonly clockStatus?: "VALID" | "UNVERIFIED" | "ANOMALY" | null;
  readonly txId?: string;
}

export interface LedgerEventRecord {
  readonly seq: number;
  readonly ledgerSchema: string;
  readonly generation: number;
  readonly txId: string;
  readonly operationId: string | null;
  readonly scopeId: string | null;
  readonly eventType: LedgerEventType;
  readonly parentSeq: number;
  readonly parentHash: string;
  readonly prevHash: string;
  readonly requestHash: string | null;
  readonly intentHash: string | null;
  readonly tempProofDigest: string | null;
  readonly actorRef: string | null;
  readonly stateRootAfter: string;
  readonly scopeRoots: readonly ScopeRoot[];
  readonly payload: Readonly<Record<string, unknown>>;
  readonly wallTime: number | null;
  readonly monoTime: number | null;
  readonly bootId: string | null;
  readonly clockStatus: "VALID" | "UNVERIFIED" | "ANOMALY" | null;
  readonly recordHash: string;
}

export interface JournalTransitionResult {
  readonly operation: OperationRecord;
  readonly journal: JournalEntryRecord;
  readonly event: LedgerEventRecord;
}

export interface StateProjectionResult {
  readonly item: StateItemRecord;
  readonly scopeRoot: string;
  readonly stateRoot: string;
  readonly stateSeq: number;
  readonly scopeRoots: readonly ScopeRoot[];
}

export interface IncidentRecord {
  readonly incidentId: string;
  readonly scopeId: string | null;
  readonly kind: IncidentKind;
  readonly active: boolean;
  readonly reasonCode: string;
  readonly evidenceRef: string | null;
  readonly createdSeq: number;
  readonly createdAt: number;
}

export interface ClockStateRecord {
  readonly wallHighWater: number;
  readonly monoHighWater: number;
  readonly bootId: string;
  readonly sequence: number;
  readonly status: ClockStatus;
  readonly anomalyFlags: string;
  readonly updatedAt: number;
}

export interface ClockUpdateResult {
  readonly clock: ClockStateRecord;
  readonly anomalyFlags: readonly string[];
}

export interface CheckpointRecord {
  readonly seq: number;
  readonly recordHash: string;
  readonly stateRoot: string;
  readonly stateSeq: number;
  readonly generation: number;
  readonly createdWall: number | null;
}

const WRITER_SELECT = `SELECT generation, writer_id AS writerId, boot_id AS bootId, pid, state, acquired_at AS acquiredAt, released_at AS releasedAt, release_code AS releaseCode FROM writer_sessions`;
const OPERATION_SELECT = `SELECT operation_id AS operationId, idempotency_key AS idempotencyKey, request_hash AS requestHash, op_type AS opType, scope_id AS scopeId, logical_key AS logicalKey, generation, status, result_code AS resultCode, created_at AS createdAt, updated_at AS updatedAt, terminal_at AS terminalAt FROM operations`;
const JOURNAL_SELECT = `SELECT operation_id AS operationId, state, generation, intent_hash AS intentHash, temp_name AS tempName, detail_code AS detailCode, created_at AS createdAt, updated_at AS updatedAt, terminal_at AS terminalAt FROM journal`;

const LEDGER_EVENT_TYPES_BLOCKED_WHEN_FROZEN = new Set<string>([
  "operation.prepared",
  "operation.committing",
  "operation.committed",
  "operation.aborted",
  "checkpoint.created",
]);

// System/lifecycle-owned events cannot be forged through the generic public
// appendLedgerEvent surface; they are only produced by their owning methods.
const PUBLIC_APPEND_DISALLOWED = new Set<string>([
  "writer.acquired",
  "writer.released",
  "checkpoint.created",
  "freeze.activated",
  "conflict.detected",
  "schema.migrated",
  "restore.activated",
]);

const JOURNAL_EVENT_FOR_STATE: Readonly<Record<JournalState, LedgerEventType>> = Object.freeze({
  PREPARED: "operation.prepared",
  COMMITTING: "operation.committing",
  COMMITTED: "operation.committed",
  ABORTED: "operation.aborted",
  UNKNOWN: "operation.unknown",
  CONFLICT: "operation.conflict",
});

const CLOCK_STATUS_RANK: Readonly<Record<ClockStatus, number>> = Object.freeze({
  VALID: 0,
  UNVERIFIED: 1,
  ANOMALY: 2,
});

function readClockRow(db: Database): ClockStateRecord | null {
  const row = db
    .query(
      "SELECT wall_high_water AS wallHighWater, mono_high_water AS monoHighWater, boot_id AS bootId, sequence, status, anomaly_flags AS anomalyFlags, updated_at AS updatedAt FROM clock_state WHERE id = 1",
    )
    .get() as ClockStateRecord | null;
  return row === null ? null : Object.freeze({ ...row });
}

export function readClockState(db: Database): ClockStateRecord | null {
  const row = readClockRow(db);
  return row;
}

export function readIncident(db: Database, incidentId: string): IncidentRecord | null {
  const row = db
    .query(
      "SELECT incident_id AS incidentId, scope_id AS scopeId, kind, active, reason_code AS reasonCode, evidence_ref AS evidenceRef, created_seq AS createdSeq, created_at AS createdAt FROM incidents WHERE incident_id = ?",
    )
    .get(incidentId) as
    | (Omit<IncidentRecord, "active"> & { active: number })
    | null;
  if (row === null) return null;
  return Object.freeze({ ...row, active: row.active === 1 });
}

export function listIncidents(db: Database): IncidentRecord[] {
  const rows = db
    .query(
      "SELECT incident_id AS incidentId, scope_id AS scopeId, kind, active, reason_code AS reasonCode, evidence_ref AS evidenceRef, created_seq AS createdSeq, created_at AS createdAt FROM incidents ORDER BY created_seq ASC, incident_id ASC",
    )
    .all() as (Omit<IncidentRecord, "active"> & { active: number })[];
  return rows.map((r) => Object.freeze({ ...r, active: r.active === 1 }));
}

export function readCheckpoint(db: Database, seq: number): CheckpointRecord | null {
  const row = db
    .query(
      "SELECT seq, record_hash AS recordHash, state_root AS stateRoot, state_seq AS stateSeq, generation, created_wall AS createdWall FROM checkpoints WHERE seq = ?",
    )
    .get(seq) as CheckpointRecord | null;
  return row === null ? null : Object.freeze({ ...row });
}

export function listCheckpoints(db: Database): CheckpointRecord[] {
  const rows = db
    .query(
      "SELECT seq, record_hash AS recordHash, state_root AS stateRoot, state_seq AS stateSeq, generation, created_wall AS createdWall FROM checkpoints ORDER BY seq ASC",
    )
    .all() as CheckpointRecord[];
  return rows.map((r) => Object.freeze({ ...r }));
}

export function readWriterSession(db: Database, generation: number): WriterSessionRecord | null {
  const row = db
    .query(WRITER_SELECT + " WHERE generation = ?")
    .get(generation) as WriterSessionRecord | null;
  return row === null ? null : Object.freeze({ ...row });
}

export function readActiveWriterSession(db: Database): WriterSessionRecord | null {
  const row = db
    .query(WRITER_SELECT + " WHERE state = 'active' LIMIT 1")
    .get() as WriterSessionRecord | null;
  return row === null ? null : Object.freeze({ ...row });
}

export function readOperation(db: Database, operationId: string): OperationRecord | null {
  const row = db
    .query(OPERATION_SELECT + " WHERE operation_id = ?")
    .get(operationId) as OperationRecord | null;
  return row === null ? null : Object.freeze({ ...row });
}

export function readOperationByKey(db: Database, key: string): OperationRecord | null {
  const row = db
    .query(OPERATION_SELECT + " WHERE idempotency_key = ?")
    .get(key) as OperationRecord | null;
  return row === null ? null : Object.freeze({ ...row });
}

export function readJournalEntry(db: Database, operationId: string): JournalEntryRecord | null {
  const row = db
    .query(JOURNAL_SELECT + " WHERE operation_id = ?")
    .get(operationId) as JournalEntryRecord | null;
  return row === null ? null : Object.freeze({ ...row });
}

function rowToLedgerEvent(row: {
  seq: number;
  ledger_schema: string;
  generation: number;
  tx_id: string;
  operation_id: string | null;
  scope_id: string | null;
  event_type: string;
  parent_seq: number;
  parent_hash: string;
  prev_hash: string;
  request_hash: string | null;
  intent_hash: string | null;
  temp_proof_digest: string | null;
  actor_ref: string | null;
  state_root_after: string;
  scope_roots_json: string;
  payload_json: string;
  wall_time: number | null;
  mono_time: number | null;
  boot_id: string | null;
  clock_status: string | null;
  record_hash: string;
}): LedgerEventRecord {
  return Object.freeze({
    seq: row.seq,
    ledgerSchema: row.ledger_schema,
    generation: row.generation,
    txId: row.tx_id,
    operationId: row.operation_id,
    scopeId: row.scope_id,
    eventType: row.event_type as LedgerEventType,
    parentSeq: row.parent_seq,
    parentHash: row.parent_hash,
    prevHash: row.prev_hash,
    requestHash: row.request_hash,
    intentHash: row.intent_hash,
    tempProofDigest: row.temp_proof_digest,
    actorRef: row.actor_ref,
    stateRootAfter: row.state_root_after,
    scopeRoots: Object.freeze(
      (JSON.parse(row.scope_roots_json) as ScopeRoot[]).map((r) => Object.freeze({ ...r })),
    ),
    payload: Object.freeze({ ...(JSON.parse(row.payload_json) as Record<string, unknown>) }),
    wallTime: row.wall_time,
    monoTime: row.mono_time,
    bootId: row.boot_id,
    clockStatus: row.clock_status as "VALID" | "UNVERIFIED" | "ANOMALY" | null,
    recordHash: row.record_hash,
  });
}

function readScopeRoots(db: Database): ScopeRoot[] {
  const rows = db
    .query("SELECT scope_id AS scopeId, state_root AS root FROM state_meta ORDER BY scope_id ASC")
    .all() as { scopeId: string; root: string }[];
  return rows.map((r) => Object.freeze({ scopeId: r.scopeId, root: r.root }));
}

export function readLedgerEvent(db: Database, seq: number): LedgerEventRecord | null {
  const row = db
    .query("SELECT * FROM ledger_events WHERE seq = ?")
    .get(seq) as Parameters<typeof rowToLedgerEvent>[0] | null;
  return row === null ? null : rowToLedgerEvent(row);
}

export function readLedgerHeadRow(db: Database): { seq: number; recordHash: string } | null {
  const row = db
    .query("SELECT seq, record_hash AS recordHash FROM ledger_events ORDER BY seq DESC LIMIT 1")
    .get() as { seq: number; recordHash: string } | null;
  return row === null ? null : Object.freeze({ ...row });
}

export function listLedgerEvents(db: Database): LedgerEventRecord[] {
  const rows = db
    .query("SELECT * FROM ledger_events ORDER BY seq ASC")
    .all() as Parameters<typeof rowToLedgerEvent>[0][];
  return rows.map(rowToLedgerEvent);
}

export function isFrozenFor(db: Database, _scopeId?: string | null): boolean {
  // Fail-closed: any active incident or freeze_all blocks all business writes.
  const meta = readMeta(db);
  if (meta.freezeAll) return true;
  const row = db
    .query("SELECT 1 AS x FROM incidents WHERE active = 1 LIMIT 1")
    .get() as { x: number } | null;
  return row !== null;
}

/**
 * MetadataTx - mutation methods bound to one active SQLite transaction.
 * Every method re-checks ACTIVE state and never allows nested transactions.
 */
export class MetadataTx {
  private readonly db: Database;
  private readonly engine: TransactionEngine;
  private readonly token: object;

  constructor(db: Database, engine: TransactionEngine, token: object) {
    this.db = db;
    this.engine = engine;
    this.token = token;
  }

  private assertActive(): void {
    if (this.engine.state !== "ACTIVE" || this.engine.activeToken !== this.token) {
      throw new SqliteMetadataError("INVALID_REQUEST", "NO_ACTIVE_TRANSACTION");
    }
  }

  private assertActiveWriter(generation: number): ReturnType<typeof readMeta> {
    const meta = readMeta(this.db);
    const session = readActiveWriterSession(this.db);
    if (session === null || session.generation !== meta.writerGeneration) {
      throw new SqliteMetadataError("WRITER_LOCKED", "WRITER_NOT_ACTIVE");
    }
    if (generation !== meta.writerGeneration) {
      throw new SqliteMetadataError("FENCE_STALE", "GENERATION_MISMATCH");
    }
    return meta;
  }

  private appendEvent(input: AppendLedgerInput): LedgerEventRecord {
    if (!isPlainRecord(input)) {
      throw new SqliteMetadataError("INVALID_REQUEST", "INVALID_OBJECT");
    }
    const eventType = input.eventType;
    if (
      typeof eventType !== "string" ||
      !(LEDGER_EVENT_TYPES as readonly string[]).includes(eventType)
    ) {
      throw new SqliteMetadataError("INVALID_REQUEST", "INVALID_KIND");
    }
    const generation = validateGeneration(input.generation);
    if (
      eventType.startsWith("operation.") &&
      (input.operationId === undefined || input.operationId === null)
    ) {
      throw new SqliteMetadataError("INVALID_REQUEST", "OPERATION_REQUIRED");
    }
    const meta = this.assertActiveWriter(generation);

    if (
      LEDGER_EVENT_TYPES_BLOCKED_WHEN_FROZEN.has(eventType) &&
      isFrozenFor(this.db, input.scopeId ?? null)
    ) {
      throw new SqliteMetadataError("FROZEN", "FREEZE_ACTIVE");
    }

    let operationId: string | null = null;
    if (input.operationId !== undefined && input.operationId !== null) {
      operationId = validateOperationId(input.operationId);
      const exists = this.db
        .query("SELECT 1 AS x FROM operations WHERE operation_id = ?")
        .get(operationId) as { x: number } | null;
      if (exists === null) {
        throw new SqliteMetadataError("INVALID_REQUEST", "OPERATION_NOT_FOUND");
      }
    }
    let scopeId: string | null = null;
    if (input.scopeId !== undefined && input.scopeId !== null) {
      scopeId = validateIdentifier(input.scopeId, 100, { allowColon: true });
    }
    const requestHash =
      input.requestHash === undefined || input.requestHash === null
        ? null
        : validateHash(input.requestHash);
    const intentHash =
      input.intentHash === undefined || input.intentHash === null
        ? null
        : validateHash(input.intentHash);
    const tempProofDigest =
      input.tempProofDigest === undefined || input.tempProofDigest === null
        ? null
        : validateHash(input.tempProofDigest);
    let actorRef: string | null = null;
    if (input.actorRef !== undefined && input.actorRef !== null) {
      if (
        typeof input.actorRef !== "string" ||
        !/^[A-Za-z0-9._:@/-]{1,128}$/.test(input.actorRef)
      ) {
        throw new SqliteMetadataError("INVALID_REQUEST", "INVALID_IDENTIFIER");
      }
      actorRef = input.actorRef;
    }

    if (!isPlainRecord(input.payload)) {
      throw new SqliteMetadataError("INVALID_REQUEST", "INVALID_OBJECT");
    }
    const payloadCanonical = canonicalJson(input.payload);
    if (Buffer.byteLength(payloadCanonical, "utf8") > MAX_LEDGER_PAYLOAD_BYTES) {
      throw new SqliteMetadataError("PAYLOAD_TOO_LARGE", "PAYLOAD_TOO_LARGE");
    }
    const payload = JSON.parse(payloadCanonical) as Record<string, unknown>;

    const wallTime =
      input.wallTime === undefined || input.wallTime === null
        ? null
        : validateNonNegativeInteger(input.wallTime);
    const monoTime =
      input.monoTime === undefined || input.monoTime === null
        ? null
        : validateNonNegativeInteger(input.monoTime);
    let bootId: string | null = null;
    if (input.bootId !== undefined && input.bootId !== null) {
      bootId = validateBootId(input.bootId);
    }
    let clockStatus: "VALID" | "UNVERIFIED" | "ANOMALY" | null = null;
    if (input.clockStatus !== undefined && input.clockStatus !== null) {
      if (input.clockStatus !== "VALID" && input.clockStatus !== "UNVERIFIED" && input.clockStatus !== "ANOMALY") {
        throw new SqliteMetadataError("INVALID_REQUEST", "INVALID_STATE");
      }
      clockStatus = input.clockStatus;
    }

    const head = readLedgerHeadRow(this.db);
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

    const seq = meta.ledgerSeq + 1;
    if (!Number.isSafeInteger(seq)) {
      throw new SqliteMetadataError("INVALID_REQUEST", "LIMIT_EXCEEDED");
    }
    const prevHash = meta.ledgerHash;
    const txId =
      input.txId !== undefined
        ? validateHash(input.txId)
        : sha256Hex(
            LEDGER_TX_DOMAIN +
              canonicalJson({
                eventType,
                generation,
                seq,
                operationId,
                requestHash,
              }),
          );
    const scopeRoots = readScopeRoots(this.db);
    const material: LedgerRecordMaterial = {
      ledgerSchema: LEDGER_SCHEMA,
      seq,
      generation,
      txId,
      operationId,
      scopeId,
      eventType: eventType as LedgerEventType,
      parentSeq: meta.ledgerSeq,
      parentHash: prevHash,
      prevHash,
      requestHash,
      intentHash,
      tempProofDigest,
      actorRef,
      stateRootAfter: meta.stateRoot,
      scopeRoots,
      payload,
      wallTime,
      monoTime,
      bootId,
      clockStatus,
    };
    const recordHash = computeLedgerRecordHash(material);
    const scopeRootsJson = canonicalJson(scopeRoots);
    const payloadJson = payloadCanonical;
    const at = wallTime ?? Date.now();
    this.db
      .query(
        `INSERT INTO ledger_events(seq, ledger_schema, generation, tx_id, operation_id, scope_id, event_type, parent_seq, parent_hash, prev_hash, request_hash, intent_hash, temp_proof_digest, actor_ref, state_root_after, scope_roots_json, payload_json, wall_time, mono_time, boot_id, clock_status, record_hash)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        seq,
        LEDGER_SCHEMA,
        generation,
        txId,
        operationId,
        scopeId,
        eventType,
        meta.ledgerSeq,
        prevHash,
        prevHash,
        requestHash,
        intentHash,
        tempProofDigest,
        actorRef,
        meta.stateRoot,
        scopeRootsJson,
        payloadJson,
        wallTime,
        monoTime,
        bootId,
        clockStatus,
        recordHash,
      );
    const updated = this.db
      .query(
        "UPDATE meta SET ledger_seq = ?, ledger_hash = ?, updated_at = ? WHERE id = 1 AND ledger_seq = ? AND ledger_hash = ?",
      )
      .run(seq, recordHash, at, meta.ledgerSeq, meta.ledgerHash);
    if (updated.changes !== 1) {
      throw new SqliteMetadataError("LEDGER_CORRUPT", "LEDGER_HEAD_MISMATCH");
    }
    const fullRow = this.db
      .query("SELECT * FROM ledger_events WHERE seq = ?")
      .get(seq) as Parameters<typeof rowToLedgerEvent>[0];
    return rowToLedgerEvent(fullRow);
  }

  acquireWriterSession(input: unknown): WriterSessionRecord {
    this.assertActive();
    const rec = requirePlainRecord(input, ["writerId", "bootId", "pid", "at"]);
    const writerId = validateIdentifier(rec.writerId, 80, { forbidJobPrefix: true });
    const bootId = validateBootId(rec.bootId);
    let pid: number | null = null;
    if (rec.pid !== undefined && rec.pid !== null) {
      pid = validateNonNegativeInteger(rec.pid);
      if (pid > 2_147_483_647) {
        throw new SqliteMetadataError("INVALID_REQUEST", "INVALID_NUMBER");
      }
    }
    const at = rec.at === undefined ? Date.now() : validateNonNegativeInteger(rec.at);
    const meta = readMeta(this.db);
    if (meta.writerGeneration >= MAX_GENERATION) {
      throw new SqliteMetadataError("FENCE_STALE", "GENERATION_EXHAUSTED");
    }
    const next = meta.writerGeneration + 1;
    this.db
      .query(
        "UPDATE writer_sessions SET state = 'abandoned', released_at = NULL, release_code = 'SUPERSEDED' WHERE state = 'active'",
      )
      .run();
    const updated = this.db
      .query(
        "UPDATE meta SET writer_generation = ?, updated_at = ? WHERE id = 1 AND writer_generation = ?",
      )
      .run(next, at, meta.writerGeneration);
    if (updated.changes !== 1) {
      throw new SqliteMetadataError("FENCE_STALE", "GENERATION_MISMATCH");
    }
    this.db
      .query(
        "INSERT INTO writer_sessions(generation, writer_id, boot_id, pid, state, acquired_at, released_at, release_code) VALUES (?, ?, ?, ?, 'active', ?, NULL, NULL)",
      )
      .run(next, writerId, bootId, pid, at);
    this.appendEvent({
      eventType: "writer.acquired",
      generation: next,
      payload: { writerId },
      wallTime: at,
      bootId,
    });
    const session = readWriterSession(this.db, next);
    if (session === null) {
      throw new SqliteMetadataError("INTEGRITY_FAILURE", "WRITER_NOT_ACTIVE");
    }
    return session;
  }

  releaseWriterSession(input: unknown): WriterSessionRecord {
    this.assertActive();
    const rec = requirePlainRecord(input, ["generation", "releaseCode", "at"]);
    const generation = validateGeneration(rec.generation);
    const releaseCode =
      rec.releaseCode === undefined || rec.releaseCode === null
        ? null
        : validateDetailCode(rec.releaseCode);
    const at = rec.at === undefined ? Date.now() : validateNonNegativeInteger(rec.at);
    const meta = readMeta(this.db);
    if (generation !== meta.writerGeneration) {
      throw new SqliteMetadataError("FENCE_STALE", "GENERATION_MISMATCH");
    }
    const current = readActiveWriterSession(this.db);
    if (current === null || current.generation !== generation) {
      throw new SqliteMetadataError("WRITER_LOCKED", "WRITER_NOT_ACTIVE");
    }
    if (at < current.acquiredAt) {
      throw new SqliteMetadataError("INVALID_REQUEST", "INVALID_NUMBER");
    }
    this.appendEvent({
      eventType: "writer.released",
      generation,
      payload: { releaseCode },
      wallTime: at,
      bootId: current.bootId,
    });
    const upd = this.db
      .query(
        "UPDATE writer_sessions SET state = 'clean', released_at = ?, release_code = ? WHERE generation = ? AND state = 'active'",
      )
      .run(at, releaseCode, generation);
    if (upd.changes !== 1) {
      throw new SqliteMetadataError("WRITER_LOCKED", "WRITER_NOT_ACTIVE");
    }
    const session = readWriterSession(this.db, generation);
    if (session === null) {
      throw new SqliteMetadataError("WRITER_LOCKED", "WRITER_NOT_ACTIVE");
    }
    return session;
  }

  reserveOperation(input: unknown): { created: boolean; operation: OperationRecord } {
    this.assertActive();
    const rec = requirePlainRecord(input, [
      "operationId",
      "idempotencyKey",
      "requestHash",
      "opType",
      "scopeId",
      "logicalKey",
      "generation",
      "at",
    ]);
    const idempotencyKey = validateIdentifier(rec.idempotencyKey, 80, {
      forbidJobPrefix: true,
    });
    const scopeId = validateIdentifier(rec.scopeId, 100, { allowColon: true });
    const logicalKey = validateIdentifier(rec.logicalKey, 80);
    const requestHash = validateHash(rec.requestHash);
    if (
      typeof rec.opType !== "string" ||
      !(OPERATION_KINDS as readonly string[]).includes(rec.opType)
    ) {
      throw new SqliteMetadataError("INVALID_REQUEST", "INVALID_KIND");
    }
    const opType = rec.opType as OperationKind;
    const generation = validateGeneration(rec.generation);
    const at = rec.at === undefined ? Date.now() : validateNonNegativeInteger(rec.at);
    let providedOperationId: string | null = null;
    if (rec.operationId !== undefined && rec.operationId !== null) {
      providedOperationId = validateOperationId(rec.operationId);
    }
    const derived = deriveOperationId(idempotencyKey, scopeId);

    this.assertActiveWriter(generation);
    if (isFrozenFor(this.db, scopeId)) {
      throw new SqliteMetadataError("FROZEN", "FREEZE_ACTIVE");
    }

    const existing = readOperationByKey(this.db, idempotencyKey);
    if (existing !== null) {
      if (providedOperationId !== null && providedOperationId !== existing.operationId) {
        throw new SqliteMetadataError("CONFLICT", "IDEMPOTENCY_CONFLICT");
      }
      if (existing.operationId !== derived) {
        throw new SqliteMetadataError("CONFLICT", "IDEMPOTENCY_CONFLICT");
      }
      if (existing.requestHash !== requestHash) {
        throw new SqliteMetadataError("CONFLICT", "PAYLOAD_COLLISION");
      }
      if (
        existing.opType !== opType ||
        existing.scopeId !== scopeId ||
        existing.logicalKey !== logicalKey
      ) {
        throw new SqliteMetadataError("CONFLICT", "IDEMPOTENCY_CONFLICT");
      }
      return Object.freeze({ created: false, operation: existing });
    }
    if (providedOperationId !== null && providedOperationId !== derived) {
      throw new SqliteMetadataError("INVALID_REQUEST", "OPERATION_ID_MISMATCH");
    }
    if (readOperation(this.db, derived) !== null) {
      throw new SqliteMetadataError("CONFLICT", "OPERATION_ID_CONFLICT");
    }

    this.db
      .query(
        `INSERT INTO operations(operation_id, idempotency_key, request_hash, op_type, scope_id, logical_key, generation, status, result_code, created_at, updated_at, terminal_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'PREPARED', NULL, ?, ?, NULL)`,
      )
      .run(derived, idempotencyKey, requestHash, opType, scopeId, logicalKey, generation, at, at);
    this.db
      .query(
        `INSERT INTO journal(operation_id, state, generation, intent_hash, temp_name, detail_code, created_at, updated_at, terminal_at)
         VALUES (?, 'PREPARED', ?, NULL, NULL, NULL, ?, ?, NULL)`,
      )
      .run(derived, generation, at, at);
    this.appendEvent({
      eventType: "operation.prepared",
      generation,
      operationId: derived,
      scopeId,
      requestHash,
      payload: { opType },
      wallTime: at,
    });
    const operation = readOperation(this.db, derived);
    if (operation === null) {
      throw new SqliteMetadataError("INTEGRITY_FAILURE", "OPERATION_NOT_FOUND");
    }
    return Object.freeze({ created: true, operation });
  }

  appendLedgerEvent(input: unknown): LedgerEventRecord {
    this.assertActive();
    const rec = requirePlainRecord(input, [
      "eventType",
      "generation",
      "operationId",
      "scopeId",
      "requestHash",
      "intentHash",
      "tempProofDigest",
      "actorRef",
      "payload",
      "wallTime",
      "monoTime",
      "bootId",
      "clockStatus",
      "txId",
    ]);
    if (typeof rec.eventType === "string" && PUBLIC_APPEND_DISALLOWED.has(rec.eventType)) {
      throw new SqliteMetadataError("INVALID_REQUEST", "INVALID_KIND");
    }
    return this.appendEvent(rec as unknown as AppendLedgerInput);
  }

  transitionJournal(input: unknown): JournalTransitionResult {
    this.assertActive();
    const rec = requirePlainRecord(input, ["operationId", "toState", "detailCode", "at"]);
    const operationId = validateOperationId(rec.operationId);
    if (
      typeof rec.toState !== "string" ||
      !(JOURNAL_STATES as readonly string[]).includes(rec.toState)
    ) {
      throw new SqliteMetadataError("INVALID_REQUEST", "INVALID_STATE");
    }
    const toState = rec.toState as JournalState;
    const detailCode =
      rec.detailCode === undefined || rec.detailCode === null
        ? null
        : validateDetailCode(rec.detailCode);
    const at = rec.at === undefined ? Date.now() : validateNonNegativeInteger(rec.at);

    const op = readOperation(this.db, operationId);
    if (op === null) {
      throw new SqliteMetadataError("INVALID_REQUEST", "OPERATION_NOT_FOUND");
    }
    const journal = readJournalEntry(this.db, operationId);
    if (journal === null) {
      throw new SqliteMetadataError("INVALID_REQUEST", "JOURNAL_NOT_FOUND");
    }
    if (op.status !== journal.state || op.generation !== journal.generation) {
      throw new SqliteMetadataError("INTEGRITY_FAILURE", "OPERATION_JOURNAL_MISMATCH");
    }
    const allowed = JOURNAL_TRANSITIONS[journal.state];
    if (allowed.length === 0) {
      throw new SqliteMetadataError("CONFLICT", "JOURNAL_TERMINAL");
    }
    if (!allowed.includes(toState)) {
      throw new SqliteMetadataError("CONFLICT", "JOURNAL_TRANSITION_INVALID");
    }
    this.assertActiveWriter(journal.generation);
    const containment = toState === "UNKNOWN" || toState === "CONFLICT";
    if (!containment && isFrozenFor(this.db, op.scopeId)) {
      throw new SqliteMetadataError("FROZEN", "FREEZE_ACTIVE");
    }
    const terminal = toState === "COMMITTED" || toState === "ABORTED";
    const resultCode =
      toState === "COMMITTED"
        ? op.resultCode
        : toState === "COMMITTING"
          ? op.resultCode
          : (detailCode ?? toState);
    const jUpd = this.db
      .query(
        "UPDATE journal SET state = ?, updated_at = ?, terminal_at = ?, detail_code = COALESCE(?, detail_code) WHERE operation_id = ? AND state = ?",
      )
      .run(toState, at, terminal ? at : null, detailCode, operationId, journal.state);
    if (jUpd.changes !== 1) {
      throw new SqliteMetadataError("CONFLICT", "JOURNAL_TRANSITION_INVALID");
    }
    const oUpd = this.db
      .query(
        "UPDATE operations SET status = ?, result_code = ?, updated_at = ?, terminal_at = ? WHERE operation_id = ? AND status = ?",
      )
      .run(toState, resultCode, at, terminal ? at : null, operationId, op.status);
    if (oUpd.changes !== 1) {
      throw new SqliteMetadataError("INTEGRITY_FAILURE", "OPERATION_JOURNAL_MISMATCH");
    }
    const event = this.appendEvent({
      eventType: JOURNAL_EVENT_FOR_STATE[toState],
      generation: journal.generation,
      operationId,
      scopeId: op.scopeId,
      requestHash: op.requestHash,
      payload: { state: toState, detailCode: detailCode ?? null },
      wallTime: at,
    });
    const operation = readOperation(this.db, operationId);
    const updatedJournal = readJournalEntry(this.db, operationId);
    if (operation === null || updatedJournal === null) {
      throw new SqliteMetadataError("INTEGRITY_FAILURE", "OPERATION_JOURNAL_MISMATCH");
    }
    return Object.freeze({ operation, journal: updatedJournal, event });
  }

  applyStateProjectionChange(input: unknown): StateProjectionResult {
    this.assertActive();
    const rec = requirePlainRecord(input, [
      "scopeId",
      "itemKey",
      "present",
      "value",
      "blobSha256",
      "blobSize",
      "generation",
      "at",
    ]);
    const scopeId = validateIdentifier(rec.scopeId, 100, { allowColon: true });
    const itemKey = validateIdentifier(rec.itemKey, 80);
    if (typeof rec.present !== "boolean") {
      throw new SqliteMetadataError("INVALID_REQUEST", "INVALID_STATE");
    }
    const present = rec.present;
    const generation = validateGeneration(rec.generation);
    const at = rec.at === undefined ? Date.now() : validateNonNegativeInteger(rec.at);

    const hasSha = rec.blobSha256 !== undefined && rec.blobSha256 !== null;
    const hasSize = rec.blobSize !== undefined && rec.blobSize !== null;
    if (hasSha !== hasSize) {
      throw new SqliteMetadataError("INVALID_REQUEST", "INVALID_OBJECT");
    }
    let blobSha256: string | null = null;
    let blobSize: number | null = null;
    if (hasSha) {
      blobSha256 = validateHash(rec.blobSha256);
      blobSize = validateNonNegativeInteger(rec.blobSize);
    }
    let valueCanonical: string | null = null;
    if (!present) {
      if (rec.value !== undefined || hasSha) {
        throw new SqliteMetadataError("INVALID_REQUEST", "INVALID_OBJECT");
      }
    } else {
      if (rec.value === undefined) {
        throw new SqliteMetadataError("INVALID_REQUEST", "INVALID_OBJECT");
      }
      valueCanonical = canonicalJson(rec.value);
      if (Buffer.byteLength(valueCanonical, "utf8") > MAX_STATE_VALUE_BYTES) {
        throw new SqliteMetadataError("PAYLOAD_TOO_LARGE", "PAYLOAD_TOO_LARGE");
      }
    }

    const meta = this.assertActiveWriter(generation);
    if (isFrozenFor(this.db, scopeId)) {
      throw new SqliteMetadataError("FROZEN", "FREEZE_ACTIVE");
    }
    const existing = readStateItem(this.db, scopeId, itemKey);
    const version = existing === null ? 1 : existing.version + 1;
    if (!Number.isSafeInteger(version)) {
      throw new SqliteMetadataError("INVALID_REQUEST", "LIMIT_EXCEEDED");
    }
    const stateSeq = meta.stateSeq + 1;
    if (!Number.isSafeInteger(stateSeq)) {
      throw new SqliteMetadataError("INVALID_REQUEST", "LIMIT_EXCEEDED");
    }
    this.db
      .query(
        `INSERT INTO state_items(scope_id, item_key, value_json, blob_sha256, blob_size, present, version, updated_seq)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(scope_id, item_key) DO UPDATE SET
           value_json = excluded.value_json,
           blob_sha256 = excluded.blob_sha256,
           blob_size = excluded.blob_size,
           present = excluded.present,
           version = excluded.version,
           updated_seq = excluded.updated_seq`,
      )
      .run(scopeId, itemKey, valueCanonical, blobSha256, blobSize, present ? 1 : 0, version, stateSeq);
    const scopeRows = listStateItems(this.db, scopeId);
    const scopeRoot = computeScopeRoot(scopeRows);
    this.db
      .query(
        `INSERT INTO state_meta(scope_id, state_seq, state_root, generation, updated_seq)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(scope_id) DO UPDATE SET
           state_seq = excluded.state_seq,
           state_root = excluded.state_root,
           generation = excluded.generation,
           updated_seq = excluded.updated_seq`,
      )
      .run(scopeId, stateSeq, scopeRoot, generation, stateSeq);
    const scopeRoots = listStateMeta(this.db)
      .map((m) => Object.freeze({ scopeId: m.scopeId, root: m.stateRoot }))
      .sort((a, b) => (a.scopeId < b.scopeId ? -1 : a.scopeId > b.scopeId ? 1 : 0));
    const stateRoot = computeStateRoot(scopeRoots);
    const mUpd = this.db
      .query(
        "UPDATE meta SET state_seq = ?, state_root = ?, updated_at = ? WHERE id = 1 AND state_seq = ? AND state_root = ?",
      )
      .run(stateSeq, stateRoot, at, meta.stateSeq, meta.stateRoot);
    if (mUpd.changes !== 1) {
      throw new SqliteMetadataError("INTEGRITY_FAILURE", "STATE_ROOT_MISMATCH");
    }
    const item = readStateItem(this.db, scopeId, itemKey);
    if (item === null) {
      throw new SqliteMetadataError("INTEGRITY_FAILURE", "STATE_META_MISMATCH");
    }
    return Object.freeze({
      item,
      scopeRoot,
      stateRoot,
      stateSeq,
      scopeRoots: Object.freeze(scopeRoots),
    });
  }

  activateIncident(input: unknown): { incident: IncidentRecord; event: LedgerEventRecord } {
    this.assertActive();
    const rec = requirePlainRecord(input, [
      "incidentId",
      "scopeId",
      "kind",
      "reasonCode",
      "evidenceRef",
      "eventType",
      "generation",
      "at",
    ]);
    const incidentId =
      rec.incidentId === undefined || rec.incidentId === null
        ? newIncidentId()
        : validateIncidentId(rec.incidentId);
    if (
      typeof rec.kind !== "string" ||
      !(INCIDENT_KINDS as readonly string[]).includes(rec.kind)
    ) {
      throw new SqliteMetadataError("INVALID_REQUEST", "INCIDENT_INVALID");
    }
    const kind = rec.kind as IncidentKind;
    const reasonCode = validateDetailCode(rec.reasonCode);
    let scopeId: string | null = null;
    if (rec.scopeId !== undefined && rec.scopeId !== null) {
      scopeId = validateIdentifier(rec.scopeId, 100, { allowColon: true });
    }
    let evidenceRef: string | null = null;
    if (rec.evidenceRef !== undefined && rec.evidenceRef !== null) {
      if (
        typeof rec.evidenceRef !== "string" ||
        !/^[A-Za-z0-9._:@/-]{1,128}$/.test(rec.evidenceRef)
      ) {
        throw new SqliteMetadataError("INVALID_REQUEST", "INVALID_IDENTIFIER");
      }
      evidenceRef = rec.evidenceRef;
    }
    const eventType =
      rec.eventType === undefined || rec.eventType === null
        ? kind === "CONFLICT"
          ? "conflict.detected"
          : "freeze.activated"
        : rec.eventType;
    if (eventType !== "freeze.activated" && eventType !== "conflict.detected") {
      throw new SqliteMetadataError("INVALID_REQUEST", "INVALID_KIND");
    }
    const generation = validateGeneration(rec.generation);
    const at = rec.at === undefined ? Date.now() : validateNonNegativeInteger(rec.at);
    this.assertActiveWriter(generation);
    const event = this.appendEvent({
      eventType,
      generation,
      scopeId,
      payload: { incidentId, kind, reasonCode, scopeId },
      wallTime: at,
    });
    this.db
      .query(
        "INSERT INTO incidents(incident_id, scope_id, kind, active, reason_code, evidence_ref, created_seq, created_at) VALUES (?, ?, ?, 1, ?, ?, ?, ?)",
      )
      .run(incidentId, scopeId, kind, reasonCode, evidenceRef, event.seq, at);
    const mUpd = this.db
      .query("UPDATE meta SET freeze_all = 1, updated_at = ? WHERE id = 1")
      .run(at);
    if (mUpd.changes !== 1) {
      throw new SqliteMetadataError("INTEGRITY_FAILURE", "META_INVALID");
    }
    const incident = readIncident(this.db, incidentId);
    if (incident === null) {
      throw new SqliteMetadataError("INTEGRITY_FAILURE", "INCIDENT_INVALID");
    }
    return Object.freeze({ incident, event });
  }

  updateClockState(input: unknown): ClockUpdateResult {
    this.assertActive();
    const rec = requirePlainRecord(input, [
      "wallTime",
      "monoTime",
      "bootId",
      "sourceStatus",
      "at",
    ]);
    const wallTime = validateNonNegativeInteger(rec.wallTime);
    const monoTime = validateNonNegativeInteger(rec.monoTime);
    const bootId = validateBootId(rec.bootId);
    const sourceStatus =
      rec.sourceStatus === undefined || rec.sourceStatus === null
        ? "UNVERIFIED"
        : rec.sourceStatus;
    if (
      typeof sourceStatus !== "string" ||
      !(CLOCK_STATUSES as readonly string[]).includes(sourceStatus)
    ) {
      throw new SqliteMetadataError("INVALID_REQUEST", "INVALID_STATE");
    }
    const at = rec.at === undefined ? Date.now() : validateNonNegativeInteger(rec.at);
    const persisted = readClockRow(this.db);
    if (persisted === null) {
      throw new SqliteMetadataError("CORRUPT", "CLOCK_STATE_MISSING");
    }
    const newFlags: string[] = [];
    if (wallTime < persisted.wallHighWater) newFlags.push("CLOCK_ROLLBACK");
    const newWall = Math.max(persisted.wallHighWater, wallTime);
    let newMono: number;
    if (bootId === persisted.bootId) {
      if (monoTime < persisted.monoHighWater) newFlags.push("CLOCK_MONOTONIC_ROLLBACK");
      newMono = Math.max(persisted.monoHighWater, monoTime);
    } else {
      newMono = monoTime;
    }
    if (sourceStatus === "ANOMALY") newFlags.push("CLOCK_ANOMALY");
    const uniqueNewFlags = [...new Set(newFlags)].sort();
    let rank = Math.max(CLOCK_STATUS_RANK[persisted.status], CLOCK_STATUS_RANK[sourceStatus as ClockStatus]);
    if (uniqueNewFlags.length > 0) rank = Math.max(rank, CLOCK_STATUS_RANK.ANOMALY);
    const status = (Object.keys(CLOCK_STATUS_RANK) as ClockStatus[]).find(
      (k) => CLOCK_STATUS_RANK[k] === rank,
    ) as ClockStatus;
    const mergedFlags = [
      ...new Set([
        ...persisted.anomalyFlags.split(",").filter((s) => s.length > 0),
        ...uniqueNewFlags,
      ]),
    ].sort();
    const anomalyFlags = mergedFlags.join(",");
    if (anomalyFlags.length > 256) {
      throw new SqliteMetadataError("INVALID_REQUEST", "LIMIT_EXCEEDED");
    }
    const sequence = persisted.sequence + 1;
    if (!Number.isSafeInteger(sequence)) {
      throw new SqliteMetadataError("INVALID_REQUEST", "LIMIT_EXCEEDED");
    }
    const upd = this.db
      .query(
        "UPDATE clock_state SET wall_high_water = ?, mono_high_water = ?, boot_id = ?, sequence = ?, status = ?, anomaly_flags = ?, updated_at = ? WHERE id = 1 AND sequence = ?",
      )
      .run(newWall, newMono, bootId, sequence, status, anomalyFlags, at, persisted.sequence);
    if (upd.changes !== 1) {
      throw new SqliteMetadataError("INTEGRITY_FAILURE", "CLOCK_STATE_INVALID");
    }
    const clock = readClockRow(this.db);
    if (clock === null) {
      throw new SqliteMetadataError("CORRUPT", "CLOCK_STATE_MISSING");
    }
    return Object.freeze({ clock, anomalyFlags: Object.freeze(uniqueNewFlags) });
  }

  recordCheckpoint(input: unknown): { checkpoint: CheckpointRecord; event: LedgerEventRecord } {
    this.assertActive();
    const rec = requirePlainRecord(input, ["generation", "createdWall", "at"]);
    const generation = validateGeneration(rec.generation);
    const createdWall =
      rec.createdWall === undefined || rec.createdWall === null
        ? null
        : validateNonNegativeInteger(rec.createdWall);
    const at = rec.at === undefined ? Date.now() : validateNonNegativeInteger(rec.at);
    this.assertActiveWriter(generation);
    if (isFrozenFor(this.db)) {
      throw new SqliteMetadataError("FROZEN", "FREEZE_ACTIVE");
    }
    const event = this.appendEvent({
      eventType: "checkpoint.created",
      generation,
      payload: {},
      wallTime: at,
    });
    const meta = readMeta(this.db);
    this.db
      .query(
        "INSERT INTO checkpoints(seq, record_hash, state_root, state_seq, generation, created_wall) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(event.seq, event.recordHash, event.stateRootAfter, meta.stateSeq, generation, createdWall);
    const checkpoint = readCheckpoint(this.db, event.seq);
    if (checkpoint === null) {
      throw new SqliteMetadataError("INTEGRITY_FAILURE", "CHECKPOINT_MISMATCH");
    }
    return Object.freeze({ checkpoint, event });
  }
}
