/**
 * Internal PermissionGuard — Phase 4B.1.
 *
 * This is a Core-owned policy checker, not a Plugin hook and not an OS
 * security boundary. It never derives authority from operation payload,
 * session metadata, profile strings, model output or user-supplied
 * approval-like fields. Authorization is a pure function of:
 *   - a strictly validated OperationRequest (operation type/id/level/scope),
 *   - Core-owned fixed operation policy,
 *   - Core-owned system state and explicit test-sandbox scope.
 */

import {
  DISABLED_CAPABILITIES,
  PERMISSION_LEVELS,
  SYSTEM_STATES,
  makeCoreError,
  type CoreError,
  type CoreErrorCode,
  type DisabledCapability,
  type OperationType,
  type PermissionDecision,
  type PermissionLevel,
  type SystemState,
} from "./types";
import { validateOperationRequest } from "./validation";

export interface PermissionGuardConfig {
  readonly systemState: SystemState;
  readonly testSandboxScopeId?: string;
}

interface CapabilityStatus {
  readonly available: false;
  readonly code: CoreErrorCode;
}

interface OperationPolicy {
  readonly requiredLevel: PermissionLevel;
  readonly scopeKind: "core" | "test_sandbox" | "none";
  readonly disabledCode: CoreErrorCode | null;
}

const OPERATION_POLICY: Readonly<Record<OperationType, OperationPolicy>> =
  Object.freeze({
    CORE_READ: {
      requiredLevel: "READ",
      scopeKind: "core",
      disabledCode: null,
    },
    CORE_PLAN: {
      requiredLevel: "PLAN",
      scopeKind: "core",
      disabledCode: null,
    },
    SANDBOX_WRITE_TEST: {
      requiredLevel: "SANDBOX_WRITE",
      scopeKind: "test_sandbox",
      disabledCode: null,
    },
    PROJECT_WRITE_OPERATION: {
      requiredLevel: "PROJECT_WRITE",
      scopeKind: "none",
      disabledCode: "LEVEL_DISABLED_IN_PLUGIN_FIRST",
    },
    PRODUCTION_WRITE_OPERATION: {
      requiredLevel: "PRODUCTION",
      scopeKind: "none",
      disabledCode: "LEVEL_DISABLED_IN_PLUGIN_FIRST",
    },
    VAULT_ACCESS_OPERATION: {
      requiredLevel: "PRODUCTION",
      scopeKind: "none",
      disabledCode: "VAULT_ACCESS_DISABLED",
    },
    EXEC_COMMAND: {
      requiredLevel: "SANDBOX_WRITE",
      scopeKind: "none",
      disabledCode: "EXEC_DISABLED",
    },
    HUMAN_APPROVAL_REQUEST: {
      requiredLevel: "SANDBOX_WRITE",
      scopeKind: "none",
      disabledCode: "HUMAN_CHANNEL_UNAVAILABLE",
    },
    EXTERNAL_APPROVAL_REQUEST: {
      requiredLevel: "PRODUCTION",
      scopeKind: "none",
      disabledCode: "EXTERNAL_APPROVAL_UNAVAILABLE",
    },
  });

const CAPABILITY_STATUS: Readonly<Record<DisabledCapability, CapabilityStatus>> =
  Object.freeze({
    EXEC: Object.freeze({ available: false, code: "EXEC_DISABLED" }),
    VAULT_ACCESS: Object.freeze({
      available: false,
      code: "VAULT_ACCESS_DISABLED",
    }),
    HUMAN_APPROVAL: Object.freeze({
      available: false,
      code: "HUMAN_CHANNEL_UNAVAILABLE",
    }),
    EXTERNAL_APPROVAL: Object.freeze({
      available: false,
      code: "EXTERNAL_APPROVAL_UNAVAILABLE",
    }),
  });

const CORE_SCOPE_ID = "core";
const SCOPE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;
const SYSTEM_STATE_SET = new Set<string>(SYSTEM_STATES);
const CAPABILITY_SET = new Set<string>(DISABLED_CAPABILITIES);

function isValidTestScope(input: unknown): input is string {
  return (
    typeof input === "string" &&
    input.length > 0 &&
    input.length <= 100 &&
    input !== CORE_SCOPE_ID &&
    SCOPE_ID_RE.test(input)
  );
}

export class PermissionGuard {
  private configuredSystemState: unknown;
  private readonly testSandboxScopeId: string | null;
  private readonly frozenEnabledLevels: readonly PermissionLevel[];

  constructor(config: PermissionGuardConfig) {
    const rawConfig: unknown = config;
    let state: unknown = "INVALID";
    let scopeId: string | null = null;
    try {
      if (
        rawConfig !== null &&
        typeof rawConfig === "object" &&
        !Array.isArray(rawConfig)
      ) {
        const candidateState = (rawConfig as { systemState?: unknown })
          .systemState;
        const candidateScope = (rawConfig as { testSandboxScopeId?: unknown })
          .testSandboxScopeId;
        state = candidateState;
        scopeId = isValidTestScope(candidateScope) ? candidateScope : null;
      }
    } catch {
      state = "INVALID";
      scopeId = null;
    }
    this.configuredSystemState = state;
    this.testSandboxScopeId = scopeId;
    const levels: PermissionLevel[] = ["READ", "PLAN"];
    if (this.testSandboxScopeId !== null) levels.push("SANDBOX_WRITE");
    this.frozenEnabledLevels = Object.freeze(levels);
  }

  /**
   * Core-internal state transition hook. Unknown/invalid values are stored
   * as-is and fail closed in evaluate(); callers cannot grant authority here.
   */
  setSystemState(state: SystemState): void {
    this.configuredSystemState = state;
  }

  enabledLevels(): readonly PermissionLevel[] {
    return this.frozenEnabledLevels;
  }

  isLevelEnabled(level: unknown): boolean {
    return (
      typeof level === "string" &&
      this.frozenEnabledLevels.includes(level as PermissionLevel)
    );
  }

  capabilityStatus(capability: DisabledCapability): CapabilityStatus {
    if (
      typeof capability !== "string" ||
      !CAPABILITY_SET.has(capability)
    ) {
      return Object.freeze({
        available: false,
        code: "INTERNAL_ERROR" as CoreErrorCode,
      });
    }
    return CAPABILITY_STATUS[capability];
  }

  evaluate(request: unknown): PermissionDecision {
    const stateValid =
      typeof this.configuredSystemState === "string" &&
      SYSTEM_STATE_SET.has(this.configuredSystemState);
    const reportedState: SystemState | "INVALID" = stateValid
      ? (this.configuredSystemState as SystemState)
      : "INVALID";

    const validation = validateOperationRequest(request);
    if (!validation.ok) {
      return this.deny(
        validation.error.code,
        null,
        null,
        null,
        null,
        reportedState,
        validation.error,
      );
    }
    const req = validation.value;

    if (!stateValid) {
      return this.deny(
        "INVALID_SYSTEM_STATE",
        req.operationId,
        req.operationType,
        req.requiredLevel,
        null,
        reportedState,
      );
    }

    const systemState = this.configuredSystemState as SystemState;
    if (systemState !== "READY") {
      return this.deny(
        "SYSTEM_NOT_READY",
        req.operationId,
        req.operationType,
        req.requiredLevel,
        null,
        reportedState,
      );
    }

    const effectiveLevel: PermissionLevel =
      this.testSandboxScopeId !== null ? "SANDBOX_WRITE" : "PLAN";
    const policy = OPERATION_POLICY[req.operationType];
    if (!policy) {
      return this.deny(
        "UNKNOWN_OPERATION",
        req.operationId,
        req.operationType,
        req.requiredLevel,
        effectiveLevel,
        reportedState,
      );
    }

    if (policy.requiredLevel !== req.requiredLevel) {
      return this.deny(
        "PERMISSION_LEVEL_MISMATCH",
        req.operationId,
        req.operationType,
        req.requiredLevel,
        effectiveLevel,
        reportedState,
      );
    }

    if (policy.disabledCode !== null) {
      return this.deny(
        policy.disabledCode,
        req.operationId,
        req.operationType,
        req.requiredLevel,
        effectiveLevel,
        reportedState,
      );
    }

    if (policy.scopeKind === "core") {
      if (req.scopeId !== CORE_SCOPE_ID) {
        return this.deny(
          "SCOPE_DENIED",
          req.operationId,
          req.operationType,
          req.requiredLevel,
          effectiveLevel,
          reportedState,
        );
      }
    } else if (policy.scopeKind === "test_sandbox") {
      if (
        this.testSandboxScopeId === null ||
        req.scopeId !== this.testSandboxScopeId
      ) {
        return this.deny(
          "SCOPE_DENIED",
          req.operationId,
          req.operationType,
          req.requiredLevel,
          effectiveLevel,
          reportedState,
        );
      }
    } else {
      return this.deny(
        "PERMISSION_DENIED",
        req.operationId,
        req.operationType,
        req.requiredLevel,
        effectiveLevel,
        reportedState,
      );
    }

    if (!this.isLevelEnabled(req.requiredLevel)) {
      return this.deny(
        "PERMISSION_DENIED",
        req.operationId,
        req.operationType,
        req.requiredLevel,
        effectiveLevel,
        reportedState,
      );
    }

    const requiredIndex = PERMISSION_LEVELS.indexOf(req.requiredLevel);
    const effectiveIndex = PERMISSION_LEVELS.indexOf(effectiveLevel);
    if (requiredIndex < 0 || effectiveIndex < 0 || requiredIndex > effectiveIndex) {
      return this.deny(
        "PERMISSION_DENIED",
        req.operationId,
        req.operationType,
        req.requiredLevel,
        effectiveLevel,
        reportedState,
      );
    }

    return Object.freeze({
      allowed: true,
      code: "ALLOWED" as const,
      operationId: req.operationId,
      operationType: req.operationType,
      requiredLevel: req.requiredLevel,
      effectiveLevel,
      systemState: reportedState,
      error: null,
    });
  }

  private deny(
    code: CoreErrorCode,
    operationId: string | null,
    operationType: OperationType | null,
    requiredLevel: PermissionLevel | null,
    effectiveLevel: PermissionLevel | null,
    systemState: SystemState | "INVALID",
    explicitError?: CoreError,
  ): PermissionDecision {
    return Object.freeze({
      allowed: false,
      code,
      operationId,
      operationType,
      requiredLevel,
      effectiveLevel,
      systemState,
      error: explicitError ?? makeCoreError(code),
    });
  }
}
