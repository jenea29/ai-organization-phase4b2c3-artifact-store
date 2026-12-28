import {
  STORAGE_ERROR_CODES,
  STORAGE_FAILURE_STATUSES,
  type CoordinatorResult,
  type StorageErrorCode,
  type StorageFailureStatus,
  type StorageResult,
} from "./types";

const STORAGE_ERROR_CODE_SET = new Set<string>(STORAGE_ERROR_CODES);
const STORAGE_FAILURE_STATUS_SET = new Set<string>(STORAGE_FAILURE_STATUSES);

const TRUE_RESULT_KEYS = ["ok", "status", "operationId", "ledgerSeq"] as const;
const FALSE_RESULT_REQUIRED_KEYS = ["ok", "status", "operationId", "code"] as const;
const FALSE_RESULT_ALLOWED_KEYS = new Set<string>([
  "ok",
  "status",
  "operationId",
  "code",
  "incidentId",
  "durableStatus",
]);

const REJECTED_CODES: readonly StorageErrorCode[] = [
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
  "MIGRATION_INCOMPLETE",
];

const ALLOWED_CODES_BY_STATUS: Readonly<
  Record<StorageFailureStatus, ReadonlySet<StorageErrorCode>>
> = Object.freeze({
  REJECTED: new Set(REJECTED_CODES),
  WRITER_LOCKED: new Set<StorageErrorCode>(["WRITER_LOCKED", "LOCK_IDENTITY_MISMATCH"]),
  FENCE_STALE: new Set<StorageErrorCode>(["FENCE_STALE"]),
  ABORTED: new Set<StorageErrorCode>(["ABORTED", "TARGET_CHANGED"]),
  UNKNOWN: new Set<StorageErrorCode>(["UNKNOWN", "STORAGE_IO_ERROR"]),
  CONFLICT: new Set<StorageErrorCode>([
    "CONFLICT",
    "CORRUPT",
    "INTEGRITY_FAILURE",
    "CHECKSUM_MISMATCH",
    "CURRENT_INVALID",
    "CURRENT_AHEAD",
    "STORE_ID_MISMATCH",
    "LEDGER_CORRUPT",
    "STATE_ROOT_MISMATCH",
    "STORAGE_FULL",
  ]),
  FROZEN: new Set<StorageErrorCode>([
    "FROZEN",
    "FROZEN_UNRECORDED",
    "INTEGRITY_FAILURE",
    "CLOCK_ANOMALY",
    "CLOCK_STATE_UNVERIFIED",
    "WAL_OR_JOURNAL_UNSUPPORTED",
    "ROLLBACK_SUSPICION",
  ]),
  RECOVERY_REQUIRED: new Set<StorageErrorCode>([
    "RECOVERY_REQUIRED",
    "MIGRATION_INCOMPLETE",
    "CURRENT_WRITE_FAILED",
  ]),
});

function hasOwn(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

/**
 * Captures all own enumerable data descriptors of a plain object in ONE pass.
 * Returns null on accessors, symbols, exotic prototypes, throwing traps, or
 * unreasonably many keys. Callers validate every field from this single map.
 */
function readOnePassSnapshot(input: unknown): Record<string, unknown> | null {
  try {
    if (input === null || typeof input !== "object" || Array.isArray(input)) {
      return null;
    }
    const proto = Object.getPrototypeOf(input);
    if (proto !== Object.prototype && proto !== null) return null;
    const keys = Reflect.ownKeys(input);
    if (keys.length > 16) return null;
    const out: Record<string, unknown> = Object.create(null);
    for (const key of keys) {
      if (typeof key !== "string") return null;
      const descriptor = Object.getOwnPropertyDescriptor(input, key);
      if (
        !descriptor ||
        !("value" in descriptor) ||
        descriptor.enumerable !== true
      ) {
        return null;
      }
      out[key] = descriptor.value;
    }
    return out;
  } catch {
    return null;
  }
}

export interface StorageResultSnapshotOutcome {
  readonly reason: string | null;
  readonly snapshot: StorageResult | null;
}

/**
 * Reads and validates the full canonical StorageResult from ONE descriptor
 * snapshot and returns a freshly frozen canonical snapshot. Callers MUST use
 * the returned snapshot for delivery/acknowledgment, never re-read the input.
 * Never throws.
 */
export function snapshotStorageResult(
  input: unknown,
  requestedOperationId: string,
): StorageResultSnapshotOutcome {
  try {
    const record = readOnePassSnapshot(input);
    if (!record) return { reason: "INVALID_STORAGE_RESULT", snapshot: null };
    const keys = Object.keys(record);
    const ok = record.ok;

    if (ok === true) {
      if (
        keys.length !== TRUE_RESULT_KEYS.length ||
        !TRUE_RESULT_KEYS.every((key) => hasOwn(record, key))
      ) {
        return { reason: "INVALID_STORAGE_RESULT", snapshot: null };
      }
      if (record.status !== "COMMITTED") {
        return { reason: "INVALID_STORAGE_RESULT", snapshot: null };
      }
      if (typeof record.operationId !== "string") {
        return { reason: "INVALID_STORAGE_RESULT", snapshot: null };
      }
      if (record.operationId !== requestedOperationId) {
        return { reason: "OPERATION_ID_MISMATCH", snapshot: null };
      }
      if (
        typeof record.ledgerSeq !== "number" ||
        !Number.isSafeInteger(record.ledgerSeq) ||
        record.ledgerSeq < 1
      ) {
        return { reason: "INVALID_STORAGE_RESULT", snapshot: null };
      }
      return {
        reason: null,
        snapshot: Object.freeze({
          ok: true,
          status: "COMMITTED",
          operationId: record.operationId,
          ledgerSeq: record.ledgerSeq,
        }),
      };
    }

    if (ok !== false) {
      return { reason: "INVALID_STORAGE_RESULT", snapshot: null };
    }
    for (const key of keys) {
      if (!FALSE_RESULT_ALLOWED_KEYS.has(key)) {
        return { reason: "INVALID_STORAGE_RESULT", snapshot: null };
      }
    }
    for (const key of FALSE_RESULT_REQUIRED_KEYS) {
      if (!hasOwn(record, key)) {
        return { reason: "INVALID_STORAGE_RESULT", snapshot: null };
      }
    }
    if (
      typeof record.status !== "string" ||
      !STORAGE_FAILURE_STATUS_SET.has(record.status)
    ) {
      return { reason: "INVALID_STORAGE_RESULT", snapshot: null };
    }
    const status = record.status as StorageFailureStatus;
    if (typeof record.code !== "string" || !STORAGE_ERROR_CODE_SET.has(record.code)) {
      return { reason: "INVALID_STORAGE_RESULT", snapshot: null };
    }
    const code = record.code as StorageErrorCode;
    if (!ALLOWED_CODES_BY_STATUS[status].has(code)) {
      return { reason: "INVALID_STORAGE_RESULT", snapshot: null };
    }
    if (record.operationId !== null && typeof record.operationId !== "string") {
      return { reason: "INVALID_STORAGE_RESULT", snapshot: null };
    }
    if (typeof record.operationId === "string") {
      if (record.operationId !== requestedOperationId) {
        return { reason: "OPERATION_ID_MISMATCH", snapshot: null };
      }
    } else if (status !== "REJECTED") {
      return { reason: "INVALID_STORAGE_RESULT", snapshot: null };
    }

    const hasIncident = hasOwn(record, "incidentId");
    if (
      hasIncident &&
      (typeof record.incidentId !== "string" || record.incidentId.length === 0)
    ) {
      return { reason: "INVALID_STORAGE_RESULT", snapshot: null };
    }
    const hasDurableStatus = hasOwn(record, "durableStatus");
    const isPostCommitCurrentFailure =
      status === "RECOVERY_REQUIRED" &&
      code === "CURRENT_WRITE_FAILED" &&
      typeof record.operationId === "string" &&
      record.operationId === requestedOperationId &&
      hasDurableStatus &&
      record.durableStatus === "COMMITTED";
    if (code === "CURRENT_WRITE_FAILED") {
      if (!isPostCommitCurrentFailure) {
        return { reason: "INVALID_STORAGE_RESULT", snapshot: null };
      }
    } else if (hasDurableStatus) {
      return { reason: "INVALID_STORAGE_RESULT", snapshot: null };
    }

    const snapshot: {
      ok: false;
      status: StorageFailureStatus;
      operationId: string | null;
      code: StorageErrorCode;
      incidentId?: string;
      durableStatus?: "COMMITTED";
    } = {
      ok: false,
      status,
      operationId: record.operationId as string | null,
      code,
    };
    if (hasIncident) snapshot.incidentId = record.incidentId as string;
    if (isPostCommitCurrentFailure) snapshot.durableStatus = "COMMITTED";
    return { reason: null, snapshot: Object.freeze(snapshot) };
  } catch {
    return { reason: "INVALID_STORAGE_RESULT", snapshot: null };
  }
}

export function storageResultValidationReason(
  input: unknown,
  requestedOperationId: string,
): string | null {
  return snapshotStorageResult(input, requestedOperationId).reason;
}

/**
 * B.1 COMPLETED rule for an upstream adapter. Validates the CoordinatorResult
 * wrapper and full canonical StorageResult from single-pass descriptor
 * snapshots; malformed/stateful-Proxied inputs return false without throwing.
 */
export function isCommittedAcknowledgment(
  requestedOperationId: string,
  result: CoordinatorResult,
): boolean {
  try {
    if (typeof requestedOperationId !== "string" || requestedOperationId.length === 0) {
      return false;
    }
    const wrapper = readOnePassSnapshot(result);
    if (!wrapper) return false;
    const keys = Object.keys(wrapper);
    if (
      keys.length !== 2 ||
      !hasOwn(wrapper, "transport") ||
      !hasOwn(wrapper, "storageResult") ||
      wrapper.transport !== "RESOLVED"
    ) {
      return false;
    }
    const storageResult = wrapper.storageResult;
    if (storageResult === null || typeof storageResult !== "object") return false;
    const outcome = snapshotStorageResult(storageResult, requestedOperationId);
    return (
      outcome.reason === null &&
      outcome.snapshot !== null &&
      outcome.snapshot.ok === true &&
      outcome.snapshot.status === "COMMITTED" &&
      outcome.snapshot.operationId === requestedOperationId &&
      Number.isSafeInteger(outcome.snapshot.ledgerSeq) &&
      outcome.snapshot.ledgerSeq >= 1
    );
  } catch {
    return false;
  }
}
