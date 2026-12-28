import { CoordinatorAdmissionError } from "./errors";
import { snapshotStorageResult } from "./result";
import {
  addAbortSignalListener,
  extractCanonicalOperationId,
  isAbortSignalAborted,
  removeAbortSignalListener,
  validateCoordinatorOperationWithLimit,
  validateDispatchOptions,
  type ValidatedCoordinatorOperation,
} from "./validation";
import type {
  CoordinatorDispatchOptions,
  CoordinatorResult,
  CoordinatorStatus,
  DurableWriteCoordinator,
  StorageResult,
  TypedStorageOperation,
} from "./types";

export interface WriteBrokerPort {
  submit(op: TypedStorageOperation): Promise<StorageResult> | StorageResult;
}

export interface DurableWriteCoordinatorOptions {
  readonly maxQueueLength?: number;
  readonly maxTrackedPayloadBytes?: number;
}

const DEFAULT_MAX_QUEUE_LENGTH = 64;
const MAX_MAX_QUEUE_LENGTH = 1000;
const DEFAULT_MAX_TRACKED_PAYLOAD_BYTES = 64 * 1024 * 1024;
const MAX_MAX_TRACKED_PAYLOAD_BYTES = 256 * 1024 * 1024;

function normalizeMaxQueueLength(value: unknown): number {
  if (value === undefined) return DEFAULT_MAX_QUEUE_LENGTH;
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 0 ||
    value > MAX_MAX_QUEUE_LENGTH
  ) {
    throw new CoordinatorAdmissionError("INVALID_REQUEST");
  }
  return value;
}

function normalizeMaxTrackedPayloadBytes(value: unknown): number {
  if (value === undefined) return DEFAULT_MAX_TRACKED_PAYLOAD_BYTES;
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 0 ||
    value > MAX_MAX_TRACKED_PAYLOAD_BYTES
  ) {
    throw new CoordinatorAdmissionError("INVALID_REQUEST");
  }
  return value;
}

function monotonicNow(): number {
  try {
    if (typeof performance !== "undefined" && typeof performance.now === "function") {
      return performance.now();
    }
  } catch {
    // fall through to Date.now
  }
  return Date.now();
}

interface PendingEntry {
  readonly op: TypedStorageOperation;
  readonly options: CoordinatorDispatchOptions;
  readonly resolve: (result: CoordinatorResult) => void;
  readonly promise: Promise<CoordinatorResult>;
  state: "PENDING" | "ACTIVE" | "SETTLED";
  callerSettled: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  deadline: number | null;
  abortHandler: (() => void) | null;
  signal: AbortSignal | null;
  fingerprint: string;
  tracked: boolean;
  payloadBytes: number;
}

interface InFlightIdentity {
  readonly operationId: string;
  readonly fingerprint: string;
  count: number;
}

function operationFingerprint(op: TypedStorageOperation): string {
  return [
    op.operationId,
    op.idempotencyKey,
    op.requestHash,
    op.kind,
    op.scopeId,
    op.key,
  ].join("\u0000");
}

function notDispatchedResult(
  operationId: string,
  reasonCode: "STOPPED" | "COORDINATOR_HALTED",
): CoordinatorResult {
  return Object.freeze({
    transport: "NOT_DISPATCHED" as const,
    operationId,
    reasonCode,
  });
}

export class DefaultDurableWriteCoordinator implements DurableWriteCoordinator {
  private readonly broker: WriteBrokerPort;
  private readonly maxQueueLength: number;
  private readonly maxTrackedPayloadBytes: number;
  private trackedPayloadBytes = 0;
  private activeEntry: PendingEntry | null = null;
  private halted = false;
  private stopped = false;
  private readonly pending: PendingEntry[] = [];
  private readonly idleWaiters: Array<() => void> = [];
  private readonly inFlightById = new Map<string, InFlightIdentity>();
  private readonly inFlightByKey = new Map<string, InFlightIdentity>();

  constructor(broker: WriteBrokerPort, options?: DurableWriteCoordinatorOptions) {
    if (
      broker === null ||
      typeof broker !== "object" ||
      typeof broker.submit !== "function"
    ) {
      throw new CoordinatorAdmissionError("INVALID_REQUEST");
    }
    this.broker = broker;
    this.maxQueueLength = normalizeMaxQueueLength(options?.maxQueueLength);
    this.maxTrackedPayloadBytes = normalizeMaxTrackedPayloadBytes(
      options?.maxTrackedPayloadBytes,
    );
  }

  dispatch(
    rawOp: TypedStorageOperation,
    rawOptions?: CoordinatorDispatchOptions,
  ): Promise<CoordinatorResult> {
    try {
      if (this.stopped || this.halted) {
        const earlyId = extractCanonicalOperationId(rawOp);
        if (earlyId !== null) {
          return Promise.resolve(
            notDispatchedResult(
              earlyId,
              this.stopped ? "STOPPED" : "COORDINATOR_HALTED",
            ),
          );
        }
      }

      let validated: ValidatedCoordinatorOperation;
      let options: CoordinatorDispatchOptions;
      try {
        validated = validateCoordinatorOperationWithLimit(
          rawOp,
          this.maxTrackedPayloadBytes,
        );
        options = validateDispatchOptions(rawOptions);
      } catch (error) {
        return Promise.reject(
          error instanceof CoordinatorAdmissionError
            ? error
            : new CoordinatorAdmissionError("INVALID_REQUEST"),
        );
      }
      const op = validated.operation;
      const payloadBytes = validated.payloadBytes;

      if (this.stopped) {
        return Promise.resolve(notDispatchedResult(op.operationId, "STOPPED"));
      }
      if (this.halted) {
        return Promise.resolve(
          notDispatchedResult(op.operationId, "COORDINATOR_HALTED"),
        );
      }
      if (options.signal && isAbortSignalAborted(options.signal)) {
        return Promise.resolve(
          Object.freeze({
            transport: "NOT_DISPATCHED" as const,
            operationId: op.operationId,
            reasonCode: "SIGNAL_ALREADY_ABORTED" as const,
          }),
        );
      }
      if (options.timeoutMs === 0) {
        return Promise.resolve(
          Object.freeze({
            transport: "NOT_DISPATCHED" as const,
            operationId: op.operationId,
            reasonCode: "TIMEOUT_BEFORE_DISPATCH" as const,
          }),
        );
      }
      if (payloadBytes > this.maxTrackedPayloadBytes) {
        return Promise.reject(new CoordinatorAdmissionError("PAYLOAD_TOO_LARGE"));
      }
      if (
        (this.activeEntry !== null &&
          this.pending.length >= this.maxQueueLength) ||
        this.trackedPayloadBytes + payloadBytes > this.maxTrackedPayloadBytes
      ) {
        return Promise.reject(new CoordinatorAdmissionError("QUEUE_FULL"));
      }

      const fingerprint = operationFingerprint(op);
      const sameId = this.inFlightById.get(op.operationId);
      if (sameId && sameId.fingerprint !== fingerprint) {
        return Promise.reject(
          new CoordinatorAdmissionError("DUPLICATE_OPERATION_ID"),
        );
      }
      const sameKey = this.inFlightByKey.get(op.idempotencyKey);
      if (
        sameKey &&
        (sameKey.operationId !== op.operationId ||
          sameKey.fingerprint !== fingerprint)
      ) {
        return Promise.reject(new CoordinatorAdmissionError("IDEMPOTENCY_CONFLICT"));
      }

      let resolve!: (result: CoordinatorResult) => void;
      const promise = new Promise<CoordinatorResult>((res) => {
        resolve = res;
      });
      const deadline =
        options.timeoutMs !== undefined && options.timeoutMs > 0
          ? monotonicNow() + options.timeoutMs
          : null;
      const entry: PendingEntry = {
        op,
        options,
        resolve,
        promise,
        state: "PENDING",
        callerSettled: false,
        timer: null,
        deadline,
        abortHandler: null,
        signal: options.signal ?? null,
        fingerprint,
        tracked: false,
        payloadBytes,
      };

      try {
        if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
          entry.timer = setTimeout(() => {
            this.onTimeout(entry);
          }, options.timeoutMs);
        }
        if (entry.signal) {
          const handler = (): void => {
            if (entry.state === "PENDING") {
              this.onAbort(entry);
              return;
            }
            queueMicrotask(() => {
              this.onAbort(entry);
            });
          };
          entry.abortHandler = handler;
          addAbortSignalListener(entry.signal, handler);
          if (isAbortSignalAborted(entry.signal)) {
            this.onAbort(entry);
            return promise;
          }
        }
      } catch {
        this.clearEntryResources(entry);
        return Promise.reject(new CoordinatorAdmissionError("INVALID_REQUEST"));
      }

      if (entry.state !== "PENDING") return promise;
      this.trackEntry(entry);
      this.pending.push(entry);
      this.pump();
      return promise;
    } catch (error) {
      return Promise.reject(
        error instanceof CoordinatorAdmissionError
          ? error
          : new CoordinatorAdmissionError("INVALID_REQUEST"),
      );
    }
  }

  whenIdle(): Promise<void> {
    if (!this.activeEntry && this.pending.length === 0) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.idleWaiters.push(resolve);
    });
  }

  stopNewDispatch(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.rejectAllPending("STOPPED");
    this.notifyIdle();
  }

  status(): CoordinatorStatus {
    return Object.freeze({
      active: this.activeEntry !== null,
      halted: this.halted,
      stopped: this.stopped,
      pending: this.pending.length,
    });
  }

  private pump(): void {
    if (this.activeEntry || this.halted || this.stopped) {
      this.notifyIdle();
      return;
    }
    while (this.pending.length > 0) {
      const entry = this.pending.shift()!;
      if (entry.deadline !== null && monotonicNow() >= entry.deadline) {
        this.settleNotDispatched(entry, "TIMEOUT_BEFORE_DISPATCH");
        continue;
      }
      this.startEntry(entry);
      return;
    }
    this.notifyIdle();
  }

  private startEntry(entry: PendingEntry): void {
    entry.state = "ACTIVE";
    this.activeEntry = entry;

    let submission: Promise<StorageResult>;
    let syncThrew = false;
    try {
      submission = Promise.resolve(this.broker.submit(entry.op));
    } catch (error) {
      syncThrew = true;
      submission = Promise.reject(error);
    }

    submission
      .then(
        (storageResult) => {
          try {
            this.onBrokerResolved(entry, storageResult);
          } catch {
            this.handleBrokerHandlerCrash(entry);
          }
        },
        () => {
          try {
            this.onBrokerRejected(entry, syncThrew);
          } catch {
            this.handleBrokerHandlerCrash(entry);
          }
        },
      )
      .catch(() => {
        this.handleBrokerHandlerCrash(entry);
      });
  }

  private handleBrokerHandlerCrash(entry: PendingEntry): void {
    if (entry.state === "SETTLED") return;
    try {
      this.finishBroker(entry, () => {
        this.halted = true;
        this.rejectAllPending("COORDINATOR_HALTED");
        this.resolveIndeterminate(entry, "INVALID_STORAGE_RESULT");
      });
    } catch {
      // Last-resort fail-safe: never leave the coordinator permanently active.
      try {
        this.clearEntryResources(entry);
      } catch {
        // ignore cleanup error
      }
      this.untrackEntry(entry);
      entry.state = "SETTLED";
      this.activeEntry = null;
      this.halted = false;
      this.resolveIndeterminate(entry, "INVALID_STORAGE_RESULT");
      try {
        this.rejectAllPending("COORDINATOR_HALTED");
      } catch {
        // ignore
      }
      this.notifyIdle();
    }
  }

  private onBrokerResolved(entry: PendingEntry, storageResult: StorageResult): void {
    let reason: string | null = "INVALID_STORAGE_RESULT";
    let resolvedSnapshot: StorageResult | null = null;
    try {
      const outcome = snapshotStorageResult(storageResult, entry.op.operationId);
      reason = outcome.reason;
      resolvedSnapshot = outcome.snapshot;
    } catch {
      reason = "INVALID_STORAGE_RESULT";
      resolvedSnapshot = null;
    }
    if (reason === null && resolvedSnapshot === null) {
      reason = "INVALID_STORAGE_RESULT";
    }

    this.finishBroker(entry, () => {
      if (reason !== null || resolvedSnapshot === null) {
        this.halted = true;
        this.rejectAllPending("COORDINATOR_HALTED");
        this.resolveIndeterminate(entry, reason ?? "INVALID_STORAGE_RESULT");
      } else if (!entry.callerSettled) {
        entry.callerSettled = true;
        entry.resolve(
          Object.freeze({
            transport: "RESOLVED" as const,
            storageResult: resolvedSnapshot,
          }),
        );
      }
    });
  }

  private onBrokerRejected(entry: PendingEntry, syncThrew: boolean): void {
    this.finishBroker(entry, () => {
      this.halted = true;
      this.rejectAllPending("COORDINATOR_HALTED");
      this.resolveIndeterminate(
        entry,
        syncThrew ? "EXECUTOR_THREW" : "EXECUTOR_REJECTED",
      );
    });
  }

  private finishBroker(entry: PendingEntry, action: () => void): void {
    try {
      try {
        this.clearEntryResources(entry);
      } catch {
        // cleanup is best-effort and must not block settlement
      }
      this.untrackEntry(entry);
      entry.state = "SETTLED";
      this.activeEntry = null;
      try {
        action();
      } catch {
        if (!entry.callerSettled) {
          this.resolveIndeterminate(entry, "INVALID_STORAGE_RESULT");
        }
        this.rejectAllPending("COORDINATOR_HALTED");
      }
    } finally {
      this.halted = false;
      try {
        this.pump();
      } catch {
        this.activeEntry = null;
        this.notifyIdle();
      }
    }
  }

  private onTimeout(entry: PendingEntry): void {
    if (entry.state === "PENDING") {
      this.removePending(entry);
      this.settleNotDispatched(entry, "TIMEOUT_BEFORE_DISPATCH");
      this.pump();
      return;
    }
    if (entry.state !== "ACTIVE") return;
    this.clearEntryResources(entry);
    this.halted = true;
    this.rejectAllPending("COORDINATOR_HALTED");
    this.resolveIndeterminate(entry, "TIMEOUT_AFTER_DISPATCH");
  }

  private onAbort(entry: PendingEntry): void {
    if (entry.state === "PENDING") {
      this.removePending(entry);
      this.settleNotDispatched(entry, "SIGNAL_ALREADY_ABORTED");
      this.pump();
      return;
    }
    if (entry.state !== "ACTIVE") return;
    this.clearEntryResources(entry);
    this.halted = true;
    this.rejectAllPending("COORDINATOR_HALTED");
    this.resolveIndeterminate(entry, "SIGNAL_ABORTED_AFTER_DISPATCH");
  }

  private resolveIndeterminate(entry: PendingEntry, reasonCode: string): void {
    if (entry.callerSettled) return;
    entry.callerSettled = true;
    entry.resolve(
      Object.freeze({
        transport: "INDETERMINATE" as const,
        operationId: entry.op.operationId,
        reasonCode,
      }),
    );
  }

  private trackEntry(entry: PendingEntry): void {
    if (entry.tracked) return;
    entry.tracked = true;
    this.trackedPayloadBytes += entry.payloadBytes;
    const byId = this.inFlightById.get(entry.op.operationId);
    if (byId) {
      byId.count++;
    } else {
      this.inFlightById.set(entry.op.operationId, {
        operationId: entry.op.operationId,
        fingerprint: entry.fingerprint,
        count: 1,
      });
    }
    const byKey = this.inFlightByKey.get(entry.op.idempotencyKey);
    if (byKey) {
      byKey.count++;
    } else {
      this.inFlightByKey.set(entry.op.idempotencyKey, {
        operationId: entry.op.operationId,
        fingerprint: entry.fingerprint,
        count: 1,
      });
    }
  }

  private untrackEntry(entry: PendingEntry): void {
    if (!entry.tracked) return;
    entry.tracked = false;
    this.trackedPayloadBytes -= entry.payloadBytes;
    if (this.trackedPayloadBytes < 0) this.trackedPayloadBytes = 0;
    const byId = this.inFlightById.get(entry.op.operationId);
    if (byId) {
      byId.count--;
      if (byId.count <= 0) this.inFlightById.delete(entry.op.operationId);
    }
    const byKey = this.inFlightByKey.get(entry.op.idempotencyKey);
    if (byKey) {
      byKey.count--;
      if (byKey.count <= 0) this.inFlightByKey.delete(entry.op.idempotencyKey);
    }
  }

  private clearEntryResources(entry: PendingEntry): void {
    if (entry.timer !== null) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    if (entry.signal && entry.abortHandler) {
      const handler = entry.abortHandler;
      entry.abortHandler = null;
      removeAbortSignalListener(entry.signal, handler);
    }
  }

  private removePending(entry: PendingEntry): void {
    const index = this.pending.indexOf(entry);
    if (index >= 0) this.pending.splice(index, 1);
  }

  private rejectAllPending(
    reasonCode: "STOPPED" | "COORDINATOR_HALTED",
  ): void {
    const rejected = this.pending.splice(0, this.pending.length);
    for (const entry of rejected) {
      this.settleNotDispatched(entry, reasonCode);
    }
  }

  private settleNotDispatched(
    entry: PendingEntry,
    reasonCode:
      | "STOPPED"
      | "COORDINATOR_HALTED"
      | "SIGNAL_ALREADY_ABORTED"
      | "TIMEOUT_BEFORE_DISPATCH",
  ): void {
    if (entry.state !== "PENDING") return;
    this.clearEntryResources(entry);
    this.untrackEntry(entry);
    entry.state = "SETTLED";
    entry.callerSettled = true;
    entry.resolve(
      Object.freeze({
        transport: "NOT_DISPATCHED" as const,
        operationId: entry.op.operationId,
        reasonCode,
      }),
    );
  }

  private notifyIdle(): void {
    if (this.activeEntry || this.pending.length > 0) return;
    while (this.idleWaiters.length > 0) {
      const resolve = this.idleWaiters.shift()!;
      resolve();
    }
  }
}

export function createDurableWriteCoordinator(
  broker: WriteBrokerPort,
  options?: DurableWriteCoordinatorOptions,
): DurableWriteCoordinator {
  return new DefaultDurableWriteCoordinator(broker, options);
}
