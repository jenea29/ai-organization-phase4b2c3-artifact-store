/**
 * Phase 4B.2-B.2 storage/coordinator types.
 *
 * Canonical StorageResult and coordinator transport unions are copied from
 * Phase 4B.2-B.1 STORAGE-CONTRACTS §0 and TARGET-ARCHITECTURE §5. They are
 * intentionally separate from Phase 4B.1 Scheduler types: no Scheduler state is
 * reused as a durable outcome.
 */

import type { JsonValue } from "../src/types";

export const STORAGE_FAILURE_STATUSES = Object.freeze([
  "REJECTED",
  "ABORTED",
  "UNKNOWN",
  "CONFLICT",
  "FROZEN",
  "RECOVERY_REQUIRED",
  "WRITER_LOCKED",
  "FENCE_STALE",
] as const);
export type StorageFailureStatus = (typeof STORAGE_FAILURE_STATUSES)[number];

export const STORAGE_ERROR_CODES = Object.freeze([
  "INVALID_REQUEST",
  "IDEMPOTENCY_REQUIRED",
  "IDEMPOTENCY_CONFLICT",
  "PAYLOAD_TOO_LARGE",
  "PERMISSION_DENIED",
  "SCOPE_DENIED",
  "SYSTEM_NOT_READY",
  "TARGET_CHANGED",
  "STORAGE_FULL",
  "STORAGE_UNHEALTHY",
  "NO_REPLACE_UNSUPPORTED",
  "SCHEMA_UNSUPPORTED",
  "STORAGE_BUSY",
  "WRITER_LOCKED",
  "LOCK_IDENTITY_MISMATCH",
  "FENCE_STALE",
  "ABORTED",
  "UNKNOWN",
  "STORAGE_IO_ERROR",
  "CONFLICT",
  "CORRUPT",
  "INTEGRITY_FAILURE",
  "CHECKSUM_MISMATCH",
  "CURRENT_INVALID",
  "CURRENT_AHEAD",
  "STORE_ID_MISMATCH",
  "FROZEN",
  "FROZEN_UNRECORDED",
  "CLOCK_ANOMALY",
  "CLOCK_STATE_UNVERIFIED",
  "MIGRATION_INCOMPLETE",
  "WAL_OR_JOURNAL_UNSUPPORTED",
  "ROLLBACK_SUSPICION",
  "LEDGER_CORRUPT",
  "STATE_ROOT_MISMATCH",
  "RECOVERY_REQUIRED",
  "CURRENT_WRITE_FAILED",
] as const);
export type StorageErrorCode = (typeof STORAGE_ERROR_CODES)[number];

/** Canonical business storage result (B.1 STORAGE-CONTRACTS §0). */
export type StorageResult =
  | {
      readonly ok: true;
      readonly status: "COMMITTED";
      readonly operationId: string;
      readonly ledgerSeq: number;
    }
  | {
      readonly ok: false;
      readonly status: StorageFailureStatus;
      readonly operationId: string | null;
      readonly code: StorageErrorCode;
      readonly incidentId?: string;
      readonly durableStatus?: "COMMITTED";
    };

export type CanonicalJsonValue = JsonValue;

export const STORAGE_OPERATION_KINDS = Object.freeze([
  "state.put",
  "artifact.write",
  "artifact.edit",
  "artifact.delete",
  "checkpoint.create",
] as const);
export type StorageOperationKind = (typeof STORAGE_OPERATION_KINDS)[number];

export interface StoragePreconditions {
  readonly expectedVersion?: number;
  readonly expectedExists?: boolean;
  readonly expectedBlobSha256?: string;
  readonly expectedSize?: number;
}

export interface TypedStorageOperation {
  readonly idempotencyKey: string;
  readonly operationId: string;
  readonly requestHash: string;
  readonly kind: StorageOperationKind;
  readonly scopeId: string;
  readonly key: string;
  readonly payload: CanonicalJsonValue | Uint8Array;
  readonly preconditions?: StoragePreconditions;
}

export type CoordinatorDispatchOptions = {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
};

export const COORDINATOR_NOT_DISPATCHED_REASONS = Object.freeze([
  "SIGNAL_ALREADY_ABORTED",
  "TIMEOUT_BEFORE_DISPATCH",
  "STOPPED",
  "COORDINATOR_HALTED",
] as const);
export type CoordinatorNotDispatchedReason =
  (typeof COORDINATOR_NOT_DISPATCHED_REASONS)[number];

export type CoordinatorResult =
  | { readonly transport: "RESOLVED"; readonly storageResult: StorageResult }
  | {
      readonly transport: "INDETERMINATE";
      readonly operationId: string;
      readonly reasonCode: string;
    }
  | {
      readonly transport: "NOT_DISPATCHED";
      readonly operationId: string;
      readonly reasonCode: CoordinatorNotDispatchedReason;
    };

export interface CoordinatorStatus {
  readonly active: boolean;
  readonly halted: boolean;
  readonly stopped: boolean;
  readonly pending: number;
}

/** Canonical B.1 coordinator interface; no public snapshot/restore. */
export interface DurableWriteCoordinator {
  dispatch(
    op: TypedStorageOperation,
    options?: CoordinatorDispatchOptions,
  ): Promise<CoordinatorResult>;
  whenIdle(): Promise<void>;
  stopNewDispatch(): void;
  status(): CoordinatorStatus;
}
