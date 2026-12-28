import { SqliteMetadataError, mapSqliteError, wrapCallbackError } from "./errors";

export interface SqlExecutor {
  exec(sql: string): void;
}

export type TransactionState =
  | "IDLE"
  | "ACTIVE"
  | "COMMITTED"
  | "ROLLED_BACK"
  | "UNKNOWN";

export type TransactionOutcome<T> =
  | { readonly status: "COMMITTED"; readonly value: T }
  | { readonly status: "ROLLED_BACK"; readonly error: SqliteMetadataError }
  | {
      readonly status: "UNKNOWN";
      readonly error: SqliteMetadataError;
      readonly reason: "COMMIT_FAILED" | "ROLLBACK_FAILED";
      readonly callbackError?: SqliteMetadataError;
    };

export interface TransactionContext {
  readonly state: "ACTIVE";
  readonly token: object;
}

const BEGIN_SQL = "BEGIN IMMEDIATE";
const COMMIT_SQL = "COMMIT";
const ROLLBACK_SQL = "ROLLBACK";

function isThenable(value: unknown): boolean {
  if (value === null) return false;
  const t = typeof value;
  if (t !== "object" && t !== "function") return false;
  return typeof (value as { then?: unknown }).then === "function";
}

/**
 * Explicit transaction boundary manager over a minimal executor.
 *
 * - BEGIN IMMEDIATE only; nested transactions are rejected before SQL.
 * - COMMIT failure => UNKNOWN + poisoned connection; NO automatic ROLLBACK,
 *   NO automatic retry/replay, NO ABORTED claim.
 * - Callback failure (including async/thenable return) => ROLLBACK;
 *   ROLLBACK failure => UNKNOWN + poisoned.
 * - Each transaction has a unique token; leaked handles from an earlier
 *   transaction are rejected even while a later transaction is active.
 */
export class TransactionEngine {
  private _state: TransactionState = "IDLE";
  private _token: object | null = null;
  private readonly executor: SqlExecutor;

  constructor(executor: SqlExecutor) {
    this.executor = executor;
  }

  get state(): TransactionState {
    return this._state;
  }

  get isPoisoned(): boolean {
    return this._state === "UNKNOWN";
  }

  get activeToken(): object | null {
    return this._state === "ACTIVE" ? this._token : null;
  }

  run<T>(fn: (ctx: TransactionContext) => T): TransactionOutcome<T> {
    if (this._state === "ACTIVE") {
      throw new SqliteMetadataError("INVALID_REQUEST", "NESTED_TRANSACTION");
    }
    if (this._state === "UNKNOWN") {
      throw new SqliteMetadataError("RECOVERY_REQUIRED", "CONNECTION_POISONED");
    }
    try {
      this.executor.exec(BEGIN_SQL);
    } catch (e) {
      throw mapSqliteError(e);
    }
    this._state = "ACTIVE";
    const token = Object.freeze({});
    this._token = token;
    const ctx: TransactionContext = Object.freeze({ state: "ACTIVE" as const, token });

    let value: T;
    try {
      value = fn(ctx);
      if (isThenable(value)) {
        try {
          void Promise.resolve(value).catch(() => {
            // consume rejected async callback promise; callback is rejected
          });
        } catch {
          // ignore thenable access errors after rejection
        }
        throw new SqliteMetadataError("INVALID_REQUEST", "ASYNC_CALLBACK_NOT_ALLOWED");
      }
    } catch (e) {
      const callbackError = wrapCallbackError(e);
      this._token = null;
      try {
        this.executor.exec(ROLLBACK_SQL);
      } catch {
        this._state = "UNKNOWN";
        return Object.freeze({
          status: "UNKNOWN" as const,
          error: new SqliteMetadataError("STORAGE_IO_ERROR", "ROLLBACK_FAILED"),
          reason: "ROLLBACK_FAILED" as const,
          callbackError,
        });
      }
      this._state = "ROLLED_BACK";
      return Object.freeze({ status: "ROLLED_BACK" as const, error: callbackError });
    }

    this._token = null;
    try {
      this.executor.exec(COMMIT_SQL);
    } catch (e) {
      // The commit result is ambiguous: it may or may not have been applied.
      // Never auto-rollback, never auto-retry, never report ABORTED.
      this._state = "UNKNOWN";
      return Object.freeze({
        status: "UNKNOWN" as const,
        error: mapSqliteError(e),
        reason: "COMMIT_FAILED" as const,
      });
    }
    this._state = "COMMITTED";
    return Object.freeze({ status: "COMMITTED" as const, value });
  }
}
