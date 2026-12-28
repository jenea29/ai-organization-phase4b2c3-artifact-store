import { fail, ok, type SafeFsResult } from "./errors";

declare const safeNameBrand: unique symbol;
declare const safeRelativePathBrand: unique symbol;
declare const tempNameBrand: unique symbol;
declare const blobNameBrand: unique symbol;

export type SafeName = string & { readonly [safeNameBrand]: "SafeName" };
export type SafeRelativePath = readonly SafeName[] & {
  readonly [safeRelativePathBrand]: "SafeRelativePath";
};
export type TempName = string & { readonly [tempNameBrand]: "TempName" };
export type BlobName = string & { readonly [blobNameBrand]: "BlobName" };

const SAFE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;
const TEMP_NAME_RE = /^\.aiorg-tmp-[0-9a-f]{16,32}$/;
const BLOB_NAME_RE = /^[0-9a-f]{64}$/;

function classifyBadName(value: string): "ABSOLUTE_PATH_NOT_ALLOWED" | "PATH_TRAVERSAL" | "INVALID_SEGMENT" {
  if (value.startsWith("/")) return "ABSOLUTE_PATH_NOT_ALLOWED";
  if (
    value === ".." ||
    value.startsWith("../") ||
    value.includes("/../") ||
    value.endsWith("/..") ||
    value === "." ||
    value.startsWith("./") ||
    value.includes("/./") ||
    value.endsWith("/.")
  ) {
    return "PATH_TRAVERSAL";
  }
  return "INVALID_SEGMENT";
}

export function readOwnData(
  input: unknown,
  maxKeys = 32,
): Record<string, unknown> | null {
  try {
    if (input === null || typeof input !== "object" || Array.isArray(input)) {
      return null;
    }
    const proto = Object.getPrototypeOf(input);
    if (proto !== Object.prototype && proto !== null) return null;
    const keys = Reflect.ownKeys(input);
    if (keys.length > maxKeys) return null;
    const out: Record<string, unknown> = Object.create(null);
    for (const key of keys) {
      if (typeof key !== "string") return null;
      const descriptor = Object.getOwnPropertyDescriptor(input, key);
      if (
        !descriptor ||
        !("value" in descriptor) ||
        descriptor.enumerable !== true
      ) {
        return null;
      }
      out[key] = descriptor.value;
    }
    return out;
  } catch {
    return null;
  }
}

export function isSafeFsRecord(
  input: unknown,
  maxKeys = 32,
): input is Record<string, unknown> {
  return readOwnData(input, maxKeys) !== null;
}

export function parseSafeName(input: unknown): SafeFsResult<SafeName> {
  try {
    if (typeof input !== "string") {
      return fail("SAFE_PATH_REJECTED", "INVALID_SEGMENT");
    }
    if (!SAFE_NAME_RE.test(input)) {
      return fail("SAFE_PATH_REJECTED", classifyBadName(input));
    }
    return ok(input as SafeName);
  } catch {
    return fail("SAFE_PATH_REJECTED", "INVALID_SEGMENT");
  }
}

export function parseSafeRelativePath(
  input: unknown,
): SafeFsResult<SafeRelativePath> {
  try {
    if (typeof input === "string") {
      return fail(
        "SAFE_PATH_REJECTED",
        input.startsWith("/")
          ? "ABSOLUTE_PATH_NOT_ALLOWED"
          : "INVALID_SEGMENT_COUNT",
      );
    }
    if (!Array.isArray(input)) {
      return fail("SAFE_PATH_REJECTED", "INVALID_SEGMENT_COUNT");
    }
    if (Object.getPrototypeOf(input) !== Array.prototype) {
      return fail("SAFE_PATH_REJECTED", "INVALID_SEGMENT_COUNT");
    }
    const lengthDesc = Object.getOwnPropertyDescriptor(input, "length");
    if (
      !lengthDesc ||
      !("value" in lengthDesc) ||
      typeof lengthDesc.value !== "number" ||
      !Number.isInteger(lengthDesc.value)
    ) {
      return fail("SAFE_PATH_REJECTED", "INVALID_SEGMENT_COUNT");
    }
    const length = lengthDesc.value;
    if (length < 1 || length > 8) {
      return fail("SAFE_PATH_REJECTED", "INVALID_SEGMENT_COUNT");
    }
    const ownKeys = Reflect.ownKeys(input);
    if (ownKeys.length !== length + 1) {
      return fail("SAFE_PATH_REJECTED", "INVALID_SEGMENT_COUNT");
    }
    for (const key of ownKeys) {
      if (nextKeyIsExpected(key, length)) continue;
      return fail(
        "SAFE_PATH_REJECTED",
        typeof key === "symbol" ? "INVALID_SEGMENT_COUNT" : "UNKNOWN_FIELD",
      );
    }
    const names: SafeName[] = [];
    for (let i = 0; i < length; i++) {
      const desc = Object.getOwnPropertyDescriptor(input, String(i));
      if (!desc || !("value" in desc) || desc.enumerable !== true) {
        return fail("SAFE_PATH_REJECTED", "INVALID_SEGMENT_COUNT");
      }
      const parsed = parseSafeName(desc.value);
      if (!parsed.ok) return parsed;
      names.push(parsed.value);
    }
    return ok(Object.freeze(names) as SafeRelativePath);
  } catch {
    return fail("SAFE_PATH_REJECTED", "INVALID_SEGMENT_COUNT");
  }
}

function nextKeyIsExpected(key: PropertyKey, length: number): boolean {
  if (key === "length") return true;
  if (typeof key !== "string") return false;
  if (!/^(0|[1-9][0-9]*)$/.test(key)) return false;
  const idx = Number(key);
  return Number.isInteger(idx) && idx >= 0 && idx < length && String(idx) === key;
}

export function parseTempName(input: unknown): SafeFsResult<TempName> {
  try {
    if (typeof input !== "string" || !TEMP_NAME_RE.test(input)) {
      return fail("SAFE_PATH_REJECTED", "INVALID_TEMP_NAME");
    }
    return ok(input as TempName);
  } catch {
    return fail("SAFE_PATH_REJECTED", "INVALID_TEMP_NAME");
  }
}

export function parseBlobName(input: unknown): SafeFsResult<BlobName> {
  try {
    if (typeof input !== "string" || !BLOB_NAME_RE.test(input)) {
      return fail("SAFE_PATH_REJECTED", "INVALID_BLOB_NAME");
    }
    return ok(input as BlobName);
  } catch {
    return fail("SAFE_PATH_REJECTED", "INVALID_BLOB_NAME");
  }
}

export function isBlobNameString(value: unknown): value is string {
  return typeof value === "string" && BLOB_NAME_RE.test(value);
}

export function parseSafeNameList(
  input: unknown,
  maxDepth = 8,
): SafeFsResult<readonly SafeName[]> {
  if (typeof input === "string") {
    return fail(
      "SAFE_PATH_REJECTED",
      input.startsWith("/") ? "ABSOLUTE_PATH_NOT_ALLOWED" : "INVALID_SEGMENT_COUNT",
    );
  }
  if (!Array.isArray(input)) {
    return fail("SAFE_PATH_REJECTED", "INVALID_SEGMENT_COUNT");
  }
  if (Object.getPrototypeOf(input) !== Array.prototype) {
    return fail("SAFE_PATH_REJECTED", "INVALID_SEGMENT_COUNT");
  }
  if (input.length < 1 || input.length > maxDepth) {
    return fail("SAFE_PATH_REJECTED", "INVALID_SEGMENT_COUNT");
  }
  const ownKeys = Reflect.ownKeys(input);
  if (ownKeys.length !== input.length + 1) {
    return fail("SAFE_PATH_REJECTED", "INVALID_SEGMENT_COUNT");
  }
  const names: SafeName[] = [];
  for (let i = 0; i < input.length; i++) {
    const desc = Object.getOwnPropertyDescriptor(input, String(i));
    if (!desc || !("value" in desc) || desc.enumerable !== true) {
      return fail("SAFE_PATH_REJECTED", "INVALID_SEGMENT_COUNT");
    }
    const parsed = parseSafeName(desc.value);
    if (!parsed.ok) return parsed;
    names.push(parsed.value);
  }
  return ok(Object.freeze(names));
}
