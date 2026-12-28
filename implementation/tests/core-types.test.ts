import { describe, expect, test } from "bun:test";
import {
  CORE_ERROR_CODES,
  DISABLED_CAPABILITIES,
  PERMISSION_LEVELS,
  RUNTIME_TEMPLATES,
  SCHEDULER_STATES,
  makeCoreError,
} from "../src/types";

describe("Core types and constants", () => {
  test("permission hierarchy is explicit and ordered", () => {
    expect(PERMISSION_LEVELS).toEqual([
      "READ",
      "PLAN",
      "SANDBOX_WRITE",
      "PROJECT_WRITE",
      "PRODUCTION",
    ]);
  });

  test("scheduler exposes the eight explicit states", () => {
    expect(SCHEDULER_STATES).toEqual([
      "QUEUED",
      "VALIDATING",
      "AUTHORIZED",
      "RUNNING",
      "COMPLETED",
      "FAILED",
      "CANCELLED",
      "REJECTED",
    ]);
  });

  test("runtime templates are the seven approved templates", () => {
    expect(RUNTIME_TEMPLATES).toEqual([
      "org-chief-orchestrator",
      "org-chief-auditor",
      "org-department-lead",
      "org-engineer",
      "org-auditor-technical",
      "org-auditor-security",
      "org-auditor-integration",
    ]);
  });

  test("disabled capabilities include exec, vault and both approval channels", () => {
    expect(DISABLED_CAPABILITIES).toEqual([
      "EXEC",
      "VAULT_ACCESS",
      "HUMAN_APPROVAL",
      "EXTERNAL_APPROVAL",
    ]);
  });

  test("every CoreErrorCode has a non-empty static safe message", () => {
    expect(CORE_ERROR_CODES.length).toBeGreaterThan(20);
    for (const code of CORE_ERROR_CODES) {
      const err = makeCoreError(code);
      expect(err.code).toBe(code);
      expect(err.message.length).toBeGreaterThan(0);
      expect(err.retryable).toBe(false);
      expect(Object.isFrozen(err)).toBe(true);
    }
  });
});
