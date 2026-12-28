import {
  LEDGER_DOMAIN,
  LEDGER_SCHEMA,
  type LedgerEventType,
} from "./constants";
import { canonicalJson, sha256Hex } from "./canonical";

export interface ScopeRoot {
  readonly scopeId: string;
  readonly root: string;
}

export interface LedgerRecordMaterial {
  readonly ledgerSchema: typeof LEDGER_SCHEMA;
  readonly seq: number;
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
}

/** Stable C.0 ledger record hash: SHA-256(domain + JCS(material)). */
export function computeLedgerRecordHash(material: LedgerRecordMaterial): string {
  return sha256Hex(LEDGER_DOMAIN + canonicalJson(material));
}

export function materialFromRow(row: {
  ledger_schema: string;
  seq: number;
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
}): LedgerRecordMaterial {
  return {
    ledgerSchema: row.ledger_schema as typeof LEDGER_SCHEMA,
    seq: row.seq,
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
    scopeRoots: JSON.parse(row.scope_roots_json) as ScopeRoot[],
    payload: JSON.parse(row.payload_json) as Record<string, unknown>,
    wallTime: row.wall_time,
    monoTime: row.mono_time,
    bootId: row.boot_id,
    clockStatus: row.clock_status as "VALID" | "UNVERIFIED" | "ANOMALY" | null,
  };
}
