import { createHash, randomBytes } from "node:crypto";
import {
  DETAIL_CODE_RE,
  HASH_RE,
  IDENTIFIER_RE,
  INCIDENT_ID_RE,
  MAX_BOOT_ID_LENGTH,
  MAX_JSON_DEPTH,
  MAX_JSON_NODES,
  MAX_SAFE_INTEGER,
  OPERATION_ID_DOMAIN,
  OPERATION_ID_RE,
  SCOPE_ID_RE,
  STORE_ID_RE,
} from "./constants";
import { SqliteMetadataError } from "./errors";

export function sha256Hex(input: string | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
}

export function randomHex(bytes: number): string {
  return randomBytes(bytes).toString("hex");
}

const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function assertWellFormedString(value: string): void {
  if (LONE_SURROGATE_RE.test(value)) {
    throw new SqliteMetadataError("INVALID_REQUEST", "INVALID_STRING");
  }
}

/**
 * Deterministic RFC 8785-compatible canonical JSON for the JSON subset used
 * by the metadata layer. Rejects non-JSON values, accessors, cycles, lone
 * surrogates, non-finite numbers and non-plain objects.
 */
export function canonicalJson(value: unknown, maxNodes = MAX_JSON_NODES): string {
  let nodes = 0;
  const stack = new Set<object>();

  const walk = (v: unknown, depth: number): string => {
    if (depth > MAX_JSON_DEPTH) {
      throw new SqliteMetadataError("INVALID_REQUEST", "LIMIT_EXCEEDED");
    }
    nodes += 1;
    if (nodes > maxNodes) {
      throw new SqliteMetadataError("INVALID_REQUEST", "LIMIT_EXCEEDED");
    }
    if (v === null) return "null";
    const t = typeof v;
    if (t === "boolean") return v ? "true" : "false";
    if (t === "string") {
      const s = v as string;
      assertWellFormedString(s);
      return JSON.stringify(s);
    }
    if (t === "number") {
      const n = v as number;
      if (!Number.isFinite(n)) {
        throw new SqliteMetadataError("INVALID_REQUEST", "INVALID_NUMBER");
      }
      if (Object.is(n, -0)) return "0";
      return JSON.stringify(n);
    }
    if (t !== "object") {
      throw new SqliteMetadataError("INVALID_REQUEST", "INVALID_OBJECT");
    }
    const obj = v as object;
    if (stack.has(obj)) {
      throw new SqliteMetadataError("INVALID_REQUEST", "INVALID_OBJECT");
    }
    if (Object.getOwnPropertySymbols(obj).length > 0) {
      throw new SqliteMetadataError("INVALID_REQUEST", "INVALID_OBJECT");
    }
    stack.add(obj);
    try {
      if (Array.isArray(obj)) {
        const len = obj.length;
        if (len > maxNodes) {
          throw new SqliteMetadataError("INVALID_REQUEST", "LIMIT_EXCEEDED");
        }
        const parts: string[] = [];
        for (let i = 0; i < len; i += 1) {
          if (!Object.prototype.hasOwnProperty.call(obj, i)) {
            throw new SqliteMetadataError("INVALID_REQUEST", "INVALID_OBJECT");
          }
          const desc = Object.getOwnPropertyDescriptor(obj, i);
          if (!desc || !("value" in desc)) {
            throw new SqliteMetadataError("INVALID_REQUEST", "INVALID_OBJECT");
          }
          parts.push(walk(desc.value, depth + 1));
        }
        const keys = Object.keys(obj);
        if (keys.length !== len) {
          throw new SqliteMetadataError("INVALID_REQUEST", "INVALID_OBJECT");
        }
        return `[${parts.join(",")}]`;
      }
      const proto = Object.getPrototypeOf(obj);
      if (proto !== Object.prototype && proto !== null) {
        throw new SqliteMetadataError("INVALID_REQUEST", "INVALID_OBJECT");
      }
      const keys = Object.keys(obj);
      if (keys.length > maxNodes) {
        throw new SqliteMetadataError("INVALID_REQUEST", "LIMIT_EXCEEDED");
      }
      keys.sort();
      const parts: string[] = [];
      for (const key of keys) {
        assertWellFormedString(key);
        const desc = Object.getOwnPropertyDescriptor(obj, key);
        if (!desc || !("value" in desc)) {
          throw new SqliteMetadataError("INVALID_REQUEST", "INVALID_OBJECT");
        }
        if (desc.value === undefined) {
          throw new SqliteMetadataError("INVALID_REQUEST", "INVALID_OBJECT");
        }
        parts.push(`${JSON.stringify(key)}:${walk(desc.value, depth + 1)}`);
      }
      return `{${parts.join(",")}}`;
    } finally {
      stack.delete(obj);
    }
  };

  return walk(value, 0);
}

export function parseCanonicalJson(
  text: unknown,
  maxBytes: number,
): unknown {
  if (typeof text !== "string") {
    throw new SqliteMetadataError("INVALID_REQUEST", "INVALID_JSON");
  }
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    throw new SqliteMetadataError("INVALID_REQUEST", "PAYLOAD_TOO_LARGE");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new SqliteMetadataError("INVALID_REQUEST", "INVALID_JSON");
  }
  let canonical: string;
  try {
    canonical = canonicalJson(parsed);
  } catch (e) {
    if (e instanceof SqliteMetadataError) {
      throw new SqliteMetadataError("INVALID_REQUEST", "NON_CANONICAL_JSON");
    }
    throw new SqliteMetadataError("INVALID_REQUEST", "INVALID_JSON");
  }
  if (canonical !== text) {
    throw new SqliteMetadataError("INVALID_REQUEST", "NON_CANONICAL_JSON");
  }
  return parsed;
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function requireNoUnknownKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
): void {
  const set = new Set(allowed);
  for (const key of Object.keys(value)) {
    if (!set.has(key)) {
      throw new SqliteMetadataError("INVALID_REQUEST", "INVALID_OBJECT");
    }
  }
}

export function requirePlainRecord(
  value: unknown,
  allowedKeys: readonly string[],
): Record<string, unknown> {
  if (!isPlainRecord(value)) {
    throw new SqliteMetadataError("INVALID_REQUEST", "INVALID_OBJECT");
  }
  for (const key of Object.keys(value)) {
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (!desc || !("value" in desc)) {
      throw new SqliteMetadataError("INVALID_REQUEST", "INVALID_OBJECT");
    }
  }
  requireNoUnknownKeys(value, allowedKeys);
  return value;
}

export function validateIdentifier(
  value: unknown,
  maxLength: number,
  opts?: { forbidJobPrefix?: boolean; allowColon?: boolean },
): string {
  if (typeof value !== "string") {
    throw new SqliteMetadataError("INVALID_REQUEST", "INVALID_IDENTIFIER");
  }
  if (value.length < 1 || value.length > maxLength) {
    throw new SqliteMetadataError("INVALID_REQUEST", "INVALID_IDENTIFIER");
  }
  assertWellFormedString(value);
  const re = opts?.allowColon ? SCOPE_ID_RE : IDENTIFIER_RE;
  if (!re.test(value)) {
    throw new SqliteMetadataError("INVALID_REQUEST", "INVALID_IDENTIFIER");
  }
  if (opts?.forbidJobPrefix && value.startsWith("JOB-")) {
    throw new SqliteMetadataError("INVALID_REQUEST", "INVALID_IDENTIFIER");
  }
  return value;
}

export function validateHash(value: unknown): string {
  if (typeof value !== "string" || !HASH_RE.test(value)) {
    throw new SqliteMetadataError("INVALID_REQUEST", "INVALID_HASH");
  }
  return value;
}

export function validateBootId(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length < 1 ||
    value.length > MAX_BOOT_ID_LENGTH ||
    /[\u0000-\u001f\u007f]/.test(value)
  ) {
    throw new SqliteMetadataError("INVALID_REQUEST", "INVALID_STRING");
  }
  return value;
}

export function validateOperationId(value: unknown): string {
  if (typeof value !== "string" || !OPERATION_ID_RE.test(value)) {
    throw new SqliteMetadataError("INVALID_REQUEST", "INVALID_IDENTIFIER");
  }
  return value;
}

export function validateStoreId(value: unknown): string {
  if (typeof value !== "string" || !STORE_ID_RE.test(value)) {
    throw new SqliteMetadataError("INVALID_REQUEST", "INVALID_IDENTIFIER");
  }
  return value;
}

export function validateIncidentId(value: unknown): string {
  if (typeof value !== "string" || !INCIDENT_ID_RE.test(value)) {
    throw new SqliteMetadataError("INVALID_REQUEST", "INVALID_IDENTIFIER");
  }
  return value;
}

export function validateDetailCode(value: unknown): string {
  if (typeof value !== "string" || !DETAIL_CODE_RE.test(value)) {
    throw new SqliteMetadataError("INVALID_REQUEST", "INVALID_IDENTIFIER");
  }
  return value;
}

export function validateSafeInteger(
  value: unknown,
  min: number,
  max: number,
): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new SqliteMetadataError("INVALID_REQUEST", "INVALID_NUMBER");
  }
  if (value < min || value > max) {
    throw new SqliteMetadataError("INVALID_REQUEST", "INVALID_NUMBER");
  }
  return value;
}

export function validateNonNegativeInteger(value: unknown): number {
  return validateSafeInteger(value, 0, MAX_SAFE_INTEGER);
}

export function validateGeneration(value: unknown, min = 1): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new SqliteMetadataError("INVALID_REQUEST", "GENERATION_INVALID");
  }
  if (value < min || value > MAX_SAFE_INTEGER) {
    throw new SqliteMetadataError("INVALID_REQUEST", "GENERATION_INVALID");
  }
  return value;
}

/** B.1 deterministic operationId derivation (domain + JCS({idempotencyKey, scopeId})). */
export function deriveOperationId(idempotencyKey: string, scopeId: string): string {
  const key = validateIdentifier(idempotencyKey, 80, { forbidJobPrefix: true });
  const scope = validateIdentifier(scopeId, 100, { allowColon: true });
  const material = canonicalJson({ idempotencyKey: key, scopeId: scope });
  return "op-" + sha256Hex(OPERATION_ID_DOMAIN + material).slice(0, 32);
}

export function newStoreId(): string {
  return "store-" + randomHex(16);
}

export function newIncidentId(): string {
  return "inc-" + randomHex(16);
}
