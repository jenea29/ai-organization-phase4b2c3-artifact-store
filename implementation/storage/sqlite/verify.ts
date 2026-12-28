import type { Database } from "bun:sqlite";
import type { StorageErrorCode } from "../types";
import {
  CLOCK_STATUSES,
  GENESIS_HASH,
  HASH_RE,
  INCIDENT_ID_RE,
  INCIDENT_KINDS,
  JOURNAL_STATES,
  JOURNAL_TRANSITIONS,
  type JournalState,
  LEDGER_EVENT_TYPES,
  LEDGER_SCHEMA,
  MAX_LEDGER_PAYLOAD_BYTES,
  MAX_SCOPE_ROOTS_JSON_BYTES,
  SCHEMA_VERSION,
  STORE_ID_RE,
  type LedgerEventType,
} from "./constants";
import {
  canonicalJson,
  isPlainRecord,
  parseCanonicalJson,
} from "./canonical";
import { SqliteMetadataError, type MetadataFailureReason } from "./errors";
import {
  computeLedgerRecordHash,
  materialFromRow,
  type ScopeRoot,
} from "./ledger";
import {
  assertSchemaCompatible,
  computeSchemaFingerprint,
  readMeta as readMetaRow,
  type MetaRecord,
} from "./schema";
import { computeStateRoot, verifyProjection } from "./state";

export interface VerificationIssue {
  readonly check: string;
  readonly code: StorageErrorCode;
  readonly reason: MetadataFailureReason;
}

export interface VerificationReport {
  readonly ok: boolean;
  readonly issues: readonly VerificationIssue[];
  readonly checks: readonly string[];
}

class Collector {
  readonly issues: VerificationIssue[] = [];
  readonly checks: string[] = [];
  addCheck(name: string): void {
    this.checks.push(name);
  }
  issue(check: string, code: StorageErrorCode, reason: MetadataFailureReason): void {
    this.issues.push(Object.freeze({ check, code, reason }));
  }
}

function checkMeta(c: Collector, meta: MetaRecord): void {
  c.addCheck("meta");
  if (!STORE_ID_RE.test(meta.storeId)) c.issue("meta", "CORRUPT", "META_INVALID");
  if (!HASH_RE.test(meta.schemaFingerprint)) c.issue("meta", "CORRUPT", "META_INVALID");
  if (!HASH_RE.test(meta.ledgerHash)) c.issue("meta", "CORRUPT", "META_INVALID");
  if (!HASH_RE.test(meta.stateRoot)) c.issue("meta", "CORRUPT", "META_INVALID");
  if (meta.schemaVersion !== SCHEMA_VERSION) {
    c.issue("meta", "SCHEMA_UNSUPPORTED", "SCHEMA_VERSION_UNSUPPORTED");
  }
  if (
    !Number.isSafeInteger(meta.writerGeneration) ||
    meta.writerGeneration < 0 ||
    !Number.isSafeInteger(meta.ledgerSeq) ||
    meta.ledgerSeq < 0 ||
    !Number.isSafeInteger(meta.stateSeq) ||
    meta.stateSeq < 0
  ) {
    c.issue("meta", "CORRUPT", "META_INVALID");
  }
}

interface LedgerRow {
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
}

interface LatestOperationEvent {
  seq: number;
  eventType: LedgerEventType;
  expectedStatus: string;
  requestHash: string | null;
  scopeId: string | null;
}

const EVENT_STATUS_MAP: Readonly<Record<string, string>> = Object.freeze({
  "operation.prepared": "PREPARED",
  "operation.committing": "COMMITTING",
  "operation.committed": "COMMITTED",
  "operation.aborted": "ABORTED",
  "operation.unknown": "UNKNOWN",
  "operation.conflict": "CONFLICT",
});

function validateScopeRoots(value: unknown): ScopeRoot[] | null {
  if (!Array.isArray(value)) return null;
  const out: ScopeRoot[] = [];
  let prev: string | null = null;
  for (const entry of value) {
    if (!isPlainRecord(entry)) return null;
    const keys = Object.keys(entry);
    if (keys.length !== 2 || !("scopeId" in entry) || !("root" in entry)) return null;
    const scopeId = entry.scopeId;
    const root = entry.root;
    if (typeof scopeId !== "string" || scopeId.length < 1 || scopeId.length > 100) return null;
    if (typeof root !== "string" || !HASH_RE.test(root)) return null;
    if (prev !== null && !(prev < scopeId)) return null;
    prev = scopeId;
    out.push(Object.freeze({ scopeId, root }));
  }
  return out;
}

function checkLedgerChain(c: Collector, db: Database, meta: MetaRecord): void {
  c.addCheck("ledger.chain");
  c.addCheck("ledger.head");
  let rows: LedgerRow[];
  try {
    rows = db.query("SELECT * FROM ledger_events ORDER BY seq ASC").all() as LedgerRow[];
  } catch {
    c.issue("ledger.chain", "CORRUPT", "LEDGER_HEAD_MISMATCH");
    return;
  }
  let prevHash = GENESIS_HASH;
  let prevSeq = 0;
  let prevGeneration = 0;

  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]!;
    const expectedSeq = i + 1;
    if (row.seq !== expectedSeq || row.seq !== prevSeq + 1) {
      c.issue("ledger.chain", "LEDGER_CORRUPT", "LEDGER_SEQ_GAP");
    }
    if (row.ledger_schema !== LEDGER_SCHEMA) {
      c.issue("ledger.chain", "LEDGER_CORRUPT", "LEDGER_SCHEMA_INVALID");
    }
    if (
      row.parent_seq !== prevSeq ||
      row.parent_hash !== prevHash ||
      row.prev_hash !== prevHash
    ) {
      c.issue("ledger.chain", "LEDGER_CORRUPT", "LEDGER_PARENT_MISMATCH");
    }
    if (
      !Number.isSafeInteger(row.generation) ||
      row.generation < 1 ||
      row.generation < prevGeneration ||
      row.generation > meta.writerGeneration
    ) {
      c.issue("ledger.chain", "LEDGER_CORRUPT", "LEDGER_EVENT_INVALID");
    }
    if (typeof row.tx_id !== "string" || !HASH_RE.test(row.tx_id)) {
      c.issue("ledger.chain", "LEDGER_CORRUPT", "LEDGER_EVENT_INVALID");
    }
    if (!(LEDGER_EVENT_TYPES as readonly string[]).includes(row.event_type)) {
      c.issue("ledger.chain", "LEDGER_CORRUPT", "LEDGER_EVENT_INVALID");
    }
    if (typeof row.record_hash !== "string" || !HASH_RE.test(row.record_hash)) {
      c.issue("ledger.chain", "LEDGER_CORRUPT", "LEDGER_EVENT_INVALID");
    }

    let payload: Record<string, unknown> | null = null;
    try {
      const parsed = parseCanonicalJson(row.payload_json, MAX_LEDGER_PAYLOAD_BYTES);
      if (!isPlainRecord(parsed)) throw new Error("payload not object");
      payload = parsed;
    } catch {
      c.issue("ledger.chain", "LEDGER_CORRUPT", "LEDGER_EVENT_INVALID");
    }
    let scopeRoots: ScopeRoot[] | null = null;
    try {
      const parsed = parseCanonicalJson(row.scope_roots_json, MAX_SCOPE_ROOTS_JSON_BYTES);
      scopeRoots = validateScopeRoots(parsed);
      if (scopeRoots === null) throw new Error("invalid scope roots");
    } catch {
      c.issue("ledger.chain", "LEDGER_CORRUPT", "LEDGER_EVENT_INVALID");
    }

    if (payload !== null && scopeRoots !== null) {
      try {
        const material = materialFromRow(row);
        const expectedHash = computeLedgerRecordHash(material);
        if (expectedHash !== row.record_hash) {
          c.issue("ledger.chain", "LEDGER_CORRUPT", "LEDGER_HASH_MISMATCH");
        }
        if (computeStateRoot(material.scopeRoots) !== row.state_root_after) {
          c.issue("ledger.chain", "LEDGER_CORRUPT", "LEDGER_STATE_ROOT_MISMATCH");
        }
      } catch {
        c.issue("ledger.chain", "LEDGER_CORRUPT", "LEDGER_EVENT_INVALID");
      }
    }

    prevHash = row.record_hash;
    prevSeq = row.seq;
    prevGeneration = row.generation;
  }

  const last = rows.length > 0 ? rows[rows.length - 1]! : null;
  if (
    meta.ledgerSeq !== rows.length ||
    (last === null
      ? meta.ledgerHash !== GENESIS_HASH
      : meta.ledgerHash !== last.record_hash)
  ) {
    c.issue("ledger.head", "LEDGER_CORRUPT", "LEDGER_HEAD_MISMATCH");
  }
}

function checkOperationLinkage(c: Collector, db: Database): void {
  c.addCheck("ledger.operation_linkage");
  c.addCheck("journal.consistency");

  const latestByOp = new Map<string, LatestOperationEvent>();
  const lastStatus = new Map<string, JournalState>();
  try {
    const rows = db
      .query(
        "SELECT seq, operation_id, event_type, request_hash, scope_id FROM ledger_events WHERE event_type LIKE 'operation.%' ORDER BY seq ASC",
      )
      .all() as {
      seq: number;
      operation_id: string | null;
      event_type: string;
      request_hash: string | null;
      scope_id: string | null;
    }[];
    for (const r of rows) {
      const status = EVENT_STATUS_MAP[r.event_type];
      if (status === undefined) continue;
      if (r.operation_id === null) {
        c.issue("ledger.operation_linkage", "LEDGER_CORRUPT", "OPERATION_REQUIRED");
        continue;
      }
      const prev = lastStatus.get(r.operation_id);
      if (prev === undefined) {
        if (status !== "PREPARED") {
          c.issue("ledger.operation_linkage", "LEDGER_CORRUPT", "OPERATION_JOURNAL_MISMATCH");
        }
      } else {
        const allowed = JOURNAL_TRANSITIONS[prev] ?? [];
        if (status === prev || !(allowed as readonly string[]).includes(status)) {
          c.issue("ledger.operation_linkage", "LEDGER_CORRUPT", "OPERATION_JOURNAL_MISMATCH");
        }
      }
      lastStatus.set(r.operation_id, status as JournalState);
      latestByOp.set(r.operation_id, {
        seq: r.seq,
        eventType: r.event_type as LedgerEventType,
        expectedStatus: status,
        requestHash: r.request_hash,
        scopeId: r.scope_id,
      });
    }
  } catch {
    c.issue("ledger.operation_linkage", "CORRUPT", "LEDGER_EVENT_INVALID");
    return;
  }

  let operations: {
    operation_id: string;
    request_hash: string;
    scope_id: string;
    generation: number;
    status: string;
  }[];
  let journals: {
    operation_id: string;
    state: string;
    generation: number;
  }[];
  try {
    operations = db
      .query(
        "SELECT operation_id, request_hash, scope_id, generation, status FROM operations ORDER BY operation_id",
      )
      .all() as typeof operations;
    journals = db
      .query("SELECT operation_id, state, generation FROM journal ORDER BY operation_id")
      .all() as typeof journals;
  } catch {
    c.issue("journal.consistency", "CORRUPT", "OPERATION_JOURNAL_MISMATCH");
    return;
  }
  const journalByOp = new Map(journals.map((j) => [j.operation_id, j]));
  const opByOp = new Map(operations.map((o) => [o.operation_id, o]));

  for (const op of operations) {
    if (!(JOURNAL_STATES as readonly string[]).includes(op.status)) {
      c.issue("journal.consistency", "INTEGRITY_FAILURE", "OPERATION_JOURNAL_MISMATCH");
    }
    const journal = journalByOp.get(op.operation_id);
    if (
      journal === undefined ||
      journal.state !== op.status ||
      journal.generation !== op.generation
    ) {
      c.issue("journal.consistency", "INTEGRITY_FAILURE", "OPERATION_JOURNAL_MISMATCH");
    }
    const latest = latestByOp.get(op.operation_id);
    if (
      latest === undefined ||
      latest.expectedStatus !== op.status ||
      latest.requestHash !== op.request_hash ||
      latest.scopeId !== op.scope_id
    ) {
      c.issue("ledger.operation_linkage", "LEDGER_CORRUPT", "OPERATION_JOURNAL_MISMATCH");
    }
  }
  for (const j of journals) {
    if (!opByOp.has(j.operation_id)) {
      c.issue("journal.consistency", "INTEGRITY_FAILURE", "OPERATION_JOURNAL_MISMATCH");
    }
  }
}

function checkStateProjection(c: Collector, db: Database, meta: MetaRecord): void {
  c.addCheck("state.projection");
  c.addCheck("ledger.state_root");
  let projection: ReturnType<typeof verifyProjection>;
  try {
    projection = verifyProjection(db);
  } catch {
    c.issue("state.projection", "CORRUPT", "STATE_META_MISMATCH");
    return;
  }
  for (const issue of projection.issues) {
    const code: StorageErrorCode =
      issue.reason === "STATE_ROOT_MISMATCH" ? "STATE_ROOT_MISMATCH" : "INTEGRITY_FAILURE";
    c.issue("state.projection", code, issue.reason as MetadataFailureReason);
  }
  if (projection.stateRoot !== meta.stateRoot) {
    c.issue("state.projection", "STATE_ROOT_MISMATCH", "STATE_ROOT_MISMATCH");
  }
  if (projection.stateSeq !== meta.stateSeq) {
    c.issue("state.projection", "INTEGRITY_FAILURE", "STATE_META_MISMATCH");
  }
  let lastRow: {
    state_root_after: string;
    scope_roots_json: string;
  } | null = null;
  try {
    lastRow = db
      .query("SELECT state_root_after, scope_roots_json FROM ledger_events ORDER BY seq DESC LIMIT 1")
      .get() as { state_root_after: string; scope_roots_json: string } | null;
  } catch {
    c.issue("ledger.state_root", "CORRUPT", "LEDGER_STATE_ROOT_MISMATCH");
    return;
  }
  if (lastRow === null) {
    if (meta.stateRoot !== projection.stateRoot || projection.scopeRoots.length !== 0) {
      c.issue("ledger.state_root", "LEDGER_CORRUPT", "LEDGER_STATE_ROOT_MISMATCH");
    }
    return;
  }
  if (lastRow.state_root_after !== meta.stateRoot) {
    c.issue("ledger.state_root", "LEDGER_CORRUPT", "LEDGER_STATE_ROOT_MISMATCH");
  }
  try {
    const parsed = JSON.parse(lastRow.scope_roots_json) as ScopeRoot[];
    if (canonicalJson(parsed) !== canonicalJson(projection.scopeRoots)) {
      c.issue("ledger.state_root", "LEDGER_CORRUPT", "LEDGER_STATE_ROOT_MISMATCH");
    }
  } catch {
    c.issue("ledger.state_root", "LEDGER_CORRUPT", "LEDGER_STATE_ROOT_MISMATCH");
  }
}

function checkFreeze(c: Collector, db: Database, meta: MetaRecord): void {
  c.addCheck("freeze.consistency");
  let incidents: {
    incident_id: string;
    scope_id: string | null;
    kind: string;
    active: number;
    reason_code: string;
    created_seq: number;
  }[];
  try {
    incidents = db
      .query(
        "SELECT incident_id, scope_id, kind, active, reason_code, created_seq FROM incidents ORDER BY created_seq",
      )
      .all() as typeof incidents;
  } catch {
    c.issue("freeze.consistency", "CORRUPT", "INCIDENT_INVALID");
    return;
  }
  const activeCount = incidents.filter((i) => i.active === 1).length;
  if (meta.freezeAll !== (activeCount > 0)) {
    c.issue("freeze.consistency", "INTEGRITY_FAILURE", "FREEZE_INCONSISTENT");
  }
  const incidentBySeq = new Map(incidents.map((i) => [i.created_seq, i]));
  for (const inc of incidents) {
    if (
      !INCIDENT_ID_RE.test(inc.incident_id) ||
      !(INCIDENT_KINDS as readonly string[]).includes(inc.kind) ||
      (inc.active !== 0 && inc.active !== 1) ||
      inc.reason_code.length < 1 ||
      inc.reason_code.length > 64 ||
      !/^[A-Z0-9_]+$/.test(inc.reason_code)
    ) {
      c.issue("freeze.consistency", "INTEGRITY_FAILURE", "INCIDENT_INVALID");
      continue;
    }
    try {
      const ev = db
        .query("SELECT event_type FROM ledger_events WHERE seq = ?")
        .get(inc.created_seq) as { event_type: string } | null;
      if (
        ev === null ||
        (ev.event_type !== "freeze.activated" && ev.event_type !== "conflict.detected")
      ) {
        c.issue("freeze.consistency", "INTEGRITY_FAILURE", "INCIDENT_INVALID");
      }
    } catch {
      c.issue("freeze.consistency", "CORRUPT", "INCIDENT_INVALID");
    }
  }
  // Reverse linkage: every freeze/conflict event must have a matching incident.
  let events: { seq: number; event_type: string; payload_json: string }[];
  try {
    events = db
      .query(
        "SELECT seq, event_type, payload_json FROM ledger_events WHERE event_type IN ('freeze.activated','conflict.detected') ORDER BY seq ASC",
      )
      .all() as typeof events;
  } catch {
    c.issue("freeze.consistency", "CORRUPT", "INCIDENT_INVALID");
    return;
  }
  for (const ev of events) {
    const inc = incidentBySeq.get(ev.seq);
    let payload: Record<string, unknown> | null = null;
    try {
      const parsed = JSON.parse(ev.payload_json) as unknown;
      if (isPlainRecord(parsed)) payload = parsed;
    } catch {
      payload = null;
    }
    if (
      inc === undefined ||
      payload === null ||
      payload.incidentId !== inc.incident_id ||
      payload.kind !== inc.kind ||
      payload.reasonCode !== inc.reason_code ||
      (payload.scopeId ?? null) !== inc.scope_id
    ) {
      c.issue("freeze.consistency", "INTEGRITY_FAILURE", "INCIDENT_INVALID");
    }
  }
}

function checkClockRow(c: Collector, db: Database): void {
  c.addCheck("clock.state");
  let rows: {
    id: number;
    wall: number;
    mono: number;
    bootId: string;
    sequence: number;
    status: string;
    anomalyFlags: string;
  }[];
  try {
    rows = db
      .query(
        "SELECT id, wall_high_water AS wall, mono_high_water AS mono, boot_id AS bootId, sequence, status, anomaly_flags AS anomalyFlags FROM clock_state",
      )
      .all() as typeof rows;
  } catch {
    c.issue("clock.state", "CORRUPT", "CLOCK_STATE_MISSING");
    return;
  }
  if (rows.length !== 1 || rows[0]?.id !== 1) {
    c.issue("clock.state", "CORRUPT", "CLOCK_STATE_MISSING");
    return;
  }
  const r = rows[0]!;
  const flagsOk = r.anomalyFlags
    .split(",")
    .filter((s) => s.length > 0)
    .every((s) => /^[A-Z][A-Z0-9_]{0,31}$/.test(s));
  if (
    !Number.isSafeInteger(r.wall) ||
    r.wall < 0 ||
    !Number.isSafeInteger(r.mono) ||
    r.mono < 0 ||
    !Number.isSafeInteger(r.sequence) ||
    r.sequence < 0 ||
    typeof r.bootId !== "string" ||
    r.bootId.length < 1 ||
    r.bootId.length > 80 ||
    !(CLOCK_STATUSES as readonly string[]).includes(r.status) ||
    !flagsOk
  ) {
    c.issue("clock.state", "CORRUPT", "CLOCK_STATE_INVALID");
  }
}

function checkWriterSessions(c: Collector, db: Database, meta: MetaRecord): void {
  c.addCheck("writer.sessions");
  let rows: {
    generation: number;
    state: string;
    acquired_at: number;
    released_at: number | null;
  }[];
  try {
    rows = db
      .query("SELECT generation, state, acquired_at, released_at FROM writer_sessions ORDER BY generation ASC")
      .all() as typeof rows;
  } catch {
    c.issue("writer.sessions", "CORRUPT", "WRITER_SESSION_MISMATCH");
    return;
  }
  if (meta.writerGeneration === 0) {
    if (rows.length !== 0) {
      c.issue("writer.sessions", "INTEGRITY_FAILURE", "WRITER_SESSION_MISMATCH");
    }
    return;
  }
  const latest = rows[rows.length - 1];
  if (latest === undefined || latest.generation !== meta.writerGeneration) {
    c.issue("writer.sessions", "INTEGRITY_FAILURE", "WRITER_SESSION_MISMATCH");
  }
  let activeCount = 0;
  let prevGen = 0;
  for (const r of rows) {
    if (
      !Number.isSafeInteger(r.generation) ||
      r.generation < 1 ||
      r.generation <= prevGen ||
      r.generation > meta.writerGeneration
    ) {
      c.issue("writer.sessions", "INTEGRITY_FAILURE", "WRITER_SESSION_MISMATCH");
    }
    prevGen = r.generation;
    if (!["active", "clean", "abandoned", "stale"].includes(r.state)) {
      c.issue("writer.sessions", "INTEGRITY_FAILURE", "WRITER_SESSION_MISMATCH");
    }
    if (
      (r.state === "active" || r.state === "abandoned" || r.state === "stale") &&
      r.released_at !== null
    ) {
      c.issue("writer.sessions", "INTEGRITY_FAILURE", "WRITER_SESSION_MISMATCH");
    }
    if (r.state === "clean" && r.released_at === null) {
      c.issue("writer.sessions", "INTEGRITY_FAILURE", "WRITER_SESSION_MISMATCH");
    }
    if (r.state === "active") {
      activeCount += 1;
      if (r.generation !== meta.writerGeneration) {
        c.issue("writer.sessions", "INTEGRITY_FAILURE", "WRITER_SESSION_MISMATCH");
      }
    }
  }
  if (activeCount > 1) {
    c.issue("writer.sessions", "INTEGRITY_FAILURE", "WRITER_SESSION_MISMATCH");
  }
}

function checkCheckpoints(c: Collector, db: Database, meta: MetaRecord): void {
  c.addCheck("checkpoints");
  let rows: {
    seq: number;
    record_hash: string;
    state_root: string;
    generation: number;
    state_seq: number;
  }[];
  try {
    rows = db
      .query("SELECT seq, record_hash, state_root, generation, state_seq FROM checkpoints ORDER BY seq")
      .all() as typeof rows;
  } catch {
    c.issue("checkpoints", "CORRUPT", "CHECKPOINT_MISMATCH");
    return;
  }
  const cpBySeq = new Map(rows.map((r) => [r.seq, r]));
  for (const cp of rows) {
    try {
      const ev = db
        .query("SELECT event_type, record_hash, state_root_after, generation FROM ledger_events WHERE seq = ?")
        .get(cp.seq) as
        | { event_type: string; record_hash: string; state_root_after: string; generation: number }
        | null;
      if (
        ev === null ||
        ev.event_type !== "checkpoint.created" ||
        ev.record_hash !== cp.record_hash ||
        ev.state_root_after !== cp.state_root ||
        ev.generation !== cp.generation ||
        cp.state_seq < 0 ||
        cp.state_seq > meta.stateSeq
      ) {
        c.issue("checkpoints", "INTEGRITY_FAILURE", "CHECKPOINT_MISMATCH");
      }
    } catch {
      c.issue("checkpoints", "CORRUPT", "CHECKPOINT_MISMATCH");
    }
  }
  // Reverse linkage: every checkpoint.created event must have a checkpoints row.
  try {
    const events = db
      .query(
        "SELECT seq, record_hash, state_root_after, generation FROM ledger_events WHERE event_type = 'checkpoint.created' ORDER BY seq",
      )
      .all() as { seq: number; record_hash: string; state_root_after: string; generation: number }[];
    for (const ev of events) {
      const cp = cpBySeq.get(ev.seq);
      if (
        cp === undefined ||
        cp.record_hash !== ev.record_hash ||
        cp.state_root !== ev.state_root_after ||
        cp.generation !== ev.generation
      ) {
        c.issue("checkpoints", "INTEGRITY_FAILURE", "CHECKPOINT_MISMATCH");
      }
    }
  } catch {
    c.issue("checkpoints", "CORRUPT", "CHECKPOINT_MISMATCH");
  }
}

function checkArtifactMetadata(c: Collector, db: Database): void {
  c.addCheck("artifact.metadata");
  try {
    const intents = db
      .query("SELECT operation_id, intent_hash FROM artifact_intents")
      .all() as { operation_id: string; intent_hash: string }[];
    for (const it of intents) {
      if (!HASH_RE.test(it.intent_hash)) {
        c.issue("artifact.metadata", "INTEGRITY_FAILURE", "META_INVALID");
      }
    }
    const objects = db
      .query(
        "SELECT scope_id, blob_sha256, blob_size, first_committed_seq, first_operation_id FROM committed_objects",
      )
      .all() as {
      scope_id: string;
      blob_sha256: string;
      blob_size: number;
      first_committed_seq: number;
      first_operation_id: string;
    }[];
    for (const obj of objects) {
      const ev = db
        .query("SELECT event_type, operation_id FROM ledger_events WHERE seq = ?")
        .get(obj.first_committed_seq) as { event_type: string; operation_id: string | null } | null;
      if (
        ev === null ||
        ev.event_type !== "operation.committed" ||
        ev.operation_id !== obj.first_operation_id ||
        obj.blob_size < 0
      ) {
        c.issue("artifact.metadata", "INTEGRITY_FAILURE", "META_INVALID");
      }
    }
  } catch {
    c.issue("artifact.metadata", "CORRUPT", "META_INVALID");
  }
}

/**
 * Full read-only integrity verification for the metadata foundation.
 * Never repairs, rewrites or deletes anything.
 */
export function verifyDatabase(db: Database): VerificationReport {
  const c = new Collector();

  c.addCheck("sqlite.integrity_check");
  try {
    const rows = db.query("PRAGMA integrity_check").all() as {
      integrity_check: string;
    }[];
    if (rows.length !== 1 || rows[0]?.integrity_check !== "ok") {
      c.issue("sqlite.integrity_check", "CORRUPT", "INTEGRITY_CHECK_FAILED");
    }
  } catch (e) {
    if (e instanceof SqliteMetadataError) {
      c.issue("sqlite.integrity_check", "CORRUPT", e.reason);
    } else {
      c.issue("sqlite.integrity_check", "CORRUPT", "INTEGRITY_CHECK_FAILED");
    }
  }

  c.addCheck("sqlite.foreign_key_check");
  try {
    const fk = db.query("PRAGMA foreign_key_check").all();
    if (fk.length !== 0) {
      c.issue("sqlite.foreign_key_check", "INTEGRITY_FAILURE", "FOREIGN_KEY_CHECK_FAILED");
    }
  } catch (e) {
    if (e instanceof SqliteMetadataError) {
      c.issue("sqlite.foreign_key_check", "CORRUPT", e.reason);
    } else {
      c.issue("sqlite.foreign_key_check", "CORRUPT", "FOREIGN_KEY_CHECK_FAILED");
    }
  }

  c.addCheck("schema");
  let meta: MetaRecord | null = null;
  let schemaOk = false;
  try {
    meta = readMetaRow(db);
    assertSchemaCompatible(db, meta);
    schemaOk = true;
  } catch (e) {
    if (e instanceof SqliteMetadataError) {
      c.issue("schema", e.code, e.reason);
    } else {
      c.issue("schema", "CORRUPT", "UNEXPECTED");
    }
  }
  if (schemaOk && meta !== null) {
    c.addCheck("schema.fingerprint");
    try {
      const actual = computeSchemaFingerprint(db);
      if (actual !== meta.schemaFingerprint) {
        c.issue("schema.fingerprint", "SCHEMA_UNSUPPORTED", "SCHEMA_FINGERPRINT_MISMATCH");
      }
    } catch {
      c.issue("schema.fingerprint", "CORRUPT", "SCHEMA_MISSING_META");
    }
  }

  if (meta !== null) {
    checkMeta(c, meta);
    const guarded = (name: string, fn: () => void): void => {
      try {
        fn();
      } catch {
        c.issue(name, "CORRUPT", "UNEXPECTED");
      }
    };
    guarded("ledger.chain", () => checkLedgerChain(c, db, meta));
    guarded("ledger.operation_linkage", () => checkOperationLinkage(c, db));
    guarded("state.projection", () => checkStateProjection(c, db, meta));
    guarded("freeze.consistency", () => checkFreeze(c, db, meta));
    guarded("clock.state", () => checkClockRow(c, db));
    guarded("writer.sessions", () => checkWriterSessions(c, db, meta));
    guarded("checkpoints", () => checkCheckpoints(c, db, meta));
    guarded("artifact.metadata", () => checkArtifactMetadata(c, db));
  }

  return Object.freeze({
    ok: c.issues.length === 0,
    issues: Object.freeze(c.issues),
    checks: Object.freeze(c.checks),
  });
}

export function assertVerifyClean(report: VerificationReport): void {
  if (!report.ok) {
    const first = report.issues[0];
    if (first) {
      throw new SqliteMetadataError(first.code, first.reason);
    }
    throw new SqliteMetadataError("INTEGRITY_FAILURE", "INTEGRITY_CHECK_FAILED");
  }
}
