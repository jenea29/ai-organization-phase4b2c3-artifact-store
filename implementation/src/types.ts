/**
 * Phase 4B.1 Core Foundation — strict internal types.
 *
 * This module is intentionally free of filesystem, process, network and
 * OpenCode Plugin API imports. It defines data shapes only.
 */

const PERMISSION_LEVELS_SOURCE = [
  "READ",
  "PLAN",
  "SANDBOX_WRITE",
  "PROJECT_WRITE",
  "PRODUCTION",
] as const;

export const PERMISSION_LEVELS: readonly PermissionLevel[] = Object.freeze([
  ...PERMISSION_LEVELS_SOURCE,
]);
export type PermissionLevel = (typeof PERMISSION_LEVELS_SOURCE)[number];

export const HARDDISABLED_PERMISSION_LEVELS: readonly PermissionLevel[] =
  Object.freeze(["PROJECT_WRITE", "PRODUCTION"]);

export const DISABLED_CAPABILITIES_SOURCE = [
  "EXEC",
  "VAULT_ACCESS",
  "HUMAN_APPROVAL",
  "EXTERNAL_APPROVAL",
] as const;
export const DISABLED_CAPABILITIES: readonly DisabledCapability[] =
  Object.freeze([...DISABLED_CAPABILITIES_SOURCE]);
export type DisabledCapability = (typeof DISABLED_CAPABILITIES_SOURCE)[number];

const RUNTIME_TEMPLATES_SOURCE = [
  "org-chief-orchestrator",
  "org-chief-auditor",
  "org-department-lead",
  "org-engineer",
  "org-auditor-technical",
  "org-auditor-security",
  "org-auditor-integration",
] as const;
export const RUNTIME_TEMPLATES: readonly RuntimeTemplate[] = Object.freeze([
  ...RUNTIME_TEMPLATES_SOURCE,
]);
export type RuntimeTemplate = (typeof RUNTIME_TEMPLATES_SOURCE)[number];

const DEPARTMENT_IDS_SOURCE = [
  "D01",
  "D02",
  "D03",
  "D04",
  "D05",
  "D06",
  "D07",
  "D08",
  "D09",
] as const;
export const DEPARTMENT_IDS: readonly DepartmentId[] = Object.freeze([
  ...DEPARTMENT_IDS_SOURCE,
]);
export type DepartmentId = (typeof DEPARTMENT_IDS_SOURCE)[number];

const PROFILE_KINDS_SOURCE = ["central", "department"] as const;
export const PROFILE_KINDS: readonly ProfileKind[] = Object.freeze([
  ...PROFILE_KINDS_SOURCE,
]);
export type ProfileKind = (typeof PROFILE_KINDS_SOURCE)[number];

const PROFILE_ROLES_SOURCE = [
  "chief_orchestrator",
  "chief_auditor",
  "lead",
  "specialist_auditor",
] as const;
export const PROFILE_ROLES: readonly ProfileRole[] = Object.freeze([
  ...PROFILE_ROLES_SOURCE,
]);
export type ProfileRole = (typeof PROFILE_ROLES_SOURCE)[number];

const PROFILE_STATUSES_SOURCE = ["active", "inactive"] as const;
export const PROFILE_STATUSES: readonly ProfileStatus[] = Object.freeze([
  ...PROFILE_STATUSES_SOURCE,
]);
export type ProfileStatus = (typeof PROFILE_STATUSES_SOURCE)[number];

const OPERATION_TYPES_SOURCE = [
  "CORE_READ",
  "CORE_PLAN",
  "SANDBOX_WRITE_TEST",
  "PROJECT_WRITE_OPERATION",
  "PRODUCTION_WRITE_OPERATION",
  "VAULT_ACCESS_OPERATION",
  "EXEC_COMMAND",
  "HUMAN_APPROVAL_REQUEST",
  "EXTERNAL_APPROVAL_REQUEST",
] as const;
export const OPERATION_TYPES: readonly OperationType[] = Object.freeze([
  ...OPERATION_TYPES_SOURCE,
]);
export type OperationType = (typeof OPERATION_TYPES_SOURCE)[number];

const SCHEDULER_STATES_SOURCE = [
  "QUEUED",
  "VALIDATING",
  "AUTHORIZED",
  "RUNNING",
  "COMPLETED",
  "FAILED",
  "CANCELLED",
  "REJECTED",
] as const;
export const SCHEDULER_STATES: readonly SchedulerState[] = Object.freeze([
  ...SCHEDULER_STATES_SOURCE,
]);
export type SchedulerState = (typeof SCHEDULER_STATES_SOURCE)[number];

const TERMINAL_SCHEDULER_STATES_SOURCE = [
  "COMPLETED",
  "FAILED",
  "CANCELLED",
  "REJECTED",
] as const;
export const TERMINAL_SCHEDULER_STATES: readonly TerminalSchedulerState[] =
  Object.freeze([...TERMINAL_SCHEDULER_STATES_SOURCE]);
export type TerminalSchedulerState =
  (typeof TERMINAL_SCHEDULER_STATES_SOURCE)[number];

const SYSTEM_STATES_SOURCE = [
  "READY",
  "FROZEN",
  "RECOVERY_REQUIRED",
  "SHUTDOWN",
] as const;
export const SYSTEM_STATES: readonly SystemState[] = Object.freeze([
  ...SYSTEM_STATES_SOURCE,
]);
export type SystemState = (typeof SYSTEM_STATES_SOURCE)[number];

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue =
  | JsonPrimitive
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };
export type JsonObject = { readonly [key: string]: JsonValue };

export interface OrganizationProfile {
  readonly profileId: string;
  readonly kind: ProfileKind;
  readonly departmentId: DepartmentId | null;
  readonly role: ProfileRole;
  readonly displayName: string;
  readonly reportsTo: string | null;
  readonly runtimeTemplatePreferences: readonly RuntimeTemplate[];
  readonly defaultAuthority: readonly PermissionLevel[];
  readonly competencyIds: readonly string[];
  readonly status: ProfileStatus;
}

export interface Department {
  readonly departmentId: DepartmentId;
  readonly name: string;
  readonly leadProfileId: string;
  readonly specialistProfileId: string;
  readonly competencyIds: readonly string[];
}

export interface Competency {
  readonly competencyId: string;
  readonly displayName: string;
  readonly skillIds: readonly string[];
  readonly requiresCommandExecution: boolean;
}

export interface OperationRequest {
  readonly operationId: string;
  readonly operationType: OperationType;
  readonly requiredLevel: PermissionLevel;
  readonly scopeId: string;
  readonly payload: JsonObject;
}

export const CORE_ERROR_CODES_SOURCE = [
  "VALIDATION_FAILED",
  "INVALID_REQUEST",
  "UNKNOWN_FIELD",
  "MISSING_FIELD",
  "INVALID_TYPE",
  "INVALID_ENUM",
  "INVALID_IDENTIFIER",
  "RESERVED_IDENTIFIER",
  "DUPLICATE_IDENTIFIER",
  "PAYLOAD_TOO_LARGE",
  "UNEXPECTED_NULL",
  "SERIALIZATION_ERROR",
  "UNKNOWN_OPERATION",
  "LEVEL_DISABLED_IN_PLUGIN_FIRST",
  "PERMISSION_LEVEL_MISMATCH",
  "PERMISSION_DENIED",
  "SCOPE_DENIED",
  "SYSTEM_NOT_READY",
  "INVALID_SYSTEM_STATE",
  "EXEC_DISABLED",
  "VAULT_ACCESS_DISABLED",
  "HUMAN_CHANNEL_UNAVAILABLE",
  "EXTERNAL_APPROVAL_UNAVAILABLE",
  "IDEMPOTENCY_CONFLICT",
  "DUPLICATE_OPERATION_ID",
  "QUEUE_FULL",
  "JOB_ID_EXHAUSTED",
  "SCHEDULER_HALTED",
  "INVALID_TRANSITION",
  "OPERATION_FAILED",
  "JOB_TIMEOUT",
  "JOB_CANCELLED",
  "QUEUE_CORRUPTED",
  "RESTORE_NOT_ALLOWED",
  "INTERRUPTED_ON_RESTORE",
  "INTERNAL_ERROR",
] as const;

export const CORE_ERROR_CODES: readonly CoreErrorCode[] = Object.freeze([
  ...CORE_ERROR_CODES_SOURCE,
]);
export type CoreErrorCode = (typeof CORE_ERROR_CODES_SOURCE)[number];

export interface CoreError {
  readonly code: CoreErrorCode;
  readonly message: string;
  readonly retryable: boolean;
}

export interface CoreValidationIssue {
  readonly code: CoreErrorCode;
  readonly field: string;
  readonly message: string;
}

export type ValidationResult<T> =
  | { readonly ok: true; readonly value: T }
  | {
      readonly ok: false;
      readonly error: CoreError;
      readonly issues: readonly CoreValidationIssue[];
    };

export interface PermissionDecision {
  readonly allowed: boolean;
  readonly code: "ALLOWED" | CoreErrorCode;
  readonly operationId: string | null;
  readonly operationType: OperationType | null;
  readonly requiredLevel: PermissionLevel | null;
  readonly effectiveLevel: PermissionLevel | null;
  readonly systemState: SystemState | "INVALID";
  readonly error: CoreError | null;
}

export interface SchedulerTransition {
  readonly from: SchedulerState | null;
  readonly to: SchedulerState;
  readonly at: number;
}

export interface SchedulerTransitionEvent {
  readonly jobId: string;
  readonly idempotencyKey: string;
  readonly operationId: string;
  readonly from: SchedulerState | null;
  readonly to: SchedulerState;
  readonly at: number;
}

export interface SchedulerJob {
  readonly jobId: string;
  readonly idempotencyKey: string;
  readonly request: OperationRequest;
  readonly state: SchedulerState;
  readonly transitions: readonly SchedulerTransition[];
  readonly result: OperationResult | null;
}

export type OperationResultState = TerminalSchedulerState;

export interface OperationResult {
  readonly operationId: string;
  readonly idempotencyKey: string;
  readonly jobId: string | null;
  readonly state: OperationResultState;
  readonly success: boolean;
  readonly error: CoreError | null;
}

export interface SchedulerSnapshot {
  readonly version: "phase4b1-scheduler-v1";
  readonly jobs: readonly SchedulerJob[];
}

export interface SchedulerStatus {
  readonly state: "IDLE" | "ACTIVE" | "HALTED";
  readonly activeJobId: string | null;
  readonly queued: number;
  readonly completed: number;
  readonly failed: number;
  readonly cancelled: number;
  readonly rejected: number;
}

export interface SchedulerRestoreSuccess {
  readonly ok: true;
  readonly restored: number;
  readonly interrupted: number;
}

export interface SchedulerRestoreFailure {
  readonly ok: false;
  readonly error: CoreError;
}

export type SchedulerRestoreOutcome =
  | SchedulerRestoreSuccess
  | SchedulerRestoreFailure;

export interface AuthorizedOperation {
  readonly jobId: string;
  readonly request: OperationRequest;
  readonly signal: AbortSignal;
}

export interface SchedulerOptions {
  readonly guard: import("./permissions").PermissionGuard;
  readonly execute: (operation: AuthorizedOperation) => Promise<void> | void;
  readonly now?: () => number;
  readonly jobTimeoutMs?: number;
  readonly maxQueueLength?: number;
  readonly onTransition?: (event: SchedulerTransitionEvent) => void;
}

/**
 * Static, payload-free error messages. Diagnostics never interpolate
 * untrusted values, payloads, file content, paths, or raw exception text.
 */
export const CORE_ERROR_MESSAGES: Readonly<Record<CoreErrorCode, string>> =
  Object.freeze({
    VALIDATION_FAILED: "Input validation failed.",
    INVALID_REQUEST: "Request is invalid.",
    UNKNOWN_FIELD: "Unknown field is not allowed.",
    MISSING_FIELD: "Required field is missing.",
    INVALID_TYPE: "Value has an invalid type.",
    INVALID_ENUM: "Value is not an allowed enum member.",
    INVALID_IDENTIFIER: "Identifier format is invalid.",
    RESERVED_IDENTIFIER: "Identifier uses a reserved namespace.",
    DUPLICATE_IDENTIFIER: "Duplicate identifier is not allowed.",
    PAYLOAD_TOO_LARGE: "Payload exceeds the allowed size or shape limit.",
    UNEXPECTED_NULL: "Null is not allowed for this field.",
    SERIALIZATION_ERROR: "Value cannot be represented safely.",
    UNKNOWN_OPERATION: "Operation is unknown.",
    LEVEL_DISABLED_IN_PLUGIN_FIRST: "Permission level is disabled.",
    PERMISSION_LEVEL_MISMATCH: "Required permission level does not match operation policy.",
    PERMISSION_DENIED: "Permission denied.",
    SCOPE_DENIED: "Scope is not permitted.",
    SYSTEM_NOT_READY: "System state does not allow operations.",
    INVALID_SYSTEM_STATE: "System state is invalid.",
    EXEC_DISABLED: "Command execution is disabled.",
    VAULT_ACCESS_DISABLED: "Vault access is disabled.",
    HUMAN_CHANNEL_UNAVAILABLE: "Human approval channel is unavailable.",
    EXTERNAL_APPROVAL_UNAVAILABLE: "External approval channel is unavailable.",
    IDEMPOTENCY_CONFLICT: "Idempotency key was reused with a different request.",
    DUPLICATE_OPERATION_ID: "Operation identifier is already registered.",
    QUEUE_FULL: "Scheduler queue is full.",
    JOB_ID_EXHAUSTED: "Scheduler job identifier space is exhausted.",
    SCHEDULER_HALTED: "Scheduler is halted and cannot accept work.",
    INVALID_TRANSITION: "Scheduler state transition is not allowed.",
    OPERATION_FAILED: "Operation execution failed.",
    JOB_TIMEOUT: "Scheduler job timed out.",
    JOB_CANCELLED: "Scheduler job was cancelled.",
    QUEUE_CORRUPTED: "Scheduler snapshot is corrupted or invalid.",
    RESTORE_NOT_ALLOWED: "Scheduler restore is not allowed in the current state.",
    INTERRUPTED_ON_RESTORE: "In-flight job was interrupted and will not be replayed.",
    INTERNAL_ERROR: "Internal scheduler error.",
  });

const CORE_ERROR_CODE_SET: ReadonlySet<string> = new Set(CORE_ERROR_CODES);

export function isCoreErrorCode(value: unknown): value is CoreErrorCode {
  return typeof value === "string" && CORE_ERROR_CODE_SET.has(value);
}

export function makeCoreError(
  code: CoreErrorCode,
  retryable: boolean = false,
): CoreError {
  return Object.freeze({
    code,
    message: CORE_ERROR_MESSAGES[code],
    retryable: retryable === true,
  });
}
