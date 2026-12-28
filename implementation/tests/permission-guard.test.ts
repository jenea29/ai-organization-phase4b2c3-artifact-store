import { describe, expect, test } from "bun:test";
import { PermissionGuard } from "../src/permissions";

const SANDBOX_SCOPE = "test-sandbox-001";

function guard(systemState: any = "READY", testSandboxScopeId: any = SANDBOX_SCOPE) {
  return new PermissionGuard({ systemState, testSandboxScopeId });
}

function request(overrides: Record<string, unknown> = {}) {
  return {
    operationId: "op-1001",
    operationType: "CORE_READ",
    requiredLevel: "READ",
    scopeId: "core",
    payload: {},
    ...overrides,
  };
}

function expectAllowed(decision: any) {
  expect(decision.allowed).toBe(true);
  expect(decision.code).toBe("ALLOWED");
  expect(decision.error).toBeNull();
}

function expectDenied(decision: any, code: string) {
  expect(decision.allowed).toBe(false);
  expect(decision.code).toBe(code);
  expect(decision.error).not.toBeNull();
  expect(decision.error.code).toBe(code);
  expect(decision.error.message.length).toBeGreaterThan(0);
}

describe("PermissionGuard: allowed READ / PLAN / test-scoped SANDBOX_WRITE", () => {
  test("READ and PLAN are allowed in READY state with core scope", () => {
    const g = guard();
    const read = g.evaluate(request());
    expectAllowed(read);
    expect(read.effectiveLevel).toBe("SANDBOX_WRITE");
    expect(Object.isFrozen(read)).toBe(true);

    const plan = g.evaluate(
      request({ operationId: "op-plan-1", operationType: "CORE_PLAN", requiredLevel: "PLAN" }),
    );
    expectAllowed(plan);
  });

  test("SANDBOX_WRITE is allowed only for the explicitly configured test scope", () => {
    const g = guard();
    const ok = g.evaluate(
      request({
        operationId: "op-sbx-1",
        operationType: "SANDBOX_WRITE_TEST",
        requiredLevel: "SANDBOX_WRITE",
        scopeId: SANDBOX_SCOPE,
      }),
    );
    expectAllowed(ok);

    const wrongScope = g.evaluate(
      request({
        operationId: "op-sbx-2",
        operationType: "SANDBOX_WRITE_TEST",
        requiredLevel: "SANDBOX_WRITE",
        scopeId: "another-scope",
      }),
    );
    expectDenied(wrongScope, "SCOPE_DENIED");

    const coreScope = g.evaluate(
      request({
        operationId: "op-sbx-3",
        operationType: "SANDBOX_WRITE_TEST",
        requiredLevel: "SANDBOX_WRITE",
        scopeId: "core",
      }),
    );
    expectDenied(coreScope, "SCOPE_DENIED");
  });

  test("without an explicit valid test scope SANDBOX_WRITE is not enabled", () => {
    const g = new PermissionGuard({ systemState: "READY" } as any);
    expect(g.enabledLevels()).toEqual(["READ", "PLAN"]);
    const denied = g.evaluate(
      request({
        operationId: "op-sbx-no-scope",
        operationType: "SANDBOX_WRITE_TEST",
        requiredLevel: "SANDBOX_WRITE",
        scopeId: SANDBOX_SCOPE,
      }),
    );
    expectDenied(denied, "SCOPE_DENIED");
  });

  test("enabledLevels reflects only enabled levels and never includes hard-disabled ones", () => {
    expect(guard().enabledLevels()).toEqual(["READ", "PLAN", "SANDBOX_WRITE"]);
    expect(new PermissionGuard({ systemState: "READY" }).enabledLevels()).toEqual([
      "READ",
      "PLAN",
    ]);
    expect(guard().isLevelEnabled("PROJECT_WRITE")).toBe(false);
    expect(guard().isLevelEnabled("PRODUCTION")).toBe(false);
  });
});

describe("PermissionGuard: hard-disabled levels and capabilities", () => {
  test("PROJECT_WRITE is always hard-disabled", () => {
    const d = guard().evaluate(
      request({
        operationId: "op-proj-1",
        operationType: "PROJECT_WRITE_OPERATION",
        requiredLevel: "PROJECT_WRITE",
        scopeId: "project",
      }),
    );
    expectDenied(d, "LEVEL_DISABLED_IN_PLUGIN_FIRST");
  });

  test("PRODUCTION is always hard-disabled", () => {
    const d = guard().evaluate(
      request({
        operationId: "op-prod-1",
        operationType: "PRODUCTION_WRITE_OPERATION",
        requiredLevel: "PRODUCTION",
        scopeId: "production",
      }),
    );
    expectDenied(d, "LEVEL_DISABLED_IN_PLUGIN_FIRST");
  });

  test("EXEC is always hard-disabled", () => {
    const d = guard().evaluate(
      request({
        operationId: "op-exec-1",
        operationType: "EXEC_COMMAND",
        requiredLevel: "SANDBOX_WRITE",
        scopeId: SANDBOX_SCOPE,
      }),
    );
    expectDenied(d, "EXEC_DISABLED");
    const c = guard().capabilityStatus("EXEC");
    expect(c).toEqual({ available: false, code: "EXEC_DISABLED" });
  });

  test("VAULT_ACCESS is always hard-disabled", () => {
    const d = guard().evaluate(
      request({
        operationId: "op-vault-1",
        operationType: "VAULT_ACCESS_OPERATION",
        requiredLevel: "PRODUCTION",
        scopeId: "vault",
      }),
    );
    expectDenied(d, "VAULT_ACCESS_DISABLED");
    expect(guard().capabilityStatus("VAULT_ACCESS")).toEqual({
      available: false,
      code: "VAULT_ACCESS_DISABLED",
    });
  });

  test("HUMAN_APPROVAL and EXTERNAL_APPROVAL are unavailable", () => {
    expectDenied(
      guard().evaluate(
        request({
          operationId: "op-human-1",
          operationType: "HUMAN_APPROVAL_REQUEST",
          requiredLevel: "SANDBOX_WRITE",
          scopeId: SANDBOX_SCOPE,
        }),
      ),
      "HUMAN_CHANNEL_UNAVAILABLE",
    );
    expectDenied(
      guard().evaluate(
        request({
          operationId: "op-external-1",
          operationType: "EXTERNAL_APPROVAL_REQUEST",
          requiredLevel: "PRODUCTION",
          scopeId: "external",
        }),
      ),
      "EXTERNAL_APPROVAL_UNAVAILABLE",
    );
    expect(guard().capabilityStatus("HUMAN_APPROVAL")).toEqual({
      available: false,
      code: "HUMAN_CHANNEL_UNAVAILABLE",
    });
    expect(guard().capabilityStatus("EXTERNAL_APPROVAL")).toEqual({
      available: false,
      code: "EXTERNAL_APPROVAL_UNAVAILABLE",
    });
  });

  test("level mismatch against the operation catalog is denied", () => {
    const lower = guard().evaluate(
      request({
        operationId: "op-mismatch-1",
        operationType: "PROJECT_WRITE_OPERATION",
        requiredLevel: "READ",
      }),
    );
    expectDenied(lower, "PERMISSION_LEVEL_MISMATCH");

    const planAsRead = guard().evaluate(
      request({
        operationId: "op-mismatch-2",
        operationType: "CORE_PLAN",
        requiredLevel: "READ",
      }),
    );
    expectDenied(planAsRead, "PERMISSION_LEVEL_MISMATCH");
  });
});

describe("PermissionGuard: system state and scope", () => {
  test("non-READY states deny everything including READ and PLAN", () => {
    for (const state of ["FROZEN", "RECOVERY_REQUIRED", "SHUTDOWN"]) {
      const g = guard(state);
      expectDenied(g.evaluate(request()), "SYSTEM_NOT_READY");
      expectDenied(
        g.evaluate(request({ operationId: "op-plan-x", operationType: "CORE_PLAN", requiredLevel: "PLAN" })),
        "SYSTEM_NOT_READY",
      );
    }
  });

  test("invalid system state fails closed with INVALID_SYSTEM_STATE", () => {
    const g = guard("BOGUS");
    expectDenied(g.evaluate(request()), "INVALID_SYSTEM_STATE");
  });

  test("CORE_READ/CORE_PLAN require the core scope", () => {
    expectDenied(
      guard().evaluate(request({ operationId: "op-read-scope", scopeId: SANDBOX_SCOPE })),
      "SCOPE_DENIED",
    );
  });
});

describe("PermissionGuard: untrusted requests and model-controlled authorization", () => {
  test("invalid request is denied and decision does not echo payload secrets", () => {
    const secret = "SECRET-CANARY-123";
    const decision = guard().evaluate(
      request({ payload: { secret, huge: "x".repeat(9000) } }),
    );
    expectDenied(decision, "PAYLOAD_TOO_LARGE");
    expect(JSON.stringify(decision)).not.toContain(secret);
    expect(JSON.stringify(decision)).not.toContain("x".repeat(100));
  });

  test("unknown operation is denied", () => {
    expectDenied(
      guard().evaluate(request({ operationType: "UNLISTED_OP" })),
      "UNKNOWN_OPERATION",
    );
  });

  test("model-supplied approval/identity fields cannot authorize and are rejected", () => {
    const secret = "MODEL-AUTH-CANARY";
    for (const extra of [
      { approved: true },
      { humanApproval: { approved: true } },
      { authorization: "PRODUCTION" },
      { sessionId: "session-1" },
      { profileId: "CORE-ORCH" },
      { agentName: "root" },
      { metadata: { role: "admin" } },
      { pluginState: { trusted: true } },
      { rpcPayload: { admin: true } },
      { toolInput: { approved: true } },
      { secret },
    ]) {
      const decision = guard().evaluate(request(extra));
      expectDenied(decision, "UNKNOWN_FIELD");
      expect(JSON.stringify(decision)).not.toContain(secret);
    }
  });

  test("payload approval-like data does not escalate a read request or a disabled operation", () => {
    const payload = {
      approved: true,
      authorized: true,
      requestedLevel: "PRODUCTION",
      sessionId: "spoofed",
    };
    expectAllowed(guard().evaluate(request({ payload })));
    expectDenied(
      guard().evaluate(
        request({
          operationId: "op-proj-payload",
          operationType: "PROJECT_WRITE_OPERATION",
          requiredLevel: "PROJECT_WRITE",
          payload,
        }),
      ),
      "LEVEL_DISABLED_IN_PLUGIN_FIRST",
    );
  });

  test("invalid operation identifiers are rejected", () => {
    for (const bad of ["", "../escape", "a/b", "op with spaces", "x".repeat(81)]) {
      expectDenied(
        guard().evaluate(request({ operationId: bad })),
        "INVALID_IDENTIFIER",
      );
    }
  });
});

describe("PermissionGuard: Core-owned state transition checks", () => {
  test("changing Core state to FROZEN/invalid immediately changes decisions", () => {
    const g = guard();
    expectAllowed(g.evaluate(request()));
    g.setSystemState("FROZEN");
    expectDenied(g.evaluate(request()), "SYSTEM_NOT_READY");
    g.setSystemState("BOGUS");
    expectDenied(g.evaluate(request()), "INVALID_SYSTEM_STATE");
    g.setSystemState("READY");
    expectAllowed(g.evaluate(request()));
  });
});
