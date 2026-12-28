/**
 * Centralized strict runtime validation for Phase 4B.1.
 *
 * Security properties:
 * - No automatic serialization of untrusted input.
 * - No property getters or inherited properties are invoked/trusted.
 * - Unknown fields are rejected without echoing untrusted field names.
 * - Diagnostics contain only static messages and schema-owned field labels.
 * - Outputs are fresh deep-frozen copies; inputs are never mutated.
 */

import {
  CORE_ERROR_MESSAGES,
  DEPARTMENT_IDS,
  OPERATION_TYPES,
  PERMISSION_LEVELS,
  PROFILE_KINDS,
  PROFILE_ROLES,
  PROFILE_STATUSES,
  RUNTIME_TEMPLATES,
  makeCoreError,
  type Competency,
  type CoreErrorCode,
  type CoreValidationIssue,
  type Department,
  type DepartmentId,
  type JsonObject,
  type JsonValue,
  type OperationRequest,
  type OperationType,
  type OrganizationProfile,
  type PermissionLevel,
  type ProfileKind,
  type ProfileRole,
  type ProfileStatus,
  type RuntimeTemplate,
  type ValidationResult,
} from "./types";

export const MAX_IDENTIFIER_LENGTH = 80;
export const MAX_SCOPE_ID_LENGTH = 100;
export const MAX_DISPLAY_NAME_LENGTH = 200;
export const MAX_PAYLOAD_BYTES = 8192;
export const MAX_PAYLOAD_DEPTH = 5;
export const MAX_PAYLOAD_KEYS = 32;
export const MAX_PAYLOAD_ARRAY_LENGTH = 32;
export const MAX_LIST_ITEMS = 64;
export const MAX_ISSUES = 16;

const OPERATION_TYPE_SET = new Set<string>(OPERATION_TYPES);
const PERMISSION_LEVEL_SET = new Set<string>(PERMISSION_LEVELS);
const RUNTIME_TEMPLATE_SET = new Set<string>(RUNTIME_TEMPLATES);
const PROFILE_KIND_SET = new Set<string>(PROFILE_KINDS);
const PROFILE_ROLE_SET = new Set<string>(PROFILE_ROLES);
const PROFILE_STATUS_SET = new Set<string>(PROFILE_STATUSES);
const DEPARTMENT_ID_SET = new Set<string>(DEPARTMENT_IDS);
const ENABLED_AUTHORITY_SET = new Set<string>(["READ", "PLAN", "SANDBOX_WRITE"]);

const IDENTIFIER_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SCOPE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const CONTROL_RE = /[\u0000-\u001F\u007F]/;
const FORBIDDEN_PAYLOAD_KEYS = new Set(["__proto__", "prototype", "constructor"]);

interface Issues {
  readonly list: CoreValidationIssue[];
}

function addIssue(issues: Issues, code: CoreErrorCode, field: string): void {
  if (issues.list.length >= MAX_ISSUES) return;
  issues.list.push(
    Object.freeze({
      code,
      field,
      message: CORE_ERROR_MESSAGES[code],
    }),
  );
}

function fail<T>(issues: Issues): ValidationResult<T> {
  const frozenIssues = Object.freeze([...issues.list]);
  const first = frozenIssues[0];
  return Object.freeze({
    ok: false as const,
    error: makeCoreError(first ? first.code : "VALIDATION_FAILED"),
    issues: frozenIssues,
  });
}

function ok<T>(value: T): ValidationResult<T> {
  return Object.freeze({ ok: true as const, value });
}

interface StringAnalysis {
  readonly bytes: number;
  readonly wellFormed: boolean;
  readonly tooLarge: boolean;
}

/**
 * Scans UTF-16 code units without allocating. Detects lone surrogates and
 * computes UTF-8 byte length. Stops counting once maxBytes is exceeded.
 */
function analyzeString(
  input: string,
  maxBytes: number,
  jsonEscaped: boolean = false,
): StringAnalysis {
  let bytes = 0;
  let i = 0;
  const length = input.length;
  while (i < length) {
    const unit = input.charCodeAt(i);
    let codePoint: number;
    if (unit >= 0xd800 && unit <= 0xdbff) {
      if (i + 1 >= length) {
        return { bytes, wellFormed: false, tooLarge: false };
      }
      const next = input.charCodeAt(i + 1);
      if (next < 0xdc00 || next > 0xdfff) {
        return { bytes, wellFormed: false, tooLarge: false };
      }
      codePoint = ((unit - 0xd800) << 10) + (next - 0xdc00) + 0x10000;
      i += 2;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      return { bytes, wellFormed: false, tooLarge: false };
    } else {
      codePoint = unit;
      i += 1;
    }
    if (jsonEscaped) {
      if (
        codePoint === 0x22 ||
        codePoint === 0x5c ||
        codePoint === 0x08 ||
        codePoint === 0x09 ||
        codePoint === 0x0a ||
        codePoint === 0x0c ||
        codePoint === 0x0d
      ) {
        bytes += 2;
      } else if (codePoint < 0x20) {
        bytes += 6;
      } else if (codePoint <= 0x7f) bytes += 1;
      else if (codePoint <= 0x7ff) bytes += 2;
      else if (codePoint <= 0xffff) bytes += 3;
      else bytes += 4;
    } else if (codePoint <= 0x7f) bytes += 1;
    else if (codePoint <= 0x7ff) bytes += 2;
    else if (codePoint <= 0xffff) bytes += 3;
    else bytes += 4;
    if (bytes > maxBytes) {
      return { bytes, wellFormed: true, tooLarge: true };
    }
  }
  return { bytes, wellFormed: true, tooLarge: false };
}

function isPlainObjectPrototype(value: object): boolean {
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function inspectRecord(
  input: unknown,
  field: string,
  issues: Issues,
): Record<string, PropertyDescriptor> | null {
  if (input === null) {
    addIssue(issues, "UNEXPECTED_NULL", field);
    return null;
  }
  if (typeof input !== "object") {
    addIssue(issues, "INVALID_TYPE", field);
    return null;
  }
  if (Array.isArray(input)) {
    addIssue(issues, "INVALID_TYPE", field);
    return null;
  }
  if (!isPlainObjectPrototype(input)) {
    addIssue(issues, "SERIALIZATION_ERROR", field);
    return null;
  }
  const result: Record<string, PropertyDescriptor> = Object.create(null);
  for (const key of Reflect.ownKeys(input)) {
    if (typeof key !== "string") {
      addIssue(issues, "SERIALIZATION_ERROR", field);
      continue;
    }
    const descriptor = Object.getOwnPropertyDescriptor(input, key);
    if (!descriptor) {
      addIssue(issues, "SERIALIZATION_ERROR", field);
      continue;
    }
    if (!("value" in descriptor) || descriptor.enumerable !== true) {
      addIssue(issues, "SERIALIZATION_ERROR", field);
      continue;
    }
    result[key] = descriptor;
  }
  return result;
}

function validateSchemaObject(
  input: unknown,
  field: string,
  allowedKeys: readonly string[],
  issues: Issues,
): Record<string, unknown> | null {
  const descriptors = inspectRecord(input, field, issues);
  if (!descriptors) return null;
  const allowed = new Set(allowedKeys);
  const values: Record<string, unknown> = Object.create(null);
  for (const key of Object.keys(descriptors)) {
    if (!allowed.has(key)) {
      addIssue(issues, "UNKNOWN_FIELD", "$");
      continue;
    }
    const descriptor = descriptors[key];
    if (!descriptor || !("value" in descriptor)) {
      addIssue(issues, "SERIALIZATION_ERROR", key);
      continue;
    }
    values[key] = descriptor.value;
  }
  return values;
}

function requiredValue(
  values: Record<string, unknown>,
  key: string,
  issues: Issues,
  allowNull: boolean = false,
): { readonly present: boolean; readonly value: unknown } {
  if (!Object.prototype.hasOwnProperty.call(values, key)) {
    addIssue(issues, "MISSING_FIELD", key);
    return { present: false, value: undefined };
  }
  const value = values[key];
  if (value === undefined) {
    addIssue(issues, "INVALID_TYPE", key);
    return { present: true, value };
  }
  if (value === null) {
    if (!allowNull) addIssue(issues, "UNEXPECTED_NULL", key);
    return { present: true, value };
  }
  return { present: true, value };
}

function parseIdentifier(
  value: unknown,
  field: string,
  issues: Issues,
  maxLength: number = MAX_IDENTIFIER_LENGTH,
  scope: boolean = false,
): string | null {
  if (typeof value !== "string") {
    addIssue(issues, "INVALID_TYPE", field);
    return null;
  }
  const re = scope ? SCOPE_ID_RE : IDENTIFIER_RE;
  if (value.length === 0 || value.length > maxLength || !re.test(value)) {
    addIssue(issues, "INVALID_IDENTIFIER", field);
    return null;
  }
  return value;
}

function parseBoundedString(
  value: unknown,
  field: string,
  issues: Issues,
  maxBytes: number,
): string | null {
  if (typeof value !== "string") {
    addIssue(issues, "INVALID_TYPE", field);
    return null;
  }
  if (value.length === 0 || value.trim().length === 0) {
    addIssue(issues, "INVALID_TYPE", field);
    return null;
  }
  if (CONTROL_RE.test(value)) {
    addIssue(issues, "SERIALIZATION_ERROR", field);
    return null;
  }
  const analysis = analyzeString(value, maxBytes);
  if (!analysis.wellFormed) {
    addIssue(issues, "SERIALIZATION_ERROR", field);
    return null;
  }
  if (analysis.tooLarge) {
    addIssue(issues, "PAYLOAD_TOO_LARGE", field);
    return null;
  }
  return value;
}

function parseEnum<T extends string>(
  value: unknown,
  field: string,
  issues: Issues,
  allowed: ReadonlySet<string>,
  unknownCode: CoreErrorCode = "INVALID_ENUM",
): T | null {
  if (typeof value !== "string") {
    addIssue(issues, "INVALID_TYPE", field);
    return null;
  }
  if (!allowed.has(value)) {
    addIssue(issues, unknownCode, field);
    return null;
  }
  return value as T;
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

function parseIdentifierArray(
  value: unknown,
  field: string,
  issues: Issues,
  options: {
    readonly allowEmpty: boolean;
    readonly maxItems?: number;
    readonly scope?: boolean;
    readonly maxLength?: number;
  },
): readonly string[] | null {
  if (!Array.isArray(value)) {
    addIssue(issues, "INVALID_TYPE", field);
    return null;
  }
  if (Object.getPrototypeOf(value) !== Array.prototype) {
    addIssue(issues, "SERIALIZATION_ERROR", field);
    return null;
  }
  if (!arrayHasOnlyIndexKeys(value)) {
    addIssue(issues, "SERIALIZATION_ERROR", field);
    return null;
  }
  const maxItems = options.maxItems ?? MAX_LIST_ITEMS;
  if (value.length > maxItems) {
    addIssue(issues, "PAYLOAD_TOO_LARGE", field);
    return null;
  }
  const result: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < value.length; i++) {
    if (!Object.prototype.hasOwnProperty.call(value, i)) {
      addIssue(issues, "SERIALIZATION_ERROR", field);
      return null;
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, i);
    if (
      !descriptor ||
      !("value" in descriptor) ||
      descriptor.enumerable !== true
    ) {
      addIssue(issues, "SERIALIZATION_ERROR", field);
      return null;
    }
    const item = parseIdentifier(
      descriptor.value,
      field,
      issues,
      options.maxLength,
      options.scope === true,
    );
    if (item === null) return null;
    if (seen.has(item)) {
      addIssue(issues, "DUPLICATE_IDENTIFIER", field);
      return null;
    }
    seen.add(item);
    result.push(item);
  }
  if (!options.allowEmpty && result.length === 0) {
    addIssue(issues, "INVALID_TYPE", field);
    return null;
  }
  return Object.freeze(result);
}

function parseEnumArray<T extends string>(
  value: unknown,
  field: string,
  issues: Issues,
  allowed: ReadonlySet<string>,
  options: { readonly allowEmpty: boolean; readonly maxItems: number },
): readonly T[] | null {
  if (!Array.isArray(value)) {
    addIssue(issues, "INVALID_TYPE", field);
    return null;
  }
  if (Object.getPrototypeOf(value) !== Array.prototype) {
    addIssue(issues, "SERIALIZATION_ERROR", field);
    return null;
  }
  if (!arrayHasOnlyIndexKeys(value)) {
    addIssue(issues, "SERIALIZATION_ERROR", field);
    return null;
  }
  if (value.length > options.maxItems) {
    addIssue(issues, "PAYLOAD_TOO_LARGE", field);
    return null;
  }
  const result: T[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < value.length; i++) {
    if (!Object.prototype.hasOwnProperty.call(value, i)) {
      addIssue(issues, "SERIALIZATION_ERROR", field);
      return null;
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, i);
    if (
      !descriptor ||
      !("value" in descriptor) ||
      descriptor.enumerable !== true
    ) {
      addIssue(issues, "SERIALIZATION_ERROR", field);
      return null;
    }
    if (descriptor.value === null) {
      addIssue(issues, "UNEXPECTED_NULL", field);
      return null;
    }
    const item = parseEnum<T>(descriptor.value, field, issues, allowed);
    if (item === null) return null;
    if (seen.has(item)) {
      addIssue(issues, "DUPLICATE_IDENTIFIER", field);
      return null;
    }
    seen.add(item);
    result.push(item);
  }
  if (!options.allowEmpty && result.length === 0) {
    addIssue(issues, "INVALID_TYPE", field);
    return null;
  }
  return Object.freeze(result);
}

interface PayloadContext {
  readonly issues: Issues;
  readonly seen: Set<object>;
  bytes: number;
}

function addPayloadBytes(ctx: PayloadContext, bytes: number): boolean {
  ctx.bytes += bytes;
  if (ctx.bytes > MAX_PAYLOAD_BYTES) {
    addIssue(ctx.issues, "PAYLOAD_TOO_LARGE", "payload");
    return false;
  }
  return true;
}

function validateJsonValue(
  value: unknown,
  depth: number,
  ctx: PayloadContext,
): JsonValue | null {
  if (depth > MAX_PAYLOAD_DEPTH) {
    addIssue(ctx.issues, "PAYLOAD_TOO_LARGE", "payload");
    return null;
  }
  if (value === null) {
    if (!addPayloadBytes(ctx, 4)) return null;
    return null;
  }
  if (value === undefined) {
    addIssue(ctx.issues, "INVALID_TYPE", "payload");
    return null;
  }
  const valueType = typeof value;
  if (valueType === "string") {
    const str = value as string;
    const analysis = analyzeString(str, MAX_PAYLOAD_BYTES, true);
    if (!analysis.wellFormed) {
      addIssue(ctx.issues, "SERIALIZATION_ERROR", "payload");
      return null;
    }
    if (analysis.tooLarge) {
      addIssue(ctx.issues, "PAYLOAD_TOO_LARGE", "payload");
      return null;
    }
    if (!addPayloadBytes(ctx, analysis.bytes + 2)) return null;
    return str;
  }
  if (valueType === "number") {
    const num = value as number;
    if (!Number.isFinite(num)) {
      addIssue(ctx.issues, "INVALID_TYPE", "payload");
      return null;
    }
    if (Object.is(num, -0)) {
      addIssue(ctx.issues, "SERIALIZATION_ERROR", "payload");
      return null;
    }
    if (!addPayloadBytes(ctx, String(num).length)) return null;
    return num;
  }
  if (valueType === "boolean") {
    if (!addPayloadBytes(ctx, value === true ? 4 : 5)) return null;
    return value as boolean;
  }
  if (valueType !== "object") {
    addIssue(ctx.issues, "INVALID_TYPE", "payload");
    return null;
  }

  const obj = value as object;
  if (ctx.seen.has(obj)) {
    addIssue(ctx.issues, "SERIALIZATION_ERROR", "payload");
    return null;
  }
  ctx.seen.add(obj);

  if (Array.isArray(obj)) {
    if (Object.getPrototypeOf(obj) !== Array.prototype) {
      addIssue(ctx.issues, "SERIALIZATION_ERROR", "payload");
      return null;
    }
    if (obj.length > MAX_PAYLOAD_ARRAY_LENGTH) {
      addIssue(ctx.issues, "PAYLOAD_TOO_LARGE", "payload");
      return null;
    }
    const keys = Reflect.ownKeys(obj);
    for (const key of keys) {
      if (key === "length") continue;
      if (typeof key !== "string" || !/^(0|[1-9][0-9]*)$/.test(key)) {
        addIssue(ctx.issues, "SERIALIZATION_ERROR", "payload");
        return null;
      }
      const index = Number(key);
      if (
        !Number.isSafeInteger(index) ||
        index < 0 ||
        index >= obj.length ||
        String(index) !== key
      ) {
        addIssue(ctx.issues, "SERIALIZATION_ERROR", "payload");
        return null;
      }
    }
    if (!addPayloadBytes(ctx, 2)) return null;
    const out: JsonValue[] = [];
    for (let i = 0; i < obj.length; i++) {
      if (i > 0 && !addPayloadBytes(ctx, 1)) return null;
      const descriptor = Object.getOwnPropertyDescriptor(obj, i);
      if (
        !descriptor ||
        !("value" in descriptor) ||
        descriptor.enumerable !== true
      ) {
        addIssue(ctx.issues, "SERIALIZATION_ERROR", "payload");
        return null;
      }
      const child = validateJsonValue(descriptor.value, depth + 1, ctx);
      if (ctx.issues.list.length > 0) return null;
      out.push(child);
    }
    return Object.freeze(out);
  }

  if (!isPlainObjectPrototype(obj)) {
    addIssue(ctx.issues, "SERIALIZATION_ERROR", "payload");
    return null;
  }
  const keys = Reflect.ownKeys(obj);
  if (keys.length > MAX_PAYLOAD_KEYS) {
    addIssue(ctx.issues, "PAYLOAD_TOO_LARGE", "payload");
    return null;
  }
  if (!addPayloadBytes(ctx, 2)) return null;
  const out: Record<string, JsonValue> = {};
  let first = true;
  for (const key of keys) {
    if (!first && !addPayloadBytes(ctx, 1)) return null;
    first = false;
    if (typeof key !== "string") {
      addIssue(ctx.issues, "SERIALIZATION_ERROR", "payload");
      return null;
    }
    const descriptor = Object.getOwnPropertyDescriptor(obj, key);
    if (
      !descriptor ||
      !("value" in descriptor) ||
      descriptor.enumerable !== true
    ) {
      addIssue(ctx.issues, "SERIALIZATION_ERROR", "payload");
      return null;
    }
    if (
      key.length === 0 ||
      key.length > MAX_PAYLOAD_KEYS * 2 ||
      CONTROL_RE.test(key) ||
      FORBIDDEN_PAYLOAD_KEYS.has(key)
    ) {
      addIssue(ctx.issues, "SERIALIZATION_ERROR", "payload");
      return null;
    }
    const keyAnalysis = analyzeString(key, MAX_PAYLOAD_BYTES, true);
    if (!keyAnalysis.wellFormed) {
      addIssue(ctx.issues, "SERIALIZATION_ERROR", "payload");
      return null;
    }
    if (keyAnalysis.tooLarge) {
      addIssue(ctx.issues, "PAYLOAD_TOO_LARGE", "payload");
      return null;
    }
    // Quotes around key plus ':' separator.
    if (!addPayloadBytes(ctx, keyAnalysis.bytes + 3)) return null;
    const child = validateJsonValue(descriptor.value, depth + 1, ctx);
    if (ctx.issues.list.length > 0) return null;
    Object.defineProperty(out, key, {
      value: child,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return Object.freeze(out);
}

function parsePayload(
  value: unknown,
  issues: Issues,
): JsonObject | null {
  if (value === null) {
    addIssue(issues, "UNEXPECTED_NULL", "payload");
    return null;
  }
  if (typeof value !== "object" || Array.isArray(value)) {
    addIssue(issues, "INVALID_TYPE", "payload");
    return null;
  }
  if (!isPlainObjectPrototype(value)) {
    addIssue(issues, "SERIALIZATION_ERROR", "payload");
    return null;
  }
  const ctx: PayloadContext = { issues, seen: new Set<object>(), bytes: 0 };
  const result = validateJsonValue(value, 0, ctx);
  if (issues.list.length > 0 || result === null || typeof result !== "object" || Array.isArray(result)) {
    return null;
  }
  return result as JsonObject;
}

function validateIdentifierStringUnsafe(
  input: unknown,
): ValidationResult<string> {
  const issues: Issues = { list: [] };
  if (input === null) {
    addIssue(issues, "UNEXPECTED_NULL", "$");
    return fail(issues);
  }
  const value = parseIdentifier(input, "$", issues);
  if (issues.list.length > 0 || value === null) return fail(issues);
  return ok(value);
}

function validateOperationRequestUnsafe(
  input: unknown,
): ValidationResult<OperationRequest> {
  const issues: Issues = { list: [] };
  const allowed = [
    "operationId",
    "operationType",
    "requiredLevel",
    "scopeId",
    "payload",
  ] as const;
  const values = validateSchemaObject(input, "$", allowed, issues);
  if (!values) return fail(issues);

  const operationIdRaw = requiredValue(values, "operationId", issues);
  const operationTypeRaw = requiredValue(values, "operationType", issues);
  const requiredLevelRaw = requiredValue(values, "requiredLevel", issues);
  const scopeIdRaw = requiredValue(values, "scopeId", issues);
  const payloadRaw = requiredValue(values, "payload", issues);

  const operationId = operationIdRaw.present
    ? parseIdentifier(operationIdRaw.value, "operationId", issues)
    : null;
  const operationType = operationTypeRaw.present
    ? parseEnum<OperationType>(
        operationTypeRaw.value,
        "operationType",
        issues,
        OPERATION_TYPE_SET,
        "UNKNOWN_OPERATION",
      )
    : null;
  const requiredLevel = requiredLevelRaw.present
    ? parseEnum<PermissionLevel>(
        requiredLevelRaw.value,
        "requiredLevel",
        issues,
        PERMISSION_LEVEL_SET,
      )
    : null;
  const scopeId = scopeIdRaw.present
    ? parseIdentifier(
        scopeIdRaw.value,
        "scopeId",
        issues,
        MAX_SCOPE_ID_LENGTH,
        true,
      )
    : null;
  const payload = payloadRaw.present
    ? parsePayload(payloadRaw.value, issues)
    : null;

  if (
    issues.list.length > 0 ||
    operationId === null ||
    operationType === null ||
    requiredLevel === null ||
    scopeId === null ||
    payload === null
  ) {
    return fail(issues);
  }

  const result: OperationRequest = Object.freeze({
    operationId,
    operationType,
    requiredLevel,
    scopeId,
    payload,
  });
  return ok(result);
}

function validateOrganizationProfileUnsafe(
  input: unknown,
): ValidationResult<OrganizationProfile> {
  const issues: Issues = { list: [] };
  const allowed = [
    "profileId",
    "kind",
    "departmentId",
    "role",
    "displayName",
    "reportsTo",
    "runtimeTemplatePreferences",
    "defaultAuthority",
    "competencyIds",
    "status",
  ] as const;
  const values = validateSchemaObject(input, "$", allowed, issues);
  if (!values) return fail(issues);

  const profileIdRaw = requiredValue(values, "profileId", issues);
  const kindRaw = requiredValue(values, "kind", issues);
  const departmentIdRaw = requiredValue(values, "departmentId", issues, true);
  const roleRaw = requiredValue(values, "role", issues);
  const displayNameRaw = requiredValue(values, "displayName", issues);
  const reportsToRaw = requiredValue(values, "reportsTo", issues, true);
  const templatesRaw = requiredValue(values, "runtimeTemplatePreferences", issues);
  const authorityRaw = requiredValue(values, "defaultAuthority", issues);
  const competencyIdsRaw = requiredValue(values, "competencyIds", issues);
  const statusRaw = requiredValue(values, "status", issues);

  const profileId = profileIdRaw.present
    ? parseIdentifier(profileIdRaw.value, "profileId", issues)
    : null;
  const kind = kindRaw.present
    ? parseEnum<ProfileKind>(
        kindRaw.value,
        "kind",
        issues,
        PROFILE_KIND_SET,
      )
    : null;

  let departmentId: DepartmentId | null = null;
  if (departmentIdRaw.present && departmentIdRaw.value !== null) {
    departmentId = parseEnum<DepartmentId>(
      departmentIdRaw.value,
      "departmentId",
      issues,
      DEPARTMENT_ID_SET,
    );
  }

  const role = roleRaw.present
    ? parseEnum<ProfileRole>(
        roleRaw.value,
        "role",
        issues,
        PROFILE_ROLE_SET,
      )
    : null;
  const displayName = displayNameRaw.present
    ? parseBoundedString(
        displayNameRaw.value,
        "displayName",
        issues,
        MAX_DISPLAY_NAME_LENGTH,
      )
    : null;

  let reportsTo: string | null = null;
  if (reportsToRaw.present && reportsToRaw.value !== null) {
    reportsTo = parseIdentifier(reportsToRaw.value, "reportsTo", issues);
  }

  const runtimeTemplatePreferences = templatesRaw.present
    ? parseEnumArray<RuntimeTemplate>(
        templatesRaw.value,
        "runtimeTemplatePreferences",
        issues,
        RUNTIME_TEMPLATE_SET,
        { allowEmpty: false, maxItems: RUNTIME_TEMPLATES.length },
      )
    : null;

  let defaultAuthority: readonly PermissionLevel[] | null = null;
  if (authorityRaw.present) {
    if (!Array.isArray(authorityRaw.value)) {
      addIssue(issues, "INVALID_TYPE", "defaultAuthority");
    } else {
      const parsed = parseEnumArray<PermissionLevel>(
        authorityRaw.value,
        "defaultAuthority",
        issues,
        PERMISSION_LEVEL_SET,
        { allowEmpty: false, maxItems: PERMISSION_LEVELS.length },
      );
      if (parsed !== null) {
        for (const level of parsed) {
          if (!ENABLED_AUTHORITY_SET.has(level)) {
            addIssue(issues, "INVALID_ENUM", "defaultAuthority");
          }
        }
        defaultAuthority = parsed;
      }
    }
  }

  const competencyIds = competencyIdsRaw.present
    ? parseIdentifierArray(competencyIdsRaw.value, "competencyIds", issues, {
        allowEmpty: true,
      })
    : null;

  const status = statusRaw.present
    ? parseEnum<ProfileStatus>(
        statusRaw.value,
        "status",
        issues,
        PROFILE_STATUS_SET,
      )
    : null;

  if (
    kind !== null &&
    role !== null &&
    departmentIdRaw.present &&
    reportsToRaw.present
  ) {
    if (kind === "central") {
      if (role !== "chief_orchestrator" && role !== "chief_auditor") {
        addIssue(issues, "INVALID_REQUEST", "role");
      }
      if (departmentIdRaw.value !== null) {
        addIssue(issues, "INVALID_REQUEST", "departmentId");
      }
      if (reportsToRaw.value !== null) {
        addIssue(issues, "INVALID_REQUEST", "reportsTo");
      }
    } else {
      if (role !== "lead" && role !== "specialist_auditor") {
        addIssue(issues, "INVALID_REQUEST", "role");
      }
      if (departmentIdRaw.value === null) {
        addIssue(issues, "UNEXPECTED_NULL", "departmentId");
      }
      if (reportsToRaw.value === null) {
        addIssue(issues, "UNEXPECTED_NULL", "reportsTo");
      }
    }
  }

  if (
    issues.list.length > 0 ||
    profileId === null ||
    kind === null ||
    role === null ||
    displayName === null ||
    runtimeTemplatePreferences === null ||
    defaultAuthority === null ||
    competencyIds === null ||
    status === null
  ) {
    return fail(issues);
  }

  const result: OrganizationProfile = Object.freeze({
    profileId,
    kind,
    departmentId,
    role,
    displayName,
    reportsTo,
    runtimeTemplatePreferences,
    defaultAuthority,
    competencyIds,
    status,
  });
  return ok(result);
}

function validateDepartmentUnsafe(input: unknown): ValidationResult<Department> {
  const issues: Issues = { list: [] };
  const allowed = [
    "departmentId",
    "name",
    "leadProfileId",
    "specialistProfileId",
    "competencyIds",
  ] as const;
  const values = validateSchemaObject(input, "$", allowed, issues);
  if (!values) return fail(issues);

  const departmentIdRaw = requiredValue(values, "departmentId", issues);
  const nameRaw = requiredValue(values, "name", issues);
  const leadRaw = requiredValue(values, "leadProfileId", issues);
  const specialistRaw = requiredValue(values, "specialistProfileId", issues);
  const competencyIdsRaw = requiredValue(values, "competencyIds", issues);

  const departmentId = departmentIdRaw.present
    ? parseEnum<DepartmentId>(
        departmentIdRaw.value,
        "departmentId",
        issues,
        DEPARTMENT_ID_SET,
      )
    : null;
  const name = nameRaw.present
    ? parseBoundedString(
        nameRaw.value,
        "name",
        issues,
        MAX_DISPLAY_NAME_LENGTH,
      )
    : null;
  const leadProfileId = leadRaw.present
    ? parseIdentifier(leadRaw.value, "leadProfileId", issues)
    : null;
  const specialistProfileId = specialistRaw.present
    ? parseIdentifier(specialistRaw.value, "specialistProfileId", issues)
    : null;
  const competencyIds = competencyIdsRaw.present
    ? parseIdentifierArray(competencyIdsRaw.value, "competencyIds", issues, {
        allowEmpty: true,
      })
    : null;

  if (
    issues.list.length > 0 ||
    departmentId === null ||
    name === null ||
    leadProfileId === null ||
    specialistProfileId === null ||
    competencyIds === null
  ) {
    return fail(issues);
  }
  if (leadProfileId === specialistProfileId) {
    addIssue(issues, "DUPLICATE_IDENTIFIER", "specialistProfileId");
    return fail(issues);
  }

  const result: Department = Object.freeze({
    departmentId,
    name,
    leadProfileId,
    specialistProfileId,
    competencyIds,
  });
  return ok(result);
}

function validateCompetencyUnsafe(input: unknown): ValidationResult<Competency> {
  const issues: Issues = { list: [] };
  const allowed = [
    "competencyId",
    "displayName",
    "skillIds",
    "requiresCommandExecution",
  ] as const;
  const values = validateSchemaObject(input, "$", allowed, issues);
  if (!values) return fail(issues);

  const competencyIdRaw = requiredValue(values, "competencyId", issues);
  const displayNameRaw = requiredValue(values, "displayName", issues);
  const skillIdsRaw = requiredValue(values, "skillIds", issues);
  const requiresExecRaw = requiredValue(values, "requiresCommandExecution", issues);

  const competencyId = competencyIdRaw.present
    ? parseIdentifier(competencyIdRaw.value, "competencyId", issues)
    : null;
  const displayName = displayNameRaw.present
    ? parseBoundedString(
        displayNameRaw.value,
        "displayName",
        issues,
        MAX_DISPLAY_NAME_LENGTH,
      )
    : null;
  const skillIds = skillIdsRaw.present
    ? parseIdentifierArray(skillIdsRaw.value, "skillIds", issues, {
        allowEmpty: true,
      })
    : null;
  let requiresCommandExecution: boolean | null = null;
  if (requiresExecRaw.present) {
    if (typeof requiresExecRaw.value !== "boolean") {
      addIssue(issues, "INVALID_TYPE", "requiresCommandExecution");
    } else {
      requiresCommandExecution = requiresExecRaw.value;
    }
  }

  if (
    issues.list.length > 0 ||
    competencyId === null ||
    displayName === null ||
    skillIds === null ||
    requiresCommandExecution === null
  ) {
    return fail(issues);
  }

  const result: Competency = Object.freeze({
    competencyId,
    displayName,
    skillIds,
    requiresCommandExecution,
  });
  return ok(result);
}


function serializationFailure<T>(): ValidationResult<T> {
  const issues: Issues = { list: [] };
  addIssue(issues, "SERIALIZATION_ERROR", "$");
  return fail(issues);
}

export function validateIdentifierString(
  input: unknown,
): ValidationResult<string> {
  try {
    return validateIdentifierStringUnsafe(input);
  } catch {
    return serializationFailure();
  }
}

export function validateOperationRequest(
  input: unknown,
): ValidationResult<OperationRequest> {
  try {
    return validateOperationRequestUnsafe(input);
  } catch {
    return serializationFailure();
  }
}

export function validateOrganizationProfile(
  input: unknown,
): ValidationResult<OrganizationProfile> {
  try {
    return validateOrganizationProfileUnsafe(input);
  } catch {
    return serializationFailure();
  }
}

export function validateDepartment(
  input: unknown,
): ValidationResult<Department> {
  try {
    return validateDepartmentUnsafe(input);
  } catch {
    return serializationFailure();
  }
}

export function validateCompetency(
  input: unknown,
): ValidationResult<Competency> {
  try {
    return validateCompetencyUnsafe(input);
  } catch {
    return serializationFailure();
  }
}
