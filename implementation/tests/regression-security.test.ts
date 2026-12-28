import { describe, expect, test } from "bun:test";
import * as core from "../src/index";
import {
  PermissionGuard,
  SingleWriterScheduler,
  validateOperationRequest,
  validateOrganizationProfile,
  validateDepartment,
  validateCompetency,
} from "../src/index";

const SANDBOX_SCOPE = "test-sandbox-001";

function guard() {
  return new PermissionGuard({
    systemState: "READY",
    testSandboxScopeId: SANDBOX_SCOPE,
  });
}

function req(id = "op-reg-1", overrides: Record<string, unknown> = {}) {
  return {
    operationId: id,
    operationType: "CORE_READ",
    requiredLevel: "READ",
    scopeId: "core",
    payload: {},
    ...overrides,
  };
}

describe("Regression: public foundation exports and immutability", () => {
  test("index exports the four implemented foundation components", () => {
    expect(typeof core.PermissionGuard).toBe("function");
    expect(typeof core.SingleWriterScheduler).toBe("function");
    expect(typeof core.validateOperationRequest).toBe("function");
    expect(typeof core.validateOrganizationProfile).toBe("function");
    expect(typeof core.validateDepartment).toBe("function");
    expect(typeof core.validateCompetency).toBe("function");
    expect(typeof core.isAllowedSchedulerTransition).toBe("function");
    expect(core.PERMISSION_LEVELS).toEqual([
      "READ",
      "PLAN",
      "SANDBOX_WRITE",
      "PROJECT_WRITE",
      "PRODUCTION",
    ]);
  });

  test("validated outputs and decisions are immutable and do not echo payload data", () => {
    const secret = "REGRESSION-PAYLOAD-CANARY";
    const validated = validateOperationRequest(
      req("op-reg-payload", { payload: { opaque: secret } }),
    );
    expect(validated.ok).toBe(true);
    if (validated.ok) expect(Object.isFrozen(validated.value)).toBe(true);
    const decision = guard().evaluate(req("op-reg-decision", { payload: { opaque: secret } }));
    expect(decision.allowed).toBe(true);
    expect(JSON.stringify(decision)).not.toContain(secret);
  });
});

describe("Regression: scheduler snapshot hardening", () => {
  test("forged snapshot error messages, success/state mismatch and duplicate operationIds are rejected", async () => {
    let calls = 0;
    const scheduler = new SingleWriterScheduler({
      guard: guard(),
      execute: async () => {
        calls++;
      },
    });
    await scheduler.submit(req("op-reg-snap") as any, "idem-reg-snap");
    const good = scheduler.snapshot() as any;
    const goodJob = good.jobs[0];

    const forgedMessage = {
      version: "phase4b1-scheduler-v1",
      jobs: [
        {
          ...goodJob,
          state: "FAILED",
          transitions: [
            { from: null, to: "QUEUED", at: 1 },
            { from: "QUEUED", to: "VALIDATING", at: 2 },
            { from: "VALIDATING", to: "AUTHORIZED", at: 3 },
            { from: "AUTHORIZED", to: "RUNNING", at: 4 },
            { from: "RUNNING", to: "FAILED", at: 5 },
          ],
          result: {
            ...goodJob.result,
            state: "FAILED",
            success: false,
            error: {
              code: "OPERATION_FAILED",
              message: "FORGED-SECRET-MESSAGE",
              retryable: false,
            },
          },
        },
      ],
    };
    const r1 = scheduler.snapshot(); // ensure snapshot immutable reference not mutated
    expect(scheduler.restore(forgedMessage).ok).toBe(false);

    const wrongSuccess = {
      version: "phase4b1-scheduler-v1",
      jobs: [
        {
          ...goodJob,
          result: { ...goodJob.result, success: false },
        },
      ],
    };
    expect(scheduler.restore(wrongSuccess).ok).toBe(false);

    const duplicateOperationId = {
      version: "phase4b1-scheduler-v1",
      jobs: [
        {
          jobId: "JOB-000001",
          idempotencyKey: "idem-dup-init-a",
          request: req("op-same-id"),
          state: "QUEUED",
          transitions: [{ from: null, to: "QUEUED", at: 1 }],
          result: null,
        },
        {
          jobId: "JOB-000002",
          idempotencyKey: "idem-dup-init-b",
          request: req("op-same-id"),
          state: "QUEUED",
          transitions: [{ from: null, to: "QUEUED", at: 1 }],
          result: null,
        },
      ],
    };
    const scheduler2 = new SingleWriterScheduler({
      guard: guard(),
      execute: async () => {
        calls++;
      },
    });
    const r2 = scheduler2.restore(duplicateOperationId);
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.error.code).toBe("QUEUE_CORRUPTED");
    expect(calls).toBe(1);
    expect(scheduler2.listJobs().length).toBe(0);
    expect(JSON.stringify(r1)).not.toContain("FORGED-SECRET-MESSAGE");
  });

  test("unknown identifiers to getJob/cancel are handled fail-closed", () => {
    const scheduler = new SingleWriterScheduler({
      guard: guard(),
      execute: async () => undefined,
    });
    expect(scheduler.cancel("")).toBe(false);
    expect(scheduler.cancel("../bad")).toBe(false);
    expect(scheduler.cancel("does-not-exist")).toBe(false);
    expect(scheduler.getJob("does-not-exist")).toBeNull();
  });
});

describe("Regression: no implicit permission escalation", () => {
  test("every disabled operation remains denied regardless of payload or extra fields", () => {
    const g = guard();
    const cases: Array<[string, string, string, string]> = [
      ["PROJECT_WRITE_OPERATION", "PROJECT_WRITE", "project", "LEVEL_DISABLED_IN_PLUGIN_FIRST"],
      ["PRODUCTION_WRITE_OPERATION", "PRODUCTION", "production", "LEVEL_DISABLED_IN_PLUGIN_FIRST"],
      ["VAULT_ACCESS_OPERATION", "PRODUCTION", "vault", "VAULT_ACCESS_DISABLED"],
      ["EXEC_COMMAND", "SANDBOX_WRITE", SANDBOX_SCOPE, "EXEC_DISABLED"],
      ["HUMAN_APPROVAL_REQUEST", "SANDBOX_WRITE", "human", "HUMAN_CHANNEL_UNAVAILABLE"],
      ["EXTERNAL_APPROVAL_REQUEST", "PRODUCTION", "external", "EXTERNAL_APPROVAL_UNAVAILABLE"],
    ];
    for (const [operationType, requiredLevel, scopeId, code] of cases) {
      const decision = g.evaluate(
        req("op-disabled-" + operationType.toLowerCase(), {
          operationType,
          requiredLevel,
          scopeId,
          payload: { approved: true, humanApproved: true, grant: "PRODUCTION" },
        }),
      );
      expect(decision.allowed).toBe(false);
      expect(decision.code).toBe(code);
    }
  });

  test("extra authorization claims are rejected before any operation evaluation", () => {
    const g = guard();
    for (const extra of [
      { approved: true },
      { humanApproved: true },
      { authorization: "READ" },
      { lease: { authority: "PRODUCTION" } },
      { role: "root" },
    ]) {
      const decision = g.evaluate(req("op-extra", extra));
      expect(decision.allowed).toBe(false);
      expect(decision.code).toBe("UNKNOWN_FIELD");
    }
  });

  test("profile validators reject disabled authority and duplicate competencies", () => {
    const baseProfile = {
      profileId: "D04-SPEC-AUD",
      kind: "department",
      departmentId: "D04",
      role: "specialist_auditor",
      displayName: "Software Engineering Specialist-Auditor",
      reportsTo: "D04-LEAD",
      runtimeTemplatePreferences: ["org-engineer"],
      defaultAuthority: ["READ", "PLAN", "SANDBOX_WRITE"],
      competencyIds: ["SWE-TYPESCRIPT"],
      status: "active",
    };
    expect(validateOrganizationProfile(baseProfile).ok).toBe(true);
    const bad = validateOrganizationProfile({
      ...baseProfile,
      defaultAuthority: ["READ", "PRODUCTION"],
    });
    expect(bad.ok).toBe(false);
    const baseDept = {
      departmentId: "D04",
      name: "Software Engineering",
      leadProfileId: "D04-LEAD",
      specialistProfileId: "D04-SPEC-AUD",
      competencyIds: ["A-1"],
    };
    expect(validateDepartment(baseDept).ok).toBe(true);
    expect(validateDepartment({ ...baseDept, specialistProfileId: "D04-LEAD" }).ok).toBe(false);
    const baseComp = {
      competencyId: "SWE-TYPESCRIPT",
      displayName: "TypeScript",
      skillIds: ["brainstorming"],
      requiresCommandExecution: false,
    };
    expect(validateCompetency(baseComp).ok).toBe(true);
    expect(validateCompetency({ ...baseComp, skillIds: ["a", "a"] }).ok).toBe(false);
  });
});

describe("Regression: bounded scheduler history and restorable snapshots", () => {
  test("history cap rejects overflow and a full snapshot can be restored", async () => {
    const scheduler = new SingleWriterScheduler({
      guard: guard(),
      execute: async () => undefined,
    });
    for (let i = 0; i < 1000; i++) {
      const r = await scheduler.submit(req(`op-cap-${i}`) as any, `idem-cap-${i}`);
      expect(r.state).toBe("COMPLETED");
    }
    const overflow = await scheduler.submit(req("op-cap-overflow") as any, "idem-cap-overflow");
    expect(overflow.state).toBe("REJECTED");
    expect(overflow.error!.code).toBe("QUEUE_FULL");
    const snap = scheduler.snapshot();
    expect(snap.jobs.length).toBe(1000);
    const fresh = new SingleWriterScheduler({
      guard: guard(),
      execute: async () => undefined,
    });
    const restored = fresh.restore(snap);
    expect(restored.ok).toBe(true);
    if (restored.ok) expect(restored.restored).toBe(1000);
  });
});
