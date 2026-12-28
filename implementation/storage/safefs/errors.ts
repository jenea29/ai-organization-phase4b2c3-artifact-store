/**
 * Closed SafeFs error vocabulary and static error construction.
 * Never interpolate paths, fds, payloads, errno strings or raw exceptions.
 */

export const SAFE_FS_ERROR_CODES = Object.freeze([
  "SAFE_INVALID_REQUEST",
  "SAFE_UNSUPPORTED_PLATFORM",
  "SAFE_ROOT_NOT_REGISTERED",
  "SAFE_ROOT_NOT_FOUND",
  "SAFE_ROOT_POLICY_MISMATCH",
  "SAFE_UNSAFE_FS_TYPE",
  "SAFE_PATH_REJECTED",
  "SAFE_HANDLE_INVALID",
  "SAFE_HANDLE_CLOSED",
  "SAFE_ALREADY_EXISTS",
  "SAFE_NOT_FOUND",
  "SAFE_TYPE_MISMATCH",
  "SAFE_SYMLINK_REJECTED",
  "SAFE_HARDLINK_REJECTED",
  "SAFE_PERMISSION_MISMATCH",
  "SAFE_OWNER_MISMATCH",
  "SAFE_TARGET_CHANGED",
  "SAFE_IDENTITY_MISMATCH",
  "SAFE_HASH_MISMATCH",
  "SAFE_OBJECT_ALREADY_EXISTS",
  "SAFE_OBJECT_ABSENT",
  "SAFE_OBJECT_INVALID",
  "SAFE_NO_REPLACE_UNSUPPORTED",
  "SAFE_SIZE_LIMIT",
  "SAFE_FSYNC_FAILED",
  "SAFE_STORAGE_FULL",
  "SAFE_IO_ERROR",
  "SAFE_PERMISSION_DENIED",
  "SAFE_BUSY",
  "SAFE_RESOURCE_LIMIT",
  "SAFE_MUTATION_UNCERTAIN",
  "SAFE_INTERNAL_ERROR",
] as const);

export type SafeFsErrorCode = (typeof SAFE_FS_ERROR_CODES)[number];

export const SAFE_FS_REASONS = Object.freeze([
  "INVALID_INPUT",
  "UNKNOWN_FIELD",
  "INVALID_ROOT_KEY",
  "ABSOLUTE_PATH_NOT_ALLOWED",
  "PATH_TRAVERSAL",
  "INVALID_SEGMENT",
  "INVALID_SEGMENT_COUNT",
  "INVALID_TEMP_NAME",
  "INVALID_BLOB_NAME",
  "INVALID_DIGEST",
  "INVALID_LIMIT",
  "ROOT_NOT_REGISTERED",
  "ROOT_NOT_FOUND",
  "ROOT_COMPONENT_MISMATCH",
  "ROOT_TYPE_MISMATCH",
  "ROOT_OWNER_MISMATCH",
  "ROOT_MODE_MISMATCH",
  "ROOT_FS_TYPE_MISMATCH",
  "ROOT_DEVICE_CHANGED",
  "HANDLE_INVALID",
  "HANDLE_CLOSED",
  "ALREADY_EXISTS",
  "NOT_FOUND",
  "TYPE_MISMATCH",
  "SYMLINK_REJECTED",
  "HARDLINK_REJECTED",
  "OWNER_MISMATCH",
  "PERMISSION_MISMATCH",
  "TARGET_CHANGED",
  "CROSS_DEVICE",
  "IDENTITY_MISMATCH",
  "HASH_MISMATCH",
  "OBJECT_ALREADY_EXISTS",
  "OBJECT_ABSENT",
  "OBJECT_INVALID",
  "NO_REPLACE_UNSUPPORTED",
  "SIZE_LIMIT_EXCEEDED",
  "FSYNC_FAILED",
  "STORAGE_FULL",
  "IO_ERROR",
  "PERMISSION_DENIED",
  "BUSY",
  "RESOURCE_LIMIT",
  "MUTATION_UNCERTAIN",
  "CAPABILITY_MISSING",
  "CAPABILITY_UNVERIFIED",
  "UNEXPECTED",
] as const);

export type SafeFsReason = (typeof SAFE_FS_REASONS)[number];
export type SafeFsSideEffect = "NONE" | "TEMP_ONLY" | "APPLIED" | "UNKNOWN";

export interface SafeFsError {
  readonly code: SafeFsErrorCode;
  readonly reason: SafeFsReason;
  readonly sideEffect: SafeFsSideEffect;
  readonly message: string;
}

const CODE_SET: ReadonlySet<string> = new Set(SAFE_FS_ERROR_CODES);
const REASON_SET: ReadonlySet<string> = new Set(SAFE_FS_REASONS);
const SIDE_EFFECT_SET: ReadonlySet<string> = new Set([
  "NONE",
  "TEMP_ONLY",
  "APPLIED",
  "UNKNOWN",
]);

const MESSAGES: Readonly<Record<SafeFsErrorCode, string>> = Object.freeze({
  SAFE_INVALID_REQUEST: "Safe filesystem request is invalid.",
  SAFE_UNSUPPORTED_PLATFORM: "Safe filesystem platform capability is unavailable.",
  SAFE_ROOT_NOT_REGISTERED: "Safe filesystem root is not registered.",
  SAFE_ROOT_NOT_FOUND: "Safe filesystem root was not found.",
  SAFE_ROOT_POLICY_MISMATCH: "Safe filesystem root does not match policy.",
  SAFE_UNSAFE_FS_TYPE: "Safe filesystem type is not allowed for trusted state.",
  SAFE_PATH_REJECTED: "Safe filesystem name or relative path was rejected.",
  SAFE_HANDLE_INVALID: "Safe filesystem handle is invalid.",
  SAFE_HANDLE_CLOSED: "Safe filesystem handle is closed.",
  SAFE_ALREADY_EXISTS: "Safe filesystem target already exists.",
  SAFE_NOT_FOUND: "Safe filesystem target was not found.",
  SAFE_TYPE_MISMATCH: "Safe filesystem target type does not match policy.",
  SAFE_SYMLINK_REJECTED: "Safe filesystem symlink target was rejected.",
  SAFE_HARDLINK_REJECTED: "Safe filesystem link count does not match policy.",
  SAFE_PERMISSION_MISMATCH: "Safe filesystem mode does not match policy.",
  SAFE_OWNER_MISMATCH: "Safe filesystem owner does not match policy.",
  SAFE_TARGET_CHANGED: "Safe filesystem target changed during the operation.",
  SAFE_IDENTITY_MISMATCH: "Safe filesystem identity check failed.",
  SAFE_HASH_MISMATCH: "Safe filesystem content digest check failed.",
  SAFE_OBJECT_ALREADY_EXISTS: "Safe filesystem immutable object already exists.",
  SAFE_OBJECT_ABSENT: "Safe filesystem immutable object is absent.",
  SAFE_OBJECT_INVALID: "Safe filesystem immutable object is invalid.",
  SAFE_NO_REPLACE_UNSUPPORTED: "Atomic no-replace publication is unsupported.",
  SAFE_SIZE_LIMIT: "Safe filesystem size limit was exceeded.",
  SAFE_FSYNC_FAILED: "Safe filesystem synchronization failed.",
  SAFE_STORAGE_FULL: "Safe filesystem storage is full.",
  SAFE_IO_ERROR: "Safe filesystem I/O failed.",
  SAFE_PERMISSION_DENIED: "Safe filesystem permission was denied.",
  SAFE_BUSY: "Safe filesystem resource is busy.",
  SAFE_RESOURCE_LIMIT: "Safe filesystem resource limit was reached.",
  SAFE_MUTATION_UNCERTAIN: "Safe filesystem mutation outcome is uncertain.",
  SAFE_INTERNAL_ERROR: "Safe filesystem internal error.",
});

export function makeSafeFsError(
  code: SafeFsErrorCode,
  reason: SafeFsReason,
  sideEffect: SafeFsSideEffect,
): SafeFsError {
  if (!CODE_SET.has(code)) throw new Error("invalid SafeFs error code");
  if (!REASON_SET.has(reason)) throw new Error("invalid SafeFs reason");
  if (!SIDE_EFFECT_SET.has(sideEffect)) {
    throw new Error("invalid SafeFs side effect");
  }
  return Object.freeze({
    code,
    reason,
    sideEffect,
    message: MESSAGES[code],
  });
}

export type SafeFsResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: SafeFsError };

export function ok<T>(value: T): SafeFsResult<T> {
  return Object.freeze({ ok: true as const, value });
}

export function fail<T = never>(
  code: SafeFsErrorCode,
  reason: SafeFsReason,
  sideEffect: SafeFsSideEffect = "NONE",
): SafeFsResult<T> {
  return Object.freeze({
    ok: false as const,
    error: makeSafeFsError(code, reason, sideEffect),
  });
}

export function freezeErrorResult(
  error: SafeFsError,
): SafeFsResult<never> {
  return Object.freeze({ ok: false as const, error });
}
