import { makeCoreError, type CoreErrorCode } from "../src/types";

const NEUTRAL_MESSAGES: Partial<Record<CoreErrorCode, string>> = Object.freeze({
  QUEUE_FULL: "Coordinator queue capacity is exhausted.",
  INVALID_TRANSITION: "Coordinator state transition is not allowed.",
  INTERNAL_ERROR: "Coordinator internal error.",
});

/**
 * Local admission/control-plane rejection. It reuses existing Phase 4B.1
 * CoreError code/retryable taxonomy for pre-admission failures only; durable
 * outcomes remain canonical StorageResult values and are never represented by
 * this error. Messages are static and stack paths are intentionally omitted.
 */
export class CoordinatorAdmissionError extends Error {
  readonly code: CoreErrorCode;
  readonly retryable: boolean;

  constructor(code: CoreErrorCode) {
    const core = makeCoreError(code);
    super(NEUTRAL_MESSAGES[code] ?? core.message);
    this.name = "CoordinatorAdmissionError";
    this.code = core.code;
    this.retryable = core.retryable;
    this.stack = `${this.name}: ${this.message}`;
  }
}
