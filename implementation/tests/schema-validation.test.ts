import { describe, expect, test } from "bun:test";
import {
  validateCompetency,
  validateDepartment,
  validateIdentifierString,
  validateOperationRequest,
  validateOrganizationProfile,
} from "../src/validation";

function validOperation(overrides: Record<string, unknown> = {}) {
  return {
    operationId: "op-0001",
    operationType: "CORE_READ",
    requiredLevel: "READ",
    scopeId: "core",
    payload: { note: "ok", count: 1, nested: [true, null] },
    ...overrides,
  };
}

function validProfile(overrides: Record<string, unknown> = {}) {
  return {
    profileId: "D04-SPEC-AUD",
    kind: "department",
    departmentId: "D04",
    role: "specialist_auditor",
    displayName: "Software Engineering Specialist-Auditor",
    reportsTo: "D04-LEAD",
    runtimeTemplatePreferences: ["org-engineer", "org-auditor-technical"],
    defaultAuthority: ["READ", "PLAN", "SANDBOX_WRITE"],
    competencyIds: ["SWE-TYPESCRIPT", "SEC-ENGINEERING"],
    status: "active",
    ...overrides,
  };
}

function validDepartment(overrides: Record<string, unknown> = {}) {
  return {
    departmentId: "D04",
    name: "Software Engineering",
    leadProfileId: "D04-LEAD",
    specialistProfileId: "D04-SPEC-AUD",
    competencyIds: ["SWE-TYPESCRIPT"],
    ...overrides,
  };
}

function validCompetency(overrides: Record<string, unknown> = {}) {
  return {
    competencyId: "SWE-TYPESCRIPT",
    displayName: "TypeScript Engineering",
    skillIds: ["brainstorming", "writing-plans"],
    requiresCommandExecution: false,
    ...overrides,
  };
}

function expectFail(result: any) {
  expect(result.ok).toBe(false);
  expect(result.error).toBeDefined();
  expect(result.error.code).toBeTruthy();
  expect(Array.isArray(result.issues)).toBe(true);
  expect(result.issues.length).toBeGreaterThan(0);
  return result;
}

function expectIssueCode(result: any, code: string) {
  expectFail(result);
  expect(result.issues.map((i: any) => i.code)).toContain(code);
}

describe("Schema validation: valid objects and immutability", () => {
  test("valid operation request is accepted, frozen and not mutated", () => {
    const input = validOperation();
    const snapshot = JSON.stringify(input);
    const result = validateOperationRequest(input);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.operationId).toBe("op-0001");
    expect(Object.isFrozen(result.value)).toBe(true);
    expect(Object.isFrozen(result.value.payload)).toBe(true);
    expect(Object.isFrozen((result.value.payload as any).nested)).toBe(true);
    expect(JSON.stringify(input)).toBe(snapshot);
  });

  test("valid department profile and competency are accepted and frozen", () => {
    const p = validateOrganizationProfile(validProfile());
    const d = validateDepartment(validDepartment());
    const c = validateCompetency(validCompetency());
    expect(p.ok).toBe(true);
    expect(d.ok).toBe(true);
    expect(c.ok).toBe(true);
    if (p.ok) expect(Object.isFrozen(p.value)).toBe(true);
    if (d.ok) expect(Object.isFrozen(d.value)).toBe(true);
    if (c.ok) expect(Object.isFrozen(c.value)).toBe(true);
  });

  test("valid central profile is accepted", () => {
    const result = validateOrganizationProfile(
      validProfile({
        profileId: "CORE-ORCH",
        kind: "central",
        departmentId: null,
        role: "chief_orchestrator",
        displayName: "Chief Orchestrator",
        reportsTo: null,
        runtimeTemplatePreferences: ["org-chief-orchestrator"],
        defaultAuthority: ["READ", "PLAN"],
        competencyIds: [],
      }),
    );
    expect(result.ok).toBe(true);
  });
});

describe("Schema validation: missing, unknown, wrong types, null/undefined", () => {
  test("missing required field is rejected", () => {
    const input: any = validOperation();
    delete input.operationId;
    expectIssueCode(validateOperationRequest(input), "MISSING_FIELD");
  });

  test("unknown field including model approval claims is rejected without echoing its value", () => {
    const secret = "TOP-SECRET-UNKNOWN-FIELD-VALUE";
    const result = validateOperationRequest(
      validOperation({ approved: true, secretFieldName: secret }),
    );
    expectIssueCode(result, "UNKNOWN_FIELD");
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(JSON.stringify(result)).not.toContain("secretFieldName");
    expect(JSON.stringify(result)).not.toContain("approved");
  });

  test("wrong top-level type is rejected", () => {
    expectIssueCode(validateOperationRequest("not-an-object"), "INVALID_TYPE");
    expectIssueCode(validateOperationRequest([]), "INVALID_TYPE");
    expectIssueCode(validateOperationRequest(new Date()), "SERIALIZATION_ERROR");
  });

  test("null is rejected as unexpected null", () => {
    expectIssueCode(
      validateOperationRequest(validOperation({ payload: null })),
      "UNEXPECTED_NULL",
    );
    expectIssueCode(
      validateOrganizationProfile(validProfile({ reportsTo: null, kind: "department" })),
      "UNEXPECTED_NULL",
    );
  });

  test("undefined property is rejected and missing field is missing", () => {
    expectIssueCode(
      validateOperationRequest(validOperation({ scopeId: undefined })),
      "INVALID_TYPE",
    );
    const input: any = validOperation();
    delete input.payload;
    expectIssueCode(validateOperationRequest(input), "MISSING_FIELD");
  });

  test("wrong field types are rejected", () => {
    expectIssueCode(
      validateOperationRequest(validOperation({ operationId: 123 })),
      "INVALID_TYPE",
    );
    expectIssueCode(
      validateCompetency(validCompetency({ requiresCommandExecution: "false" })),
      "INVALID_TYPE",
    );
  });
});

describe("Schema validation: enum and identifiers", () => {
  test("unknown operation type returns UNKNOWN_OPERATION", () => {
    expectIssueCode(
      validateOperationRequest(validOperation({ operationType: "DO_ANYTHING" })),
      "UNKNOWN_OPERATION",
    );
  });

  test("invalid required permission enum returns INVALID_ENUM", () => {
    expectIssueCode(
      validateOperationRequest(validOperation({ requiredLevel: "ROOT" })),
      "INVALID_ENUM",
    );
  });

  test("invalid profile enum/authority is rejected", () => {
    expectIssueCode(
      validateOrganizationProfile(validProfile({ status: "root" })),
      "INVALID_ENUM",
    );
    expectIssueCode(
      validateOrganizationProfile(
        validProfile({ defaultAuthority: ["READ", "PROJECT_WRITE"] }),
      ),
      "INVALID_ENUM",
    );
  });

  test("invalid identifiers and path-like ids are rejected", () => {
    for (const bad of [
      "",
      " op-1",
      "../escape",
      "a/b",
      "a\\b",
      "a\u0000b",
      "a b",
      "x".repeat(81),
      "-starts-with-dash",
    ]) {
      expectIssueCode(
        validateOperationRequest(validOperation({ operationId: bad })),
        "INVALID_IDENTIFIER",
      );
    }
    expectIssueCode(
      validateOperationRequest(validOperation({ scopeId: "core; rm -rf /" })),
      "INVALID_IDENTIFIER",
    );
    expectIssueCode(
      validateIdentifierString("bad key with space"),
      "INVALID_IDENTIFIER",
    );
  });

  test("duplicate identifiers inside arrays are rejected", () => {
    expectIssueCode(
      validateOrganizationProfile(
        validProfile({ competencyIds: ["SWE-TYPESCRIPT", "SWE-TYPESCRIPT"] }),
      ),
      "DUPLICATE_IDENTIFIER",
    );
    expectIssueCode(
      validateDepartment(
        validDepartment({ competencyIds: ["A-1", "A-1"] }),
      ),
      "DUPLICATE_IDENTIFIER",
    );
    expectIssueCode(
      validateCompetency(validCompetency({ skillIds: ["a", "a"] })),
      "DUPLICATE_IDENTIFIER",
    );
  });

  test("profile shape rules are enforced (kind/role/department/reportsTo)", () => {
    expectFail(
      validateOrganizationProfile(
        validProfile({ kind: "central", role: "lead", departmentId: "D04" }),
      ),
    );
    expectFail(
      validateOrganizationProfile(
        validProfile({ kind: "central", role: "chief_auditor", departmentId: "D04", reportsTo: null }),
      ),
    );
    expectIssueCode(
      validateOrganizationProfile(
        validProfile({ departmentId: "D99" }),
      ),
      "INVALID_ENUM",
    );
  });
});

describe("Schema validation: payload limits and serialization edges", () => {
  test("oversized payload string and excessive nesting/keys are rejected", () => {
    expectIssueCode(
      validateOperationRequest(
        validOperation({ payload: { blob: "x".repeat(9000) } }),
      ),
      "PAYLOAD_TOO_LARGE",
    );
    let nested: any = { v: 1 };
    for (let i = 0; i < 8; i++) nested = { a: nested };
    expectIssueCode(
      validateOperationRequest(validOperation({ payload: nested })),
      "PAYLOAD_TOO_LARGE",
    );
    const manyKeys: Record<string, number> = {};
    for (let i = 0; i < 40; i++) manyKeys[`k${i}`] = i;
    expectIssueCode(
      validateOperationRequest(validOperation({ payload: manyKeys })),
      "PAYLOAD_TOO_LARGE",
    );
  });

  test("non-finite numbers, bigint, function, symbol and undefined in payload are rejected", () => {
    for (const bad of [NaN, Infinity, -Infinity, 1n, () => 1, Symbol("x"), undefined]) {
      expectFail(
        validateOperationRequest(validOperation({ payload: { bad } })),
      );
    }
  });

  test("cycles and shared references are rejected as serialization errors", () => {
    const cyclic: any = { a: 1 };
    cyclic.self = cyclic;
    expectIssueCode(
      validateOperationRequest(validOperation({ payload: cyclic })),
      "SERIALIZATION_ERROR",
    );
    const shared = { x: 1 };
    expectIssueCode(
      validateOperationRequest(validOperation({ payload: { a: shared, b: shared } })),
      "SERIALIZATION_ERROR",
    );
  });

  test("accessors, custom prototypes, symbol keys, non-enumerable keys and sparse arrays are rejected without invoking getters", () => {
    let getterCalled = false;
    const withGetter: any = {};
    Object.defineProperty(withGetter, "ghost", {
      enumerable: true,
      get() {
        getterCalled = true;
        return "secret";
      },
    });
    expectIssueCode(
      validateOperationRequest(validOperation({ payload: withGetter })),
      "SERIALIZATION_ERROR",
    );
    expect(getterCalled).toBe(false);

    const customProto = Object.create({ inherited: 1 });
    customProto.a = 1;
    expectIssueCode(
      validateOperationRequest(validOperation({ payload: customProto })),
      "SERIALIZATION_ERROR",
    );

    const withSymbol: any = { a: 1 };
    withSymbol[Symbol("s")] = 2;
    expectIssueCode(
      validateOperationRequest(validOperation({ payload: withSymbol })),
      "SERIALIZATION_ERROR",
    );

    const nonEnum: any = { a: 1 };
    Object.defineProperty(nonEnum, "hidden", { value: 2, enumerable: false });
    expectIssueCode(
      validateOperationRequest(validOperation({ payload: nonEnum })),
      "SERIALIZATION_ERROR",
    );

    const sparse: any[] = [];
    sparse[2] = 1;
    expectIssueCode(
      validateOperationRequest(validOperation({ payload: { arr: sparse } })),
      "SERIALIZATION_ERROR",
    );
  });

  test("prototype-pollution keys, negative zero and lone surrogates are rejected", () => {
    const polluted = JSON.parse('{"__proto__":{"x":1}}');
    expectFail(
      validateOperationRequest(validOperation({ payload: polluted })),
    );
    expectIssueCode(
      validateOperationRequest(validOperation({ payload: { n: -0 } })),
      "SERIALIZATION_ERROR",
    );
    expectFail(
      validateOperationRequest(
        validOperation({ payload: { s: "bad\uD800surrogate" } }),
      ),
    );
  });

  test("validation errors never echo payload values, secrets or full input", () => {
    const secret = "CANARY-SECRET-DO-NOT-LEAK-12345";
    const result = validateOperationRequest(
      validOperation({ payload: { nested: { secret, bad: "x".repeat(9000) } } }),
    );
    expectFail(result);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain("x".repeat(100));
    expect(result.issues.every((i: any) => !i.message.includes(secret))).toBe(true);
  });
});

describe("Schema validation: array serialization edges", () => {
  test("arrays with extra non-index properties are rejected", () => {
    const authority: any = ["READ", "PLAN"];
    authority.extra = "smuggled";
    expectIssueCode(
      validateOrganizationProfile(validProfile({ defaultAuthority: authority })),
      "SERIALIZATION_ERROR",
    );
    const templates: any = ["org-engineer"];
    templates.note = "x";
    expectIssueCode(
      validateOrganizationProfile(validProfile({ runtimeTemplatePreferences: templates })),
      "SERIALIZATION_ERROR",
    );
    const skills: any = ["brainstorming"];
    skills.extra = 1;
    expectIssueCode(
      validateCompetency(validCompetency({ skillIds: skills })),
      "SERIALIZATION_ERROR",
    );
    const competencies: any = ["A-1"];
    competencies.extra = 1;
    expectIssueCode(
      validateDepartment(validDepartment({ competencyIds: competencies })),
      "SERIALIZATION_ERROR",
    );
  });
});
