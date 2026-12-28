/**
 * Phase 4B.1 SingleWriterScheduler.
 *
 * In-process only: serializes all jobs accepted by ONE scheduler instance so
 * at most one job is RUNNING at any time. It is NOT cross-process locking,
 * fencing, durable queueing or crash-safe recovery. Those are later phases.
 */

import {
  CORE_ERROR_CODES_SOURCE,
  SCHEDULER_STATES,
  TERMINAL_SCHEDULER_STATES,
  makeCoreError,
  type AuthorizedOperation,
  type CoreError,
  type CoreErrorCode,
  type JsonValue,
  type OperationRequest,
  type OperationResult,
  type SchedulerJob,
  type SchedulerOptions,
  type SchedulerRestoreOutcome,
  type SchedulerSnapshot,
  type SchedulerState,
  type SchedulerStatus,
  type SchedulerTransition,
  type SchedulerTransitionEvent,
  type TerminalSchedulerState,
  type ValidationResult,
} from "./types";
import { validateIdentifierString, validateOperationRequest } from "./validation";
import type { PermissionGuard } from "./permissions";

const DEFAULT_JOB_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_QUEUE_LENGTH = 64;
const MAX_SNAPSHOT_JOBS = 1000;
const SNAPSHOT_VERSION = "phase4b1-scheduler-v1";
const JOB_ID_RE = /^JOB-[0-9]{6}$/;
const RESERVED_JOB_PREFIX = "JOB-";
const MAX_JOB_NUMBER = 999_999;
const CORE_ERROR_CODE_SET = new Set<string>(CORE_ERROR_CODES_SOURCE);
const SCHEDULER_STATE_SET = new Set<string>(SCHEDULER_STATES);
const TERMINAL_STATE_SET = new Set<string>(TERMINAL_SCHEDULER_STATES);

const FAILED_RESULT_ERROR_CODES = new Set<string>([
  "OPERATION_FAILED",
  "JOB_TIMEOUT",
  "INTERRUPTED_ON_RESTORE",
  "INTERNAL_ERROR",
]);
const CANCELLED_RESULT_ERROR_CODES = new Set<string>(["JOB_CANCELLED"]);
const REJECTED_RESULT_ERROR_CODES = new Set<string>([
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
]);

const ALLOWED_TRANSITIONS: Readonly<
  Record<SchedulerState, readonly SchedulerState[]>
> = Object.freeze({
  QUEUED: Object.freeze(["VALIDATING", "CANCELLED", "REJECTED"]),
  VALIDATING: Object.freeze(["AUTHORIZED", "REJECTED", "CANCELLED", "FAILED"]),
  AUTHORIZED: Object.freeze(["RUNNING", "CANCELLED", "FAILED"]),
  RUNNING: Object.freeze(["COMPLETED", "FAILED", "CANCELLED"]),
  COMPLETED: Object.freeze([]),
  FAILED: Object.freeze([]),
  CANCELLED: Object.freeze([]),
  REJECTED: Object.freeze([]),
});

export function isAllowedSchedulerTransition(
  from: SchedulerState | null,
  to: SchedulerState,
): boolean {
  if (typeof to !== "string" || !SCHEDULER_STATE_SET.has(to)) return false;
  if (from === null) return to === "QUEUED";
  if (typeof from !== "string" || !SCHEDULER_STATE_SET.has(from)) return false;
  return ALLOWED_TRANSITIONS[from as SchedulerState].includes(
    to as SchedulerState,
  );
}

function arrayHasOnlyIndexKeys(value: readonly unknown[]): boolean {
  try {
    for (const key of Reflect.ownKeys(value)) {
      if (key === "length") continue;
      if (typeof key !== "string" || !/^(0|[1-9][0-9]*)$/.test(key)) {
        return false;
      }
      const index = Number(key);
      if (
        !Number.isSafeInteger(index) ||
        index < 0 ||
        index >= value.length ||
        String(index) !== key
      ) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

function isTerminalState(state: SchedulerState): state is TerminalSchedulerState {
  return TERMINAL_STATE_SET.has(state);
}

function deepEqualJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  if (typeof a !== typeof b) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b)) return false;
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqualJson(a[i], b[i])) return false;
    }
    return true;
  }
  if (typeof a === "object") {
    const ao = a as Record<string, unknown>;
    const bo = b as Record<string, unknown>;
    const ak = Object.keys(ao);
    const bk = Object.keys(bo);
    if (ak.length !== bk.length) return false;
    for (const key of ak) {
      if (!Object.prototype.hasOwnProperty.call(bo, key)) return false;
      if (!deepEqualJson(ao[key], bo[key])) return false;
    }
    return true;
  }
  return false;
}

function requestsEqual(a: OperationRequest, b: OperationRequest): boolean {
  return (
    a.operationId === b.operationId &&
    a.operationType === b.operationType &&
    a.requiredLevel === b.requiredLevel &&
    a.scopeId === b.scopeId &&
    deepEqualJson(a.payload, b.payload)
  );
}

interface InternalJob {
  jobId: string;
  idempotencyKey: string;
  request: OperationRequest;
  state: SchedulerState;
  transitions: SchedulerTransition[];
  result: OperationResult | null;
  cancelRequested: boolean;
  settled: boolean;
  controller: AbortController | null;
  promise: Promise<OperationResult>;
  resolve: (result: OperationResult) => void;
}

interface ParsedSnapshotJob {
  readonly jobId: string;
  readonly idempotencyKey: string;
  readonly request: OperationRequest;
  readonly state: SchedulerState;
  readonly transitions: readonly SchedulerTransition[];
  readonly result: OperationResult | null;
}

interface ParsedSnapshot {
  readonly jobs: readonly ParsedSnapshotJob[];
}

function snapshotFail(): SchedulerRestoreOutcome {
  return Object.freeze({
    ok: false as const,
    error: makeCoreError("QUEUE_CORRUPTED"),
  });
}

function readPlainRecord(
  input: unknown,
  allowedKeys: readonly string[],
  requiredKeys: readonly string[] = allowedKeys,
): Record<string, unknown> | null {
  try {
    if (input === null || typeof input !== "object" || Array.isArray(input)) {
      return null;
    }
    const proto = Object.getPrototypeOf(input);
    if (proto !== Object.prototype && proto !== null) return null;
    const descriptors: Record<string, PropertyDescriptor> = Object.create(null);
    for (const key of Reflect.ownKeys(input)) {
      if (typeof key !== "string") return null;
      if (!allowedKeys.includes(key)) return null;
      const descriptor = Object.getOwnPropertyDescriptor(input, key);
      if (
        !descriptor ||
        !("value" in descriptor) ||
        descriptor.enumerable !== true
      ) {
        return null;
      }
      descriptors[key] = descriptor;
    }
    const values: Record<string, unknown> = Object.create(null);
    for (const key of requiredKeys) {
      if (!Object.prototype.hasOwnProperty.call(descriptors, key)) return null;
      values[key] = descriptors[key]!.value;
    }
    return values;
  } catch {
    return null;
  }
}

function parseTransitionArray(value: unknown): SchedulerTransition[] | null {
  try {
    if (
      !Array.isArray(value) ||
      Object.getPrototypeOf(value) !== Array.prototype
    ) {
      return null;
    }
    if (!arrayHasOnlyIndexKeys(value)) return null;
    if (value.length === 0 || value.length > 16) return null;
    const out: SchedulerTransition[] = [];
    for (let i = 0; i < value.length; i++) {
      if (!Object.prototype.hasOwnProperty.call(value, i)) return null;
      const descriptor = Object.getOwnPropertyDescriptor(value, i);
      if (
        !descriptor ||
        !("value" in descriptor) ||
        descriptor.enumerable !== true
      ) {
        return null;
      }
      const record = readPlainRecord(descriptor.value, ["from", "to", "at"]);
      if (!record) return null;
      const from = record.from;
      const to = record.to;
      const at = record.at;
      if (
        from !== null &&
        (typeof from !== "string" || !SCHEDULER_STATE_SET.has(from))
      ) {
        return null;
      }
      if (typeof to !== "string" || !SCHEDULER_STATE_SET.has(to)) return null;
      if (typeof at !== "number" || !Number.isFinite(at) || at < 0) {
        return null;
      }
      out.push(
        Object.freeze({
          from: from as SchedulerState | null,
          to: to as SchedulerState,
          at,
        }),
      );
    }
    return out;
  } catch {
    return null;
  }
}

function parseCoreErrorObject(value: unknown): CoreError | null {
  const record = readPlainRecord(value, ["code", "message", "retryable"]);
  if (!record) return null;
  const { code, message, retryable } = record;
  if (typeof code !== "string" || !CORE_ERROR_CODE_SET.has(code)) return null;
  if (typeof message !== "string") return null;
  if (typeof retryable !== "boolean") return null;
  const expected = makeCoreError(code as CoreErrorCode);
  if (retryable !== expected.retryable) return null;
  if (message !== expected.message) return null;
  return expected;
}

function parseResultObject(
  value: unknown,
  expected: {
    operationId: string;
    idempotencyKey: string;
    jobId: string;
    state: TerminalSchedulerState;
  },
): OperationResult | null {
  const record = readPlainRecord(
    value,
    ["operationId", "idempotencyKey", "jobId", "state", "success", "error"],
    ["operationId", "idempotencyKey", "jobId", "state", "success", "error"],
  );
  if (!record) return null;
  if (
    record.operationId !== expected.operationId ||
    record.idempotencyKey !== expected.idempotencyKey ||
    record.jobId !== expected.jobId ||
    record.state !== expected.state ||
    typeof record.success !== "boolean"
  ) {
    return null;
  }
  const success = expected.state === "COMPLETED";
  if (record.success !== success) return null;
  if (success) {
    if (record.error !== null) return null;
    return Object.freeze({
      operationId: expected.operationId,
      idempotencyKey: expected.idempotencyKey,
      jobId: expected.jobId,
      state: expected.state,
      success: true,
      error: null,
    });
  }
  const err = parseCoreErrorObject(record.error);
  if (!err) return null;
  if (expected.state === "FAILED" && !FAILED_RESULT_ERROR_CODES.has(err.code)) {
    return null;
  }
  if (
    expected.state === "CANCELLED" &&
    !CANCELLED_RESULT_ERROR_CODES.has(err.code)
  ) {
    return null;
  }
  if (
    expected.state === "REJECTED" &&
    !REJECTED_RESULT_ERROR_CODES.has(err.code)
  ) {
    return null;
  }
  return Object.freeze({
    operationId: expected.operationId,
    idempotencyKey: expected.idempotencyKey,
    jobId: expected.jobId,
    state: expected.state,
    success: false,
    error: err,
  });
}

export class SingleWriterScheduler {
  private readonly guard: PermissionGuard;
  private readonly executeJob: SchedulerOptions["execute"];
  private readonly nowFn: () => number;
  private readonly jobTimeoutMs: number;
  private readonly maxQueueLength: number;
  private readonly onTransition:
    | ((event: SchedulerTransitionEvent) => void)
    | undefined;

  private jobsByKey: Map<string, InternalJob> = new Map();
  private jobsByOperationId: Map<string, InternalJob> = new Map();
  private queue: InternalJob[] = [];
  private nextJobNumber = 1;
  private pumping = false;
  private pumpScheduled = false;
  private activeJob: InternalJob | null = null;
  private halted = false;
  private observerErrors = 0;

  constructor(options: SchedulerOptions) {
    if (
      options === null ||
      typeof options !== "object" ||
      typeof options.execute !== "function" ||
      options.guard === null ||
      typeof options.guard !== "object" ||
      typeof options.guard.evaluate !== "function"
    ) {
      throw new TypeError("Invalid scheduler configuration.");
    }
    const timeout = options.jobTimeoutMs ?? DEFAULT_JOB_TIMEOUT_MS;
    if (
      typeof timeout !== "number" ||
      !Number.isFinite(timeout) ||
      timeout <= 0 ||
      timeout > 3_600_000
    ) {
      throw new TypeError("Invalid scheduler timeout configuration.");
    }
    const maxQueue = options.maxQueueLength ?? DEFAULT_MAX_QUEUE_LENGTH;
    if (
      typeof maxQueue !== "number" ||
      !Number.isInteger(maxQueue) ||
      maxQueue < 1 ||
      maxQueue > MAX_SNAPSHOT_JOBS
    ) {
      throw new TypeError("Invalid scheduler queue configuration.");
    }
    if (options.now !== undefined && typeof options.now !== "function") {
      throw new TypeError("Invalid scheduler clock configuration.");
    }
    if (
      options.onTransition !== undefined &&
      typeof options.onTransition !== "function"
    ) {
      throw new TypeError("Invalid scheduler observer configuration.");
    }
    this.guard = options.guard;
    this.executeJob = options.execute;
    this.nowFn = options.now ?? Date.now;
    this.jobTimeoutMs = timeout;
    this.maxQueueLength = maxQueue;
    this.onTransition = options.onTransition;
  }

  private now(): number {
    const value = this.nowFn();
    return typeof value === "number" && Number.isFinite(value) && value >= 0
      ? value
      : 0;
  }

  private makeRejectedResult(
    operationId: string,
    idempotencyKey: string,
    jobId: string | null,
    error: CoreError,
  ): OperationResult {
    return Object.freeze({
      operationId,
      idempotencyKey,
      jobId,
      state: "REJECTED" as const,
      success: false,
      error,
    });
  }

  submit(request: unknown, idempotencyKey: unknown): Promise<OperationResult> {
    const keyValidation = validateIdentifierString(idempotencyKey);
    if (!keyValidation.ok) {
      return Promise.resolve(
        this.makeRejectedResult("", "", null, keyValidation.error),
      );
    }
    const key = keyValidation.value;
    if (key.startsWith(RESERVED_JOB_PREFIX)) {
      return Promise.resolve(
        this.makeRejectedResult(
          "",
          key,
          null,
          makeCoreError("RESERVED_IDENTIFIER"),
        ),
      );
    }

    const requestValidation = validateOperationRequest(request);
    if (!requestValidation.ok) {
      return Promise.resolve(
        this.makeRejectedResult(
          "",
          key,
          null,
          requestValidation.error,
        ),
      );
    }
    const validated = requestValidation.value;
    if (validated.operationId.startsWith(RESERVED_JOB_PREFIX)) {
      return Promise.resolve(
        this.makeRejectedResult(
          validated.operationId,
          key,
          null,
          makeCoreError("RESERVED_IDENTIFIER"),
        ),
      );
    }

    const existingByKey = this.jobsByKey.get(key);
    if (existingByKey) {
      if (requestsEqual(existingByKey.request, validated)) {
        return existingByKey.promise;
      }
      return Promise.resolve(
        this.makeRejectedResult(
          validated.operationId,
          key,
          null,
          makeCoreError("IDEMPOTENCY_CONFLICT"),
        ),
      );
    }

    if (this.jobsByOperationId.has(validated.operationId)) {
      return Promise.resolve(
        this.makeRejectedResult(
          validated.operationId,
          key,
          null,
          makeCoreError("DUPLICATE_OPERATION_ID"),
        ),
      );
    }

    if (this.halted) {
      return Promise.resolve(
        this.makeRejectedResult(
          validated.operationId,
          key,
          null,
          makeCoreError("SCHEDULER_HALTED"),
        ),
      );
    }

    if (this.nextJobNumber > MAX_JOB_NUMBER) {
      return Promise.resolve(
        this.makeRejectedResult(
          validated.operationId,
          key,
          null,
          makeCoreError("JOB_ID_EXHAUSTED"),
        ),
      );
    }

    if (
      this.jobsByKey.size >= MAX_SNAPSHOT_JOBS ||
      this.pendingCount() >= this.maxQueueLength
    ) {
      return Promise.resolve(
        this.makeRejectedResult(
          validated.operationId,
          key,
          null,
          makeCoreError("QUEUE_FULL"),
        ),
      );
    }

    const jobId = `JOB-${String(this.nextJobNumber).padStart(6, "0")}`;
    this.nextJobNumber += 1;
    const createdAt = this.now();

    let resolveFn!: (result: OperationResult) => void;
    const promise = new Promise<OperationResult>((resolve) => {
      resolveFn = resolve;
    });
    const initialTransition: SchedulerTransition = Object.freeze({
      from: null,
      to: "QUEUED",
      at: createdAt,
    });
    const job: InternalJob = {
      jobId,
      idempotencyKey: key,
      request: validated,
      state: "QUEUED",
      transitions: [initialTransition],
      result: null,
      cancelRequested: false,
      settled: false,
      controller: null,
      promise,
      resolve: resolveFn,
    };

    this.jobsByKey.set(key, job);
    this.jobsByOperationId.set(validated.operationId, job);
    this.queue.push(job);
    this.notifyTransition(job, initialTransition);
    this.schedulePump();
    return promise;
  }

  cancel(idempotencyKey: unknown): boolean {
    if (typeof idempotencyKey !== "string" || idempotencyKey.length === 0) {
      return false;
    }
    const job = this.jobsByKey.get(idempotencyKey);
    return job ? this.cancelJob(job) : false;
  }

  cancelByJobId(jobId: unknown): boolean {
    if (typeof jobId !== "string" || jobId.length === 0) return false;
    for (const job of this.jobsByKey.values()) {
      if (job.jobId === jobId) return this.cancelJob(job);
    }
    return false;
  }

  cancelByOperationId(operationId: unknown): boolean {
    if (typeof operationId !== "string" || operationId.length === 0) {
      return false;
    }
    const job = this.jobsByOperationId.get(operationId);
    return job ? this.cancelJob(job) : false;
  }

  private cancelJob(job: InternalJob): boolean {
    if (isTerminalState(job.state)) return false;
    job.cancelRequested = true;
    if (job.state === "RUNNING") {
      job.controller?.abort();
      return true;
    }
    if (
      job.state === "QUEUED" ||
      job.state === "VALIDATING" ||
      job.state === "AUTHORIZED"
    ) {
      this.queue = this.queue.filter((candidate) => candidate !== job);
      try {
        this.finalizeJob(job, "CANCELLED", "JOB_CANCELLED");
      } catch {
        if (!isTerminalState(job.state)) {
          this.forceFail(job, "INTERNAL_ERROR");
        }
      }
      return true;
    }
    return false;
  }

  getJob(idempotencyKey: unknown): SchedulerJob | null {
    if (typeof idempotencyKey !== "string" || idempotencyKey.length === 0) {
      return null;
    }
    const job = this.jobsByKey.get(idempotencyKey);
    return job ? this.publicJob(job) : null;
  }

  getJobByJobId(jobId: unknown): SchedulerJob | null {
    if (typeof jobId !== "string" || jobId.length === 0) return null;
    for (const job of this.jobsByKey.values()) {
      if (job.jobId === jobId) return this.publicJob(job);
    }
    return null;
  }

  getJobByOperationId(operationId: unknown): SchedulerJob | null {
    if (typeof operationId !== "string" || operationId.length === 0) {
      return null;
    }
    const job = this.jobsByOperationId.get(operationId);
    return job ? this.publicJob(job) : null;
  }

  listJobs(): readonly SchedulerJob[] {
    const jobs = Array.from(this.jobsByKey.values()).map((job) =>
      this.publicJob(job),
    );
    return Object.freeze(jobs);
  }

  status(): SchedulerStatus {
    let completed = 0;
    let failed = 0;
    let cancelled = 0;
    let rejected = 0;
    for (const job of this.jobsByKey.values()) {
      if (job.state === "COMPLETED") completed++;
      else if (job.state === "FAILED") failed++;
      else if (job.state === "CANCELLED") cancelled++;
      else if (job.state === "REJECTED") rejected++;
    }
    const queued = this.queue.filter((job) => job.state === "QUEUED").length;
    const active =
      this.activeJob !== null && !isTerminalState(this.activeJob.state)
        ? this.activeJob
        : null;
    const state: SchedulerStatus["state"] = this.halted
      ? "HALTED"
      : active !== null || queued > 0
        ? "ACTIVE"
        : "IDLE";
    return Object.freeze({
      state,
      activeJobId: active?.jobId ?? null,
      queued,
      completed,
      failed,
      cancelled,
      rejected,
    });
  }

  snapshot(): SchedulerSnapshot {
    return Object.freeze({
      version: SNAPSHOT_VERSION,
      jobs: this.listJobs(),
    });
  }

  restore(snapshot: unknown): SchedulerRestoreOutcome {
    if (
      this.jobsByKey.size > 0 ||
      this.jobsByOperationId.size > 0 ||
      this.queue.length > 0 ||
      this.pumping ||
      this.activeJob !== null ||
      this.halted
    ) {
      return Object.freeze({
        ok: false as const,
        error: makeCoreError("RESTORE_NOT_ALLOWED"),
      });
    }
    let parsed: ParsedSnapshot | null;
    try {
      parsed = this.parseSnapshot(snapshot);
    } catch {
      return snapshotFail();
    }
    if (!parsed) return snapshotFail();

    const newByKey = new Map<string, InternalJob>();
    const newByOperationId = new Map<string, InternalJob>();
    const seenJobIds = new Set<string>();
    const newQueue: InternalJob[] = [];
    let nextNumber = 1;
    let interrupted = 0;

    for (const record of parsed.jobs) {
      if (newByKey.has(record.idempotencyKey)) return snapshotFail();
      if (newByOperationId.has(record.request.operationId)) return snapshotFail();
      if (seenJobIds.has(record.jobId)) return snapshotFail();
      seenJobIds.add(record.jobId);
      const numberPart = Number(record.jobId.slice(4));
      if (
        !Number.isSafeInteger(numberPart) ||
        numberPart < 1 ||
        numberPart > MAX_JOB_NUMBER
      ) {
        return snapshotFail();
      }
      if (numberPart + 1 > nextNumber) nextNumber = numberPart + 1;

      const transitions = record.transitions.map((t) => ({ ...t }));
      let state: SchedulerState = record.state;
      let result: OperationResult | null = record.result;
      let promise: Promise<OperationResult>;
      let resolveFn: ((result: OperationResult) => void) | null = null;

      if (
        state === "VALIDATING" ||
        state === "AUTHORIZED" ||
        state === "RUNNING"
      ) {
        interrupted++;
        const lastAt = transitions[transitions.length - 1]?.at ?? 0;
        const at = Math.max(this.now(), lastAt);
        const from = state;
        state = "FAILED";
        result = Object.freeze({
          operationId: record.request.operationId,
          idempotencyKey: record.idempotencyKey,
          jobId: record.jobId,
          state: "FAILED" as const,
          success: false,
          error: makeCoreError("INTERRUPTED_ON_RESTORE"),
        });
        transitions.push({ from, to: "FAILED", at });
        promise = Promise.resolve(result);
      } else if (state === "QUEUED") {
        if (result !== null) return snapshotFail();
        promise = new Promise<OperationResult>((resolve) => {
          resolveFn = resolve;
        });
      } else {
        if (result === null) return snapshotFail();
        promise = Promise.resolve(result);
      }

      const job: InternalJob = {
        jobId: record.jobId,
        idempotencyKey: record.idempotencyKey,
        request: record.request,
        state,
        transitions: transitions.map((t) => Object.freeze(t)),
        result,
        cancelRequested: false,
        settled: resolveFn === null,
        controller: null,
        promise,
        resolve: resolveFn ?? (() => undefined),
      };
      newByKey.set(job.idempotencyKey, job);
      newByOperationId.set(job.request.operationId, job);
      if (state === "QUEUED") newQueue.push(job);
    }

    if (newQueue.length > this.maxQueueLength) return snapshotFail();

    this.jobsByKey = newByKey;
    this.jobsByOperationId = newByOperationId;
    this.queue = newQueue;
    this.nextJobNumber = nextNumber;
    this.pumping = false;
    this.pumpScheduled = false;
    this.activeJob = null;
    this.halted = false;
    if (newQueue.length > 0) this.schedulePump();

    return Object.freeze({
      ok: true as const,
      restored: parsed.jobs.length,
      interrupted,
    });
  }

  private parseSnapshot(snapshot: unknown): ParsedSnapshot | null {
    const top = readPlainRecord(snapshot, ["version", "jobs"]);
    if (!top) return null;
    if (top.version !== SNAPSHOT_VERSION) return null;
    const rawJobs = top.jobs;
    if (
      !Array.isArray(rawJobs) ||
      Object.getPrototypeOf(rawJobs) !== Array.prototype ||
      !arrayHasOnlyIndexKeys(rawJobs) ||
      rawJobs.length > MAX_SNAPSHOT_JOBS
    ) {
      return null;
    }
    const nowLimit = this.now();
    const jobs: ParsedSnapshotJob[] = [];
    for (let i = 0; i < rawJobs.length; i++) {
      if (!Object.prototype.hasOwnProperty.call(rawJobs, i)) return null;
      const descriptor = Object.getOwnPropertyDescriptor(rawJobs, i);
      if (
        !descriptor ||
        !("value" in descriptor) ||
        descriptor.enumerable !== true
      ) {
        return null;
      }
      const record = readPlainRecord(descriptor.value, [
        "jobId",
        "idempotencyKey",
        "request",
        "state",
        "transitions",
        "result",
      ]);
      if (!record) return null;
      const { jobId, idempotencyKey, request, state, transitions, result } = record;
      if (typeof jobId !== "string" || !JOB_ID_RE.test(jobId)) return null;
      const keyValidation = validateIdentifierString(idempotencyKey);
      if (!keyValidation.ok) return null;
      if (keyValidation.value.startsWith(RESERVED_JOB_PREFIX)) return null;
      const requestValidation: ValidationResult<OperationRequest> =
        validateOperationRequest(request);
      if (!requestValidation.ok) return null;
      if (requestValidation.value.operationId.startsWith(RESERVED_JOB_PREFIX)) {
        return null;
      }
      if (typeof state !== "string" || !SCHEDULER_STATE_SET.has(state)) return null;
      const parsedTransitions = parseTransitionArray(transitions);
      if (!parsedTransitions) return null;

      if (
        parsedTransitions.length === 0 ||
        parsedTransitions[0]!.from !== null ||
        parsedTransitions[0]!.to !== "QUEUED"
      ) {
        return null;
      }
      for (let t = 0; t < parsedTransitions.length; t++) {
        const current = parsedTransitions[t]!;
        if (!isAllowedSchedulerTransition(current.from, current.to)) return null;
        if (current.at > nowLimit) return null;
        if (t > 0) {
          const previous = parsedTransitions[t - 1]!;
          if (previous.to !== current.from) return null;
          if (current.at < previous.at) return null;
        }
      }
      if (parsedTransitions[parsedTransitions.length - 1]!.to !== state) {
        return null;
      }

      let parsedResult: OperationResult | null = null;
      if (isTerminalState(state as SchedulerState)) {
        parsedResult = parseResultObject(result, {
          operationId: requestValidation.value.operationId,
          idempotencyKey: keyValidation.value,
          jobId,
          state: state as TerminalSchedulerState,
        });
        if (!parsedResult) return null;
      } else if (result !== null) {
        return null;
      }

      jobs.push(
        Object.freeze({
          jobId,
          idempotencyKey: keyValidation.value,
          request: requestValidation.value,
          state: state as SchedulerState,
          transitions: Object.freeze(parsedTransitions),
          result: parsedResult,
        }),
      );
    }
    return Object.freeze({ jobs: Object.freeze(jobs) });
  }

  private pendingCount(): number {
    let count = 0;
    for (const job of this.jobsByKey.values()) {
      if (!isTerminalState(job.state)) count++;
    }
    return count;
  }

  private publicJob(job: InternalJob): SchedulerJob {
    return Object.freeze({
      jobId: job.jobId,
      idempotencyKey: job.idempotencyKey,
      request: job.request,
      state: job.state,
      transitions: Object.freeze(job.transitions.map((t) => Object.freeze({ ...t }))),
      result: job.result,
    });
  }

  private notifyTransition(
    job: InternalJob,
    transition: SchedulerTransition,
  ): void {
    if (!this.onTransition) return;
    const event: SchedulerTransitionEvent = Object.freeze({
      jobId: job.jobId,
      idempotencyKey: job.idempotencyKey,
      operationId: job.request.operationId,
      from: transition.from,
      to: transition.to,
      at: transition.at,
    });
    try {
      const returned: unknown = this.onTransition(event);
      if (
        returned !== null &&
        (typeof returned === "object" || typeof returned === "function")
      ) {
        Promise.resolve(returned as PromiseLike<unknown>).then(
          () => undefined,
          () => {
            this.observerErrors++;
          },
        );
      }
    } catch {
      this.observerErrors++;
    }
  }

  private transition(job: InternalJob, to: SchedulerState): void {
    const from = job.state;
    if (!isAllowedSchedulerTransition(from, to)) {
      throw new Error("INVALID_TRANSITION");
    }
    const previousAt = job.transitions[job.transitions.length - 1]?.at ?? 0;
    const transition: SchedulerTransition = Object.freeze({
      from,
      to,
      at: Math.max(this.now(), previousAt),
    });
    job.state = to;
    job.transitions.push(transition);
    this.notifyTransition(job, transition);
  }

  private finalizeJob(
    job: InternalJob,
    state: TerminalSchedulerState,
    errorCode: CoreErrorCode | null,
  ): void {
    if (job.settled || isTerminalState(job.state)) return;
    const result: OperationResult = Object.freeze({
      operationId: job.request.operationId,
      idempotencyKey: job.idempotencyKey,
      jobId: job.jobId,
      state,
      success: state === "COMPLETED",
      error: state === "COMPLETED" ? null : makeCoreError(errorCode ?? "INTERNAL_ERROR"),
    });
    job.result = result;
    this.transition(job, state);
    job.settled = true;
    if (state === "CANCELLED") {
      job.controller?.abort();
    }
    job.resolve(result);
  }

  private forceFail(job: InternalJob, errorCode: CoreErrorCode): void {
    if (job.settled || isTerminalState(job.state)) return;
    const result: OperationResult = Object.freeze({
      operationId: job.request.operationId,
      idempotencyKey: job.idempotencyKey,
      jobId: job.jobId,
      state: "FAILED",
      success: false,
      error: makeCoreError(errorCode),
    });
    job.result = result;
    try {
      this.transition(job, "FAILED");
    } catch {
      job.state = "FAILED";
      const fallback: SchedulerTransition = Object.freeze({
        from: job.transitions[job.transitions.length - 1]?.to ?? null,
        to: "FAILED",
        at: this.now(),
      });
      job.transitions.push(fallback);
    }
    job.settled = true;
    job.controller?.abort();
    job.resolve(result);
  }

  private schedulePump(): void {
    if (this.pumpScheduled || this.pumping || this.halted) return;
    this.pumpScheduled = true;
    queueMicrotask(() => {
      this.pumpScheduled = false;
      this.pumpNow();
    });
  }

  private pumpNow(): void {
    if (this.pumping || this.halted) return;
    while (this.queue.length > 0) {
      const candidate = this.queue.shift()!;
      if (candidate.state !== "QUEUED") continue;
      this.pumping = true;
      this.activeJob = candidate;
      void this.process(candidate)
        .catch(() => {
          if (!isTerminalState(candidate.state)) {
            this.forceFail(candidate, "INTERNAL_ERROR");
          }
        })
        .finally(() => {
          this.pumping = false;
          this.activeJob = null;
          if (!this.halted) this.schedulePump();
        });
      return;
    }
  }

  private async process(job: InternalJob): Promise<void> {
    if (job.state !== "QUEUED") return;
    this.transition(job, "VALIDATING");
    if (job.state !== "VALIDATING") return;

    const validation = validateOperationRequest(job.request);
    if (!validation.ok) {
      this.finalizeJob(job, "REJECTED", validation.error.code);
      return;
    }
    const decision = this.guard.evaluate(validation.value);
    if (!decision.allowed) {
      this.finalizeJob(
        job,
        "REJECTED",
        (decision.error?.code ?? "PERMISSION_DENIED") as CoreErrorCode,
      );
      return;
    }

    if (job.cancelRequested || job.state !== "VALIDATING") {
      if (!isTerminalState(job.state)) {
        this.finalizeJob(job, "CANCELLED", "JOB_CANCELLED");
      }
      return;
    }

    this.transition(job, "AUTHORIZED");
    if (job.state !== "AUTHORIZED") return;
    if (job.cancelRequested) {
      this.finalizeJob(job, "CANCELLED", "JOB_CANCELLED");
      return;
    }

    const controller = new AbortController();
    job.controller = controller;
    this.transition(job, "RUNNING");
    if (job.state !== "RUNNING") return;
    if (job.cancelRequested) {
      this.finalizeJob(job, "CANCELLED", "JOB_CANCELLED");
      return;
    }

    await this.runExecutor(job, controller);
  }

  private async runExecutor(
    job: InternalJob,
    controller: AbortController,
  ): Promise<void> {
    const authorizedOperation: AuthorizedOperation = Object.freeze({
      jobId: job.jobId,
      request: job.request,
      signal: controller.signal,
    });

    let executionResult: Promise<void> | void;
    try {
      executionResult = this.executeJob(authorizedOperation);
    } catch {
      if (job.cancelRequested) {
        this.finalizeJob(job, "CANCELLED", "JOB_CANCELLED");
      } else {
        this.finalizeJob(job, "FAILED", "OPERATION_FAILED");
      }
      return;
    }

    let timer: ReturnType<typeof setTimeout> | null = null;
    let timeoutFired = false;
    const TIMEOUT_MARKER = Symbol("scheduler-timeout");
    const execPromise = Promise.resolve(executionResult);
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timeoutFired = true;
        reject(TIMEOUT_MARKER);
      }, this.jobTimeoutMs);
    });

    try {
      await Promise.race([execPromise, timeoutPromise]);
      if (timer !== null) clearTimeout(timer);
      if (job.cancelRequested) {
        this.finalizeJob(job, "CANCELLED", "JOB_CANCELLED");
      } else {
        this.finalizeJob(job, "COMPLETED", null);
      }
    } catch (error) {
      if (timer !== null) clearTimeout(timer);
      if (timeoutFired || error === TIMEOUT_MARKER) {
        this.halted = true;
        const cancelRequestedBeforeAbort = job.cancelRequested;
        controller.abort();
        try {
          if (cancelRequestedBeforeAbort) {
            if (!isTerminalState(job.state)) {
              this.finalizeJob(job, "CANCELLED", "JOB_CANCELLED");
            }
          } else if (!isTerminalState(job.state)) {
            this.finalizeJob(job, "FAILED", "JOB_TIMEOUT");
          }
        } finally {
          void execPromise
            .then(
              () => undefined,
              () => undefined,
            )
            .finally(() => {
              this.halted = false;
              this.schedulePump();
            });
        }
        return;
      }
      if (job.cancelRequested) {
        this.finalizeJob(job, "CANCELLED", "JOB_CANCELLED");
      } else {
        this.finalizeJob(job, "FAILED", "OPERATION_FAILED");
      }
    }
  }
}
