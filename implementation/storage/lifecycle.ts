/**
 * Minimal lifecycle/composition wrapper around the canonical B.1 coordinator.
 *
 * Writer-session ownership stays at the composition boundary: this wrapper
 * calls WriterSessionReleasePort.releaseWriterSession() only after whenIdle()
 * has resolved (active settled and pending queue empty). The coordinator itself
 * never acquires or releases the writer lock. This narrow port is a deliberate
 * subset of the future canonical B.1 StorageLifecyclePort, not a replacement.
 */

import {
  DefaultDurableWriteCoordinator,
  type WriteBrokerPort,
  type DurableWriteCoordinatorOptions,
} from "./coordinator";
import { CoordinatorAdmissionError } from "./errors";
import {
  extractCanonicalOperationId,
  validateCoordinatorOperation,
} from "./validation";
import type {
  CoordinatorDispatchOptions,
  CoordinatorResult,
  CoordinatorStatus,
  DurableWriteCoordinator,
  TypedStorageOperation,
} from "./types";

export type CoordinatorLifecycleState =
  | "CREATED"
  | "STARTING"
  | "RUNNING"
  | "DRAINING"
  | "STOPPED"
  | "HALTED";

export interface WriterSessionReleasePort {
  releaseWriterSession(): Promise<void> | void;
}

export interface CoordinatorLifecycleOptions
  extends DurableWriteCoordinatorOptions {
  readonly lifecyclePort: WriterSessionReleasePort;
  readonly preStartCheck?: () => Promise<void> | void;
}

type InternalLifecycleState =
  | "CREATED"
  | "STARTING"
  | "RUNNING"
  | "DRAINING"
  | "STOPPED"
  | "HALTED";

function notDispatched(
  operationId: string,
  reasonCode: "STOPPED" | "COORDINATOR_HALTED",
): CoordinatorResult {
  return Object.freeze({
    transport: "NOT_DISPATCHED" as const,
    operationId,
    reasonCode,
  });
}

export class DurableWriteCoordinatorLifecycle implements DurableWriteCoordinator {
  private readonly coordinator: DefaultDurableWriteCoordinator;
  private readonly lifecyclePort: WriterSessionReleasePort;
  private readonly preStartCheck: (() => Promise<void> | void) | null;
  private state: InternalLifecycleState = "CREATED";
  private startedEver = false;
  private stopRequested = false;
  private startPromise: Promise<void> | null = null;
  private shutdownPromise: Promise<void> | null = null;

  constructor(
    broker: WriteBrokerPort,
    options: CoordinatorLifecycleOptions,
  ) {
    if (
      options === null ||
      typeof options !== "object" ||
      options.lifecyclePort === null ||
      typeof options.lifecyclePort !== "object" ||
      typeof options.lifecyclePort.releaseWriterSession !== "function"
    ) {
      throw new CoordinatorAdmissionError("INVALID_REQUEST");
    }
    if (
      options.preStartCheck !== undefined &&
      typeof options.preStartCheck !== "function"
    ) {
      throw new CoordinatorAdmissionError("INVALID_REQUEST");
    }
    this.coordinator = new DefaultDurableWriteCoordinator(broker, {
      ...(options.maxQueueLength === undefined
        ? {}
        : { maxQueueLength: options.maxQueueLength }),
      ...(options.maxTrackedPayloadBytes === undefined
        ? {}
        : { maxTrackedPayloadBytes: options.maxTrackedPayloadBytes }),
    });
    this.lifecyclePort = options.lifecyclePort;
    this.preStartCheck = options.preStartCheck ?? null;
  }

  start(): Promise<void> {
    if (this.state !== "CREATED") {
      return Promise.reject(new CoordinatorAdmissionError("INVALID_TRANSITION"));
    }
    this.state = "STARTING";
    let resolveStart!: () => void;
    let rejectStart!: (reason: unknown) => void;
    const startPromise = new Promise<void>((resolve, reject) => {
      resolveStart = resolve;
      rejectStart = reject;
    });
    // Assign before invoking the callback so synchronous reentrant shutdown()
    // attaches to the real start outcome rather than resolving early.
    this.startPromise = startPromise;
    void (async (): Promise<void> => {
      try {
        if (this.preStartCheck) {
          await this.preStartCheck();
        }
      } catch {
        this.state = "HALTED";
        rejectStart(new CoordinatorAdmissionError("SYSTEM_NOT_READY"));
        return;
      }
      this.startedEver = true;
      this.state = this.stopRequested ? "DRAINING" : "RUNNING";
      resolveStart();
    })();
    return startPromise;
  }

  shutdown(): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    if (this.state === "STOPPED") {
      this.shutdownPromise = Promise.resolve();
      return this.shutdownPromise;
    }
    if (this.state === "CREATED") {
      this.coordinator.stopNewDispatch();
      this.state = "STOPPED";
      this.shutdownPromise = Promise.resolve();
      return this.shutdownPromise;
    }
    if (this.state === "STARTING") {
      this.stopRequested = true;
      this.coordinator.stopNewDispatch();
      const startPromise = this.startPromise;
      this.shutdownPromise = startPromise
        ? startPromise.then(
            () => this.finishShutdown(),
            () => {
              this.coordinator.stopNewDispatch();
              this.state = "STOPPED";
            },
          )
        : Promise.reject(new CoordinatorAdmissionError("INTERNAL_ERROR"));
      return this.shutdownPromise;
    }
    if (this.state === "HALTED" && !this.startedEver) {
      this.coordinator.stopNewDispatch();
      this.state = "STOPPED";
      this.shutdownPromise = Promise.resolve();
      return this.shutdownPromise;
    }

    this.coordinator.stopNewDispatch();
    this.state = "DRAINING";
    this.shutdownPromise = this.finishShutdown();
    return this.shutdownPromise;
  }

  dispatch(
    rawOp: TypedStorageOperation,
    rawOptions?: CoordinatorDispatchOptions,
  ): Promise<CoordinatorResult> {
    try {
      const state = this.lifecycleState();
      if (state === "CREATED" || state === "STARTING") {
        return Promise.reject(new CoordinatorAdmissionError("SYSTEM_NOT_READY"));
      }
      if (state === "RUNNING") {
        // Single validation/snapshot copy in the canonical coordinator.
        return this.coordinator.dispatch(rawOp, rawOptions);
      }

      const reasonCode: "STOPPED" | "COORDINATOR_HALTED" =
        state === "HALTED" && !this.coordinator.status().stopped
          ? "COORDINATOR_HALTED"
          : "STOPPED";
      const earlyId = extractCanonicalOperationId(rawOp);
      if (earlyId !== null) {
        return Promise.resolve(notDispatched(earlyId, reasonCode));
      }
      try {
        const op = validateCoordinatorOperation(rawOp);
        return Promise.resolve(notDispatched(op.operationId, reasonCode));
      } catch (error) {
        return Promise.reject(
          error instanceof CoordinatorAdmissionError
            ? error
            : new CoordinatorAdmissionError("INVALID_REQUEST"),
        );
      }
    } catch (error) {
      return Promise.reject(
        error instanceof CoordinatorAdmissionError
          ? error
          : new CoordinatorAdmissionError("INVALID_REQUEST"),
      );
    }
  }

  whenIdle(): Promise<void> {
    return this.coordinator.whenIdle();
  }

  stopNewDispatch(): void {
    this.coordinator.stopNewDispatch();
    if (this.state === "CREATED") {
      this.state = "STOPPED";
    } else if (this.state === "STARTING") {
      this.stopRequested = true;
    } else if (this.state === "RUNNING") {
      this.state = "DRAINING";
    }
  }

  status(): CoordinatorStatus {
    return this.coordinator.status();
  }

  lifecycleState(): CoordinatorLifecycleState {
    const status = this.coordinator.status();
    if (
      (this.state === "RUNNING" || this.state === "DRAINING") &&
      status.halted
    ) {
      return "HALTED";
    }
    return this.state;
  }

  private async finishShutdown(): Promise<void> {
    this.coordinator.stopNewDispatch();
    this.state = "DRAINING";
    await this.coordinator.whenIdle();
    try {
      await this.lifecyclePort.releaseWriterSession();
    } catch {
      this.state = "HALTED";
      throw new CoordinatorAdmissionError("INTERNAL_ERROR");
    }
    this.state = "STOPPED";
  }
}
